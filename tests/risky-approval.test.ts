import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  approve, checkApproval, codeFingerprint, configuredAreas, isCodeFile, isDocName, markStale, MERGE_CONFLICTS_FILE, readApproval, readStale, RISKY_APPROVAL_FILE, RISKY_STALE_FILE,
} from "../src/engine/risky-approval.js";
import { cleanup, project } from "./helpers/risky.js";

afterAll(cleanup);

// The approval of a story and what makes it out of date (#1130), in a real git repository: the project() helper makes a feature
// branch with an uncommitted change in the risky path src/.
const setup = (o: Parameters<typeof project>[0] = {}) => {
  const p = project(o);
  mkdirSync(p.runDir, { recursive: true });
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(p.dir, path)), { recursive: true });
    writeFileSync(join(p.dir, path), text);
  };
  const check = (mode: "tree" | "events" | "stale") => checkApproval(p.dir, p.runDir, mode, { FACTORY_VAR_DEVELOP_BRANCH: "develop" });
  return { ...p, write, check };
};

describe("isDocName / isCodeFile", () => {
  it.each(["README.md", "docs/USER_GUIDE.md", "docs/img/a.png", "src/NOTES.txt", "CHANGELOG", "LICENSE", "guide.mdx", "a/b/c.rst"])("%s is documentation", (name) => {
    expect(isDocName(name)).toBe(true);
    expect(isCodeFile(name, [])).toBe(false);
  });
  it.each(["src/a.ts", "scripts/build-flows.mjs", "flows/x.yaml", ".claude-factory/config.yaml", "docs.ts", "mydocs/a.ts", "package.json"])("%s is code", (name) => {
    expect(isDocName(name)).toBe(false);
    expect(isCodeFile(name, [])).toBe(true);
  });
  it("a file that a risky path names is code, also when it is a document", () => {
    const areas = [{ name: "core", paths: ["src/rules/"], chain_tests: ["a.test.js"] }];
    expect(isCodeFile("src/rules/README.md", areas)).toBe(true);
    expect(isCodeFile("src/other/README.md", areas)).toBe(false);
  });
});

describe("the approval and the code fingerprint", () => {
  it("a documentation change does not change the fingerprint, a code change does", () => {
    const p = setup();
    const areas = configuredAreas(p.dir);
    const before = codeFingerprint(p.dir, areas);
    expect(before).toMatch(/^[0-9a-f]{64}$/);
    p.write("docs/GUIDE.md", "words");
    p.write("README.md", "more words");
    expect(codeFingerprint(p.dir, areas)).toBe(before);
    p.write("src/changed.txt", "y");
    expect(codeFingerprint(p.dir, areas)).not.toBe(before);
  });

  it("an ignored file, a new code file and a deleted code file are seen as git sees them", () => {
    const p = setup();
    const areas = configuredAreas(p.dir);
    const before = codeFingerprint(p.dir, areas);
    p.write("node_modules/x.js", "ignored");
    expect(codeFingerprint(p.dir, areas)).toBe(before);
    p.write("lib/new.ts", "n");
    const withNew = codeFingerprint(p.dir, areas);
    expect(withNew).not.toBe(before);
    execFileSync("rm", [join(p.dir, "lib", "new.ts")]);
    expect(codeFingerprint(p.dir, areas)).toBe(before);
  });

  it("does not change the real index", () => {
    const p = setup();
    const status = () => execFileSync("git", ["status", "--porcelain"], { cwd: p.dir, encoding: "utf8" });
    const before = status();
    codeFingerprint(p.dir, configuredAreas(p.dir));
    expect(status()).toBe(before);
    expect(execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: p.dir, encoding: "utf8" })).toBe("");
  });

  it("approve records the fingerprint and clears the list of repaired files", () => {
    const p = setup();
    writeFileSync(join(p.runDir, RISKY_STALE_FILE), "src/old.ts\n");
    approve(p.dir, p.runDir);
    expect(readApproval(p.runDir)).toBe(codeFingerprint(p.dir, configuredAreas(p.dir)));
    expect(existsSync(join(p.runDir, RISKY_STALE_FILE))).toBe(false);
  });

  it("an approval file that is not valid is no approval", () => {
    const p = setup();
    for (const text of ["", "not json", '{"version":2,"tree":"' + "a".repeat(64) + '"}', '{"version":1,"tree":"short"}', "[]"]) {
      writeFileSync(join(p.runDir, RISKY_APPROVAL_FILE), text);
      expect(readApproval(p.runDir), text).toBeUndefined();
    }
  });
});

