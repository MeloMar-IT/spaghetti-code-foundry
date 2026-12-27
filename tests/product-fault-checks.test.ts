import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, type Config } from "../src/config.js";
import type { Comment, RestIssue } from "../src/github.js";
import type { Verdict } from "../src/monitor/guard.js";
import { mergeAlert, type ProductFault } from "../src/product-faults/model.js";
import { readFaultChecks, readFaultVerify, recordVerifyHealthFailure as recordHealthFailure, saveFaultCheck, verifyFile } from "../src/product-faults/store.js";
import { saveFaultStory, listProductFaults } from "../src/product-faults/story-files.js";
import { checkFaultFixes, checkMarker, CLAIM_MS, type VerifyDeps } from "../src/product-faults/verify.js";
import { releaseTagsDir, writeTagRelease, type ClosingRelease } from "../src/release/tag-claims.js";

// The check after the release (#1806) with the real files in a temporary folder and an in-memory story store: no network.

const REPO = "acme/shop";
const SHA = "a".repeat(40);
const MADE = new Date("2026-01-10T00:00:00.000Z");
const STORY_AT = "2026-01-09T00:00:00.000Z";
const GO: Verdict = { go: true };

let tmp: string;
let file: string;
let acts: string[];
let logs: string[];
let left: number;
let issue: RestIssue;
let comments: Comment[];
let calls: string[];

const make = (): ProductFault => mergeAlert([], { repo: REPO, title: "TypeError", frame: "at f (app.js:1:2)", text: "boom" }, new Date("2026-01-01T00:00:00.000Z"), (t) => t).fault;
const FAULT = make();
const at = (hours: number): Date => new Date(MADE.getTime() + hours * 3_600_000);

const writeFaults = (count = 1, lastSeen = "2026-01-05T00:00:00.000Z"): void =>
  writeFileSync(file, JSON.stringify({ version: 1, faults: [{ ...FAULT, count, lastSeen }] }));
const alertAt = (when: string): void => writeFaults(2, when);

const fakeStore = (over: Partial<Record<"comment" | "comments" | "close" | "reopen" | "get", () => Promise<unknown>>> = {}) => () => ({
  get: async () => { calls.push("get"); return (await over.get?.()) ?? issue; },
  comments: async () => { calls.push("comments"); return (await over.comments?.() ?? comments) as Comment[]; },
  comment: async (_n: number, body: string) => {
    calls.push("comment");
    await over.comment?.();
    comments.push({ author: { login: "bot" }, body, createdAt: "x", viewerDidAuthor: true });
    return undefined;
  },
  close: async () => { calls.push("close"); await over.close?.(); issue = { ...issue, state: "closed", state_reason: "completed" }; return issue; },
  reopen: async () => { calls.push("reopen"); await over.reopen?.(); issue = { ...issue, state: "open", state_reason: "reopened" }; return issue; },
});

const release = (madeAt = MADE.toISOString(), closes = [3], sha = SHA): ClosingRelease => ({ sha, rec: { state: "wait", name: "release-2026-01-10", at: madeAt, madeAt, closes } });
let releases: ClosingRelease[];

const cfg = (extra: Record<string, unknown> = {}): Config => ConfigSchema.parse({ product_signals: { repositories: { [REPO]: extra } } });
const deps = (over: Partial<VerifyDeps> = {}): VerifyDeps => ({
  config: () => cfg(), guard: () => GO, policy: () => ({ buildLabel: "build", allowed: true }), signIn: (_r, fn) => fn(),
  act: (m) => acts.push(m), log: (m) => logs.push(m), budget: { left: () => left, spend: (n) => { left -= n; } },
  file, lock: (fn) => fn(), releases: () => releases, store: fakeStore(), timeoutMs: 2000, ...over,
});
const run = (now: Date, over: Partial<VerifyDeps> = {}) => { left = 12; return checkFaultFixes(now, deps(over)); };
const check = () => readFaultChecks(file).get(FAULT.id);
const ours = (kind: "gone" | "back") => comments.filter((c) => c.body.includes(checkMarker(REPO, FAULT.id, SHA, kind))).length;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "product-fault-checks-"));
  file = join(tmp, "product-faults.json");
  acts = [];
  logs = [];
  calls = [];
  comments = [];
  releases = [release()];
  issue = { number: 3, state: "open", title: "t", html_url: "https://example.invalid/3", created_at: STORY_AT, labels: [] };
  writeFaults();
  saveFaultStory(FAULT.id, () => ({ at: STORY_AT, issue: 3 }), MADE, file);
});
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

