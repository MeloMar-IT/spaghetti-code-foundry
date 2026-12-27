import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { campaignMarker, type FilingDeps } from "../src/campaigns/filing.js";
import { CampaignSchema, type Campaign, type CampaignRepo } from "../src/campaigns/model.js";
import { campaignNext, campaignSpend, CLOSED_BEFORE_RUN, CLOSED_CHECK_MS, decideCampaign, fileNew, repoEnd, resolveAttempt, startCampaignSweep, sweepCampaigns, type CampaignSweepDeps, type Pass, type SweepProgress } from "../src/campaigns/sweep.js";
import { campaignsDir, claimLease, endFiling, listCampaigns, readCampaign, recordFiling, releaseAttempt } from "../src/campaigns/store.js";
import { ConfigSchema, type WatcherConfig } from "../src/config.js";
import type { RestIssue } from "../src/github.js";

// Unit tests of the sweep of an approved campaign (#1763): the real campaign files in the test's data folder, an in-memory story store,
// no gh process and no server.

const OWNER = "11111111-1111-4111-8111-111111111111";
const ID = "33333333-3333-4333-8333-333333333333";
const NOW = new Date("2026-03-01T12:00:00.000Z");
const FAR = "2099-01-01T00:00:00.000Z";

const watcher = (repo: string, over: Partial<WatcherConfig> = {}): WatcherConfig => {
  const base = ConfigSchema.parse({ watchers: [{ id: `w-${repo.replace("/", "-")}`, github_repo: "acme/app", every: "24h" }] }).watchers[0]!;
  return { ...base, github_repo: repo, label: "build-it", ...over };
};
const NAMES = ["acme/a", "acme/b", "acme/c", "acme/d"];
const repo = (name: string, over: Partial<CampaignRepo> = {}): CampaignRepo => ({ name, repoId: `id-${name}`, ...over });
const camp = (repos: CampaignRepo[], over: Partial<Campaign> = {}): Campaign => ({
  version: 1, id: ID, title: "Bump Node", text: "Use Node 22", owner: OWNER, workspace: "default", created: "2026-01-01T00:00:00.000Z",
  state: "running", dryRun: 2, parallel: 3, capUsd: 5, repos, ...over,
});
const filed = (name: string, issue: number, over: Partial<CampaignRepo> = {}): CampaignRepo => repo(name, { filing: "filed", issue, ...over });
const put = (c: Campaign): Campaign => {
  mkdirSync(campaignsDir(), { recursive: true });
  writeFileSync(join(campaignsDir(), `${c.id}.json`), JSON.stringify(c));
  return c;
};
const steal = (): void => {
  const c = readCampaign(ID)!;
  put({ ...c, sweep: { by: "other-sweep", until: FAR } });
};
const now = () => NOW;

/** The GitHub side: one list of issues per repository, with switches for each failure. */
class World {
  issues = new Map<string, RestIssue[]>();
  creates = 0;
  listThrows = false;
  cut = false;
  failCreateAt = new Set<number>();
  loseAnswer = false;
  commitThrows = false;
  commits: { issue: number; guard: unknown }[] = [];
  onCreate: () => void = () => {};
  watchers: WatcherConfig[] = NAMES.map((n) => watcher(n));
  owned = true;
  off = false;
  spend = new Map<string, number>();
  progress: SweepProgress = new Map();
  filingCalls = 0;
  onFilingCall: (n: number) => void = () => {};
  guard = (): void => {};
  plant(name: string, number: number, body: string): void {
    this.issues.set(name, [...(this.issues.get(name) ?? []), { number, state: "open", title: "t", body, html_url: `https://github.com/${name}/issues/${number}`, created_at: "2026-01-01T00:00:00Z" }]);
  }
  count(name: string): number {
    return (this.issues.get(name) ?? []).length;
  }
  /** Runs while a lookup is pending (after the decision): a test changes the limits or the spend here. */
  onList: (name: string) => void = () => {};
  store = (name: string): ReturnType<NonNullable<FilingDeps["store"]>> => ({
    listAll: async () => {
      this.onList(name);
      if (this.listThrows) throw new Error("lookup failed");
      return { issues: [...(this.issues.get(name) ?? [])], cut: this.cut };
    },
    create: async (o) => {
      this.creates++;
      this.onCreate();
      if (this.failCreateAt.has(this.creates)) throw new Error("create refused");
      const number = 100 + this.count(name) + 1;
      const issue: RestIssue = { number, state: "open", title: o.title, body: o.body, html_url: `https://github.com/${name}/issues/${number}`, created_at: "2026-01-01T00:00:00Z" };
      this.issues.set(name, [...(this.issues.get(name) ?? []), issue]);
      if (this.loseAnswer) throw new Error("the answer was lost");
      return issue;
    },
    commitCreated: async (issue, _t, guard) => {
      if (this.commitThrows) throw new Error("commit failed");
      this.commits.push({ issue, guard });
    },
  });
  deps(over: Partial<CampaignSweepDeps> = {}): CampaignSweepDeps {
    return {
      list: () => listCampaigns(),
      progress: () => new Map(this.progress),
      storySpend: () => this.spend,
      filing: () => {
        this.onFilingCall(++this.filingCalls);
        return {
          watchers: this.watchers,
          asOwner: (_o, _n, fn) => fn(),
          stillOwned: () => this.owned,
          guardFor: () => this.guard,
          timeoutMs: 1000,
          store: this.store,
        };
      },
      log: () => {},
      now,
      off: () => this.off,
      token: "tok-a",
      ...over,
    };
  }
  pass(token = "tok-a"): Pass {
    return { d: this.deps(), token, now, off: () => this.off };
  }
}

