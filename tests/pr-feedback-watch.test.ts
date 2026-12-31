import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FEEDBACK_DEADLINE_MS, FEEDBACK_INTERVAL_MS, MAX_REVIEW_THREADS, checkReviewFeedback, feedbackDue, recoverPostedKinds, reviewedPrs,
  type FeedbackCheckDeps, type FeedbackMark, type PostedKindsDeps,
} from "../src/queue/pr-feedback-watch.js";
import type { FeedbackProgress } from "../src/queue/pr-feedback-progress.js";
import { kindMarker } from "../src/review/acceptance.js";
import { reviewMarker } from "../src/review/pull-request.js";
import type { FoldResult } from "../src/repos/review-acceptance.js";
import type { ReviewHistoryEntry } from "../src/queue/pr-review-watch.js";

const W = "w1";
const ME = "foundry-owner";
const head = (n: number) => String(n).padStart(40, "a");
const entry = (pr: number, startedAt: string, o: Partial<ReviewHistoryEntry> = {}): ReviewHistoryEntry => ({
  runId: `run-${pr}-${startedAt}`, source: `watcher ${W} pr #${pr} ${head(pr)}`, startedAt, status: "succeeded", ...o,
});
const DAY = 24 * 3600_000;

describe("reviewedPrs", () => {
  it("lists the pull requests with a posted receipt, whatever the status, each once, newest first, with no age or count limit", () => {
    const history = [
      entry(1, "2026-10-01T00:00:00.000Z"),
      entry(2, "2026-12-01T00:00:00.000Z", { status: "failed" }),
      entry(2, "2026-11-01T00:00:00.000Z"),
      entry(3, "2026-12-02T00:00:00.000Z", { source: `watcher other pr #3 ${head(3)}` }),
      entry(4, "2026-12-03T00:00:00.000Z"),
      ...Array.from({ length: 250 }, (_, i) => entry(100 + i, "2026-01-01T00:00:00.000Z")),
    ];
    const got = reviewedPrs(history, W, (id) => !id.startsWith("run-4-"));
    expect(got.slice(0, 2)).toEqual([2, 1]); // 3 is another watcher's, 4 has no receipt
    expect(got).toHaveLength(252);
    expect(new Set(got).size).toBe(252);
  });
  it("counts a failed run's receipt when only an older run has none", () => {
    const history = [entry(5, "2026-12-02T00:00:00.000Z", { runId: "new" }), entry(5, "2026-12-01T00:00:00.000Z", { runId: "old" })];
    expect(reviewedPrs(history, W, (id) => id === "old")).toEqual([5]);
  });
});

describe("feedbackDue", () => {
  const T = 10 * DAY;
  it("leaves out final ones, waits the interval for an open one, and puts the longest untried first, at most max", () => {
    const marks = new Map<number, FeedbackMark>([
      [1, { at: T - 1000, tried: T - 1000, final: false }],
      [2, { at: T - FEEDBACK_INTERVAL_MS, tried: T - FEEDBACK_INTERVAL_MS, final: false }],
      [3, { at: T - FEEDBACK_INTERVAL_MS - 5000, tried: T - FEEDBACK_INTERVAL_MS - 5000, final: false }],
      [4, { at: 5, tried: 5, final: true }],
      [5, { at: 0, tried: T - 10, final: false }],
    ]);
    expect(feedbackDue([1, 2, 3, 4, 5, 6], marks, T)).toEqual([6, 3, 2]);
    expect(feedbackDue([1, 2, 3, 4, 5, 6], marks, T, 5)).toEqual([6, 3, 2, 5]);
    expect(feedbackDue([], marks, T)).toEqual([]);
  });
});

type Thread = { id: string; author: string; body: string; reviewId: number; isResolved: boolean; isOutdated: boolean; up?: string[]; down?: string[]; mine?: boolean; resolvedBy?: string };
const thread = (id: string, o: Partial<Thread> = {}): Thread => ({ id, author: ME, body: `x\n\n${kindMarker("style")}`, reviewId: 11, isResolved: false, isOutdated: false, up: ["alice"], ...o });

