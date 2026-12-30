// test-budget: a few real `gh` calls (the fake gh script, one process each) per case and two fake preview servers: about 1 s a case, so the file stays under 20 s.
// The artifacts of a run over the fake `gh`, and the whole chain of the check of a running app: the real targets, service, GitHub adapters,
// HTTP checker and store, with the fake `gh` on PATH and the fake preview server as the app; only the token is injected.
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditPath } from "../src/auth/audit.js";
import { addRepo } from "../src/auth/repos.js";
import { withAuthLock } from "../src/auth/store.js";
import { idsOfRecord } from "../src/containers/run-docker.js";
import { setRepoEnvironments } from "../src/environments/config.js";
import { artifactList, ghRunArtifacts, GitHubFailed } from "../src/environments/deploy-github.js";
import { readRepos, saveRecord, type DeployRecord } from "../src/environments/deploy-store.js";
import { SmokeService } from "../src/environments/smoke-service.js";
import { environmentChecksPath, smokeOf } from "../src/environments/smoke-store.js";
import { freePort } from "../src/preview/runner.js";
import { smokeTargets } from "../src/server/api-environments.js";

// built at run time, so this file holds no token-shaped string
const TOKEN = "fake-" + "Nb5".repeat(8);
const REPO = "acme/app";
const USER = randomUUID();
const A = "a".repeat(40);
const GH_KEYS = ["FAKE_GH_LOG", "FAKE_GH_DEPLOYMENTS", "FAKE_GH_WORKFLOW_RUNS", "FAKE_GH_RUN_ARTIFACTS", "FAKE_GH_FAIL_ON"] as const;
const fixture = resolve("tests/fixtures/fake-preview-server.mjs");

let root: string;
let savedPath: string | undefined;
const savedEnv: Record<string, string | undefined> = {};
let home: string;
let savedHome: string | undefined;
let servers: ChildProcess[] = [];
let logs: string[];