let w: World;
beforeEach(() => {
  rmSync(campaignsDir(), { recursive: true, force: true });
  w = new World();
});

const stateOf = (name: string): CampaignRepo => readCampaign(ID)!.repos.find((r) => r.name === name)!;
const abc = (): CampaignRepo[] => NAMES.slice(0, 3).map((n) => repo(n));

describe("repoEnd", () => {
  const none: SweepProgress = new Map();
  it("tells unfiled, open and ended repositories apart", () => {
    expect(repoEnd(repo("a"), none)).toBe("unfiled");
    expect(repoEnd(repo("a", { filing: "pending" }), none)).toBe("open");
    expect(repoEnd(repo("a", { filing: "not_watched", reason: "x" }), none)).toBe("ended");
    expect(repoEnd(repo("a", { filing: "failed", reason: "x", checked: true }), none)).toBe("ended");
    expect(repoEnd(filed("a", 1, { outcome: "done" }), none)).toBe("ended");
  });
  it("keeps a failed filing that no lookup has checked open: its story may exist", () => {
    expect(repoEnd(repo("a", { filing: "failed", reason: "x" }), none)).toBe("open");
  });
  it("reads a filed story from the progress; a story without progress is open", () => {
    const r = filed("a", 1);
    expect(repoEnd(r, new Map([[r.repoId, { state: "done" }]]))).toBe("ended");
    expect(repoEnd(r, new Map([[r.repoId, { state: "failed" }]]))).toBe("ended");
    for (const s of ["queued", "building", "waiting", "pull_request", "open"]) expect(repoEnd(r, new Map([[r.repoId, { state: s }]]))).toBe("open");
    expect(repoEnd(r, none)).toBe("open");
  });
});

describe("decideCampaign", () => {
  const four = (n: number, extra: Partial<Campaign> = {}): Campaign => camp([...Array.from({ length: n }, (_, i) => filed(`acme/f${i}`, i + 1)), ...NAMES.map((x) => repo(x))], extra);
  it("fills the free places, in stored order: open 2 files 1, open 3 and 4 file none", () => {
    const d2 = decideCampaign(four(2), new Map(), 0);
    expect(d2).toMatchObject({ state: "running", open: 2 });
    expect(d2.file.map((r) => r.name)).toEqual(["acme/a"]);
    expect(decideCampaign(four(3), new Map(), 0).file).toEqual([]);
    expect(decideCampaign(four(4), new Map(), 0).file).toEqual([]);
  });
  it("counts a pending attempt as open and files nothing while one is not settled", () => {
    const c = camp([repo("acme/p", { filing: "pending" }), repo("acme/a"), repo("acme/b")]);
    expect(decideCampaign(c, new Map(), 0)).toMatchObject({ state: "running", open: 1, file: [] });
  });
  it("skips filed and ended repositories when it picks", () => {
    const c = camp([filed("acme/x", 1, { outcome: "done" }), repo("acme/n", { filing: "failed", reason: "r", checked: true }), repo("acme/a"), repo("acme/b")], { parallel: 1 });
    expect(decideCampaign(c, new Map(), 0).file.map((r) => r.name)).toEqual(["acme/a"]);
  });
  it("files nothing while a failed filing is unchecked, and keeps a dry run from ending", () => {
    const running = camp([repo("acme/n", { filing: "failed", reason: "r" }), repo("acme/a")]);
    expect(decideCampaign(running, new Map(), 0)).toMatchObject({ state: "running", open: 1, file: [] });
    const dry = camp([repo("acme/n", { filing: "failed", reason: "r" }), repo("acme/a")], { state: "dry_run", dryRun: 1 });
    expect(decideCampaign(dry, new Map(), undefined).state).toBe("dry_run");
    expect(decideCampaign({ ...dry, repos: [repo("acme/n", { filing: "failed", reason: "r", checked: true }), repo("acme/a")] }, new Map(), undefined).state).toBe("awaiting_approval");
  });
  it("files below the cap and stops at and above it", () => {
    const c = four(0);
    expect(decideCampaign(c, new Map(), 4.99).file.length).toBe(3);
    for (const spent of [5, 6]) expect(decideCampaign(c, new Map(), spent)).toMatchObject({ state: "cap_reached", file: [] });
  });
  it("keeps the state and files nothing when the spend cannot be read", () => {
    expect(decideCampaign(four(0), new Map(), undefined)).toMatchObject({ state: "running", file: [] });
    expect(decideCampaign(four(0, { state: "cap_reached" }), new Map(), undefined)).toMatchObject({ state: "cap_reached", file: [] });
  });
  it("goes on from cap_reached when the spend is below the cap again", () => {
    expect(decideCampaign(four(0, { state: "cap_reached" }), new Map(), 1)).toMatchObject({ state: "running" });
  });
  it("finishes when every repository ended, also from cap_reached", () => {
    const c = camp([filed("acme/a", 1, { outcome: "done" }), repo("acme/b", { filing: "not_watched", reason: "r" })]);
    expect(decideCampaign(c, new Map(), 0).state).toBe("finished");
    expect(decideCampaign({ ...c, state: "cap_reached" }, new Map(), 99).state).toBe("finished");
  });
  it("moves a dry run to awaiting_approval only when every dry-run target ended", () => {
    const open = camp([filed("acme/a", 1), filed("acme/b", 2), repo("acme/c")], { state: "dry_run", dryRun: 2 });
    expect(decideCampaign(open, new Map(), undefined).state).toBe("dry_run");
    const progress: SweepProgress = new Map([["id-acme/a", { state: "done" }], ["id-acme/b", { state: "failed" }]]);
    expect(decideCampaign(open, progress, undefined).state).toBe("awaiting_approval");
    const unfiled = camp([filed("acme/a", 1, { outcome: "done" }), repo("acme/b")], { state: "dry_run", dryRun: 2 });
    expect(decideCampaign(unfiled, new Map(), undefined).state).toBe("dry_run");
  });
  it("leaves a draft, awaiting_approval and finished campaign as it is", () => {
    for (const state of ["draft", "awaiting_approval", "finished"]) expect(decideCampaign(four(0, { state }), new Map(), 0)).toMatchObject({ state, file: [] });
  });
});

