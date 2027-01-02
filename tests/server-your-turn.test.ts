import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { briefsOf } from "./helpers/briefs.js";
import { flowRepo } from "./helpers/flow-repo.js";
import { ConfigSchema } from "../src/config.js";
import { noteSignInError, resetAiSignIn } from "../src/auth/ai-sign-in.js";
import { SIGN_IN_REASON } from "../src/errors.js";
import { markIssueCheckFailed, saveIssueStates } from "../src/issue-states.js";
import { listedIssues, onHome } from "../src/your-turn.js";
import { saveFindings } from "../src/monitor/findings.js";
import { saveGuard, switchStories } from "../src/monitor/guard.js";
import { markerHash } from "../src/monitor/story.js";
import { askText } from "../src/monitor/work-detectors.js";
import { nextStep, type NextStep } from "../src/next-step.js";
import type { Notice } from "../src/notify.js";
import type { RaisedNotice } from "../src/notices.js";
import { TurnNotifier } from "../src/server/notifier.js";
import { NoticeLog } from "../src/server/notices.js";
import { allNext, collectNext, knownRuns } from "../src/server/next.js";
import { asideCheck, campaignTurns, dismissTurn, putAside, restoreTurn, turnFor, withNotNow } from "../src/server/your-turn.js";
import type { Campaign } from "../src/campaigns/model.js";
import { campaignsDir } from "../src/campaigns/store.js";
import { turnMine } from "../src/server/turn-actions.js";
import type { ApiContext } from "../src/server/server.js";
import { recordHomeChanges } from "../src/test-home.js";
import { addRepo } from "../src/auth/repos.js";
import { recordScanOutcome } from "../src/sonar-unscanned.js";

// The Your turn rules against a stub context (no server, no GitHub).

const NOW = new Date("2026-10-01T12:00:00Z");
const ago = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString();
const cfg = (watchers: Record<string, unknown>[] = []) => ConfigSchema.parse({ watchers });
const issuesWatcher = { id: "a", github_repo: "acme/app", flow: "github-issue" };

const run = (runId: string, over: Record<string, unknown> = {}) => ({
  runId, flow: "github-issue", flowDef: { steps: [] }, task: `task ${runId}`, vars: { github_repo: "acme/app" }, repo: flowRepo(),
  status: "failed", reason: "boom", runDir: "/tmp/none", startedAt: ago(1), finishedAt: ago(1), history: [],
  state: { next: null, steps: {}, visits: {} }, totalCostUsd: 0, ...over,
}) as never as import("../src/engine/state.js").RunSummary;

type Tracked = { watcher: unknown; status: Record<string, unknown>; issues: { issue: number; title: string; runId?: string }[] };

function stub(o: { config?: ReturnType<typeof cfg>; runs?: ReturnType<typeof run>[]; tracked?: Tracked[]; statuses?: unknown[]; listed?: number } = {}) {
  const runs = o.runs ?? [];
  const config = o.config ?? cfg();
  return {
    config: () => config,
    scheduler: {
      list: (n = 100) => runs.slice(0, o.listed ?? n).slice(0, n),
      get: (id: string) => runs.find((r) => r.runId === id),
      slimRuns: (n = 100) => runs.slice(0, o.listed ?? n).slice(0, n),
      slimOf: (id: string) => runs.find((r) => r.runId === id),
      statusOf: (id: string) => runs.find((r) => r.runId === id)?.status,
      runIndexReady: () => true,
      whenIndexReady: async () => {},
      ownerOf: (id: string) => runs.find((r) => r.runId === id)?.owner,
      briefs: () => briefsOf(runs),
      queue: () => ({ pending: [], active: [] }),
    },
    watchers: { tracked: () => o.tracked ?? [], statuses: () => o.statuses ?? [] },
  } as unknown as ApiContext;
}

const hold = (next: NextStep, extra: Record<string, unknown> = {}) => ({ issue: next.issue, reason: next.text, next, ...extra });
const q = (issue: number, extra: Record<string, unknown> = {}) => hold(nextStep("questions", { repo: "acme/app", issue, title: `T${issue}` }, { watched: true, questions: 1 }), extra);
const items = (ctx: ApiContext) => turnFor(ctx, NOW).data.groups.flatMap((g) => g.items);
const tracked = (c: ReturnType<typeof cfg>, i: number, holds: unknown[], issues: Tracked["issues"], status: Record<string, unknown> = {}): Tracked =>
  ({ watcher: c.watchers[i], status: { id: c.watchers[i]!.id, lastActions: [], holds, ...status }, issues });

describe("Your turn items", () => {
  it("lists a question and counts the story that waits for it, but not the waiting story", () => {
    const c = cfg([issuesWatcher]);
    const dep = hold(nextStep("dependency", { repo: "acme/app", issue: 4, title: "T4" }, { watched: true, blockers: [{ issue: 3 }] }));
    const out = items(stub({ config: c, tracked: [tracked(c, 0, [q(3), dep], [{ issue: 3, title: "T3" }, { issue: 4, title: "T4" }])] }));
    expect(out.map((i) => [i.next.issue, i.unblocks])).toEqual([[3, 1]]);
  });

  it("reads every watcher of an issue, while /api/next keeps one record", () => {
    const c = cfg([issuesWatcher, { ...issuesWatcher, id: "b", label: "other" }]);
    const dep = hold(nextStep("dependency", { repo: "acme/app", issue: 5, title: "T5" }, { watched: true, blockers: [{ issue: 2 }] }));
    const ctx = stub({ config: c, tracked: [tracked(c, 0, [dep], [{ issue: 5, title: "T5" }]), tracked(c, 1, [q(5)], [{ issue: 5, title: "T5" }])] });
    expect(items(ctx).map((i) => i.next.issue)).toEqual([5]);
    expect(allNext(ctx).issues).toHaveLength(1);
  });

  it("lists a watcher error that cannot be dismissed", () => {
    const c = cfg([issuesWatcher]);
    const out = items(stub({ config: c, tracked: [tracked(c, 0, [], [], { lastError: "gh down", errorSince: ago(0.1) })] }));
    expect(out).toMatchObject([{ next: { kind: "watcher_error" }, dismissable: false, since: ago(0.1) }]);
  });

  it("lists a release pull request once, by its title", () => {
    const c = cfg([issuesWatcher]);
    const pr = { number: 9, url: "https://github.com/acme/app/pull/9" };
    const rel = (issue?: number) => hold(nextStep("release", { repo: "acme/app", issue, title: "T" }, { watched: true, pr }), { since: ago(1) });
    const status = { pausedBy: { ...pr, title: "Daily 30 Sep" } };
    const ctx = stub({ config: c, tracked: [tracked(c, 0, [rel(), rel(1), rel(2)], [{ issue: 1, title: "a" }, { issue: 2, title: "b" }], status)] });
    expect(items(ctx)).toMatchObject([{ what: "Daily 30 Sep", unblocks: 2 }]);
  });

  it("gives a release item no owner, even when the runs of its stories have one", () => {
    const c = cfg([issuesWatcher]);
    const pr = { number: 9, url: "https://github.com/acme/app/pull/9" };
    const rel = (issue: number) => hold(nextStep("release", { repo: "acme/app", issue, title: "T", runId: `r${issue}` }, { watched: true, pr }), { since: ago(1) });
    const runs = [run("r1", { owner: "u1" }), run("r2", { owner: "u1" })];
    const ctx = stub({ config: c, runs, tracked: [tracked(c, 0, [rel(1), rel(2)], [{ issue: 1, title: "a" }, { issue: 2, title: "b" }])] });
    const out = items(ctx);
    expect(out).toHaveLength(1);
    expect("owner" in out[0]!).toBe(false);
    expect("ownerName" in out[0]!).toBe(false);
  });
});

describe("Your turn owners", () => {
  const one = (runs: ReturnType<typeof run>[]) => items(stub({ config: cfg([issuesWatcher]), runs }))[0]!;

  it("names the owner of a run; an account that is gone reads 'deleted account'", () => {
    const item = one([run("r1", { source: "ui", owner: "11111111-1111-4111-8111-111111111111" })]);
    expect(item).toMatchObject({ owner: "11111111-1111-4111-8111-111111111111", ownerName: "deleted account" });
  });

  it("has no owner keys for a run without an owner", () => {
    const item = one([run("r1", { source: "ui" })]);
    expect("owner" in item).toBe(false);
    expect("ownerName" in item).toBe(false);
  });

  it("has no owner keys for an item without a run", () => {
    const c = cfg([issuesWatcher]);
    const out = items(stub({ config: c, tracked: [tracked(c, 0, [], [], { lastError: "gh down", errorSince: ago(0.1) })] }));
    expect(out).toHaveLength(1);
    expect("owner" in out[0]!).toBe(false);
    expect("ownerName" in out[0]!).toBe(false);
  });
});

describe("Your turn and the AI sign-in", () => {
  const missing = () => noteSignInError(undefined, { source: () => ({ source: "none" }), now: new Date(ago(0.1)) });
  const stoppedRun = (id: string, issue: string, days: number, over: Record<string, unknown> = {}) =>
    run(id, { status: "stopped", reason: SIGN_IN_REASON, source: "ui", vars: { github_repo: "acme/app", issue }, finishedAt: ago(days), ...over });
  beforeEach(() => resetAiSignIn());
  afterEach(() => resetAiSignIn());

  it("raises one notice while it is missing, which cannot be dismissed", () => {
    expect(items(stub())).toEqual([]);
    missing();
    expect(items(stub())).toMatchObject([{ key: "sign-in|ai", next: { kind: "sign_in", why: "The Foundry has no AI sign-in" }, dismissable: false, since: ago(0.1) }]);
    expect(() => dismissTurn(stub(), "sign-in|ai", NOW)).toThrow(expect.objectContaining({ status: 404 }));
  });

  it("folds every run that waits for it into the one item, with or without a missing sign-in", () => {
    const runs = [stoppedRun("r1", "1", 2), stoppedRun("r2", "2", 1)];
    for (const isMissing of [false, true]) {
      if (isMissing) missing();
      const turn = turnFor(stub({ runs }), NOW);
      expect(items(stub({ runs }))).toMatchObject([{ key: "sign-in|ai", next: { kind: "sign_in", why: "The Foundry has no AI sign-in; 2 runs wait for it" }, dismissable: false, since: ago(2) }]);
      expect(turn.all).toHaveLength(1);
      // what reads Your turn (the monitor, the help pages) still finds the runs and their stories
      expect(listedIssues(turn.all).map((i) => i.issue).sort()).toEqual([1, 2]);
      for (const runId of ["r1", "r2"]) expect(onHome(turn, { runId })).toBe(true);
    }
  });

  it("does not stay for an archived run", () => {
    const archived = stoppedRun("r1", "1", 1, { archivedAt: ago(0.5) });
    expect(items(stub({ runs: [archived] }))).toEqual([]);
    expect(items(stub({ runs: [archived, stoppedRun("r2", "2", 1)] }))).toMatchObject([{ next: { why: "The Foundry has no AI sign-in; 1 run waits for it" } }]);
  });
});

