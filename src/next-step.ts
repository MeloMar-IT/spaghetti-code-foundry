import { isLocalRepoName } from "./auth/local-name.js";
import { validGithubName } from "./auth/repo-url.js";
import type { WatcherConfig } from "./config.js";
import { explainError, isRestartStop, isSignInStop, matchesRule, NO_AI_SIGN_IN, RESTART_STOP_WHAT, SIGN_IN_STEPS } from "./errors.js";
import { isIssueLimitStop, isPausedForUpdate, isProjectBudgetStop, isStoppedCancel, isTimeLimitStop, isUserBudgetStop, TEST_SLOT_WAIT_STEP, type RunSummary } from "./engine/state.js";
import { classifyFailure, failureSummary, isEnvironmentFailure, type FailureCause, type FailureSummary } from "./failure.js";
import { refusedStop } from "./queue/blocked-stop.js";
import { parseWaitsFor } from "./queue/waits-for.js";
import { CAUSE_REASON, isSonarCause, type SonarCause } from "./sonar-unscanned.js";
import { statusHelp, statusName } from "./words.js";

/** Why something waits (or what it does now). One kind per waiting reason. */
export type NextKind =
  | "questions" | "planner_questions" | "approve_plan" | "approve_split" | "approval"
  | "dependency" | "one_at_a_time" | "area_lock" | "usage_limit" | "daily_budget" | "release"
  | "failed" | "restart" | "watcher_error" | "monitor_stopped" | "monitor_needs_you" | "monitor_silent" | "watcher_stale" | "closed_elsewhere"
  | "running" | "queued" | "checking" | "starting" | "interrupted" | "cancelled" | "stopped" | "done"
  | "red_base" | "superseded" | "bug_first" | "budget_first" | "issue_closed" | "user_limit" | "project_limit" | "parked" | "epic" | "owner_action" | "chore_late" | "sign_in" | "capped" | "held_unknown" | "home_changed" | "import_paused" | "decision" | "install_retired" | "other_install" | "campaign" | "sonar_unscanned";

/** Which limit holds a queued job; `sign_in`: the Foundry has no AI sign-in. */
export type QueueLimit = "concurrent" | "per_day" | "budget" | "project" | "workspace" | "workspace_budget" | "install_budget" | "sign_in" | "disk" | "containers" | "docker";

/** A run waits for a lock: the run that holds it, the areas (`@develop` is the merge turn), and for develop the holder's issue and lock time. */
export interface AreaWait { runId: string; areas: string; issue?: number; since?: string }

/** The steps that take the `@develop` lock: a run waiting in one of them waits for develop. */
export const DEVELOP_LOCK_STEPS: readonly string[] = ["merge_develop", "wait_develop", "merge_back", "wait_back", "merge_approval_turn", "backmerge_approval_turn"];

/** Why a daily schedule run that is late has not started. */
export type ChoreWait = "restart" | "no_runs" | "other_chore" | "other_run" | "owner_budget" | "budget" | "in_queue" | "watcher_error" | "no_check" | "not_queued";

export type NextWho = "You" | "Foundry" | "Another story" | "A time limit" | "Something is wrong";

/** `decision` (#922): what was refused, by what, and the one change that allows it. */
export interface RefusalFacts { hash: string; what: string; by: string; change: string; command?: string; where: { label: string; url: string } }

export interface NextStep {
  /** `decision`: which refusal it waits for. */
  refusal?: string;
  kind: NextKind;
  /** Short plain status name, e.g. "waiting for you — questions". */
  status: string;
  /** Two sentences: what it means, and what happens next or what to do. */
  help: string;
  who: NextWho;
  /** One plain sentence: why it waits. */
  why: string;
  /** One verb phrase: what to do. */
  action: string;
  /** The place to do it. */
  where: { label: string; url: string };
  /** When it continues by itself, if known. */
  until?: string;
  repo: string;
  /** The owning user; empty until users exist. */
  user: string;
  issue?: number;
  title: string;
  runId?: string;
  /** The whole record as one sentence (notifications, comments). */
  text: string;
  /** The run this record waits for (one run at a time, code area). */
  afterRun?: string;
  /** Progress and estimate of a run that is not finished. */
  timing?: RunTiming;
  /** Dependency: what it waits for. */
  blockers?: BlockerInfo[];
  /** Why a failed or interrupted run did not finish. */
  cause?: FailureCause;
  /** A failed run explained: what, why, what was tried and the four options. */
  failure?: FailureSummary;
  /** `monitor_needs_you`: the finding's evidence as plain lines, and its bug stories. `home_changed`: the changes. Never in `text`. */
  evidence?: string[];
  stories?: { issue: number; url?: string; tried?: string }[];
  /** `monitor_needs_you`: the exact change a bug story would make, and the one action the item offers. Never in `text`. */
  change?: string;
  monitor?: MonitorAct;
  /** `failed`: the question self-healing asks the owner. `block` holds model text: shown literally, never in `text`. */
  asked?: { lead: string; block: string };
  /** `failed`: self-healing looks into the failure, or repaired it (`who` is "Foundry"): not in "Needs your check" until it gives the run back. */
  healing?: true;
  /** The last check of the issue on GitHub failed and nothing is stored. */
  issueUnchecked?: true;
  /** `stopped`: the step a refused command blocks; the card offers to retry from it. */
  refusedStep?: string;
  /** The flow of the run is gone: it cannot be resumed. */
  retired?: true;
  /** `failed`: the issue is closed, but the run closed it itself earlier (the failure is still real). */
  issueClosed?: true;
  /** `failed`: the split step created new issues ("all": every part exists; "some": at least one). Resuming would create them twice. */
  splitMade?: "all" | "some";
  /** `failed`: the person put it aside with "Not now" (set by GET /api/runs only). */
  notNow?: true;
  /** An enabled watcher follows this run (it is answered on the issue). Set by the server's run records only. */
  watched?: true;
  /** `cancelled`: the run was cancelled while it was stopped, so nothing continues it. */
  ended?: true;
  /** `approval`: the daily release of a local project waits for "Make this version final" (the run's own approval, not a comment). */
  final?: true;
  /** `usage_limit`: it waits for the AI sign-in. Your turn shows all of these as one item. */
  signIn?: true;
}

/** The one action of a monitor item, on a finding (named by its hash). `noTarget`: no repository is set, so it cannot be approved. */
export interface MonitorAct {
  finding: string;
  act: "approve" | "try_again" | "gap" | "person";
  noTarget?: true;
}

/** The approval step of the daily release of a local project, and the title its record gets. */
export const FINAL_STEP = "make_final";
export const FINAL_TITLE = "Make this version final";
/** The step of release-daily that moves main (a run that has it done released something; the same name as FINAL_MERGE_STEP in engine/guards.ts). */
const FINAL_MERGE_STEP = "final_merge";

/** How far a run is and how long it may take. Estimates come from earlier runs; see estimate.ts. */
export interface RunTiming {
  /** The step's number in the flow, and the number of steps. */
  step: number;
  of: number;
  stepId: string;
  /** "Step 2 of 3". */
  progress: string;
  /** Quartiles of the run total (ms) from earlier runs: [usual low, usual high]. */
  usualTotalMs?: [number, number];
  /** The current step takes much longer than usual. A hint, not an error. */
  slow?: boolean;
  note?: string;
  /** Estimated time left (ms). */
  leftMs?: number;
  /** The estimate as one labelled sentence. */
  estimate?: string;
}

export interface BlockerInfo {
  issue: number;
  /** The blocker is in another repository ("owner/name"); it has no record here. */
  repo?: string;
  /** It was closed as not planned (and is not a split original): the story waits for the owner. */
  notPlanned?: true;
  /** (`repo`) Its repository has no sign-in of its own in the Foundry: the story waits for the owner. */
  noSignIn?: true;
  /** (`repo`) The issue on GitHub; set by nextStep, only for a valid repository name. */
  url?: string;
  /** The blocker's own record, when there is one. */
  next?: NextStep;
}

/** The GitHub page of a blocker in another repository; undefined unless `repo` is a valid GitHub name and `issue` a positive number. */
export function blockerUrl(b: Pick<BlockerInfo, "issue" | "repo">): string | undefined {
  if (!b.repo || !validGithubName(b.repo) || !Number.isSafeInteger(b.issue) || b.issue < 1) return undefined;
  return `https://github.com/${b.repo}/issues/${b.issue}`;
}

/** A blocker of another repository with its url (built here, never copied); one of this repository as it is. */
function withBlockerUrl(b: BlockerInfo): BlockerInfo {
  if (!b.repo) return b;
  const { url: _old, ...rest } = b;
  const url = blockerUrl(b);
  return url ? { ...rest, url } : rest;
}

/** "#3", or "acme/lib#3" for an issue of another repository. */
const refOf = (b: BlockerInfo): string => (b.repo ? `${b.repo}#${b.issue}` : `#${b.issue}`);