describe("campaignSpend and campaignNext", () => {
  it("sums the filed stories by repo#issue in any case", () => {
    const c = camp([filed("Acme/A", 1), filed("acme/b", 2), repo("acme/c")]);
    expect(campaignSpend(c, new Map([["acme/a#1", 1.5], ["acme/b#2", 2], ["acme/b#3", 9]]))).toBe(3.5);
  });
  it("is a record with the approval or the cap words, for these two states only, with no amount", () => {
    const wait = campaignNext(camp([], { state: "awaiting_approval" }))!;
    expect(wait).toMatchObject({ kind: "campaign", who: "You", status: "waiting for you — a campaign" });
    expect(wait.where.url).toBe(`/api/campaigns/${ID}`);
    expect(wait.why).toContain("dry run");
    const cap = campaignNext(camp([], { state: "cap_reached" }))!;
    expect(cap.why).toContain("spending cap");
    for (const n of [wait, cap]) expect(JSON.stringify(n)).not.toContain("$");
    for (const state of ["draft", "dry_run", "running", "finished"]) expect(campaignNext(camp([], { state }))).toBeUndefined();
  });
});

describe("a pass", () => {
  it("files the free places, one story per repository, with the marker and the label", async () => {
    put(camp(abc(), { parallel: 2 }));
    const out = await sweepCampaigns(w.deps());
    expect(out.filed).toBe(2);
    expect(w.creates).toBe(2);
    expect(stateOf("acme/a")).toMatchObject({ filing: "filed", issue: 101 });
    expect(stateOf("acme/c").filing).toBeUndefined();
    expect(w.issues.get("acme/a")![0]!.body!.endsWith(campaignMarker(ID))).toBe(true);
    expect(readCampaign(ID)!.sweep?.by).toBe("tok-a");
    await sweepCampaigns(w.deps());
    expect(w.creates).toBe(2);
  });
  it("moves a dry run to awaiting_approval with stateSince, and a finished one to finished", async () => {
    put(camp([filed("acme/a", 1), filed("acme/b", 2)], { state: "dry_run" }));
    w.progress = new Map([["id-acme/a", { state: "done" }], ["id-acme/b", { state: "failed" }]]);
    await sweepCampaigns(w.deps());
    expect(readCampaign(ID)).toMatchObject({ state: "awaiting_approval", stateSince: NOW.toISOString() });
    expect(stateOf("acme/a").outcome).toBe("done");
    put(camp([filed("acme/a", 1, { outcome: "done" })]));
    await sweepCampaigns(w.deps());
    expect(readCampaign(ID)!.state).toBe("finished");
  });
  it("keeps a saved outcome when the progress no longer knows the story", async () => {
    put(camp([filed("acme/a", 1, { outcome: "done" }), filed("acme/b", 2)]));
    w.progress = new Map([["id-acme/a", { state: "failed" }]]);
    await sweepCampaigns(w.deps());
    expect(stateOf("acme/a").outcome).toBe("done");
  });
  it("goes to cap_reached when the spend reaches the cap, and files nothing", async () => {
    put(camp([filed("acme/a", 1), ...NAMES.slice(1).map((n) => repo(n))]));
    w.spend = new Map([["acme/a#1", 5]]);
    await sweepCampaigns(w.deps());
    expect(readCampaign(ID)).toMatchObject({ state: "cap_reached" });
    expect(w.creates).toBe(0);
  });
  it("files nothing, keeps the state, and logs the failed spend read once in a row", async () => {
    put(camp(abc()));
    const log = vi.fn();
    const deps = w.deps({ log, storySpend: () => { throw new Error("unreadable"); } });
    const out = await sweepCampaigns(deps);
    await sweepCampaigns(deps);
    expect(out.filed).toBe(0);
    expect(readCampaign(ID)!.state).toBe("running");
    expect(w.creates).toBe(0);
    expect(log.mock.calls.map((c) => c[0])).toEqual(["! campaigns: the spend could not be read"]);
  });
  it("re-reads the limits after the lookup: an approval that lowers parallel during the lookup stops the create", async () => {
    put(camp([filed("acme/b", 2), repo("acme/a")], { parallel: 3 }));
    w.onList = (name) => {
      if (name === "acme/a") put({ ...readCampaign(ID)!, parallel: 1 });
    };
    const out = await sweepCampaigns(w.deps());
    expect(out.filed).toBe(0);
    expect(w.creates).toBe(0);
    expect(stateOf("acme/a")).toEqual(repo("acme/a"));
    expect(stateOf("acme/b").filing).toBe("filed");
  });
  it("re-reads the spend after the lookup: a story that reaches the cap during the lookup stops the create", async () => {
    put(camp([filed("acme/b", 2), repo("acme/a")], { parallel: 3, capUsd: 5 }));
    w.onList = (name) => {
      if (name === "acme/a") w.spend = new Map([["acme/b#2", 5]]);
    };
    await sweepCampaigns(w.deps());
    expect(w.creates).toBe(0);
    expect(stateOf("acme/a")).toEqual(repo("acme/a"));
    expect(readCampaign(ID)!.state).toBe("running");
  });
  it("stops before the next filing when the spend changed in between", async () => {
    put(camp(abc(), { parallel: 3 }));
    w.onCreate = () => {
      w.spend = new Map([["acme/a#101", 5]]);
    };
    await sweepCampaigns(w.deps());
    expect(w.creates).toBe(1);
    expect(readCampaign(ID)!.state).toBe("cap_reached");
  });
  it("stops before the next filing when parallel was lowered in between", async () => {
    put(camp(abc(), { parallel: 3 }));
    w.onCreate = () => {
      put({ ...readCampaign(ID)!, parallel: 1 });
    };
    await sweepCampaigns(w.deps());
    expect(w.creates).toBe(1);
  });
  it("makes one story per repository when two sweeps with different tokens run at once", async () => {
    put(camp(abc()));
    await Promise.all([sweepCampaigns(w.deps({ token: "tok-a" })), sweepCampaigns(w.deps({ token: "tok-b" }))]);
    expect(w.creates).toBe(3);
    for (const n of NAMES.slice(0, 3)) expect(w.count(n)).toBe(1);
  });
  it("records a verdict before any attempt: an unwatched repository is not_watched, and the sweep goes on", async () => {
    put(camp(abc(), { parallel: 1 }));
    w.watchers = [watcher("acme/b"), watcher("acme/c")];
    await sweepCampaigns(w.deps());
    expect(stateOf("acme/a")).toMatchObject({ filing: "not_watched" });
    expect(stateOf("acme/b")).toMatchObject({ filing: "filed" });
    expect(w.creates).toBe(1);
  });
  it("records a story whose creation finished after stop(), and files no more", async () => {
    put(camp(abc()));
    w.onCreate = () => {
      w.off = true;
    };
    await sweepCampaigns(w.deps());
    expect(stateOf("acme/a")).toMatchObject({ filing: "filed", issue: 101 });
    expect(w.creates).toBe(1);
  });
});

