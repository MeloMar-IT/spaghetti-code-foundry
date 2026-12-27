import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Flow } from "../src/flow/schema.js";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { flowPath } from "./helpers/fake-github.js";

// The steps that used to call gh now call tools/story. Each is run twice with the fake gh: as it is, and with the old gh lines put back.
// The output, the exit code and the gh calls that carry the answer must be the same.

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "platform-steps-"));
  mkdirSync(join(home, "bin"));
  mkdirSync(join(home, "ws"));
  symlinkSync(resolve("tests/fixtures/fake-gh.sh"), join(home, "bin", "gh"));
  chmodSync(resolve("tests/fixtures/fake-gh.sh"), 0o755);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const load = (name: string): Flow => parseFlow(readFileSync(flowPath(name), "utf8"), flowPath(name));
const SUMMARY_JQ = String.raw`'"workflow: \(.workflowName)\ncommit: \(.headSha)\nbranch: \(.headBranch)\nurl: \(.url)"'`;

/** The flow with the old text of a step: each `[new line, old text]` pair is replaced in the step's run. */
function withOld(flow: Flow, stepId: string, pairs: Array<[string, string]>): Flow {
  return {
    ...flow,
    steps: flow.steps.map((s) => {
      if (s.id !== stepId || s.type !== "shell") return s;
      let run = s.run;
      for (const [nu, old] of pairs) {
        expect(run, `${nu} is in ${stepId}`).toContain(nu);
        run = run.replace(nu, () => old);
      }
      expect(run).not.toBe(s.run);
      return { ...s, run };
    }),
  };
}

interface Case { flow: Flow; stepId: string; vars?: Record<string, string>; outputs?: Array<[string, string]>; gh?: Record<string, string> }

async function exec(c: Case, tag: string, extra?: { signal?: AbortSignal; env?: Record<string, string> }) {
  const log = join(home, `gh-${tag}.log`);
  const raw = `${log}.raw`; // the calls with their backslashes
  vi.unstubAllEnvs();
  for (const [k, v] of Object.entries({ FAKE_GH_LOG: log, ...c.gh })) vi.stubEnv(k, v);
  const r = await runShellStepAlone({
    flow: c.flow, stepId: c.stepId, workspace: join(home, "ws"), runDir: home, runId: "r-1", fakeTools: join(home, "bin"), outputs: c.outputs,
    vars: { github_repo: "acme/app", ...c.vars }, env: { FACTORY_GH_RETRY_MS: "0", FACTORY_VAR_CI_SETTLE_SEC: "0", ...extra?.env },
    signal: extra?.signal,
  });
  let ghLog = "";
  try {
    ghLog = readFileSync(raw, "utf8");
  } catch {
    // gh was never called
  }
  return { output: r.output, exitCode: r.exitCode, cancelled: r.cancelled, command: r.command, calls: ghLog.split("\n").filter((l) => l.startsWith("gh ")) };
}

/** Runs the step as it is and with the old text; the outputs and exit codes are equal. Returns both. */
async function both(c: Case, pairs: Array<[string, string]>) {
  const nu = await exec(c, "new");
  const old = await exec({ ...c, flow: withOld(c.flow, c.stepId, pairs) }, "old");
  expect(nu.output).toBe(old.output);
  expect(nu.exitCode).toBe(old.exitCode);
  return { nu, old };
}
const views = (calls: string[]) => calls.filter((l) => l.startsWith("gh run view"));

