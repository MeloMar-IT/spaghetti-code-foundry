import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error a plain .mjs tool without types
import { testTarget } from "../tools/test-budget.mjs";
import { loadRepoVars } from "../src/config.js";
import {
  changedFiles, mergeAreas, newRiskyReport, parseRiskyPaths, planRiskyCheck, readRiskyReport, requiredTests, RISKY_LIMITS,
  RISKY_REPORT_MAX_BYTES, riskyGit, riskyStatus, touchedAreas, writeRiskyReport, type RiskyArea, type RiskyReport,
} from "../src/engine/risky-paths.js";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "risky-"));
  roots.push(d);
  return d;
};

const area = (name: string, paths: string[], tests: string[]) => `  - {name: ${name}, paths: [${paths.join(", ")}], chain_tests: [${tests.join(", ")}]}\n`;
const config = (...areas: string[]) => `risky_paths:\n${areas.join("")}`;
const CONFIG = config(area("core", ["src/core/"], ["tests/core.test.ts"]));

function repo(files: Record<string, string> = { ".claude-factory/config.yaml": CONFIG, "src/core/a.ts": "a\n", "other.txt": "o\n" }) {
  const dir = temp();
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, stdio: "pipe", encoding: "utf8" });
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const commit = () => {
    git("add", "-A");
    git("commit", "--allow-empty", "-m", "c");
  };
  git("init", "-b", "develop");
  for (const [path, text] of Object.entries(files)) write(path, text);
  commit();
  git("checkout", "-b", "feature/x");
  return { dir, git, write, commit, plan: () => planRiskyCheck(dir, {}) };
}

describe("parseRiskyPaths", () => {
  it("reads a valid list; no key or an empty list is nothing", () => {
    expect(parseRiskyPaths(CONFIG)).toEqual([{ name: "core", paths: ["src/core/"], chain_tests: ["tests/core.test.ts"] }]);
    for (const text of ["", "vars: {a: b}\n", "risky_paths: []\n"]) expect(parseRiskyPaths(text)).toEqual([]);
  });

  const good = { name: "core", paths: ["src/"], chain_tests: ["a.test.ts"] };
  const doc = (...areas: unknown[]) => JSON.stringify({ risky_paths: areas });
  const many = (n: number) => Array.from({ length: n }, (_, i) => `p${i}`);
  const badPaths = ["../SECRET", "/etc/SECRET", "a//SECRET", "a/./SECRET", "SECRET\u0001", "SECRET here", "SECRET$(x)", `SECRET${"x".repeat(200)}`];
  const cases: [string, string][] = [
    ...badPaths.map((bad): [string, string] => [doc({ ...good, paths: [bad] }), "risky_paths[0].paths[0]"]),
    [doc(good, { ...good, name: "two", chain_tests: ["SECRET/"] }), "risky_paths[1].chain_tests[0]"],
    [doc({ ...good, name: "SECRET name" }), "risky_paths[0].name"],
    [doc({ ...good, SECRET: 1 }), "risky_paths[0]"],
    [doc(good, good), "risky_paths[1].name"],
    [doc({ ...good, paths: [] }), "risky_paths[0].paths"],
    [doc({ ...good, chain_tests: [] }), "risky_paths[0].chain_tests"],
    [doc({ ...good, paths: "SECRET" }), "risky_paths[0].paths"],
    [doc({ ...good, paths: many(51) }), "risky_paths[0].paths"],
    [doc({ ...good, chain_tests: many(21) }), "risky_paths[0].chain_tests"],
    [doc(...many(31).map((name) => ({ ...good, name }))), "risky_paths"],
    ["risky_paths: SECRET\n", "risky_paths"],
    ["risky_paths: null\n", "risky_paths"],
    ["risky_paths:\n", "risky_paths"],
    ["risky_paths: [SECRET\n", "(file)"],
    ["- SECRET\n", "(file)"],
  ];
  it.each(cases)("refuses %s and names the field, not the value", (text, field) => {
    let message = "";
    try {
      parseRiskyPaths(text);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message.split(" ")[0]).toBe(field);
    expect(message).not.toContain("SECRET");
  });

  it("leaves loadRepoVars as it was", () => {
    const { dir } = repo({ ".claude-factory/config.yaml": `vars: {test_cmd: npm test}\n${CONFIG}` });
    expect(loadRepoVars(dir)).toEqual({ test_cmd: "npm test" });
  });
});

describe("merging and matching", () => {
  const a: RiskyArea = { name: "a", paths: ["src/a"], chain_tests: ["t1"] };
  const b: RiskyArea = { name: "b", paths: ["lib/"], chain_tests: ["t1", "t2"] };
  it("builds the union by name, matches by prefix and lists a shared test once", () => {
    const merged = mergeAreas([a, b], [{ name: "a", paths: ["src/a", "x/"], chain_tests: ["t3"] }]);
    expect(merged[0]).toEqual({ name: "a", paths: ["src/a", "x/"], chain_tests: ["t1", "t3"] });
    expect(touchedAreas(merged, ["docs/y"])).toEqual([]);
    const touched = touchedAreas([a, b], ["src/a-cli.ts", "lib/z", "src/b"]);
    expect(touched).toEqual([{ name: "a", changed: ["src/a-cli.ts"], paths: ["src/a"] }, { name: "b", changed: ["lib/z"], paths: ["lib/"] }]);
    expect(requiredTests([a, b], touched)).toEqual([{ file: "t1", areas: ["a", "b"] }, { file: "t2", areas: ["b"] }]);
  });
});

