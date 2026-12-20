/**
 * The three checks of the setup agent's proof (#1304) as shell steps of a small flow that is not listed for users.
 * `proof_reach` makes a fresh checkout of the branch a story starts from, `proof_runner` reads the test command there,
 * `proof_tests` runs it once. Every step ends with one line `PROOF: ok ...` or `PROOF: fail <text>`. The test command and the
 * branch names reach the steps only as FACTORY_VAR_* variables, never inside the shell text.
 */
import { parseFlow } from "../flow/load.js";
import type { Flow } from "../flow/schema.js";

export const PROOF_STEPS = ["proof_reach", "proof_runner", "proof_tests"] as const;
export type ProofStepId = (typeof PROOF_STEPS)[number];

const PROOF_FLOW_YAML = String.raw`
name: setup-proof
description: Checks that a proposed watcher can reach its tests and run them.
workspace: empty
vars:
  test_cmd: auto
  quick_test_cmd: auto
  test_lanes: "yes"
  test_sizes: "yes"
  main_branch: main
  develop_branch: develop
  proof_source: ""
  proof_github: "no"
steps:
  - id: proof_reach
    type: shell
    timeout_sec: 300
    run: |
      src="$FACTORY_VAR_PROOF_SOURCE"
      if [ "$FACTORY_VAR_PROOF_GITHUB" = yes ]; then pre=refs/remotes/origin; where="on origin"; else pre=refs/heads; where="in the folder"; fi
      base=""
      for b in "$FACTORY_VAR_DEVELOP_BRANCH" "$FACTORY_VAR_MAIN_BRANCH"; do
        [ -n "$b" ] || continue
        if git -C "$src" rev-parse -q --verify "$pre/$b^{commit}" >/dev/null 2>&1; then base="$b"; break; fi
      done
      if [ -z "$base" ]; then
        echo "PROOF: fail reach: neither the branch $FACTORY_VAR_DEVELOP_BRANCH nor the branch $FACTORY_VAR_MAIN_BRANCH exists $where. Commit and, for a GitHub repository, push one of them (or fetch origin), or change develop_branch or main_branch."
        exit 1
      fi
      if ! git init -q . || ! git fetch -q --no-tags "$src" "+$pre/$base:refs/remotes/origin/$base" || ! git checkout -q -B "$base" "refs/remotes/origin/$base"; then
        echo "PROOF: fail reach: the branch $base could not be checked out from the folder. Check that the repository is healthy (git fsck), then try again."
        exit 1
      fi
      echo "BASE: $base"
      echo "COMMIT: $(git rev-parse HEAD)"
      cmd="$FACTORY_VAR_TEST_CMD"
      if [ -z "$cmd" ] || [ "$cmd" = auto ]; then cmd="$("$FACTORY_TOOLS/detect-commands" test)"; fi
      printf '%s' "$cmd" > "{{run.dir}}/test-cmd"
      if [ -z "$cmd" ]; then
        echo "PROOF: fail reach: no test command is found on the branch $base. Set test_cmd to the command that runs the tests, and make sure the test files and the project files are committed and pushed to that branch."
        exit 1
      fi
      echo "PROOF: ok the branch $base can be checked out and has a test command"
  - id: proof_runner
    type: shell
    timeout_sec: 300
    run: |
      FACTORY_PROOF_CMD="$(cat "{{run.dir}}/test-cmd")" node "$FACTORY_TOOLS/setup-proof.mjs" runner
  - id: proof_tests
    type: shell
    timeout_sec: 1800
    run: |
      cmd="$(cat "{{run.dir}}/test-cmd")"
      if [ -n "$FACTORY_VAR_TEST_CMD" ] && [ "$FACTORY_VAR_TEST_CMD" != auto ] && [ -f package.json ] && [ -z "$(ls -A node_modules 2>/dev/null)" ]; then
        inst="$(node "$FACTORY_TOOLS/setup-proof.mjs" install)"
        if ! sh -c "$inst" > "{{run.dir}}/proof-install.log" 2>&1; then
          echo "PROOF: fail tests: the dependencies could not be installed in a fresh checkout. Check the lockfile and the package.json, install in a fresh clone yourself, then try again."
          exit 1
        fi
      fi
      sh -c "$cmd" > "{{run.dir}}/proof-tests.log" 2>&1
      code=$?
      if [ "$code" -eq 0 ]; then
        echo "PROOF: ok the tests passed"
      else
        echo "PROOF: fail tests: the test command exited with code $code in a fresh checkout. Run the tests in a fresh clone of the branch, fix what fails, and try again."
        exit 1
      fi
`;

let cached: Flow | undefined;

/** The proof flow, parsed once. */
export function proofFlow(): Flow {
  cached ??= parseFlow(PROOF_FLOW_YAML, "setup-proof");
  return cached;
}

/** The last `PROOF: ok ...` or `PROOF: fail ...` line of a step's output; its text without the word `ok` or `fail`. */
export function proofLine(output: string): { ok: boolean; text: string } | undefined {
  let found: { ok: boolean; text: string } | undefined;
  for (const line of output.split("\n")) {
    const m = /^PROOF: (ok|fail)(?: (.*))?$/.exec(line.trimEnd());
    if (m) found = { ok: m[1] === "ok", text: m[2] ?? "" };
  }
  return found;
}

/** The value of a `NAME: value` line of a step's output (the last one). */
export function outputField(output: string, name: string): string | undefined {
  let found: string | undefined;
  const prefix = `${name}: `;
  for (const line of output.split("\n")) if (line.startsWith(prefix)) found = line.slice(prefix.length).trim();
  return found;
}
