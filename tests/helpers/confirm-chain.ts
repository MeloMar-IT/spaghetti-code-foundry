// The flow of the confirm chains (#1979, #2010): the real findings_list and findings_confirm of issue-gitflow, with small stubs
// (the real step ids, which the real steps read as FACTORY_RAN_<ID>) for the steps around them.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseFlow } from "../../src/flow/load.js";
import type { Flow, ShellStep } from "../../src/flow/schema.js";
import type { Scheduler } from "../../src/queue/scheduler.js";

export const TESTS_FAILED = "echo ' Tests  1 failed | 2 passed'; echo 'result: FAILED (exit 1)'; exit 1";
export const TESTS_PASSED = "echo ' Tests  3 passed'; echo 'result: PASSED'";
/** A test run that the time limit killed: no verdict on the story, so the confirm pass stops with a check stop. */
export const TESTS_KILLED = "echo 'test-slot: stopped after 900 s — the time limit is 900 s'; echo 'result: FAILED (exit 124)'; exit 124";

const GITFLOW = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));

function gitflowStep(id: string): ShellStep {
  const step = GITFLOW.steps.find((x) => x.id === id);
  if (step?.type !== "shell") throw new Error(`issue-gitflow has no shell step "${id}"`);
  return step;
}

/** The real findings_list (the real collect pass), sending a run with findings to the fix stub instead of rule_fix. */
function findingsList(): ShellStep {
  const step = gitflowStep("findings_list");
  if (!step.run.includes('findings-list.mjs" collect')) throw new Error("findings_list must call findings-list.mjs collect");
  return { ...step, on_success: "fix_findings" };
}

/**
 * The flow "chain-confirm". `review_2` stands between the tests and the confirm pass, as the steps of the real flow do: a failed
 * run_tests_1 leads on, so the failure of findings_confirm is its own and `rootFailure` does not step back to the tests.
 * The var `outcome` is `fixed` (tests pass), `killed` (the time limit kills the tests) or anything else (tests fail).
 */
export function confirmChainFlow(): Flow {
  return parseFlow(
    JSON.stringify({
      name: "chain-confirm",
      workspace: "empty",
      steps: [
        { id: "run_tests", type: "shell", run: TESTS_FAILED, on_success: "findings_list", on_failure: "findings_list" },
        findingsList(),
        { id: "fix_findings", type: "shell", run: "echo 'fixed what the list names'", jump_only: true, max_visits: 2, on_success: "run_tests_1" },
        {
          id: "run_tests_1", type: "shell", jump_only: true, max_visits: 2, on_success: "review_2", on_failure: "review_2",
          run: `if [ "$FACTORY_VAR_OUTCOME" = fixed ]; then ${TESTS_PASSED}; elif [ "$FACTORY_VAR_OUTCOME" = killed ]; then ${TESTS_KILLED}; else ${TESTS_FAILED}; fi`,
        },
        { id: "review_2", type: "shell", run: "printf 'Fine.\\nSEVERITY: none\\nVERDICT: APPROVE\\n'", jump_only: true, max_visits: 2, on_success: "findings_confirm" },
        gitflowStep("findings_confirm"),
        { id: "docs", type: "shell", run: "echo documented", jump_only: true },
      ],
    }),
  );
}

/** Waits until the scheduler has no job left, for at most `ms`. A job that does not stop in time fails the case. */
export async function settle(s: Scheduler, ms = 20_000): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("the runs did not stop in time")), ms);
  });
  try {
    await Promise.race([s.idle(), limit]);
  } finally {
    clearTimeout(timer);
  }
}