describe("the prefixes in a report", () => {
  it("keeps every matched prefix of the three configs, more than one config allows", () => {
    const list = (head: string) => [{ name: "a", paths: Array.from({ length: RISKY_LIMITS.paths }, (_, i) => `${head}${i}/`), chain_tests: ["t"] }];
    const areas = mergeAreas(list("base"), list("head"), list("work"));
    const touched = touchedAreas(areas, areas[0]!.paths.map((p) => `${p}f`));
    const dir = temp();
    writeRiskyReport(dir, newRiskyReport({ status: "check", notes: [], blocked: false, touched, tests: [] }));
    expect(readRiskyReport(dir)!.areas[0]!.paths).toHaveLength(3 * RISKY_LIMITS.paths);
  });

  it("still reads a report of an older tool, without paths", () => {
    const dir = temp();
    writeFileSync(join(dir, "risky-check.json"), JSON.stringify({ version: 1, status: "ok", notes: [], blocked: false, areas: [{ name: "a", changed: ["x"], more: 0 }], tests: [] }));
    expect(readRiskyReport(dir)?.areas).toEqual([{ name: "a", changed: ["x"], more: 0 }]);
  });
});

describe("planRiskyCheck", () => {
  const tests = (p: ReturnType<typeof planRiskyCheck>) => p.tests.map((t) => t.file);

  it("keeps an area and a test that the story removed", () => {
    const r = repo();
    r.write(".claude-factory/config.yaml", "vars: {}\n");
    r.commit();
    r.write("src/core/a.ts", "b\n");
    expect(tests(r.plan())).toEqual(["tests/core.test.ts"]);
    const s = repo();
    s.write(".claude-factory/config.yaml", config(area("core", ["src/core/"], ["tests/other.test.ts"])));
    s.write("src/core/a.ts", "b\n");
    expect(tests(s.plan())).toEqual(["tests/core.test.ts", "tests/other.test.ts"]);
    rmSync(join(s.dir, ".claude-factory"), { recursive: true });
    expect(tests(s.plan())).toEqual(["tests/core.test.ts"]);
  });

  it("gives none when no risky path is touched, or none is configured", () => {
    const r = repo();
    r.write("other.txt", "changed\n");
    expect(r.plan()).toMatchObject({ status: "none", tests: [] });
    expect(repo({ "a.txt": "a" }).plan()).toMatchObject({ status: "none", blocked: false });
  });

  it("fails on an invalid config at the base or at HEAD", () => {
    const atBase = repo({ ".claude-factory/config.yaml": "risky_paths: null\n" });
    atBase.write(".claude-factory/config.yaml", CONFIG);
    atBase.commit();
    expect(atBase.plan()).toMatchObject({ status: "cannot-check", blocked: true });
    const atHead = repo();
    atHead.write(".claude-factory/config.yaml", "risky_paths: nope\n");
    atHead.commit();
    atHead.write(".claude-factory/config.yaml", CONFIG);
    expect(atHead.plan()).toMatchObject({ status: "cannot-check", blocked: true });
  });

  it("never passes an invalid or linked working-tree config", () => {
    const r = repo();
    r.write(".claude-factory/config.yaml", "risky_paths: null\n");
    // the changed config file itself is in no risky path: still not "none"
    expect(r.plan()).toMatchObject({ status: "cannot-check", blocked: true });
    r.write("src/core/a.ts", "b\n");
    expect(r.plan()).toMatchObject({ status: "check", blocked: true });
    const s = repo();
    s.write("elsewhere.yaml", CONFIG);
    rmSync(join(s.dir, ".claude-factory/config.yaml"));
    symlinkSync("../elsewhere.yaml", join(s.dir, ".claude-factory/config.yaml"));
    expect(s.plan().blocked).toBe(true);
  });

  it("prefers origin/develop, and copes with no base", () => {
    const r = repo();
    const first = r.git("rev-parse", "HEAD").trim();
    r.write("src/core/a.ts", "b\n");
    r.commit();
    r.git("update-ref", "refs/remotes/origin/develop", "HEAD");
    expect(r.plan()).toMatchObject({ status: "none", base: r.git("rev-parse", "HEAD").trim() });
    r.git("update-ref", "-d", "refs/remotes/origin/develop");
    expect(r.plan().base).toBe(first);
    r.git("branch", "-D", "develop");
    expect(r.plan().status).toBe("cannot-check");
    const bare = repo({ "a.txt": "a" });
    bare.git("branch", "-D", "develop");
    expect(bare.plan()).toMatchObject({ status: "none", notes: [expect.stringContaining("no merge base")] });
  });

  it("counts untracked, unstaged, staged and committed changes, renames, deletions and changes taken back", () => {
    const r = repo({ "u.txt": "u", "s.txt": "staged rename", "c.txt": "committed rename", "d.txt": "d", "back.txt": "old" });
    const base = r.git("rev-parse", "HEAD").trim();
    r.git("mv", "c.txt", "c2.txt");
    r.write("back.txt", "new");
    r.commit();
    r.write("back.txt", "old");
    r.git("add", "back.txt");
    r.git("mv", "s.txt", "s2.txt");
    rmSync(join(r.dir, "d.txt"));
    r.write("u.txt", "changed");
    r.write("n.txt", "new");
    expect(changedFiles(riskyGit(r.dir), base)).toEqual(["back.txt", "c.txt", "c2.txt", "d.txt", "n.txt", "s.txt", "s2.txt", "u.txt"]);
  });
});