function setup(over: { prs?: number[]; open?: number[]; complete?: boolean } = {}) {
  const prs = over.prs ?? [7];
  const clock = { now: 20 * DAY };
  const marks = new Map<number, FeedbackMark>();
  const folds: { pr: number; outcomes: unknown[]; at: string }[] = [];
  const logs: string[] = [];
  const progress = new Map<number, FeedbackProgress>();
  const calls = { threads: [] as number[], permission: [] as string[], state: [] as number[], own: [] as number[], pages: [] as (string | undefined)[] };
  const s = {
    /** The ids ownReviewIds gives (the store has no ownReviewIds when undefined), or the error it throws. */
    own: undefined as number[] | Error | undefined,
    /** Set: the store pages its threads, this many a page. */
    pageSize: undefined as number | undefined,
    onReviews: undefined as (() => void) | undefined,
    login: ME as string | Error,
    threads: new Map<number, Thread[]>(prs.map((p) => [p, [thread(`T${p}`)]])),
    threadFails: new Set<number>(),
    permission: (_who: string): Promise<string> => Promise.resolve("write"),
    permissionFails: false,
    foldResult: "folded" as FoldResult,
    stopped: false,
    busy: new Set<number>(),
    state: new Map<number, string | Error>(),
    heads: new Set(over.open ?? prs),
    complete: over.complete ?? true,
    onThreads: undefined as (() => void) | undefined,
  };
  const deps = (): FeedbackCheckDeps => ({
    watcherId: W,
    clock: () => clock.now,
    history: prs.map((p) => entry(p, "2026-01-01T00:00:00.000Z")),
    hasReceipt: () => true,
    open: { heads: new Map([...s.heads].map((p) => [p, head(p)])), closed: new Set(), complete: s.complete },
    marks,
    progress,
    busy: (pr) => s.busy.has(pr),
    stopped: () => s.stopped,
    store: {
      ...(s.own === undefined
        ? {}
        : {
            ownReviewIds: async (pr: number) => {
              calls.own.push(pr);
              if (s.own instanceof Error) throw s.own;
              return s.own ?? [];
            },
          }),
      ...(s.pageSize === undefined
        ? {}
        : {
            reviewThreadPage: async (pr: number, after: string | undefined) => {
              calls.pages.push(after);
              if (s.threadFails.has(pr)) throw new Error("gh failed");
              const list = (s.threads.get(pr) ?? []) as never[];
              const from = after === undefined ? 0 : Number(after);
              const to = from + (s.pageSize ?? 100);
              return { threads: list.slice(from, to), ...(to < list.length ? { next: String(to) } : {}) };
            },
          }),
      stepLogin: async () => {
        if (s.login instanceof Error) throw s.login;
        return s.login;
      },
      changeReviews: async () => {
        s.onReviews?.();
        return [{ body: reviewMarker("r-0", head(7)), commitId: head(7), login: ME, id: 11 }];
      },
      reviewThreads: async (pr) => {
        calls.threads.push(pr);
        s.onThreads?.();
        if (s.threadFails.has(pr)) throw new Error("gh failed");
        return (s.threads.get(pr) ?? []) as never;
      },
      permission: async (who) => {
        calls.permission.push(who);
        if (s.permissionFails) throw new Error("gh failed");
        return s.permission(who);
      },
      changeForFix: async (pr) => {
        calls.state.push(pr);
        const st = s.state.get(pr) ?? "OPEN";
        if (st instanceof Error) throw st;
        return { number: pr, state: st, headRefName: "b", headRefOid: head(pr), baseRefName: "main", fork: false, title: "t" };
      },
    },
    fold: (pr, outcomes, at) => {
      folds.push({ pr, outcomes, at });
      return s.foldResult;
    },
    log: (m) => logs.push(m),
  });
  return { s, clock, marks, progress, folds, logs, calls, run: () => checkReviewFeedback(deps()) };
}

