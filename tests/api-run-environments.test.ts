// test-budget: one real server and one real local git repository, started once for the file (a few seconds).
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { addRepo } from "../src/auth/repos.js";
import { withAuthLock } from "../src/auth/store.js";
import { previewDeploysPath, saveRecordLocked, type PreviewRecord } from "../src/environments/preview-store.js";
import { environmentChecksPath, saveCheckLocked, type CheckRecord } from "../src/environments/smoke-store.js";
import { idsOfRecord } from "../src/containers/run-docker.js";
import { setRepoEnvironments } from "../src/environments/config.js";
import { clearAncestryChecks, mirrorGitDir } from "../src/environments/deployed.js";
import { clearEnvironmentReads } from "../src/environments/read.js";
import { saveRun, type RunSummary } from "../src/engine/state.js";
import { fakeGithub } from "./helpers/fake-github.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs, type TestSession } from "./helpers/session.js";

// Clearly fake values. The token check needs the GitHub prefix; the credential check accepts only these two exact values.
const PLACEHOLDER = "github_pat_placeholder-not-a-real-token";
const PLACEHOLDER_2 = "github_pat_placeholder-second-not-real";
vi.mock("../src/credentials/store.js", async (orig) => {
  const m = await orig<typeof import("../src/credentials/store.js")>();
  return { ...m, checkSecret: (type: Parameters<typeof m.checkSecret>[0], input: unknown) => (input === PLACEHOLDER || input === PLACEHOLDER_2 ? input : m.checkSecret(type, input)) };
});

let tmp: string;
let runs: string;
let base: string;
let close: () => Promise<void>;
let kc: FakeKeychain;
let gh: ReturnType<typeof fakeGithub>;
let log: ReturnType<ReturnType<typeof fakeGithub>["authLog"]>;
let saved: string | undefined;
let admin: TestSession;
let ann: TestSession;
let bob: TestSession;
let annRepo: ReturnType<typeof addRepo>;
let bobRepo: ReturnType<typeof addRepo>;
let c1: string;
let c2: string;
let c3: string;

const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { cwd, encoding: "utf8" }).trim();
const step = (id: string, output: string) => ({ id, type: "shell", visit: 1, ok: true, output, startedAt: "2026-11-01T10:00:00.000Z", durationMs: 1, logFile: "x" });
function plant(id: string, owner: string | undefined, history: unknown[], vars: Record<string, string> = { github_repo: "acme/app" }, at = "2026-11-01T10:00:00.000Z") {
  const runDir = join(runs, id);
  mkdirSync(runDir, { recursive: true });
  saveRun({
    runId: id, flow: "issue-gitflow", task: "t", vars, repo: "/x", status: "succeeded", ...(owner ? { owner } : {}), source: "ui", runDir,
    startedAt: at, finishedAt: at, totalCostUsd: 0, flowDef: { name: "issue-gitflow", steps: [] },
    state: { next: null, steps: {}, visits: {} }, history,
  } as unknown as RunSummary);
}
const deployment = (id: number, sha: string, statuses: unknown) => ({ id, sha, created_at: "2026-01-01T00:00:00Z", statuses });
const OK = [{ state: "success", created_at: "2026-01-02T03:04:05Z", environment_url: "https://app.example.invalid" }];

