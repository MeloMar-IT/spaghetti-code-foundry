import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { outputErrorLines } from "../src/errors.js";
// @ts-expect-error a tool without types
import { failedLogLines, failureReport, jobLogs, tailShares, verdictCommand } from "../tools/github-ci.mjs";
// @ts-expect-error a tool without types
import { fromLog } from "../tools/failing-tests.mjs";

const SHA = "abcdef0123456789abcdef0123456789abcdef01";
const T = "2026-01-01T00:00:00.0000000Z";
const row = (job: string, line: string) => `${job}\tRun npm test\t${T} ${line}`;
const rows = (job: string, lines: string[]) => lines.map((l) => row(job, l));
const SHARD = "tests 3 of 8";
const GATE = "all tests";
const gate = [row(GATE, "Run [ \"failure\" = success ] && [ \"success\" = success ]"), row(GATE, "Error: Process completed with exit code 1.")];
const shardFail = [row(SHARD, " FAIL  tests/a.test.ts > adds"), row(SHARD, "AssertionError: expected 2 to be 3")];

type Reply = { jobs?: string[]; log: string };
/** A fake `run`: `gh run view --json jobs` names the failed jobs, `--log-failed` gives the text. */
function fakeRun(replies: Record<string, Reply>) {
  return (_command: string, args: string[]) => {
    const reply = replies[args[2]!]!;
    if (args.includes("--json")) return { status: 0, stdout: JSON.stringify({ jobs: (reply.jobs ?? []).map((name) => ({ name, conclusion: "failure", steps: [] })) }), stderr: "" };
    return { status: 0, stdout: reply.log, stderr: "" };
  };
}
const report = (log: string, jobs = [SHARD, GATE]) => failureReport(fakeRun({ "7": { jobs, log } }), {}, "/work", [{ id: 7, name: "Tests", conclusion: "failure", status: "completed", url: "u" }]);

describe("jobLogs", () => {
  it("splits by job in GitHub's order and removes the columns and colours", () => {
    const text = [row("b", "one"), row("a", "\u001b[31m×\u001b[39m two"), "no tab line", row("b", "three")].join("\n");
    expect(jobLogs(text)).toEqual([{ name: "b", lines: ["one", "three"] }, { name: "a", lines: ["× two", "no tab line"] }]);
  });
  it("gives nothing for an empty text", () => {
    expect(jobLogs("")).toEqual([]);
    expect(jobLogs("  \n ")).toEqual([]);
  });
});

