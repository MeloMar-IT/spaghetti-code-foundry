// The wait for the merge turn through the engine (#1590): the real merge_develop and wait_develop steps, the real area-lock, a
// local bare remote behind the fake git, and a fake GitHub App. A restart cuts the wait, the run waits again after it, and
// the merge and the push after the wait sign in with new tokens. One end-to-end case; the details are in develop-wait-step.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { addRepo } from "../src/auth/repos.js";
import { createUser } from "../src/auth/users.js";
import { ConfigSchema } from "../src/config.js";
import { lockRoot, RESTART_INTERRUPT, RESTART_INTERRUPTED } from "../src/engine/running.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { parseFlow } from "../src/flow/load.js";
import type { ShellStep } from "../src/flow/schema.js";
import { clearTokenCache } from "../src/github-app.js";
import { claudeBin, fakeGit, fakeGithub } from "./helpers/fake-github.js";
import { type FakeGithubApp, fakeGithubApp } from "./helpers/github-app.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { TEST_PASSWORD } from "./helpers/session.js";

let gh: ReturnType<typeof fakeGithub>;
let app: FakeGithubApp;
let kc: FakeKeychain;

beforeEach(() => {
  gh = fakeGithub();
  fakeGit(gh);
  process.env.FACTORY_HOME = join(gh.tmp, "home");
  mkdirSync(process.env.FACTORY_HOME, { recursive: true });
  vi.stubEnv("AREA_LOCK_POLL_MS", "50");
  kc = fakeKeychain();
  app = fakeGithubApp();
  app.installs.set("acme/app", 77);
  clearTokenCache();
});
afterEach(() => {
  vi.unstubAllEnvs();
  clearTokenCache();
  app.restore();
  kc.remove();
  gh.restore();
});

const generated = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
const real = (id: string) => generated.steps.find((s) => s.id === id) as ShellStep;
const signed = (id: string, run: string) => ({ id, type: "shell", repo_access: true, run });
const CLONE = [
  'git clone -q "$FACTORY_REPO_URL" . && git config user.name t && git config user.email t@t',
  "git checkout -q -b feature/6-x && echo f > f.txt && git add f.txt && git commit -qm implement && git push -q origin feature/6-x",
].join(" && ");
const flow = () =>
  parseFlow(
    JSON.stringify({
      name: "wait-chain",
      workspace: "empty",
      vars: { github_repo: "acme/app", issue: "6", develop_branch: "develop", feature_prefix: "feature/" },
      steps: [
        signed("clone", CLONE),
        { ...real("merge_develop"), jump_only: false, routes: [{ if: "^WAIT_DEVELOP\\s*$", goto: "wait_develop" }], on_success: "push_it" },
        real("wait_develop"),
        signed("push_it", 'git push -q origin develop && echo "PUSHED"'),
      ],
    }),
  );

it("a restart cuts the wait, the run waits again, and fetches and pushes with new tokens", { timeout: 60_000 }, async () => {
  const user = await createUser({ name: "User", email: "user@example.invalid", password: TEST_PASSWORD, role: "admin" });
  addRepo(user.id, { url: "acme/app", method: "github-app" }, { installationId: "77" });
  gh.remoteGit("branch", "develop", "main");
  const holder = join(gh.tmp, "holder");
  mkdirSync(holder);
  writeFileSync(join(holder, "run.json"), JSON.stringify({ status: "running" }));
  const lock = (...a: string[]) =>
    spawnSync(resolve("tools/area-lock"), a, { encoding: "utf8", env: { ...process.env, FACTORY_LOCK_DIR: lockRoot(), FACTORY_VAR_GITHUB_REPO: "acme/app" } });
  expect(lock("acquire", "holder", holder, "@develop", "--wait-sec", "0").status).toBe(0);

  const runsDir = join(gh.tmp, "runs");
  const config = ConfigSchema.parse({ protected_branches: [], github_app: app.config() });
  const common = { runsDir, claudeBin, config };
  const waitFile = join(runsDir, "wait1", "area-wait.json");
  const untilItWaits = () => vi.waitFor(() => expect(existsSync(waitFile)).toBe(true), { timeout: 20_000, interval: 20 });

  const restart = new AbortController();
  const resumed = new AbortController();
  const launched: Promise<unknown>[] = [];
  try {
    const first = runFlow(flow(), { ...common, task: "t", repo: gh.tmp, runId: "wait1", owner: user.id, signal: restart.signal });
    launched.push(first);
    await untilItWaits();
    restart.abort(RESTART_INTERRUPT);
    const cut = await first;
    expect(cut.reason).toBe(RESTART_INTERRUPTED);
    expect(cut.state?.next).toBe("wait_develop");
    expect(app.tokens).toHaveLength(2); // clone and merge_develop; the wait has none

    const second = resumeRun({ ...common, runId: "wait1", signal: resumed.signal });
    launched.push(second);
    await untilItWaits();
    lock("release", "holder");
    const done = await second;
    expect(done.status, done.reason).toBe("succeeded");
    expect(done.history.map((h) => h.id)).toEqual(["clone", "merge_develop", "wait_develop", "wait_develop", "merge_develop", "push_it"]);
    expect(app.tokens).toHaveLength(4); // the merge and the push after the wait each got their own
    expect(new Set(app.tokens).size).toBe(4);
  } finally {
    // a failed assertion must not leave a run or a waiting step behind when the fixtures are removed
    restart.abort(RESTART_INTERRUPT);
    resumed.abort();
    await Promise.allSettled(launched);
    lock("release", "holder");
  }
  expect(gh.remoteGit("show", "develop:f.txt").trim()).toBe("f");
});
