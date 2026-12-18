import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunSummary, StepRecord } from "../src/engine/state.js";
import { OUTCOME_MIN_STEPS, changeOutcome } from "../src/monitor/change-outcome.js";
import { stepTrends } from "../src/monitor/trends.js";
import { failureOf, inspectStepStats, olderStepStatsFile, parseStepStat, readStepStats, recordStepStat, statRepoName, stepStatOf, stepSummaryLine, summarizeStepStats, type StepStat } from "../src/monitor/step-stats.js";

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "step-stats-"));
  file = join(dir, "step-stats.jsonl");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const rec = (over: Partial<StepRecord> = {}): StepRecord => ({ id: "build", type: "shell", visit: 1, ok: true, output: "", startedAt: "2026-12-01T10:00:00.000Z", durationMs: 2500, logFile: "l", ...over });
const run = { runId: "r1", flow: "story", vars: { github_repo: "Owner/Repo" } };
const stat = (over: Partial<StepStat> = {}): StepStat => ({ v: 1, at: "2026-12-01T10:00:02.500Z", runId: "r1", flow: "story", step: "build", visit: 1, type: "shell", ok: true, ms: 2500, ...over });

describe("failureOf", () => {
  it("is undefined for a step that worked", () => {
    expect(failureOf({ ok: true, limited: true })).toBeUndefined();
  });
  it("follows the fixed order", () => {
    const all = { ok: false, held: ["h"], unreachable: true, limited: true, accessFailed: true, envFailed: true, error: "timed out" };
    expect(failureOf(all)).toBe("held");
    expect(failureOf({ ...all, held: undefined })).toBe("network");
    expect(failureOf({ ...all, held: undefined, unreachable: undefined })).toBe("limit");
    expect(failureOf({ ok: false, accessFailed: true, envFailed: true, error: "timed out" })).toBe("access");
    expect(failureOf({ ok: false, envFailed: true, error: "timed out" })).toBe("environment");
    expect(failureOf({ ok: false, error: "timed out (waited 2s)" })).toBe("timeout");
    expect(failureOf({ ok: false, error: "exit 1" })).toBe("error");
  });
});

describe("stepStatOf", () => {
  it("ends at start plus duration and keys the repository in lower case", () => {
    expect(stepStatOf(run, rec())).toEqual(stat({ repo: "owner/repo" }));
    expect(stepStatOf({ ...run, vars: { repo_id: "Mine" } }, rec())?.repo).toBe("local:mine");
    expect(stepStatOf({ ...run, vars: {} }, rec())).not.toHaveProperty("repo");
  });
  it("sums the retries, rounds the memory and leaves out zero values", () => {
    const s = stepStatOf(run, rec({ retried: { blips: 2, models: 1 }, slotWaitMs: 0, pausedMs: 40, netLostMs: 900 }), { peakRssKb: 3 * 1024 + 300 });
    expect(s).toMatchObject({ retries: 3, pausedMs: 40, netLostMs: 900, peakRssMb: 3 });
    expect(s).not.toHaveProperty("slotWaitMs");
    expect(stepStatOf(run, rec({ retried: { blips: 0, models: 0 } }), { peakRssKb: 0 })).not.toHaveProperty("retries");
  });
  it("never copies the output or the error", () => {
    const line = JSON.stringify(stepStatOf(run, rec({ ok: false, output: "private output text", error: "private error text", logFile: "/some/private/path" })));
    expect(line).not.toContain("private");
    expect(line).toContain('"failure":"error"');
  });
  it("gives nothing for a record with no usable time, and does not throw", () => {
    expect(stepStatOf(run, rec({ startedAt: "nonsense" }))).toBeUndefined();
  });
});

