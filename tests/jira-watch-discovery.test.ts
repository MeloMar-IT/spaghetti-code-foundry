import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createJiraSource, parseJiraOptions } from "../plugins/jira/jira-plugin.js";
import {
  JIRA_READ_FAILS_PER_CHECK, JIRA_READ_RETRY_MAX, JIRA_RETRY_BASE_MS, JIRA_START_PHASE_MS, JiraPostLog, checkJira, noteReadFailure,
  type JiraCheckDeps, type JiraRunRef,
} from "../src/queue/jira-watch.js";
import { disposeWorkSources, isAfterCursor, suppliedWorkSource, supplyWorkSource, type WorkCursor, type WorkItem, type WorkSourceHandle } from "../src/work-sources/contract.js";
import { fakeJira } from "./fixtures/fake-jira.js";

// Unit tests of the discovery part of checkJira: an in-memory work source (a list in the order of creation), an injected clock,
// no network and no waits. The real chain is in jira-watch-cursor-chain.test.ts.

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "jira-discovery-"));
});
afterEach(() => {
  disposeWorkSources("jira-discovery-test");
  rmSync(dir, { recursive: true, force: true });
});

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
const ticket = (id: number, createdAt: string = at(id)): WorkItem => ({ id, title: `PROJ-${id}: Task ${id}`, body: "", statuses: ["factory"], state: "open", createdAt });
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => ticket(from + i));
const nope = () => Promise.reject(new Error("not used here"));

interface Hooks {
  /** Called at each read; may advance the clock or throw. Answer `closed` to give a closed ticket. */
  onRead?: (id: number) => { closed?: boolean } | undefined;
}

function world(items: WorkItem[], o: { hooks?: Hooks; maxPerTick?: number; runsFor?: number[]; wrap?: (h: WorkSourceHandle) => WorkSourceHandle } = {}) {
  const lists: (WorkCursor | undefined)[] = [];
  const reads: number[] = [];
  const clock = { t: 0 };
  const base: WorkSourceHandle = {
    name: "jira", plugin: "test",
    listOpen: (_s, limit, after) => {
      lists.push(after);
      return Promise.resolve(items.filter((it) => after === undefined || isAfterCursor(it, after)).slice(0, limit));
    },
    read: (id) => {
      reads.push(id);
      const hit = o.hooks?.onRead?.(id);
      const it = items.find((x) => x.id === id);
      return Promise.resolve(it ? { item: { ...it, state: hit?.closed ? "closed" : "open" }, comments: [] } : null);
    },
    postComment: nope, editComment: nope, addStatus: nope, removeStatus: nope, isClosed: nope,
    create: nope, edit: nope, close: nope, reopen: nope,
  };
  const source = o.wrap ? o.wrap(base) : base;
  const runs: JiraRunRef[] = [];
  const run = (ticketId: number, runId: string): JiraRunRef => ({ runId, watcherId: "other", ticketId, status: "succeeded", archived: false, interrupted: false, updatedAt: "u" });
  for (const id of o.runsFor ?? []) runs.push(run(id, `old-${id}`));
  const started: number[] = [];
  const acts: string[] = [];
  const deps = (over: Partial<JiraCheckDeps> = {}): JiraCheckDeps => ({
    source, watcherId: "w1", repo: "acme/app", trigger: "factory", excludeLabels: [], maxPerTick: o.maxPerTick ?? 5,
    runs: () => ({ runs, unreadable: 0 }),
    getRun: () => undefined,
    isLocked: () => false,
    holdReason: () => undefined,
    start: (x) => {
      started.push(x.ticketId);
      runs.push(run(x.ticketId, `new-${x.ticketId}`));
      return `run-${x.ticketId}`;
    },
    posts: new JiraPostLog(join(dir, "posts.json")), seen: new Map(), retry: new Map(), readRetry: new Map(), discovery: {},
    act: (m) => acts.push(m), actOnce: (m) => { if (!acts.includes(m)) acts.push(m); },
    runLink: () => undefined, alive: () => true, now: () => clock.t,
    ...over,
  });
  return { lists, reads, clock, started, acts, deps };
}
/** One check; a check whose reads failed rejects, which these tests do not care about. */
const run = (d: JiraCheckDeps) => checkJira(d).catch((e: unknown) => (e instanceof Error && /could not be read/.test(e.message) ? undefined : Promise.reject(e)));

