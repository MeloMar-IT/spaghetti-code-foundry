import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error -- plain JavaScript tool, no types
import { keepSizes, markerSize, parseRules, sourceFileOf } from "../tools/test-sizes.mjs";
import { parseTestTimes as monitorParse } from "../src/monitor/test-times.js";
import { parseTestTimes as serverParse } from "../src/server/test-times-view.js";

let tmp: string, data: string, work: string, runDir: string;
const put = (path: string, body: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
};
const entry = (file: string, time: number, result = "passed", tests = 2) => ({ file, tests, time, result });
const report = (files: unknown) => JSON.stringify({ version: 1, source: "json", at: "2026-01-01T00:00:00.000Z", files });
const run = (id: string, times: Record<string, number>, vars: object = { github_repo: "Acme/App" }, runs = join(data, "runs")) => {
  put(join(runs, id, "run.json"), JSON.stringify({ vars }));
  put(join(runs, id, "test-times.json"), report(Object.entries(times).map(([f, t]) => entry(f, t))));
};
const own = (...files: ReturnType<typeof entry>[]) => put(join(runDir, "test-times.json"), report(files));
const env = (more: Record<string, string> = {}) => ({ FACTORY_VAR_GITHUB_REPO: "acme/app", ...more });
const keep = (more: Record<string, string> = {}, disk?: object) => keepSizes(runDir, { root: work, env: env(more), ...(disk ? { disk } : {}) }) as { written: boolean; note?: string };
const read = (name: string) => JSON.parse(readFileSync(join(runDir, name), "utf8"));
const sized = () => Object.fromEntries((read("test-sizes.json").files as { file: string; size: string; source: string }[]).map((f) => [f.file, `${f.size} ${f.source}`]));

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "test-sizes-"));
  data = join(tmp, "data");
  work = join(tmp, "work");
  runDir = join(data, "runs", "r9");
  mkdirSync(work);
  mkdirSync(runDir, { recursive: true });
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe("rules and markers", () => {
  it("reads rules from lines and semicolons and names the bad ones", () => {
    const r = parseRules("tests/e2e/** large\n# note\n./a.ts small; b.ts huge\nlonely") as { rules: { glob: string; size: string }[]; bad: number[] };
    expect(r.rules.map((x) => [x.glob, x.size])).toEqual([["tests/e2e/**", "large"], ["a.ts", "small"]]);
    expect(r.bad).toEqual([4, 5]);
  });

  it("reads a marker in the comment forms, only in the first 30 lines", () => {
    expect(markerSize("// test-size: large")).toBe("large");
    expect(markerSize("import x\n# test-size: small\r\n")).toBe("small");
    expect(markerSize("/* test-size: large */")).toBe("large");
    expect(markerSize("/*\n * Test-Size: Medium\n */")).toBe("medium");
    expect(markerSize(`${"\n".repeat(30)}// test-size: large`)).toBeUndefined();
    expect(markerSize("// test-size: huge\nconst s = 'test-size: large';")).toBeUndefined();
  });

  it("finds source files inside the working folder only", () => {
    put(join(work, "a.test.ts"), "");
    put(join(work, "src/test/java/com/acme/FooTest.java"), "");
    put(join(work, "app/src/test/kotlin/com/acme/BarTest.kt"), "");
    put(join(tmp, "outside.ts"), "");
    symlinkSync(join(tmp, "outside.ts"), join(work, "link.ts"));
    expect(sourceFileOf("a.test.ts", work)).toBe("a.test.ts");
    expect(sourceFileOf("com.acme.FooTest", work)).toBe("src/test/java/com/acme/FooTest.java");
    expect(sourceFileOf("com.acme.FooTest$Inner", work)).toBe("src/test/java/com/acme/FooTest.java");
    expect(sourceFileOf("com.acme.BarTest", work)).toBe("app/src/test/kotlin/com/acme/BarTest.kt");
    put(join(work, "src/test/java/FooTest.java"), "");
    put(join(work, "src/test/kotlin/BarTest.kt"), "");
    expect(sourceFileOf("FooTest", work)).toBe("src/test/java/FooTest.java");
    expect(sourceFileOf("BarTest$Inner", work)).toBe("src/test/kotlin/BarTest.kt");
    for (const bad of ["../outside.ts", join(tmp, "outside.ts"), "link.ts", "gone.ts"]) expect(sourceFileOf(bad, work), bad).toBeUndefined();
  });
});