describe("the report", () => {
  const long = (n: number, head: string) => head + "x".repeat(n - head.length);
  /** The largest report one valid config can lead to. */
  function largest(): RiskyReport {
    const names = Array.from({ length: RISKY_LIMITS.areas }, (_, i) => long(RISKY_LIMITS.name, `a${i}-`));
    const control = "\u0001".repeat(RISKY_LIMITS.text);
    const report = newRiskyReport({
      status: "check", base: "a".repeat(64), head: "b".repeat(64), blocked: false,
      notes: Array<string>(RISKY_LIMITS.notes).fill(control),
      touched: names.map((name) => ({ name, changed: Array<string>(RISKY_LIMITS.listed + 5).fill(control), paths: Array<string>(3 * RISKY_LIMITS.paths).fill("p".repeat(RISKY_LIMITS.path)) })),
      tests: Array.from({ length: RISKY_LIMITS.areas * RISKY_LIMITS.tests }, (_, i) => ({ file: long(RISKY_LIMITS.path, `t${i}/`), areas: names })),
    });
    for (const t of report.tests) t.detail = control;
    return report;
  }

  it("holds the largest valid report and reads it back, with no temp file left", () => {
    const dir = temp();
    writeRiskyReport(dir, largest());
    expect(readFileSync(join(dir, "risky-check.json")).length).toBeLessThanOrEqual(RISKY_REPORT_MAX_BYTES);
    expect(readRiskyReport(dir)).toEqual(largest());
    expect(readdirSync(dir)).toEqual(["risky-check.json"]);
  });

  it("is refused by writer and reader when over the limit", () => {
    const dir = temp();
    const report = largest();
    for (const t of report.tests) t.file = "\u0001".repeat(RISKY_LIMITS.path);
    for (const t of report.tests) t.areas = t.areas.map(() => "\u0001".repeat(RISKY_LIMITS.name));
    expect(() => writeRiskyReport(dir, report)).toThrow(/too large/);
    expect(existsSync(join(dir, "risky-check.json"))).toBe(false);
    writeFileSync(join(dir, "risky-check.json"), JSON.stringify(largest()) + " ".repeat(RISKY_REPORT_MAX_BYTES));
    expect(readRiskyReport(dir)).toBeUndefined();
  });

  const statuses: [RiskyReport["tests"][number]["result"][], boolean, string][] = [
    [[], false, "none"],
    [[], true, "cannot-check"],
    [["passed"], false, "ok"],
    [["passed"], true, "cannot-check"],
    [["passed", "no-proof"], false, "cannot-check"],
    [["failed", "no-proof"], false, "missing"],
    [["passed", "not-run"], false, "missing"],
    [["failed", "no-slot"], false, "cannot-check"],
    [["not-run", "timeout"], false, "cannot-check"],
    [["passed", "pending"], false, "cannot-check"],
  ];
  it.each(statuses)("gives %j (blocked %s) the status %s", (results, blocked, status) => {
    const tests = results.map((result) => ({ file: "f", areas: [], result, detail: "" }));
    expect(riskyStatus({ tests, blocked })).toBe(status);
  });
});

describe("this repository's config", () => {
  it("has the seven areas, and every chain test is a test file that exists", () => {
    const areas = parseRiskyPaths(readFileSync(".claude-factory/config.yaml", "utf8"));
    expect(areas.map((a) => a.name)).toEqual(["self-update", "supervisor", "release-flow", "monitor", "test-slots", "sign-in", "queue"]);
    for (const file of areas.flatMap((a) => a.chain_tests)) {
      expect(existsSync(file), file).toBe(true);
      expect(testTarget(file), file).toBeDefined();
    }
    for (const file of ["src/server/api-credentials.ts", "src/server/server.ts"]) expect(touchedAreas(areas, [file]).map((a) => a.name)).toEqual(["sign-in"]);
  });

  it("is not ignored by git", () => {
    expect(() => execFileSync("git", ["check-ignore", "--no-index", "-q", ".claude-factory/config.yaml"], { stdio: "pipe" })).toThrow();
  });
});