describe("Your turn runs", () => {
  const ids = (runs: ReturnType<typeof run>[], c = cfg([issuesWatcher])) => items(stub({ config: c, runs })).map((i) => i.next.runId);

  it("lists by who started a run", () => {
    const failed = (id: string, issue: string, source?: string) => run(id, { vars: { github_repo: "acme/app", issue }, ...(source ? { source } : {}) });
    expect(ids([failed("r9", "9", "ui"), failed("r10", "10", "watcher a issue #10"), failed("r11", "11")])).toEqual(["r9"]);
  });

  it("skips eval runs and lists failed runs of other watcher flows", () => {
    expect(ids([run("e", { source: "eval smoke" }), run("w", { source: "watcher rel schedule", flow: "release-daily" })])).toEqual(["w"]);
    expect(ids([run("rf", { source: "refinement 11111111-1111-4111-8111-111111111111" })])).toEqual([]);
  });

  it("says 'Build failed — open the run' for a failed automatic release build, and keeps a hand-started one as it is", () => {
    const vars = { github_repo: "acme/app", ref: "main", release_build_watcher: "rel" };
    const auto = run("rb", { flow: "release-build", source: "watcher rel release-build", vars, task: "Build it" });
    const hand = run("rh", { flow: "release-build", source: "ui", vars: { github_repo: "acme/app", ref: "main" }, task: "Build it" });
    const c = cfg([issuesWatcher]);
    const out = items(stub({ config: c, runs: [auto, hand] }));
    const a = out.find((i) => i.next.runId === "rb")!;
    expect(a.what).toBe("Build failed — open the run");
    expect(a.next.where.url).toBe("#/runs/rb");
    expect(a.dismissable).toBe(true);
    const h = out.find((i) => i.next.runId === "rh")!;
    expect(h.what).toBe("Build it");
    // the key is the usual one, so it can be dismissed like any failed run
    dismissTurn(stub({ config: c, runs: [auto] }), a.key, NOW);
    expect(items(stub({ config: c, runs: [auto] }))).toEqual([]);
  });

  it("lists a failed run without a source for 7 days", () => {
    expect(ids([run("new", { finishedAt: ago(6) })])).toEqual(["new"]);
    expect(ids([run("old", { finishedAt: ago(8) })])).toEqual([]);
  });

  it("lists a waiting hand-started run at any age", () => {
    const waiting = run("w", { status: "waiting", source: "ui", startedAt: ago(30), finishedAt: undefined, waiting: { stepId: "gate", message: "ok?", since: ago(30) } });
    expect(items(stub({ runs: [waiting] }))).toMatchObject([{ next: { kind: "approval", runId: "w" }, since: ago(30) }]);
  });

  it("does not stop at the newest 200 runs", () => {
    const fresh = Array.from({ length: 250 }, (_, i) => run(`s${i}`, { status: "succeeded", reason: undefined, source: "ui", startedAt: ago(0.1), finishedAt: ago(0.1) }));
    const oldWaiting = run("ow", { status: "waiting", source: "ui", waiting: { stepId: "gate", message: "ok?", since: ago(40) }, startedAt: ago(40) });
    const oldFailed = run("of", { source: "ui", finishedAt: ago(3) });
    expect(ids([...fresh, oldWaiting, oldFailed]).sort()).toEqual(["of", "ow"]);
  });

  describe("an old run that a newer run replaced", () => {
    const unrelated = (n = 250) => Array.from({ length: n }, (_, i) => run(`s${i}`, { status: "succeeded", reason: undefined, source: "ui", startedAt: ago(10), finishedAt: ago(10) }));
    const work = { github_repo: "acme/app", issue: "7" };
    const newer = (over: Record<string, unknown> = {}) => run("nw", { flow: "issue-gitflow", status: "succeeded", reason: undefined, source: "ui", vars: work, startedAt: ago(5), finishedAt: ago(5), ...over });
    const oldWaiting = () => run("ow", { status: "waiting", source: "ui", vars: work, waiting: { stepId: "gate", message: "ok?", since: ago(40) }, startedAt: ago(40) });

    it("is not listed when 250 other runs lie between", () => {
      expect(ids([newer({ startedAt: ago(0.05), finishedAt: ago(0.05) }), ...unrelated(), oldWaiting()])).not.toContain("ow");
    });

    it("is not listed when both runs are older than the newest 250", () => {
      expect(ids([...unrelated(), newer(), oldWaiting()])).not.toContain("ow");
    });

    it("is listed when no newer run exists", () => {
      const out = items(stub({ config: cfg([issuesWatcher]), runs: [...unrelated(), oldWaiting()] }));
      expect(out).toMatchObject([{ next: { kind: "approval", runId: "ow" } }]);
    });

    it("is listed when the newer run is of another issue or repository", () => {
      expect(ids([...unrelated(), newer({ vars: { ...work, issue: "8" } }), oldWaiting()])).toContain("ow");
      expect(ids([...unrelated(), newer({ vars: { ...work, github_repo: "other/app" } }), oldWaiting()])).toContain("ow");
    });

    it("keeps the newest run in the list", () => {
      const waitingNew = run("nw", { status: "waiting", source: "ui", vars: work, waiting: { stepId: "gate", message: "ok?", since: ago(5) }, startedAt: ago(5) });
      const oldDone = run("od", { flow: "issue-gitflow", status: "succeeded", reason: undefined, source: "ui", vars: work, startedAt: ago(40), finishedAt: ago(40) });
      expect(ids([waitingNew, ...unrelated(), oldDone])).toContain("nw");
    });

    it("ties go to the first run in the list", () => {
      const a = run("a", { vars: work, source: "ui", startedAt: ago(3), finishedAt: ago(3) });
      const b = run("b", { vars: work, source: "ui", startedAt: ago(3), finishedAt: ago(3) });
      const ctx = stub({ config: cfg([issuesWatcher]), runs: [a, b] });
      const next = collectNext(ctx, knownRuns(ctx)).next;
      expect([next(a).kind, next(b).kind]).not.toContain(undefined);
      expect(next(a).kind).not.toBe("superseded");
      expect(next(b).kind).toBe("superseded");
    });

    it.each([["pr", { pr: "12" }], ["ci_run", { ci_run: "99" }]])("holds for a %s too", (_n, extra) => {
      const vars = { github_repo: "acme/app", ...extra };
      const old = run("old", { vars, status: "stopped", source: "ui", startedAt: ago(40), finishedAt: ago(40) });
      const nw = run("nw", { vars, status: "succeeded", reason: undefined, source: "ui", startedAt: ago(5), finishedAt: ago(5) });
      const ctx = stub({ config: cfg([issuesWatcher]), runs: [nw, ...unrelated(), old] });
      expect(collectNext(ctx, knownRuns(ctx)).next(old).kind).toBe("superseded");
    });

    it("builds the page without reading the 250 other runs", () => {
      const runs = [...unrelated(), newer(), oldWaiting()];
      const base = stub({ config: cfg([issuesWatcher]), runs });
      const gets: string[] = [];
      let biggest = 0;
      const sched = base.scheduler as unknown as { slimRuns: (n?: number) => unknown; slimOf: (id: string) => unknown };
      const list = sched.slimRuns.bind(sched);
      const get = sched.slimOf.bind(sched);
      sched.slimRuns = (n?: number) => { biggest = Math.max(biggest, n ?? 100); return list(n); };
      sched.slimOf = (id: string) => { gets.push(id); return get(id); };
      expect(items(base).map((i) => i.next.runId)).not.toContain("ow");
      expect(biggest).toBeLessThanOrEqual(200);
      expect(gets.filter((id) => /^s\d+$/.test(id))).toEqual([]);
    });

    it("builds the index of briefs once for many runs", () => {
      const runs = [newer(), oldWaiting(), ...unrelated(5)];
      const base = stub({ config: cfg([issuesWatcher]), runs });
      const sched = base.scheduler as unknown as { briefs: () => unknown };
      const briefs = sched.briefs.bind(sched);
      let calls = 0;
      sched.briefs = () => { calls++; return briefs(); };
      const next = collectNext(base, runs).next;
      const before = calls;
      for (const r of runs) next(r);
      expect(calls - before).toBeLessThanOrEqual(1);
    });
  });

  it("shows a run that a tracked issue refers to once", () => {
    const c = cfg([issuesWatcher]);
    const r = run("r1", { vars: { github_repo: "acme/app", issue: "7" }, source: "watcher a issue #7" });
    const failed = hold(nextStep("failed", { repo: "acme/app", issue: 7, title: "T7", runId: "r1" }, { watched: true, reason: "boom" }));
    expect(items(stub({ config: c, runs: [r], tracked: [tracked(c, 0, [failed], [{ issue: 7, title: "T7", runId: "r1" }])] }))).toHaveLength(1);
  });

  it("drops a cached failure hold of a run that has since succeeded", () => {
    const c = cfg([issuesWatcher]);
    const r = run("r1", { status: "succeeded", vars: { github_repo: "acme/app", issue: "7" }, source: "watcher a issue #7" });
    const failed = hold(nextStep("failed", { repo: "acme/app", issue: 7, title: "T7", runId: "r1" }, { watched: true, reason: "boom" }));
    const ctx = stub({ config: c, runs: [r], tracked: [tracked(c, 0, [failed], [{ issue: 7, title: "T7", runId: "r1" }])] });
    expect(items(ctx).filter((i) => i.next.kind === "failed")).toEqual([]);
    expect(turnFor(ctx, NOW).data.count).toBe(0);
  });

  it("does not list a cancelled run", () => {
    expect(ids([run("c", { status: "cancelled", source: "ui" })])).toEqual([]);
  });
});

