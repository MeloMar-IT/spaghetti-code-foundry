import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";

// The release_pr step of release-daily with release_pr_sign_in set (#1688), run alone with the fake gh: who opened the open
// release pull request decides whether it is edited, replaced or left alone. The token's account is "foundry-owner" in the fake.
const flow = parseFlow(readFileSync(resolve("flows/release-daily.yaml"), "utf8"));
const BOT = { login: "app/foundry-app", is_bot: true };
const ME = { login: "Foundry-Owner", is_bot: false };
const PERSON = { login: "someone-else", is_bot: false };

// The git history is the same in every case: it is built once per file and copied into each case's own folder.
let shared: string, template: string;
let tmp: string, work: string, runDir: string, log: string;
beforeAll(() => {
  chmodSync(resolve("tests/fixtures/fake-gh.sh"), 0o755);
  shared = mkdtempSync(join(tmpdir(), "release-account-shared-"));
  template = join(shared, "template");
  mkdirSync(template);
  const git = (...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: template, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "start");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("commit", "-q", "--allow-empty", "-m", "Merge #5: a change");
  git("update-ref", "refs/remotes/origin/develop", "HEAD");
});
afterAll(() => rmSync(shared, { recursive: true, force: true }));
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "release-account-"));
  work = join(tmp, "work"); runDir = join(tmp, "run"); log = join(tmp, "gh.log");
  cpSync(template, work, { recursive: true });
  mkdirSync(runDir); mkdirSync(join(tmp, "bin"));
  symlinkSync(resolve("tests/fixtures/fake-gh.sh"), join(tmp, "bin", "gh"));
  writeFileSync(join(runDir, "checks.md"), "checks\n");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

const seed = (author: { login: string; is_bot: boolean }) =>
  writeFileSync(`${log}.prs.json`, JSON.stringify([{ number: 41, headRefName: "develop", state: "OPEN", isDraft: true, author, url: "https://github.com/owner/repo/pull/41" }]));
const open = () => (JSON.parse(readFileSync(`${log}.prs.json`, "utf8")) as { number: number; state: string }[]).filter((p) => p.state === "OPEN").map((p) => p.number);

const release = async (gh: Record<string, string> = {}, signIn = "release-token") => {
  vi.unstubAllEnvs();
  if (existsSync(log)) rmSync(log);
  for (const [k, v] of Object.entries({ FAKE_GH_LOG: log, ...gh })) vi.stubEnv(k, v);
  const r = await runShellStepAlone({
    flow, stepId: "release_pr", workspace: work, runDir, runId: "r-1", fakeTools: join(tmp, "bin"),
    outputs: [["verify", "CHECKS: yes"]], vars: { github_repo: "acme/app", release_pr_waits: "0", release_pr_sign_in: signIn },
  });
  const calls = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("gh ")) : [];
  const count = (start: string) => calls.filter((l) => l.startsWith(start)).length;
  return { status: r.exitCode, out: r.output + r.stderr, stdout: r.output, calls, count };
};
type Result = Awaited<ReturnType<typeof release>>;
const changes = (r: Result) => ({ close: r.count("gh pr close"), edit: r.count("gh pr edit"), create: r.count("gh pr create") });

describe("release_pr with a release sign-in", () => {
  it("closes a bot's pull request, comments on it and opens one new one", async () => {
    seed(BOT);
    const r = await release();
    expect(r.status).toBe(0);
    expect(changes(r)).toEqual({ close: 1, edit: 0, create: 1 });
    expect(r.calls).toContain("gh pr comment 41 --repo acme/app --body-file -");
    expect(r.stdout).toMatch(/^PR: 100$/m);
    expect(open()).toEqual([100]);
  });

  it("edits the same pull request when the setting is empty, without asking who it is", async () => {
    seed(BOT);
    const r = await release({}, "");
    expect(changes(r)).toEqual({ close: 0, edit: 1, create: 0 });
    expect(r.count("gh api user")).toBe(0);
    expect(r.stdout).toMatch(/^PR: 41$/m);
  });

  it("edits a pull request of the token's own account", async () => {
    seed(ME);
    const r = await release();
    expect(changes(r)).toEqual({ close: 0, edit: 1, create: 0 });
    expect(r.stdout).toMatch(/^PR: 41$/m);
  });

  it("stops at another person's pull request and names both accounts", async () => {
    seed(PERSON);
    const r = await release();
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("opened by someone-else, not by foundry-owner");
    expect(changes(r)).toEqual({ close: 0, edit: 0, create: 0 });
    expect(r.count("gh pr comment")).toBe(0);
  });

  it("creates nothing when the close fails", async () => {
    seed(BOT);
    const r = await release({ FAKE_GH_FAIL: "pr close" });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("could not be closed");
    expect(changes(r)).toMatchObject({ create: 0, edit: 0 });
    expect(r.count("gh pr comment")).toBe(0);
    expect(open()).toEqual([41]);
  });

  it("changes nothing when the token's account cannot be read", async () => {
    seed(BOT);
    const r = await release({ FAKE_GH_NO_USER: "1" });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("Resume the run from release_pr");
    expect(changes(r)).toEqual({ close: 0, edit: 0, create: 0 });
  });

  it("opens one when there is none, and edits it on the next run", async () => {
    const first = await release();
    expect(changes(first)).toEqual({ close: 0, edit: 0, create: 1 });
    expect(first.count("gh api user")).toBe(0);
    const second = await release();
    expect(changes(second)).toEqual({ close: 0, edit: 1, create: 0 });
    expect(open()).toEqual([99]);
  });

  it("opens one new pull request on a rerun after the close worked and the create failed", async () => {
    seed(BOT);
    const failed = await release({ FAKE_GH_FAIL: "pr create", FAKE_GH_FAIL_TEXT: "HTTP 422: Validation Failed" });
    expect(failed.status).not.toBe(0);
    expect(open()).toEqual([]);
    const again = await release();
    expect(changes(again)).toEqual({ close: 0, edit: 0, create: 1 });
    expect(open()).toEqual([100]);
  });

  it("does not create a second one when the create's answer was lost", async () => {
    const r = await release({ FAKE_GH_CREATE_THEN_FAIL: "1", FAKE_GH_FAIL_TEXT: "HTTP 502: Bad Gateway" });
    expect(r.status).toBe(0);
    expect(r.count("gh pr create")).toBe(1);
    expect(open()).toEqual([99]);
  });

  it("stops when another account's pull request appears during a retry", async () => {
    const r = await release({ FAKE_GH_CREATE_THEN_FAIL: "1", FAKE_GH_FAIL_TEXT: "HTTP 502: Bad Gateway", FAKE_GH_PR_AUTHOR: "someone-else" });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("by someone-else appeared");
    expect(changes(r)).toEqual({ close: 0, edit: 0, create: 1 });
    expect(r.stdout).not.toMatch(/^PR:/m);
  });
});
