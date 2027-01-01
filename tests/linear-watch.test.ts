import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, RepoWatcherSchema, WatcherSchema } from "../src/config.js";
import { answerWaitKey } from "../src/engine/runner.js";
import type { RunSummary } from "../src/engine/state.js";
import { approvalCommands, approvalPost, spentKey, spentOf } from "../src/queue/jira-approvals.js";
import { interruptedLockKey } from "../src/queue/interrupted-runs.js";
import {
  JIRA_TRACKER, LINEAR_TRACKER, ignoredKey, ignoredLine, jiraAnswerText, jiraCommentRef, jiraLockKey, jiraMarker, noteKey, notableId, pendingNotes,
  pendingRef, rejectedOf, trackerCommentRef, trackerLockKey, trackerMarker, trackerOf, unnoted, withRejected,
} from "../src/queue/jira-replies.js";
import { linearPostsFile, openTrackerPostLog, postsWanted, trackerRunSource, trackerRuns, trackerTrigger, jiraRunSource, jiraRuns } from "../src/queue/jira-watch.js";
import { loadWatcherFlow } from "../src/queue/watcher.js";
import type { WorkComment } from "../src/work-sources/contract.js";

// The tracker-neutral parts of the Jira base, with the Linear tracker (#1747): the strings, the comment ids that are UUIDs, the config.
const U1 = "00000002-0000-4000-8000-000000000001";
const U2 = "00000002-0000-4000-8000-000000000002";
const U3 = "00000002-0000-4000-8000-000000000003";
const comment = (id: string, over: Partial<WorkComment> = {}): WorkComment => ({ id, author: "Ann", body: "text", createdAt: "2026-01-01T10:00:00.000Z", mine: false, ...over });

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "linear-watch-unit-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("the tracker strings", () => {
  it("gives the exact Linear strings, and the old Jira ones through the jira wrappers", () => {
    expect(trackerMarker(LINEAR_TRACKER, "r1", "ENG-3", "done")).toBe("<!-- claude-factory run=r1 linear=ENG-3 post=done -->");
    expect(trackerLockKey(LINEAR_TRACKER, "o/r", 3)).toBe("o/r#linear:3");
    expect(trackerCommentRef(LINEAR_TRACKER, 3, U1)).toBe(`linear#3:${U1}`);
    expect(trackerRunSource(LINEAR_TRACKER, "w", 3)).toBe("watcher w linear #3");
    expect(jiraMarker("r1", "PROJ-3", "done")).toBe("<!-- claude-factory run=r1 jira=PROJ-3 post=done -->");
    expect(jiraLockKey("o/r", 3)).toBe("o/r#jira:3");
    expect(jiraCommentRef(3, "77")).toBe("jira#3:77");
    expect(jiraRunSource("w", 3)).toBe("watcher w jira #3");
    expect(trackerOf("linear")).toBe(LINEAR_TRACKER);
    expect(trackerOf("jira")).toBe(JIRA_TRACKER);
    expect(trackerOf("issues")).toBeUndefined();
  });

  it("reads only the runs of its own tracker", () => {
    const brief = (runId: string, source: string) => ({ runId, source, status: "succeeded", startedAt: "s", updatedAt: "u" });
    const found = [brief("a", "watcher w1 linear #1"), brief("b", "watcher w1 jira #2")];
    const s = {
      runsMatching: (match: (b: never) => boolean) => ({ found: found.filter((b) => match(b as never)) as never, unreadable: 0 }),
      queue: () => ({ pending: [{ runId: "c", source: "watcher w1 linear #3" }, { runId: "d", source: "watcher w1 jira #4" }], active: [] }) as never,
    };
    expect(trackerRuns(LINEAR_TRACKER, s as never).runs.map((r) => [r.runId, r.ticketId])).toEqual([["a", 1], ["c", 3]]);
    expect(jiraRuns(s as never).runs.map((r) => [r.runId, r.ticketId])).toEqual([["b", 2], ["d", 4]]);
  });

  it("says issue and Linear user for Linear, and ticket and Jira account for Jira", () => {
    const waiting = { runId: "r1", status: "waiting", waiting: { message: "ok?" }, resumes: 0, history: [] } as unknown as RunSummary;
    expect(approvalPost(waiting, undefined, LINEAR_TRACKER)?.body).toContain("on this issue");
    expect(approvalPost(waiting, undefined, LINEAR_TRACKER)?.body).toContain("whose Linear user is mapped");
    expect(approvalPost(waiting)?.body).toContain("on this ticket");
    expect(approvalPost(waiting)?.body).toContain("whose Jira account is mapped");
    const ref = { runId: "r1", watcherId: "w", ticketId: 1, status: "running" as const, archived: false, interrupted: false };
    expect(postsWanted(ref, undefined, undefined, LINEAR_TRACKER)[0]?.body).toContain("started work on this issue");
    expect(postsWanted(ref, undefined)[0]?.body).toContain("started work on this ticket");
    expect(ignoredLine("unmapped", U1, LINEAR_TRACKER)).toBe(`· Linear: a comment by a person who is not mapped to a Foundry account was ignored (comment ${U1})`);
    expect(ignoredLine("not-owner", "5")).toBe("· Jira: a comment by a person who may not answer this run was ignored (comment 5)");
    expect(jiraAnswerText([{ comment: comment("1"), person: { userId: "u", name: "Ann", mayApprove: async () => true } }], LINEAR_TRACKER)).toContain("(Linear)");
  });

  it("asks by the label or by the assignee of its own tracker", () => {
    expect(trackerTrigger(LINEAR_TRACKER, { label: "factory", linear_assignee: "abc-1" })).toBe("assignee:abc-1");
    expect(trackerTrigger(LINEAR_TRACKER, { label: "two words", jira_assignee: "other" })).toBe("two words");
    expect(trackerTrigger(JIRA_TRACKER, { label: "factory", jira_assignee: "acct-1" })).toBe("assignee:acct-1");
  });

  it("keeps the Linear post log in its own strict file, and the Jira one as before", () => {
    expect(linearPostsFile("w 1")).toMatch(/linear-posts[\\/]w%201\.json$/);
    expect(openTrackerPostLog(LINEAR_TRACKER, "w-unit-1")).toBeDefined();
  });
});