describe("Your turn and closed issues", () => {
  let home: string;
  let saved: string | undefined;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "factory-closed-"));
    saved = process.env.FACTORY_HOME;
    process.env.FACTORY_HOME = home;
  });
  afterEach(() => {
    process.env.FACTORY_HOME = saved;
    rmSync(home, { recursive: true, force: true });
  });

  const c = cfg([issuesWatcher]);
  const mine = (id = "r1", over: Record<string, unknown> = {}) => run(id, { vars: { github_repo: "acme/app", issue: "7" }, source: "ui", ...over });
  const store = (state: "open" | "closed") => saveIssueStates("acme/app", new Map([[7, state]]));
  const ctxOf = (runs: ReturnType<typeof run>[], t: Tracked[] = []) => stub({ config: c, runs, tracked: t });

  it("hides a failed, stopped and waiting run of a closed issue, and its count", () => {
    store("closed");
    const waiting = mine("r1", { status: "waiting", waiting: { stepId: "gate", message: "ok?", since: ago(1) }, finishedAt: undefined });
    for (const r of [mine(), mine("r1", { status: "stopped" }), waiting]) {
      const ctx = ctxOf([r]);
      expect(items(ctx)).toEqual([]);
      expect(turnFor(ctx, NOW).data.count).toBe(0);
      expect(allNext(ctx).runs[0]!.kind).toBe("issue_closed");
    }
  });

  it("lists the run again after the store says open", () => {
    store("closed");
    expect(items(ctxOf([mine()]))).toEqual([]);
    store("open");
    expect(items(ctxOf([mine()]))).toMatchObject([{ next: { kind: "failed" } }]);
  });

  it("keeps the item with a note when the state is unknown, and without one when there is no entry", () => {
    expect(items(ctxOf([mine()]))[0]!.next.issueUnchecked).toBeUndefined();
    markIssueCheckFailed("acme/app");
    expect(items(ctxOf([mine()]))).toMatchObject([{ next: { kind: "failed", issueUnchecked: true } }]);
  });

  describe("a run of a retired flow", () => {
    const failedHold = hold(nextStep("failed", { repo: "acme/app", issue: 7, title: "T7", runId: "r1" }, { watched: true, failedLabel: "factory:failed", reason: 'step "x" failed' }));
    const issues = [{ issue: 7, title: "T7", runId: "r1" }];
    const watcherRun = (over: Record<string, unknown> = {}) => mine("r1", { source: "watcher a issue #7", ...over });

    it("offers no retry for a tracked issue whose hold has no flag, and the record says to start a new run", () => {
      const ctx = ctxOf([watcherRun({ repo: "/nowhere" })], [tracked(c, 0, [failedHold], issues)]);
      const item = items(ctx).find((i) => i.next.runId === "r1")!;
      expect(item.next.retired).toBe(true);
      // the run's own record replaces the hold: no "resume" wording
      expect(item.next.text).toMatch(/to start over\.$/);
      expect(item.next.text).not.toContain("resume the run");
      expect(item.next.failure?.options[0]).toBe("Retry — remove the factory:failed label");
      expect(item.acts).toEqual([]);
    });
    it("offers retry when the run's repository folder holds the flow", () => {
      const ctx = ctxOf([watcherRun()], [tracked(c, 0, [failedHold], issues)]);
      expect(items(ctx).find((i) => i.next.runId === "r1")!.acts).toEqual(["retry", "retry_hint"]);
    });
    it("lists an untracked run without a source as retired, and a stored closed issue wins", () => {
      const r = run("r1", { vars: { github_repo: "acme/app", issue: "7" }, repo: "/nowhere" });
      const rec = allNext(ctxOf([r])).runs[0]!;
      expect(rec.retired).toBe(true);
      expect(rec.text).toMatch(/to start over\.$/);
      store("closed");
      const closed = allNext(ctxOf([r])).runs[0]!;
      expect(closed.kind).toBe("issue_closed");
      expect(closed.retired).toBeUndefined();
    });
    it("looks the flow up per repository folder and flow name, within one request", () => {
      const other = mkdtempSync(join(tmpdir(), "no-flow-"));
      const runs = [
        run("a1", { vars: { github_repo: "acme/app" }, repo: flowRepo(), source: "watcher a issue #1" }),
        run("b1", { vars: { github_repo: "acme/app" }, repo: other, source: "watcher a issue #2" }),
        run("c1", { vars: { github_repo: "acme/app" }, repo: other, source: "ui" }),
        run("d1", { vars: { github_repo: "acme/app" }, repo: other }),
      ];
      const got = Object.fromEntries(allNext(ctxOf(runs)).runs.map((r) => [r.runId, r.retired === true]));
      rmSync(other, { recursive: true, force: true });
      expect(got).toEqual({ a1: false, b1: true, c1: false, d1: true });
    });
  });

  it("keeps a watcher-started run listed with the note when the state is unknown", () => {
    markIssueCheckFailed("acme/app");
    const r = mine("r1", { source: "watcher a issue #7" });
    expect(items(ctxOf([r], [tracked(c, 0, [], [])]))).toMatchObject([{ next: { runId: "r1", issueUnchecked: true } }]);
    store("open");
    expect(items(ctxOf([r], [tracked(c, 0, [], [])]))).toEqual([]);
  });

  it("keeps a stored closed state through a later failed check", () => {
    store("closed");
    markIssueCheckFailed("acme/app");
    expect(items(ctxOf([mine()]))).toEqual([]);
  });

  it("puts the note on the record of a tracked issue with a failed run", () => {
    markIssueCheckFailed("acme/app");
    const failed = hold(nextStep("failed", { repo: "acme/app", issue: 7, title: "T7", runId: "r1" }, { watched: true, reason: "boom" }));
    const out = items(ctxOf([mine("r1", { source: "watcher a issue #7" })], [tracked(c, 0, [failed], [{ issue: 7, title: "T7", runId: "r1" }])]));
    expect(out).toMatchObject([{ next: { issueUnchecked: true } }]);
  });

  it("lets closed_elsewhere win for a waiting run", () => {
    store("closed");
    const r = mine("r1", { status: "waiting", waiting: { stepId: "gate", message: "ok?", since: ago(1) }, finishedAt: undefined });
    const elsewhere = hold(nextStep("closed_elsewhere", { repo: "acme/app", issue: 7, title: "T7", runId: "r1" }, { watched: true, runWaits: true }));
    expect(items(ctxOf([r], [tracked(c, 0, [elsewhere], [{ issue: 7, title: "T7", runId: "r1" }])]))).toMatchObject([{ next: { kind: "closed_elsewhere" } }]);
  });

  it("sends no notification for a run of a closed issue, and one once it is open", async () => {
    const config = ConfigSchema.parse({ watchers: [issuesWatcher], notify: { macos: false, slack_webhook: "http://127.0.0.1:9/hook" } });
    const ctx = stub({ config, runs: [mine()] });
    const sent: Notice[] = [];
    const n = new TurnNotifier(ctx, { baseUrl: "http://localhost:4777", timeZone: "UTC", send: async (x) => void sent.push(x) });
    store("closed");
    await n.check(NOW);
    expect(sent).toHaveLength(0);
    store("open");
    await n.check(new Date(NOW.getTime() + 60_000));
    expect(sent).toHaveLength(1);
  });

  describe("a dependency hold for an issue the Foundry may not read", () => {
    const config = ConfigSchema.parse({ watchers: [issuesWatcher], notify: { macos: false, slack_webhook: "http://127.0.0.1:9/hook" } });
    const dep = (b: Record<string, unknown>) => hold(nextStep("dependency", { repo: "acme/app", issue: 4, title: "T4" }, { watched: true, blockers: [{ issue: 3, repo: "acme/lib", ...b }] as never }));
    const ctxWith = (h: unknown) => stub({ config, tracked: [tracked(config, 0, [h], [{ issue: 4, title: "T4" }])] });
    const notifier = (sent: Notice[], ctx: ApiContext) => new TurnNotifier(ctx, { baseUrl: "http://localhost:4777", timeZone: "UTC", send: async (x) => void sent.push(x) });
    const at = (m: number) => new Date(NOW.getTime() + m * 60_000);

    it("is told once over two checks, and nothing more after it is gone", async () => {
      const sent: Notice[] = [];
      const hole = dep({ noSignIn: true });
      expect(items(ctxWith(hole))).toHaveLength(1);
      let ctx = ctxWith(hole);
      const n = notifier(sent, ctx);
      await n.check(NOW);
      await n.check(at(1));
      expect(sent).toHaveLength(1);
      expect(JSON.stringify(sent[0])).toContain("acme/lib#3");
      ctx = ctxWith(dep({}));
      expect(items(ctx)).toHaveLength(0);
      await notifier(sent, ctx).check(at(2));
      expect(sent).toHaveLength(1);
    });

    it("gives a changed reason its own notice and a new stamp", async () => {
      const all = (ctx: ApiContext) => turnFor(ctx, NOW).all[0]!;
      const a = all(ctxWith(dep({ notPlanned: true })));
      const b = all(ctxWith(dep({ noSignIn: true })));
      const other = all(ctxWith(hold(nextStep("dependency", { repo: "acme/app", issue: 4, title: "T4" }, { watched: true, blockers: [{ issue: 5, repo: "acme/lib", noSignIn: true }] }))));
      expect(a.key).toBe(b.key);
      expect(new Set([a.stamp, b.stamp, other.stamp]).size).toBe(3);
      expect(all(ctxWith(dep({ noSignIn: true }))).stamp).toBe(b.stamp); // unchanged: the same stamp
    });
  });
});