describe("discovery beyond the oldest 800 tickets", () => {
  it("starts ticket 801 when tickets 1 to 800 have runs, without the message that later tickets wait", async () => {
    const w = world(range(1, 900), { maxPerTick: 1, runsFor: range(1, 800).map((t) => t.id) });
    await checkJira(w.deps());
    expect(w.started).toEqual([801]);
    expect(w.acts.some((a) => a.includes("later tickets wait"))).toBe(false);
  });

  it("saves the cursor at ticket 1600, and starts ticket 1601 at the second check", async () => {
    const w = world(range(1, 1700), { maxPerTick: 1, runsFor: range(1, 1600).map((t) => t.id) });
    const d = w.deps();
    await checkJira(d);
    expect(w.started).toEqual([]);
    expect(d.discovery.after?.createdAt).toBe(at(1600));
    expect(d.discovery.after?.ids).toEqual([1600]);
    await checkJira(d);
    expect(w.started).toEqual([1601]);
  });

  it("reaches every ticket of a group that shares one time across the boundary, once", async () => {
    // 850 tickets with one creation time (ids in a shuffled order), then 50 later ones
    const tied = Array.from({ length: 850 }, (_, i) => ticket(((i * 331) % 850) + 1, at(1)));
    const items = [...tied, ...range(851, 900).map((t) => ticket(t.id, at(t.id)))];
    const w = world(items, { maxPerTick: 100 });
    const d = w.deps();
    for (let i = 0; i < 15 && w.started.length < 900; i++) await checkJira(d);
    expect(new Set(w.started).size).toBe(900);
    expect(w.started).toHaveLength(900);
  });

  it("goes on from the last ticket of a short page, and clears the cursor on an empty page", async () => {
    const w = world(range(1, 900), { runsFor: range(1, 900).map((t) => t.id) });
    const d = w.deps({ discovery: { after: { createdAt: at(850), ids: [850] } } });
    await checkJira(d);
    expect(w.started).toEqual([]);
    expect(d.discovery.after?.createdAt).toBe(at(900));
    await checkJira(d);
    expect(d.discovery.after).toBeUndefined();
  });

  it("replaces a saved cursor that is older than the 800th ticket", async () => {
    const w = world(range(1, 900), { maxPerTick: 1, runsFor: range(1, 800).map((t) => t.id) });
    const d = w.deps({ discovery: { after: { createdAt: at(100), ids: [100] } } });
    await checkJira(d);
    expect(w.started).toEqual([801]);
    expect(w.lists.at(-1)?.createdAt).toBe(at(800));
  });

  it("goes back to the oldest tickets after more than the allowed ids share one time", async () => {
    const w = world(Array.from({ length: 2000 }, (_, i) => ticket(i + 1, at(1))), { runsFor: range(1, 2000).map((t) => t.id) });
    const d = w.deps();
    await checkJira(d);
    await checkJira(d);
    expect(w.acts.filter((a) => a.includes("share one creation time"))).toHaveLength(1);
    expect(d.discovery.after).toBeUndefined();
  });

  it("falls back to the oldest tickets, says so once, and clears the cursor when the source drops the cursor", async () => {
    const w = world(range(1, 900), { runsFor: range(1, 900).map((t) => t.id), wrap: (h) => ({ ...h, listOpen: (s, n) => h.listOpen(s, n) }) });
    const d = w.deps({ discovery: { after: { createdAt: at(500), ids: [500] } } });
    await checkJira(d);
    await checkJira(d);
    expect(w.started).toEqual([]);
    expect(w.acts.filter((a) => a.includes("later tickets wait"))).toHaveLength(1);
    expect(d.discovery.after).toBeUndefined();
  });

  it("falls back the same way when the tickets have no creation time", async () => {
    const items = range(1, 900).map((t) => ({ ...t, createdAt: undefined }));
    const w = world(items, { runsFor: items.map((t) => t.id) });
    const d = w.deps();
    await checkJira(d);
    expect(w.acts.filter((a) => a.includes("later tickets wait"))).toHaveLength(1);
    expect(d.discovery.after).toBeUndefined();
  });

  it("writes nothing when the check was given up after the list after the cursor", async () => {
    let gone = false;
    const w = world(range(1, 900), { runsFor: range(1, 900).map((t) => t.id), wrap: (h) => ({ ...h, listOpen: async (s, n, a) => { const r = await h.listOpen(s, n, a); if (a) gone = true; return r; } }) });
    const saved = { createdAt: at(10), ids: [10] };
    const d = w.deps({ alive: () => !gone, discovery: { after: saved } });
    await expect(checkJira(d)).rejects.toThrow("given up");
    expect(d.discovery.after).toBe(saved);
  });
});

