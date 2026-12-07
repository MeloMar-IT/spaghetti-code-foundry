import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

// The real chain: tools/test-lanes.mjs starts the real test-env, test-slot and a shell; only the test runner is a fake.
const tool = resolve("tools/test-lanes.mjs");

let tmp: string, bin: string, work: string, runDir: string, slots: string, data: string;
const put = (path: string, body = "") => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
};

// A fake vitest: writes what it was called with, a JSON report (to FACTORY_TEST_REPORT_DIR unless the file "fixed-path" is
// there: then a runner that ignores the variable) and a JUnit file at a fixed path. It fails in the large lane when "fail-large" exists.
const FAKE = `#!/bin/sh
echo "$@" >> "$PWD/calls.log"
echo "ran: $@"
# a process the tests leave running, which keeps holding the output of the run
if [ -e "$PWD/leftover" ]; then sleep 20 & echo $! >> "$PWD/leftover.pid"; fi
case "$*" in
  *--exclude*) lane=main; names='{"name":"tests/a.test.ts","startTime":1,"endTime":1200}' ;;
  *big.test.ts*) lane=large; names='{"name":"tests/big.test.ts","startTime":1,"endTime":31000}' ;;
  *) lane=all; names='{"name":"tests/a.test.ts","startTime":1,"endTime":1200},{"name":"tests/big.test.ts","startTime":1,"endTime":31000}' ;;
esac
report=""
if [ -e "$PWD/fixed-path" ]; then report="$PWD/test-report.json"
elif [ -n "$FACTORY_TEST_REPORT_DIR" ]; then mkdir -p "$FACTORY_TEST_REPORT_DIR"; report="$FACTORY_TEST_REPORT_DIR/test-report.json"; fi
[ -n "$report" ] && echo "{\\"numTotalTests\\":1,\\"success\\":true,\\"testResults\\":[$names]}" > "$report"
echo "<testsuite name=\\"$lane\\"/>" > "$PWD/junit.xml"
if [ "$lane" = large ] && [ -e "$PWD/fail-large" ]; then echo "1 failed"; exit 1; fi
exit 0
`;

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "test-lanes-run-"));
  bin = join(tmp, "bin");
  put(join(bin, "vitest"), FAKE);
  chmodSync(join(bin, "vitest"), 0o755);
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

beforeEach(() => {
  data = mkdtempSync(join(tmp, "d-"));
  work = join(data, "work");
  runDir = join(data, "runs", "new");
  slots = join(data, "test-slots");
  put(join(work, "tests/a.test.ts"), "x");
  put(join(work, "tests/big.test.ts"), "x");
  put(join(runDir, "tests.marker"));
  put(join(data, "runs", "old", "run.json"), JSON.stringify({ vars: { github_repo: "o/r" } }));
  put(join(data, "runs", "old", "test-times.json"), JSON.stringify({ version: 1, files: [{ file: "tests/a.test.ts", tests: 1, time: 0.5, result: "passed" }, { file: "tests/big.test.ts", tests: 1, time: 30, result: "passed" }] }));
});

const run = (extra: Record<string, string> = {}, cmd = "vitest run") =>
  new Promise<{ code: number | null; out: string }>((done) => {
    // Limits are 0 here: a limit starts test-slot's process tracking, which is slow on a busy machine and not what these
    // cases test (the limit values are unit-tested in test-lanes-tool.test.ts).
    const env = { PATH: `${bin}:${process.env.PATH}`, HOME: data, FACTORY_TEST_SLOT_KIND: "full", FACTORY_TEST_REPORT_DIR: runDir, FACTORY_VAR_GITHUB_REPO: "o/r", FACTORY_TEST_NICE: "0", FACTORY_VAR_TEST_LIMIT_SMALL_SEC: "0", FACTORY_VAR_TEST_LIMIT_MEDIUM_SEC: "0", FACTORY_VAR_TEST_LIMIT_LARGE_SEC: "0", ...extra };
    const child = spawn(process.execPath, [tool, runDir, slots, cmd], { cwd: work, env });
    let out = "";
    child.stdout.on("data", (b: Buffer) => (out += b.toString()));
    child.stderr.on("data", (b: Buffer) => (out += b.toString()));
    child.on("close", (code) => done({ code, out }));
  });
