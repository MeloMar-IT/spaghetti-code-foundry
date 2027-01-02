// test-budget: one real server started once for the file (a few seconds); the chain is the real route, the real gh call and the fake gh.
// Deploying an environment (#1790): POST repos/:id/environments/:env/deploy and GET repos/:id/deploys through the whole chain.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withAuthLock } from "../src/auth/store.js";
import { readRepos, saveRecord } from "../src/environments/deploy-store.js";
import { updateEntry } from "../src/environments/watch-store.js";
import { clearDeployToken, setDeployToken } from "../src/auth/deploy-token.js";
import { addRepo } from "../src/auth/repos.js";
import { idsOfRecord } from "../src/containers/run-docker.js";
import { setRepoEnvironments } from "../src/environments/config.js";
import { DeployService, deploysPath } from "../src/environments/deploy.js";
import { fakeGithub } from "./helpers/fake-github.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs, type TestSession } from "./helpers/session.js";

// Clearly fake values. The repository token check needs the GitHub prefix; the credential check accepts only these exact values.
const PLACEHOLDER = "github_pat_placeholder-not-a-real-token";
const PLACEHOLDER_2 = "github_pat_placeholder-second-not-real";
vi.mock("../src/credentials/store.js", async (orig) => {
  const m = await orig<typeof import("../src/credentials/store.js")>();
  return { ...m, checkSecret: (type: Parameters<typeof m.checkSecret>[0], input: unknown) => (input === PLACEHOLDER || input === PLACEHOLDER_2 ? input : m.checkSecret(type, input)) };
});
// built at run time, so this file holds no token-shaped string
const TOKEN = "fake-" + "Zk9".repeat(8);
const GH_ENV = ["FAKE_GH_REF_FROM_REMOTE", "FAKE_GH_COMPARE_GIT", "FAKE_GH_FAIL_ON", "FAKE_GH_FAIL_TEXT", "FAKE_GH_WORKFLOW_RUNS", "FAKE_GH_DISPATCH_NO_RUN"];

let tmp: string;
let home: string;
let base: string;
let close: () => Promise<void>;
let kc: FakeKeychain;
let gh: ReturnType<typeof fakeGithub>;
let auth: ReturnType<ReturnType<typeof fakeGithub>["authLog"]>;
let saved: string | undefined;
let admin: TestSession;
let ann: TestSession;
let bob: TestSession;
let annRepo: ReturnType<typeof addRepo>;
let main: string;
let dev: string;

const dispatchFile = () => `${process.env.FAKE_GH_LOG}.dispatches`;
const dispatches = (): Array<Record<string, unknown>> =>
  existsSync(dispatchFile()) ? readFileSync(dispatchFile(), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [];
const auditLines = (): Array<{ result: string; detail: string; by: string }> =>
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
const deploy = (who: TestSession, env: string, ref: string, extra: Record<string, unknown> = {}) => call(who, "POST", `/api/repos/${annRepo.id}/environments/${env}/deploy`, { ref, ...extra });

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  tmp = mkdtempSync(join(tmpdir(), "deploy-api-"));
  home = join(tmp, "home");
  process.env.FACTORY_HOME = home;
  mkdirSync(home, { recursive: true });
  gh = fakeGithub();
  kc = fakeKeychain();
  ({ close, base } = await startTestServer({ repo: tmp, runsDir: join(tmp, "runs"), claudeBin: resolve("tests/fixtures/fake-claude.mjs"), watchers: false }));
  admin = await signInAs(base);
  ann = await signInAs(base, { name: "Ann", email: "ann@example.com", role: "user" });
  bob = await signInAs(base, { name: "Bob", email: "bob@example.com", role: "user" });
  annRepo = addRepo(ann.user.id, { url: "acme/app", method: "github-token", token: PLACEHOLDER });
  await setRepoEnvironments({ id: annRepo.id, all: idsOfRecord(annRepo) }, [
    { name: "staging", github_environment: "Staging", workflow: "deploy.yml" },
    { name: "qa", github_environment: "QA", workflow: "deploy.yml" },
    { name: "bare", github_environment: "Bare" },
    { name: "uat", github_environment: "UAT", workflow: "deploy.yml" },
    { name: "canary", github_environment: "Canary", workflow: "deploy.yml" },
  ], ann.user.id);
  // the fake remote has main; develop is one commit ahead of it
  main = gh.remoteGit("rev-parse", "main").trim();
  const tree = gh.remoteGit("rev-parse", "main^{tree}").trim();
  dev = gh.remoteGit("commit-tree", tree, "-p", main, "-m", "dev").trim();
  gh.remoteGit("update-ref", "refs/heads/develop", dev);
  Object.assign(process.env, { FAKE_GH_REF_FROM_REMOTE: "1", FAKE_GH_COMPARE_GIT: gh.remote });
  auth = gh.authLog();
});
afterAll(async () => {
  await close();
  for (const k of GH_ENV) delete process.env[k];
  gh.restore();
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  setDeployToken(TOKEN);
  for (const k of ["FAKE_GH_FAIL_ON", "FAKE_GH_FAIL_TEXT", "FAKE_GH_WORKFLOW_RUNS", "FAKE_GH_DISPATCH_NO_RUN"]) delete process.env[k];
  auth.clear();
});