describe("reading tickets that failed before", () => {
  it("waits 1 minute after a failed read, then twice as long, and forgets a ticket that reads well", async () => {
    let broken = true;
    const clock = { t: 0 };
    const w = world([ticket(1)], { hooks: { onRead: () => { if (broken) throw new Error("Jira did not answer"); return undefined; } } });
    const d = w.deps({ now: () => clock.t });
    await run(d);
    expect(d.readRetry.get(1)).toEqual({ n: 1, until: JIRA_RETRY_BASE_MS });
    clock.t = 30_000;
    await run(d);
    expect(w.reads).toEqual([1]); // still waiting
    clock.t = 61_000;
    await run(d);
    expect(w.reads).toEqual([1, 1]);
    expect(d.readRetry.get(1)).toEqual({ n: 2, until: 61_000 + 2 * JIRA_RETRY_BASE_MS });
    broken = false;
    clock.t = 61_000 + 2 * JIRA_RETRY_BASE_MS;
    await run(d);
    expect(w.started).toEqual([1]);
    expect(d.readRetry.has(1)).toBe(false);
  });

  it("makes at most 3 reads of tickets that failed before, and still starts the healthy one", async () => {
    const w = world([...range(1, 20), ticket(21)], { hooks: { onRead: (id) => { if (id <= 20) throw new Error("Jira did not answer"); return undefined; } } });
    const readRetry = new Map(range(1, 20).map((t) => [t.id, { n: 1, until: 0 }] as const));
    const d = w.deps({ readRetry, now: () => 1000 });
    await run(d);
    expect(w.reads.filter((id) => id <= 20)).toHaveLength(JIRA_READ_FAILS_PER_CHECK);
    expect(w.started).toEqual([21]);
  });

  it("stops reading when the time for reads is used up, says so once, leaves the cursor, and gets to the healthy ticket later", async () => {
    const w = world([...range(1, 10), ticket(11)], { maxPerTick: 1, hooks: { onRead: (id) => { w.clock.t += 60_000; if (id <= 10) throw new Error("Jira did not answer"); return undefined; } } });
    const saved = { createdAt: at(5), ids: [5] };
    const d = w.deps({ now: () => w.clock.t, discovery: { after: saved } });
    await run(d);
    expect(w.reads).toHaveLength(JIRA_START_PHASE_MS / 60_000);
    expect(w.acts.filter((a) => a.includes("time for reading tickets"))).toHaveLength(1);
    expect(d.discovery.after).toBe(saved);
    for (let i = 0; i < 40 && w.started.length === 0; i++) await run(d);
    expect(w.started).toEqual([11]);
    expect(w.acts.filter((a) => a.includes("time for reading tickets"))).toHaveLength(1);
  });

  it("never starts a read at or after the end of the whole check", async () => {
    const w = world(range(1, 5), { hooks: { onRead: () => { w.clock.t += 60_000; return { closed: true }; } } });
    const d = w.deps({ now: () => w.clock.t, deadline: 100_000 });
    await checkJira(d);
    expect(w.reads).toEqual([1, 2]); // reads at 0 and 60 s; at 120 s the check is over
    expect(w.acts.filter((a) => a.includes("time for reading tickets"))).toHaveLength(1);
  });

  it("writes no wait when the check was given up during the read", async () => {
    let gone = false;
    const w = world([ticket(1)], { hooks: { onRead: () => { gone = true; throw new Error("Jira did not answer"); } } });
    const d = w.deps({ alive: () => !gone });
    await expect(checkJira(d)).rejects.toThrow("given up");
    expect(d.readRetry.size).toBe(0);
  });

  it("keeps at most JIRA_READ_RETRY_MAX tickets and drops the oldest entry first", () => {
    const m = new Map<number, { n: number; until: number }>();
    for (let i = 1; i <= JIRA_READ_RETRY_MAX + 5; i++) noteReadFailure(m, i, 0);
    expect(m.size).toBe(JIRA_READ_RETRY_MAX);
    expect(m.has(1)).toBe(false);
    expect(m.has(JIRA_READ_RETRY_MAX + 5)).toBe(true);
    noteReadFailure(m, 100, 5);
    expect(m.get(100)).toEqual({ n: 2, until: 5 + 2 * JIRA_RETRY_BASE_MS });
    expect(m.size).toBe(JIRA_READ_RETRY_MAX);
  });

  it("caps the wait at 1 hour", () => {
    const m = new Map<number, { n: number; until: number }>();
    for (let i = 0; i < 20; i++) noteReadFailure(m, 7, 0);
    expect(m.get(7)).toEqual({ n: 20, until: 3_600_000 });
  });
});

