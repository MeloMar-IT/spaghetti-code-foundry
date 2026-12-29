// The check of the running app (#1933): the SmokeService with a fake GitHub, a fake probe, a fake token reader and a temporary data folder.
// Unit tests: `tick()` is called directly and the clock is a number. The deploy hook at the end uses the real DeployService and store.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auditPath } from "../src/auth/audit.js";
import type { DeployTokenRead } from "../src/auth/deploy-token.js";
import { addRepo } from "../src/auth/repos.js";
import { withAuthLock } from "../src/auth/store.js";
import { idsOfRecord } from "../src/containers/run-docker.js";
import { environmentsPath, setRepoEnvironments } from "../src/environments/config.js";
import { DeployService } from "../src/environments/deploy.js";
import { GitHubFailed, type DeployGitHub, type DispatchBody } from "../src/environments/deploy-github.js";
import { DISPATCH_FAILED, DISPATCH_UNKNOWN, NO_TOKEN } from "../src/environments/deploy-text.js";
import { readRepos, recordOf, saveRecord, type DeployRecord } from "../src/environments/deploy-store.js";
import type { DeploymentReader } from "../src/environments/read.js";
import {
  HAS_LOGIN, INTERRUPTED_CHECK, NO_ADDRESS, NOT_HTTPS, NOT_SERVED, SMOKE_NO_RUN, TOO_LONG, WORKFLOW_HELD, WORKFLOW_INTERRUPTED, ARTIFACTS_FAILED,
} from "../src/environments/smoke.js";
import { MAX_CONCURRENT, MAX_PER_TICK, RETRY_MS, SmokeService, WINDOW_MS, type SmokeTarget } from "../src/environments/smoke-service.js";
import { allChecks, allQueued, environmentChecksPath, queueDeployCheckLocked, readChecks, saveCheckLocked, smokeOf, type CheckRecord } from "../src/environments/smoke-store.js";
import { smokeTargets } from "../src/server/api-environments.js";
import type { ProbeOnce } from "../src/product-faults/probe.js";

// built at run time, so this file holds no token-shaped string
const TOKEN = "fake-" + "Wd4".repeat(8);
const REPO = "acme/app";
const USER = randomUUID();
const A = "a".repeat(40);
const B = "b".repeat(40);
const START = Date.parse("2030-01-01T00:00:00Z");

class FakeGh implements DeployGitHub {
  dispatches: Array<{ workflow: string; body: DispatchBody }> = [];
  runs = new Map<number, unknown>();
  runReads = 0;
  dispatchFails: "failed" | "unclear" | undefined;
  noRunId = false;
  async branchCommit(): Promise<string | "gone"> {
    return A;
  }
  async contains(): Promise<boolean> {
    return false;
  }
  async dispatch(_repo: string, workflow: string, body: DispatchBody): Promise<{ runId?: number; url?: string }> {
    if (this.dispatchFails) throw new GitHubFailed(this.dispatchFails);
    this.dispatches.push({ workflow, body });
    return this.noRunId ? {} : { runId: 4242, url: `https://github.com/${REPO}/actions/runs/4242` };
  }
  async run(_repo: string, runId: number): Promise<unknown> {
    this.runReads++;
    if (!this.runs.has(runId)) throw new GitHubFailed("failed");
    return this.runs.get(runId);
  }
  async listRuns(): Promise<unknown> {
    return { total_count: 0, workflow_runs: [] };
  }
}

class FakeReader implements DeploymentReader {
  list: Array<{ id: number; sha: string; status: { state: string; environment_url?: unknown } }> = [];
  fails = false;
  gate: Promise<void> | undefined;
  async deployments(): Promise<unknown> {
    if (this.gate) await this.gate;
    if (this.fails) throw new Error("down");
    return this.list.map((d) => ({ id: d.id, sha: d.sha, created_at: "2030-01-01T00:00:00Z" }));
  }
  async statuses(_repo: string, id: number): Promise<unknown> {
    const d = this.list.find((x) => x.id === id);
    return d ? [{ ...d.status, created_at: "2030-01-01T00:00:00Z" }] : [];
  }
}

