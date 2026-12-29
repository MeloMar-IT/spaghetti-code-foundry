import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createJiraSource, parseJiraOptions } from "../plugins/jira/jira-plugin.js";
import { ConfigSchema, RepoWatcherSchema, WatcherSchema } from "../src/config.js";
import type { RunSummary, StepRecord } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import {
  JIRA_LIST_LIMIT, JIRA_LIST_MAX, JIRA_POST_LOG_RUNS, JIRA_TASK_MAX_BYTES, JiraPostLog, checkJira, jiraLockKey, jiraMarker, jiraRunSource, jiraRuns, jiraTrigger,
  postsWanted, ticketKeyOf, ticketText, type JiraCheckDeps, type JiraRunRef,
} from "../src/queue/jira-watch.js";
import { interruptedLockKey } from "../src/queue/interrupted-runs.js";
import { loadWatcherFlow } from "../src/queue/watcher.js";
import { disposeWorkSources, suppliedWorkSource, supplyWorkSource, type WorkSourceHandle } from "../src/work-sources/contract.js";
import { fakeJira, type FakeIssue } from "./fixtures/fake-jira.js";

const SITE = "https://example.invalid";
const OPTS = { site: SITE, email: "bot@example.invalid", token_secret: "jira-api-token", project: "PROJ", status_in_progress: "In Progress", status_done: "Done" };
const issue = (n: number, extra: Partial<FakeIssue> = {}): FakeIssue => ({ id: n, key: `PROJ-${n}`, summary: `Task ${n}`, description: `Do thing ${n}`, labels: ["factory"], status: "To Do", ...extra });
const TRANSITIONS = [{ id: "11", to: "In Progress" }, { id: "31", to: "Done", category: "done" as const }];
const PR = "https://github.com/acme/app/pull/7";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "jira-watch-"));
});
afterEach(() => {
  disposeWorkSources("jira-watch-test");
  rmSync(dir, { recursive: true, force: true });
});

const rec = (id: string, ok = true, output = "", visit = 1): StepRecord => ({ id, type: "claude", visit, ok, output });
const record = (over: Partial<RunSummary>): RunSummary => ({ runId: "r1", flow: "jira-story", status: "running", history: [], ...over }) as RunSummary;
const ref = (over: Partial<JiraRunRef> = {}): JiraRunRef => ({ runId: "r1", watcherId: "w1", ticketId: 1, status: "running", archived: false, interrupted: false, startedAt: "2026-01-01T00:00:00Z", updatedAt: "u1", ...over });

function world(o: { issues?: FakeIssue[]; transitions?: typeof TRANSITIONS; wrap?: (h: WorkSourceHandle) => WorkSourceHandle } = {}) {
  disposeWorkSources("jira-watch-test"); // one world at a time: the name "jira" is taken by the last one
  const fake = fakeJira({ site: SITE, email: OPTS.email, token: "placeholder-credential-0001", issues: o.issues ?? [issue(1)], transitions: o.transitions ?? TRANSITIONS });
  const source = createJiraSource(parseJiraOptions(OPTS), { token: () => "placeholder-credential-0001", fetch: fake.fetch });
  expect(supplyWorkSource({ owner: "jira-watch-test", plugin: "test", source, report: () => undefined })).toBe("ok");
  const handle = suppliedWorkSource("jira")!;
  const state = { runs: [] as JiraRunRef[], unreadable: 0, records: new Map<string, RunSummary>(), locked: new Set<string>(), hold: undefined as string | undefined, started: [] as { id: string; ticketId: number; ticket: string; task: string }[] };
  const acts: string[] = [];
  let n = 0;
  const deps = (over: Partial<JiraCheckDeps> = {}): JiraCheckDeps => ({
    source: o.wrap ? o.wrap(handle) : handle, watcherId: "w1", repo: "acme/app", trigger: "factory", excludeLabels: [], maxPerTick: 5,
    runs: () => ({ runs: state.runs, unreadable: state.unreadable }),
    getRun: (id) => state.records.get(id),
    isLocked: (k) => state.locked.has(k),
    holdReason: () => state.hold,
    start: (x) => {
      const id = `run-${++n}`;
      state.started.push({ id, ...x });
      state.runs.push({ runId: id, watcherId: "w1", ticketId: x.ticketId, status: "queued", archived: false, interrupted: false });
      return id;
    },
    posts: new JiraPostLog(join(dir, "posts.json")), seen: new Map(), retry: new Map(), readRetry: new Map(), discovery: {},
    act: (m) => acts.push(m), actOnce: (m) => { if (!acts.includes(m)) acts.push(m); },
    runLink: () => undefined, alive: () => true, now: () => Date.now(),
    ...over,
  });
  const comments = (i = 0) => fake.issues[i]!.comments ?? [];
  return { fake, handle, state, acts, deps, comments };
}

