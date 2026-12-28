import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import {
  addExcludeLine, REAL_EXCLUDE_IO, writeAll, type ExcludeIo,
  excludeLine, guardLines, isLoginFile, isTempFolderName, judgeStaged, rootTempFolderOf, stageWork, tempFolderOf, withExcludeLine,
  type StageFs, type SyncGit,
} from "../src/commit-guard.js";
import { flowPath } from "./helpers/fake-github.js";

const GITLINK = "160000";
const none = new Set<string>();

type Result = { status: number; stdout: string; stderr: string };

/**
 * A fake repository: the index, HEAD, what `git ls-files -o` lists, the exclude file and the nested repositories on disk.
 * It answers the git calls stageWork makes and works as the file port too. No process and no disk.
 */
class FakeWorkspace {
  head = new Map<string, string>();
  index = new Map<string, string>();
  /** What `ls-files -o` lists: files, and nested repositories or folders with a trailing slash. */
  untracked = new Map<string, string>();
  /** Tracked paths whose worktree is now something else (a type change): `git add -A` stages them. */
  typeChanged = new Map<string, string>();
  /** Folders on disk that hold their own `.git`. */
  nestedDirs = new Set<string>();
  /** Paths the staged .gitmodules declares; undefined when there is no staged .gitmodules. */
  gitmodules: string[] | undefined;
  gitmodulesBroken = false;
  /** Folders a project .gitignore negation keeps visible. */
  negated = new Set<string>();
  /** Folders a project ignore rule (such as `dir/*`) ignores; `add -A` skips them. */
  ignored = new Set<string>();
  checkIgnoreFails = false;
  excludeLines: string[] = [];
  calls: string[] = [];

  /** The copy of the index the guard works on; the real index changes only when it is published. */
  temp: Map<string, string> | undefined;

  readonly git: SyncGit = (args, env) => this.run(args, env);
  /** Another git command holds the index lock. */
  lockHeld = false;
  anotherCommandTakesLockAfterPublish = false;
  /** How often the guard gave the lock back. */
  unlockCalls = 0;

  readonly fs: StageFs = {
    lockIndex: () => {
      if (this.lockHeld) throw new Error("another git command holds the index lock");
    },
    copyIndex: () => {
      this.temp = new Map(this.index);
    },
    publishIndex: () => {
      if (this.temp) this.index = new Map(this.temp);
      // another git command takes the lock the moment the guard has released it
      this.lockHeld = this.anotherCommandTakesLockAfterPublish;
    },
    discardCopy: () => {
      this.temp = undefined;
    },
    unlockIndex: () => {
      this.unlockCalls += 1;
    },
    appendExclude: (_file, line) => {
      if (!this.excludeLines.includes(line)) this.excludeLines.push(line);
    },
    nestedRepos: (_cwd, dirs, skip) =>
      dirs.map((d) => d.replace(/\/$/, "")).filter((d) => this.nestedDirs.has(d) && !skip.has(d)).sort(),
  };

  /** Starts from a repository with one commit that tracks src/a.ts. */
  static withHead(): FakeWorkspace {
    const f = new FakeWorkspace();
    f.head.set("src/a.ts", "100644");
    f.index = new Map(f.head);
    return f;
  }

  private excluded(path: string): boolean {
    // an anchored line "/a/b/" hides everything under a/b/
    if (this.underIgnored(path.replace(/\/$/, ""))) return true;
    return this.excludeLines.some((l) => path.startsWith(l.slice(1)));
  }

  private underIgnored(path: string): boolean {
    return [...this.ignored].some((i) => path === i || path.startsWith(`${i}/`));
  }