describe("the deploy routes", () => {
  it("a dry run names the commit and starts nothing", async () => {
    const r = await deploy(ann, "staging", "develop", { dryRun: true });
    expect(r.status).toBe(200);
    expect(r.json()).toMatchObject({ dryRun: true, environment: "staging", ref: "develop", commit: dev, workflow: "deploy.yml" });
    expect(dispatches()).toEqual([]);
    expect(auditLines()).toEqual([]);
  });

  it("another user gets 404, with no dispatch, no audit line and no GitHub call", async () => {
    const r = await call(bob, "POST", `/api/repos/${annRepo.id}/environments/staging/deploy`, { ref: "develop" });
    expect(r.status).toBe(404);
    expect((await call(bob, "GET", `/api/repos/${annRepo.id}/deploys`)).status).toBe(404);
    expect(dispatches()).toEqual([]);
    expect(auditLines()).toEqual([]);
    expect(auth.rows()).toEqual([]);
  });

  it("refuses a commit on neither branch, and a branch that is not develop or main, sending nothing", async () => {
    const stray = gh.remoteGit("commit-tree", gh.remoteGit("rev-parse", "main^{tree}").trim(), "-m", "stray").trim();
    const a = await deploy(ann, "staging", stray);
    expect(a.status).toBe(409);
    expect(a.text).toMatch(/not on develop or main/);
    const b = await deploy(ann, "staging", "feature/x");
    expect(b.status).toBe(409);
    expect(b.text).toMatch(/only develop, main or a commit/);
    expect(dispatches()).toEqual([]);
    expect(auditLines().map((l) => l.result)).toEqual(["failed", "failed"]);
  });

  it("the owner deploys develop: the dispatch has the header and the body, the token is only the child's GH_TOKEN, and it is audited once", async () => {
    const before = process.env.GH_TOKEN;
    const audits = auditLines().length;
    const r = await deploy(ann, "staging", "develop");
    expect(r.status).toBe(202);
    expect(r.json().deploy).toMatchObject({ environment: "staging", state: "queued", ref: "develop", commit: dev });
    expect(dispatches().at(-1)).toEqual({ ref: "develop", inputs: { ref: dev, environment: "Staging" }, return_run_details: true });
    const row = auth.rows().find((x) => x.args.includes("/dispatches"));
    expect(row?.token).toBe(TOKEN);
    expect(row?.args).toContain("X-GitHub-Api-Version: 2022-11-28");
    expect(process.env.GH_TOKEN).toBe(before);
    const lines = auditLines();
    expect(lines).toHaveLength(audits + 1);
    expect(lines.at(-1)).toMatchObject({ result: "ok", by: ann.user.id });
    // one deploy at a time
    const again = await deploy(ann, "staging", "develop");
    expect(again.status).toBe(409);
    expect(dispatches()).toHaveLength(1);
  });

  it("follows the run by its id: the stored state moves to succeeded, and GET shows it with the link", async () => {
    process.env.FAKE_GH_WORKFLOW_RUNS = JSON.stringify({ "deploy.yml": [{ id: 4242, status: "in_progress", conclusion: null }] });
    const service = new DeployService({});
    await service.refresh("acme/app", "staging");
    let g = await call(ann, "GET", `/api/repos/${annRepo.id}/deploys`);
    expect(g.json().deploys[0]).toMatchObject({ environment: "staging", state: "running", url: "https://github.com/acme/app/actions/runs/4242" });
    process.env.FAKE_GH_WORKFLOW_RUNS = JSON.stringify({ "deploy.yml": [{ id: 4242, status: "completed", conclusion: "success" }] });
    await service.refresh("acme/app", "staging");
    g = await call(admin, "GET", `/api/repos/${annRepo.id}/deploys`);
    expect(g.json().deploys[0]).toMatchObject({ state: "succeeded" });
    const run = auth.rows().filter((x) => x.args.includes("actions/runs/4242"));
    expect(run.length).toBeGreaterThan(0);
    expect(run.every((x) => x.token === TOKEN)).toBe(true);
  });

  it("an admin may deploy another person's repository; a commit on develop is sent with develop as the workflow ref", async () => {
    const r = await deploy(admin, "qa", dev);
    expect(r.status).toBe(202);
    expect(dispatches().at(-1)).toMatchObject({ ref: "develop", inputs: { ref: dev, environment: "QA" } });
    expect(auditLines().at(-1)).toMatchObject({ by: admin.user.id });
  });

  it("a refusal from GitHub is a fixed 502, and the token that its text holds is in no answer, log or file", async () => {
    process.env.FAKE_GH_FAIL_ON = "dispatches";
    process.env.FAKE_GH_FAIL_TEXT = `HTTP 422: ${TOKEN}`;
    // staging succeeded in an earlier test, so it is free again
    const stateFile = deploysPath();
    const r = await deploy(ann, "staging", "main");
    expect(r.status).toBe(502);
    expect(r.text).toMatch(/refused to start the workflow/);
    expect(JSON.parse(readFileSync(stateFile, "utf8")).repos["acme/app"].staging.state).toBe("failed");
    expect(auditLines().at(-1)?.result).toBe("failed");
    for (const text of [r.text, existsSync(stateFile) ? readFileSync(stateFile, "utf8") : "", readFileSync(join(home, "audit.jsonl"), "utf8")]) expect(text).not.toContain(TOKEN);
  });

  it("answers 409 with a plain sentence and sends nothing when there is no stored token or no workflow", async () => {
    const calls = dispatches().length;
    const noWorkflow = await deploy(ann, "bare", "develop");
    expect(noWorkflow.status).toBe(409);
    expect(noWorkflow.text).toMatch(/no workflow setting/);
    clearDeployToken();
    const noToken = await deploy(ann, "staging", "develop");
    expect(noToken.status).toBe(409);
    expect(noToken.text).toMatch(/No deploy token is stored|no deploy token is stored/);
    expect(dispatches()).toHaveLength(calls);
  });

  it("answers 400 for a body that is not { ref }", async () => {
    expect((await call(ann, "POST", `/api/repos/${annRepo.id}/environments/staging/deploy`, { branch: "develop" })).status).toBe(400);
    expect((await call(ann, "POST", `/api/repos/${annRepo.id}/environments/bad%20name/deploy`, { ref: "develop" })).status).toBe(404);
  });

  it("a dispatch without a run id: the run is looked for by workflow and branch, an empty listing stays queued, one match is followed", async () => {
    process.env.FAKE_GH_DISPATCH_NO_RUN = "1";
    const r = await deploy(ann, "uat", "develop");
    expect(r.status).toBe(202);
    expect(r.json().deploy).toMatchObject({ environment: "uat", state: "queued", reason: expect.stringMatching(/did not say which run/) });
    const service = new DeployService({});
    auth.clear();
    await service.refresh("acme/app", "uat");
    const listing = auth.rows().filter((x) => x.args.includes("actions/workflows/deploy.yml/runs?event=workflow_dispatch&branch=develop"));
    expect(listing).toHaveLength(1);
    expect(listing[0]?.token).toBe(TOKEN);
    const uat = async () => (await call(ann, "GET", `/api/repos/${annRepo.id}/deploys`)).json().deploys.find((d: { environment: string }) => d.environment === "uat");
    expect(await uat()).toMatchObject({ state: "queued" });
    expect((await uat()).url).toBeUndefined();
    const run = { id: 5151, event: "workflow_dispatch", head_branch: "develop", head_sha: dev, status: "in_progress", conclusion: null, created_at: new Date().toISOString() };
    process.env.FAKE_GH_WORKFLOW_RUNS = JSON.stringify({ "deploy.yml": [run] });
    await service.refresh("acme/app", "uat");
    expect(await uat()).toMatchObject({ state: "running", url: "https://github.com/acme/app/actions/runs/5151" });
  });

  it("answers 503 with a fixed sentence when deploys.json is malformed or unreadable, and [] when it is missing", async () => {
    const file = deploysPath();
    const text = readFileSync(file, "utf8");
    const url = `/api/repos/${annRepo.id}/deploys`;
    try {
      writeFileSync(file, "{oops");
      const bad = await call(ann, "GET", url);
      expect(bad.status).toBe(503);
      expect(bad.text).toMatch(/could not be read or written/);
      rmSync(file, { force: true });
      mkdirSync(file);
      expect((await call(ann, "GET", url)).status).toBe(503);
      rmSync(file, { recursive: true, force: true });
      const none = await call(ann, "GET", url);
      expect(none.status).toBe(200);
      expect(none.json()).toEqual({ deploys: [], rollbacks: [] });
    } finally {
      rmSync(file, { recursive: true, force: true });
      writeFileSync(file, text);
    }
    expect((await call(ann, "GET", url)).status).toBe(200);
  });
});

