import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyBacklog, FIX_MAX_SCANS, FixBacklogFile } from "../src/queue/pr-fix-backlog.js";
import { GaveUp, scanThread, type ThreadDeps } from "../src/queue/pr-fix-thread.js";
import { fixSource } from "../src/review/pr-fix.js";
import { checkFixCommands, FIX_PENDING_LOOKUPS_PER_CHECK } from "../src/queue/pr-fix-watch.js";
import { fixMarker } from "../src/review/pr-fix.js";
import { GitHubStore } from "../src/stories/github-store.js";
import { fakeGithub } from "./helpers/fake-github.js";
import { cmd, ME, pr, raw, root, rig } from "./helpers/pr-fix-rig.js";

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "fix-sweep-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  vi.useRealTimers();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const displaced = { window: { entries: [] as unknown[], more: true } };
const onPr = (n: number, o: Record<string, unknown>) => raw({ pull_request_url: `https://api.github.com/repos/acme/app/pulls/${n}`, ...o });
const never = () => new Promise<never>(() => undefined);
const chat = (id: number, o: Record<string, unknown> = {}) => raw({ id, in_reply_to_id: 100, body: "chat", user: { login: "carol", type: "User" }, ...o });
/** A thread of 20 comments (the root, the command, 18 chats), one to a page. */
const longThread = (extra: Record<number, Record<string, unknown>> = {}) => [root, cmd(), ...Array.from({ length: 18 }, (_, i) => chat(900 + i, extra[900 + i] ?? {}))];

describe("a waiting command that is not in the window", () => {
  it("is looked up by its id: its pull request is not read, and it is queued", async () => {
    const backlog = emptyBacklog();
    backlog.pending.set(200, 7);
    backlog.cursor = 10;
    const r = rig([root, cmd()], { ...displaced, backlog });
    await checkFixCommands(r.d);
    expect(r.queued).toEqual(["run-200"]);
    expect(r.calls.reviewComment).toBeGreaterThanOrEqual(1);
    expect(r.calls.changeReviewComments).toBeUndefined();
  });
  it("is dropped when its comment is gone: an empty answer or a not-found error", async () => {
    for (const lookup of [async () => undefined, async () => { throw new Error("gh: HTTP 404: Not Found"); }]) {
      const backlog = emptyBacklog();
      backlog.pending.set(200, 7);
      backlog.cursor = 10;
      const r = rig([root], { ...displaced, backlog, lookup });
      await checkFixCommands(r.d);
      expect(r.backlog.pending.has(200)).toBe(false);
    }
  });
  it("is kept and moved to the back when the lookup fails otherwise, with one line of activity", async () => {
    const backlog = emptyBacklog();
    backlog.pending.set(200, 7).set(300, 7);
    backlog.cursor = 10;
    const r = rig([root], { ...displaced, backlog, lookup: async () => { throw new Error("down"); } });
    await checkFixCommands(r.d);
    await checkFixCommands(r.d);
    expect([...r.backlog.pending.keys()]).toEqual([200, 300]);
    expect(r.acts.filter((a) => a.includes("could not be looked up"))).toHaveLength(2);
  });
  it("is looked up at most FIX_PENDING_LOOKUPS_PER_CHECK times at a check, the rest first at the next", async () => {
    const backlog = emptyBacklog();
    backlog.cursor = 10;
    for (let id = 1; id <= 15; id++) backlog.pending.set(id, 7);
    const asked: number[] = [];
    const r = rig([root], { ...displaced, backlog, lookup: async (id) => { asked.push(id); throw new Error("down"); } });
    await checkFixCommands(r.d);
    expect(asked).toHaveLength(FIX_PENDING_LOOKUPS_PER_CHECK);
    asked.length = 0;
    await checkFixCommands(r.d);
    expect(asked.slice(0, 5)).toEqual([11, 12, 13, 14, 15]);
  });
});