/** What the caller knows about a record. Every field is optional. */
export interface NextData {
  /** `decision`: the refusal behind it. */
  refusal?: RefusalFacts;
  /** `campaign` (#1763): the campaign that waits; `cap`: it reached its spending cap (else its dry run ended). */
  campaign?: { id: string; cap?: boolean };
  /** The issue is watched (labels, resume and retry work from GitHub). */
  watched?: boolean;
  failedLabel?: string;
  /** Link to the issue or pull request (default: none). */
  issueUrl?: string;
  questions?: number;
  /** `owner_action`: what the owner must do (the question, as one safe line), and the files the Foundry waits for. */
  ownerAction?: string;
  ownerFiles?: { paths: string[]; where: string };
  /** `owner_action`: someone answered by taking the recommendation, which cannot do it; the question stays open. */
  ownerIdle?: boolean;
  /** `questions` / `planner_questions`: the watcher answers them itself with the recommendations (auto_defaults), so nobody has to. */
  autoDefaults?: boolean;
  /** `planner_questions`: the answer is typed on the run page of the user display (no watcher follows the run, its flow reads the task). */
  answerHere?: boolean;
  /** Text of the approval request or the failure reason. */
  message?: string;
  /** `approval`: this is "Make this version final" of a local project. */
  final?: boolean;
  reason?: string;
  blockers?: BlockerInfo[];
  /** `red_base`: the base branch has failing tests. `line` names them (already redacted); `problem` is a fixed sentence when a person must act. */
  /** `budget_first`: the error budget is spent. `line` is the notice (already redacted). */
  budgetFirst?: { line: string };
  redBase?: { branch: string; line: string; fix?: { issue: number; url?: string }; problem?: string };
  /** `checking` for the base check: the tests of the base branch run once before stories start. */
  baseCheck?: { branch: string };
  blockingRun?: string;
  /** `chore_late`: the time of the slot, the name of the run ("release" or "schedule run") and why it waits. */
  choreAt?: string;
  choreName?: "release" | "schedule run";
  choreWait?: ChoreWait;
  /** `restart`: a queued job waits because the server drains before a restart. */
  drain?: boolean;
  /** `cancelled` / `restart`: a waiting restart paused the run before its next step; it goes on by itself. */
  paused?: boolean;
  /** `user_limit`: which per-user limit holds the job. */
  userLimit?: QueueLimit;
  /** `sign_in`: how many runs wait for the sign-in. */
  waitingRuns?: number;
  /** `user_limit` budget: the amount, for an administrator only. */
  budgetUsd?: number;
  /** The pull request the release waits for. */
  pr?: { number: number; url?: string };
  maxPerTick?: number;
  /** Area lock: the run that holds the areas. */
  areaWait?: AreaWait;
  /** `queued`: the run stepped aside because no test slot came free for its chain tests (#2133). */
  testSlot?: boolean;
  /** Label of the schedule watcher's release, e.g. "17:00". */
  releaseAt?: string;
  /** When a usage limit is tried again. */
  finishedAt?: string;
  now?: Date;
  timeZone?: string;
  /** Text for `restart`. */
  restartWhy?: "new_version" | "data_folder" | "settings" | "health";
  /** The run was replaced by a newer run on the same work. */
  superseded?: boolean;
  /** The issue is known closed on GitHub (the store of the watcher). */
  issueClosed?: boolean;
  /** The run the record is about (when `base` has none). */
  runId?: string;
  /** `closed_elsewhere`: the run waits for approval (it is not working). */
  runWaits?: boolean;
  /** `failed`: false when the run has no step to resume at, so it must start over. */
  canResume?: boolean;
  /** The flow of the run is retired: it cannot be resumed, only started again. */
  retired?: boolean;
  /** `failed`: see NextStep.splitMade. */
  splitMade?: "all" | "some";
  /** `cancelled`: the run was cancelled while it was stopped, so nothing continues it. */
  ended?: boolean;
  /** `watcher_stale`: ISO time of the last finished check. */
  lastCheck?: string;
  /** `import_paused`: the computer the bundle came from. */
  importedFrom?: string;
  /** `install_retired`: "retired, moved to <name> on <date>", and the day the data is kept until. */
  retiredAs?: string;
  keptUntil?: string;
  /** monitor_silent: why the monitor is off by choice; absent when it is on but silent. */
  monitorOff?: "setting" | "watcher";
  /** `restart`: runs the server still waits for (without it the text is the one issue records use). */
  runsLeft?: number;
  /** `usage_limit`: the agent whose limit it is, e.g. "codex". */
  limitAgent?: string;
  /** `failed`: why the run did not finish; the factory wording is used for "factory". */
  cause?: FailureCause;
  /** The network, a tool or the machine failed, not the code. */
  environment?: boolean;
  /** The record is for a user: no money, no setup, no agent, no command, no raw reason. */
  forUser?: boolean;
  /** `usage_limit`: the AI service could not be reached. */
  unreachable?: boolean;
  /** `failed`: the explained failure (the card, the comment). */
  failure?: FailureSummary;
  /** `failed`: what went wrong, and the suggested fix. */
  what?: string;
  fix?: string;
  /** `monitor_needs_you`: the evidence lines and the bug stories of the finding. `home_changed`: the changes. */
  evidence?: string[];
  stories?: { issue: number; url?: string; tried?: string }[];
  change?: string;
  monitor?: MonitorAct;
  /** `monitor_needs_you`: an urgent product fault whose story waits for "Approve hotfix" (#1805), or (`person`) a fault only a person can fix (#1808). */
  fault?: { id: string; person?: true };
  /** `monitor_needs_you`: a rollback proposal waits for a person (#1793); the commits are short. */
  rollback?: { environment: string; repoId: string; from: string; to: string; failing?: string };
  /** `failed`: see NextStep.asked. */
  asked?: { lead: string; block: string };
  /** `failed`: self-healing still looks into the run, is looking into it now, or has repaired it: the Foundry's turn. */
  healing?: boolean;
  /** `monitor_needs_you` with act `person`: what the investigation says the person should do (cleaned). */
  todo?: string;
  /** `home_changed`: one bounded sentence that names the repository and what changed, and the last run with changes. */
  homeSummary?: string;
  lastRun?: string;
  /** `sonar_unscanned`: the cause code of the open period. Never a text from the scan. */
  sonarCause?: string;
}

export interface NextBase {
  repo?: string;
  issue?: number;
  title?: string;
  runId?: string;
}

const RUN_PAGE = (id: string) => `#/runs/${id}`;
const WATCHERS = { label: "Watchers page", url: "#/watchers" };
const RUNS = { label: "Runs page", url: "#/runs" };
const SETTINGS = { label: "Settings page", url: "#/settings" };

/** What to do for each cause of an unscanned release (`sonar_unscanned`). Fixed text. */
const SONAR_TODO: Record<SonarCause, string> = {
  "no-answer": "Start the SonarQube server or correct its address in Settings, then press Check connection",
  timeout: "Find out why the SonarQube server answers slowly, then press Check connection in Settings",
  token: "Store a new token of the scanner user in Settings, with Execute Analysis and Create Projects, then press Check connection",
  scanner: "Make the scanner work on this computer: start Docker or install sonar-scanner",
  other: "Press Check connection in the SonarQube settings and fix what it says",
};
const USERS = { label: "Users page", url: "#/users" };

const CHORE_WAITS: Record<ChoreWait, { reason: string; who: NextWho; action?: string; say?: string; where?: { label: string; url: string }; until?: string }> = {
  restart: { reason: "the server waits to restart", who: "Foundry", say: "nothing to do, it starts after the restart", where: RUNS },
  no_runs: { reason: "no run may start (runs at the same time is 0)", who: "Something is wrong", action: "Set the runs at the same time above 0 in Settings", where: SETTINGS },
  other_chore: { reason: "another schedule run is working", who: "Foundry", say: "nothing to do, it starts when that run is finished" },
  other_run: { reason: "another run it waits for is not finished", who: "Foundry", say: "nothing to do, it starts when that run is finished" },
  owner_budget: { reason: "the owner's daily budget is used up", who: "A time limit", action: "Raise the owner's daily budget on the Users page, or wait until tomorrow", where: USERS, until: "tomorrow" },
  budget: { reason: "the daily budget is used up", who: "A time limit", action: "Raise the daily budget in Settings, or wait until tomorrow", where: SETTINGS, until: "tomorrow" },
  in_queue: { reason: "it is queued but was not started", who: "Something is wrong", action: "Look at the run in the queue on the Runs page" },
  watcher_error: { reason: "its watcher's checks fail", who: "Something is wrong", action: "Look at the error on the Watchers page", where: WATCHERS },
  no_check: { reason: "its watcher has not finished a check since then", who: "Something is wrong", action: "Press Check now on the Watchers page", where: WATCHERS },
  not_queued: { reason: "its watcher did not queue it", who: "Something is wrong", action: "Look at the last actions of the watcher on the Watchers page", where: WATCHERS },
};

/** First sentence only, no amounts, one line. */
function clean(t: string | undefined): string {
  let s = (t ?? "").replace(/(?<!\s)(?:\s+of)?\s*\$\s?\d+(?:\.\d+)?/g, "").replace(/\s+/g, " ").trim();
  const m = /^(.*?[.!?])(?:\s|$)/.exec(s);
  if (m) s = m[1]!;
  return s.replace(/(?<![.!?:;,\s—-])[.!?:;,\s—-]+$/, "").trim();
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const lowerFirst = (t: string) => t.charAt(0).toLowerCase() + t.slice(1);
const upperFirst = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

/** The line a question comment's decided section starts with; nothing from it on is a question. Mirrored in tools/decide-questions.mjs and ui/run-tabs.js. */
export const DECIDED_HEADING = "**Decided by the Foundry**";

/** The text before the first line that equals DECIDED_HEADING (trimmed); all of it when there is none. */
export function beforeDecided(text: string): string {
  const lines = text.split(/\r?\n/);
  const i = lines.findIndex((l) => l.trim() === DECIDED_HEADING);
  return i < 0 ? text : lines.slice(0, i).join("\n");
}

/** Number of questions (`**Q1.` …) in a Foundry comment, not counting the decided section. */
export function countQuestions(body: string | undefined): number {
  return new Set([...beforeDecided(body ?? "").matchAll(/\*\*Q(\d+)\./g)].map((m) => m[1])).size;
}

/** The wait for the reset in a usage-limit message, e.g. "3:50pm (Europe/Amsterdam)". */
function limitReset(reason: string | undefined): string | undefined {
  const m = /resets?\s+(?:at\s+)?(\S.*?)(?<!\s)\s*(?:—|$|\n)/i.exec(reason ?? "");
  return m?.[1]?.trim() || undefined;
}

/** HH:MM of the retry time (30 minutes after the run stopped). */
function limitRetry(d: NextData, retryMs: number): string {
  const at = new Date(d.finishedAt ?? 0).getTime() + retryMs;
  const now = (d.now ?? new Date()).getTime();
  if (!d.finishedAt || at <= now) return "the next check";
  return new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: d.timeZone }).format(new Date(at));
}

/** HH:MM of an ISO time. */
function hhmm(iso: string | undefined, d: NextData): string {
  const t = new Date(iso ?? "");
  if (!iso || Number.isNaN(t.getTime())) return "an unknown time";
  return new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: d.timeZone }).format(t);
}

export const LIMIT_RETRY_MS = 30 * 60_000;
/** The health line shows a usage limit for an hour after the run stopped (two retry periods), and a Foundry failure for 7 days. */
export const LIMIT_SHOWN_MS = 2 * LIMIT_RETRY_MS;
export const FAILURE_SHOWN_MS = 7 * 86_400_000;