async function get(who: TestSession, path: string) {
  const r = await fetch(base + path, { headers: who.headers("GET") });
  const text = await r.text();
  return { status: r.status, json: () => JSON.parse(text) };
}

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  gh = fakeGithub();
  tmp = mkdtempSync(join(tmpdir(), "api-run-env-"));
  process.env.FACTORY_HOME = join(tmp, "home");
  mkdirSync(process.env.FACTORY_HOME, { recursive: true });
  runs = join(tmp, "runs");
  mkdirSync(runs, { recursive: true });
  kc = fakeKeychain();
  ({ close, base } = await startTestServer({ repo: tmp, runsDir: runs, claudeBin: resolve("tests/fixtures/fake-claude.mjs"), watchers: false }));
  admin = await signInAs(base);
  ann = await signInAs(base, { name: "Ann", email: "ann@example.com", role: "user" });
  bob = await signInAs(base, { name: "Bob", email: "bob@example.com", role: "user" });
  annRepo = addRepo(ann.user.id, { url: "acme/app", method: "github-token", token: PLACEHOLDER });
  addRepo(ann.user.id, { url: "acme/other", method: "github-token", token: PLACEHOLDER_2 });
  bobRepo = addRepo(bob.user.id, { url: "acme/mine", method: "github-token", token: PLACEHOLDER_2 });
  await setRepoEnvironments({ id: annRepo.id, all: idsOfRecord(annRepo) }, [
    { name: "staging", github_environment: "staging" },
    { name: "prod", github_environment: "prod" },
    { name: "qa", github_environment: "qa" },
  ], ann.user.id);
  // a real mirror of Ann's credential holding c1 <- c2 <- c3
  const dir = mirrorGitDir(ann.user.id, "acme/app")!;
  mkdirSync(dirname(dir), { recursive: true });
  const work = join(tmp, "work");
  mkdirSync(work);
  git(work, "init", "-q", "-b", "main");
  [c1, c2, c3] = [1, 2, 3].map((n) => { git(work, "commit", "-q", "--allow-empty", "-m", `c${n}`); return git(work, "rev-parse", "HEAD"); }) as [string, string, string];
  git(tmp, "init", "-q", "--bare", dir);
  git(work, "push", "-q", dir, "main");
  log = gh.authLog();
  process.env.FAKE_GH_DEPLOYMENTS = JSON.stringify({
    "acme/app": {
      staging: [deployment(1, c3, OK)],
      prod: [deployment(2, c1, OK)],
      qa: [deployment(3, c3, "fail")],
    },
  });
});
afterAll(async () => {
  await close();
  delete process.env.FAKE_GH_DEPLOYMENTS;
  gh.restore();
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  clearEnvironmentReads();
  clearAncestryChecks();
});

describe("GET runs/:id/environments", () => {
  it("tells deployed, not yet and could-not-read per environment, with the run owner's credential only", async () => {
    plant("r-feature", ann.user.id, [step("push_develop", `COMMIT: ${c2}`)]);
    const r = await get(ann, "/api/runs/r-feature/environments");
    expect(r.status).toBe(200);
    const a = r.json();
    expect(a.commit).toBe(c2);
    const by = (n: string) => a.environments.find((e: { name: string }) => e.name === n);
    expect(by("staging")).toMatchObject({ deployed: true, sha: c3 });
    expect(by("prod")).toMatchObject({ deployed: false, sha: c1 });
    expect(by("qa")).toMatchObject({ deployed: null, reason: "a deployment status could not be read from GitHub" });
    const rows = log.rows().filter((x) => x.args.includes("deployments"));
    expect(rows.length).toBeGreaterThan(0);
    for (const x of rows) expect(x.token).toBe(PLACEHOLDER);
  });

  it("gives a hotfix run its MAIN commit", async () => {
    plant("r-hotfix", ann.user.id, [step("hotfix_done", `MAIN: ${c3}`)]);
    const a = (await get(ann, "/api/runs/r-hotfix/environments")).json();
    expect(a.commit).toBe(c3);
    expect(a.environments.find((e: { name: string }) => e.name === "staging")).toMatchObject({ deployed: true });
  });

  it("gives an empty list without a record of the owner, for a record of another owner, and without an owner", async () => {
    plant("r-bob", bob.user.id, [step("push_develop", `COMMIT: ${c2}`)]);
    plant("r-moved", ann.user.id, [step("push_develop", `COMMIT: ${c2}`)], { repo_id: bobRepo.id });
    plant("r-nobody", undefined, [step("push_develop", `COMMIT: ${c2}`)]);
    for (const id of ["r-bob", "r-nobody"]) {
      const r = await get(id === "r-bob" ? bob : admin, `/api/runs/${id}/environments`);
      expect([r.status, r.json()]).toEqual([200, { commit: c2, environments: [] }]);
    }
    expect((await get(ann, "/api/runs/r-moved/environments")).json().environments).toEqual([]);
  });

  it("gives null for every environment when the run pushed nothing", async () => {
    plant("r-failed", ann.user.id, []);
    const a = (await get(ann, "/api/runs/r-failed/environments")).json();
    expect(a.commit).toBeNull();
    expect(a.environments.map((e: { deployed: unknown }) => e.deployed)).toEqual([null, null, null]);
  });

  it("is 404 for an unknown run and for another user's run", async () => {
    expect((await get(bob, "/api/runs/r-feature/environments")).status).toBe(404);
    expect((await get(admin, "/api/runs/nope/environments")).status).toBe(404);
    expect((await get(ann, "/api/runs/nope/environments")).status).toBe(404);
  });
});

