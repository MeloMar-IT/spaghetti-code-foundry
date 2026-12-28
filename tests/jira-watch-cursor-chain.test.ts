import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createJiraSource, parseJiraOptions } from "../plugins/jira/jira-plugin.js";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { JiraPostLog, checkJira, type JiraCheckDeps, type JiraRunRef } from "../src/queue/jira-watch.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { disposeWorkSources, suppliedWorkSource, supplyWorkSource } from "../src/work-sources/contract.js";
import { fakeJira, type FakeIssue } from "./fixtures/fake-jira.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

// The discovery of the Jira watcher over several checks on the real chain: the guarded work source handle, the real Jira plugin and
// the fake Jira at the network boundary; and the real watcher and scheduler (drained, so queued runs never start a flow) for the
// memory that lives on the watcher. The decisions are unit-tested in jira-watch-discovery.test.ts.
const SITE = "https://example.invalid";
const EMAIL = "bot@example.invalid";
const TOKEN = "placeholder-credential-0001";
const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const OPTS = { site: SITE, email: EMAIL, token_secret: "jira-api-token", project: "PROJ", status_in_progress: "In Progress", status_done: "Done" };
const OWNER = "jira-cursor-chain";

let gh: ReturnType<typeof fakeGithub>;
let scheduler: Scheduler;
beforeAll(() => {
  gh = fakeGithub();
  scheduler = new Scheduler({ runsDir: join(gh.tmp, "runs"), config: () => ConfigSchema.parse({ protected_branches: [], concurrency: 2 }), claudeBin });
  scheduler.drain();
});
afterEach(() => disposeWorkSources(OWNER));
afterAll(() => {
  scheduler.close(); // drained: the queued runs never start, so there is nothing to wait for
  gh.restore();
});

// an hour apart: the plugin reads the day before the cursor, and 1700 tickets of one day would be too many pages to read
const issue = (n: number): FakeIssue => ({ id: n, key: `PROJ-${n}`, summary: `Task ${n}`, labels: ["factory"], status: "To Do", created: new Date(T0 + n * 3_600_000).toISOString().replace("Z", "+0000") });
const supply = (fetch: typeof globalThis.fetch) => {
  disposeWorkSources(OWNER);
  const source = createJiraSource(parseJiraOptions(OPTS), { token: () => TOKEN, fetch });
  expect(supplyWorkSource({ owner: OWNER, plugin: "test", source, report: () => undefined })).toBe("ok");
  return suppliedWorkSource("jira")!;
};

/** A watcher's memory between checks, as the Watcher keeps it: the same maps for every check; a restart makes a new one. */
function memory(source: ReturnType<typeof supply>, doneUpTo: number, maxPerTick: number) {
  const runs: JiraRunRef[] = [];
  const run = (ticketId: number): JiraRunRef => ({ runId: `r-${ticketId}`, watcherId: "other", ticketId, status: "succeeded", archived: false, interrupted: false, updatedAt: "u" });
  for (let i = 1; i <= doneUpTo; i++) runs.push(run(i));
  const started: number[] = [];
  const kept = { readRetry: new Map<number, { n: number; until: number }>(), discovery: {} as JiraCheckDeps["discovery"] };
  const deps = (): JiraCheckDeps => ({
    source, watcherId: "w1", repo: "acme/app", trigger: "factory", excludeLabels: [], maxPerTick,
    runs: () => ({ runs, unreadable: 0 }), getRun: () => undefined, isLocked: () => false, holdReason: () => undefined,
    start: (x) => { started.push(x.ticketId); runs.push(run(x.ticketId)); return `new-${x.ticketId}`; },
    posts: new JiraPostLog(join(gh.tmp, "jira-cursor-posts.json")), seen: new Map(), retry: new Map(), ...kept,
    act: () => undefined, actOnce: () => undefined, runLink: () => undefined, alive: () => true, now: () => Date.now(),
  });
  return { started, kept, deps };
}