describe("Your turn dismissals", () => {
  let home: string;
  let saved: string | undefined;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "factory-turn-"));
    saved = process.env.FACTORY_HOME;
    process.env.FACTORY_HOME = home;
  });
  afterEach(() => {
    process.env.FACTORY_HOME = saved;
    rmSync(home, { recursive: true, force: true });
  });

  const c = cfg([issuesWatcher]);
  const failedHold = (seen: string) => hold(nextStep("failed", { repo: "acme/app", issue: 8, title: "T8" }, { watched: true, failedLabel: "factory:failed" }), { seen });
  const withHolds = (...h: unknown[]) => stub({ config: c, tracked: [tracked(c, 0, h, [{ issue: 8, title: "T8" }, { issue: 3, title: "T3" }])] });

  it("keeps a dismissed hold without a real time hidden after a new first-seen time", () => {
    const first = withHolds(failedHold(ago(1)));
    dismissTurn(first, items(first)[0]!.key, NOW);
    expect(items(first)).toEqual([]);
    expect(items(withHolds(failedHold(ago(0))))).toEqual([]);
  });

  it("restoreTurn brings back one item, or all without a key, and an unknown key changes nothing", () => {
    const ctx = () => withHolds(failedHold(ago(1)), hold(nextStep("failed", { repo: "acme/app", issue: 3, title: "T3" }, { watched: true, failedLabel: "factory:failed" }), { seen: ago(1) }));
    const [a, b] = items(ctx()).map((i) => i.key) as [string, string];
    dismissTurn(ctx(), a, NOW);
    dismissTurn(ctx(), b, NOW);
    expect(items(ctx())).toEqual([]);
    restoreTurn("unknown");
    expect(items(ctx())).toEqual([]);
    restoreTurn(a);
    expect(items(ctx()).map((i) => i.key)).toEqual([a]);
    expect(Object.keys(JSON.parse(readFileSync(join(home, "your-turn.json"), "utf8")).dismissed)).toEqual([b]);
    restoreTurn();
    expect(items(ctx())).toHaveLength(2);
  });

  it("a hold about a run keeps the run's time after a restart, and a later approval of the same run shows again", () => {
    const r = run("r1", { status: "waiting", vars: { github_repo: "acme/app", issue: "8" }, source: "watcher a issue #8", waiting: { stepId: "gate", message: "ok?", since: ago(2) } });
    const approval = () => hold(nextStep("approval", { repo: "acme/app", issue: 8, title: "T8", runId: "r1" }, { watched: true }), { seen: ago(0) }); // seen: restart-local
    const ctx = () => stub({ config: c, runs: [r], tracked: [tracked(c, 0, [approval()], [{ issue: 8, title: "T8", runId: "r1" }])] });
    expect(items(ctx())[0]!.since).toBe(ago(2));
    dismissTurn(ctx(), items(ctx())[0]!.key, NOW);
    expect(items(ctx())).toEqual([]);
    r.waiting = { stepId: "gate2", message: "again?", since: ago(0.5) };
    expect(items(ctx())).toHaveLength(1);
  });

  describe("Not now (put aside)", () => {
    const rec = (issue = 8, runId = "r1") => nextStep("failed", { repo: "acme/app", issue, title: "T", runId }, {});
    it("is read again from the file (as after a restart), for this failure only", () => {
      putAside(rec(), "t1", NOW);
      const check = asideCheck(); // a fresh read of the store
      expect(check(rec(), "t1")).toBe(true);
      expect(check(rec(), "t2")).toBe(false); // the run failed again
      expect(check(rec(9, "r2"), "t1")).toBe(false); // another run
    });

    it("survives the 30 day pruning of another dismissal, so the card stays hidden until a new failure", () => {
      const c2 = cfg([issuesWatcher]);
      const ctx = stub({ config: c2, tracked: [tracked(c2, 0, [hold(nextStep("failed", { repo: "acme/app", issue: 3, title: "T3" }, { watched: true, failedLabel: "factory:failed" }), { seen: ago(1) })], [{ issue: 3, title: "T3" }])] });
      putAside(rec(), "t1", new Date(NOW.getTime() - 40 * 86_400_000));
      dismissTurn(ctx, items(ctx)[0]!.key, NOW);
      expect(asideCheck()(rec(), "t1")).toBe(true);
      expect(asideCheck()(rec(), "t2")).toBe(false);
    });

    it("reads a broken file as nothing put aside", () => {
      writeFileSync(join(home, "your-turn.json"), "{ nope");
      expect(asideCheck()(rec(), "t1")).toBe(false);
    });

    it("marks only failed records", () => {
      putAside(rec(), "t1", NOW);
      const check = asideCheck();
      expect(withNotNow(rec(), "t1", check).notNow).toBe(true);
      expect(withNotNow(rec(), "t2", check).notNow).toBeUndefined();
      const waiting = nextStep("approval", { repo: "acme/app", issue: 8, title: "T", runId: "r1" }, {});
      expect(withNotNow(waiting, "t1", () => true).notNow).toBeUndefined();
    });
  });

  it("does not list eval runs of an older version (no source) that an eval report names", () => {
    mkdirSync(join(home, "evals"), { recursive: true });
    writeFileSync(join(home, "evals", "s-1.json"), JSON.stringify({ results: [{ runId: "old-eval" }] }));
    expect(items(stub({ runs: [run("old-eval"), run("manual")] })).map((i) => i.next.runId)).toEqual(["manual"]);
  });

  describe("the circuit breaker", () => {
    const monitor = (enabled = true) => ({ id: "mon", source: "monitor", every: "1h", enabled });
    const openIt = (at: string) => saveGuard({ version: 1, breaker: { open: { since: at, reason: "findings", count: 7, minutes: 60 } } });

    it("shows one item that cannot be dismissed, and none once it is closed", () => {
      openIt(ago(0.5));
      const ctx = stub({ statuses: [monitor()] });
      const out = items(ctx);
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({ dismissable: false, since: ago(0.5), next: { kind: "monitor_stopped", where: { url: "#/watchers" } } });
      expect(out[0]!.next.text).toContain("7 new findings within 60 minutes");
      expect(() => dismissTurn(ctx, out[0]!.key, NOW)).toThrow(expect.objectContaining({ status: 404 }));
      switchStories("on", "cli");
      expect(items(ctx)).toEqual([]);
    });

    it("shows nothing without a monitor or with a disabled one", () => {
      openIt(ago(0.5));
      expect(items(stub())).toEqual([]);
      expect(items(stub({ statuses: [monitor(false)] }))).toEqual([]);
    });
  });

  describe("a monitor that does not run (#1030)", () => {
    const monitor = { id: "mon", source: "monitor", every: "1h", enabled: true };
    const withCheck = (config: ReturnType<typeof cfg>, last: string) => {
      const ctx = stub({ config, statuses: config.watchers });
      Object.assign(ctx.watchers, { monitorLastCheck: () => last });
      return ctx;
    };
    beforeEach(() => rmSync(join(process.env.FACTORY_HOME!, "monitor-alarm.json"), { force: true }));

    it("shows one item that cannot be dismissed after 2 hours of silence, none before", () => {
      expect(items(withCheck(cfg([monitor]), ago(1 / 24)))).toEqual([]);
      const out = turnFor(withCheck(cfg([monitor]), ago(3 / 24)), NOW).all;
      expect(out).toMatchObject([{ key: "monitor|silent", dismissable: false, stamp: `silent|${NOW.toISOString()}`, next: { kind: "monitor_silent" } }]);
    });

    it("shows a dismissable item at once when the monitor is turned off", () => {
      const config = ConfigSchema.parse({ monitor: { enabled: false } });
      const out = turnFor(withCheck(config, ago(0)), NOW).all;
      expect(out).toMatchObject([{ key: "monitor|silent", dismissable: true, stamp: `off|${NOW.toISOString()}` }]);
    });

    it("is notified once per outage", async () => {
      const config = ConfigSchema.parse({ monitor: { enabled: false } });
      const recorded: RaisedNotice[] = [];
      let last = ago(0);
      const ctx = withCheck(config, last);
      Object.assign(ctx.watchers, { monitorLastCheck: () => last });
      const notifier = new TurnNotifier(ctx, { baseUrl: "http://x", record: (n) => (recorded.push(...n), true) });
      await notifier.check(NOW);
      last = new Date(NOW.getTime() + 30_000).toISOString(); // a check that was in flight finishes
      await notifier.check(new Date(NOW.getTime() + 3_600_000)); // past the throttle
      expect(recorded.filter((n) => n.kind === "turn")).toHaveLength(1);
    });
  });

  describe("a finding that needs a person", () => {
    const monitor = { id: "mon", source: "monitor", every: "1h", enabled: true };
    const conf = (report_to: string | undefined = "acme/app") => ConfigSchema.parse({ monitor: report_to ? { report_to } : {} });
    const S = "restart-loop|secret-fingerprint";
    const story = (issue: number, over: Record<string, unknown> = {}) => ({ repo: "acme/app", issue, url: `https://github.com/acme/app/issues/${issue}`, at: ago(3), seen: 1, ...over });
    const needy = (over: Record<string, unknown> = {}) => ({
      detector: "restart-loop", fingerprint: S, severity: "critical", summary: "Runs of flow x are resumed again and again.", about: "foundry",
      evidence: { flows: ["x"], repos: ["acme/app"], lines: ["exit code 1"] }, firstSeen: ago(3), lastSeen: ago(0.1), count: 5, gone: false,
      tries: 2, needsYou: ago(0.5), earlier: [{ repo: "acme/app", issue: 101, closedAt: ago(2) }], report: story(102, { closedAt: ago(1) }), ...over,
    }) as never as import("../src/monitor/findings.js").Finding;
    const seed = (...list: ReturnType<typeof needy>[]) => saveFindings(list);
    const turn = (c = conf(), statuses: unknown[] = [monitor]) => items(stub({ config: c, statuses }));

    it("shows one item with the sentence, the evidence and both links, and no fingerprint", () => {
      seed(needy({
        earlier: [{ repo: "acme/app", issue: 101, closedAt: ago(2), attempt: { title: "Stop the restart loop of the first story" }, changed: ["src/a.ts", "src/b.ts"], seenAfter: ago(1.5) }],
        report: story(102, { closedAt: ago(1), attempt: { title: "Wait before a run is resumed" }, seenAfter: ago(0.6) }),
      }));
      const out = turn();
      expect(out).toHaveLength(1);
      const n = out[0]!.next;
      expect(out[0]).toMatchObject({ key: `monitor|needs|${markerHash(S)}`, dismissable: false, since: ago(0.5) });
      expect(n).toMatchObject({ kind: "monitor_needs_you", where: { url: "#/watchers" } });
      expect(n.why).toContain("Runs of flow x are resumed again and again");
      expect(n.evidence).toEqual(["Flows: x", "Repositories: acme/app", "exit code 1"]);
      // Each story has one line on what it tried (#1360).
      expect(n.stories).toEqual([
        { issue: 101, url: "https://github.com/acme/app/issues/101", tried: expect.stringContaining("Stop the restart loop of the first story") },
        { issue: 102, url: "https://github.com/acme/app/issues/102", tried: expect.stringContaining("Wait before a run is resumed") },
      ]);
      expect(n.stories![0]!.tried).toContain("changed 2 files (src/a.ts, src/b.ts)");
      expect(n.text).not.toContain("exit code 1");
      expect(JSON.stringify(out)).not.toContain(S);
      expect(() => dismissTurn(stub({ config: conf(), statuses: [monitor] }), out[0]!.key, NOW)).toThrow(expect.objectContaining({ status: 404 }));
    });
    it("takes the two newest distinct stories when the current one is also in the history", () => {
      seed(needy({ earlier: [{ repo: "acme/app", issue: 100 }, { repo: "ACME/app", issue: 101 }, { repo: "acme/app", issue: 102 }], report: story(102, { closedAt: ago(1) }) }));
      expect(turn()[0]!.next.stories!.map((s) => s.issue)).toEqual([101, 102]);
      seed(needy({ earlier: [{ repo: "acme/app", issue: 101 }, { repo: "acme/app", issue: 102 }], report: undefined }));
      expect(turn()[0]!.next.stories!.map((s) => s.issue)).toEqual([101, 102]);
    });
    it("shows one item per finding", () => {
      seed(needy(), needy({ fingerprint: "restart-loop|other" }));
      expect(turn()).toHaveLength(2);
    });
    it("shows a story closed as not planned or no story, and hides the rest", () => {
      seed(needy({ report: story(102, { muted: true }) }));
      expect(turn()).toHaveLength(1);
      seed(needy({ report: undefined }));
      expect(turn()).toHaveLength(1);
      for (const hidden of [needy({ gone: true }), needy({ report: story(102) }), needy({ report: story(102, { closedAt: ago(1), fixedAt: ago(0.5) }) })]) {
        seed(hidden);
        expect(turn()).toEqual([]);
      }
      seed(needy());
      expect(turn(conf(), [])).toEqual([]);
      expect(turn(conf(), [{ ...monitor, enabled: false }])).toEqual([]);
      expect(turn(conf(""))).toMatchObject([{ key: `monitor|needs|${markerHash(S)}`, next: { monitor: { act: "try_again" } } }]);
    });
    it("offers Try again, also for a detector that asks first: one item only", () => {
      seed(needy());
      expect(turn()[0]!.next.monitor).toEqual({ finding: markerHash(S), act: "try_again" });
      seed(needy({ detector: "dead-chain" }));
      expect(turn().map((i) => i.key)).toEqual([`monitor|needs|${markerHash(S)}`]);
    });
    it("a mute hides the item and a mute that ended shows it again", () => {
      seed(needy());
      const mute = (over: Record<string, unknown>) => ({ id: "0123456789abcdef", kind: "finding", detector: "restart-loop", fingerprint: S, reason: "r", since: ago(1), by: "cli", ...over });
      saveGuard({ version: 1, mutes: [mute({}) as never] });
      expect(turn()).toEqual([]);
      saveGuard({ version: 1, mutes: [mute({ kind: "detector", fingerprint: undefined }) as never] });
      expect(turn()).toEqual([]);
      saveGuard({ version: 1, mutes: [mute({ until: ago(0.01) }) as never] });
      expect(turn()).toHaveLength(1);
    });
  });

  describe("a finding that asks first", () => {
    const monitor = { id: "mon", source: "monitor", every: "1h", enabled: true };
    const conf = (report_to: string | undefined = "acme/app") => ConfigSchema.parse({ monitor: report_to ? { report_to } : {} });
    const S = "dead-chain|secret/fingerprint#4";
    const asking = (over: Record<string, unknown> = {}) => ({
      detector: "dead-chain", fingerprint: S, severity: "minor", summary: "2 stories wait for #4, which has no go label.", about: "foundry",
      evidence: { lines: ["#6 → #4"] }, firstSeen: ago(3), lastSeen: ago(0.1), count: 1, gone: false, ...over,
    }) as never as import("../src/monitor/findings.js").Finding;
    const turn = (c = conf(), statuses: unknown[] = [monitor]) => items(stub({ config: c, statuses }));
    const key = `monitor|ask|${markerHash(S)}`;

    it("gives one admin item with the sentence, the exact change and Approve", () => {
      saveFindings([asking()]);
      const out = turn();
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({ key, dismissable: false, since: ago(3), next: { kind: "monitor_needs_you", change: askText("dead-chain"), monitor: { finding: markerHash(S), act: "approve" } } });
      expect(out[0]!.next.why).toContain("2 stories wait for #4");
      expect(out[0]!.next.evidence).toEqual(["#6 → #4"]);
      expect(JSON.stringify(out)).not.toContain(S);
      expect(() => dismissTurn(stub({ config: conf(), statuses: [monitor] }), key, NOW)).toThrow(expect.objectContaining({ status: 404 }));
    });
    it("gives no general Approve item for a rollback proposal (#1793): it has its own item, and is never a bug story", () => {
      saveFindings([asking({ detector: "rollback-proposed", fingerprint: "rollback-proposed|acme/app|staging|id-1" })]);
      expect(turn().filter((i) => i.key.startsWith("monitor|"))).toEqual([]);
    });
    it("shows no item when gone, muted, with an open story, or without a monitor", () => {
      const story = { repo: "acme/app", issue: 9, url: "u", at: ago(2), seen: 1 };
      for (const f of [asking({ gone: true }), asking({ report: story })]) {
        saveFindings([f]);
        expect(turn()).toEqual([]);
      }
      saveFindings([asking()]);
      expect(turn(conf(), [])).toEqual([]);
      for (const mute of [{ kind: "finding", fingerprint: S }, { kind: "detector" }]) {
        saveGuard({ version: 1, mutes: [{ id: "0123456789abcdef", detector: "dead-chain", reason: "r", since: ago(1), by: "cli", ...mute } as never] });
        expect(turn()).toEqual([]);
      }
      saveGuard({ version: 1 });
    });
    it("shows without report_to, with what to set in place of Approve", () => {
      saveFindings([asking()]);
      const out = turn(conf(""));
      expect(out).toHaveLength(1);
      expect(out[0]!.next.monitor).toEqual({ finding: markerHash(S), act: "approve", noTarget: true });
      expect(out[0]!.next.action).toBe("Set monitor.report_to on the Watchers page so the Foundry can make the bug story");
    });
    it("keeps one item for a repair that failed again", () => {
      const repair = (count: number) => asking({ detector: "repair-failed", fingerprint: "repair-failed|0123456789abcdef", summary: `The repair start-service failed ${count} times in a row.`, count });
      saveFindings([repair(2)]);
      const first = turn();
      saveFindings([repair(3)]);
      const second = turn();
      expect(second.map((i) => i.key)).toEqual(first.map((i) => i.key));
      expect(second).toHaveLength(1);
      expect(second[0]!.next.change).toBe(askText("repair-failed"));
    });
    it("asks again, with a new time, when the fix did not work", () => {
      saveFindings([asking({ tries: 1, report: { repo: "acme/app", issue: 9, url: "u", at: ago(2), seen: 1, closedAt: ago(2), clockAt: ago(2), seenAfter: ago(0.2) } })]);
      expect(turnFor(stub({ config: conf(), statuses: [monitor] }), NOW).all).toMatchObject([{ key, stamp: ago(0.2), next: { monitor: { act: "approve" } } }]);
    });
  });

  it("keeps an earlier dismissal when the watchers are not there yet", () => {
    const both = withHolds(failedHold(ago(1)), q(3, { since: ago(2) }));
    const [a, b] = [items(both).find((i) => i.next.issue === 8)!, items(both).find((i) => i.next.issue === 3)!];
    dismissTurn(both, a.key, NOW);
    const none = stub({ config: c, runs: [run("rb", { source: "ui" })] });
    dismissTurn(none, items(none)[0]!.key, NOW);
    expect(items(both).map((i) => i.next.issue)).toEqual([3]);
    expect(b.key).not.toBe(a.key);
  });

  it("drops a stored dismissal that is gone for 31 days, and keeps one from yesterday", () => {
    writeFileSync(join(home, "your-turn.json"), JSON.stringify({ dismissed: {
      "old|key": { since: "", at: ago(31) }, "recent|key": { since: "", at: ago(1) },
    } }));
    const ctx = withHolds(q(3, { since: ago(2) }));
    dismissTurn(ctx, items(ctx)[0]!.key, NOW);
    const stored = Object.keys((JSON.parse(readFileSync(join(home, "your-turn.json"), "utf8")) as { dismissed: object }).dismissed);
    expect(stored).toContain("recent|key");
    expect(stored).not.toContain("old|key");
  });

  it("reads a broken or oddly shaped file as empty", () => {
    const ctx = withHolds(q(3, { since: ago(2) }));
    writeFileSync(join(home, "your-turn.json"), "{ not json");
    expect(items(ctx)).toHaveLength(1);
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "your-turn.json"), JSON.stringify({ dismissed: { x: "nope" } }));
    expect(items(ctx)).toHaveLength(1);
  });
});