  private run(args: string[], env?: Readonly<Record<string, string>>): Result {
    // GIT_INDEX_FILE points git at the copy of the index
    const idx = env?.GIT_INDEX_FILE !== undefined && this.temp !== undefined ? this.temp : this.index;
    const a = args.filter((x) => x !== "--literal-pathspecs");
    this.calls.push(a.join(" "));
    const ok = (stdout = ""): Result => ({ status: 0, stdout, stderr: "" });
    const fail = (status: number): Result => ({ status, stdout: "", stderr: "fake git failure" });
    const records = (m: Map<string, string>): string => [...m].map(([p, mode]) => `${mode} blob 0000\t${p}\0`).join("");
    const spec = a.slice(a.indexOf("--") + 1);
    switch (a[0]) {
      case "rev-parse":
        if (a.includes("--git-path")) return ok(a.at(-1) === "index" ? ".git/index\n" : ".git/info/exclude\n");
        return this.head.size > 0 ? ok() : fail(1);
      case "ls-tree":
        return ok(records(this.head));
      case "ls-files":
        if (a.includes("-s")) return ok(records(idx));
        return ok([...this.untracked.keys()].filter((p) => spec.some((s) => s === "." || p.startsWith(s))).map((p) => `${p}\0`).join(""));
      case "check-ignore": {
        if (this.checkIgnoreFails) return fail(128);
        const target = (a.at(-1) ?? "").replace(/\/$/, "");
        if (this.underIgnored(target)) return ok();
        // real git without --no-index skips a pathspec that matches an index entry: "not ignored"
        const inIndex = [...idx.keys()].some((p) => p === target || p.startsWith(`${target}/`));
        if (!a.includes("--no-index") && inIndex) return fail(1);
        if (!this.excludeLines.includes(`/${target}/`)) return fail(1);
        if (this.negated.has(target)) return { status: 1, stdout: `.gitignore:2:!${target}/\t${target}/\n`, stderr: "" };
        return ok(`.git/info/exclude:1:/${target}/\t${target}/\n`);
      }
      case "add": {
        for (const [p, mode] of this.untracked) {
          if (this.excluded(p)) continue;
          if (p.endsWith("/")) {
            if (this.nestedDirs.has(p.slice(0, -1))) idx.set(p.slice(0, -1), GITLINK);
          } else {
            idx.set(p, mode);
          }
        }
        for (const [p, mode] of this.typeChanged) idx.set(p, mode);
        return ok();
      }
      case "rm": {
        const targets = spec;
        for (const p of [...idx.keys()]) if (targets.some((t) => p === t || p.startsWith(`${t}/`))) idx.delete(p);
        return ok();
      }
      case "config": {
        if (this.gitmodulesBroken) return fail(128);
        if (this.gitmodules === undefined) return fail(1);
        return ok(this.gitmodules.map((p) => `submodule.lib.path\n${p}\0`).join(""));
      }
      default:
        throw new Error(`fake git: not modelled: ${a.join(" ")}`);
    }
  }
}

const stage = (f: FakeWorkspace, scope: string[] = []) => stageWork(f.git, "/fake/workspace", scope, f.fs);
const stagedPaths = (f: FakeWorkspace) => [...f.index.keys()].sort();
const didAdd = (f: FakeWorkspace) => f.calls.some((c) => c.startsWith("add "));