describe("starting runs", () => {
  it("starts one run per labelled ticket, with the ticket text, the lock key and the source of the run", async () => {
    const w = world({ issues: [issue(1, { comments: [{ id: "5", accountId: "u1", displayName: "Ann", body: "Use the new API", created: "2026-01-02T10:00:00.000+0000" }, { id: "6", accountId: "acct-me", displayName: "Foundry", body: "started", created: "2026-01-02T11:00:00.000+0000" }] }), issue(2, { labels: ["other"] })] });
    await checkJira(w.deps());
    expect(w.state.started).toHaveLength(1);
    const s = w.state.started[0]!;
    expect(s).toMatchObject({ ticketId: 1, ticket: "PROJ-1" });
    expect(s.task).toBe("# PROJ-1: Task 1\n\nDo thing 1\n\n--- comment by Ann:\nUse the new API\n");
    expect(jiraLockKey("acme/app", 1)).toBe("acme/app#jira:1");
    expect(jiraRunSource("w1", 1)).toBe("watcher w1 jira #1");
    expect(w.acts).toContain("Jira PROJ-1 → run run-1");
  });

  it("starts at most max_per_tick runs, and asks for at most JIRA_LIST_LIMIT tickets", async () => {
    const w = world({ issues: [issue(1), issue(2), issue(3)] });
    await checkJira(w.deps({ maxPerTick: 2 }));
    expect(w.state.started.map((s) => s.ticketId)).toEqual([1, 2]);
    const sent = w.fake.requests.find((r) => r.url.endsWith("/search/jql"))!.body as { maxResults: number };
    expect(sent.maxResults).toBe(JIRA_LIST_LIMIT);
  });

  it("skips excluded labels, locked tickets and closed tickets", async () => {
    const w = world({ issues: [issue(1, { labels: ["factory", "Wontdo"] }), issue(2), issue(3), issue(4, { category: "done" })] });
    w.state.locked.add(jiraLockKey("acme/app", 2));
    await checkJira(w.deps({ excludeLabels: ["wontdo"] }));
    expect(w.state.started.map((s) => s.ticketId)).toEqual([3]);
  });

  it("starts nothing, and says why once, while a budget or a refusal holds runs back", async () => {
    const w = world();
    w.state.hold = "the daily budget is spent";
    const d = w.deps();
    await checkJira(d);
    await checkJira(d);
    expect(w.state.started).toEqual([]);
    expect(w.acts.filter((a) => a === "no new Jira runs: the daily budget is spent")).toHaveLength(1);
  });

  it("starts nothing when a run record cannot be read", async () => {
    const w = world();
    w.state.unreadable = 1;
    await checkJira(w.deps());
    expect(w.state.started).toEqual([]);
    expect(w.acts).toContain("no new Jira runs: some run records cannot be read");
  });

  it("starts nothing when the check was given up after the list or after the read", async () => {
    const w = world();
    let calls = 0;
    await expect(checkJira(w.deps({ alive: () => calls++ < 1 }))).rejects.toThrow("given up");
    expect(w.state.started).toEqual([]);
    const second = world();
    let n = 0;
    // alive for the post phase and the list, gone after the read of the ticket
    await expect(checkJira(second.deps({ alive: () => n++ < 2 }))).rejects.toThrow("given up");
    expect(second.state.started).toEqual([]);
  });

  it("skips a ticket that closed between the list and the read", async () => {
    const w = world({ wrap: (h) => ({ ...h, read: async (id) => { const r = await h.read(id); return r ? { ...r, item: { ...r.item, state: "closed" as const } } : r; } }) });
    await checkJira(w.deps());
    expect(w.state.started).toEqual([]);
  });

  it("lists by assignee when the watcher has one", async () => {
    const w = world({ issues: [issue(1, { labels: [], assignee: "acct-x" }), issue(2, { labels: ["factory"] })] });
    await checkJira(w.deps({ trigger: jiraTrigger({ label: "factory", jira_assignee: "acct-x" }) }));
    expect(w.fake.searches.at(-1)).toContain('assignee = "acct-x"');
    expect(w.state.started.map((s) => s.ticketId)).toEqual([1]);
  });
});

