import { explainError, isContainerServiceDown, isTimedOut, matchesRule } from "./errors.js";
import { OWNER_FIX_STEP, type RunSummary, type StepRecord } from "./engine/state.js";

/** Why a run did not finish: the code, the Foundry (or its environment), a limit, or a person's decision. */
export type FailureCause = "code" | "factory" | "limit" | "decision";

export interface Failure {
  cause: FailureCause;
  /** What went wrong, in a few words (factory), or a hint about a blocked command (code). */
  what?: string;
  /** The suggested fix, without the retry. */
  fix?: string;
  /** The push secret scan stopped the run: a fixed rule, with a fixed sentence. */
  scanStop?: true;
}

/** The sentence for a push the secret scan blocked, for admins and users. */
export const SCAN_STOP_WHY = "The secret scan blocked the push: remove the values from the commits, or allow a false positive, then resume the run";

/**
 * Only the tool and the program of a blocked command: the agent wrote the rest, and it may hold a
 * URL, a header or a token.
 */
export function shortDenied(entry: string): string {
  const i = entry.indexOf(": ");
  const tool = i < 0 ? entry : entry.slice(0, i);
  if (!/^[\w-]+$/.test(tool)) return "a tool";
  if (tool !== "Bash" || i < 0) return tool;
  const cmd = entry.slice(i + 2).trim().replace(/^(?:\w+=\S*\s+)+/, "");
  const prog = (/^\S+/.exec(cmd)?.[0] ?? "").split("/").pop() ?? "";
  return /^[\w.+-]+$/.test(prog) ? `Bash: ${prog}` : "Bash";
}

const MARKERS: { line: string; what: string; fix?: string }[] = [
  { line: "planning failed: no PLAN_STATUS line", what: "the plan had no PLAN_STATUS line" },
  { line: "planning failed (no questions to ask)", what: "the plan had no questions to ask" },
  { line: "no SUBTASK lines", what: "the triage had no SUBTASK lines" },
  // A resume would run the gate on the same plan again, so the plan has to be made again.
  { line: "planning failed: the skill request of the plan is not valid", what: "the plan's skill request was not valid", fix: "start the run again so the issue is planned again" },
];
const RETRY_STEP = "resume the run to try the step again";
const PUSH_FIX = "change Protected branches in Settings or the flow's branch";
const PUSH_GUARD = /^(?:Spaghetti Code Foundry|claude-factory): pushing to protected branch '.+' is blocked$/;
const NOT_FEATURE = /^refusing to push .+: not a feature branch$/;