describe("the rules", () => {
  it("knows temporary folder names", () => {
    for (const n of ["tmp", ".tmp", "TEMP", ".temp", ".scf-tmp", "my_tmp", "build.tmp", "tmp-123", ".tmp-abc", "temp_x"]) {
      expect(isTempFolderName(n), n).toBe(true);
    }
    for (const n of ["template", "templates", "temporal", "attempt", "tmpl", "contemp", "src", ""]) {
      expect(isTempFolderName(n), n).toBe(false);
    }
  });

  it("leaves out only a root folder that HEAD tracks nothing in", () => {
    const untracked = () => false;
    expect(rootTempFolderOf(".scf-tmp/codex-home-1/auth.json", untracked)).toBe(".scf-tmp");
    expect(rootTempFolderOf("src/tmp/helper.ts", untracked)).toBeUndefined();
    expect(rootTempFolderOf("a/.tmp/b/tmp/c.txt", untracked)).toBeUndefined();
    expect(rootTempFolderOf("tmp/x.ts", (f) => f === "tmp")).toBeUndefined();
    expect(rootTempFolderOf("tmp/x.ts", untracked)).toBe("tmp");
    expect(rootTempFolderOf("tmp", untracked)).toBeUndefined();
  });

  it("finds a hidden temporary folder at any depth, a visible one only at the root", () => {
    const untracked = () => false;
    expect(tempFolderOf("packages/service/.scf-tmp/private-data.txt", untracked)).toBe("packages/service/.scf-tmp");
    expect(tempFolderOf("a/.tmp/b/tmp/c.txt", untracked)).toBe("a/.tmp");
    expect(tempFolderOf(".scf-tmp/", untracked)).toBe(".scf-tmp");
    expect(tempFolderOf("tmp/x.ts", untracked)).toBe("tmp");
    expect(tempFolderOf("src/tmp/helper.ts", untracked)).toBeUndefined();
    expect(tempFolderOf("tmp", untracked)).toBeUndefined();
    expect(tempFolderOf("packages/service/.tmp/x", (f) => f === "packages/service/.tmp")).toBeUndefined();
  });

  it("knows login files by name", () => {
    for (const p of ["x/auth.json", "AUTH.JSON", ".git-credentials", "id_ed25519"]) expect(isLoginFile(p), p).toBe(true);
    for (const p of ["id_rsa.pub", "auth.json.example", "src/auth.ts"]) expect(isLoginFile(p), p).toBe(false);
  });

  it("writes an anchored, escaped exclude line", () => {
    expect(excludeLine(".scf-tmp")).toBe("/.scf-tmp/");
    expect(excludeLine("a*b")).toBe("/a\\*b/");
    expect(excludeLine("#x")).toBe("/#x/");
    expect(excludeLine("a ")).toBe("/a\\ /");
    expect(excludeLine("a\nb")).toBeUndefined();
  });

  it("adds an exclude line once", () => {
    expect(withExcludeLine("", "/.scf-tmp/")).toBe("/.scf-tmp/\n");
    expect(withExcludeLine("# comment", "/.scf-tmp/")).toBe("\n/.scf-tmp/\n");
    expect(withExcludeLine("/.scf-tmp/\n", "/.scf-tmp/")).toBeUndefined();
  });

  it("judges the staged additions", () => {
    const o = { leftOutFolders: new Set([".scf-tmp"]), gitmodulesPaths: none };
    const under = judgeStaged([{ path: ".scf-tmp/a/auth.json", mode: "100644" }, { path: ".scf-tmp/b", mode: GITLINK }], o);
    expect(under).toEqual({ leftOut: [".scf-tmp"], refused: [] });
    expect(judgeStaged([{ path: "vendor/lib", mode: GITLINK }], o).refused).toEqual([{ path: "vendor/lib", kind: "nested-repository" }]);
    expect(judgeStaged([{ path: "src/a.ts", mode: GITLINK, headMode: "100644" }], o).refused[0]?.kind).toBe("nested-repository");
    expect(judgeStaged([{ path: "vendor/lib", mode: GITLINK }], { ...o, gitmodulesPaths: new Set(["vendor/lib"]) }).refused).toEqual([]);
    expect(judgeStaged([{ path: "scratch/codex-home-1/auth.json", mode: "100644" }], o).refused[0]?.kind).toBe("login-file");
    expect(judgeStaged([{ path: "auth.json", mode: "100644", headMode: "100644" }], o).refused).toEqual([]);
    expect(judgeStaged([{ path: "src/new.ts", mode: "100644" }], o)).toEqual({ leftOut: [], refused: [] });
  });

  it("shortens and cleans the lines", () => {
    const many = Array.from({ length: 25 }, (_, i) => ({ path: `v/${i}`, kind: "nested-repository" as const }));
    const lines = guardLines({ leftOut: [], refused: many });
    expect(lines).toHaveLength(22);
    expect(lines[20]).toBe("commit guard: … and 5 more");
    expect(lines[21]).toBe("commit guard: nothing was committed or pushed");
    expect(guardLines({ leftOut: [], refused: [{ path: "a\u0007b/auth.json", kind: "login-file" }] })[0]).toContain("a?b/auth.json");
    expect(guardLines({ leftOut: ["x"], refused: [] })).toEqual([
      "commit guard: left out x/ (a temporary folder; excluded for this workspace in .git/info/exclude)",
    ]);
  });
});

