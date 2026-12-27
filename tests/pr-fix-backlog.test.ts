import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyBacklog, FIX_MAX_PENDING, FixBacklogFile } from "../src/queue/pr-fix-backlog.js";
import { checkFixCommands } from "../src/queue/pr-fix-watch.js";
import { fixMarker, fixSource } from "../src/review/pr-fix.js";
import { cmd, ME, pr, raw, root, rig } from "./helpers/pr-fix-rig.js";

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "fix-backlog-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("FixBacklogFile", () => {
  it("keeps the pending order, the cursor, the page and the times over a save and a load", () => {
    const f = new FixBacklogFile(join(tmp(), "pr-fix", "w.json"));
    const b = emptyBacklog();
    b.pending.set(9, 7).set(3, 8);
    b.cursor = 8;
    b.page = 4;
    b.since = "2026-12-20T10:00:00.000Z";
    b.sweepStart = "2026-12-23T10:00:00.000Z";
    b.sweepGap = true;
    f.save(b);
    expect(f.problem).toBeUndefined();
    const back = new FixBacklogFile(join(tmp(), "none.json")).load();
    expect(back.pending.size).toBe(0);
    const again = f.load();
    expect([...again.pending]).toEqual([[9, 7], [3, 8]]);
    expect(again).toMatchObject({ cursor: 8, page: 4, since: b.since, sweepStart: b.sweepStart, sweepGap: true });
  });
  it("starts empty with no problem when there is no file, and with a problem for a broken or wrong file", () => {
    const dir = tmp();
    const missing = new FixBacklogFile(join(dir, "none.json"));
    expect(missing.load().pending.size).toBe(0);
    expect(missing.problem).toBeUndefined();
    writeFileSync(join(dir, "broken.json"), "{not json");
    writeFileSync(join(dir, "shape.json"), JSON.stringify({ version: 1, pending: [["x", 1]], cursor: 0 }));
    for (const name of ["broken.json", "shape.json"]) {
      const f = new FixBacklogFile(join(dir, name));
      expect(f.load().pending.size, name).toBe(0);
      expect(f.problem, name).toContain("broken");
    }
  });
  it("keeps every pending command: nothing unresolved is dropped by a limit", () => {
    const f = new FixBacklogFile(join(tmp(), "w.json"));
    const b = emptyBacklog();
    for (let i = 1; i <= 2500; i++) b.pending.set(i, 7);
    f.save(b);
    expect(f.load().pending.size).toBe(2500);
  });
  it("sets a problem and does not throw when the file cannot be written; the old file stays", () => {
    const dir = tmp();
    const good = join(dir, "w.json");
    const f = new FixBacklogFile(good);
    const b = emptyBacklog();
    b.pending.set(1, 7);
    f.save(b);
    const before = readFileSync(good, "utf8");
    mkdirSync(join(dir, "dirfile.json"));
    const bad = new FixBacklogFile(join(dir, "dirfile.json"));
    expect(() => bad.save(b)).not.toThrow();
    expect(bad.problem).toContain("cannot be written");
    expect(readFileSync(good, "utf8")).toBe(before);
  });
});