describe("comment ids that are not numbers", () => {
  it("accepts UUIDs for Linear and numbers for Jira, and nothing with a colon or over 64 characters", () => {
    expect(notableId(LINEAR_TRACKER, U1)).toBe(true);
    expect(notableId(LINEAR_TRACKER, "a:b")).toBe(false);
    expect(notableId(LINEAR_TRACKER, "x".repeat(65))).toBe(false);
    expect(notableId(JIRA_TRACKER, U1)).toBe(false);
    expect(notableId(JIRA_TRACKER, "123")).toBe(true);
  });

  it("notes each UUID once, by its exact key, in the order given", () => {
    const list = [comment(U2), comment(U1), comment("bad:id"), comment(U3)];
    expect(unnoted(LINEAR_TRACKER, list, []).map((c) => c.id)).toEqual([U2, U1, U3]);
    expect(unnoted(LINEAR_TRACKER, list, [ignoredKey(U1), ignoredKey(U3)]).map((c) => c.id)).toEqual([U2]);
    // Jira: one watermark covers every id below it
    expect(unnoted(JIRA_TRACKER, [comment("5"), comment("9")], ["ignored:5"]).map((c) => c.id)).toEqual(["9"]);
  });

  it("reads a note key of a UUID, and still one of a number", () => {
    const keys = [noteKey(U1, "unmapped", 12), noteKey("7", "not-owner", 3), "note:a:b:c"];
    expect(pendingNotes(keys)).toEqual([
      { key: keys[0], commentId: U1, kind: "unmapped", offset: 12 },
      { key: keys[1], commentId: "7", kind: "not-owner", offset: 3 },
    ]);
  });

  it("finds the saved answer of a Linear issue only under its own prefix", () => {
    const base = { runId: "r", status: "stopped", resumes: 1, history: [{ id: "ask_for_info", type: "claude", visit: 1, ok: true, output: "?" }] };
    const run = { ...base, answers: [{ text: "t", by: "u", round: answerWaitKey(base as unknown as RunSummary), comments: [`linear#4:${U1}`] }] } as unknown as RunSummary;
    expect(pendingRef(run, 4, LINEAR_TRACKER)).toBe(`linear#4:${U1}`);
    expect(pendingRef(run, 4, LINEAR_TRACKER)).not.toBeUndefined();
    expect(pendingRef(run, 4)).toBeUndefined(); // a Jira prefix does not match
    expect(pendingRef(run, 5, LINEAR_TRACKER)).toBeUndefined(); // another issue
  });

  it("rejects exactly the UUIDs that were rejected", () => {
    const keys = withRejected([], [U1, U2], [U1, U2, U3]);
    const rejected = rejectedOf(keys);
    expect(rejected(U1)).toBe(true);
    expect(rejected(U2)).toBe(true);
    expect(rejected(U3)).toBe(false);
  });

  it("uses an exact denied or ignored key as spent, and a mark for Jira", () => {
    const spent = spentOf(LINEAR_TRACKER, [spentKey(U1), ignoredKey(U2)]);
    expect([spent(U1), spent(U2), spent(U3)]).toEqual([true, true, false]);
    const jira = spentOf(JIRA_TRACKER, [spentKey("10")]);
    expect([jira("9"), jira("10"), jira("11")]).toEqual([true, true, false]);
  });

  it("keeps the order of time for UUID approval commands, skips spent ones and drops none for not being numbers", () => {
    const marker = trackerMarker(LINEAR_TRACKER, "r1", "ENG-1", "approval-0");
    const asked = comment("00000002-0000-4000-8000-0000000000ff", { mine: true, body: `waits ${marker}`, createdAt: "2026-01-01T09:00:00.000Z" });
    const comments = [
      asked,
      comment(U3, { body: "/reject no", createdAt: "2026-01-01T10:00:00.000Z" }),
      comment(U1, { body: "/approve yes", createdAt: "2026-01-01T11:00:00.000Z" }),
      comment(U2, { body: "/approve spent", createdAt: "2026-01-01T12:00:00.000Z" }),
    ];
    const cmds = approvalCommands(comments, marker, spentOf(LINEAR_TRACKER, [spentKey(U2)]), (id) => trackerMarker(LINEAR_TRACKER, "r1", "ENG-1", `denied-${id}`), LINEAR_TRACKER);
    expect(cmds.map((c) => [c.comment.id, c.approved])).toEqual([[U3, false], [U1, true]]);
    // the same comments are dropped for Jira: their ids are not numbers
    expect(approvalCommands(comments, marker, undefined, () => "x")).toEqual([]);
  });
});