describe("one run per ticket", () => {
  for (const status of ["queued", "active", "running", "failed", "succeeded", "stopped"] as const) {
    it(`does not start a ticket whose run is ${status}, also from another watcher and after a restart`, async () => {
      const w = world();
      w.state.runs.push(ref({ watcherId: "other", status }));
      await checkJira(w.deps());
      expect(w.state.started).toEqual([]);
    });
  }

  it("starts the ticket again once its run is archived", async () => {
    const w = world();
    w.state.runs.push(ref({ status: "succeeded", archived: true }));
    await checkJira(w.deps());
    expect(w.state.started).toHaveLength(1);
  });

  it("starts nothing twice when two checks read the same ticket at the same time", async () => {
    const w = world();
    await Promise.all([checkJira(w.deps()), checkJira(w.deps({ watcherId: "w2" }))]);
    expect(w.state.started).toHaveLength(1);
  });
});

describe("the ticket text", () => {
  const item = (body: string) => ({ item: { id: 1, title: "PROJ-1: x", body, statuses: [], state: "open" as const }, comments: [] });
  it("has the key of the title and cuts a long text at a character boundary", () => {
    expect(ticketKeyOf("PROJ-12: Hello")).toBe("PROJ-12");
    expect(ticketKeyOf("hello")).toBeUndefined();
    const text = ticketText(item(`${"a".repeat(JIRA_TASK_MAX_BYTES - 60)}${"€".repeat(100)}`));
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(JIRA_TASK_MAX_BYTES);
    expect(text).toContain("(The ticket text was cut");
    expect(text).not.toContain("\ufffd");
    expect(Buffer.from(text, "utf8").toString("utf8")).toBe(text);
  });
});

