/** Plain words for a raw failure reason. Pure; imports nothing from the project. The stored text is never changed. */
export type ErrorAbout = "run" | "watcher";

export interface Explained {
  /** What happened. One clause, no end punctuation. */
  what: string;
  /** Why. One clause, lower-case start unless a name. */
  why: string;
  /** What to do first. One verb phrase with a capital. */
  todo: string;
  /** The raw text, trimmed and otherwise unchanged. */
  detail: string;
  /** True when the fix is a change to the flow: it only counts for a new run, not for a resume. */
  startOver: boolean;
  /** Only for a user: a limit the administrator set stopped the run. */
  limit?: true;
  /** The step ran past its own time limit: the fixed rule explains it. */
  timedOut?: true;
}

/** The one notice when the Foundry has no working AI sign-in, and the steps that fix it. */
export const NO_AI_SIGN_IN = "The Foundry has no AI sign-in";
export const SIGN_IN_STEPS = 'run "claude setup-token", then "scf auth set-token"';
export const SIGN_IN_REASON = `signed out — ${NO_AI_SIGN_IN}. Run "claude setup-token", then "scf auth set-token". The run continues by itself after that.`;
/** Did a run stop because Claude has no sign-in? The wording of older versions counts too; a Codex stop never does. */
export const isSignInStop = (reason?: string): boolean => /^signed out — (?:The Foundry has no AI sign-in\b|the Claude Code login has expired)/.test(reason ?? "");

/** The stored reason of a run the Foundry itself stopped, for an update or a restart (RESTART_INTERRUPTED of engine/running.ts). */
const RESTART_STOP_RE = /^interrupted by a restart of the server\b/;
export const isRestartStop = (reason?: string): boolean => RESTART_STOP_RE.test(reason ?? "");
export const RESTART_STOP_WHAT = "The Foundry stopped the run for an update or a restart";

type Parts = { what: string; why: string; todo: string; startOver?: boolean; limit?: true };
type Ctx = { step?: string };
/** The reasons of a run that failed because the run container service did not answer (#1598), also when the client's call timed out or its connection was closed (#1610). */
const CONTAINER_SERVICE_DOWN_RE = /the run container service did not answer|Cannot reach the container service|The container service (?:did not answer in time|closed the connection)/;
export const isContainerServiceDown = (text: string | undefined): boolean => CONTAINER_SERVICE_DOWN_RE.test(text ?? "");

interface Row {
  re: RegExp;
  /** Only a person can fix it (sign-in, tokens, keys, limits, the container service): self-healing never looks into it. */
  personOnly?: true;
  only?: ErrorAbout;
  startOver?: true;
  timedOut?: true;
  /** What a user reads instead: no money, no setup. */
  user?: (m: RegExpExecArray, s: Ctx) => Parts;
  make: (m: RegExpExecArray, s: Ctx) => Parts;
}

const ASK = "Ask the administrator";
const RUN_PAGE_LOG = "Look at the steps and the log on the run page";
const WATCHER_TODO = "Look at Error details on the Watchers page";

const stepWhat = (s: Ctx) => (s.step ? `The step ${s.step} failed` : "The run failed");
const tooLong = (s: Ctx) => (s.step ? `The step ${s.step} took too long` : "The run took too long");
const OUTPUT ="Look at the output of the step and fix the cause";
const LOG = "Look at the log of the step on the run page";

/** A step error that says the time limit was reached: `timed out`, or `timed out (waited … for a test slot, …)`. */
export const isTimedOut = (e?: string): boolean => /^timed out\b/.test(e ?? "");
/** The Claude CLI ended without printing a result event (the message of steps/claude.ts). */
export const isNoResult = (e?: string): boolean => /^claude exited with code \S+ and no result\b/.test(e ?? "");
/** An agent step crashed: no result, a Codex or Copilot exit with a code, or `error_during_execution`. Not a limit or a time-out. */
export const isAgentCrash = (e?: string): boolean =>
  isNoResult(e) || /^(?:codex|copilot) exited with code \S+/.test(e ?? "") || /^claude result: error_during_execution\b/.test(e ?? "");
