import { createHash } from "node:crypto";
import { markRefusedLines } from "../stories/refused-lines.js";
import { isMemorySample, type Finding } from "./findings.js";
import { budgetTargetOf } from "./budget-story.js";
import { causeMarkerFor, causeOf } from "./cause.js";
import { namedWordIn, type Names } from "./clean.js";
import { buildableSections, triedBeforeSection, type BuildableParts } from "./story-shape.js";
import { triedBeforeLines, type Attempt } from "./attempts.js";
import type { DeadReason } from "./chains.js";
import type { ShareDay } from "./test-times.js";

/** `#120 → #118 → #7`; a chain of more than 6 issues keeps the first 2 and the last 3. */
export function chainLine(c: number[]): string {
  const at = (n: number) => `#${n}`;
  return (c.length > 6 ? [...c.slice(0, 2).map(at), "…", ...c.slice(-3).map(at)] : c.map(at)).join(" → ");
}

/** Does the finding explicitly belong to the story's repository? Needs its `repo` or `repos`, and every name present must match (case-insensitive). */
export function explicitlyOwn(f: { repo?: string; evidence?: { repos?: string[] } }, target: string): boolean {
  const repos = f.evidence?.repos ?? [];
  const named = f.repo !== undefined ? [f.repo, ...repos] : repos;
  return named.length > 0 && named.every((r) => r.toLowerCase() === target.toLowerCase());
}

export const NO_FILE_TIMES = "The times of the test files were not recorded for this run.";

const REASON_TEXT:Record<DeadReason, string> = {
  "no-label": "has no trigger label",
  "not-planned": "was closed as not planned",
  parked: "is parked (its run stopped and waits for a person)",
};

const issueNo = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 1e9;

/** The dead end of a `dead-chain` finding, checked value by value; undefined when the issue or the reason is not usable. */
function safeDeadEnd(v: unknown): { issue: number; reason: DeadReason; chains: number[][] } | undefined {
  if (!v || typeof v !== "object") return undefined;
  const d = v as { issue?: unknown; reason?: unknown; chains?: unknown };
  const { issue, reason } = d;
  if (!issueNo(issue) || typeof reason !== "string" || !Object.hasOwn(REASON_TEXT, reason)) return undefined;
  const chains = (Array.isArray(d.chains) ? d.chains.slice(0, 5) : [])
    .filter((c): c is number[] => Array.isArray(c) && c.length > 0 && c.every(issueNo) && c.at(-1) === issue);
  return { issue, reason: reason as DeadReason, chains };
}

/** The hidden marker in a bug story: a hash of the fingerprint (the fingerprint itself may name things of this install). */
export const markerHash = (fingerprint: string): string => createHash("sha256").update(fingerprint).digest("hex").slice(0, 16);
export const markerFor = (fingerprint: string): string => `<!-- claude-factory monitor=${markerHash(fingerprint)} -->`;
/** The hash in a story's text, when it has the marker. */
export const hashIn = (body: string | undefined): string | undefined => /<!-- claude-factory monitor=([0-9a-f]{16}) -->/.exec(body ?? "")?.[1];

/** What the story names about the Foundry: the steps of every built-in flow, by flow name. */
export type BuiltinSteps = Record<string, string[]>;

export const LINES_LEFT_OUT = "The log lines are left out: they could not be cleaned with certainty.";

/** The sentence for log lines that were left out next to lines that are shown. */
export const moreLinesLeftOut = (n: number): string => `${n} more log line${n === 1 ? " is" : "s are"} left out: ${n === 1 ? "it" : "they"} could not be cleaned with certainty.`;

/** The log lines of the Evidence part: the lines, and a sentence for what was left out. */
function logLinesText(lines: string[] | undefined, leftOut = 0): string {
  const n = Number.isFinite(leftOut) && leftOut > 0 ? Math.trunc(leftOut) : 0;
  if (lines === undefined) return LINES_LEFT_OUT;
  if (!lines.length) return n > 0 ? LINES_LEFT_OUT : "";
  return n > 0 ? `${fenced(lines)}\n\n${moreLinesLeftOut(n)}` : fenced(lines);
}

export interface StoryOptions {
  /** Cleaned log lines; undefined when they could not be cleaned with certainty (or are left out on purpose). */
  lines: string[] | undefined;
  /** How many log lines were left out because they could not be cleaned with certainty. */
  linesLeftOut?: number;
  /** The issue number of an earlier story of the same problem that was closed. */
  previous?: number;
  builtinSteps: BuiltinSteps;
  /** Cleaned names of failing tests; undefined when they could not be cleaned with certainty. */
  tests?: string[];
  /** Cleaned "file (N s)" lines of the slowest test files; undefined when they could not be cleaned with certainty. */
  slowest?: string[];
  /** True only when the finding explicitly belongs to the story's own repository: then issue numbers may be printed. Default false. */
  localIssues?: boolean;
  /** What the investigation found (a `bug` verdict) in a buildable shape, cleaned right before: the story is written from it. */
  buildable?: BuildableParts;
  /** The names of this install: a value of the evidence that holds one is left out. */
  names?: Names;
  /** The earlier stories of this problem that were closed (see attempts.ts): the story has a "Tried before" part. */
  attempts?: Attempt[];
}

interface Template {
  title: string;
  happened: string;
  effect: string;
  expected: string;
  reproduce: string[];
  where: string[];
  /** The acceptance criteria, when the usual two do not fit. */
  criteria?: string[];
}

