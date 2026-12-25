// test-budget: each case runs a real step of issue-gitflow through the harness, and a step's own tool calls take about 3 s
// (seven cases, about 29 s alone); a case that only needs the tool is in standing-decisions-tool.test.ts.
// The static check with standing decisions (#1758), run through the real steps of issue-gitflow with the repository's harness:
// the baseline probe (baseline_tests) decides whether the static checks stay on, and run_tests_3 is a story's gate that blocks.
// The linter is a fake `eslint` on the PATH that prints a fixed log and fails, as the real one does.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { flowPath } from "./helpers/fake-github.js";

const DAY = 86_400_000;
const flow = parseFlow(readFileSync(flowPath("issue-gitflow"), "utf8"), flowPath("issue-gitflow"));
const UNTIL = new Date(Date.now() + 10 * DAY).toISOString();
const PAST = "2026-12-01T00:00:00.000Z";
const AT = "2026-12-20T09:00:00.000Z";
const decisions = (rule: string, until: string) => JSON.stringify([{ rule, until, at: AT, active: Date.parse(until) > Date.now() }]);

// Two lint problems of one rule, in ESLint's stylish output.
const SEMI = "/work/src/a.js\n  1:10  error  Missing semicolon  semi\n  4:2   error  Missing semicolon  semi\n\n✖ 2 problems (2 errors, 0 warnings)\n";
const UNUSED = "  9:1  error  'x' is defined but never used  no-unused-vars\n";

let work: string;
beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "standing-gates-")));
  mkdirSync(join(work, "bin"));
  mkdirSync(join(work, "runs", "r-1"), { recursive: true });
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

/** A fake `eslint` that prints `log` and exits 1. */
function fakeEslint(log: string): void {
  writeFileSync(join(work, "eslint.log"), log);
  const bin = join(work, "bin", "eslint");
  writeFileSync(bin, `#!/bin/sh\ncat '${join(work, "eslint.log")}'\nexit 1\n`);
  chmodSync(bin, 0o755);
}

/** Runs one step of the story with the given static command and decisions; the tests are a bare `true`. */
const step = (stepId: string, staticCmd: string, decisionsEnv: string) =>
  runShellStepAlone({
    flow,
    stepId,
    workspace: work,
    // a folder one level down: the step's test slots are `<run folder>/../../test-slots`, kept inside this test's folder
    runDir: join(work, "runs", "r-1"),
    runId: "r-1",
    fakeTools: join(work, "bin"),
    vars: { static_check_cmd: staticCmd, test_cmd: "true" },
    env: { FACTORY_STANDING_DECISIONS: decisionsEnv },
  });

describe("the baseline probe (baseline_tests)", () => {
  it("keeps the static checks on for an ended decision in a mixed failure, and the story's gate blocks", async () => {
    fakeEslint(SEMI + UNUSED);
    const d = decisions("eslint:semi", PAST);
    const base = await step("baseline_tests", "eslint .", d);
    expect(base.runFiles).not.toContain("static-check-off");
    expect(base.output).toContain("they stay on for this story");
    const gate = await step("run_tests_3", "eslint .", d);
    expect(gate.ok).toBe(false);
    expect(gate.output).toContain("static checks FAILED");
  });

  it("keeps them on for an ended decision under an npm script, which is never accepted but is still looked at", async () => {
    fakeEslint(SEMI);
    // the fake `npm run lint` prints the same log and fails, as the script behind it would
    const npm = join(work, "bin", "npm");
    writeFileSync(npm, `#!/bin/sh\ncat '${join(work, "eslint.log")}'\nexit 1\n`);
    chmodSync(npm, 0o755);
    const base = await step("baseline_tests", "npm run lint", decisions("eslint:semi", PAST));
    expect(base.runFiles).not.toContain("static-check-off");
    expect(base.output).toContain("a standing decision has ended");
    // an active decision under the same script is not accepted: the failure is the story's old one, as before
    const active = await step("baseline_tests", "npm run lint", decisions("eslint:semi", UNTIL));
    expect(active.runFiles).toContain("static-check-off");
  });

  it("switches them off for a failure that no decision covers (no decision: nothing is accepted)", async () => {
    fakeEslint(SEMI);
    const base = await step("baseline_tests", "eslint .", "");
    expect(base.runFiles).toContain("static-check-off");
  });

  it("accepts an active decision: the probe passes and the story's gate passes", async () => {
    fakeEslint(SEMI);
    const d = decisions("eslint:semi", UNTIL);
    const base = await step("baseline_tests", "eslint .", d);
    expect(base.runFiles).not.toContain("static-check-off");
    expect(base.output).toContain("accepted by a standing decision");
    const gate = await step("run_tests_3", "eslint .", d);
    expect(gate.ok).toBe(true);
  });
});

describe("the story's gate (run_tests_3)", () => {
  it("never accepts a chain: the lint result does not hide a later check", async () => {
    fakeEslint(SEMI);
    const gate = await step("run_tests_3", "eslint . && tsc --noEmit", decisions("eslint:semi", UNTIL));
    expect(gate.ok).toBe(false);
    expect(gate.output).toContain("static checks FAILED");
  });

  it("never accepts a command that is not a direct lint command (an npm script may run more after the lint)", async () => {
    fakeEslint(SEMI);
    const gate = await step("run_tests_3", "npm run check", decisions("eslint:semi", UNTIL));
    expect(gate.ok).toBe(false);
  });

  it("blocks a log with an error of another rule or a type error beside the accepted rule", async () => {
    fakeEslint(SEMI + UNUSED);
    expect((await step("run_tests_3", "eslint .", decisions("eslint:semi", UNTIL))).ok).toBe(false);
    fakeEslint(SEMI + "src/a.ts(1,2): error TS2322: Type 'string' is not assignable.\n");
    expect((await step("run_tests_3", "eslint .", decisions("eslint:semi", UNTIL))).ok).toBe(false);
  });

  it("passes the step when the only failure is an accepted rule and the tests pass", async () => {
    fakeEslint(SEMI);
    const gate = await step("run_tests_3", "eslint .", decisions("eslint:semi", UNTIL));
    expect(gate.output).toContain("static checks passed");
    expect(gate.ok).toBe(true);
  });
});
