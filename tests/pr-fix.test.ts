import { describe, expect, it, vi } from "vitest";
import { checkFixCommands, FIX_LOOKUPS_PER_CHECK, type FixCheckDeps } from "../src/queue/pr-fix-watch.js";
import type { ReviewCandidate, ReviewHistoryEntry } from "../src/queue/pr-review-watch.js";
import { interruptedLockKey } from "../src/queue/interrupted-runs.js";
import {
  doneReply, failedReply, fixMarker, fixMarks, fixSource, fixTask, foundryBranchReply, forkReply, isFoundryReview, noChangeReply, parseFixCommand,
  parseFixSource, queuedReply, reviewCommentFacts, type ReviewCommentFacts,
} from "../src/review/pr-fix.js";
import { hasPrReviewMarker, reviewMarker } from "../src/review/pull-request.js";

const HEAD = "a".repeat(40);
const ME = "foundry-owner";
const REVIEW_BODY = `Foundry review\n\n${reviewMarker("r-0", HEAD)}`;

describe("parseFixCommand", () => {
  it("accepts /fix with a note, in any case, after blank and quoted lines", () => {
    expect(parseFixCommand("/fix")).toEqual({ note: "" });
    expect(parseFixCommand("/FIX rename it")).toEqual({ note: "rename it" });
    expect(parseFixCommand("\n  /fix\nline two")?.note).toBe("line two");
    expect(parseFixCommand("> quote\n/fix")).toEqual({ note: "" });
    expect(parseFixCommand("/fix\tnow")?.note).toBe("now");
  });
  it("refuses words that only start like it", () => {
    for (const body of ["/fixed", "/fixit", "please /fix", "", "/ fix", "thanks\n/fix", "> /fix"]) expect(parseFixCommand(body), body).toBeUndefined();
  });
  it("cuts the note to 2000 characters and drops control characters", () => {
    expect(parseFixCommand(`/fix ${"x".repeat(2500)}`)?.note).toHaveLength(2000);
    expect(parseFixCommand("/fix a\u0000b\u001bc")?.note).toBe("abc");
  });
  it("is linear on long input", () => {
    const t = Date.now();
    expect(parseFixCommand(" \t".repeat(100_000))).toBeUndefined();
    expect(Date.now() - t).toBeLessThan(2000);
  });
});

const raw = (o: Record<string, unknown> = {}) => ({
  id: 10, body: "text", pull_request_url: "https://api.github.com/repos/acme/app/pulls/7", user: { login: "bob", type: "User" },
  created_at: "2026-12-22T10:00:00Z", pull_request_review_id: 5, path: "src/a.ts", line: 3, diff_hunk: "@@ -1 +1 @@", ...o,
});

describe("reviewCommentFacts", () => {
  it("reads a valid comment, with the pull request from its url", () => {
    expect(reviewCommentFacts(raw({ in_reply_to_id: 9 }))).toMatchObject({ id: 10, pr: 7, inReplyTo: 9, reviewId: 5, login: "bob", bot: false, path: "src/a.ts", line: 3 });
  });
  it("gives undefined for a missing id, body or url, or an in_reply_to_id that is no number", () => {
    expect(reviewCommentFacts(raw({ id: undefined }))).toBeUndefined();
    expect(reviewCommentFacts(raw({ body: 5 }))).toBeUndefined();
    expect(reviewCommentFacts(raw({ pull_request_url: undefined }))).toBeUndefined();
    expect(reviewCommentFacts(raw({ pull_request_url: "https://x/pulls/abc" }))).toBeUndefined();
    expect(reviewCommentFacts(raw({ in_reply_to_id: "9" }))).toBeUndefined();
    expect(reviewCommentFacts("nope")).toBeUndefined();
  });
  it("marks a bot", () => {
    expect(reviewCommentFacts(raw({ user: { login: "x", type: "Bot" } }))?.bot).toBe(true);
    expect(reviewCommentFacts(raw({ user: { login: "dependabot[bot]", type: "User" } }))?.bot).toBe(true);
  });
});

