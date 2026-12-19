// test-budget: the file takes about 100 s alone, and about 90% of that is loading its module graph (transform); its tests take about 5 s.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { planCi, writeCi, type CiRun } from "../src/ci-watch.js";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { readFindings, saveFindings } from "../src/monitor/findings.js";
import { checkFixes } from "../src/monitor/fix.js";
import { mergeKeepingUnknown } from "../src/monitor/branch-red.js";
import { redBranchSources } from "../src/monitor/incident-check.js";
import { Monitor } from "../src/monitor/monitor.js";
import { NO_STORY_AUTONOMY, writeRed, type RedState } from "../src/red-base.js";

// The real chain of the branch-red detector: state files written by the real writers -> the real readers (as the watchers
// wire them) -> the registered detectors (no override) -> the findings file. Only the clock and the scheduler are fakes.

const T0 = new Date("2026-12-01T10:00:00.000Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const SHA = "abcdef0123456789abcdef0123456789abcdef01";
const FP = "branch-red|acme/app|develop";

let dir: string;
let clock: Date;
let logs: string[];
const file = (n: string) => join(dir, n);
const at = (ms: number) => new Date(T0.getTime() + ms).toISOString();
const red = (over: Partial<RedState> = {}): RedState => ({ branch: "develop", commit: SHA, failing: ["a.B.c"], assertions: [], since: at(0), held: true, ...over });

const monitor = (): Monitor => {
  const scheduler = { briefs: () => [], get: () => undefined, queue: () => ({ active: [], pending: [] }) } as unknown as ConstructorParameters<typeof Monitor>[1]["scheduler"];
  return new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
    scheduler, watchers: () => [], thresholds: () => ConfigSchema.parse({}).monitor, log: (l) => logs.push(l), file: file("findings.json"), now: () => clock,
    incidents: { file: file("incidents.json"), ...redBranchSources(file("runs"), () => new Set(["acme/app"])) },
  });
};
const mine = () => readFindings(file("findings.json")).findings.filter((f) => f.detector === "branch-red");
const fixBlocked = () => readFindings(file("findings.json")).findings.filter((f) => f.detector === "red-fix-blocked");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "branch-red-chain-"));
  clock = new Date(T0.getTime() + 45 * MIN);
  logs = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("branch-red, from the state files to the saved finding", () => {
  it("finds a base branch red for 45 minutes, keeps it over a restart, an unreadable file and a long outage, and ends it on recovery", async () => {
    writeRed(file("red-base.json"), "acme/app", "develop", red());
    let m = monitor();
    await m.tick(true);
    expect(m.status.lastError).toBeUndefined();
    expect(mine()).toMatchObject([{ fingerprint: FP, gone: false, count: 1, severity: "major", evidence: { commit: SHA, counts: { red_minutes: 45 } } }]);

    // A restart: a new monitor on the same files sees the same finding, not a second one.
    clock = new Date(clock.getTime() + 5 * MIN);
    m = monitor();
    await m.tick(true);
    expect(mine()).toMatchObject([{ fingerprint: FP, gone: false, count: 2 }]);

    // The state file is damaged for more than a day: the finding stays open, and the log says why, once.
    writeFileSync(file("red-base.json"), "{broken");
    for (const hours of [1, 26, 27]) {
      clock = new Date(T0.getTime() + hours * HOUR);
      await m.tick(true);
      expect(m.status.lastError).toBeUndefined();
      // Kept as it was: no new sighting, so the count stays.
      expect(mine(), `after ${hours} hours`).toMatchObject([{ fingerprint: FP, gone: false, count: 2, lastSeen: at(50 * MIN) }]);
    }
    expect(logs.filter((l) => l.includes("could not be read"))).toHaveLength(1);

    // The branch is green again and the file reads again: the finding ends at once (it was last seen over 24 hours ago).
    // writeRed never writes over a damaged file: a person removes it
    expect(() => writeRed(file("red-base.json"), "acme/app", "develop", red())).toThrow("not valid JSON");
    rmSync(file("red-base.json"));
    writeRed(file("red-base.json"), "acme/app", "develop", red({ cleared: at(28 * HOUR) }));
    await m.tick(true);
    expect(logs.some((l) => l.includes("can be read again"))).toBe(true);
    expect(mine()).toMatchObject([{ fingerprint: FP, gone: true }]);
  });

  it("a branch red in both sources stays open when one source is unreadable and the other recovers, and ends when both read green", async () => {
    const ciRun: CiRun = { id: 1, workflow: 9, name: "CI", path: "", event: "push", conclusion: "failure", at: at(0) };
    const plan = planCi(undefined, { repo: "acme/app", main: "main", develop: "develop", reads: new Map([["develop", [ciRun]], ["main", []]]), now: at(0) }).next;
    writeCi(file("ci-watch.json"), "acme/app", plan);
    writeRed(file("red-base.json"), "acme/app", "develop", red());
    const m = monitor();
    await m.tick(true);
    expect(mine()).toMatchObject([{ fingerprint: FP, evidence: { sources: ["base", "ci"] } }]);

    // CI cannot be read, the baseline is still red: the evidence names only the baseline, but both sources still hold it.
    writeFileSync(file("ci-watch.json"), "{broken");
    clock = new Date(T0.getTime() + HOUR);
    await m.tick(true);
    expect(mine()).toMatchObject([{ gone: false, count: 2, evidence: { sources: ["base", "ci"], lines: ["the Foundry's baseline tests fail on abcdef0"] } }]);

    // The baseline recovers, CI is still unreadable, more than a day later: not gone.
    writeRed(file("red-base.json"), "acme/app", "develop", red({ cleared: at(26 * HOUR) }));
    clock = new Date(T0.getTime() + 27 * HOUR);
    await m.tick(true);
    expect(mine()).toMatchObject([{ gone: false, count: 2 }]);

    // CI reads again and is green: it ends.
    const green = planCi(plan, { repo: "acme/app", main: "main", develop: "develop", reads: new Map([["develop", [{ ...ciRun, id: 2, conclusion: "success", at: at(26 * HOUR) }]], ["main", []]]), now: at(27 * HOUR) }).next;
    rmSync(file("ci-watch.json")); // writeCi reads the old file first, so the damaged one is replaced
    writeCi(file("ci-watch.json"), "acme/app", green);
    await m.tick(true);
    expect(mine()).toMatchObject([{ gone: true }]);
  });

  it("damaged evidence in the findings file does not stop the check; the finding is kept while a source is unreadable", async () => {
    writeRed(file("red-base.json"), "acme/app", "develop", red());
    const m = monitor();
    await m.tick(true);
    const stored = JSON.parse(readFileSync(file("findings.json"), "utf8")) as { findings: { fingerprint: string; evidence: Record<string, unknown> }[] };
    for (const evidence of [{ sources: "ci", lines: [null] }, { sources: [null, 7], lines: "x" }, { sources: {}, lines: [1, { a: 1 }] }]) {
      const mine1 = stored.findings.find((f) => f.fingerprint === FP)!;
      mine1.evidence = evidence;
      writeFileSync(file("findings.json"), JSON.stringify(stored));
      writeFileSync(file("red-base.json"), "{broken");
      clock = new Date(clock.getTime() + 26 * HOUR);
      await m.tick(true);
      expect(m.status.lastError).toBeUndefined();
      expect(mine()).toMatchObject([{ fingerprint: FP, gone: false }]);
    }
  });

  it("a branch that recovered ends while the other source stays unreadable, and the other finding is kept as it was", async () => {
    const ciRun: CiRun = { id: 1, workflow: 9, name: "CI", path: "", event: "push", conclusion: "failure", at: at(0) };
    const plan = planCi(undefined, { repo: "acme/app", main: "main", develop: "develop", reads: new Map([["develop", [ciRun]], ["main", []]]), now: at(0) }).next;
    writeCi(file("ci-watch.json"), "acme/app", plan);
    writeRed(file("red-base.json"), "acme/app", "main", red({ branch: "main" }));
    const m = monitor();
    await m.tick(true);
    const open = () => Object.fromEntries(mine().map((f) => [f.fingerprint, f]));
    expect(Object.keys(open()).sort()).toEqual([FP, "branch-red|acme/app|main"]);

    // The CI file is damaged, and the base branch is green again, 26 hours later.
    writeFileSync(file("ci-watch.json"), "{broken");
    writeRed(file("red-base.json"), "acme/app", "main", red({ branch: "main", cleared: at(25 * HOUR) }));
    clock = new Date(T0.getTime() + 26 * HOUR);
    await m.tick(true);
    expect(m.status.lastError).toBeUndefined();
    expect(open()[FP]).toMatchObject({ gone: false, count: 1, lastSeen: at(45 * MIN) });
    expect(open()["branch-red|acme/app|main"]).toMatchObject({ gone: true });
  });

  it("a stale or failed CI read, and a damaged entry, do not end a finding", async () => {
    const ciRun: CiRun = { id: 1, workflow: 9, name: "CI", path: "", event: "push", conclusion: "failure", at: at(0) };
    const reads = (r: CiRun[]) => new Map([["develop", r], ["main", []]]);
    const plan = planCi(undefined, { repo: "acme/app", main: "main", develop: "develop", reads: reads([ciRun]), now: at(0) }).next;
    writeCi(file("ci-watch.json"), "acme/app", plan);
    const m = monitor();
    await m.tick(true);
    expect(mine()).toMatchObject([{ fingerprint: FP, gone: false }]);

    // The state says green, but it was last read long ago; then the newest read failed.
    const green = planCi(plan, { repo: "acme/app", main: "main", develop: "develop", reads: reads([{ ...ciRun, id: 2, conclusion: "success", at: at(HOUR) }]), now: at(HOUR) }).next;
    for (const state of [green, { ...green, readAt: at(30 * HOUR), error: "GitHub CI could not be read: x" }, { ...green, readAt: at(30 * HOUR), workflows: { "9": null as never } }]) {
      writeCi(file("ci-watch.json"), "acme/app", state);
      clock = new Date(T0.getTime() + 30 * HOUR);
      await m.tick(true);
      expect(mine()).toMatchObject([{ fingerprint: FP, gone: false, count: 1 }]);
    }

    writeCi(file("ci-watch.json"), "acme/app", { ...green, readAt: at(30 * HOUR) });
    await m.tick(true);
    expect(mine()).toMatchObject([{ gone: true }]);
  });

  it("a gone finding with a story gets no time without the problem while its source cannot be read", async () => {
    writeRed(file("red-base.json"), "acme/app", "develop", red());
    const m = monitor();
    await m.tick(true);
    const story = { repo: "acme/app", issue: 1, url: "https://example.invalid/1", at: at(45 * MIN), seen: 0, closedAt: at(HOUR), clockAt: at(HOUR), clockWhy: "restart" as const, workedMs: 23 * HOUR };
    saveFindings(readFindings(file("findings.json")).findings.map((f) => ({ ...f, gone: true, report: story })), file("findings.json"));
    writeFileSync(file("red-base.json"), "{broken");
    const sources = redBranchSources(file("runs"), () => new Set(["acme/app"]));
    const merged = mergeKeepingUnknown(readFindings(file("findings.json")).findings, [], { ciReds: [], unsure: (...a) => sources.redUnsure!(...a, clock) }, clock);
    const later = new Date(T0.getTime() + 30 * HOUR);
    const opts = { target: "acme/app", now: later, waitDays: 7, worked: 2 * HOUR };
    expect(checkFixes(merged.findings, { ...opts, unknown: merged.unknown }).events).toEqual([]);
    expect(checkFixes(merged.findings, opts).events).toMatchObject([{ event: "fixed" }]);
  });

  it("finds a develop branch red in GitHub CI, and an unreadable source does not hide the readable one", async () => {
    const run = (id: number, conclusion: string, ms: number): CiRun => ({ id, workflow: 9, name: "CI", path: "", event: "push", conclusion, at: at(ms) });
    const plan = planCi(undefined, { repo: "acme/app", main: "main", develop: "develop", reads: new Map([["develop", [run(1, "failure", 0)]], ["main", []]]), now: at(0) }).next;
    writeCi(file("ci-watch.json"), "acme/app", plan);
    writeFileSync(file("red-base.json"), "{broken");
    const m = monitor();
    await m.tick(true);
    expect(m.status.lastError).toBeUndefined();
    expect(mine()).toMatchObject([{ fingerprint: FP, gone: false, evidence: { lines: ["GitHub CI workflow CI fails"], counts: { red_minutes: 45 } } }]);
    expect(logs.some((l) => l.includes("red base branch state could not be read"))).toBe(true);
  });

  it("red-fix-blocked: a readable state without the reason is not in doubt, so the finding ends after a day; branch-red stays open", async () => {
    writeRed(file("red-base.json"), "acme/app", "develop", red({ problem: NO_STORY_AUTONOMY }));
    const m = monitor();
    await m.tick(true);
    expect(fixBlocked()).toMatchObject([{ fingerprint: "red-fix-blocked|acme/app|develop", gone: false, severity: "major" }]);

    // The retry worked: the reason is cleared in the state file, the branch is still red. Not kept as unknown, so it is
    // not seen again and ends with the usual day (before the fix, the unreadable-looking red state kept it open for good).
    clock = new Date(clock.getTime() + 5 * MIN);
    writeRed(file("red-base.json"), "acme/app", "develop", red());
    await m.tick(true);
    expect(fixBlocked()).toMatchObject([{ gone: false, streak: 0 }]);
    clock = new Date(clock.getTime() + 25 * HOUR);
    writeRed(file("red-base.json"), "acme/app", "develop", red());
    await m.tick(true);
    expect(fixBlocked()).toMatchObject([{ gone: true }]);
    expect(mine()).toMatchObject([{ fingerprint: FP, gone: false }]);
  });

  it("red-fix-blocked: kept over a restart, the same finding and not a second one", async () => {
    writeRed(file("red-base.json"), "acme/app", "develop", red({ problem: NO_STORY_AUTONOMY }));
    await monitor().tick(true);
    expect(fixBlocked()).toMatchObject([{ count: 1, gone: false }]);

    clock = new Date(clock.getTime() + 5 * MIN);
    await monitor().tick(true);
    expect(fixBlocked()).toMatchObject([{ fingerprint: "red-fix-blocked|acme/app|develop", count: 2, gone: false }]);
  });

  it("red-fix-blocked: kept while the file or the entry cannot be read, and ends once read without the reason while still red", async () => {
    writeRed(file("red-base.json"), "acme/app", "develop", red({ problem: NO_STORY_AUTONOMY }));
    const m = monitor();
    await m.tick(true);
    const kept = [{ gone: false, count: 1, lastSeen: at(45 * MIN) }];
    expect(fixBlocked()).toMatchObject(kept);

    writeFileSync(file("red-base.json"), "{broken");
    for (const hours of [1, 26, 27]) {
      clock = new Date(T0.getTime() + hours * HOUR);
      await m.tick(true);
      expect(m.status.lastError).toBeUndefined();
      expect(fixBlocked(), `after ${hours} hours`).toMatchObject(kept);
    }
    expect(() => writeRed(file("red-base.json"), "acme/app", "develop", red())).toThrow("not valid JSON");
    expect(readFileSync(file("red-base.json"), "utf8")).toBe("{broken");

    // The file reads again, but the branch's entry is damaged.
    rmSync(file("red-base.json"));
    writeRed(file("red-base.json"), "acme/app", "develop", red({ problem: NO_STORY_AUTONOMY, failing: "a.B.c" as never }));
    await m.tick(true);
    expect(fixBlocked()).toMatchObject(kept);
    expect(logs.filter((l) => l.includes("could not be read"))).toHaveLength(1);
    expect(logs.some((l) => l.includes("can be read again"))).toBe(true);

    writeRed(file("red-base.json"), "acme/app", "develop", red());
    clock = new Date(T0.getTime() + 28 * HOUR);
    await m.tick(true);
    expect(fixBlocked()).toMatchObject([{ gone: true }]);
    expect(mine()).toMatchObject([{ fingerprint: FP, gone: false }]);
  });
});