const TEMPLATES: Record<string, Template> = {
  "error-budget-low": {
    title: "A reliability target has used most of its error budget",
    happened: "A reliability target of a repository used most or all of its error budget over the last 7 days.",
    effect: "When the budget is used up, the repository builds reliability work first and no new feature story starts while it waits.",
    expected: "Each reliability target stays within its error budget, with room to spare.",
    reproduce: ["Open the Reliability card (or `GET /api/reliability`) as an admin.", "Look at the 7-day error budget of the target named in the evidence.", "Look at its bad events: stories that needed help, red branches, late releases or faults found late."],
    where: ["`src/reliability/targets.ts` (how the targets and their budgets are counted)", "the code behind the bad events of the target named in the evidence"],
  },
  "error-budget-burn": {
    title: "A reliability target uses its error budget fast",
    happened: "A reliability target of a repository used a large share of its 7-day error budget within one day.",
    effect: "When the budget is used up, the repository builds reliability work first and no new feature story starts while it waits.",
    expected: "Each reliability target uses its error budget slowly, with room to spare.",
    reproduce: ["Start from the 24-hour counts and the line in the evidence.", "Look at the bad events of the target named in the evidence in the last day, in their usual source: red-branch incidents, failed stories or late faults.", "Do not rely on the Reliability card: it shows only 7- and 30-day values."],
    where: ["`src/reliability/targets.ts` (how the targets and their budgets are counted)", "the code behind the bad events of the target named in the evidence"],
  },
  "error-budget-edge": {
    title: "A reliability target is one bad event from using up its error budget",
    happened: "One more bad event would use up the 7-day error budget of a reliability target.",
    effect: "When the budget is used up, the repository builds reliability work first and no new feature story starts while it waits.",
    expected: "Each reliability target keeps room for one more bad event.",
    reproduce: ["Open the Reliability card (or `GET /api/reliability`) as an admin.", "Look at the 7-day error budget and the bad events of the target named in the evidence."],
    where: ["`src/reliability/targets.ts` (how the targets and their budgets are counted)", "the code behind the bad events of the target named in the evidence"],
  },
  "error-budget-shrink": {
    title: "A reliability target's error budget runs out as old events leave the window",
    happened: "Good events older than 6 days are about to leave the 7-day window of a reliability target, while its bad events stay. Without new ones, its error budget is used up within 24 hours.",
    effect: "When the budget is used up, the repository builds reliability work first and no new feature story starts while it waits.",
    expected: "Each reliability target keeps room in its error budget when older events leave the window.",
    reproduce: ["Open the Reliability card (or `GET /api/reliability`) as an admin.", "Look at the 7-day error budget and the bad events of the target named in the evidence.", "Compare the bad and allowed counts of the last 6 days in the evidence line."],
    where: ["`src/reliability/targets.ts` (how the targets and their budgets are counted)", "the code behind the bad events of the target named in the evidence"],
  },
  "error-budget-pending": {
    title: "Stories that needed help may use up a reliability target's error budget",
    happened: "Stories of a repository that already needed help are still running. If they end as bad, they use up the 7-day error budget of Stories done without help.",
    effect: "When the budget is used up, the repository builds reliability work first and no new feature story starts while it waits.",
    expected: "Each reliability target keeps room for the stories that are still running.",
    reproduce: ["Open the Reliability card (or `GET /api/reliability`) as an admin.", "Look at the 7-day error budget of the target named in the evidence.", "Open the stories named in the evidence line and look at the run that failed or needed help."],
    where: ["`pendingBadStories` in `src/reliability/targets.ts` (which running stories already needed help)", "the code behind the failed or helped runs of the stories named in the evidence"],
  },
  "restart-loop": {
    title: "Runs that step aside are restarted in a loop",
    happened: "The same run was resumed again and again within a few minutes. It steps aside (it waits or stops) and is started again at once, and again.",
    effect: "The run makes no progress and uses up a worker and requests while it loops. Other work may wait behind it.",
    expected: "A run that steps aside waits until the reason is gone. It is resumed once, not over and over.",
    reproduce: ["Start a run of the flow below that has to wait at the step below (for example for an area that another run holds).", "Let the scheduler resume it while the reason to wait is still there.", "Look at the number of resumes of the run: it grows every few seconds."],
    where: ["`src/queue/scheduler.ts` (resuming runs that wait)", "`src/engine/runner.ts` (stepping aside)"],
  },
  "watcher-error": {
    title: "A watcher fails its checks again and again",
    happened: "A watcher failed many checks in a row with the same kind of error. It does not start or follow any work while it fails.",
    effect: "Stories of that watcher are not picked up and no status is kept up to date until the error is gone.",
    expected: "A watcher recovers from the error, or reports it once in a clear way and keeps checking.",
    reproduce: ["Run a watcher whose check fails with the kind of error in the evidence.", "Wait for several checks.", "The status of the watcher shows the same error, with a growing number of failed checks."],
    where: ["`src/queue/watcher.ts` (the check of a watcher)", "`src/queue/watchers.ts` (starting watchers)"],
  },
  "label-mismatch": {
    title: "A status label of an issue does not match its run",
    happened: "An issue of a watched repository carried a status label that did not match its newest run, check after check, and the watcher did not correct it.",
    effect: "People see the wrong state of the story, and the watcher may not move it on.",
    expected: "The watcher sets the label that fits the newest run at its next check, or lists the issue under Needs you when a person must act.",
    reproduce: ["Give an issue of a watched repository a status label that does not fit its newest run, for example the failed label on a run that succeeded.", "Wait for several checks of its watcher.", "The label stays, and the monitor reports that the label and the run disagree."],
    where: ["`src/queue/watcher.ts` (the check of a watcher, where labels are corrected)", "`src/queue/status-labels.ts` (which label fits a run)", "`src/monitor/work-detectors.ts` (the `label-mismatch` detector)"],
  },
  "github-limit": {
    title: "The Foundry uses up GitHub's request limit",
    happened: "GitHub's request limit was used up or nearly used up, and calls of the Foundry were refused.",
    effect: "Watchers cannot read or write issues, so no new work starts and status comments are not updated until the limit is lifted.",
    expected: "The Foundry stays well under the limit, and backs off in a clear way when it is near.",
    reproduce: ["Run the watchers with many issues for an hour.", "Read the request limit with `gh api rate_limit`.", "The `used` number is close to the `limit`, or the limit is hit."],
    where: ["`src/github.ts` (every call to GitHub)", "`src/queue/watchers.ts` (reading the request limit)", "`src/queue/watcher.ts` (how often a watcher calls GitHub)"],
  },
  "watcher-silent": {
    title: "A watcher stops checking",
    happened: "An enabled watcher finished no check for many times its interval.",
    effect: "Its stories are not picked up and its runs are not followed while it is silent.",
    expected: "An enabled watcher finishes a check at its interval, or shows an error.",
    reproduce: ["Enable a watcher with a short interval.", "Wait for several intervals.", "The watcher's last check does not move forward and it shows no error."],
    where: ["`src/queue/watcher.ts` (the timer and the check)", "`src/queue/watchers.ts` (starting and stopping)"],
  },
  "unexplained-failure": {
    title: "A run fails with an error the Foundry cannot explain",
    happened: "A run failed with an error that no rule of the Foundry explains, so the person who owns the run only sees a raw error.",
    effect: "The run stops and its owner cannot tell what to do. The cause may be a defect of the Foundry.",
    expected: "The error is explained in plain words, or the defect behind it is fixed.",
    reproduce: ["Run a flow of the kind below until it reaches the step below.", "Let the step fail with the error in the evidence.", "The failure shows no plain explanation."],
    where: ["`src/errors.ts` (the rules that explain an error)", "`src/failure.ts` (how a failure is classified)"],
  },
  "self-update": {
    title: "A self-update of the Foundry fails",
    happened: "The running Foundry tried to update itself from main. Preparing the build (set-up or install), the build or its tests failed, the new version did not start healthy, going back failed, or the update record cannot be read.",
    effect: "The Foundry keeps running an old version, so a fix that reached main does not take effect. When going back failed, self-update stays off until a person repairs the checkout.",
    expected: "A version of main that builds and passes its tests is installed, and the server starts healthy on it.",
    reproduce: ["Switch on self-update and publish a commit on main that fails in the stage named in the evidence.", "Wait for the check (every 5 minutes).", "The update fails and the old version keeps running."],
    where: ["`src/self-update.ts` (the check, staging and the install)", "`src/self-update-state.ts` (the record, going back)", "`src/supervise.ts` (the guard of the first start)"],
  },
  "self-update-tests": {
    title: "The tests of main fail, so the Foundry does not update itself",
    happened: "The Foundry tried to update itself from main. It gave up on one commit of main after three tries, and the last try failed in the tests.",
    effect: "The Foundry keeps running an old version, so a fix that reached main does not take effect until a newer commit passes its tests.",
    expected: "The tests of main pass, and the Foundry installs the commit.",
    reproduce: ["Check out the commit named in the evidence.", "Run `npm ci`, then `npm run build`.", "Run `npm test`: the tests named in the evidence fail."],
    where: ["The tests named in the evidence, and the code they cover.", "`src/self-update.ts` (the test tries of an update)"],
  },
  "memory-growth": {
    title: "The server's memory grows past its limit",
    happened: "The memory of the server stayed above its limit. The server restarts for this at a moment when no push, merge or release step runs.",
    effect: "A server that keeps growing gets slow or stops answering. The restart interrupts the runs, which are resumed after it.",
    expected: "The memory of the server stays well under the limit while it works.",
    reproduce: ["Run the server under the supervisor with a low `server.memory_limit_mb`.", "Wait for a few memory samples: the server asks for a restart.", "With the usual limit, watch which work makes the memory grow and not come down again."],
    where: ["`src/memory-watch.ts` (the memory samples and the limit)", "`src/safe-restart.ts` (the restart at a safe moment)", "what the server keeps in memory for as long as it runs (caches, lists, timers, listeners)"],
  },
  "disk-low": {
    title: "The disk of the data folder is nearly full",
    happened: "The free space on the disk of the data folder fell under the limit of `monitor.disk_low.percent`. The evidence gives, in MB, the data folder, the space used outside it (an estimate), `runs/` with the workspace, home and temp folders of its runs, and `runs-archive/`; `sizes unknown` means a size could not be read.",
    effect: "Under `limits.min_free_gb` no new run starts. When the disk is full, runs fail and the Foundry cannot write its files.",
    expected: "The Foundry keeps the disk of its data folder from filling up: it removes what it no longer needs, and the biggest folders stay small.",
    reproduce: ["Compare `data mb` with `other used mb`: the Foundry only cleans its data folder.", "Look at `runs workspace mb`, `runs home mb`, `runs tmp mb` and `run workspaces`.", "Look at how many runs ended more than `limits.workspace_keep_days` days ago and still have a `workspace/` folder."],
    where: ["`src/engine/workspace-cleanup.ts` (the clean-up of old workspaces)", "`src/disk.ts` (the free space and the sizes)", "`src/ops/runs-archive.ts` (archived runs keep their folders; the workspace clean-up does not visit them)", "the folders that the evidence names as the biggest"],
  },
  "ci-main-red": {
    title: "GitHub CI fails on the main branch",
    happened: "A GitHub CI workflow failed twice in a row on the main branch of a watched repository.",
    effect: "What is released from main may be broken, and later changes are hard to judge while the checks are red.",
    expected: "The GitHub CI workflows of the main branch pass.",
    reproduce: ["Open the GitHub Actions page of the repository named on the Problems page.", "Look at the newest runs of the workflow on the main branch.", "Run the failing step on the same commit."],
    where: ["the workflow files of the repository under `.github/workflows/`", "the code or tests that the failing step runs"],
  },
  "branch-red": {
    title: "A branch of a watched repository stays red",
    happened: "A develop or main branch of a watched repository was red for at least 30 minutes, in GitHub CI or in the Foundry's own baseline tests.",
    effect: "Stories of the repository wait or fail while the branch is red. After an hour the Foundry records an incident.",
    expected: "A red branch is green again within 30 minutes, through its fix story or a new commit.",
    reproduce: ["Open the GitHub CI section of the repository named on the Problems page.", "Look at the newest runs of the branch, and at the fix story of the red base branch if there is one.", "Run the failing tests on the newest commit of the branch."],
    where: ["the workflow files of the repository under `.github/workflows/`", "the code or tests that fail on the branch", "`src/ci-watch.ts` and `src/red-base.ts` (the stories that fix a red branch)"],
  },
  "red-fix-blocked": {
    title: "A red branch cannot get its fix story",
    happened: "A develop or main branch of a watched repository is red, and the latest attempt to make or start the story that would fix it was blocked. The evidence names the reason.",
    effect: "The branch stays red until the reason is gone, and the stories of the repository wait or fail meanwhile. After an hour the Foundry records an incident.",
    expected: "Every red branch gets a fix story that can start, or the owner is told at once why not.",
    reproduce: ["Open the red base branch or GitHub CI section of the repository named on the Problems page.", "Read the stored reason why no fix story was made or started.", "Check the labels of the trigger, the autonomy level of the flow, and whether the fix story was closed while the branch is still red."],
    where: ["`src/red-base.ts` and `src/ci-watch.ts` (where the reason is set)", "the run settings and labels of the repository"],
  },
  "red-fix-failed": {
    title: "The fix story of a red branch failed",
    happened: "A develop or main branch of a watched repository is red, and the newest run of the story that should fix it failed. The evidence names the story, the failed step and its error.",
    effect: "The branch stays red until a person acts, and the stories of the repository wait or fail meanwhile. After an hour the Foundry records an incident.",
    expected: "A fix story that fails is noticed at once and started again or replaced, so the branch is green within the hour.",
    reproduce: ["Open the fix story named on the Problems page and its newest run.", "Read the failed step and its log.", "Run the failing tests on the newest commit of the branch."],
    where: ["`src/red-base.ts` and `src/ci-watch.ts` (the stories that fix a red branch)", "the code or tests that fail on the branch"],
  },
  "red-fix-waiting": {
    title: "The fix story of a red branch waits for a person",
    happened: "A develop or main branch of a watched repository is red, and the newest run of the story that should fix it waits for a person. The evidence names the story, the step and how long it has waited.",
    effect: "The branch stays red until someone answers, and the stories of the repository wait or fail meanwhile. After an hour the Foundry records an incident.",
    expected: "A fix story that waits for a person is noticed at once and answered, so the branch is green within the hour.",
    reproduce: ["Open the fix story named on the Problems page and its newest run.", "Read the step it waits on in Your turn.", "Answer it, or fix the failing tests by hand."],
    where: ["`src/red-base.ts` and `src/ci-watch.ts` (the stories that fix a red branch)", "the flow step that waits for approval"],
  },
  "bot-prs": {
    title: "Pull requests of dependency-update bots are open",
    happened: "Dependency-update bots have open pull requests on a watched repository whose Bot pull requests setting is Ask.",
    effect: "The pull requests pile up while nobody closes or merges them.",
    expected: "No pull request of a dependency-update bot waits without a decision.",
    reproduce: ["Open the pull requests of the repository named on the Problems page.", "Look for those opened by a dependency-update bot such as Dependabot or Renovate."],
    where: ["the repository's Run settings (Bot pull requests: Close or Keep)", "the configuration file of the bot in the repository, such as `.github/dependabot.yml`"],
  },
  "develop-red": {
    title: "The tests fail after merges into develop, story after story",
    happened: "The tests on the merge with develop failed for several different stories in a row, with the same failing tests or with tests that could not be named, and with no passing test run between them. The merges are tested before they are pushed. So this does not show that develop alone fails. The cause may be on develop, in the test environment or in the stories.",
    effect: "A story does not reach develop while the tests of its merge fail.",
    expected: "The tests of a merge pass, or fail only for a fault of the story itself.",
    reproduce: ["Look at the failed test runs of the affected stories in the watched repository named on the Problems page, and compare the failing tests.", "Make each affected merge with develop again, without pushing it, and run its tests the way the `test_develop` step does.", "To compare, run the same tests on develop without the story. This shows whether the fault is already there."],
    where: ["`src/monitor/work-detectors.ts` (the `develop-red` detector)", "`scripts/build-flows.mjs` (the `test_develop` and `red_develop` steps)"],
  },
  "test-leftovers": {
    title: "The tests of a watched repository leave processes running",
    happened: "The tests of a watched repository left processes running after they ended, in several checked runs in a row. The Foundry stopped those processes each time.",
    effect: "Until they are stopped, the processes use the machine, so the runs on it are slower. A process that is missed can hold a port or a file that the next test run needs.",
    expected: "The tests of the repository end every process they start, so a checked run stops none.",
    reproduce: [
      "Open the Problems page and read which repository the finding names.",
      "Open a newest run of that repository and read the log of its test step: a line says how many processes the tests left behind and names their programs.",
      "Run the tests of that repository and list the processes that still run after they end.",
    ],
    where: [
      "the tests of the repository named on the Problems page, and what they start: servers, watchers, browsers and child processes",
      "`tools/test-slot` (how processes left behind are found and stopped)",
      "`src/monitor/work-detectors.ts` (the `test-leftovers` detector)",
    ],
    criteria: [
      "The tests of the repository named on the Problems page end every process they start, so its next checked runs stop none.",
      "When the Foundry counted a process that the tests did not start, `tools/test-slot` or the detector is fixed and a test covers it.",
    ],
  },
  "step-latency-p95": {
    title: "A step's working-time p95 is above the monitor's limit",
    happened: "The slowest usual visits of a step took longer than the monitor's limit (p95 of working time per full test run, not counting waits for a test slot or overload pauses).",
    effect: "Stories that pass this step take longer, and the step may reach its own time limit.",
    expected: "The p95 of the step's working time per full test run stays below the monitor's limit.",
    reproduce: [
      "Open the Problems page and read the step, the flow and the p95.",
      "Open the newest runs of that flow and read the log of the step for its own time and its waits.",
      "Run the step again and compare its working time with the p95.",
    ],
    where: [
      "the step in the definition of its flow (for a built-in flow: `scripts/build-flows.mjs`) and the tool it runs",
      "`src/monitor/slo-detectors.ts` (the `step-latency-p95` detector)",
      "`src/monitor/slo-input.ts` (how the time of a visit is measured)",
    ],
  },
  "slow-test-file": {
    title: "A test file takes more than 10% of the test suite's time",
    happened: "One test file took more than 10% of the total time of the test suite on each of the last 3 days.",
    effect: "Every story runs the test suite, so the time of this file slows down every story.",
    expected: "No single test file takes more than 10% of the time of the test suite.",
    reproduce: ["Run the tests of the project.", "Look at the slowest test files of that run, or of the last 7 days on the Dashboard.", "The file named in the evidence takes more than 10% of the total."],
    where: ["the test file named in the evidence", "what that file sets up: servers, child processes, git repositories and fixed waits"],
    criteria: ["The file takes at most 10% of the test suite's time on the days after the change.", "Every test of the file still runs and passes; none is skipped or deleted to save time."],
  },
  "monitor-blind": {
    title: "The monitor sees nothing while a measure stands still",
    happened: "A measure that should always move (runs started while work is ready, watcher checks, or lines in the server log) stood still for its limit, and no detector that covers it reported anything. The monitor ran its detectors again and it did not help.",
    effect: "A broken Foundry may go unseen: work stands still and the monitor stays quiet.",
    expected: "When such a measure stands still, a detector says why, or the monitor reports that it is blind.",
    reproduce: ["Look at the measure named in the evidence on the Problems page.", "Run the detectors on the state of the Foundry at that time and compare what each one found.", "Find why none of them reports the standstill, and make the one that should do it speak."],
    where: ["`src/monitor/blind.ts` (the measures and the second run)", "`src/monitor/work-detectors.ts` (the detectors that cover a measure)"],
  },
  "test-suite-slow": {
    title: "A full test run of the Foundry is much slower than usual",
    happened: "A full run of the Foundry's own tests took more than twice as long as the usual (median) run of the same command before it.",
    effect: "Stories, release checks and self-updates wait longer, and a run may reach its time limit.",
    expected: "A full test run takes about as long as before.",
    reproduce: ["Check out the commit named in the evidence.", "Run `npm ci`, then `npm run build`, then `npm test`.", "Compare the time of the run and of the test files in the evidence with the usual time."],
    where: ["The slowest test files named in the evidence, and the code they cover.", "`vitest.config.ts` (workers and time limits)"],
  },
  "load-sensitive-test": {
    title: "A test of the Foundry fails when the machine is busy",
    happened: "A test file failed in a full run of the Foundry's own tests and passed when it ran on its own.",
    effect: "A full run fails although the code may be right. A self-update accepts such a file after it passes alone, so a real defect that only shows under load can get through.",
    expected: "The tests pass in a full run, also on a busy machine.",
    reproduce: ["Check out the commit named in the evidence.", "Run `npm ci`, then `npm run build`, then `npm test` while the machine is busy: the tests named in the evidence fail.", "Run the test file alone with `npm test -- <file>`: it passes."],
    where: ["The tests named in the evidence, and the code they cover.", "Look for a shared port, a fixed wait, a tight time limit or state shared between tests.", "`src/self-tests.ts` (how a test is found to be load-sensitive)"],
  },
  "dead-chain": {
    title: "Stories wait for an issue that will never be built",
    happened: "Open stories with the trigger label wait, directly or through other issues, for an issue that will never be built: it has no trigger label, it was closed as not planned, or its run is parked. The whole chain stands still.",
    effect: "The waiting stories never start, and the work behind them stands still until a person acts.",
    expected: "No story waits for an issue that will never be built: that issue is built, labelled or closed, or the waiting stories no longer depend on it.",
    reproduce: ["Open the issue that the chains in the evidence wait for.", "Look at its labels and its state.", "Open the waiting stories: their dependencies name that issue."],
    where: ["the issue the chains wait for, and the dependencies of the waiting stories", "`src/monitor/chains.ts` (`deadChains`)", "`src/monitor/work-detectors.ts` (the `dead-chain` detector)"],
    criteria: ["No story waits any more for the issue in the evidence, or the detector shows that the issue is not a dead end.", "A test covers the situation."],
  },
  "same-step-failing": {
    title: "The same step fails the runs of several stories",
    happened: "The same step ended the runs of several different issues as failed within a short time, so the cause is probably the step, the flow or the project, not the issues.",
    effect: "Every story that reaches the step fails until the cause is fixed.",
    expected: "The step passes for a correct story, or fails only for a fault of the story itself.",
    reproduce: ["Open the failed runs of the repository on the Problems page and read the output of the step.", "Compare the errors of the runs.", "Run the step again after the fix."],
    where: ["the step in the flow's definition (for a built-in flow: `scripts/build-flows.mjs`)", "`src/monitor/work-detectors.ts` (the `same-step-failing` detector)"],
  },
  "develop-turn-held": {
    title: "Stories fail waiting for the merge turn of develop",
    happened: "Stories failed at `wait_develop` because they waited for hours for the merge turn of develop while another run held it. The finding names that run's issue, flow and step.",
    effect: "Every story that reaches `wait_develop` behind the holder fails until the holder lets go of the turn.",
    expected: "A run holds the merge turn only for a short time, and a story waiting behind it gets its turn.",
    reproduce: ["Open the finding on the Problems page and read which issue held the merge turn.", "Open that issue and its run, and find the step it is at.", "Read the step's log to see why it does not finish."],
    where: ["the holder named in the evidence", "`tools/area-lock` (the `@develop` lock)", "`src/monitor/develop-turn.ts`"],
    criteria: ["A run that holds the merge turn of develop lets go of it, or a person is told why it cannot.", "Tests cover the case."],
  },
  "develop-turn-long": {
    title: "A run holds the merge turn of develop for hours",
    happened: "A run has held the merge turn of develop for more than 2 hours while other runs wait for it at `wait_develop`. The finding names the run's issue, flow and step, and what that step is doing.",
    effect: "The stories waiting behind it stand still, and they fail at `wait_develop` after about 8 hours unless the holder lets go of the turn.",
    expected: "A run holds the merge turn only for a short time, and a story waiting behind it gets its turn.",
    reproduce: ["Open the finding on the Problems page and read which issue holds the merge turn and at which step.", "Open that issue's run and read the log of that step.", "Check whether the step still makes progress or hangs."],
    where: ["the holder and the step named in the evidence", "the step in the flow's definition (for a built-in flow: `scripts/build-flows.mjs`)", "`tools/area-lock` (the `@develop` lock)", "`src/monitor/develop-turn.ts`"],
    criteria: ["The step named in the evidence gives up the merge turn of develop in time, or tells a person why it cannot.", "Tests cover the case."],
  },
  "same-step-failing-baseline": {
    title: "The tests fail before any change, story after story",
    happened: "Runs of several different issues stopped at the tests before any change (`baseline_failed`), because the tests of the base branch failed before the story changed anything. A base branch already known to be red, and stops that named their failing tests on a commit the Foundry judged red, are not counted, since the red branch has its own fix story.",
    effect: "Every new story of the repository stops before it starts its work until the tests of the base branch pass again.",
    expected: "The tests pass on the base branch, or the failing tests are named so the Foundry records the red branch and makes one fix story.",
    reproduce: ["Check out the newest commit of the base branch of the repository on the Problems page.", "Run the watcher's test command the way `baseline_tests` does.", "Read the `baseline_failed` output of a failed run: it names the failing tests or says why they could not be named."],
    where: ["the tests that fail on the base branch, and the code they cover", "the watcher's test command (it must write JUnit XML reports so failing tests can be named)", "`tools/baseline-tests`"],
  },
  "detector-failed": {
    title: "A detector of the monitor crashes",
    happened: "A detector of the monitor threw an error, so the problems it looks for are not checked.",
    effect: "A whole class of problems goes unseen while the detector crashes.",
    expected: "Every detector finishes a check without an error.",
    reproduce: ["Run the monitor for one check.", "A detector throws while it looks at the state of the Foundry.", "A finding \"detector failed\" appears."],
    where: ["`src/monitor/detectors.ts` (the detectors)"],
  },
  "repeated-tool-denial": {
    title: "An agent is refused the same tool again and again",
    happened: "An agent of the Foundry was refused a tool in a repository, and the monitor saw it as a problem.",
    effect: "The steps may miss a tool they need and work around it, or fail; or their prompt asks for a tool they should not use.",
    expected: "A step has the tools it needs in `allowed_tools`, and its prompt does not ask for tools it may not use.",
    reproduce: ["Open the Problems page and read which tool and which commands were refused (for `Bash` the evidence lists them, most refused first), and in which repository.", "Open the newest runs of that repository and look for the refused calls in the step logs.", "Run the same step again: the tool is refused again."],
    where: ["the `allowed_tools` of the step, or the defaults of its flow (for a built-in flow: `scripts/build-flows.mjs`)", "the prompt of the step", "`src/agents/shell-note.ts` (the note that tells a session which shell commands it may run)", "`src/monitor/slo-detectors.ts` (the `repeated-tool-denial` detector)"],
  },
  "abnormal-output": {
    title: "A step writes far more output than usual, visit after visit",
    happened: "At least 2 visits of a step in one repository wrote more output tokens than the monitor's limit: more than the factor times the usual (median) output of that flow and step on the same model and effort, and more than the least tokens.",
    effect: "The step uses more tokens and time than it should; it may loop or have a task that is too wide.",
    expected: "The output of the step's visits stays below the monitor's limit.",
    reproduce: ["Open the Problems page and read the step, the flow, the largest and the median tokens, and, when shown, the turns and the tokens per model turn.", "Open the newest runs of that flow and read the transcript of the step's largest visits.", "Look for a loop, or a task or prompt that is too wide."],
    where: ["the step's prompt in the definition of its flow (for a built-in flow: `scripts/build-flows.mjs`)", "`src/monitor/slo-detectors.ts` (the `abnormal-output` detector)", "`src/monitor/slo-input.ts` (how the output tokens of a visit are read)"],
  },
};

