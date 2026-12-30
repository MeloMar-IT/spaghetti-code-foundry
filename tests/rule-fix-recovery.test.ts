import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { RestoreError, ruleFix } from "../tools/rule-fix.mjs";
import { checkManifest } from "../tools/rule-fix-state.mjs";

// Recovery of a formatter step that was stopped halfway (#2064). Most cases call ruleFix on a git repository copied from one template,
// with a fake command runner: the fake throws (or returns a failed status) where a kill or a failure would stop the formatter, and the
// files it leaves are the ones a kill would leave. One case runs a real formatter process (a failing one), and the manifest checker
// is tested alone. The git repository is built once per file; each case copies it.
// test-budget: about 6 s on a quiet machine; each case runs several git commands on its copy.
const roots: string[] = [];
let shared = "";
beforeAll(() => {
  shared = mkdtempSync(join(realpathSync(tmpdir()), "rule-fix-shared-"));
  const repo = join(shared, "template");
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src", "a.js"), "const a = 1;\n");
  writeFileSync(join(repo, "other.js"), "const o = 1;\n");
  git(repo, "init", "-q", "-b", "develop");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "one");
});
afterAll(() => {
  rmSync(shared, { recursive: true, force: true });
});
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const gitEnv = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", env: { ...process.env, ...gitEnv } });
const STORY = "const  a  =  1;\n";
const FINDING = { id: "T1", sources: ["static"], severity: "high", text: "static checks failed: exit 1", blocking: true };
const env = { FACTORY_VAR_STATIC_CHECK_CMD: "lint", FACTORY_VAR_TEST_CMD: "off" };
// a process group id that no process has (the default liveness check finds it gone)
const FAKE_PID = 999999999; // nine digits at most: the tool reads a pid file of 1 to 9 digits (real pids have 7 at most)

type Mode = "kill" | "bad" | "idle" | "lintThrows";
type Hooks = { afterRestore?: () => void; afterIndex?: () => void; beforeManifest?: () => void };
type Opts = { hooks?: Hooks; groupAlive?: (pid: number) => boolean; fmtResult?: { status: number; timedOut: boolean } };

/** The damage a formatter leaves: the story file emptied, a committed file changed and staged, a new file made. */
function damage(repo: string) {
  writeFileSync(join(repo, "src", "a.js"), "");
  appendFileSync(join(repo, "other.js"), "// formatted\n");
  git(repo, "add", "other.js");
  writeFileSync(join(repo, "created.js"), "made by the formatter\n");
}

function setup() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "rule-fix-rec-"));
  roots.push(root);
  const repo = join(root, "repo");
  const runDir = join(root, "run");
  cpSync(join(shared, "template"), repo, { recursive: true });
  mkdirSync(runDir);
  writeFileSync(join(repo, "src", "a.js"), STORY);
  writeFileSync(join(runDir, "findings.json"), JSON.stringify({ version: 1, collect: { cause: "tests", findings: [FINDING] } }, null, 2) + "\n");
  const pending = join(runDir, "rule-fix-pending");
  const otherIndex = git(repo, "ls-files", "-s", "other.js");
  const go = (mode: Mode, opts: Opts = {}) =>
    ruleFix(env, runDir, repo, {
      detect: (kind) => (kind === "format" ? "fmt" : ""),
      hooks: opts.hooks,
      // the fake formatter has no real process group: the liveness check is a fake too (the real check is tested in rule-fix-restart.test.ts)
      groupAlive: opts.groupAlive ?? (() => false),
      run: async (cmd, o) => {
        if (cmd === "fmt" && (mode === "kill" || mode === "bad")) {
          o.onStart?.(FAKE_PID);
          damage(repo);
          if (mode === "kill") throw new Error("killed");
          return opts.fmtResult ?? { status: 1, timedOut: false };
        }
        if (cmd === "lint" && mode === "lintThrows") throw new Error("lint boom");
        return { status: cmd === "lint" ? 1 : 0, timedOut: false };
      },
    });
  const interrupted = async () => {
    await expect(go("kill")).rejects.toThrow("killed");
  };
  const read = (p: string) => readFileSync(join(repo, p), "utf8");
  const manifest = () => JSON.parse(readFileSync(join(pending, "manifest.json"), "utf8")) as Record<string, unknown> & { files: Array<{ path: string }>; paths: string[] };
  const putManifest = (m: unknown) => writeFileSync(join(pending, "manifest.json"), typeof m === "string" ? m : JSON.stringify(m));
  // the index and the tree are as at HEAD: nothing is staged (`git diff --cached` is empty)
  const stagedClean = () => git(repo, "write-tree").trim() === git(repo, "rev-parse", "HEAD^{tree}").trim();
  const expectClean = () => {
    expect(read("src/a.js")).toBe(STORY);
    expect(read("other.js")).toBe("const o = 1;\n");
    expect(git(repo, "ls-files", "-s", "other.js")).toBe(otherIndex);
    expect(stagedClean()).toBe(true);
    expect(existsSync(join(repo, "created.js"))).toBe(false);
    expect(existsSync(pending)).toBe(false);
  };
  const expectRecovered = (text: string) => {
    expect(text).toContain("an interrupted formatter run was found");
    expectClean();
  };
  return { repo, runDir, pending, go, interrupted, read, manifest, putManifest, expectClean, expectRecovered };
}

