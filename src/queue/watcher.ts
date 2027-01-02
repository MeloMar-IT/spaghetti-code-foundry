import { existsSync, mkdirSync } from "node:fs";
import type { LocalStoryFacts } from "../stories/local-store.js";
import { join } from "node:path";
import { getRepo } from "../auth/repos.js";
import { watcherOwner } from "../auth/run-owner.js";
import { loadConfig, type Config, type WatcherConfig } from "../config.js";
import { isTimeLimitNote, retryComment, retryNoteMarker } from "../engine/auto-retry.js";
import { OVERRULED_REASON, appendLiveLog, appendLiveLogCheckedAsync, isOverruledStop, isStoppedCancel, liveLogSearchLineAsync, liveLogTailAsync, isProjectBudgetStop, isTimeLimitStop, isUserBudgetStop, loadRun, readLiveLog, runDirOf, runPlace, spentToday, spentTodayBy, spentTodayByProject, type ProjectRef, type RunBrief, type RunSummary } from "../engine/state.js";
import { errorLine, explainError, isRestartStop, isSignInStop } from "../errors.js";
import { activeRefusals, refusalFor, refusalLifted, refusalOf, type ActiveRefusal, type RefusalCheck } from "../governance/refusals.js";
import { signInRetry } from "../auth/ai-sign-in.js";
import { ActorSchema, RepositorySchema } from "../evidence/identity.js";
import { WATCHER_SOURCES, watcherRef } from "../telemetry/envelope.js";
import type { Flow } from "../flow/schema.js";
import { emitLiveTelemetry } from "../telemetry/telemetry.js";
import { loadFlow } from "../flow/load.js";
import { isSkillGapStop } from "../skills/gap-issues.js";
import { commentReads, extraWaitingIssues, EXTRA_READS_PER_CHECK, EXTRA_READ_MEMO_MS, isPaused, openQuestion, questionedDuringRun, steppedAsideFor, waitingLabelOf, waitsAs, type CommentReads } from "./waiting-issues.js";
import { localWatcherProblem } from "../repos/watchers.js";
import { localWatcherConfig, watcherRepoAccess, type WatcherRepoAccess } from "./watcher-local.js";
import { defaultsToNote, isNothingToAnswerNote, isRefusedCommandStop, nothingToAnswerComment, nothingToAnswerMarker, postsFailureComment } from "./blocked-stop.js";
import { commentsAfter, ghActsAsApp, ghJson, isBot, isOpenRestIssue, isOverruleReply, isStatusComment, withGhEnv, type Comment, type Issue, type RestIssue } from "../github.js";
import { storeFor, type BranchMergeState, type StoryStore } from "../stories/store.js";
import { knownIssueState, markIssueCheckFailed, noteIssueState, saveIssueStates } from "../issue-states.js";
import { dependencyTriesFor } from "./dependency-tries.js";
import { dependencyRetryDue, failedIndex, failureSummary, isBaselineStop, safeSentence } from "../failure.js";
import { ENV_RESTART_MAX, baselineSpentSentence, envRestart, envSpentSentence, githubReachable, hasLimitSpentNote, limitSpentComment,limitRestart, restartCause, restartWhy, type EnvRestart } from "./env-restart.js";
import { asksQuestions, countQuestions, firstLine, releaseAtFor, runClosedIssue, LIMIT_RETRY_MS, nextStep, runNextStep, type NextData, type BlockerInfo, type NextKind, type NextStep } from "../next-step.js";
import { flowRetired } from "../run-gate.js";
import { LABEL_WORDS } from "../words.js";
import { RELEASE_BUILD_FLOW, RELEASE_BUILD_SUBMISSION_VAR, RELEASE_BUILD_VAR } from "../release/auto-build.js";
import { AnswerRefused, effectiveVars } from "../engine/runner.js";
import { closedDependencies, DEPS_MARK, dependencies, droppedBlockers, foundryDependsOn, openDependencies, splitDeps, type DoneRule } from "./deps.js";
import { buildLabelFor } from "../monitor/build-label.js";
import { parseInterval } from "./interval.js";
import { dependencyCountedDone, labelCorrected, recordRepair, unreadDependencyCountedDone } from "../monitor/repair-log.js";
import { checkReleaseTags, releaseTagOf, type ReleaseTagEvent } from "./release-tags.js";
import { checkReleaseBuild,inOrder, mainBranchOf, readMain, releaseCheckEvery } from "./release-trigger.js";
import { dockerApiProblem, dockerApiStateFile, fileDockerApiStories, needsDockerApiStory } from "../test-env-story.js";
import { quarantineProblem, upkeepQuarantines } from "../quarantine.js";
import { baseCheckGate, baseCheckLock, newestStopPerCommit } from "./base-check.js";
import { redactText } from "../credentials/redact.js";
import { validCommit } from "../release/build-claims.js";
import { BASE_CHECK_FLOW, BASE_CHECK_VAR, NO_STORY_AUTONOMY, NO_STORY_HOTFIX, checkRed, greenOf, type BaseCheckRun, labelNames as issueLabelNames, readBaseStop, readCommits, redBaseFacts, redComment, redFile, redLine, readRed, runBody, writeRed, stoppedOnRed, storyHeld, judgeStops, type BaseGreen, type BaseStop, type RedResult } from "../red-base.js";
import { hotfixState } from "../engine/guards.js";
import { botPrsSettingOf, watchBotPrs } from "../bot-prs.js";
import { CI_NO_STORY_AUTONOMY, ciWatchFile, watchCi } from "../ci-watch.js";
import { runAutonomyAtStart } from "../governance/run-autonomy.js";
import { autonomyRefuses } from "../governance/autonomy-rules.js";
import { freshIssueList, isTrackingEpic, partOfIssue, readIssueList } from "./issue-list.js";
import type { RepoGhIdentity } from "./gh-identity.js";
import { CrossDeps, unreadNote } from "./cross-deps.js";
import type { Scheduler } from "./scheduler.js";
import { APPROVE_RE } from "../turn-actions.js";
import { bugStoryLive, runIsLive, stampHolds, waitStarts } from "./wait-reason.js";
import { StatusComments } from "./status-comment.js";
import { appBase, appLink } from "../public-url.js";
import { notCodeStop, parkedComment, wantsPark } from "./park.js";
import { branchSourceState, handMergedFile, HandMergeReads, HandMergeRecord, handMergeRevision, handMergeSources, sourceText, type HandMergeFound, type HandMergeSource, type HandMergeState } from "./hand-merged.js";
import { ackedNotPlanned, acceptedComment, codeMerged, findOverrules, FOLLOWUP_SEARCH_LIMIT, followUpComment, followUpSince, hasPlanStep, noteComment, overruleAction, parseOverrule, PLANNED_LINE, plannedKeys, type Overrule } from "./overrule.js";
import { filesToCheck, idleAnswers, openOwnerAsk, OWNER_FILE_MARK } from "./owner-action.js";
import { validBranchName } from "../auth/repo-settings.js";
import { restartInterrupted } from "../engine/running.js";
import { runDriverHolder } from "../engine/run-driver.js";
import { releasedLater, retainedSuccesses, SUPERSEDED_BY } from "../release/superseded.js";
import { RELEASE_FLOWS } from "../next-step.js";
import { interruptedLockKey } from "./interrupted-runs.js";
import { checkFixCommands } from "./pr-fix-watch.js";
import { checkReviewFeedback, recoverPostedKinds, type FeedbackMark } from "./pr-feedback-watch.js";
import type { FeedbackProgress } from "./pr-feedback-progress.js";
import { foldAcceptanceRun, foldObservedOutcomes } from "../repos/review-acceptance.js";
import { FixBacklogFile, prFixBacklogFile, type FixBacklog } from "./pr-fix-backlog.js";
import { JIRA_TRACKER, LINEAR_TRACKER, trackerLockKey, type JiraApproveTarget, type JiraPerson, type Tracker } from "./jira-replies.js";
import { noteLock } from "./jira-notes.js";
import { JiraPostLog, type JiraDiscovery, checkJira, openTrackerPostLog, trackerRunSource, trackerRuns, trackerTrigger } from "./jira-watch.js";
import { suppliedWorkSource } from "../work-sources/contract.js";
import { type WorkFailure, type WorkListPosition, checkWorkSource, openWorkPostLog, workLockKey, workPostsFile, workRunSource, workRuns } from "./work-source-watch.js";
import { fixSource } from "../review/pr-fix.js";
import { PostResumeStarts, postResumesFile } from "./pr-review-resumes.js";
import { RetryAsks, retryAsksFile, retryLabelsSay, sweepRetryAsks, type RetryLabels } from "./retry-asks.js";
import { MAX_POST_RESUME_STARTS, POST_STEP, postResumeCountFate, pullsToLookUp, type CountedRun, type OpenHeads, budgetStoppedReview, failedRunsForHead, postAttempts, postRecovery, headNeedsRun, nextReviewPage, resumeKey, reviewCandidate, reviewLimitReason, reviewListComplete, reviewSource, reviewsToday, reviewsToResume, shouldReview, type ReviewHistoryEntry, type StoppedReview } from "./pr-review-watch.js";
import { closedMark, noteSeenClosed, seenClosedAfter } from "./closed-seen.js";
import { cancelledForGood, isBusyLabel, jobLabel, labelFor, labelLies, labelNames, lockedLabelFix, STATUS_LABELS, type JobState, type LabelKey, type LabelNames } from "./status-labels.js";
import { holdsFeature, isReliabilityWork, reliabilityEpics, type RepoBudget } from "../reliability/budget.js";
import { compareCodeUnits } from "../code-unit-order.js";

export { STATUS_LABELS, labelNames, labelLies };

/**
 * The failure comment on an issue: what to do first, then what happened and why, then the raw text under Details.
 * `factoryWhat` (the record's "The Foundry failed, not the code: …") is set when the Foundry itself failed:
 * the first line says so and it replaces the What and Why lines.
 */
export function failureComment(s: RunSummary, next: NextStep, appUrl?: string): string {
  const runLink = appLink(appUrl, `#/runs/${s.runId}`);
  const factory = next.cause === "factory";
  const e = explainError(s.reason);
  const sum = next.failure ?? failureSummary(s, { watched: true });
  const hist = Array.isArray(s.history) ? s.history : [];
  const failed = hist[failedIndex(hist)];
  const tail = (failed?.output || failed?.error || "").trim().slice(-3000);
  const raw = [e.detail, tail].filter(Boolean).join("\n\n");
  return [
    firstLine(next),
    "",
    factory ? "🤖 **Spaghetti Code Foundry** itself failed on this issue, not the code." : "🤖 **Spaghetti Code Foundry** could not finish this issue.",
    "",
    `- **What happened:** ${sum.what.replace(/(?<![.!?])[.!?]+$/, "")}.`,
    `- **Why:** ${sum.why}`,
    `- **Kind of problem:** ${sum.kind}`,
    `- **Already tried:** ${sum.tried.replace(/(?<![.!?])[.!?]+$/, "")}.`,
    ...(runLink ? [`- **Run:** [run \`${s.runId}\`](${runLink}) in the Foundry app`] : []),
    ...(sum.byModel ? ["", "_(A model read the output of the failing step to write the Why line. It can be wrong; the raw text is under Details.)_"] : []),
    "",
    "**Your options**",
    ...sum.options.map((o) => `- ${o}`),
    failed ? `\nLast failing step: \`${failed.id}\`${failed.visit > 1 ? ` (attempt ${failed.visit})` : ""}` : "",
    raw ? `\n<details><summary>Details</summary>\n\n\`\`\`\n${raw.replace(/`{3,}/g, (m) => "ˋ".repeat(m.length))}\n\`\`\`\n</details>` : "",
    `\n<!-- claude-factory run=${s.runId} -->`,
  ].join("\n");
}

/** Flow each source runs when the watcher doesn't name one. */
export const DEFAULT_FLOWS: Partial<Record<WatcherConfig["source"], string>> = {
  issues: "issue-gitflow",
  schedule: "release-daily",
  "pr-review": "pr-review",
  jira: "jira-story",
  linear: "jira-story", // its steps take the task from $FACTORY_TASK, so the Jira story flow fits (#1747)
  "work-source": "jira-story", // its steps take the task from $FACTORY_TASK, so they fit any work source (#1967)
  // pr-feedback and ci-failures have no shipped flow any more: such a watcher names its own.
};

/** The flow a watcher runs: the one it names, or the source's own for "default" (the schema default). */
export function watcherFlowName(cfg: Pick<WatcherConfig, "flow" | "source">): string {
  if (cfg.flow !== "default") return cfg.flow;
  const f = DEFAULT_FLOWS[cfg.source];
  if (!f) throw new Error(`a ${cfg.source} watcher must name its flow (there is no default for it)`);
  return f;
}

/**
 * The flow a watcher runs, loaded the way a run loads it ("default" is the flow of its source). Throws when it cannot be loaded.
 * The source is checked here: the settings checks call this with settings that did not pass the schema.
 */
export function loadWatcherFlow(w: { flow: string; source: string }, repo: string): Flow {
  if (w.flow !== "default") return loadFlow(w.flow, repo).flow;
  const source = WATCHER_SOURCES.find((s) => s === w.source);
  if (!source) throw new Error("unknown watcher source: there is no default flow for it");
  return loadFlow(watcherFlowName({ flow: w.flow, source }), repo).flow;
}

export { parseInterval } from "./interval.js";

/** Pages of 100 open pull requests that a pr-review check reads (the oldest first). */
const REVIEW_PAGES = 10;
/** Tickets a signed webhook may have waiting for the next check of one watcher (#1751). */
export const MAX_PENDING_TICKETS = 20;

/** The newest run per issue or pull request number. */
type LatestRuns = Pick<Map<string, RunSummary>, "get" | "has">;

export interface WatcherDeps {
  /** The Foundry account a Jira account id is mapped to (#1948). Without it a Jira watcher takes no replies as answers. */
  jiraPerson?: (accountId: string) => JiraPerson | undefined;
  /** The Foundry account a Linear user id is mapped to (#1747). Without it a Linear watcher takes no replies as answers. */
  linearPerson?: (userId: string) => JiraPerson | undefined;
  /** Whether a Foundry account may answer a run as its owner, with the right checks (#1747). Without it a Linear watcher takes no answers. */
  linearMayAnswer?: (userId: string, t: JiraApproveTarget) => Promise<boolean>;
  /** The config, read at use (a policy refusal is checked against it). Default: the config file. */
  config?: () => Config;
  /** Is the hotfix path switched on (hotfix_to_main)? Stories with a hotfix label are then not held by a red base branch. */
  hotfixToMain?: () => boolean;
  scheduler: Scheduler;
  runsDir: string;
  /** Local dir used to look up flows by name. */
  repo: string;
  dailyBudget?: () => number | undefined;
  /** Is this running run waiting for a code area? (reads the step log) */
  areaWait?: (run: RunSummary) => { runId: string; areas: string } | undefined;
  log: (msg: string) => void;
  /** Shared by the watchers of one repository (the manager sets it). */
  statusComments?: StatusComments;
  /** True: another install works on this repository, so this check does nothing (#1044). */
  otherInstall?: () => Promise<boolean>;
  /** server.public_url, read at use; links in the failure comment. */
  publicUrl?: () => string | undefined;
  /** Every watcher's config, to find the scheduled release of a finished run. */
  watchers?: () => WatcherConfig[];
  /** The other watchers and what their last check saw (the manager sets it). */
  peers?: () => { watcher: WatcherConfig; status: WatcherStatus; issues: TrackedIssue[] }[];
  /** Called after every check, good or failed (the monitor's request-limit reading). A rejection is ignored. */
  afterCheck?: () => Promise<void> | void;
  /** A check that looked at this webhook ticket ended well (#1751). Must not throw. */
  ticketDone?: (ticket: string) => void;
  /** The sign-in of the watcher's repository (stored watchers); without it the watcher uses the host's `gh` login. */
  gh?: RepoGhIdentity;
  /** The sign-in of another stored repository, for cross-repository dependencies; without it their issues cannot be read. */
  repoGh?: (repoId: string) => RepoGhIdentity;
  /** Is every unknown skill of a skill-gap stop in the catalogue now? Without it, such a run is never resumed here. */
  skillReady?: (run: RunSummary) => boolean;
  /** May a run that stopped for the AI sign-in go on now? Default: `signInRetry`. */
  signInReady?: (run: RunSummary) => boolean;
  /** The error budget of this repository (#1032): when it is spent, reliability work goes first. No answer: the normal order. */
  budget?: (repo: string) => Promise<RepoBudget | undefined>;
  /** The clock for the restart after a failure of the environment (ms). Default: Date.now. */
  now?: () => number;
  /** The waits before the restarts after a failure of the environment (ms). Default: 5, 15 and 45 minutes. */
  envBackoffMs?: readonly number[];
  /** Can GitHub be reached? Asked before a restart: when not, the restart waits and no try is used up. Default: a connection to github.com. */
  reachable?: () => Promise<boolean>;
  /** Is the run container service answering again (asked fresh)? Without it, a run that failed on it is never resumed here. */
  containersUp?: () => Promise<boolean>;
}

/** The failure times kept per run of failed checks: the watcher-error limit is at most 1000 checks, so one more than that. */
export const MAX_ERROR_TIMES = 1001;

export interface WatcherStatus {
  id: string;
  lastTick?: string;
  /** End of the last check that finished without an error. */
  lastOk?: string;
  /** When the watcher was started (for the stale check, before its first check). */
  startedAt?: string;
  nextTick?: string;
  lastError?: string;
  lastActions: string[];
  /** The monitor: what waits or is wrong with its bug stories, in plain sentences (rebuilt every check). */
  notes?: string[];
  /** Why issues with the trigger label are not being started right now (rebuilt every check). */
  holds?: Hold[];
  /** Since when the checks fail (kept while they keep failing). */
  errorSince?: string;
  /** How many checks in a row failed (kept while they keep failing). */
  errorCount?: number;
  /** When each of the checks in a row failed, oldest first (at most MAX_ERROR_TIMES; #1989: the watcher-error threshold time). */
  errorAts?: string[];
  /** The pull request that pauses new work (pause_while_pr_open). */
  pausedBy?: { number: number; url?: string; title?: string; createdAt?: string };
}

export interface Hold {
  issue?: number;
  title?: string;
  /** The record's one sentence. */
  reason: string;
  /** Link to what it waits for (e.g. the release pull request). */
  url?: string;
  next: NextStep;
  /** A time from GitHub (comment, pull request); the same after a restart. */
  since?: string;
  /** When this server first saw the hold; starts again after a restart. */
  seen?: string;
  /** Since when this server saw the story held, whatever the kind (long-wait). */
  waiting?: string;
  /** Built from the label alone: the comments could not be read in this check. */
  byLabel?: true;
}

/** An issue a story waits for: of this repository, or of another one (`repo`, "owner/name"). */
type BlockerRef = { issue: number; repo?: string; notPlanned?: true; noSignIn?: true };

/** A hold carries its record; reason and url come from it. */
export function toHold(next: NextStep): Hold {
  return { issue: next.issue, title: next.title || undefined, reason: next.text, url: next.where.url, next };
}

/** Hold kinds that keep a bug story from going: it cannot take a code area while one of them holds (#2176). */
const CANNOT_GO_KINDS: ReadonlySet<string> = new Set(["dependency", "usage_limit", "daily_budget", "user_limit", "project_limit", "sign_in", "capped", "parked"]);

/** Every non-excluded issue a tick saw. */
export interface TrackedIssue {
  issue: number; title: string; runId?: string; done?: boolean;
  /** A bug story: it goes before other stories. */
  priority?: boolean;
  /** When the issue was created (GitHub). */
  createdAt?: string;
  /** Priority only: the run that holds the code area this story waits for. */
  claims?: string;
  /** The status label has not fitted the newest run for `checks` checks in a row (for the monitor). `label` is the key, e.g. "working". */
  labelOff?: { checks: number; label: string; run: string };
  /** Listed only because of its waiting label (not in the trigger list): never changed. */
  extra?: true;
  /** Its job is queued: since when the story was held before that (long-wait). */
  waiting?: string;
  /** `waiting` came from a wait that long-wait judges. `false`: it is not carried on. Unset (older state): carried on. */
  waitingJudged?: boolean;
  /** A line for the status comment: why the story started although a dependency could not be read. */
  note?: string;
}

/** Does the issue carry one of the priority labels? GitHub label names ignore case. */
export function goesFirst(issue: { labels: { name: string }[] }, labels: string[]): boolean {
  const want = new Set(labels.map((l) => l.trim().toLowerCase()).filter(Boolean));
  return want.size > 0 && issue.labels.some((l) => want.has(l.name.trim().toLowerCase()));
}

const firstMeta = (first?: { storyAt?: string; outsideShare?: boolean }) =>
  first ? { priority: true, ...(first.storyAt ? { storyAt: first.storyAt } : {}), ...(first.outsideShare ? { outsideShare: true } : {}) } : {};

/** The hidden mark of a `/defaults` comment the watcher wrote itself (auto_defaults), and how many it writes per issue. */
export const AUTO_DEFAULTS_MARK = "<!-- spaghetti-code-foundry auto-defaults -->";
export const AUTO_DEFAULTS_MAX = 2;

/** owner_action questions that wait for a file: how often a found file resumes one issue, and the limits of the file checks per check. */
const OWNER_FILE_MAX = 2;
const FILE_CHECKS_PER_TICK = 20;
const FILE_CHECK_MS = 30_000;
/** Reading pull requests and branches for hand merges (#1679): one read, and all reads of one check. */
const HAND_MERGE_READ_MS = 20_000;
const HAND_MERGE_MS = 60_000;
/** Time limit of one permission lookup and of one ack or note post for an /overrule. */
const OVERRULE_GH_MS = 30_000;
/** The limit of the label write that corrects a finished run's label while another story holds the lock. */
const LABEL_FIX_MS = 30_000;
const NOTE_WRITE_MS = 30_000;
/** What `correctStatusLabel` did; "possible": a dry look found something to correct. */
export type LabelCorrection = "done" | "not-done" | "unconfirmed" | "not-needed" | "refused" | "possible";

/** Thrown by the guard of a label write when the issue was seen closed while the write waited (#1337); never leaves the watcher. */
class ClosedMeanwhile extends Error {
  constructor() { super("the issue was closed meanwhile"); }
}
/** When the cap was reached at the last check, an issue checked within this time waits its turn, so later issues get checked too. */
const FILE_RECHECK_MS = 5 * 60_000;

export { steppedAsideFor };

/** Usage limits reset after a while; try a limited run again at most every 30 minutes. */
export { LIMIT_RETRY_MS };
function retryLimitAfter(s: RunSummary): boolean {
  return Date.now() - new Date(s.finishedAt ?? s.startedAt).getTime() >= LIMIT_RETRY_MS;
}

/** Direct confirmations (gh issue view) per check that an issue lost its trigger label, and how long a "no" is remembered. */
const PARK_CHECKS_PER_TICK = 10;
const PARK_RECHECK_MS = 10 * 60_000;
/** How long an issue whose comment read timed out is listed from its label before it is read again. */
const SLOW_READ_MS = 10 * 60_000;

/** The label part of an activity line: it says the label was set only when the write worked. */
export function labelNote(label: string | undefined, set: boolean): string {
  return `label → ${label ?? "none"}${set ? "" : " not written (the next check tries again)"}`;
}

/** Why a label write failed, in one line. A `gh` that was stopped at its time limit says so. */
export function labelWriteError(e: unknown, timeoutMs: number | undefined): string {
  const err = typeof e === "object" && e !== null ? (e as { killed?: unknown; message?: unknown }) : undefined;
  if (err?.killed === true && timeoutMs !== undefined) return `gh did not answer within ${Math.max(1, Math.round(timeoutMs / 1000))} s`;
  return errorLine(typeof err?.message === "string" ? err.message : String(e));
}

/** The watcher's log line for a run that ended. `why`: the explained reason, when one is shown. */
export function finishedLine(issue: number, run: Pick<RunSummary, "status" | "reason" | "totalCostUsd">, label: string | undefined, why?: string, labelSet = true): string {
  const end = `$${run.totalCostUsd.toFixed(3)} · ${labelNote(label, labelSet)}`;
  if (run.status === "cancelled" && isRestartStop(run.reason)) return `#${issue} → stopped for an update or a restart; it goes on after the restart · ${end}`;
  return `#${issue} → ${run.status}${why ? ` (${why})` : ""} · ${end}`;
}

/** The account whose limits a watcher's work counts for. */
export const watcherAccount = (cfg: WatcherConfig): string | undefined => (cfg.repoId !== undefined ? cfg.ownerId : watcherOwner(cfg.owner));

/** False when the owner's daily budget is used up. True without an owner or a cap. */
export function accountBudgetLeft(scheduler: Pick<Scheduler, "userDailyBudget">, runsDir: string, owner?: string): boolean {
  if (!owner) return true;
  const cap = scheduler.userDailyBudget(owner);
  return cap === undefined || spentTodayBy(runsDir, owner) < cap;
}

/** False when the project reached its daily cap (#792). True without a project or a cap. */
export function projectBudgetLeft(scheduler: Pick<Scheduler, "projectDailyBudget">, runsDir: string, project: ProjectRef | undefined, owner?: string): boolean {
  if (!project) return true;
  const cap = scheduler.projectDailyBudget(project, owner);
  return cap === undefined || spentTodayByProject(runsDir, project) < cap;
}