describe("the time of a check", () => {
  it("keeps time for deciding: a lookup that never answers does not stop a ready command in the window", async () => {
    vi.useFakeTimers();
    const backlog = emptyBacklog();
    backlog.cursor = 10;
    for (const id of [301, 302, 303]) backlog.pending.set(id, 7);
    const asked: number[] = [];
    const r = rig([root, cmd()], { window: { entries: [root, cmd()], more: true }, backlog, deadlineMs: 100, lookup: (id) => { asked.push(id); return never(); } });
    const done = checkFixCommands(r.d);
    await vi.advanceTimersByTimeAsync(200);
    await done;
    expect(r.queued).toEqual(["run-200"]);
    expect(asked).toEqual([301]);
    expect([...r.backlog.pending.keys()].at(-1)).toBe(301); // moved to the back before its lookup
    expect(r.saves).toBe(1);
  });
  it("saves the place of a sweep read that runs out of time, and the next check goes on from it", async () => {
    vi.useFakeTimers();
    const r = rig([root, cmd(), cmd({ id: 201 }), cmd({ id: 202 })], { ...displaced, pageSize: 1, deadlineMs: 100 });
    const inner = r.d.store.changeReviewComments;
    const froms: number[] = [];
    let n = 0;
    r.d.store.changeReviewComments = (p, pages, t, from) => {
      froms.push(from ?? 1);
      return ++n === 2 ? never() : inner(p, pages, t, from);
    };
    const done = checkFixCommands(r.d);
    await vi.advanceTimersByTimeAsync(200);
    await done;
    expect(r.backlog.pagePr).toBe(7);
    expect(r.backlog.page).toBe(2);
    froms.length = 0;
    await checkFixCommands(r.d);
    expect(froms[0]).toBe(2);
  });
  it("does not move since when the partly read pull request is gone from the list and no pull request is left", async () => {
    const backlog = emptyBacklog();
    backlog.since = "2026-12-10T00:00:00.000Z";
    backlog.pagePr = 7;
    backlog.page = 3;
    backlog.cursor = 8; // past every open pull request: the pass ends here
    const r = rig([root], { ...displaced, backlog, prs: [pr({ number: 5 })] });
    await checkFixCommands(r.d);
    expect(r.backlog.since).toBe("2026-12-10T00:00:00.000Z");
  });
});

describe("saved thread reads that nothing waits for", () => {
  it("drops the saved reads of pull requests with no waiting command, so a new long thread gets a place", async () => {
    const r = rig([root, cmd()], { prs: [pr({ fork: true })], pageSize: 1, prComments: () => longThread() });
    for (let n = 101; n <= 120; n++) r.backlog.scans.set(n, { page: 2, commands: [], runs: [] });
    await checkFixCommands(r.d);
    expect(r.backlog.scans.get(7)?.page).toBe(13);
    expect([...r.backlog.scans.keys()]).toEqual([7]);
    const f = new FixBacklogFile(join(tmp(), "w.json"));
    f.save(r.backlog);
    expect([...f.load().scans.keys()]).toEqual([7]);
  });
  it("gives the next failure report its turn when a read is cut off by the deadline", async () => {
    vi.useFakeTimers();
    const failed = (run: string, n: number, cmdId: number) => ({ runId: run, source: fixSource("w1", n, cmdId), startedAt: "", status: "failed" as const });
    const r = rig([], { prs: [], window: { entries: [], more: false }, deadlineMs: 100 });
    r.history.push(failed("run-A", 7, 700), failed("run-B", 8, 800));
    r.d.store.changeReviewComments = async (n) => (n === 7 ? never() : { entries: [], more: false });
    const first = checkFixCommands(r.d);
    await vi.advanceTimersByTimeAsync(200);
    await first;
    expect(r.d.reported.has("run-B")).toBe(false);
    const second = checkFixCommands(r.d);
    await vi.advanceTimersByTimeAsync(200);
    await second;
    expect(r.d.reported.has("run-B")).toBe(true);
    expect(r.d.reported.has("run-A")).toBe(false);
  });
});