describe("posts", () => {
  const withRecord = (w: ReturnType<typeof world>, r: RunSummary, over: Partial<JiraRunRef> = {}) => {
    w.state.runs.push(ref(over));
    w.state.records.set("r1", r);
  };
  const bodies = (w: ReturnType<typeof world>) => w.comments().map((c) => c.body);

  it("posts the start, the plan without its status line, and the result with the pull request, each once with its marker", async () => {
    const w = world();
    const r = record({ status: "succeeded", history: [rec("plan", true, "Change the file.\nPLAN_STATUS: READY"), rec("implement", true, "Changed one file."), rec("open_pr", true, PR)], outputs: { pull_request: PR } });
    withRecord(w, r, { status: "succeeded" });
    const d = w.deps();
    await checkJira(d);
    await checkJira(d);
    const b = bodies(w);
    expect(b).toHaveLength(3);
    expect(b[0]).toContain(jiraMarker("r1", "PROJ-1", "started"));
    expect(b[1]).toContain("Change the file.");
    expect(b[1]).not.toContain("PLAN_STATUS");
    expect(b[1]).toContain(jiraMarker("r1", "PROJ-1", "plan-1"));
    expect(b[2]).toContain(`Pull request: ${PR}`);
    expect(b[2]).toContain(jiraMarker("r1", "PROJ-1", "done"));
    // a fresh check with a fresh watcher in the same process (a restart) posts nothing more
    await checkJira(w.deps({ posts: new JiraPostLog(join(dir, "posts.json")) }));
    expect(w.comments()).toHaveLength(3);
  });

  it("posts the questions of a stopped run once per resume, and a failure as one redacted line", async () => {
    const w = world();
    withRecord(w, record({ status: "stopped", resumes: 2, history: [rec("plan", false, "1. Which API?\nPLAN_STATUS: NEEDS_INFO"), rec("ask_for_info", true, "1. Which API?")] }), { status: "stopped" });
    await checkJira(w.deps());
    expect(bodies(w).some((x) => x.includes("1. Which API?") && x.includes("comment on this ticket") && x.includes("post=needs_info-2"))).toBe(true);
    expect(bodies(w).some((x) => x.includes("post=plan-"))).toBe(false);

    const f = world();
    withRecord(f, record({ status: "failed", reason: "step implement failed\nsecond line", resumes: 1 }), { status: "failed" });
    await checkJira(f.deps());
    const failed = f.comments().map((c) => c.body).find((x) => x.includes("post=failed-1"))!;
    expect(failed).toContain("step implement failed");
    expect(failed).not.toContain("second line");
  });

  it("posts nothing for a cancelled or interrupted run, and no link that is not a GitHub pull request", () => {
    expect(postsWanted(ref({ status: "cancelled" }), record({ status: "cancelled" }))).toEqual([]);
    expect(postsWanted(ref({ status: "failed", interrupted: true }), record({ status: "failed", reason: "x" })).map((p) => p.key)).toEqual(["started"]);
    const done = postsWanted(ref({ status: "succeeded" }), record({ status: "succeeded", outputs: { pull_request: "https://evil.example/x" } }));
    expect(done.find((p) => p.key === "done")!.body).not.toContain("evil.example");
    expect(postsWanted(ref({ status: "queued" }), undefined).map((p) => p.key)).toEqual(["started"]);
  });

  it("does not post again after a lost log when the marker is on the ticket, and ignores a marker written by someone else", async () => {
    const w = world();
    w.state.runs.push(ref({ status: "queued" }));
    await checkJira(w.deps());
    expect(w.comments()).toHaveLength(1);
    await checkJira(w.deps({ posts: new JiraPostLog(join(dir, "lost.json")) }));
    expect(w.comments()).toHaveLength(1);

    const other = world({ issues: [issue(1, { comments: [{ id: "9", accountId: "u2", displayName: "Eve", body: jiraMarker("r1", "PROJ-1", "started"), created: "2026-01-02T10:00:00.000+0000" }] })] });
    other.state.runs.push(ref({ status: "queued" }));
    await checkJira(other.deps({ posts: new JiraPostLog(join(dir, "other.json")) }));
    expect(other.comments()).toHaveLength(2);
  });

  it("is not stopped by the marker of another post of the same ticket", async () => {
    const w = world({ issues: [issue(1, { comments: [{ id: "9", accountId: "acct-me", displayName: "Foundry", body: `x ${jiraMarker("r1", "PROJ-1", "started")}`, created: "2026-01-02T10:00:00.000+0000" }] })] });
    withRecord(w, record({ status: "running", history: [rec("plan", true, "A plan.")] }));
    await checkJira(w.deps());
    expect(w.comments()).toHaveLength(2);
    expect(w.comments()[1]!.body).toContain("post=plan-1");
  });

  it("posts the result of a run that finished and was archived before it was posted, and also when listing fails", async () => {
    const w = world();
    withRecord(w, record({ status: "failed", reason: "boom" }), { status: "failed", archived: true });
    w.fake.failNext(500); // the first request is the read of the posting phase; the list answers normally
    const wrapped = w.deps({ source: { ...w.handle, listOpen: () => Promise.reject(new Error("Jira did not answer")) } });
    await expect(checkJira(wrapped)).rejects.toThrow("Jira did not answer");
    // the failed read was said, not thrown; the next check delivers (once the wait is over)
    wrapped.retry.clear();
    await expect(checkJira(wrapped)).rejects.toThrow("Jira did not answer");
    expect(w.comments().map((c) => c.body).some((x) => x.includes("post=failed-0"))).toBe(true);
  });

  it("says a failed post and posts it at the next check, without throwing", async () => {
    let fail = true;
    const w = world({ wrap: (h) => ({ ...h, postComment: async (id, body) => { if (fail) throw new Error("Jira did not answer"); return h.postComment(id, body); } }) });
    w.state.runs.push(ref({ status: "queued" }));
    const d = w.deps();
    await checkJira(d);
    expect(w.acts.some((a) => a.includes("could not be delivered"))).toBe(true);
    expect(w.comments()).toHaveLength(0);
    fail = false;
    d.retry.clear(); // the wait before the next try is over
    await checkJira(d);
    expect(w.comments()).toHaveLength(1);
  });

  it("posts nothing once the watcher is retired after the Jira answer", async () => {
    const w = world();
    w.state.runs.push(ref({ status: "queued" }));
    let n = 0;
    await checkJira(w.deps({ alive: () => n++ < 1 }));
    expect(w.comments()).toHaveLength(0);
  });
});