describe("GET repos/:id/environments?issues=", () => {
  const vars = (issue: string) => ({ github_repo: "acme/app", issue });
  type Story = { issue: number; commit: string | null; environments: { name: string; deployed: boolean | null }[] };
  const story = (list: Story[], n: number): Story => {
    const s = list.find((x) => x.issue === n);
    if (!s) throw new Error(`no story ${n}`);
    return s;
  };

  it("gives the commit of each story's newest merged run and where it is deployed", async () => {
    plant("s-old", ann.user.id, [step("push_develop", `COMMIT: ${c1}`)], vars("7"), "2026-11-01T10:00:00.000Z");
    plant("s-new", ann.user.id, [step("push_develop", `COMMIT: ${c2}`)], vars("7"), "2026-11-02T10:00:00.000Z");
    plant("s-hot", ann.user.id, [step("hotfix_done", `MAIN: ${c3}`)], vars("8"), "2026-11-01T10:00:00.000Z");
    const r = await get(ann, `/api/repos/${annRepo.id}/environments?issues=7,8,9`);
    expect(r.status).toBe(200);
    const a = r.json();
    expect(a.storiesComplete).toBe(true);
    expect(a.environments).toHaveLength(3);
    expect(a.stories.map((s: { issue: number }) => s.issue)).toEqual([7, 8, 9]);
    const seven = story(a.stories, 7);
    expect(seven.commit).toBe(c2);
    expect(seven.environments.map((e: { name: string; deployed: unknown }) => [e.name, e.deployed])).toEqual([["staging", true], ["prod", false], ["qa", null]]);
    expect(story(a.stories, 8)).toMatchObject({ commit: c3 });
    expect(story(a.stories, 8).environments[0]).toMatchObject({ name: "staging", deployed: true });
    expect(story(a.stories, 9)).toEqual({ issue: 9, commit: null, environments: [] });
  });

  it("is 400 starting with issues: for a bad list, and 404 for another user before the list is read", async () => {
    const path = `/api/repos/${annRepo.id}/environments`;
    for (const q of [Array.from({ length: 51 }, (_, i) => i + 1).join(","), "1,x", "1,,2", "", Array.from({ length: 51 }, () => "1").join(",")]) {
      const r = await get(ann, `${path}?issues=${q}`);
      expect(r.status).toBe(400);
      expect(r.json().error).toMatch(/^issues:/);
    }
    expect((await get(bob, `${path}?issues=1,x`)).status).toBe(404);
  });

  it("has no stories key without issues", async () => {
    const a = (await get(ann, `/api/repos/${annRepo.id}/environments`)).json();
    expect("stories" in a).toBe(false);
    expect("storiesComplete" in a).toBe(false);
  });
});