describe("Your turn empty state", () => {
  const release = { id: "rel", github_repo: "acme/app", source: "schedule", flow: "release-daily", at: "17:00", task: "release" };
  const running = (id: string, issue: string | undefined, steps: string[]) =>
    run(id, { status: "running", reason: undefined, finishedAt: undefined, vars: { github_repo: "acme/app", ...(issue ? { issue } : {}) }, flowDef: { steps: steps.map((s) => ({ id: s })) }, source: "ui" });
  const empty = (runs: ReturnType<typeof run>[], c = cfg([issuesWatcher, release])) => turnFor(stub({ config: c, runs }), NOW).data.empty;

  it("names the stories being built and the release time", () => {
    expect(empty([running("r1", "3", ["code", "push_develop"])])).toBe("Nothing needs you. 1 story is being built; the next thing for you is expected around 17:00 (release pull request).");
  });
  it("leaves out the time for a flow without delivery steps", () => {
    expect(empty([running("r1", "3", ["code"])])).toBe("Nothing needs you. 1 story is being built.");
  });
  it("counts stories only, and the time comes from the one that feeds the release", () => {
    expect(empty([running("r1", "3", ["push_develop"]), running("r2", undefined, ["code"])])).toBe("Nothing needs you. 1 story is being built; the next thing for you is expected around 17:00 (release pull request).");
  });
  it("is plain when only a run without an issue runs", () => {
    expect(empty([running("r1", undefined, ["code"])])).toBe("Nothing needs you.");
  });
});