describe("checkApproval: tree (before a commit)", () => {
  it("is ok when the change touches no risky path, whatever the approval", () => {
    const p = setup({ config: "risky_paths:\n  - {name: other, paths: [lib/], chain_tests: [a.test.js]}\n" });
    expect(p.check("tree").verdict).toBe("ok");
  });

  it("asks for a recheck when there is no approval", () => {
    const p = setup();
    const r = p.check("tree");
    expect(r.verdict).toBe("recheck");
    expect(r.detail).toContain("no reliability approval");
  });

  it("is ok right after the approval, and when only documentation changed since", () => {
    const p = setup();
    approve(p.dir, p.runDir);
    expect(p.check("tree").verdict).toBe("ok");
    p.write("docs/CHANGELOG.md", "a line");
    p.write("docs/USER_GUIDE.md", "a chapter");
    expect(p.check("tree")).toMatchObject({ verdict: "ok", detail: "the code is the approved code" });
  });

  it("asks for a recheck when code changed after the approval (a fix of the failing tests)", () => {
    const p = setup();
    approve(p.dir, p.runDir);
    p.write("src/changed.txt", "fixed");
    const r = p.check("tree");
    expect(r.verdict).toBe("recheck");
    expect(r.detail).toContain("changed after the approval");
    expect(r.detail).toContain("core");
  });

  it("a code change outside the risky paths also needs a recheck once the story touches a risky path", () => {
    const p = setup();
    approve(p.dir, p.runDir);
    p.write("lib/other.ts", "x");
    expect(p.check("tree").verdict).toBe("recheck");
  });

  it("a new approval takes the changed code in", () => {
    const p = setup();
    approve(p.dir, p.runDir);
    p.write("src/changed.txt", "fixed");
    approve(p.dir, p.runDir);
    expect(p.check("tree").verdict).toBe("ok");
  });

  it("cannot check when the config is not valid", () => {
    const p = setup({ config: "risky_paths: nope\n" });
    expect(p.check("tree").verdict).toBe("cannot-check");
  });
});