describe("a formatter step that was stopped", () => {
  it("a formatter stopped mid-write: the next run puts the story's file back", async () => {
    const s = setup();
    await s.interrupted();
    expect(existsSync(join(s.pending, "manifest.json"))).toBe(true);
    expect(existsSync(join(s.pending, "0"))).toBe(true);
    expect(readFileSync(join(s.pending, "formatter.pid"), "utf8")).toBe(`${FAKE_PID}\n`);
    expect(existsSync(join(s.runDir, "rule-fix-before"))).toBe(false);
    expect(s.read("src/a.js")).toBe(""); // the damage is on disk
    const r = await s.go("idle");
    s.expectRecovered(r.text);
    expect(r.text.trimEnd().split("\n").at(-1)).toBe("NEXT: fix");
  });

  it("a stop during the recovery keeps the record; the next call gives the same result", async () => {
    const s = setup();
    await s.interrupted();
    await expect(
      s.go("idle", {
        hooks: {
          afterRestore: () => {
            throw new Error("stopped");
          },
        },
      }),
    ).rejects.toBeInstanceOf(RestoreError);
    expect(existsSync(join(s.pending, "manifest.json"))).toBe(true);
    s.expectRecovered((await s.go("idle")).text);
  });

  it("a stop during the index update keeps the record; the next call gives the same result", async () => {
    const s = setup();
    await s.interrupted();
    await expect(
      s.go("idle", {
        hooks: {
          afterIndex: () => {
            throw new Error("stopped");
          },
        },
      }),
    ).rejects.toBeInstanceOf(RestoreError);
    expect(existsSync(join(s.pending, "manifest.json"))).toBe(true);
    expect(s.read("src/a.js")).toBe(STORY);
    s.expectRecovered((await s.go("idle")).text);
  });

  it("a write that fails while the record is made leaves no manifest, and the formatter is not run", async () => {
    const s = setup();
    const r = await s.go("kill", {
      hooks: {
        beforeManifest: () => {
          throw new Error("disk full");
        },
      },
    });
    expect(r.text).toContain("could not be saved");
    expect(existsSync(join(s.pending, "manifest.json"))).toBe(false);
    expect(existsSync(join(s.pending, "manifest.json.tmp"))).toBe(false);
    expect(existsSync(join(s.runDir, "rule-fix-before"))).toBe(false);
    expect(s.read("src/a.js")).toBe(STORY);
  });

  it("a copy with the wrong content stops the run before anything is written", async () => {
    const s = setup();
    await s.interrupted();
    writeFileSync(join(s.pending, "0"), "tampered\n");
    await expect(s.go("idle")).rejects.toBeInstanceOf(RestoreError);
    expect(s.read("src/a.js")).toBe("");
    expect(s.read("other.js")).toBe("const o = 1;\n// formatted\n");
    expect(existsSync(join(s.repo, "created.js"))).toBe(true);
    expect(existsSync(join(s.pending, "manifest.json"))).toBe(true);
    expect(existsSync(join(s.pending, "0"))).toBe(true);
  });

  it.each([
    ["an unknown version", (m: { version: number }) => ({ ...m, version: 2 })],
    ["a path under .git", (m: { files: Array<{ path: string }>; paths: string[] }) => ({ ...m, paths: [".git/config"], files: [{ ...m.files[0], path: ".git/config" }] })],
    ["a path under .GIT (another letter case)", (m: { files: Array<{ path: string }>; paths: string[] }) => ({ ...m, paths: [".GIT/config"], files: [{ ...m.files[0], path: ".GIT/config" }] })],
    ["a story path missing from the files", (m: { files: unknown[] }) => ({ ...m, files: [] })],
    ["bad JSON", () => "{not json"],
  ])("a damaged record (%s) stops the run and changes nothing", async (_name, mutate) => {
    const s = setup();
    await s.interrupted();
    const index = git(s.repo, "ls-files", "-s");
    s.putManifest(mutate(s.manifest() as never));
    await expect(s.go("idle")).rejects.toBeInstanceOf(RestoreError);
    expect(s.read("src/a.js")).toBe("");
    expect(git(s.repo, "ls-files", "-s")).toBe(index);
    expect(existsSync(join(s.pending, "0"))).toBe(true);
  });

  it.each([
    ["findings.json was rewritten", (s: ReturnType<typeof setup>) => writeFileSync(join(s.runDir, "findings.json"), JSON.stringify({ version: 1, collect: { cause: "x", findings: [] } }))],
    ["a new commit was made", (s: ReturnType<typeof setup>) => git(s.repo, "commit", "-q", "--allow-empty", "-m", "later")],
    [
      "findings.json cannot be read",
      (s: ReturnType<typeof setup>) => {
        rmSync(join(s.runDir, "findings.json"));
        mkdirSync(join(s.runDir, "findings.json"));
      },
    ],
  ])("a record that does not match the run is not applied (%s)", async (_name, change) => {
    const s = setup();
    await s.interrupted();
    change(s);
    const error: unknown = await s.go("idle").then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(RestoreError);
    expect((error as Error).message).toContain("rule-fix-pending/");
    expect(s.read("src/a.js")).toBe("");
    expect(existsSync(join(s.pending, "manifest.json"))).toBe(true);
    expect(existsSync(join(s.pending, "0"))).toBe(true);
  });

  it("a formatter whose process group is still alive: nothing is restored and the record stays", async () => {
    const s = setup();
    await s.interrupted();
    const error: unknown = await s.go("idle", { groupAlive: () => true }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(RestoreError);
    expect((error as Error).message).toContain("may still be running");
    expect(s.read("src/a.js")).toBe("");
    expect(existsSync(join(s.pending, "manifest.json"))).toBe(true);
  });

  it("a formatter pid file that holds no pid: nothing is restored and the record stays", async () => {
    const s = setup();
    await s.interrupted();
    writeFileSync(join(s.pending, "formatter.pid"), "");
    await expect(s.go("idle")).rejects.toBeInstanceOf(RestoreError);
    expect(s.read("src/a.js")).toBe("");
    expect(existsSync(join(s.pending, "manifest.json"))).toBe(true);
  });

  it("an old run folder (copies in rule-fix-before, no pending record) triggers no recovery", async () => {
    const s = setup();
    mkdirSync(join(s.runDir, "rule-fix-before"));
    writeFileSync(join(s.runDir, "rule-fix-before", "0"), "old copy\n");
    const r = await s.go("idle");
    expect(r.text).not.toContain("interrupted");
    expect(r.text).toContain("rule_fix: formatter: fmt");
    expect(readFileSync(join(s.runDir, "rule-fix-before", "0"), "utf8")).toBe("old copy\n");
    expect(existsSync(s.pending)).toBe(false);
  });

  it("a stop after the formatter's files were put back leaves no record, and the next call recovers nothing", async () => {
    const s = setup();
    await expect(s.go("lintThrows")).rejects.toThrow("lint boom");
    expect(existsSync(join(s.pending, "manifest.json"))).toBe(false);
    const r = await s.go("idle");
    expect(r.text).not.toContain("interrupted");
  });
});

describe("a formatter that ends unsuccessfully", () => {
  it.each([
    ["exits 1", { status: 1, timedOut: false }],
    ["times out", { status: 124, timedOut: true }],
  ])("%s: the story's files go back to the saved state in the same call, and the record is removed", async (_name, fmtResult) => {
    const s = setup();
    const r = await s.go("bad", { fmtResult });
    expect(r.text).toContain("rule_fix: formatter");
    expect(existsSync(s.pending)).toBe(false);
    s.expectClean();
  });

  it("a real formatter process that exits 1 after damaging the story file: the file is put back", async () => {
    const s = setup();
    // no run seam: the real command runner starts the formatter and the static check as shell commands
    const cmd = `node -e "require('fs').writeFileSync('src/a.js','');process.exit(1)"`;
    const r = await ruleFix(
      { FACTORY_VAR_STATIC_CHECK_CMD: 'node -e "process.exit(1)"', FACTORY_VAR_TEST_CMD: "off" },
      s.runDir,
      s.repo,
      { detect: (kind) => (kind === "format" ? cmd : "") },
    );
    expect(r.text).toContain("rule_fix: the formatter exited 1");
    expect(s.read("src/a.js")).toBe(STORY);
    expect(existsSync(s.pending)).toBe(false);
  });
});

describe("checkManifest", () => {
  const good = () => ({
    version: 1,
    id: "0123456789ab",
    head: "a".repeat(40),
    findings: "none",
    paths: ["src/a.js"],
    index: { copy: "index", sha256: "b".repeat(64) },
    files: [{ path: "src/a.js", exists: true, mode: 0o644, copy: "0", sha256: "c".repeat(64) }],
  });
  const withPath = (p: string) => ({ ...good(), paths: [p], files: [{ ...good().files[0], path: p }] });

  it("accepts a good manifest and gives a reason for each bad one", () => {
    expect(checkManifest(good())).toBe("");
    expect(checkManifest(withPath("../x"))).toContain("not allowed");
    expect(checkManifest(withPath("/etc/x"))).toContain("not allowed");
    expect(checkManifest(withPath(".git/hooks/x"))).toContain("not allowed");
    expect(checkManifest(withPath(".GIT/config"))).toContain("not allowed");
    expect(checkManifest(withPath(".Git/config"))).toContain("not allowed");
    expect(checkManifest({ ...good(), files: [{ ...good().files[0], copy: "../0" }] })).toContain("copy name");
    expect(checkManifest({ ...good(), paths: ["src/a.js", "src/a.js"] })).toContain("twice");
    expect(checkManifest({ ...good(), files: [{ path: "src/a.js", exists: true, mode: 0o644, copy: "0" }] })).toContain("hash");
    expect(checkManifest({ ...good(), version: 2 })).toContain("version");
  });
});
