// The watch after a deploy through the whole chain (#1793): the environment's settings, the deploy and check records, the real HTTP check
// on loopback, the monitor's finding and Your turn item, the approval through the route, the audit line, and the finding that clears.
// Nothing is inserted by hand as a proposal: the proposal is made by the watch itself.
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { clearDeployToken, setDeployToken } from "../src/auth/deploy-token.js";
import { addRepo } from "../src/auth/repos.js";
import { withAuthLock } from "../src/auth/store.js";
import { idsOfRecord } from "../src/containers/run-docker.js";
import { setRepoEnvironments } from "../src/environments/config.js";
import { readRepos, saveRecord, type DeployRecord } from "../src/environments/deploy-store.js";
import { saveCheckLocked, type CheckRecord } from "../src/environments/smoke-store.js";
import { rollbackProposed, rollbackTurns } from "../src/environments/watch-monitor.js";
import { watchDeploys } from "../src/environments/watch.js";
import { loadFindings } from "../src/monitor/findings.js";
import { Monitor } from "../src/monitor/monitor.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { fakeGithub } from "./helpers/fake-github.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs, type TestSession } from "./helpers/session.js";

// Clearly fake values. The repository token check needs the GitHub prefix; the credential check accepts only this exact value.
const PLACEHOLDER = "github_pat_placeholder-not-a-real-token";
vi.mock("../src/credentials/store.js", async (orig) => {
  const m = await orig<typeof import("../src/credentials/store.js")>();
  return { ...m, checkSecret: (type: Parameters<typeof m.checkSecret>[0], input: unknown) => (input === PLACEHOLDER ? input : m.checkSecret(type, input)) };
});
const GH_ENV = ["FAKE_GH_REF_FROM_REMOTE", "FAKE_GH_COMPARE_GIT"];
const REPO = "acme/app";
const ENV = "staging";
const MIN = 60_000;

let tmp: string;
let home: string;
let base: string;
let close: () => Promise<void>;
let kc: FakeKeychain;
let gh: ReturnType<typeof fakeGithub>;
let saved: string | undefined;
let ann: TestSession;
let rec: ReturnType<typeof addRepo>;
let loop: Server;
let loopBase: string;
let healthStatus = 200;
let clock: number;
let monitor: Monitor;
let findingsFile: string;
let main: string;
let dev: string;
let logs: string[];