describe("recordStepStat and readStepStats", () => {
  it("round trips, oldest line first", () => {
    expect(recordStepStat(stat({ step: "a" }), { file })).toBe(true);
    expect(recordStepStat(stat({ step: "b" }), { file })).toBe(true);
    expect(readStepStats({ file }).map((s) => s.step)).toEqual(["a", "b"]);
  });
  it("moves the file to .1 when it is full, and reads both in order", () => {
    const max = JSON.stringify(stat()).length * 2 + 4;
    for (const step of ["a", "b", "c", "d"]) expect(recordStepStat(stat({ step }), { file, maxBytes: max })).toBe(true);
    expect(existsSync(olderStepStatsFile(file))).toBe(true);
    const steps = readStepStats({ file }).map((s) => s.step);
    expect(steps.at(-1)).toBe("d");
    expect(steps.length).toBeGreaterThan(2);
    expect(steps).toEqual([...steps].sort((x, y) => (x < y ? -1 : 1)));
  });
  it("skips a broken line, another version and a wrong shape", () => {
    writeFileSync(file, ["{not json", JSON.stringify({ ...stat(), v: 2 }), JSON.stringify({ ...stat(), failure: "weird" }), JSON.stringify({ ...stat(), ms: "1" }), "", JSON.stringify(stat({ step: "ok" }))].join("\n") + "\n");
    expect(readStepStats({ file }).map((s) => s.step)).toEqual(["ok"]);
    expect(parseStepStat("null")).toBeUndefined();
  });
  it("filters by time", () => {
    recordStepStat(stat({ at: "2026-11-01T00:00:00.000Z", step: "old" }), { file });
    recordStepStat(stat({ at: "2026-12-05T00:00:00.000Z", step: "new" }), { file });
    expect(readStepStats({ file, since: Date.parse("2026-12-01T00:00:00.000Z") }).map((s) => s.step)).toEqual(["new"]);
  });
  it("gives nothing for a missing file, and writes nothing for no stat", () => {
    expect(readStepStats({ file })).toEqual([]);
    expect(recordStepStat(undefined, { file })).toBe(false);
    expect(existsSync(file)).toBe(false);
  });
  it("drops a line that is too long", () => {
    expect(recordStepStat(stat({ runId: "x".repeat(5000) }), { file })).toBe(false);
    expect(existsSync(file)).toBe(false);
    // stepStatOf cuts the names, so its line always fits
    const cut = stepStatOf({ ...run, runId: "x".repeat(5000) }, rec());
    expect(recordStepStat(cut, { file })).toBe(true);
    expect(readFileSync(file, "utf8").length).toBeLessThan(1024);
  });
  it("reports a failed write and keeps what was written before", () => {
    recordStepStat(stat({ step: "kept" }), { file });
    const errors: string[] = [];
    // a file where a folder should be: the append fails
    writeFileSync(join(dir, "x"), "");
    expect(recordStepStat(stat(), { file: join(dir, "x", "sub", "s.jsonl"), onError: (m) => errors.push(m) })).toBe(false);
    expect(errors).toHaveLength(1);
    expect(errors[0]).not.toContain(dir);
    expect(readStepStats({ file }).map((s) => s.step)).toEqual(["kept"]);
  });
  it("keeps the next measure after a partial write: only the fragment is lost", () => {
    recordStepStat(stat({ step: "a" }), { file });
    appendFileSync(file, '{"v":1,"at":'); // a crash in the middle of a line, no line end
    expect(recordStepStat(stat({ step: "b" }), { file })).toBe(true);
    recordStepStat(stat({ step: "c" }), { file });
    expect(readStepStats({ file }).map((s) => s.step)).toEqual(["a", "b", "c"]);
  });
});

describe("inspectStepStats", () => {
  it("says what it could not use: lines with a time that could be read, lines without one, and files not read", () => {
    const good = JSON.stringify(stat());
    const cutKnown = '{"v":1,"at":"2026-12-01T10:00:02.500Z","runId":';
    const cutOld = '{"v":1,"at":"2026-01-01T10:00:02.500Z","runId":';
    writeFileSync(file, [good, cutKnown, cutOld, '{"v":1,"at":', "garbage", ""].join("\n"));
    const r = inspectStepStats({ file, since: Date.parse("2026-06-01T00:00:00Z") });
    expect(r.stats).toHaveLength(1);
    expect(r.lostAt).toEqual([Date.parse("2026-12-01T10:00:02.500Z")]); // the old one is before `since`
    expect(r.lostUnknown).toBe(2);
    expect(r.unreadable).toBe(0);
    rmSync(file);
    expect(inspectStepStats({ file })).toEqual({ stats: [], unreadable: 0, lostAt: [], lostUnknown: 0 }); // a missing file is nothing
  });
});

describe("summarizeStepStats", () => {
  const list = [
    stat({ flow: "b", step: "x", ms: 1000 }),
    stat({ flow: "a", step: "t", ms: 1000, peakRssMb: 50, slotWaitMs: 100 }),
    stat({ flow: "a", step: "t", ms: 3000, ok: false, failure: "timeout", peakRssMb: 120, netLostMs: 400, retries: 1 }),
    stat({ flow: "a", step: "t", ms: 9000, ok: false, failure: "error", pausedMs: 5 }),
    stat({ flow: "a", step: "s", ms: 10 }),
  ];
  it("groups by flow and step, sorted", () => {
    const out = summarizeStepStats(list);
    expect(out.map((s) => `${s.flow}/${s.step}`)).toEqual(["a/s", "a/t", "b/x"]);
    expect(out[1]).toEqual({ flow: "a", step: "t", count: 3, failed: 2, failures: { timeout: 1, error: 1 }, medianMs: 3000, maxMs: 9000, slotWaitMs: 100, pausedMs: 5, netLostMs: 400, retries: 1, peakRssMb: 120 });
    expect(out[0]).not.toHaveProperty("peakRssMb");
  });
  it("writes one line per group", () => {
    expect(stepSummaryLine(summarizeStepStats(list)[1]!)).toBe("a/t: 3 runs, 2 failed (timeout 1, error 1), median 3.0s, longest 9.0s, slot wait 0.1s, paused 0.0s, network 0.4s, 1 retries, memory 120 MB");
  });
});

