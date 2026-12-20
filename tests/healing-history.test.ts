// The healing history (#1653): read in batches without blocking, runs an older version finished, and sub-flow causes.
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { runFlow } from "../src/engine/runner.js";
import { parseFlow } from "../src/flow/load.js";
import { healingForNewRun, healingHistory, healingReport } from "../src/monitor/healing-history.js";
import { healingDigestLines, noteFailure, type HealingRun, type RunHealing } from "../src/monitor/healing.js";

const listings = vi.hoisted(() => [] as string[]);
// a read of `gate.dir` waits for `gate.wait` (set by a test), so a read can be held open on purpose
const gate = vi.hoisted(() => ({ dir: "", wait: undefined as Promise<void> | undefined }));
vi.mock("node:fs/promises", async (orig) => {
  const real = await orig<typeof import("node:fs/promises")>();
  return {
    ...real,
    readdir: (async (path: string, o?: never) => {
      listings.push(String(path));
      if (gate.wait && String(path) === gate.dir) await gate.wait;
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