/** "#88, which is being coded" — what a blocker is doing, as one clause. */
function blockerClause(b: BlockerInfo): string {
  const n = b.next;
  if (b.notPlanned) return "which was closed as not planned";
  if (b.noSignIn) return "which the Foundry may not read";
  if (!n) return "which is to be done";
  switch (n.kind) {
    case "questions": case "planner_questions": return "which waits for answers";
    case "owner_action": return "which waits for something only you can do";
    case "approve_plan": return "which waits for your decision on its risky plan";
    case "approve_split": return "which waits for your decision on its split";
    case "approval": return "which waits for your decision";
    case "dependency": return "which waits for another story";
    case "red_base": return "which waits for the base branch";
    case "running": return "which is being worked on";
    case "queued": case "one_at_a_time": case "starting": case "checking": case "capped": return "which is queued";
    case "held_unknown": return "which is held, reason unknown";
    case "area_lock": return "which waits for a code area";
    case "bug_first": return "which waits for a bug story";
    case "budget_first": return "which waits for reliability work";
    case "usage_limit": case "daily_budget": case "user_limit": case "project_limit": case "sign_in": return "which is paused by a limit";
    case "release": return n.until ? `which waits for the ${n.until}` : "which waits for the release pull request";
    case "issue_closed": return "which is closed";
    case "parked": return "which is parked";
    case "epic": return "which is an epic";
    case "failed": return "which failed";
    case "interrupted": case "stopped": case "cancelled": return "which is stopped";
    default: return "which is to be done";
  }
}

/** Kinds of a blocker that need the owner (an answer or a decision). */
const NEEDS_YOU = new Set<NextKind>(["questions", "planner_questions", "owner_action", "approve_plan", "approve_split", "approval"]);

/** Does a record of this kind ask the owner something: an answer, an action only they can do, or a decision? */
export function asksOwner(kind: NextKind): boolean {
  return NEEDS_YOU.has(kind);
}

/** The blockers that hold everything up: down every "waits for another story", each issue once. */
function rootBlockers(bs: BlockerInfo[] | undefined, seen = new Set<string>()): BlockerInfo[] {
  const out: BlockerInfo[] = [];
  for (const b of bs ?? []) {
    if (seen.has(refOf(b)) || b.next?.kind === "done") continue;
    seen.add(refOf(b));
    if (b.next?.kind === "dependency" && b.next.blockers?.length) out.push(...rootBlockers(b.next.blockers, seen));
    else out.push(b);
  }
  return out;
}

/** Every issue in the tree, with repeats (a shared blocker shows up once per path). */
function treeIssues(bs: BlockerInfo[] | undefined): string[] {
  return (bs ?? []).flatMap((b) => [refOf(b), ...(b.next?.kind === "dependency" ? treeIssues(b.next.blockers) : [])]);
}

/** "#88, which is being worked on" — blockers that are done are not described. */
function chain(bs: BlockerInfo[] | undefined, depth = 0): string {
  const list = bs ?? [];
  if (!list.length) return "";
  if (list.length > 1 && list.every((b) => !b.next && !b.notPlanned && !b.noSignIn)) return `${list.map(refOf).join(", ")} (to be done first)`;
  // A short, straight chain reads well spelled out; a long or branching one names each issue once:
  // the stories it waits for, then what holds them up at the root.
  const all = treeIssues(list);
  if (depth > 0 || (all.length <= 4 && new Set(all).size === all.length)) {
    const one = (b: BlockerInfo): string => {
      if (b.next?.kind === "done") return refOf(b); // done work is not described
      if (b.next?.kind === "dependency" && depth < 3) return `${refOf(b)}, which waits for ${chain(b.next.blockers, depth + 1) || "another story"}`;
      return `${refOf(b)}, ${blockerClause(b)}`;
    };
    return list.map(one).join(" and ");
  }
  const short = (b: BlockerInfo) => blockerClause(b).replace(/^which /, "");
  const direct = list.filter((b) => b.next?.kind !== "done");
  const shown = new Set(direct.map(refOf));
  const parts = direct.map((b) => (b.next?.kind === "dependency" ? refOf(b) : `${refOf(b)} (${short(b)})`));
  const roots = rootBlockers(direct.filter((b) => b.next?.kind === "dependency").flatMap((b) => b.next!.blockers ?? []), new Set(shown));
  return roots.length ? `${parts.join(", ")}; held up by ${roots.map((r) => `${refOf(r)} (${short(r)})`).join(", ")}` : parts.join(", ");
}

const sentence = (why: string, say: string) => `${why} — ${say}.`;

/** A `cancelled` run that the Foundry itself stopped for an update or a restart, and that goes on. */
const PAUSED_WHY = "The run is paused for an update";
const PAUSED_SAY = "nothing to do, it goes on with its next step by itself";

/** The step a refused command blocks when the story did not ask for the command; only then a retry helps. */
function stopRefusal(reason: string | undefined): string | undefined {
  const r = refusedStop(reason);
  return r && !r.storyAsks ? r.step : undefined;
}

const restartStopped = (kind: NextKind, d: NextData): boolean => kind === "cancelled" && !d.ended && !d.retired && isRestartStop(d.reason);

/**
 * The record for one reason. Pure: the caller passes in everything it knows.
 * `text` is one sentence: "<why> — <what to do>."
 */