describe("checkReviewFeedback", () => {
  it("folds a writer's thumbs up on an open pull request, and does not read it again before the interval", async () => {
    const t = setup();
    const r = await t.run();
    expect(r).toEqual({ sampled: [7], final: [] });
    expect(t.folds).toHaveLength(1);
    expect(t.folds[0]!.outcomes).toMatchObject([{ thread: "T7", kind: "style", outcome: "accepted" }]);
    expect(t.marks.get(7)).toMatchObject({ final: false });
    expect((await t.run()).sampled).toEqual([]);
    t.clock.now += FEEDBACK_INTERVAL_MS;
    expect((await t.run()).sampled).toEqual([7]);
  });
  it("counts nobody who has no write access", async () => {
    const t = setup();
    t.s.permission = () => Promise.resolve("read");
    await t.run();
    expect(t.folds[0]!.outcomes).toEqual([]);
  });
  it("reads a closed pull request once, completely, and marks it final", async () => {
    const t = setup({ open: [] });
    const r = await t.run();
    expect(r).toEqual({ sampled: [7], final: [7] });
    expect(t.marks.get(7)).toMatchObject({ final: true });
    t.clock.now += 30 * DAY;
    expect((await t.run()).sampled).toEqual([]);
    expect(t.calls.threads).toEqual([7]);
  });
  it("reads a closed pull request that was read as open lately", async () => {
    const t = setup();
    await t.run();
    t.s.heads.clear();
    t.clock.now += 1000;
    expect(await t.run()).toMatchObject({ sampled: [7], final: [7] });
  });
  it("clears the final mark of a pull request that is open again", async () => {
    const t = setup({ open: [] });
    await t.run();
    t.s.heads.add(7);
    expect((await t.run()).sampled).toEqual([7]);
    expect(t.marks.get(7)?.final).toBe(false);
  });
  it("reads a pull request that was reviewed long ago and one far down the history", async () => {
    const prs = Array.from({ length: 205 }, (_, i) => i + 1);
    const t = setup({ prs, open: [] });
    for (let i = 0; i < 70; i++) {
      t.clock.now += 1000;
      await t.run();
    }
    expect([...t.marks.values()].filter((m) => m.final)).toHaveLength(205);
    expect(t.marks.size).toBe(205);
  });
  it("asks changeForFix when the open list is not complete, and decides from its answer", async () => {
    const t = setup({ open: [], complete: false });
    t.s.state.set(7, "MERGED");
    expect(await t.run()).toMatchObject({ final: [7] });
    const u = setup({ open: [], complete: false });
    u.s.state.set(7, "OPEN");
    expect(await u.run()).toMatchObject({ sampled: [7], final: [] });
    expect(u.folds).toHaveLength(1);
    const v = setup({ open: [], complete: false });
    v.s.state.set(7, new Error("gh failed"));
    expect(await v.run()).toMatchObject({ final: [] });
    expect(v.folds).toHaveLength(0);
    expect(v.marks.get(7)?.at).toBe(0);
    expect(v.logs.join("\n")).not.toContain("gh failed");
  });
  it("reads nothing when gh has no login", async () => {
    const t = setup();
    t.s.login = "";
    expect(await t.run()).toEqual({ sampled: [], final: [], skipped: "no-login" });
    expect(t.calls.threads).toEqual([]);
    const u = setup();
    u.s.login = new Error("no gh");
    expect((await u.run()).sampled).toEqual([]);
  });
  it("skips a busy pull request", async () => {
    const t = setup();
    t.s.busy.add(7);
    expect((await t.run()).sampled).toEqual([]);
    expect(t.calls.threads).toEqual([]);
  });
  it("leaves a pull request due when the fold is pending", async () => {
    const t = setup();
    t.s.foldResult = "pending";
    await t.run();
    expect(t.marks.get(7)).toMatchObject({ at: 0, final: false });
    t.s.foldResult = "folded";
    t.clock.now += 1000;
    expect((await t.run()).sampled).toEqual([7]);
    expect(t.marks.get(7)!.at).toBeGreaterThan(0);
  });
  it("does not make a closed pull request final after a failed permission lookup, and folds it after a complete read", async () => {
    const t = setup({ open: [] });
    t.s.permissionFails = true;
    expect(await t.run()).toMatchObject({ final: [] });
    expect(t.folds).toHaveLength(0);
    expect(t.marks.get(7)).toMatchObject({ at: 0, final: false });
    t.s.permissionFails = false;
    t.clock.now += 1000;
    expect(await t.run()).toMatchObject({ final: [7] });
    expect(t.folds).toHaveLength(1);
    expect(t.folds[0]!.outcomes).toHaveLength(1);
  });
  it("does not let three failing pull requests keep a fourth, healthy one from being read", async () => {
    const t = setup({ prs: [1, 2, 3, 4] });
    for (const p of [1, 2, 3]) t.s.threadFails.add(p);
    for (let i = 0; i < 3; i++) {
      t.clock.now += 1000;
      await t.run();
    }
    expect(t.folds.map((f) => f.pr)).toContain(4);
    expect(t.logs.join("\n")).not.toContain("gh failed");
  });
  it("goes on with the next pull request after a failed read", async () => {
    const t = setup({ prs: [1, 2] });
    t.s.threadFails.add(1);
    const r = await t.run();
    expect(r.sampled.sort((a, b) => a - b)).toEqual([1, 2]);
    expect(t.folds.map((f) => f.pr)).toEqual([2]);
  });
  it("reads nothing when the watcher is stopped before the sweep", async () => {
    const t = setup();
    t.s.stopped = true;
    expect(await t.run()).toEqual({ sampled: [], final: [] });
    expect(t.calls.threads).toEqual([]);
  });
  it("drops a late answer: no fold and no mark when the watcher stops during a permission lookup", async () => {
    const t = setup({ open: [] });
    t.s.permission = () => {
      t.s.stopped = true;
      return Promise.resolve("write");
    };
    const r = await t.run();
    expect(r.final).toEqual([]);
    expect(t.folds).toHaveLength(0);
    expect(t.marks.get(7)).toMatchObject({ at: 0, final: false });
  });
  it("drops a late answer: no fold and no mark when the deadline passes during a thread read", async () => {
    const t = setup({ prs: [1, 2], open: [1, 2] });
    t.s.onThreads = () => {
      t.clock.now += FEEDBACK_DEADLINE_MS;
    };
    const r = await t.run();
    expect(r.sampled).toHaveLength(1); // the sweep returns: the second is not started
    expect(t.folds).toHaveLength(0);
    expect([...t.marks.values()].every((m) => m.at === 0 && !m.final)).toBe(true);
  });
  it("forgets the marks of pull requests that are no longer in the history", async () => {
    const t = setup();
    t.marks.set(99, { at: 1, tried: 1, final: true });
    await t.run();
    expect(t.marks.has(99)).toBe(false);
  });
  it("stamps a pull request only when it is attempted: one the deadline stopped keeps its place at the front", async () => {
    const t = setup({ prs: [1, 2] });
    t.s.onThreads = () => {
      t.clock.now += FEEDBACK_DEADLINE_MS;
    };
    await t.run();
    expect(t.marks.get(1)?.tried).toBe(20 * DAY);
    expect(t.marks.get(2)).toBeUndefined();
  });
  it("never marks complete a read whose thread list reached the store's cap", async () => {
    const t = setup({ open: [] });
    t.s.threads.set(7, Array.from({ length: MAX_REVIEW_THREADS }, (_, i) => thread(`T${i}`)));
    expect(await t.run()).toMatchObject({ final: [] });
    expect(t.folds).toHaveLength(0);
    expect(t.marks.get(7)).toMatchObject({ at: 0, final: false });
  });

  describe("with no login (a GitHub App)", () => {
    const app = (o: { open?: number[] } = {}) => {
      const t = setup(o);
      t.s.login = "";
      t.s.own = [11];
      t.s.threads.set(7, [thread("T7", { author: "app[bot]", mine: true })]);
      return t;
    };
    it("counts by the mine flag and the own review ids", async () => {
      const t = app();
      const r = await t.run();
      expect(r).toEqual({ sampled: [7], final: [] });
      expect(t.folds).toHaveLength(1);
      expect(t.folds[0]!.outcomes).toMatchObject([{ thread: "T7", kind: "style", outcome: "accepted" }]);
      expect(t.calls.own).toEqual([7]);
    });
    it("treats a login that cannot be read (an App token: `api user` fails) as no login, not as a failed read", async () => {
      const t = app();
      t.s.login = new Error("HTTP 403: Resource not accessible by integration");
      expect(await t.run()).toEqual({ sampled: [7], final: [] });
      expect(t.folds[0]!.outcomes).toMatchObject([{ thread: "T7", outcome: "accepted" }]);
      const u = app();
      u.s.login = new Error("no gh");
      u.s.own = undefined;
      expect(await u.run()).toEqual({ sampled: [], final: [], skipped: "no-login" });
    });
    it("counts nothing for a thread that is not marked mine, and does not look up or count who resolved a thread", async () => {
      const t = app();
      t.s.threads.set(7, [
        thread("T1", { author: ME }),
        thread("T2", { mine: false }),
        thread("T3", { mine: true, up: [], isResolved: true, resolvedBy: "alice" }),
      ]);
      await t.run();
      expect(t.folds[0]!.outcomes).toEqual([]);
      expect(t.calls.permission).not.toContain("alice");
    });
    it("reads nothing when the store cannot tell its own reviews", async () => {
      const t = app();
      t.s.own = undefined;
      expect(await t.run()).toEqual({ sampled: [], final: [], skipped: "no-login" });
      expect(t.calls.threads).toEqual([]);
    });
    for (const [name, own] of [["finds none", [] as number[]], ["fails", new Error("gh failed")]] as const) {
      it(`folds nothing and does not make a closed pull request final when the ownership read ${name}`, async () => {
        const t = app({ open: [] });
        t.s.own = own;
        expect(await t.run()).toMatchObject({ final: [] });
        expect(t.folds).toHaveLength(0);
        expect(t.marks.get(7)).toMatchObject({ at: 0, final: false });
        expect(t.logs.join("\n")).not.toContain("gh failed");
      });
    }
    it("starts no ownership request after the deadline passed during the review list", async () => {
      const t = app();
      t.s.onReviews = () => {
        t.clock.now += FEEDBACK_DEADLINE_MS;
      };
      await t.run();
      expect(t.calls.own).toEqual([]);
      expect(t.folds).toHaveLength(0);
    });
  });

  describe("a big pull request", () => {
    // 1001 threads, 51 people: the first 51 threads have a thumbs up of one person each
    const big = (open: number[]) => {
      const t = setup({ open });
      t.s.pageSize = 100;
      t.s.threads.set(7, Array.from({ length: 1001 }, (_, i) => thread(`T${i}`, { up: i < 51 ? [`p${i}`] : [] })));
      return t;
    };
    it("is read over several checks, one thread page and at most 50 people each, and folded once, when the last batch is read", async () => {
      const t = big([]);
      let checks = 0;
      let finalAt = 0;
      for (; checks < 40 && t.folds.length === 0; checks++) {
        t.clock.now += 1000;
        const before = t.calls.permission.length;
        const r = await t.run();
        expect(t.calls.permission.length - before).toBeLessThanOrEqual(50);
        expect(t.calls.pages.length).toBeLessThanOrEqual(checks + 1);
        if (r.final.length > 0) finalAt = checks + 1;
      }
      expect(t.folds).toHaveLength(1);
      expect(t.folds[0]!.outcomes).toHaveLength(51);
      expect(t.calls.pages).toHaveLength(11);
      expect(t.calls.permission).toHaveLength(51);
      expect(finalAt).toBe(checks);
      expect(checks).toBeGreaterThan(11);
      expect(t.marks.get(7)).toMatchObject({ final: true });
      expect(t.progress.has(7)).toBe(false);
    });
    it("folds nothing when the sweep is stopped in the middle, and goes on from where it was", async () => {
      const t = big([7]);
      for (let i = 0; i < 3; i++) {
        t.clock.now += 1000;
        await t.run();
      }
      expect(t.folds).toHaveLength(0);
      expect(t.progress.has(7)).toBe(true);
      t.s.stopped = true;
      await t.run();
      t.s.stopped = false;
      expect(t.folds).toHaveLength(0);
      const pagesBefore = t.calls.pages.length;
      for (let i = 0; i < 40 && t.folds.length === 0; i++) {
        t.clock.now += 1000;
        await t.run();
      }
      expect(t.folds).toHaveLength(1);
      expect(t.calls.pages.length - pagesBefore).toBeLessThan(11); // the pages already read are not read again
    });
    it("restarts a read begun while the pull request was open when it closes: a change to a page already counted is seen", async () => {
      const t = big([7]);
      // the first page is read and counted while the pull request is open; the read is not complete, so nothing is folded
      for (let i = 0; i < 2; i++) {
        t.clock.now += 1000;
        await t.run();
      }
      expect(t.progress.get(7)!.outcomes.map((o) => o.thread)).toContain("T0");
      expect(t.folds).toHaveLength(0);
      // T0 is rejected by a writer after that, and then the pull request closes
      t.s.threads.get(7)![0]!.down = ["p0"];
      t.s.heads.clear();
      const pagesBefore = t.calls.pages.length;
      for (let i = 0; i < 40 && t.folds.length === 0; i++) {
        t.clock.now += 1000;
        await t.run();
      }
      expect(t.folds).toHaveLength(1);
      expect(t.calls.pages.length - pagesBefore).toBe(11); // the whole list is read again after the closure
      expect(t.folds[0]!.outcomes).toContainEqual(expect.objectContaining({ thread: "T0", outcome: "rejected" }));
      expect(t.folds[0]!.outcomes).not.toContainEqual(expect.objectContaining({ thread: "T0", outcome: "accepted" }));
      expect(t.marks.get(7)).toMatchObject({ final: true });
    });
    it("gives each outcome the time its page was read, not the time of the check that folds it", async () => {
      const t = big([]);
      t.s.threads.get(7)![1000]!.up = ["p0"]; // the last page: an outcome of a person already looked up
      const readAt: Record<string, string> = {};
      for (let i = 0; i < 40 && t.folds.length === 0; i++) {
        t.clock.now += 1000;
        const before = t.calls.pages.length;
        await t.run();
        if (t.calls.pages.length > before) readAt[String(t.calls.pages.length)] = new Date(t.clock.now).toISOString();
      }
      const at = (thread: string) => t.folds[0]!.outcomes.find((o) => (o as { thread: string }).thread === thread) as { at: string };
      expect(at("T0").at).toBe(readAt["1"]);
      expect(at("T1000").at).toBe(readAt["11"]);
      expect(at("T0").at).not.toBe(at("T1000").at);
    });
    it("starts the read again when it is older than the interval", async () => {
      const t = big([7]);
      t.clock.now += 1000;
      await t.run();
      const first = t.progress.get(7)!.startedAt;
      t.clock.now += FEEDBACK_INTERVAL_MS + 1000;
      await t.run();
      expect(t.progress.get(7)!.startedAt).toBeGreaterThan(first);
      expect(t.calls.pages.filter((p) => p === undefined)).toHaveLength(2);
    });
  });
});

