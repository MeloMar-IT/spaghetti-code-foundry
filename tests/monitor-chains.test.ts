import { describe, expect, it } from "vitest";
import { WatcherSchema } from "../src/config.js";
import { chainLists, deadChains } from "../src/monitor/chains.js";
import type { IssueListInput } from "../src/monitor/detectors.js";
import type { RunState } from "../src/monitor/unlisted.js";
import type { IssueRecord, RepoIssueList } from "../src/queue/issue-list.js";
import { labelNames } from "../src/queue/watcher.js";

const OK = "2026-10-01T12:00:00.000Z";
const rec = (number: number, dependsOn: number[] = [], over: Partial<IssueRecord> = {}): IssueRecord =>
  ({ number, title: `t${number}`, state: "open", labels: ["claude-factory"], createdAt: OK, dependsOn, ...over });
const saved = (repo: string, issues: IssueRecord[], over: Partial<RepoIssueList> = {}): RepoIssueList => ({ repo, readAt: OK, cut: false, issues, ...over });
const watcher = (over: Record<string, unknown> = {}, status: Record<string, unknown> = {}) => {
  const cfg = WatcherSchema.parse({ id: "w", github_repo: "acme/app", every: "5m", ...over });
  return { cfg, status: { id: cfg.id, lastActions: [], lastOk: OK, ...status } as never };
};
const ISSUES = [rec(1, [7]), rec(7), rec(8)];
const none = (): RunState => "none";

describe("chainLists", () => {
  // gitflow is stubbed off: the default would read the real flow files.
  const lists = (watchers: ReturnType<typeof watcher>[], read: (repo: string) => RepoIssueList | undefined, runState: (repo: string, issue: number) => RunState = none, stories?: Set<string>) =>
    chainLists({ watchers, read, runState, gitflow: () => false, ...(stories ? { stories } : {}) });

  it("returns the list of an eligible watcher", () => {
    const out = lists([watcher()], (r) => saved(r, ISSUES));
    expect(out).toEqual([{ repo: "acme/app", watchers: ["w"], labels: ["claude-factory"], done: [], cut: false, issues: ISSUES, parked: [], skip: [] }]);
  });

  it("asks runState only for open, triggered issues that another issue names", () => {
    const asked: number[] = [];
    const issues = [rec(1, [7, 8, 9]), rec(7), rec(8, [], { labels: [] }), rec(9, [], { state: "closed" }), rec(10)];
    const out = lists([watcher()], (r) => saved(r, issues), (_r, n) => { asked.push(n); return n === 7 ? "parked" : "unknown"; });
    expect(asked).toEqual([7]);
    expect(out[0]!.parked).toEqual([7]);
  });

  it("asks runState for the parts of a wanted split original, also nested ones (#1421)", () => {
    const asked: number[] = [];
    const issues = [
      rec(1, [4]), rec(4, [], { state: "closed", stateReason: "not_planned", labels: [] }),
      rec(10, [], { partOf: 4, state: "closed", stateReason: "not_planned" }), rec(20, [], { partOf: 10 }), rec(30, [], { partOf: 99 }),
    ];
    const out = lists([watcher()], (r) => saved(r, issues), (_r, n) => { asked.push(n); return n === 20 ? "parked" : "none"; });
    expect(asked).toEqual([20]);
    expect(out[0]!.parked).toEqual([20]);
  });

  it("counts unknown, none, open and a throwing runState as not parked", () => {
    for (const s of ["unknown", "none", "open"] as RunState[]) expect(lists([watcher()], (r) => saved(r, ISSUES), () => s)[0]!.parked).toEqual([]);
    expect(lists([watcher()], (r) => saved(r, ISSUES), () => { throw new Error("x"); })[0]!.parked).toEqual([]);
  });

  it("leaves out watchers and lists that cannot be trusted", () => {
    const read = (r: string) => saved(r, ISSUES);
    expect(lists([watcher({ enabled: false })], read)).toEqual([]);
    expect(lists([watcher({}, { lastError: "x" })], read)).toEqual([]);
    expect(lists([watcher({}, { lastOk: undefined })], read)).toEqual([]);
    expect(lists([watcher({ source: "ci-failures" })], read)).toEqual([]);
    const noRepo = watcher();
    expect(lists([{ ...noRepo, cfg: { ...noRepo.cfg, github_repo: undefined } as never }], read)).toEqual([]);
    expect(lists([watcher()], () => undefined)).toEqual([]);
    expect(lists([watcher()], (r) => saved(r, ISSUES, { cut: true }))).toEqual([]);
    expect(lists([watcher()], (r) => saved(r, ISSUES, { readAt: "2026-10-01T11:00:00.000Z" }))).toEqual([]); // older than `every`
    expect(lists([watcher({ every: "soon" })], read)).toEqual([]);
  });

  it("never throws", () => {
    expect(lists([watcher()], () => { throw new Error("x"); })).toEqual([]);
    expect(chainLists({ watchers: null as never, runState: none })).toEqual([]);
  });

  it("collects the configured completion labels, and the gitflow done label only on a gitflow watcher", () => {
    const read = (r: string) => saved(r, ISSUES);
    const p = watcher({ id: "p", dependency_done_labels: ["Factory_done"] });
    const g = watcher({ id: "g", label: "other" });
    expect(lists([p], read)[0]!.done).toEqual(["Factory_done"]);
    const out = chainLists({ watchers: [p, g], read, runState: none, gitflow: (cfg) => cfg.id === "g" });
    expect(out[0]!.done).toEqual(["Factory_done", labelNames(g.cfg).done].sort());
  });

  it("gives one entry for two watchers of a repository, with both labels", () => {
    const out = lists([watcher({ id: "b", label: "other" }), watcher({ id: "a" })], (r) => saved(r, ISSUES));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ watchers: ["a", "b"], labels: ["other", "claude-factory"] });
  });

  it("is the same for mixed casing and either order of the watchers, even when the first spelling has no list", () => {
    const read = (r: string) => (r === "acme/app" ? saved(r, ISSUES) : undefined);
    const a = watcher({ id: "a", github_repo: "Acme/App" });
    const b = watcher({ id: "b", github_repo: "acme/app" });
    const one = lists([a, b], read);
    const two = lists([b, a], read);
    expect(one).toHaveLength(1);
    expect(one[0]!.repo).toBe("acme/app");
    expect(one).toEqual(two);
  });

  it("takes the newest of two saved spellings", () => {
    const read = (r: string) => saved(r, r === "Acme/App" ? [rec(2)] : [rec(3)], { readAt: r === "Acme/App" ? "2026-10-01T11:59:00.000Z" : "2026-10-01T11:58:00.000Z" });
    const out = lists([watcher({ github_repo: "acme/app" }), watcher({ id: "x", github_repo: "Acme/App" })], read);
    expect(out[0]!.issues.map((i) => i.number)).toEqual([2]);
  });

  it("marks the issues of the monitor's bug stories, current and earlier", () => {
    const out = lists([watcher()], (r) => saved(r, ISSUES), none, new Set(["acme/app#1", "acme/app#8", "acme/app#99"]));
    expect(out[0]!.skip).toEqual([1, 8]);
  });
});

