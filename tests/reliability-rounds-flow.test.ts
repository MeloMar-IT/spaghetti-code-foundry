// The rounds question inside an engine run (#1896): the real risky_round, reliability_question, reliability_reread and
// reliability_pass_over of issue-code-daily with the real tools and the fake gh; the checks and the reviewer are stubs that read their
// answers from a queue file. Three cases only: the cost limit after "A", the stop after "C", and a run saved before this change.
// The decisions of each step are tested alone in reliability-rounds-steps.test.ts.
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { loadFlow } from "../src/flow/load.js";
import type { Flow, Step } from "../src/flow/schema.js";

const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "reliability-flow-"));
  mkdirSync(join(tmp, "repo"));
  mkdirSync(join(tmp, "bin"));
  copyFileSync(resolve("tests/fixtures/fake-gh.sh"), join(tmp, "bin", "gh"));
  chmodSync(join(tmp, "bin", "gh"), 0o755);
  writeFileSync(join(tmp, "gh.log"), "");
  vi.stubEnv("PATH", `${join(tmp, "bin")}${delimiter}${process.env.PATH ?? ""}`);
  vi.stubEnv("FAKE_GH_LOG", join(tmp, "gh.log"));
  vi.stubEnv("FAKE_GH_COMMENTS_FROM_LOG", "1");
  vi.stubEnv("FAKE_GH_CLI_ISSUES", "1");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

const CONTROL = ["routes", "on_success", "on_failure", "jump_only", "max_visits", "timeout_sec"] as const;
const report = (status: string, result: string) =>
  JSON.stringify({ version: 1, status, notes: [], blocked: false, areas: [{ name: "core", paths: ["src/"], changed: ["src/a.ts"], more: 0 }], tests: [{ file: "a.test.js", areas: ["core"], result, detail: "" }] });
const WRITE_REPORT = `case "$l" in *"RISKY: ok"*) printf '%s' '${report("ok", "passed")}' > "{{run.dir}}/risky-check.json" ;; esac;`;
const queue = (name: string, lines: string[], writeReport = false) => {
  const file = join(tmp, `q-${name}`);
  writeFileSync(file, lines.map((l) => `${l.replaceAll("\n", "\\n")}\n`).join(""));
  return `l=$(head -n 1 '${file}'); tail -n +2 '${file}' > '${file}.n'; mv '${file}.n' '${file}'; ${writeReport ? WRITE_REPORT : ""} printf '%b\\n' "\${l#*|}"; exit "\${l%%|*}"`;
};
const OK = "0|RISKY: ok";
const HIGH = "0|[high] [changed] src/a.ts:3 a hang\nSEVERITY: high\nVERDICT: CHANGES";

/** The segment from risky_check to docs of issue-code-daily; `oldQuestion`: the step text of a run saved before #1896. */
function segment(o: { review: string[]; oldQuestion?: boolean; maxCost?: number }): Flow {
  const flow = loadFlow("issue-code-daily", process.cwd()).flow;
  const real = (id: string) => flow.steps.find((s) => s.id === id)!;
  const stub = (id: string, run: string): Step => ({ id, type: "shell", run, ...Object.fromEntries(CONTROL.filter((k) => (real(id) as unknown as Record<string, unknown>)[k] !== undefined).map((k) => [k, (real(id) as unknown as Record<string, unknown>)[k]])) }) as Step;
  const question = real("reliability_question");
  const steps: Step[] = [
    { id: "start", type: "shell", run: "echo start", on_success: "risky_check" } as Step,
    stub("risky_check", queue("risky", [OK, OK, OK, OK], true)),
    real("risky_round"),
    stub("reliability_review", queue("review", o.review)),
    o.oldQuestion && question.type === "shell" ? { ...question, run: question.run.replace("RF_OWNER_ASK=1 ", "") } : question,
    real("reliability_reread"),
    real("reliability_pass_over"),
    stub("fix_chain", "echo fixed chain"),
    // a real agent step, so that the run's cost limit applies before it (a shell step costs nothing and always runs)
    { id: "address_reliability", type: "claude", prompt: "fix the findings", jump_only: true, max_visits: 2, on_success: "run_tests_3" } as Step,
    stub("run_tests_3", "echo tests pass"),
    stub("fix_tests_3", "echo fixed tests"),
    stub("risky_approve", "echo 'NEXT: docs'"),
    { id: "docs", type: "shell", run: "echo docs", on_success: "end" } as Step,
  ];
  return { ...flow, steps, workspace: "inplace", limits: o.maxCost ? { max_cost_usd: o.maxCost } : flow.limits } as Flow;
}
const exec = (o: Parameters<typeof segment>[0]) =>
  runFlow(segment(o), { task: "t", repo: join(tmp, "repo"), runsDir: join(tmp, "runs"), claudeBin, vars: { github_repo: "o/r", issue: "6" } });