describe("the chain from a release record to the closed story, with a restart and a recurrence", () => {
  // The release record is written by the release tags' own writer and read by the real reader (no fake release list); the lock and
  // the verify file are the real ones in the temporary data folder. Only GitHub is fake.
  const realDeps = (store: ReturnType<typeof fakeStore>): VerifyDeps => ({
    config: () => cfg(), guard: () => GO, policy: () => ({ buildLabel: "build", allowed: true }), signIn: (_r, fn) => fn(),
    act: (m) => acts.push(m), log: (m) => logs.push(m), budget: { left: () => 12, spend: () => undefined }, file, store, timeoutMs: 2000,
  });
  afterEach(() => rmSync(releaseTagsDir(), { recursive: true, force: true }));

  it("closes the story after the window, with one comment, across a restart; reopens it on a recurrence", async () => {
    writeTagRelease(REPO, SHA, { state: "made", name: "release-2026-01-10", at: STORY_AT, madeAt: MADE.toISOString(), closes: [3] });
    expect(await checkFaultFixes(at(1), realDeps(fakeStore()))).toMatchObject({ started: 1 });
    expect(check()).toMatchObject({ state: "verifying", tag: "release-2026-01-10" });
    // a restart before the window ends: the next process starts nothing twice
    expect(await checkFaultFixes(at(2), realDeps(fakeStore()))).toMatchObject({ started: 0, decided: 0 });
    // GitHub fails when the window ends; the restart finishes the outcome with one comment
    await checkFaultFixes(at(25), realDeps(fakeStore({ comment: async () => { throw new Error("boom"); } })));
    expect(check()).toMatchObject({ state: "gone", problem: expect.any(String) });
    expect(await checkFaultFixes(at(26), realDeps(fakeStore()))).toMatchObject({ done: 1 });
    expect(ours("gone")).toBe(1);
    expect(issue.state).toBe("closed");
    // a recurrence after gone reopens the story with no new release
    writeFaults(2, at(30).toISOString());
    expect(await checkFaultFixes(at(31), realDeps(fakeStore()))).toMatchObject({ done: 1 });
    expect(check()).toMatchObject({ state: "back", by: "alert", done: true });
    expect(ours("back")).toBe(1);
    expect(issue.state).toBe("open");
  });

  it("logs a release whose full list was damaged, read from the real files", async () => {
    writeTagRelease(REPO, SHA, { state: "made", name: "release-2026-01-10", at: STORY_AT, madeAt: MADE.toISOString(), closes: [3, ...Array.from({ length: 149 }, (_, i) => i + 10)] });
    const root = releaseTagsDir();
    const hash = readdirSync(root).find((d) => d !== "state.json") ?? "";
    writeFileSync(join(root, hash, "refs", SHA.slice(0, 2), SHA), "x");
    await checkFaultFixes(at(1), realDeps(fakeStore()));
    expect(logs.filter((l) => l.includes("is damaged"))).toHaveLength(1);
  });
});