/** An attempt that stays unresolved: still pending, its slot counted, no verdict, and nothing more filed in the pass. */
function expectKept(name: string, tries?: number): void {
  const r = stateOf(name);
  expect(r.filing).toBe("pending");
  expect(r.tries).toBe(tries);
  expect(readCampaign(ID)!.repos.filter((x) => x.filing === "failed" || x.filing === "not_watched")).toEqual([]);
  expect(decideCampaign(readCampaign(ID)!, new Map(), 0).file).toEqual([]);
}

describe("an attempt that cannot be settled keeps its slot", () => {
  beforeEach(() => {
    put(camp(abc()));
  });
  it("lost lease: another token took it after the attempt was saved, no create", async () => {
    w.onFilingCall = (n) => {
      if (n === 2) steal();
    };
    await sweepCampaigns(w.deps());
    expect(w.creates).toBe(0);
    expectKept("acme/a");
    expect(w.count("acme/a")).toBe(0);
  });
  it("watcher turned off between saving and creating: no create", async () => {
    w.onFilingCall = (n) => {
      if (n === 2) w.watchers = [];
    };
    await sweepCampaigns(w.deps());
    expect(w.creates).toBe(0);
    expectKept("acme/a");
    expect(stateOf("acme/a").reason).toBe("the watcher was turned off");
  });
  it("repository no longer owned after the attempt was saved: no create", async () => {
    w.onFilingCall = (n) => {
      if (n === 2) w.owned = false;
    };
    await sweepCampaigns(w.deps());
    expect(w.creates).toBe(0);
    expectKept("acme/a");
  });
  it("off() before the create: no create", async () => {
    w.onFilingCall = (n) => {
      if (n === 2) w.off = true;
    };
    await sweepCampaigns(w.deps());
    expect(w.creates).toBe(0);
    expectKept("acme/a");
  });
  it("lookup throws, and lookup cut: no create", async () => {
    w.listThrows = true;
    await sweepCampaigns(w.deps());
    expectKept("acme/a");
    expect(w.creates).toBe(0);
    rmSync(campaignsDir(), { recursive: true, force: true });
    put(camp(abc()));
    w.listThrows = false;
    w.cut = true;
    await sweepCampaigns(w.deps());
    expectKept("acme/a");
    expect(stateOf("acme/a").reason).toBe("could not check for an earlier story");
    expect(w.creates).toBe(0);
  });
  it("create throws on the 1st, 2nd and 3rd try: pending each time, tries 1, 2, 3, and the third gives no verdict", async () => {
    w.failCreateAt = new Set([1, 2, 3]);
    for (const tries of [1, 2, 3]) {
      await sweepCampaigns(w.deps());
      expectKept("acme/a", tries);
      expect(w.creates).toBe(tries);
    }
    // the next pass proves there is no story and only then saves the verdict
    w.failCreateAt = new Set();
    await sweepCampaigns(w.deps());
    expect(stateOf("acme/a")).toMatchObject({ filing: "failed", reason: "no story was filed in 3 tries" });
    // no fourth create for it; the verdict freed its place, so the other two are filed
    expect(w.count("acme/a")).toBe(0);
    expect(w.creates).toBe(5);
  });
  it("create done but its answer lost, then a lookup that throws: pending, no more filing, and a later lookup finds it", async () => {
    put(camp(abc(), { parallel: 1 }));
    w.loseAnswer = true;
    await sweepCampaigns(w.deps());
    expectKept("acme/a", 1);
    expect(w.creates).toBe(1);
    w.loseAnswer = false;
    w.listThrows = true;
    await sweepCampaigns(w.deps());
    expectKept("acme/a", 1);
    expect(w.creates).toBe(1);
    w.listThrows = false;
    await sweepCampaigns(w.deps());
    expect(stateOf("acme/a")).toMatchObject({ filing: "filed", issue: 101 });
    expect(w.creates).toBe(1);
    expect(w.commits.map((c) => c.issue)).toEqual([101]);
  });
});