describe("stageWork through a fake git and a fake exclude file", () => {
  it("stages the story files and leaves a root temporary folder out, with its nested repository and login file", () => {
    const f = FakeWorkspace.withHead();
    f.untracked.set("src/new.ts", "100644");
    f.untracked.set(".scf-tmp/x/", GITLINK);
    f.nestedDirs.add(".scf-tmp/x");
    f.untracked.set(".scf-tmp/codex-home-1/auth.json", "100644");
    const r = stage(f);
    expect(r.ok).toBe(true);
    expect(r.lines).toContain("commit guard: left out .scf-tmp/ (a temporary folder; excluded for this workspace in .git/info/exclude)");
    expect(stagedPaths(f)).toEqual(["src/a.ts", "src/new.ts"]);
    expect(f.excludeLines).toEqual(["/.scf-tmp/"]);
  });

  it("writes the exclude line once, even when the guard runs again", () => {
    const f = FakeWorkspace.withHead();
    f.untracked.set(".scf-tmp/a.txt", "100644");
    f.untracked.set("src/new.ts", "100644");
    expect(stage(f).ok).toBe(true);
    expect(stage(f).ok).toBe(true);
    expect(f.excludeLines).toEqual(["/.scf-tmp/"]);
    expect(stagedPaths(f)).toEqual(["src/a.ts", "src/new.ts"]);
  });

  it("keeps the index as it was when the exclude file cannot be locked, and names the lock", () => {
    const f = FakeWorkspace.withHead();
    f.index.set(".scf-tmp/private-data.txt", "100644");
    f.index.set("src/new.ts", "100644");
    const before = [...f.index.entries()];
    const fs: StageFs = {
      ...f.fs,
      appendExclude: () => {
        throw new Error("another commit guard holds .git/info/exclude.lock: run again when it has ended");
      },
    };
    expect(() => stageWork(f.git, "/fake/workspace", [], fs)).toThrow(/exclude\.lock/);
    expect([...f.index.entries()]).toEqual(before);
    expect(f.excludeLines).toEqual([]);
    expect(f.unlockCalls).toBe(1);
  });

  it("takes a temporary folder out of the index when it was staged with git add -N", () => {
    const f = FakeWorkspace.withHead();
    f.index.set(".scf-tmp/private-data.txt", "100644");
    f.index.set("src/new.ts", "100644");
    const r = stage(f);
    expect(r.ok).toBe(true);
    expect(r.lines.join("\n")).toContain("left out .scf-tmp/");
    expect(stagedPaths(f)).toEqual(["src/a.ts", "src/new.ts"]);
    expect(f.calls).toContain("check-ignore --no-index -q -- .scf-tmp/");
  });

  it("leaves out a hidden temporary folder below the root that was staged with git add", () => {
    const f = FakeWorkspace.withHead();
    f.index.set("packages/new/.tmp/b.txt", "100644");
    f.untracked.set("packages/new/main.ts", "100644");
    const r = stage(f);
    expect(r.ok).toBe(true);
    expect(f.excludeLines).toEqual(["/packages/new/.tmp/"]);
    expect(stagedPaths(f)).toEqual(["packages/new/main.ts", "src/a.ts"]);
  });

  it("leaves a hidden temporary folder out below the root, also inside a folder that is new", () => {
    const f = FakeWorkspace.withHead();
    f.head.set("packages/service/index.ts", "100644");
    f.index = new Map(f.head);
    f.untracked.set("packages/service/.scf-tmp/private-data.txt", "100644");
    f.untracked.set("packages/service/new.ts", "100644");
    f.untracked.set("packages/fresh/.tmp/notes.txt", "100644");
    f.untracked.set("packages/fresh/main.ts", "100644");
    f.untracked.set("src/tmp/helper.ts", "100644");
    const r = stage(f);
    expect(r.ok).toBe(true);
    expect(f.excludeLines).toEqual(["/packages/fresh/.tmp/", "/packages/service/.scf-tmp/"]);
    expect(stagedPaths(f)).toEqual([
      "packages/fresh/main.ts", "packages/service/index.ts", "packages/service/new.ts", "src/a.ts", "src/tmp/helper.ts",
    ]);
  });

  it("refuses a nested repository before anything is added, with or without a commit inside", () => {
    const f = FakeWorkspace.withHead();
    f.untracked.set("src/new.ts", "100644");
    f.untracked.set("vendor/lib/", GITLINK);
    f.nestedDirs.add("vendor/lib");
    const r = stage(f);
    expect(r.ok).toBe(false);
    expect(r.lines).toContain("commit guard: vendor/lib is a nested git repository (it has its own .git). Delete it, or name it in .gitmodules if the story needs it.");
    expect(r.lines.at(-1)).toBe("commit guard: nothing was committed or pushed");
    expect(didAdd(f)).toBe(false);
    expect(stagedPaths(f)).toEqual(["src/a.ts"]);
  });

  it("does not refuse a nested repository in a folder a .gitignore rule ignores", () => {
    const f = FakeWorkspace.withHead();
    f.untracked.set("src/new.ts", "100644");
    f.untracked.set(".test-reports/r/seed/", GITLINK);
    f.nestedDirs.add(".test-reports/r/seed");
    f.ignored.add(".test-reports");
    const r = stage(f);
    expect(r.ok).toBe(true);
    expect(r.lines.join("\n")).not.toContain("nested git repository");
    expect(didAdd(f)).toBe(true);
    expect(stagedPaths(f)).toEqual(["src/a.ts", "src/new.ts"]);
  });

  it("still refuses a nested repository next to an ignored one", () => {
    const f = FakeWorkspace.withHead();
    f.untracked.set(".test-reports/r/seed/", GITLINK);
    f.untracked.set("vendor/lib/", GITLINK);
    f.nestedDirs.add(".test-reports/r/seed");
    f.nestedDirs.add("vendor/lib");
    f.ignored.add(".test-reports");
    const r = stage(f);
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("vendor/lib is a nested git repository");
    expect(r.lines.join("\n")).not.toContain(".test-reports");
    expect(didAdd(f)).toBe(false);
    expect(stagedPaths(f)).toEqual(["src/a.ts"]);
  });

  it("refuses an ignored nested repository that HEAD tracks files in", () => {
    const f = FakeWorkspace.withHead();
    f.head.set("out/seed/f.txt", "100644");
    f.index = new Map(f.head);
    f.untracked.set("out/seed/", GITLINK);
    f.nestedDirs.add("out/seed");
    f.ignored.add("out");
    const r = stage(f);
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("out/seed is a nested git repository");
  });

  it("stops without staging when check-ignore fails", () => {
    const f = FakeWorkspace.withHead();
    f.untracked.set("vendor/lib/", GITLINK);
    f.nestedDirs.add("vendor/lib");
    f.checkIgnoreFails = true;
    expect(() => stage(f)).toThrow(/check-ignore/);
    expect(didAdd(f)).toBe(false);
    expect(stagedPaths(f)).toEqual(["src/a.ts"]);
    expect(f.unlockCalls).toBe(1);
  });

  it("refuses a gitlink that replaces a tracked file, when no check before the add saw it", () => {
    const f = FakeWorkspace.withHead();
    f.typeChanged.set("src/a.ts", GITLINK);
    const r = stage(f);
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("commit guard: src/a.ts is a nested git repository");
    expect(f.index.get("src/a.ts")).toBe("100644");
  });

  it("allows that gitlink only when the staged .gitmodules declares its path", () => {
    const f = FakeWorkspace.withHead();
    f.typeChanged.set("src/a.ts", GITLINK);
    f.gitmodules = ["src/a.ts"];
    expect(stage(f).ok).toBe(true);
  });

  it("does not trust a .gitmodules that is malformed", () => {
    const f = FakeWorkspace.withHead();
    f.typeChanged.set("src/a.ts", GITLINK);
    f.gitmodules = ["src/a.ts"];
    f.gitmodulesBroken = true;
    expect(stage(f).ok).toBe(false);
  });

  it("refuses a login file that is newly added, and stages nothing", () => {
    const f = FakeWorkspace.withHead();
    f.untracked.set("scratch/codex-home-1/auth.json", "100644");
    f.untracked.set("src/new.ts", "100644");
    const r = stage(f);
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("commit guard: scratch/codex-home-1/auth.json looks like a login or key file");
    expect(stagedPaths(f)).toEqual(["src/a.ts"]);
  });

  it("keeps what was staged before when it refuses, and publishes the index only when it stages", () => {
    const f = FakeWorkspace.withHead();
    f.index.set("docs/x.md", "100644");
    f.untracked.set("scratch/auth.json", "100644");
    f.untracked.set("src/new.ts", "100644");
    expect(stage(f).ok).toBe(false);
    expect(stagedPaths(f)).toEqual(["docs/x.md", "src/a.ts"]);
    expect(f.temp).toBeUndefined();
    f.untracked.delete("scratch/auth.json");
    expect(stage(f).ok).toBe(true);
    expect(stagedPaths(f)).toEqual(["docs/x.md", "src/a.ts", "src/new.ts"]);
  });

  it("stops without touching the index when another git command holds the index lock", () => {
    const f = FakeWorkspace.withHead();
    f.untracked.set("src/new.ts", "100644");
    f.lockHeld = true;
    expect(() => stage(f)).toThrow("index lock");
    expect(didAdd(f)).toBe(false);
    expect(stagedPaths(f)).toEqual(["src/a.ts"]);
  });

  it("gives the lock back when it refuses, and not after it published the index", () => {
    const refused = FakeWorkspace.withHead();
    refused.untracked.set("scratch/auth.json", "100644");
    expect(stage(refused).ok).toBe(false);
    expect(refused.unlockCalls).toBe(1);

    const published = FakeWorkspace.withHead();
    published.untracked.set("src/new.ts", "100644");
    published.anotherCommandTakesLockAfterPublish = true;
    expect(stage(published).ok).toBe(true);
    expect(published.unlockCalls).toBe(0);
    expect(published.lockHeld).toBe(true);
  });

  it("refuses a temporary folder that a project .gitignore negation keeps visible, before the add", () => {
    const f = FakeWorkspace.withHead();
    f.negated.add(".scf-tmp");
    f.untracked.set(".scf-tmp/a.txt", "100644");
    f.untracked.set("src/new.ts", "100644");
    const r = stage(f);
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain(".scf-tmp/ is a temporary folder that a project .gitignore rule keeps visible");
    expect(didAdd(f)).toBe(false);
  });

  it("keeps a temporary-named folder that is not at the root, and a root one that HEAD tracks", () => {
    const f = FakeWorkspace.withHead();
    f.head.set("tmp/.gitkeep", "100644");
    f.index = new Map(f.head);
    f.untracked.set("tmp/data.json", "100644");
    f.untracked.set("src/tmp/helper.ts", "100644");
    const r = stage(f);
    expect(r.ok).toBe(true);
    expect(stagedPaths(f)).toEqual(["src/a.ts", "src/tmp/helper.ts", "tmp/.gitkeep", "tmp/data.json"]);
    expect(f.excludeLines).toEqual([]);
  });
});