describe("tailShares", () => {
  it("lets short logs be whole and splits the rest", () => {
    expect(tailShares([5, 1000, 1000], 150)).toEqual([5, 72, 73]);
    expect(tailShares([10, 20], 150)).toEqual([10, 20]);
    expect(tailShares([100, 100], 0)).toEqual([0, 0]);
    expect((tailShares(Array.from({ length: 200 }, () => 10), 150) as number[]).reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(150);
  });
});

describe("failedLogLines", () => {
  it("puts the gate job before the shard that names the test", () => {
    const r = failedLogLines([...shardFail, ...gate].join("\n"));
    expect(r.tail.findIndex((l: string) => l.includes(GATE))).toBeLessThan(r.tail.findIndex((l: string) => l.includes(SHARD)));
    expect(r.named).toEqual([{ job: SHARD, tests: [{ test: "tests/a.test.ts > adds", message: "AssertionError: expected 2 to be 3" }], more: 0 }]);
  });
  it("names a test from the whole log of a long shard and cuts the tail to its share", () => {
    const filler = Array.from({ length: 2998 }, (_, i) => row(SHARD, `line ${i}`));
    const text = [...filler.slice(0, 98), ...shardFail, ...filler.slice(98), ...gate].join("\n");
    const r = failedLogLines(text);
    expect(r.named[0].tests[0].test).toBe("tests/a.test.ts > adds");
    expect(r.tail.some((l: string) => l.includes("(the last 148 of 3000 lines)") || l.includes("(the last 145 of 3000 lines)"))).toBe(true);
    expect(r.tail.length).toBeLessThanOrEqual(150 + 2);
  });
  it("keeps GitHub's order when no job names a test", () => {
    const r = failedLogLines([...rows("x", ["boom"]), ...rows("y", ["bang"])].join("\n"));
    expect(r.tail.filter((l: string) => l.startsWith("  log of job"))).toEqual(['  log of job "x":', '  log of job "y":']);
    expect(r.named).toEqual([]);
  });
  it("names at most 20 tests per job", () => {
    const lines = Array.from({ length: 25 }, (_, i) => row(SHARD, ` FAIL  tests/t${i}.test.ts > case`));
    const job = failedLogLines(lines.join("\n")).named[0];
    expect(job.tests).toHaveLength(20);
    expect(job.more).toBe(5);
  });
  it("stays fast on a hostile log line and still reads a gradle failure", () => {
    const hostile = row(SHARD, `x > ${"x > ".repeat(100_000)}`);
    const started = performance.now();
    const r = failedLogLines([hostile, row(SHARD, "MyTest > adds FAILED")].join("\n"));
    // A generous limit: the quadratic pattern needs minutes on this line.
    expect(performance.now() - started).toBeLessThan(5000);
    expect(r.named[0].tests.map((t: { test: string }) => t.test)).toEqual(["MyTest > adds"]);
    expect(Math.max(...r.tail.map((l: string) => l.length))).toBeLessThanOrEqual(600);
  });
  it("reads gradle lines as before, also with long names", () => {
    expect(fromLog("MyTest > adds FAILED\n    java.lang.AssertionError: no").map((x: { test: string }) => x.test)).toEqual(["MyTest > adds"]);
    expect(fromLog(" MyTest > adds FAILED")).toEqual([]);
    expect(fromLog("MyTest > FAILED")).toEqual([]);
    const hostile = `x > ${"x > ".repeat(100_000)}`;
    expect(fromLog(hostile)).toEqual([]);
  });
  it("uses one block for a log without tabs", () => {
    expect(failedLogLines("just text\nmore").tail).toEqual(["  log:", "just text", "more"]);
  });
});

describe("failureReport: the tests named on GitHub", () => {
  it("ends with the named block, and the detector sees the test and not the gate", () => {
    const out = report([...gate, ...shardFail].join("\n").replace(/^/, ""));
    const lines = out.split("\n");
    expect(lines.at(-2)).toBe("  FAIL  tests/a.test.ts > adds");
    expect(lines.at(-1)).toBe("    AssertionError: expected 2 to be 3");
    expect(out.indexOf(`log of job "${GATE}"`)).toBeLessThan(out.indexOf(`log of job "${SHARD}"`));
    const evidence = outputErrorLines(`${out}\n=== summary ===\nresult: FAILED (on GitHub)`);
    expect(evidence).toContain("FAIL tests/a.test.ts > adds");
    expect(evidence.some((l: string) => /= success \]/.test(l))).toBe(false);
  });
  it("keeps the test in the evidence when five other error lines follow it", () => {
    const more = Array.from({ length: 5 }, (_, i) => row(SHARD, `Error: other problem ${i}`));
    const out = report([...shardFail, ...more, ...gate].join("\n"));
    expect(outputErrorLines(`${out}\nresult: FAILED (on GitHub)`)).toContain("FAIL tests/a.test.ts > adds");
  });
  it("lists each failing test once for fromLog, also a parametrized pytest name", () => {
    const py = [row("py", "FAILED tests/test_a.py::test_b[param] - AssertionError: no"), ...shardFail];
    const out = report(py.join("\n"), ["py", SHARD]);
    expect(fromLog(out).map((x: { test: string }) => x.test).sort((a: string, b: string) => (a < b ? -1 : 1))).toEqual(["tests/a.test.ts > adds", "tests/test_a.py::test_b[param]"]);
    expect(report(shardFail.join("\n"), [SHARD]) && fromLog(report(shardFail.join("\n"))).map((x: { test: string }) => x.test)).toEqual(["tests/a.test.ts > adds"]);
  });
  it("puts the block after the logs of two workflows and counts what is not shown", () => {
    const many = Array.from({ length: 30 }, (_, i) => row("s1", ` FAIL  tests/m${i}.test.ts > one`));
    const many2 = Array.from({ length: 30 }, (_, i) => row("s2", ` FAIL  tests/n${i}.test.ts > two`));
    const runs = [{ id: 7, name: "A", conclusion: "failure", status: "completed", url: "u" }, { id: 8, name: "B", conclusion: "failure", status: "completed", url: "u" }];
    const out = failureReport(fakeRun({ "7": { log: many.join("\n") }, "8": { log: [...many2, ...rows("s3", ["x"]), ...Array.from({ length: 5 }, (_, i) => row("s4", ` FAIL  tests/k${i}.test.ts > three`))].join("\n") } }), {}, "/work", runs);
    const lines = out.split("\n");
    expect(lines.indexOf("tests named on GitHub:")).toBeGreaterThan(lines.findLastIndex((l) => l.startsWith("  log of job")));
    // 65 failing tests in all: 20 + 20 + 5 named per job, 40 shown in the block, so 25 are not shown.
    expect(lines.at(-1)).toBe("  (25 more named tests not shown)");
    expect(lines.filter((l) => l.startsWith("  FAIL  "))).toHaveLength(40);
  });
});

describe("verdictCommand", () => {
  it("says that a test can still fail on GitHub's machines", () => {
    const dir = mkdtempSync(join(tmpdir(), "gh-verdict-"));
    writeFileSync(join(dir, "github-tests.json"), JSON.stringify({ sha: SHA, status: "failed", report: "x" }));
    const v = verdictCommand({ run: () => ({ status: 0, stdout: SHA, stderr: "" }), env: {}, cwd: "/work" }, dir);
    expect(v.code).toBe(1);
    expect(v.text).toContain("can still fail on GitHub's machines");
  });
});