describe("the reconcile of a saved attempt", () => {
  const pending = (over: Partial<CampaignRepo> = {}) => put(camp([repo("acme/a", { filing: "pending", attemptAt: NOW.toISOString(), tries: 1, ...over }), repo("acme/b"), repo("acme/c")], { sweep: { by: "tok-a", until: FAR }, parallel: 3 }));
  it("commits a story that exists, with the owner guard, and only then records it as filed; no create for it", async () => {
    pending();
    w.plant("acme/a", 41, `Old\n\n${campaignMarker(ID)}`);
    await sweepCampaigns(w.deps());
    expect(w.commits).toEqual([{ issue: 41, guard: w.guard }]);
    expect(stateOf("acme/a")).toMatchObject({ filing: "filed", issue: 41 });
    expect(stateOf("acme/a").tries).toBeUndefined();
    expect(w.count("acme/a")).toBe(1);
  });
  it("stays pending with the reason when the commit repair fails, and creates nothing", async () => {
    pending();
    w.plant("acme/a", 41, campaignMarker(ID));
    w.commitThrows = true;
    await sweepCampaigns(w.deps());
    expect(stateOf("acme/a").filing).toBe("pending");
    expect(stateOf("acme/a").reason).toBe("could not file this repository");
    expect(w.creates).toBe(0);
  });
  it("unfiles a repository proved to have no story (tries below 3) and files it in the same pass", async () => {
    pending();
    await sweepCampaigns(w.deps());
    expect(stateOf("acme/a")).toMatchObject({ filing: "filed", issue: 101 });
    expect(w.creates).toBe(3);
  });
  it("fails a repository proved to have no story after 3 tries, with the fixed reason", async () => {
    pending({ tries: 3 });
    await sweepCampaigns(w.deps());
    expect(stateOf("acme/a")).toMatchObject({ filing: "failed", reason: "no story was filed in 3 tries" });
    expect(stateOf("acme/a").tries).toBeUndefined();
  });
  it("runs first in cap_reached too, and files nothing there", async () => {
    put(camp([repo("acme/a", { filing: "pending", tries: 1 }), repo("acme/b")], { state: "cap_reached" }));
    w.plant("acme/a", 41, campaignMarker(ID));
    w.spend = new Map([["acme/a#41", 9]]);
    await sweepCampaigns(w.deps());
    expect(stateOf("acme/a")).toMatchObject({ filing: "filed", issue: 41 });
    expect(readCampaign(ID)!.state).toBe("cap_reached");
    expect(w.creates).toBe(0);
  });
  it("gives no verdict when the repository is not the owner's any more", async () => {
    pending();
    w.owned = false;
    const c = readCampaign(ID)!;
    const res = await resolveAttempt(c, c.repos[0]!, w.pass());
    expect(res.kind).toBe("unresolved");
    expect(stateOf("acme/a").filing).toBe("pending");
  });
});