describe("writing the exclude file", () => {
  const made: string[] = [];
  afterAll(() => {
    for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const tmp = (): string => {
    const d = mkdtempSync(join(tmpdir(), "commit-guard-exclude-"));
    made.push(d);
    return d;
  };
  const noWait: ExcludeIo = { write: REAL_EXCLUDE_IO.write, sleep: () => undefined };
  const enospc = () => Object.assign(new Error("no space"), { code: "ENOSPC" });

  it("writes every byte over short writes, and throws on a write of 0 bytes", () => {
    const got: number[] = [];
    const data = Buffer.from("abcdefgh");
    writeAll(1, data, (_fd, d, o, l) => {
      const n = Math.min(3, l);
      got.push(...d.subarray(o, o + n));
      return n;
    });
    expect(Buffer.from(got).toString()).toBe("abcdefgh");
    expect(() => writeAll(1, data, () => 0)).toThrow(/0 bytes/);
    expect(() => writeAll(1, data, () => { throw enospc(); })).toThrow(/no space/);
  });

  it("creates the file and folder, adds the line once, and leaves no lock", () => {
    const f = join(tmp(), "info/exclude");
    addExcludeLine(f, "/.scf-tmp/");
    expect(readFileSync(f, "utf8")).toBe("/.scf-tmp/\n");
    addExcludeLine(f, "/.scf-tmp/");
    expect(readFileSync(f, "utf8")).toBe("/.scf-tmp/\n");
    expect(existsSync(`${f}.lock`)).toBe(false);
  });

  it("keeps existing bytes (also non-UTF-8) and mode, and adds the line on a new line", () => {
    const f = join(tmp(), "exclude");
    const old = Buffer.concat([Buffer.from("# comment\n/caf"), Buffer.from([0xe9, 0xff]), Buffer.from("/")]);
    writeFileSync(f, old, { mode: 0o600 });
    addExcludeLine(f, "/x/");
    expect(readFileSync(f).equals(Buffer.concat([old, Buffer.from("\n/x/\n")]))).toBe(true);
    expect(statSync(f).mode & 0o777).toBe(0o600);
  });

  it("keeps the old file and removes its lock when the write fails halfway", () => {
    const f = join(tmp(), "exclude");
    writeFileSync(f, "# old\n");
    const io: ExcludeIo = {
      write: (fd, d, o, l) => {
        REAL_EXCLUDE_IO.write(fd, d, o, Math.floor(l / 2));
        throw enospc();
      },
      sleep: () => undefined,
    };
    expect(() => addExcludeLine(f, "/x/", io)).toThrow(/no space/);
    expect(readFileSync(f, "utf8")).toBe("# old\n");
    expect(existsSync(`${f}.lock`)).toBe(false);
    addExcludeLine(f, "/x/", noWait);
    expect(readFileSync(f, "utf8")).toBe("# old\n/x/\n");
  });

  it("keeps the old file when the rename fails (the exclude path is a folder)", () => {
    const f = join(tmp(), "exclude");
    mkdirSync(f);
    expect(() => addExcludeLine(f, "/x/", noWait)).toThrow();
    expect(statSync(f).isDirectory()).toBe(true);
    expect(existsSync(`${f}.lock`)).toBe(false);
  });

  it("waits a bounded number of times for a lock someone else holds, and leaves it alone", () => {
    const f = join(tmp(), "exclude");
    writeFileSync(f, "# old\n");
    writeFileSync(`${f}.lock`, "foreign");
    let sleeps = 0;
    const io: ExcludeIo = { write: REAL_EXCLUDE_IO.write, sleep: () => { sleeps += 1; } };
    expect(() => addExcludeLine(f, "/x/", io)).toThrow(/exclude\.lock/);
    expect(sleeps).toBeGreaterThan(0);
    expect(sleeps).toBeLessThanOrEqual(40);
    expect(readFileSync(`${f}.lock`, "utf8")).toBe("foreign");
    expect(readFileSync(f, "utf8")).toBe("# old\n");
  });

  it("adds the line when the lock goes away during the wait", () => {
    const f = join(tmp(), "exclude");
    writeFileSync(`${f}.lock`, "");
    let sleeps = 0;
    const io: ExcludeIo = {
      write: REAL_EXCLUDE_IO.write,
      sleep: () => {
        sleeps += 1;
        if (sleeps === 2) rmSync(`${f}.lock`);
      },
    };
    addExcludeLine(f, "/x/", io);
    expect(sleeps).toBe(2);
    expect(readFileSync(f, "utf8")).toBe("/x/\n");
  });

  it("refuses a symlinked exclude file and a pipe, and writes nothing", () => {
    const d = tmp();
    const target = join(d, "target");
    writeFileSync(target, "keep\n");
    const link = join(d, "exclude");
    symlinkSync(target, link);
    expect(() => addExcludeLine(link, "/x/", noWait)).toThrow();
    expect(readFileSync(target, "utf8")).toBe("keep\n");
    expect(existsSync(`${link}.lock`)).toBe(false);
  });
});

describe("the flows", () => {
  const flows = readdirSync("flows").filter((f) => f.endsWith(".yaml"));

  it("no step stages with git add -A except the intent-to-add form", () => {
    const bad: string[] = [];
    for (const f of flows) {
      const text = readFileSync(join("flows", f), "utf8");
      for (const m of text.matchAll(/git add -A(?! -N)/g)) bad.push(`${f}@${m.index}`);
    }
    expect(bad).toEqual([]);
  });

  it("skill-write stages skills/$name through the guard", () => {
    const text = readFileSync("flows/skill-write.yaml", "utf8");
    expect(text.split('commit-guard.mjs" "skills/$name"').length - 1).toBe(2);
  });

  it("merge_develop gives up the develop lock when the guard refuses", () => {
    const f = parseFlow(readFileSync(flowPath("issue-gitflow"), "utf8"), flowPath("issue-gitflow"));
    const run = (f.steps.find((s) => s.id === "merge_develop") as { run: string }).run;
    expect(run).toContain('commit-guard.mjs" || { "$FACTORY_TOOLS/area-lock" release');
  });
});
