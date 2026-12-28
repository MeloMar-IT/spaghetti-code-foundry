import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyBacklog, FIX_MAX_SCANS } from "../src/queue/pr-fix-backlog.js";
import { scanThread, threadPageMs, type ThreadDeps } from "../src/queue/pr-fix-thread.js";
import { checkFixCommands } from "../src/queue/pr-fix-watch.js";
import { cmd, ME, NOW, pr, raw, root, rig } from "./helpers/pr-fix-rig.js";

afterEach(() => {
  vi.useRealTimers();
});

const displaced = { window: { entries: [] as unknown[], more: true } };
const chat = (id: number, o: Record<string, unknown> = {}) => raw({ id, in_reply_to_id: 100, body: "chat", user: { login: "carol", type: "User" }, ...o });
/** A thread of 20 comments (the root, the command, 18 chats), one to a page. */
const longThread = () => [root, cmd(), ...Array.from({ length: 18 }, (_, i) => chat(900 + i))];
const failedRun = { runId: "run-200", source: "watcher w1 pr-fix #7 command 200", startedAt: "", status: "failed" as const };

describe("threadPageMs", () => {
  it("is the call timeout, or a quarter of a short deadline", () => {
    expect(threadPageMs(60_000)).toBe(15_000);
    expect(threadPageMs(100)).toBe(25);
  });
});

describe("scanThread and the time left", () => {
  const thread = (n: number) => Array.from({ length: n }, (_, i) => chat(1000 + i));
  const deps = (all: unknown[], asked: number[], extra: Partial<ThreadDeps>): ThreadDeps => ({
    backlog: emptyBacklog(), login: ME, call: (f) => f(), add: () => [], failed: () => undefined, pageMs: 15_000,
    read: async (_pr, page, pages) => {
      asked.push(page);
      return { entries: all.slice(page - 1, page - 1 + pages), more: all.length > page - 1 + pages };
    },
    ...extra,
  });
  const saved = { page: 13, last: 1011, commands: [200], runs: ["run-9"] };

  it("does not start a resumed read when the time left fits one page request only, and keeps the place", async () => {
    const asked: number[] = [];
    const t = deps(thread(14), asked, { timeLeft: () => 20_000 });
    t.backlog.scans.set(7, { ...saved });
    const r = await scanThread(7, t);
    expect(asked).toEqual([]);
    expect(r?.complete).toBe(false);
    expect(r?.commands.has(200)).toBe(true);
    expect(t.backlog.scans.get(7)).toEqual(saved);
  });
  it("goes on with the verify page and a new page when both fit", async () => {
    const asked: number[] = [];
    const t = deps(thread(14), asked, { timeLeft: () => 30_000 });
    t.backlog.scans.set(7, { ...saved });
    const r = await scanThread(7, t);
    expect(asked).toEqual([12, 14]);
    expect(r?.complete).toBe(true);
  });
  it("reads the first page of a fresh thread and stops before a call that no longer fits", async () => {
    const asked: number[] = [];
    const left = [20_000, 10_000];
    const t = deps(thread(5), asked, { timeLeft: () => left.shift() ?? 0 });
    const r = await scanThread(7, t);
    expect(asked).toEqual([1]);
    expect(t.backlog.scans.get(7)?.page).toBe(2);
    expect(r?.complete).toBe(false);
  });
  it("reads as before without timeLeft", async () => {
    const asked: number[] = [];
    const { timeLeft: _unused, ...t } = deps(thread(3), asked, {});
    const r = await scanThread(7, t);
    expect(r?.complete).toBe(true);
    expect(asked).toEqual([1, 2, 3]);
  });
});