/** An agent ended without a result: no result event, or out of time. Other failures are something else. */
export const endedWithoutResult = (e?: string): boolean => isNoResult(e) || isTimedOut(e);

export const NOT_EXPLAINED ="the error is not one the Foundry can explain";
const NO_REASON = "no reason was saved";

/** A short GitHub failure: HTTP 499 or 5xx, a timeout, a dropped connection. Never a refusal (401, 403, 404, 422) or a rate limit. */
export const GITHUB_TEMPORARY_RE = /^(?![\s\S]*(?:HTTP 40[134]\b|HTTP 422\b|API rate limit|secondary rate limit))[\s\S]*?(?:HTTP 499\b|HTTP 5\d\d\b|timeout|ECONNRESET|connection reset by peer|ETIMEDOUT|EAI_AGAIN|stream error|unexpected EOF)/i;
export const isTemporaryGitHubError = (text: string | undefined): boolean => GITHUB_TEMPORARY_RE.test(text ?? "");
/** The explanation of every watcher error that says GitHub could not be reached. */
export const CANT_REACH_GITHUB = "The watcher can't reach GitHub";
/** Does this watcher error read as "can't reach GitHub"? */
export const isCantReachGitHub = (text: string | undefined): boolean => explainError(text, "watcher").what === CANT_REACH_GITHUB;