export function nextStep(kind: NextKind, base: NextBase = {}, d: NextData = {}): NextStep {
  const issue = base.issue;
  base = { ...base, runId: base.runId ?? d.runId };
  const ref = issue ? `#${issue}` : "this";
  const issueWhere = d.issueUrl ? { label: issue ? `Issue #${issue}` : "Issue", url: d.issueUrl } : undefined;
  const runWhere = base.runId ? { label: "Run page", url: RUN_PAGE(base.runId) } : undefined;
  const where = issueWhere ?? runWhere ?? WATCHERS;
  let who: NextWho = "Foundry";
  let why = "";
  let action = "Nothing — it continues by itself";
  let say = "";
  let w = where;
  let limit = false;
  let until: string | undefined;
  const q = d.questions;
  // a queued job held by the cap of its project gets its own kind (#792)
  if (kind === "user_limit" && d.userLimit === "project") kind = "project_limit";
  // without an AI sign-in, a queued job reads like a run that stopped for it
  if (kind === "user_limit" && d.userLimit === "sign_in") kind = "usage_limit";
  const signIn = kind === "usage_limit" && !d.unreachable && (d.userLimit === "sign_in" || isSignInStop(d.reason));

  switch (kind) {
    case "questions": case "planner_questions": {
      if (d.autoDefaults && !d.answerHere) {
        // auto_defaults: the watcher answers with the recommendations as soon as the issue can go on; a person may still answer first.
        why = kind === "questions" ? "It has questions, and the Foundry takes its own recommendations" : "The planner has questions, and the Foundry takes its own recommendations";
        say = "nothing to do, it goes on with the recommendations when it can start; answer on the issue to choose otherwise";
        break;
      }
      who = "You";
      why = kind === "questions" ? "It has questions before it starts" : "The planner has questions";
      action = q ? `Answer ${plural(q, "question")}` : "Answer the questions";
      const here = kind === "planner_questions" && !!d.answerHere && !!runWhere;
      say = kind === "questions" ? `${action.toLowerCase()} on the issue, or reply /defaults to go with the recommendations`
        : `${action.toLowerCase()} ${here ? "on the run page" : "on the issue"} and it continues`;
      if (kind === "planner_questions" && (here || !d.watched)) w = runWhere ?? where;
      break;
    }
    case "decision": {
      who = "You";
      const r = d.refusal;
      if (!r || d.forUser) {
        why = "It waits for a decision of the administrator";
        action = "Nothing — ask your administrator";
        say = "ask your administrator; it goes on by itself after the change";
        break;
      }
      why = `${r.what.charAt(0).toUpperCase()}${r.what.slice(1)} is refused by ${r.by}, and the next run would be refused the same way`;
      action = r.change;
      say = `${lowerFirst(r.change)}; it goes on by itself after that`;
      w = issue ? { label: "Your turn", url: "#/your-turn" } : r.where;
      break;
    }
    case "owner_action": {
      who = "You";
      why = "A question needs something only you can do";
      action = d.ownerAction || "Do what the question on the issue asks";
      const files = d.ownerFiles?.paths ?? [];
      const todo = lowerFirst(action.replace(/(?<![.!?:;,\s])[.!?:;,\s]+$/, ""));
      say = `${todo}, then answer on the issue`;
      if (files.length && d.ownerFiles) {
        const list = files.map((p) => `\`${p}\``).join(", ");
        const when = `${list} ${files.length === 1 ? "is" : "are"} on ${d.ownerFiles.where}`;
        say = d.ownerIdle
          ? `going with the recommendation cannot do this, so it does not go on: ${todo}; it goes on by itself once ${when}`
          : `${say} — or it goes on by itself once ${when}`;
        until = `once ${when}`;
      } else if (d.ownerIdle) {
        say = `going with the recommendation cannot do this, so it does not go on: ${todo}, then answer on the issue`;
      }
      break;
    }
    case "approve_plan":
      who = "You"; why = "The plan is risky and waits for your decision";
      if (d.watched) {
        action = "Reply /approve or /reject";
        say = "reply /approve to start coding (optionally with notes), or /reject followed by what to change — it then plans again";
      } else {
        action = "Approve or reject it on the run page";
        say = "approve it on the run page to start coding (optionally with notes), or reject it with what to change — it then plans again";
        w = runWhere ?? where;
      }
      break;
    case "approve_split":
      who = "You"; why = "The issue is split into smaller ones and waits for your decision";
      if (d.watched) {
        action = "Reply /approve or /reject";
        say = "reply /approve and the Foundry creates these issues and closes this one, or /reject followed by what to change";
      } else {
        action = "Approve or reject it on the run page";
        say = "approve it on the run page and the Foundry creates these issues and closes this one, or reject it with what to change";
        w = runWhere ?? where;
      }
      break;
    case "approval": {
      who = "You";
      const m = clean(d.message);
      why = m ? `It waits for your approval: ${m}` : "It waits for your approval";
      action = !d.watched || !issueWhere ? "Approve or reject it on the run page" : "Reply /approve or /reject";
      say = action.charAt(0).toLowerCase() + action.slice(1);
      if (!d.watched) w = runWhere ?? where;
      if (d.final) {
        why = "A new version is ready and waits for your OK";
        action = "Make this version final or reject it on the run page";
        say = action.charAt(0).toLowerCase() + action.slice(1);
        w = runWhere ?? where;
      }
      break;
    }
    case "dependency": {
      who = "Another story";
      const c = chain(d.blockers) || "another story";
      why = `${ref} waits for ${c}`;
      const all = (d.blockers ?? []).map(refOf);
      until = all.length ? `after ${all.join(", ")}` : undefined;
      // Somewhere down the chain a story waits for the owner: say which, so it's clear where to act.
      const yours = rootBlockers(d.blockers).filter((b) => b.notPlanned || b.noSignIn || (b.next && NEEDS_YOU.has(b.next.kind))).map(refOf);
      say = yours.length ? `nothing to do here, it starts by itself once you've handled ${yours.join(", ")}` : "nothing to do, it starts by itself";
      // An issue it waits for directly was closed as not planned: it never gets done, so the owner decides.
      const dropped = (d.blockers ?? []).filter((b) => b.notPlanned).map(refOf);
      if (dropped.length) {
        const many = dropped.length > 1;
        who = "You";
        why = `${ref} waits for ${dropped.join(", ")} — ${many ? "they were" : "it was"} closed as not planned, so ${many ? "they never count" : "it never counts"} as done`;
        action = many ? "Reopen them, close them as completed, or change the dependency" : "Reopen it, close it as completed, or change the dependency";
        say = action.charAt(0).toLowerCase() + action.slice(1);
        until = undefined;
      }
      // An issue it waits for directly is in a repository the Foundry has no sign-in for: only the owner can sort that out.
      const unread = (d.blockers ?? []).filter((b) => b.noSignIn && b.repo);
      if (unread.length) {
        const refs = unread.map(refOf);
        const repos = [...new Set(unread.map((b) => b.repo!))];
        const many = refs.length > 1;
        const whyU = `${refs.join(", ")} could not be read: ${repos.join(", ")} ${repos.length > 1 ? "have" : "has"} no sign-in of its own in the Foundry`;
        const doU = `give ${repos.join(", ")} a sign-in under My repositories, or take ${refs.join(", ")} out of Depends on of ${ref} once ${many ? "they are" : "it is"} done`;
        who = "You";
        why = dropped.length ? `${why}; ${whyU}` : whyU;
        action = dropped.length ? `${action}; ${doU}` : doU.charAt(0).toUpperCase() + doU.slice(1);
        say = action.charAt(0).toLowerCase() + action.slice(1);
        until = undefined;
      }
      break;
    }
    case "red_base": {
      const r = d.redBase;
      const line = clean(r?.line) || "the base branch has failing tests";
      const branch = clean(r?.branch) || "the base branch";
      if (issue) {
        who = "Another story";
        why = `waits: ${line}`;
        if (r?.fix) w = { label: `Fix story #${r.fix.issue}`, url: r.fix.url ?? ["https://github.com", base.repo ?? "", "issues", r.fix.issue].join("/") };
        until = `a new commit on ${branch}`;
        say = "nothing to do, it starts by itself on a new commit";
      } else {
        who = "Something is wrong";
        why = `${line}${r?.problem ? `. ${clean(r.problem)}` : ""}`;
        action = `Fix the failing tests on ${branch}, or write a story that lists them`;
        say = action.charAt(0).toLowerCase() + action.slice(1);
      }
      break;
    }
    case "one_at_a_time": {
      who = "Another story";
      why = "It runs one at a time and another run is active";
      if (d.blockingRun) w = { label: "Run page", url: RUN_PAGE(d.blockingRun) };
      else if (!issueWhere) w = runWhere ?? WATCHERS;
      say = "nothing to do, it starts when that run is finished";
      break;
    }
    case "area_lock": {
      who = "Another story";
      const a = d.areaWait;
      if (a?.areas === "@develop") {
        const held = a.runId ? `run ${clean(a.runId)}` : "another run";
        why = `It waits for develop (held by ${held}${a.issue ? `, issue #${a.issue}` : ""}${a.since ? `, since ${hhmm(a.since, d)}` : ""})`;
        say = "nothing to do, it merges when that run has pushed develop or given up its turn";
      } else {
        why = `It waits for a code area${a ? ` (${clean(a.areas)})` : ""} that another run uses`;
        say = "nothing to do, it continues when that run is finished";
      }
      if (a?.runId) w = { label: "Run page", url: RUN_PAGE(a.runId) };
      break;
    }
    case "usage_limit": {
      if (signIn) {
        if (d.forUser) {
          why = "Waiting for the sign-in; an admin must set it";
          say = "nothing to do, it goes on by itself once it is set";
          break;
        }
        who = "You";
        why = NO_AI_SIGN_IN;
        action = `Sign in: ${SIGN_IN_STEPS}`;
        say = `${SIGN_IN_STEPS}. It continues by itself after that`;
        break;
      }
      if (d.unreachable) {
        who = "Foundry";
        why = "The AI service could not be reached";
        until = limitRetry(d, LIMIT_RETRY_MS);
        say = "nothing to do, it is tried again later";
        break;
      }
      if (/signed out/.test(d.reason ?? "") && d.forUser) {
        // Only the administrator can sign in again; the run is retried by itself.
        why = "The Foundry is signed out of its AI account";
        until = limitRetry(d, LIMIT_RETRY_MS);
        action = "Ask the administrator to sign in again";
        say = "ask the administrator to sign in again. It continues by itself after that";
        break;
      }
      if (/signed out/.test(d.reason ?? "")) {
        // The agent CLI lost its login: only the owner can fix that; the run is retried by itself.
        const codex = /Codex login/.test(d.reason ?? "");
        who = "You";
        why = `${codex ? "Codex" : "Claude Code"} is signed out (its login has expired)`;
        until = limitRetry(d, LIMIT_RETRY_MS);
        const login = codex ? 'run "codex login"' : 'run "claude" in a terminal and type /login';
        action = `Sign in again: ${login}`;
        say = `sign in again: ${login}. It continues by itself after that`;
        break;
      }
      who = "A time limit";
      if (d.forUser) {
        why = "The usage limit is reached";
        until = limitRetry(d, LIMIT_RETRY_MS);
        say = "nothing to do, it is tried again after the limit resets";
        break;
      }
      why = d.limitAgent ? `The ${upperFirst(d.limitAgent)} usage limit is reached` : "The usage limit is reached";
      until = limitReset(d.reason) ?? limitRetry(d, LIMIT_RETRY_MS);
      say = "nothing to do, it is tried again after the limit resets";
      if (d.limitAgent) w = RUNS;
      break;
    }
    case "sign_in": {
      who = "You";
      const n = d.waitingRuns ?? 0;
      why = n ? `${NO_AI_SIGN_IN}; ${plural(n, "run")} ${n === 1 ? "waits" : "wait"} for it` : NO_AI_SIGN_IN;
      action = `Sign in: ${SIGN_IN_STEPS}`;
      say = `${SIGN_IN_STEPS}. The AI jobs and the stopped runs then continue by themselves`;
      w = RUNS;
      break;
    }
    case "import_paused": {
      who = "You";
      why = `This Foundry was imported${d.importedFrom ? ` from ${d.importedFrom}` : ""}, so watchers, schedules and queued runs are paused`;
      action = "Stop the Foundry on the old computer, then start the watchers on the Settings page";
      say = lowerFirst(action);
      w = { label: "Settings page", url: "#/settings" };
      break;
    }
    case "install_retired": {
      who = "You";
      why = `This Foundry is ${d.retiredAs ?? "retired"}, so nothing starts here and its data is read-only`;
      action = `Use the Foundry on the new computer${d.keptUntil ? `; keep this data until ${d.keptUntil} as the way back` : ""}`;
      say = lowerFirst(action);
      w = { label: "Settings page", url: "#/settings" };
      break;
    }
    case "other_install": {
      who = "You";
      why = `Another Foundry works on ${base.repo || "the same repositories"}, so the watchers here are paused`;
      action = "Stop or retire one of the two, then start the watchers on the Settings page";
      say = lowerFirst(action);
      w = { label: "Settings page", url: "#/settings" };
      break;
    }
    case "campaign": {
      who = "You";
      const id = d.campaign?.id ?? "";
      why = d.campaign?.cap ? "This campaign reached its spending cap, so it files no new story" : "The dry run of this campaign is finished, so it waits for your approval";
      action = d.campaign?.cap ? "Approve the campaign again with a higher cap" : "Approve the campaign";
      say = `${lowerFirst(action)} with POST /api/campaigns/${id}/approve; it then files the next stories by itself`;
      w = { label: "Campaign (API)", url: `/api/campaigns/${id}` };
      break;
    }
    case "chore_late": {
      const c = CHORE_WAITS[d.choreWait ?? "in_queue"];
      who = c.who;
      why = `The ${d.choreAt ?? "scheduled"} ${d.choreName ?? "schedule run"} of ${base.repo || "this repository"} is waiting: ${c.reason}`;
      if (c.action) action = c.action;
      say = c.say ?? lowerFirst(action);
      w = c.where ?? (d.blockingRun ? { label: "Run page", url: RUN_PAGE(d.blockingRun) } : runWhere ?? RUNS);
      until = c.until;
      break;
    }
    case "daily_budget":
      who = "A time limit"; why = d.forUser ? "The administrator's limit was reached" : "The daily budget is used up"; until = "tomorrow";
      say = "nothing to do, it starts tomorrow";
      if (!d.forUser && !issueWhere && !runWhere) {
        action = "Raise the daily budget in Settings, or wait until tomorrow";
        say = "raise the daily budget in Settings, or wait until tomorrow";
        w = SETTINGS;
      }
      break;
    case "release": {
      if (!d.pr && d.releaseAt) {
        // Finished work that ships with the scheduled release: nobody has to do anything.
        why = `It is finished and waits for the ${d.releaseAt} release`;
        action = `Nothing — it ships with the ${d.releaseAt} release`;
        say = `nothing to do, it ships with the ${d.releaseAt} release`;
        until = `${d.releaseAt} release`;
        break;
      }
      who = "You";
      const n = d.pr?.number;
      why = n ? `Release pull request #${n} is not merged yet` : "The release pull request is not merged yet";
      action = n ? `Merge the release pull request #${n}` : "Merge the release pull request";
      say = `${action.charAt(0).toLowerCase()}${action.slice(1)} to continue`;
      if (d.pr?.url) w = { label: `Release pull request #${n}`, url: d.pr.url };
      break;
    }
    case "failed": {
      // Self-healing has the failure: the Foundry's turn. The failure facts stay on the record (the run page shows them).
      if (d.healing) {
        why = "The Foundry looks into the failure by itself";
        say = "nothing to do, it asks you if it needs you";
        action = "Nothing — the Foundry looks into it by itself";
        w = runWhere ?? w;
        break;
      }
      who = "Something is wrong";
      const e = explainError(d.reason, "run", d.forUser);
      const factory = d.cause === "factory";
      limit = !!e.limit;
      const startOver = (!factory && e.startOver) || d.canResume === false || !!d.retired;
      const timed = factory ? undefined : d.failure?.timedOut;
      const timedOut = !factory && (!!timed || !!e.timedOut);
      const scanStop = !!d.failure?.scanStop;
      if (scanStop) {
        // The fixed sentence, for admins and users: no step output, hint or model text.
        why = d.failure!.why.replace(/(?<![.!?])[.!?]+$/, "");
      } else if (factory && d.forUser) {
        why = d.environment ? "The network failed, not the code" : "The Foundry failed, not the code";
      } else if (factory) {
        const what = clean(d.what) || clean(d.reason);
        why = `${d.environment ? "The network failed, not the code" : "The Foundry failed, not the code"}${what ? `: ${what}` : ""}`;
      } else {
        // A baseline stop has its own sentence (the failing tests); a model's sentence follows the step's name.
        // A time-out has its own sentence too: the step that timed out and how long it worked.
        const told = d.failure?.why.replace(/(?<![.!?])[.!?]+$/, "") ?? "";
        why = timed ? `${timed.what}: ${lowerFirst(told)}`
          : d.failure?.baseline ? told
          : d.failure?.byModel ? `${e.what}: ${matchesRule(d.reason) ? lowerFirst(told) : told}` : `${e.what}: ${e.why}`;
        // A blocked command is only a hint for a code failure.
        const hint = d.forUser || d.failure?.baseline || timedOut ? "" : [clean(d.what), clean(d.fix)].filter(Boolean).join(", ");
        if (hint) why += ` (${hint})`;
      }
      let retry: string;
      if (d.watched) {
        const lbl = d.failedLabel ?? "factory:failed";
        retry = startOver
          ? `then remove the \`${lbl}\` label to start over`
          : `then remove the \`${lbl}\` label to start over, or resume the run on its page${factory ? "" : " to continue at the failed step"}`;
      } else {
        retry = startOver ? "then start a new run" : "then resume the run on its page";
        w = runWhere ?? where;
      }
      // A retired run cannot be resumed: a fix that says "resume" would contradict "start a new run".
      const todo = factory ? (d.forUser ? "ask the administrator" : d.retired ? "" : clean(d.fix)) : lowerFirst(e.todo);
      say = todo ? `${todo}, ${retry}` : retry.replace(/^then /, "");
      if (timedOut && !startOver) {
        say = "resume the run on its page; it continues at the step that timed out";
        w = runWhere ?? w;
      }
      action = upperFirst(say);
      break;
    }
    case "restart": {
      who = "Foundry";
      if (d.drain && d.paused) {
        why = PAUSED_WHY;
        say = PAUSED_SAY;
        break;
      }
      if (d.drain) {
        why = "The server finishes its runs before it restarts";
        say = "nothing to do, it starts after the restart";
        break;
      }
      if (d.restartWhy === "health") {
        const safely = "it restarts once no push, merge or release step runs";
        if (d.runsLeft !== undefined) {
          why = "A health check asked for a restart";
          say = d.runsLeft > 0 ? `${safely}; the other runs are resumed after it` : "it restarts in a moment";
          w = RUNS;
        } else {
          why = "The server waits to restart at a safe moment";
          say = `nothing to do, ${safely}`;
          w = WATCHERS;
        }
        break;
      }
      if (d.runsLeft !== undefined) {
        why = d.restartWhy === "data_folder" ? "The data folder moved" : d.restartWhy === "settings" ? "A changed setting needs a restart" : "A new version is waiting";
        say = d.runsLeft > 0 ? `it restarts after ${plural(d.runsLeft, "run")}` : "it restarts in a moment";
        w = RUNS;
        break;
      }
      why = d.restartWhy === "data_folder" ? "The server waits to restart onto a moved data folder" : d.restartWhy === "settings" ? "The server waits to restart for a changed setting" : "The server waits to restart on a new version";
      say = "nothing to do, it restarts when the active runs are done";
      w = WATCHERS;
      break;
    }
    case "watcher_error": {
      who = "Something is wrong";
      const e = explainError(d.reason, "watcher");
      const what = base.repo ? e.what.replace(/^The watcher /, `The watcher for ${base.repo} `) : e.what;
      why = `${what}: ${e.why}`;
      action = e.todo;
      say = lowerFirst(e.todo);
      w = WATCHERS;
      break;
    }
    case "monitor_stopped": {
      who = "Something is wrong";
      why = `The monitor stopped making bug stories${d.reason ? `: ${clean(d.reason)}` : ""}`;
      action = "Switch bug stories on again on the Watchers page";
      say = "look at what went wrong, then switch bug stories on again on the Watchers page";
      w = WATCHERS;
      break;
    }
    case "monitor_needs_you": {
      if (d.rollback) {
        const r = d.rollback;
        who = "You";
        why = `The checks of ${clean(r.environment)} failed twice in a row after the deploy of ${clean(r.from)}${r.failing ? ` (${clean(r.failing)})` : ""}`;
        action = `Roll ${clean(r.environment)} back to commit ${clean(r.to)}, or dismiss the proposal, on the repository page`;
        say = lowerFirst(action);
        w = { label: "Repository page", url: `#/repos/${encodeURIComponent(r.repoId)}` };
        break;
      }
      if (d.fault?.person) {
        who = "You";
        why = `A product fault of ${base.repo ?? "the repository"} can only be fixed by a person, not by a change of the code`;
        action = "Open the fault, read what a person should do, and do it";
        say = lowerFirst(action);
        w = { label: "Product fault", url: `#/product-faults/${d.fault.id}` };
        break;
      }
      if (d.fault) {
        who = "You";
        why = `A product fault of ${base.repo ?? "the repository"} is urgent, and its story waits: approve a hotfix to main, or build it as a normal bug`;
        action = "Approve hotfix, or build it as a normal bug";
        say = lowerFirst(action);
        w = { label: "Product fault", url: `#/product-faults/${d.fault.id}` };
        break;
      }
      if (d.monitor?.act === "gap") {
        who = "You";
        why = `The monitor filed a story for a gap an incident showed, without the build label: ${clean(d.reason) || "a gap"}`;
        action = "Add the build label to the story to have it built, or raise the autonomy level of the repository";
        say = lowerFirst(action);
        w = WATCHERS;
        break;
      }
      if (d.monitor?.act === "person") {
        who = "You";
        why = `The monitor found a problem only a person can fix: ${clean(d.reason) || "a problem of the Foundry"}`;
        action = d.todo?.trim() || "Look at the problem, then make a bug story or mute the finding on the Watchers page";
        say = lowerFirst(action);
        w = WATCHERS;
        break;
      }
      who = "Something is wrong";
      const asked = d.monitor?.act === "approve";
      why = `${asked ? "The monitor asks you first" : "The monitor gave up after two bug stories"}: ${clean(d.reason) || "a problem it cannot fix"}`;
      if (!asked) action = "Press Try again or mute the finding on the Watchers page";
      else if (d.monitor?.noTarget) action = "Set monitor.report_to on the Watchers page so the Foundry can make the bug story";
      else action = "Press Approve to make the bug story, or mute the finding on the Watchers page";
      say = lowerFirst(action);
      w = WATCHERS;
      break;
    }
    case "home_changed": {
      who = "You";
      why = d.homeSummary || "Tests changed the home folder or the Keychain, 3 runs in a row";
      action = "Make the tests use a temporary home folder and a fake Keychain";
      say = lowerFirst(action);
      // not base.runId: the item stays when that run is archived
      w = d.lastRun ? { label: "Run page", url: RUN_PAGE(d.lastRun) } : RUNS;
      break;
    }
    case "sonar_unscanned": {
      const cause = isSonarCause(d.sonarCause) ? d.sonarCause : "other";
      who = "You";
      why = `The daily release of ${base.repo || "a repository"} was not scanned with SonarQube: ${CAUSE_REASON[cause]}`;
      action = SONAR_TODO[cause];
      say = lowerFirst(action);
      w = SETTINGS;
      break;
    }
    case "monitor_silent": {
      who = "Something is wrong";
      const stopped = "so self-repair, SLO checks and CI watching do not run";
      if (d.monitorOff === "setting") {
        why = `The monitor is turned off (monitor.enabled), ${stopped}`;
        action = "Turn the monitor on again on the Problems page";
        w = { label: "Problems page", url: "#/problems" };
      } else {
        why = d.monitorOff ? `The monitor watcher is disabled, ${stopped}` : `The monitor has not finished a check since ${hhmm(d.lastCheck, d)}`;
        action = d.monitorOff ? "Enable the monitor on the Watchers page" : "Press Check now on the monitor's page under Watchers, or restart the server";
        w = WATCHERS;
      }
      say = lowerFirst(action);
      break;
    }
    case "watcher_stale": {
      who = "Something is wrong";
      why = `The watcher for ${base.repo || "this repository"} has not checked since ${hhmm(d.lastCheck, d)}`;
      action = "Press Check now on the Watchers page";
      say = "press Check now on the Watchers page";
      w = WATCHERS;
      break;
    }
    case "closed_elsewhere": {
      who = "You";
      why = `${ref} was closed on GitHub but its run ${d.runWaits ? "still waits for approval" : "is still working"}`;
      action = "Cancel the run if the work is no longer wanted";
      say = "cancel the run if the work is no longer wanted";
      w = runWhere ?? WATCHERS;
      break;
    }
    case "user_limit": {
      who = "A time limit";
      const perDay = d.userLimit === "per_day";
      if (perDay) until = "tomorrow";
      if (d.userLimit === "disk") {
        who = "Foundry";
        why = "The disk of the data folder is nearly full, so no new run starts";
        say = "free some disk space; it starts by itself when there is enough";
      } else if (d.userLimit === "containers" || d.userLimit === "docker") {
        const docker = d.userLimit === "docker";
        who = "Foundry";
        why = docker ? "Docker does not answer the run container service, so no new run starts" : "The run container service is not running, so no new run starts";
        const start = docker ? "start Docker" : "start it with scf containers install, or scf containers";
        say = d.forUser ? "nothing to do, it starts by itself when the service is back" : `${start}; it then starts by itself`;
      } else if (d.userLimit === "install_budget") {
        until = "next month";
        say = "nothing to do, it goes on next month";
        why = d.forUser ? "The limit for this month is reached" : "This month's budget is used up";
      } else if (d.userLimit === "workspace_budget") {
        until = "next month";
        say = "nothing to do, it goes on next month";
        why = d.forUser ? "Your workspace's limit for this month is reached" : "The workspace's budget for this month is used up";
      } else if (d.userLimit === "workspace") {
        why = d.forUser ? "Your workspace's limit of runs at the same time is reached" : "The workspace's limit of runs at the same time is reached";
        say = "nothing to do, it starts when one of the workspace's runs ends";
      } else if (d.userLimit === "budget") {
        until = "tomorrow";
        say = "nothing to do, it goes on tomorrow";
        why = d.forUser ? "Your limit for today is reached" : `The owner's daily budget${d.budgetUsd !== undefined ? ` of $${d.budgetUsd}` : ""} is used up`;
      } else if (d.forUser) {
        why = perDay ? "Your limit for today is reached" : "Your limit of runs at the same time is reached";
        say = perDay ? "nothing to do, it starts tomorrow" : "nothing to do, it starts when one of your runs ends";
      } else {
        why = perDay ? "The owner's limit of runs per day is reached" : "The owner's limit of runs at the same time is reached";
        say = perDay ? "nothing to do, it starts tomorrow" : "nothing to do, it starts when one of the owner's runs ends";
      }
      break;
    }
    case "project_limit":
      who = "A time limit";
      until = "tomorrow";
      why = "The project's limit for today is reached";
      say = "nothing to do, it goes on tomorrow";
      break;
    case "budget_first":
      who = "Another story";
      why = "It waits: the error budget is spent, so reliability work goes first"; say = "nothing to do, it starts by itself when the budget is back";
      break;
    case "bug_first":
      who = "Another story";
      why = "It waits: a bug story goes first"; say = "nothing to do, it continues by itself";
      break;
    case "running":
      why = "It is being worked on"; say = "nothing to do, it continues by itself";
      break;
    case "capped":
      who = "Foundry";
      why = "Fewer runs may work at the same time for now"; say = "nothing to do, it starts when the cap is lifted or a run ends";
      break;
    case "held_unknown":
      who = "Something is wrong";
      why = "Held, reason unknown"; say = "look at the queue on the Runs page"; action = "Look at the queue on the Runs page";
      w = RUNS;
      break;
    case "queued":
      why = d.testSlot ? "It waits for a free test slot for its chain tests" : "It is in the queue";
      say = d.testSlot ? "nothing to do, the chain tests run again by themselves" : "nothing to do, it starts when a slot is free";
      break;
    case "checking":
      why = d.baseCheck ? `The tests of ${d.baseCheck.branch} run once before stories start` : "It is being checked for open questions";
      say = "nothing to do, it starts after the check";
      break;
    case "starting":
      why = d.maxPerTick ? `It starts at the next check (${d.maxPerTick} per check)` : "It starts at the next check";
      say = "nothing to do, it starts by itself";
      until = "the next check";
      break;
    case "interrupted":
      why = "The run was interrupted";
      if (d.retired) { who = "You"; action = "Start a new run"; say = "start a new run"; w = runWhere ?? where; }
      else if (d.watched) say = "nothing to do, it resumes at the next check";
      else { who = "You"; action = "Resume the run on its page"; say = "resume the run on its page"; w = runWhere ?? where; }
      break;
    case "cancelled": {
      why = "The run was cancelled";
      const restarted = restartStopped(kind, d);
      if (restarted) why = d.paused ? PAUSED_WHY : RESTART_STOP_WHAT;
      if (d.ended) { why = "The run was cancelled while it was stopped"; action = "Nothing — it was cancelled"; say = "nothing to do"; }
      else if (d.retired) { who = "You"; action = "Start a new run if you want it"; say = "start a new run if you want it"; w = runWhere ?? where; }
      else if (restarted && d.paused) say = PAUSED_SAY;
      else if (d.watched && restarted) say ="nothing to do, it goes on after the restart";
      else { who = "You"; action = "Resume the run on its page if you want it"; say = "resume the run on its page if you want it"; w = runWhere ?? where; }
      break;
    }
    case "stopped":
      who = "You"; why = "The run stopped and needs attention";
      if (isIssueLimitStop(d.reason) && !d.retired) {
        // no amounts: users see this record
        why = "The issue reached its spending limit";
        action = d.forUser ? "Ask an administrator to raise the issue's limit" : "Raise the issue's limit on the run page; the run then goes on";
        say = d.forUser ? "ask an administrator to raise the issue's limit" : "raise the issue's limit on the run page; the run then goes on";
        w = runWhere ?? where;
        break;
      }
      const refused = d.retired ? undefined : refusedStop(d.reason);
      if (refused) {
        why = `Step "${refused.step}" is blocked by a refused command`;
        action = refused.storyAsks ? "Change the story, then start it again" : "Allow the command, then retry from the failing step";
        say = refused.storyAsks ? "change the story so it does not ask for the command, then start it again" : "allow the command in the flow or install the tool, then press Retry from the failing step on the run page";
        w = runWhere ?? where;
        break;
      }
      action = d.retired ? "Look at the run and start a new run" : "Look at the run and resume it";
      say = d.retired ? "look at the run and start a new run" : "look at the run and resume it";
      w = runWhere ?? where;
      break;
    case "superseded":
      why = "A newer run took over this work"; say = "nothing to do";
      action = "Nothing — a newer run took over";
      break;
    case "issue_closed":
      why = `${issue ? `#${issue}` : "The issue"} is closed on GitHub`; say = "nothing to do";
      action = "Nothing — the issue is closed";
      break;
    case "parked":
      why = `${ref} is parked: it has no trigger label, so no watcher follows it`;
      say = "nothing to do, add the trigger label again to start the story over";
      action = "Nothing — the story is parked";
      break;
    case "epic":
      why = `${ref} is an epic: its stories are built one by one, not the epic itself`;
      say = "nothing to do; if it is not an epic, remove the epic label or the list of stories";
      action = "Nothing — its stories are built one by one";
      break;
    case "done":
      why = "It is done";
      say = "nothing to do";
      action = "Nothing — it is done";
      break;
  }

  const facts = { rollback: kind === "monitor_needs_you" && !!d.rollback, hotfix: kind === "monitor_needs_you" && !!d.fault && !d.fault.person, faultPerson: kind === "monitor_needs_you" && !!d.fault?.person, ask: kind === "monitor_needs_you" && d.monitor?.act === "approve", gap: kind === "monitor_needs_you" && d.monitor?.act === "gap", person: kind === "monitor_needs_you" && d.monitor?.act === "person", releaseAt: kind === "release" && !d.pr ? d.releaseAt : undefined, blockers: (d.blockers ?? []).map((b) => (b.repo ? refOf(b) : b.issue)), dropped: kind === "dependency" ? (d.blockers ?? []).filter((b) => b.notPlanned).map(refOf) : undefined, unread: kind === "dependency" ? (d.blockers ?? []).filter((b) => b.noSignIn).map(refOf) : undefined, factory: kind === "failed" && d.cause === "factory", healing: kind === "failed" && !!d.healing, user: d.forUser, redProblem: kind === "red_base" && !issue, ended: kind === "cancelled" && !!d.ended, limit, perDay: kind === "user_limit" && d.userLimit === "per_day", budget: kind === "user_limit" && (d.userLimit === "budget" || d.userLimit === "workspace_budget" || d.userLimit === "install_budget"), month: kind === "user_limit" && d.userLimit === "install_budget", disk: kind === "user_limit" && d.userLimit === "disk", containers: kind === "user_limit" && d.userLimit === "containers", docker: kind === "user_limit" && d.userLimit === "docker", paused: !!d.paused && (kind === "restart" || restartStopped(kind, d)), workspace: kind === "user_limit" && /^workspace/.test(d.userLimit ?? ""),signIn, signedOut: kind === "usage_limit" && !d.unreachable && /signed out/.test(d.reason ?? ""), unreachable: kind === "usage_limit" && d.unreachable, develop: kind === "area_lock" && d.areaWait?.areas === "@develop", testSlot: kind === "queued" && !!d.testSlot, restart: restartStopped(kind, d) };
  return {
    kind, status: statusName(kind, facts), help: statusHelp(kind, facts), who, why, action, where: w, until,
    repo: base.repo ?? "", user: "", issue, title: base.title ?? "", runId: base.runId,
    text: sentence(why.replace(/(?<![.!?])[.!?]+$/, ""), say.replace(/(?<![.!?])[.!?]+$/, "")),
    ...(kind === "stopped" && !d.retired && stopRefusal(d.reason) ? { refusedStep: stopRefusal(d.reason) } : {}),
    ...(kind === "one_at_a_time" && d.blockingRun ? { afterRun: d.blockingRun } : {}),
    ...(kind === "area_lock" && d.areaWait?.runId ? { afterRun: d.areaWait.runId } : {}),
    ...(kind === "dependency" ? { blockers: (d.blockers ?? []).map(withBlockerUrl) } : {}),
    ...(d.cause ? { cause: d.cause } : {}),
    ...(d.retired ? { retired: true as const } : {}),
    ...(signIn ? { signIn: true as const } : {}),
    ...(kind === "failed" && d.issueClosed ? { issueClosed: true as const } : {}),
    ...(kind === "failed" && d.splitMade ? { splitMade: d.splitMade } : {}),
    ...(kind === "cancelled" && d.ended ? { ended: true as const } : {}),
    ...(kind === "approval" && d.final ? { final: true as const } : {}),
    ...(kind === "failed" && d.failure ? { failure: d.failure } : {}),
    ...(kind === "failed" && d.asked ? { asked: d.asked } : {}),
    ...(kind === "failed" && d.healing ? { healing: true as const } : {}),
    ...((kind === "monitor_needs_you" || kind === "home_changed") && d.evidence?.length ? { evidence: d.evidence } : {}),
    ...(kind === "monitor_needs_you" && d.stories?.length ? { stories: d.stories } : {}),
    ...(kind === "monitor_needs_you" && d.change ? { change: d.change } : {}),
    ...(kind === "monitor_needs_you" && d.monitor ? { monitor: d.monitor } : {}),
    ...(kind === "decision" && d.refusal && !d.forUser ? { change: d.refusal.command ? `${d.refusal.change}: ${d.refusal.command}` : d.refusal.change, refusal: d.refusal.hash } : {}),
  };
}

