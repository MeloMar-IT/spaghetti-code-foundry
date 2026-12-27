// test-budget: a few real `gh` calls (the fake gh script, one process each) per case: about 1 s a case, so the file stays under 20 s.
// The preview service with the production GitHub adapter and reader over the fake `gh` on PATH; only the token and the list of
// candidates are injected. Covers the dispatch inputs, the deployment-status reading and the persisted preview.
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PreviewEnvService, PREVIEW_FAILED, type PreviewCandidate } from "../src/environments/preview.js";
import { previewOf } from "../src/environments/preview-store.js";

const TOKEN = "fake-" + "Ghx".repeat(8);
const REPO = "acme/app";
const A = "a".repeat(40);
const GH_KEYS = ["FAKE_GH_LOG", "FAKE_GH_MAIN_SHA", "FAKE_GH_DEPLOYMENTS", "FAKE_GH_WORKFLOW_RUNS", "FAKE_GH_FAIL_ON"] as const;

let root: string;
let savedPath: string | undefined;
const saved: Record<string, string | undefined> = {};
let home: string;
let savedHome: string | undefined;
let log: string[];
let services: PreviewEnvService[];

const candidate = (): PreviewCandidate => ({
  runId: "run-1", owner: randomUUID(), githubRepo: REPO, issue: 12, branch: "feature/12", name: "preview",
  environment: { name: "preview", github_environment: "Preview", workflow: "preview.yml" },
});

beforeAll(() => {
  // one folder with the fake gh as `gh`, put first on PATH for this file only
  root = mkdtempSync(join(tmpdir(), "preview-gh-"));
  mkdirSync(join(root, "bin"));
  symlinkSync(resolve("tests/fixtures/fake-gh.sh"), join(root, "bin", "gh"));
  savedPath = process.env.PATH;
  process.env.PATH = `${join(root, "bin")}:${process.env.PATH ?? ""}`;
  for (const k of GH_KEYS) saved[k] = process.env[k];
});

afterAll(() => {
  if (savedPath === undefined) delete process.env.PATH;
  else process.env.PATH = savedPath;
  for (const k of GH_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "preview-gh-home-")));
  savedHome = process.env.FACTORY_HOME;
  process.env.FACTORY_HOME = home;
  process.env.FAKE_GH_LOG = join(root, `gh-${randomUUID()}.log`);
  process.env.FAKE_GH_MAIN_SHA = A;
  delete process.env.FAKE_GH_DEPLOYMENTS;
  delete process.env.FAKE_GH_WORKFLOW_RUNS;
  delete process.env.FAKE_GH_FAIL_ON;
  log = [];
  services = [];
});

