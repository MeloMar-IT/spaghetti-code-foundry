// The healing history (#1653): read in batches without blocking, runs an older version finished, and sub-flow causes.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { RunIndex } from "../src/engine/run-index.js";
import { runFlow } from "../src/engine/runner.js";
import type { RunSummary } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import { healingBeforeResume, healingForNewRun, healingHistory, healingReport, pendingReads } from "../src/monitor/healing-history.js";
import { healingDigestLines, noteFailure, noteSuccess, type HealingRun, type RunHealing } from "../src/monitor/healing.js";

const listings = vi.hoisted(() => [] as string[]);
// a read of `gate.dir` waits for `gate.wait` (set by a test), so a read can be held open on purpose; `entered` says that a
// read arrived there. A listing of `gate.denied` fails as one without permission does
const gate = vi.hoisted(() => ({ dir: "", denied: "", wait: undefined as Promise<void> | undefined, entered: undefined as (() => void) | undefined }));
vi.mock("node:fs/promises", async (orig) => {
  const real = await orig<typeof import("node:fs/promises")>();
  return {
    ...real,
    readdir: (async (path: string, o?: never) => {
      listings.push(String(path));
      if (String(path) === gate.denied) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      if (gate.wait && String(path) === gate.dir) {
        gate.entered?.();
        await gate.wait;
      }
      return real.readdir(path, o);
    }) as typeof real.readdir,
  };
});

const story = { flow: "go", githubRepo: "o/r", issue: "7" };
const run = (runId: string, healing: RunHealing | undefined, over: Partial<HealingRun> = {}): HealingRun => ({ runId, ...story, status: "failed", startedAt: new Date().toISOString(), healing, ...over });