const dispatchFile = () => `${process.env.FAKE_GH_LOG}.dispatches`;
const dispatches = (): Array<Record<string, unknown>> =>
  existsSync(dispatchFile()) ? readFileSync(dispatchFile(), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [];
const deployLines = (): Array<{ result: string; detail: string; by: string }> =>
  existsSync(join(home, "audit.jsonl"))
    ? readFileSync(join(home, "audit.jsonl"), "utf8").split("\n").filter((l) => l.includes('"deploy-start"')).map((l) => JSON.parse(l) as { result: string; detail: string; by: string })
    : [];

async function call(who: TestSession, method: string, path: string, body?: unknown) {
  const r = await fetch(base + path, {
    method,
    headers: { ...who.headers(method), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  return { status: r.status, text, json: () => JSON.parse(text) as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

const iso = (min: number): string => new Date(T0 + min * MIN).toISOString();
const T0 = Math.floor(Date.now() / MIN) * MIN - 120 * MIN;

/** A succeeded deploy of `commit` that is stored as the environment's record, and its check: passed, with the loopback address. */
function deployed(commit: string, min: number): string {
  const id = randomUUID();
  const d: DeployRecord = { id, environment: ENV, githubEnvironment: "Staging", workflow: "deploy.yml", workflowRef: commit === main ? "main" : "develop", ref: commit, commit, by: ann.user.id, startedAt: iso(min), state: "succeeded" };
  const check: CheckRecord = {
    id: randomUUID(), source: "deploy", sourceId: id, environment: ENV, githubEnvironment: "Staging", commit, by: ann.user.id, createdAt: iso(min), checkedAt: iso(min),
    state: "passed", address: loopBase, paths: [], skipped: 0,
  };
  withAuthLock(() => {
    saveRecord(readRepos(), REPO, d);
    saveCheckLocked(REPO, ENV, check);
  });
  return id;
}

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  tmp = mkdtempSync(join(tmpdir(), "deploy-watch-chain-"));
  home = join(tmp, "home");
  process.env.FACTORY_HOME = home;
  mkdirSync(home, { recursive: true });
  gh = fakeGithub();
  kc = fakeKeychain();
  // the loopback check target: every path answers healthStatus (the address itself is checked first, then /health)
  loop = createServer((_req, res) => {
    res.statusCode = healthStatus;
    res.end();
  });
  await new Promise<void>((ok) => loop.listen(0, "127.0.0.1", () => ok()));
  loopBase = `http://127.0.0.1:${(loop.address() as AddressInfo).port}/`;
  ({ close, base } = await startTestServer({ repo: tmp, runsDir: join(tmp, "runs"), claudeBin: resolve("tests/fixtures/fake-claude.mjs"), watchers: false }));
  ann = await signInAs(base, { name: "Ann", email: "ann@example.com", role: "user" });
  rec = addRepo(ann.user.id, { url: REPO, method: "github-token", token: PLACEHOLDER });
  await setRepoEnvironments({ id: rec.id, all: idsOfRecord(rec) }, [
    { name: ENV, github_environment: "Staging", workflow: "deploy.yml", watch_minutes: 5, smoke: { paths: ["/health"] } },
  ], ann.user.id);
  // the fake remote: main is the good commit, develop is one commit ahead of it
  main = gh.remoteGit("rev-parse", "main").trim();
  const tree = gh.remoteGit("rev-parse", "main^{tree}").trim();
  dev = gh.remoteGit("commit-tree", tree, "-p", main, "-m", "dev").trim();
  gh.remoteGit("update-ref", "refs/heads/develop", dev);
  Object.assign(process.env, { FAKE_GH_REF_FROM_REMOTE: "1", FAKE_GH_COMPARE_GIT: gh.remote });
  findingsFile = join(tmp, "monitor-findings.json");
  logs = [];
  clock = T0;
  monitor = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
    scheduler: new Scheduler({ runsDir: join(tmp, "runs"), config: () => ConfigSchema.parse({}) }),
    watchers: () => [],
    thresholds: () => ConfigSchema.parse({}).monitor,
    log: (m) => logs.push(m),
    file: findingsFile,
    detectors: [rollbackProposed],
    now: () => new Date(clock),
    deployWatch: (now, signal) => watchDeploys(now, { signal, log: (m) => logs.push(m) }),
  });
});

afterAll(async () => {
  monitor.stop();
  await monitor.busy();
  await close();
  await new Promise<void>((ok) => loop.close(() => ok()));
  for (const k of GH_ENV) delete process.env[k];
  gh.restore();
  kc.remove();
  clearDeployToken();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  setDeployToken(PLACEHOLDER);
});

describe("the watch after a deploy, through the whole chain (#1793)", () => {
  it("proposes a rollback after two failed checks, shows it, approves it through the route, and the finding clears", async () => {
    // an earlier good deploy (main), then the latest deploy (develop), whose checks start to fail
    const goodId = deployed(main, -60);
    const latestId = deployed(dev, 0);

    // the first check of the monitor: the watch starts from the deploy's own check (round 0)
    await monitor.tick(true);
    console.log("DBG1", JSON.stringify(logs));

    // the monitor checks about every five minutes; the app answers 500 on /health from now on
    healthStatus = 500;
    clock = T0 + 5.2 * MIN;
    await monitor.tick(true);
    clock = T0 + 10.4 * MIN;
    await monitor.tick(true);

    // the finding and the Your turn item exist, and the deploy page lists the proposal with its target
    const open = () => loadFindings(findingsFile).findings.filter((f) => f.detector === "rollback-proposed" && !f.gone);
    expect(open()).toHaveLength(1);
    expect(open()[0]).toMatchObject({ repo: REPO, evidence: { lines: [`${ENV}: / failed`] } });
    const turns = rollbackTurns("mon");
    expect(turns).toHaveLength(1);
    expect(turns[0]?.next.where?.url).toBe(`#/repos/${rec.id}`);
    const listed = await call(ann, "GET", `/api/repos/${rec.id}/deploys`);
    expect(listed.status).toBe(200);
    expect(listed.json().rollbacks).toEqual([expect.objectContaining({ environment: ENV, deploymentId: goodId, from: dev, to: main, failing: "/" })]);
    expect(JSON.stringify(listed.json().rollbacks)).not.toContain(ann.user.id);

    // approval: the owner's request deploys the earlier commit through the environment's workflow
    const approved = await call(ann, "POST", `/api/repos/${rec.id}/environments/${ENV}/rollback`, { deploymentId: goodId });
    expect(approved.status).toBe(202);
    expect(approved.json().deploy).toMatchObject({ environment: ENV, commit: main });
    expect(dispatches().at(-1)).toMatchObject({ ref: "main", inputs: { ref: main, environment: "Staging" } });
    const line = deployLines().at(-1);
    expect(line).toMatchObject({ by: ann.user.id });
    expect(line?.detail).toContain(`commit ${main}`);
    expect(line?.detail).toContain(`rollback from commit ${dev}`);
    expect(line?.detail).not.toContain(latestId);
    expect((await call(ann, "GET", `/api/repos/${rec.id}/deploys`)).json().rollbacks).toEqual([]);

    // the next check: the proposal is ended, so the finding clears and the Your turn item is gone
    clock = T0 + 10.6 * MIN;
    await monitor.tick(true);
    expect(open()).toEqual([]);
    expect(rollbackTurns("mon")).toEqual([]);
  });
});