describe("a thread that is longer than one check reads", () => {
  const fork = (extra?: Record<number, Record<string, unknown>>) => rig([root, cmd()], { prs: [pr({ fork: true })], pageSize: 1, prComments: () => longThread(extra) });
  const refusals = (r: { replies: string[] }) => r.replies.filter((t) => t.includes("command=200 refused"));

  it("posts a refusal once, by a later check, and keeps the place of the read between the checks", async () => {
    const r = fork();
    await checkFixCommands(r.d);
    expect(r.replies).toEqual([]);
    expect(r.backlog.scans.get(7)?.page).toBe(13);
    await checkFixCommands(r.d);
    expect(refusals(r)).toHaveLength(1);
    expect(r.backlog.scans.has(7)).toBe(false);
    await checkFixCommands(r.d);
    expect(refusals(r)).toHaveLength(1);
  });
  it("reads again the last page it read when it goes on", async () => {
    const r = fork();
    await checkFixCommands(r.d);
    const froms: number[] = [];
    const inner = r.d.store.changeReviewComments;
    r.d.store.changeReviewComments = (p, pages, t, from) => {
      froms.push(from ?? 1);
      return inner(p, pages, t, from);
    };
    await checkFixCommands(r.d);
    expect(froms.filter((f) => f >= 12)[0]).toBe(12);
  });
  it("posts no refusal when a marker of it is on a late page", async () => {
    const r = fork({ 917: { body: fixMarker(200, "refused"), user: { login: ME, type: "User" } } });
    await checkFixCommands(r.d);
    await checkFixCommands(r.d);
    expect(r.replies).toEqual([]);
    expect(r.backlog.pending.has(200)).toBe(false);
  });
  it("posts a failure reply once, after the read finishes over several checks", async () => {
    const failed = { runId: "run-200", source: "watcher w1 pr-fix #7 command 200", startedAt: "", status: "failed" as const };
    const r = rig([root, cmd()], { ...displaced, pageSize: 1, prComments: () => longThread() });
    r.history.push(failed);
    r.backlog.cursor = 10;
    await checkFixCommands(r.d);
    expect(r.replies).toEqual([]);
    expect(r.d.reported.has("run-200")).toBe(false);
    await checkFixCommands(r.d);
    await checkFixCommands(r.d);
    expect(r.replies.filter((t) => t.includes("command=200 failed run=run-200"))).toHaveLength(1);
    expect(r.d.reported.has("run-200")).toBe(true);
  });
  it("posts no failure reply when the failed marker is on a late page", async () => {
    const failed = { runId: "run-200", source: "watcher w1 pr-fix #7 command 200", startedAt: "", status: "failed" as const };
    const marker = { 917: { body: fixMarker(200, "failed", "run-200"), user: { login: ME, type: "User" } } };
    const r = rig([root, cmd()], { ...displaced, pageSize: 1, prComments: () => longThread(marker) });
    r.history.push(failed);
    r.backlog.cursor = 10;
    await checkFixCommands(r.d);
    await checkFixCommands(r.d);
    expect(r.replies).toEqual([]);
    expect(r.d.reported.has("run-200")).toBe(true);
  });
  it("looks a command that is not in the facts up by its id for the failure reply, and gives up on a gone one", async () => {
    const failed = { runId: "run-200", source: "watcher w1 pr-fix #7 command 200", startedAt: "", status: "failed" as const };
    const ok = rig([root, cmd()], { ...displaced, prComments: () => [root] });
    ok.history.push(failed);
    ok.backlog.cursor = 10;
    await checkFixCommands(ok.d);
    expect(ok.replies.filter((t) => t.includes("command=200 failed"))).toHaveLength(1);
    const gone = rig([root, cmd()], { ...displaced, prComments: () => [root], lookup: async () => { throw new Error("HTTP 404"); } });
    gone.history.push(failed);
    gone.backlog.cursor = 10;
    await checkFixCommands(gone.d);
    expect(gone.replies).toEqual([]);
    expect(gone.acts.filter((a) => a.includes("is gone"))).toHaveLength(1);
  });
});