describe("transitions", () => {
  it("moves the ticket on start and on done, after the comment", async () => {
    const w = world();
    w.state.runs.push(ref({ status: "succeeded" }));
    w.state.records.set("r1", record({ status: "succeeded", outputs: { pull_request: PR } }));
    await checkJira(w.deps({ transitions: { started: "In Progress", done: "Done" } }));
    expect(w.fake.issues[0]!.status).toBe("Done");
    expect(w.comments().map((c) => c.body).some((x) => x.includes("post=started"))).toBe(true);
    // a run that is done at once moves the ticket once, to Done: "started" would only be replayed
    expect(w.fake.requests.filter((r) => r.url.endsWith("/transitions") && r.method === "POST")).toHaveLength(1);
  });

  it("sends no transition request without jira_transitions", async () => {
    const w = world();
    w.state.runs.push(ref({ status: "queued" }));
    await checkJira(w.deps());
    expect(w.fake.requests.some((r) => r.url.includes("/transitions"))).toBe(false);
  });

  it("retries only the transition when the comment worked and the move failed", async () => {
    const w = world({ transitions: [] });
    w.state.runs.push(ref({ status: "queued" }));
    const d = w.deps({ transitions: { started: "In Progress" } });
    await checkJira(d);
    expect(w.comments()).toHaveLength(1);
    expect(w.acts.some((a) => a.includes("could not be delivered"))).toBe(true);
    w.fake.options.transitions = TRANSITIONS;
    d.retry.clear(); // the wait before the next try is over
    await checkJira(d);
    expect(w.comments()).toHaveLength(1);
    expect(w.fake.issues[0]!.status).toBe("In Progress");
  });

  it("does not record a name that is no status of the plugin (it would only be a label), and says so", async () => {
    const w = world();
    w.state.runs.push(ref({ status: "queued" }));
    const d = w.deps({ transitions: { started: "Review" } });
    await checkJira(d);
    expect(w.acts.some((a) => a.includes('did not move to "Review"'))).toBe(true);
    expect(d.posts.has("r1", "started:transition")).toBe(false);
    expect(w.fake.issues[0]!.labels).not.toContain("Review");
  });
});

describe("run discovery", () => {
  it("reads the runs of every Jira watcher, stored and queued, and the unreadable count", () => {
    const brief = (runId: string, source: string, extra = {}) => ({ runId, source, status: "succeeded", startedAt: "s", updatedAt: "u", ...extra });
    const found = [brief("a", "watcher w1 jira #1"), brief("b", "watcher w2 jira #2", { archived: true })];
    const r = jiraRuns({
      runsMatching: (match) => ({ found: found.filter((b) => match(b as never)) as never, unreadable: 2 }),
      queue: () => ({ pending: [{ runId: "c", source: "watcher w1 jira #3" }, { runId: "d", source: "watcher w1 issue #4" }], active: [{ runId: "e", source: "watcher w1 jira #5" }] }) as never,
    });
    expect(r.unreadable).toBe(2);
    expect(r.runs.map((x) => [x.runId, x.ticketId, x.status, x.archived])).toEqual([["a", 1, "succeeded", false], ["b", 2, "succeeded", true], ["c", 3, "queued", false], ["e", 5, "active", false]]);
  });
});

describe("the post log", () => {
  it("keeps what was delivered over a restart, starts empty when broken, and drops only old runs that are not wanted", () => {
    const file = join(dir, "log.json");
    const a = new JiraPostLog(file);
    a.add("r1", "started");
    expect(new JiraPostLog(file).has("r1", "started")).toBe(true);
    writeFileSync(file, "{ not json");
    const broken = new JiraPostLog(file);
    expect(broken.has("r1", "started")).toBe(false);
    expect(broken.problem).toContain("broken");
    const b = new JiraPostLog(join(dir, "many.json"));
    for (let i = 0; i < JIRA_POST_LOG_RUNS + 3; i++) b.add(`run-${i}`, "started");
    b.prune(new Set(["run-0"]));
    expect(b.has("run-0", "started")).toBe(true);
    expect(b.has("run-1", "started")).toBe(false);
    expect(b.has(`run-${JIRA_POST_LOG_RUNS + 2}`, "started")).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "many.json"), "utf8")).version).toBe(1);
  });
});

