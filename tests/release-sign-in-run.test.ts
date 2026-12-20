import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addRepo } from "../src/auth/repos.js";
import { createUser } from "../src/auth/users.js";
import { ConfigSchema } from "../src/config.js";
import { addCredential } from "../src/credentials/store.js";
import { releaseSignInRefused } from "../src/engine/release-sign-in.js";
import { runFlow } from "../src/engine/runner.js";
import { parseFlow } from "../src/flow/load.js";
import { clearTokenCache } from "../src/github-app.js";
import { claudeBin, fakeGit, fakeGithub } from "./helpers/fake-github.js";
import { type FakeGithubApp, fakeGithubApp } from "./helpers/github-app.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { TEST_PASSWORD } from "./helpers/session.js";

// The engine's wiring of the release sign-in (#1688) on a small flow named release-daily, which stands in for the shipped one.
// tests/release-sign-in-chain.test.ts runs the shipped flow with nothing mocked.
vi.mock("../src/engine/guards.js", async (original) => ({ ...(await original<typeof import("../src/engine/guards.js")>()), isShippedFlow: () => true }));

const TOKEN = "not-a-real-release-token-1688";

let gh: ReturnType<typeof fakeGithub>;
let app: FakeGithubApp;
let kc: FakeKeychain;
let user: { id: string };

beforeEach(async () => {
  gh = fakeGithub();
  fakeGit(gh);
  process.env.FACTORY_HOME = join(gh.tmp, "home");
  mkdirSync(process.env.FACTORY_HOME, { recursive: true });
  kc = fakeKeychain();
  app = fakeGithubApp();
  app.installs.set("acme/app", 77);
  clearTokenCache();
  user = await createUser({ name: "User", email: "user@example.invalid", password: TEST_PASSWORD, role: "user" });
  addRepo(user.id, { url: "acme/app", method: "github-app" }, { installationId: "77" });
});
afterEach(() => {
  clearTokenCache();
  app.restore();
  kc.remove();
  gh.restore();
});

const flow = (signIn: string, ...steps: string[]) =>
  parseFlow(`name: release-daily\nworkspace: empty\nvars: { github_repo: acme/app, release_pr_sign_in: "${signIn}" }\nsteps:\n${steps.join("")}`, "probe.yaml");
const shell = (id: string, run: string, access = true) => `  - id: ${id}\n    type: shell\n${access ? "    repo_access: true\n" : ""}    run: ${JSON.stringify(run)}\n`;
const go = (f: ReturnType<typeof flow>) =>
  runFlow(f, { task: "idea", repo: gh.tmp, runsDir: join(gh.tmp, "runs"), claudeBin, vars: { github_repo: "acme/app" }, config: ConfigSchema.parse({ protected_branches: [], github_app: app.config() }), owner: user.id });
const out = (s: { history: { id: string; output: string }[] }, id: string) => (s.history.find((h) => h.id === id)?.output ?? "").trim();
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
const store = () => addCredential({ userId: user.id, type: "token", name: "release-token", secret: TOKEN });
const SHOW = 'echo "$GH_TOKEN"';

describe("the release sign-in in a run", { timeout: 60_000 }, () => {
  it("gives only release_pr the App token when the setting is empty", async () => {
    const s = await go(flow("", shell("release_pr", SHOW)));
    expect(s.status).toBe("succeeded");
    expect(app.tokens).toHaveLength(1);
  });

  it("signs release_pr in with the owner's token, and no other step", async () => {
    store();
    const check = `test "$GH_TOKEN" = "${TOKEN.slice(0, 5)}""${TOKEN.slice(5)}" && echo owner`;
    const s = await go(flow("release-token", shell("release_pr", `${SHOW}; ${check}`), shell("handoff", SHOW), shell("plain", 'echo "gh=${GH_TOKEN:-none}"', false), "  - id: agent\n    type: claude\n    prompt: SHOWGH\n"));
    expect(s.status).toBe("succeeded");
    expect(out(s, "release_pr").split("\n")).toEqual(["[redacted]", "owner"]);
    expect(app.tokens).toHaveLength(1); // the one of handoff
    expect(out(s, "handoff")).toBe("[redacted]");
    expect(out(s, "plain")).toBe("gh=none");
    expect(out(s, "agent")).toContain("gh_token=none");
    for (const f of [...files(s.runDir), ...files(process.env.FACTORY_HOME!).filter((f) => !/credentials|keys/i.test(f))]) {
      // the flow's own check splits the token, so a file that holds it whole got it from the engine
      expect(readFileSync(f, "utf8"), f).not.toContain(TOKEN);
    }
  });

  it("fails without a stored token, and neither runs the step nor makes an App token", async () => {
    const s = await go(flow("release-token", shell("release_pr", "echo ran; gh pr list")));
    expect(s.status).toBe("failed");
    expect(s.reason).toContain('step "release_pr" failed: the release sign-in "release-token" is not one of your stored tokens; ');
    expect(out(s, "release_pr")).not.toContain("ran");
    expect(app.tokens).toEqual([]);
    expect(gh.ghLog()).not.toContain("gh pr list");
  });

  it("says that GitHub refused the token, without on_failure", async () => {
    store();
    const s = await go(flow("release-token", shell("release_pr", "echo 'HTTP 401: Bad credentials' >&2; exit 1")));
    expect(s.reason).toBe(`step "release_pr" failed: ${releaseSignInRefused("release-token")}`);
    expect(app.tokens).toEqual([]);
  });
});