describe("names, dropped records and rotation (#1433)", () => {
  const recAll = rec({ retried: { blips: 9_999_999_999, models: 0 }, slotWaitMs: 9_999_999_999, pausedMs: 9_999_999_999, netLostMs: 9_999_999_999, ok: false, envFailed: true, durationMs: 9_999_999_999 });
  it("cuts names by their size in the line", () => {
    for (const ch of ["\u0001", "中", "\u{1F600}"]) {
      const name = ch.repeat(200);
      const s = stepStatOf({ runId: name, flow: name, vars: { github_repo: name } }, { ...recAll, id: name }, { peakRssKb: 9e9, memoryUnmeasured: true })!;
      expect(Buffer.byteLength(JSON.stringify(s))).toBeLessThanOrEqual(1024);
      expect(recordStepStat(s, { file })).toBe(true);
      expect(readStepStats({ file })).toContainEqual(s);
      for (const n of [s.runId, s.flow, s.step, s.repo ?? ""]) expect(/[\uD800-\uDBFF]$/.test(n)).toBe(false);
      rmSync(file);
    }
  });
  it("keeps ASCII names as before", () => {
    expect(stepStatOf(run, rec({ id: "s".repeat(200) }))?.step).toBe("s".repeat(120));
    expect(statRepoName("A".repeat(200))).toBe("a".repeat(120));
  });
  it("reports a dropped record", () => {
    const errors: string[] = [];
    expect(recordStepStat(stat({ runId: "x".repeat(5000) }), { file, onError: (m) => errors.push(m) })).toBe(false);
    expect(errors).toHaveLength(1);
    expect(errors[0]).not.toContain(dir);
    expect(recordStepStat(undefined, { file, onError: (m) => errors.push(m) })).toBe(false);
    expect(errors).toHaveLength(2);
    expect(recordStepStat(undefined, { file, onError: () => { throw new Error("x"); } })).toBe(false);
  });
  const line = (step: string) => JSON.stringify(stat({ step, at: "2026-12-01T10:00:00.000Z" })) + "\n";
  it("keeps every line when the file rotates between the two reads", () => {
    const older = olderStepStatsFile(file);
    writeFileSync(older, line("a") + line("b"));
    writeFileSync(file, line("c") + line("d"));
    let calls = 0;
    const r = inspectStepStats({ file, between: () => { calls++; if (calls === 1) { renameSync(file, older); writeFileSync(file, line("e")); } } });
    expect(r.stats.map((s) => s.step)).toEqual(["c", "d", "e"]);
    expect(r.unreadable).toBe(0);
  });
  it("gives up after a bounded number of tries and counts the read as incomplete", () => {
    let calls = 0;
    writeFileSync(file, line("a"));
    const r = inspectStepStats({ file, between: () => { calls++; renameSync(file, olderStepStatsFile(file)); writeFileSync(file, line(`n${calls}`)); } });
    expect(calls).toBe(3);
    expect(r.unreadable).toBe(1);
    expect(r.stats.length).toBeGreaterThan(0);
  });
  it("counts a file that cannot be read once, and keeps the other", () => {
    mkdirSync(olderStepStatsFile(file));
    writeFileSync(file, line("a"));
    const r = inspectStepStats({ file });
    expect(r.unreadable).toBe(1);
    expect(r.stats).toHaveLength(1);
  });
  it("parses the memoryUnmeasured flag and counts it", () => {
    expect(parseStepStat(JSON.stringify({ ...stat(), memoryUnmeasured: "yes" }))).toBeUndefined();
    expect(parseStepStat(JSON.stringify({ ...stat(), memoryUnmeasured: true }))?.memoryUnmeasured).toBe(true);
    const sum = summarizeStepStats([stat({ memoryUnmeasured: true }), stat({ memoryUnmeasured: true }), stat()])[0]!;
    expect(sum.memoryUnmeasured).toBe(2);
    expect(stepSummaryLine(sum)).toContain("memory not measured in 2 runs (container)");
  });
});

