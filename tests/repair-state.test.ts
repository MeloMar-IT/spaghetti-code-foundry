import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";

import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DetectorInput } from "../src/monitor/detectors.js";
import { mergeFindings, type Finding } from "../src/monitor/findings.js";
import { checkFixes } from "../src/monitor/fix.js";
import { developLoopRepair, labelCorrected, olderRepairFile, recordRepair, repairsSince, resetRepairMemory, serviceNotStarted, serviceStarted } from "../src/monitor/repair-log.js";
import { countRepair, failedInARow, MAX_SUBJECTS, pruneRepairSubjects, readRepairSubjects, reconcileRepairs, repairedSubjects, repairFailed, repairStateFile } from "../src/monitor/repair-state.js";
import { askText, detectorInfo, isAskDetector } from "../src/monitor/work-detectors.js";

// Unit tests of "this repair failed twice in a row": a temporary folder, no server, no child process.

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "repair-state-"));
  file = join(dir, "monitor-repairs.jsonl");
  resetRepairMemory();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const T = Date.parse("2026-10-01T12:00:00.000Z");
const at = (hours: number) => new Date(T + hours * 3_600_000);
const svc = (n: number, name = "bot") => ({ name, restarts: n, at: `t${n}` });
const hex = (i: number) => i.toString(16).padStart(16, "0");
const fail = (n: number, name?: string, hours = n) => recordRepair(serviceNotStarted(svc(n, name)), { file, now: at(hours) });
const succeed = (n: number, hours = n) => recordRepair(serviceStarted(svc(n)), { file, now: at(hours) });
const state = () => readRepairSubjects(repairStateFile(dir));
const run = () => repairFailed.run({ repairs: state() } as unknown as DetectorInput);
const resolved = () => new Set(repairedSubjects(state()).map((s) => `repair-failed|${s}`));
/** One check of the monitor with only this detector. */
const check = (stored: Finding[], hours: number) => mergeFindings(stored, run(), at(hours), resolved()).findings;

describe("the subject of a repair", () => {
  it("is the same for two occurrences of one thing and differs between things", () => {
    expect(serviceNotStarted(svc(1)).subject).toBe(serviceStarted(svc(2)).subject);
    expect(serviceNotStarted(svc(1)).subject).not.toBe(serviceNotStarted(svc(1, "other")).subject);
    const label = { repo: "acme/app", issue: 4, label: "x", runId: "r1", at: "t" };
    expect(labelCorrected(label, "failed").subject).toBe(labelCorrected({ ...label, runId: "r2", label: undefined }, "done").subject);
  });

  it("is stored as a hash; a line without one or with a bad one is still read", () => {
    fail(1);
    const text = readFileSync(file, "utf8");
    expect(text).not.toContain("service|bot");
    expect(repairsSince(0, { file })[0]!.subject).toMatch(/^[0-9a-f]{16}$/);
    const { subject, ...old } = JSON.parse(text.trim()) as Record<string, unknown>;
    writeFileSync(file, `${JSON.stringify(old)}\n${JSON.stringify({ ...old, subject: "service|bot" })}\n`);
    const read = repairsSince(0, { file });
    expect(read).toHaveLength(2);
    expect(read.map((e) => e.subject)).toEqual([undefined, undefined]);
  });
});