const SETTINGS_FIX = "check the provider and model in Settings or in the flow";
// the sentences of a deploy key or the GitHub App in a run (src/engine/guards.ts), matched by their starts
const SIGN_IN_USED = /^(?:the (?:stored )?deploy key of this repository (?:is missing|cannot be read)|GitHub refused the (?:deploy key of this repository|app's token for this repository)|a deploy key gives git access only|the GitHub App (?:is not set up on this server|is not installed on this repository|of this server is not working))/;
const SIGN_IN_LATER = /^(?:the deploy key could not be made ready|GitHub could not be reached for the app's token|GitHub's request limit is used up, so no app token|the app's token (?:could not be made|ran out during the step))/;
const SETUP_ERRORS: { re: RegExp; what: string; fix: string }[] = [
  { re: /^unknown provider "/, what: "the flow names a provider that is not set up", fix: SETTINGS_FIX },
  { re: /^Claude Code can't use the /, what: "the model and provider settings do not fit together", fix: SETTINGS_FIX },
  { re: /^Codex can't use the /, what: "the model and provider settings do not fit together", fix: SETTINGS_FIX },
  { re: /^provider \S+ needs (?:a model|base_url)/, what: "a provider is missing a model or an address", fix: SETTINGS_FIX },
  { re: /^claude CLI not found/, what: "the Claude Code tool is not installed", fix: "install Claude Code on the computer that runs the Foundry" },
  { re: /^codex CLI not found/, what: "the Codex tool is not installed", fix: "install Codex on the computer that runs the Foundry" },
  { re: /^skill integrity: /, what: "a skill this run locked is missing or changed", fix: "restore the exact locked package and its pin (run `scf skills` to see them), then resume the run; or plan again to lock the current skills" },
  { re: /^skill selection is blocked: \S+ does not fit the skill context budget/, what: "a mandatory skill does not fit the skill context budget", fix: "raise skills.selection.max_tokens, then resume the run" },
  { re: /^skill selection is blocked: /, what: "a mandatory skill cannot be used", fix: "pin the skill or change skills.selection.include, then resume the run" },
  { re: /^skill tools: /, what: "a skill of this run needs a tool or connector the run may not use", fix: "allow it under skills.tools, or set skills.tools.missing: degrade, then resume the run" },
  { re: /^(?:the release sign-in|GitHub refused the release sign-in)\b/, what: "the release pull request sign-in could not be used", fix: "store the GitHub token as the owner of the run and set release_pr_sign_in to its name (see the user guide), then resume the run" },
  { re: SIGN_IN_USED, what: "the repository's sign-in could not be used", fix: "reconnect the repository under My repositories, or ask an admin" },
  { re: SIGN_IN_LATER, what: "the repository's sign-in was not available for the step", fix: "resume the run" },
  { re: /^the account that owns this run could not be found/, what: "the account that owns the run is gone", fix: "set the bot name and e-mail in Settings, then resume the run" },
  { re: /^the sign-in folder of this run could not be removed/, what: "the sign-in folder of the run could not be removed", fix: "ask an admin to delete the folder \"sign-in\" in the run folder, then resume the run" },
  { re: /^(?:set a token for this repository|the (?:stored )?token of this repository|GitHub refused the token of this repository|"[^"]+" is not one of your repositories|this run has no owner)/, what: "the repository could not be read with its stored token", fix: "set the token of the repository again under My repositories, or ask an admin when it cannot be read" },
];
const LOGIN_FIX = "log in again with `gh auth login`, or check the token the Foundry uses";
const NETWORK_FIX = "check the network connection of the computer that runs the Foundry";
/** What the fixed rule says for a cut or missing network connection. */
export const NETWORK_WHAT = "the network was not reachable";
const NET_LINES: { re: RegExp; what: string; fix: string }[] = [
  { re: /^fatal: Authentication failed for /, what: "git could not log in to the remote", fix: LOGIN_FIX },
  { re: /^remote: (?:Invalid username or password|Permission to \S+ denied|Support for password authentication was removed)/, what: "git could not log in to the remote", fix: LOGIN_FIX },
  { re: /^fatal: could not read (?:Username|Password) for /, what: "git could not log in to the remote", fix: LOGIN_FIX },
  { re: /^(?:gh: )?To get started with GitHub CLI, please run:/, what: "gh is not logged in", fix: LOGIN_FIX },
  { re: /^gh: .*\(HTTP 401\)$/, what: "gh is not logged in", fix: LOGIN_FIX },
  { re: /^fatal: unable to access .*: (?:Could not resolve host|Failed to connect|Connection (?:timed out|refused))/i, what: NETWORK_WHAT, fix: NETWORK_FIX },
  { re: /^(?:error connecting to |ssh: Could not resolve hostname )/, what: NETWORK_WHAT, fix: NETWORK_FIX },
];

const lastFailed =(h: StepRecord[], before: number, ok: (r: StepRecord) => boolean = () => true): number => {
  for (let i = before - 1; i >= 0; i--) if (!h[i]!.ok && ok(h[i]!)) return i;
  return -1;
};

/** The failed step that explains the run: a failed `flow` or `parallel` record points at its failed child. */
export function failedIndex(h: StepRecord[]): number {
  // A failure that a later try of the same step got past (a retry, or a resume after a fix) does not explain how the run ended.
  // a failed workspace fix of a person (owner_fix) is not why the run failed
  let idx = lastFailed(h, h.length, (r) => r.id !== OWNER_FIX_STEP && !h.slice(h.indexOf(r) + 1).some((l) => l.ok && l.id === r.id && l.parent === r.parent));
  for (let depth = 0; idx >= 0 && depth < 8; depth++) {
    const rec = h[idx]!;
    let next = -1;
    if (rec.type === "flow" && /^sub-flow /.test(rec.error ?? "")) {
      next = lastFailed(h, idx, (r) => r.parent === rec.id);
    } else if (rec.type === "parallel" && /^failed: /.test(rec.error ?? "")) {
      const ids = (rec.error ?? "").slice("failed: ".length).split(", ");
      const prefix = rec.id.slice(0, rec.id.lastIndexOf("/") + 1);
      if (ids.length === 1) next = lastFailed(h, idx, (r) => r.id === prefix + ids[0]);
    }
    if (next < 0) break;
    idx = next;
  }
  return idx;
}

type RuledRun = Pick<RunSummary, "status" | "reason" | "history">;

/** The failed record of a run whose step ran past its own time limit, also the child of a parallel step or sub-flow. */
export function timedOutRecord(run: RuledRun): StepRecord | undefined {
  // A loop that ran out of tries is explained as such, also when its last try timed out.
  // Only a reason that names a step can be a time-out: an engine reason (`internal error: …`) is not, whatever an earlier try recorded.
  if (run.status !== "failed" || !/^step "/.test(run.reason ?? "") || /exceeded max_visits/.test(run.reason ?? "") || !Array.isArray(run.history)) return undefined;
  const rec = run.history[failedIndex(run.history)];
  return isTimedOut(rec?.error) ? rec : undefined;
}

/** A failed run that ran out of time: the fixed rule decides alone. No model is asked, and output or a stored note changes nothing. */
export function settledByRule(run: RuledRun): boolean {
  return run.status === "failed" && /^step "/.test(run.reason ?? "") && (!!explainError(run.reason).timedOut || !!timedOutRecord(run));
}

const took = (ms: number): string => (ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);
/** A duration as a time-out error writes it ("40 s", "15 min"); 0 when the pattern is not there. */
const errorMs = (error: string, re: RegExp): number => {
  const m = re.exec(error);
  return m ? Number(m[1]) * (m[2] === "min" ? 60_000 : 1000) : 0;
};

/** How long a timed-out step worked, and what was left out of its time limit. */
export function timedOutWhy(rec: Pick<StepRecord, "error" | "durationMs" | "slotWaitMs" | "retried">): string {
  const error = rec.error ?? "";
  const wait = rec.slotWaitMs ?? errorMs(error, /waited (\d+) (s|min) for a test slot/);
  const pause = errorMs(error, /paused (\d+) (s|min) while the machine was overloaded/);
  const worked = (rec.durationMs ?? 0) - wait - pause;
  // After more tries inside the step the duration holds them all, but the error tells only of the last: no time is claimed.
  const known = !rec.retried && worked >= 500;
  let why = known ? `It worked for about ${took(worked)} and reached its time limit` : "It reached its time limit";
  const left = /^timed out \((.+), which did not count\)/.exec(error);
  const capped = /^timed out \((.+), (more than the \d+ (?:s|min) that can be left out)\)/.exec(error);
  if (left) why += `; it also ${left[1]}, which was left out`;
  else if (capped) why += `; it also ${capped[1]}, ${capped[2]}, so part of that ${pause ? "time" : "wait"} counted`;
  return why;
}

/** The start of the reason tools/load-check.mjs gives when tests twice failed by timeouts and passed alone. */
export const TOO_BUSY = "the machine was too busy";

function evidence(h: StepRecord[]): Failure | undefined {
  const idx = failedIndex(h);
  if (idx < 0) return undefined;
  const rec = h[idx]!;
  // A composite record that could not be traced to one child holds several outputs: that is doubt.
  if (rec.type === "flow" || rec.type === "parallel") return undefined;
  // Only the push step's own line: an agent or a test may quote it.
  if (rec.type === "shell" && rec.id.split("/").at(-1) === "push_feature" && /^PUSH_SCAN_STOP:/m.test(rec.output ?? "")) {
    return { cause: "code", scanStop: true };
  }
  // The run's autonomy level did not allow the step: a limit that was set, not a fault.
  if (/^autonomy \S+ does not allow /.test(rec.error ?? "")) return { cause: "limit" };
  // The test step's load check ended the run: the tests passed alone, so the code is not at fault.
  if (rec.envFailed && rec.error?.startsWith(`${TOO_BUSY}:`)) return factory("the machine was too busy for the tests", "resume the run when the machine is calmer");
  if (rec.denied?.length) {
    return { cause: "factory", what: `the agent was not allowed to run ${shortDenied(rec.denied[0]!)}`, fix: "allow it in the flow (the step's allowed tools or permission mode)" };
  }
  // A limit inside a parallel or sub-flow step is only on the child's record, not in the wrapper's reason.
  if (rec.unreachable) return factory("the AI service could not be reached", "check the network connection, then resume the run");
  if (rec.limited) return /^signed out —/.test(rec.error ?? "") ? factory("the agent is signed out of its AI account", "sign in again, then resume the run") : { cause: "limit" };
  if (/^claude result: error_max_budget_usd\b/.test(rec.error ?? "")) return { cause: "limit" };
  // A step that could not even start: wrong model or provider settings, a missing tool. The text is the Foundry's own.
  const setup = SETUP_ERRORS.find((s) => s.re.test(rec.error ?? ""));
  if (setup) return { cause: "factory", what: setup.what, fix: setup.fix };
  const lines = (rec.output ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  // Login and network errors count only in a command's own output, at the start of a line: an agent may quote them.
  if (rec.type === "shell") {
    const net = lines.map((l) => NET_LINES.find((n) => n.re.test(l))).find(Boolean);
    if (net) return { cause: "factory", what: net.what, fix: net.fix };
  }
  const marker = MARKERS.find((m) => m.line === lines.at(-1));
  if (marker) return { cause: "factory", what: marker.what, fix: marker.fix ?? RETRY_STEP };
  if (lines.some((l) => PUSH_GUARD.test(l))) return { cause: "factory", what: "a push to a protected branch was blocked", fix: PUSH_FIX };
  if (lines.some((l) => NOT_FEATURE.test(l))) return { cause: "factory", what: "a push to a branch that is not a feature branch was blocked", fix: PUSH_FIX };
  return undefined;
}

/** A hint for a code failure: a command was blocked in this step or the one before it. */
function hint(h: StepRecord[]): Failure | undefined {
  const idx = failedIndex(h);
  if (idx < 0) return undefined;
  const rec = h[idx]!;
  const composite = rec.type === "flow" || rec.type === "parallel";
  const denied = rec.denied?.[0] ?? (composite ? undefined : h[idx - 1]?.denied?.[0]);
  return denied ? { cause: "code", what: `a command was blocked: ${shortDenied(denied)}`, fix: "allow it in the flow if it was needed" } : undefined;
}

/** The step of the issue flows that stops a run whose tests fail before any change. */
export const BASELINE_STEP = "baseline_failed";

/** The run stopped because the tests failed before any change (the facts are known: no model guess, never the environment). */
export function isBaselineStop(history: StepRecord[] | undefined): boolean {
  if (!Array.isArray(history)) return false;
  const idx = failedIndex(history);
  return idx >= 0 && typeof history[idx]!.id === "string" && history[idx]!.id.split("/").at(-1) === BASELINE_STEP;
}

/**
 * The last `BASELINE: stopped …` line of the output of `baseline_failed` (printed by tools/baseline-tests, after the
 * tail of the test log, so only the last such line is the verdict). Undefined for another run or when there is none.
 */
export function baselineVerdict(history: StepRecord[] | undefined): string | undefined {
  if (!isBaselineStop(history)) return undefined;
  const output = history![failedIndex(history!)]!.output;
  if (typeof output !== "string") return undefined;
  let verdict: string | undefined;
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    if (line.length <= 500 && line.startsWith("BASELINE: stopped")) verdict = line;
  }
  return verdict;
}

/** The run was stopped on purpose because the base branch is already recorded as red (`tools/baseline-tests known-red`). */
export function isKnownRedStop(history: StepRecord[] | undefined): boolean {
  const v = baselineVerdict(history);
  return v !== undefined && /^BASELINE: stopped — .+ has failing tests at [0-9a-f]{7}$/.test(v);
}

/** A findings_confirm stop by the story's own blocking findings (tools/findings-list.mjs stopLine): the last non-empty line of the output. */
export function isStoryFindingsStop(output: string | undefined): boolean {
  if (typeof output !== "string") return false;
  const last = output.split("\n").map((l) => l.trim()).filter((l) => l !== "").at(-1);
  return last !== undefined && last.length <= 500 && last.startsWith("FINDINGS_STOP: story —");
}

/** The reason part of a verdict line: the text up to the first `:` after the dash, or the whole line. */
export function baselineReason(verdict: string): string {
  const dash = verdict.indexOf("—");
  const colon = verdict.indexOf(":", dash < 0 ? 0 : dash);
  return colon < 0 ? verdict : verdict.slice(0, colon);
}

export interface BaselineFacts { failing: string[]; unexpected: string[]; moreFailing: number; moreUnexpected: number }

/** The test lists in the output of `baseline_failed` (printed by tools/baseline-tests). */
export function baselineFacts(output: string): BaselineFacts {
  const facts: BaselineFacts = { failing: [], unexpected: [], moreFailing: 0, moreUnexpected: 0 };
  let section: "failing" | "unexpected" | undefined;
  for (const raw of output.split("\n")) {
    const line = raw.trimEnd();
    if (line === "failing before the change:") { section = "failing"; continue; }
    if (line === "not named in the issue:") { section = "unexpected"; continue; }
    if (!section) continue;
    const item = /^\s+- (.+)$/.exec(line);
    const more = /^\s+… and (\d+) more$/.exec(line);
    if (item) facts[section].push(item[1]!);
    else if (more) facts[section === "failing" ? "moreFailing" : "moreUnexpected"] += Number(more[1]);
    else section = undefined;
  }
  return facts;
}

const SHOWN_TESTS = 5;
const names = (list: string[], more: number): string => {
  const shown = list.slice(0, SHOWN_TESTS);
  const rest = list.length - shown.length + more;
  const head = shown.join(", ");
  return rest > 0 ? (shown.length ? `${head} and ${rest} more` : `${rest} tests`) : head;
};

function baselineWhy(output: string): string {
  const f = baselineFacts(output);
  if (f.unexpected.length || f.moreUnexpected) {
    return `The tests failed before any change, and these failing tests are not named in the issue as ones to fix: ${names(f.unexpected, f.moreUnexpected)}`;
  }
  if (f.failing.length || f.moreFailing) return `The tests failed before any change. Failing tests: ${names(f.failing, f.moreFailing)}`;
  return "The tests failed before any change; no JUnit XML report named the failing tests, the last lines of the log are under Details";
}

const factory = (what: string, fix: string): Failure => ({ cause: "factory", what, fix });
const oneLine = (s: string) => s.split("\n")[0]!.replace(/\s+/g, " ").trim().slice(0, 160);

/**
 * Why a run did not finish. Pure. Factory is chosen only on known messages and structural facts;
 * when in doubt the cause is code.
 */
export function classifyFailure(run: Pick<RunSummary, "status" | "reason" | "history" | "failureNote">): Failure {
  const f = rulesFailure(run);
  const note = run.failureNote;
  // A model's reading may turn a code failure into an environment one; it never changes the other causes, nor what a fixed rule says.
  if (run.status === "failed" && f.cause === "code" && !f.scanStop && note?.kind === "environment" && !isBaselineStop(run.history) && !matchesRule(run.reason) && !settledByRule(run)) {
    return { cause: "factory", what: note.why, fix: f.fix ?? "fix what the reason says, then retry" };
  }
  return f;
}

/**
 * Did the network, a tool or the machine fail, not the code? True when a fixed rule says the network was not reachable, or
 * when the model's reading of the failure is `environment` and no fixed rule decided. Pure.
 */
export function isEnvironmentFailure(run: Pick<RunSummary, "status" | "reason" | "history" | "failureNote">): boolean {
  if (run.status !== "failed") return false;
  const f = classifyFailure(run);
  if (f.cause !== "factory") return false;
  return f.what === NETWORK_WHAT || (run.failureNote?.kind === "environment" && f.what === run.failureNote.why);
}

// The wrappers the engine puts around the error of a step (see runner.ts and execute.ts), and the two errors of #1598.
const STEP_FAILED_RE = /^step "([\w./-]{1,200})" failed: /;
// A flow name may hold colons (any one-line text), so the name runs up to the first " failed: " after it.
const SUB_FLOW_FAILED_RE = /^sub-flow .{1,200}? failed: /;
// Five sub-flow levels (MAX_FLOW_DEPTH) make ten wrappers, and a parallel step adds one more per level: a bound that a
// reason which quotes itself (a record that names its own error) can never pass.
const WRAPPER_DEPTH = 24;
const CONTAINER_DOWN_AT_START_RE = /^(?:the run container could not be started: |the run container could not be replaced \()?(?:the run container service did not answer|Cannot reach the container service)\b/;

/**
 * Does `text` say that the container service did not answer? Only at its start, after the engine's own wrappers, so text a
 * step only quotes never counts. A parallel step counts when every branch it names failed for this (see its records).
 */
function containerDownText(text: string, history: readonly StepRecord[], prefix: string, depth: number): boolean {
  if (depth > WRAPPER_DEPTH) return false;
  if (CONTAINER_DOWN_AT_START_RE.test(text)) return true;
  const step = STEP_FAILED_RE.exec(text);
  if (step) return containerDownText(text.slice(step[0].length), history, step[1]!.slice(0, step[1]!.lastIndexOf("/") + 1), depth + 1);
  const flow = SUB_FLOW_FAILED_RE.exec(text);
  if (flow) return containerDownText(text.slice(flow[0].length), history, prefix, depth + 1);
  if (!text.startsWith("failed: ")) return false;
  const names = text.slice("failed: ".length).split(" — ", 1)[0]!.split(", ");
  return names.every((name) => {
    const rec = history.filter((r) => r.id === prefix + name).at(-1);
    return !!rec && !rec.ok && containerDownText(rec.error ?? "", history, `${prefix}${name}/`, depth + 1);
  });
}

/** Did this run fail because the run container service did not answer (#1600), in any step or before the first one? Pure. */
export function containerServiceFailed(run: Pick<RunSummary, "status" | "reason" | "history">): boolean {
  return run.status === "failed" && containerDownText(run.reason ?? "", Array.isArray(run.history) ? run.history : [], "", 0);
}

/**
 * The step a resume of such a run starts at: the one it was at, or the first step when it failed before any step ran.
 * `undefined`: there is none. Pure.
 */
export function dependencyResumePoint(run: Pick<RunSummary, "history" | "state" | "flowDef">): string | undefined {
  if (run.state?.next) return run.state.next;
  return run.history?.length ? undefined : run.flowDef?.steps.find((s) => !s.jump_only)?.id;
}

/**
 * Is this run resumed once by itself when the container service answers again (#1600)? Not when it was already, or when
 * it is parked or archived. Who tracks it and what kind of run it is, the caller decides. Pure.
 */
export function dependencyRetryDue(run: Pick<RunSummary, "status" | "reason" | "history" | "state" | "flowDef" | "dependencyRetriedAt" | "parkedAt" | "archivedAt">): boolean {
  return !run.dependencyRetriedAt && !run.parkedAt && !run.archivedAt && containerServiceFailed(run) && dependencyResumePoint(run) !== undefined;
}

/** The kinds of failed run that were no real try at a fix: they neither count for the circuit breaker nor reset it. */
export type NotAFix = "setup" | "baseline" | "network" | "limit";

/** The steps that only make ready: workspace and branch setup and the tests before any change. `plan` and later steps are work. */
export const SETUP_STEPS: readonly string[] = ["pull_ticket", "feature_branch", "daily_branch", "hotfix_branch", "fetch_main", "baseline_tests", "baseline_main"];

/**
 * Did this run fail without a real try at a fix? Fixed rules only: a model's note never decides, so untrusted output
 * can not make a real failure go uncounted. `undefined` for a real failure and for any run that did not fail. Pure.
 */
export function notAFixOf(run: Pick<RunSummary, "status" | "reason" | "history">): NotAFix | undefined {
  if (run.status !== "failed") return undefined;
  const history = Array.isArray(run.history) ? run.history : [];
  if (isBaselineStop(history)) return "baseline";
  if (containerServiceFailed(run)) return "setup";
  const rec = history[failedIndex(history)];
  if (rec?.unreachable) return "network";
  if (rec?.limited) return "limit";
  const f = classifyFailure({ status: run.status, reason: run.reason, history, failureNote: undefined });
  if (f.cause === "factory" && f.what === NETWORK_WHAT) return "network";
  const work = history.filter((r) => r.id !== OWNER_FIX_STEP);
  if (work.every((r) => typeof r.id === "string" && SETUP_STEPS.includes(r.id.split("/").at(-1) ?? ""))) return "setup";
  return undefined;
}

function rulesFailure(run: Pick<RunSummary, "status" | "reason" | "history">): Failure {
  const reason = (run.reason ?? "").trim();
  const history = Array.isArray(run.history) ? run.history : undefined;
  if ((run.status === "failed" || run.status === "stopped") && /^interrupted\b/.test(reason)) return factory("the run was interrupted", "resume the run");
  switch (run.status) {
    case "waiting": case "cancelled": return { cause: "decision" };
    case "stopped":
      if (/^signed out —/.test(reason)) return factory("the agent is signed out of its AI account", "sign in again; the run continues by itself");
      if (/daily budget/.test(reason)) return { cause: "limit" };
      if (/usage limit reached/.test(reason)) {
        return history?.at(-1)?.unreachable
          ? factory("the AI service could not be reached", "check the network connection; the run continues by itself")
          : { cause: "limit" };
      }
      return { cause: "decision" };
    case "failed": break;
    default: return { cause: "code" };
  }
  if (/^run budget of/.test(reason) || /failed: claude result: error_max_budget_usd\b/.test(reason)) return { cause: "limit" };
  if (/^step "[\w./-]+" failed: rejected\b/.test(reason)) return { cause: "decision" };
  // The step took too long: nothing in its output makes that a fault of the Foundry.
  if (settledByRule(run)) return { cause: "code" };
  if (/exceeded max_visits/.test(reason)) {
    // The loop ran out of tries: the cause is the record that failed last, not the step that was visited too often.
    if (history && history[failedIndex(history)]?.error === "rejected") return { cause: "decision" };
    return (history && hint(history)) || { cause: "code" };
  }
  if (isContainerServiceDown(reason)) return factory("the run container service is not running", "start it: run `scf containers install`, or `scf containers`");
  if (/^internal error:/.test(reason) || /^unknown step "/.test(reason)) return factory(oneLine(reason), "restart or update the Foundry");
  if (reason && !reason.startsWith('step "')) {
    const fix = /^bot\.gh_token_env/.test(reason) ? "set that environment variable or change bot.gh_token_env in the config"
      : /^GitHub App token/.test(reason) ? "check the GitHub App settings in the config"
      : /^workspace "/.test(reason) ? "check the repository of the run"
      : "check the Foundry's settings and log";
    return factory(oneLine(reason), fix);
  }
  if (!reason && history?.length === 0) return factory("the run failed before any step ran", "check the Foundry's settings and log");
  if (history && isBaselineStop(history)) return { cause: "code" };
  if (history) return evidence(history) ?? hint(history) ?? { cause: "code" };
  return { cause: "code" };
}

// ── the summary: what happened, why, what was tried, what you can do ──

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const upperFirst = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

/**
 * One safe line of plain text from text that may hold Markdown, HTML or a mention (output of
 * a step, an answer of a model): no formatting, no marker comment, no link, no mention. At most 240 characters.
 */
export function safeSentence(text: string, max = 240): string {
  return text
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/<\/?[a-zA-Z][^>]*>/g, "")
    .replace(/\[([^\]]*)(?:\](?:\([^)]*(\))?)?)?/g, (m, label: string, closed?: string) => (closed ? label : m))
    .replace(/(^|\s)#{1,6}\s+/g, "$1")
    .replace(/[`*]/g, "")
    .replace(/(^|[\s(])_+([^_\s](?:[^_]*[^_\s])?)_+(?=$|[\s).,;:!?])/g, "$1$2")
    .replace(/@(?=\w)/g, "@​")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max)
    .trim();
}

/** Replaces the folders of a run (and the repository) with "(folder)", the longest first. */
export function hideFolders(text: string, folders: (string | undefined)[]): string {
  const list = [...new Set(folders.filter((f): f is string => !!f && f.length > 1))].sort((a, b) => b.length - a.length);
  return list.reduce((t, f) => t.split(f).join("(folder)"), text);
}

/** What the factory already tried for the failing step. */
export interface Tried { attempts: number; fixes: number; blips: number; models: number; resumes: number }

export function triedOf(run: Pick<RunSummary, "history" | "resumes"> & Partial<Pick<RunSummary, "flowDef">>): Tried {
  const out: Tried = { attempts: 0, fixes: 0, blips: 0, models: 0, resumes: run.resumes ?? 0 };
  const h = Array.isArray(run.history) ? run.history : [];
  const idx = failedIndex(h);
  const rec = idx >= 0 ? h[idx] : undefined;
  if (!rec) return out;
  out.blips = rec.retried?.blips ?? 0;
  out.models = rec.retried?.models ?? 0;
  out.attempts = h.filter((r) => r.id === rec.id && !r.ok).length;
  if (!rec.parent) {
    const steps = run.flowDef?.steps ?? [];
    const failTo = steps.find((s) => s.id === rec.id)?.on_failure;
    const handler = failTo ? steps.find((s) => s.id === failTo) : undefined;
    // The failed step may be the fix handler itself: then the steps that jump to it count as its rounds.
    const isHandler = rec.type === "claude" && steps.some((s) => s.on_failure === rec.id);
    if (handler?.type === "claude") out.fixes = h.filter((r) => r.id === handler.id).length;
    else if (isHandler) out.fixes = h.filter((r) => r.id === rec.id).length;
  }
  return out;
}

/** "3 fix attempts; the run was resumed once", or that nothing else was tried. For a user the inner tries are one count. */
export function triedText(run: Pick<RunSummary, "history" | "resumes"> & Partial<Pick<RunSummary, "flowDef">>, forUser = false): string {
  const t = triedOf(run);
  const parts: string[] = [];
  if (t.fixes) parts.push(plural(t.fixes, "fix attempt"));
  else if (t.attempts > 1) parts.push(`${t.attempts} attempts`);
  if (forUser) {
    if (t.blips + t.models) parts.push(`${t.blips + t.models} more tries inside the step`);
  } else {
    if (t.blips) parts.push(`${t.blips} more ${t.blips === 1 ? "try" : "tries"} after the AI service was briefly unavailable`);
    if (t.models) parts.push(`${t.models} other ${t.models === 1 ? "model" : "models"}`);
  }
  if (t.resumes) parts.push(t.resumes === 1 ? "the run was resumed once" : `the run was resumed ${t.resumes} times`);
  return parts.length ? parts.join("; ") : "Nothing else — it failed at the first attempt";
}

export const KIND_TEXT: Record<FailureCause, string> = {
  code: "A problem in the code",
  factory: "A problem with the environment or the Foundry",
  limit: "A limit",
  decision: "A person's decision",
};

export interface FailureSummary {
  cause: FailureCause;
  /** The kind of problem, in words. */
  kind: string;
  /** What failed. */
  what: string;
  /** Why it failed. One plain sentence. */
  why: string;
  /** What the factory already tried. */
  tried: string;
  /** Four options, in this order: Retry, Retry with a hint, Change the plan, Close. Each starts with its name and " — ". */
  options: string[];
  /** The sentence in `why` was written by a model. */
  byModel?: boolean;
  /** The run stopped because the tests failed before any change: `why` names the tests and is used as it is. */
  baseline?: true;
  /** A step ran past its own time limit. `what` names it, without the description of the step. */
  timedOut?: { what: string };
  /** The push secret scan stopped the run: `why` is the fixed sentence and is used as it is. */
  scanStop?: true;
}

export interface SummaryOptions {
  watched?: boolean;
  failedLabel?: string;
  canResume?: boolean;
  forUser?: boolean;
}

type SummaryRun = Pick<RunSummary, "status" | "reason" | "history" | "flowDef" | "resumes" | "failureNote"> & Partial<Pick<RunSummary, "workdir" | "runDir" | "repo">>;

/** The note of the approver in "rejected by X: note" (the output of the approval step). */
function approverNote(h: StepRecord[]): string {
  const rec = [...h].reverse().find((r) => !r.ok && r.error === "rejected");
  return /^rejected by [^:\n]*: (.+)/.exec((rec?.output ?? "").trim())?.[1] ?? "";
}

/** The four options, for a watched issue or a run by hand. */
function optionsFor(o: SummaryOptions & { timedOut?: boolean }): string[] {
  const resume = o.canResume !== false;
  if (o.watched) {
    const label = o.failedLabel ?? "factory:failed";
    return [
      o.timedOut && resume
        ? `Retry — resume the run on its page; it continues at the step that timed out. Or remove the ${label} label to start over`
        : `Retry — remove the ${label} label${resume ? ", or resume the run on its page" : ""}`,
      `Retry with a hint — write your hint as a comment on the issue, then remove the ${label} label`,
      `Change the plan — change the text of the issue, then remove the ${label} label`,
      "Close — close the issue if the work is no longer wanted",
    ];
  }
  return [
    `Retry — ${resume ? "resume the run on its page" : "start a new run"}`,
    "Retry with a hint — start a new run and put your hint in its task",
    "Change the plan — change the task, then start a new run",
    "Close — nothing more to do, leave the run as it is",
  ];
}

/**
 * The summary of a failed run: what failed, why, what was tried and the four options. Pure; never throws.
 * The text is plain (no Markdown, no folders). For a user it holds no money, setup or raw reason.
 */
export function failureSummary(run: SummaryRun, o: SummaryOptions = {}): FailureSummary {
  const f = classifyFailure(run);
  const h = Array.isArray(run.history) ? run.history : [];
  const user = !!o.forUser;
  const e = explainError(run.reason, "run", user);
  const folders = [run.workdir, run.runDir, run.repo];
  const clean = (t: string) => safeSentence(hideFolders(t, folders));
  const sentence = (t: string) => {
    const s = clean(t);
    return /^[a-z]+[._][\w.]+\b/.test(s) ? s : upperFirst(s); // keeps names such as bot.gh_token_env
  };
  const timed = settledByRule(run);
  const slow = timed ? timedOutRecord(run) : undefined;
  const note = !user && run.status === "failed" && !timed ? run.failureNote : undefined;
  const ruled = matchesRule(run.reason);
  const stepId = /^step "(?:[\w-]+\/)*([\w-]+)"/.exec(run.reason ?? "")?.[1];
  // At max_visits the step that ran out of tries may be a handler that succeeded; name the step that failed last.
  const looped = /exceeded max_visits/.test(run.reason ?? "") && stepId;
  const failing = looped ? h[failedIndex(h)] : undefined;
  // A time-out names the step that timed out, which in a parallel step or sub-flow is not the one the reason starts with.
  const found = failing ?? slow;
  const named = found ? found.id.split("/").at(-1)! : stepId;
  const desc = named && !slow?.parent ? (run.flowDef?.steps ?? []).find((s) => s.id === named)?.description : undefined;
  let what = looped ? (failing ? `The step ${named} kept failing` : `The loop at step ${stepId} reached its attempt limit`) : slow ? `The step ${slow.id} took too long` : e.what;
  const plainWhat = what;
  if (desc && safeSentence(desc, 120)) what += ` (${safeSentence(desc, 120)})`;

  let why: string;
  let byModel = false;
  switch (f.cause) {
    case "factory":
      if (user) why = "The Foundry failed, not the code";
      else if (note?.kind === "environment" && f.what === note.why) { why = sentence(note.why); byModel = true; }
      else why = sentence(f.what ?? run.reason ?? e.why);
      break;
    case "limit":
      why = user ? "The administrator's limit was reached" : sentence(e.why);
      break;
    case "decision": {
      const n = user ? "" : clean(approverNote(h));
      why = /stopped at step/.test(run.reason ?? "") ? "The run stopped at a step that needs a person" : `A person rejected it${n ? `: ${n}` : ""}`;
      break;
    }
    default:
      if (f.scanStop) why = SCAN_STOP_WHY;
      else if (timed) why = sentence(slow ? timedOutWhy(slow) : e.why);
      else if (isBaselineStop(h)) why = sentence(baselineWhy(h[failedIndex(h)]!.output ?? ""));
      // Where a fixed rule matches, its sentence stays and the model's is only the detail.
      else if (note?.kind === "code") { why = ruled ? `${sentence(e.why)}: ${clean(note.why)}` : sentence(note.why); byModel = true; }
      else {
        why = sentence(e.why);
        const hint = user ? "" : [f.what, f.fix].filter(Boolean).join(", ");
        if (hint) why += ` (${clean(hint)})`;
      }
  }
  // A fix that changes the flow counts only for a new run: resuming keeps the used-up total.
  const options = optionsFor({ ...o, canResume: o.canResume !== false && !e.startOver, timedOut: timed });
  return { cause: f.cause, kind: timed ? "The step took too long" : KIND_TEXT[f.cause], what, why: why.replace(/(?<![.!?])[.!?]+$/, "") + ".", tried: triedText(run, user), options, ...(byModel ? { byModel } : {}), ...(timed ? { timedOut: { what: plainWhat } } : {}), ...(isBaselineStop(h) && !timed ? { baseline: true as const } : {}), ...(f.scanStop ? { scanStop: true as const } : {}) };
}