describe("recoverPostedKinds", () => {
  const H = head(7);
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "posted-kinds-"));
    writeFileSync(join(dir, "posted.json"), JSON.stringify({ head: H, url: "", found: true, counts: {} }));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // a GitHub App token: no login, so ownReviewIds and the thread's `mine` flag say what is the Foundry's
  const deps = (reviewThreads: () => Promise<unknown>, folds: string[], own: number[] | Error | "none" = [11], extra: Partial<PostedKindsDeps> = {}): PostedKindsDeps => ({
    watcherId: W,
    clock: () => 1000,
    history: [entry(7, "2026-12-01T00:00:00.000Z", { runId: "run-7" })],
    runDir: (id) => (id === "run-7" ? dir : undefined),
    busy: () => false,
    stopped: () => false,
    store: {
      stepLogin: async () => "",
      changeReviews: async () => [{ body: reviewMarker("r-0", H), commitId: H, login: ME, id: 11 }] as never,
      ...(own === "none"
        ? {}
        : {
            ownReviewIds: async () => {
              if (own instanceof Error) throw own;
              return own;
            },
          }),
      reviewThreads: (async () => reviewThreads()) as never,
    },
    tried: new Map(),
    scan: { at: 0 },
    fold: (id) => {
      folds.push(id);
      return "folded";
    },
    log: () => undefined,
    ...extra,
  });
  const receipt = () => JSON.parse(readFileSync(join(dir, "posted.json"), "utf8")) as Record<string, unknown>;

  it("keeps the receipt when the thread read fails, and writes the kinds at the next check that reads them", async () => {
    const folds: string[] = [];
    let failing = true;
    const threads = async () => {
      if (failing) throw new Error("gh failed");
      return [{ ...thread("N1", { reviewId: 11 }), mine: true }];
    };
    const before = readFileSync(join(dir, "posted.json"), "utf8");
    expect(await recoverPostedKinds(deps(threads, folds))).toBe(0);
    expect(readFileSync(join(dir, "posted.json"), "utf8")).toBe(before);
    expect(folds).toEqual([]);
    failing = false;
    expect(await recoverPostedKinds(deps(threads, folds))).toBe(1);
    expect(receipt()).toMatchObject({ head: H, found: true, kinds: { style: 1 } });
    expect(folds).toEqual(["run-7"]);
    // a receipt that has its kinds is not read again
    expect(await recoverPostedKinds(deps(threads, folds))).toBe(0);
  });
  it("writes nothing from a thread list that reached the store's cap", async () => {
    const folds: string[] = [];
    const threads = async () => Array.from({ length: MAX_REVIEW_THREADS }, (_, i) => ({ ...thread(`T${i}`, { reviewId: 11 }), mine: true }));
    expect(await recoverPostedKinds(deps(threads, folds))).toBe(0);
    expect(receipt().kinds).toBeUndefined();
    expect(folds).toEqual([]);
  });
  it("recovers the kinds when the login cannot be read (an App token), by the review ids GitHub marks as ours", async () => {
    const folds: string[] = [];
    const base = deps(async () => [{ ...thread("N1", { reviewId: 11 }), mine: true }], folds);
    const d: PostedKindsDeps = { ...base, store: { ...base.store, stepLogin: async () => { throw new Error("HTTP 403"); } } };
    expect(await recoverPostedKinds(d)).toBe(1);
    expect(receipt().kinds).toEqual({ style: 1 });
  });
  it("writes the kinds of the reviews GitHub marks as ours, and forgets the attempt", async () => {
    const folds: string[] = [];
    const tried = new Map<string, number>();
    const threads = async () => [{ ...thread("N1", { reviewId: 11 }), mine: true }, { ...thread("N2", { reviewId: 99 }), mine: true }, thread("N3", { reviewId: 11 })];
    expect(await recoverPostedKinds(deps(threads, folds, [11], { tried }))).toBe(1);
    expect(receipt().kinds).toEqual({ style: 1 });
    expect(tried.has("run-7")).toBe(false);
  });
  for (const [name, own] of [["the store cannot tell its own reviews", "none"], ["it finds none of them", []], ["the lookup fails", new Error("gh failed")]] as const) {
    it(`writes no kinds and no fold when no login is known and ${name}: the receipt stays as it was`, async () => {
      const folds: string[] = [];
      const before = readFileSync(join(dir, "posted.json"), "utf8");
      const logs: string[] = [];
      const threads = async () => [{ ...thread("N1", { reviewId: 11 }), mine: true }];
      expect(await recoverPostedKinds(deps(threads, folds, own, { log: (m) => logs.push(m) }))).toBe(0);
      expect(readFileSync(join(dir, "posted.json"), "utf8")).toBe(before);
      expect(folds).toEqual([]);
      expect(logs.join("\n")).not.toContain("gh failed");
    });
  }
  it("keeps the tried stamp of a receipt the deadline stopped before it was attempted", async () => {
    const clock = { now: 1000 };
    const tried = new Map<string, number>();
    const t = receipts([1, 2], clock, tried, () => {
      clock.now += FEEDBACK_DEADLINE_MS;
      return [];
    });
    try {
      expect(await recoverPostedKinds(t.deps())).toBe(0);
      expect(tried.get("run-1")).toBe(1000);
      expect(tried.has("run-2")).toBe(false);
    } finally {
      t.cleanup();
    }
  });
  it("tries the receipt tried longest ago first: three that always fail do not keep a fourth from being read", async () => {
    const clock = { now: 1000 };
    const tried = new Map<string, number>();
    const t = receipts([1, 2, 3, 4], clock, tried, (pr) => {
      if (pr !== 4) throw new Error("gh failed");
      return [{ ...thread("N4", { reviewId: 11 }), mine: true }];
    });
    try {
      const scan = { at: 0 };
      expect(await recoverPostedKinds(t.deps(scan))).toBe(0);
      clock.now += 1000;
      expect(await recoverPostedKinds(t.deps(scan))).toBe(1);
      expect(t.kindsOf(4)).toEqual({ style: 1 });
      expect(t.kindsOf(1)).toBeUndefined();
    } finally {
      t.cleanup();
    }
  });
  it("scans a window of 200 history entries a check, and wraps around to reach a receipt beyond it", async () => {
    const clock = { now: 1000 };
    const t = receipts([230], clock, new Map(), () => [{ ...thread("N1", { reviewId: 11 }), mine: true }], 250);
    try {
      const scan = { at: 0 };
      expect(await recoverPostedKinds(t.deps(scan))).toBe(0);
      expect(scan.at).toBe(200);
      expect(await recoverPostedKinds(t.deps(scan))).toBe(1);
      expect(scan.at).toBe(150);
      expect(t.kindsOf(230)).toEqual({ style: 1 });
    } finally {
      t.cleanup();
    }
  });
});

