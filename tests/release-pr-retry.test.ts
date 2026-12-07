import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";

// The release_pr step of release-daily (#948), run alone with the fake gh: a short GitHub failure is tried again, a pull
// request that the failed call made is found and not made twice, and a failure that lasts never ends OK with an empty "PR:".
const flow = parseFlow(readFileSync(resolve("flows/release-daily.yaml"), "utf8"));
const GRAPHQL = "GraphQL: Something went wrong while executing your query";

let tmp: string, work: string, runDir: string, log: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "release-pr-"));
  work = join(tmp, "work"); runDir = join(tmp, "run"); log = join(tmp, "gh.log");
  mkdirSync(work); mkdirSync(runDir); mkdirSync(join(tmp, "bin"));
  symlinkSync(resolve("tests/fixtures/fake-gh.sh"), join(tmp, "bin", "gh"));
  chmodSync(resolve("tests/fixtures/fake-gh.sh"), 0o755);
  const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "t"); git("config", "user.email", "t@t");
  git("commit", "-q", "--allow-empty", "-m", "start");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("commit", "-q", "--allow-empty", "-m", "Merge #5: a change");
  git("update-ref", "refs/remotes/origin/develop", "HEAD");
  writeFileSync(join(runDir, "checks.md"), "checks\n");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

const release = async (gh: Record<string, string>, waits = "0 0") => {
  vi.unstubAllEnvs();
  for (const [k, v] of Object.entries({ FAKE_GH_LOG: log, ...gh })) vi.stubEnv(k, v);
  const r = await runShellStepAlone({
    flow, stepId: "release_pr", workspace: work, runDir, runId: "r-1", fakeTools: join(tmp, "bin"),
    outputs: [["verify", "CHECKS: yes"]], vars: { github_repo: "acme/app", release_pr_waits: waits },
  });
  const ghLog = existsSync(log) ? readFileSync(log, "utf8") : "";
  return { status: r.exitCode, out: r.output + r.stderr, stdout: r.output, creates: ghLog.split("\n").filter((l) => l.startsWith("gh pr create")).length };
};

describe("release_pr", () => {
  it("tries again when a create fails once and then works", async () => {
    const r = await release({ FAKE_GH_FAIL: "pr create", FAKE_GH_FAIL_TIMES: "1", FAKE_GH_FAIL_TEXT: GRAPHQL });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^PR: 99$/m);
    expect(r.creates).toBe(2);
  });

  it("does not create a second pull request when the failed create made one", async () => {
    const r = await release({ FAKE_GH_CREATE_THEN_FAIL: "1", FAKE_GH_FAIL_TEXT: "HTTP 502: Bad Gateway" });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^PR: 99$/m);
    expect(r.out).toContain("was created in spite of the failure");
    expect(r.creates).toBe(1);
  });

  it("stops with a GitHub outage message and no empty PR line when every try fails", async () => {
    const r = await release({ FAKE_GH_FAIL: "pr create", FAKE_GH_FAIL_TEXT: GRAPHQL });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("GitHub is failing");
    expect(r.out).toContain("GitHub outage");
    expect(r.stdout).not.toMatch(/^PR:/m);
    expect(r.creates).toBe(3); // the first try and one more after each of the two waits
  });

  it("does not try again after a refusal", async () => {
    const r = await release({ FAKE_GH_FAIL: "pr create", FAKE_GH_FAIL_TEXT: "HTTP 422: Validation Failed" });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("not tried again");
    expect(r.stdout).not.toMatch(/^PR:/m);
    expect(r.creates).toBe(1);
  });
});