const ROWS: Row[] = [
  { re: RESTART_STOP_RE, only: "run", make: () => ({ what: RESTART_STOP_WHAT, why: "it goes on after the restart", todo: "Nothing — it goes on by itself after the restart" }) },
  { re: /^exit code \S+/, make: (_m, s) => ({ what: stepWhat(s), why: "its command ended with an error", todo: OUTPUT }) },
  { re: /^timed out \(waited (\d+ (?:s|min)) for a test slot, which did not count\)/, timedOut: true, make: (m, s) => ({ what: tooLong(s), why: `it ran longer than its time limit; it waited ${m[1]} for a test slot, which did not count`, todo: "Look at the output of the step to see what took so long" }) },
  { re: /^timed out \(waited (\d+ (?:s|min)) for a test slot, more than the (\d+ (?:s|min)) that can be left out\)/, timedOut: true, make: (m, s) => ({ what: tooLong(s), why: `it ran longer than its time limit; it waited ${m[1]} for a test slot, capped at ${m[2]}`, todo: "Look at the output of the step to see what took so long" }) },
  { re: /^timed out\b/, timedOut: true, make: (_m, s) => ({ what: tooLong(s), why: "it ran longer than its time limit", todo: "Look at the output of the step to see what took so long" }) },
  { personOnly: true, re: /(?:^signed out — (?:The Foundry has no AI sign-in|the Claude Code login has expired))|Failed to refresh OAuth token|can['’]t save to the Keychain|OAuth token has expired/i, only: "run", user: (_m, s) => ({ what: stepWhat(s), why: "the Foundry has no AI sign-in", todo: ASK }), make: (_m, s) => ({ what: stepWhat(s), why: "the Foundry has no AI sign-in", todo: 'Run "claude setup-token", then "scf auth set-token"' }) },
  { re: /^claude exited with code/, make: (_m, s) => ({ what: stepWhat(s), why: "the agent stopped without a result", todo: LOG }) },
  { personOnly: true, re: /^codex CLI not found/, user: (_m, s) => ({ what: stepWhat(s), why: "an AI tool of the Foundry is not set up", todo: ASK }), make: (_m, s) => ({ what: stepWhat(s), why: "Codex is not installed on this computer", todo: "Install Codex on the computer that runs the Foundry" }) },
  { personOnly: true, re: /^the Codex model (?:Codex's own default|\S{1,200}) is not available/, user: (_m, s) => ({ what: stepWhat(s), why: "the Codex model is not available to the OpenAI account", todo: ASK }), make: (_m, s) => ({ what: stepWhat(s), why: "the Codex model is not available to the OpenAI account", todo: "Set another model for the Codex step: on the step, in the role setting or in a routing rule" }) },
  { personOnly: true, re: /codex login/i, only: "run", user: (_m, s) => ({ what: stepWhat(s), why: "the Foundry is signed out of an AI account", todo: ASK }), make: (_m, s) => ({ what: stepWhat(s), why: "Codex is not logged in", todo: "Log in to Codex on the computer that runs the Foundry" }) },
  { re: /^codex exited with code/, make: (_m, s) => ({ what: stepWhat(s), why: "the agent stopped with an error", todo: LOG }) },
  { re: /^claude result: error_max_turns\b/, make: (_m, s) => ({ what: stepWhat(s), why: "the agent used all its turns", todo: LOG }) },
  { personOnly: true, re: /^claude result: error_max_budget_usd\b/, startOver: true, user: (_m, s) => ({ what: stepWhat(s), why: "the administrator's limit was reached", todo: ASK, startOver: true, limit: true }), make: (_m, s) => ({ what: stepWhat(s), why: "the agent used up the budget of the step", todo: "Give the step a larger budget in the flow" }) },
  { re: /^claude result: error_during_execution\b/, make: (_m, s) => ({ what: stepWhat(s), why: "the agent hit an error while it worked", todo: LOG }) },
  { re: /^claude result: /, make: (_m, s) => ({ what: stepWhat(s), why: "the agent ended with an error", todo: LOG }) },
  { re: /^exceeded max_visits \((\d+)\)/, make: (_m, s) => ({ what: stepWhat(s), why: "it used all its attempts", todo: "Look at why the step keeps failing in its log on the run page" }) },
  { personOnly: true, re: /^autonomy (\S+) does not allow ([^;]+)/, user: (_m, s) => ({ what: stepWhat(s), why: "the administrator's limit was reached", todo: ASK, startOver: true, limit: true }), make: (m, s) => ({ what: stepWhat(s), why: `its autonomy level ${m[1]} does not allow ${m[2]}`, todo: "Raise the level of the repository or flow, then resume the run" }) },
  { personOnly: true, re: /^run budget of /, startOver: true, user: () => ({ what: "The run stopped", why: "the administrator's limit was reached", todo: ASK, startOver: true, limit: true }), make: () => ({ what: "The run reached its budget", why: "it used the amount the flow allows for one run", todo: "Allow a larger budget for one run in the flow" }) },
  { re: /^rejected\b/, make: (_m, s) => ({ what: stepWhat(s), why: "a person rejected it", todo: "Read the note of the person and change the work as asked" }) },
  { re: /^invalid interval\b/, only: "watcher", make: () => ({ what: "The watcher cannot start", why: "its check interval is not a valid time", todo: "Change the check interval of the watcher to a time like 5m" }) },
  { re: /^interval must be\b/, only: "watcher", make: () => ({ what: "The watcher cannot start", why: "its check interval is outside what is allowed", todo: "Change the check interval of the watcher to a time like 5m" }) },
  { re: /the check took longer than/, only: "watcher", make: () => ({ what: "The watcher did not finish its check", why: "it took too long and was given up", todo: "Press Check now on the Watchers page to try again" }) },
  { re: GITHUB_TEMPORARY_RE, only: "watcher", make: () => ({ what: CANT_REACH_GITHUB, why: "GitHub did not answer or did not let it in", todo: "Nothing — the watcher tries again by itself" }) },
  { re: /(?:^cannot access )|could not resolve host|error connecting|dial tcp|timeout|ENOTFOUND|ECONNREFUSED|HTTP 5\d\d/i, only: "watcher", make: () => ({ what: CANT_REACH_GITHUB, why: "GitHub did not answer or did not let it in", todo: "Check the network and `gh auth status`" }) },
  { re: /API rate limit (?:already )?exceeded|secondary rate limit/i, only: "watcher", make: () => ({ what: "GitHub's request limit is used up", why: "the Foundry asked GitHub too much in the last hour", todo: "Nothing — GitHub lifts the limit within the hour, and the watcher continues by itself" }) },
  { re: /Command failed: gh\b/, only: "watcher", make: () => ({ what: "The watcher cannot reach the repository", why: "a call to GitHub failed", todo: "Check that gh is logged in and the repository is there" }) },
  { personOnly: true, re: /^set a token for this repository under My repositories$/, make: (_m, s) => ({ what: stepWhat(s), why: "the repository has no token for runs; set one under My repositories", todo: "Set a token for the repository under My repositories" }) },
  { personOnly: true, re: /^(?:the (?:stored )?token of this repository (?:is missing|cannot be read)|GitHub refused the token of this repository)\b/, make: (m, s) => ({ what: stepWhat(s), why: "the repository's token is missing or refused; set it again under My repositories", todo: `Set the token of the repository again under My repositories${/cannot be read/.test(m[0]) ? ", or ask the administrator" : ""}` }) },
  { personOnly: true, re: /^(?:the release sign-in|GitHub refused the release sign-in)\b/, make: (_m, s) => ({ what: stepWhat(s), why: "the release pull request sign-in (release_pr_sign_in) is missing or refused", todo: "Store the GitHub token as the owner of the run and set release_pr_sign_in to its name (see the user guide)" }) },
  { personOnly: true, re: /^a deploy key gives git access only/, make: (_m, s) => ({ what: stepWhat(s), why: "the repository signs in with a deploy key, which cannot use issues or pull requests", todo: "Choose a token or the GitHub App for the repository under My repositories" }) },
  { personOnly: true, re: /^(?:the (?:stored )?deploy key of this repository (?:is missing|cannot be read)|GitHub refused the (?:deploy key of this repository|app's token for this repository))\b/, make: (m, s) => ({ what: stepWhat(s), why: "the repository's sign-in is missing or refused; reconnect it under My repositories", todo: `Reconnect the repository under My repositories${/cannot be read/.test(m[0]) ? ", or ask the administrator" : ""}` }) },
  { personOnly: true, re: /^the GitHub App (?:is not set up on this server|is not installed on this repository|of this server is not working)/, make: (m, s) => ({ what: stepWhat(s), why: "the GitHub App cannot sign in to this repository", todo: /not installed/.test(m[0]) ? "Install the GitHub App on the repository, then press Test connection" : "Ask the administrator to check the GitHub App settings" }) },
  { personOnly: true, re: /^(?:GitHub could not be reached for the app's token|GitHub's request limit is used up, so no app token|the app's token (?:could not be made|ran out during the step)|the deploy key could not be made ready)/, make: (m, s) => ({ what: stepWhat(s), why: "the repository's sign-in was not available for the step", todo: /request limit/.test(m[0]) ? "Wait a while, then resume the run" : "Resume the run to try the step again" }) },
  { personOnly: true, re: /^the account that owns this run could not be found/, make: (_m, s) => ({ what: stepWhat(s), why: "the account that owns the run is gone, so its commits have no name", todo: "Ask the administrator to set the bot name and e-mail in Settings, then resume the run" }) },
  { personOnly: true, re: /^the sign-in folder of this run could not be removed/, make: (_m, s) => ({ what: stepWhat(s), why: "a folder with the repository's sign-in was left in the run folder", todo: "Ask the administrator to delete the sign-in folder in the run folder, then resume the run" }) },
  { personOnly: true, re: CONTAINER_SERVICE_DOWN_RE, only: "run", user: (_m, s) => ({ what: stepWhat(s), why: "the run container service is not running", todo: ASK }), make: (_m, s) => ({ what: stepWhat(s), why: "the run container service is not running", todo: "Start it: run `scf containers install`, or `scf containers`" }) },
  { re: /^internal error\b/, make: () => ({ what: "The run failed", why: "the Foundry hit an error of its own", todo: RUN_PAGE_LOG }) },
];

/**
 * The one line of an error that is stored for a watcher. A failed command also keeps the first
 * line gh printed ("first — second"); any other error keeps its first line. At most 300 characters.
 */
export function errorLine(raw: string | undefined): string {
  const lines = (raw ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  const first = lines[0] ?? "";
  if (!(/Command failed: /.test(first) && lines[1])) return first.slice(0, 300);
  // A long command is cut, never the diagnostic after it: "HTTP 499" decides how the error is explained.
  const diag = lines[1].slice(0, 150);
  const head = first.length + 3 + diag.length > 300 ? `${first.slice(0, Math.max(0, 300 - 3 - diag.length - 1))}…` : first;
  return `${head} — ${diag}`.slice(0, 300);
}

/** A user cannot read the output of a step and has no "Details" row on the run page. */
const forUserTodo = (todo: string) => (/output of the step/.test(todo) ? "Look at the log on the run page" : todo === DETAILS ? ASK : todo);
const DETAILS = "Look at Details on the run page";

/**
 * Pure. Never throws; `undefined` and "" give the "no reason" text. For a user (`forUser`) the words hold no money
 * and no setup: a limit is "the administrator's limit", and what a user cannot fix says to ask the administrator.
 */
export function explainError(raw: string | undefined, about: ErrorAbout = "run", forUser = false): Explained {
  const detail = (raw ?? "").trim();
  const fin = (p: Parts): Explained => {
    const { limit, ...rest } = p;
    return { ...rest, ...(forUser ? { todo: forUserTodo(p.todo) } : {}), detail, startOver: p.startOver ?? false, ...(forUser && limit ? { limit } : {}) };
  };
  const general = (s: Ctx): Parts =>
    about === "watcher"
      ? { what: "The watcher has an error", why: "the error is not one the Foundry can explain", todo: WATCHER_TODO }
      : { what: stepWhat(s), why: NOT_EXPLAINED, todo: DETAILS };
  if (!detail) {
    return fin(about === "watcher"
      ? { what: "The watcher has an error", why: "no reason was saved", todo: WATCHER_TODO }
      : { what: "The run failed", why: NO_REASON, todo: RUN_PAGE_LOG });
  }

  const { text, ctx } = unwrap(detail);
  if (!text) return fin({ what: stepWhat(ctx), why: NO_REASON, todo: RUN_PAGE_LOG });
  const hit = findRow(text, about);
  if (hit) {
    const { row, m } = hit;
    return { ...fin({ startOver: row.startOver ?? false, ...(forUser && row.user ? row.user(m, ctx) : row.make(m, ctx)) }), ...(row.timedOut ? { timedOut: true as const } : {}) };
  }
  return fin(general(ctx));
}

/** Unwrap `step "x" failed: ` and `sub-flow x failed: `, keeping the innermost step id. */
function unwrap(detail: string): { text: string; ctx: Ctx } {
  let text = detail;
  const ctx: Ctx = {};
  for (let i = 0; i < 20; i++) {
    const a = /^step "([\w./-]+)" failed(?::\s*|$)/.exec(text);
    if (a) { ctx.step = a[1]; text = text.slice(a[0].length); continue; }
    const b = /^sub-flow [\s\S]*? (?:failed|stopped)(?::\s*|$)/.exec(text);
    if (b) { text = text.slice(b[0].length); continue; }
    break;
  }
  const maxVisits = /^step "([\w./-]+)" (exceeded max_visits \(\d+\))/.exec(text);
  if (maxVisits) { ctx.step = maxVisits[1]; text = maxVisits[2]!; }
  return { text, ctx };
}

/** The first row of ROWS that matches the text, with its index. */
function findRow(text: string, about: ErrorAbout): { row: Row; m: RegExpExecArray; index: number } | undefined {
  for (const [index, row] of ROWS.entries()) {
    if (row.only && row.only !== about) continue;
    const m = row.re.exec(text);
    if (m) return { row, m, index };
  }
  return undefined;
}

export interface RuleMatch { index: number; personOnly: boolean; what: string; why: string; todo: string }

/** The row of ROWS that explains `raw`, or undefined when none does (no reason, or not explained). Pure. */
export function explainRule(raw: string | undefined, about: ErrorAbout = "run"): RuleMatch | undefined {
  const detail = (raw ?? "").trim();
  if (!detail) return undefined;
  const { text, ctx } = unwrap(detail);
  const hit = text ? findRow(text, about) : undefined;
  if (!hit) return undefined;
  const { what, why, todo } = hit.row.make(hit.m, ctx);
  return { index: hit.index, personOnly: hit.row.personOnly === true, what, why, todo };
}

/** Does a fixed rule explain this run reason? Then its sentence and kind stand; a model may only add detail. */
export function matchesRule(raw: string | undefined): boolean {
  const { why } = explainError(raw);
  return why !== NOT_EXPLAINED && why !== NO_REASON;
}

/** Text that says GitHub's request limit was hit. */
export const GITHUB_LIMIT_RE = /API rate limit (?:already )?exceeded|secondary rate limit/i;

/** One line without what changes between two occurrences: run ids, folders, tokens, times, long numbers. */
export function cleanLine(line: string): string {
  return line
    .replace(/\b\d{8}-\d{6}-[0-9a-f]{4}\b/g, "<run>")
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{8,}/g, "<token>")
    .replace(/\b[0-9a-f]{32,}\b/gi, "<token>")
    .replace(/\d{4}-\d{2}-\d{2}[T ][\d:.]+(?:Z|\s?[+-]\d{2}:?\d{2})?/g, "<time>")
    .replace(/\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}\/\d{1,2}\/\d{2,4}\b|\b\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d{4}\b/g, "<date>")
    .replace(/\b\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s?[ap]m)?/gi, "<time>")
    .replace(/(?:[A-Za-z]:)?(?:\/[\w.@+~-]+){2,}\/?/g, "<path>")
    .replace(/\b\d{5,}\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim();
}

/** A short kind for an error text: the same error gives the same kind. */
export function errorKind(raw: string | undefined): string {
  return cleanLine(errorLine(raw)).slice(0, 80);
}

/** A line of a step's output that probably says what went wrong ("AssertionError: …", "npm ERR! …", "cannot …"). */
const ERROR_HINT = /error|ERR!|\b(?:fail|failed|failing|failure|fatal|exception|panic|cannot|could not|unable to|denied|refused|not found|no such file|timed out|assert|assertion)\b/i;
export const looksLikeError = (line: string): boolean => ERROR_HINT.test(line);
/** Only the end of an output is read, and only the start of each line is matched (the cost stays small on huge logs). */
const OUTPUT_TAIL_LINES = 200;
const OUTPUT_LINE_CHARS = 500;

/**
 * The lines of a step's output that say what went wrong, for the evidence of a finding: the last `max` distinct lines that
 * look like an error, in output order; when none do, the last 2 non-empty lines. Each goes through `cleanLine` and is cut
 * to 160 characters. Pure; never throws.
 */
export function outputErrorLines(output: string | undefined, max = 4): string[] {
  if (typeof output !== "string" || !output) return [];
  const lines = output.split("\n").slice(-OUTPUT_TAIL_LINES).map((l) => l.slice(0, OUTPUT_LINE_CHARS).trim()).filter(Boolean);
  const hits = lines.filter((l) => ERROR_HINT.test(l));
  // Clean and drop repeats first, so that a repeated line does not use up the places of the distinct causes.
  // A repeated line counts at its last place: the end of an output is what says why it failed.
  const cleaned = (hits.length ? hits : lines.slice(-2)).map((l) => cleanLine(l).slice(0, 160)).filter(Boolean);
  const out = cleaned.filter((l, i) => cleaned.lastIndexOf(l) === i);
  const n = Math.max(0, Math.trunc(max));
  return n ? out.slice(-n) : [];
}