/** Run folders for pull requests `prs` (run-N, head N, its receipt without kinds), inside a history of `total` entries (the others have no folder). */
function receipts(prs: number[], clock: { now: number }, tried: Map<string, number>, threads: (pr: number) => unknown, total = prs.length) {
  const root = mkdtempSync(join(tmpdir(), "posted-many-"));
  const dirs = new Map<string, string>();
  const history: ReviewHistoryEntry[] = [];
  // the receipts sit at the place in the history that their number says (pr 230 is entry 230) when the history is longer than the list
  const ordered: (number | undefined)[] = Array.from({ length: total }, () => undefined);
  for (const pr of prs) ordered[total > prs.length ? pr : prs.indexOf(pr)] = pr;
  ordered.forEach((pr, i) => {
    const n = pr ?? 5000 + i;
    history.push(entry(n, "2026-12-01T00:00:00.000Z", { runId: `run-${n}` }));
    if (pr === undefined) return;
    const d = join(root, `run-${pr}`);
    mkdirSync(d);
    writeFileSync(join(d, "posted.json"), JSON.stringify({ head: head(pr), url: "", found: true, counts: {} }));
    dirs.set(`run-${pr}`, d);
  });
  return {
    deps: (scan: { at: number } = { at: 0 }): PostedKindsDeps => ({
      watcherId: W,
      clock: () => clock.now,
      history,
      runDir: (id) => dirs.get(id),
      busy: () => false,
      stopped: () => false,
      store: {
        stepLogin: async () => "",
        changeReviews: async (pr: number) => [{ body: reviewMarker("r-0", head(pr)), commitId: head(pr), login: ME, id: 11 }] as never,
        ownReviewIds: async () => [11],
        reviewThreads: (async (pr: number) => threads(pr)) as never,
      },
      tried,
      scan,
      fold: () => "folded",
      log: () => undefined,
    }),
    kindsOf: (pr: number) => (JSON.parse(readFileSync(join(dirs.get(`run-${pr}`)!, "posted.json"), "utf8")) as { kinds?: unknown }).kinds,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
