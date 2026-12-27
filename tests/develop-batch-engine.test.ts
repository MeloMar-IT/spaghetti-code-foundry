import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addRepo } from "../src/auth/repos.js";
import { createUser } from "../src/auth/users.js";
import { ConfigSchema } from "../src/config.js";
import { githubHelperStep } from "../src/engine/execute.js";
import { runFlow } from "../src/engine/runner.js";
import { parseFlow } from "../src/flow/load.js";
import type { Flow, Step } from "../src/flow/schema.js";
import { runShellStepAlone, type StepHarnessResult } from "../src/flow/step-harness.js";
import { clearTokenCache } from "../src/github-app.js";
import { claudeBin } from "./helpers/fake-github.js";
import { type FakeGithubApp, fakeGithubApp } from "./helpers/github-app.js";
import { TEST_PASSWORD } from "./helpers/session.js";

// The handover between the engine's trusted helper and test_develop in a batch search (#1867), with the real tools/github-ci.mjs, a
// fake git push and a fake gh. engineRun() lets the engine itself (runFlow) do it: the sign-in, the helper, the routes and the visits.
// "The deadline passes between visits" needs a hand on the clock between two visits, so visit() runs the two steps there; it stands in
// for a long wait for a heavy-step slot. The counts and the limits themselves are unit tests in develop-batch-limits.test.ts.
// test-budget: each case runs the real merge_develop and four to eight shell steps on git clones (about 1-2 s a step), so the file takes about 25 s alone.
const flow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
const testDevelop = flow.steps.find((s) => s.id === "test_develop");
if (!testDevelop) throw new Error("the flow has no test_develop step");
const withHelper = { ...flow, steps: [...flow.steps, githubHelperStep(testDevelop)] };
const routes = testDevelop.type === "shell" ? (testDevelop.routes ?? []) : [];
const CI = 'name: CI\non:\n  push:\n    branches: ["ci/**"]\njobs: {}\n';
const HOUR = 3_600_000;

/** The shipped test_develop alone, after a step that puts the prepared run folder and checkout in place. The other routes lead out of this flow. */
const engineFlow = (runFiles: string, checkout: string): Flow => {
  const small = parseFlow(`name: batch-engine\nworkspace: empty\nsteps:\n  - id: prepare\n    type: shell\n    run: ${JSON.stringify(`rm -rf .git && cp -R "${checkout}/." . && cp -R "${runFiles}/." "{{run.dir}}/"`)}\n`, "batch-engine.yaml");
  const prepare = { ...small.steps[0], on_success: "test_develop" } as Step; // test_develop is a step that is only jumped to
  const step = { ...testDevelop, routes: routes.filter((r) => r.goto === "test_develop"), on_failure: undefined, on_success: undefined } as Step;
  return { ...small, vars: flow.vars, steps: [prepare, step] };
};