describe("recovery and fairness", () => {
  const T = { started: "In Progress", done: "Done" };
  it("leaves a completed ticket Done after a lost log: only the last move is made, from the state now", async () => {
    const w = world({ issues: [issue(1, { status: "Done", category: "done" })] });
    w.state.runs.push(ref({ status: "succeeded" }));
    w.state.records.set("r1", record({ status: "succeeded", outputs: { pull_request: PR } }));
    await checkJira(w.deps({ transitions: T }));
    expect(w.fake.issues[0]!.status).toBe("Done");
    expect(w.fake.requests.some((r) => r.url.endsWith("/transitions") && r.method === "POST")).toBe(false);
  });

  it("records nothing for a ticket that cannot be read, and posts the result when it is back", async () => {
    let gone = true;
    const w = world({ wrap: (h) => ({ ...h, read: async (id) => (gone ? null : h.read(id)) }) });
    w.state.runs.push(ref({ status: "queued" }));
    const d = w.deps();
    await checkJira(d);
    expect(d.posts.has("r1", "started")).toBe(false);
    expect(w.acts.some((a) => a.includes("could not be delivered"))).toBe(true);
    gone = false;
    d.retry.clear(); // the wait before the next try is over
    await checkJira(d);
    expect(w.comments()).toHaveLength(1);
  });

  it("does not try a failed run again before its wait is over", async () => {
    let calls = 0;
    const w = world({ wrap: (h) => ({ ...h, postComment: async () => { calls++; throw new Error("Jira did not answer"); } }) });
    w.state.runs.push(ref({ status: "queued" }));
    const d = w.deps();
    await checkJira(d);
    await checkJira(d);
    expect(calls).toBe(1);
  });

  it("refuses to post when the comments may be incomplete", async () => {
    const w = world({ wrap: (h) => ({ ...h, read: async (id) => { const r = await h.read(id); return r ? { ...r, comments: Array.from({ length: 5000 }, (_, i) => ({ id: String(i), author: "x", body: "", createdAt: "2026-01-01T00:00:00.000Z", mine: false })) } : r; } }) });
    w.state.runs.push(ref({ status: "queued" }));
    await checkJira(w.deps());
    expect(w.comments()).toHaveLength(0);
    expect(w.acts.some((a) => a.includes("too many comments"))).toBe(true);
  });

  it("looks beyond a full list of tickets that all have a run already", async () => {
    const w = world({ issues: Array.from({ length: 150 }, (_, i) => issue(i + 1)) });
    for (let i = 1; i <= 100; i++) w.state.runs.push(ref({ runId: `old-${i}`, ticketId: i, status: "succeeded", watcherId: "other", updatedAt: "u" }));
    await checkJira(w.deps({ maxPerTick: 1 }));
    expect(w.state.started.map((s) => s.ticketId)).toEqual([101]);
  });

  const full = (n: number) => Array.from({ length: n }, (_, i) => issue(i + 1));
  const done = (w: ReturnType<typeof world>, to: number) => { for (let i = 1; i <= to; i++) w.state.runs.push(ref({ runId: `old-${i}`, ticketId: i, status: "succeeded", watcherId: "other", updatedAt: "u" })); };

  it("looks beyond a ticket that cannot be read", async () => {
    let reads = 0;
    const w = world({ issues: full(150), wrap: (h) => ({ ...h, read: async (id) => { if (id === 100) { reads++; throw new Error("Jira did not answer"); } return h.read(id); } }) });
    done(w, 99);
    await expect(checkJira(w.deps({ maxPerTick: 1 }))).rejects.toThrow("1 Jira ticket could not be read");
    expect(w.state.started.map((s) => s.ticketId)).toEqual([101]);
    expect(reads).toBe(1);
  });

  it("looks beyond a ticket whose label is gone at the fresh read, and reads it once", async () => {
    let reads = 0;
    const w = world({ issues: full(150), wrap: (h) => ({ ...h, read: async (id) => { const r = await h.read(id); if (id !== 100 || !r) return r; reads++; return { ...r, item: { ...r.item, statuses: r.item.statuses.filter((x) => x !== "factory") } }; } }) });
    done(w, 99);
    await checkJira(w.deps({ maxPerTick: 1 }));
    expect(w.state.started.map((s) => s.ticketId)).toEqual([101]);
    expect(reads).toBe(1);
  });

  it("fills max_per_tick across a longer list", async () => {
    const w = world({ issues: full(102) });
    for (let i = 1; i <= 100; i++) if (i !== 50) w.state.runs.push(ref({ runId: `old-${i}`, ticketId: i, status: "succeeded", watcherId: "other", updatedAt: "u" }));
    await checkJira(w.deps({ maxPerTick: 3 }));
    expect(w.state.started.map((s) => s.ticketId)).toEqual([50, 101, 102]);
  });

  it("says nothing and keeps no cursor when the deepest list is the whole list and has nothing to start", async () => {
    const w = world({ issues: full(JIRA_LIST_MAX) });
    done(w, JIRA_LIST_MAX);
    const d = w.deps();
    await checkJira(d);
    expect(w.state.started).toEqual([]);
    expect(w.acts.filter((a) => a.includes("later tickets wait"))).toHaveLength(0);
    expect(d.discovery.after).toBeUndefined();
  });

  it("gives a healthy run the posting allowance before runs that failed", async () => {
    let failing = 0;
    const w = world({ issues: full(22), wrap: (h) => ({ ...h, postComment: async (id, body) => { if (id <= 21) { failing++; throw new Error("Jira did not answer"); } return h.postComment(id, body); } }) });
    const d = w.deps();
    for (let i = 1; i <= 21; i++) {
      w.state.runs.push(ref({ runId: `f-${i}`, ticketId: i, status: "queued", startedAt: `2026-01-01T00:00:${String(i).padStart(2, "0")}Z` }));
      d.retry.set(`f-${i}`, { n: 1, until: 0 });
    }
    w.state.runs.push(ref({ runId: "h", ticketId: 22, status: "queued", startedAt: "2026-02-01T00:00:00Z" }));
    await checkJira(d);
    expect(w.comments(21).some((c) => c.body.includes("post=started"))).toBe(true);
    expect(failing).toBeLessThanOrEqual(19);
  });

  it("records no move when the ticket cannot be read after a status change, and recovers without a second comment", async () => {
    for (const stage of ["add", "remove"] as const) {
      let flag = false;
      const w = world({ wrap: (h) => ({
        ...h,
        addStatus: async (id, s) => { await h.addStatus(id, s); if (stage === "add") flag = true; },
        removeStatus: async (id, s) => { await h.removeStatus(id, s); flag = true; },
        read: async (id) => (flag ? null : h.read(id)),
      }) });
      w.state.runs.push(ref({ status: "queued" }));
      const d = w.deps({ transitions: { started: "wip-label" }, posts: new JiraPostLog(join(dir, `posts-${stage}.json`)) }); // not a workflow status: it becomes a label, and is taken away again to tell the two apart
      await checkJira(d);
      expect(w.acts.join(" | "), stage).toMatch(/could not be delivered.*cannot be read/);
      expect(w.acts.some((a) => a.includes("did not move")), stage).toBe(false);
      expect(d.posts.has("r1", "started:transition"), stage).toBe(false);
      expect(d.posts.has("r1", "started"), stage).toBe(true);
      flag = false;
      d.retry.clear();
      await checkJira(d);
      expect(w.comments()).toHaveLength(1);
    }
  });

  it("does not take a label left by an interrupted move for a workflow status, and reports the configuration", async () => {
    let added = false;
    let broken = true;
    const w = world({ wrap: (h) => ({
      ...h,
      addStatus: async (id, s) => { await h.addStatus(id, s); added = true; },
      read: async (id) => (added && broken ? null : h.read(id)),
    }) });
    w.state.runs.push(ref({ status: "queued" }));
    const d = w.deps({ transitions: { started: "wip-label" } });
    await checkJira(d);
    expect(w.acts.join(" | ")).toMatch(/could not be delivered.*cannot be read/);
    broken = false;
    d.retry.clear();
    await checkJira(d);
    expect(w.acts.some((a) => a.includes("did not move")), "label only").toBe(true);
    expect(d.posts.has("r1", "started:transition"), "label only").toBe(false);
    expect(w.comments()).toHaveLength(1);
    expect(w.fake.issues[0]!.labels, "label removed").not.toContain("wip-label");
    expect(w.fake.issues[0]!.status, "status not moved").toBe("To Do");
  });

  it("starts the healthy tickets when one cannot be read, and reports the failure", async () => {
    const w = world({ issues: [issue(1), issue(2)], wrap: (h) => ({ ...h, read: async (id) => { if (id === 1) throw new Error("Jira did not answer"); return h.read(id); } }) });
    await expect(checkJira(w.deps())).rejects.toThrow("could not be read");
    expect(w.state.started.map((s) => s.ticketId)).toEqual([2]);
  });

  it("starts nothing when the label is gone or an excluded label is there at the fresh read", async () => {
    const strip = (f: (s: string[]) => string[]) => (h: WorkSourceHandle): WorkSourceHandle => ({ ...h, read: async (id) => { const r = await h.read(id); return r ? { ...r, item: { ...r.item, statuses: f(r.item.statuses) } } : r; } });
    const gone = world({ wrap: strip((s) => s.filter((x) => x !== "factory")) });
    await checkJira(gone.deps());
    expect(gone.state.started).toEqual([]);
    const excluded = world({ wrap: strip((s) => [...s, "Wontdo"]) });
    await checkJira(excluded.deps({ excludeLabels: ["wontdo"] }));
    expect(excluded.state.started).toEqual([]);
  });
});