describe("wait_ci", () => {
  const NEW_ID = 'id=$(node "$FACTORY_TOOLS/story" ci-failed-run --branch "$branch")';
  const OLD_ID = `id=$(gh run list --repo "$FACTORY_VAR_GITHUB_REPO" --branch "$branch" --status failure --limit 1 --json databaseId -q '.[0].databaseId')`;
  const NEW_LOG = '[ -n "$id" ] && node "$FACTORY_TOOLS/story" ci-failed-log "$id" 2>&1 | tail -150';
  const OLD_LOG = '[ -n "$id" ] && gh run view "$id" --repo "$FACTORY_VAR_GITHUB_REPO" --log-failed 2>&1 | tail -150';
  const PAIRS: Array<[string, string]> = [[NEW_ID, OLD_ID], [NEW_LOG, OLD_LOG]];
  const lines = Array.from({ length: 200 }, (_, i) => `log line ${i + 1}`).join("\n");
  const c = (gh: Record<string, string>): Case => ({ flow: load("github-pr"), stepId: "wait_ci", gh: { FAKE_GH_CI_FAILS: "99", FAKE_GH_FAILED_LOG: lines, ...gh } });

  beforeEach(() => {
    const r = spawnSync("git", ["init", "-q", "-b", "feat"], { cwd: join(home, "ws") });
    expect(r.status).toBe(0);
  });

  it("prints the last 150 lines of the failed log, as before", async () => {
    const { nu, old } = await both(c({}), PAIRS);
    expect(nu.exitCode).toBe(1);
    expect(nu.output).toContain("=== failed job logs (tail) ===\nlog line 51\n");
    expect(nu.output.trimEnd().endsWith("log line 200")).toBe(true);
    expect(nu.output).not.toContain("log line 50\n");
    expect(views(nu.calls)).toEqual(views(old.calls));
    expect(views(nu.calls)).toEqual(["gh run view 123 --repo acme/app --log-failed"]);
    expect(nu.calls.some((l) => l.startsWith("gh api repos/acme/app/actions/runs?branch=feat&status=failure&per_page=1"))).toBe(true);
  });

  it("ends without a log when CI passes", async () => {
    const { nu } = await both(c({ FAKE_GH_CI_FAILS: "0" }), PAIRS);
    expect(nu.exitCode).toBe(0);
    expect(views(nu.calls)).toEqual([]);
  });

  it("says so when there are no checks", async () => {
    const { nu } = await both(c({ FAKE_GH_FAIL: "pr checks", FAKE_GH_FAIL_TEXT: "no checks reported on the 'feat' branch" }), PAIRS);
    expect(nu.output).toContain("no CI checks configured");
    expect(views(nu.calls)).toEqual([]);
  });

  it("prints no log when no failed run is listed", async () => {
    const { nu, old } = await both(c({ FAKE_GH_CI_RUNS: '{"total_count":0,"workflow_runs":[]}', FAKE_GH_RUN_IDS: "" }), PAIRS);
    expect(nu.output.trimEnd().endsWith("=== failed job logs (tail) ===")).toBe(true);
    expect(views(nu.calls)).toEqual([]);
    expect(views(old.calls)).toEqual([]);
  });
});