describe("scanThread", () => {
  const thread = (n: number, from = 0) => Array.from({ length: n }, (_, i) => chat(1000 + from + i));
  const deps = (all: unknown[], asked: number[], backlog = emptyBacklog()): ThreadDeps => ({
    backlog, login: ME, call: (f) => f(), add: () => [], failed: () => undefined,
    read: async (_pr, page, pages) => {
      asked.push(page);
      return { entries: all.slice(page - 1, page - 1 + pages), more: all.length > page - 1 + pages };
    },
  });

  it("starts over when comments were deleted and the last comment read has moved out of the page read again", async () => {
    const asked: number[] = [];
    const t = deps(thread(18, 2), asked); // two comments before the saved place were deleted
    t.backlog.scans.set(7, { page: 13, last: 1011, commands: [200], runs: ["run-9"] });
    const r = await scanThread(7, t);
    expect(asked.slice(0, 3)).toEqual([12, 1, 2]);
    expect(r?.commands.has(200)).toBe(false);
  });
  it("goes on from the saved place when the last comment read is still there, and finishes", async () => {
    const asked: number[] = [];
    const t = deps(thread(14), asked);
    t.backlog.scans.set(7, { page: 13, last: 1011, commands: [200], runs: [] });
    const r = await scanThread(7, t);
    expect(asked).toEqual([12, 14]); // the page before the saved one and the saved one in one call, then the rest
    expect(r).toMatchObject({ complete: true });
    expect(r?.commands.has(200)).toBe(true);
    expect(t.backlog.scans.has(7)).toBe(false);
  });
  it("moves on by at least one page at every visit, when a check has time for one call only", async () => {
    const all = thread(10);
    const backlog = emptyBacklog();
    const pages: number[] = [];
    for (let visit = 0; visit < 3; visit++) {
      let calls = 0;
      const t = deps(all, pages, backlog);
      t.call = async (f) => {
        if (calls++ >= 1) throw new GaveUp("out of time"); // the second call of the visit is cut off
        return f();
      };
      await expect(scanThread(7, t)).rejects.toBeInstanceOf(GaveUp);
    }
    expect(backlog.scans.get(7)?.page).toBe(4);
    expect(pages).toEqual([1, 1, 2]);
  });
  it("admits no new thread while FIX_MAX_SCANS reads are saved, and the saved ones finish", async () => {
    const asked: number[] = [];
    const t = deps(thread(40), asked);
    for (let i = 1; i <= FIX_MAX_SCANS; i++) t.backlog.scans.set(100 + i, { page: 2, commands: [], runs: [] });
    const r = await scanThread(7, t);
    expect(r?.complete).toBe(false);
    expect(t.backlog.scans.has(7)).toBe(false);
    expect(t.backlog.scans.size).toBe(FIX_MAX_SCANS);
    t.backlog.scans.delete(101); // one finished: the thread is admitted
    await scanThread(7, t);
    expect(t.backlog.scans.has(7)).toBe(true);
  });
});

describe("the sweep past the cut-off list", () => {
  const rest = (n: number, repo = "acme/app") => ({ number: n, head: { ref: "feature/y", sha: "b".repeat(40), repo: { full_name: repo } }, user: { login: "alice", type: "User" }, labels: [] });
  const found = (n: number) => [onPr(n, { id: n * 10, user: { login: ME, type: "User" }, body: "finding" }), onPr(n, { id: n * 10 + 1, in_reply_to_id: n * 10, body: "/fix" })];

  it("queues a command on a pull request found only in the listing, with no lookup of the pull request", async () => {
    const backlog = emptyBacklog();
    backlog.since = "2026-12-10T00:00:00.000Z";
    const r = rig(found(50), { ...displaced, backlog, openPrsComplete: false, listing: (page) => (page === 11 ? { entries: [rest(50)], more: false } : { entries: [], more: false }) });
    const since = "2026-12-10T00:00:00.000Z";
    await checkFixCommands(r.d);
    expect(r.queued).toEqual(["run-501"]);
    expect(r.calls.changeForFix).toBeUndefined();
    expect(r.listed[0]).toBe(11);
    expect(r.backlog.listPage).toBeUndefined();
    expect(r.backlog.cursor).toBe(0);
    expect(r.backlog.since).toBe(since);
  });
  it("keeps the page of the listing while its pull requests are not swept, over a save and a load", async () => {
    const file = new FixBacklogFile(join(tmp(), "w.json"));
    const listing = (page: number) => ({ entries: page === 11 ? [50, 51, 52, 53].map((n) => rest(n)) : [], more: false });
    const a = rig([], { ...displaced, prs: [], openPrsComplete: false, listing });
    await checkFixCommands(a.d);
    expect(a.backlog.listPage).toBe(11);
    expect(a.backlog.cursor).toBe(52);
    file.save(a.backlog);
    const b = rig([], { ...displaced, prs: [], openPrsComplete: false, listing, backlog: file.load() });
    await checkFixCommands(b.d);
    expect(b.listed).toEqual([11]);
    expect(b.calls.changeReviewComments).toBe(2); // 52 and 53
    expect(b.backlog.listPage).toBeUndefined();
    expect(b.backlog.cursor).toBe(0);
  });
  it("reads at most FIX_LIST_PAGES_PER_CHECK pages and saves the next one", async () => {
    const backlog = emptyBacklog();
    backlog.cursor = 100;
    const r = rig([], { ...displaced, backlog, openPrsComplete: false, listing: () => ({ entries: [rest(60)], more: true }) });
    await checkFixCommands(r.d);
    expect(r.listed).toEqual([11, 12]);
    expect(r.backlog.listPage).toBe(13);
  });
  it("ends the pass with a gap and one line of activity when the listing fails", async () => {
    const r = rig([], { ...displaced, openPrsComplete: false, listing: () => { throw new Error("down"); } });
    await checkFixCommands(r.d);
    expect(r.backlog.sweepGap).toBe(true);
    expect(r.backlog.cursor).toBe(0);
    expect(r.backlog.listPage).toBeUndefined();
    expect(r.acts.filter((a) => a.includes("could not be listed"))).toHaveLength(1);
  });
});