describe("the rollback routes (#1793)", () => {
  const ENV = "canary";
  const NOW = new Date().toISOString();
  const rollbackUrl = (suffix = "") => `/api/repos/${annRepo.id}/environments/${ENV}/rollback${suffix}`;
  /** A settled deploy of `dev` that is the latest of the environment, and an open proposal to go back to `main`. */
  function seed(): { fromId: string; toId: string } {
    const fromId = randomUUID();
    const toId = randomUUID();
    withAuthLock(() =>
      saveRecord(readRepos(), "acme/app", {
        id: fromId, environment: ENV, githubEnvironment: "Canary", workflow: "deploy.yml", workflowRef: "develop", ref: "develop", commit: dev, by: ann.user.id, startedAt: NOW, state: "succeeded",
      }));
    updateEntry("acme/app", ENV, () => ({
      goods: [],
      bad: [],
      watch: {
        deployId: fromId, environment: ENV, githubEnvironment: "Canary", commit: dev, ref: "develop", by: ann.user.id, since: NOW, until: NOW, address: "https://canary.example.invalid/",
        rounds: [], fails: 2,
        proposal: { id: randomUUID(), at: NOW, failing: "/health", from: { deployId: fromId, commit: dev }, to: { deployId: toId, commit: main }, state: "open" },
      },
    }));
    return { fromId, toId };
  }
  const listed = async () => (await call(ann, "GET", `/api/repos/${annRepo.id}/deploys`)).json().rollbacks as Array<Record<string, unknown>>;

  it("lists the open proposal with GET deploys, with no person in it", async () => {
    const { toId } = seed();
    const r = await listed();
    expect(r).toEqual([expect.objectContaining({ environment: ENV, deploymentId: toId, from: dev, to: main, failing: "/health" })]);
    expect(JSON.stringify(r)).not.toContain(ann.user.id);
  });

  it("answers 404 to another user, and 400 or 409 to the owner, and sends nothing", async () => {
    const { toId } = seed();
    const before = dispatches().length;
    expect((await call(bob, "POST", rollbackUrl(), { deploymentId: toId })).status).toBe(404);
    expect((await call(bob, "POST", rollbackUrl("/dismiss"), { deploymentId: toId })).status).toBe(404);
    expect((await call(ann, "POST", rollbackUrl(), {})).status).toBe(400);
    expect((await call(ann, "POST", rollbackUrl("/dismiss"), { deploymentId: "x" })).status).toBe(400);
    expect((await call(ann, "POST", rollbackUrl(), { deploymentId: randomUUID() })).status).toBe(409);
    expect((await call(ann, "POST", `/api/repos/${annRepo.id}/environments/staging/rollback`, { deploymentId: toId })).status).toBe(409);
    expect(dispatches()).toHaveLength(before);
    expect(await listed()).toHaveLength(1);
  });

  it("the owner approves: the earlier commit is deployed through the workflow, audited with the person and the origin, and the proposal ends", async () => {
    const { fromId, toId } = seed();
    const r = await call(ann, "POST", rollbackUrl(), { deploymentId: toId });
    expect(r.status).toBe(202);
    expect(r.json().deploy).toMatchObject({ environment: ENV, state: "queued", commit: main });
    expect(dispatches().at(-1)).toMatchObject({ ref: "main", inputs: { ref: main, environment: "Canary" } });
    const line = auditLines().at(-1);
    expect(line?.by).toBe(ann.user.id);
    expect(line?.detail).toContain(`environment ${ENV}`);
    expect(line?.detail).toContain(`commit ${main}`);
    expect(line?.detail).toContain(`rollback from commit ${dev}`);
    expect(line?.detail).not.toContain(fromId);
    expect(await listed()).toEqual([]);
    // the same request again finds no proposal
    expect((await call(ann, "POST", rollbackUrl(), { deploymentId: toId })).status).toBe(409);
  });

  it("refuses with 409 when a newer deploy exists, sends nothing and ends the proposal", async () => {
    const { toId } = seed();
    // another deploy became the latest of the environment after the proposal
    withAuthLock(() =>
      saveRecord(readRepos(), "acme/app", {
        id: randomUUID(), environment: ENV, githubEnvironment: "Canary", workflow: "deploy.yml", workflowRef: "develop", ref: "develop", commit: dev, by: ann.user.id, startedAt: NOW, state: "succeeded",
      }));
    const before = dispatches().length;
    const r = await call(ann, "POST", rollbackUrl(), { deploymentId: toId });
    expect(r.status).toBe(409);
    expect(r.text).toMatch(/newer deploy/);
    expect(dispatches()).toHaveLength(before);
    expect(await listed()).toEqual([]);
  });

  it("an admin dismisses a proposal: nothing is deployed, and it is gone", async () => {
    const { toId } = seed();
    const before = dispatches().length;
    const r = await call(admin, "POST", rollbackUrl("/dismiss"), { deploymentId: toId });
    expect(r.status).toBe(200);
    expect(r.json()).toEqual({ rollbacks: [] });
    expect(dispatches()).toHaveLength(before);
    expect(await listed()).toEqual([]);
    expect((await call(admin, "POST", rollbackUrl("/dismiss"), { deploymentId: toId })).status).toBe(409);
  });
});