describe("lines written before long names were cut by size (#1496)", () => {
  /** The name as the older writer left it: cut by UTF-16 units only. */
  const oldCut = (name: string): string => name.slice(0, 120);
  const longFlow = "中".repeat(60);
  const DAY = 86_400_000;
  const now = new Date("2026-12-10T12:00:00.000Z");
  const write = (stats: readonly (StepStat | undefined)[]) => writeFileSync(file, stats.map((s) => JSON.stringify(s) + "\n").join(""));
  /** The line the new writer makes for a record; throws when the fixture cannot be made, so the test fails there. */
  const madeBy = (r: Pick<RunSummary, "runId" | "flow" | "vars">, rc: StepRecord): StepStat => {
    const made = stepStatOf(r, rc);
    if (!made) throw new Error("fixture: stepStatOf gave no line");
    return made;
  };
  /** `n` lines of the long flow that ended `daysAgo` days ago, as the old or the new writer wrote them. */
  const lines = (n: number, daysAgo: number, writer: "old" | "new"): StepStat[] =>
    Array.from({ length: n }, (_, i) => {
      const startedAt = new Date(now.getTime() - daysAgo * DAY + i * 1000).toISOString();
      const runId = `${startedAt.slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}-${writer}${i}`;
      const made = madeBy({ ...run, runId, flow: longFlow }, rec({ startedAt }));
      return writer === "old" ? { ...made, flow: oldCut(longFlow) } : made;
    });

  it("gives old and new lines of one flow one group", () => {
    write([stat({ flow: oldCut(longFlow) }), stepStatOf({ ...run, flow: longFlow }, rec())]);
    const read = readStepStats({ file });
    expect(read.map((s) => s.flow)).toEqual(["中".repeat(50), "中".repeat(50)]);
    expect(summarizeStepStats(read)).toMatchObject([{ flow: "中".repeat(50), step: "build", count: 2 }]);
  });
  it("drops the half of an emoji pair that the old cut left", () => {
    for (const full of ["x" + "\u{1F600}".repeat(100), "a".repeat(119) + "\u{1F600}"]) {
      const read = parseStepStat(JSON.stringify(stat({ step: oldCut(full) })));
      expect(read?.step).toBe(stepStatOf(run, rec({ id: full }))?.step);
      expect(read?.step).not.toMatch(/[\uD800-\uDBFF]$/);
    }
    expect(parseStepStat(JSON.stringify(stat({ step: oldCut("a".repeat(119) + "\u{1F600}") })))?.step).toBe("a".repeat(119));
  });
  it("cuts old names with control characters like new ones", () => {
    const full = "\u0001".repeat(200);
    const read = parseStepStat(JSON.stringify(stat({ flow: oldCut(full) })));
    expect(read?.flow).toBe("\u0001".repeat(25));
    expect(read?.flow).toBe(stepStatOf({ ...run, flow: full }, rec())?.flow);
  });
  it("matches an old repository name with the full name", () => {
    const full = "local:" + "中".repeat(100);
    expect(parseStepStat(JSON.stringify(stat({ repo: oldCut(full) })))?.repo).toBe(statRepoName(full));
  });
  it("gives the same name when cut again, also for high surrogates without a pair", () => {
    for (const name of ["build", "s".repeat(200), "中".repeat(200), "\u{1F600}".repeat(200), "\uD800\uD800", "a\uD800\uD800", "a".repeat(118) + "\uD800\uD800\uD800"]) {
      const once = statRepoName(name);
      expect(statRepoName(once)).toBe(once);
      const written = madeBy({ ...run, flow: name }, rec({ id: name }));
      expect(parseStepStat(JSON.stringify(written))).toEqual(written);
    }
    expect(statRepoName("a\uD800\uD800")).toBe("a");
  });
  it("reads an ordinary line unchanged, and leaves a repository that is not text as it is", () => {
    expect(parseStepStat(JSON.stringify(stat()))).toEqual(stat());
    expect(parseStepStat(JSON.stringify({ ...stat(), repo: 5 }))).toEqual({ ...stat(), repo: 5 });
  });
  it("compares old lines of the earlier period with new lines of the current one in the trends", () => {
    write([...lines(10, 10, "old"), ...lines(10, 3, "new")]);
    const rows = stepTrends(readStepStats({ file }), now, 7);
    expect(rows).toMatchObject([{ flow: "中".repeat(50), step: "build", now: { steps: 10 }, before: { steps: 10 }, median: "same" }]);
  });
  it("compares old lines before a setting change with new lines after it", () => {
    write([...lines(OUTCOME_MIN_STEPS, 4, "old"), ...lines(OUTCOME_MIN_STEPS, 1, "new")]);
    const at = new Date(now.getTime() - 2 * DAY).toISOString();
    const change = { id: "c1", at, repo: "owner/repo", watcherId: "w1", paths: ["max_per_tick"] };
    const outcome = changeOutcome(change, readStepStats({ file }), [], now);
    expect(outcome.before.steps).toBe(OUTCOME_MIN_STEPS);
    expect(outcome.after.steps).toBe(OUTCOME_MIN_STEPS);
    expect(outcome.why).toBe("no clear difference");
  });
});