describe("markStale and checkApproval: events and stale (before develop is pushed)", () => {
  const stage = (p: ReturnType<typeof setup>, path: string, text: string) => {
    p.write(path, text);
    execFileSync("git", ["add", "-A"], { cwd: p.dir });
  };

  it("a staged code file is noted, a staged document is not", () => {
    const p = setup();
    approve(p.dir, p.runDir);
    execFileSync("git", ["add", "-A"], { cwd: p.dir });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@e", "commit", "-qm", "story"], { cwd: p.dir });
    stage(p, "docs/GUIDE.md", "words");
    expect(markStale(p.dir, p.runDir, "staged")).toEqual([]);
    expect(existsSync(join(p.runDir, RISKY_STALE_FILE))).toBe(false);
    stage(p, "src/fix.ts", "fix");
    expect(markStale(p.dir, p.runDir, "staged")).toEqual(["src/fix.ts"]);
    expect(readStale(p.runDir)).toEqual(["src/fix.ts"]);
  });

  it("the files in conflict are noted: code counts, documentation does not, odd names are dropped", () => {
    const p = setup();
    writeFileSync(join(p.runDir, MERGE_CONFLICTS_FILE), "docs/CHANGELOG.md\nsrc/a.ts\n../escape.ts\nsrc/b c.ts\n\n");
    expect(markStale(p.dir, p.runDir, "conflicts")).toEqual(["src/a.ts"]);
    writeFileSync(join(p.runDir, MERGE_CONFLICTS_FILE), "docs/CHANGELOG.md\n");
    expect(markStale(p.dir, p.runDir, "conflicts")).toEqual([]);
    expect(readStale(p.runDir)).toEqual(["src/a.ts"]);
  });

  it("a repair after the approval asks for a recheck in events and stale modes, with the files named", () => {
    const p = setup();
    approve(p.dir, p.runDir);
    expect(p.check("events").verdict).toBe("ok");
    expect(p.check("stale").verdict).toBe("ok");
    writeFileSync(join(p.runDir, MERGE_CONFLICTS_FILE), "src/a.ts\n");
    markStale(p.dir, p.runDir, "conflicts");
    for (const mode of ["events", "stale"] as const) {
      const r = p.check(mode);
      expect(r.verdict, mode).toBe("recheck");
      expect(r.detail, mode).toContain("src/a.ts");
    }
  });

  it("a new approval ends the recheck", () => {
    const p = setup();
    approve(p.dir, p.runDir);
    writeFileSync(join(p.runDir, MERGE_CONFLICTS_FILE), "src/a.ts\n");
    markStale(p.dir, p.runDir, "conflicts");
    approve(p.dir, p.runDir);
    expect(p.check("events").verdict).toBe("ok");
  });

  it("a repair in a story that touches no risky path needs nothing", () => {
    const p = setup({ config: "risky_paths:\n  - {name: other, paths: [lib/], chain_tests: [a.test.js]}\n" });
    writeFileSync(join(p.runDir, RISKY_STALE_FILE), "src/a.ts\n");
    expect(p.check("events").verdict).toBe("ok");
  });

  it("events: a risky change with no approval at all (a resumed run) asks for a recheck; stale does not", () => {
    const p = setup();
    expect(p.check("events")).toMatchObject({ verdict: "recheck" });
    expect(p.check("events").detail).toContain("no reliability approval");
    expect(p.check("stale").verdict).toBe("ok");
  });

  it("cannot check when the config is not valid", () => {
    const p = setup({ config: "risky_paths: nope\n" });
    for (const mode of ["tree", "events", "stale"] as const) expect(p.check(mode).verdict, mode).toBe("cannot-check");
  });
});

describe("tools/risky-approval.mjs", () => {
  const tool = resolve("tools/risky-approval.mjs");
  const run = (p: ReturnType<typeof setup>, ...args: string[]) => {
    const r = spawnSync(process.execPath, [tool, ...args], { cwd: p.dir, encoding: "utf8", env: { ...process.env, FACTORY_VAR_DEVELOP_BRANCH: "develop" } });
    return { status: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
  };

  it("approve, check and mark-stale with their exit codes", () => {
    const p = setup();
    expect(run(p, "check", p.runDir, "tree")).toMatchObject({ status: 1, out: expect.stringContaining("RISKY_APPROVAL: recheck") });
    expect(run(p, "approve", p.runDir)).toEqual({ status: 0, out: "RISKY_APPROVAL: recorded", err: "" });
    expect(run(p, "check", p.runDir, "tree")).toMatchObject({ status: 0, out: expect.stringContaining("RISKY_APPROVAL: ok") });
    writeFileSync(join(p.runDir, MERGE_CONFLICTS_FILE), "src/a.ts\n");
    expect(run(p, "mark-stale", p.runDir, "conflicts").out).toMatch(/^RISKY_STALE: 1 code file\(s\) repaired after the approval, for example src\/a\.ts$/);
    expect(run(p, "check", p.runDir, "events").status).toBe(1);
    expect(run(p, "approve", p.runDir).status).toBe(0);
    expect(run(p, "mark-stale", p.runDir, "staged").out).toBe("RISKY_STALE: none");
    expect(readFileSync(join(p.runDir, RISKY_APPROVAL_FILE), "utf8")).toMatch(/"version":1/);
  });

  it("exit 3 when it cannot check, exit 2 for bad usage", () => {
    const p = setup({ config: "risky_paths: nope\n" });
    expect(run(p, "check", p.runDir, "tree")).toMatchObject({ status: 3, out: expect.stringContaining("RISKY_APPROVAL: cannot-check") });
    for (const args of [[], ["check"], ["check", p.runDir], ["check", p.runDir, "weird"], ["approve", p.runDir, "x"], ["mark-stale", p.runDir, "tree"], ["nope", p.runDir]]) {
      expect(run(p, ...args).status, args.join(" ")).toBe(2);
    }
  });
});