describe("a dry-run filing that failed may hide a story whose answer was lost", () => {
  const dryFailed = (over: Partial<Campaign> = {}) => put(camp([repo("acme/a", { filing: "failed", reason: "could not file this repository" }), repo("acme/b")], { state: "dry_run", dryRun: 1, ...over }));
  it("finds the story by its marker, commits it, records it filed (open, so the dry run goes on), and the cost then counts", async () => {
    dryFailed();
    w.plant("acme/a", 41, `Old\n\n${campaignMarker(ID)}`);
    await sweepCampaigns(w.deps());
    expect(stateOf("acme/a")).toMatchObject({ filing: "filed", issue: 41 });
    expect(stateOf("acme/a").checked).toBeUndefined();
    expect(w.commits.map((c) => c.issue)).toEqual([41]);
    expect(readCampaign(ID)!.state).toBe("dry_run");
    expect(w.creates).toBe(0);
    w.progress = new Map([["id-acme/a", { state: "done" }]]);
    await sweepCampaigns(w.deps());
    expect(readCampaign(ID)!.state).toBe("awaiting_approval");
  });
  it("makes the verdict final when the lookup proves there is no story, and the dry run can end", async () => {
    dryFailed();
    await sweepCampaigns(w.deps());
    expect(stateOf("acme/a")).toMatchObject({ filing: "failed", checked: true });
    expect(readCampaign(ID)!.state).toBe("awaiting_approval");
    expect(w.creates).toBe(0);
  });
  it("stays in the dry run when the lookup fails or is cut, and when the commit repair fails", async () => {
    dryFailed();
    w.listThrows = true;
    await sweepCampaigns(w.deps());
    w.listThrows = false;
    w.cut = true;
    await sweepCampaigns(w.deps());
    expect(stateOf("acme/a").checked).toBeUndefined();
    expect(readCampaign(ID)!.state).toBe("dry_run");
    w.cut = false;
    w.plant("acme/a", 41, campaignMarker(ID));
    w.commitThrows = true;
    await sweepCampaigns(w.deps());
    expect(stateOf("acme/a").filing).toBe("failed");
    expect(readCampaign(ID)!.state).toBe("dry_run");
  });
  it("in a running campaign: a story found counts as open against parallel, and files nothing in that pass", async () => {
    put(camp([repo("acme/a", { filing: "failed", reason: "x" }), repo("acme/b"), repo("acme/c")], { parallel: 1 }));
    w.plant("acme/a", 41, campaignMarker(ID));
    await sweepCampaigns(w.deps());
    expect(stateOf("acme/a")).toMatchObject({ filing: "filed", issue: 41 });
    expect(w.creates).toBe(0);
  });
  it("in a running campaign: nothing is filed while the failure is unchecked (the lookup failed)", async () => {
    put(camp([repo("acme/a", { filing: "failed", reason: "x" }), repo("acme/b")]));
    w.listThrows = true;
    await sweepCampaigns(w.deps());
    expect(w.creates).toBe(0);
    expect(stateOf("acme/a").filing).toBe("failed");
  });
  it("a verdict the sweep reached itself is final at once, and a filed story is never downgraded by a later failure", async () => {
    put(camp(abc(), { parallel: 1 }));
    w.watchers = [watcher("acme/b"), watcher("acme/c")];
    await sweepCampaigns(w.deps());
    expect(stateOf("acme/a")).toMatchObject({ filing: "not_watched" });
    put(camp([repo("acme/a")], { sweep: { by: "tok-a", until: FAR } }));
    expect(endFiling(ID, "id-acme/a", "tok-a", NOW, "unfiled", { filing: "failed", reason: "x" })).toBe(true);
    expect(stateOf("acme/a")).toMatchObject({ filing: "failed", checked: true });
  });
});

describe("terminal writes check the lease and the state", () => {
  it("a stale holder cannot fail or release an attempt, and the attempt is kept", async () => {
    put(camp([repo("acme/a", { filing: "pending", tries: 3 }), repo("acme/b", { filing: "pending", tries: 1 })], { sweep: { by: "other-sweep", until: FAR } }));
    const fail = { filing: "failed" as const, reason: "x" };
    expect(endFiling(ID, "id-acme/a", "tok-a", NOW, "pending", fail)).toBe(false);
    expect(releaseAttempt(ID, "id-acme/b", "tok-a", NOW)).toBe(false);
    expect(stateOf("acme/a").filing).toBe("pending");
    expect(stateOf("acme/b").filing).toBe("pending");
    // the sweep that lost the lease during its lookup gets a lost-lease result and writes nothing
    const c = readCampaign(ID)!;
    const res = await resolveAttempt(c, c.repos[0]!, w.pass("tok-a"));
    expect(res).toMatchObject({ kind: "unresolved", leaseLost: true });
    expect(stateOf("acme/a").filing).toBe("pending");
  });
  it("an expired lease of another token can be taken, a live one cannot", () => {
    put(camp([repo("acme/a")], { sweep: { by: "other-sweep", until: "2026-03-01T11:00:00.000Z" } }));
    expect(claimLease(ID, "tok-a", NOW)).toBe(true);
    expect(claimLease(ID, "tok-b", NOW)).toBe(false);
    expect(claimLease(ID, "tok-a", NOW)).toBe(true);
  });
  it("a filed repository is never replaced by a failed one, and a lease is only claimed while running or at the cap", () => {
    put(camp([filed("acme/a", 7)]));
    expect(recordFiling(ID, "id-acme/a", { filing: "failed", reason: "x" })).toBeUndefined();
    expect(stateOf("acme/a")).toMatchObject({ filing: "filed", issue: 7 });
    put(camp([repo("acme/a")], { state: "dry_run" }));
    expect(claimLease(ID, "tok-a", NOW)).toBe(false);
  });
  it("a repository that is not pending cannot get a verdict as an attempt", () => {
    put(camp([filed("acme/a", 7)], { sweep: { by: "tok-a", until: FAR } }));
    expect(endFiling(ID, "id-acme/a", "tok-a", NOW, "pending", { filing: "failed", reason: "x" })).toBe(false);
    expect(stateOf("acme/a").filing).toBe("filed");
  });
  it("fileNew refuses to create after the lease was lost between saving and the create check", async () => {
    put(camp([repo("acme/a")], { sweep: { by: "tok-a", until: FAR } }));
    w.onFilingCall = (n) => {
      if (n === 2) steal();
    };
    const c = readCampaign(ID)!;
    const res = await fileNew(c, c.repos[0]!, w.pass());
    expect(res.kind).toBe("unresolved");
    expect(w.creates).toBe(0);
    expect(stateOf("acme/a").filing).toBe("pending");
  });
});