describe("keepSizes", () => {
  it("detects sizes from the median of earlier runs of the same repository", () => {
    run("r1", { a: 12, b: 0.4, c: 3 });
    run("r2", { a: 14 });
    run("r3", { a: 11 }, { github_repo: "acme/app" }, join(data, "workspaces", "w1", "runs"));
    run("r4", { a: 0.1, b: 100 }, { github_repo: "other/repo" });
    run("r5", { b: 100 }, { repo_id: "acme/app" });
    run("r9", { a: 0.1 });
    own(entry("a", 0.1), entry("b", 50), entry("c", 50), entry("new", 50));
    expect(keep()).toEqual({ written: true });
    expect(sized()).toEqual({ a: "large detected", b: "small detected", c: "medium detected", new: "medium detected" });
    expect(read("test-sizes.json").files[0]).toMatchObject({ median: 12, samples: 3 });
    expect(read("test-sizes.json").files[3]).toMatchObject({ samples: 0 });
  });

  it("matches a local repository by its id", () => {
    run("r1", { a: 20 }, { repo_id: "Mine" });
    run("r2", { a: 0.1 }, { repo_id: "mine", github_repo: "x/y" });
    own(entry("a", 1));
    expect(keepSizes(runDir, { root: work, env: { FACTORY_VAR_REPO_ID: "mine" } })).toEqual({ written: true });
    expect(sized()).toEqual({ a: "large detected" });
  });

  it("takes only the newest 10 reports and leaves skipped entries out", () => {
    run("r00", { a: 100 });
    for (let i = 10; i < 20; i++) run(`r${i}`, { a: 0.5 });
    put(join(data, "runs", "r19", "test-times.json"), report([entry("a", 500, "skipped")]));
    own(entry("a", 1));
    keep();
    expect(read("test-sizes.json").files[0]).toMatchObject({ size: "small", samples: 9 });
  });

  it("sizes a default-package Java test by its marker and by a config rule on its source path", () => {
    put(join(work, "src/test/java/FooTest.java"), "// test-size: large\n");
    put(join(work, "src/test/kotlin/BarTest.kt"), "");
    own(entry("FooTest", 1), entry("BarTest", 1));
    keep({ FACTORY_VAR_TEST_SIZE_RULES: "src/test/kotlin/** small" });
    expect(sized()).toEqual({ FooTest: "large marker", BarTest: "small config" });
  });

  it("lets a marker win over a rule and detection, and a rule over detection", () => {
    run("r1", { "e2e/a.ts": 0.1, "e2e/b.ts": 0.1 });
    put(join(work, "e2e/a.ts"), "// test-size: medium\n");
    put(join(work, "e2e/b.ts"), "");
    put(join(work, "src/test/java/com/acme/FooTest.java"), "// test-size: large\n");
    own(entry("e2e/a.ts", 1), entry("e2e/b.ts", 1), entry("com.acme.FooTest", 1));
    keep({ FACTORY_VAR_TEST_SIZE_RULES: "e2e/** large\ne2e/b.ts small" });
    expect(sized()).toEqual({ "e2e/a.ts": "medium marker", "e2e/b.ts": "large config", "com.acme.FooTest": "large marker" });
  });

  it("gives medium without history, and says which rules it ignored", () => {
    own(entry("a", 50));
    expect(keep({ FACTORY_VAR_TEST_SIZE_RULES: "nonsense", FACTORY_VAR_TEST_SIZES: "maybe" }).note).toMatch(/^test_sizes is not.*test_size_rules.*number 1/);
    expect(sized()).toEqual({ a: "medium detected" });
  });

  it("ignores broken history", () => {
    run("r1", { a: 20 });
    run("r2", { a: 0.1 });
    put(join(data, "runs", "r2", "test-times.json"), "{ bad");
    run("r3", { a: 0.1 });
    put(join(data, "runs", "r3", "test-times.json"), '{"version":2,"files":[]}');
    run("r4", { a: 0.1 });
    put(join(data, "runs", "r4", "test-times.json"), '{"version":1,"files":"x"}');
    run("r5", { a: 0.1 });
    put(join(data, "runs", "r5", "run.json"), "{ bad");
    own(entry("a", 1));
    expect(keep()).toEqual({ written: true });
    expect(sized()).toEqual({ a: "large detected" });
    expect(read("test-sizes.json").history).toEqual({ reports: 1, unreadable: 4 });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("changes nothing when the earlier runs cannot be listed", () => {
    own(entry("a", 1));
    const before = readFileSync(join(runDir, "test-times.json"), "utf8");
    chmodSync(join(data, "runs"), 0o300);
    try {
      expect(keep()).toEqual({ written: false, note: "no sizes: earlier runs could not be read (EACCES)" });
    } finally {
      chmodSync(join(data, "runs"), 0o755);
    }
    expect(readFileSync(join(runDir, "test-times.json"), "utf8")).toBe(before);
    expect(existsSync(join(runDir, "test-sizes.json"))).toBe(false);
  });

  it("adds size and totals to test-times.json, which old readers still read", () => {
    put(join(work, "a"), "# test-size: small");
    own(entry("a", 0.1, "passed", 3), entry("b", 0.2), entry("c", 0.3));
    keep();
    const times = read("test-times.json");
    expect(times).toMatchObject({ version: 1, source: "json", at: "2026-01-01T00:00:00.000Z" });
    expect(times.files[0]).toEqual({ ...entry("a", 0.1, "passed", 3), size: "small" });
    expect(times.sizes).toEqual({ small: { files: 1, tests: 3, time: 0.1 }, medium: { files: 2, tests: 4, time: 0.5 }, large: { files: 0, tests: 0, time: 0 } });
    expect(read("test-sizes.json").sizes).toEqual(times.sizes);
    const text = readFileSync(join(runDir, "test-times.json"), "utf8");
    expect(serverParse(text).state).toBe("available");
    expect(serverParse(text).sizes).toEqual(times.sizes);
    expect(JSON.stringify(monitorParse(text))).toContain('"a"');
  });

  it("does nothing when turned off", () => {
    own(entry("a", 1));
    const before = readFileSync(join(runDir, "test-times.json"), "utf8");
    expect(keep({ FACTORY_VAR_TEST_SIZES: "no" })).toEqual({ written: false });
    expect(readFileSync(join(runDir, "test-times.json"), "utf8")).toBe(before);
    expect(readdirSync(runDir)).toEqual(["test-times.json"]);
  });

  it("says why without any report text when there is no usable test-times.json", () => {
    expect(keep()).toEqual({ written: false, note: "no sizes: there is no test-times.json" });
    expect(readdirSync(runDir)).toEqual([]);
    put(join(runDir, "test-times.json"), "{ secret");
    expect(keep()).toEqual({ written: false, note: "no sizes: test-times.json could not be read (not a test-times report)" });
    expect(readFileSync(join(runDir, "test-times.json"), "utf8")).toBe("{ secret");
    expect(readdirSync(runDir)).toEqual(["test-times.json"]);
  });

  it.each([
    ["writeFileSync", 1],
    ["writeFileSync", 2],
    ["renameSync", 1],
    ["renameSync", 2],
  ])("leaves both files as they were when %s call %i fails", (name, call) => {
    own(entry("a", 1));
    const before = readFileSync(join(runDir, "test-times.json"), "utf8");
    for (const old of [undefined, "old sizes"]) {
      if (old) put(join(runDir, "test-sizes.json"), old);
      let calls = 0;
      const disk: Record<string, (...args: never[]) => void> = { writeFileSync, renameSync, rmSync };
      const real = disk[name]!;
      disk[name] = (...args) => {
        if (++calls === call) throw Object.assign(new Error("full"), { code: "ENOSPC" });
        real(...args);
      };
      expect(keep({}, disk)).toEqual({ written: false, note: "no sizes: they could not be worked out (ENOSPC)" });
      expect(readFileSync(join(runDir, "test-times.json"), "utf8")).toBe(before);
      expect(readdirSync(runDir).sort()).toEqual(old ? ["test-sizes.json", "test-times.json"] : ["test-times.json"]);
      if (old) expect(readFileSync(join(runDir, "test-sizes.json"), "utf8")).toBe(old);
    }
  });

  it("the command line prints one line, exits 0, and exits 2 on bad usage", () => {
    const cli = (...args: string[]) => spawnSync(process.execPath, [resolve("tools/test-sizes.mjs"), ...args], { cwd: work, encoding: "utf8", env: {} });
    const r = cli(runDir);
    expect([r.status, r.stdout]).toEqual([0, "test-sizes: no sizes: there is no test-times.json\n"]);
    expect(cli().status).toBe(2);
  });
});

describe("activity", () => {
  const activity = (files: Record<string, { processes?: number; git?: number; listen?: number }>) =>
    put(join(runDir, "test-activity.json"), JSON.stringify({ version: 1, files: Object.entries(files).map(([file, a]) => ({ file, processes: 0, git: 0, listen: 0, ...a })) }));

  it("raises a time-based or default size, and never lowers or overrides", () => {
    run("r1", { "a.test.ts": 0.2, "b.test.ts": 0.2, "c.test.ts": 0.2, "d.test.ts": 0.2, "e.test.ts": 0.2, "f.test.ts": 0.2, "g.test.ts": 30 });
    put(join(work, "e.test.ts"), "// test-size: small\n");
    own(...["a", "b", "c", "d", "e", "f", "g", "h"].map((n) => entry(`${n}.test.ts`, 0.2)));
    activity({
      "a.test.ts": { processes: 1 },
      "b.test.ts": { listen: 1 },
      "c.test.ts": { processes: 25 },
      "d.test.ts": { git: 1, processes: 1 },
      "e.test.ts": { listen: 1 },
      "f.test.ts": { processes: 1 },
      "g.test.ts": { processes: 1 },
      "h.test.ts": { processes: 1 },
    });
    keep({ FACTORY_VAR_TEST_SIZE_RULES: "f.test.ts small" });
    expect(sized()).toEqual({
      "a.test.ts": "medium activity",
      "b.test.ts": "large activity",
      "c.test.ts": "large activity",
      "d.test.ts": "medium activity",
      "e.test.ts": "small marker",
      "f.test.ts": "small config",
      "g.test.ts": "large detected",
      "h.test.ts": "medium detected",
    });
    const a = (read("test-sizes.json").files as { file: string; median?: number; activity?: object }[]).find((f) => f.file === "a.test.ts");
    expect(a).toMatchObject({ median: 0.2, activity: { processes: 1, git: 0, listen: 0 } });
    expect(read("test-sizes.json").activity).toEqual({ files: 8 });
  });

  it("matches the activity through the source file of a Java class name", () => {
    run("r1", { "com.acme.FooTest": 0.1 });
    put(join(work, "src/test/java/com/acme/FooTest.java"), "class FooTest {}");
    own(entry("com.acme.FooTest", 0.1));
    activity({ "src/test/java/com/acme/FooTest.java": { processes: 1 } });
    keep();
    expect(sized()).toEqual({ "com.acme.FooTest": "medium activity" });
  });

  it("sizes as before without an activity file: same files, no note", () => {
    run("r1", { "a.test.ts": 0.2 });
    own(entry("a.test.ts", 0.2));
    expect(keep()).toEqual({ written: true });
    expect(sized()).toEqual({ "a.test.ts": "small detected" });
    expect(read("test-sizes.json").activity).toEqual({ files: 0 });
  });

  it("notes an unreadable activity file and still sizes by the times", () => {
    run("r1", { "a.test.ts": 0.2 });
    own(entry("a.test.ts", 0.2));
    put(join(runDir, "test-activity.json"), "{nope");
    const r = keep();
    expect(r.written).toBe(true);
    expect(r.note).toMatch(/test activity could not be read/);
    expect(sized()).toEqual({ "a.test.ts": "small detected" });
  });

  it("ignores an activity file when test_activity is no", () => {
    run("r1", { "a.test.ts": 0.2 });
    own(entry("a.test.ts", 0.2));
    activity({ "a.test.ts": { listen: 1 } });
    expect(keep({ FACTORY_VAR_TEST_ACTIVITY: "no" })).toEqual({ written: true });
    expect(sized()).toEqual({ "a.test.ts": "small detected" });
  });
});