async function startApp(env: Record<string, string> = {}): Promise<string> {
  const port = await freePort();
  const child = spawn(process.execPath, [fixture], { env: { ...process.env, HOST: "127.0.0.1", PORT: String(port), ...env }, stdio: ["ignore", "pipe", "ignore"] });
  servers.push(child);
  await new Promise<void>((resolveReady, reject) => {
    child.once("error", reject);
    child.stdout?.on("data", (d: Buffer) => {
      if (d.toString().includes("listening")) resolveReady();
    });
    child.once("exit", () => reject(new Error("the fake server stopped")));
  });
  return `http://127.0.0.1:${port}`;
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "smoke-gh-"));
  mkdirSync(join(root, "bin"));
  symlinkSync(resolve("tests/fixtures/fake-gh.sh"), join(root, "bin", "gh"));
  savedPath = process.env.PATH;
  process.env.PATH = `${join(root, "bin")}:${process.env.PATH ?? ""}`;
  for (const k of GH_KEYS) savedEnv[k] = process.env[k];
});
afterAll(() => {
  if (savedPath === undefined) delete process.env.PATH;
  else process.env.PATH = savedPath;
  for (const k of GH_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "smoke-gh-home-")));
  savedHome = process.env.FACTORY_HOME;
  process.env.FACTORY_HOME = home;
  process.env.FAKE_GH_LOG = join(root, `gh-${randomUUID()}.log`);
  for (const k of GH_KEYS.filter((x) => x !== "FAKE_GH_LOG")) delete process.env[k];
  logs = [];
});
afterEach(() => {
  for (const s of servers) s.kill("SIGKILL");
  servers = [];
  if (savedHome === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

describe("the artifacts of a run over the fake gh", () => {
  it("lists 20, skips an expired one, names a bad name (unnamed), builds the links and counts what is left", async () => {
    process.env.FAKE_GH_RUN_ARTIFACTS = JSON.stringify({
      total_count: 25,
      artifacts: Array.from({ length: 22 }, (_, i) => ({ id: 100 + i, name: i === 2 ? "bad\u0007name" : `report-${i}`, size_in_bytes: i, expired: i === 0 })),
    });
    const list = artifactList(await ghRunArtifacts(TOKEN, REPO, 4242), { repo: REPO, runId: 4242 });
    expect(list?.artifacts).toHaveLength(20);
    expect(list?.left).toBe(5);
    expect(list?.artifacts[0]).toEqual({ id: 101, name: "report-1", bytes: 1, url: `https://github.com/${REPO}/actions/runs/4242/artifacts/101` });
    expect(list?.artifacts[1]?.name).toBe("(unnamed)");
  });

  it("gives an empty list when the run has none, and throws GitHubFailed when the call fails", async () => {
    expect(artifactList(await ghRunArtifacts(TOKEN, REPO, 4242), { repo: REPO, runId: 4242 })).toEqual({ artifacts: [], left: 0 });
    process.env.FAKE_GH_FAIL_ON = "artifacts";
    await expect(ghRunArtifacts(TOKEN, REPO, 4242)).rejects.toBeInstanceOf(GitHubFailed);
  });

  it("refuses a bad repository name or run id without a call", async () => {
    await expect(ghRunArtifacts(TOKEN, "not a repo", 1)).rejects.toBeInstanceOf(GitHubFailed);
    await expect(ghRunArtifacts(TOKEN, REPO, 0)).rejects.toBeInstanceOf(GitHubFailed);
  });
});

describe("the chain: targets, service, GitHub, HTTP checker and store", () => {
  let now: number;
  let deployId: string;

  beforeEach(async () => {
    now = Date.now();
    deployId = randomUUID();
    const rec = addRepo(USER, { url: REPO, method: "none" }, { ownerOk: () => true });
    await setRepoEnvironments(
      { id: rec.id, all: idsOfRecord(rec) },
      [{ name: "staging", github_environment: "Staging", workflow: "deploy.yml", smoke: { paths: ["/", "/health"], workflow: "smoke.yml" } }],
      USER,
    );
    const d: DeployRecord = {
      id: deployId, environment: "staging", githubEnvironment: "Staging", workflow: "deploy.yml", workflowRef: "main", ref: "main", commit: A, by: USER,
      startedAt: new Date(now - 120_000).toISOString(), checkedAt: new Date(now - 60_000).toISOString(), state: "succeeded", runId: 77,
    };
    withAuthLock(() => saveRecord(readRepos(), REPO, d));
  });

  const serve = (url: string): void => {
    process.env.FAKE_GH_DEPLOYMENTS = JSON.stringify({
      [REPO]: { Staging: [{ id: 9, sha: A, created_at: new Date(now).toISOString(), statuses: [{ state: "success", environment_url: url, created_at: new Date(now).toISOString() }] }] },
    });
  };
  const finishRun = (): void => {
    process.env.FAKE_GH_WORKFLOW_RUNS = JSON.stringify({ "smoke.yml": [{ id: 4242, status: "completed", conclusion: "success", html_url: `https://github.com/${REPO}/actions/runs/4242` }] });
    process.env.FAKE_GH_RUN_ARTIFACTS = JSON.stringify({ total_count: 1, artifacts: [{ id: 5, name: "report.zip", size_in_bytes: 321, expired: false }] });
  };
  const make = (): SmokeService =>
    new SmokeService({ targets: (n) => smokeTargets(n), home, token: async () => ({ state: "stored", value: TOKEN }), now: () => now, log: (m) => logs.push(m), off: () => false, paused: () => false });
  const dispatches = (): unknown[] =>
    existsSync(`${process.env.FAKE_GH_LOG}.dispatches`) ? readFileSync(`${process.env.FAKE_GH_LOG}.dispatches`, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as unknown) : [];
  const smokeLines = (): string[] => (existsSync(auditPath()) ? readFileSync(auditPath(), "utf8").split("\n").filter((l) => l.includes('"smoke-start"')) : []);

  it("checks the app, starts the smoke workflow once, and shows the proof when the run is done", async () => {
    const app = await startApp();
    serve(app);
    const s = make();
    await s.tick();
    expect(dispatches()).toEqual([{ ref: "main", inputs: { ref: A, environment: "Staging" }, return_run_details: true }]);
    expect(smokeOf(REPO, deployId)).toMatchObject({ state: "running", workflow: { state: "queued" } });
    finishRun();
    await s.tick();
    const v = smokeOf(REPO, deployId);
    expect(v).toMatchObject({ state: "passed", skipped: 0, address: `${app}/`, workflow: { file: "smoke.yml", state: "succeeded", url: `https://github.com/${REPO}/actions/runs/4242` } });
    expect(v?.paths.map((p) => [p.path, p.status])).toEqual([["/", 200], ["/", 200], ["/health", 200]]);
    expect(v?.workflow?.artifacts).toEqual([{ id: 5, name: "report.zip", bytes: 321, url: `https://github.com/${REPO}/actions/runs/4242/artifacts/5` }]);
    expect(dispatches()).toHaveLength(1);
    expect(smokeLines()).toHaveLength(1);
    await make().tick(); // a new service: checked once
    expect(dispatches()).toHaveLength(1);
  });

  it("gives failed with the failing path, and the workflow still finishes", async () => {
    const app = await startApp({ FAKE_PREVIEW_FAIL_PATH: "/health" });
    serve(app);
    const s = make();
    await s.tick();
    expect(smokeOf(REPO, deployId)).toMatchObject({ state: "failed", failing: "/health" });
    finishRun();
    await s.tick();
    expect(smokeOf(REPO, deployId)).toMatchObject({ state: "failed", failing: "/health", workflow: { state: "succeeded" } });
  });

  it("keeps an address with a user name out of the file and the log, and makes no request", async () => {
    serve("https://user:pw-not-real@app.example.invalid");
    await make().tick();
    expect(dispatches()).toEqual([]);
    expect(smokeOf(REPO, deployId)).toMatchObject({ state: "unknown" });
    expect(smokeOf(REPO, deployId)).not.toHaveProperty("address");
    expect(readFileSync(environmentChecksPath(), "utf8") + logs.join("\n")).not.toContain("pw-not-real");
  });
});