/**
 * A Foundry failure for a page that must not show raw reasons (they can hold paths and settings):
 * the reason and the title are left out, the fix and the link stay. Other records are unchanged.
 */
export function briefFailure(n: NextStep): NextStep {
  if (n.kind !== "failed" || n.cause !== "factory") return n;
  const why = "The Foundry failed, not the code";
  const { failure: _failure, ...rest } = n;
  return { ...rest, why, title: "", text: sentence(why, lowerFirst(n.action).replace(/(?<![.!?])[.!?]+$/, "")) };
}

/** The reasons a flow asks for in a comment on the issue. */
export type CommentKind = Extract<NextKind, "questions" | "planner_questions" | "approve_plan" | "approve_split" | "approval">;
export const COMMENT_KINDS: readonly CommentKind[] = ["questions", "planner_questions", "approve_plan", "approve_split", "approval"];

/** The fixed record of a comment kind, without per-run details. */
function commentRecord(kind: CommentKind, { autoDefaults = false }: { autoDefaults?: boolean } = {}): NextStep {
  // issueUrl is set only so "approval" does not fall back to "on the run page"; it never appears in text.
  return nextStep(kind, {}, { watched: true, issueUrl: "issue", autoDefaults });
}

/** The sentence a Foundry comment on an issue ends with: the record's text for an issue that is answered on GitHub, without per-run details (number of questions, approval message). */
export function commentText(kind: CommentKind, o: { autoDefaults?: boolean } = {}): string { return commentRecord(kind, o).text; }