const GENERIC: Template = {
  title: "The monitor found a problem of the Foundry",
  happened: "The monitor of the Foundry found a problem that lasted for more than one check.",
  effect: "Work of the Foundry may be slowed down or stopped.",
  expected: "The problem does not occur.",
  reproduce: ["Run the Foundry in the same situation as in the evidence.", "Wait for the monitor to check.", "The same problem is found again."],
  where: ["`src/monitor/detectors.ts` (the detectors of the monitor)"],
};

/** A name that is safe to print: lower-case words with dashes, no long run of letters or digits that could be a key. */
const safeId = (v: unknown): string | undefined =>
  typeof v === "string" && v.length <= 40 && /^[a-z][a-z0-9]*(?:[-.][a-z0-9]+)*$/.test(v) && v.split(/[-.]/).every((p) => p.length <= 14) ? v : undefined;

const timeText = (v: unknown): string | undefined => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(v)) return undefined;
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : `${new Date(t).toISOString().slice(0, 16).replace("T", " ")} UTC`;
};

const countText = (counts: unknown): string[] => {
  if (!counts || typeof counts !== "object") return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(counts).slice(0, 12)) {
    if (k.length <= 40 && /^[a-z][a-z_]*(?:\d{1,3}[a-z_]*)?$/.test(k) && typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1e9) out.push(`${k.replace(/_/g, " ")}: ${v}`);
  }
  return out;
};

