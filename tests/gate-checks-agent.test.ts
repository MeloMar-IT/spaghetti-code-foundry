// test-budget: two budget cases run a fixture for 1.6 s of real time each (the time is measured, not made up).
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { testGateEnv } from "../src/agents/run.js";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";

const flow = parseFlow(readFileSync(resolve("flows", "issue-gitflow.yaml"), "utf8"));
const FACTORY_CHECK = resolve("tools/agent-bin/factory-check");

// A pytest-style runner that really runs the file it is given (a shell script), so the time is its own run. Tests never start
// a real pytest or vitest (CLAUDE.md: fakes only); this proves the timing chain (slot, started file, verdict line), not a real runner.
const FAKE_PYTEST = `#!/bin/sh
for a in "$@"; do case "$a" in *.py) f="$a" ;; esac; done
[ -n "$f" ] || exit 0
sh "$f"
`;

describe("gate checks with the agent's environment and a runner that is really run", () => {
  let tmp: string, work: string, fake: string, runDir: string, slots: string;
  const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8", timeout: 30_000 });
  const put = (path: string, text: string) => {
    mkdirSync(join(work, path, ".."), { recursive: true });
    writeFileSync(join(work, path), text);
  };
  const alone = (stepId: string, vars: Record<string, string> = {}) =>
    runShellStepAlone({
      flow, stepId, workspace: work, runDir, runId: "r1", fakeTools: join(fake, "bin"), timeoutMs: 120_000,
      vars: { test_cmd: "pytest", test_slots: "2", test_file_budget_sec: "1", static_check_cmd: "true", propose_testing_doc: "no", github_repo: "o/r", develop_branch: "develop", quick_test_cmd: "off", flow_check: "no", ...vars },
    });
  const prepare = async (vars: Record<string, string>) => {
    const r = await alone("gate_checks", vars);
    expect(r.exitCode, r.output).toBe(0);
  };
  const agentCheck = (what: string) =>
    spawnSync("/bin/sh", [FACTORY_CHECK, what], {
      cwd: work, encoding: "utf8", timeout: 120_000, killSignal: "SIGKILL",
      env: { HOME: tmp, ...testGateEnv([join(fake, "bin"), process.env.PATH ?? ""].join(delimiter), runDir, join(tmp, "no-jdk")), FACTORY_AGENT_TEST_WAIT_SEC: "5" },
    });
  const norm = (l: string) => l.replace(/\d+(?:\.\d+)? s(?= \(|$)/, "N s");
  const verdicts = (text: string) => text.split("\n").filter((l) => /^(ok|OVER)\s|failed when run alone/.test(l.trim()) || l.startsWith("OVER")).map(norm);

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "gate-agent-"));
    work = join(tmp, "work");
    fake = join(tmp, "fake");
    runDir = join(tmp, "runs", "r1");
    slots = join(tmp, "test-slots");
    for (const d of [work, join(fake, "bin"), runDir, slots]) mkdirSync(d, { recursive: true });
    writeFileSync(join(fake, "bin", "pytest"), FAKE_PYTEST, { mode: 0o755 });
    vi.stubEnv("HOME", tmp);
    vi.stubEnv("PATH", (process.env.PATH ?? "").split(delimiter).filter((p) => !p.split("/").includes("image-bin")).join(delimiter));
    put("src/a.ts", "export const a = 1;\n");
    git("init", "-q", "-b", "develop");
    git("config", "user.name", "t");
    git("config", "user.email", "t@t");
    git("add", ".");
    git("commit", "-qm", "start");
    git("update-ref", "refs/remotes/origin/develop", "HEAD");
  });
  beforeEach(() => {
    git("reset", "-q", "--hard");
    git("clean", "-qfd");
    for (const f of ["gate-checks.json", "gate-checks", "test-budget"]) rmSync(join(runDir, f), { recursive: true, force: true });
    rmSync(slots, { recursive: true, force: true });
    mkdirSync(slots);
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("gives the same OVER line from factory-check and test_budget_1 for a file that takes longer than its budget", async () => {
    put("tests/test_slow.py", "sleep 1.6\n");
    await prepare({ test_file_budget_sec: "1" });
    const mine = agentCheck("budget");
    expect(mine.status, mine.stdout + mine.stderr).toBe(1);
    // measured time is at least 1.6 s minus some slack, so above the 1 s budget
    const expected = ["OVER  tests/test_slow.py  N s (budget 1 s) — no test-budget: reason in the file"];
    expect(verdicts(mine.stdout).filter((l) => l.startsWith("OVER"))).toEqual(expected);
    const gate = await alone("test_budget_1", { test_file_budget_sec: "1" });
    expect(verdicts(gate.output).filter((l) => l.startsWith("OVER"))).toEqual(expected);
  });

  it("gives the same lines for a passing and a failing file under the budget", async () => {
    put("tests/test_fast.py", "echo 1 passed\n");
    put("tests/test_bad.py", "echo 1 failed; exit 1\n");
    await prepare({ test_file_budget_sec: "60" });
    const mine = agentCheck("budget");
    expect(mine.status, mine.stdout + mine.stderr).toBe(0);
    const got = verdicts(mine.stdout);
    expect(got).toContain("ok    tests/test_fast.py  N s");
    expect(got.some((l) => l.includes("tests/test_bad.py  failed when run alone (a note, not a time verdict)"))).toBe(true);
    const gate = await alone("test_budget_1", { test_file_budget_sec: "60" });
    expect(verdicts(gate.output)).toEqual(got);
  });

  // This models the agent's environment (testGateEnv), not the OS sandbox: sandbox-exec cannot start inside a sandbox, and the
  // sandbox profile is covered by tests/os-sandbox-agent-run.test.ts. A person checks factory-check inside the real sandbox.
  it("runs all checks with the agent's environment and adds nothing to the run folder except its scratch folder", async () => {
    put("src/a.ts", "export const a = 2;\n");
    put("tests/test_fast.py", "echo 1 passed\n");
    await prepare({ test_file_budget_sec: "60" });
    const before = readdirSync(runDir).sort((a, b) => a.localeCompare(b));
    const mine = agentCheck("all");
    expect(mine.status, mine.stdout + mine.stderr).toBe(0);
    expect(mine.stdout).toContain("guard ok");
    expect(mine.stdout).toContain("static checks passed");
    expect(mine.stdout).not.toContain("not run");
    // only the granted scratch folder (gate-checks/) may appear
    const after = readdirSync(runDir).filter((e) => e !== "gate-checks").sort((a, b) => a.localeCompare(b));
    expect(after).toEqual(before.filter((e) => e !== "gate-checks"));
  });
});