/** One line, no end punctuation. */
const tidy = (t: string) => t.replace(/\s+/g, " ").trim().replace(/(?<![.!?])[.!?]+$/, "");

/**
 * The bold first line of a Foundry comment: what to do when the next move is yours or something
 * is wrong, else that nothing is needed and why. Markdown; print it, never put it in a command.
 */
export function firstLine(n: Pick<NextStep, "who" | "action" | "why">): string {
  if (n.who === "You" || n.who === "Something is wrong") return `**What you need to do:** ${tidy(n.action)}.`;
  const why = lowerFirst(tidy(n.why));
  return why ? `**Nothing needed from you** — ${why}.` : "**Nothing needed from you**";
}

/** firstLine() of the fixed record of a comment kind. */
export function commentFirst(kind: CommentKind, o: { autoDefaults?: boolean } = {}): string { return firstLine(commentRecord(kind, o)); }

/** Comments that report something (plan, result, split, daily report): the fixed first line of each. */
export const REPORT_KINDS = ["info", "merge_pr", "open_pr", "start_coding", "ships", "look", "merge_release", "draft", "start_parts", "fixed", "merge_back", "decided"] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];

const you = (action: string) => ({ who: "You" as const, action, why: "" });
const foundry = (why = "") => ({ who: "Foundry" as const, action: "", why });
const REPORTS: Record<ReportKind, Pick<NextStep, "who" | "action" | "why">> = {
  info: foundry(),
  merge_pr: you("Review and merge the pull request"),
  open_pr: you("Open a pull request from the branch"),
  start_coding: you("Add the code label to start coding"),
  ships: foundry("It goes to main with the release pull request"),
  look: you("Look at the changes"),
  merge_release: you("Merge the release pull request when you like"),
  draft: foundry("It stays a draft until the checks pass"),
  start_parts: you("Start the new issues when you want them built"),
  fixed: foundry("The fix is on main and in develop"),
  merge_back: you("Merge main into develop, because the fix is not there yet"),
  decided: foundry("The Foundry decided these technical questions itself"),
};