describe("a check after the release", () => {
  it("starts verifying with the end of the window 24 hours after the tag, and shows it in the list", async () => {
    expect(await run(at(1))).toMatchObject({ started: 1, done: 0 });
    expect(check()).toMatchObject({ state: "verifying", issue: 3, tag: "release-2026-01-10", until: at(24).toISOString(), hours: 24 });
    expect(listProductFaults(REPO, file).faults[0]).toMatchObject({ state: "verifying", check: { tag: "release-2026-01-10", state: "verifying" } });
    expect(calls).toEqual([]);
  });

  it("logs a release with an unusable full issue list once, however many faults the repository has, and a good one never", async () => {
    const other = mergeAlert([], { repo: REPO, title: "RangeError", frame: "at g (app.js:3:4)", text: "bang" }, new Date("2026-01-01T00:00:00.000Z"), (t) => t).fault;
    writeFileSync(file, JSON.stringify({ version: 1, faults: [{ ...FAULT, count: 1, lastSeen: "2026-01-05T00:00:00.000Z" }, { ...other, count: 1, lastSeen: "2026-01-05T00:00:00.000Z" }] }));
    saveFaultStory(other.id, () => ({ at: STORY_AT, issue: 4 }), MADE, file);
    releases = [{ ...release(MADE.toISOString(), [3, 4]), incomplete: "damaged" }];
    await run(at(1));
    const lines = logs.filter((l) => l.includes("release-2026-01-10"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`${REPO}: the release release-2026-01-10 names more than 100 issues, but its full list is damaged; only the first 100 per list are checked`);
    logs = [];
    releases = [release(MADE.toISOString(), [3, 4])];
    await run(at(2));
    expect(logs.filter((l) => l.includes("names more than 100"))).toEqual([]);
  });

  it("keeps the whole repository, tag and reason in the line for the longest valid names", async () => {
    const tag = `release-${"x".repeat(91)}`;
    releases = [{ ...release(), rec: { ...release().rec, name: tag }, incomplete: "missing" }];
    await run(at(1), { config: () => cfg() });
    const line = logs.find((l) => l.includes("names more than 100"));
    expect(line).toContain(tag);
    expect(line).toContain("its full list is missing; only the first 100 per list are checked");
  });

  it("takes the window of the repository's verify_hours", async () => {
    await run(at(1), { config: () => cfg({ verify_hours: 2 }) });
    expect(check()).toMatchObject({ hours: 2, until: at(2).toISOString() });
  });

  it("starts nothing for a release made before the story, or one that closes another issue", async () => {
    releases = [release("2026-01-08T00:00:00.000Z"), release(MADE.toISOString(), [9], "b".repeat(40))];
    await run(at(1));
    expect(check()).toBeUndefined();
  });

  it("closes the story with one comment that names the window, and posts nothing the second time", async () => {
    await run(at(1));
    const r = await run(at(25));
    expect(r).toMatchObject({ decided: 1, done: 1 });
    expect(check()).toMatchObject({ state: "gone", done: true });
    expect(check()?.claim).toBeUndefined();
    expect(issue.state).toBe("closed");
    expect(ours("gone")).toBe(1);
    expect(comments[0]?.body).toContain("24 hours, from 2026-01-10T00:00:00.000Z to 2026-01-11T00:00:00.000Z");
    expect(listProductFaults(REPO, file).faults[0]?.state).toBe("gone");
    calls = [];
    await run(at(26));
    expect(calls).toEqual([]);
    expect(ours("gone")).toBe(1);
  });

  it("does not post again when the comment is there but the close failed; it only closes", async () => {
    await run(at(1));
    let fail = true;
    await run(at(25), { store: fakeStore({ close: async () => { if (fail) throw new Error("boom"); } }) });
    expect(check()).toMatchObject({ state: "gone", problem: expect.any(String) });
    expect(check()?.done).toBeUndefined();
    expect(ours("gone")).toBe(1);
    fail = false;
    await run(at(26));
    expect(check()?.done).toBe(true);
    expect(check()?.problem).toBeUndefined();
    expect(ours("gone")).toBe(1);
    expect(issue.state).toBe("closed");
  });

  it("reopens the story with a redacted comment when an alert came after the release", async () => {
    issue = { ...issue, state: "closed", state_reason: "completed" };
    await run(at(1));
    writeFaults(2, at(3).toISOString());
    expect(await run(at(4))).toMatchObject({ decided: 1, done: 1 });
    expect(check()).toMatchObject({ state: "back", by: "alert", done: true });
    expect(issue.state).toBe("open");
    expect(ours("back")).toBe(1);
    expect(comments[0]?.body).not.toContain("boom");
    expect(listProductFaults(REPO, file).faults[0]?.state).toBe("open");
    expect(readFileSync(file, "utf8")).toContain('"state":"open"');
  });

  it("is back when an alert arrived between the tag and the first check that noticed the release", async () => {
    writeFaults(2, at(0.5).toISOString());
    await run(at(1));
    expect(check()).toMatchObject({ state: "back", by: "alert" });
  });

  it("is back by a failed health check, and a good one stores nothing", async () => {
    await run(at(1));
    expect(readFaultVerify(file).data.health.size).toBe(0);
    recordHealthFailure(REPO, at(2), file);
    await run(at(3));
    expect(check()).toMatchObject({ state: "back", by: "health", done: true });
    expect(ours("back")).toBe(1);
  });

  it("watches the fault after gone: a recurrence reopens the story with no new release", async () => {
    await run(at(1));
    await run(at(25));
    expect(issue.state).toBe("closed");
    writeFaults(2, at(30).toISOString());
    await run(at(31));
    expect(check()).toMatchObject({ state: "back", done: true });
    expect(issue.state).toBe("open");
    expect(ours("gone")).toBe(1);
    expect(ours("back")).toBe(1);
  });

  it("a newer release starts a new check once the old one is finished", async () => {
    await run(at(1));
    await run(at(25));
    releases = [release(), release(at(40).toISOString(), [3], "c".repeat(40))];
    await run(at(41));
    expect(check()).toMatchObject({ state: "verifying", sha: "c".repeat(40) });
  });

  it("leaves a pending outcome when GitHub fails or the call never answers, and finishes it later with one comment", async () => {
    await run(at(1));
    await run(at(25), { store: fakeStore({ comment: async () => { throw new Error("boom"); } }) });
    expect(check()).toMatchObject({ state: "gone", problem: expect.any(String) });
    await run(at(26), { store: fakeStore({ comments: () => new Promise(() => undefined) }), timeoutMs: 10 });
    expect(check()?.done).toBeUndefined();
    expect(logs.join("\n")).toContain("timed out");
    await run(at(27));
    expect(check()?.done).toBe(true);
    expect(ours("gone")).toBe(1);
  });

  it("holds a reopen while the guard is off, and does not hold a close", async () => {
    await run(at(1));
    await run(at(25), { guard: () => ({ go: false, reason: "breaker", note: "off" }) });
    expect(check()?.done).toBe(true); // a close does not wait for the guard
    writeFaults(2, at(30).toISOString());
    await run(at(31), { guard: () => ({ go: false, reason: "breaker", note: "off" }) });
    expect(check()).toMatchObject({ state: "back", problem: expect.any(String) });
    expect(check()?.done).toBeUndefined();
    expect(issue.state).toBe("closed");
    await run(at(32));
    expect(issue.state).toBe("open");
    expect(check()?.done).toBe(true);
  });

  it("writes nothing when there is no sign-in or no watcher", async () => {
    await run(at(1));
    await run(at(25), { signIn: async () => { throw new Error("no eligible sign-in"); } });
    expect(check()?.done).toBeUndefined();
    expect(calls).toEqual([]);
    await run(at(26), { policy: () => ({ allowed: true }) });
    expect(check()).toMatchObject({ problem: expect.any(String) });
    expect(calls).toEqual([]);
    await run(at(27));
    expect(check()?.done).toBe(true);
  });

  it("skips an outcome whose claim another process holds, and takes over an expired one", async () => {
    await run(at(1));
    await run(at(25), { guard: () => ({ go: false, reason: "breaker", note: "off" }), policy: () => ({ allowed: true }) }); // decided, not finished
    saveFaultCheck(FAULT.id, (c) => (c ? { ...c, claim: { id: "other", until: new Date(at(25).getTime() + CLAIM_MS).toISOString() } } : undefined), at(25), file);
    await run(at(25.01));
    expect(calls).toEqual([]);
    expect(check()?.claim?.id).toBe("other");
    await run(new Date(at(25).getTime() + CLAIM_MS + 1000));
    expect(check()?.done).toBe(true);
  });

  it("makes one comment when two passes run at the same time", async () => {
    await run(at(1));
    // Pass one waits inside its GitHub call (holding the claim) until the test lets it go; no timer is involved.
    let reached!: () => void;
    const inCall = new Promise<void>((r) => { reached = r; });
    let letGo!: () => void;
    const gate = new Promise<void>((r) => { letGo = r; });
    left = 12;
    const a = checkFaultFixes(at(25), deps({ store: fakeStore({ comments: async () => { reached(); await gate; return []; } }), claimId: () => "one" }));
    await inCall;
    left = 12;
    await checkFaultFixes(at(25), deps({ store: fakeStore(), claimId: () => "two" }));
    expect(ours("gone")).toBe(0);
    letGo();
    await a;
    expect(ours("gone")).toBe(1);
    expect(check()?.done).toBe(true);
  });

  it("takes the claim from the time under the lock, not the start of the check", async () => {
    await run(at(1));
    const late = at(25).getTime() + 10 * 60_000;
    let reached!: () => void;
    const inCall = new Promise<void>((r) => { reached = r; });
    let letGo!: () => void;
    const gate = new Promise<void>((r) => { letGo = r; });
    let until = 0;
    left = 12;
    const a = checkFaultFixes(at(25), deps({ clock: () => new Date(late), claimId: () => "one", store: fakeStore({ comments: async () => { until = Date.parse(check()?.claim?.until ?? ""); reached(); await gate; return []; } }) }));
    await inCall;
    expect(until).toBe(late + CLAIM_MS);
    left = 12;
    await checkFaultFixes(at(25), deps({ clock: () => new Date(late + 60_000), claimId: () => "two" }));
    expect(ours("gone")).toBe(0);
    expect(check()?.claim?.id).toBe("one");
    letGo();
    await a;
    expect(ours("gone")).toBe(1);
    expect(check()?.done).toBe(true);
  });

  it("renews the claim before each write, so a slow call does not let another process in", async () => {
    await run(at(1));
    let t = at(25).getTime();
    let until = 0;
    left = 12;
    await checkFaultFixes(at(25), deps({
      clock: () => new Date(t),
      claimId: () => "one",
      store: fakeStore({
        get: async () => { t += CLAIM_MS + 60_000; return undefined; },
        comment: async () => {
          until = Date.parse(check()?.claim?.until ?? "");
          left = 12;
          await checkFaultFixes(at(25), deps({ clock: () => new Date(t), claimId: () => "two", store: fakeStore() }));
        },
      }),
    }));
    expect(until).toBe(t + CLAIM_MS);
    expect(ours("gone")).toBe(1);
    expect(check()?.done).toBe(true);
  });

  it("cancels before a write when its claim was taken over meanwhile", async () => {
    await run(at(1));
    const far = new Date(at(25).getTime() + 3_600_000).toISOString();
    await run(at(25), {
      store: fakeStore({ comments: async () => { saveFaultCheck(FAULT.id, (c) => (c ? { ...c, claim: { id: "other", until: far } } : undefined), at(25), file); return []; } }),
    });
    expect(calls).not.toContain("comment");
    expect(calls).not.toContain("close");
    expect(ours("gone")).toBe(0);
    expect(check()?.claim?.id).toBe("other");
  });

  it("dates a snapshot when its counts are read, not when the monitor's check began: an alert of the release is not hidden", async () => {
    // The monitor's check began before the release; slow work before this step let an alert come in after it. The release record
    // is not visible yet, so this pass only takes the snapshot.
    writeFaults(2, at(0.5).toISOString());
    await run(at(-1), { releases: () => [], clock: () => at(1) });
    expect(readFaultVerify(file).data.snaps.get(FAULT.id)?.[0]?.at).toBe(at(1).toISOString());
    await run(at(2), { clock: () => at(2) });
    expect(check()).toMatchObject({ state: "back", by: "alert" });
  });

  it("keeps the checks and snapshots when the fault file is broken or partly damaged and a health failure is noted", async () => {
    await run(at(1));
    expect(check()).toBeDefined();
    writeFileSync(file, "{not json");
    recordHealthFailure(REPO, at(2), file);
    expect(readFaultChecks(file).get(FAULT.id)).toMatchObject({ state: "verifying" });
    expect(readFaultVerify(file).data.snaps.has(FAULT.id)).toBe(true);
    expect(readFaultVerify(file).data.health.get(REPO)?.count).toBe(1);
    writeFileSync(file, JSON.stringify({ version: 1, faults: [{ id: "bad" }] }));
    recordHealthFailure(REPO, at(3), file);
    expect(readFaultChecks(file).get(FAULT.id)).toBeDefined();
    expect(readFaultVerify(file).data.health.get(REPO)?.count).toBe(2);
  });

  it("a newer release replaces a pending outcome that never finished, and that outcome posts nothing", async () => {
    await run(at(1));
    await run(at(25), { store: fakeStore({ comment: async () => { throw new Error("boom"); } }) });
    expect(check()).toMatchObject({ state: "gone", problem: expect.any(String) });
    releases = [release(), release(at(40).toISOString(), [3], "c".repeat(40))];
    await run(at(41));
    expect(check()).toMatchObject({ state: "verifying", sha: "c".repeat(40) });
    expect(ours("gone")).toBe(0);
    expect(issue.state).toBe("open");
  });

  it("a release that arrives during an awaited call cancels the outcome; the next pass checks against it", async () => {
    await run(at(1));
    await run(at(25), { store: fakeStore({ comments: async () => { releases = [release(), release(at(30).toISOString(), [3], "c".repeat(40))]; return []; } }) });
    expect(check()?.done).toBeUndefined();
    expect(calls).not.toContain("close");
    expect(ours("gone")).toBe(0);
    expect(issue.state).toBe("open");
    await run(at(31));
    expect(check()).toMatchObject({ state: "verifying", sha: "c".repeat(40) });
  });

  it("a fault that cannot get its outcome does not keep a later fault waiting: the oldest attempt goes first", async () => {
    const other = (n: number) => mergeAlert([], { repo: "acme/blocked", title: `Blocked ${n}`, frame: "", text: "x" }, new Date("2026-01-01T00:00:00.000Z"), (t) => t).fault;
    // three faults in a repository without a watcher come first in the file; the good one is last
    const blocked = [1, 2, 3].map((n) => ({ ...other(n), id: `${n}`.padStart(64, "c") }));
    writeFileSync(file, JSON.stringify({ version: 1, faults: [...blocked, { ...FAULT, count: 1, lastSeen: "2026-01-05T00:00:00.000Z" }] }));
    blocked.forEach((f, n) => saveFaultStory(f.id, () => ({ at: STORY_AT, issue: 21 + n }), MADE, file));
    releases = [release(MADE.toISOString(), [3, 21, 22, 23])];
    const both = ConfigSchema.parse({ product_signals: { repositories: { [REPO]: {}, "acme/blocked": {} } } });
    const policy = (r: string) => ({ buildLabel: r === REPO ? "build" : undefined, allowed: true });
    await run(at(1), { config: () => both, policy });
    await run(at(25), { config: () => both, policy });
    expect(check()?.done).toBeUndefined(); // the three blocked ones used this pass's outcome slots
    await run(at(26), { config: () => both, policy });
    expect(check()?.done).toBe(true);
    expect(readFaultChecks(file).get(blocked[0]!.id)?.problem).toContain("watcher");
  });

  it("cancels the close when an alert arrives during a GitHub call, and reopens at the next pass", async () => {
    await run(at(1));
    await run(at(25), { store: fakeStore({ comments: async () => { alertAt(at(25.1).toISOString()); return []; } }) });
    expect(check()?.done).toBeUndefined();
    expect(issue.state).toBe("open");
    expect(calls).not.toContain("close");
    await run(at(26));
    expect(check()).toMatchObject({ state: "back", done: true });
    expect(ours("back")).toBe(1);
    expect(issue.state).toBe("open");
  });

  it("tries nothing with fewer than 4 calls left, and finishes at most 3 outcomes", async () => {
    await run(at(1));
    left = 3;
    await checkFaultFixes(at(25), deps());
    expect(calls).toEqual([]);
    expect(check()?.state).toBe("gone");
    expect(left).toBe(3);
  });

  it("an unreadable verify file means no checks, and a damaged one is kept before it is written over", async () => {
    await run(at(1));
    writeFileSync(verifyFile(file), "{not json");
    expect(readFaultChecks(file).size).toBe(0);
    expect(listProductFaults(REPO, file).faults[0]?.state).toBe("open");
    await run(at(2));
    expect(check()).toMatchObject({ state: "verifying" });
  });
});