afterEach(async () => {
  for (const s of services) await s.stop();
  if (savedHome === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

function make(now: () => number): PreviewEnvService {
  const s = new PreviewEnvService({
    candidates: () => [candidate()],
    home,
    token: async () => ({ state: "stored", value: TOKEN }),
    now,
    log: (m) => log.push(m),
    off: () => false,
    paused: () => false,
  });
  services.push(s);
  return s;
}
const dispatches = (): unknown[] => (existsSync(`${process.env.FAKE_GH_LOG}.dispatches`) ? readFileSync(`${process.env.FAKE_GH_LOG}.dispatches`, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as unknown) : []);
const view = () => previewOf(REPO, 12, { commit: A });

describe("the preview service over the fake gh", () => {
  it("dispatches the workflow with the branch, the commit and the story's environment, and shows the link of the deployment", async () => {
    const start = Date.parse("2030-01-01T00:00:00Z");
    let now = start;
    // built without the `github` and `reader` options: the production adapters run over the fake gh
    const s = make(() => now);
    await s.tick();
    expect(dispatches()).toEqual([{ ref: "feature/12", inputs: { ref: A, environment: "preview-12" }, return_run_details: true }]);
    expect(view()).toMatchObject({ state: "queued", commit: A });
    expect(existsSync(join(home, "preview-deploys.json"))).toBe(true);
    // GitHub now has the deployment of the commit with an https:// link
    process.env.FAKE_GH_DEPLOYMENTS = JSON.stringify({
      [REPO]: { "preview-12": [{ id: 9, sha: A, created_at: "2030-01-01T00:01:00Z", statuses: [{ state: "success", environment_url: "https://pr-12.example.invalid", created_at: "2030-01-01T00:01:00Z" }] }] },
    });
    now = start + 60_000;
    await s.tick();
    expect(view()).toMatchObject({ state: "ready", url: "https://pr-12.example.invalid" });
    expect(dispatches()).toHaveLength(1);
  });

  it("sends A again when the branch goes back to A and the environment serves B, and does not show A's old link as ready (F1)", async () => {
    const start = Date.parse("2030-01-01T00:00:00Z");
    let now = start;
    const B = "b".repeat(40);
    const dep = (id: number, sha: string, url: string) => ({ id, sha, created_at: "2030-01-01T00:01:00Z", statuses: [{ state: "success", environment_url: url, created_at: "2030-01-01T00:01:00Z" }] });
    const serve = (...list: unknown[]) => (process.env.FAKE_GH_DEPLOYMENTS = JSON.stringify({ [REPO]: { "preview-12": list } }));
    const s = make(() => now);
    serve(dep(1, A, "https://a.example.invalid"));
    await s.tick(); // A is sent
    now += 180_000;
    process.env.FAKE_GH_MAIN_SHA = B;
    await s.tick(); // A is ready, B is sent
    expect(previewOf(REPO, 12, { commit: A })?.state).toBe("ready");
    serve(dep(2, B, "https://b.example.invalid"), dep(1, A, "https://a.example.invalid"));
    now += 180_000;
    process.env.FAKE_GH_MAIN_SHA = A;
    await s.tick(); // the environment serves B: A is sent again
    expect(dispatches().map((d) => (d as { inputs: { ref: string } }).inputs.ref)).toEqual([A, B, A]);
    expect(previewOf(REPO, 12, { commit: A })).toMatchObject({ state: "queued" });
    expect(previewOf(REPO, 12, { commit: A })).not.toHaveProperty("url");
  });

  it("withholds A's old link while the deployment reads fail after the branch went back to A, then sends A (F1)", async () => {
    const start = Date.parse("2030-01-01T00:00:00Z");
    let now = start;
    const B = "b".repeat(40);
    const dep = (id: number, sha: string, url: string) => ({ id, sha, created_at: "2030-01-01T00:01:00Z", statuses: [{ state: "success", environment_url: url, created_at: "2030-01-01T00:01:00Z" }] });
    const serve = (...list: unknown[]) => (process.env.FAKE_GH_DEPLOYMENTS = JSON.stringify({ [REPO]: { "preview-12": list } }));
    const s = make(() => now);
    serve(dep(1, A, "https://a.example.invalid"));
    await s.tick();
    now += 180_000;
    process.env.FAKE_GH_MAIN_SHA = B;
    await s.tick(); // A is ready, B is sent
    expect(previewOf(REPO, 12, { commit: A })).toMatchObject({ state: "ready", url: "https://a.example.invalid" });
    serve(dep(2, B, "https://b.example.invalid"), dep(1, A, "https://a.example.invalid"));
    now += 180_000;
    process.env.FAKE_GH_MAIN_SHA = A;
    process.env.FAKE_GH_FAIL_ON = "deployments"; // every read of the deployments fails
    await s.tick();
    expect(previewOf(REPO, 12, { commit: A })?.state).not.toBe("ready");
    expect(previewOf(REPO, 12, { commit: A })).not.toHaveProperty("url");
    expect(dispatches()).toHaveLength(2);
    delete process.env.FAKE_GH_FAIL_ON;
    now += 180_000;
    await s.tick(); // the reads work: the environment serves B, A is sent again
    expect(dispatches().map((d) => (d as { inputs: { ref: string } }).inputs.ref)).toEqual([A, B, A]);
  });

  it("hides A's old link while the deployment reads fail also when nothing can be written (F1)", async () => {
    const start = Date.parse("2030-01-01T00:00:00Z");
    let now = start;
    const B = "b".repeat(40);
    const dep = (id: number, sha: string, url: string) => ({ id, sha, created_at: "2030-01-01T00:01:00Z", statuses: [{ state: "success", environment_url: url, created_at: "2030-01-01T00:01:00Z" }] });
    process.env.FAKE_GH_DEPLOYMENTS = JSON.stringify({ [REPO]: { "preview-12": [dep(1, A, "https://a.example.invalid")] } });
    const s = make(() => now);
    await s.tick();
    now += 180_000;
    process.env.FAKE_GH_MAIN_SHA = B;
    await s.tick(); // A is ready, B is sent
    expect(previewOf(REPO, 12, { commit: A })).toMatchObject({ state: "ready", url: "https://a.example.invalid" });
    now += 180_000;
    process.env.FAKE_GH_MAIN_SHA = A;
    process.env.FAKE_GH_FAIL_ON = "deployments";
    chmodSync(home, 0o500); // nothing can be written: the lock and the file fail
    try {
      await s.tick();
      expect(previewOf(REPO, 12, { commit: A })?.state).not.toBe("ready");
      expect(previewOf(REPO, 12, { commit: A })).not.toHaveProperty("url");
    } finally {
      chmodSync(home, 0o700);
    }
    now += 180_000;
    await s.tick();
    expect(previewOf(REPO, 12, { commit: A })?.state).toBe("queued");
    expect(previewOf(REPO, 12, { commit: A })).not.toHaveProperty("url");
  });

  it("after a restart during a rerun of A's deployment, A is shown ready again when the rerun succeeds (F6)", async () => {
    const start = Date.parse("2030-01-01T00:00:00Z");
    let now = start;
    const serve = (state: string) =>
      (process.env.FAKE_GH_DEPLOYMENTS = JSON.stringify({
        [REPO]: { "preview-12": [{ id: 7, sha: A, created_at: "2030-01-01T00:01:00Z", statuses: [{ state, environment_url: "https://a.example.invalid", created_at: "2030-01-01T00:01:00Z" }] }] },
      }));
    const first = make(() => now);
    serve("success");
    await first.tick();
    now += 60_000;
    await first.tick();
    expect(view()).toMatchObject({ state: "ready", url: "https://a.example.invalid" });
    await first.stop();
    const restarted = make(() => now); // a new process has verified nothing
    serve("in_progress");
    now += 60_000;
    await restarted.tick();
    expect(view()?.state).toBe("queued");
    expect(view()).not.toHaveProperty("url");
    serve("success");
    now += 6 * 60_000;
    await restarted.tick();
    expect(view()).toMatchObject({ state: "ready", url: "https://a.example.invalid" });
    expect(dispatches()).toHaveLength(1);
  });

  it("after a restart, an eight-day-old ready preview that is still served is shown ready (F8)", async () => {
    const start = Date.parse("2030-01-01T00:00:00Z");
    let now = start;
    process.env.FAKE_GH_DEPLOYMENTS = JSON.stringify({
      [REPO]: { "preview-12": [{ id: 7, sha: A, created_at: "2030-01-01T00:01:00Z", statuses: [{ state: "success", environment_url: "https://a.example.invalid", created_at: "2030-01-01T00:01:00Z" }] }] },
    });
    const first = make(() => now);
    await first.tick();
    now += 60_000;
    await first.tick();
    await first.stop();
    now += 8 * 24 * 60 * 60_000;
    const restarted = make(() => now);
    expect(view()?.state).toBe("queued");
    await restarted.tick();
    expect(view()).toMatchObject({ state: "ready", url: "https://a.example.invalid" });
    expect(dispatches()).toHaveLength(1);
  });

  it("an old A withheld during a long outage is ready again with its link when the reads recover and the environment serves A (F1)", async () => {
    const start = Date.parse("2030-01-01T00:00:00Z");
    let now = start;
    const B = "b".repeat(40);
    const dep = (id: number, sha: string, url: string) => ({ id, sha, created_at: "2030-01-01T00:01:00Z", statuses: [{ state: "success", environment_url: url, created_at: "2030-01-01T00:01:00Z" }] });
    const serve = (...list: unknown[]) => (process.env.FAKE_GH_DEPLOYMENTS = JSON.stringify({ [REPO]: { "preview-12": list } }));
    const s = make(() => now);
    serve(dep(1, A, "https://a.example.invalid"));
    await s.tick();
    now += 180_000;
    process.env.FAKE_GH_MAIN_SHA = B;
    await s.tick(); // A is ready, B is sent
    now = start + 25 * 60_000;
    process.env.FAKE_GH_MAIN_SHA = A;
    process.env.FAKE_GH_FAIL_ON = "deployments";
    await s.tick(); // the link is withheld
    now += 180_000;
    await s.tick(); // A is over 20 minutes old: that does not matter, it stays to be checked
    expect(previewOf(REPO, 12, { commit: A })?.state).toBe("queued");
    delete process.env.FAKE_GH_FAIL_ON;
    serve(dep(3, A, "https://a.example.invalid"));
    now += 180_000;
    await s.tick(); // the reads work and the environment serves A
    expect(previewOf(REPO, 12, { commit: A })).toMatchObject({ state: "ready", url: "https://a.example.invalid" });
    expect(dispatches()).toHaveLength(2);
  });

  it("looks at the deployment once more after 20 minutes: a link that came late makes it ready, not slow (F2)", async () => {
    const start = Date.parse("2030-01-01T00:00:00Z");
    let now = start;
    const s = make(() => now);
    await s.tick();
    process.env.FAKE_GH_DEPLOYMENTS = JSON.stringify({
      [REPO]: { "preview-12": [{ id: 1, sha: A, created_at: "2030-01-01T00:21:00Z", statuses: [{ state: "success", environment_url: "https://late.example.invalid", created_at: "2030-01-01T00:21:00Z" }] }] },
    });
    now = start + 21 * 60_000;
    await s.tick();
    expect(view()).toMatchObject({ state: "ready", url: "https://late.example.invalid" });
  });

  it("reads a failed workflow run through the production run call and shows the fixed reason", async () => {
    const start = Date.parse("2030-01-01T00:00:00Z");
    let now = start;
    process.env.FAKE_GH_WORKFLOW_RUNS = JSON.stringify({ "preview.yml": [{ id: 4242, status: "completed", conclusion: "failure", html_url: "https://github.com/acme/app/actions/runs/4242" }] });
    const s = make(() => now);
    await s.tick();
    now = start + 60_000;
    await s.tick();
    expect(view()).toMatchObject({ state: "failed", reason: PREVIEW_FAILED });
    expect(log.join("\n")).not.toContain(TOKEN);
  });
});