describe("config and flow", () => {
  const base = { id: "l", source: "linear", github_repo: "acme/app" };
  it("accepts a label (with spaces) or an assignee, and refuses the Linear keys on other sources", () => {
    expect(WatcherSchema.safeParse({ ...base, label: "Foundry go" }).success).toBe(true);
    expect(WatcherSchema.safeParse({ ...base, linear_assignee: "00000006-0000-4000-8000-000000000002" }).success).toBe(true);
    expect(WatcherSchema.safeParse({ ...base, linear_transitions: { started: "In Progress", done: "Done" } }).success).toBe(true);
    expect(WatcherSchema.safeParse({ ...base, label: "bad\u0007label" }).success).toBe(false);
    expect(WatcherSchema.safeParse({ id: "j", source: "jira", github_repo: "acme/app", linear_assignee: "abc" }).success).toBe(false);
    expect(WatcherSchema.safeParse({ id: "i", source: "issues", github_repo: "acme/app", linear_transitions: { done: "Done" } }).success).toBe(false);
    expect(WatcherSchema.safeParse({ id: "l2", source: "linear", github_repo: "acme/app", jira_assignee: "abc" }).success).toBe(false);
    expect(ConfigSchema.safeParse({ watchers: [{ ...base, label: "factory" }] }).success).toBe(true);
  });

  it("is refused by the repository watcher schema, runs jira-story, and resumes under the issue lock", () => {
    expect(RepoWatcherSchema.safeParse({ id: "l", source: "linear" }).success).toBe(false);
    expect(RepoWatcherSchema.safeParse({ id: "l", linear_assignee: "abc" }).success).toBe(false);
    expect(loadWatcherFlow({ flow: "default", source: "linear" }, join(dir, "repo")).name).toBe("jira-story");
    expect(interruptedLockKey("w", "o/r", { source: "watcher w linear #5", vars: { linear_issue: "5" } })).toBe("o/r#linear:5");
    expect(interruptedLockKey("w", "o/r", { source: "watcher w linear #5", vars: {} })).toBeUndefined();
    expect(interruptedLockKey("w", "o/r", { source: "watcher w jira #5", vars: { jira_issue: "5" } })).toBe("o/r#jira:5");
  });
});