describe("ci_logs", () => {
  const PAIRS: Array<[string, string]> = [
    ['node "$FACTORY_TOOLS/story" ci-run "$FACTORY_VAR_CI_RUN"', `gh run view "$FACTORY_VAR_CI_RUN" --repo "$FACTORY_VAR_GITHUB_REPO" --json workflowName,headSha,headBranch,url \\\n  --jq ${SUMMARY_JQ}`],
    ['node "$FACTORY_TOOLS/story" ci-failed-log "$FACTORY_VAR_CI_RUN"', 'gh run view "$FACTORY_VAR_CI_RUN" --repo "$FACTORY_VAR_GITHUB_REPO" --log-failed'],
  ];
  const ci = (vars: Record<string, string>, gh: Record<string, string>): Case => ({ flow: load("ci-fix"), stepId: "ci_logs", vars, gh });
  const lines = Array.from({ length: 250 }, (_, i) => `log line ${i + 1}`).join("\n");
  const summary = "workflow: CI\ncommit: abc\nbranch: feat\nurl: https://example.invalid/runs/31";

  it("prints the summary and the last 200 lines, and sends the same gh calls", async () => {
    const c: Case = { flow: load("ci-fix"), stepId: "ci_logs", vars: { ci_run: "31" }, gh: { FAKE_GH_RUN_SUMMARY: summary, FAKE_GH_FAILED_LOG: lines } };
    const { nu, old } = await both(c, PAIRS);
    expect(nu.exitCode).toBe(0);
    expect(nu.output).toContain(`${summary}\n\n=== failed job logs (tail) ===\nlog line 51\n`);
    expect(nu.output).not.toContain("log line 50\n");
    expect(nu.calls).toHaveLength(2);
    expect(nu.calls).toEqual(old.calls); // the whole jq program too
    expect(nu.calls[0]).toContain(String.raw`--jq "workflow: \(.workflowName)\ncommit: \(.headSha)\nbranch: \(.headBranch)\nurl: \(.url)"`);
  });

  it("fails when neither the summary nor the log can be read", async () => {
    const r = await exec(ci({ ci_run: "31" }, { FAKE_GH_FAIL: "run view", FAKE_GH_FAILED_LOG: lines }), "new");
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("could not read the summary of CI run 31");
    expect(r.output).not.toContain("=== failed job logs (tail) ===");
    expect(r.calls).toHaveLength(1);
  });

  it("fails when only the summary cannot be read, and does not fetch the log", async () => {
    const r = await exec(ci({ ci_run: "31" }, { FAKE_GH_FAIL_ON: "workflowName", FAKE_GH_FAILED_LOG: lines }), "new");
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("could not read the summary of CI run 31");
    expect(r.output).not.toContain("log line");
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).toMatch(/^gh run view 31/);
  });

  it("fails when the failed log cannot be read, and still shows the error", async () => {
    const r = await exec(ci({ ci_run: "31" }, { FAKE_GH_RUN_SUMMARY: summary, FAKE_GH_FAIL_ON: "--log-failed", FAKE_GH_FAIL_TEXT: "HTTP 404: Not Found" }), "new");
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain(summary);
    expect(r.output).toContain("=== failed job logs (tail) ===");
    expect(r.output).toContain("HTTP 404: Not Found");
    expect(r.output).toContain("could not read the failed job logs of CI run 31");
    expect(r.calls).toHaveLength(2);
  });

  it("writes nothing to the temporary folder, also when it is cancelled during the log call", async () => {
    const tmp = join(home, "tmp");
    mkdirSync(tmp);
    const hold = join(home, "hold");
    writeFileSync(hold, "");
    const ac = new AbortController();
    const c = ci({ ci_run: "31" }, { FAKE_GH_RUN_SUMMARY: summary, FAKE_GH_FAILED_LOG: lines, FAKE_GH_HOLD: hold, FAKE_GH_HOLD_ON: "--log-failed" });
    const running = exec(c, "new", { signal: ac.signal, env: { TMPDIR: tmp } });
    running.catch(() => undefined); // settled in finally, also when an assertion fails first
    try {
      await vi.waitFor(() => expect(readFileSync(join(home, "gh-new.log.raw"), "utf8")).toContain("--log-failed"), { timeout: 10_000, interval: 20 });
      expect(readdirSync(tmp)).toEqual([]);
      ac.abort();
      const r = await running;
      expect(r.cancelled).toBe(true);
      expect(readdirSync(tmp)).toEqual([]);
      expect(r.command).not.toContain("mktemp");
      expect(r.command).not.toContain("trap");
    } finally {
      ac.abort();
      rmSync(hold, { force: true });
      await running.catch(() => undefined);
    }
  });

  it("leaves the temporary folder empty on success and on a failed log call", async () => {
    const tmp = join(home, "tmp");
    mkdirSync(tmp);
    const ok = await exec(ci({ ci_run: "31" }, { FAKE_GH_RUN_SUMMARY: summary, FAKE_GH_FAILED_LOG: lines }), "new", { env: { TMPDIR: tmp } });
    expect(ok.exitCode).toBe(0);
    expect(readdirSync(tmp)).toEqual([]);
    const bad = await exec(ci({ ci_run: "31" }, { FAKE_GH_RUN_SUMMARY: summary, FAKE_GH_FAIL_ON: "--log-failed" }), "new", { env: { TMPDIR: tmp } });
    expect(bad.exitCode).toBe(1);
    expect(bad.output).toContain("could not read the failed job logs of CI run 31");
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("fails when the log cannot be printed", async () => {
    const fakeTail = join(home, "bin", "tail");
    writeFileSync(fakeTail, "#!/bin/sh\necho 'tail: cannot read' >&2\nexit 1\n");
    chmodSync(fakeTail, 0o755);
    const r = await exec(ci({ ci_run: "31" }, { FAKE_GH_RUN_SUMMARY: summary, FAKE_GH_FAILED_LOG: lines }), "new");
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("could not print the failed job logs of CI run 31");
    expect(r.calls).toHaveLength(2);
  });

  it("refuses a run id that is not a number, with no gh call", async () => {
    const { nu } = await both({ flow: load("ci-fix"), stepId: "ci_logs", vars: { ci_run: "abc" } }, PAIRS);
    expect(nu.exitCode).toBe(1);
    expect(nu.output).toContain("set var ci_run to a GitHub Actions run id");
    expect(nu.calls).toEqual([]);
  });
});

describe("size_gate", () => {
  const PAIR: Array<[string, string]> = [[
    '    p=$(node "$FACTORY_TOOLS/story" permission "$l" 2>/dev/null)',
    '    p=$(gh api "repos/$FACTORY_VAR_GITHUB_REPO/collaborators/$l/permission" --jq .permission 2>/dev/null)',
  ]];
  const plan = ["## Goal", "x", "SIZE: 40 files, 3000 lines", "MECHANICAL: yes — owner's exception: the issue asks for one change", "PLAN_STATUS: READY"].join("\n");
  const c = (gh: Record<string, string>): Case => ({
    flow: load("issue-gitflow"), stepId: "size_gate", outputs: [["plan", plan]], gh: { FAKE_GH_ISSUE_AUTHOR: "alice", ...gh },
    vars: { max_files: "15", max_code_lines: "800", issue: "5" },
  });
  const permissionCalls = (calls: string[]) => calls.filter((l) => l.includes("/permission"));

  it("lets a login with write access use the owner's exception", async () => {
    const { nu, old } = await both(c({}), PAIR);
    expect(nu.output).toContain("SIZE: mechanical");
    expect(permissionCalls(nu.calls)).toEqual(["gh api repos/acme/app/collaborators/alice/permission --jq .permission"]);
    expect(permissionCalls(nu.calls)).toEqual(permissionCalls(old.calls));
  });

  it("refuses a login with read access", async () => {
    const { nu } = await both(c({ FAKE_GH_READONLY: "alice" }), PAIR);
    expect(nu.output).toContain("SIZE: over");
    expect(nu.output).toContain("alice (read)");
  });

  it("says it could not check when the lookup fails for good", async () => {
    const { nu } = await both(c({ FAKE_GH_PERMISSION: "fail" }), PAIR);
    expect(nu.output).toContain("(could not check)");
    expect(nu.output).toContain("SIZE: over");
  });

  it("tries a read again after a temporary error: the one allowed difference", async () => {
    const flaky = { FAKE_GH_FAIL_ON: "alice/permission", FAKE_GH_FAIL_TEXT: "gh: Bad Gateway (HTTP 502)", FAKE_GH_FAIL_TIMES: "1" };
    const old = await exec({ ...c(flaky), flow: withOld(load("issue-gitflow"), "size_gate", PAIR) }, "old");
    expect(old.output).toContain("(could not check)");
    const nu = await exec(c(flaky), "new");
    expect(nu.output).toContain("SIZE: mechanical");
    expect(permissionCalls(nu.calls)).toHaveLength(2);
    // a read-only login is still refused after the retry
    const read = await exec(c({ ...flaky, FAKE_GH_READONLY: "alice" }), "ro");
    expect(read.output).toContain("alice (read)");
    expect(read.output).toContain("SIZE: over");
  });
});
