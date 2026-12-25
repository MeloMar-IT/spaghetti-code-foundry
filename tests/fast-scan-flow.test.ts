import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { runFlow } from "../src/engine/runner.js";
import { loadRun, type RunSummary } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";

// The fast scanners in the real loop (#1717, #1755): the shipped run_tests, fix_findings and run_tests_1 steps, run by the engine with the
// fake claude and a fake SARIF scanner. A fixture vulnerability is reported in the first pass, given to the one fix step (with the list),
// and fixed before the confirm pass; a finding that stays is listed as left. The steps between (budget, list) are stubs.
const shipped = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
const step = (id: string) => shipped.steps.find((s) => s.id === id);
const claudeBin = resolve("tests/fixtures/fake-claude.mjs");

describe("fast scanners in the test-and-fix loop", () => {
  let tmp: string, work: string;
  const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8" });
  const flow = parseFlow(JSON.stringify({
    name: "scan-loop",
    workspace: "inplace",
    defaults: shipped.defaults,
    vars: shipped.vars,
    steps: [
      { id: "implement", type: "claude", prompt: "WRITE feature.txt implemented UNSAFE_EVAL_FIXTURE" },
      step("run_tests"),
      { id: "test_budget_1", type: "shell", run: "echo ok", on_success: "findings_list" },
      // the list of the first pass, with one blocking point (what findings_list prints for a failing run_tests)
      { id: "findings_list", type: "shell", run: 'echo "FINDINGS: 1 (1 block)"; echo "- BLOCKS T1 [tests] high: the tests fail"; echo "NEXT: fix"', on_success: "fix_findings" },
      step("fix_findings"),
      step("run_tests_1"),
      { id: "test_budget_2", type: "shell", run: "echo ok", on_success: "done" },
      { id: "done", type: "shell", run: "echo done" },
    ],
  }));

  const go = async (name: string, env: Record<string, string>): Promise<RunSummary> => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    git("checkout", "-q", "--", ".");
    git("clean", "-qfd");
    const s = await runFlow(flow, {
      task: name, repo: work, runsDir: join(tmp, "engine-runs"), claudeBin, config: ConfigSchema.parse({ protected_branches: [] }),
      vars: {
        test_cmd: "! grep -q BUG feature.txt 2>/dev/null", quick_test_cmd: "", static_check_cmd: "", flow_check: "no", github_tests: "no", test_slots: "0",
        reuse_test_results: "no", develop_branch: "develop", scan_cmds: `node ${resolve("tests/fixtures/fake-sarif-scanner.mjs")}`,
      },
      signal: AbortSignal.timeout(90_000),
    });
    const saved = loadRun(join(tmp, "engine-runs"), s.runId);
    if (!saved) throw new Error(`run ${s.runId} was not saved`);
    return saved;
  };
  const ids = (r: RunSummary) => r.history.map((h) => [h.id, h.ok]);
  let fixed: RunSummary, noop: RunSummary, fixedFile = "";

  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), "fast-scan-flow-"));
    work = join(tmp, "work");
    mkdirSync(work);
    vi.stubEnv("HOME", tmp);
    vi.stubEnv("FACTORY_IN_TEST_SLOT", undefined);
    vi.stubEnv("FACTORY_TEST_SLOT_KIND", undefined);
    writeFileSync(join(work, "a.txt"), "a\n");
    git("init", "-q", "-b", "develop");
    git("config", "user.name", "t");
    git("config", "user.email", "t@example.invalid");
    git("add", ".");
    git("commit", "-qm", "start");
    git("update-ref", "refs/remotes/origin/develop", "HEAD");
    fixed = await go("fixed", { FAKE_FIX_NEEDS: "fixture/unsafe-eval" });
    fixedFile = readFileSync(join(work, "feature.txt"), "utf8");
    vi.unstubAllEnvs();
    vi.stubEnv("HOME", tmp);
    noop = await go("noop", { FAKE_FIX_NOOP: "1" });
  }, 180_000);
  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("gives the finding to the fix step, which removes it, and the run succeeds", () => {
    expect(fixed.status).toBe("succeeded");
    expect(ids(fixed)).toEqual([
      ["implement", true], ["run_tests", false], ["test_budget_1", true], ["findings_list", true], ["fix_findings", true], ["run_tests_1", true], ["test_budget_2", true], ["done", true],
    ]);
    const first = fixed.history[1]?.output ?? "";
    expect(first).toContain("fixture/unsafe-eval");
    expect(first).toContain("feature.txt:1");
    expect(fixed.history[5]?.output).toContain("no findings in the files this story changed");
    expect(fixedFile).toBe("fixed\n");
  });

  it("lists a finding the fix did not remove as left, and the run still succeeds", () => {
    expect(noop.status).toBe("succeeded");
    expect(ids(noop)).toEqual([
      ["implement", true], ["run_tests", false], ["test_budget_1", true], ["findings_list", true], ["fix_findings", true], ["run_tests_1", true], ["test_budget_2", true], ["done", true],
    ]);
    // the one fix step has one visit: after it no round is left, so the finding stays in the output and does not stop the story
    const left = noop.history[5]?.output ?? "";
    expect(left).toContain("fixture/unsafe-eval");
    expect(left).toContain("the fix step has no round left — they do not stop the story");
  });
});