/** firstLine() of the fixed record of a report kind. */
export function reportFirst(kind: ReportKind): string { return firstLine(REPORTS[kind]); }

/** The line added to a "not a coding task" comment (FACTORY_PARK_HINT). */
export const PARK_HINT = "Reply **/park** to keep this issue open but out of the build queue, or answer to have it planned again.";

/**
 * Step environment: FACTORY_NEXT_<KIND> and FACTORY_FIRST_<KIND> for every comment kind, plus FACTORY_FIRST_<REPORT> for every report kind and FACTORY_FIRST_NOTHING.
 * `autoDefaults`: the run's watcher answers questions itself, so the question lines say that nothing is needed. The planner's
 * "not a coding task" stop and owner_action questions are never answered that way: FACTORY_FIRST_PLANNER_QUESTIONS_PERSON and FACTORY_NEXT_PLANNER_QUESTIONS_PERSON always ask the person.
 * The same holds for the reliability review's rounds question once the watcher took the recommendation twice in a run (#1896):
 * FACTORY_FIRST_QUESTIONS_PERSON and FACTORY_NEXT_QUESTIONS_PERSON.
 */
export function nextStepEnv({ autoDefaults = false }: { autoDefaults?: boolean } = {}): Record<string, string> {
  return {
    ...Object.fromEntries(COMMENT_KINDS.flatMap((k) => [
      [`FACTORY_NEXT_${k.toUpperCase()}`, commentText(k, { autoDefaults })],
      [`FACTORY_FIRST_${k.toUpperCase()}`, commentFirst(k, { autoDefaults })],
    ])),
    FACTORY_NEXT_PLANNER_QUESTIONS_PERSON: commentText("planner_questions"),
    FACTORY_FIRST_PLANNER_QUESTIONS_PERSON: commentFirst("planner_questions"),
    FACTORY_NEXT_QUESTIONS_PERSON: commentText("questions"),
    FACTORY_FIRST_QUESTIONS_PERSON: commentFirst("questions"),
    ...Object.fromEntries(REPORT_KINDS.map((k) => [`FACTORY_FIRST_${k.toUpperCase()}`, reportFirst(k)])),
    FACTORY_FIRST_NOTHING: firstLine(nextStep("running")),
    FACTORY_PARK_HINT: PARK_HINT,
  };
}

/** The steps at which a run stops to ask the person questions: the planner's (`send_back`, `ask_for_info`) and the reliability review's (`reliability_question`). */
export const QUESTION_STEPS: readonly string[] = ["send_back", "ask_for_info", "reliability_question"];

/** The run stopped at a step that asks the person questions (see QUESTION_STEPS). */
export function asksQuestions(run: Pick<RunSummary, "status" | "reason">): boolean {
  if (run.status !== "stopped") return false;
  const step = stoppedStep(run.reason);
  return step !== undefined && QUESTION_STEPS.includes(step);
}

/** Last "stopped at step" id of a reason, without sub-flow prefix. */
function stoppedStep(reason: string | undefined): string | undefined {
  const m = /stopped at step "((?:[\w-]+\/)*)([\w-]+)"/.exec(reason ?? "");
  return m?.[2];
}

/** What the scheduler knows about a queued job (from Scheduler.queue()). */
export interface QueuedFacts { waitingFor?: string; behindPriority?: boolean; limit?: QueueLimit; capped?: boolean; draining?: boolean; stuck?: boolean; /** A schedule run that waits for the schedule run that is working (one at a time on the machine). */ afterChore?: string }

/** Why a queued job waits: the drain, the run it waits for, a limit, the working schedule run, a helper's cap, no known reason (the queue's watchdog), a bug story ahead, else a free slot. */
export function queuedNext(q: QueuedFacts): { kind: NextKind; data: NextData } {
  if (q.draining) return { kind: "restart", data: { drain: true } };
  if (q.waitingFor) return { kind: "one_at_a_time", data: { blockingRun: q.waitingFor } };
  if (q.limit) return { kind: "user_limit", data: { userLimit: q.limit } };
  if (q.afterChore) return { kind: "one_at_a_time", data: { blockingRun: q.afterChore } };
  if (q.capped) return { kind: "capped", data: {} };
  if (q.stuck) return { kind: "held_unknown", data: {} };
  return { kind: q.behindPriority ? "bug_first" : "queued", data: {} };
}

export interface RunNextOptions extends NextData {
  /** Pending-job info from Scheduler.queue(). */
  queued?: QueuedFacts;
  title?: string;
}