describe("a stored campaign of an older version", () => {
  it("still reads, and the new fields are checked", () => {
    const old = { version: 1, id: ID, title: "T", text: "X", owner: OWNER, workspace: "default", created: "2026-01-01T00:00:00.000Z", state: "dry_run", repos: [{ name: "acme/a", repoId: "r1", filing: "filed", issue: 1 }], dryRun: 2 };
    expect(CampaignSchema.safeParse(old).success).toBe(true);
    expect(CampaignSchema.safeParse({ ...old, capUsd: 0 }).success).toBe(false);
    expect(CampaignSchema.safeParse({ ...old, parallel: 21 }).success).toBe(false);
    expect(CampaignSchema.safeParse({ ...old, repos: [{ name: "acme/a", repoId: "r1", tries: 4 }] }).success).toBe(false);
    expect(CampaignSchema.safeParse({ ...old, repos: [{ name: "acme/a", repoId: "r1", filing: "pending", tries: 2, attemptAt: NOW.toISOString() }] }).success).toBe(true);
  });
});

describe("startCampaignSweep", () => {
  const base = (over: Partial<CampaignSweepDeps> = {}): CampaignSweepDeps => w.deps({ list: () => [], ...over });
  it("kick resolves after one pass", async () => {
    const list = vi.fn(() => [] as Campaign[]);
    const h = startCampaignSweep(base({ list }), 1_000_000);
    await h.kick();
    const first = list.mock.calls.length;
    expect(first).toBeGreaterThanOrEqual(1);
    await h.kick();
    expect(list.mock.calls.length).toBe(first + 1);
    h.stop();
  });
  it("off makes a pass do nothing, and stop ends it", async () => {
    const list = vi.fn(() => [] as Campaign[]);
    let off = true;
    const h = startCampaignSweep(base({ list, off: () => off }), 1_000_000);
    await h.kick();
    expect(list).not.toHaveBeenCalled();
    off = false;
    await h.kick();
    const n = list.mock.calls.length;
    expect(n).toBeGreaterThanOrEqual(1);
    h.stop();
    await h.kick();
    expect(list.mock.calls.length).toBe(n);
  });
  it("logs a failing pass once in a row, and again after a good one", async () => {
    let fail = true;
    const log = vi.fn();
    const h = startCampaignSweep(base({ list: () => { if (fail) throw new Error("x"); return []; }, log }), 1_000_000);
    await h.kick();
    await h.kick();
    await h.kick();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toBe("! campaigns sweep: Error");
    fail = false;
    await h.kick();
    fail = true;
    await h.kick();
    expect(log).toHaveBeenCalledTimes(2);
    h.stop();
  });
  it("waits for the run index before its first pass", async () => {
    const order: string[] = [];
    const h = startCampaignSweep(base({ ready: async () => { order.push("ready"); }, list: () => { order.push("list"); return []; } }), 1_000_000);
    await h.kick();
    expect(order.slice(0, 2)).toEqual(["ready", "list"]);
    h.stop();
  });
});