describe("deadChains", () => {
  const L = (issues: IssueRecord[], over: Partial<IssueListInput> = {}): IssueListInput =>
    ({ repo: "acme/app", watchers: ["w"], labels: ["claude-factory"], cut: false, issues, parked: [], ...over });
  const bare = (n: number, over: Partial<IssueRecord> = {}) => rec(n, [], { labels: [], ...over });

  it("shows the shortest chain, sorted by story number", () => {
    const out = deadChains(L([rec(3, [2, 7]), rec(2, [7]), rec(1, [3]), bare(7)]));
    expect(out).toEqual([{ issue: 7, reason: "no-label", chains: [[1, 3, 7], [2, 7], [3, 7]] }]);
  });

  it("does not follow past a blocker", () => {
    expect(deadChains(L([rec(1, [7]), bare(7, { dependsOn: [8] }), bare(8)])).map((e) => e.issue)).toEqual([7]);
  });

  it("ignores a dependsOn that is not an array, and a self dependency", () => {
    expect(deadChains(L([rec(1, 5 as never), rec(2, [2])]))).toEqual([]);
  });

  it("gives [] for a cut list", () => {
    expect(deadChains(L([rec(1, [7]), bare(7)], { cut: true }))).toEqual([]);
  });

  // #1420: the stories of the report, waiting directly or through #1238 for #1237.
  const notPlanned = bare(1237, { state: "closed", stateReason: "not_planned" });
  const behind = [rec(1239, [1238]), rec(1240, [1238]), rec(1243, [1238])];
  const waiting = [rec(1238, [1237]), ...behind];

  it("reports an issue closed as not planned as the dead end of every chain through it", () => {
    const issues = [rec(1243, [1238]), notPlanned, rec(1239, [1238]), rec(1238, [1237]), rec(1240, [1238])];
    expect(deadChains(L(issues))).toEqual([
      { issue: 1237, reason: "not-planned", chains: [[1238, 1237], [1239, 1238, 1237], [1240, 1238, 1237], [1243, 1238, 1237]] },
    ]);
  });

  it("does not follow past an issue closed as not planned", () => {
    const blocker = { ...notPlanned, dependsOn: [9] };
    expect(deadChains(L([...waiting, blocker, bare(9)])).map((e) => e.issue)).toEqual([1237]);
  });

  it("is quiet once the stories no longer depend on it, or it is reopened or completed", () => {
    expect(deadChains(L([rec(1238), ...behind, notPlanned]))).toEqual([]); // dependency removed
    expect(deadChains(L([...waiting, rec(1237)]))).toEqual([]); // reopened with the trigger label
    expect(deadChains(L([...waiting, bare(1237, { state: "closed", stateReason: "completed" })]))).toEqual([]);
  });

  it("still walks through a skipped story, which is only left out as a waiting story", () => {
    expect(deadChains(L([...waiting, notPlanned], { skip: [1238] }))).toEqual([
      { issue: 1237, reason: "not-planned", chains: [[1239, 1238, 1237], [1240, 1238, 1237], [1243, 1238, 1237]] },
    ]);
  });

  describe("split originals (#1421)", () => {
    const split = (n: number, over: Partial<IssueRecord> = {}) => bare(n, { state: "closed", stateReason: "not_planned", ...over });
    const part = (n: number, original: number, over: Partial<IssueRecord> = {}) => bare(n, { state: "closed", partOf: original, ...over });
    const evidence = (parts: IssueRecord[]) => [rec(1226, [1225]), rec(1227, [1226]), rec(1228, [1225]), split(1225), ...parts];

    it("is no dead end when the parts are done", () => {
      expect(deadChains(L(evidence([part(1402, 1225), part(1403, 1225), part(1404, 1225)])))).toEqual([]);
    });

    it("reports a part without a trigger label, with the chain through the original", () => {
      const out = deadChains(L(evidence([part(1402, 1225), part(1403, 1225), part(1404, 1225, { state: "open" })])));
      expect(out).toEqual([{ issue: 1404, reason: "no-label", chains: [[1226, 1225, 1404], [1227, 1226, 1225, 1404], [1228, 1225, 1404]] }]);
    });

    it("reports a part closed as not planned without parts, and a parked part", () => {
      const dead = deadChains(L([rec(1, [4]), split(4), part(10, 4, { stateReason: "not_planned" })]));
      expect(dead).toEqual([{ issue: 10, reason: "not-planned", chains: [[1, 4, 10]] }]);
      const parked = deadChains(L([rec(1, [4]), split(4), part(10, 4, { state: "open", labels: ["claude-factory"] })], { parked: [10] }));
      expect(parked).toEqual([{ issue: 10, reason: "parked", chains: [[1, 4, 10]] }]);
    });

    it("still reports a not planned issue without parts", () => {
      expect(deadChains(L([rec(1, [4]), split(4)]))).toEqual([{ issue: 4, reason: "not-planned", chains: [[1, 4]] }]);
    });

    it("goes through nested splits", () => {
      const out = deadChains(L([rec(1, [4]), split(4), part(10, 4, { stateReason: "not_planned" }), part(20, 10, { state: "open" })]));
      expect(out).toEqual([{ issue: 20, reason: "no-label", chains: [[1, 4, 10, 20]] }]);
    });

    it("does not follow an original the story is a part of, directly or in a longer chain", () => {
      const sibling = part(11, 4, { state: "open" });
      expect(deadChains(L([rec(10, [4], { partOf: 4 }), split(4), sibling]))).toEqual([]);
      // 1 → 10 → 4, where 10 is a part of 4: the walk of story 1 does not enter 4 for 10, so the open sibling 11 is not reached.
      expect(deadChains(L([rec(1, [10]), rec(10, [4], { partOf: 4 }), split(4), sibling]))).toEqual([]);
    });

    it("keeps the path of another story when a part skipped its own original first", () => {
      // 10 is a part of 4 and depends on it (skipped for 10); story 2 also depends on 4 and must still reach the open sibling 11.
      const out = deadChains(L([rec(1, [10, 2]), rec(10, [4], { partOf: 4 }), rec(2, [4]), split(4), part(11, 4, { state: "open" })]));
      // Story 2 is a waiting story too, so its own chain is shown; story 10 never reaches 11 through its own original.
      expect(out).toEqual([{ issue: 11, reason: "no-label", chains: [[1, 2, 4, 11], [2, 4, 11]] }]);
    });

    it("reports split originals that are parts of each other, and ends", () => {
      expect(deadChains(L([rec(1, [4]), split(4, { partOf: 5 }), split(5, { partOf: 4 })]))).toEqual([{ issue: 4, reason: "not-planned", chains: [[1, 4]] }]);
    });

    it("reports each of two split originals that are parts of each other when one story waits for both", () => {
      const out = deadChains(L([rec(9, [4, 5]), split(4, { partOf: 5 }), split(5, { partOf: 4 })]));
      expect(out).toEqual([
        { issue: 4, reason: "not-planned", chains: [[9, 4]] },
        { issue: 5, reason: "not-planned", chains: [[9, 5]] },
      ]);
    });

    it("reports no dead end for a loop in which one original was completed", () => {
      // 5 is done, so the queue does not hold the story for it either.
      expect(deadChains(L([rec(1, [4]), split(4, { partOf: 5 }), part(5, 4)]))).toEqual([]);
    });

    it("ends when a part of a split original leads back to it through another story", () => {
      // 1 → 4 (split) → part 10 → 2 → 4 again, for another story: the second visit must not overwrite the first one's predecessor.
      const out = deadChains(L([rec(1, [4]), rec(10, [2], { partOf: 4 }), rec(2, [4, 99]), split(4), bare(99)]));
      expect(out).toEqual([{ issue: 99, reason: "no-label", chains: [[1, 4, 10, 2, 99], [2, 99], [10, 2, 99]] }]);
    });
  });
});