const ids = (s: { history: Array<{ id: string }> }) => s.history.map((h) => h.id);
const comments = () => [...readFileSync(join(tmp, "gh.log"), "utf8").matchAll(/^--- comment on #(\d+):\n([\s\S]*?)\n--- end comment$/gm)].map((m) => m[2] ?? "");
const reply = (body: string, login = "owner") => {
  const own = comments().map((text) => ({ body: text, viewerDidAuthor: true }));
  vi.stubEnv("FAKE_GH_COMMENTS", JSON.stringify({ comments: [...own, { body, viewerDidAuthor: false, author: { login } }], labels: [] }));
};
const resume = (runId: string) => resumeRun({ runId, runsDir: join(tmp, "runs"), claudeBin });
/** Three blocking reviews: the rounds are used up at the third (its cost line is for the limit case). */
const THREE = [HIGH, HIGH, `${HIGH}\nFACTORY_STEP_COST_USD: 9`];

describe("the rounds question in a run", () => {
  it("A (/defaults) gives one more round, and the run's cost limit still stops the run before the fix", async () => {
    const s = await exec({ review: THREE, maxCost: 5 });
    expect(s.status).toBe("stopped");
    expect(s.reason).toMatch(/^stopped at step "reliability_question"/);
    expect(comments()).toHaveLength(1);
    reply("/defaults");
    const r = await resume(s.runId);
    expect(r.status).toBe("failed");
    expect(r.reason).toBe("run budget of $5 reached");
    expect(ids(r).slice(ids(s).length)).toEqual(["reliability_reread", "risky_round"]);
  });

  it("C stops the story: the reread fails with the reason, nothing is filed, no round runs, and a resume stops again", async () => {
    const s = await exec({ review: THREE });
    expect(s.status).toBe("stopped");
    reply("C");
    const r = await resume(s.runId);
    expect(r.status).toBe("failed");
    expect(r.reason).toMatch(/^step "reliability_reread" failed/);
    expect(r.history.at(-1)?.output).toContain("the owner stopped the story at the reliability review; the work stays on the branch");
    expect(ids(r).slice(ids(s).length)).toEqual(["reliability_reread"]);
    expect(existsSync(`${join(tmp, "gh.log")}.cli-issues.json`)).toBe(false);
    // interrupted after the save: the next reread replays the stop
    const again = await resume(r.runId);
    expect(again.status).toBe("failed");
    expect(ids(again).slice(ids(r).length)).toEqual(["reliability_reread"]);
    expect(ids(again)).not.toContain("docs");
    expect(ids(again).filter((i) => i === "address_reliability")).toHaveLength(2);
  });

  it("a run saved before this change (a question step without RF_OWNER_ASK) still fails at risky_round after its two rounds", async () => {
    const s = await exec({ review: [HIGH, HIGH, HIGH], oldQuestion: true });
    expect(s.status).toBe("failed");
    expect(s.reason).toBe('step "risky_round" exceeded max_visits (2)');
    expect(comments()).toEqual([]);
  });
});