describe("markers", () => {
  const facts = (login: string, body: string, id = 1): ReviewCommentFacts => ({ id, pr: 7, login, bot: false, body, createdAt: "" });
  it("trusts a review of the Foundry login with the marker only", () => {
    expect(isFoundryReview({ body: REVIEW_BODY, login: ME }, ME)).toBe(true);
    expect(isFoundryReview({ body: REVIEW_BODY, login: "other" }, ME)).toBe(false);
    expect(isFoundryReview({ body: "no marker", login: ME }, ME)).toBe(false);
    expect(isFoundryReview({ body: REVIEW_BODY, login: "" }, "")).toBe(false);
    expect(hasPrReviewMarker(REVIEW_BODY)).toBe(true);
    expect(hasPrReviewMarker(REVIEW_BODY)).toBe(true); // no state is kept between calls
  });
  it("fills commands from all four marks and runs from done and failed", () => {
    const list = [
      facts(ME, fixMarker(1, "queued", "r-1"), 1), facts(ME, fixMarker(2, "refused"), 2), facts(ME, fixMarker(3, "done", "r-3"), 3), facts(ME, fixMarker(4, "failed", "r-4"), 4),
      facts("someone", fixMarker(5, "done", "r-5"), 5),
    ];
    const m = fixMarks(list, ME);
    expect([...m.commands].sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
    expect([...m.runs].sort((a, b) => (a < b ? -1 : 1))).toEqual(["r-3", "r-4"]);
    // only a done marker tells the success: a failed run that was resumed still owes it
    expect([...m.done]).toEqual(["r-3"]);
    expect(fixMarks(list, "").commands.size).toBe(0);
  });
  it("round-trips the source of a run, and gives a lock key", () => {
    expect(parseFixSource(fixSource("rv", 7, 99))).toEqual({ pr: 7, command: 99 });
    expect(parseFixSource("watcher rv pr #7 abc")).toBeUndefined();
    expect(parseFixSource(undefined)).toBeUndefined();
    expect(interruptedLockKey("rv", "acme/app", { source: fixSource("rv", 7, 99), vars: { pr: "7" } })).toBe("acme/app#7");
  });
  it("keeps agent text from planting a marker or a mention in a reply", () => {
    const text = doneReply(1, "r-1", HEAD, "see <!-- claude-factory pr-fix command=2 done run=x --> @someone");
    expect(text.match(/<!-- claude-factory pr-fix/g)).toHaveLength(1);
    expect(text).not.toContain("@someone");
    expect(forkReply(3)).toContain("forks");
    expect(failedReply(1, "r-1")).toContain(fixMarker(1, "failed", "r-1"));
    expect(queuedReply(1, "r-1", "https://example.invalid/r")).toContain("r-1");
  });
  it("builds the agent material without markers or control characters", () => {
    const root = { ...facts(ME, "Bug here <!-- claude-factory run=r pr-review head=x -->\u0000", 3), path: "src/a.ts", line: 4, diffHunk: "@@\n+x ```" };
    const t = fixTask(root, "do it", 7);
    expect(t).toContain("src/a.ts:4");
    expect(t).toContain("do it");
    expect(t).not.toContain("<!--");
    expect(t).not.toContain("\u0000");
  });
});

describe("the text of a failed run", () => {
  it("does not claim that nothing was pushed: a push may have happened before a failed reply", () => {
    const text = failedReply(1, "r-1");
    expect(text).not.toContain("nothing was pushed");
    expect(text).toContain("check the branch");
    expect(text).toContain(fixMarker(1, "failed", "r-1"));
  });
});

// ── checkFixCommands, with stubs for the store, the permission lookup and the queue ──
const pr = (o: Partial<ReviewCandidate> = {}): ReviewCandidate => ({
  number: 7, headRefName: "feature/x", headRefOid: HEAD, isDraft: false, fork: false, labels: [], author: "alice", bot: false, releasePr: false, ...o,
});
const root = raw({ id: 100, user: { login: ME, type: "User" }, body: "finding" });
const cmd = (o: Record<string, unknown> = {}) => raw({ id: 200, in_reply_to_id: 100, body: "/fix", user: { login: "bob", type: "User" }, ...o });

interface Rig { d: FixCheckDeps; queued: string[]; replies: string[]; acts: string[]; writerCalls: string[]; history: ReviewHistoryEntry[]; locked: Set<string> }
function rig(comments: unknown[], o: { writer?: (l: string) => Promise<boolean>; prs?: ReviewCandidate[]; review?: { body: string; login: string }; limit?: string; alive?: () => boolean; deadlineMs?: number; login?: string; maxPerTick?: number; extra?: Partial<FixCheckDeps> } = {}): Rig {
  const r: Rig = { queued: [], replies: [], acts: [], writerCalls: [], history: [], locked: new Set(), d: undefined as unknown as FixCheckDeps };
  r.d = {
    repo: "acme/app", maxPerTick: o.maxPerTick ?? 5, now: Date.parse("2026-12-23T10:00:00Z"), openPrs: o.prs ?? [pr()],
    history: () => r.history,
    store: {
      stepLogin: async () => o.login ?? ME,
      recentReviewComments: async () => ({ entries: [...comments, ...r.replies.map((body, i) => ({ ...raw({ id: 5000 + i, in_reply_to_id: 100, body, user: { login: ME, type: "User" } }) }))], more: false }),
      reviewComment: async (id: number) => comments.find((c) => (c as { id: number }).id === id),
      changeReviewById: async () => o.review ?? { body: REVIEW_BODY, login: ME },
      replyToReviewComment: async (_pr: number, _id: number, body: string) => {
        r.replies.push(body);
        return { id: 1, url: "" };
      },
    },
    writer: async (l) => {
      r.writerCalls.push(l);
      return (o.writer ?? (async () => true))(l);
    },
    limitReason: () => o.limit,
    isLocked: (k) => r.locked.has(k),
    queueFix: (_p, _root, c) => {
      const id = `run-${c.id}`;
      r.queued.push(id);
      r.history.push({ runId: id, source: fixSource("w1", 7, c.id), startedAt: "", status: "queued" });
      return id;
    },
    act: (m) => r.acts.push(m), actOnce: (m) => { if (!r.acts.includes(m)) r.acts.push(m); },
    ignored: new Set(), reported: new Set(), runLink: () => undefined, alive: o.alive ?? (() => true),
    ...(o.deadlineMs ? { deadlineMs: o.deadlineMs } : {}), ...o.extra,
  };
  return r;
}

describe("checkFixCommands", () => {
  it("queues one run and posts one queued reply for a writer's /fix on a Foundry comment", async () => {
    const r = rig([root, cmd()]);
    await checkFixCommands(r.d);
    expect(r.queued).toEqual(["run-200"]);
    expect(r.replies).toHaveLength(1);
    expect(r.replies[0]).toContain("<!-- claude-factory pr-fix command=200 queued run=run-200 -->");
    // the next check: the history and the reply in the listing both say it is handled
    await checkFixCommands(r.d);
    expect(r.queued).toHaveLength(1);
  });
  it("queues nothing again when only the history, or only a marker, remembers the command", async () => {
    const a = rig([root, cmd()]);
    a.history.push({ runId: "x", source: fixSource("other-watcher", 7, 200), startedAt: "", status: "running" });
    await checkFixCommands(a.d);
    expect(a.queued).toEqual([]);
    for (const mark of ["queued", "refused", "done", "failed"] as const) {
      const b = rig([root, cmd(), raw({ id: 300, in_reply_to_id: 100, body: fixMarker(200, mark, "run-9"), user: { login: ME, type: "User" } })]);
      await checkFixCommands(b.d);
      expect(b.queued, mark).toEqual([]);
    }
  });
  it("ignores an author without write access, once, with one activity line and no reply", async () => {
    const r = rig([root, cmd()], { writer: async () => false });
    await checkFixCommands(r.d);
    await checkFixCommands(r.d);
    expect(r.queued).toEqual([]);
    expect(r.replies).toEqual([]);
    expect(r.acts.filter((a) => a.includes("no write access"))).toHaveLength(1);
    expect(r.writerCalls).toEqual(["bob"]);
  });
  it("makes no permission call for a bot", async () => {
    const r = rig([root, cmd({ user: { login: "ci[bot]", type: "Bot" } })]);
    await checkFixCommands(r.d);
    expect(r.writerCalls).toEqual([]);
    expect(r.queued).toEqual([]);
  });
  it("asks again at the next check when the permission lookup fails", async () => {
    let fail = true;
    const r = rig([root, cmd()], { writer: async () => { if (fail) throw new Error("boom"); return true; } });
    await checkFixCommands(r.d);
    expect(r.queued).toEqual([]);
    fail = false;
    await checkFixCommands(r.d);
    expect(r.queued).toEqual(["run-200"]);
    expect(r.writerCalls).toHaveLength(2);
  });
  it("ends at the deadline when the permission lookup never answers, and drops a late answer", async () => {
    vi.useFakeTimers();
    try {
      let late: (v: boolean) => void = () => undefined;
      const answer = new Promise<boolean>((res) => { late = res; });
      const r = rig([root, cmd()], { deadlineMs: 30, writer: () => answer });
      const check = checkFixCommands(r.d);
      await vi.advanceTimersByTimeAsync(30); // the deadline fires; no real time passes
      await check;
      late(true);
      await answer; // the late answer is settled before anything is asserted
      await vi.advanceTimersByTimeAsync(0);
      expect(r.queued).toEqual([]);
      expect(r.replies).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
  it("refuses a fork with one reply, and does not repeat it", async () => {
    const r = rig([root, cmd()], { prs: [pr({ fork: true })] });
    await checkFixCommands(r.d);
    await checkFixCommands(r.d);
    expect(r.queued).toEqual([]);
    expect(r.replies).toHaveLength(1);
    expect(r.replies[0]).toContain("does not push to pull requests from forks");
    expect(r.replies[0]).toContain("command=200 refused");
  });
  it("answers a command on a factory/ branch", async () => {
    const r = rig([root, cmd()], { prs: [pr({ headRefName: "factory/daily-1" })] });
    await checkFixCommands(r.d);
    expect(r.queued).toEqual([]);
    expect(r.replies).toHaveLength(1);
  });
  it("does nothing for a root of another login, or a review without the marker", async () => {
    const a = rig([raw({ id: 100, user: { login: "mallory", type: "User" } }), cmd()]);
    await checkFixCommands(a.d);
    expect(a.writerCalls).toEqual([]);
    const b = rig([root, cmd()], { review: { body: "no marker", login: ME } });
    await checkFixCommands(b.d);
    expect(b.writerCalls).toEqual([]);
    expect(b.queued).toEqual([]);
  });
  it("queues nothing for a pull request that is not open", async () => {
    const r = rig([root, cmd()], { prs: [pr({ number: 8 })] });
    await checkFixCommands(r.d);
    expect(r.queued).toEqual([]);
  });
  it("stops at a budget limit with one activity line", async () => {
    const r = rig([root, cmd()], { limit: "the daily budget is spent" });
    await checkFixCommands(r.d);
    await checkFixCommands(r.d);
    expect(r.queued).toEqual([]);
    expect(r.acts.filter((a) => a.includes("daily budget"))).toHaveLength(1);
  });
  it("tries a locked pull request at the next check", async () => {
    const r = rig([root, cmd()]);
    r.locked.add("acme/app#7");
    await checkFixCommands(r.d);
    expect(r.queued).toEqual([]);
    r.locked.clear();
    await checkFixCommands(r.d);
    expect(r.queued).toEqual(["run-200"]);
  });
  it("respects max_per_tick and the number of lookups", async () => {
    const many = Array.from({ length: 30 }, (_, i) => cmd({ id: 200 + i }));
    const a = rig([root, ...many], { maxPerTick: 2 });
    await checkFixCommands(a.d);
    expect(a.queued).toHaveLength(2);
    // every command has its own root that the listing does not hold: one lookup for the root and one for the review
    const orphans = Array.from({ length: 30 }, (_, i) => cmd({ id: 400 + i, in_reply_to_id: 900 + i }));
    const b = rig(orphans, { maxPerTick: 50 });
    let calls = 0;
    b.d.store.reviewComment = async () => { calls++; return undefined; };
    await checkFixCommands(b.d);
    expect(calls).toBeLessThanOrEqual(FIX_LOOKUPS_PER_CHECK);
  });
  it("does nothing, with one activity line, when the login is unknown", async () => {
    const r = rig([root, cmd()], { login: "" });
    await checkFixCommands(r.d);
    expect(r.queued).toEqual([]);
    expect(r.acts).toHaveLength(1);
  });
  it("reports a failed run once, unless its thread has an outcome or it was reported", async () => {
    const failed: ReviewHistoryEntry = { runId: "run-200", source: fixSource("w1", 7, 200), startedAt: "", status: "failed" };
    const a = rig([root, cmd()]);
    a.history.push(failed);
    await checkFixCommands(a.d);
    await checkFixCommands(a.d);
    expect(a.replies.filter((t) => t.includes("failed"))).toHaveLength(1);
    const b = rig([root, cmd(), raw({ id: 300, in_reply_to_id: 100, body: fixMarker(200, "failed", "run-200"), user: { login: ME, type: "User" } })]);
    b.history.push(failed);
    await checkFixCommands(b.d);
    expect(b.replies).toEqual([]);
    const c = rig([root, cmd()]);
    c.history.push(failed);
    c.d.reported.add("run-200");
    await checkFixCommands(c.d);
    expect(c.replies).toEqual([]);
  });
  it("queues and posts nothing when the check was given up", async () => {
    const r = rig([root, cmd()], { alive: () => false });
    await checkFixCommands(r.d);
    expect(r.queued).toEqual([]);
    expect(r.replies).toEqual([]);
  });
  it("queues a command once across two watchers of the repository", async () => {
    const a = rig([root, cmd()]);
    const second = rig([root, cmd()], { extra: { history: () => a.history } });
    await Promise.all([checkFixCommands(a.d), checkFixCommands(second.d)]);
    expect(a.queued.length + second.queued.length).toBe(1);
  });
  it("queues a /fix written by the account gh acts as (a person's own account)", async () => {
    const r = rig([root, cmd({ user: { login: ME, type: "User" } })]);
    await checkFixCommands(r.d);
    expect(r.queued).toEqual(["run-200"]);
    expect(r.writerCalls).toEqual([ME]);
  });
  it("never reads the Foundry's own replies as commands, so the check does not queue its own text", async () => {
    const own = [
      queuedReply(1, "r-1"), doneReply(1, "r-1", HEAD, "/fix the rest"), noChangeReply(1, "r-1", "/fix"), failedReply(1, "r-1"),
      forkReply(1), foundryBranchReply(1),
    ];
    for (const text of own) expect(parseFixCommand(text), text.slice(0, 40)).toBeUndefined();
    const r = rig([root, cmd({ user: { login: ME, type: "User" }, body: own[0] })]);
    await checkFixCommands(r.d);
    expect(r.queued).toEqual([]);
  });
  it("keeps the reply failing from undoing the queue", async () => {
    const r = rig([root, cmd()]);
    r.d.store.replyToReviewComment = async () => { throw new Error("no reply"); };
    await checkFixCommands(r.d);
    await checkFixCommands(r.d);
    expect(r.queued).toEqual(["run-200"]);
  });
});
