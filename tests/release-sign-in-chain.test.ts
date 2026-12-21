import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addRepo } from "../src/auth/repos.js";
import { createUser } from "../src/auth/users.js";
import { ConfigSchema } from "../src/config.js";
import { addCredential } from "../src/credentials/store.js";
import { runFlow } from "../src/engine/runner.js";
import { loadFlow } from "../src/flow/load.js";
import { clearTokenCache } from "../src/github-app.js";
import { claudeBin, fakeGit, fakeGithub } from "./helpers/fake-github.js";
import { type FakeGithubApp, fakeGithubApp } from "./helpers/github-app.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { TEST_PASSWORD } from "./helpers/session.js";

// The real chain of the release sign-in (#1688): the shipped release-daily and the real credential store, nothing mocked;
// only gh, git's address, the GitHub App and the Keychain are fakes. One case: a whole release run is slow.
const TOKEN = "not-a-real-release-token-1688";

let gh: ReturnType<typeof fakeGithub>;
let app: FakeGithubApp;
let kc: FakeKeychain;

beforeEach(() => {
  gh = fakeGithub();
  fakeGit(gh);
  process.env.FACTORY_HOME = join(gh.tmp, "home");
  mkdirSync(process.env.FACTORY_HOME, { recursive: true });
  kc = fakeKeychain();
  app = fakeGithubApp();
  app.installs.set("acme/app", 77);
  clearTokenCache();

  const work = mkdtempSync(join(gh.tmp, "w-"));
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: work, stdio: "pipe" });
  git("clone", "-q", gh.remote, ".");
  git("checkout", "-q", "-b", "develop");
  writeFileSync(join(work, "feature.txt"), "x\n");
  git("add", ".");
  git("commit", "-qm", "Merge #5: a change");
  git("push", "-q", "origin", "develop");
});
afterEach(() => {
  clearTokenCache();
  app.restore();
  kc.remove();
  gh.restore();
});

describe("release-daily with a release sign-in", { timeout: 120_000 }, () => {
  it("replaces the App's release pull request with one of the owner's account", async () => {
    const admin = await createUser({ name: "Admin", email: "admin@example.invalid", password: TEST_PASSWORD, role: "admin" });
    addRepo(admin.id, { url: "acme/app", method: "github-app" }, { installationId: "77" });
    addCredential({ userId: admin.id, type: "token", name: "release-token", secret: TOKEN });
    const prs = join(gh.tmp, "gh.log.prs.json");
    writeFileSync(prs, JSON.stringify([{ number: 41, headRefName: "develop", state: "OPEN", isDraft: false, author: { login: "app/foundry-app", is_bot: true }, url: "https://github.com/owner/repo/pull/41" }]));
    const auth = gh.authLog();

    const s = await runFlow(loadFlow("release-daily", gh.tmp).flow, {
      runsDir: join(gh.tmp, "runs"), claudeBin, task: "", repo: gh.tmp, owner: admin.id,
      vars: { github_repo: "acme/app", test_cmd: "true", release_pr_sign_in: "release-token" },
      config: ConfigSchema.parse({ protected_branches: [], github_app: app.config() }),
    });

    expect(s.reason ?? "").toBe("");
    expect(s.status).toBe("succeeded");
    expect((JSON.parse(readFileSync(prs, "utf8")) as { number: number; state: string }[]).map((p) => [p.number, p.state])).toEqual([[41, "CLOSED"], [100, "OPEN"]]);
    expect(gh.ghLog().split("\n").filter((l) => l.startsWith("gh pr create"))).toHaveLength(1);

    const rows = auth.rows();
    const of = (start: string) => rows.filter((r) => r.args.startsWith(start)).map((r) => r.token);
    for (const call of ["api user", "pr close", "pr create"]) expect(of(call), call).toEqual([TOKEN]);
    // handoff marks the new pull request ready with the App's token again
    expect(of("pr ready")).not.toEqual([]);
    for (const t of of("pr ready")) expect(app.tokens).toContain(t);
    expect(s.history.map((h) => h.output).join("\n")).not.toContain(TOKEN);
  });
});