const amount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1e9;

const isShareDay = (d: ShareDay | null): d is ShareDay =>
  !!d && typeof d.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d.day) && amount(d.percent) && d.percent <= 100 && amount(d.seconds) && amount(d.suiteSeconds) && Number.isInteger(d.reports) && d.reports >= 1;

/** The test file of a finding when its name is a plain relative path, with the day entries that are usable (at most 7). */
function safeTestFile(v: unknown, names?: Names):{ file: string; days: ShareDay[] } | undefined {
  const t = v as { file?: unknown; days?: unknown } | null | undefined;
  if (!t || typeof t.file !== "string" || t.file.length > 200 || !/^[\w@+.-]+(?:\/[\w@+.-]+)*$/.test(t.file) || t.file.split("/").includes("..")) return undefined;
  // A name of this install in any word of the path (`tests/Jane.test.ts` for `Jane Roe`) leaves the file out.
  if (names && namedWordIn(t.file, names)) return undefined;
  return { file: t.file, days: (Array.isArray(t.days) ? (t.days as (ShareDay | null)[]) : []).filter(isShareDay).slice(-7) };
}

/** The part of the evidence that names the test file of a `slow-test-file` finding and its times. */
function testFileEvidence(test: ReturnType<typeof safeTestFile>): string {
  if (!test) return "The name of the test file is left out: it is not a plain relative path.";
  if (!test.days.length) return "";
  return `Share and time per day:\n\n${fenced(test.days.map((d) => `${d.day}  ${d.percent}%  ${d.seconds} s of ${d.suiteSeconds} s  (${d.reports} report${d.reports === 1 ? "" : "s"})`))}`;
}

