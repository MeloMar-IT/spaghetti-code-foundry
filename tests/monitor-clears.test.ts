import { rmSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { detectAll, repairBlind } from "../src/monitor/blind.js";
import { clearedFingerprints, runDetectors, unjudgedFingerprints, type DetectorInput, type DetectorLike, type IssueListInput } from "../src/monitor/detectors.js";
import { mergeFindings, type Finding, type FindingInput } from "../src/monitor/findings.js";
import { repairFile, resetRepairMemory } from "../src/monitor/repair-log.js";
import { repairStateFile } from "../src/monitor/repair-state.js";
import { ALL_DETECTORS } from "../src/monitor/work-detectors.js";
import type { IssueRecord } from "../src/queue/issue-list.js";

const NOW = new Date("2026-10-01T12:00:00Z");
const MIN = 60_000;
const HOUR = 3_600_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const config = ConfigSchema.parse({}).monitor;
const input = (over: Partial<DetectorInput> = {}): DetectorInput => ({ now: NOW, asleep: false, config, runs: [], watchers: [], log: [], queue: { pending: [], active: [], concurrency: 2 }, monitorId: "mon", ...over });

const stored = (fingerprint: string, over: Partial<Finding> = {}): Finding => ({
  detector: fingerprint.split("|")[0]!, fingerprint, severity: "minor", summary: "x", evidence: {}, about: "foundry",
  firstSeen: ago(10 * MIN), lastSeen: ago(10 * MIN), count: 1, gone: false, ...over,
});
const old = (fingerprint: string) => stored(fingerprint, { firstSeen: ago(30 * HOUR), lastSeen: ago(25 * HOUR) });
const failedDetector = (name: string): FindingInput => ({ detector: "detector-failed", fingerprint: `detector-failed|${name}`, severity: "major", summary: "x", evidence: {}, about: "foundry" });

/** One check: what is resolved and held, and the merged findings. */
function check(have: Finding, over: Partial<DetectorInput> = {}, found: FindingInput[] = [], detectors: readonly DetectorLike[] = ALL_DETECTORS) {
  const i = input(over);
  const cleared = clearedFingerprints(detectors, [have], found, i);
  const unjudged = unjudgedFingerprints(detectors, [have], found, i);
  const merged = mergeFindings([have], found, NOW, new Set(cleared), new Set(unjudged));
  return { cleared, unjudged, merged, after: merged.findings.find((f) => f.fingerprint === have.fingerprint)! };
}

describe("queue-stalled closes when it is judged", () => {
  const started = { lastStart: ago(MIN) };

  it("is gone at the first check that judged it, and stays stored", () => {
    const { cleared, merged, after } = check(stored("queue-stalled"), started);
    expect(cleared).toEqual(["queue-stalled"]);
    expect(after).toMatchObject({ gone: true, streak: 0 });
    expect(merged.gone.map((f) => f.fingerprint)).toEqual(["queue-stalled"]);
  });

  it.each([
    ["asleep", { ...started, asleep: true }],
    ["a restart is pending", { ...started, restart: { why: "new_version" as const, since: ago(MIN) } }],
    ["the last start is unknown", {}],
  ])("stays open when %s, also after 24 hours", (_why, over) => {
    for (const have of [stored("queue-stalled"), old("queue-stalled")]) {
      const { cleared, after } = check(have, over);
      expect(cleared).toEqual([]);
      expect(after).toMatchObject({ gone: false, streak: 0 });
    }
  });

  it("is not resolved while it is still found", () => {
    const found: FindingInput = { detector: "queue-stalled", fingerprint: "queue-stalled", severity: "critical", summary: "x", evidence: {}, about: "foundry" };
    const { cleared, unjudged, after } = check(stored("queue-stalled"), started, [found]);
    expect([cleared, unjudged]).toEqual([[], []]);
    expect(after.gone).toBe(false);
  });

  it("leaves an already gone finding alone", () => {
    expect(check(stored("queue-stalled", { gone: true }), started).cleared).toEqual([]);
  });
});

const issue = (number: number, over: Partial<IssueRecord> = {}): IssueRecord => ({ number, title: "t", state: "open", labels: [], createdAt: ago(HOUR), dependsOn: [], ...over });
const list = (seven: Partial<IssueRecord>, over: Partial<IssueListInput> = {}): IssueListInput => ({
  repo: "acme/app", watchers: ["w"], labels: ["claude-factory"], cut: false, parked: [],
  issues: [issue(1, { labels: ["claude-factory"], dependsOn: [7] }), issue(7, seven)], ...over,
});
const watchers = [{ cfg: WatcherSchema.parse({ id: "w", source: "issues", github_repo: "Acme/App", every: "5m" }), status: { id: "w", lastActions: [] } }];
const chain = "dead-chain|acme/app#7";

describe("dead-chain closes when the repository was judged", () => {
  const endings: [string, Partial<IssueRecord>][] = [
    ["closed", { state: "closed", stateReason: "completed" }],
    ["labelled", { labels: ["claude-factory"] }],
  ];
  it.each(endings)("is gone once the blocking issue is %s", (_what, seven) => {
    const over = { watchers, issueLists: [list(seven)] };
    expect(runDetectors(ALL_DETECTORS, input(over)).filter((f) => f.detector === "dead-chain")).toEqual([]);
    const { cleared, after } = check(stored(chain), over);
    expect(cleared).toEqual([chain]);
    expect(after.gone).toBe(true);
  });

  it("compares the repository without regard to case", () => {
    expect(check(stored(chain), { watchers, issueLists: [list({ state: "closed" }, { repo: "Acme/App" })] }).cleared).toEqual([chain]);
  });

  it.each([
    ["the lists are unknown", undefined],
    ["there is no list", []],
    ["only another repository has a list", [list({}, { repo: "acme/other" })]],
    ["the list is cut", [list({}, { cut: true })]],
  ])("stays open when %s, also after 24 hours", (_why, issueLists) => {
    for (const have of [stored(chain), old(chain)]) {
      const { cleared, after } = check(have, { watchers, issueLists });
      expect(cleared).toEqual([]);
      expect(after.gone).toBe(false);
    }
  });

  it("stays open while the run of the blocking issue is unknown, also after 24 hours", () => {
    for (const have of [stored(chain), old(chain)]) {
      const { after } = check(have, { watchers, issueLists: [list({ labels: ["claude-factory"] }, { unknown: [7] })] });
      expect(after.gone).toBe(false);
    }
  });

  it("holds a parked chain while a run is unreadable, but not once the issue is closed", () => {
    const parked = stored(chain, { evidence: { deadEnd: { issue: 7, reason: "parked", chains: [[1, 7]] } } });
    const broken = (seven: Partial<IssueRecord>) => ({ watchers, unreadableRunSince: () => true, issueLists: [list(seven)] });
    expect(check(parked, broken({ labels: ["claude-factory"] })).after.gone).toBe(false);
    expect(check(parked, broken({ state: "closed" })).after.gone).toBe(true);
  });

  describe("a held parked chain, run unreadable, older than 24 hours", () => {
    const parked = () => ({ ...old(chain), evidence: { deadEnd: { issue: 7, reason: "parked" as const, chains: [[1, 7]] } } });
    const broken = (lists: IssueListInput[]) => ({ watchers, unreadableRunSince: () => true, issueLists: lists });
    const on = ["claude-factory"];

    it.each([[{ unknown: [7] }], [{}]])("is gone once the blocking issue has a completion label (%j)", (over) => {
      const lists = [list({ labels: [...on, "done"] }, { done: ["done"], ...over })];
      expect(runDetectors(ALL_DETECTORS, input(broken(lists))).filter((f) => f.detector === "dead-chain")).toEqual([]);
      const r = check(parked(), broken(lists));
      expect(r.cleared).toEqual([chain]);
      expect(r.unjudged).toEqual([]);
      expect(r.after.gone).toBe(true);
    });

    it("is gone once the waiting story no longer depends on the issue", () => {
      const lists = [list({ labels: on }, { unknown: [7], issues: [issue(1, { labels: on, dependsOn: [] }), issue(7, { labels: on })] })];
      expect(check(parked(), broken(lists)).after.gone).toBe(true);
    });

    it("is held while the story waits through another issue, and gone once that one lets go", () => {
      const through = (three: number[]) => [list({ labels: on }, { unknown: [7], issues: [issue(1, { labels: on, dependsOn: [3] }), issue(3, { labels: on, dependsOn: three }), issue(7, { labels: on })] })];
      const held = check(parked(), broken(through([7])));
      expect(held.after.gone).toBe(false);
      expect(held.unjudged).toEqual([chain]);
      expect(check(parked(), broken(through([]))).after.gone).toBe(true);
    });

    it("is held when the label is not a completion label", () => {
      const lists = [list({ labels: [...on, "done"] }, { done: [] })];
      expect(check(parked(), broken(lists)).after.gone).toBe(false);
    });
  });

  it("expires after 24 hours when no enabled watcher has the repository any more", () => {
    expect(check(old(chain), { watchers: [], issueLists: [] }).after.gone).toBe(true);
    expect(check(stored(chain), { watchers: [], issueLists: [] }).after.gone).toBe(false);
  });

  it("does not judge a fingerprint it cannot read", () => {
    expect(check(stored("dead-chain|garbage"), { watchers, issueLists: [list({})] }).cleared).toEqual([]);
  });
});

describe("failures and other detectors", () => {
  const judged = { watchers, lastStart: ago(MIN), issueLists: [list({ state: "closed" })] };

  it.each(["queue-stalled", chain])("keeps %s open while its detector failed", (fingerprint) => {
    const name = fingerprint.split("|")[0]!;
    const { cleared, after } = check(old(fingerprint), judged, [failedDetector(name)]);
    expect(cleared).toEqual([]);
    expect(after.gone).toBe(false);
  });

  it.each(["watcher-silent|w1", "repair-failed|x", "error-budget-low|x", "skill-source-check|x"])("never resolves or holds %s", (fingerprint) => {
    const { cleared, unjudged } = check(stored(fingerprint), judged);
    expect([cleared, unjudged]).toEqual([[], []]);
  });

  it("keeps the 24-hour rule for a detector without the hook", () => {
    expect(check(stored("watcher-silent|w1"), judged).after.gone).toBe(false);
    expect(check(old("watcher-silent|w1"), judged).after.gone).toBe(true);
  });

  it("holds the finding and does not throw when the hook throws", () => {
    const boom: DetectorLike = { name: "boom", description: "d", run: () => [], clears: () => { throw new Error("x"); } };
    const { cleared, after } = check(old("boom|1"), {}, [], [boom]);
    expect(cleared).toEqual([]);
    expect(after.gone).toBe(false);
  });
});

describe("the inputs of a second run", () => {
  type Queue = DetectorInput["queue"];
  const job: Queue["pending"][number] = { runId: "q1", enqueuedAt: ago(5 * HOUR), kind: "run", lockKey: undefined, repoLock: undefined, source: undefined, waitingFor: undefined, githubRepo: undefined, issue: undefined, flow: undefined, repo: undefined, task: undefined };
  const queue: Queue = { pending: [job], active: [], concurrency: 2 };
  const first = input({ queue, lastStart: ago(90 * MIN) });
  const run = (again: () => DetectorInput) => {
    rmSync(repairStateFile(), { force: true });
    rmSync(repairFile(), { force: true });
    resetRepairMemory();
    const detectors: DetectorLike[] = [{ name: "quiet", description: "d", run: () => [] }];
    const blind = { everyMs: 5 * MIN, logKnown: false };
    let used = first;
    repairBlind(detectAll(detectors, first, blind), { detectors, input: first, blind, now: NOW, again, used: (i) => { used = i; }, log: () => {} });
    return used;
  };

  it("are the ones what is over is judged from", () => {
    const second = { ...first, restart: { why: "new_version" as const, since: ago(MIN) } };
    const used = run(() => second);
    expect(used).toBe(second);
    expect(clearedFingerprints(ALL_DETECTORS, [stored("queue-stalled")], [], used)).toEqual([]);
  });

  it("stay the first ones when the second run fails", () => {
    expect(run(() => { throw new Error("x"); })).toBe(first);
  });
});