describe("the backlog file", () => {
  it("keeps the listing page and the scans over a save and a load", () => {
    const f = new FixBacklogFile(join(tmp(), "w.json"));
    const b = emptyBacklog();
    b.pending.set(1, 7);
    b.listPage = 12;
    b.scans.set(7, { page: 5, last: 99, commands: [200], runs: ["run-1"] });
    f.save(b);
    const back = f.load();
    expect(back.listPage).toBe(12);
    expect(back.scans.get(7)).toEqual({ page: 5, last: 99, commands: [200], runs: ["run-1"] });
  });
  it("keeps the waiting commands when the scans are broken, and loads a file with a key it does not know", () => {
    const dir = tmp();
    const base = { version: 1, pending: [[9, 7]], cursor: 3 };
    writeFileSync(join(dir, "a.json"), JSON.stringify({ ...base, scans: "x" }));
    writeFileSync(join(dir, "b.json"), JSON.stringify({ ...base, scans: [[7, { page: 2, commands: [1], runs: ["has space"] }]] }));
    writeFileSync(join(dir, "c.json"), JSON.stringify({ ...base, future: 1 }));
    for (const name of ["a.json", "b.json", "c.json"]) {
      const f = new FixBacklogFile(join(dir, name));
      const b = f.load();
      expect([...b.pending], name).toEqual([[9, 7]]);
      expect(f.problem, name).toBeUndefined();
      expect(b.scans.size, name).toBe(0);
    }
  });
  it("is read by an older reader (a plain object schema) and an older file is read by this one", () => {
    const dir = tmp();
    const f = new FixBacklogFile(join(dir, "w.json"));
    const b = emptyBacklog();
    b.pending.set(1, 7);
    b.listPage = 12;
    b.scans.set(7, { page: 5, commands: [200], runs: [] });
    f.save(b);
    const written = JSON.parse(readFileSync(join(dir, "w.json"), "utf8")) as Record<string, unknown>;
    // what version 1 knew before this change: a reader that ignores keys it does not know still gets all of them
    expect(written.version).toBe(1);
    expect(written.pending).toEqual([[1, 7]]);
    expect(typeof written.cursor).toBe("number");
    writeFileSync(join(dir, "old.json"), JSON.stringify({ version: 1, pending: [[1, 7]], cursor: 2, page: 3 }));
    const old = new FixBacklogFile(join(dir, "old.json"));
    expect(old.load()).toMatchObject({ cursor: 2, page: 3, scans: new Map() });
  });
  it("does not write a scan with more markers than the caps allow, and writes the rest", () => {
    const f = new FixBacklogFile(join(tmp(), "w.json"));
    const b = emptyBacklog();
    b.pending.set(1, 7);
    b.scans.set(7, { page: 5, commands: Array.from({ length: 10_001 }, (_, i) => i + 1), runs: [] });
    b.scans.set(8, { page: 2, commands: [5], runs: [] });
    f.save(b);
    const back = f.load();
    expect([...back.scans.keys()]).toEqual([8]);
    expect(back.pending.size).toBe(1);
  });
});

describe("GitHubStore.openChangesForReview from a page", () => {
  it("reads the pages from the one asked for", async () => {
    const gh = fakeGithub();
    try {
      process.env.FAKE_GH_PULLS = JSON.stringify({ "acme/app": Array.from({ length: 150 }, (_, i) => rest(i + 1)) });
      const store = new GitHubStore("acme/app");
      const second = await store.openChangesForReview(1, 10_000, 2);
      expect(second.more).toBe(false);
      expect((second.entries as Array<{ number: number }>).map((e) => e.number)).toEqual(Array.from({ length: 50 }, (_, i) => 101 + i));
      const first = await store.openChangesForReview(1, 10_000);
      expect(first.entries).toHaveLength(100);
      expect(first.more).toBe(true);
      await expect(store.openChangesForReview(1, 10_000, 0)).rejects.toThrow("not a page number");
    } finally {
      delete process.env.FAKE_GH_PULLS;
      gh.restore();
    }
  });
  function rest(n: number) {
    return { number: n, head: { ref: "f", sha: "b".repeat(40), repo: { full_name: "acme/app" } }, user: { login: "alice", type: "User" }, labels: [] };
  }
});