describe("config and flow", () => {
  const base = { id: "j", source: "jira", github_repo: "acme/app" };
  it("accepts a label or an assignee and refuses the rest", () => {
    expect(WatcherSchema.safeParse({ ...base, label: "factory" }).success).toBe(true);
    expect(WatcherSchema.safeParse({ ...base, jira_assignee: "acct-1:2" }).success).toBe(true);
    expect(WatcherSchema.safeParse({ ...base, label: "two words" }).success).toBe(false);
    expect(WatcherSchema.safeParse({ ...base, label: "two words", jira_assignee: "acct-1" }).success).toBe(true);
    expect(WatcherSchema.safeParse({ ...base, jira_transitions: { started: "In Progress", done: "Done" } }).success).toBe(true);
    expect(WatcherSchema.safeParse({ id: "i", source: "issues", github_repo: "acme/app", jira_assignee: "acct-1" }).success).toBe(false);
    expect(WatcherSchema.safeParse({ id: "i", source: "issues", github_repo: "acme/app", jira_transitions: { done: "Done" } }).success).toBe(false);
    expect(RepoWatcherSchema.safeParse({ id: "j", source: "jira" }).success).toBe(false);
    expect(ConfigSchema.safeParse({ watchers: [{ ...base, label: "factory" }] }).success).toBe(true);
  });

  it("runs the jira-story flow, resumes interrupted runs under the ticket lock, and never lets ticket text into a shell command", async () => {
    const repo = join(dir, "repo");
    expect(loadWatcherFlow({ flow: "default", source: "jira" }, repo).name).toBe("jira-story");
    expect(interruptedLockKey("w", "o/r", { source: "watcher w jira #5", vars: { jira_issue: "5" } })).toBe("o/r#jira:5");
    expect(interruptedLockKey("w", "o/r", { source: "watcher w jira #5", vars: {} })).toBeUndefined();

    const text = readFileSync("flows/jira-story.yaml", "utf8");
    const flow = parseFlow(text, "flows/jira-story.yaml");
    expect(text).not.toContain("{{task}}");
    for (const s of flow.steps) if (s.type === "shell") expect(s.run, s.id).not.toMatch(/\{\{(task|steps\.)/);
    const work = join(dir, "work");
    const runDir = join(dir, "run");
    for (const f of [work, runDir]) (await import("node:fs")).mkdirSync(f);
    const task = "# PROJ-1: x\n$(touch pwned) `touch pwned2`";
    const r = await runShellStepAlone({ flow, stepId: "pull_ticket", workspace: work, runDir, task });
    expect(r.output).toBe(`${task}\n`);
    expect(r.workspaceFiles).toEqual([]);
    // a long ticket keeps its beginning: the step output is not cut to the last 20,000 characters
    const long = `# PROJ-1: first line\n${"x".repeat(85_000)}`;
    const big = await runShellStepAlone({ flow, stepId: "pull_ticket", workspace: work, runDir, task: long });
    expect(big.output.startsWith("# PROJ-1: first line")).toBe(true);
    expect(big.output.length).toBeGreaterThan(85_000);
  });
});
