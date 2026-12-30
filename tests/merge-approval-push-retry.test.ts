import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import type { Flow } from "../src/flow/schema.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { APPROVED_FILE } from "../src/merge-approval.js";

// The read of develop before a push with the approval on is tried up to 3 times, and a develop that already has the approved commit is
// delivered (#2088). The push steps run against a local bare remote; the fake git and sleep record the tries and the waits.
// test-budget: the retry cases each run the real facts and push steps against a bare remote (about 0.7 s each); the fake sleep keeps the waits at zero.
const gitflow: Flow = parseFlow(readFileSync(resolve("flows", "issue-gitflow.yaml"), "utf8"));
const GATE = { merge_approval_gate: "sec-board" };

describe("the push retries the read of develop and keeps its error output", () => {
  let tmp: string, work: string, remote: string, runDir: string, lockDir: string;
  let stop: AbortController;
  const running: Promise<unknown>[] = [];
  const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8" }).stdout.trim();
  const remoteRef = (ref: string) => spawnSync("git", ["--git-dir", remote, "rev-parse", ref], { encoding: "utf8" }).stdout.trim();
  const step = (stepId: string, o: { fakeTools?: string; env?: Record<string, string> } = {}) => {
    const p = runShellStepAlone({
      flow: gitflow, stepId, workspace: work, runDir, runId: "r1", lockDir, signal: stop.signal,
      ...(o.fakeTools ? { fakeTools: o.fakeTools } : {}),
      env: { AREA_LOCK_POLL_MS: "50", ...o.env },
      vars: { develop_branch: "develop", main_branch: "main", feature_prefix: "feature/", github_repo: "acme/app", issue: "6", test_slots: "0", delete_merged_branches: "no", ...GATE },
    });
    running.push(p);
    return p;
  };
  // A fake git whose `ls-remote` fails `fails` times (stderr `line`, exit 128), then runs the real git; a fake sleep that records its argument.
  const fakeBin = (fails: number, line = "fatal: unable to access 'https://example.invalid/acme/app/': Could not resolve host") => {
    const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
    const dir = join(tmp, "fakebin");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "git"), [
      "#!/bin/sh",
      'if [ "$1" = ls-remote ]; then',
      `  n=$(cat "${tmp}/lscount" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "${tmp}/lscount"`,
      `  if [ "$n" -le ${fails} ]; then echo '${line}' >&2; exit 128; fi`,
      "fi",
      `exec "${real}" "$@"`,
    ].join("\n") + "\n");
    writeFileSync(join(dir, "sleep"), `#!/bin/sh\necho "$1" >> "${tmp}/sleeps"\nexit 0\n`);
    chmodSync(join(dir, "git"), 0o755); chmodSync(join(dir, "sleep"), 0o755);
    return dir;
  };
  const sleeps = () => (existsSync(join(tmp, "sleeps")) ? readFileSync(join(tmp, "sleeps"), "utf8").split("\n").filter(Boolean) : []);
  const lsCalls = () => (existsSync(join(tmp, "lscount")) ? Number.parseInt(readFileSync(join(tmp, "lscount"), "utf8"), 10) : 0);
  const approved = async () => {
    const r0 = await step("merge_approval_facts");
    expect(r0.exitCode, r0.output).toBe(0);
    writeFileSync(join(runDir, APPROVED_FILE), `${git("rev-parse", "HEAD")}\n`);
  };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "approval-retry-"));
    work = join(tmp, "work"); remote = join(tmp, "remote.git"); runDir = join(tmp, "run"); lockDir = join(tmp, "locks");
    mkdirSync(work); mkdirSync(runDir);
    writeFileSync(join(runDir, "run.json"), JSON.stringify({ status: "running" }));
    spawnSync("git", ["init", "-q", "--bare", "-b", "develop", remote]);
    spawnSync("git", ["init", "-q", "-b", "develop"], { cwd: work });
    git("config", "user.name", "t"); git("config", "user.email", "t@t");
    git("remote", "add", "origin", remote);
    writeFileSync(join(work, "a.txt"), "older\n"); git("add", "."); git("commit", "-qm", "older");
    writeFileSync(join(work, "a.txt"), "start\n"); git("add", "."); git("commit", "-qm", "start");
    git("push", "-q", "origin", "develop");
    git("checkout", "-q", "-b", "feature/6-x");
    writeFileSync(join(work, "f.txt"), "one\ntwo\n"); git("add", "."); git("commit", "-qm", "implement #6");
    git("checkout", "-q", "develop");
    git("merge", "--no-ff", "-q", "-m", "Merge #6: x", "feature/6-x");
    writeFileSync(join(runDir, "feature-branch"), "feature/6-x\n");
    writeFileSync(join(runDir, "develop-tested"), `${git("rev-parse", "HEAD")}\n`);
    stop = new AbortController();
    running.length = 0;
  });
  afterEach(async () => {
    stop.abort();
    await Promise.allSettled(running);
    rmSync(tmp, { recursive: true, force: true });
  });

  it("one failed read of develop is tried again, then pushes", async () => {
    await approved();
    const r = await step("push_develop", { fakeTools: fakeBin(1), env: { FACTORY_PUSH_RETRY_SEC: "7" } });
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toContain("PUSHED: develop");
    expect(r.output).toContain("  git: fatal: unable to access");
    expect(r.output).toContain("trying again in 7 seconds (try 2 of 3)");
    expect(sleeps()).toEqual(["7"]);
    expect(lsCalls()).toBe(2);
  });

  it("a failed read whose error line is exactly MOVED does not route the step", async () => {
    await approved();
    const r = await step("push_develop", { fakeTools: fakeBin(1, "MOVED"), env: { FACTORY_PUSH_RETRY_SEC: "7" } });
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toContain("PUSHED: develop");
    expect(r.output).not.toMatch(/^MOVED$/m);
  });

  it("a read that keeps failing stops after 3 tries and pushes nothing", async () => {
    await approved();
    const before = remoteRef("refs/heads/develop");
    const r = await step("push_develop", { fakeTools: fakeBin(99), env: { FACTORY_PUSH_RETRY_SEC: "7" } });
    expect(r.exitCode, r.output).toBe(1);
    expect(r.output).toContain("after 3 tries");
    expect(r.output).toContain("nothing was pushed");
    expect(lsCalls()).toBe(3);
    expect(sleeps()).toEqual(["7", "14"]);
    expect(remoteRef("refs/heads/develop")).toBe(before);
  });

  it.each([["08", ["8"]], ["abc", ["30"]], ["12345", ["30"]], ["0", ["0"]]])("the retry setting %s is normalized", async (value, waits) => {
    await approved();
    const r = await step("push_develop", { fakeTools: fakeBin(1), env: { FACTORY_PUSH_RETRY_SEC: value } });
    expect(r.exitCode, r.output).toBe(0);
    expect(sleeps()).toEqual(waits);
  });

  it("develop missing on the remote stops at once", async () => {
    await approved();
    spawnSync("git", ["--git-dir", remote, "update-ref", "-d", "refs/heads/develop"]);
    const r = await step("push_develop", { fakeTools: fakeBin(0) });
    expect(r.exitCode, r.output).toBe(1);
    expect(r.output).toContain("cannot read develop on GitHub before the push");
    expect(sleeps()).toEqual([]);
    expect(lsCalls()).toBe(1);
  });
});
