import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { claimRiskyReport, finishRiskyStep, hasRiskyEnd, isRiskyCheckStep, recoverRiskyStep, removeRiskyReport, riskyStepRecord, riskyVerdictOf } from "../src/engine/risky-step.js";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "risky-step-"));
  roots.push(d);
  return d;
};
const report = (status: string, result = "passed") => ({
  version: 1, status, base: "SECRET-base", notes: ["SECRET note"], blocked: false,
  areas: [{ name: "core", paths: ["src/"], changed: ["src/SECRET.ts"], more: 0 }],
  tests: [{ file: "a.test.js", areas: ["core"], result, detail: "SECRET output" }, { file: "b.test.js", areas: ["core"], result: "pending", detail: "" }],
});
const withReport = (value: unknown) => {
  const dir = temp();
  writeFileSync(join(dir, "risky-check.json"), typeof value === "string" ? value : JSON.stringify(value));
  return dir;
};

describe("risky check steps", () => {
  it("knows its step ids", () => {
    for (const id of ["risky_check", "risky_check_api"]) expect(isRiskyCheckStep(id), id).toBe(true);
    for (const id of ["risky_checks", "risky_check_", "my_risky_check", "risky-check"]) expect(isRiskyCheckStep(id), id).toBe(false);
  });

  it("takes the verdict from the last RISKY line", () => {
    expect(riskyVerdictOf("RISKY: missing\nrisky: area x\nRISKY: ok\nsome stderr")).toBe("ok");
    for (const output of ["", "RISKY: maybe", "risky: ok"]) expect(riskyVerdictOf(output), output).toBe("incomplete");
  });

  it("copies no changed file, note, detail or commit", () => {
    const { reliability, failure } = riskyStepRecord(withReport(report("ok")), "RISKY: ok");
    expect(failure).toBeUndefined();
    expect(reliability).toEqual({
      verdict: "ok", report: true, areas: [{ name: "core", paths: ["src/"] }],
      tests: [{ file: "a.test.js", areas: ["core"], result: "passed" }, { file: "b.test.js", areas: ["core"], result: "pending" }],
    });
    expect(JSON.stringify(reliability)).not.toContain("SECRET");
  });

  it("fails ok and missing without a readable report; none and cannot-check do not", () => {
    const folder = temp();
    mkdirSync(join(folder, "risky-check.json"));
    const link = temp();
    writeFileSync(join(link, "real"), JSON.stringify(report("ok")));
    symlinkSync("real", join(link, "risky-check.json"));
    for (const dir of [temp(), withReport("{"), folder, link]) {
      for (const verdict of ["ok", "missing"]) {
        const got = riskyStepRecord(dir, `RISKY: ${verdict}`);
        expect(got.failure).toMatch(/no readable report/);
        expect(got.reliability.report).toBe(false);
      }
    }
    for (const verdict of ["none", "cannot-check"]) expect(riskyStepRecord(temp(), `RISKY: ${verdict}`).failure).toBeUndefined();
    expect(riskyStepRecord(withReport(report("missing")), "RISKY: ok").failure).toBe("the risky check report does not confirm RISKY: ok");
  });

  it("keeps the partial results of a running report", () => {
    const { reliability, failure } = riskyStepRecord(withReport(report("running")), "stopped");
    expect(failure).toBeUndefined();
    expect(reliability.verdict).toBe("incomplete");
    expect(reliability.tests.map((t) => t.result)).toEqual(["passed", "pending"]);
  });

  it("removes the report and its temp file, not a folder in their place", () => {
    const dir = withReport("x");
    writeFileSync(join(dir, "risky-check.json.tmp"), "x");
    expect(removeRiskyReport(dir)).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
    expect(removeRiskyReport(dir)).toBe(true);
    mkdirSync(join(dir, "risky-check.json"));
    expect(removeRiskyReport(dir)).toBe(false);
  });

  it("gives the report to one attempt at a time", () => {
    const engine = { summary: { runDir: withReport(report("ok")) }, riskyAttempt: undefined as string | undefined };
    const scope = { prefix: "", visits: {} };
    expect(claimRiskyReport(engine, scope, { id: "tests" }, "1.log")).toBeUndefined();
    expect(claimRiskyReport(engine, { prefix: "sub/", visits: {} }, { id: "risky_check" }, "1.log")).toBeUndefined();
    expect(engine.riskyAttempt).toBeUndefined();
    expect(claimRiskyReport(engine, scope, { id: "risky_check" }, "1.log")).toBeUndefined();
    expect(existsSync(join(engine.summary.runDir, "risky-check.json"))).toBe(false); // the old report is gone
    writeFileSync(join(engine.summary.runDir, "risky-check.json"), "partial");
    expect(claimRiskyReport(engine, scope, { id: "risky_check_api" }, "2.log")).toMatch(/another risky check/);
    expect(existsSync(join(engine.summary.runDir, "risky-check.json"))).toBe(true); // the first one's report stays
    finishRiskyStep(engine);
    expect(readdirSync(engine.summary.runDir)).toEqual([]);
    expect(claimRiskyReport(engine, scope, { id: "risky_check_api" }, "2.log")).toBeUndefined();
  });

  it("recovers an attempt once; a stop before its end event is written is found again", () => {
    const runDir = temp();
    const engine = { summary: { runDir } };
    claimRiskyReport(engine, { prefix: "", visits: { risky_check: 2 } }, { id: "risky_check" }, join(runDir, "logs", "3-risky_check.log"));
    writeFileSync(join(runDir, "risky-check.json"), JSON.stringify(report("running")));
    const summary = { runDir, history: [] as Parameters<typeof recoverRiskyStep>[0]["history"] };
    const first = recoverRiskyStep(summary)!;
    expect(first.fresh).toBe(true);
    expect(first.rec).toMatchObject({ id: "risky_check", visit: 2, ok: false, logFile: join(runDir, "logs", "3-risky_check.log"), reliability: { verdict: "incomplete", report: true } });
    expect(summary.history).toEqual([first.rec]);
    expect(hasRiskyEnd(runDir, first.rec)).toBe(false);
    // a second resume (the first stopped before the end event) finds the record and does not add it again
    expect(recoverRiskyStep(summary)).toEqual({ rec: first.rec, fresh: false });
    expect(summary.history).toHaveLength(1);
  });

  it("finds the end event of a step in the evidence stream", () => {
    const runDir = temp();
    const line = (type: string, visit: number) => JSON.stringify({ type, step: { id: "risky_check", visit, type: "shell" } });
    writeFileSync(join(runDir, "evidence.jsonl"), `${line("step.started", 2)}\n${line("step.failed", 2)}\n`);
    expect(hasRiskyEnd(runDir, { id: "risky_check", visit: 2 })).toBe(true);
    expect(hasRiskyEnd(runDir, { id: "risky_check", visit: 3 })).toBe(false);
    expect(hasRiskyEnd(temp(), { id: "risky_check", visit: 2 })).toBe(false);
  });
});