const calls = () => readFileSync(join(work, "calls.log"), "utf8").trim().split("\n");
const merged = () => JSON.parse(readFileSync(join(runDir, "test-report.json"), "utf8")) as { testResults: { name: string }[]; numTotalTests: number };

describe("tools/test-lanes.mjs", () => {
  it("runs the main lane and then the large lane, and leaves one report and both JUnit files", async () => {
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/test lanes: small and medium files \(1 known\) — no machine test slot, limit none[\s\S]*test lanes: large files \(1\) — large lane, at most 1 at once, limit none/);
    expect(calls()).toEqual(["run --exclude tests/big.test.ts", "run tests/big.test.ts"]);
    expect(merged().testResults.map((t) => t.name)).toEqual(["tests/a.test.ts", "tests/big.test.ts"]);
    expect(merged().numTotalTests).toBe(2);
    expect(readFileSync(join(work, "junit-lane-main.xml"), "utf8")).toContain('name="main"');
    expect(readFileSync(join(work, "junit.xml"), "utf8")).toContain('name="large"');
    expect(readdirSync(join(slots, "large"))).toEqual([]); // the large slot is freed
  });

  it("fails the step when the large lane fails, after the main lane ran", async () => {
    put(join(work, "fail-large"));
    const r = await run();
    expect(r.code).toBe(1);
    expect(r.out).toContain("1 failed");
    expect(calls()).toHaveLength(2);
  });

  it("merges both lanes when the runner writes its JSON to a fixed path, ignoring the report folder", async () => {
    put(join(work, "fixed-path"));
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("wrote no usable report");
    expect(merged().testResults.map((t) => t.name)).toEqual(["tests/a.test.ts", "tests/big.test.ts"]);
    expect(existsSync(join(work, "test-report.json"))).toBe(false); // moved out, so the next lane could not overwrite it
    expect(existsSync(join(work, "junit-lane-main.xml"))).toBe(true); // the readers find both
    expect(existsSync(join(work, "junit.xml"))).toBe(true);
  });

  it("does not wait for a process the tests left running, which still holds the output", async () => {
    put(join(work, "leftover"));
    const began = Date.now();
    try {
      const r = await run();
      expect(r.code).toBe(0);
      expect(r.out).toContain("test lanes: large files");
      // each lane's leftover sleeps 20 s; the run must end after the short grace for the pipes, not after the sleeps
      expect(Date.now() - began).toBeLessThan(15_000);
    } finally {
      for (const pid of readFileSync(join(work, "leftover.pid"), "utf8").split("\n").filter(Boolean)) {
        try {
          process.kill(Number(pid));
        } catch { /* already gone */ }
      }
    }
  });

  it("removes a report of an earlier attempt", async () => {
    put(join(runDir, "test-report.json"), "stale");
    put(join(work, "fixed-path"));
    await run();
    expect(readFileSync(join(runDir, "test-report.json"), "utf8")).not.toBe("stale"); // replaced by this run's merged report
    expect(merged().testResults).toHaveLength(2);
  });

  it("runs the whole suite in one go, with one reason line, when no times are known", async () => {
    rmSync(join(data, "runs", "old"), { recursive: true });
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.out).toContain("test lanes: no earlier test times are known — the full suite runs in one go");
    expect(calls()).toEqual(["run"]);
    expect(r.out.match(/^test lanes:/gm)).toHaveLength(1);
  });

  it("runs exactly as before, and says nothing, for a run that is not the full suite", async () => {
    const r = await run({ FACTORY_TEST_SLOT_KIND: "below" });
    expect(r.out).not.toContain("test lanes");
    expect(calls()).toEqual(["run"]);
  });

  it("says why lanes are off", async () => {
    const r = await run({ FACTORY_VAR_TEST_LANES: "no" });
    expect(r.out).toContain("test lanes: off (test_lanes is no) — the full suite runs in one go");
    expect(calls()).toEqual(["run"]);
  });

  it("passes the exit code of the one run through when lanes are not used", async () => {
    put(join(work, "fail-large"));
    expect((await run({ FACTORY_VAR_TEST_LANES: "no" })).code).toBe(0); // the fake fails only in the large lane
    const bad = await run({}, "sh -c 'exit 7'");
    expect(bad.code).toBe(7);
  });
});