const list = (items: string[]) => items.map((i) => `- ${i}`).join("\n");

/** A model's text as plain text: no markup, no mention, no issue reference and no hidden comment comes of it. */
export const plain = (t: string) => t.replace(/[\r\n]+/g, " ").replace(/`/g, "'").replace(/</g, "&lt;").replace(/@(?=\w)/g, "@​").replace(/#(?=\d)/g, "#​").replace(/[[\]]/g, "\\$&");

/** A fence longer than any run of backticks in the text. */
export function fenced(lines: string[]): string {
  const safe = lines.map((l) => l.replace(/`/g, "'").replace(/[\r\n]+/g, " "));
  return ["````", ...safe, "````"].join("\n");
}

/** What each measure of `monitor-blind` counts, by the second part of its fingerprint. */
const BLIND_MEASURES: ReadonlyMap<string, string> = new Map([
  ["runs-started", "runs started (jobs could start and a slot is free)"],
  ["watcher-checks", "watcher checks"],
  ["log-lines", "lines in the server log"],
]);

/**
 * The text of a bug story, from a fixed template per detector. Values of the finding are checked one by one
 * (a name, a count, a time) and left out when they are not what they should be; the raw summary and fingerprint never appear.
 */
export function buildStory(f: Finding, o: StoryOptions): { title: string; body: string } {
  const ev = f.evidence ?? {};
  const baselineStep = f.detector === "same-step-failing" && Array.isArray(ev.steps) && (ev.steps[0] === "baseline_tests" || ev.steps[0] === "baseline_main");
  const t = TEMPLATES[f.detector === "self-update" && f.fingerprint.startsWith("self-update|test|") ? "self-update-tests" : baselineStep ? "same-step-failing-baseline" : f.detector] ?? GENERIC;
  const flows = (Array.isArray(ev.flows) ? ev.flows : []).map((x) => safeId(x)).filter((x): x is string => !!x && x in o.builtinSteps);
  const customFlow = Array.isArray(ev.flows) && ev.flows.length > flows.length;
  const flowName = flows.length ? flows.join(", ") : customFlow ? "a custom flow" : undefined;
  // a step is only named when it is a step of one of the finding's built-in flows
  const stepNames = (Array.isArray(ev.steps) ? ev.steps : []).slice(0, 5).map((s) => (typeof s === "string" && /^[\w-]{1,40}$/.test(s) && flows.some((id) => (o.builtinSteps[id] ?? []).includes(s)) ? `\`${s}\`` : "a step"));
  const stepText = stepNames.length ? [...new Set(stepNames)].join(", ") : undefined;
  const times = (Array.isArray(ev.times) ? ev.times : []).slice(0, 5).map(timeText).filter((x): x is string => !!x);
  const counts = countText(ev.counts);
  const first = timeText(f.firstSeen);
  const last = timeText(f.lastSeen);
  const checks = Number.isFinite(f.count) && f.count >= 0 ? f.count : undefined;

  const budget = budgetTargetOf(f);
  const evidence: string[] = budget ? [budget.evidence] : [];
  const measure = f.detector === "monitor-blind" ? BLIND_MEASURES.get(f.fingerprint.split("|")[1] ?? "") : undefined;
  if (measure) evidence.push(`Measure: ${measure}`);
  if (flowName) evidence.push(`Flow: ${flowName}`);
  if (stepText) evidence.push(`Step: ${stepText}`);
  evidence.push(...counts);
  if (times.length) evidence.push(`Times: ${times.join("; ")}`);
  if (typeof ev.commit === "string" && /^[0-9a-f]{40}$/.test(ev.commit)) evidence.push(`Commit: \`${ev.commit.slice(0, 7)}\``);
  const rawTests = Array.isArray(ev.tests) ? ev.tests.length : 0;
  const testsText = !rawTests ? ""
    : o.tests === undefined ? "The names of the failing tests are left out: they could not be cleaned with certainty."
    : `Failing tests:\n\n${fenced(o.tests)}${rawTests > o.tests.length ? `\n\n${rawTests - o.tests.length} more name${rawTests - o.tests.length === 1 ? " is" : "s are"} left out.` : ""}`;
  const samples = (Array.isArray(ev.memory) ? ev.memory : []).filter(isMemorySample).slice(-12);
  const memoryText = samples.length ? `Memory samples (MB):\n\n${fenced(samples.map((m) => `${m.at}  ${m.mb} MB`))}` : "";
  const slowFile = f.detector === "slow-test-file";
  const test = slowFile ? safeTestFile(ev.testFile, o.names) : undefined;
  if (test) evidence.unshift(`Test file: \`${test.file}\``);
  const rawSlow = Array.isArray(ev.slowest) ? ev.slowest.length : 0;
  const slowText = !rawSlow ? (f.detector === "test-suite-slow" ? NO_FILE_TIMES : "")
    : o.slowest === undefined || !o.slowest.length ? "The slowest test files are left out: they could not be cleaned with certainty."
    : `Slowest test files:\n\n${fenced(o.slowest)}${rawSlow > o.slowest.length ? `\n\n${rawSlow - o.slowest.length} more file${rawSlow - o.slowest.length === 1 ? " is" : "s are"} left out.` : ""}`;
  const dead = f.detector === "dead-chain" ? safeDeadEnd(ev.deadEnd) : undefined;
  if (dead && o.localIssues) {
    evidence.push(`Waits for: #${dead.issue}, which ${REASON_TEXT[dead.reason]}.`);
    for (const c of dead.chains) evidence.push(`Chain: ${chainLine(c)}`);
  }
  const evidenceText = [
    evidence.length ? list(evidence) : "No numbers were recorded.",
    slowFile ? testFileEvidence(test) : "",
    memoryText,
    testsText,
    slowText,
    dead && !o.localIssues ? "The issue numbers are left out: the chain is in another repository." : "",
    dead ? "" : logLinesText(o.lines, o.linesLeftOut),
  ].filter(Boolean).join("\n\n");

  const since = [
    first ? `First seen: ${first}.` : "",
    last ? `Last seen: ${last}.` : "",
    checks !== undefined ? `Seen in ${checks} check${checks === 1 ? "" : "s"}.` : "",
  ].filter(Boolean).join(" ");

  const watches = flowName ? [`The detector watches flow ${flowName}${stepText ? `, ${stepText}` : ""}.`] : [];
  const lookAt = [...(budget ? [budget.where] : []), ...t.where].map((w) => `Look at ${w}.`);
  const tried = triedBeforeLines(o.attempts ?? [], o.names);
  // The hidden lines at the end, with no blank line between them: the cause (when there is one), then the story's marker.
  const cause = causeOf(f);
  const markers = [...(cause ? [causeMarkerFor(cause)] : []), markerFor(f.fingerprint)].join("\n");
  if (o.buildable) {
    const observed = [...(o.previous !== undefined ? [`An earlier story, #${o.previous}, was closed, and the problem occurs again.`] : []), t.happened, ...(since ? [since] : [])];
    const text = buildableSections(o.buildable, { observed, evidence: evidenceText, scope: [...watches, ...lookAt], steps: t.reproduce, ...(tried.length ? { tried } : {}) });
    return { title: plain(o.buildable.title), body: markRefusedLines([text, markers].join("\n\n")).text };
  }
  const where = watches.concat(lookAt);
  const steps = t.reproduce;
  let body = [
    "## What happened",
    o.previous !== undefined ? `**Came back after the fix.** An earlier story, #${o.previous}, was closed, and the problem occurs again.\n\n${t.happened}` : t.happened,
    ...triedBeforeSection(tried.length ? [...tried, "The fix of the earlier story did not work. Find out why before changing the code again, and take a different line."] : []),
    "## Since when and how often",
    since || "Not recorded.",
    "## Effect on work",
    t.effect,
    "## Evidence",
    evidenceText,
    "## What should happen instead",
    t.expected,
    "## How to see it again",
    steps.map((s, i) => `${i + 1}. ${s}`).join("\n"),
    "## Where to look in the code",
    list(where),
    "## Acceptance criteria",
    (t.criteria ?? ["The symptom no longer occurs.", "A test covers the situation."]).map((c) => `- [ ] ${c}`).join("\n"),
    "## About this story",
    "The monitor of the Foundry wrote this story from a fixed template. It checked its text and left out names of other repositories, people, folders and keys.",
    markers,
  ].join("\n\n");
  // A criterion that asks for a refused action gets the person mark (#1087).
  body = markRefusedLines(body).text;
  return { title: test ? `Speed up the test file ${test.file}` : t.title, body };
}

/** The short comment on an open story when the problem is seen again. */
export function seenAgainComment(f: Finding): string {
  const n = f.report?.seen ?? 0;
  const since = f.report ? f.report.at.slice(0, 10) : f.firstSeen.slice(0, 10);
  return `Seen again: ${n} time${n === 1 ? "" : "s"} since ${since}.\n\n<!-- claude-factory monitor-seen -->`;
}

export const FIXED_MARKER = "<!-- claude-factory monitor-fixed -->";

/** The one short comment on a story whose problem stayed away after the fix. */
export const fixedComment = (): string => `Not seen since the fix.\n\n${FIXED_MARKER}`;

/** Is this comment the "fixed" comment? Its last line that is not empty is the marker; a comment that only quotes it is not one. */
export const isFixedComment = (c: { body: string }): boolean => c.body.split("\n").map((l) => l.trim()).filter(Boolean).at(-1) === FIXED_MARKER;