/** Minutes since midnight in a time zone (default: this machine's). */
export function minutesNow(timeZone?: string, now = new Date()): { day: string; minutes: number } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(now).map((p) => [p.type, p.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

/** A base-check run as the watcher keeps it: where it is, which branch it tested, which commit (when it has one) and its stop (when it failed there). */
interface BaseCheckIndexed { runId: string; dirName: string; branch: string; commit?: string; stop?: BaseStop }

/** Polls one GitHub repo and turns tickets / PR comments into runs. */
export class Watcher {
  status: WatcherStatus;
  /** Issues the last tick saw (for the next-step records). */
  tracked: TrackedIssue[] = [];
  /** Per issue: in how many checks in a row its label did not fit its newest run. */
  private labelOff = new Map<number, number>();
  private timer?: NodeJS.Timeout;
  private ticking = false;
  /** Refused runs this process resumed after the refusal was lifted (#922). */
  private readonly liftedTried = new Set<string>();
  private tickToken = 0;
  /** A check that takes longer is given up, so "Check now" and the next check work again (gh has no timeout). */
  checkTimeoutMs = 10 * 60_000;
  /** Time limit of one comment read. */
  commentReadMs = 15_000;
  /** Time limit of every label write in an issue's label order (#1255, #1384). */
  labelFixMs = LABEL_FIX_MS;
  /** How long the write of the used-up usage limit comment may take. */
  noteWriteMs = NOTE_WRITE_MS;
  /** Runs whose used-up usage limit comment the issue shows. In memory only: the issue's comments are the record. */
  private limitNoted = new Set<string>();
  /** Runs whose used-up usage limit comment is being written: a later check does not write it a second time. */
  private limitPosting = new Set<string>();
  /** Runs whose "nothing to answer" note the issue shows, and those being written. In memory only: the issue's comments are the record. */
  private nothingNoted = new Set<string>();
  private nothingPosting = new Set<string>();
  /** Time all comment reads of one check share. */
  commentBudgetMs = 120_000;
  /** Issues whose comment read used its whole time limit, and until when they are not read again. */
  private slowUntil = new Map<number, number>();
  /** Pages of 100 issues the issue list read takes at most per check. */
  issueListPages = 20;
  /** Pages of the waiting-label query, per label, taken at most per check when the issue list is cut. */
  waitingListPages = 10;
  private waitingPages = new Map<string, Map<number, RestIssue[]>>();
  private waitingCursor = new Map<string, number>();
  /** Comment reads of needs-info extras: when, whether it worked, and the open question. */
  private readMemo = new Map<number, { at: number; ok: boolean; open?: { questions: number; since?: string } }>();
  /** /overrule: per issue, the updatedAt of the last check that handled its overrules completely. */
  private overruleSeen = new Map<number, string>();
  private handMergeReads = new HandMergeReads();
  private handMergeRecord?: HandMergeRecord;
  /** /overrule: per comment key, may its author overrule? At most 5000 entries. */
  private overrulePerm = new Map<string, "ok" | "denied">();
  /** /overrule: acks posted whose run is not submitted yet, per issue (at most 5000 issues); rebuilt from GitHub and the run log when lost. */
  private overruleAcked = new Map<number, Overrule[]>();
  /** /overrule: comment keys whose ack or note is being posted right now (a given-up check may still be posting). */
  private overruleInFlight = new Set<string>();
  private kickAgain = false;
  /** Set when the base-check gate saw a red commit: the next red check reads the head even without new evidence. */
  private redUrgent = false;
  /** The last problem of the release tags, so the same one is said once. */
  private tagProblem?: string;
  private setupDone = false;
  private stopped = false;
  /** Stopped for good (changed or removed): a check that is still running starts nothing more. */
  private retired = false;
  /** Per stopped or cancelled run (folder@file time): may it be parked? Saves loading the same run.json every check. */
  private parkEligible = new Map<string, boolean>();
  /** Issues confirmed as not parked, with the time: not asked again for a while. */
  private parkNegative = new Map<number, number>();
  /** Runs whose end will set the label (so a run is waited for once). */
  private waitingFor = new Set<string>();
  /** The sign-ins of other repositories whose issues a story depends on, per record id; removed when the watcher stops and no check runs. */
  private otherIds = new Map<string, RepoGhIdentity>();
  /** Checks that are running now (a check given up by its timeout runs on until it ends). */
  private checksRunning = 0;
  private crossDeps?: CrossDeps;
  /** Per story: why it counts a dependency as done that could not be read (shown in its status comment). */
  private unreadNotes = new Map<number, string>();

  private L: LabelNames;
  private allStatus: string[];
  private statusComments: StatusComments;

  private access: WatcherRepoAccess;

  constructor(public cfg: WatcherConfig, private d: WatcherDeps) {
    this.cfg = cfg = localWatcherConfig(cfg);
    this.access = watcherRepoAccess(cfg.github_repo);
    this.status = { id: cfg.id, lastActions: [] };
    this.L = labelNames(cfg);
    this.allStatus = Object.values(this.L);
    this.statusComments = d.statusComments ?? new StatusComments(cfg.github_repo, (m) => d.log(`[${cfg.id}] ${m}`), { gh: d.gh, publicUrl: d.publicUrl });
    if (cfg.source === "issues" && cfg.status_comment) this.statusComments.expect(cfg.id);
  }

  private get repo() {
    return this.cfg.github_repo;
  }

  /** The stories of this watcher's repository; each call runs in the caller's gh session. */
  private get store(): StoryStore {
    return storeFor(this.repo);
  }

  private flowName() {
    return watcherFlowName(this.cfg);
  }

  start() {
    this.stopped = false;
    this.status.startedAt = new Date().toISOString();
    const loop = async () => {
      await this.tick();
      if (this.stopped) return;
      let every: number;
      try {
        every = releaseCheckEvery(this.cfg, parseInterval(this.cfg.every));
      } catch {
        return; // tick() reported the invalid interval as the watcher's error
      }
      this.status.nextTick = new Date(Date.now() + every).toISOString();
      this.timer = setTimeout(loop, every);
    };
    void loop();
  }

  /**
   * Stop polling. Runs keep going; their labels are reconciled on the next start. With `retire` a check that is
   * running now also starts nothing more (the watcher was changed or removed).
   */
  stop(retire = false) {
    this.stopped = true;
    if (retire) this.retired = true;
    clearTimeout(this.timer);
    this.status.nextTick = undefined;
    if (!this.checksRunning) this.disposeOthers();
  }

  /** Removes the sign-ins of other repositories (a running check still uses them: then it does this when it ends). */
  private disposeOthers() {
    for (const id of this.otherIds.values()) id.dispose();
    this.otherIds.clear();
  }

  private otherIdentity(repoId: string): RepoGhIdentity | undefined {
    if (!this.d.repoGh) return undefined;
    let id = this.otherIds.get(repoId);
    if (!id) this.otherIds.set(repoId, (id = this.d.repoGh(repoId)));
    return id;
  }

  /** Issues of other repositories a story depends on (one reader per watcher: what is done stays known). */
  private get cross(): CrossDeps {
    return (this.crossDeps ??= new CrossDeps({
      selfRepo: this.repo,
      owner: watcherAccount(this.cfg),
      rule: () => this.doneRule(),
      identity: (id) => this.otherIdentity(id),
      selfIdentity: () => this.d.gh, // owned by the caller: not disposed with the others
      act: (m) => { if (!this.status.lastActions.some((a) => a.endsWith(m))) this.act(m); },
      warn: (m) => this.d.log(`[${this.cfg.id}] ! ${m}`),
      knownState: (repo, n) => this.storedState(repo, n),
    }));
  }

  /** The state of an issue of another repository in its stored issue list; only when a watcher of this account watches that repository. No GitHub call. */
  private storedState(repo: string, n: number): { closed: boolean; at: string } | undefined {
    const account = watcherAccount(this.cfg);
    const peer = this.d.peers?.().find((p) => p.watcher.github_repo.toLowerCase() === repo.toLowerCase() && watcherAccount(p.watcher) === account);
    if (!account || !peer) return undefined;
    const list = readIssueList(peer.watcher.github_repo);
    const rec = list?.issues.find((i) => i.number === n);
    return list && rec ? { closed: rec.state === "closed" && rec.stateReason !== "not_planned", at: list.readAt } : undefined;
  }

  private act(msg: string) {
    this.d.log(`[${this.cfg.id}] ${msg}`);
    this.status.lastActions = [`${new Date().toLocaleTimeString()} ${msg}`, ...this.status.lastActions].slice(0, 20);
  }

  private async setup() {
    if (this.setupDone) return;
    await this.access.check();
    if (this.cfg.source === "issues") {
      const review = this.cfg.vars.review_plan_label ?? "";
      const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase(); // GitHub label names ignore case
      const both = same(review, this.cfg.label); // one label starts the work and asks for a plan check
      await this.store.ensureLabel(this.cfg.label, "c2410c", both ? LABEL_WORDS.triggerReview : LABEL_WORDS.trigger);
      for (const [k, l] of Object.entries(STATUS_LABELS)) await this.store.ensureLabel(this.L[k as LabelKey], l.color, l.description);
      if (review.trim() && !both) {
        if (this.allStatus.some((s) => same(s, review))) this.act(`label ${review} is the review label and a status label — it keeps the status description`);
        else await this.store.ensureLabel(review, "0e7490", LABEL_WORDS.review);
      }
    }
    loadFlow(this.flowName(), this.d.repo); // fail early on a missing flow
    this.setupDone = true;
  }

  /** True while a check runs, also one that was given up by its timeout: it may still write. */
  busy(): boolean {
    return this.ticking || this.checksRunning > 0;
  }

  /** Check now (e.g. a run just finished): no human needed means no waiting for the next interval. */
  kick(ticket?: string): boolean {
    if (this.stopped) return false;
    if (ticket !== undefined) {
      if (!this.pendingTickets.has(ticket) && this.pendingTickets.size >= MAX_PENDING_TICKETS) return false;
      this.pendingTickets.set(ticket, ++this.ticketCalls);
    }
    if (this.ticking) this.kickAgain = true;
    else void this.tick();
    return true;
  }

  /**
   * Issue numbers a signed webhook (#1751) named, each with the number of its newest call. A ticket stays here until a whole check that
   * took it has ended well and the ticket is not needed any more (see `keepTickets`). At most MAX_PENDING_TICKETS.
   */
  private pendingTickets = new Map<string, number>();
  private ticketCalls = 0;
  /** The pending tickets the running check looks at. One that is still needed is taken out, so it stays pending. */
  private takenTickets = new Map<string, number>();

  /** The check ended well: the tickets still taken are done, except those named again since it began. */
  private settleTickets() {
    for (const [ticket, call] of this.takenTickets) {
      if (this.pendingTickets.get(ticket) !== call) continue;
      this.pendingTickets.delete(ticket);
      this.d.ticketDone?.(ticket);
    }
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    const token = ++this.tickToken;
    const checkStartedAt = Date.now();
    let timer: NodeJS.Timeout | undefined;
    let looked = false; // false while another install does the work: the tickets wait
    this.takenTickets = new Map(this.pendingTickets);
    try {
      await Promise.race([
        this.asRepo(async () => {
          if (await this.d.otherInstall?.()) return;
          await this.check(token, checkStartedAt);
          looked = true;
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            this.tickToken++; // the check that was given up must not write anything more
            reject(new Error(`the check took longer than ${Math.round(this.checkTimeoutMs / 1000)}s and was given up`));
          }, this.checkTimeoutMs);
        }),
      ]);
      if (token === this.tickToken) {
        if (looked && !this.stopped) this.settleTickets();
        this.status.lastError = undefined;
        this.status.errorSince = undefined;
        this.status.errorCount = undefined;
        this.status.errorAts = undefined;
        this.status.lastOk = new Date().toISOString();
        emitLiveTelemetry("watcher", "watcher.checked", { ...this.teleLabels(), durationMs: Math.max(0, Date.now() - checkStartedAt), outcome: "ok" });
      }
    } catch (e) {
      emitLiveTelemetry("watcher", "watcher.failed", { ...this.teleLabels(), durationMs: Math.max(0, Date.now() - checkStartedAt), outcome: "failed" });
      this.status.lastError = errorLine((e as Error).message);
      this.status.errorSince ??= new Date().toISOString();
      this.status.errorCount = (this.status.errorCount ?? 0) + 1;
      // The real time of each failure: a kicked check or a slow one does not come at the watcher's interval (#1989).
      this.status.errorAts = [...(this.status.errorAts ?? []), new Date().toISOString()].slice(0, MAX_ERROR_TIMES);
      this.d.log(`[${this.cfg.id}] ! ${this.status.lastError}`);
    } finally {
      clearTimeout(timer);
      this.status.lastTick = new Date().toISOString();
      try {
        await withGhEnv(undefined, () => this.d.afterCheck?.());
      } catch {
        // the hook must not change the outcome of a check
      }
      this.ticking = false;
      if (this.kickAgain && !this.stopped) {
        this.kickAgain = false;
        setTimeout(() => void this.tick(), 0);
      }
    }
  }

  /** Runs `fn` as the watcher's repository (its token or app); rejects with a plain sentence when there is no sign-in. The host login without one. */
  private async asRepo<T>(fn: () => Promise<T>): Promise<T> {
    const s = await this.d.gh?.prepare();
    return withGhEnv(s, fn);
  }

  /** One check; throws when it fails. */
  private async check(token: number, checkStartedAt: number) {
    this.checksRunning++;
    try {
      await this.checkNow(token, checkStartedAt);
    } finally {
      this.checksRunning--;
      if (this.stopped && !this.checksRunning) this.disposeOthers();
    }
  }

  private async checkNow(token: number, checkStartedAt: number) {
    parseInterval(this.cfg.every);
    const needsGitHub = this.access.local ? localWatcherProblem(this.cfg) : undefined;
    if (needsGitHub) throw new Error(needsGitHub);
    await this.setup();
    if (token === this.tickToken) this.resumeInterrupted();
    if (this.cfg.source === "issues") await this.tickIssues(token, checkStartedAt);
    else if (this.cfg.source === "pr-feedback") await this.tickPrs();
    else if (this.cfg.source === "ci-failures") await this.tickCi();
    else if (this.cfg.source === "pr-review") await this.tickPrReviews(token);
    else if (this.cfg.source === "jira") await this.tickTracker(JIRA_TRACKER, token, checkStartedAt);
    else if (this.cfg.source === "linear") await this.tickTracker(LINEAR_TRACKER, token, checkStartedAt);
    else if (this.cfg.source === "work-source") await this.tickWorkSource(token);
    else await this.tickSchedule(token);
  }

  /** The interruptions (run id and end time) this watcher queued a resume for: a resume that cannot start is not queued again and again. */
  private resumedInterruptions = new Set<string>();

  /**
   * Resumes the runs of this watcher that a restart or the end of their process interrupted, the oldest first (not issue
   * runs, see interruptedLockKey). A release run that a later release already did is archived as superseded instead;
   * that is checked here, just before the resume, so it does not matter what else has run before.
   */
  private resumeInterrupted(): void {
    let retained: ReturnType<typeof retainedSuccesses> | undefined;
    const prefix = `watcher ${this.cfg.id} `;
    const sch = this.d.scheduler;
    for (const b of sch.briefs().reverse()) {
      if (!b.interrupted || b.archived || !b.source?.startsWith(prefix)) continue;
      try {
        if (sch.isActive(b.runId) || sch.isQueued(b.runId)) continue;
        sch.markInterrupted(b.runId); // still stored as running: save it first (a live run is left alone)
        const run = sch.get(b.runId);
        if (!run || !restartInterrupted(run) || run.archivedAt || run.vars?.github_repo !== this.repo || flowRetired(run)) continue;
        const lockKey = interruptedLockKey(this.cfg.id, this.repo, run);
        if (!lockKey) continue;
        if (RELEASE_FLOWS.includes(run.flow) && releasedLater(run, [...sch.briefs(), ...(retained ??= retainedSuccesses(this.d.runsDir))])) {
          if (sch.setArchived(run.runId, true, SUPERSEDED_BY) === "done") this.act(`run ${run.runId} was interrupted and a later ${run.flow} run succeeded → archived as superseded`);
          continue;
        }
        const key = `${run.runId}|${run.finishedAt}`;
        if (this.resumedInterruptions.has(key) || sch.isLocked(lockKey) || !this.budgetLeft() || !this.budgetLeftFor(run.owner) || !this.projectLeftNow()) continue;
        this.queue({ kind: "resume", runId: run.runId }, { lockKey, source: run.source });
        this.resumedInterruptions.add(key);
        this.act(`run ${run.runId} was interrupted → resuming it`);
      } catch (e) {
        this.d.log(`[${this.cfg.id}] ! could not resume interrupted run ${b.runId}: ${errorLine((e as Error).message)}`);
      }
    }
  }

  /** Latest run per issue/PR number for this repo (newest first in the list). */
  /**
   * A run that stepped aside for a code area is resumed only when the run that holds the area no
   * longer works. Resuming sooner only stops again — and when every stop makes the watchers check
   * again, that is an endless loop of checks that uses up GitHub's request limit.
   */
  private areaMayBeFree(run: RunSummary): boolean {
    const holder = steppedAsideFor(run);
    if (!holder) return true;
    try {
      return loadRun(this.d.runsDir, holder)?.status !== "running";
    } catch {
      return true; // the holder's run is gone: its area is free
    }
  }

  /** The run variable that tells a run's question comments that this watcher answers them itself (auto_defaults). */
  private autoDefaultsVar(): Record<string, string> {
    return this.cfg.auto_defaults ? { auto_defaults: "true" } : {};
  }

  /** Would takeDefaults answer now: auto_defaults on and the per-issue limit not reached. */
  private canTakeDefaults(comments: Comment[]): boolean {
    if (!this.cfg.auto_defaults) return false;
    // Something only a person can do is never answered with a recommendation.
    if (openOwnerAsk(comments)) return false;
    return comments.filter((c) => c.body.includes(AUTO_DEFAULTS_MARK)).length < AUTO_DEFAULTS_MAX;
  }

  /**
   * The base branch this watcher's flow tests before a story starts (gitflow: `develop_branch`), and the labels that make a story a
   * real hotfix. Undefined when the flow has no baseline step or no valid base branch (then a red base branch is not watched).
   */
  private redFlow(): { branch: string; hotfix: string[]; vars: Record<string, string>; check: boolean } | undefined {
    if (this.access.local) return undefined; // the red-base check reads GitHub
    try {
      const flow = loadFlow(this.flowName(), this.d.repo).flow;
      if (!flow.steps.some((s) => s.id === "baseline_tests")) return undefined;
      const vars = effectiveVars(flow, this.d.repo, this.cfg.vars);
      const branch = (vars.develop_branch ?? "").trim();
      if (!branch || !validBranchName(branch)) return undefined;
      const on = hotfixState(flow, { hotfix_to_main: this.d.hotfixToMain?.() ?? false }) === "on";
      const hotfix = on ? (vars.hotfix_labels ?? "").split(",").map((l) => l.trim()).filter(Boolean) : [];
      return { branch, hotfix, vars, check: (vars.base_check ?? "yes").trim().toLowerCase() !== "no" };
    } catch {
      return undefined;
    }
  }

  /** The branches whose GitHub CI is read: main, and the develop branch of the flow (gitflow). */
  private ciBranches(): { main: string; develop?: string } {
    const main = mainBranchOf(this.cfg);
    try {
      const develop = (effectiveVars(loadFlow(this.flowName(), this.d.repo).flow, this.d.repo, this.cfg.vars).develop_branch ?? "").trim();
      return develop && validBranchName(develop) ? { main, develop } : { main };
    } catch {
      return { main }; // unknown flow: no gitflow
    }
  }

  private handMerges(): HandMergeRecord {
    return (this.handMergeRecord ??= new HandMergeRecord(handMergedFile(this.d.runsDir), (m) => this.d.log(`[${this.cfg.id}] ! ${m}`)));
  }

  /**
   * Stories whose work a person merged on GitHub by hand (#1679), by issue number. Read before the issue loop, so the cap
   * on reads is shared fairly. Only issues that carry a status label and have no work. A failed read never fails the check.
   */
  private async readHandMerges(issues: Issue[], excluded: ReadonlySet<string>, alive: () => void): Promise<Map<number, HandMergeFound>> {
    const out = new Map<number, HandMergeFound>();
    if (this.access.local) return out;
    this.handMerges().flush(); // a record that a failed write kept is tried again, even when nothing new was found
    const runs = this.latestRuns("issue"); // its own cache: the loop reads each run again at its turn
    const { develop } = this.ciBranches();
    const main = mainBranchOf(this.cfg);
    let olderIdx: Map<string, string> | undefined;
    const candidates: { runId: string; rev: string; issue: number; sources: HandMergeSource[] }[] = [];
    for (const issue of issues) {
      const n = issue.number;
      const names = issue.labels.map((l) => l.name);
      if (names.some((l) => excluded.has(l)) || !names.some((l) => this.allStatus.includes(l))) continue;
      let run = runs.get(String(n));
      if (!run) {
        const dir = (olderIdx ??= this.olderIndex()).get(String(n));
        const found = dir ? this.d.scheduler.get(dir) : undefined;
        if (found && found.runId === dir) run = found;
      }
      if (!run) continue;
      const sources = handMergeSources(run, { repo: this.repo, develop, main });
      if (!sources.length || this.issueHasWork(n, run)) continue;
      const rev = handMergeRevision(run);
      const known = this.handMerges().get(this.repo, run.runId, rev);
      if (known) out.set(n, { runId: run.runId, rev, source: known });
      else candidates.push({ runId: run.runId, rev, issue: n, sources });
    }
    const until = Date.now() + HAND_MERGE_MS;
    const read = async (s: HandMergeSource, c: { issue: number }, more: () => boolean): Promise<HandMergeState> => {
      // The round stops at the deadline before it starts a read (see HandMergeReads.next), so time is left here.
      const msLeft = (): number => Math.min(HAND_MERGE_READ_MS, until - Date.now());
      const compare = async (base: string, head: string, ms: number): Promise<BranchMergeState> => {
        try { return await this.store.branchMerged(base, head, ms); } finally { alive(); }
      };
      let state: string;
      try {
        // A branch by its name first (it may be rewritten, #1698); the pushed commit only when the branch is gone (#1684); that read counts against the cap (#1752).
        state = s.kind === "pr" ? await this.store.changeState(s.pr, Math.max(1, msLeft())) : await branchSourceState(s, compare, msLeft, more);
      } catch (e) {
        alive();
        this.d.log(`[${this.cfg.id}] ! #${c.issue} hand merge check: ${errorLine((e as Error).message)}`);
        return "unknown";
      }
      alive();
      if (state === "merged") return "merged";
      return state === "unknown" ? "unknown" : "not_merged";
    };
    for (const { candidate: c, source } of await this.handMergeReads.next(candidates, read, undefined, () => Date.now() >= until)) {
      const found = { runId: c.runId, rev: c.rev, source };
      this.handMerges().set(this.repo, found); // kept before the label is written: a restart finds it again
      out.set(c.issue, found);
    }
    return out;
  }

  /**
   * The done label for a story merged by hand. False when the run changed or work started since it was read: nothing is
   * written then, and the normal rules go on. The run itself is not touched.
   */
  private async takeHandMerge(issue: Issue, found: HandMergeFound, closed: () => boolean, alive: () => void): Promise<boolean> {
    const n = issue.number;
    const still = () => {
      const now = this.d.scheduler.get(found.runId);
      return !!now && handMergeRevision(now) === found.rev && !this.issueHasWork(n, now);
    };
    if (!still()) return false;
    const worn = issue.labels.map((l) => l.name).filter((l) => this.allStatus.includes(l));
    if (worn.length === 1 && worn[0] === this.L.done) return true;
    let stale = false;
    await this.correctLabel(n, this.L.done, found.runId, [...this.allStatus, ...this.cfg.remove_on_done], {
      alive, timeoutMs: this.labelFixMs, skipIf: () => (stale = closed() || !still()),
    });
    alive();
    if (stale) return false;
    this.act(`#${n} its work was merged on GitHub by hand (${sourceText(found.source)}) → label → ${this.L.done}; run ${found.runId} is kept`);
    return true;
  }

  /** The runs of this repository that match, whatever the flow, newest first. Only these are read in full. */
  private repoRuns(match: (b: RunBrief) => boolean): RunSummary[] {
    return this.d.scheduler.listWhere((b) => b.githubRepo === this.repo && match(b));
  }

  /** What each run says about a green base. Kept per written version of a run, so a run is read for it once. */
  private greenSeen = new Map<string, BaseGreen | undefined>();

  private baseGreens(branch: string): BaseGreen[] {
    const seen = new Map<string, BaseGreen | undefined>();
    // the whole run index, not a window: a green commit stays known however many runs came after it (the reads are cached above)
    const out = this.d.scheduler.newestWhere((b) => b.githubRepo === this.repo, Infinity).flatMap((b) => {
      const key = `${b.dirName}\n${b.updatedAt}\n${branch}`;
      let green = this.greenSeen.get(key);
      if (!this.greenSeen.has(key)) {
        try {
          const run = this.d.scheduler.get(b.dirName);
          green = run && greenOf(run, branch);
        } catch {
          return [];
        }
      }
      seen.set(key, green);
      return green ?? [];
    });
    this.greenSeen = seen;
    return out;
  }

  /** Baseline stops of the repository on one branch: the newest run of each issue, if it failed there. One per issue. */
  private baseStops(branch: string): BaseStop[] {
    const seen = new Set<string>();
    const out: BaseStop[] = [];
    // the newest run of each issue, and of those only the ones that failed
    const failedNewest = (b: RunBrief) => !!b.issue && !seen.has(b.issue) && !!seen.add(b.issue) && b.status === "failed";
    for (const s of this.repoRuns(failedNewest)) {
      if (s.status !== "failed" || this.d.scheduler.isActive(s.runId)) continue;
      const stop = readBaseStop(s);
      if (stop && stop.branch === branch) out.push(stop);
    }
    // the failures of the base checks of this branch, one per commit (the newest): a commit that failed stays red evidence after the branch
    // moved on and came back to it. A check of another branch is not looked at.
    const checks = this.checkIndex().flatMap((c) => (c.branch === branch && c.stop && c.stop.branch === branch && !this.d.scheduler.isActive(c.runId) ? [c.stop] : []));
    return [...out, ...newestStopPerCommit(checks)];
  }

  /** What each base-check run says (its branch and commit), kept per written version of the run: a run is read once. */
  private checkSeen = new Map<string, BaseCheckIndexed | undefined>();

  /**
   * Every base-check run of the repository, the newest first, over the whole run index: a commit that was checked stays known however
   * many runs came after it. Only the branch and the commit are kept per run; a run.json is read once per written version.
   */
  private checkIndex(): BaseCheckIndexed[] {
    const seen = new Map<string, BaseCheckIndexed | undefined>();
    const out: BaseCheckIndexed[] = [];
    for (const b of this.d.scheduler.newestWhere((x) => x.githubRepo === this.repo && x.flow === BASE_CHECK_FLOW, Infinity)) {
      const key = `${b.dirName}\n${b.updatedAt}`;
      let entry: BaseCheckIndexed | undefined;
      if (this.checkSeen.has(key)) {
        entry = this.checkSeen.get(key);
      } else {
        try {
          const run = this.d.scheduler.get(b.dirName);
          const commit = run?.vars?.[BASE_CHECK_VAR];
          // the stop file of a failed check does not change any more: it is read once with the run
          const stop = run && run.status === "failed" ? readBaseStop(run) : undefined;
          entry = run && typeof run.vars?.develop_branch === "string" ? { runId: run.runId, dirName: b.dirName, branch: run.vars.develop_branch, commit: validCommit(commit) ? commit : undefined, ...(stop ? { stop } : {}) } : undefined;
        } catch {
          entry = undefined; // a run.json that cannot be read is left out
        }
      }
      seen.set(key, entry);
      if (entry) out.push(entry);
    }
    this.checkSeen = seen;
    return out;
  }

  /** The base checks of one branch by commit: `ended` when the run is neither queued nor running. */
  private baseChecks(branch: string): BaseCheckRun[] {
    return this.checkIndex().flatMap((c) => (c.branch === branch && c.commit ? [{ commit: c.commit, ended: !this.d.scheduler.isActive(c.runId) && !this.d.scheduler.isQueued(c.runId) }] : []));
  }

  /** Queues the base check of one commit (the run tests that exact commit) and returns its run id. Throws when it cannot be queued. */
  private startBaseCheck(rf: NonNullable<ReturnType<Watcher["redFlow"]>>, head: string): string {
    const { flow } = loadFlow(BASE_CHECK_FLOW, this.d.repo);
    if (refusalFor(this.refusals(), this.repo, flow.name)) throw new Error("a refusal holds the base-check flow");
    const vars: Record<string, string> = {};
    for (const [k, v] of Object.entries(rf.vars)) if (k in flow.vars) vars[k] = v;
    Object.assign(vars, { github_repo: this.repo, develop_branch: rf.branch, [BASE_CHECK_VAR]: head });
    return this.queue(
      { kind: "run", flow, repo: this.d.repo, task: `Run the tests of ${rf.branch} once before stories start`, vars },
      { lockKey: baseCheckLock(this.repo, rf.branch), source: `watcher ${this.cfg.id} base-check` },
    );
  }

  /** Should a story that is about to start wait for the base check of the base branch? One chain per repository and branch. */
  private baseGate(rf: NonNullable<ReturnType<Watcher["redFlow"]>>): Promise<"wait" | "go"> {
    const say = (m: string) => {
      const text = m.replace(/^! /, "");
      if (!this.status.lastActions.some((a) => a.endsWith(text))) this.act(text);
    };
    return baseCheckGate({
      repo: this.repo, branch: rf.branch,
      locked: () => this.d.scheduler.isLocked(baseCheckLock(this.repo, rf.branch)),
      head: () => readMain(this.repo, rf.branch, 30_000),
      cur: () => readRed(redFile(this.d.runsDir), this.repo, rf.branch),
      greens: () => this.baseGreens(rf.branch),
      stops: () => this.baseStops(rf.branch),
      checks: () => this.baseChecks(rf.branch),
      start: (head) => this.startBaseCheck(rf, head),
      // a red verdict of the gate is a commit that the red state must look at now (its head is read, see checkRed)
      redSeen: () => {
        this.redUrgent = true;
        this.kick();
      },
      log: say,
    });
  }

  /** The red state a failed run belongs to (no GitHub call): a stop on the recorded commit, or two stops that make the commit red. */
  private redStop(s: RunSummary): ReturnType<typeof readRed> {
    const rf = this.redFlow();
    const stop = readBaseStop(s);
    if (!rf || !stop || stop.branch !== rf.branch) return undefined;
    const live = readRed(redFile(this.d.runsDir), this.repo, rf.branch);
    let state = live && !live.cleared && live.commit === stop.commit ? live : undefined;
    if (state) {
      if (!stoppedOnRed(state, stop)) return undefined;
    } else {
      const j = judgeStops([stop, ...this.baseStops(rf.branch)], stop.commit);
      if (!j) return undefined;
      state = { ...j, since: stop.at, held: true };
    }
    return storyHeld(state, { number: Number(s.vars.issue), body: runBody(s) }, false) ? state : undefined;
  }

  /** Files an owner_action question waits for are looked for here: the develop branch with gitflow, else the default branch. */
  private fileRef(): { ref?: string; where: string } | undefined {
    if (this.access.local) return { where: "the project folder" };
    let branch = "";
    try {
      const flow = loadFlow(this.flowName(), this.d.repo).flow;
      branch = (effectiveVars(flow, this.d.repo, this.cfg.vars).develop_branch ?? "").trim();
    } catch { /* unknown flow: no gitflow */ }
    if (!branch) return { where: "the default branch" };
    return validBranchName(branch) ? { ref: branch, where: `\`${branch}\`` } : undefined;
  }

  private fileChecked = new Map<number, number>();
  private filePressed = false;

  /** Are all these files on the branch? One request per file, one total time limit; any failure means "not there". */
  private async filesThere(files: string[], ref: string | undefined, alive: () => void): Promise<boolean> {
    const until = Date.now() + FILE_CHECK_MS;
    for (const f of files) {
      const left = until - Date.now();
      if (left <= 0) return false;
      try {
        const there = await this.access.hasFile(f, ref, left);
        alive();
        if (!there) return false;
      } catch (e) {
        alive();
        this.d.log(`[${this.cfg.id}] ! looking for ${f}: ${errorLine((e as Error).message)}`);
        return false;
      }
    }
    return true;
  }

  private async noteFile(n: number, met: string): Promise<void> {
    await this.store.comment(n, `**Nothing needed from you** — ${met}, so the Foundry goes on.\n\n${OWNER_FILE_MARK}`);
  }

  /** How this watcher judges a dependency done. */
  private doneRule(): DoneRule {
    let gitflow = false;
    try {
      const flow = loadFlow(this.flowName(), this.d.repo).flow;
      gitflow = !!(effectiveVars(flow, this.d.repo, this.cfg.vars).develop_branch ?? "").trim();
    } catch { /* unknown flow: no gitflow */ }
    return { doneLabels: this.cfg.dependency_done_labels, doneLabel: this.L.done, gitflow };
  }

  /**
   * auto_defaults: answer the open questions of an issue with the Foundry's own recommendations, by a
   * `/defaults` comment (so the issue shows what happened). At most twice per issue: a planner that
   * keeps asking needs a person. Returns whether the questions count as answered.
   */
  private async takeDefaults(n: number, comments: Comment[]): Promise<boolean> {
    if (!this.canTakeDefaults(comments)) return false;
    await this.store.comment(n, `/defaults\n\n— taken by the Foundry itself: this watcher answers questions with the recommendations. ${AUTO_DEFAULTS_MARK}`);
    this.act(`#${n} questions answered with the recommendations (auto_defaults)`);
    return true;
  }

  /** The newest run per issue or pull request. A run is read in full only when it is asked for, and once. */
  private latestRuns(key: "issue" | "pr", anyFlow = false): LatestRuns {
    const ids = new Map<string, string>();
    for (const b of this.d.scheduler.newestWhere((x) => x.githubRepo === this.repo && !!x[key])) {
      if (!anyFlow && b.flow !== this.flowName()) continue; // e.g. a plan watcher and a code watcher on the same issues
      if (!ids.has(b[key]!)) ids.set(b[key]!, b.dirName);
    }
    const loaded = new Map<string, RunSummary | undefined>();
    const get = (n: string): RunSummary | undefined => {
      const id = ids.get(n);
      if (id !== undefined && !loaded.has(n)) {
        try {
          loaded.set(n, this.d.scheduler.get(id));
        } catch {
          loaded.set(n, undefined);
        }
      }
      return loaded.get(n);
    };
    return { get, has: (n) => get(n) !== undefined };
  }

  /**
   * Does a run of any flow for this issue work or wait in the queue? Checks the queued and the running jobs by run id,
   * so an old resumed run outside the newest runs counts too (a queued resume has no issue in queue()).
   */
  private issueBusy(n: number, run?: RunSummary): boolean {
    const sch = this.d.scheduler;
    if (run && (sch.isActive(run.runId) || sch.isQueued(run.runId))) return true;
    const q = sch.queue();
    if (q.pending.some((p) => p.githubRepo === this.repo && p.issue === String(n))) return true;
    // Every run of every flow for this issue (the uncapped brief index), and the queued or running jobs by run id.
    const ids = [
      ...sch.briefs().filter((b) => b.githubRepo === this.repo && b.issue === String(n)).map((b) => b.dirName),
      ...q.pending.map((p) => p.runId), ...q.active.map((a) => a.runId),
    ];
    return ids.some((id) => sch.isActive(id) || sch.isQueued(id));
  }

  /** Work for this issue only (any flow, queued or running); a job of another issue does not count (unlike issueBusy). */
  private issueHasWork(n: number, run?: RunSummary): boolean {
    const sch = this.d.scheduler;
    if (run && (sch.isActive(run.runId) || sch.isQueued(run.runId))) return true;
    if (sch.queue().pending.some((p) => p.githubRepo === this.repo && p.issue === String(n))) return true;
    return sch.briefs().some((b) => b.githubRepo === this.repo && b.issue === String(n) && (sch.isActive(b.dirName) || sch.isQueued(b.dirName)));
  }

  /** The folder of the newest run of this watcher's flow per issue, found without a cap (the brief index covers every run). */
  private olderIndex(): Map<string, string> {
    const m = new Map<string, string>();
    for (const x of this.d.scheduler.briefs()) {
      if (x.githubRepo === this.repo && x.issue && x.flow === this.flowName() && !m.has(x.issue)) m.set(x.issue, x.dirName);
    }
    return m;
  }

  private budgetLeft(): boolean {
    const cap = this.d.dailyBudget?.();
    return cap === undefined || spentToday(this.d.runsDir) < cap;
  }

  /** The account whose limits this watcher's work counts for (the same rule as queue()). */
  private ownerAccount(): string | undefined {
    return watcherAccount(this.cfg);
  }

  /** False when the owner's daily budget is used up. True without an owner or a cap. */
  private budgetLeftFor(owner?: string): boolean {
    return accountBudgetLeft(this.d.scheduler, this.d.runsDir, owner);
  }

  private ownerBudgetLeft(): boolean {
    return this.budgetLeftFor(this.ownerAccount());
  }

  /** False when the project of this watcher reached its daily cap (#792). */
  private projectLeftNow(): boolean {
    try {
      return projectBudgetLeft(this.d.scheduler, this.d.runsDir, { githubRepo: this.repo }, this.ownerAccount());
    } catch {
      return true;
    }
  }

  /**
   * The latest finished run of each workflow on the watched branch; a failed one gets a
   * ci-fix run (once per CI run). A workflow that went green again is left alone.
   */
  private async tickCi() {
    const branch = this.cfg.branch ?? (await ghJson<{ defaultBranchRef: { name: string } }>(["repo", "view", this.repo, "--json", "defaultBranchRef"])).defaultBranchRef.name;
    const ciRuns = await ghJson<{ databaseId: number; workflowName: string; status: string; conclusion: string; headSha: string; url: string }[]>(
      ["run", "list", "--repo", this.repo, "--branch", branch, "--limit", "40", "--json", "databaseId,workflowName,status,conclusion,headSha,url"]);
    const handled = new Set(this.d.scheduler.newestWhere((b) => b.githubRepo === this.repo && !!b.ciRun).map((b) => b.ciRun!));
    const seen = new Set<string>();
    let started = 0;
    for (const r of ciRuns) {
      if (r.status !== "completed" || seen.has(r.workflowName)) continue;
      seen.add(r.workflowName);
      if (r.conclusion !== "failure" || handled.has(String(r.databaseId))) continue;
      const lockKey = `${this.repo}#ci:${r.workflowName}`;
      if (this.d.scheduler.isLocked(lockKey) || started >= this.cfg.max_per_tick || !this.budgetLeft() || !this.ownerBudgetLeft() || !this.projectLeftNow()) continue;
      const { flow } = loadFlow(this.flowName(), this.d.repo);
      if (refusalFor(this.refusals(), this.repo, flow.name)) continue; // it would be refused again (#922)
      const runId = this.queue({
        kind: "run", flow, repo: this.d.repo,
        task: `Fix failing CI: ${r.workflowName} on ${branch} (${r.headSha.slice(0, 7)})`,
        vars: { ...this.cfg.vars, github_repo: this.repo, ci_run: String(r.databaseId), ci_workflow: r.workflowName, ci_sha: r.headSha, ci_url: r.url },
      }, { lockKey, source: `watcher ${this.cfg.id} ci ${r.workflowName}` });
      this.act(`CI “${r.workflowName}” is red on ${branch} → run ${runId}`);
      started++;
    }
  }

  private async tickSchedule(token: number) {
    await this.tickChore();
    if (!this.access.local) await this.tickReleaseTags(token);
    if (this.cfg.release_build) await this.tickReleaseBuild(token);
  }

  /** The branch release pull requests come from: the flow's develop_branch, else the repository's setting, else "develop". */
  private releaseSourceBranch(): string {
    try {
      const fromFlow = (effectiveVars(loadFlow(this.flowName(), this.d.repo).flow, this.d.repo, this.cfg.vars).develop_branch ?? "").trim();
      const setting = this.cfg.repoId === undefined ? undefined : getRepo(this.cfg.repoId)?.settings?.developBranch;
      const branch = fromFlow || setting || "develop";
      return validBranchName(branch) ? branch : "develop";
    } catch {
      return "develop";
    }
  }

  /** Tags merged release pull requests (see queue/release-tags.ts). A problem is shown once and never fails the check. */
  private async tickReleaseTags(token: number) {
    const alive = () => {
      if (token !== this.tickToken || this.retired) throw new Error("this check was given up");
    };
    const main = mainBranchOf(this.cfg);
    let problem: string | undefined;
    const tell = (msg: string) => {
      problem = msg;
      if (msg !== this.tagProblem) this.act(`release tags: ${msg}`);
    };
    const report = (e: ReleaseTagEvent) => {
      if (e.kind === "window_full") {
        tell(`only the newest ${e.limit} merged release pull requests are checked; older ones are not tagged`);
        return;
      }
      const sha = e.sha.slice(0, 7);
      const pr = e.pr ? ` (pull request #${e.pr})` : "";
      if (e.kind === "first") this.act(`first release tag ${e.name} → ${sha} on ${main}`);
      else if (e.kind === "tagged") this.act(`release tag ${e.name} → ${sha}${pr}`);
      else if (e.kind === "found") this.act(`release tag ${e.name} on ${sha} was made before a stop; remembered`);
      else if (e.kind === "refused") this.act(`could not add the release tag ${e.name} to ${sha}${pr}: ${e.reason}`);
      else if (e.kind === "released") this.act(`GitHub release (a draft) for the tag ${e.name}${pr}${e.latest ? "" : ", not marked as the latest"}`);
      else if (e.kind === "release_left") this.act(`the tag ${e.name} has a GitHub release already (${e.draft ? "a draft" : "published"}): left as it is`);
      else if (e.kind === "release_failed") this.act(`could not make the GitHub release for the tag ${e.name}${pr}: ${e.reason}. The tag stays; make the release by hand if you want one`);
      else if (e.kind === "noted") this.act(`said on pull request #${e.pr} that ${sha} has no release tag`);
      else if (e.kind === "note_failed") tell(`could not say on pull request #${e.pr} that ${sha} has no release tag: ${e.error}`);
    };
    try {
      await checkReleaseTags({
        repo: this.repo, branch: main, develop: this.releaseSourceBranch(), pattern: releaseTagOf(this.cfg),
        timeZone: this.cfg.timezone, alive, report,
      });
    } catch (e) {
      if (token !== this.tickToken || this.retired) return;
      tell((e as Error).message);
    }
    this.tagProblem = problem;
  }

  /** Looks at the main branch; a new commit with a release-build recipe gets one queued release-build run (see queue/release-trigger.ts). */
  private async tickReleaseBuild(token: number) {
    const alive = () => {
      if (token !== this.tickToken || this.retired) throw new Error("this check was given up");
    };
    const branch = mainBranchOf(this.cfg);
    const { flow } = loadFlow(RELEASE_BUILD_FLOW, this.d.repo);
    if (refusalFor(this.refusals(), this.repo, flow.name)) return; // it would be refused again (#922)
    const r = await checkReleaseBuild({
      repo: this.repo,
      branch,
      alive,
      jobs: {
        busy: (lock) => {
          const q = this.d.scheduler.queue();
          return [...q.pending, ...q.active].find((j) => j.lockKey === lock)?.runId;
        },
        // called only when no job with the lock key is queued or running: a job that got in has left a run behind
        accepted: (submission) =>
          this.d.scheduler.listWhere((b) => b.source === `watcher ${this.cfg.id} release-build`).some((s) => s.vars?.[RELEASE_BUILD_SUBMISSION_VAR] === submission),
        queue: (lock, submission) =>
          this.queue(
            {
              kind: "run", flow, repo: this.d.repo, task: `Build the release files of ${this.repo} at the newest commit on ${branch}`,
              vars: { github_repo: this.repo, ref: branch, [RELEASE_BUILD_VAR]: this.cfg.id, [RELEASE_BUILD_SUBMISSION_VAR]: submission },
            },
            { lockKey: lock, source: `watcher ${this.cfg.id} release-build` },
          ),
      },
    });
    for (const n of r.notes) this.act(n);
    const sha = (r.head ?? "").slice(0, 7);
    if (r.kind === "queued") this.act(`new commit ${sha} on ${branch} → release build run ${r.runId}`);
    else if (r.kind === "no_recipe") this.act(`new commit ${sha} on ${branch} has no release-build recipe — nothing built`);
  }

  private refusalCheck(): RefusalCheck {
    return this.d.config ? { config: this.d.config } : {};
  }

  /** The refusals that hold now (#922). Fails open: when they cannot be read, nothing is held. */
  private refusals(): ActiveRefusal[] {
    try {
      return activeRefusals(this.d.scheduler.refusedRuns(), this.refusalCheck());
    } catch {
      return [];
    }
  }

  /** The refusal a new run of this watcher's flow would meet. */
  private refusalNow(list = this.refusals()): ActiveRefusal | undefined {
    if (!list.length) return undefined;
    try {
      return refusalFor(list, this.repo, loadFlow(this.flowName(), this.d.repo).flow.name);
    } catch {
      return undefined;
    }
  }

  /** Run the chore when the last one started at least `every` ago (survives restarts). */
  private async tickChore() {
    // A run that autonomy or a policy would refuse again is not started (#922): the schedule waits for the admin's decision.
    const refused = this.refusalNow();
    this.status.holds = refused ? [this.held("decision", undefined, { refusal: refused.facts })] : undefined;
    if (refused) {
      const msg = `scheduled run waits for your decision: ${refused.facts.what} is refused by ${refused.facts.by}`;
      if (!this.status.lastActions.some((a) => a.endsWith(msg))) this.act(msg);
      return;
    }
    let found = false;
    let last: RunSummary | undefined = this.d.scheduler.listWhere((b) => !found && b.choreWatcher === this.cfg.id && (found = true))[0];
    // A refused run whose refusal is lifted does not use up its day or its interval.
    if (last && refusalLifted(last, this.refusalCheck())) last = undefined;
    let choreDay: string | undefined;
    if (this.cfg.at) {
      // Once a day at `at` (caught up later that day if the Mac was off at that time). A chore belongs to the day it was
      // queued for (`chore_day`), not the day it started: one that waited in the queue past midnight does not take the
      // next day's turn. Older runs without `chore_day` count by their start day, as before.
      const now = minutesNow(this.cfg.timezone);
      const [hh, mm] = this.cfg.at.split(":").map(Number) as [number, number];
      if (now.minutes < hh * 60 + mm) return;
      if (last && (last.vars?.chore_day ?? minutesNow(this.cfg.timezone, new Date(last.startedAt)).day) === now.day) return;
      choreDay = now.day;
    } else {
      const every = parseInterval(this.cfg.every);
      // 5% slack so timer jitter doesn't skip a whole period.
      if (last && Date.now() - new Date(last.startedAt).getTime() < every * 0.95) return;
    }
    const lockKey = `${this.repo}#chore:${this.cfg.id}`;
    if (this.d.scheduler.isLocked(lockKey) || !this.budgetLeft() || !this.ownerBudgetLeft() || !this.projectLeftNow()) return;
    const { flow } = loadFlow(this.flowName(), this.d.repo);
    const build = buildLabelFor((this.d.peers?.() ?? []).map((p) => p.watcher), this.repo);
    const runId = this.queue({
      kind: "run", flow, repo: this.d.repo, task: this.cfg.task ?? "",
      // chore_timezone: the day in a release tag is the watcher's day (tools/release-tag)
      // trigger_label: the label of the repository's issues watcher, so the release gate's fix story is built (the watcher's own var wins)
      vars: { ...(build ? { trigger_label: build } : {}), ...this.cfg.vars, github_repo: this.repo, chore_watcher: this.cfg.id, ...(choreDay ? { chore_day: choreDay } : {}), ...(this.cfg.timezone ? { chore_timezone: this.cfg.timezone } : {}) },
    }, { lockKey, source: `watcher ${this.cfg.id} schedule` });
    this.act(`scheduled chore → run ${runId}`);
  }

  /** Every run a watcher starts goes through here: a new run belongs to the watcher's owner; a resume keeps the run's own. */
  private queue(job: Parameters<Scheduler["submit"]>[0], meta: { lockKey?: string; source?: string; priority?: boolean; storyAt?: string; asNewRun?: boolean }): string {
    if (this.retired) throw new Error("this watcher was stopped");
    // A watcher of a repository passes the repository owner's id; it never falls back to the first admin.
    if (this.cfg.repoId !== undefined && !this.cfg.ownerId) throw new Error("this watcher has no owner (the repository's owner is not an account)");
    const owner = this.cfg.repoId !== undefined ? this.cfg.ownerId : watcherOwner(this.cfg.owner);
    // the owner's account also counts as the one that queued it, so a block or delete drops the job and holds it while blocked
    const queuedBy = this.cfg.repoId !== undefined ? { queuedBy: this.cfg.ownerId } : {};
    // a new run reads the watcher's reference repositories (#878); a resume keeps the list saved with the run
    const refs = this.cfg.reference_repos;
    const withRefs = job.kind === "run" && refs?.length ? { ...job, references: { repos: [...refs], ...(this.cfg.reference_private_ok ? { privateOk: true as const } : {}) } } : job;
    // a new run also reads the connectors the watcher allows (#1739); an admin sets them
    const conns = this.cfg.connectors;
    const withConns = job.kind === "run" && conns?.length ? { ...withRefs, connectors: [...conns] } : withRefs;
    const runId = this.d.scheduler.submit(withConns, { ...meta, ...queuedBy, ...(job.kind === "run" ? { owner } : {}) });
    const actor = ActorSchema.safeParse({ kind: "watcher", id: this.cfg.id });
    emitLiveTelemetry("watcher", "watcher.queued", { ...this.teleLabels(), runId, ...(actor.success ? { actor: actor.data } : {}) });
    return runId;
  }

  /** The labels of a watcher event; each one is left out when telemetry would not accept it. */
  private teleLabels(): { watcher?: NonNullable<ReturnType<typeof watcherRef>>; repository?: string } {
    const watcher = watcherRef(this.cfg.id, this.cfg.source);
    const repo = RepositorySchema.safeParse(this.repo);
    return { ...(watcher ? { watcher } : {}), ...(repo.success ? { repository: repo.data } : {}) };
  }

  private submit(n: number, kind: "issue" | "pr", job: Parameters<Scheduler["submit"]>[0], first?: { storyAt?: string }, asNewRun = false): string {
    const runId = this.queue(job, { lockKey: kind === "issue" ? this.lockFor(n) : `${this.repo}#${n}`, source: `watcher ${this.cfg.id} ${kind} #${n}`, ...firstMeta(first), ...(asNewRun ? { asNewRun: true } : {}) });
    if (kind === "pr") {
      const { watcher, repository } = this.teleLabels();
      emitLiveTelemetry("pull_request", "pull_request.feedback", { ...(repository ? { pullRequest: { repository, number: n } } : {}), runId, ...(watcher ? { watcher } : {}) });
    }
    return runId;
  }

  /** Is this run still after a code area held by `holder`: stepped aside for it, or about to claim areas? */
  private stillClaims(runId: string, holder: string): boolean {
    try {
      const run = this.d.scheduler.get(runId);
      return !!run && (steppedAsideFor(run) === holder || (run.status === "running" && run.state?.next === "claim_areas"));
    } catch {
      return false;
    }
  }

  /**
   * The note of a time-limit retry: posted once the retry is queued or has started, and tried again on every check
   * while the run works, until the issue shows it (the marker of its retry number). A failed post is only logged.
   * The comments are read only while a note is due.
   */
  private async retryNote(n: number, run: RunSummary, read: () => Promise<Comment[] | undefined>, alive: () => void): Promise<void> {
    const ev = Array.isArray(run.timeLimits) ? run.timeLimits.at(-1) : undefined;
    if (!ev) return;
    const queued = run.status === "stopped" && isTimeLimitStop(run.reason) && this.d.scheduler.isQueued(run.runId);
    if (!queued && ev.startedAt === undefined) return;
    // the issue shows the note already (posted before, or before a restart): nothing to post
    const comments = await read();
    if (!comments || comments.some((c) => c.body.includes(retryNoteMarker(run.runId, ev.attempt)))) return;
    const note = retryComment(run);
    if (!note) return;
    alive();
    try {
      await this.store.comment(n, note);
    } catch (e) {
      this.d.log(`[${this.cfg.id}] ! #${n} note for the retry: ${errorLine((e as Error).message)}`);
    }
  }

  /**
   * A person's /defaults on a run that asks nothing gets one short note per run, and it is tried again on every check until the
   * issue shows it. The comments are read already, so a note GitHub took although the call failed is not written again. A failed
   * write changes nothing else: the caller adds its hold either way.
   */
  private async noteNothingToAnswer(n: number, run: RunSummary, comments: readonly Comment[], alive: () => void): Promise<void> {
    const id = run.runId;
    if (this.nothingNoted.has(id) || this.nothingPosting.has(id)) return;
    if (comments.some((c) => c.body.includes(nothingToAnswerMarker(id)))) {
      this.nothingNoted.add(id);
      return;
    }
    if (!defaultsToNote(comments, run)) return;
    this.nothingPosting.add(id);
    try {
      const next = runNextStep(run, { watched: true, failedLabel: this.L.failed, forUser: true });
      await this.store.comment(n, nothingToAnswerComment(id, next), this.noteWriteMs);
      this.nothingNoted.add(id);
      alive();
      this.act(`#${n} /defaults on a run that asks nothing → note`);
    } catch (e) {
      this.d.log(`[${this.cfg.id}] ! #${n} note on /defaults retries: ${errorLine(e instanceof Error ? e.message : String(e))}; a later check posts it`);
    } finally {
      this.nothingPosting.delete(id);
    }
  }

  /** Did this run stop on a usage limit, with all its retries used up? */
  private limitSpent(run: RunSummary): boolean {
    return this.cfg.restart_on_environment_failure && run.status === "stopped" && /usage limit reached/.test(run.reason ?? "") &&
      !isSignInStop(run.reason) && limitRestart(run, (this.d.now ?? Date.now)()).kind === "spent";
  }

  /**
   * The comment after the last retry on a usage limit: written once, and tried again on every check until the issue shows
   * it. The comments are read first, so a comment GitHub took although the call failed is not written again.
   */
  private async noteLimitSpent(n: number, run: RunSummary, read: () => Promise<Comment[] | undefined>, alive: () => void): Promise<void> {
    const id = run.runId;
    if (this.limitNoted.has(id) || this.limitPosting.has(id)) return;
    const comments = await read();
    alive();
    // Asked again: another check may have started the write while this one read.
    if (!comments || this.limitPosting.has(id)) return;
    if (hasLimitSpentNote(comments, id)) {
      this.limitNoted.add(id);
      return;
    }
    this.limitPosting.add(id);
    try {
      await this.store.comment(n, limitSpentComment(id), this.noteWriteMs);
      this.limitNoted.add(id);
    } catch (e) {
      this.d.log(`[${this.cfg.id}] ! #${n} comment on the used up usage limit retries: ${errorLine(e instanceof Error ? e.message : String(e))}; a later check posts it`);
    } finally {
      this.limitPosting.delete(id);
    }
  }

  /** Update labels when a run we started finishes (the next tick would also reconcile). */
  private labelWhenDone(issue: number, runId: string) {
    if (this.waitingFor.has(runId)) return;
    this.waitingFor.add(runId);
    const unwatch = this.d.scheduler.isActive(runId) ? undefined : this.labelWhenStarted(issue, runId);
    void this.d.scheduler.wait(runId).then(async (s) => {
      this.waitingFor.delete(runId);
      unwatch?.();
      if (!s || this.stopped) return;
      await this.asRepo(async () => {
        // Cancelled while the issue is closed: clear the labels, no failure comment.
        if (s.status === "cancelled" && (await this.issueClosed(issue))) {
          noteSeenClosed(this.repo, issue); // before the label write, which may wait in the label order (#1261)
          const set = await this.labelAfterRun(issue, undefined, this.allStatus);
          this.act(`#${issue} (closed) → cancelled · ${labelNote(undefined, set)}`);
          return;
        }
        // A split original was closed in favour of its parts: clear its labels, don't mark it done.
        const split = s.status === "succeeded" && s.history.at(-1)?.id === "create_split";
        // A story that stopped because the base branch is red waits for a new commit: no failed label, the watcher starts it again.
        const red = s.status === "failed" ? this.redStop(s) : undefined;
        if (red) {
          // Keep the finding, so the hold stands even when the next check cannot read the head (else the story would start over at once).
          const branch = red.branch;
          const file = redFile(this.d.runsDir);
          await inOrder(`red-base:${this.repo}#${branch}`, async () => {
            const cur = readRed(file, this.repo, branch);
            if (cur && !cur.cleared) return;
            const prior = cur && cur.commit !== red.commit ? [{ commit: cur.commit, failing: cur.failing }, ...(cur.prior ?? [])].slice(0, 5) : cur?.prior;
            writeRed(file, this.repo, branch, { ...red, ...(prior?.length ? { prior } : {}), ...(cur?.fix ? { fix: cur.fix } : {}) });
          }).catch(() => {});
          // After the last new try the story keeps its failed label: it waits for a person, not for the next commit.
          const spent = this.baselineSpent(issue);
          const set = await this.labelAfterRun(issue, spent ? this.L.failed : undefined, this.allStatus);
          if (this.cfg.comment_on_failure) await this.store.comment(issue, `${redComment(s.runId, red)}${spent ? `\n\n${baselineSpentSentence()}` : ""}`).catch(() => {});
          this.act(spent ? `#${issue} tests were red ${ENV_RESTART_MAX + 1} times → ${labelNote(this.L.failed, set)}` : `#${issue} waits: ${redLine(red)}`);
          this.kick();
          return;
        }
        const label = split ? undefined : labelFor(s, this.L);
        const remove = s.status === "succeeded" ? [...this.allStatus, ...this.cfg.remove_on_done] : this.allStatus;
        const set = await this.labelAfterRun(issue, label, remove);
        // A run that is restarted by itself after a network failure is not reported yet: the comment comes after the last try.
        const restarts = label === this.L.failed && ["wait", "due"].includes(this.envPlan(s).kind);
        if (restarts) this.act(`#${issue} failed because of the environment → it is restarted by itself`);
        if (postsFailureComment(label, s, this.L.failed) && this.cfg.comment_on_failure && !restarts) await this.commentFailure(issue, s).catch(() => {});
        const asks = s.status === "stopped" && asksQuestions(s);
        const why = !asks && s.reason && !isTimeLimitStop(s.reason) ? explainError(s.reason) : undefined;
        this.act(finishedLine(issue, s, label, asks ? "asks questions" : why ? `${why.what}: ${why.why}` : undefined, set));
      });
    }).catch(() => {}); // prepare() can reject (no sign-in); the next check reconciles the labels
  }

  /** The status label write after a run ends. A failure is logged and does not stop the caller; false says it was not written. */
  private async labelAfterRun(issue: number, label: string | undefined, remove: string[]): Promise<boolean> {
    try {
      await this.labelInOrder(issue, label, remove);
      return true;
    } catch (e) {
      this.d.log(`[${this.cfg.id}] ! #${issue} ${labelNote(label, true)}: ${labelWriteError(e, this.labelFixMs)}; the next check corrects it`);
      return false;
    }
  }

  /** A status label write in the issue's label order; bounded, so a hung gh cannot hold the order (#1384). */
  private labelInOrder(n: number, label: string | undefined, remove: string[]): Promise<void> {
    return inOrder(this.labelKey(n), () => this.store.setLabels(n, label, remove, this.labelFixMs));
  }

  /** Label edits of one issue that can race (start, end, correction) go one after the other. */
  private labelKey(n: number) {
    return `labels:${this.repo}#${n}`;
  }

  /** A queued job's label turns to working as soon as it starts. Returns the function that stops waiting. */
  private labelWhenStarted(issue: number, runId: string): () => void {
    const stop = this.d.scheduler.onStarted((id) => {
      if (id !== runId) return;
      stop();
      if (this.stopped) return;
      // Sign-in (asRepo) has no time limit, so it happens before the run takes its place in the order (#1384).
      void this.asRepo(() => inOrder(this.labelKey(issue), async () => {
        if (!this.d.scheduler.isActive(runId)) return;
        await this.store.setLabels(issue, this.L.working, this.allStatus, this.labelFixMs);
        this.act(`#${issue} label → ${this.L.working} (its run started)`);
      })).catch(() => {}); // the next check corrects the label
    });
    return stop;
  }

  /** After a job was submitted: its label (working or queued), now and when it starts and ends. `current`: what the issue wears. */
  private async followJob(n: number, runId: string, current: string | undefined): Promise<void> {
    const want = jobLabel(this.d.scheduler.isActive(runId) ? "active" : "queued", this.L);
    this.labelWhenDone(n, runId);
    if (current !== want) await this.labelInOrder(n, want, this.allStatus);
  }

  private async issueClosed(issue: number): Promise<boolean> {
    try {
      return await this.store.isClosed(issue);
    } catch {
      return false; // unknown: count it as open
    }
  }

  /** Tell the issue why the run failed, with the tail of the failing step's output. */
  private async commentFailure(issue: number, s: RunSummary) {
    const next = this.failedHold({ number: issue, title: "" }, s, s.reason).next;
    const body = failureComment(s, next, appBase(this.d.publicUrl?.()));
    await this.store.comment(issue, this.envPlan(s).kind === "spent" ? `${body}\n\n${envSpentSentence(restartCause(s) ?? "network")}` : body);
  }

  /** What happens to this failed run after a failure of the environment: none when the setting is off or the run cannot be resumed. */
  private envPlan(run: RunSummary): EnvRestart {
    if (!this.cfg.restart_on_environment_failure || flowRetired(run)) return { kind: "none" };
    const plan = envRestart(run, (this.d.now ?? Date.now)(), this.d.envBackoffMs);
    // Without its workspace a run cannot be resumed. A run that failed before the work lost nothing: a new run replaces it.
    if ((plan.kind === "wait" || plan.kind === "due") && !this.hasWorkspace(run) && restartCause(run) !== "setup") return { kind: "none" };
    return plan;
  }

  private hasWorkspace(run: RunSummary): boolean {
    return !!run.workdir && existsSync(run.workdir);
  }

  /** Were the tests red before the change in the newest run of this story and in every one of the last new tries too? */
  private baselineSpent(issue: number): boolean {
    const flow = this.flowName();
    const newest = this.d.scheduler.newestWhere((b) => b.githubRepo === this.repo && b.issue === String(issue) && b.flow === flow);
    let red = 0;
    for (const b of newest) {
      try {
        const run = this.d.scheduler.get(b.dirName);
        if (run?.status !== "failed" || !isBaselineStop(run.history)) break;
      } catch {
        break; // unreadable: as before, the story waits for the next commit
      }
      if (++red > ENV_RESTART_MAX) return true;
    }
    return false;
  }

  /** Lock key for a run on this issue: per issue, or per watcher when runs share a branch. */
  private lockFor(n: number) {
    return this.cfg.one_at_a_time ? `${this.repo}#watcher:${this.cfg.id}` : `${this.repo}#${n}`;
  }

  /** An open PR whose head branch starts with pause_while_pr_open (then start nothing new). */
  private async pausingPr(): Promise<{ text: string; number: number; url?: string; title?: string; createdAt?: string } | undefined> {
    const prefix = this.cfg.pause_while_pr_open;
    if (!prefix) return undefined;
    const prs = await this.store.openChanges(100);
    const pr = prs.find((p) => p.state === "OPEN" && p.headRefName.startsWith(prefix));
    return pr ? { text: `PR #${pr.number} (${pr.headRefName})`, number: pr.number, url: pr.url, title: pr.title, createdAt: pr.createdAt } : undefined;
  }

  private startNew(issue: Issue, first?: { storyAt?: string }, envRestarts?: number) {
    const { flow } = loadFlow(this.flowName(), this.d.repo);
    const runId = this.submit(issue.number, "issue", {
      kind: "run", flow, task: "", repo: this.d.repo,
      vars: { trigger_label: this.cfg.label, ...this.cfg.vars, github_repo: this.repo, issue: String(issue.number), ...this.autoDefaultsVar() },
      ...(envRestarts ? { envRestarts } : {}),
    }, first);
    this.act(`#${issue.number} “${issue.title}” → run ${runId} · label → ${jobLabel(this.d.scheduler.isActive(runId) ? "active" : "queued", this.L)}`);
    return runId;
  }

  /** True when a process that is not a job of this server drives the run (see engine/run-driver.ts). */
  private drivenElsewhere(runId: string): boolean {
    if (this.d.scheduler.isActive(runId)) return false;
    const dir = runDirOf(this.d.runsDir, runId);
    return !!dir && runDriverHolder(dir) !== undefined;
  }

  /** Queues the resume. False, and nothing queued, when another process drives the run: it is left to that process. */
  private resume(issue: number, runId: string, why: string, decision?: { approved: boolean; by: string; note?: string }, labelled = false, first?: { storyAt?: string }, from?: string, asNewRun = false, envRestartTry = false, byPerson = false, dependencyTry = false): boolean {
    if (this.drivenElsewhere(runId)) {
      this.act(`#${issue} run ${runId} is driven by another process → left to it`);
      return false;
    }
    this.submit(issue, "issue", { kind: "resume", runId, ...(from ? { from } : {}), decision, ...(envRestartTry ? { envRestart: true as const } : {}), ...(dependencyTry ? { dependencyRetry: true as const } : {}), ...(byPerson ? { healer: "owner" as const } : {}) }, first, asNewRun);
    this.act(`#${issue} ${why} → resuming run ${runId}${labelled ? ` · label → ${jobLabel(this.d.scheduler.isActive(runId) ? "active" : "queued", this.L)}` : ""}`);
    return true;
  }

  /** Keys of the overrules that a run of this issue planned again (the live logs of all its runs). */
  private plannedOverrules(n: number): Set<string> {
    this.flushPlanned();
    const keys = new Set<string>();
    for (const b of this.d.scheduler.briefs()) {
      if (b.githubRepo !== this.repo || b.issue !== String(n)) continue;
      const dir = runDirOf(this.d.runsDir, b.dirName);
      if (!dir) continue;
      for (const k of plannedKeys(readLiveLog(dir))) keys.add(k);
    }
    for (const ks of this.plannedPending.values()) for (const k of ks) keys.add(k);
    return keys;
  }

  /** Planned lines that waited for their run folder (see plannedAgain): written as soon as the folder is there. */
  private plannedPending = new Map<string, string[]>();
  private flushPlanned(): void {
    for (const [runId, keys] of [...this.plannedPending]) {
      const dir = runDirOf(this.d.runsDir, runId);
      if (!dir) continue;
      for (const k of keys) appendLiveLog(dir, PLANNED_LINE(k));
      this.plannedPending.delete(runId);
    }
  }

  /** The overrules whose ack is posted but whose run was not planned again: in memory, plus those the issue and the run logs still show. Saved back to memory. */
  private pendingOverrules(n: number, comments: Comment[]): Overrule[] {
    const planned = this.plannedOverrules(n);
    const merged = new Map<string, Overrule>();
    for (const o of this.overruleAcked.get(n) ?? []) if (!planned.has(o.key)) merged.set(o.key, o);
    for (const o of ackedNotPlanned(comments, planned)) if (!merged.has(o.key)) merged.set(o.key, o);
    const list = [...merged.values()];
    if (list.length) this.rememberAcked(n, [...list]);
    else this.overruleAcked.delete(n);
    return list;
  }

  private rememberAcked(n: number, list: Overrule[]) {
    this.overruleAcked.delete(n);
    this.overruleAcked.set(n, list);
    if (this.overruleAcked.size > 5000) this.overruleAcked.delete(this.overruleAcked.keys().next().value!);
  }

  /** Posts a comment unless the same key is being posted right now (a given-up check may still be posting). False: skipped. A failed post rejects. */
  private async postOnce(n: number, key: string, body: string, alive: () => void): Promise<boolean> {
    if (this.overruleInFlight.has(key)) return false;
    alive();
    this.overruleInFlight.add(key);
    try {
      await this.store.comment(n, body, OVERRULE_GH_MS);
    } finally {
      this.overruleInFlight.delete(key);
    }
    return true;
  }

  /**
   * The open overrules of people with write access among `comments`. Read-only authors get one activity line (and a run log line);
   * a writer's malformed or unknown command gets one note. Rejects when a permission lookup or a note fails: the next check tries again.
   * `complete` is false when a note was being posted elsewhere.
   */
  private async checkOverrules(n: number, comments: Comment[], run: RunSummary | undefined, alive: () => void): Promise<{ ok: Overrule[]; complete: boolean }> {
    const acked = new Set((this.overruleAcked.get(n) ?? []).map((o) => o.key));
    const ok: Overrule[] = [];
    let complete = true;
    for (const o of findOverrules(comments)) {
      if (acked.has(o.key)) continue;
      const login = o.comment.author.login;
      let perm = this.overrulePerm.get(o.key);
      if (!perm) {
        if (o.comment.viewerDidAuthor === true && ghActsAsApp()) perm = "ok";
        else {
          const allowed = await this.access.writer(login, OVERRULE_GH_MS);
          alive();
          perm = allowed ? "ok" : "denied";
        }
        this.overrulePerm.set(o.key, perm);
        if (this.overrulePerm.size > 5000) this.overrulePerm.delete(this.overrulePerm.keys().next().value!);
        if (perm === "denied") {
          const line = `#${n} ignored /overrule from @${login} (no write access)`;
          this.act(line);
          if (run) appendLiveLog(run.runDir, line);
        }
      }
      if (perm === "denied") continue;
      if (o.kind === "ok") ok.push(o);
      else if (await this.postOnce(n, o.key, noteComment(o), alive)) this.act(`#${n} /overrule from @${login} not used (${o.kind === "malformed" ? "wrong format" : `no Q${o.q}`}) → note posted`);
      else complete = false;
    }
    return { ok, complete };
  }

  /**
   * /overrule after the merge: one follow-up draft per accepted overrule; no issue, no run, no label change.
   * "none": nothing open (or no updatedAt: not read); "seen": memo hit; "handled": a draft was posted;
   * "incomplete": something failed or was skipped, tried again next check; "unread": comments not readable.
   */
  private async followUps(n: number, updatedAt: string | undefined, run: RunSummary, reads: CommentReads, alive: () => void): Promise<"none" | "seen" | "handled" | "incomplete" | "unread"> {
    if (!updatedAt) return "none";
    if (this.overruleSeen.get(n) === updatedAt) return "seen";
    const comments = await reads.read(n);
    alive();
    if (!comments) { this.overruleSeen.delete(n); return "unread"; }
    let complete = false;
    let posted = 0;
    try {
      const got = await this.checkOverrules(n, comments, run, alive);
      complete = got.complete;
      for (const o of got.ok) {
        if (await this.postOnce(n, o.key, followUpComment({ number: n }, o), alive)) {
          posted++;
          const line = `#${n} overruled by @${o.comment.author.login} after the merge → follow-up draft posted`;
          this.act(line);
          appendLiveLog(run.runDir, line);
        } else complete = false;
      }
    } catch (e) {
      complete = false;
      alive();
      this.d.log(`[${this.cfg.id}] ! #${n} /overrule: ${errorLine((e as Error).message)}; tried again at the next check`);
    }
    if (complete) this.overruleSeen.set(n, updatedAt);
    else this.overruleSeen.delete(n);
    return posted ? "handled" : complete ? "none" : "incomplete";
  }

  /** /overrule on merged stories outside the trigger list (closed, or label removed): one search per check (#704). Returns the issues it kept. */
  private async sweepMerged(o: { listed: Set<number>; every?: Issue[]; excluded: Set<string>; reads: CommentReads; followedUp: Set<number>; alive: () => void }): Promise<Set<number>> {
    o.alive();
    let found: { number: number; updatedAt?: string }[];
    try {
      const got = await this.store.searchOverrules({ since: followUpSince(Date.now()), limit: FOLLOWUP_SEARCH_LIMIT, timeoutMs: OVERRULE_GH_MS });
      found = Array.isArray(got) ? got : [];
    } catch (e) {
      o.alive();
      this.d.log(`[${this.cfg.id}] ! /overrule sweep: ${errorLine((e as Error).message)}`);
      return new Set();
    }
    o.alive();
    if (found.length >= FOLLOWUP_SEARCH_LIMIT) this.d.log(`[${this.cfg.id}] /overrule sweep: ${FOLLOWUP_SEARCH_LIMIT} issues found, the limit; older ones are skipped`);
    const idx = this.olderIndex();
    const sch = this.d.scheduler;
    const kept = new Set<number>();
    const done = new Set<number>();
    for (const f of found) {
      const n = f?.number;
      if (!Number.isSafeInteger(n) || n < 1 || done.has(n) || o.listed.has(n)) continue;
      done.add(n);
      const dir = idx.get(String(n));
      const run = dir ? sch.get(dir) : undefined;
      if (!run || run.runId !== dir || flowRetired(run) || !codeMerged(run)) continue;
      let labels = o.every?.find((i) => i.number === n)?.labels.map((l) => l.name);
      if (!labels) {
        try {
          const view = await this.store.stateAndLabels(n, OVERRULE_GH_MS);
          o.alive();
          labels = view.labels.map((l) => l.name);
        } catch (e) {
          o.alive();
          this.d.log(`[${this.cfg.id}] ! #${n} /overrule sweep: its labels could not be read; tried again at the next check`);
          continue;
        }
      }
      if (labels.some((l) => o.excluded.has(l))) continue;
      kept.add(n);
      const queued = sch.isQueued(run.runId) || sch.queue().pending.some((p) => p.githubRepo === this.repo && p.issue === String(n));
      const busy = queued ? "queued" as const : sch.isActive(run.runId) ? "active" as const : undefined;
      const a = overruleAction(run, busy, hasPlanStep(run));
      if (a === "wait") this.overruleSeen.delete(n);
      else if (a === "followup") {
        // A skipped read (budget used up, slow issue) comes back as "unread": the issue is protected from label changes too.
        const r = await this.followUps(n, f.updatedAt, run, o.reads, o.alive);
        if (r === "handled" || r === "incomplete" || r === "unread") o.followedUp.add(n);
      }
    }
    return kept;
  }

  /** Posts the ack of each overrule (once) and keeps it in memory until the run is submitted. False: one is being posted elsewhere. */
  private async ackOverrules(n: number, list: Overrule[], alive: () => void): Promise<boolean> {
    for (const o of list) {
      if ((this.overruleAcked.get(n) ?? []).some((a) => a.key === o.key)) continue;
      if (!(await this.postOnce(n, o.key, acceptedComment(o), alive))) return false;
      this.rememberAcked(n, [...(this.overruleAcked.get(n) ?? []), o]); // at once: a given-up check keeps what it posted
      this.act(`#${n} overrule of Q${o.q} by @${o.comment.author.login} accepted`);
    }
    return true;
  }

  /** The run was submitted for these overrules: say so in its log (the proof after a restart) and forget them. */
  private plannedAgain(n: number, runId: string, list: Overrule[]) {
    // The run folder is reserved by the run itself (#824), so it is never made here: the lines wait in memory until it exists.
    const dir = runDirOf(this.d.runsDir, runId);
    if (dir) for (const o of list) appendLiveLog(dir, PLANNED_LINE(o.key));
    else {
      this.plannedPending.set(runId, [...(this.plannedPending.get(runId) ?? []), ...list.map((o) => o.key)]);
      for (const old of [...this.plannedPending.keys()].slice(0, Math.max(0, this.plannedPending.size - 200))) this.plannedPending.delete(old);
    }
    const keys = new Set(list.map((o) => o.key));
    const rest = (this.overruleAcked.get(n) ?? []).filter((o) => !keys.has(o.key));
    if (rest.length) this.overruleAcked.set(n, rest);
    else this.overruleAcked.delete(n);
  }

  /** A hold for a reason; the text comes from the next-step module. */
  private held(kind: NextKind, issue?: { number: number; title: string }, data: NextData = {}): Hold {
    const issueUrl = issue ? `https://github.com/${this.repo}/issues/${issue.number}` : undefined;
    return toHold(nextStep(kind, { repo: this.repo, issue: issue?.number, title: issue?.title }, { watched: true, issueUrl, ...data }));
  }

  /**
   * A hold for a story held back for bug stories: "a bug story goes first" only while one of this repository is queued or
   * running now (read fresh, so a bug story queued earlier in this check counts). Else nothing known holds it.
   */
  private bugFirst(issue: { number: number; title: string }, data: NextData = {}): Hold {
    return this.held(bugStoryLive(this.d.scheduler.queue(), this.repo) ? "bug_first" : "held_unknown", issue, data);
  }

  /** A hold for an issue with the failed label: the run's own record when it failed, else a plain one (a cancelled run also gets the label). */
  private failedHold(issue: { number: number; title: string }, run?: RunSummary, reason?: string): Hold {
    if (run?.status === "failed") {
      const next = runNextStep(run, { watched: true, failedLabel: this.L.failed, title: issue.title, retired: flowRetired(run) });
      if (next.kind === "failed") return toHold(next);
    }
    return this.held("failed", issue, { failedLabel: this.L.failed, runId: run?.runId, reason, retired: !!run && flowRetired(run) });
  }

  /** A hold for an issue whose run exists. */
  private heldRun(issue: Issue, run: RunSummary, extra: Parameters<typeof runNextStep>[1] = {}): Hold {
    return toHold(runNextStep(run, { watched: true, failedLabel: this.L.failed, title: issue.title, retired: flowRetired(run), ...extra }));
  }

  /** A hold from a waiting label alone (no run waits that way): listed as waiting for you, nothing changes. */
  private labelHold(issue: Issue, open?: { questions: number; since?: string }): Hold {
    return { ...this.held("questions", issue, open?.questions ? { questions: open.questions } : {}), byLabel: true, ...(open?.since ? { since: open.since } : {}) };
  }

  /** The open issues with a waiting label from the label query: a few pages per check, continuing where the last check stopped. */
  private async waitingFromLabels(alive: () => void): Promise<RestIssue[]> {
    for (const label of new Set([this.L.needsInfo, this.L.waiting])) {
      let r: Awaited<ReturnType<StoryStore["listOpenByLabelPages"]>>;
      try {
        r = await this.store.listOpenByLabelPages(label, { fromPage: this.waitingCursor.get(label) ?? 1, pages: this.waitingListPages, timeoutMs: 30_000 });
      } catch (e) {
        alive();
        this.d.log(`[${this.cfg.id}] ! waiting label ${label}: ${errorLine((e as Error).message)}`);
        continue;
      }
      alive();
      const m = this.waitingPages.get(label) ?? new Map<number, RestIssue[]>();
      for (const [p, list] of r.pages) m.set(p, list);
      if (r.next === 1) {
        const last = Math.max(...r.pages.keys());
        for (const p of [...m.keys()]) if (p > last) m.delete(p);
      }
      this.waitingPages.set(label, m);
      this.waitingCursor.set(label, r.next);
    }
    return [...this.waitingPages.values()].flatMap((m) => [...m.values()].flat());
  }

  /** Open issues with a waiting label outside the trigger list: listed under Needs you, never changed (#653). */
  private async addExtras(o: { listed: Set<number>; whole?: Issue[]; excluded: Set<string>; reads: CommentReads; holds: Hold[]; tracked: TrackedIssue[]; alive: () => void }) {
    type Row = { number: number; title: string; state?: string | null; labels: ({ name?: string } | string)[] };
    let all: Row[];
    if (o.whole) {
      all = o.whole;
      this.waitingPages.clear();
      this.waitingCursor.clear();
    } else all = await this.waitingFromLabels(o.alive);
    const labelNamesOf = (i: Row) => i.labels.map((l) => (typeof l === "string" ? l : l.name ?? ""));
    const byNo = new Map(all.map((i) => [i.number, i]));
    const newest = new Map<string, RunBrief>(); // the newest run of each issue of this repository, in any flow
    for (const b of this.d.scheduler.briefs()) {
      if (b.githubRepo !== this.repo || !b.issue || newest.has(b.issue)) continue;
      newest.set(b.issue, b);
    }
    const kept: { number: number; title: string; label: string; linked?: RunSummary }[] = [];
    for (const e of extraWaitingIssues(all, o.listed, this.L, o.excluded)) {
      const b = newest.get(String(e.number));
      const found = b ? this.d.scheduler.get(b.dirName) : undefined;
      const run = found && b && found.runId === b.dirName ? found : undefined;
      const triggered = labelNamesOf(byNo.get(e.number)!).includes(this.cfg.label);
      if (run?.parkedAt && !triggered) continue;
      kept.push({ ...e, ...(run && waitsAs(run, e.label, this.L) ? { linked: run } : {}) });
    }
    const asking = kept.filter((e) => e.label === this.L.needsInfo);
    const askNo = new Set(asking.map((e) => e.number));
    for (const n of [...this.readMemo.keys()]) if (!askNo.has(n)) this.readMemo.delete(n);
    const now = Date.now();
    const fresh = (n: number) => { const m = this.readMemo.get(n); return !!m && m.ok && now - m.at < EXTRA_READ_MEMO_MS; };
    // Never read first, then the oldest attempt. A failed attempt counts as an attempt, so it does not block the others.
    const order = asking.filter((e) => !fresh(e.number)).sort((a, b) => (this.readMemo.get(a.number)?.at ?? -1) - (this.readMemo.get(b.number)?.at ?? -1) || a.number - b.number);
    let count = 0;
    for (const e of order) {
      if (count >= EXTRA_READS_PER_CHECK || o.reads.exhausted) break;
      if (!o.reads.canRead(e.number)) continue; // slow right now: the next one gets the read
      o.alive();
      const c = await o.reads.read(e.number);
      count++;
      this.readMemo.set(e.number, c ? { at: Date.now(), ok: true, open: openQuestion(c) } : { at: Date.now(), ok: false });
    }
    const open = (n: number) => (fresh(n) ? this.readMemo.get(n)?.open : undefined);
    o.alive();
    for (const e of kept) {
      const issue: Issue = { number: e.number, title: e.title, labels: [] };
      const q = e.label === this.L.needsInfo ? open(e.number) : undefined;
      if (e.linked) o.holds.push({ ...this.heldRun(issue, e.linked, e.linked.status === "stopped" && q ? { questions: q.questions } : {}), byLabel: true });
      else o.holds.push(this.labelHold(issue, q));
      o.tracked.push({ issue: e.number, title: e.title, ...(e.linked ? { runId: e.linked.runId } : {}), extra: true });
    }
  }

  /** Sets a status label that did not match the newest run (no work starts), and logs the repair with its result. */
  /** Read again just before a check resumes a run by itself (#1261): its issue list and run record may be minutes old. False, with an activity line, when the issue was seen closed after `mark`, or the run is gone, changed (status or reason), cancelled for good, or already active or queued. Never awaits. */
  private stillResumable(n: number, was: RunSummary, mark: number): boolean {    if (seenClosedAfter(this.repo, n, mark)) {
      this.act(`#${n} was closed meanwhile → run ${was.runId} is not resumed`);
      return false;
    }
    let now: RunSummary | undefined;
    try {
      now = this.d.scheduler.get(was.runId);
    } catch {
      now = undefined; // unreadable counts as gone: nothing is queued
    }
    if (!now || now.status !== was.status || now.reason !== was.reason || cancelledForGood(now)
      || this.d.scheduler.isActive(was.runId) || this.d.scheduler.isQueued(was.runId)) {
      this.act(`#${n} run ${was.runId} changed meanwhile (${now?.status ?? "gone"}) → not resumed`);
      return false;
    }
    return true;
  }

  /** No job of the run waits or runs, and the wait after an earlier try of its retry has passed (#1630). */
  private mayQueueDependencyRetry(runId: string): boolean {
    const { scheduler, now = Date.now } = this.d;
    return !scheduler.isActive(runId) && !scheduler.isQueued(runId) && dependencyTriesFor(scheduler).mayTry(runId, now());
  }

  /** `stillResumable`, and the run was not parked, archived or retried since. */
  private stillRetryable(n: number, was: RunSummary, mark: number): boolean {
    if (!this.stillResumable(n, was, mark)) return false;
    const now = this.d.scheduler.get(was.runId);
    return !!now && dependencyRetryDue(now);
  }

  /**
   * `skipIf` is asked after the wait for the issue's order and, for a local story, under its lock with the story as it is then.
   * `fresh` reads the story again after that wait, right before `skipIf` and the write; false writes nothing.
   */
  private async correctLabel(n: number, label: string | undefined, runId: string, remove: string[], o?: { timeoutMs?: number; alive?: () => void; fresh?: () => Promise<boolean>; skipIf?: (story?: LocalStoryFacts) => boolean }): Promise<boolean> {
    const repair = { repo: this.repo, issue: n, label, runId, at: new Date().toISOString() };
    let givenUp = false;
    let skipped = false;
    try {
      // Checked inside the issue's label order, and again under the story lock of a local store (the store's guard), right
      // before the write: a check given up while it waited for the order or for the lock writes nothing.
      const alive = o?.alive;
      const checked = alive ? () => { try { alive(); } catch (e) { givenUp = true; throw e; } } : undefined;
      const guard = (story?: LocalStoryFacts) => {
        checked?.();
        if (o?.skipIf?.(story)) throw new ClosedMeanwhile(); // closed or changed while the write waited for the story lock (#1337)
      };
      await inOrder(this.labelKey(n), async () => {
        checked?.();
        // the read comes first: what skipIf says must still hold when the write starts
        if ((o?.fresh && !(await o.fresh())) || o?.skipIf?.()) { skipped = true; return; } // closed or changed while this waited: no write (#1261)
        await this.store.setLabels(n, label, remove, o?.timeoutMs ?? this.labelFixMs, guard);
      });
    } catch (e) {
      if (e instanceof ClosedMeanwhile) skipped = true;
      else {
        if (!givenUp) recordRepair(labelCorrected(repair, "failed"));
        throw e;
      }
    }
    if (skipped) return false; // nothing was written, so nothing is recorded as done
    recordRepair(labelCorrected(repair, "done"));
    return true;
  }

  /**
   * The one label correction self-healing may make (#1603): an open story whose newest run is this failed run, and that
   * wears exactly the working or the queued label while nothing of it runs or waits, gets the failed label. A story with
   * no status label is left alone: the next check could start a new run for it. `dryRun` only says whether there is
   * something to correct. `may` is asked again right before the write.
   */
  async correctStatusLabel(issue: number, runId: string, o: { may: () => boolean; dryRun?: boolean }): Promise<LabelCorrection> {
    if (this.retired || this.cfg.source !== "issues") return "refused";
    return this.asRepo(async (): Promise<LabelCorrection> => {
      const mark = closedMark();
      /** The status labels of the story; undefined when it is not an open story (no epic, no pull request). */
      const wornNow = async (): Promise<string[] | undefined> => {
        const got = await this.store.get(issue, this.labelFixMs);
        if (!got || String(got.state).toLowerCase() !== "open" || (got as { pull_request?: unknown }).pull_request) return undefined;
        const names = (got.labels ?? []).map((l) => (typeof l === "string" ? l : (l.name ?? "")));
        if (isTrackingEpic({ number: issue, body: got.body, labels: names })) return undefined;
        const lower = names.map((n) => n.toLowerCase());
        return this.allStatus.filter((s) => lower.includes(s.toLowerCase()));
      };
      const fits = async (): Promise<boolean> => {
        const worn = await wornNow();
        return worn?.length === 1 && isBusyLabel(worn[0], this.L);
      };
      /** Synchronous: it also runs right before the write. */
      const idle = (): boolean => {
        const newest = this.d.scheduler.briefs().find((b) => b.githubRepo === this.repo && b.issue === String(issue));
        if (this.retired || seenClosedAfter(this.repo, issue, mark) || newest?.dirName !== runId) return false;
        let run: RunSummary | undefined;
        try {
          run = this.d.scheduler.get(runId);
        } catch {
          return false;
        }
        if (this.retryAsks().unavailable || this.retryAsks().has(issue, runId)) return false; // a retry asked for (#2063)
        return !!run && run.status === "failed" && labelFor(run, this.L) === this.L.failed && !this.issueBusy(issue, run);
      };
      /** Exactly one status label, and it is the working or the queued one. */
      const fitting = (names: readonly string[]): boolean => {
        const lower = names.map((n) => n.toLowerCase());
        const worn = this.allStatus.filter((s) => lower.includes(s.toLowerCase()));
        return worn.length === 1 && isBusyLabel(worn[0], this.L);
      };
      if (!idle() || !(await fits())) return "not-needed";
      if (o.dryRun) return o.may() ? "possible" : "refused";
      let refused = false;
      try {
        // asked again after the wait for the order and, for a local story, under its lock with the labels it has then
        await this.correctLabel(issue, this.L.failed, runId, this.allStatus, {
          // GitHub has no story lock: read the story again inside the order; a failed read writes nothing
          fresh: async () => {
            const ok = await fits().catch(() => false);
            refused ||= !ok;
            return ok;
          },
          skipIf: (story) => (refused = !o.may() || !idle() || (!!story && (story.state !== "open" || !fitting(story.labels)))),
        });
      } catch {
        // a write can fail after the label was changed: the story says what happened
      }
      if (refused) return "refused";
      try {
        const worn = await wornNow();
        if (worn?.length !== 1 || worn[0] !== this.L.failed) return "not-done";
      } catch {
        return "unconfirmed";
      }
      this.act(`#${issue} label → ${this.L.failed} (self-healing)`);
      return "done";
    });
  }

  /** A status label write in the issue's label order, skipped when the issue was seen closed since `mark` (#1261, #1337). True when written. */
  private async labelUnlessClosed(n: number, label: string | undefined, remove: string[], mark: number, alive: () => void): Promise<boolean> {
    try {
      return await inOrder(this.labelKey(n), async () => {
        // A check given up while it waited in the order writes nothing; the write is bounded, so a hung gh cannot hold the order.
        alive();
        if (seenClosedAfter(this.repo, n, mark)) return false;
        await this.store.setLabels(n, label, remove, this.labelFixMs, () => {
          alive();
          if (seenClosedAfter(this.repo, n, mark)) throw new ClosedMeanwhile();
        });
        return true;
      });
    } catch (e) {
      if (e instanceof ClosedMeanwhile) return false;
      throw e;
    }
  }

  /**
   * Adds the issues a signed webhook named (#1751) that the list (cut at 100) does not have. A ticket is a hint, not a way around the
   * gates: the issue must be open with the watcher's label, and then goes through the same gates as the listed ones. A ticket that
   * cannot be read now waits for the next check.
   */
  private async addTicketIssues(tickets: readonly string[], issues: Issue[], alive: () => void): Promise<void> {
    for (const t of tickets) {
      const n = Number.parseInt(t, 10);
      if (issues.some((i) => i.number === n)) continue;
      let got: Awaited<ReturnType<typeof this.store.get>>;
      try {
        got = await this.store.get(n, 20_000);
      } catch (e) {
        alive();
        if (!/HTTP 410/i.test((e as Error).message)) { // 410: the issue was deleted, it is not ready like a missing one
          this.takenTickets.delete(t);
          this.d.log(`[${this.cfg.id}] ! webhook ticket #${n} could not be read, the next check tries again: ${errorLine((e as Error).message)}`);
          continue;
        }
      }
      alive();
      const names = got ? issueLabelNames(got) : [];
      const isPull = (got as { pull_request?: unknown } | undefined)?.pull_request;
      if (got && !isPull && isOpenRestIssue(got) && names.includes(this.cfg.label)) {
        issues.push({ number: got.number, title: got.title, labels: names.map((name) => ({ name })), body: got.body ?? "", createdAt: got.created_at } as Issue);
      } else {
        this.d.log(`[${this.cfg.id}] webhook ticket #${n} is not ready: it is not an open issue with the label "${this.cfg.label}"; nothing is started for it`);
      }
    }
  }

  /**
   * A ticket the list does not show is the only way this watcher sees its issue: a check that could not read something of it, a story
   * that waits (dependency, limit, release, answer, approval, retry) and a run that was started must all find it again. So it stays
   * pending until the issue is not ready any more (closed, without the label: see `addTicketIssues`), is excluded, is an epic or is
   * done. A ticket in a complete list (`seen`) is finished at once: every later check reads that issue anyway.
   */
  private keepTickets(issues: readonly Issue[], seen: ReadonlySet<number>, unread: ReadonlySet<number>): void {
    for (const t of [...this.takenTickets.keys()]) {
      const n = Number.parseInt(t, 10);
      const issue = issues.find((i) => i.number === n);
      if (!issue || seen.has(n)) continue;
      const names = issue.labels.map((l) => l.name);
      // Not finished while something of it could not be read, also with a `done` label: that label can stand beside a waiting one.
      const finished = !unread.has(n) && (names.some((l) => this.cfg.exclude_labels.includes(l)) || isTrackingEpic(issue) || (names.includes(this.L.done) && !this.workOf(n)));
      if (!finished) this.takenTickets.delete(t);
    }
  }

  private async tickIssues(mine: number, checkStartedAt: number) {
    // A check that was given up (timeout) must not start runs or store holds next to a newer check.
    // `mine` is the token of the tick itself, so a check whose sign-in or setup outlasted the timeout is already given up here.
    const alive = () => { if (mine !== this.tickToken || this.retired) throw new Error("this check was given up"); };
    // Taken before any list is read: a close seen after this point is newer than what this check knows (#1261).
    const closedFrom = closedMark();
    const closedNow = (n: number) => () => seenClosedAfter(this.repo, n, closedFrom);
    alive();
    const tickets = [...this.takenTickets.keys()];
    const issues = await this.store.listOpenWithLabel(this.cfg.label, { limit: 100 });
    alive();
    const whole = issues.length < 100; // before the tickets are added: is the list complete?
    const seen = new Set(whole ? issues.map((i) => i.number) : []);
    await this.addTicketIssues(tickets, issues, alive);
    // All issues, read once per check and shared with the other watchers of this repository; also saved as the issue list file.
    let everyIssue: Issue[] | undefined; // all issues, for the dependency check
    const list = await freshIssueList(this.repo, { since: checkStartedAt, pages: this.issueListPages, wanted: () => mine === this.tickToken && !this.retired });
    alive();
    if (list.ok) {
      everyIssue = list.issues.map((i) => ({
        number: i.number, title: i.title, labels: i.labels.map((l) => ({ name: typeof l === "string" ? l : l.name ?? "" })), state: i.state, body: i.body ?? "",
        ...(typeof i.state_reason === "string" && i.state_reason ? { stateReason: i.state_reason } : {}),
      }));
      for (const i of everyIssue) if (i.state?.toUpperCase() === "CLOSED") noteSeenClosed(this.repo, i.number);
      if (list.saveError) this.d.log(`[${this.cfg.id}] ! issue list not saved: ${list.saveError}`);
    } else {
      this.d.log(`[${this.cfg.id}] ! issue list: ${list.error}`);
    }
    const wholeList = list.ok && !list.cut ? everyIssue : undefined; // before allIssues can replace everyIssue
    const prioLabels = this.cfg.priority_labels.filter((l) => l.trim());
    // The list is cut at 100 and has no order we can use: ask for the bug stories on their own, so none is missed.
    if (!whole && prioLabels.length) {
      const extra = await this.store.listOpenWithAnyLabel(this.cfg.label, prioLabels, { limit: 1000 }); // gh pages through the results up to the limit
      const have = new Set(issues.map((i) => i.number));
      for (const i of extra) if (!have.has(i.number)) issues.push(i);
    }
    // A red base branch (see src/red-base.ts); the fix story it made goes ahead of the waiting stories.
    let red: RedResult | undefined;
    // The error budget (#1032): while a target of this repository has used its budget, reliability work goes first and feature stories wait.
    let budget: RepoBudget | undefined;
    try {
      budget = await this.d.budget?.(this.repo);
    } catch {
      budget = undefined; // no answer: the normal order
    }
    alive();
    const budgetOn = !!budget?.active;
    let reliabilityEpicSet: Set<number> | undefined;
    const reliabilityWork = (i: Issue) => isReliabilityWork(i, (reliabilityEpicSet ??= reliabilityEpics(everyIssue ?? [])), this.cfg.priority_labels);
    const prio = (i: Issue) => goesFirst(i, this.cfg.priority_labels) || (red?.state.fix?.label === this.cfg.label && red.state.fix.issue === i.number) || (budgetOn && reliabilityWork(i));
    let rule: DoneRule | undefined;
    const allIssues = async () => {
      if (!everyIssue) {
        everyIssue = await this.store.listWithBodies(500);
        for (const i of everyIssue) if (i.state?.toUpperCase() === "CLOSED") noteSeenClosed(this.repo, i.number);
      }
      return everyIssue;
    };
    // part number → original number, from the "Part of #N" lines; built once per check
    let splitIndex: Map<number, number> | undefined;
    const splitsOf = (every: Issue[]): Map<number, number> => {
      if (!splitIndex) {
        splitIndex = new Map();
        for (const i of every) {
          const o = partOfIssue(i);
          if (o !== undefined) splitIndex.set(i.number, o);
        }
      }
      return splitIndex;
    };
    // Split originals are replaced by their parts only when the list is complete (not cut, read ok). A cut or fallback list
    // may lack an unfinished part; then the original keeps holding the story.
    const expandSplits = (deps: number[], self: number, every: Issue[]): number[] =>
      splitDeps(deps, self, every, splitsOf(every), list.ok && !list.cut);
    const openDepsOf = async (issue: Issue) => {
      const body = issue.body ?? "";
      if (!/depends\s+on|blocked\s+by/i.test(body) && !body.includes(DEPS_MARK)) return [];
      const every = await allIssues();
      return openDependencies(expandSplits(dependencies(body, issue.number, every), issue.number, every), every, (rule ??= this.doneRule()));
    };
    const openFoundryDepsOf = async (issue: Issue) => {
      const marked = foundryDependsOn(issue.body ?? "").filter((n) => n !== issue.number);
      if (!marked.length) return [];
      const every = await allIssues();
      return openDependencies(expandSplits(marked, issue.number, every), every, (rule ??= this.doneRule()));
    };
    const cross = this.cross;
    // The read slots of this check go to the references of the open issues it looks at (see CrossDeps.startCheck).
    cross.startCheck([...issues, ...(everyIssue ?? []).filter((i) => (i.state ?? "open").toUpperCase() !== "CLOSED")]);
    // A stopped watcher reads no issue of another repository (its sign-ins go when this check ends).
    const crossAlive = () => { alive(); if (this.stopped) throw new Error("this watcher was stopped"); };
    /** Same-repository issues first, then issues of other repositories (`repo`). */
    const blockedBy = async (issue: Issue): Promise<BlockerRef[]> => {
      const own = await (this.cfg.wait_for_dependencies ? openDepsOf(issue) : openFoundryDepsOf(issue));
      const body = issue.body ?? "";
      const others = body.includes("#") ? await cross.blockers(issue, !this.cfg.wait_for_dependencies, crossAlive) : [];
      // Only read the issue list (and build the split index from it) when there is a blocker: the index is built once, from the first list it sees.
      let dropped = new Set<number>();
      if (own.length) {
        const every = await allIssues();
        dropped = droppedBlockers(own, splitsOf(every), every);
      }
      return [...own.map((n) => (dropped.has(n) ? { issue: n, notPlanned: true as const } : { issue: n })), ...others];
    };
    const refText = (b: BlockerRef) => (b.repo ? `${b.repo}#${b.issue}` : `#${b.issue}`);
    /** A blocker's record; an issue of another repository has none (it is not followed further). */
    const describeRef = (b: BlockerRef, seen: Set<number>): Promise<BlockerInfo> =>
      b.repo
        ? Promise.resolve({ issue: b.issue, repo: b.repo, ...(b.notPlanned ? { notPlanned: true as const } : {}), ...(b.noSignIn ? { noSignIn: true as const } : {}) })
        : b.notPlanned
          ? Promise.resolve({ issue: b.issue, notPlanned: true as const })
          : describeBlocker(b.issue, seen);
    /** What a blocker is doing: its hold, its newest run (any flow), or what it waits for itself. */
    const describeBlocker = async (b: number, seen: Set<number>): Promise<BlockerInfo> => {
      const own = holds.find((h) => h.issue === b)?.next;
      if (own) return { issue: b, next: own };
      anyRuns ??= this.latestRuns("issue", true);
      const r = anyRuns.get(String(b));
      if (r) return { issue: b, next: runNextStep(r, { watched: true, failedLabel: this.L.failed, retired: flowRetired(r) }) };
      const blocker = everyIssue?.find((i) => i.number === b);
      if (!blocker || seen.has(b)) return { issue: b };
      const deps = (await blockedBy(blocker)).filter((d) => d.repo || !seen.has(d.issue));
      if (!deps.length) return { issue: b };
      const next = nextStep("dependency", { repo: this.repo, issue: b, title: blocker.title }, {
        watched: true, issueUrl: `https://github.com/${this.repo}/issues/${b}`,
        blockers: await Promise.all(deps.map((d) => describeRef(d, new Set([...seen, b])))),
      });
      return { issue: b, next };
    };
    // A Docker version story that could not be filed when its run ended is tried again here (see src/test-env-story.ts).
    try {
      await fileDockerApiStories({ repo: this.repo, runs: this.repoRuns((b) => !b.localTest && needsDockerApiStory(b)), store: this.store, stateFile: dockerApiStateFile(this.d.runsDir), log: (m) => this.act(m) });
    } catch (e) {
      this.d.log(`[${this.cfg.id}] ! ${dockerApiProblem(e)}`);
    }
    alive();
    // Quarantined tests: file their repair stories and end the quarantines that are over (see src/quarantine.ts).
    try {
      await upkeepQuarantines({ repo: this.repo, runs: this.d.scheduler.newestWhere((b) => b.githubRepo === this.repo && !b.localTest),
        runsOf: (n) => this.repoRuns((b) => !b.localTest && b.issue === String(n) && b.status === "succeeded"), runsDir: this.d.runsDir, store: this.store, label: this.cfg.label, log: (m) => this.act(m) });
    } catch (e) {
      this.d.log(`[${this.cfg.id}] ! ${quarantineProblem(e)}`);
    }
    alive();
    // GitHub CI on develop and main (see src/ci-watch.ts). A failure never fails the check.
    if (!this.access.local) {
      try {
        const ci = await watchCi({
          repo: this.repo, file: ciWatchFile(this.d.runsDir), ...this.ciBranches(), label: this.cfg.label, store: this.store, alive,
          noStory: () => autonomyRefuses(runAutonomyAtStart({ githubRepo: this.repo, flow: this.flowName() }).autonomy.level, "push") ? CI_NO_STORY_AUTONOMY : undefined,
          log: (m) => this.act(m.replace(/^! /, "")),
        });
        alive();
        // A story closed in this check must not start; one made in this check may start now.
        for (let i = issues.length - 1; i >= 0; i--) if (ci.closed.includes(issues[i]!.number)) issues.splice(i, 1);
        for (const m of ci.made) {
          if (!issues.some((i) => i.number === m.number)) issues.push({ number: m.number, title: m.title, labels: [{ name: this.cfg.label }], body: m.body ?? "", createdAt: m.created_at } as Issue);
        }
      } catch (e) {
        alive();
        this.d.log(`[${this.cfg.id}] ! GitHub CI: ${errorLine((e as Error).message)}`);
      }
      // Pull requests of dependency-update bots (see src/bot-prs.ts). A failure never fails the check.
      try {
        await watchBotPrs({ repo: this.repo, file: ciWatchFile(this.d.runsDir), setting: botPrsSettingOf(this.cfg), alive, log: (m) => this.act(m.replace(/^! /, "")) });
        alive();
      } catch (e) {
        alive();
        this.d.log(`[${this.cfg.id}] ! Bot pull requests: ${errorLine((e as Error).message)}`);
      }
    }
    // A queued resume of a run that ended in another process (e.g. `scf resume` in a terminal) is not needed any more.
    for (const b of this.d.scheduler.dropEndedResumes((x) => x.githubRepo === this.repo && !!x.issue)) this.act(`#${b.issue} run ${b.runId} ended (${b.status}) outside this server → its queued resume is dropped`);
    const runs = this.latestRuns("issue");
    dependencyTriesFor(this.d.scheduler).prune(this.d.runsDir);
    const redFlow = this.redFlow();
    if (redFlow) {
      const own = [...(this.cfg.exclude_labels ?? [])];
      const eligible = (labels: string[]) => labels.includes(this.cfg.label) && !labels.some((l) => own.includes(l));
      try {
        const urgent = this.redUrgent;
        this.redUrgent = false;
        red = await inOrder(`red-base:${this.repo}#${redFlow.branch}`, () => checkRed({
          repo: this.repo, branch: redFlow.branch, label: this.cfg.label, file: redFile(this.d.runsDir), urgent,
          stops: this.baseStops(redFlow.branch),
          listed: new Map(issues.map((i) => [i.number, i.labels.map((l) => l.name)])),
          greens: () => this.baseGreens(redFlow.branch),
          head: () => readMain(this.repo, redFlow.branch, 30_000),
          commits: (from, to) => readCommits(this.repo, from, to, 20_000),
          store: this.store, alive, eligible,
          noStory: () =>
            goesFirst({ labels: [{ name: this.cfg.label }] }, redFlow.hotfix) ? NO_STORY_HOTFIX
              : autonomyRefuses(runAutonomyAtStart({ githubRepo: this.repo, flow: this.flowName() }).autonomy.level, "push") ? NO_STORY_AUTONOMY
                : undefined,
          log: (m) => this.act(m.replace(/^! /, "")),
        }));
        alive();
        if (red?.made) {
          const m = red.made;
          issues.push({ number: m.number, title: m.title, labels: [{ name: this.cfg.label }], body: m.body ?? "", createdAt: m.created_at } as Issue);
        } else if (red?.held && red.state.fix?.label === this.cfg.label && !issues.some((i) => i.number === red!.state.fix!.issue)) {
          const fixNo = red.state.fix.issue;
          const got = await this.store.get(fixNo, 20_000).catch(() => undefined);
          alive();
          if (got && isOpenRestIssue(got) && eligible(issueLabelNames(got))) {
            issues.push({ number: got.number, title: got.title, labels: issueLabelNames(got).map((name) => ({ name })), body: got.body ?? "", createdAt: got.created_at } as Issue);
          }
        }
      } catch (e) {
        alive();
        this.d.log(`[${this.cfg.id}] ! red base: ${errorLine((e as Error).message)}`);
        red = undefined;
      }
    }
    let olderIdx: Map<string, string> | undefined;
    const budgetLeft = this.budgetLeft();
    const ownerLeft = this.ownerBudgetLeft();
    const projectLeft = this.projectLeftNow();
    let started = 0;
    let firstStarted = 0; // bug stories started or queued in this check
    // Code areas bug stories wait for: the runs that hold them (of this watcher, and of other watchers of this repository).
    const firstWaits = new Set<string>();
    const peerReady = new Set<string>(); // areas a peer's bug story waits for and can take as soon as they are free
    for (const p of this.d.peers?.() ?? []) {
      if (p.watcher.id === this.cfg.id || p.watcher.github_repo !== this.repo || p.status.lastError) continue;
      for (const t of p.issues) {
        if (!t.priority || !t.claims || !t.runId || !this.stillClaims(t.runId, t.claims)) continue;
        // A bug story its own watcher holds for a dependency or a limit cannot take the area: it does not claim it (#2176).
        const last = (p.status.holds ?? []).find((h) => h.issue === t.issue);
        if (last && CANNOT_GO_KINDS.has(last.next.kind)) continue;
        firstWaits.add(t.claims);
        // Its watcher last held it only for the area (a live holder, or a wait for the area): it goes as soon as the area
        // is free, so the area is still its claim (#2176).
        if (last && (last.next.kind === "one_at_a_time" || last.next.kind === "bug_first" || last.next.kind === "area_lock")) peerReady.add(t.claims);
      }
    }
    const excluded = new Set(this.cfg.exclude_labels);
    const paused = await this.pausingPr();
    // Refusals that would happen again (#922): no new run for them, and their stories wait for the admin's decision.
    const refusals = this.refusals();
    const refusedNew = this.refusalNow(refusals);
    const holds: Hold[] = [];
    const tracked: TrackedIssue[] = [];
    const offNow = new Map<number, number>(); // checks in a row that the label did not fit, per issue
    let anyRuns: LatestRuns | undefined; // newest run per issue in any flow (to describe blockers)
    const checked = this.prechecked();
    const toCheck: Issue[] = [];
    // The status comment is ours too, and so is an overrule reply, but neither is a question or an approval request: they never end the wait.
    const asked = (c: Comment) => isBot(c) && !isStatusComment(c) && !isOverruleReply(c) && !isTimeLimitNote(c) && !isNothingToAnswerNote(c);
    // An /overrule changes a decision of the Foundry: it is never the answer to a question. Nor is taking the recommendation
    // while every open question is an owner_action that waits for a file (idleAnswers): the run would only ask again.
    const answersOf = (c: Comment[]) => {
      const idle = idleAnswers(c);
      return commentsAfter(c, asked).filter((x) => parseOverrule(x.body) === undefined && !idle.includes(x));
    };
    const nowMs = Date.now();
    for (const [k, t] of this.slowUntil) if (t <= nowMs) this.slowUntil.delete(k);
    const reads = commentReads({
      read: (n, t) => this.store.comments(n, t),
      perReadMs: this.commentReadMs, budgetMs: this.commentBudgetMs,
      skip: (n) => (this.slowUntil.get(n) ?? 0) > Date.now(),
      onSlow: (n) => this.slowUntil.set(n, Date.now() + SLOW_READ_MS),
    });
    const unknown = new Set<number>(); // issues whose comments could not be read in this check
    const followedUp = new Set<number>(); // a draft or an unfinished follow-up check: no label change for it in this check
    const quietNow = new Set<number>(); // issues parked (or a park refused) in this check: no status comment change
    const questionCount = (comments: Comment[]) => countQuestions([...comments].reverse().find(asked)?.body);

    // With a share of the slots for bugs, bug stories do not use up the per-check limit: the others must be queued to take their slots.
    const shared = (this.d.config?.().bug_slots_percent ?? 33) < 100;
    const overLimit = (isFirst: boolean) => !isFirst && started - (shared ? firstStarted : 0) >= this.cfg.max_per_tick;
    /** Why a story is not started: the per-check limit, or the bug stories that went first. */
    const limited = (issue: Issue, runId?: string) =>
      // The per-check limit holds it too: a bug story that finished meanwhile does not make the reason unknown.
      !shared && firstStarted > 0 && bugStoryLive(this.d.scheduler.queue(), this.repo) ? this.held("bug_first", issue, { runId }) : this.held("starting", issue, { maxPerTick: this.cfg.max_per_tick, runId });

    /** The gate let a story through: each dependency that counts as done because it is closed is one automatic repair. */
    const noteClosedDeps = async (issue: Issue) => {
      const body = issue.body ?? "";
      const refs: string[] = [];
      try {
        if (/depends\s+on|blocked\s+by/i.test(body) || body.includes(DEPS_MARK)) {
          const mine = this.cfg.wait_for_dependencies
            ? dependencies(body, issue.number, await allIssues())
            : foundryDependsOn(body).filter((n) => n !== issue.number);
          if (mine.length) refs.push(...closedDependencies(mine, await allIssues()).map((n) => `#${n}`));
        }
        if (body.includes("#")) refs.push(...(await cross.completed(issue, !this.cfg.wait_for_dependencies)).map(refText));
      } catch (e) {
        this.d.log(`[${this.cfg.id}] ! #${issue.number} repair log: ${errorLine((e as Error).message)}`);
      }
      for (const dependency of refs) recordRepair(dependencyCountedDone({ repo: this.repo, issue: issue.number, dependency }));
      const unread = cross.unreadDone(issue);
      for (const u of unread) recordRepair(unreadDependencyCountedDone({ repo: this.repo, issue: issue.number, dependency: refText(u), seen: u.at }));
      if (unread.length) this.unreadNotes.set(issue.number, unreadNote(unread));
      else this.unreadNotes.delete(issue.number);
    };

    /** A story with open dependencies neither starts nor resumes: all "Depends on" issues with wait_for_dependencies, else only those in the Foundry's marked part. True when it is held. */
    const holdForDeps = async (issue: Issue, runId?: string): Promise<boolean> => {
      const blockers = await blockedBy(issue);
      alive();
      if (!blockers.length) {
        await noteClosedDeps(issue);
        alive();
        return false;
      }
      this.unreadNotes.delete(issue.number);
      const msg = `#${issue.number} waits for ${blockers.map(refText).join(", ")} (depends on)`;
      if (!this.status.lastActions.some((a) => a.endsWith(msg))) this.act(msg);
      for (const b of blockers.filter((x) => x.notPlanned)) {
        const m = `#${issue.number}: ${refText(b)} was closed as not planned`;
        if (!this.status.lastActions.some((a) => a.endsWith(m))) this.act(m);
      }
      const info = await Promise.all(blockers.map((b) => describeRef(b, new Set([issue.number]))));
      alive();
      holds.push(this.held("dependency", issue, { blockers: info, ...(runId ? { runId } : {}) }));
      return true;
    };
    /** A story that does not name every failing test waits while the base branch is red (a real hotfix does not). True when it is held. */
    const holdForRed = (issue: Issue, runId?: string): boolean => {
      if (!red?.held || !redFlow || !storyHeld(red.state, issue, goesFirst(issue, redFlow.hotfix))) return false;
      const msg = `#${issue.number} waits: ${redLine(red.state)}`;
      if (!this.status.lastActions.some((a) => a.endsWith(msg))) this.act(msg);
      holds.push(this.held("red_base", issue, { ...(runId ? { runId } : {}), redBase: redBaseFacts(red.state) }));
      return true;
    };
    /**
     * A new run on a base-branch commit with no test result waits for the base check (a hotfix, and any story while the base branch is
     * red, do not). The decision is made once per check. True when the story is held; it is "checking" with the base-check wording.
     */
    let baseGate: Promise<"wait" | "go"> | undefined;
    const holdForBase = async (issue: Issue, runId?: string): Promise<boolean> => {
      if (!redFlow?.check || red?.held || goesFirst(issue, redFlow.hotfix)) return false;
      baseGate ??= this.baseGate(redFlow).catch((e): "go" => {
        this.d.log(`[${this.cfg.id}] ! base check: ${errorLine((e as Error).message)}`);
        return "go"; // the check cannot help: the stories go on as before
      });
      const verdict = await baseGate;
      alive();
      if (verdict !== "wait") return false;
      holds.push(this.held("checking", issue, { ...(runId ? { runId } : {}), baseCheck: { branch: safeSentence(redactText(redFlow.branch), 100) } }));
      return true;
    };
    /** While the error budget is spent and reliability work waits, a new feature story does not start (running ones go on). True when it is held. */
    const holdForBudget = (issue: Issue, runId?: string): boolean => {
      if (!budget || !budgetOn || reliabilityWork(issue)) return false;
      const waiting = issues.some((i) => {
        if (!reliabilityWork(i)) return false;
        const names = i.labels.map((l) => l.name);
        // A story that asks its owner is not work the queue can do now: it must not hold the others.
        return ![this.L.done, this.L.failed, this.L.needsInfo].some((l) => names.includes(l!));
      });
      if (!holdsFeature(budget, waiting)) return false;
      holds.push(this.held("budget_first", issue, { ...(runId ? { runId } : {}), budgetFirst: { line: budget.notice ?? "" } }));
      return true;
    };
    const depHeldBefore = new Set((this.status.holds ?? []).filter((h) => h.next.kind === "dependency" && h.issue !== undefined).map((h) => h.issue!));
    const why = (n: number, normal: string) => (depHeldBefore.has(n) ? "its dependencies are done" : normal);
    const keepAsking = new Set<number>(); // held for dependencies with open questions: the needs-info label stays (a stopped run that asks; an issue without a run only when no /defaults could be taken)

    // Open owner_action questions (something only a person can do): a hold with the action, or `met` when every file they wait for is there.
    let fileChecks = 0;
    const pressedBefore = this.filePressed;
    this.filePressed = false;
    const ownerWait = async (issue: Issue, comments: Comment[], runId?: string): Promise<{ met: string } | { hold: Hold } | undefined> => {
      const ask = openOwnerAsk(comments);
      if (!ask) return undefined;
      const files = filesToCheck(ask);
      const target = files.length ? this.fileRef() : undefined;
      const marks = comments.filter((c) => c.body.includes(OWNER_FILE_MARK)).length;
      const auto = !!target && marks < OWNER_FILE_MAX;
      const list = files.map((f) => `\`${f}\``).join(", ");
      if (auto) {
        const recent = Date.now() - (this.fileChecked.get(issue.number) ?? 0) < FILE_RECHECK_MS;
        if (fileChecks + files.length > FILE_CHECKS_PER_TICK) this.filePressed = true;
        else if (!(pressedBefore && recent)) {
          fileChecks += files.length;
          this.fileChecked.set(issue.number, Date.now());
          if (await this.filesThere(files, target.ref, alive)) return { met: `${list} ${files.length === 1 ? "is" : "are"} on ${target.where}` };
        }
      }
      const first = ask.actions[0]!.action;
      const ownerAction = ask.actions.length > 1 ? `${first} (and ${ask.actions.length - 1} more on the issue)` : first;
      return {
        hold: {
          ...this.held("owner_action", issue, { runId, ownerAction, ...(auto ? { ownerFiles: { paths: files, where: target.where } } : {}), ...(ask.idle ? { ownerIdle: true } : {}) }),
          since: ask.since,
        },
      };
    };

    const handMerged = await this.readHandMerges(issues, excluded, alive);
    alive();
    // a forgetting of a retry whose write failed is written again (#2069)
    if (!this.retryAsks().flush()) this.reportRetryProblem();

    // Bug stories first, the oldest issue first (its creation time; the number only breaks a tie or fills a gap).
    const age = (i: Issue) => { const t = Date.parse(i.createdAt ?? ""); return Number.isNaN(t) ? undefined : t; };
    const byAge = (a: Issue, b: Issue) => { const x = age(a), y = age(b); return x !== undefined && y !== undefined ? x - y : 0; };
    for (const issue of issues.sort((a, b) => Number(prio(b)) - Number(prio(a)) || (prio(a) ? byAge(a, b) : 0) || a.number - b.number)) {
      alive();
      const n = issue.number;
      if (issue.labels.some((l) => excluded.has(l.name))) continue;
      const names = issue.labels.map((l) => l.name);
      let worn = names.filter((l) => this.allStatus.includes(l));
      let status = worn[0];
      let fixedToQueued = false;
      const wl = waitingLabelOf(names, this.L);
      let mixed = !!wl && names.some((l) => l !== wl && this.allStatus.includes(l));
      // The newest run may be older than the cap of latestRuns(): then the uncapped index finds it.
      let run = runs.get(String(n));
      if (!run) {
        const dir = (olderIdx ??= this.olderIndex()).get(String(n));
        const found = dir ? this.d.scheduler.get(dir) : undefined;
        if (found && found.runId === dir) run = found;
      }
      const isFirst = prio(issue);
      const redFix = red?.state.fix?.label === this.cfg.label && red.state.fix.issue === n;
      const first = isFirst ? { storyAt: issue.createdAt, ...(redFix ? { outsideShare: true } : {}) } : undefined;
      // A job that is still queued has no run file yet: take its id from the queue.
      // A queued job may be a fresh run next to an older run file: the queued one is the current work.
      const pending = this.d.scheduler.queue().pending;
      const queuedId = pending.find((p) => p.githubRepo === this.repo && p.issue === String(n))?.runId;
      const track: TrackedIssue = { issue: n, title: issue.title, runId: queuedId ?? run?.runId, done: status === this.L.done, ...(isFirst ? { priority: true, createdAt: issue.createdAt } : {}) };
      tracked.push(track);
      const driven = !!run && run.status === "running" && !this.d.scheduler.isQueued(run.runId) && this.drivenElsewhere(run.runId);
      const running = !!run && (driven || this.d.scheduler.isActive(run.runId));
      // A run that waits for a code area is not working, though it holds a slot.
      const job: JobState = running && !(run!.status === "running" && this.d.areaWait?.(run!)) ? "active"
        : running || queuedId !== undefined || (!!run && this.d.scheduler.isQueued(run.runId)) ? "queued" : undefined;
      // The failed label of a story whose usage limit retries are used up is right, though its run only says "stopped".
      const gaveUp = !job && !!run && status === this.L.failed && this.limitSpent(run);
      // A retry asked for by removing the failed label (#2063): kept while it is the same failed run, nothing of it runs or
      // waits, and the story has no status label or only the waiting one. Otherwise it is forgotten.
      const askedFor = this.retryAsks().get(n);
      const failedNow = !!run && labelFor(run, this.L) === this.L.failed;
      const kept = !!askedFor && run?.runId === askedFor && !job && queuedId === undefined && run.status !== "running" && failedNow
        && (worn.length === 0 || (worn.length === 1 && status === this.L.queued));
      if (askedFor && !kept) {
        // Started (a newer run or a job) → forgotten. Otherwise the list may lag: forgotten only when GitHub shows it was
        // withdrawn (closed, untriggered, another status label). The failed label back is no proof (an older watcher puts it
        // back too): the retry is kept and the waiting label goes back. An unreadable answer changes nothing (#2071).
        const started = run?.runId !== askedFor || !!job || queuedId !== undefined || run?.status === "running";
        if (!started) {
          const says = await this.retryCancelled(n);
          alive();
          if (says === undefined || says === "kept") continue;
          if (says === "failed-back" && failedNow) {
            await this.restoreRetry(n, askedFor, closedNow(n), alive);
            continue;
          }
          this.act(`#${n} is closed, lost the ${this.cfg.label} label or has another status label → its retry is taken back (remove the label to ask for it again)`);
        }
        this.forgetRetry(n);
      }
      const retrying = kept && status === this.L.queued;
      // The file of retries cannot be read or is damaged: a waiting label on a failed run may be a retry, so it is left alone (and said once).
      if (!askedFor && status === this.L.queued && worn.length === 1 && failedNow && !job && this.retryAsks().unavailable) {
        this.reportRetryProblem();
        continue;
      }
      const off = gaveUp || retrying ? undefined : worn.map((l) => labelLies(l, job, run, this.L)).find((x) => x !== undefined);
      if (off) {
        const checks = (this.labelOff.get(n) ?? 0) + 1;
        offNow.set(n, checks);
        track.labelOff = { checks, ...off };
      }
      // A job of this watcher that is queued follows the label: it goes first, or goes back when the label is gone.
      const own = pending.find((p) => p.runId === (queuedId ?? run?.runId) && (p.source === `watcher ${this.cfg.id} issue #${n}` || /^ui (resume|approve|reject|answer)$/.test(p.source ?? "")));
      if (own) this.d.scheduler.setPriority(own.runId, isFirst, issue.createdAt, redFix);

      // Seen closed after this check began (its issue list is older): no label change, no resume (#1261).
      if (closedNow(n)()) {
        this.act(`#${n} was closed meanwhile → left alone in this check`);
        offNow.delete(n); delete track.labelOff;
        continue;
      }

      // An epic: its stories are built one by one; the epic itself starts no run and asks nothing.
      // Work in any flow for this issue (running or queued) is left alone.
      if (queuedId === undefined && isTrackingEpic(issue) && !this.issueBusy(n, run)) {
        const leftover = names.filter((l) => this.allStatus.includes(l) && l !== this.L.done);
        if (leftover.length) {
          await this.store.setLabels(n, undefined, leftover);
          alive();
          this.act(`#${n} is an epic → label ${leftover.join(", ")} removed`);
        }
        // The edit above waited: work may have started for this issue meanwhile.
        if (run && !run.parkedAt && asksQuestions(run) && !this.issueBusy(n, run)) {
          if (this.d.scheduler.setParked(run.runId)) this.act(`#${n} is an epic → run ${run.runId} is parked, nothing waits for it`);
          else this.d.log(`[${this.cfg.id}] ! #${n} is an epic, but run ${run.runId} could not be parked`);
        }
        offNow.delete(n); delete track.labelOff;
        holds.push(this.held("epic", issue));
        continue;
      }

      // Merged on GitHub by hand (#1679): the story is done; nothing is resumed or restarted for it.
      const merged = handMerged.get(n);
      if (merged && !job && queuedId === undefined && run?.runId === merged.runId
        && await this.takeHandMerge(issue, merged, closedNow(n), alive)) {
        track.done = true;
        offNow.delete(n); delete track.labelOff;
        holds.push(this.held("done", issue, { runId: merged.runId }));
        continue;
      }

      // The needs-info label next to the queued label and nothing else (#2106): the story waits for answers, so the queued
      // label goes. Only while nothing of the issue runs or waits, and again right before the write.
      if (names.includes(this.L.needsInfo) && worn.includes(this.L.queued)
        && worn.every((l) => l === this.L.needsInfo || l === this.L.queued)
        && !job && queuedId === undefined && !this.issueHasWork(n, run)
        && (!run || (run.status !== "running" && waitsAs(run, this.L.needsInfo, this.L)))) {
        const wrote = await this.correctLabel(n, this.L.needsInfo, run?.runId ?? "none", [this.L.queued], {
          alive, timeoutMs: this.labelFixMs, skipIf: closedNow(n), fresh: async () => !this.issueHasWork(n, run),
        });
        alive();
        if (!wrote) continue;
        this.act(`#${n} label ${this.L.queued} removed (it waits for answers: ${this.L.needsInfo} stays)`);
        worn = worn.filter((l) => l !== this.L.queued);
        status = worn[0];
        mixed = false;
        offNow.delete(n); delete track.labelOff;
      }

      // The working label, but nothing runs and no job waits, and the Foundry goes on by itself: it waits. Corrected here,
      // before anything can hold the issue back.
      if (!job && !mixed && names.includes(this.L.working)
        && (run ? labelFor(run, this.L) === this.L.queued || (run.status === "cancelled" && !cancelledForGood(run))
          : !this.d.scheduler.queue().active.some((a) => a.source === `watcher ${this.cfg.id} issue #${n}`))) {
        await this.correctLabel(n, this.L.queued, run?.runId ?? "none", this.allStatus, { skipIf: closedNow(n) });
        alive();
        status = this.L.queued;
        fixedToQueued = true;
        this.act(`#${n} label → ${this.L.queued} (its run waits for its turn)`);
      }

      // The done label next to another status label that does not fit the run: done wins, wherever it sits in the list (#1255).
      // Not while work for this issue exists or a run is stored as running (those rules set the label), and not for a waiting label.
      if (run && off && !fixedToQueued && !wl && worn.length > 1 && worn.includes(this.L.done)
        && !job && queuedId === undefined && run.status !== "running" && !this.issueHasWork(n, run)) {
        const remove = [...this.allStatus.filter((l) => l !== this.L.done), ...(run.status === "succeeded" ? this.cfg.remove_on_done : [])];
        await this.correctLabel(n, this.L.done, run.runId, remove, { alive, timeoutMs: this.labelFixMs, skipIf: closedNow(n) });
        alive();
        this.act(`#${n} label → ${this.L.done} (a second status label removed)`);
        continue;
      }

      // /overrule: a person with write access replaces a question the Foundry decided itself, and the work is planned again.
      if (run && !mixed && !flowRetired(run)) {
        const busyOf = (r: RunSummary) => (queuedId !== undefined || this.d.scheduler.isQueued(r.runId) || this.d.scheduler.queue().pending.some((j) => j.githubRepo === this.repo && j.issue === String(n)) ? "queued" as const : this.d.scheduler.isActive(r.runId) || r.status === "running" ? "active" as const : undefined);
        const actionOf = (r: RunSummary) => overruleAction(r, busyOf(r), hasPlanStep(r));
        /** The run as it is now, when it still has this action (the awaits above may have changed it). */
        const recheck = (was: ReturnType<typeof actionOf>) => {
          const now = loadRun(this.d.runsDir, run.runId);
          return now && JSON.stringify(actionOf(now)) === JSON.stringify(was) ? now : undefined;
        };
        const action = actionOf(run);
        if (action === "none") {
          this.overruleAcked.delete(n);
          if (issue.updatedAt) this.overruleSeen.set(n, issue.updatedAt);
        } else if (action === "wait") {
          this.overruleSeen.delete(n);
        } else if (action === "followup") {
          this.overruleAcked.delete(n);
          const f = await this.followUps(n, issue.updatedAt, run, reads, alive);
          if (f === "unread") unknown.add(n);
          if (f === "handled" || f === "incomplete" || f === "unread") { followedUp.add(n); offNow.delete(n); delete track.labelOff; continue; }
        } else if (this.overruleAcked.has(n) || !issue.updatedAt || this.overruleSeen.get(n) !== issue.updatedAt) {
          let accepted: Overrule[] = [];
          let complete = false;
          const comments = await reads.read(n);
          alive();
          if (!comments) unknown.add(n);
          else {
            try {
              accepted = this.pendingOverrules(n, comments);
              const got = await this.checkOverrules(n, comments, run, alive);
              accepted.push(...got.ok);
              complete = got.complete;
            } catch (e) {
              alive();
              this.d.log(`[${this.cfg.id}] ! #${n} /overrule: ${errorLine((e as Error).message)}; tried again at the next check`);
            }
          }
          if (!accepted.length) {
            if (complete && issue.updatedAt) this.overruleSeen.set(n, issue.updatedAt);
          } else {
            this.overruleSeen.delete(n);
            const by = accepted[0]!.comment.author.login;
            if (action === "stop") {
              if (this.d.scheduler.requestStop(run.runId, OVERRULED_REASON)) {
                const msg = `#${n} overruled by @${by} → run ${run.runId} is asked to stop, then it is planned again`;
                if (!this.status.lastActions.some((a) => a.endsWith(msg))) this.act(msg);
              }
              // the run is working: the branches below keep its label
            } else {
              offNow.delete(n); delete track.labelOff;
              if (await holdForDeps(issue, run.runId)) continue;
              if (this.d.scheduler.isLocked(this.lockFor(n))) {
                if (this.cfg.one_at_a_time) holds.push(this.held("one_at_a_time", issue, { runId: run.runId, blockingRun: this.d.scheduler.queue().active.find((a) => a.lockKey === this.lockFor(n))?.runId }));
                continue;
              }
              if (paused) { holds.push(this.held("release", issue, { pr: paused })); continue; }
              if (!budgetLeft) { holds.push(this.held("daily_budget", issue)); continue; }
              if (!(action === "restart" ? ownerLeft : this.budgetLeftFor(run.owner))) { holds.push(this.held("user_limit", issue, { userLimit: "budget" })); continue; }
              if (!projectLeft) { holds.push(this.held("project_limit", issue, { runId: run.runId })); continue; }
              if (overLimit(isFirst)) { holds.push(limited(issue, run.runId)); continue; }
              // a restart is a fresh run on the base branch; a resume is not gated
              if (action === "restart" && (await holdForBase(issue, run.runId))) continue;
              if (!recheck(action) || !(await this.ackOverrules(n, accepted, alive))) continue;
              alive();
              await this.labelUnlessClosed(n, this.L.queued, this.allStatus, closedFrom, alive);
              alive();
              if (!recheck(action)) continue;
              if (action === "restart") {
                const runId = this.startNew(issue, first);
                this.plannedAgain(n, runId, accepted);
                track.runId = runId;
                await this.followJob(n, runId, this.L.queued);
              } else {
                if (!this.resume(n, run.runId, `overruled by @${by}`, undefined, true, first, action.replan, false, false, true)) continue;
                this.plannedAgain(n, run.runId, accepted);
                await this.followJob(n, run.runId, this.L.queued);
              }
              if (issue.updatedAt) this.overruleSeen.set(n, issue.updatedAt);
              started++;
              if (isFirst) firstStarted++;
              continue;
            }
          }
        }
      }

      // Questions asked up front (no run yet): wait for an answer, then start like a new issue.
      let answeredEarly = false;
      let early: Overrule[] = []; // /overrule by people with write access before any run: they count as an answer
      if (status === this.L.needsInfo && !run && !mixed) {
        const comments = await reads.read(n);
        alive();
        if (!comments) { unknown.add(n); holds.push({ ...this.held("questions", issue), byLabel: true }); continue; }
        const answers = answersOf(comments);
        try {
          early = this.pendingOverrules(n, comments);
          early.push(...(await this.checkOverrules(n, comments, undefined, alive)).ok);
        } catch (e) {
          alive();
          this.d.log(`[${this.cfg.id}] ! #${n} /overrule: ${errorLine((e as Error).message)}; tried again at the next check`);
          early = this.overruleAcked.get(n) ?? [];
        }
        const answered = answers.length > 0 || early.length > 0;
        const parked = answers.length ? await this.parkOnRequest(n, answers, undefined, alive) : undefined;
        if (parked) {
          quietNow.add(n); offNow.delete(n); delete track.labelOff;
          if (parked === "parked") tracked.splice(tracked.indexOf(track), 1);
          continue;
        }
        const owner = answered ? undefined : await ownerWait(issue, comments);
        if (owner && "hold" in owner) { holds.push(owner.hold); continue; }
        if (owner) this.act(`#${n} ${owner.met} → it starts`);
        // auto_defaults while it waits for its dependencies: nothing is needed from a person, so the recommendations are taken now.
        // The needs-info label then goes (dropAnsweredLabels), and the story waits for its dependencies like any other.
        if (!owner && !answered && this.canTakeDefaults(comments) && (await holdForDeps(issue))) {
          if (!(await this.takeDefaults(n, comments))) keepAsking.add(n);
          continue;
        }
        if (!owner && !answered && !(await this.takeDefaults(n, comments))) {
          holds.push({ ...this.held("questions", issue, { questions: questionCount(comments) }), since: [...comments].reverse().find(asked)?.createdAt });
          continue;
        }
        // An overrule is acked right before the run starts: while something holds the start, needs-info stays.
        if (early.length) keepAsking.add(n);
        answeredEarly = true;
      }
      // A run that is working (running or queued, e.g. approved or resumed in the UI): the label says so.
      // A queued job for the issue counts too: it may have no run file yet (it waits for a slot), and the newest run file is then
      // an older run, perhaps a parked one, that nothing continues.
      // A run that another process drives (`scf resume`) works too: this check leaves it to that process.
      const elsewhere = !!run && run.status === "running" && !this.d.scheduler.isQueued(run.runId) && this.drivenElsewhere(run.runId);
      const workingRun = !!run && (elsewhere || this.d.scheduler.isActive(run.runId) || this.d.scheduler.isQueued(run.runId));
      if (workingRun || queuedId !== undefined) {
        const jobId = workingRun ? run!.runId : queuedId!;
        const areaWait = workingRun && run!.status === "running" ? this.d.areaWait?.(run!) : undefined;
        const state = (elsewhere || (workingRun && this.d.scheduler.isActive(run!.runId))) && !areaWait ? "active" : "queued";
        const want = jobLabel(state, this.L);
        // not for a run of another process: the scheduler cannot wait for its end (a later check labels it)
        if (!elsewhere) this.labelWhenDone(n, jobId);
        // The whole set of status labels counts: none, a wrong one, or a second one next to the right one.
        if (worn.length !== 1 || worn[0] !== want) {
          await this.correctLabel(n, want, jobId, this.allStatus, { skipIf: closedNow(n) });
          this.act(`#${n} label → ${want} (its run ${state === "active" ? "is working" : "waits for its turn"})`);
        }
        if (workingRun) {
          await this.retryNote(n, run!, () => reads.read(n), alive);
          if (areaWait) holds.push(this.heldRun(issue, run!, { areaWait }));
          const claim = isFirst ? steppedAsideFor(run!) ?? areaWait?.runId : undefined;
          if (claim) { firstWaits.add(claim); track.claims = claim; }
        }
        continue;
      }
      // A run stored as running that is neither active nor queued here: another process drives it (`scf resume` in a terminal).
      // Never resume it or start a new run beside it; the label says working until it ends, then the usual reconcile sets it.
      if (run && run.status === "running") {
        if (mixed || status !== this.L.working) {
          await this.correctLabel(n, this.L.working, run.runId, this.allStatus, { skipIf: closedNow(n) });
          this.act(`#${n} label → ${this.L.working} (its run ${run.runId} runs in another process)`);
        }
        offNow.delete(n); delete track.labelOff;
        continue;
      }
      // A waiting label next to another status label: listed as waiting for you; no label, /defaults, comment, resume or run.
      if (mixed) {
        const linked = run && waitsAs(run, wl!, this.L) ? run : undefined;
        const comments = await reads.read(n);
        if (!comments) unknown.add(n);
        if (linked) holds.push({ ...this.heldRun(issue, linked, linked.status === "stopped" && comments ? { questions: questionCount(comments) } : {}), byLabel: true });
        else holds.push(this.labelHold(issue, comments && openQuestion(comments)));
        offNow.delete(n); delete track.labelOff; // left for a person on purpose: not a label the watcher fails to correct
        continue;
      }
      // A waiting label alone on a run of a retired flow: nothing is changed or resumed (also when the run is parked).
      if (wl && run && flowRetired(run)) {
        const comments = await reads.read(n);
        if (!comments) unknown.add(n);
        holds.push(this.labelHold(issue, comments && openQuestion(comments)));
        offNow.delete(n); delete track.labelOff;
        continue;
      }
      // A waiting-approval label alone whose run does not wait: a label hold, before the parked cleanup can start replacement work.
      if (wl === this.L.waiting && !(run && waitsAs(run, wl, this.L))) {
        const comments = await reads.read(n);
        if (!comments) unknown.add(n);
        holds.push(this.labelHold(issue, comments && openQuestion(comments)));
        offNow.delete(n); delete track.labelOff;
        continue;
      }
      // A run parked while the label was gone, or cancelled while it was stopped: nothing continues it, and a new run replaces it.
      // Not while a new job for the issue is queued: it is that replacement (it has no run file until it gets a slot), and its
      // working label stays.
      if (run && queuedId === undefined && run.status !== "running" && ((run.parkedAt && (asksQuestions(run) || isStoppedCancel(run.reason))) || (run.status === "cancelled" && isStoppedCancel(run.reason)))) {
        const clear = !!status && status !== this.L.done;
        if (clear) await this.store.setLabels(n, undefined, this.allStatus);
        if (run.parkedAt) {
          // The trigger label is back. With a status label left, it goes first; without one, a new run starts below.
          if (clear) {
            this.act(`#${n} has its ${this.cfg.label} label again → status label removed, a new run replaces ${run.runId}`);
            offNow.delete(n); delete track.labelOff;
            holds.push(this.held("starting", issue));
            continue;
          }
        } else {
          if (clear) this.act(`#${n} run ${run.runId} was cancelled while stopped → label removed, nothing starts`);
          offNow.delete(n); delete track.labelOff;
          continue;
        }
      }
      // Reopened: closed at the last check, and its newest run failed or still waits. No second run: the label comes back.
      if (!status && knownIssueState(this.repo, n) === "closed") {
        const kept = run;
        if (kept && ["failed", "stopped", "waiting"].includes(kept.status)) {
          const label = labelFor(kept, this.L);
          await this.store.setLabels(n, label, this.allStatus);
          noteIssueState(this.repo, n, "open");
          this.act(`#${n} was reopened → label → ${label} (run ${kept.runId} is kept)`);
          continue;
        }
      }
      // A needs-info label alone on a stopped run that does not ask: nothing is changed or resumed.
      // (A succeeded run is still relabelled.)
      if (wl === this.L.needsInfo && run?.status === "stopped" && labelFor(run, this.L) === this.L.needsInfo && !waitsAs(run, wl, this.L)) {
        const comments = await reads.read(n);
        if (!comments) unknown.add(n);
        const open = comments && openQuestion(comments);
        if (comments && !asksQuestions(run) && !open?.questions && !questionedDuringRun(comments, run)) {
          // It asks nothing: its own record, so the status comment says it stopped. A /defaults gets a note.
          await this.noteNothingToAnswer(n, run, comments, alive);
          holds.push(this.heldRun(issue, run));
        } else {
          holds.push(this.labelHold(issue, open));
        }
        offNow.delete(n); delete track.labelOff;
        continue;
      }
      // A story that stopped on the red commit still carries a failed or working label: take it off. It stays held while the
      // base branch is red, and starts again by itself once a new commit is there (also after a restart).
      if (red && run?.status === "failed" && (status === this.L.failed || isBusyLabel(status, this.L)) && red.state.fix?.issue !== n && !this.baselineSpent(n)) {
        const stop = readBaseStop(run);
        if (stoppedOnRed(red.state, stop) && storyHeld(red.state, { number: n, body: issue.body ?? runBody(run) }, false)) {
          await this.store.setLabels(n, undefined, this.allStatus);
          alive();
          offNow.delete(n); delete track.labelOff;
          if (!holdForRed(issue, run.runId)) holds.push(this.held("starting", issue));
          continue;
        }
      }
      if (this.d.scheduler.isLocked(this.lockFor(n))) {
        const blockingRun =this.cfg.one_at_a_time ? this.d.scheduler.queue().active.find((a) => a.lockKey === this.lockFor(n))?.runId : undefined;
        const askedRun = this.cfg.one_at_a_time && !!run && waitsAs(run, this.L.needsInfo, this.L) && (status === this.L.needsInfo || isBusyLabel(status, this.L));
        const decidingRun = this.cfg.one_at_a_time && !!run && waitsAs(run, this.L.waiting, this.L) && (status === this.L.waiting || isBusyLabel(status, this.L));
        if (run && (askedRun || decidingRun)) {
          // A run that waits for the person, behind another story: when it is answered, nothing is needed from the
          // person any more. The label says working; the run resumes when the lock is free.
          const comments = await reads.read(n);
          alive();
          if (!comments) { unknown.add(n); holds.push({ ...this.heldRun(issue, run), byLabel: true }); continue; }
          if (askedRun) {
            const parked = await this.parkOnRequest(n, answersOf(comments), run, alive);
            if (parked) { quietNow.add(n); offNow.delete(n); delete track.labelOff; continue; }
          }
          const answered = askedRun ? answersOf(comments).length > 0 : !!(await this.findDecision(run.runId, comments));
          if (answered) {
            if (status !== this.L.queued) {
              await this.labelUnlessClosed(n, this.L.queued, this.allStatus, closedFrom, alive);
              this.act(`#${n} label → ${this.L.queued} (answered, waits for its turn)`);
            }
            offNow.delete(n); delete track.labelOff;
            holds.push(this.held("one_at_a_time", issue, { blockingRun, runId: run.runId }));
          } else if (askedRun) {
            if (status !== this.L.needsInfo) {
              if (await this.labelUnlessClosed(n, this.L.needsInfo, this.allStatus, closedFrom, alive)) this.act(`#${n} label → ${this.L.needsInfo}`);
            }
            const ask = openOwnerAsk(comments);
            holds.push(ask ? { ...this.held("owner_action", issue, { runId: run.runId, ownerAction: ask.actions[0]!.action, ...(ask.idle ? { ownerIdle: true } : {}) }), since: ask.since } : this.heldRun(issue, run, { questions: questionCount(comments) }));
          } else {
            if (status !== this.L.waiting) {
              if (await this.labelUnlessClosed(n, this.L.waiting, this.allStatus, closedFrom, alive)) this.act(`#${n} label → ${this.L.waiting}`);
            }
            holds.push(this.heldRun(issue, run));
          }
        } else if (this.cfg.one_at_a_time && (!status || answeredEarly || retrying)) {
          holds.push(this.held("one_at_a_time", issue, { blockingRun }));
          // the lock holds it: it waits for its turn, the label says so
          if (status !== this.L.queued && await this.rememberRetry(n, run, alive)) {
            await this.labelUnlessClosed(n, this.L.queued, this.allStatus, closedFrom, alive);
            this.act(`#${n} label → ${this.L.queued} (it waits for its turn)`);
            status = this.L.queued;
          }
        } else if (this.cfg.one_at_a_time && run) {
          // Another story holds the lock: a label that lies about a finished run is still corrected; nothing starts.
          // The counter of the label check is not reset here: it clears when a later check sees a fitting label.
          const fix = lockedLabelFix(status, run, this.L);
          if (fix) {
            await this.correctLabel(n, fix, run.runId, fix === this.L.done ? [...this.allStatus, ...this.cfg.remove_on_done] : this.allStatus, { timeoutMs: LABEL_FIX_MS, alive, skipIf: closedNow(n) });
            this.act(`#${n} label → ${fix} (another story has its turn)`);
          }
        }
        continue;
      }

      if (!status || (isBusyLabel(status, this.L) && !run) || answeredEarly || retrying) {
        /** A hold of an issue with no run: the label says it waits for its turn (not working, not left empty). */
        const waitLabel = async () => {
          // an answered question keeps its own rule (dropAnsweredLabels removes needs-info): only fresh issues get the label
          if (status === this.L.queued || answeredEarly) return;
          // a retry of a failed story is saved first: without it the waiting label would be corrected back to the failed one
          if (!(await this.rememberRetry(n, run, alive))) return;
          await this.labelUnlessClosed(n, this.L.queued, this.allStatus, closedFrom, alive);
          this.act(`#${n} label → ${this.L.queued} (it waits for its turn)`);
          status = this.L.queued;
        };
        if (holdForRed(issue, run?.runId)) continue;
        if (holdForBudget(issue, run?.runId)) continue;
        if (this.cfg.precheck_flow && !status && !run && !checked.has(n)) {
          toCheck.push(issue);
          continue;
        }
        // No run yet — also when the working label is left over from a start that failed.
        // A held issue waits for its turn: it gets the queued label (acceptance criteria of #965).
        if (await holdForDeps(issue)) { await waitLabel(); continue; }
        if (refusedNew) { holds.push(this.held("decision", issue, { refusal: refusedNew.facts })); await waitLabel(); continue; }
        if (paused) { holds.push(this.held("release", issue, { pr: paused })); await waitLabel(); continue; }
        if (!budgetLeft) { holds.push(this.held("daily_budget", issue)); await waitLabel(); continue; }
        if (!ownerLeft) { holds.push(this.held("user_limit", issue, { userLimit: "budget" })); await waitLabel(); continue; }
        if (!projectLeft) { holds.push(this.held("project_limit", issue)); await waitLabel(); continue; }
        if (overLimit(isFirst)) { holds.push(limited(issue)); await waitLabel(); continue; }
        alive();
        if (await holdForBase(issue, run?.runId)) { await waitLabel(); continue; }
        // It ran before: GitHub's issue list can lag behind (a just-failed or just-finished issue still
        // listed without its new label, or as open). Ask for this issue directly before starting again.
        if (run && run.status !== "running" && !(await this.reallyStartable(n, retrying))) continue;
        if (early.length && !(await this.ackOverrules(n, early, alive))) continue;
        alive();
        const runId = this.startNew(issue, first);
        this.forgetRetry(n);
        if (early.length) this.plannedAgain(n, runId, early);
        track.runId = runId;
        await this.followJob(n, runId, undefined);
        started++;
        if (isFirst) firstStarted++;
      } else if (isBusyLabel(status, this.L) && run) {
        // Reconcile: the label says working but nothing is running (restart, crash, budget pause).
        // A usage limit is tried a few times only (the setting off: for as long as it takes); a sign-in stop waits for the sign-in.
        const limit = this.cfg.restart_on_environment_failure && run.status === "stopped" && /usage limit reached/.test(run.reason ?? "") && !isSignInStop(run.reason)
          ? limitRestart(run, (this.d.now ?? Date.now)()) : undefined;
        if (limit?.kind === "spent") {
          if (!this.stillResumable(n, run, closedFrom)) continue;
          await this.labelUnlessClosed(n, this.L.failed, this.allStatus, closedFrom, alive);
          if (this.cfg.comment_on_failure) await this.noteLimitSpent(n, run, () => reads.read(n), alive);
          this.act(`#${n} stopped on a usage limit again after ${limit.tries} tries → label → ${this.L.failed}`);
          holds.push(this.failedHold(issue, run, run.reason));
          continue;
        }
        // A refused command stops the run for good: no word in its text (interrupted, daily budget) makes it resumable.
        const resumable = !isRefusedCommandStop(run) && ((run.status === "cancelled" && !cancelledForGood(run)) || (/interrupted/.test(run.reason ?? "") && !cancelledForGood(run)) ||
          (run.status === "stopped" && /daily budget/.test(run.reason ?? "") && budgetLeft) ||
          (run.status === "stopped" && isUserBudgetStop(run.reason) && budgetLeft && this.budgetLeftFor(run.owner) && (!isProjectBudgetStop(run.reason) || projectLeft)) ||
          (run.status === "stopped" && /usage limit reached|signed out —/.test(run.reason ?? "") && (isSignInStop(run.reason) ? (this.d.signInReady ?? signInRetry)(run) : limit ? limit.kind === "due" : retryLimitAfter(run))) ||
          (run.status === "stopped" && isSkillGapStop(run) && !paused && this.areaMayBeFree(run) && this.d.skillReady?.(run) === true) ||
          (run.status === "stopped" && isPaused(run) && !isSkillGapStop(run) && !isUserBudgetStop(run.reason) && !/daily budget|usage limit reached|signed out —/.test(run.reason ?? "") && !paused && this.areaMayBeFree(run) &&
            // a retry after a time limit waits for the budget like any run that starts again (it would stop at its first step)
            (!isTimeLimitStop(run.reason) || (budgetLeft && this.budgetLeftFor(run.owner)))));
        const asks = !resumable && run.status === "stopped" && labelFor(run, this.L) === this.L.needsInfo;
        const decides = !resumable && run.status === "waiting";
        const late = asks || decides ? await reads.read(n) : [];
        alive();
        if (!late) unknown.add(n);
        const lateAnswers = asks && late ? answersOf(late) : [];
        if (lateAnswers.length) {
          const parked = await this.parkOnRequest(n, lateAnswers, run, alive);
          if (parked) { quietNow.add(n); offNow.delete(n); delete track.labelOff; continue; }
        }
        const lateDecision = decides && late ? await this.findDecision(run.runId, late) : undefined;
        // Answered or approved: nothing is needed from the person, so a working label becomes the queued one.
        if ((lateDecision || lateAnswers.length) && status !== this.L.queued) {
          await this.correctLabel(n, this.L.queued, run.runId, this.allStatus, { skipIf: closedNow(n) });
          status = this.L.queued;
          this.act(`#${n} label → ${this.L.queued} (its run waits for its turn)`);
        }
        const holder = steppedAsideFor(run);
        if ((resumable || lateDecision || lateAnswers.length) && (await holdForDeps(issue, run.runId))) { offNow.delete(n); delete track.labelOff; delete track.claims; continue; }
        // A bug story claims the area only after its dependency check let it through (#2176).
        if (isFirst && holder && !paused) { firstWaits.add(holder); track.claims = holder; }
        const areaQueue = this.d.scheduler.queue();
        if (resumable && !isFirst && holder && firstWaits.has(holder) && (runIsLive(areaQueue, holder) || bugStoryLive(areaQueue, this.repo) || peerReady.has(holder))) {
          // A bug story waits for the same code area: it gets the area first. While the run that holds the area is still
          // queued or running, that run is the known reason; else a live bug story is. With neither, nothing holds this
          // story and it goes on (#2176).
          const q = areaQueue;
          holds.push(runIsLive(q, holder)
            ? this.held("one_at_a_time", issue, { runId: run.runId, blockingRun: holder })
            : peerReady.has(holder) ? this.held("bug_first", issue, { runId: run.runId }) : this.bugFirst(issue, { runId: run.runId }));
        } else if (resumable && !projectLeft) {
          // the project reached its daily cap: the run would stop at its first step (#792)
          holds.push(this.held("project_limit", issue, { runId: run.runId }));
        } else if (resumable && !overLimit(isFirst)) {
          if (!this.stillResumable(n, run, closedFrom)) continue;
          if (!this.resume(n, run.runId, why(n, run.status !== "stopped" ?"was interrupted" : /daily budget/.test(run.reason ?? "") ? "budget available again" : isProjectBudgetStop(run.reason) ? "the project's limit allows it again" : isUserBudgetStop(run.reason) ? "the owner's limit allows it again" : isSignInStop(run.reason) ? "trying again with the AI sign-in" : /usage limit/.test(run.reason ?? "") ? "trying again after the usage limit" : isTimeLimitStop(run.reason) ? "trying again after it ran out of time" : isSkillGapStop(run) ? "the missing skill is in the catalogue now" : "can continue now"), undefined, false, first, undefined, isTimeLimitStop(run.reason), !!limit)) continue;
          await this.followJob(n, run.runId, status);
          started++;
          if (isFirst) firstStarted++;
        } else if (lateDecision) {
          // Approved while the label already said working: it waits for its turn (or resumes now).
          offNow.delete(n); delete track.labelOff;
          if (overLimit(isFirst)) holds.push(limited(issue, run.runId));
          else {
            if (!this.stillResumable(n, run, closedFrom)) continue;
            if (!this.resume(n, run.runId, why(n, `${lateDecision.approved ? "approved" : "rejected"} by @${lateDecision.by}`), lateDecision, false, first)) continue;
            await this.followJob(n, run.runId, status);
            started++;
            if (isFirst) firstStarted++;
          }
        } else if (lateAnswers.length) {
          // Answered while the label already said working: it waits for its turn (or resumes now).
          const answers = lateAnswers;
          offNow.delete(n); delete track.labelOff;
          if (overLimit(isFirst)) holds.push(limited(issue, run.runId));
          else {
            if (!this.stillResumable(n, run, closedFrom)) continue;
            if (!this.resume(n, run.runId, why(n, `answered by @${answers[0]!.author.login}`), undefined, false, first, undefined, false, false, true)) continue;
            await this.followJob(n, run.runId, status);
            started++;
            if (isFirst) firstStarted++;
          }
        } else if (!late) {
          // The comments could not be read: change nothing, say nothing (it is listed from its label).
        } else if (!resumable && !isBusyLabel(labelFor(run, this.L), this.L) && !(run.status === "cancelled" && !cancelledForGood(run))) {
          await this.correctLabel(n, labelFor(run, this.L), run.runId, run.status === "succeeded" ? [...this.allStatus, ...this.cfg.remove_on_done] : this.allStatus, { skipIf: closedNow(n) });
          this.act(`#${n} label → ${labelFor(run, this.L)}`);
        } else if (!resumable) {
          if (status !== this.L.queued) {
            await this.correctLabel(n, this.L.queued, run.runId, this.allStatus, { skipIf: closedNow(n) });
            this.act(`#${n} label → ${this.L.queued} (its run waits for its turn)`);
          }
          // Paused on a limit, a code area or an interruption: say why nothing happens.
          const next = runNextStep(run, { watched: true, failedLabel: this.L.failed, title: issue.title, pr: paused, areaWait: this.d.areaWait?.(run), retired: flowRetired(run) });
          if (["usage_limit", "daily_budget", "user_limit", "project_limit", "interrupted", "release", "area_lock"].includes(next.kind)) holds.push(toHold(next));
          else if (isTimeLimitStop(run.reason) && !paused) {
            // a retry after a time limit that waits for the budget
            holds.push(!budgetLeft ? this.held("daily_budget", issue, { runId: run.runId }) : this.held("user_limit", issue, { userLimit: "budget", runId: run.runId }));
          }
        } else {
          // Resumable, but max_per_tick is used up: only the per-check limit is in the way.
          holds.push(limited(issue, run.runId));
        }
      } else if (run && status !== this.L.done && !gaveUp && labelFor(run, this.L) !== status) {
        // Reconcile: the label does not match the newest run (e.g. approved in the UI, or the
        // server restarted meanwhile). A done label is left alone.
        const label = labelFor(run, this.L);
        await this.correctLabel(n, label, run.runId, run.status === "succeeded" ? [...this.allStatus, ...this.cfg.remove_on_done] : this.allStatus, { skipIf: closedNow(n) });
        this.act(`#${n} label → ${label}`);
      } else if (status === this.L.needsInfo && run?.status === "stopped") {
        const comments = await reads.read(n);
        alive();
        if (!comments) { unknown.add(n); holds.push({ ...this.heldRun(issue, run), byLabel: true }); continue; }
        const answers = answersOf(comments);
        if (answers.length) {
          const parked = await this.parkOnRequest(n, answers, run, alive);
          if (parked) { quietNow.add(n); offNow.delete(n); delete track.labelOff; continue; }
        }
        const owner = answers.length ? undefined : await ownerWait(issue, comments, run.runId);
        if (owner && "hold" in owner) { holds.push(owner.hold); continue; }
        if ((answers.length || owner || (!notCodeStop(run) && this.canTakeDefaults(comments))) && (await holdForDeps(issue, run.runId))) {
          if (answers.length) {
            await this.labelUnlessClosed(n, this.L.queued, this.allStatus, closedFrom, alive);
            this.act(`#${n} label → ${this.L.queued} (answered by @${answers[0]!.author.login}, waits for its dependencies)`);
            offNow.delete(n); delete track.labelOff;
          } else keepAsking.add(n);
          continue;
        }
        // auto_defaults: nobody answered yet, so the recommendations are taken (only when the run can go on now).
        // A "not a coding task" stop is not answered with defaults: it needs a person (the planner_questions hold stays).
        const auto = !answers.length && !owner && !notCodeStop(run) && !overLimit(isFirst) && (await this.takeDefaults(n, comments));
        if ((answers.length || auto || owner) && !overLimit(isFirst)) {
          // The file a question waited for is there: say so once (the mark limits it), then go on.
          if (!this.stillResumable(n, run, closedFrom)) continue;
          await this.labelUnlessClosed(n, this.L.queued, this.allStatus, closedFrom, alive);
          if (!this.stillResumable(n, run, closedFrom)) continue;
          if (!this.resume(n, run.runId, why(n, owner ? owner.met : auto ? "answered with the recommendations (auto_defaults)" : `answered by @${answers[0]!.author.login}`), undefined, true, first, undefined, false, false, !!owner || answers.length > 0)) continue;
          await this.followJob(n, run.runId, this.L.queued);
          // Written only after the resume went out: a failed resume must not use up the note limit.
          if (owner) {
            alive();
            try { await this.noteFile(n, owner.met); } catch (e) { this.d.log(`[${this.cfg.id}] ! #${n} note for the file: ${errorLine((e as Error).message)}`); }
          }
          started++;
          if (isFirst) firstStarted++;
        } else if (owner) {
          // The file is there but the per-check limit is used up: the label stays, nothing is posted yet.
          holds.push(limited(issue, run.runId));
        } else if (!answers.length) {
          holds.push(this.heldRun(issue, run, { questions: questionCount(comments) }));
        } else {
          // Answered; waits for the per-check limit. Nothing is needed from the person: the label says working.
          await this.labelUnlessClosed(n, this.L.queued, this.allStatus, closedFrom, alive);
          this.act(`#${n} label → ${this.L.queued} (answered by @${answers[0]!.author.login}, waits for its turn)`);
          offNow.delete(n); delete track.labelOff;
          holds.push(limited(issue, run.runId));
        }
      } else if (status === this.L.waiting && run?.status === "waiting") {
        const comments = await reads.read(n);
        if (!comments) { unknown.add(n); holds.push({ ...this.heldRun(issue, run), byLabel: true }); continue; }
        const decision = await this.findDecision(run.runId, comments);
        if (decision && (await holdForDeps(issue, run.runId))) {
          await this.labelUnlessClosed(n, this.L.queued, this.allStatus, closedFrom, alive);
          this.act(`#${n} label → ${this.L.queued} (${decision.approved ? "approved" : "rejected"} by @${decision.by}, waits for its dependencies)`);
          offNow.delete(n); delete track.labelOff;
          continue;
        }
        if (decision) {
          if (!this.stillResumable(n, run, closedFrom)) continue;
          await this.labelUnlessClosed(n, this.L.queued, this.allStatus, closedFrom, alive);
          if (!this.stillResumable(n, run, closedFrom)) continue;
          if (!this.resume(n, run.runId, why(n, `${decision.approved ? "approved" : "rejected"} by @${decision.by}`), decision, true, first)) continue;
          await this.followJob(n, run.runId, this.L.queued);
        } else {
          holds.push(this.heldRun(issue, run));
        }
      } else if (status === this.L.failed) {
        // A run a refused command stopped: its own record (stopped, retry from the failing step). None of the retries of a failed run applies.
        if (run && isRefusedCommandStop(run)) {
          const comments = await reads.read(n);
          alive();
          if (!comments) unknown.add(n);
          else await this.noteNothingToAnswer(n, run, comments, alive);
          holds.push(this.heldRun(issue, run));
          continue;
        }
        const refused = run && refusals.find((r) => r.runIds.includes(run.runId));
        if (refused) {
          holds.push(this.held("decision", issue, { refusal: refused.facts, runId: run!.runId }));
        } else if (run && !this.liftedTried.has(run.runId) && !flowRetired(run) && refusalLifted(run, this.refusalCheck())) {
          // The change that allows it was made: the refused story goes on by itself, at the new level.
          if (holdForRed(issue, run.runId) || (await holdForDeps(issue, run.runId))) continue;
          if (paused) { holds.push(this.held("release", issue, { pr: paused })); continue; }
          if (!budgetLeft) { holds.push(this.held("daily_budget", issue, { runId: run.runId })); continue; }
          if (!this.budgetLeftFor(run.owner)) { holds.push(this.held("user_limit", issue, { userLimit: "budget", runId: run.runId })); continue; }
          if (!projectLeft) { holds.push(this.held("project_limit", issue, { runId: run.runId })); continue; }
          if (overLimit(isFirst)) { holds.push(limited(issue, run.runId)); continue; }
          // Refused before its first step, or its workspace is gone: a new run, which waits for the base check like any new run.
          const liftedFrom = refusalOf(run)?.step?.split("/")[0];
          if (!(liftedFrom && run.workdir && existsSync(run.workdir)) && (await holdForBase(issue, run.runId))) continue;
          alive();
          if (!this.stillResumable(n, run, closedFrom)) continue;
          // Once per run: a resume that cannot start must not be queued on every check.
          this.liftedTried.add(run.runId);
          await this.labelUnlessClosed(n, this.L.queued, this.allStatus, closedFrom, alive);
          // The label write waited: the run is read again before a resume or a new run (#1261).
          if (!this.stillResumable(n, run, closedFrom)) continue;
          const from = refusalOf(run)?.step?.split("/")[0];
          // Refused before its first step, or its workspace is gone: a new run.
          if (from && run.workdir && existsSync(run.workdir)) {
            if (!this.resume(n, run.runId, "the refusal is lifted", undefined, true, first, from, false, false, true)) continue;
            await this.followJob(n, run.runId, this.L.queued);
          } else {
            const runId = this.startNew(issue, first);
            track.runId = runId;
            await this.followJob(n, runId, this.L.queued);
          }
          started++;
          if (isFirst) firstStarted++;
        } else if (run && this.envPlan(run).kind === "due") {
          // The network failed, it failed before the work, or it hit a usage limit (not the code): the story goes on by itself, after the wait and when GitHub can be reached.
          const plan = this.envPlan(run) as Extract<EnvRestart, { kind: "due" }>;
          if (holdForRed(issue, run.runId) || (await holdForDeps(issue, run.runId))) continue;
          if (paused) { holds.push(this.held("release", issue, { pr: paused })); continue; }
          if (!budgetLeft) { holds.push(this.held("daily_budget", issue, { runId: run.runId })); continue; }
          if (!this.budgetLeftFor(run.owner)) { holds.push(this.held("user_limit", issue, { userLimit: "budget", runId: run.runId })); continue; }
          if (!projectLeft) { holds.push(this.held("project_limit", issue, { runId: run.runId })); continue; }
          if (overLimit(isFirst)) { holds.push(limited(issue, run.runId)); continue; }
          // no workspace: the restart is a new run, which waits for the base check like any new run
          if (!this.hasWorkspace(run) && (await holdForBase(issue, run.runId))) continue;
          alive();
          // A cause that is still there does not use up a try: the next check asks again.
          const up = await (this.d.reachable ?? githubReachable)().catch(() => false);
          alive();
          if (!up) {
            this.act(`#${n} restart ${plan.tries + 1} of 3 waits: GitHub cannot be reached yet`);
            holds.push(this.failedHold(issue, run, run.reason));
            continue;
          }
          if (!this.stillResumable(n, run, closedFrom)) continue;
          await this.labelUnlessClosed(n, this.L.queued, this.allStatus, closedFrom, alive);
          if (!this.stillResumable(n, run, closedFrom)) continue;
          const said = `${restartWhy(restartCause(run) ?? "network")}: restart ${plan.tries + 1} of 3`;
          if (this.hasWorkspace(run)) {
            if (!this.resume(n, run.runId, said, undefined, true, first, undefined, false, true)) continue;
            await this.followJob(n, run.runId, this.L.queued);
          } else {
            // The workspace was never made: a new run, which counts the restarts used so far.
            const runId = this.startNew(issue, first, plan.tries + 1);
            this.act(`#${n} ${said} → new run ${runId}`);
            track.runId = runId;
            await this.followJob(n, runId, this.L.queued);
          }
          started++;
          if (isFirst) firstStarted++;
        } else if (run && this.d.containersUp && this.mayQueueDependencyRetry(run.runId) && dependencyRetryDue(run)) {
          // The container service did not answer (#1600): the story goes on by itself, once, when it answers again.
          if (holdForRed(issue, run.runId) || (await holdForDeps(issue, run.runId))) continue;
          if (paused) { holds.push(this.held("release", issue, { pr: paused })); continue; }
          if (!budgetLeft) { holds.push(this.held("daily_budget", issue, { runId: run.runId })); continue; }
          if (!this.budgetLeftFor(run.owner)) { holds.push(this.held("user_limit", issue, { userLimit: "budget", runId: run.runId })); continue; }
          if (!projectLeft) { holds.push(this.held("project_limit", issue, { runId: run.runId })); continue; }
          if (overLimit(isFirst)) { holds.push(limited(issue, run.runId)); continue; }
          alive();
          const up = await this.d.containersUp().catch(() => false);
          alive();
          if (!up) {
            holds.push(this.failedHold(issue, run, run.reason));
            continue;
          }
          if (!this.stillRetryable(n, run, closedFrom)) continue;
          await this.labelUnlessClosed(n, this.L.queued, this.allStatus, closedFrom, alive);
          // The label write waited: the run is read again before the resume.
          if (!this.stillRetryable(n, run, closedFrom)) continue;
          if (!this.resume(n, run.runId, "the run container service answers again: it goes on once", undefined, true, first, undefined, false, false, false, true)) continue;
          const tries = dependencyTriesFor(this.d.scheduler);
          const tryNo = tries.queued(run.runId, (this.d.now ?? Date.now)());
          if (tryNo > 1) this.act(`#${n} the retry of run ${run.runId} did not start: queued again (try ${tryNo} of ${tries.max})`);
          await this.followJob(n, run.runId, this.L.queued);
          started++;
          if (isFirst) firstStarted++;
        } else {
          if (run && gaveUp && this.cfg.comment_on_failure) await this.noteLimitSpent(n, run, () => reads.read(n), alive);
          holds.push(this.failedHold(issue, run, run?.status === "failed" || gaveUp ? run?.reason : undefined));
        }
      }
    }
    if (toCheck.length) {
      // Bug stories are checked on their own and first; the others follow in a later check, so they never ride along at the front.
      const bugs = toCheck.filter(prio);
      if (bugs.length) {
        const firstAt = bugs.map((i) => i.createdAt).filter((t): t is string => !!t).sort(compareCodeUnits)[0];
        const before = holds.length;
        await this.precheck(bugs, holds, budgetLeft, { storyAt: firstAt });
        // What holds the bug stories (the precheck lock, a limit) holds the others too; else "a bug story goes first" only while one is live.
        const why = holds.slice(before).find((h) => ["checking", "daily_budget", "user_limit", "project_limit"].includes(h.next.kind));
        for (const i of toCheck) {
          if (prio(i)) continue;
          holds.push(bugStoryLive(this.d.scheduler.queue(), this.repo) ? this.held("bug_first", i) : why ? this.held(why.next.kind, i, why.next.kind === "user_limit" ? { userLimit: "budget" } : {}) : this.bugFirst(i));
        }
      } else await this.precheck(toCheck, holds, budgetLeft);
    }
    const swept = await this.sweepMerged({ listed: new Set(issues.map((i) => i.number)), every: everyIssue, excluded, reads, followedUp, alive });
    // An issue that was answered but cannot start (dependency, release, budget, limit, busy watcher) needs nothing
    // from the person: the needs-info label goes, as the status comment says. Without a run nothing is lost.
    if (reads.exhausted) this.d.log(`[${this.cfg.id}] comment reads: the time for this check is used up, the other issues are listed from their labels`);
    let labelError: Error | undefined;
    await this.dropAnsweredLabels(issues, runs, holds, alive, keepAsking).catch((e: Error) => { labelError = e; });
    let tidyError: Error | undefined;
    const closed: { issue: number; title: string }[] = [];
    let closedWhole = false;
    await this.tidyClosed(runs, holds, closed, followedUp).then((w) => { closedWhole = w; }, (e: Error) => { tidyError = e; });
    let statesError: Error | undefined;
    await this.checkIssueStates(issues, alive).catch((e: Error) => { statesError = e; });
    // After the states: an issue known to be closed is not asked about again.
    await this.parkUntracked(issues, everyIssue, alive);
    await this.sweepRetries(issues, alive);
    // After parking: a run parked in this check does not list its issue as an extra.
    alive();
    await this.addExtras({ listed: new Set(issues.map((i) => i.number)), whole: wholeList, excluded, reads, holds, tracked, alive });
    // A person must act (no fix story could be made, or it cannot start): one card for the repository, never one per held story.
    if (red?.held && red.state.problem) {
      holds.unshift(toHold(nextStep("red_base", { repo: this.repo, title: `Failing tests on ${red.state.branch}` }, { watched: true, redBase: redBaseFacts(red.state) })));
    }
    if (paused && !holds.some((x) => x.next.kind === "release")) holds.unshift(this.held("release", undefined, { pr: paused }));
    alive();
    // Logged after everything the check did (labels of held issues too), so it stays the newest line while the pause holds.
    if (paused && this.status.lastActions[0]?.includes(paused.text) !== true) this.act(`not starting new work while ${paused.text} is open`);
    for (const h of holds) if (!h.since && h.next.kind === "release") h.since = paused?.createdAt;
    const starts = waitStarts(this.status.holds ?? [], this.tracked);
    stampHolds(this.status.holds ?? [], holds, new Date().toISOString(), starts);
    // A story whose job is queued keeps its wait start until the run starts.
    const queuedIssues = new Set(this.d.scheduler.queue().pending.filter((p) => p.githubRepo === this.repo).map((p) => p.issue));
    for (const t of tracked) {
      const since = starts.get(t.issue);
      if (since && queuedIssues.has(String(t.issue))) {
        t.waiting = since;
        t.waitingJudged = true; // `starts` only holds the time of judged waits
      }
      const note = t.done ? undefined : this.unreadNotes.get(t.issue);
      if (note) t.note = note;
    }
    const noted = new Set(tracked.filter((t) => t.note).map((t) => t.issue));
    for (const n of [...this.unreadNotes.keys()]) if (!noted.has(n)) this.unreadNotes.delete(n);
    this.status.holds = holds;
    this.status.pausedBy = paused ? { number: paused.number, url: paused.url, title: paused.title, createdAt: paused.createdAt } : undefined;
    this.tracked = tracked;
    const listed = new Set(issues.map((i) => i.number));
    for (const k of [...this.overruleSeen.keys()]) if (!listed.has(k) && !swept.has(k)) this.overruleSeen.delete(k); // overruleAcked is capped instead: the ack must outlive a gap in the list
    this.labelOff = offNow;
    const quiet = [...new Set([...holds.filter((h) => h.byLabel && h.issue !== undefined).map((h) => h.issue!), ...unknown, ...quietNow])];
    if (this.cfg.status_comment) await this.reportStatus(runs, holds, tracked, closed, !tidyError && closedWhole && whole, () => mine === this.tickToken && !this.stopped, quiet);
    // The closed-issue scan is part of the check: its failure is the check's error.
    if (statesError) throw new Error(`checking closed issues: ${errorLine(statesError.message)}`); // first: this prefix is the contract
    if (tidyError) throw new Error(`tidying closed issues: ${errorLine(tidyError.message)}`);
    if (labelError) throw new Error(`correcting labels: ${errorLine(labelError.message)}`);
    this.keepTickets(issues, seen, unknown);
  }

  /** Stores which issues with an unfinished run are open or closed: one batched call for those not in the open list. */
  private async checkIssueStates(open: Issue[], alive: () => void) {
    const UNFINISHED = ["failed", "stopped", "waiting", "cancelled"];
    const candidates = new Set<number>();
    for (const b of this.d.scheduler.briefs()) {
      if (b.githubRepo !== this.repo || !b.issue || !/^\d+$/.test(b.issue) || !UNFINISHED.includes(b.status)) continue;
      const n = Number(b.issue); // "004" is issue 4
      if (n >= 1 && n <= 2147483647) candidates.add(n);
    }
    const listed = new Set(open.map((i) => i.number));
    const states = new Map<number, "open" | "closed">();
    const ask: number[] = [];
    for (const n of candidates) if (listed.has(n)) states.set(n, "open"); else ask.push(n);
    try {
      // alive() runs before every chunk, so a check that was given up asks and writes nothing more.
      for (const [n, s] of await this.store.states(ask, { timeoutMs: 60_000, before: alive })) {
        states.set(n, s);
        if (s === "closed") noteSeenClosed(this.repo, n);
      }
      alive();
    } catch (e) {
      try {
        alive(); // a retired or given-up watcher writes nothing (its entry may just have been dropped)
        markIssueCheckFailed(this.repo);
      } catch {
        // nothing to record
      }
      throw e;
    }
    saveIssueStates(this.repo, states);
  }

  /** Removes needs-info from issues without a run whose hold of this check says nothing is needed from the person. */
  private async dropAnsweredLabels(issues: Issue[], runs: LatestRuns, holds: Hold[], alive: () => void, keep: ReadonlySet<number> = new Set()) {
    const notYours: NextKind[] = ["dependency", "red_base", "release", "daily_budget", "user_limit", "project_limit", "starting", "bug_first", "one_at_a_time"];
    const pending = this.d.scheduler.queue().pending;
    for (const issue of issues) {
      const n = issue.number;
      const names = issue.labels.map((l) => l.name);
      if (!names.includes(this.L.needsInfo) || runs.has(String(n)) || keep.has(n)) continue;
      if (pending.some((p) => p.githubRepo === this.repo && p.issue === String(n))) continue;
      const hold = holds.find((h) => h.issue === n);
      // a dependency closed as not planned waits for the owner: the label stays
      if (!hold || !notYours.includes(hold.next.kind) || (hold.next.kind === "dependency" && hold.next.who === "You")) continue;
      alive();
      await this.store.setLabels(n, undefined, [this.L.needsInfo]);
      this.act(`#${n} label ${this.L.needsInfo} removed (it no longer waits for you)`);
    }
  }

  /** Tells the shared writer what this check saw. Never throws, and does not touch Recent activity. */
  private async reportStatus(runs: LatestRuns, holds: Hold[], tracked: TrackedIssue[], closed: { issue: number; title: string }[], complete: boolean, alive: () => boolean, quiet: number[]) {
    try {
      let all: RunSummary[] | undefined; // loaded at most once per check
      await this.d.scheduler.whenIndexReady(); // the status text reads runs from the index, never every file
      await this.statusComments.report(this.cfg.id, {
        id: this.cfg.id, label: this.cfg.label, failedLabel: this.L.failed, tracked, holds, closed, complete, quiet,
        scheduler: this.d.scheduler, areaWait: this.d.areaWait,
        lastRunId: (n) => runs.get(String(n))?.runId,
        releaseAt: (run) => releaseAtFor(this.d.watchers?.() ?? [], run, (all ??= this.d.scheduler.slimRuns(1000))),
      }, alive);
    } catch (e) {
      this.d.log(`[${this.cfg.id}] ! status comments: ${errorLine((e as Error).message)}`);
    }
  }

  /**
   * Closed issues (e.g. by a merged pull request) that still carry a waiting/working/error label:
   * done if their last run succeeded, otherwise just without the stale status labels.
   * A run that waits for a person is kept as it is.
   * Fills `handled` with the closed issues it dealt with; returns true when GitHub's list was whole (not cut at its limit).
   */
  private async tidyClosed(runs: LatestRuns, holds: Hold[], handled: { issue: number; title: string }[], skip: ReadonlySet<number> = new Set()): Promise<boolean> {
    const pending = this.d.scheduler.queue().pending;
    const stale = [this.L.working, this.L.queued, this.L.waiting, this.L.needsInfo, this.L.failed];
    const limit = 30;
    let olderIdx: Map<string, string> | undefined;
    const closed = await this.store.listClosedWithAnyLabel(stale, { limit });
    for (const issue of closed) {
      if (issue.state && issue.state.toUpperCase() !== "CLOSED") continue;
      noteSeenClosed(this.repo, issue.number);
      const names = issue.labels.map((l) => l.name);
      if (!names.some((l) => stale.includes(l))) continue;
      let run = runs.get(String(issue.number));
      if (!run) {
        // The newest run may be older than the cap of latestRuns(): the uncapped index finds it.
        const dir = (olderIdx ??= this.olderIndex()).get(String(issue.number));
        const found = dir ? this.d.scheduler.get(dir) : undefined;
        if (found && found.runId === dir) run = found;
      }
      handled.push({ issue: issue.number, title: issue.title ?? "" });
      if (skip.has(issue.number)) continue; // a follow-up draft in this check: no label change (#704)
      const queuedId = pending.find((p) => p.githubRepo === this.repo && p.issue === String(issue.number))?.runId;
      const working = !!queuedId || (!!run && (this.d.scheduler.isActive(run.runId) || this.d.scheduler.isQueued(run.runId) || run.status === "running"));
      if (working) {
        // Still working: change nothing. Say so, unless the run closed the issue itself.
        if (!(run?.runId === (queuedId ?? run?.runId) && runClosedIssue(run))) holds.push(this.held("closed_elsewhere", { number: issue.number, title: issue.title ?? "" }, { runId: queuedId ?? run?.runId }));
        continue;
      }
      // The outcome label of a run that succeeded or failed (done, ERROR), except for a split, and a run that waits or is paused.
      // A stopped run (it waits for answers) and a cancelled run give no label: the issue is closed, and it gets its label back when reopened.
      const split = run?.status === "succeeded" && run.history.at(-1)?.id === "create_split";
      const outcome = run && !split && (run.status === "succeeded" || run.status === "failed") ? labelFor(run, this.L) : undefined;
      const target = outcome === this.L.working || outcome === this.L.waiting || outcome === this.L.queued ? undefined : outcome;
      const drop = [...this.allStatus, ...this.cfg.remove_on_done].filter((l) => names.includes(l) && l !== target);
      // The issue already carries the right label: nothing to change, nothing to log (it was set again every check).
      if (target && names.includes(target) && !drop.length) continue;
      await this.store.setLabels(issue.number, target, drop);
      this.act(`#${issue.number} (closed) label → ${target ?? "none"}`);
    }
    return closed.length < limit;
  }

  /** Issues already covered by a finished precheck run (a failed check doesn't hold issues back). */
  private prechecked(): Set<number> {
    const done = new Set<number>();
    if (!this.cfg.precheck_flow) return done;
    for (const r of this.repoRuns((b) => b.flow === this.cfg.precheck_flow)) {
      if (!r.vars?.issues) continue;
      if (!["succeeded", "failed", "stopped", "cancelled"].includes(r.status)) continue;
      for (const x of r.vars.issues.split(/[\s,]+/)) if (/^\d+$/.test(x)) done.add(Number(x));
    }
    return done;
  }

  /** One run over all new issues that asks the owner's open questions before any of them is built. */
  private async precheck(list: Issue[], holds: Hold[], budgetLeft: boolean, first?: { storyAt?: string }) {
    const lockKey = `${this.repo}#precheck:${this.cfg.id}`;
    const hold = (kind: NextKind) => { for (const i of list) holds.push(this.held(kind, i)); };
    if (this.d.scheduler.isLocked(lockKey)) return hold("checking");
    if (!budgetLeft) return hold("daily_budget");
    if (!this.ownerBudgetLeft()) { for (const i of list) holds.push(this.held("user_limit", i, { userLimit: "budget" })); return; }
    if (!this.projectLeftNow()) return hold("project_limit");
    const { flow } = loadFlow(this.cfg.precheck_flow!, this.d.repo);
    const nums = list.map((i) => i.number);
    const runId = this.queue({
      kind: "run", flow, task: "", repo: this.d.repo,
      vars: { ...this.cfg.vars, github_repo: this.repo, issues: nums.join(" "), needs_info_label: this.L.needsInfo, status_label_names: JSON.stringify(this.allStatus), ...this.autoDefaultsVar() },
    }, { lockKey, source: `watcher ${this.cfg.id} precheck ${nums.map((x) => `#${x}`).join(" ")}`, ...firstMeta(first) });
    this.act(`checking ${nums.map((x) => `#${x}`).join(", ")} for open questions → run ${runId}`);
    hold("checking");
  }

  /**
   * Drops a job this watcher queued for an open issue that lost its trigger label (it has not started), and marks the newest run of
   * such an issue, when the run waits for answers or was cancelled while stopped: nothing continues it, so nobody is asked about it. Candidates come from the uncapped run index; an
   * issue missing from the (possibly cut) issue list is confirmed directly. At most PARK_CHECKS_PER_TICK confirmations
   * per check; a "not parked" answer is remembered for a while, so the next checks reach the other runs.
   */
  private async parkUntracked(triggered: Issue[], everyIssue: Issue[] | undefined, alive: () => void) {
    if (!everyIssue) return; // no list this check: nothing is known about the labels
    const withLabel = new Set(triggered.map((i) => i.number));
    const listed = new Map(everyIssue.map((i) => [i.number, i]));
    const now = Date.now();
    for (const [k, t] of this.parkNegative) if (now - t > PARK_RECHECK_MS) this.parkNegative.delete(k);
    let confirmations = 0;
    // A job this watcher queued for an issue that has since lost its trigger label has not started: drop it, so it never runs (and
    // spends nothing) only to be parked afterwards. It also carries the flow of the time it was queued, not the current one.
    for (const p of this.d.scheduler.queue().pending) {
      const n = Number(p.issue);
      if (p.githubRepo !== this.repo || !Number.isSafeInteger(n) || p.source !== `watcher ${this.cfg.id} issue #${n}`) continue;
      if (withLabel.has(n) || this.parkNegative.has(n)) continue;
      const known = listed.get(n);
      if (known && (known.state?.toUpperCase() !== "OPEN" || known.labels.some((l) => l.name === this.cfg.label))) continue;
      if (!known && knownIssueState(this.repo, n) === "closed") continue;
      if (confirmations >= PARK_CHECKS_PER_TICK) break;
      confirmations++;
      alive();
      if (!(await this.reallyParked(n))) { this.parkNegative.set(n, now); continue; }
      if (this.d.scheduler.cancel(p.runId)) this.act(`#${n} has no ${this.cfg.label} label → queued run ${p.runId} is dropped before it started`);
    }
    const pending = this.d.scheduler.queue().pending;
    const newest = new Map<string, RunBrief>(); // the newest run of each issue of this repository, in any flow
    for (const b of this.d.scheduler.briefs()) {
      if (b.githubRepo !== this.repo || !b.issue || newest.has(b.issue)) continue;
      newest.set(b.issue, b);
    }
    for (const [issueNo, b] of newest) {
      const n = Number(issueNo);
      if (b.flow !== this.flowName() || (b.status !== "stopped" && b.status !== "cancelled")) continue;
      if (!Number.isSafeInteger(n) || withLabel.has(n) || this.parkNegative.has(n)) continue;
      if (this.d.scheduler.isActive(b.dirName) || pending.some((p) => p.githubRepo === this.repo && p.issue === issueNo)) continue;
      const key = `${b.dirName}@${b.updatedAt}`;
      let eligible = this.parkEligible.get(key);
      if (eligible === undefined) {
        const run = this.d.scheduler.get(b.dirName);
        eligible = !!run && run.runId === b.dirName && !run.parkedAt && (run.vars?.trigger_label ?? this.cfg.label) === this.cfg.label
          && (asksQuestions(run) || (run.status === "cancelled" && isStoppedCancel(run.reason)));
        this.parkEligible.set(key, eligible);
        if (this.parkEligible.size > 5000) this.parkEligible.delete(this.parkEligible.keys().next().value!);
      }
      if (!eligible) continue;
      const known = listed.get(n);
      if (known && (known.state?.toUpperCase() !== "OPEN" || known.labels.some((l) => l.name === this.cfg.label))) continue;
      if (!known && knownIssueState(this.repo, n) === "closed") continue;
      if (confirmations >= PARK_CHECKS_PER_TICK) break;
      confirmations++;
      alive();
      if (!(await this.reallyParked(n))) { this.parkNegative.set(n, now); continue; }
      if (this.d.scheduler.setParked(b.dirName)) {
        this.parkEligible.set(key, false);
        this.act(`#${n} has no ${this.cfg.label} label → run ${b.dirName} is parked, nothing waits for it`);
      }
    }
  }

  /** The issue as GitHub has it right now: open, and without the trigger label. False when it cannot be told. */
  private async reallyParked(n: number): Promise<boolean> {
    try {
      const fresh = await this.store.stateAndLabels(n);
      return fresh.state.toUpperCase() === "OPEN" && !fresh.labels.some((l) => l.name === this.cfg.label);
    } catch {
      return false;
    }
  }

  /** The issue as GitHub has it right now (not the search list): open, and without a status label. */
  private async reallyStartable(n: number, queuedOk = false): Promise<boolean> {
    try {
      const fresh = await this.store.stateAndLabels(n, OVERRULE_GH_MS);
      return fresh.state.toUpperCase() === "OPEN" && !fresh.labels.some((l) => this.allStatus.includes(l.name) && !(queuedOk && l.name === this.L.queued));
    } catch {
      return false; // can't tell: try again at the next check rather than start twice
    }
  }

  /**
   * Whether a remembered retry was cancelled, read from GitHub now (the issue list can lag): closed, or a status label other
   * than the waiting one is on it. undefined when the read fails or times out: then nothing is decided.
   */
  private async retryCancelled(n: number): Promise<RetryLabels | undefined> {
    try {
      const fresh: unknown = await this.store.stateAndLabels(n, OVERRULE_GH_MS);
      // an unchecked answer (an empty reply is read as []): anything but the expected shape is unknown, and keeps the retry
      if (typeof fresh !== "object" || fresh === null) return undefined;
      const { state, labels } = fresh as { state?: unknown; labels?: unknown };
      if (typeof state !== "string" || !Array.isArray(labels)) return undefined;
      const upper = state.toUpperCase();
      if (upper !== "OPEN" && upper !== "CLOSED") return undefined; // any other state is unknown, not closed
      const names: string[] = [];
      for (const l of labels as unknown[]) {
        const name = typeof l === "object" && l !== null ? (l as { name?: unknown }).name : undefined;
        if (typeof name !== "string") return undefined;
        names.push(name);
      }
      return retryLabelsSay({ open: upper === "OPEN", labels: names, trigger: this.cfg.label, status: this.allStatus, waiting: this.L.queued, failed: this.L.failed });
    } catch {
      return undefined;
    }
  }

  /** Issue → the saved retry (its time) whose waiting label was put back, and whether the "left alone" line was said. */
  private retryRestored = new Map<number, { at: string; said: boolean }>();

  /**
   * The failed label is back on a story whose retry is saved. A person and an older watcher look the same, so the retry is
   * kept and the waiting label goes back, once per saved retry. A failed read or write keeps the retry; the next check tries again.
   */
  private async restoreRetry(n: number, runId: string, closed: () => boolean, alive: () => void): Promise<void> {
    const at = this.retryAsks().askedAt(n);
    if (!at) return;
    const was = this.retryRestored.get(n);
    if (was?.at === at) {
      if (!was.said) {
        was.said = true;
        this.act(`#${n} has the failed label again → its retry is kept and the label is left (remove the failed label to let it go ahead; close the issue or remove the ${this.cfg.label} label to take it back)`);
      }
      return;
    }
    const asked = this.retryAsks();
    const newest = () => this.d.scheduler.briefs().find((b) => b.githubRepo === this.repo && b.issue === String(n))?.dirName;
    const stillFailed = (): boolean => {
      if (asked.askedAt(n) !== at || asked.get(n) !== runId || newest() !== runId) return false;
      let run: RunSummary | undefined;
      try {
        run = this.d.scheduler.get(runId);
      } catch {
        return false;
      }
      return !!run && run.status !== "running" && labelFor(run, this.L) === this.L.failed && !this.issueHasWork(n, run);
    };
    try {
      const wrote = await this.correctLabel(n, this.L.queued, runId, this.allStatus, {
        alive,
        timeoutMs: this.labelFixMs,
        fresh: async () => {
          const says = await this.retryCancelled(n);
          alive(); // given up while the read was pending: no write (the GitHub store ignores the guard)
          return says === "failed-back";
        },
        skipIf: (story) => closed() || !stillFailed()
          || (!!story && retryLabelsSay({ open: String(story.state).toLowerCase() === "open", labels: story.labels, trigger: this.cfg.label, status: this.allStatus, waiting: this.L.queued, failed: this.L.failed }) !== "failed-back"),
      });
      if (!wrote) return;
    } catch (e) {
      alive(); // a check that was given up throws here
      this.d.log(`[${this.cfg.id}] ! #${n}: the waiting label could not be put back, the retry is kept: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    this.retryRestored.set(n, { at, said: false });
    this.act(`#${n} has the failed label again → its retry is kept and the label is ${this.L.queued} again (close the issue or remove the ${this.cfg.label} label to take it back)`);
  }

  private retryStillThere = new Map<number, number>();
  private retryTried = new Map<number, number>();
  /** Saved retries of issues that are not in the list: read directly, forgotten only when GitHub says closed or untriggered (#2069). */
  private async sweepRetries(issues: Issue[], alive: () => void): Promise<void> {
    const done = await sweepRetryAsks({
      asks: this.retryAsks(),
      listed: new Set(issues.map((i) => i.number)),
      trigger: this.cfg.label,
      read: (n) => this.store.stateAndLabels(n, OVERRULE_GH_MS),
      alive,
      stillThere: this.retryStillThere,
      tried: this.retryTried,
      now: Date.now(),
      onForget: (n, why) => this.act(why === "closed" ? `#${n} is closed → its retry is no longer asked for` : `#${n} has no ${this.cfg.label} label → its retry is no longer asked for`),
    });
    if (done.length > 0) this.reportRetryProblem();
  }

  private retryAskFile?: RetryAsks;
  /** The retries of failed stories asked for by removing the failed label (#2063). */
  private retryAsks(): RetryAsks {
    this.retryAskFile ??= new RetryAsks(retryAsksFile(this.d.runsDir, this.cfg.id), this.repo);
    return this.retryAskFile;
  }

  /** Says the problem of the retry file once in the activity. */
  private reportRetryProblem(): void {
    const problem = this.retryAsks().problem;
    if (problem && !this.status.lastActions.some((a) => a.endsWith(problem))) this.act(problem);
  }

  /**
   * Before the waiting label goes on a failed story whose start is held, the retry is saved (and the story is read again:
   * the issue list can lag). False: the label must not go on, the story stays without a status label and the retry stays asked for.
   */
  private async rememberRetry(n: number, run: RunSummary | undefined, alive: () => void): Promise<boolean> {
    if (!run || labelFor(run, this.L) !== this.L.failed) return true;
    const startable = await this.reallyStartable(n);
    alive(); // a check that was given up saves nothing
    if (!startable) return false;
    const ok = this.retryAsks().remember(n, run.runId, new Date().toISOString());
    if (!ok) this.reportRetryProblem();
    return ok;
  }

  private forgetRetry(n: number): void {
    this.retryRestored.delete(n);
    this.retryAsks().forget(n);
    this.reportRetryProblem();
  }

  /** May this comment's author decide (approve, reject, park)? An app has no user: its own comment (gh says so) counts as written with write access. */
  private async mayDecide(c: Comment): Promise<boolean> {
    return (c.viewerDidAuthor === true && ghActsAsApp()) || (await this.access.writer(c.author.login).catch(() => false));
  }

  /** Work of this issue that is queued or running (also a queued job that has no run file yet). */
  private workOf(n: number): boolean {
    const q = this.d.scheduler.queue();
    if (q.pending.some((p) => p.githubRepo === this.repo && p.issue === String(n))) return true;
    return q.active.some((a) => { const v = this.d.scheduler.get(a.runId)?.vars; return v?.github_repo === this.repo && v.issue === String(n); });
  }

  /**
   * /park, or a "do not build" answer to a NOT_CODE stop, among `answers` (oldest first). The first one from someone
   * with write access parks the issue. undefined: no such request (the answers are ordinary answers).
   * "refused": nothing was parked (work for the issue is queued or running again, or the labels could not be removed);
   * nothing is changed on GitHub and the run is not marked parked.
   */
  private async parkOnRequest(n: number, answers: Comment[], run: RunSummary | undefined, alive: () => void): Promise<"parked" | "refused" | undefined> {
    const notCode = !!run && notCodeStop(run);
    const id = this.cfg.id;
    const still = () => {
      try { alive(); } catch (e) {
        this.d.log(`[${id}] #${n} not parked: ${errorLine((e as Error).message)}; nothing changed`);
        throw e;
      }
    };
    still();
    let by: string | undefined;
    for (const c of answers) {
      if (!wantsPark(c.body, notCode)) continue;
      const ok = await this.mayDecide(c);
      still();
      if (ok) { by = c.author.login; break; }
      this.act(`#${n} ignored /park from @${c.author.login} (no write access)`);
    }
    if (by === undefined) return undefined;
    // No await between this check and setParked: work queued during the permission read is seen here.
    if (this.workOf(n) || (run && !this.d.scheduler.setParked(run.runId))) {
      this.act(`#${n} /park by @${by} not done: ${run ? `run ${run.runId} is` : "work for it is"} queued or running again; labels and comments unchanged`);
      return "refused";
    }
    const remove = [...new Set([this.cfg.label, ...this.allStatus])];
    let removed = false;
    for (let i = 0; i < 2 && !removed; i++) {
      try { await this.store.setLabels(n, undefined, remove); removed = true; } catch (e) {
        this.d.log(`[${id}] #${n} parking: removing the labels failed: ${errorLine((e as Error).message)}`);
      }
    }
    if (!removed) {
      // The trigger label would read as "added again" and start the story over: take the mark back; the next check tries again.
      if (run) this.d.scheduler.clearParked(run.runId);
      this.act(`#${n} /park by @${by} not done: the labels could not be removed; it is tried again at the next check`);
      return "refused";
    }
    await this.store.comment(n, parkedComment(this.cfg.label, run?.runId)).catch((e: Error) => {
      this.d.log(`[${id}] ! #${n} parked, but the comment could not be posted: ${errorLine(e.message)}`);
    });
    this.act(`#${n} parked by @${by}${run ? ` → run ${run.runId} is parked` : ""} · labels removed`);
    return "parked";
  }

  /** First /approve or /reject after the run's approval request, from someone with write access. */
  private async findDecision(runId: string, comments: Comment[]) {
    const after = commentsAfter(comments, (c) => c.body.includes(`run=${runId} approval`));
    for (const c of after) {
      const m = APPROVE_RE.exec(c.body);
      if (!m) continue;
      // An app has no user: its own comment (gh says so) counts as written with write access.
      if (!(await this.mayDecide(c))) {
        this.act(`ignored /${m[1]} from @${c.author.login} (no write access)`);
        continue;
      }
      return { approved: m[1]!.toLowerCase() === "approve", by: c.author.login, note: m[2]?.trim() || undefined };
    }
    return undefined;
  }

  /** Every run of this watcher for a pull request, started or still queued (each run once; see reviewsToday). */
  private runHistory(prefix: string): ReviewHistoryEntry[] {
    const sch = this.d.scheduler;
    const stored = sch.briefs().flatMap((b) => (b.source?.startsWith(prefix) ? [{ runId: b.runId, source: b.source, startedAt: b.startedAt, status: b.status as string }] : []));
    const queued = sch.queue().pending.flatMap((p) => (p.source?.startsWith(prefix) ? [{ runId: p.runId, source: p.source, startedAt: p.enqueuedAt, status: "queued" }] : []));
    return [...stored, ...queued];
  }

  /**
   * Starts of a resume at a posting step, per run id and posting count, kept on disk. A resume that never starts leaves
   * no record, so it is counted here. A start is saved before it is queued: if the process stops in between, that start
   * stays used (the safe side: the limit is never exceeded).
   */
  private postResumes?: PostResumeStarts;
  private postResumeStore(): PostResumeStarts {
    if (!this.postResumes) {
      this.postResumes = new PostResumeStarts(postResumesFile(this.cfg.id));
      this.postResumes.load();
      const problem = this.postResumes.problem;
      if (problem && !this.status.lastActions.some((a) => a.endsWith(problem))) this.act(problem);
    }
    return this.postResumes;
  }

  /**
   * For the newest failed run of this head: `resume` when it goes on at its posting step now, and `hold` when it reached
   * that step at all. A held head gets no fresh run: a fresh run would stop at ALREADY_REVIEWED and record success
   * while the fixed comments stay open.
   */
  private postRecoveryFor(history: ReviewHistoryEntry[], pr: { number: number; headRefOid: string }): { resume?: RunSummary; posts?: number; starts?: number; hold: boolean; exhausted?: string } {
    try {
      const sch = this.d.scheduler;
      const id = failedRunsForHead(history, this.cfg.id, pr.number, pr.headRefOid)[0];
      if (!id) return { hold: false };
      const run = sch.get(id);
      if (!run || run.archivedAt || flowRetired(run) || run.vars?.github_repo !== this.repo) return { hold: false };
      if (sch.isActive(id) || sch.isQueued(id) || postAttempts(run) === 0) return { hold: false };
      const counts = this.postResumeStore();
      if (counts.memoryOnly) return { hold: true }; // the count cannot be trusted across a restart: no resume (no fresh run either)
      const posts = postAttempts(run);
      const starts = counts.starts(id, posts);
      const what = postRecovery(run, starts);
      if (what === "resume") return { resume: run, posts, starts, hold: true };
      if (what === "exhausted") return { hold: true, exhausted: id };
      return { hold: true };
    } catch (e) {
      this.d.log(`[${this.cfg.id}] ! could not look at a failed review run of PR #${pr.number}: ${errorLine((e as Error).message)}`);
      return { hold: true }; // unknown state: no fresh run
    }
  }

  /** One review run per open pull request a person opened, once per head commit (see pr-review-watch.ts). */
  // (The list is read in pages of 100, at most REVIEW_PAGES of them, every check: a check costs that many calls at most.
  // A longer list is read in windows: the next check starts where this one stopped, and after the end at page 1.)
  private reviewPage = 1;
  // the last pull request number a check looked up alone; the next check goes on after it. Kept in memory: 0 after a restart.
  private lookupAfter = 0;
  private resumedBudgetStops = new Set<string>();

  /** The reviews of this watcher that a global or owner daily budget stopped, oldest first, for pull requests in `listed`. */
  private stoppedReviews(listed: ReadonlySet<number>): StoppedReview[] {
    const sch = this.d.scheduler;
    const prefix = `watcher ${this.cfg.id} pr #`;
    const out: StoppedReview[] = [];
    for (const b of sch.briefs().reverse()) {
      if (b.status !== "stopped" || b.archived || !b.source?.startsWith(prefix) || !b.pr || !listed.has(Number(b.pr))) continue;
      try {
        if (sch.isActive(b.runId) || sch.isQueued(b.runId)) continue;
        const run = sch.get(b.runId);
        if (!run) continue;
        const found = budgetStoppedReview(run, this.cfg.id, this.repo);
        if (found && run.source) out.push({ runId: run.runId, finishedAt: run.finishedAt, owner: run.owner, source: run.source, ...found });
      } catch (e) {
        this.d.log(`[${this.cfg.id}] ! could not read stopped review run ${b.runId}: ${errorLine((e as Error).message)}`);
      }
    }
    return out;
  }

  /**
   * Looks up, a few at a time, the counted pull requests that an incomplete list does not settle: an open one gets its head,
   * a closed or merged one is marked closed. A failed look settles nothing, so its count stays (#2051).
   */
  private async lookUpPulls(open: OpenHeads, sources: (string | undefined)[]): Promise<void> {
    const look = this.store.changeForFix;
    if (!look) return;
    const picked = pullsToLookUp(sources, this.cfg.id, open, this.lookupAfter);
    this.lookupAfter = picked.at(-1) ?? 0; // moves on whether the lookups succeed or fail (#2052)
    await Promise.all(picked.map(async (pr) => {
      try {
        const v = await look.call(this.store, pr, 30_000);
        if (v.state === "OPEN") open.heads.set(pr, v.headRefOid);
        else if (v.state === "CLOSED" || v.state === "MERGED") open.closed.add(pr);
      } catch (e) {
        this.d.log(`[${this.cfg.id}] ! could not look up pull request #${pr}: ${errorLine((e as Error).message)}`);
      }
    }));
  }

  private async tickPrReviews(token: number) {
    if (!this.store.openChangesForReview) throw new Error("this repository cannot list pull requests for review");
    const first = this.reviewPage;
    const listed = await this.store.openChangesForReview(REVIEW_PAGES, 60_000, first);
    // a check that was given up (its timeout) must not start anything with a late answer
    if (token !== this.tickToken || this.retired) throw new Error("this check was given up");
    this.reviewPage = nextReviewPage(first, REVIEW_PAGES, listed.more);
    if (listed.more) {
      const msg = `more than ${REVIEW_PAGES * 100} open pull requests: each check reads the next ${REVIEW_PAGES * 100}, then starts again with the oldest`;
      if (!this.status.lastActions.some((a) => a.endsWith(msg))) this.act(msg);
    }
    const prs = listed.entries.flatMap((raw) => reviewCandidate(raw, this.repo) ?? []).sort((a, b) => a.number - b.number);
    let resumed = 0;
    const toResume = reviewsToResume({
      stopped: this.stoppedReviews(new Set(prs.map((p) => p.number))), listed: prs, done: this.resumedBudgetStops,
      room: this.cfg.max_per_tick, repo: this.repo, isLocked: (k) => this.d.scheduler.isLocked(k),
      budgetsLeft: (owner) => this.budgetLeft() && this.budgetLeftFor(owner) && this.projectLeftNow(),
    });
    for (const s of toResume) {
      try {
        this.queue({ kind: "resume", runId: s.runId }, { lockKey: `${this.repo}#${s.pr}`, source: s.source });
        this.resumedBudgetStops.add(resumeKey(s.runId, s.finishedAt));
        resumed++;
        this.act(`PR #${s.pr} review run ${s.runId} was stopped by a daily budget → resuming it`);
      } catch (e) {
        this.d.log(`[${this.cfg.id}] ! could not resume review run ${s.runId}: ${errorLine((e as Error).message)}`);
      }
    }
    const history = this.runHistory(`watcher ${this.cfg.id} pr #`);
    const today = reviewsToday(history, this.cfg.id);
    // a count goes only when its run is confirmed no longer a recovery target (see postResumeCountFate); a count whose pull request may come back is parked, an unknown run keeps it
    const sch = this.d.scheduler;
    if (this.postResumes?.memoryOnly) this.postResumes = undefined; // read again: the file may be repaired or removed (#2051)
    const counts = this.postResumeStore();
    const open: OpenHeads = {
      heads: new Map(prs.map((p) => [p.number, p.headRefOid])),
      closed: new Set(),
      complete: reviewListComplete(first, listed.more) && prs.length === listed.entries.length,
    };
    const briefOf = new Map(sch.briefs().map((b) => [b.runId, b]));
    await this.lookUpPulls(open, counts.runIds().filter((id) => !sch.isActive(id) && !sch.isQueued(id)).map((id) => briefOf.get(id)?.source));
    if (token !== this.tickToken || this.retired) throw new Error("this check was given up");
    counts.retain((id) => {
      const b = briefOf.get(id);
      const run: CountedRun = { busy: sch.isActive(id) || sch.isQueued(id), ...(b ? { brief: b } : { place: runPlace(this.d.runsDir, id) }) };
      return postResumeCountFate(run, { watcherId: this.cfg.id, repo: this.repo, open });
    });
    let started = 0; // all runs and resumes queued by this check (max_per_tick)
    let fresh = 0; // new reviews only (max_reviews_per_day); a resume is not a new review
    let freshStopped = false;
    for (const pr of prs) {
      if (resumed + started >= this.cfg.max_per_tick) break;
      const recovery = this.postRecoveryFor(history, pr);
      const resume = recovery.resume;
      if (recovery.exhausted) {
        const msg = `PR #${pr.number} head ${pr.headRefOid.slice(0, 12)} → review run ${recovery.exhausted} could not be resumed at ${POST_STEP} after ${MAX_POST_RESUME_STARTS} starts; it is left to a person`;
        if (!this.status.lastActions.some((a) => a.endsWith(msg))) this.act(msg);
      }
      const verdict = shouldReview(pr, { excludeLabels: this.cfg.exclude_labels, headNeedsRun: !!resume || (!recovery.hold && headNeedsRun(history, this.cfg.id, pr.number, pr.headRefOid)) });
      if (!verdict.review) continue;
      if (freshStopped && !resume) continue;
      const lockKey = `${this.repo}#${pr.number}`;
      if (this.d.scheduler.isLocked(lockKey)) continue;
      const why = reviewLimitReason({
        cap: resume ? undefined : this.cfg.max_reviews_per_day, today: today + fresh,
        repoLeft: this.projectLeftNow(), ownerLeft: this.ownerBudgetLeft(), budgetLeft: this.budgetLeft(),
      });
      if (why) {
        const msg = `no new reviews: ${why}`;
        if (!this.status.lastActions.some((a) => a.endsWith(msg))) this.act(msg);
        freshStopped = true; // a later pull request may still need a resume, which the cap does not stop
        continue;
      }
      const { flow } = loadFlow(this.flowName(), this.d.repo);
      if (refusalFor(this.refusals(), this.repo, flow.name)) continue; // it would be refused again (#922)
      if (resume) {
        const counts = this.postResumeStore();
        const posts = recovery.posts ?? postAttempts(resume);
        const starts = recovery.starts ?? 0;
        // the start is saved before it is queued; when it cannot be saved nothing is queued
        if (!counts.record(resume.runId, posts, new Date())) {
          const msg = `PR #${pr.number}: review run ${resume.runId} was not resumed: ${counts.problem ?? "its count of starts cannot be saved"}`;
          if (!this.status.lastActions.some((a) => a.endsWith(msg))) this.act(msg);
          continue;
        }
        try {
          this.queue({ kind: "resume", runId: resume.runId, from: POST_STEP }, { lockKey, source: reviewSource(this.cfg.id, pr.number, pr.headRefOid) });
        } catch (e) {
          // the queue may have kept the job before it failed to save it: then the start is used
          if (!sch.isQueued(resume.runId) && !sch.isActive(resume.runId)) counts.undo(resume.runId, posts);
          const msg = `PR #${pr.number}: review run ${resume.runId} could not be resumed at ${POST_STEP}: ${errorLine((e as Error).message)}`;
          if (!this.status.lastActions.some((a) => a.endsWith(msg))) this.act(msg);
          continue;
        }
        this.act(`PR #${pr.number} head ${pr.headRefOid.slice(0, 12)} → review run ${resume.runId} goes on at ${POST_STEP} (its posting step failed; start ${starts + 1} of ${MAX_POST_RESUME_STARTS})`);
        started++;
        continue;
      }
      const runId = this.queue({
        kind: "run", flow, task: "", repo: this.d.repo,
        vars: { ...this.cfg.vars, github_repo: this.repo, pr: String(pr.number), pr_head: pr.headRefOid },
      }, { lockKey, source: reviewSource(this.cfg.id, pr.number, pr.headRefOid) });
      this.act(`PR #${pr.number}${pr.fork ? " (from a fork)" : ""} head ${pr.headRefOid.slice(0, 12)} → review run ${runId}`);
      started++;
      fresh++;
    }
    // the sweep reads on past the window only when the window began at page 1: later windows are read by the review check itself
    await this.tickFixCommands(token, prs, reviewListComplete(first, listed.more), first === 1 ? REVIEW_PAGES : 0);
    await this.tickReviewFeedback(token, open, history);
  }

  /** What the feedback sweep has read per pull request (lost at a restart; the fold is idempotent). */
  private feedbackMarks = new Map<number, FeedbackMark>();
  /** The batches of the big pull requests being read, when each receipt's kinds were last tried, and where the receipt scan goes on (all memory only). */
  private feedbackProgress = new Map<number, FeedbackProgress>();
  private postedKindsTried = new Map<string, number>();
  private postedKindsScan = { at: 0 };

  /** Counts what people did with the Foundry's review comments, apart from review runs (see pr-feedback-watch.ts). A problem here never stops the reviews. */
  private async tickReviewFeedback(token: number, open: OpenHeads, history: ReviewHistoryEntry[]) {
    const { reviewThreads, reviewThreadPage, stepLogin, changeForFix, ownReviewIds } = this.store;
    if (!reviewThreads || !stepLogin) return;
    try {
      const store = this.store;
      const runDirs = new Map(this.d.scheduler.briefs().map((b) => [b.runId, b.runDir]));
      await checkReviewFeedback({
        watcherId: this.cfg.id,
        clock: () => Date.now(),
        history,
        hasReceipt: (runId) => {
          const dir = runDirs.get(runId);
          return dir !== undefined && existsSync(join(dir, "posted.json"));
        },
        open,
        marks: this.feedbackMarks,
        progress: this.feedbackProgress,
        busy: (pr) => this.d.scheduler.isLocked(`${this.repo}#${pr}`),
        stopped: () => token !== this.tickToken || this.retired,
        store: {
          reviewThreads: (pr, t) => reviewThreads.call(store, pr, t),
          stepLogin: (t) => stepLogin.call(store, t),
          changeReviews: (pr, t) => store.changeReviews(pr, t),
          permission: (who, t) => store.permission(who, t),
          ...(ownReviewIds ? { ownReviewIds: (pr: number, t?: number) => ownReviewIds.call(store, pr, t) } : {}),
          ...(reviewThreadPage ? { reviewThreadPage: (pr: number, after: string | undefined, t: number) => reviewThreadPage.call(store, pr, after, t) } : {}),
          ...(changeForFix ? { changeForFix: (pr: number, t?: number) => changeForFix.call(store, pr, t) } : {}),
        },
        fold: (pr, outcomes, at) => foldObservedOutcomes(this.repo, pr, outcomes, at, (m) => this.d.log(m)),
        log: (m) => this.d.log(`[${this.cfg.id}] ${m}`),
      });
      // a receipt whose kinds could not be read when it was written: read again here, not only when the posting step runs again (#2016)
      await recoverPostedKinds({
        watcherId: this.cfg.id,
        clock: () => Date.now(),
        history,
        runDir: (runId) => runDirs.get(runId),
        busy: (pr) => this.d.scheduler.isLocked(`${this.repo}#${pr}`),
        stopped: () => token !== this.tickToken || this.retired,
        store: {
          reviewThreads: (pr, t) => reviewThreads.call(store, pr, t),
          stepLogin: (t) => stepLogin.call(store, t),
          changeReviews: (pr, t) => store.changeReviews(pr, t),
          ...(ownReviewIds ? { ownReviewIds: (pr: number, t?: number) => ownReviewIds.call(store, pr, t) } : {}),
        },
        tried: this.postedKindsTried,
        scan: this.postedKindsScan,
        fold: (runId) => {
          const dir = runDirs.get(runId);
          if (!dir) return "skipped";
          return foldAcceptanceRun({ flow: "pr-review", githubRepo: this.repo, runDir: dir, startedAt: this.d.scheduler.get(runId)?.startedAt }, (m) => this.d.log(m));
        },
        log: (m) => this.d.log(`[${this.cfg.id}] ${m}`),
      });
    } catch (e) {
      this.d.log(`[${this.cfg.id}] ! review feedback could not be read: ${errorLine((e as Error).message)}`);
    }
  }

  /** Replies `/fix` to the Foundry's line comments (see pr-fix-watch.ts). A problem here never stops the reviews. */
  private fixIgnored = new Set<number>();
  private fixReported = new Set<string>();
  private fixBacklogFile?: FixBacklogFile;
  private fixBacklog?: FixBacklog;
  private async tickFixCommands(token: number, prs: Parameters<typeof checkFixCommands>[0]["openPrs"], complete: boolean, listPages: number) {
    const { recentReviewComments, reviewComment, changeReviewById, replyToReviewComment, stepLogin, changeReviewComments, changeForFix, openChangesForReview } = this.store;
    if (!recentReviewComments || !reviewComment || !changeReviewById || !replyToReviewComment || !stepLogin || !changeReviewComments || !changeForFix || !openChangesForReview) return;
    const store = this.store;
    const once = (msg: string) => {
      if (!this.status.lastActions.some((a) => a.endsWith(msg))) this.act(msg);
    };
    if (!this.fixBacklogFile || !this.fixBacklog) {
      this.fixBacklogFile = new FixBacklogFile(prFixBacklogFile(this.cfg.id));
      this.fixBacklog = this.fixBacklogFile.load();
      if (this.fixBacklogFile.problem) once(this.fixBacklogFile.problem);
    }
    const file = this.fixBacklogFile;
    const backlog = this.fixBacklog;
    try {
      await checkFixCommands({
        repo: this.repo, maxPerTick: this.cfg.max_per_tick, now: Date.now(), openPrs: prs, openPrsComplete: complete, openPrsPages: listPages, backlog,
        saveBacklog: () => {
          file.save(backlog);
          if (file.problem) once(file.problem);
        },
        // every watcher of the repository: the source names the comment, and comment ids are unique on GitHub
        history: () => this.runHistory("watcher "),
        store: {
          recentReviewComments: (o, t) => recentReviewComments.call(store, o, t),
          reviewComment: (id, t) => reviewComment.call(store, id, t),
          changeReviewById: (pr, id, t) => changeReviewById.call(store, pr, id, t),
          replyToReviewComment: (pr, id, body, t) => replyToReviewComment.call(store, pr, id, body, t),
          stepLogin: (t) => stepLogin.call(store, t),
          changeReviewComments: (pr, pages, t, from) => changeReviewComments.call(store, pr, pages, t, from),
          changeForFix: (pr, t) => changeForFix.call(store, pr, t),
          openChangesForReview: (pages, t, from) => openChangesForReview.call(store, pages, t, from),
        },
        writer: (login, t) => this.access.writer(login, t),
        limitReason: () => reviewLimitReason({ today: 0, repoLeft: this.projectLeftNow(), ownerLeft: this.ownerBudgetLeft(), budgetLeft: this.budgetLeft() }),
        isLocked: (key) => this.d.scheduler.isLocked(key),
        queueFix: (pr, root, command) => {
          const { flow } = loadFlow("pr-fix", this.d.repo);
          if (refusalFor(this.refusals(), this.repo, flow.name)) return undefined; // it would be refused again (#922)
          return this.queue({
            kind: "run", flow, task: "", repo: this.d.repo,
            vars: { github_repo: this.repo, pr: String(pr.number), comment: String(root.id), command: String(command.id) },
          }, { lockKey: `${this.repo}#${pr.number}`, source: fixSource(this.cfg.id, pr.number, command.id) });
        },
        act: (m) => this.act(m), actOnce: once,
        ignored: this.fixIgnored, reported: this.fixReported,
        runLink: (id) => appLink(this.d.publicUrl?.(), `#/runs/${id}`),
        alive: () => token === this.tickToken && !this.retired,
      });
    } catch (e) {
      once(`/fix commands could not be looked for: ${String(e instanceof Error ? e.message : e).split("\n")[0]!.slice(0, 200)}`);
    }
  }

  /** What the posts of this watcher's Jira runs already delivered (read at the first check; see jira-watch.ts). */
  private jiraSeen = new Map<string, string>();
  private jiraRetry = new Map<string, { n: number; until: number }>();
  private trackerPosts?: JiraPostLog;
  /** Tickets whose read failed (a wait that lasts across checks) and the place where discovery goes on; both are lost at a restart. */
  private jiraReadRetry = new Map<number, { n: number; until: number }>();
  private jiraDiscovery: JiraDiscovery = {};
  /** Where the reply phase goes on at the next check (lost at a restart). */
  private jiraReplyCursor = { value: 0 };
  /** Where the approval phase goes on at the next check (lost at a restart). */
  private jiraApprovalCursor = { value: 0 };
  private jiraNoteCursor: { after?: string } = {};
  private jiraNoteLock = noteLock();

  /**
   * One check of a Jira or Linear watcher (#1745, #1747): the posts that are due, then new `jira-story` runs for the items with the
   * label or assignee. One watcher has one source, so its state (seen, retry, cursors) is the state of its tracker.
   */
  private async tickTracker(t: Tracker, token: number, checkStartedAt: number) {
    const source = suppliedWorkSource(t.name);
    if (!source) throw new Error(`no plugin supplies the work source "${t.name}": load the ${t.label} plugin (see the user guide, "${t.label} watcher")`);
    // A blocked log (an unreadable file) changed nothing: it is read again at each check, so a repaired or removed file recovers
    // without a restart. The log of a healthy file is kept.
    const posts = (this.trackerPosts = this.trackerPosts && !this.trackerPosts.blocked ? this.trackerPosts : openTrackerPostLog(t, this.cfg.id));
    const sch = this.d.scheduler;
    const person = t.name === "linear" ? this.d.linearPerson : this.d.jiraPerson;
    const transitions = t.name === "linear" ? this.cfg.linear_transitions : this.cfg.jira_transitions;
    const issueVar = `${t.name}_issue`;
    const lockKey = (id: number) => trackerLockKey(t, this.repo, id);
    const runSource = (id: number) => trackerRunSource(t, this.cfg.id, id);
    const once = (msg: string) => {
      if (!this.status.lastActions.some((a) => a.endsWith(msg))) this.act(msg);
    };
    await checkJira({
      tracker: t,
      source, watcherId: this.cfg.id, repo: this.repo, trigger: trackerTrigger(t, this.cfg), excludeLabels: this.cfg.exclude_labels, maxPerTick: this.cfg.max_per_tick,
      ...(transitions ? { transitions } : {}),
      runs: () => trackerRuns(t, sch),
      getRun: (id) => sch.get(id),
      isLocked: (key) => sch.isLocked(key),
      holdReason: () => {
        const { flow } = loadFlow(this.flowName(), this.d.repo);
        return reviewLimitReason({ today: 0, repoLeft: this.projectLeftNow(), ownerLeft: this.ownerBudgetLeft(), budgetLeft: this.budgetLeft() })
          ?? (refusalFor(this.refusals(), this.repo, flow.name) ? "a run of this flow would be refused (see Your turn)" : undefined);
      },
      start: ({ ticketId, ticket, task }) => {
        const { flow } = loadFlow(this.flowName(), this.d.repo);
        return this.queue({
          kind: "run", flow, repo: this.d.repo, task,
          vars: { ...this.cfg.vars, github_repo: this.repo, [issueVar]: String(ticketId), ticket },
        }, { lockKey: lockKey(ticketId), source: runSource(ticketId) });
      },
      posts, seen: this.jiraSeen, retry: this.jiraRetry,
      readRetry: this.jiraReadRetry, discovery: this.jiraDiscovery, deadline: checkStartedAt + this.checkTimeoutMs,
      act: (m) => this.act(m), actOnce: once,
      runLink: (id) => appLink(this.d.publicUrl?.(), `#/runs/${id}`),
      alive: () => token === this.tickToken && !this.retired,
      now: () => Date.now(),
      ...(person ? {
        replies: {
          person,
          cursor: this.jiraReplyCursor,
          // the same rule as the run page: a person answers the runs they started (scheduler.ownerOf, permissions.ts "own")
          // Jira: the owner only (#1948). Linear: the owner, and the right checks of the run page's answer (#1747 review): a revoked or
          // unpermitted owner cannot answer. Without the check a Linear answer is refused.
          mayAnswer: async (runId, userId) => {
            if (sch.ownerOf(runId) !== userId) return false;
            if (t.name !== "linear") return true;
            if (!this.d.linearMayAnswer) return false;
            const repo = sch.repoOf(runId);
            return this.d.linearMayAnswer(userId, {
              owner: userId, workspace: sch.workspaceOf(runId), ...(repo !== undefined ? { repo } : {}), config: this.d.config?.() ?? loadConfig(),
            });
          },
          answer: ({ runId, ticketId, text, by, comments, waitKey }) => {
            if (this.retired) throw new Error("this watcher was stopped");
            try {
              sch.answer(runId, text, by, { lockKey: lockKey(ticketId), source: runSource(ticketId) }, comments, waitKey);
            } catch (e) {
              if (e instanceof AnswerRefused) return e.kind === "size" ? "too long" : { refused: e.message };
              throw e;
            }
            return "saved";
          },
          replay: ({ runId, ticketId, waitKey, ref }) => {
            if (this.retired) throw new Error("this watcher was stopped");
            return sch.resumeAnswered(runId, waitKey, ref, { lockKey: lockKey(ticketId), source: runSource(ticketId) });
          },
          liveLog: async (runId, line) => {
            const run = sch.get(runId);
            if (!run) throw new Error(`run ${runId} cannot be read`);
            await appendLiveLogCheckedAsync(run.runDir, line);
          },
          logTail: async (runId) => {
            const run = sch.get(runId);
            if (!run) throw new Error(`run ${runId} cannot be read`);
            return liveLogTailAsync(run.runDir);
          },
          searchLogLine: async (runId, from, line, maxBytes) => {
            const run = sch.get(runId);
            if (!run) throw new Error(`run ${runId} cannot be read`);
            return liveLogSearchLineAsync(run.runDir, from, line, maxBytes);
          },
          noteCursor: this.jiraNoteCursor,
          noteLock: this.jiraNoteLock,
        },
        approvals: {
          target: (runId) => {
            const owner = sch.ownerOf(runId);
            if (owner === undefined) throw new Error("the run's owner is not known");
            const repo = sch.repoOf(runId);
            return { owner, workspace: sch.workspaceOf(runId), ...(repo !== undefined ? { repo } : {}), config: this.d.config?.() ?? loadConfig() };
          },
          decide: ({ runId, ticketId, decision }) => {
            if (this.retired) throw new Error("this watcher was stopped");
            if (sch.isActive(runId) || sch.isQueued(runId)) return "the run is already queued or running";
            this.queue({ kind: "resume", runId, decision }, { lockKey: lockKey(ticketId), source: runSource(ticketId) });
            return "queued";
          },
          cursor: this.jiraApprovalCursor,
        },
      } : {}),
    });
  }

  /** What this process knows about the status labels of this watcher's runs (see work-source-watch.ts). */
  private workLabels = new Map<string, string>();
  private workPosts?: JiraPostLog;
  private workCursor = { value: 0 };
  private workListAt: WorkListPosition = { offset: 0, first: new Set() };
  private workFailures = new Map<string, WorkFailure>();

  /** One check of a work-source watcher (#1967): the labels, questions and answers of its runs, then new `jira-story` runs for the items with the build label. */
  private async tickWorkSource(token: number) {
    const name = this.cfg.work_source ?? "";
    const source = suppliedWorkSource(name);
    if (!source) throw new Error(`no plugin supplies the work source "${name}": load the plugin that supplies it (see the user guide, "Plugin work source watcher")`);
    const posts = (this.workPosts ??= openWorkPostLog(workPostsFile(this.cfg.id)));
    const sch = this.d.scheduler;
    const once = (msg: string) => {
      if (!this.status.lastActions.some((a) => a.endsWith(msg))) this.act(msg);
    };
    await checkWorkSource({
      source, watcherId: this.cfg.id, repo: this.repo, label: this.cfg.label, labels: this.L, excludeLabels: this.cfg.exclude_labels,
      removeOnDone: this.cfg.remove_on_done, maxPerTick: this.cfg.max_per_tick,
      runs: () => workRuns(sch),
      getRun: (id) => sch.get(id),
      job: (id) => (sch.isActive(id) ? "active" : sch.isQueued(id) ? "queued" : undefined),
      isLocked: (key) => sch.isLocked(key),
      holdReason: () => {
        const { flow } = loadFlow(this.flowName(), this.d.repo);
        return reviewLimitReason({ today: 0, repoLeft: this.projectLeftNow(), ownerLeft: this.ownerBudgetLeft(), budgetLeft: this.budgetLeft() })
          ?? (refusalFor(this.refusals(), this.repo, flow.name) ? "a run of this flow would be refused (see Your turn)" : undefined);
      },
      start: ({ itemId, task }) => {
        const { flow } = loadFlow(this.flowName(), this.d.repo);
        return this.queue({
          kind: "run", flow, repo: this.d.repo, task,
          vars: { ...this.cfg.vars, github_repo: this.repo, work_source: name, work_item: String(itemId) },
        }, { lockKey: workLockKey(this.repo, name, itemId), source: workRunSource(this.cfg.id, name, itemId) });
      },
      answer: ({ runId, itemId, text, by, comments }) => {
        if (this.retired) throw new Error("this watcher was stopped");
        try {
          sch.answer(runId, text, by, { lockKey: workLockKey(this.repo, name, itemId), source: workRunSource(this.cfg.id, name, itemId) }, comments);
        } catch (e) {
          if (e instanceof AnswerRefused && e.kind === "size") return "too long";
          throw e;
        }
        return "saved";
      },
      replay: (runId) => {
        const run = sch.get(runId);
        const itemId = Number.parseInt(run?.vars?.work_item ?? "", 10);
        if (!run || !Number.isSafeInteger(itemId)) throw new Error(`run ${runId} has no work item`);
        this.queue({ kind: "resume", runId }, { lockKey: workLockKey(this.repo, name, itemId), source: workRunSource(this.cfg.id, name, itemId) });
      },
      posts, labelSet: this.workLabels, cursor: this.workCursor, listAt: this.workListAt, failures: this.workFailures,
      act: (m) => this.act(m), actOnce: once,
      runLink: (id) => appLink(this.d.publicUrl?.(), `#/runs/${id}`),
      alive: () => token === this.tickToken && !this.retired,
    });
  }

  private async tickPrs() {
    const prs = await this.store.openChanges(50);
    const runs = this.latestRuns("pr");
    let started = 0;
    for (const pr of prs) {
      if (!pr.headRefName.startsWith("factory/") || started >= this.cfg.max_per_tick) continue;
      if (this.d.scheduler.isLocked(`${this.repo}#${pr.number}`)) continue;
      const view = await this.store.changeActivity(pr.number);
      const lineComments = await this.store.reviewComments(pr.number);
      const t = (s: string | undefined) => (s ? new Date(s).getTime() : 0);
      const human = [
        ...view.comments.filter((c) => !isBot(c)).map((c) => t(c.createdAt)),
        ...view.reviews.filter((r) => r.body || r.state === "CHANGES_REQUESTED").filter((r) => !isBot(r)).map((r) => t(r.submittedAt)),
        ...lineComments.filter((c) => !isBot(c)).map((c) => t(c.created_at)),
      ];
      const lastHuman = Math.max(0, ...human);
      const lastOurs = Math.max(
        0,
        ...view.comments.filter(isBot).map((c) => t(c.createdAt)),
        ...view.commits.map((c) => t(c.committedDate)),
        t(runs.get(String(pr.number))?.startedAt),
      );
      if (lastHuman > lastOurs) {
        const { flow } = loadFlow(this.flowName(), this.d.repo);
        if (refusalFor(this.refusals(), this.repo, flow.name)) continue; // it would be refused again (#922)
        const runId = this.submit(pr.number, "pr", {
          kind: "run", flow, task: "", repo: this.d.repo,
          vars: { ...this.cfg.vars, github_repo: this.repo, pr: String(pr.number) },
        });
        this.act(`PR #${pr.number} has new review feedback → run ${runId}`);
        started++;
      }
    }
  }
}