describe("the batch search through the engine's helper step", () => {
  let base: string;
  let app: FakeGithubApp | undefined;
  let envBefore: NodeJS.ProcessEnv;
  let tmp: string, remote: string, lockDir: string, fake: string, helperFake: string, count: string, pushes: string;

  const dir = (run: string) => join(tmp, "runs", run);
  const work = (run: string) => join(tmp, "work", run);
  const git = (run: string, ...a: string[]) => spawnSync("git", a, { cwd: work(run), encoding: "utf8" }).stdout.trim();
  const suites = () => (existsSync(count) ? readFileSync(count, "utf8").split("\n").filter(Boolean) : []);
  const pushed = () => (existsSync(pushes) ? readFileSync(pushes, "utf8").split("\n").filter((l) => l.includes(":refs/heads/ci/")) : []);
  const vars = (issue: string, extra: Record<string, string> = {}) => ({
    develop_branch: "develop", feature_prefix: "feature/", github_repo: "acme/app", issue, reuse_test_results: "yes", delete_merged_branches: "no",
    test_slots: "0", merge_batch_size: "4",
    test_cmd: `echo "$(ls | tr '\\n' ' ')" >> "${count}"; ! test -f bad`,
    ...extra,
  });
  const step = (run: string, stepId: string, extra: Record<string, string> = {}): Promise<StepHarnessResult> =>
    runShellStepAlone({ flow, stepId, workspace: work(run), runDir: dir(run), runId: run, lockDir, fakeTools: fake, vars: vars(run.slice(1), extra) });
  const helper = (run: string): Promise<StepHarnessResult> =>
    runShellStepAlone({
      flow: withHelper, stepId: "test_develop__github", workspace: work(run), runDir: dir(run), runId: run, lockDir, fakeTools: helperFake,
      vars: vars(run.slice(1)), env: { GITHUB_TESTS_POLL_MS: "10" },
    });
  /** One visit as the engine makes it: the helper, then test_develop, then the flow's own route for what it printed. */
  const visit = async (run: string) => {
    const h = await helper(run);
    const t = await step(run, "test_develop");
    const route = t.exitCode === 0 ? routes.find((r) => new RegExp(r.if, "m").test(t.output))?.goto : undefined;
    return { h, t, route };
  };
  /**
   * The engine itself (runFlow) runs the shipped test_develop on the batch that merge_develop left for r1: it starts the helper with
   * the sign-in of the run's owner (a fake GitHub App), follows the routes and visits the step again.
   */
  const engineRun = async () => {
    const batch: { items: { commit: string }[] } = JSON.parse(readFileSync(join(dir("r1"), "batch.json"), "utf8"));
    rmSync(join(dir("r1"), "run.json")); // the engine writes its own
    process.env.FACTORY_HOME = join(tmp, "home");
    mkdirSync(process.env.FACTORY_HOME);
    process.env.FACTORY_LOCK_DIR = lockDir;
    process.env.PATH = `${helperFake}:${process.env.PATH}`;
    process.env.GITHUB_TESTS_POLL_MS = "10"; // an admin's run: its steps get the server's environment
    app = fakeGithubApp();
    app.installs.set("acme/app", 77);
    clearTokenCache();
    const owner = await createUser({ name: "Admin", email: "admin@example.invalid", password: TEST_PASSWORD, role: "admin" });
    addRepo(owner.id, { url: "acme/app", method: "github-app" }, { installationId: "77" });
    const lines: string[] = [];
    const s = await runFlow(engineFlow(dir("r1"), work("r1")), {
      task: "batch", repo: tmp, runsDir: join(tmp, "engine-runs"), runId: "r1", claudeBin, vars: vars("1"), owner: owner.id,
      config: ConfigSchema.parse({ protected_branches: [], github_app: app.config() }), log: (l: string) => lines.push(l),
    });
    const visits = s.history.filter((h) => h.id === "test_develop").map((h) => h.output);
    return { status: s.status, runDir: s.runDir, visits, log: lines.join("\n"), why: `${s.reason}\n${visits.join("\n")}\n${lines.join("\n")}`, ownMerge: batch.items[0]?.commit };
  };

  const story = (run: string, file: string) => {
    mkdirSync(dir(run), { recursive: true });
    writeFileSync(join(dir(run), "run.json"), JSON.stringify({ status: "running" }));
    spawnSync("git", ["clone", "-q", remote, work(run)]);
    git(run, "config", "user.name", "t"); git(run, "config", "user.email", "t@t");
    git(run, "checkout", "-q", "-b", `feature/${run}`);
    writeFileSync(join(work(run), file), `${run}\n`);
    git(run, "add", "."); git(run, "commit", "-qm", `implement ${run}`); git(run, "push", "-q", "origin", `feature/${run}`);
    writeFileSync(join(dir(run), "feature-branch"), `feature/${run}\n`);
  };
  const wait = (run: string) => {
    const env: Record<string, string> = { ...process.env as Record<string, string>, PATH: `${fake}:${process.env.PATH}`, FACTORY_RUN_ID: run, FACTORY_TOOLS: resolve("tools"), FACTORY_LOCK_DIR: lockDir };
    for (const [k, v] of Object.entries(vars(run.slice(1)))) env[`FACTORY_VAR_${k.toUpperCase()}`] = v;
    const r = spawnSync("node", [resolve("tools/develop-batch.mjs"), "offer", dir(run)], { cwd: work(run), env, encoding: "utf8" });
    expect(r.status, r.stderr + r.stdout).toBe(0);
    const waiting = join(lockDir, "acme_app", ".waiting");
    mkdirSync(waiting, { recursive: true });
    writeFileSync(join(waiting, `${run}.json`), JSON.stringify({ runId: run, runDir: dir(run), areas: ["@develop"], at: new Date().toISOString() }));
  };
  /** Two stories, the second one red: a batch of 2 with the red story waiting. */
  const redBatch = async () => {
    story("r1", "one"); story("r2", "bad");
    wait("r2");
    const m = await step("r1", "merge_develop");
    expect(m.exitCode, m.output + m.stderr).toBe(0);
    expect(existsSync(join(dir("r1"), "batch.json"))).toBe(true);
  };
  const setStarted = (run: string, started: number) => {
    const file = join(dir(run), "batch.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), started }));
  };

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), "batch-eng-base-"));
    const bare = join(base, "remote.git");
    spawnSync("git", ["init", "-q", "--bare", "-b", "develop", bare]);
    const seed = join(base, "seed");
    spawnSync("git", ["clone", "-q", bare, seed]);
    writeFileSync(join(seed, "a.txt"), "a\n");
    mkdirSync(join(seed, ".github", "workflows"), { recursive: true });
    writeFileSync(join(seed, ".github", "workflows", "ci.yml"), CI);
    for (const a of [["checkout", "-q", "-B", "develop"], ["add", "."], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "start"], ["push", "-q", "origin", "develop"]]) spawnSync("git", a, { cwd: seed });
  });
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  beforeEach(() => {
    envBefore = { ...process.env };
    tmp = mkdtempSync(join(tmpdir(), "batch-eng-"));
    remote = join(tmp, "remote.git");
    cpSync(join(base, "remote.git"), remote, { recursive: true });
    lockDir = join(tmp, "locks"); fake = join(tmp, "fake"); helperFake = join(tmp, "helper-fake");
    count = join(tmp, "suites"); pushes = join(tmp, "pushes");
    mkdirSync(fake); mkdirSync(helperFake);
    const script = (folder: string, name: string, body: string) => {
      writeFileSync(join(folder, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(folder, name), 0o755);
    };
    script(fake, "gh", "echo 'a title'");
    const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
    // Only the remote and the push are fake; every other git call is the real one.
    script(helperFake, "git", `case "$1" in
  remote) echo https://github.com/acme/app; exit 0 ;;
  push) echo "git $*" >> "${pushes}"; exit 0 ;;
esac
exec "${realGit}" "$@"`);
    // GitHub's answer for a commit: red when the tree of that commit has the file "bad".
    script(helperFake, "gh", `if [ "$1" = api ]; then
  sha=$(printf '%s' "$2" | sed -n 's/.*head_sha=\\([0-9a-f]*\\).*/\\1/p')
  if "${realGit}" ls-tree --name-only "$sha" | grep -qx bad; then c=failure; else c=success; fi
  if [ "$c" = success ] && [ -f "${tmp}/break-result" ]; then mkdir -p "${tmp}/engine-runs/r1/github-tests.json.tmp"; fi
  printf '{"workflow_runs":[{"id":7,"name":"CI","path":".github/workflows/ci.yml","event":"push","head_sha":"%s","status":"completed","conclusion":"%s"}]}\\n' "$sha" "$c"
elif [ "$1" = run ]; then
  case "$*" in *--json*) echo '{"jobs":[]}' ;; *) echo "FAIL bad" ;; esac
fi`);
  });
  afterEach(() => {
    clearTokenCache();
    app?.restore();
    app = undefined;
    process.env = envBefore;
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("the engine runs a red batch of 2 with the real helper: every GitHub try counts, nothing runs here", async () => {
    await redBatch();
    const r = await engineRun();
    expect(r.status, r.why).toBe("succeeded");
    expect(r.visits).toHaveLength(2);
    expect(r.log).toContain("GitHub was asked for the tests");
    expect(suites()).toHaveLength(0);
    // two tries for the red stack, one for the own merge
    expect(pushed()).toHaveLength(3);
    expect(pushed()[0]).toMatch(/^git push --quiet origin [0-9a-f]{40}:refs\/heads\/ci\/scf-[0-9a-f]{12}-\d+$/);
    expect(r.visits.join("\n")).toContain("3 test runs (3 on GitHub, 0 on this computer)");
    expect(readFileSync(join(r.runDir, "develop-tested"), "utf8").trim()).toBe(r.ownMerge);
  });

  it("the engine goes on when the helper fails without a result: the commit is tested here once, no further round", async () => {
    await redBatch();
    // GitHub's answer for the own merge (no "bad" in it) makes writeResult fail: the helper has pushed, then ends without a result.
    writeFileSync(join(tmp, "break-result"), "");
    const r = await engineRun();
    expect(r.status, r.why).toBe("succeeded");
    expect(r.log).toContain("GitHub could not be asked; the tests run here");
    expect(r.visits).toHaveLength(2);
    expect(r.visits[1]).toContain("GitHub gave no result for this commit");
    expect(pushed()).toHaveLength(3);
    expect(suites()).toHaveLength(1);
    expect(r.visits[1]).toContain("4 test runs (3 on GitHub, 1 on this computer)");
  });

  it("the deadline passes between visits: nothing is sent, the batch is dropped, the own merge goes to GitHub", async () => {
    await redBatch();
    const first = await visit("r1");
    expect(first.route).toBe("test_develop");
    expect(pushed()).toHaveLength(2);
    setStarted("r1", Date.now() - 5 * HOUR);
    const second = await visit("r1");
    expect(second.h.output).toContain("not sent to GitHub");
    expect(pushed()).toHaveLength(2);
    expect(second.t.output).toContain("the batch took too long");
    expect(second.route).toBe("test_develop");
    expect(existsSync(join(dir("r1"), "batch.json"))).toBe(false);
    const third = await visit("r1");
    expect(pushed()).toHaveLength(3);
    expect(third.t.exitCode, third.t.output + third.t.stderr).toBe(0);
    expect(third.t.output).toContain("passed on GitHub");
    expect(suites()).toHaveLength(0);
  });

  it("the batch expires before the first helper visit: the own merge goes to GitHub, not to a local run", async () => {
    await redBatch();
    setStarted("r1", Date.now() - 5 * HOUR);
    const r = await engineRun();
    expect(r.status, r.why).toBe("succeeded");
    expect(r.visits).toHaveLength(2);
    expect(r.visits[0]).toContain("the batch took too long");
    expect(existsSync(join(r.runDir, "batch-github-helper"))).toBe(true);
    expect(r.visits[1]).toContain("passed on GitHub");
    // nothing was sent for the batch: the one push is the own merge
    expect(pushed()).toHaveLength(1);
    expect(pushed()[0]).toContain(`${r.ownMerge}:refs/heads/ci/`);
    expect(suites()).toHaveLength(0);
  });

  it("the limit passes between a local run and its retry: the retry does not start, the batch is dropped, no failure is recorded", async () => {
    await redBatch();
    // The first local run moves the batch's start 5 h back (as if the search had run that long); its retry is then refused.
    const moved = join(tmp, "moved");
    const bj = join(dir("r1"), "batch.json");
    const cmd = `if [ ! -f "${moved}" ]; then touch "${moved}"; node -e "const f=process.argv[1],fs=require('fs');const s=JSON.parse(fs.readFileSync(f,'utf8'));s.started-=5*3600e3;fs.writeFileSync(f,JSON.stringify(s))" "${bj}"; fi; echo "$(ls | tr '\\n' ' ')" >> "${count}"; ! test -f bad`;
    const first = await step("r1", "test_develop", { github_tests: "no", test_cmd: cmd });
    expect(first.exitCode, first.output + first.stderr).toBe(0);
    expect(first.output).toContain("no test run is started");
    expect(first.output).toMatch(/^BATCH_GITHUB$/m);
    expect(suites()).toHaveLength(1);
    expect(existsSync(bj)).toBe(false);
    expect(existsSync(join(dir("r1"), "develop-tested"))).toBe(false);
    // The own merge is tested on its own turn (the flag is already set, so the clock is not moved again).
    const own = await step("r1", "test_develop", { github_tests: "no", test_cmd: cmd });
    expect(own.exitCode, own.output + own.stderr).toBe(0);
    expect(suites()).toHaveLength(2);
  });

  it("with GitHub off, a red batch of 2 counts each full run here, also the second run of the red stack", async () => {
    await redBatch();
    const t = await step("r1", "test_develop", { github_tests: "no" });
    expect(t.exitCode, t.output + t.stderr).toBe(0);
    expect(suites()).toHaveLength(3);
    expect(t.output).toContain("3 test runs (0 on GitHub, 3 on this computer)");
  });
});