describe("repair-failed", () => {
  it("gives one finding after two failures, and the same one after a third", () => {
    fail(1);
    expect(run()).toEqual([]);
    fail(2);
    const two = run();
    expect(two).toHaveLength(1);
    expect(two[0]).toMatchObject({ detector: "repair-failed", severity: "major", about: "foundry", fingerprint: expect.stringMatching(/^repair-failed\|[0-9a-f]{16}$/) });
    expect(two[0]!.summary).toBe("The repair start-service failed 2 times in a row: managed service bot could not be started again (this server).");
    expect(two[0]!.evidence.lines).toHaveLength(2);
    expect(two[0]!.repo).toBeUndefined();
    fail(3);
    expect(run().map((f) => f.fingerprint)).toEqual([two[0]!.fingerprint]);
    expect(run()[0]!.evidence.counts).toEqual({ failed_in_a_row: 3 });
  });

  it("counts each thing apart, a repeated report once, and a success starts again", () => {
    fail(1);
    fail(1);
    fail(1, "other");
    expect(failedInARow(state())).toEqual([]);
    succeed(2);
    fail(3);
    expect(failedInARow(state())).toEqual([]);
    expect(repairedSubjects(state())).toHaveLength(1);
    expect(repairFailed.run({} as DetectorInput)).toEqual([]);
  });

  it("names the repository of a repair in one", () => {
    const label = { repo: "acme/app", issue: 4, label: "x", runId: "r1", at: "t" };
    recordRepair(labelCorrected(label, "failed"), { file });
    recordRepair(labelCorrected({ ...label, at: "u" }, "failed"), { file });
    expect(run()[0]).toMatchObject({ repo: "acme/app", evidence: { repos: ["acme/app"] } });
  });

  it("stays when the failures are old or the log rotated away, and goes at once after a success", () => {
    fail(1);
    // rotation: the first failure is in neither file any more
    rmSync(file);
    fail(2, "bot", 24 * 90);
    rmSync(file);
    rmSync(olderRepairFile(file), { force: true });
    let findings = check([], 24 * 90);
    expect(findings).toMatchObject([{ gone: false }]);
    // a restart of the process, much later
    resetRepairMemory();
    findings = check(findings, 24 * 200);
    expect(findings).toMatchObject([{ gone: false, count: 2 }]);
    succeed(3, 24 * 200 + 1);
    expect(check(findings, 24 * 200 + 1)).toMatchObject([{ gone: true }]);
  });

  it("stays when the state is missing, broken or unreadable", () => {
    fail(1);
    fail(2);
    const open = check([], 2);
    const stateFile = repairStateFile(dir);
    for (const damage of [() => rmSync(stateFile, { force: true }), () => writeFileSync(stateFile, "{ nope"), () => mkdirSync(stateFile)]) {
      rmSync(stateFile, { recursive: true, force: true });
      damage();
      expect(check(open, 500)).toMatchObject([{ gone: false, streak: 0 }]);
    }
  });

  it("does not count lost history as work without the problem after a story was closed", () => {
    fail(1);
    fail(2);
    const open = check([], 2);
    const report = { repo: "acme/app", issue: 7, url: "u", at: at(2).toISOString(), seen: 1, closedAt: at(3).toISOString(), clockAt: at(3).toISOString() };
    rmSync(repairStateFile(dir));
    const held = check(open.map((f) => ({ ...f, report })), 50);
    const r = checkFixes(held, { target: "acme/app", now: at(50), waitDays: 7, worked: 48 * 3_600_000 });
    expect(r.events).toEqual([]);
    expect(r.findings[0]!.report!.fixedAt).toBeUndefined();
  });

  it("keeps a broken state aside, leaves an unreadable one alone, and never throws", () => {
    const stateFile = repairStateFile(dir);
    writeFileSync(stateFile, "{ nope");
    fail(1);
    expect(existsSync(`${stateFile}.broken`)).toBe(true);
    expect(state()).toHaveLength(1);
    rmSync(stateFile);
    mkdirSync(stateFile);
    const onError = vi.fn();
    expect(() => recordRepair(serviceNotStarted(svc(2)), { file, onError })).not.toThrow();
    expect(onError).toHaveBeenCalledWith("the repair state could not be written");
  });

  it("above the limit it drops the oldest subject that failed once, never one that failed twice", () => {
    fail(1);
    fail(2);
    const stateFile = repairStateFile(dir);
    for (let i = 0; i < MAX_SUBJECTS + 5; i++) {
      countRepair(stateFile, { subject: hex(i), result: "failed", key: `k${i}`, at: at(10 + i).toISOString(), repair: "start-service", what: "w", where: "this server" });
    }
    expect(state()).toHaveLength(MAX_SUBJECTS);
    expect(failedInARow(state())).toHaveLength(1);
  });

  it("keeps a success above the limit until the monitor has used it (it is not dropped to make room)", () => {
    const stateFile = repairStateFile(dir);
    const failure = { at: at(0).toISOString(), repair: "start-service", what: "w", where: "this server" };
    const subjects = Array.from({ length: MAX_SUBJECTS + 1 }, (_, i) => ({ subject: hex(i), fails: 2, failures: [failure], updated: at(i).toISOString(), keys: [] }));
    writeFileSync(stateFile, JSON.stringify({ version: 1, subjects }));
    expect(countRepair(stateFile, { subject: hex(3), result: "done", key: "ok", at: at(1000).toISOString(), repair: "start-service", what: "w", where: "this server" })).toBe(true);
    expect(repairedSubjects(state())).toEqual([hex(3)]);
    expect(failedInARow(state())).toHaveLength(MAX_SUBJECTS);
  });
});

describe("a state that could not take an occurrence", () => {
  it("is counted from the log at the next check (the failure is flagged there)", () => {
    const stateFile = repairStateFile(dir);
    mkdirSync(stateFile); // the state cannot be read now
    fail(1);
    fail(2);
    expect(repairsSince(0, { file }).map((e) => e.uncounted)).toEqual([true, true]);
    rmSync(stateFile, { recursive: true });
    expect(reconcileRepairs(stateFile, repairsSince(0, { file }))).toBe(true);
    expect(failedInARow(state())).toHaveLength(1);
    expect(check([], 2)).toMatchObject([{ detector: "repair-failed", gone: false }]);
  });

  it("does not undo a success counted later: an older failure from the log is history", () => {
    const stateFile = repairStateFile(dir);
    mkdirSync(stateFile);
    fail(1);
    rmSync(stateFile, { recursive: true });
    succeed(2);
    reconcileRepairs(stateFile, repairsSince(0, { file }));
    expect(state()).toEqual([expect.objectContaining({ fails: 0, done: at(2).toISOString() })]);
  });

  it("after a consumed success was dropped, the log does not count its failures again", () => {
    fail(1);
    fail(2);
    succeed(3);
    expect(pruneRepairSubjects(repairStateFile(dir), new Set())).toBe(true);
    expect(state()).toEqual([]);
    reconcileRepairs(repairStateFile(dir), repairsSince(0, { file }));
    expect(state()).toEqual([]);
  });

  it("drops a success only when no open finding needs it", () => {
    fail(1);
    fail(2);
    succeed(3);
    const subject = state()[0]!.subject;
    pruneRepairSubjects(repairStateFile(dir), new Set([subject]));
    expect(repairedSubjects(state())).toEqual([subject]);
  });
});