describe("a label that looks like a status (finding 2 of the review of #1852)", () => {
  const SITE = "https://example.invalid";
  const OPTS = { site: SITE, email: "bot@example.invalid", token_secret: "jira-api-token", project: "PROJ", status_in_progress: "In Progress", status_done: "Done" };

  it("leaves no label, does not move the status and records no transition, also when a read fails after the label was taken away", async () => {
    const fake = fakeJira({
      site: SITE, email: OPTS.email, token: "placeholder-credential-0001",
      issues: [{ id: 1, key: "PROJ-1", summary: "Task 1", labels: ["factory"], status: "To Do" }],
      transitions: [{ id: "11", to: "In Progress" }, { id: "31", to: "Done", category: "done" }],
    });
    const plugin = createJiraSource(parseJiraOptions(OPTS), { token: () => "placeholder-credential-0001", fetch: fake.fetch });
    expect(supplyWorkSource({ owner: "jira-discovery-test", plugin: "test", source: plugin, report: () => undefined })).toBe("ok");
    const handle = suppliedWorkSource("jira")!;
    let added = false;
    let removed = false;
    let breakAfterAdd = true;
    let breakAfterRemove = true;
    const source: WorkSourceHandle = {
      ...handle,
      addStatus: async (id, s) => { await handle.addStatus(id, s); added = true; },
      removeStatus: async (id, s) => { await handle.removeStatus(id, s); removed = true; },
      read: async (id) => ((breakAfterAdd && added) || (breakAfterRemove && removed) ? null : handle.read(id)),
    };
    const acts: string[] = [];
    const posts = new JiraPostLog(join(dir, "finding2.json"));
    const queued: JiraRunRef = { runId: "r1", watcherId: "w1", ticketId: 1, status: "queued", archived: false, interrupted: false, startedAt: "2026-01-01T00:00:00Z", updatedAt: "u1" };
    const d: JiraCheckDeps = {
      source, watcherId: "w1", repo: "acme/app", trigger: "factory", excludeLabels: [], maxPerTick: 5, transitions: { started: "wip-label" },
      runs: () => ({ runs: [queued], unreadable: 0 }), getRun: () => undefined, isLocked: () => false, holdReason: () => undefined,
      start: () => "never", posts, seen: new Map(), retry: new Map(), readRetry: new Map(), discovery: {},
      act: (m) => acts.push(m), actOnce: (m) => { if (!acts.includes(m)) acts.push(m); },
      runLink: () => undefined, alive: () => true, now: () => 0,
    };
    // try 1: the label is added, then the read fails
    await checkJira(d);
    expect(posts.has("r1", "started:transition")).toBe(false);
    expect(fake.issues[0]!.labels).toContain("wip-label");
    // try 2: the recovery takes the label away, then the read fails
    breakAfterAdd = false;
    added = false;
    d.retry.clear();
    await checkJira(d);
    expect(posts.has("r1", "started:transition")).toBe(false);
    expect(fake.issues[0]!.labels).not.toContain("wip-label");
    // try 3: all reads work
    breakAfterRemove = false;
    removed = false;
    d.retry.clear();
    await checkJira(d);
    expect(acts.some((a) => a.includes("did not move"))).toBe(true);
    expect(posts.has("r1", "started:transition")).toBe(false);
    expect(fake.issues[0]!.labels).not.toContain("wip-label");
    expect(fake.issues[0]!.status).toBe("To Do");
    expect(fake.issues[0]!.comments).toHaveLength(1);
  });
});