describe("the /fix check and thread reads", () => {
  it("a failure report whose resumed read has too little time left makes no read call; the next check moves it on", async () => {
    vi.useFakeTimers();
    const r = rig([root, cmd()], { prs: [], window: { entries: [], more: false }, pageSize: 1, prComments: () => longThread(), deadlineMs: 100 });
    r.history.push(failedRun);
    const saved = { page: 13, last: 909, commands: [] as number[], runs: [] as string[] };
    r.backlog.scans.set(7, { ...saved });
    const froms: number[] = [];
    const inner = r.d.store.changeReviewComments;
    r.d.store.changeReviewComments = (p, pages, t, from) => {
      froms.push(from ?? 1);
      return inner(p, pages, t, from);
    };
    const login = r.d.store.stepLogin;
    r.d.store.stepLogin = () => new Promise<string>((resolve) => setTimeout(() => resolve(ME), 55)); // 45 ms are left, 50 are needed
    const first = checkFixCommands(r.d);
    await vi.advanceTimersByTimeAsync(200);
    await first;
    expect(froms).toEqual([]);
    expect(r.backlog.scans.get(7)).toEqual(saved);
    expect(r.acts.some((a) => a.includes("is not reported yet"))).toBe(true);
    r.d.store.stepLogin = login;
    const second = checkFixCommands(r.d);
    await vi.advanceTimersByTimeAsync(200);
    await second;
    expect(froms[0]).toBe(12);
    expect(r.backlog.scans.get(7)?.page ?? 99).toBeGreaterThan(13);
  });

  it("a failure report of a long thread gets a place when FIX_MAX_SCANS saved reads belong to nothing", async () => {
    const r = rig([root, cmd()], { ...displaced, pageSize: 1, prComments: () => longThread() });
    r.history.push(failedRun);
    r.backlog.cursor = 10;
    for (let n = 101; n <= 100 + FIX_MAX_SCANS; n++) r.backlog.scans.set(n, { page: 2, commands: [], runs: [] });
    await checkFixCommands(r.d);
    expect([...r.backlog.scans.keys()]).toEqual([7]);
    expect(r.backlog.scans.get(7)?.page).toBe(13);
  });

  it("drops the saved read of a waiting command whose comment is gone, at the same check", async () => {
    const r = rig([root], { ...displaced, lookup: async () => { throw new Error("gh: HTTP 404: Not Found"); } });
    r.backlog.pending.set(200, 7);
    r.backlog.scans.set(7, { page: 5, commands: [], runs: [] });
    r.backlog.cursor = 10;
    await checkFixCommands(r.d);
    expect(r.backlog.pending.has(200)).toBe(false);
    expect(r.backlog.scans.has(7)).toBe(false);
  });

  it("keeps advancing a saved read under repeated busy checks: a check that skipped it reads the reports first", async () => {
    vi.useFakeTimers();
    const r = rig([root, cmd()], { window: { entries: [], more: false }, pageSize: 1, prComments: () => longThread(), deadlineMs: 100 });
    // the discovery of each check takes 60 ms of the 100 ms deadline: a resumed read (two pages, 50 ms) fits only when it goes first
    r.d.store.recentReviewComments = () => new Promise((resolve) => setTimeout(() => resolve({ entries: [], more: false }), 60));
    r.history.push(failedRun);
    r.backlog.scans.set(7, { page: 13, last: 909, commands: [], runs: [] });
    const first = checkFixCommands(r.d);
    await vi.advanceTimersByTimeAsync(200);
    await first;
    expect(r.backlog.scans.get(7)?.page).toBe(13); // 40 ms left after the discovery: the read was skipped, its place kept
    expect(r.d.reported.has("run-200")).toBe(false);
    const second = checkFixCommands(r.d);
    await vi.advanceTimersByTimeAsync(200);
    await second;
    // the next check read the reports first, with its full time: the read went on to the end of the thread and the failure was reported
    expect(r.d.reported.has("run-200")).toBe(true);
    expect(r.backlog.scans.has(7)).toBe(false);
  });

  it("does not lose a command that a failure report's thread read finds before the listing does", async () => {
    vi.useFakeTimers();
    const later = cmd({ id: 201 });
    // the saved place is page 13: the resumed read reaches the command only when it comes after that place
    const thread = [root, cmd(), ...Array.from({ length: 18 }, (_, i) => chat(900 + i)), later];
    const r = rig(thread, { window: { entries: [], more: false }, pageSize: 1, prComments: () => thread, deadlineMs: 100 });
    r.d.store.recentReviewComments = () => new Promise((resolve) => setTimeout(() => resolve({ entries: [], more: false }), 60));
    r.history.push(failedRun);
    r.backlog.scans.set(7, { page: 13, last: 909, commands: [], runs: [] });
    const first = checkFixCommands(r.d); // the resumed read is short of time: skipped, the next check reads first
    await vi.advanceTimersByTimeAsync(200);
    await first;
    expect(r.queued).toEqual([]);
    const second = checkFixCommands(r.d); // the thread read finds command 201 before the listing and the sweep: it must be queued
    await vi.advanceTimersByTimeAsync(200);
    await second;
    expect(r.queued).toContain("run-201");
  });

  it("starts the saved read of a refusal first, when an earlier check skipped it for lack of time", async () => {
    vi.useFakeTimers();
    const r = rig([root, cmd()], { prs: [pr({ fork: true })], window: { entries: [], more: false }, pageSize: 1, prComments: () => longThread(), deadlineMs: 100 });
    r.d.store.recentReviewComments = () => new Promise((resolve) => setTimeout(() => resolve({ entries: [root, cmd()], more: false }), 60));
    r.backlog.scans.set(7, { page: 13, last: 909, commands: [], runs: [] });
    const refusals = () => r.replies.filter((t) => t.includes("command=200 refused"));
    const first = checkFixCommands(r.d); // the command of a fork is refused only after its whole thread is read: the read is short of time
    await vi.advanceTimersByTimeAsync(200);
    await first;
    expect(refusals()).toEqual([]);
    expect(r.backlog.scans.get(7)?.page).toBe(13);
    const second = checkFixCommands(r.d);
    await vi.advanceTimersByTimeAsync(200);
    await second;
    expect(refusals()).toHaveLength(1);
  });

  it("moves since again at the next full pass after a pass that ended with a partly read pull request", async () => {
    const r = rig([root], { ...displaced, prs: [pr({ number: 5 })] });
    r.backlog.since = "2026-12-10T00:00:00.000Z";
    r.backlog.pagePr = 7;
    r.backlog.page = 3;
    r.backlog.cursor = 8;
    await checkFixCommands(r.d);
    expect(r.backlog.since).toBe("2026-12-10T00:00:00.000Z");
    expect(r.backlog.pagePr).toBeUndefined();
    await checkFixCommands(r.d);
    expect(r.backlog.since).toBe(new Date(NOW - 3 * 24 * 3600 * 1000).toISOString());
  });
});