/** The record for a run. Reads `status`, `reason`, `waiting`, `state.next`; never throws on missing parts. */
export function runNextStep(run: RunSummary, o: RunNextOptions = {}): NextStep {
  const v = run.vars ?? {};
  const issue = v.issue && /^\d+$/.test(v.issue) ? Number(v.issue) : undefined;
  const base: NextBase = { repo: v.github_repo ?? run.repo, issue, title: o.title ?? (run.task ?? "").split("\n")[0] ?? "", runId: run.runId };
  const gh = v.github_repo && issue ? `https://github.com/${v.github_repo}/issues/${issue}` : undefined;
  // A closed issue wins over a retired flow: its record carries no flag.
  const closed = !!o.issueClosed && issue !== undefined && run.status !== "running" && run.status !== "succeeded" && !o.queued && !(o.superseded) && !runClosedIssue(run, run.status === "failed");
  const d: NextData = { ...o, retired: o.retired && !closed ? true : undefined, issueUrl: o.issueUrl ?? (o.watched ? gh : undefined), reason: o.reason ?? run.reason, finishedAt: o.finishedAt ?? run.finishedAt ?? run.startedAt };
  const make = (k: NextKind, extra: NextData = {}) => nextStep(k, base, { ...d, ...extra });
  const reason = run.reason ?? "";

  const paused = run.status === "cancelled" && isRestartStop(reason) && isPausedForUpdate(run);
  if (o.queued) { const qn = queuedNext(o.queued); return make(qn.kind, paused && qn.kind === "restart" ? { ...qn.data, paused: true } : qn.data); }
  if (o.superseded && run.status !== "running" && run.status !== "succeeded") return make("superseded");
  if (o.issueClosed && issue !== undefined && run.status !== "running" && run.status !== "succeeded" && !runClosedIssue(run, run.status === "failed")) return make("issue_closed", { issueUrl: o.issueUrl ?? gh });
  switch (run.status) {
    case "succeeded": return o.releaseAt ? make("release") : make("done");
    case "running": {
      const at = run.state?.next ?? "";
      if (o.areaWait && (at === "claim_areas" || (DEVELOP_LOCK_STEPS.includes(at) && o.areaWait.areas === "@develop"))) return make("area_lock");
      return make("running");
    }
    case "waiting": {
      const id = run.waiting?.stepId;
      if (run.flow === "release-daily" && id === FINAL_STEP) return nextStep("approval", { ...base, title: FINAL_TITLE }, { ...d, message: run.waiting?.message, final: true });
      const k: NextKind = id === "approve_plan" ? "approve_plan" : id === "approve_split" ? "approve_split" : "approval";
      return make(k, { message: run.waiting?.message });
    }
    case "cancelled": return make("cancelled", { ended: isStoppedCancel(reason) || undefined, ...(paused ? { paused: true } : {}) });
    case "stopped": {
      // The watcher saw the issue without its trigger label: nothing continues the run, so nobody is asked.
      if (asksQuestions(run) && run.parkedAt) return make("parked");
      // A retired run is not continued by a limit, a answer or a release: only an interruption keeps its own record.
      if (d.retired && !/interrupted/.test(reason)) return make("stopped");
      // A refused command: its text is agent output, so no word in it may pick another kind.
      if (refusedStop(reason)) return make("stopped");
      // a step ran out of time and the Foundry tries again by itself
      if (isTimeLimitStop(reason)) return !o.watched ? make("stopped") : o.pr ? make("release") : make("queued");
      if (isProjectBudgetStop(reason)) return make("project_limit");
      if (isUserBudgetStop(reason)) return make("user_limit", { userLimit: "budget" });
      if (/daily budget/.test(reason)) return make("daily_budget");
      if (/usage limit reached|signed out —/.test(reason)) return make("usage_limit", { unreachable: !/signed out —/.test(reason) && !!run.history?.at(-1)?.unreachable });
      if (/interrupted/.test(reason)) return make("interrupted");
      if (asksQuestions(run)) return make("planner_questions", { questions: o.questions });
      const step = stoppedStep(reason);
      if (step === "wait_for_story") return make("dependency", { blockers: storyBlockers(run) });
      if (step === "wait_for_area") return make("area_lock");
      // The chain tests found no free test slot (#2133): the run waits in the queue, for the watcher to go on with it.
      if (step === TEST_SLOT_WAIT_STEP) return o.watched ? make("queued", { testSlot: true }) : make("stopped");
      if (step?.startsWith("wait_")) return make("release");
      return make("stopped");
    }
    default: {
      const f = classifyFailure(run);
      if (/interrupted/.test(reason)) return make("interrupted", { cause: f.cause });
      // A split that already made new issues is not resumed: it would make them twice.
      const made = splitMade(run);
      const canResume = o.retired || made ? false : o.canResume ?? (run.state ? run.state.next != null : undefined);
      const failure = failureSummary(run, { watched: o.watched, failedLabel: o.failedLabel, canResume, forUser: o.forUser });
      return make("failed", { ...f, canResume, failure, splitMade: made, ...(isEnvironmentFailure(run) ? { environment: true } : {}) });
    }
  }
}

/** The enabled issues watcher that handles a run: same repo, flow and (when the run has one) trigger label. */
export function trackingWatcher<W extends WatcherConfig>(watchers: W[], run: RunSummary): W | undefined {
  const repo = run.vars?.github_repo;
  if (!repo || !run.vars?.issue) return undefined;
  const label = run.vars.trigger_label;
  return watchers.find((w) => w.enabled && w.source === "issues" && w.github_repo === repo && w.flow === run.flow && (!label || w.label === label));
}

/** A run's delivery steps → the flow the schedule watcher runs to release them. */
const RELEASE_PAIRS: { needs: string[]; flow: string }[] = [
  { needs: ["push_develop"], flow: "release-daily" },
  { needs: ["daily_branch", "push"], flow: "daily-pr" },
];
export const RELEASE_FLOWS: readonly string[] = RELEASE_PAIRS.map((p) => p.flow);

/**
 * "HH:MM" of the schedule watcher that releases this run's work. Only a succeeded run waits for a
 * release, and only until a release run has succeeded after it.
 */
export function releaseAtFor(watchers: WatcherConfig[], run: RunSummary, runs: RunSummary[] = []): string | undefined {
  if (run.status !== "succeeded") return undefined;
  const steps = new Set((run.history ?? []).map((h) => h.id));
  const repo = run.vars?.github_repo;
  for (const p of RELEASE_PAIRS) {
    if (!p.needs.every((id) => steps.has(id))) continue;
    const w = watchers.find((x) => x.enabled && x.source === "schedule" && x.flow === p.flow && x.at && x.github_repo === repo);
    if (!w) continue;
    // A local project has no pull request: a daily release that was rejected ("Not yet") also ends succeeded, but it released nothing.
    const local = isLocalRepoName(repo ?? "");
    const released = runs.some((r) => r.flow === p.flow && r.status === "succeeded" && r.vars?.github_repo === repo && (!local || (r.history ?? []).some((h) => h.id === FINAL_MERGE_STEP && h.ok)) && r.startedAt > (run.finishedAt ?? run.startedAt)); // a release that began before the work was pushed missed it
    if (!released) return w.at;
  }
  return undefined;
}

/**
 * The enabled schedule watchers that would release the work of a run, judged by the delivery steps
 * its flow has (not the steps it ran, so it also works for a run that is still going).
 */
export function releaseWatchersFor<W extends WatcherConfig>(watchers: W[], run: RunSummary): W[] {
  const ids = new Set((run.flowDef?.steps ?? []).map((s) => s.id));
  const repo = run.vars?.github_repo;
  if (!repo) return [];
  return RELEASE_PAIRS.filter((p) => p.needs.every((id) => ids.has(id)))
    .flatMap((p) => watchers.filter((w) => w.enabled && w.source === "schedule" && !!w.at && w.flow === p.flow && w.github_repo === repo));
}

/** Does a step id (with optional sub-flow prefix) end in one of `ids`? */
export const stepIs = (id: string | null | undefined, ids: readonly string[]) => !!id && ids.includes(id.split("/").at(-1)!);

/** The issues a run stopped at wait_for_story waits for (also "owner/name#N" ones): the WAITS_FOR line of its newest wait_for_story output. */
function storyBlockers(run: RunSummary): BlockerInfo[] {
  const h = [...(run.history ?? [])].reverse().find((x) => stepIs(x.id, ["wait_for_story"]));
  const r = parseWaitsFor(h?.output ?? "");
  return [...(r?.issues ?? []).map((issue) => ({ issue })), ...(r?.cross ?? []).map((c) => ({ issue: c.issue, repo: c.repo }))];
}

/**
 * A failed run whose `create_split` step made new issues. "all": tools/create-split printed `SPLIT_PARTS:` (every part exists);
 * "some": it printed at least one `#N title` line. Evidence of earlier attempts counts too: a later attempt that failed before
 * making anything does not remove the issues an earlier one made.
 * Runs from before the marker have no `SPLIT_PARTS:` line: then "all" needs every part of the plan (the `### ISSUE n:` headings
 * of a step's output) to be among the `#N title` lines made. This reads the run record only, so the parent's state does not matter.
 */
export function splitMade(run: RunSummary): "all" | "some" | undefined {
  if (run.status !== "failed") return undefined;
  const steps = (run.history ?? []).filter((x) => stepIs(x.id, ["create_split"]));
  if (steps.at(-1)?.ok !== false) return undefined;
  const failed = steps.filter((x) => !x.ok);
  if (failed.some((x) => /^SPLIT_PARTS: #\d+/m.test(x.output ?? ""))) return "all";
  const made = new Set<string>();
  for (const x of failed) for (const m of (x.output ?? "").matchAll(/^#(\d+) \S/gm)) made.add(m[1]!);
  if (!made.size) return undefined;
  const planned = Math.max(0, ...(run.history ?? []).map((h) => (h.output ?? "").match(/^#{2,4}\s*ISSUE\s+\d+\s*:/gim)?.length ?? 0));
  return planned >= 2 && made.size >= planned ? "all" : "some";
}

/**
 * The run closed its issue itself (gitflow report, split, merge): a finished `report`, `merge` or
 * `create_split` step, or one of them as the step that runs next.
 * `finishedOnly`: a failed run's `state.next` is the step that failed, which did not close the issue: only finished steps count.
 */
export function runClosedIssue(run: RunSummary | undefined, finishedOnly = false): boolean {
  if (!run) return false;
  if ((run.history ?? []).some((x) => x.ok && (stepIs(x.id, ["merge", "create_split"]) || (stepIs(x.id, ["report"]) && /closed #\d+/.test(x.output ?? "")) || (stepIs(x.id, ["push_main"]) && /^PUSHED:/m.test(x.output ?? "")) || (stepIs(x.id, ["already_fixed_close"]) && /^FIXED: closed #\d+/m.test(x.output ?? ""))))) return true;
  if (finishedOnly) return false;
  const next = run.state?.next;
  if (stepIs(next, ["merge", "create_split", "already_fixed_close"])) return true;
  if (stepIs(next, ["report"])) {
    const step = (run.flowDef?.steps ?? []).find((x) => x.id === next) as { run?: string } | undefined;
    return /gh issue close|(?:FACTORY|SCF)_TOOLS\}?\/story"? close\b/.test(step?.run ?? "");
  }
  return false;
}