describe("reading the history", () => {
  let tmp: string;
  let runsDir: string;
  let archive: string;
  beforeEach(() => {
    listings.length = 0;
    tmp = mkdtempSync(join(tmpdir(), "healing-history-"));
    runsDir = join(tmp, "runs");
    archive = join(tmp, "runs-archive");
    mkdirSync(runsDir);
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const put = (base: string, r: HealingRun) => {
    mkdirSync(join(base, r.runId), { recursive: true });
    const { githubRepo, issue, ...rest } = r;
    writeFileSync(join(base, r.runId, "run.json"), JSON.stringify({ ...rest, vars: { github_repo: githubRepo, issue } }));
  };
  const now = () => new Date();
  const recent = (id: string) => {
    const at = now().toISOString();
    return run(id, noteFailure(undefined, { at, runId: id, cause: "code" }), { startedAt: at, finishedAt: at });
  };

  it("reads an archive larger than two batches, once for two reports at the same time, and lets other work run", async () => {
    for (let i = 0; i < 130; i++) put(archive, recent(`r${i}`));
    let turned = false;
    let turnedFirst: boolean | undefined;
    const both = Promise.all([healingReport(runsDir, [], now()), healingReport(runsDir, [], now())]).then((r) => {
      turnedFirst = turned;
      return r;
    });
    setImmediate(() => (turned = true));
    const [x, y] = await both;
    expect(turnedFirst).toBe(true);
    expect(x.windows[0]).toMatchObject({ failed: 130, open: 130 });
    expect(y).toEqual(x);
    expect(listings.filter((p) => p === archive)).toHaveLength(1);
  });

  it("uses a young index again", async () => {
    put(archive, recent("r1"));
    await healingReport(runsDir, [], now(), { maxAgeMs: 60_000 });
    await healingReport(runsDir, [], now(), { maxAgeMs: 60_000 });
    expect(listings.filter((p) => p === archive)).toHaveLength(1);
  });

  it("does not wait past its limit for a read that is still pending, and says the history is still being read", async () => {
    let release = (): void => {};
    gate.dir = runsDir;
    gate.wait = new Promise<void>((done) => {
      release = done;
    });
    try {
      // the listing of the runs folder is held: the deadline alone ends the call, with the listed runs only
      expect(await healingHistory(runsDir, [], now(), { waitMs: 1 })).toEqual({ runs: [], unreadable: 0, stillReading: true });
    } finally {
      gate.wait = undefined;
      gate.dir = "";
      release();
    }
  });

  /** Holds the listing of `dir` until `release`. `entered` resolves when a read arrives there. */
  const hold = (dir: string): { entered: Promise<void>; release: () => void } => {
    let release = (): void => {};
    const entered = new Promise<void>((done) => {
      gate.entered = done;
    });
    gate.dir = dir;
    gate.wait = new Promise<void>((done) => {
      release = () => {
        gate.dir = "";
        gate.wait = undefined;
        gate.entered = undefined;
        done();
      };
    });
    return { entered, release };
  };

  it("shares one scan of the runs folders while it is blocked (#1666)", async () => {
    const held = hold(runsDir);
    try {
      const first = healingHistory(runsDir, [], now(), { waitMs: 1 });
      await held.entered;
      const more = [1, 2, 3, 4].map(() => healingHistory(runsDir, [], now(), { waitMs: 1 }));
      for (const h of await Promise.all([first, ...more])) expect(h.stillReading).toBe(true);
      expect(listings.filter((p) => p === runsDir)).toHaveLength(1);
    } finally {
      held.release();
    }
    await healingHistory(runsDir, [], now()); // joins the held scan, so it has ended
    put(runsDir, recent("a"));
    expect((await healingHistory(runsDir, [], now())).runs.map((r) => r.runId)).toEqual(["a"]);
  });

  it("stops taking callers into a read that stalls, so pending reads stay bounded (#1666 review)", async () => {
    const held = hold(runsDir);
    try {
      const first = healingHistory(runsDir, [], now(), { waitMs: 1 });
      await held.entered;
      const more = Array.from({ length: 40 }, () => healingHistory(runsDir, [], now(), { waitMs: 1 }));
      for (const h of await Promise.all([first, ...more])) expect(h.stillReading).toBe(true);
      expect(pendingReads(runsDir)).toBeLessThanOrEqual(16);
      expect(listings.filter((p) => p === runsDir)).toHaveLength(1);
    } finally {
      held.release();
    }
    await vi.waitFor(() => expect(pendingReads(runsDir)).toBe(0));
    put(runsDir, recent("a"));
    expect((await healingHistory(runsDir, [], now())).runs.map((r) => r.runId)).toEqual(["a"]);
  });

  it("saves a new run before it reads the history, so it can be looked up at once (#1666)", async () => {
    const earlier = recent("a");
    put(runsDir, earlier);
    const repo = join(tmp, "repo");
    mkdirSync(repo);
    const flow = parseFlow('name: go\nworkspace: inplace\nsteps:\n  - {id: x, type: shell, run: "true"}');
    const config = ConfigSchema.parse({ isolate_agents: false, protected_branches: [] });
    const held = hold(runsDir);
    const going = runFlow(flow, { task: "t", repo, runsDir, runId: "new", config, vars: { github_repo: story.githubRepo, issue: story.issue } });
    try {
      await held.entered;
      const saved = JSON.parse(readFileSync(join(runsDir, "new", "run.json"), "utf8")) as RunSummary;
      // what a process that stops here leaves: a start the figures link later
      expect(saved.healing).toMatchObject({ cases: [], unlinked: { starts: [{ by: "owner" }] } });
    } finally {
      held.release();
    }
    expect((await going).healing!.cases).toMatchObject([{ id: (earlier.healing as RunHealing).cases[0]!.id }]);
  });

  it.each(["runs", "workspaces"])("reads the runs of a new run inside the deadline, also when the listing of %s is held (#1666)", async (where) => {
    const base = where === "runs" ? runsDir : join(tmp, "workspaces", "team", "runs");
    mkdirSync(base, { recursive: true });
    put(base, recent("a"));
    const start = { at: now().toISOString(), by: "rule" as const };
    const held = hold(join(tmp, where));
    try {
      // the open case on disk is not seen: nothing was read before the deadline
      expect(await healingForNewRun(runsDir, story, start, { waitMs: 1 })).toEqual({ cases: [], unlinked: { starts: [start] } });
    } finally {
      held.release();
    }
    expect(await healingForNewRun(runsDir, story, start)).toMatchObject({ cases: [{ cause: "code" }] });
  });

  /** A run.json that was read before and cannot be read now: a folder where the file goes. */
  const spoil = (base: string, id: string) => {
    rmSync(join(base, id, "run.json"));
    mkdirSync(join(base, id, "run.json"));
  };
  const start = () => ({ at: now().toISOString(), by: "rule" as const });

  it("does not inherit from a run it read before and cannot read now (#1666)", async () => {
    put(runsDir, recent("a"));
    expect(await healingForNewRun(runsDir, story, start())).toMatchObject({ cases: [{ cause: "code" }] });
    spoil(runsDir, "a");
    expect(await healingForNewRun(runsDir, story, start())).toMatchObject({ cases: [], unlinked: {} });
  });

  it("keeps the workspace runs of a server-style index when the workspaces folder cannot be listed (#1675)", async () => {
    const wsRuns = join(tmp, "workspaces", "team", "runs");
    mkdirSync(wsRuns, { recursive: true });
    put(wsRuns, recent("w"));
    const server = new RunIndex(runsDir);
    await server.build();
    expect(server.briefs().map((b) => b.runId)).toEqual(["w"]);
    expect(await healingForNewRun(runsDir, story, start())).toMatchObject({ cases: [{ cause: "code" }] });
    gate.denied = join(tmp, "workspaces");
    try {
      expect(await healingForNewRun(runsDir, story, start())).toMatchObject({ cases: [], unlinked: {} });
      expect(server.briefs().map((b) => b.runId)).toEqual(["w"]);
    } finally {
      gate.denied = "";
    }
  });

  it("does not inherit from a folder it listed before and cannot list now (#1666)", async () => {
    put(runsDir, recent("a"));
    expect(await healingForNewRun(runsDir, story, start())).toMatchObject({ cases: [{ cause: "code" }] });
    gate.denied = runsDir;
    try {
      expect(await healingForNewRun(runsDir, story, start())).toMatchObject({ cases: [], unlinked: {} });
    } finally {
      gate.denied = "";
    }
  });

  /** A failed run `a` with an open case that the later run `b` closed, and the summary a resume of `a` starts from. */
  const closedByLater = (): RunSummary => {
    const a = recent("a");
    put(runsDir, a);
    put(runsDir, { ...recent("b"), healing: noteSuccess(a.healing as RunHealing, now().toISOString()), status: "succeeded" });
    return { runId: "a", flow: story.flow, status: "failed", startedAt: a.startedAt, vars: { github_repo: story.githubRepo, issue: story.issue }, healing: a.healing } as unknown as RunSummary;
  };

  it.each([
    ["is gone", (base: string, id: string) => rmSync(join(base, id), { recursive: true })],
    ["cannot be read", spoil],
  ])("uses no cached run while the refresh is blocked and the record %s (#1666 review)", async (_name, damage) => {
    const summary = closedByLater();
    // the cache is filled: the case is closed from it
    expect((await healingBeforeResume(runsDir, summary, now().toISOString()))!.cases[0]!.endedAt).toBeDefined();
    damage(runsDir, "b");
    const held = hold(runsDir);
    try {
      for (const waitMs of [0, 1]) {
        const resumed = await healingBeforeResume(runsDir, summary, now().toISOString(), { waitMs });
        expect(resumed!.cases[0]!.endedAt).toBeUndefined();
        const at = start();
        expect(await healingForNewRun(runsDir, story, at, { waitMs })).toEqual({ cases: [], unlinked: { starts: [at] } });
      }
    } finally {
      held.release();
    }
    await vi.waitFor(() => expect(pendingReads(runsDir)).toBe(0));
  });

  it("does not close a resumed run's case from a record it cannot read any more (#1666)", async () => {
    const summary = closedByLater();
    const before = await healingBeforeResume(runsDir, summary, now().toISOString());
    expect(before!.cases[0]!.endedAt).toBeDefined();
    spoil(runsDir, "b");
    const after = await healingBeforeResume(runsDir, summary, now().toISOString());
    expect(after!.cases[0]!.endedAt).toBeUndefined();
  });

  it("says the history is still being read when the scan is not waited for, and keeps a new run unlinked", async () => {
    put(archive, recent("r1"));
    const f = await healingReport(runsDir, [], now(), { waitMs: 0 });
    expect(f.stillReading).toBe(true);
    expect(healingDigestLines(f)).toContain("the run history is still being read: the figures are incomplete");
    const fresh = mkdtempSync(join(tmp, "other-"));
    const at = now().toISOString();
    expect(await healingForNewRun(join(fresh, "runs"), story, { at, by: "rule" }, { waitMs: 0 })).toEqual({ cases: [], unlinked: { starts: [{ at, by: "rule" }] } });
    await healingHistory(runsDir, [], now()); // the scan in flight ends before the folder goes
  });

  it.each(["runs", "runs-archive"])("keeps a new run unlinked when the run an older version finished is in %s", async (where) => {
    const a = recent("a");
    put(runsDir, a);
    put(join(tmp, where), { ...recent("b"), healing: { cases: [{ ...(a.healing as RunHealing).cases[0]!, failures: 0 }] }, status: "succeeded" });
    const got = await healingForNewRun(runsDir, story, { at: now().toISOString(), by: "rule" });
    expect(got).toMatchObject({ cases: [], unlinked: {} });
    expect(await healingReport(runsDir, [], now())).toMatchObject({ incompatible: 1, windows: [{ open: 0 }, { open: 0 }] });
  });

  it("looks at an old archived file again only after an hour", async () => {
    put(archive, recent("r1"));
    const file = join(archive, "r1", "run.json");
    const long = new Date(Date.now() - 40 * 86_400_000);
    utimesSync(file, long, long);
    const at = now();
    expect((await healingHistory(runsDir, [], at)).runs).toHaveLength(0);
    utimesSync(file, at, at);
    expect((await healingHistory(runsDir, [], new Date(at.getTime() + 60_000))).runs).toHaveLength(0);
    expect((await healingHistory(runsDir, [], new Date(at.getTime() + 2 * 3_600_000))).runs).toHaveLength(1);
  });
});

describe("the cause of a sub-flow failure", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "healing-sub-"));
    mkdirSync(join(tmp, "repo", ".claude-factory", "flows"), { recursive: true });
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const config = ConfigSchema.parse({ isolate_agents: false, protected_branches: [] });
  const go = async (inner: string, outer = "") => {
    const repo = join(tmp, "repo");
    writeFileSync(join(repo, ".claude-factory", "flows", "sub.yaml"), `name: sub\nworkspace: inplace\nsteps:\n  - ${inner}\n`);
    const flow = parseFlow(`name: t\nworkspace: inplace\nsteps:\n  - {id: s, type: flow, flow: sub${outer}}`);
    return runFlow(flow, { task: "t", repo, runsDir: join(tmp, "runs"), config, vars: {} });
  };

  it.each([
    ["a loop limit", "{id: a, type: shell, run: \"false\", on_failure: a, max_visits: 2}", "", "failed", "loop-limit"],
    ["an ordinary failure", "{id: a, type: shell, run: \"false\"}", "", "failed", "code"],
    ["a loop limit, with on_failure: stop on the parent", "{id: a, type: shell, run: \"false\", on_failure: a, max_visits: 2}", ", on_failure: stop", "stopped", "loop-limit"],
  ])("names the inner step for %s", async (_name, inner, outer, status, cause) => {
    const s = await go(inner, outer);
    expect(s.status).toBe(status);
    expect(s.healing!.cases).toMatchObject([{ cause, step: "s/a" }]);
    expect(s.history.every((h) => !("problem" in h))).toBe(true);
  });
});