describe("the sweep and the backlog in checkFixCommands", () => {
  const displaced = { window: { entries: [], more: true } };

  it("queues a command that is not in the window but in the comments of an open pull request; the pass completes", async () => {
    const r = rig([root, cmd()], displaced);
    await checkFixCommands(r.d);
    expect(r.queued).toEqual(["run-200"]);
    expect(r.backlog.cursor).toBe(0); // the only open pull request was read: the pass is over
    expect(r.backlog.since).toBeDefined();
    expect(r.backlog.pending.size).toBe(0);
    expect(r.saves).toBeGreaterThanOrEqual(1);
  });
  it("ignores a command created before the saved since, unless it is pending", async () => {
    const old = cmd({ created_at: "2026-12-01T10:00:00Z" });
    const a = rig([root, old], displaced);
    await checkFixCommands(a.d);
    expect(a.queued).toEqual([]);
    const backlog = emptyBacklog();
    backlog.pending.set(200, 7);
    backlog.cursor = 8; // the sweep has nothing to read here
    const b = rig([root, old], { ...displaced, backlog });
    await checkFixCommands(b.d);
    expect(b.queued).toEqual(["run-200"]);
  });
  it("moves since forward to the start of a complete pass minus 3 days", async () => {
    const backlog = emptyBacklog();
    backlog.since = "2026-12-10T00:00:00.000Z";
    const r = rig([root], { ...displaced, prs: [pr({ number: 7 }), pr({ number: 9 })], backlog });
    await checkFixCommands(r.d);
    expect(r.backlog.cursor).toBe(0);
    expect(r.backlog.since).toBe("2026-12-20T10:00:00.000Z");
    expect(r.backlog.sweepStart).toBeUndefined();
  });
  it("does not move since after a pass over a cut-off list or with an unread pull request", async () => {
    const a = emptyBacklog();
    a.since = "2026-12-10T00:00:00.000Z";
    await checkFixCommands(rig([root], { ...displaced, backlog: a, openPrsComplete: false }).d);
    expect(a.since).toBe("2026-12-10T00:00:00.000Z");
    const b = emptyBacklog();
    b.since = "2026-12-10T00:00:00.000Z";
    await checkFixCommands(rig([root], { ...displaced, backlog: b, prComments: () => { throw new Error("down"); } }).d);
    expect(b.since).toBe("2026-12-10T00:00:00.000Z");
    expect(b.cursor).toBe(0);
  });
  it("reads a long thread in steps: the sweep stays on the pull request until its last page", async () => {
    const many = Array.from({ length: 6 }, (_, i) => cmd({ id: 200 + i }));
    const r = rig([root, ...many], { ...displaced, pageSize: 1, maxPerTick: 20 });
    await checkFixCommands(r.d); // two reads of three pages: the root and five commands
    expect(r.backlog.cursor).toBe(0); // still in pull request 7
    expect(r.backlog.page).toBe(7);
    expect(r.backlog.sweepStart).toBeDefined();
    expect(r.queued).toHaveLength(5);
    await checkFixCommands(r.d); // page 7 ends the thread: the pass is over
    expect(r.backlog.page).toBe(1);
    expect(r.backlog.sweepStart).toBeUndefined();
    expect(r.queued).toHaveLength(6);
  });
  it("keeps a waiting command over a restart, also when the window no longer holds it", async () => {
    const a = rig([root, cmd()]);
    a.locked.add("acme/app#7");
    await checkFixCommands(a.d);
    expect(a.queued).toEqual([]);
    expect([...a.backlog.pending]).toEqual([[200, 7]]);
    const file = new FixBacklogFile(join(tmp(), "pr-fix", "w.json"));
    file.save(a.backlog);
    const loaded = file.load();
    loaded.cursor = 8; // keep the sweep out of this: only the saved command can bring it back
    const b = rig([root, cmd()], { window: { entries: [], more: true }, backlog: loaded });
    await checkFixCommands(b.d);
    expect(b.queued).toEqual(["run-200"]);
    expect(b.backlog.pending.size).toBe(0);
  });
  it("saves a found command even when the check runs out of time afterwards", async () => {
    vi.useFakeTimers();
    try {
      const r = rig([root, cmd()], { ...displaced, deadlineMs: 30, writer: () => new Promise<boolean>(() => undefined) });
      const check = checkFixCommands(r.d);
      await vi.advanceTimersByTimeAsync(30);
      await check;
      expect(r.queued).toEqual([]);
      expect(r.backlog.pending.has(200)).toBe(true);
      expect(r.saves).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it("keeps commands beyond the limit out of the file and does not move since, so a later pass finds them", async () => {
    const lots = Array.from({ length: FIX_MAX_PENDING + 5 }, (_, i) => cmd({ id: 1000 + i, user: { login: "ci[bot]", type: "User" } }));
    const backlog = emptyBacklog();
    backlog.since = "2026-12-10T00:00:00.000Z";
    const r = rig([root, ...lots], { window: { entries: [root, ...lots] }, backlog });
    await checkFixCommands(r.d);
    // bots are no commands: nothing waits and nothing is left out
    expect(r.backlog.pending.size).toBe(0);
    const humans = Array.from({ length: FIX_MAX_PENDING + 5 }, (_, i) => cmd({ id: 1000 + i }));
    const b = rig([root, ...humans], { window: { entries: [root, ...humans] }, prs: [], maxPerTick: 1 });
    b.backlog.since = "2026-12-10T00:00:00.000Z";
    await checkFixCommands(b.d);
    expect(b.backlog.pending.size).toBeLessThanOrEqual(FIX_MAX_PENDING);
    expect(b.backlog.since).toBe("2026-12-10T00:00:00.000Z");
    expect(b.backlog.sweepGap).toBe(true);
  });
});

describe("fairness between commands", () => {
  it("does not look anything up for commands on a locked pull request, and queues the one on an unlocked pull request", async () => {
    const root8 = raw({ id: 400, user: { login: ME, type: "User" }, body: "finding", pull_request_url: "https://api.github.com/repos/acme/app/pulls/8" });
    const stuck = Array.from({ length: 10 }, (_, i) => cmd({ id: 200 + i }));
    const good = cmd({ id: 300, in_reply_to_id: 400, pull_request_url: "https://api.github.com/repos/acme/app/pulls/8" });
    const r = rig([root, root8, ...stuck, good], { prs: [pr({ number: 7 }), pr({ number: 8 })] });
    r.locked.add("acme/app#7");
    await checkFixCommands(r.d);
    expect(r.queued).toEqual(["run-300"]);
    expect(r.calls.reviewComment).toBeUndefined();
    expect(r.calls.changeReviewById).toBe(1);
    expect(r.backlog.pending.size).toBe(10);
  });
  it("queues a good command by the second check when ten older commands fail their lookups", async () => {
    const failing = Array.from({ length: 10 }, (_, i) => cmd({ id: 200 + i, in_reply_to_id: 900 + i }));
    const r = rig([root, ...failing, cmd({ id: 1000 })]);
    r.d.store.reviewComment = async () => { throw new Error("down"); };
    await checkFixCommands(r.d);
    expect(r.queued).toEqual([]);
    await checkFixCommands(r.d);
    expect(r.queued).toEqual(["run-1000"]);
  });
});

describe("a pull request that is not in the open list", () => {
  const root8 = raw({ id: 400, user: { login: ME, type: "User" }, body: "finding", pull_request_url: "https://api.github.com/repos/acme/app/pulls/8" });
  const on8 = cmd({ id: 300, in_reply_to_id: 400, pull_request_url: "https://api.github.com/repos/acme/app/pulls/8" });
  const view = (state: string) => async (n: number) => ({ number: n, state, headRefName: "feature/y", headRefOid: "b".repeat(40), baseRefName: "main", fork: false, title: "t" });

  it("is fetched on its own when the list was cut off: open is handled", async () => {
    const r = rig([root8, on8], { openPrsComplete: false, view: view("OPEN") });
    await checkFixCommands(r.d);
    expect(r.queued).toEqual(["run-300"]);
  });
  it("is ignored when it is closed, and not looked at again", async () => {
    const r = rig([root8, on8], { openPrsComplete: false, view: view("CLOSED") });
    await checkFixCommands(r.d);
    await checkFixCommands(r.d);
    await checkFixCommands(r.d);
    expect(r.queued).toEqual([]);
    expect(r.calls.changeForFix).toBe(1);
  });
  it("is tried again at the next check when the lookup fails", async () => {
    let up = false;
    const r = rig([root8, on8], { openPrsComplete: false, view: async (n) => { if (!up) throw new Error("down"); return view("OPEN")(n); } });
    await checkFixCommands(r.d);
    expect(r.queued).toEqual([]);
    up = true;
    await checkFixCommands(r.d);
    expect(r.queued).toEqual(["run-300"]);
  });
  it("counts as closed without a call when the list was complete", async () => {
    const r = rig([root8, on8], { view: view("OPEN") });
    await checkFixCommands(r.d);
    expect(r.queued).toEqual([]);
    expect(r.calls.changeForFix).toBeUndefined();
  });
});

describe("the failure reply of a command outside the window", () => {
  const failed = { runId: "run-200", source: fixSource("w1", 7, 200), startedAt: "", status: "failed" as const };
  const outside = { window: { entries: [] as unknown[], more: true } };

  it("goes to the root found by the saved command id, once", async () => {
    const r = rig([root, cmd()], outside);
    r.history.push(failed);
    const sent: Array<{ id: number; body: string }> = [];
    r.d.store.replyToReviewComment = async (_p, id, body) => { sent.push({ id, body }); return { id: 1, url: "" }; };
    await checkFixCommands(r.d);
    await checkFixCommands(r.d);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.id).toBe(100);
    expect(sent[0]!.body).toContain("command=200 failed run=run-200");
    expect(r.d.reported.has("run-200")).toBe(true);
  });
  it("posts nothing when the thread already has the failed marker", async () => {
    const marker = raw({ id: 300, in_reply_to_id: 100, body: fixMarker(200, "failed", "run-200"), user: { login: ME, type: "User" } });
    const r = rig([root, cmd(), marker], outside);
    r.history.push(failed);
    await checkFixCommands(r.d);
    expect(r.replies).toEqual([]);
    expect(r.d.reported.has("run-200")).toBe(true);
  });
  it("marks the run reported with one activity line when the command is gone", async () => {
    const r = rig([root], outside);
    r.history.push(failed);
    await checkFixCommands(r.d);
    await checkFixCommands(r.d);
    expect(r.replies).toEqual([]);
    expect(r.d.reported.has("run-200")).toBe(true);
    expect(r.acts.filter((a) => a.includes("is gone"))).toHaveLength(1);
  });
  it("does not decide on a thread that is too long to read to its end, and tries again", async () => {
    const r = rig([root, cmd()], { ...outside, pageSize: 1, prComments: () => Array.from({ length: 20 }, (_, i) => (i === 0 ? root : raw({ id: 900 + i, in_reply_to_id: 100, body: "chat" }))) });
    r.history.push(failed);
    await checkFixCommands(r.d);
    expect(r.replies).toEqual([]);
    expect(r.d.reported.has("run-200")).toBe(false);
    expect(r.backlog.reportTries.get("run-200")).toBe(1);
  });
});

describe("a refusal for a fork, with two watchers of one repository", () => {
  it("posts one refusal for two concurrent checks and for a second round", async () => {
    const a = rig([root, cmd()], { prs: [pr({ fork: true })] });
    const b = rig([root, cmd()], { prs: [pr({ fork: true })] });
    b.replies = a.replies; // one thread on GitHub
    let release: () => void = () => undefined;
    const gate = new Promise<void>((res) => { release = res; });
    let waiting = 0;
    for (const x of [a, b]) {
      x.d.store.replyToReviewComment = async (_p, _id, body) => {
        waiting++;
        await gate;
        x.replies.push(body);
        return { id: 1, url: "" };
      };
    }
    const both = Promise.all([checkFixCommands(a.d), checkFixCommands(b.d)]);
    await vi.waitFor(() => expect(waiting).toBeGreaterThanOrEqual(1));
    release();
    await both;
    await checkFixCommands(b.d);
    await checkFixCommands(a.d);
    expect(a.replies.filter((t) => t.includes("command=200 refused"))).toHaveLength(1);
  });
  it("posts no second refusal when the first answer was lost: the thread already shows the marker", async () => {
    const r = rig([root, cmd()], { prs: [pr({ fork: true })], window: { entries: [root, cmd()] } });
    r.d.store.replyToReviewComment = async (_p, _id, body) => {
      r.replies.push(body);
      throw new Error("answer lost");
    };
    await checkFixCommands(r.d);
    await checkFixCommands(r.d);
    expect(r.replies.filter((t) => t.includes("command=200 refused"))).toHaveLength(1);
  });
  it("posts nothing when the marker may be on a page that was not read", async () => {
    const r = rig([root, cmd()], { prs: [pr({ fork: true })], pageSize: 1, prComments: () => Array.from({ length: 20 }, (_, i) => raw({ id: 900 + i, in_reply_to_id: 100, body: "chat" })) });
    await checkFixCommands(r.d);
    expect(r.replies).toEqual([]);
    expect(r.backlog.pending.has(200)).toBe(true);
  });
});

// The review of #1872: a read of a waiting command's pull request finds older commands too; the page belongs to one pull request;
// waiting pull requests take turns; a changed /fix is dropped; a marker on a later page stops a failure reply.
const onPr = (n: number, o: Record<string, unknown>) => raw({ pull_request_url: `https://api.github.com/repos/acme/app/pulls/${n}`, ...o });

describe("review regressions of the /fix backlog", () => {
  it("enrols an older command that the read of a waiting command's pull request finds", async () => {
    const backlog = emptyBacklog();
    backlog.pending.set(200, 7);
    backlog.cursor = 10; // the sweep has nothing to read
    const r = rig([root, cmd(), cmd({ id: 300 })], { window: { entries: [], more: true }, backlog });
    r.locked.add("acme/app#7");
    await checkFixCommands(r.d);
    expect([...r.backlog.pending.keys()].sort((a, b) => a - b)).toEqual([200, 300]);
  });

  it("starts a pull request at its first page when the pull request read before it has closed", async () => {
    const backlog = emptyBacklog();
    backlog.since = "2026-12-10T00:00:00.000Z";
    const root9 = onPr(9, { id: 500, user: { login: ME, type: "User" }, body: "finding" });
    const cmd9 = onPr(9, { id: 900, in_reply_to_id: 500, body: "/fix", user: { login: "bob", type: "User" }, created_at: "2026-12-22T10:00:00Z" });
    const seven = Array.from({ length: 6 }, (_, i) => cmd({ id: 200 + i }));
    const all = [root, ...seven, root9, cmd9];
    const r = rig(all, { window: { entries: [], more: true }, prs: [pr({ number: 7 }), pr({ number: 9 })], backlog, maxPerTick: 20 });
    r.d.store.changeReviewComments = wrapPages(all, 1);
    await checkFixCommands(r.d); // pull request 7 is read in part: the saved page belongs to it
    expect(r.backlog.pagePr).toBe(7);
    r.d.openPrs = [pr({ number: 9 })]; // 7 closes before the next check
    await checkFixCommands(r.d);
    expect(r.queued).toContain("run-900");
  });

  it("reads the pull requests of waiting commands in turn: the third one is read by the second check", async () => {
    const backlog = emptyBacklog();
    backlog.cursor = 10;
    backlog.pending.set(200, 7).set(300, 8).set(400, 9);
    const comments = [root, cmd(), onPr(8, { id: 101, user: { login: ME, type: "User" }, body: "finding" }), onPr(8, { id: 300, in_reply_to_id: 101, body: "/fix", user: { login: "bob", type: "User" } }),
      onPr(9, { id: 102, user: { login: ME, type: "User" }, body: "finding" }), onPr(9, { id: 400, in_reply_to_id: 102, body: "/fix", user: { login: "bob", type: "User" } })];
    const r = rig(comments, { window: { entries: [], more: true }, prs: [pr({ number: 7 }), pr({ number: 8 }), pr({ number: 9 })], backlog });
    for (const n of [7, 8, 9]) r.locked.add(`acme/app#${n}`);
    const read: number[] = [];
    const inner = r.d.store.changeReviewComments;
    r.d.store.changeReviewComments = async (n, pages, t, from) => {
      read.push(n);
      return inner(n, pages, t, from);
    };
    await checkFixCommands(r.d);
    await checkFixCommands(r.d);
    expect(read.slice(0, 4)).toEqual([7, 8, 9, 7]);
  });

  it("drops a waiting command whose comment no longer says /fix", async () => {
    const backlog = emptyBacklog();
    backlog.pending.set(200, 7);
    backlog.cursor = 10;
    const r = rig([root, cmd({ body: "thanks" })], { window: { entries: [], more: true }, backlog });
    await checkFixCommands(r.d);
    expect(r.queued).toEqual([]);
    expect(r.backlog.pending.has(200)).toBe(false);
  });

  it("reads the whole thread before a failure reply: a marker on a later page stops the reply", async () => {
    const failed = { runId: "run-200", source: fixSource("w1", 7, 200), startedAt: "", status: "failed" as const };
    const chat = [801, 802].map((id) => raw({ id, in_reply_to_id: 100, body: "chat", user: { login: "carol", type: "User" } }));
    const marker = raw({ id: 900, in_reply_to_id: 100, body: fixMarker(200, "failed", "run-200"), user: { login: ME, type: "User" } });
    // the window holds the command but not the marker: the marker is on the fourth page of the thread
    const all = [root, cmd(), ...chat, marker];
    const r = rig(all, { window: { entries: [root, cmd()], more: false }, backlog: emptyBacklog() });
    r.d.store.changeReviewComments = wrapPages(all, 1);
    r.history.push(failed);
    await checkFixCommands(r.d);
    expect(r.replies).toEqual([]);
    expect(r.d.reported.has("run-200")).toBe(true);
  });
});

/** The stub of the pull request reads, one comment to a page, so that a thread spans several pages. */
function wrapPages(comments: readonly unknown[], pageSize: number): (n: number, pages: number, t?: number, from?: number) => Promise<{ entries: unknown[]; more: boolean }> {
  return async (n, pages, _t, from = 1) => {
    const all = comments.filter((c) => String((c as { pull_request_url: string }).pull_request_url).endsWith(`/pulls/${n}`));
    const start = (from - 1) * pageSize;
    const end = start + pages * pageSize;
    return { entries: all.slice(start, end), more: all.length > end };
  };
}