describe("Your turn notifications", () => {
  let home: string;
  let saved: string | undefined;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "factory-notify-"));
    saved = process.env.FACTORY_HOME;
    process.env.FACTORY_HOME = home;
  });
  afterEach(() => {
    process.env.FACTORY_HOME = saved;
    rmSync(home, { recursive: true, force: true });
  });

  const BASE = "http://localhost:4777";
  const min = (m: number) => new Date(Date.UTC(2026, 9, 1, 12, m));
  const at = (h: number, m = 0, day = 1) => new Date(Date.UTC(2026, 9, day, h, m));
  const issueUrl = (n: number) => `https://github.com/acme/app/issues/${n}`;
  const pr = { number: 9, url: "https://github.com/acme/app/pull/9" };
  const h = (kind: Parameters<typeof nextStep>[0], issue: number, data: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
    hold(nextStep(kind, { repo: "acme/app", issue, title: `T${issue}` }, { watched: true, issueUrl: issueUrl(issue), ...data }), { since: ago(2), ...extra });
  const qh = (issue: number, extra: Record<string, unknown> = {}) => h("questions", issue, { questions: 1 }, extra);
  const done = (id: string, finishedAt: string, over: Record<string, unknown> = {}) =>
    run(id, { status: "succeeded", reason: undefined, source: "ui", startedAt: finishedAt, finishedAt, ...over });
  const channel = { macos: false, slack_webhook: "http://127.0.0.1:9/hook" };

  function rig(notify: Record<string, unknown> = {}, record?: (n: RaisedNotice[]) => boolean) {
    const state = { config: ConfigSchema.parse({ watchers: [issuesWatcher], notify: { ...channel, ...notify } }), runs: [] as ReturnType<typeof run>[], tracked: [] as Tracked[] };
    const ctx = stub({ config: state.config, runs: state.runs });
    (ctx as unknown as { config: () => unknown }).config = () => state.config;
    (ctx as unknown as { watchers: unknown }).watchers = { tracked: () => state.tracked, statuses: () => [] };
    const sent: Notice[] = [];
    const slow = { ms: 0 };
    const make = () =>
      new TurnNotifier(ctx, {
        baseUrl: BASE, timeZone: "UTC", ...(record ? { record } : {}),
        send: async (n) => { if (slow.ms) await new Promise((r) => setTimeout(r, slow.ms)); sent.push(n); },
      });
    const holds = (...hs: { issue?: number }[]) => {
      state.tracked = [tracked(state.config, 0, hs, hs.map((x) => ({ issue: x.issue ?? 0, title: `T${x.issue}` })))];
    };
    return { state, ctx, sent, slow, make, holds, notifier: make(), runs: state.runs, config: state.config };
  }

  it("tells about a new question once, with the issue link", async () => {
    const t = rig();
    t.holds(qh(3));
    await t.notifier.check(min(0));
    await t.notifier.check(min(10));
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toMatchObject({ title: "Foundry · your turn", url: issueUrl(3) });
    expect(t.sent[0]!.message).toContain("acme/app#3 T3");
  });

  it("tells about a finding that needs a person with its sentence and without the evidence", async () => {
    const t = rig();
    t.state.config = ConfigSchema.parse({ watchers: [issuesWatcher], notify: channel, monitor: { report_to: "acme/app" } });
    (t.ctx as unknown as { watchers: unknown }).watchers = { tracked: () => [], statuses: () => [{ id: "mon", source: "monitor", every: "1h", enabled: true }] };
    saveFindings([{
      detector: "restart-loop", fingerprint: "restart-loop|n", severity: "critical", summary: "Runs of flow x are resumed again and again.", about: "foundry",
      evidence: { lines: ["exit code 1"] }, firstSeen: ago(3), lastSeen: ago(0.1), count: 5, gone: false, tries: 2, needsYou: ago(0.5),
    }]);
    await t.notifier.check(min(0));
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.message).toContain("Runs of flow x are resumed again and again");
    expect(t.sent[0]!.message).not.toContain("exit code 1");
  });

  describe("tests that changed this computer", () => {
    const change = (path: string) => ({ kind: "home", change: "new", path });
    /** One finished run of the repository whose test step reported these changes. */
    const testRun = (id: string, paths: string[], at: Date) => {
      const runDir = join(home, "runs", id);
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, "home-changes.json"), JSON.stringify({ version: 1, at: at.toISOString(), checks: 1, incomplete: 0, keychain: "checked", home: "checked", changes: paths.map(change), more: 0 }));
      recordHomeChanges({ runId: id, runDir, vars: { github_repo: "acme/a-repository-with-a-long-name" }, repo: runDir }, { now: at });
    };
    const three = () => ["h1", "h2", "h3"].forEach((id, i) => testRun(id, ["~/.made-by-tests", "~/.also"], min(i)));
    const key = "home-changes|acme/a-repository-with-a-long-name";

    it("gives the admin one item after three runs in a row, which can be dismissed", () => {
      testRun("h1", ["~/.made-by-tests"], min(0));
      testRun("h2", ["~/.made-by-tests"], min(1));
      expect(items(stub())).toEqual([]);
      testRun("h3", ["~/.made-by-tests"], min(2));
      const out = items(stub());
      expect(out).toMatchObject([{ key, dismissable: true, acts: [], since: min(2).toISOString(), next: { kind: "home_changed", who: "You", repo: "acme/a-repository-with-a-long-name", where: { url: "#/runs/h3" }, evidence: ["new: ~/.made-by-tests"] } }]);
      // no owner and no run id: it is the admin's, and it stays when the run is archived
      expect(out[0]!.owner).toBeUndefined();
      expect(out[0]!.next.runId).toBeUndefined();
      dismissTurn(stub(), key, NOW);
      expect(items(stub())).toEqual([]);
    });

    it("names the repository and a change in the recorded and the delivered notice, once", async () => {
      const recorded: RaisedNotice[] = [];
      const t = rig({}, (n) => (recorded.push(...n), true));
      three();
      await t.notifier.check(min(10));
      expect(t.sent).toHaveLength(1);
      for (const text of [t.sent[0]!.message, recorded[0]!.text]) {
        expect(text).toContain("acme/a-repository");
        expect(text).toContain("~/.made-by-tests");
        expect(text).toContain("Make the tests use a temporary home folder".slice(1));
      }
      testRun("h4", ["~/.made-by-tests"], min(20));
      await t.notifier.check(min(40));
      expect(t.sent).toHaveLength(1);
      expect(recorded).toHaveLength(1);
    });

    it("names a change in a grouped notice too", async () => {
      const t = rig();
      t.holds(qh(3));
      three();
      await t.notifier.check(min(10));
      expect(t.sent).toHaveLength(1);
      expect(t.sent[0]!.title).toBe("Foundry · 2 things need you");
      expect(t.sent[0]!.message).toContain("~/.made-by-tests");
    });
  });

  describe("a release SonarQube could not scan", () => {
    const SECRET = "FakeTokenValue0123456789";
    let id: string;
    beforeEach(() => {
      id = addRepo("11111111-1111-4111-8111-111111111111", "acme/app", { ownerOk: () => true }).id;
    });
    const open = (cause: "token" | "timeout", at: Date) => recordScanOutcome(id, "acme/app", { kind: "not-scanned", cause }, at);

    it("gives the admin one item with the fixed words of its cause, until a scanned release removes it", () => {
      expect(items(stub())).toEqual([]);
      open("token", min(0));
      expect(items(stub())).toMatchObject([
        { key: `sonar-unscanned|${id}`, dismissable: true, since: min(0).toISOString(), next: { kind: "sonar_unscanned", who: "You", repo: "acme/app", where: { url: "#/settings" } } },
      ]);
      expect(items(stub())[0]!.next.action).toMatch(/^Store a new token/);
      recordScanOutcome(id, "acme/app", { kind: "scanned" }, min(5));
      expect(items(stub())).toEqual([]);
    });

    it("sends one notice, not a second one after another failed release, and no e-mail", async () => {
      const t = rig();
      open("token", min(0));
      await t.notifier.check(min(10));
      expect(t.sent).toHaveLength(1);
      expect(t.sent[0]!.message).toContain("acme/app");
      expect(t.sent[0]!.message).toContain("store a new token");
      expect(t.sent[0]!.message).not.toContain(SECRET);
      expect(t.sent[0]!.message).not.toContain("http");
      open("token", min(20));
      await t.notifier.check(min(40));
      expect(t.sent).toHaveLength(1);
    });
  });

  it("links each kind of item", async () => {
    const cases: [ReturnType<typeof h>, string][] = [
      [h("approve_plan", 4), issueUrl(4)],
      [h("approve_split", 5), issueUrl(5)],
      [h("release", 6, { pr }), pr.url],
    ];
    for (const [hd, url] of cases) {
      rmSync(join(home, "notifications.json"), { force: true });
      const t = rig();
      t.holds(hd);
      await t.notifier.check(min(0));
      expect(t.sent).toHaveLength(1);
      expect(t.sent[0]!.url).toBe(url);
    }
    rmSync(join(home, "notifications.json"), { force: true });
    const t = rig();
    t.state.tracked = [tracked(t.config, 0, [], [], { lastError: "gh down", errorSince: ago(0.1) })];
    await t.notifier.check(min(0));
    expect(t.sent[0]).toMatchObject({ url: `${BASE}/#/watchers` });
  });

  it("groups several new items", async () => {
    const t = rig();
    t.holds(qh(3), qh(4), qh(5));
    await t.notifier.check(min(0));
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toMatchObject({ title: "Foundry · 3 things need you", url: `${BASE}/#/your-turn` });
  });

  it("throttles", async () => {
    const t = rig({ throttle_minutes: 5 });
    t.holds(qh(3));
    await t.notifier.check(min(0));
    t.holds(qh(3), qh(4));
    await t.notifier.check(min(1));
    expect(t.sent).toHaveLength(1);
    await t.notifier.check(min(5));
    expect(t.sent).toHaveLength(2);
    expect(t.sent[1]!.message).toContain("T4");
    expect(t.sent[1]!.message).not.toContain("T3");
  });

  it("waits for the end of quiet hours and names only what is still there", async () => {
    const t = rig({ quiet_hours: { from: "11:00", to: "13:00" } });
    t.holds(qh(3));
    await t.notifier.check(at(12));
    expect(t.sent).toHaveLength(0);
    t.holds(qh(4));
    await t.notifier.check(at(13));
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.message).toContain("T4");
    expect(t.sent[0]!.message).not.toContain("T3");
  });

  it("does not repeat after a restart or when seen changes, but does for a new stamp", async () => {
    const t = rig();
    t.holds(qh(3, { seen: "a" }));
    await t.notifier.check(min(0));
    t.holds(qh(3, { seen: "b" }));
    await t.notifier.check(min(10));
    await t.make().check(min(20));
    expect(t.sent).toHaveLength(1);
    t.holds(qh(3, { since: ago(1) }));
    await t.notifier.check(min(30));
    expect(t.sent).toHaveLength(2);
  });

  it("does not tell about a dismissed item", async () => {
    const t = rig();
    t.holds(qh(3));
    dismissTurn(t.ctx, "acme/app#3|questions|", NOW);
    await t.notifier.check(min(0));
    expect(t.sent).toHaveLength(0);
  });

  it("tells about a failed run of another process once, and not about a cancelled one", async () => {
    const t = rig();
    t.runs.push(run("r9", { source: "cli" }), run("c1", { status: "cancelled", source: "cli" }));
    await t.notifier.check(min(0));
    await t.notifier.check(min(10));
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.url).toBe(`${BASE}/#/runs/r9`);
  });

  describe("successes", () => {
    it("are not told when switched off", async () => {
      const t = rig();
      await t.notifier.check(min(0));
      t.runs.push(done("s1", min(5).toISOString()));
      await t.notifier.check(min(10));
      expect(t.sent).toHaveLength(0);
    });

    it("are told only when they finish after the switch went on, and once", async () => {
      const t = rig({ successes: true });
      t.runs.push(done("old", min(-30).toISOString()));
      await t.notifier.check(min(0));
      expect(t.sent).toHaveLength(0);
      t.runs.push(done("s1", min(5).toISOString()), done("ev", min(5).toISOString(), { source: "eval smoke" }), done("rf", min(5).toISOString(), { source: "refinement 11111111-1111-4111-8111-111111111111" }));
      await t.notifier.check(min(10));
      await t.notifier.check(min(20));
      expect(t.sent).toHaveLength(1);
      expect(t.sent[0]).toMatchObject({ title: "Foundry · run succeeded", url: `${BASE}/#/runs/s1` });
    });

    it("that finish between switching on and the next check are told", async () => {
      const t = rig();
      await t.notifier.check(min(0));
      t.state.config = ConfigSchema.parse({ watchers: [issuesWatcher], notify: { ...channel, successes: true } });
      t.runs.push(done("s1", new Date(min(0).getTime() + 10_000).toISOString()));
      await t.notifier.check(new Date(min(0).getTime() + 30_000));
      expect(t.sent).toHaveLength(1);
    });

    it("finished in quiet hours are told after a restart", async () => {
      const t = rig({ successes: true, quiet_hours: { from: "11:00", to: "13:00" } });
      await t.notifier.check(at(12));
      t.runs.push(done("s1", at(12, 30).toISOString()));
      const again = t.make();
      await again.check(at(13));
      await again.check(at(14));
      expect(t.sent).toHaveLength(1);
    });
  });

  describe("public address", () => {
    const setUrl = (t: ReturnType<typeof rig>, public_url?: string) => {
      t.state.config = ConfigSchema.parse({ ...t.state.config, server: public_url ? { public_url } : {} });
    };

    it("is used for run, item, turn and runs links, and read again at each check", async () => {
      const t = rig({ successes: true });
      setUrl(t, "https://f.example.com/foundry/");
      await t.notifier.check(min(0));
      t.runs.push(done("s1", min(5).toISOString()));
      await t.notifier.check(min(10));
      expect(t.sent[0]!.url).toBe("https://f.example.com/foundry/#/runs/s1");
      setUrl(t);
      t.runs.push(done("s2", min(15).toISOString()));
      await t.notifier.check(min(30));
      expect(t.sent[1]!.url).toBe(`${BASE}/#/runs/s2`);
    });

    it("is used for the turn link", async () => {
      const t = rig({ daily_summary_at: "09:00" });
      setUrl(t, "https://f.example.com");
      t.holds(qh(3), qh(4));
      await t.notifier.check(min(0));
      expect(t.sent[0]!.url).toBe("https://f.example.com/#/your-turn");
    });

    it("is used for the daily summary", async () => {
      const u = rig({ daily_summary_at: "09:00" });
      setUrl(u, "https://f.example.com");
      u.runs.push(done("s2", at(6).toISOString()));
      await u.notifier.check(at(8));
      await u.notifier.check(at(9));
      expect(u.sent[0]).toMatchObject({ title: "Foundry · daily summary", url: "https://f.example.com/#/your-turn" });
    });

    it("leaves an external item link alone", async () => {
      const one = rig();
      setUrl(one, "https://f.example.com");
      one.holds(qh(3));
      await one.notifier.check(min(0));
      expect(one.sent[0]!.url).toBe(issueUrl(3));
    });
  });

  describe("daily summary", () => {
    const sum = { daily_summary_at: "09:00" };
    it("is sent at the time with the counts, once a day", async () => {
      const t = rig(sum);
      t.runs.push(done("s1", at(5).toISOString(), { vars: { github_repo: "acme/app", issue: "1" } }), done("s2", at(6).toISOString()), done("ev", at(6).toISOString(), { source: "eval x" }), done("rf", at(6).toISOString(), { source: "refinement 11111111-1111-4111-8111-111111111111" }));
      await t.notifier.check(at(8));
      expect(t.sent).toHaveLength(0);
      await t.notifier.check(at(9));
      expect(t.sent).toHaveLength(1);
      expect(t.sent[0]).toMatchObject({ title: "Foundry · daily summary", url: `${BASE}/#/your-turn` });
      expect(t.sent[0]!.message).toBe("Done since yesterday: 1 story, 1 other run. Waiting for you: nothing. Expected today: nothing yet.");
      await t.notifier.check(at(10));
      expect(t.sent).toHaveLength(1);
      t.runs.push(done("s3", at(7, 0, 2).toISOString()));
      await t.notifier.check(at(9, 0, 2));
      expect(t.sent).toHaveLength(2);
    });

    it("skips an empty summary and does not retry it", async () => {
      const t = rig(sum);
      await t.notifier.check(at(9));
      await t.notifier.check(at(9, 30));
      expect(t.sent).toHaveLength(0);
      t.runs.push(done("s1", at(9, 40).toISOString()));
      await t.notifier.check(at(10));
      expect(t.sent).toHaveLength(0);
    });

    it("waits for the end of quiet hours", async () => {
      const t = rig({ ...sum, quiet_hours: { from: "08:00", to: "10:00" } });
      t.runs.push(done("s1", at(5).toISOString()));
      await t.notifier.check(at(9));
      expect(t.sent).toHaveLength(0);
      await t.notifier.check(at(10));
      expect(t.sent).toHaveLength(1);
    });

    it("scheduled in overnight quiet hours is sent when they end", async () => {
      const t = rig({ daily_summary_at: "23:00", quiet_hours: { from: "22:00", to: "07:00" } });
      t.runs.push(done("s1", at(20).toISOString()));
      await t.notifier.check(at(21, 30));
      await t.notifier.check(at(23));
      expect(t.sent).toHaveLength(0);
      await t.notifier.check(at(7, 0, 2));
      expect(t.sent).toHaveLength(1);
      expect(t.sent[0]!.title).toBe("Foundry · daily summary");
      await t.notifier.check(at(8, 0, 2));
      expect(t.sent).toHaveLength(1);
    });

    it("goes after a new item and through the throttle, without repeating the item", async () => {
      const t = rig(sum);
      t.runs.push(done("s1", at(5).toISOString()));
      t.holds(qh(3));
      await t.notifier.check(at(9));
      expect(t.sent).toHaveLength(1);
      expect(t.sent[0]).toMatchObject({ title: "Foundry · your turn", url: issueUrl(3) });
      await t.notifier.check(at(9, 2));
      expect(t.sent).toHaveLength(1);
      await t.notifier.check(at(9, 5));
      expect(t.sent).toHaveLength(2);
      expect(t.sent[1]!.title).toBe("Foundry · daily summary");
      expect(t.sent[1]!.message).toContain("Waiting for you: 1.");
    });

    it("names the release only when it is still today", async () => {
      const release = { id: "rel", github_repo: "acme/app", source: "schedule", flow: "release-daily", at: "17:00", task: "release" };
      const running = run("r1", { status: "running", reason: undefined, finishedAt: undefined, vars: { github_repo: "acme/app", issue: "3" }, flowDef: { steps: [{ id: "push_develop" }] }, source: "ui" });
      const message = async (when: string, now: Date) => {
        rmSync(join(home, "notifications.json"), { force: true });
        const t = rig();
        t.state.config = ConfigSchema.parse({ watchers: [issuesWatcher, release], notify: { ...channel, daily_summary_at: when } });
        t.runs.push(running);
        await t.notifier.check(now);
        return t.sent[0]?.message;
      };
      expect(await message("09:00", at(9))).toContain("1 story being built, release pull request around 17:00");
      expect(await message("18:00", at(18))).toBe("Done since yesterday: nothing. Waiting for you: nothing. Expected today: 1 story being built.");
    });
  });

  it("sends one notice for two overlapping checks", async () => {
    const t = rig();
    t.holds(qh(3));
    t.slow.ms = 30;
    await Promise.all([t.notifier.check(min(0)), t.notifier.check(min(0))]);
    expect(t.sent).toHaveLength(1);
  });

  it("does nothing without a channel", async () => {
    const t = rig({ slack_webhook: undefined });
    t.holds(qh(3));
    await t.notifier.check(min(0));
    expect(t.sent).toHaveLength(0);
    expect(existsSync(join(home, "notifications.json"))).toBe(false);
  });

  it("reads a broken state file as empty", async () => {
    const t = rig();
    t.holds(qh(3));
    writeFileSync(join(home, "notifications.json"), "{ not json");
    await t.notifier.check(min(0));
    expect(t.sent).toHaveLength(1);
  });

  it("tries again at the next check when no channel got the notice", async () => {
    const t = rig();
    const tries: Notice[] = [];
    let ok = false;
    const n = new TurnNotifier(t.ctx, { baseUrl: BASE, timeZone: "UTC", send: async (x) => (tries.push(x), ok) });
    t.holds(qh(3));
    await n.check(min(0));
    ok = true;
    await n.check(min(1));
    await n.check(min(2));
    expect(tries).toHaveLength(2);
  });

  it("counts a success that finishes before the first check after start", async () => {
    const t = rig({ successes: true });
    const n = t.make();
    n.start(3_600_000);
    n.stop();
    t.runs.push(done("s1", new Date(Date.now() + 1000).toISOString()));
    await n.check(new Date(Date.now() + 5000));
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.title).toBe("Foundry · run succeeded");
  });

  it("never throws", async () => {
    const t = rig();
    (t.ctx.scheduler as unknown as { list: () => never }).list = () => { throw new Error("boom"); };
    await expect(t.notifier.check(min(0))).resolves.toBeUndefined();
  });

  describe("notices for programs", () => {
    const collect = () => {
      const got: RaisedNotice[] = [];
      return { got, record: (n: RaisedNotice[]) => (got.push(...n), true) };
    };

    it("records one turn notice per fresh item with the text of the Mac, the opaque key and the issue link", async () => {
      const c = collect();
      const t = rig({}, c.record);
      t.holds(qh(3), qh(4));
      await t.notifier.check(min(0));
      expect(t.sent).toHaveLength(1); // the Mac gets one grouped notice
      expect(c.got).toHaveLength(2);
      const one = c.got.find((x) => x.link === issueUrl(3))!;
      expect(one).toMatchObject({ kind: "turn", title: "Foundry · your turn" });
      expect(one.key).toMatch(/^m-[0-9a-f]{24}$/);
      expect(one.text).toContain("acme/app#3 T3");
      expect(one.ref).toMatch(/^[0-9a-f]{64}$/);
      expect(one.ref).not.toContain("acme");
    });

    it("gives the text a single notification would show", async () => {
      const c = collect();
      const t = rig({}, c.record);
      t.holds(qh(3));
      await t.notifier.check(min(0));
      expect(c.got[0]!.text).toBe(t.sent[0]!.message);
    });

    it("records a success with its run id and a link that uses the public address", async () => {
      const c = collect();
      const t = rig({ successes: true }, c.record);
      t.state.config = ConfigSchema.parse({ ...t.state.config, server: { public_url: "https://f.example.com" } });
      await t.notifier.check(min(0));
      t.runs.push(done("s1", min(5).toISOString()));
      await t.notifier.check(min(10));
      expect(c.got).toMatchObject([{ kind: "done", title: "Foundry · run succeeded", runId: "s1", link: "https://f.example.com/#/runs/s1" }]);
      expect(c.got[0]!.text).toBe(t.sent[0]!.message);
    });

    it("records no success when success notices are off", async () => {
      const c = collect();
      const t = rig({}, c.record);
      t.runs.push(done("s1", min(5).toISOString()));
      await t.notifier.check(min(10));
      expect(c.got).toEqual([]);
    });

    it("records the daily summary once", async () => {
      const c = collect();
      const t = rig({ daily_summary_at: "09:00" }, c.record);
      t.runs.push(done("s2", at(6).toISOString()));
      await t.notifier.check(at(8));
      await t.notifier.check(at(9));
      await t.notifier.check(at(10));
      expect(c.got).toMatchObject([{ kind: "summary", title: "Foundry · daily summary", text: t.sent[0]!.message, link: `${BASE}/#/your-turn` }]);
      expect(c.got[0]!.key).toBeUndefined();
    });

    it("records with no channel, sends nothing and does not record the same item again", async () => {
      const c = collect();
      const t = rig({ slack_webhook: undefined }, c.record);
      t.holds(qh(3));
      await t.notifier.check(min(0));
      await t.notifier.check(min(10));
      expect(t.sent).toEqual([]);
      expect(c.got).toHaveLength(1);
      expect(JSON.parse(readFileSync(join(home, "notifications.json"), "utf8")).notified).not.toEqual({});
    });

    it("does nothing with no channel and no record", async () => {
      const t = rig({ slack_webhook: undefined });
      t.holds(qh(3));
      await t.notifier.check(min(0));
      expect(t.sent).toEqual([]);
      expect(existsSync(join(home, "notifications.json"))).toBe(false);
    });

    it("records nothing in quiet hours", async () => {
      const c = collect();
      const t = rig({ quiet_hours: { from: "11:00", to: "13:00" } }, c.record);
      t.holds(qh(3));
      await t.notifier.check(min(0));
      expect(c.got).toEqual([]);
    });

    it("marks nothing as told while the notice is not saved, and tries again at the next check", async () => {
      let ok = false;
      const got: RaisedNotice[] = [];
      const t = rig({}, (n) => (got.push(...n), ok));
      t.holds(qh(3));
      await t.notifier.check(min(0));
      expect(t.sent).toEqual([]);
      expect(JSON.parse(readFileSync(join(home, "notifications.json"), "utf8")).notified).toEqual({});
      ok = true;
      await t.notifier.check(min(1));
      expect(got).toHaveLength(2);
      expect(t.sent).toHaveLength(1);
    });

    it("stores one notice when the delivery failed and is tried again", async () => {
      const log = new NoticeLog();
      log.start();
      const t = rig({}, (n) => log.record(n));
      let fail = true;
      const send = async (n: Notice) => { if (fail) return false; t.sent.push(n); return true; };
      const n2 = new TurnNotifier(t.ctx, { baseUrl: BASE, timeZone: "UTC", send, record: (n) => log.record(n) });
      t.holds(qh(3));
      const before = log.answer(0).seq;
      await n2.check(min(0));
      fail = false;
      await n2.check(min(1));
      expect(t.sent).toHaveLength(1);
      const a = log.answer(before);
      expect(a.notices).toHaveLength(1);
      log.stop();
    });
  });
});