describe("a state written by a newer version", () => {
  // An older process beside a newer one: a record of a repair name this version does not know is kept as it is when it writes.
  const newer = { subject: "aaaaaaaaaaaaaaaa", fails: 1, failures: [{ at: at(1).toISOString(), repair: "future-repair", what: "w", where: "r" }], updated: at(1).toISOString(), keys: ["k|failed"] };
  const stored = () => JSON.parse(readFileSync(repairStateFile(dir), "utf8")) as { subjects: { subject: string; done?: string }[] };

  it("keeps the record of an unknown repair when this version counts another thing", () => {
    writeFileSync(repairStateFile(dir), JSON.stringify({ version: 1, subjects: [newer] }));
    expect(readRepairSubjects(repairStateFile(dir))).toEqual([]); // not read here: no finding is raised for it
    expect(countRepair(repairStateFile(dir), { at: at(2).toISOString(), repair: "start-service", what: "w", where: "r", result: "failed", subject: hex(7), key: "k2" })).toBe(true);
    expect(stored().subjects).toContainEqual(newer);
    expect(readRepairSubjects(repairStateFile(dir)).map((s) => s.subject)).toEqual([hex(7)]);
  });

  it("gives way to this version when it holds the same subject", () => {
    writeFileSync(repairStateFile(dir), JSON.stringify({ version: 1, subjects: [{ ...newer, subject: hex(9) }] }));
    expect(countRepair(repairStateFile(dir), { at: at(2).toISOString(), repair: "start-service", what: "w", where: "r", result: "done", subject: hex(9), key: "k3" })).toBe(true);
    const mine = stored().subjects.filter((s) => s.subject === hex(9));
    expect(mine).toHaveLength(1);
    expect(mine[0]!.done).toBe(at(2).toISOString());
  });
});

describe("detectors that ask first", () => {
  it("each have the change as a sentence, and no other detector has one", () => {
    const info = detectorInfo();
    expect(info.filter((d) => d.repair === "ask").map((d) => d.name).sort()).toEqual(["bot-prs", "branch-red", "ci-main-red","dead-chain", "develop-turn-held", "develop-turn-long", "red-fix-blocked", "red-fix-failed", "red-fix-waiting", "repair-failed", "repeated-tool-denial", "rollback-proposed", "self-update", "skill-source-check", "test-leftovers"]);
    for (const d of info) {
      if (d.repair === "ask") expect(d.ask, d.name).toMatch(/\.$/);
      else expect(d.ask, d.name).toBeUndefined();
    }
  });

  it("are known by name", () => {
    expect(isAskDetector("dead-chain")).toBe(true);
    expect(isAskDetector("restart-loop")).toBe(false);
    expect(isAskDetector("no-such")).toBe(false);
    expect(askText("dead-chain")).toBe(detectorInfo().find((d) => d.name === "dead-chain")!.ask);
    expect(askText("restart-loop")).toBeUndefined();
  });
});

describe("a repair that asks first", () => {
  const record = (stepId: "wait_quiet_develop" | "push_develop", visit: number) => recordRepair(developLoopRepair({
    stepId, ok: stepId === "push_develop", output: stepId === "push_develop" ? "DEVELOP_LANDED: x" : "DEVELOP_KEPT_MOVING: f",
    runId: "r1", visit, at: `t${visit}`, vars: { github_repo: "acme/app", issue: "6" },
  })!, { file, now: at(visit) });

  it("is a finding after one failure, stays one after a second, and a success resolves it", () => {
    record("wait_quiet_develop", 1);
    const one = run();
    expect(one).toHaveLength(1);
    expect(one[0]!.summary).toBe("develop kept moving; the work is kept on the feature branch (#6) (acme/app).");
    expect(repairedSubjects(state())).toEqual([]);
    record("wait_quiet_develop", 2);
    expect(run().map((f) => f.fingerprint)).toEqual([one[0]!.fingerprint]);
    record("push_develop", 3);
    expect(run()).toEqual([]);
    expect(resolved().has(one[0]!.fingerprint)).toBe(true);
  });

  it("is not dropped when the state is above its limit", () => {
    record("wait_quiet_develop", 1);
    const asked = state()[0]!.subject;
    const others = Array.from({ length: MAX_SUBJECTS }, (_, i) => ({ subject: hex(i), fails: 1, failures: [], updated: at(2).toISOString(), keys: [] }));
    writeFileSync(repairStateFile(dir), JSON.stringify({ version: 1, subjects: [...state(), ...others] }));
    fail(3);
    expect(state()).toHaveLength(MAX_SUBJECTS);
    expect(state().map((s) => s.subject)).toContain(asked);
  });
});