let home: string;
let saved: string | undefined;
let gh: FakeGh;
let reader: FakeReader;
let logs: string[];
let tokenRead: DeployTokenRead;
let now: number;
let paused: boolean;
let off: boolean;
let targets: SmokeTarget[];
let statuses: Record<string, number>;
let probed: string[];
let active: number;
let maxActive: number;
let onProbe: () => void;
let artifactsAnswer: unknown;
let artifactsFail: boolean;
let services: SmokeService[];

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), "smoke-service-")));
  process.env.FACTORY_HOME = home;
  gh = new FakeGh();
  reader = new FakeReader();
  logs = [];
  tokenRead = { state: "stored", value: TOKEN };
  now = START;
  paused = false;
  off = false;
  targets = [];
  statuses = {};
  probed = [];
  active = 0;
  maxActive = 0;
  onProbe = () => undefined;
  artifactsAnswer = { total_count: 0, artifacts: [] };
  artifactsFail = false;
  services = [];
});
afterEach(async () => {
  for (const s of services) await s.stop();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

const probe: ProbeOnce = async (url) => {
  active++;
  maxActive = Math.max(maxActive, active);
  probed.push(url.href);
  onProbe();
  await new Promise<void>((r) => setImmediate(r));
  active--;
  return { result: { kind: "status", status: statuses[url.pathname] ?? 200 } };
};

function make(over: { stopWaitMs?: number; probe?: ProbeOnce; token?: () => Promise<DeployTokenRead> } = {}): SmokeService {
  const s = new SmokeService({
    targets: () => targets, home, github: () => gh, token: over.token ?? (async () => tokenRead), reader, probe: over.probe ?? probe,
    artifacts: async () => {
      if (artifactsFail) throw new Error("down");
      return artifactsAnswer;
    },
    now: () => now, log: (m) => logs.push(m), off: () => off, paused: () => paused, pathMs: 1000, ...(over.stopWaitMs ? { stopWaitMs: over.stopWaitMs } : {}),
  });
  services.push(s);
  return s;
}

const target = (over: Partial<SmokeTarget> = {}): SmokeTarget => ({
  source: "preview", sourceId: randomUUID(), githubRepo: REPO, env: "preview-12", environment: "preview", githubEnvironment: "preview-12", commit: A, ref: "feature/12",
  by: USER, doneAt: START - 60_000, address: "https://app.example.com", issue: 12, runId: "run-1", smoke: { paths: ["/", "/health"] }, ...over,
});
const checkOf = (t: SmokeTarget): CheckRecord => {
  const r = allChecks(readChecks()).find((x) => x.rec.sourceId === t.sourceId)?.rec;
  if (!r) throw new Error("no record");
  return r;
};
const countOf = (): number => allChecks(readChecks()).length;
const smokeLines = (): string[] => (existsSync(auditPath()) ? readFileSync(auditPath(), "utf8").split("\n").filter((l) => l.includes('"smoke-start"')) : []);
const run = (over: Record<string, unknown>): void => void gh.runs.set(4242, { id: 4242, ...over });
const withSmoke = (over: Partial<SmokeTarget> = {}): SmokeTarget => target({ smoke: { paths: ["/", "/health"], workflow: "smoke.yml" }, ...over });

describe("the paths", () => {
  it("checks the address and its paths, and saves a passed record", async () => {
    const t = target();
    targets = [t];
    await make().tick();
    const r = checkOf(t);
    expect(r.state).toBe("passed");
    expect(r.address).toBe("https://app.example.com/");
    expect(r.paths.map((p) => p.status)).toEqual([200, 200, 200]);
    expect(gh.dispatches).toEqual([]);
    expect(smokeOf(REPO, t.sourceId)?.state).toBe("passed");
  });

  it("fails with the failing path", async () => {
    statuses = { "/health": 503 };
    const t = target();
    targets = [t];
    await make().tick();
    expect(checkOf(t)).toMatchObject({ state: "failed", failing: "/health" });
  });

  it.each([
    ["http://example.com", NOT_HTTPS],
    ["https://user:secret-word@example.com", HAS_LOGIN],
  ])("makes no request for %s, stores no address and gives unknown", async (address, reason) => {
    const t = withSmoke({ address });
    targets = [t];
    await make().tick();
    expect(probed).toEqual([]);
    expect(gh.dispatches).toEqual([]);
    const r = checkOf(t);
    expect(r).toMatchObject({ state: "unknown", reason });
    expect(r.address).toBeUndefined();
    const everything = readFileSync(environmentChecksPath(), "utf8") + JSON.stringify(smokeOf(REPO, t.sourceId)) + logs.join("\n");
    expect(everything).not.toContain("secret-word");
  });
});

describe("the smoke workflow", () => {
  it("is dispatched with the commit and the GitHub environment, and the record is running", async () => {
    const t = withSmoke();
    targets = [t];
    await make().tick();
    expect(gh.dispatches).toEqual([{ workflow: "smoke.yml", body: { ref: "feature/12", inputs: { ref: A, environment: "preview-12" }, return_run_details: true } }]);
    const r = checkOf(t);
    expect(r.state).toBe("running");
    expect(r.workflow).toMatchObject({ file: "smoke.yml", state: "queued", runId: 4242, url: `https://github.com/${REPO}/actions/runs/4242` });
    expect(smokeLines()).toHaveLength(1);
  });

  it("is followed to its end: passed, with up to 20 artifacts and the number left out", async () => {
    const t = withSmoke();
    targets = [t];
    const s = make();
    await s.tick();
    run({ status: "in_progress" });
    await s.tick();
    expect(checkOf(t).workflow?.state).toBe("running");
    run({ status: "completed", conclusion: "success" });
    artifactsAnswer = {
      total_count: 25,
      artifacts: Array.from({ length: 22 }, (_, i) => ({ id: i + 1, name: i === 3 ? "bad\u0007name" : `report-${i}`, size_in_bytes: 100 + i, expired: i === 0 })),
    };
    await s.tick();
    const r = checkOf(t);
    expect(r.state).toBe("passed");
    expect(r.workflow).toMatchObject({ state: "succeeded", url: `https://github.com/${REPO}/actions/runs/4242`, artifactsLeft: 5 });
    expect(r.workflow?.artifacts).toHaveLength(20);
    expect(r.workflow?.artifacts?.[2]).toEqual({ id: 4, name: "(unnamed)", bytes: 103, url: `https://github.com/${REPO}/actions/runs/4242/artifacts/4` });
    expect(smokeLines()).toHaveLength(1);
  });

  it("gives failed with the workflow file when the run fails", async () => {
    const t = withSmoke();
    targets = [t];
    const s = make();
    await s.tick();
    run({ status: "completed", conclusion: "failure" });
    await s.tick();
    expect(checkOf(t)).toMatchObject({ state: "failed", failing: "smoke.yml" });
  });

  it("keeps the workflow state and sets artifactsError when the artifacts cannot be read", async () => {
    const t = withSmoke();
    targets = [t];
    const s = make();
    await s.tick();
    run({ status: "completed", conclusion: "success" });
    artifactsFail = true;
    await s.tick();
    expect(checkOf(t)).toMatchObject({ state: "passed", workflow: { state: "succeeded", artifactsError: ARTIFACTS_FAILED } });
  });

  it("is asked again when the run answer cannot be read", async () => {
    const t = withSmoke();
    targets = [t];
    const s = make();
    await s.tick();
    run({ status: "mystery" }); // no state of a run
    await s.tick();
    expect(checkOf(t).workflow?.state).toBe("queued");
    run({ status: "completed", conclusion: "success" });
    await s.tick();
    expect(checkOf(t).state).toBe("passed");
  });

  it("is unknown when GitHub gives no run id, and when it refuses", async () => {
    gh.noRunId = true;
    const t = withSmoke();
    targets = [t];
    await make().tick();
    expect(checkOf(t)).toMatchObject({ state: "unknown", reason: SMOKE_NO_RUN });
    gh.noRunId = false;
    gh.dispatchFails = "failed";
    const u = withSmoke();
    targets = [u];
    await make().tick();
    expect(checkOf(u)).toMatchObject({ state: "unknown", reason: DISPATCH_FAILED });
    gh.dispatchFails = "unclear";
    const v = withSmoke();
    targets = [v];
    await make().tick();
    expect(checkOf(v)).toMatchObject({ state: "unknown", reason: DISPATCH_UNKNOWN });
    expect(smokeLines()).toHaveLength(3); // one line for each start, whatever came of it
  });

  it("is given up after 2 hours", async () => {
    const t = withSmoke();
    targets = [t];
    const s = make();
    await s.tick();
    now += 2 * 3_600_000 + 1;
    await s.tick();
    expect(checkOf(t)).toMatchObject({ state: "unknown", workflow: { state: "unknown", reason: TOO_LONG } });
  });

  it("is still followed after a failed path, and the result stays failed with the path", async () => {
    statuses = { "/health": 503 };
    const t = withSmoke();
    targets = [t];
    const s = make();
    await s.tick();
    expect(checkOf(t)).toMatchObject({ state: "failed", failing: "/health", workflow: { state: "queued" } });
    run({ status: "completed", conclusion: "success" });
    await s.tick();
    expect(checkOf(t)).toMatchObject({ state: "failed", failing: "/health", workflow: { state: "succeeded" } });
  });

  it("is not started without a token: the result is unknown with the fixed reason", async () => {
    tokenRead = { state: "missing" };
    const t = withSmoke();
    targets = [t];
    await make().tick();
    expect(gh.dispatches).toEqual([]);
    expect(checkOf(t)).toMatchObject({ state: "unknown", reason: NO_TOKEN });
  });
});

describe("pause, stop and checked once", () => {
  it("holds new checks while paused", async () => {
    paused = true;
    targets = [target()];
    await make().tick();
    expect(countOf()).toBe(0);
    expect(probed).toEqual([]);
  });

  it("does not dispatch when the pause starts during the path checks", async () => {
    onProbe = () => {
      paused = true;
    };
    const t = withSmoke();
    targets = [t];
    await make().tick();
    expect(gh.dispatches).toEqual([]);
    expect(checkOf(t)).toMatchObject({ state: "unknown", reason: WORKFLOW_HELD });
    expect(smokeLines()).toEqual([]);
  });

  it("does not dispatch when the server is retired right before the dispatch", async () => {
    const t = withSmoke();
    targets = [t];
    // the token is read just before the start of the workflow is saved: this is the last moment before the dispatch
    await make({
      token: async () => {
        if (probed.length > 0) off = true;
        return tokenRead;
      },
    }).tick();
    expect(gh.dispatches).toEqual([]);
    expect(checkOf(t)).toMatchObject({ state: "unknown", reason: WORKFLOW_HELD });
  });

  it("starts nothing after a stop that came during a delayed address read", async () => {
    let release: () => void = () => undefined;
    reader.gate = new Promise<void>((r) => {
      release = r;
    });
    reader.list = [{ id: 1, sha: A, status: { state: "success", environment_url: "https://app.example.com" } }];
    const t = withSmoke({ source: "deploy", env: "staging", environment: "staging", githubEnvironment: "Staging", ref: "main" });
    delete t.address;
    targets = [t];
    const s = make({ stopWaitMs: 50 });
    const ticking = s.tick();
    await s.stop();
    release();
    await ticking;
    expect(probed).toEqual([]);
    expect(gh.dispatches).toEqual([]);
    expect(countOf()).toBe(0);
  });

  it("starts no queued target after the pause begins", async () => {
    onProbe = () => {
      paused = true;
    };
    targets = Array.from({ length: MAX_CONCURRENT + 2 }, () => target());
    await make().tick();
    expect(countOf()).toBe(MAX_CONCURRENT);
  });

  it("checks a source once: a second sweep and a new service make no new request or dispatch", async () => {
    const t = withSmoke();
    targets = [t];
    await make().tick();
    run({ status: "in_progress" });
    const calls = probed.length;
    await make().tick();
    await make().tick();
    expect(probed).toHaveLength(calls);
    expect(gh.dispatches).toHaveLength(1);
    expect(countOf()).toBe(1);
  });

  it("does not check a source whose record a newer version wrote and this one cannot read", async () => {
    const t = withSmoke();
    targets = [t];
    const later = { id: randomUUID(), sourceId: t.sourceId, createdAt: new Date(START).toISOString(), state: "passed", futureField: 1 };
    writeFileSync(environmentChecksPath(), JSON.stringify({ version: 1, repos: { [REPO]: { "preview-12": { checks: [later] } } } }));
    await make().tick();
    expect(probed).toEqual([]);
    expect(gh.dispatches).toEqual([]);
  });

  it("checks nothing older than 24 hours", async () => {
    targets = [target({ doneAt: START - WINDOW_MS - 1 })];
    await make().tick();
    expect(countOf()).toBe(0);
  });

  it("takes 10 targets at a tick and at most 3 at a time", async () => {
    targets = Array.from({ length: 12 }, (_, i) => target({ doneAt: START - 100_000 + i }));
    const s = make();
    await s.tick();
    expect(countOf()).toBe(MAX_PER_TICK);
    expect(maxActive).toBeLessThanOrEqual(MAX_CONCURRENT);
    expect(maxActive).toBeGreaterThan(1);
    await s.tick();
    expect(countOf()).toBe(12);
  });

  it("resolves stop() inside its bound while a check hangs, and sends nothing after it", async () => {
    const hang: ProbeOnce = (url, _ms, signal) =>
      new Promise((resolve) => {
        probed.push(url.href);
        signal?.addEventListener("abort", () => resolve({ result: { kind: "timeout" } }), { once: true });
      });
    const t = withSmoke();
    targets = [t];
    const s = make({ stopWaitMs: 100, probe: hang });
    const ticking = s.tick();
    await vi.waitFor(() => expect(probed.length).toBe(1));
    await s.stop();
    await ticking;
    expect(gh.dispatches).toEqual([]);
    expect(checkOf(t).state).toBe("starting");
    expect(probed).toHaveLength(1);
  });
});

describe("a restart", () => {
  const starting = (t: SmokeTarget, over: Partial<CheckRecord> = {}): CheckRecord => ({
    id: randomUUID(), source: "preview", sourceId: t.sourceId, environment: "preview", githubEnvironment: "preview-12", commit: A, by: USER,
    createdAt: new Date(START).toISOString(), checkedAt: new Date(START).toISOString(), state: "starting", paths: [], skipped: 0, address: "https://app.example.com/", ...over,
  });
  const put = (r: CheckRecord): void => void withAuthLock(() => saveCheckLocked(REPO, "preview-12", r));

  it("recovers a check that was cut off as unknown, with no request and no audit line", async () => {
    const t = withSmoke();
    targets = [t];
    put(starting(t));
    await make().tick();
    expect(checkOf(t)).toMatchObject({ state: "unknown", reason: INTERRUPTED_CHECK });
    expect(probed).toEqual([]);
    expect(gh.dispatches).toEqual([]);
    expect(smokeLines()).toEqual([]);
  });

  it("recovers a cut-off workflow start with exactly one smoke-start line, and no dispatch", async () => {
    const t = withSmoke();
    targets = [t];
    put(starting(t, { workflow: { file: "smoke.yml", state: "starting", startedAt: new Date(START).toISOString() } }));
    const s = make();
    await s.tick();
    await s.tick();
    expect(checkOf(t)).toMatchObject({ state: "unknown", reason: WORKFLOW_INTERRUPTED, workflow: { state: "unknown", reason: WORKFLOW_INTERRUPTED } });
    expect(gh.dispatches).toEqual([]);
    expect(smokeLines()).toHaveLength(1);
  });
});

describe("a failed audit replay", () => {
  it("is tried again at a later sweep with no new targets, and then the owed line is written once", async () => {
    const op = randomUUID();
    const owed = { op, by: USER, target: REPO, detail: `smoke workflow smoke.yml started by the Foundry, result ok, op ${op}`, result: "ok" };
    writeFileSync(environmentChecksPath(), JSON.stringify({ version: 1, repos: { [REPO]: { "preview-12": { checks: [], pendingAudit: owed } } } }));
    // the audit log cannot be read while it is a folder: the replay fails
    mkdirSync(auditPath());
    targets = [];
    const s = make();
    await s.tick();
    expect(readFileSync(environmentChecksPath(), "utf8")).toContain("pendingAudit");
    rmSync(auditPath(), { recursive: true });
    await s.tick();
    expect(readFileSync(environmentChecksPath(), "utf8")).not.toContain("pendingAudit");
    expect(smokeLines()).toHaveLength(1);
    await make().tick();
    expect(smokeLines()).toHaveLength(1);
  });
});

describe("the address of a deploy", () => {
  const deployTarget = (): SmokeTarget => {
    const t = target({ source: "deploy", env: "staging", environment: "staging", githubEnvironment: "Staging", ref: "main" });
    delete t.address;
    return t;
  };

  it("is read from the deployment of this commit", async () => {
    reader.list = [{ id: 1, sha: A, status: { state: "success", environment_url: "https://deployed.example.com" } }];
    const t = deployTarget();
    targets = [t];
    await make().tick();
    expect(probed[0]).toBe("https://deployed.example.com/");
    expect(checkOf(t).state).toBe("passed");
  });

  it("gives NOT_SERVED for another commit, and NO_ADDRESS for no link", async () => {
    reader.list = [{ id: 1, sha: B, status: { state: "success", environment_url: "https://deployed.example.com" } }];
    const t = deployTarget();
    targets = [t];
    await make().tick();
    expect(checkOf(t)).toMatchObject({ state: "unknown", reason: NOT_SERVED });
    reader.list = [{ id: 1, sha: A, status: { state: "success" } }];
    const u = deployTarget();
    targets = [u];
    await make().tick();
    expect(checkOf(u)).toMatchObject({ state: "unknown", reason: NO_ADDRESS });
    expect(probed).toEqual([]);
  });

  it("writes nothing when the read fails, and tries again after 5 minutes", async () => {
    reader.fails = true;
    const t = deployTarget();
    targets = [t];
    const s = make();
    await s.tick();
    expect(countOf()).toBe(0);
    reader.fails = false;
    reader.list = [{ id: 1, sha: A, status: { state: "success", environment_url: "https://deployed.example.com" } }];
    await s.tick();
    expect(countOf()).toBe(0); // not yet
    now += RETRY_MS;
    await s.tick();
    expect(checkOf(t).state).toBe("passed");
  });
});

describe("the deploy hook", () => {
  const deploy = (state: DeployRecord["state"] = "queued", id = randomUUID()): DeployRecord => ({
    id, environment: "staging", githubEnvironment: "Staging", workflow: "deploy.yml", workflowRef: "main", ref: "main", commit: A, by: USER,
    startedAt: new Date(Date.now() - 60_000).toISOString(), checkedAt: new Date(Date.now() - 60_000).toISOString(), state, ...(state === "queued" ? { runId: 77 } : {}),
  });
  const put = (d: DeployRecord): void => void withAuthLock(() => saveRecord(readRepos(), REPO, d));
  const stored = (): DeployRecord | undefined => recordOf(readRepos(), REPO, "staging");
  const succeeded = { id: 77, status: "completed", conclusion: "success" };
  const deployer = (hook?: (githubRepo: string, rec: DeployRecord) => void): DeployService =>
    new DeployService({ github: () => gh, token: async () => tokenRead, log: (m) => logs.push(m), ...(hook ? { onSucceeded: hook } : {}) });

  beforeEach(async () => {
    const rec = addRepo(USER, { url: REPO, method: "none" }, { ownerOk: () => true });
    await setRepoEnvironments({ id: rec.id, all: idsOfRecord(rec) }, [{ name: "staging", github_environment: "Staging", workflow: "deploy.yml", smoke: { paths: ["/"] } }], USER);
    gh.runs.set(77, succeeded);
  });

  it("queues a deploy that succeeded, and a later deploy of the environment does not drop it", async () => {
    const first = deploy();
    put(first);
    await deployer(queueDeployCheckLocked).refresh(REPO, "staging");
    expect(stored()?.state).toBe("succeeded");
    expect(allQueued(readChecks()).map((x) => x.q.sourceId)).toEqual([first.id]);
    put({ ...deploy("starting"), runId: undefined }); // a newer deploy overwrites the record in deploys.json
    expect(smokeTargets().map((t) => t.sourceId)).toEqual([first.id]);
  });

  it("does not save the success when the queue cannot be written, and the earlier record stays", async () => {
    writeFileSync(environmentChecksPath(), "{ broken");
    const first = deploy();
    put(first);
    await deployer(queueDeployCheckLocked).refresh(REPO, "staging");
    expect(stored()).toEqual(first);
    expect(logs.some((m) => m.includes("could not be queued"))).toBe(true);
  });

  it("still checks a source once when the process stops between the queue write and the success save", async () => {
    const first = deploy();
    put(first);
    await deployer((r, d) => {
      queueDeployCheckLocked(r, d);
      throw new Error("stopped here");
    }).refresh(REPO, "staging");
    expect(stored()).toEqual(first); // not saved as succeeded
    reader.list = [{ id: 1, sha: A, status: { state: "success", environment_url: "https://deployed.example.com" } }];
    const s = new SmokeService({ targets: (n) => smokeTargets(n), home, github: () => gh, token: async () => tokenRead, reader, probe, off: () => false, paused: () => false });
    services.push(s);
    await s.tick();
    expect(probed).toHaveLength(2); // the address and "/"
    await deployer(queueDeployCheckLocked).refresh(REPO, "staging"); // the success is saved at the next look; the source has a record: not queued again
    expect(stored()?.state).toBe("succeeded");
    expect(allQueued(readChecks())).toEqual([]);
    await s.tick();
    await new SmokeService({ targets: (n) => smokeTargets(n), home, github: () => gh, token: async () => tokenRead, reader, probe, off: () => false, paused: () => false }).tick();
    expect(probed).toHaveLength(2);
    expect(countOf()).toBe(1);
  });

  it("does not save the success while the environments cannot be read, and saves it with its queue entry once they can", async () => {
    const original = readFileSync(environmentsPath(), "utf8");
    const first = deploy();
    put(first);
    writeFileSync(environmentsPath(), "{ broken");
    await deployer(queueDeployCheckLocked).refresh(REPO, "staging");
    expect(stored()).toEqual(first);
    expect(allQueued(readChecks())).toEqual([]);
    writeFileSync(environmentsPath(), original);
    await deployer(queueDeployCheckLocked).refresh(REPO, "staging");
    expect(stored()?.state).toBe("succeeded");
    expect(allQueued(readChecks()).map((x) => x.q.sourceId)).toEqual([first.id]);
    // a later deploy of the same environment replaces the record; the earlier one is still checked
    put({ ...deploy("starting"), id: randomUUID(), runId: undefined });
    expect(smokeTargets().map((t) => t.sourceId)).toEqual([first.id]);
  });

  it("writes no check file without the hook, and queues nothing for an environment without smoke settings", async () => {
    put(deploy());
    await deployer().refresh(REPO, "staging");
    expect(stored()?.state).toBe("succeeded");
    expect(existsSync(environmentChecksPath())).toBe(false);
    const other = { ...deploy(), environment: "qa" };
    withAuthLock(() => queueDeployCheckLocked(REPO, { ...other, state: "succeeded" }));
    expect(existsSync(environmentChecksPath())).toBe(false);
  });
});