describe("a filed story whose issue was closed before its first run (#1848)", () => {
  const closed = () => vi.fn(async (): Promise<"open" | "closed"> => "closed");
  const none = () => vi.fn((): boolean => false);
  const two = (over: Partial<Campaign> = {}): Campaign => put(camp([filed("acme/a", 1), repo("acme/b")], { parallel: 1, ...over }));

  it("ends as failed with the reason, frees the slot and files the next repository", async () => {
    two();
    const issueState = closed();
    await sweepCampaigns(w.deps({ issueState, storyHasRuns: none() }));
    expect(stateOf("acme/a")).toMatchObject({ outcome: "failed", reason: CLOSED_BEFORE_RUN });
    expect(stateOf("acme/b").filing).toBe("filed");
    expect(w.creates).toBe(1);
    expect(issueState).toHaveBeenCalledTimes(1);
  });
  it("lets a dry run reach awaiting_approval", async () => {
    two({ state: "dry_run", dryRun: 1 });
    await sweepCampaigns(w.deps({ issueState: closed(), storyHasRuns: none() }));
    expect(readCampaign(ID)!.state).toBe("awaiting_approval");
    expect(stateOf("acme/a").outcome).toBe("failed");
  });
  it("keeps an open issue open", async () => {
    two();
    await sweepCampaigns(w.deps({ issueState: vi.fn(async () => "open" as const), storyHasRuns: none() }));
    expect(stateOf("acme/a").outcome).toBeUndefined();
    expect(w.creates).toBe(0);
  });
  it("never asks about a story the scheduler knows, or with a run record, or when the scheduler throws", async () => {
    two();
    const issueState = closed();
    await sweepCampaigns(w.deps({ issueState, storyHasRuns: () => true }));
    await sweepCampaigns(w.deps({ issueState, storyHasRuns: () => { throw new Error("index"); } }));
    w.progress = new Map([["id-acme/a", { state: "open" }]]);
    await sweepCampaigns(w.deps({ issueState, storyHasRuns: none() }));
    expect(issueState).not.toHaveBeenCalled();
    expect(stateOf("acme/a").outcome).toBeUndefined();
    expect(w.creates).toBe(0);
  });
  it("gives no verdict when the lookup fails, logs a sanitized line once, and logs the recovery", async () => {
    two();
    const log = vi.fn();
    let fail = true;
    const issueState = vi.fn(async (): Promise<"open" | "closed"> => {
      if (fail) throw new Error("secret-text from the remote");
      return "open";
    });
    const t = { at: NOW.getTime() };
    const d = w.deps({ issueState, storyHasRuns: none(), log, now: () => new Date(t.at) });
    await sweepCampaigns(d);
    t.at += CLOSED_CHECK_MS;
    await sweepCampaigns(d);
    expect(stateOf("acme/a").outcome).toBeUndefined();
    const told = log.mock.calls.map((x) => String(x[0])).filter((m) => m.startsWith("! campaigns: the state"));
    expect(told).toHaveLength(1);
    expect(told[0]).not.toContain("secret-text");
    fail = false;
    t.at += CLOSED_CHECK_MS;
    await sweepCampaigns(d);
    expect(log.mock.calls.map((x) => String(x[0]))).toContain("campaigns: the state of a story's issue can be read again");
  });
  it("asks nothing for a repository that is not the owner's", async () => {
    two();
    w.owned = false;
    const issueState = closed();
    await sweepCampaigns(w.deps({ issueState, storyHasRuns: none() }));
    expect(issueState).not.toHaveBeenCalled();
    expect(stateOf("acme/a").outcome).toBeUndefined();
    expect(w.creates).toBe(0);
  });
  it("does not save when a run appears while the lookup is pending", async () => {
    two();
    const issueState = vi.fn(async (): Promise<"open" | "closed"> => {
      w.progress = new Map([["id-acme/a", { state: "open" }]]);
      return "closed";
    });
    await sweepCampaigns(w.deps({ issueState, storyHasRuns: none() }));
    expect(stateOf("acme/a").outcome).toBeUndefined();
  });
  it("does not save when a queued job appears while the lookup is pending", async () => {
    two();
    let queued = false;
    const issueState = vi.fn(async (): Promise<"open" | "closed"> => {
      queued = true;
      return "closed";
    });
    await sweepCampaigns(w.deps({ issueState, storyHasRuns: () => queued }));
    expect(stateOf("acme/a").outcome).toBeUndefined();
  });
  it("does not save when the sweep is turned off while the lookup is pending", async () => {
    two();
    const issueState = vi.fn(async (): Promise<"open" | "closed"> => {
      w.off = true;
      return "closed";
    });
    await sweepCampaigns(w.deps({ issueState, storyHasRuns: none() }));
    expect(stateOf("acme/a").outcome).toBeUndefined();
    expect(w.creates).toBe(0);
  });
  it("asks once per story every 10 minutes", async () => {
    two();
    const issueState = vi.fn(async (): Promise<"open" | "closed"> => "open");
    const t = { at: NOW.getTime() };
    const d = w.deps({ issueState, storyHasRuns: none(), now: () => new Date(t.at) });
    await sweepCampaigns(d);
    await sweepCampaigns(d);
    expect(issueState).toHaveBeenCalledTimes(1);
    t.at += CLOSED_CHECK_MS;
    await sweepCampaigns(d);
    expect(issueState).toHaveBeenCalledTimes(2);
  });
  it("checks nothing without the two deps", async () => {
    two();
    await sweepCampaigns(w.deps());
    await sweepCampaigns(w.deps({ issueState: closed() }));
    expect(stateOf("acme/a").outcome).toBeUndefined();
    expect(w.creates).toBe(0);
  });
  it("leaves a story with a saved outcome alone", async () => {
    put(camp([filed("acme/a", 1, { outcome: "done" }), repo("acme/b")], { parallel: 1 }));
    const issueState = closed();
    await sweepCampaigns(w.deps({ issueState, storyHasRuns: none() }));
    expect(issueState).not.toHaveBeenCalled();
    expect(stateOf("acme/a").outcome).toBe("done");
  });
  it("keeps the other outcomes when one lookup fails", async () => {
    put(camp([filed("acme/a", 1), filed("acme/b", 2), repo("acme/c")], { parallel: 2 }));
    const issueState = vi.fn(async (_c: Campaign, r: CampaignRepo): Promise<"open" | "closed"> => {
      if (r.name === "acme/a") throw new Error("down");
      return "closed";
    });
    await sweepCampaigns(w.deps({ issueState, storyHasRuns: none() }));
    expect(stateOf("acme/a").outcome).toBeUndefined();
    expect(stateOf("acme/b")).toMatchObject({ outcome: "failed", reason: CLOSED_BEFORE_RUN });
  });
});