describe("the checks of the running app (#1934)", () => {
  let minute = 0;
  const when = () => new Date(Date.parse("2030-01-01T00:00:00Z") + minute++ * 60_000).toISOString();
  const check = (over: Partial<CheckRecord>): CheckRecord => ({
    id: randomUUID(), source: "deploy", sourceId: randomUUID(), environment: "staging", githubEnvironment: "staging", commit: c2, by: ann.user.id,
    createdAt: when(), checkedAt: when(), state: "failed", failing: "/health", skipped: 0,
    paths: [{ path: "/health", url: "https://app.example.invalid/health", status: 503, ms: 12 }], ...over,
  });
  const saveCheck = (env: string, r: CheckRecord) => withAuthLock(() => saveCheckLocked("acme/app", env, r));
  // every case starts with no stored checks or previews, so each one seeds what it reads
  beforeEach(() => {
    rmSync(environmentChecksPath(), { force: true });
    rmSync(previewDeploysPath(), { force: true });
  });
  type Env = { name: string; check?: { state: string; failing?: string } };
  const envOf = (a: { environments: Env[] }, n: string): Env => {
    const e = a.environments.find((x) => x.name === n);
    if (!e) throw new Error(`no environment ${n}`);
    return e;
  };

  it("adds the check of the run's own commit to a deployed environment only, and keeps it after a newer deploy", async () => {
    plant("r-check", ann.user.id, [step("push_develop", `COMMIT: ${c2}`)]);
    saveCheck("staging", check({ githubEnvironment: "Staging" }));
    saveCheck("prod", check({ githubEnvironment: "prod" }));
    const a = (await get(ann, "/api/runs/r-check/environments")).json();
    expect(envOf(a, "staging").check).toMatchObject({ state: "failed", failing: "/health" });
    expect(envOf(a, "prod")).toMatchObject({ deployed: false });
    expect(envOf(a, "prod")).not.toHaveProperty("check");
    expect(envOf(a, "qa")).not.toHaveProperty("check");
    // a newer deploy of another commit does not hide the proof of this run's commit
    saveCheck("staging", check({ commit: c3, state: "passed", failing: undefined }));
    const b = (await get(ann, "/api/runs/r-check/environments")).json();
    expect(envOf(b, "staging").check).toMatchObject({ state: "failed", failing: "/health" });
  });

  it("shows no secret of a stored address", async () => {
    plant("r-secret", ann.user.id, [step("push_develop", `COMMIT: ${c1}`)]);
    saveCheck("prod", check({
      commit: c1, githubEnvironment: "prod", address: "https://app.example.invalid/?access_token=fake-value", failing: "/x?key=fake-value",
      paths: [{ path: "/x?key=fake-value", url: "https://app.example.invalid/x?key=fake-value#frag", status: 500, ms: 3 }],
    }));
    saveCheck("staging", check({ commit: c1, githubEnvironment: "staging", state: "passed", failing: undefined }));
    const r = await get(ann, "/api/runs/r-secret/environments");
    expect(r.status).toBe(200);
    const text = JSON.stringify(r.json());
    expect(text).toContain("https://app.example.invalid/x");
    expect(text).not.toContain("fake-value");
  });

  it("joins the check of a story on the repository route, with none for a story without a commit", async () => {
    saveCheck("staging", check({ githubEnvironment: "staging" }));
    plant("s-check", ann.user.id, [step("push_develop", `COMMIT: ${c2}`)], { github_repo: "acme/app", issue: "31" });
    const a = (await get(ann, `/api/repos/${annRepo.id}/environments?issues=31,32`)).json();
    const [s31, s32] = a.stories as { environments: Env[] }[];
    expect(envOf(s31!, "staging").check).toMatchObject({ state: "failed", failing: "/health" });
    expect(envOf(s31!, "prod")).not.toHaveProperty("check");
    expect(s32!.environments).toEqual([]);
  });

  it("shows the check of the preview record that is shown, and not an earlier send of the same commit", async () => {
    const branch = "feature/41-x";
    plant("r-prev", ann.user.id, [step("feature_branch", `BRANCH: ${branch} (abc)`), step("push_develop", `COMMIT: ${c2}`)], { github_repo: "acme/app", issue: "41" });
    const send = (startedAt: string): PreviewRecord => ({
      id: randomUUID(), issue: 41, runId: "r-prev", environment: "staging", githubEnvironment: "staging", workflow: "preview.yml", branch, commit: c2, by: ann.user.id,
      startedAt, checkedAt: startedAt, state: "starting",
    });
    const first = send("2030-02-01T00:00:00.000Z");
    withAuthLock(() => saveRecordLocked("acme/app", first));
    saveCheck("staging", check({ source: "preview", sourceId: first.id, githubEnvironment: "staging", state: "failed", failing: "/old" }));
    const a = (await get(ann, "/api/runs/r-prev/environments")).json();
    expect(a.previewCheck).toMatchObject({ source: "preview", failing: "/old" });
    // the same commit is sent again: the new record has no check yet
    const second = send("2030-02-02T00:00:00.000Z");
    withAuthLock(() => saveRecordLocked("acme/app", second));
    const b = (await get(ann, "/api/runs/r-prev/environments")).json();
    expect(b.preview).toBeDefined();
    expect(b).not.toHaveProperty("previewCheck");
    saveCheck("staging", check({ source: "preview", sourceId: second.id, githubEnvironment: "staging", state: "passed", failing: undefined }));
    const c = (await get(ann, "/api/runs/r-prev/environments")).json();
    expect(c.previewCheck).toMatchObject({ state: "passed" });
    expect(c.previewCheck).not.toHaveProperty("failing");
  });
});