describe("Your turn and campaigns (#1763)", () => {
  const ID = "33333333-3333-4333-8333-333333333333";
  const OWNER = "11111111-1111-4111-8111-111111111111";
  const campaign = (over: Record<string, unknown> = {}): Campaign => ({
    version: 1, id: ID, title: "Bump Node", text: "Use Node 22", owner: OWNER, workspace: "default", created: "2026-01-01T00:00:00.000Z",
    state: "awaiting_approval", stateSince: "2026-03-01T12:00:00.000Z", dryRun: 2, repos: [{ name: "acme/a", repoId: "ra" }], ...over,
  }) as Campaign;
  const put = (c: Campaign) => {
    mkdirSync(campaignsDir(), { recursive: true });
    writeFileSync(join(campaignsDir(), `${c.id}.json`), JSON.stringify(c));
  };
  afterEach(() => rmSync(campaignsDir(), { recursive: true, force: true }));

  it("campaignTurns: one item for awaiting_approval and cap_reached, none for the other states", () => {
    const names = (id: string) => (id === OWNER ? "Ann" : "deleted account");
    const out = campaignTurns([campaign(), campaign({ id: "44444444-4444-4444-8444-444444444444", state: "cap_reached" }), campaign({ state: "running" }), campaign({ state: "finished" }), campaign({ state: "dry_run" })], names);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ key: `campaign|${ID}|awaiting_approval`, owner: OWNER, ownerName: "Ann", dismissable: false, stamp: "2026-03-01T12:00:00.000Z", since: "2026-03-01T12:00:00.000Z" });
    expect(out[0]!.next).toMatchObject({ kind: "campaign", who: "You" });
    expect(out[1]!.next.why).toContain("spending cap");
    for (const s of out) expect(JSON.stringify(s)).not.toContain("$");
  });

  it("turnFor lists a waiting campaign for the admin page, with its owner, and nothing for a running one", () => {
    put(campaign());
    const found = items(stub()).filter((i) => i.next.kind === "campaign");
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ owner: OWNER, dismissable: false });
    put(campaign({ state: "running" }));
    expect(items(stub()).some((i) => i.next.kind === "campaign")).toBe(false);
  });

  it("turnMine: the owner and an admin see the campaign, another account does not, and it is listed once", () => {
    put(campaign());
    const ctx = stub();
    const mine = turnMine(ctx, { id: OWNER }, false, NOW).items.filter((i) => i.kind === "campaign");
    expect(mine).toMatchObject([{ campaign: ID, acts: [] }]);
    expect(mine[0]!.key).toMatch(/^m-/);
    expect(turnMine(ctx, { id: "99999999-9999-4999-8999-999999999999" }, true, NOW).items.filter((i) => i.kind === "campaign")).toHaveLength(1);
    expect(turnMine(ctx, { id: "22222222-2222-4222-8222-222222222222" }, false, NOW).items.filter((i) => i.kind === "campaign")).toEqual([]);
    expect(JSON.stringify(turnMine(ctx, { id: OWNER }, false, NOW))).not.toContain("acme/a");
  });

  it("turnMine leaves a campaign of a workspace the owner is not in out, and lists a campaign once, however often its item is built", () => {
    put(campaign({ workspace: "some-team" }));
    expect(turnMine(stub(), { id: OWNER }, false, NOW).items.filter((i) => i.kind === "campaign")).toEqual([]);
    expect(turnMine(stub(), { id: OWNER }, true, NOW).items.filter((i) => i.kind === "campaign")).toHaveLength(1);
    // the same campaign twice in the list (an old copy) is one item: the key is the same
    const twice = campaignTurns([campaign(), campaign()], () => "Ann");
    expect(new Set(twice.map((s) => s.key)).size).toBe(1);
  });
});