describe("Jira discovery over several checks, on the real handle and plugin", { timeout: 60_000 }, () => {
  it("starts ticket 1601 at the second check, and a restart goes back to the oldest tickets", async () => {
    const fake = fakeJira({ site: SITE, email: EMAIL, token: TOKEN, issues: Array.from({ length: 1700 }, (_, i) => issue(i + 1)) });
    const m = memory(supply(fake.fetch), 1600, 1);
    await checkJira(m.deps());
    expect(m.started).toEqual([]);
    expect(m.kept.discovery.after?.ids).toEqual([1600]);
    expect(fake.searches.filter((q) => q.includes("created >=")).length).toBeGreaterThan(0);
    await checkJira(m.deps());
    expect(m.started).toEqual([1601]);
    // a restart: the memory is new, the first list is the oldest tickets again
    const again = memory(suppliedWorkSource("jira")!, 1600, 1);
    expect(again.kept.discovery.after).toBeUndefined();
    await checkJira(again.deps());
    expect(again.started).toEqual([]);
    expect(again.kept.discovery.after?.ids).toEqual([1600]);
  });

  it("goes on through a dense day over two checks, without reading the tickets before the place again", async () => {
    // 1700 tickets on one day, 30 s apart; the first 800 have runs, so the first check reads past them
    const dense = (n: number): FakeIssue => ({ id: n, key: `PROJ-${n}`, summary: `Task ${n}`, labels: ["factory"], status: "To Do", created: new Date(T0 + (n - 1) * 30_000).toISOString().replace("Z", "+0000") });
    const fake = fakeJira({ site: SITE, email: EMAIL, token: TOKEN, issues: Array.from({ length: 1700 }, (_, i) => dense(i + 1)) });
    const m = memory(supply(fake.fetch), 800, 1000);
    await checkJira(m.deps());
    expect(m.started).toHaveLength(200); // tickets 801 to 1000: what one call reads past the 800 before them
    expect(m.kept.discovery.after?.createdAt).toBe(new Date(T0 + 999 * 30_000).toISOString());
    await checkJira(m.deps());
    expect(m.started).toHaveLength(900);
    expect(new Set(m.started)).toEqual(new Set(Array.from({ length: 900 }, (_, i) => 801 + i)));
  });

  it("keeps its place in a dense day over a failed resumed listing (#2047)", async () => {
    const dense = (n: number): FakeIssue => ({ id: n, key: `PROJ-${n}`, summary: `Task ${n}`, labels: ["factory"], status: "To Do", created: new Date(T0 + (n - 1) * 30_000).toISOString().replace("Z", "+0000") });
    const fake = fakeJira({ site: SITE, email: EMAIL, token: TOKEN, issues: Array.from({ length: 1700 }, (_, i) => dense(i + 1)) });
    let armed = false;
    const m = memory(supply((input, init) => {
      // fail the resumed search: a cursor query that carries a page token (the first listing of a check has no cursor)
      const body = typeof init?.body === "string" ? init.body : "";
      if (armed && body.includes("nextPageToken") && body.includes("created >=")) {
        armed = false;
        fake.failNext(503);
      }
      return fake.fetch(input, init);
    }), 800, 1000);
    await checkJira(m.deps());
    expect(m.started).toHaveLength(200);
    const saved = m.kept.discovery.after;
    armed = true;
    await expect(checkJira(m.deps())).rejects.toThrow(/listOpen\(\) failed/);
    expect(m.started).toHaveLength(200);
    expect(m.kept.discovery.after).toEqual(saved);
    await checkJira(m.deps());
    expect(m.started).toHaveLength(900);
    expect(new Set(m.started)).toEqual(new Set(Array.from({ length: 900 }, (_, i) => 801 + i)));
  });

  it("finds the rest of a dense day over repeated checks after Jira refuses the kept place (400) (#2047)", async () => {
    const dense = (n: number): FakeIssue => ({ id: n, key: `PROJ-${n}`, summary: `Task ${n}`, labels: ["factory"], status: "To Do", created: new Date(T0 + (n - 1) * 30_000).toISOString().replace("Z", "+0000") });
    const fake = fakeJira({ site: SITE, email: EMAIL, token: TOKEN, issues: Array.from({ length: 1700 }, (_, i) => dense(i + 1)) });
    let armed = false;
    const m = memory(supply((input, init) => {
      const body = typeof init?.body === "string" ? init.body : "";
      if (armed && body.includes("nextPageToken") && body.includes("created >=")) {
        armed = false;
        fake.failNext(400);
      }
      return fake.fetch(input, init);
    }), 800, 1000);
    await checkJira(m.deps());
    expect(m.started).toHaveLength(200);
    armed = true;
    await expect(checkJira(m.deps())).rejects.toThrow(/listOpen\(\) failed/);
    // Jira refused the place: the next checks rescan, keep their progress, and go on until the day is done (bounded: 5 checks)
    let failures = 1;
    for (let c = 0; c < 5 && m.started.length < 900; c++) {
      try {
        await checkJira(m.deps());
      } catch {
        failures++;
      }
    }
    expect(failures).toBeGreaterThan(1);
    expect(new Set(m.started)).toEqual(new Set(Array.from({ length: 900 }, (_, i) => 801 + i)));
    expect(m.started).toHaveLength(900);
  });

  it("keeps a failing ticket waiting over the checks of one watcher, and starts the healthy one", async () => {
    const fake = fakeJira({ site: SITE, email: EMAIL, token: TOKEN, issues: [issue(1), issue(2)] });
    let reads = 0;
    const m = memory(supply((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (/\/issue\/1\?/.test(url)) {
        reads++;
        return Promise.resolve(new Response("{}", { status: 500 }));
      }
      return fake.fetch(input, init);
    }), 0, 5);
    await expect(checkJira(m.deps())).rejects.toThrow("could not be read");
    expect(reads).toBe(1);
    expect(m.started).toEqual([2]);
    await checkJira(m.deps()); // within the wait of one minute: ticket 1 is not read again
    await checkJira(m.deps());
    expect(reads).toBe(1);
    expect(m.kept.readRetry.get(1)?.n).toBe(1);
  });
});

describe("the memory of a Watcher", { timeout: 60_000 }, () => {
  it("is kept on the watcher over its checks: a failing ticket is not read again within its wait", async () => {
    const fake = fakeJira({ site: SITE, email: EMAIL, token: TOKEN, issues: [issue(1), issue(2)] });
    let reads = 0;
    supply((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (/\/issue\/1\?/.test(url)) {
        reads++;
        return Promise.resolve(new Response("{}", { status: 500 }));
      }
      return fake.fetch(input, init);
    });
    const w = new Watcher(WatcherSchema.parse({ id: "jira-backoff", source: "jira", github_repo: "acme/app", label: "factory", max_per_tick: 5 }), {
      scheduler, runsDir: join(gh.tmp, "runs"), repo: gh.tmp, log: () => undefined,
    });
    await w.tick();
    expect(reads, w.status.lastActions.join("\n")).toBe(1);
    await w.tick();
    await w.tick();
    expect(reads, w.status.lastActions.join("\n")).toBe(1);
    const queued = scheduler.queue().pending.filter((j) => j.source === "watcher jira-backoff jira #2");
    expect(queued).toHaveLength(1);
  });
});
