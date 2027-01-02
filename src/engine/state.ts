import { storedFlowDef, unpinRoleTargets, type RolePin, hasOutsideGate, type GatedFlow } from "../agents/role-target.js";
import type { DependencyFolder } from "../containers/deps-volume.js";
import type { RunRefusal } from "../governance/refusals.js";
import { randomBytes } from "node:crypto";
import { isHeldRunDir, writeHeldRun } from "./held-run.js";
import { appendFileSync, chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync,mkdirSync, openSync, readSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { appendFile, lstat, open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { DEFAULT_WORKSPACE, validWorkspaceId } from "../workspaces/list.js";
import type { RunPlanCheck, RunSkillCarry } from "./plan-carry.js";
import type { CheckMark, PersonCheck } from "./plan-checks.js";
import type { Flow, Step } from "../flow/schema.js";
import type { Leftovers, TestRuns } from "../steps/slot-waits.js";
import type { RunAutonomy } from "../governance/autonomy.js";
import type { StepReliability } from "../evidence/schema.js";
import type { ModelPick } from "../evidence/identity.js";
import type { PromotionRecord } from "../promotion/gate.js";
import type { AppliedChoice } from "../skills/choices.js";
import type { CanonicalSelectionRecord } from "../skills/run-canonical.js";
import type { LibraryUse } from "../skills/library-versions.js";
import type { RunSkillLockSummary } from "../skills/run-lock.js";
import type { RunSkillPlan } from "../skills/run-plan.js";
import type { SessionToolGrant } from "../skills/tool-policy.js";
import type { PlanPoint } from "./plan-points.js";
import type { DecidedRound } from "./questions.js";
import type { ResumesBy, RunHealing } from "../monitor/healing.js";
import type { OutputLabel } from "./untrusted.js";

export type RunStatus = "running" | "succeeded" | "failed" | "cancelled" | "stopped" | "waiting";

export interface StepRecord {
  id: string;
  type: Step["type"];
  visit: number;
  ok: boolean;
  output: string;
  error?: string;
  exitCode?: number | null;
  sessionId?: string;
  /** The Codex folder of this session: "run" or "personal:<12 hex>", never a path. Codex steps only. */
  codexHome?: string;
  costUsd?: number;
  /** What a top-level risky_check step proved (#1128). Absent on older runs and other steps. */
  reliability?: StepReliability;
  /** Agent step target, e.g. "codex:openai:gpt-5". */
  agent?: string;
  /** The effort the agent step ran with, when one was set (by the flow or by the analyst). Absent on older runs. */
  effort?: string;
  /** The model id the agent reported (#2109). Absent: none reported, a shell step, or an older run. */
  reportedModel?: string;
  /** Why the model of the last try was picked (#2109). Absent on older runs and steps that are not agent steps. */
  modelPick?: ModelPick;
  /** `outputMissing`: the agent reported input usage but no output count, so `output` is a stand-in 0 and not a measurement. */
  tokens?: { input: number; output: number; cached?: number; outputMissing?: true };
  /** The cost (USD) of earlier tries of this step (paid retries and fallbacks); it is already in the run's total. Absent when there were none. */
  earlierCostUsd?: number;
  /** The same earlier cost by the account of the try that spent it (#1379): "" is the owner's setup. Sums to earlierCostUsd. Absent on older runs. */
  earlierCostByAccount?: Record<string, number>;
  /** The shared AI account (#1376) this step signed in with, by id (#1379); never a secret. Absent: the owner's setup, shell steps, older runs. */
  aiAccount?: string;
  /** Tool calls of this agent step and the time they took (whole ms), added up over all tries. Claude steps only; absent on Codex, shell and older runs. */
  tools?: { calls: number; totalMs: number; maxMs: number };
  /** The largest input of one model turn (input + cache read + cache creation tokens), the largest over all tries. Claude steps only; absent on Codex, shell and older runs. */
  contextTokens?: number;
  /** Where the time of the final, successful Claude try went (#1681): model responses, time without and with an open tool call (whole ms, test-slot waits taken off) and tool calls. Absent when the figures are not complete, after an earlier try, on a step picked up after a restart, and on failed, Codex, shell and older records. */
  agentTime?: { turns: number; modelMs: number; toolMs: number; calls: number };
  /** Time (ms) the step waited for a test slot, over all its tries; the time limit does not count it. Absent on older runs and on steps that did not wait. */
  slotWaitMs?: number;
  /** Time (ms) the step waited in tools/area-lock for a lock another run held, over all its tries; its time limit still counts it. Absent on older runs and steps that did not wait. */
  lockWaitMs?: number;
  /** Time (ms) the step waited for its tests on GitHub (the github_tests helper step), over all its tries; not the step's own work. Absent on older runs and steps that did not ask GitHub. */
  githubWaitMs?: number;
  /** Time (ms) an AI step lost to the network: tries that failed because the service could not be reached, and the waits before the next try. Absent on older runs, shell steps and steps without an outage. */
  netLostMs?: number;
  /** Time (ms) test runs of the step were paused while the machine was overloaded (shell steps); the time limit does not count it. Absent on older runs, agent steps and steps that were not paused. */
  pausedMs?: number;
  /** What the test runs of the step left running (see tools/test-slot). Absent on older runs and on steps whose tests were not checked. */
  leftovers?: Leftovers;
  /** The test runs recorded for this visit, over all its tries (`{}`: none). Absent on older runs and on steps that record none. */
  testRuns?: TestRuns;
  /** Test runs of this step could not be recorded: the test counts of the run are not known. */
  testRunsMissing?: true;
  /** The agent hit a usage/rate limit and no fallback model could take over. */
  limited?: boolean;
  /** The AI service could not be reached at all (the limit flag is set so the run pauses). */
  unreachable?: boolean;
  /** Extra tries inside this step: after a brief outage, and on another model after a limit. */
  retried?: { blips: number; models: number };
  /** The step gave up on the model of a routing rule and ran on the rule's `else` model (#1583). */
  switched?: { from: string; to: string; why: string; rule: number };
  /** `switched` is the switch of this step's earlier record, whose try a restart of the server stopped (#1585): one visit, one switch. */
  continuesSwitch?: true;
  /** Tool calls Claude Code refused (at most 5), e.g. "Bash: mkdir out". */
  denied?: string[];
  /** The step was refused by an access rule (no key, no sign-in, no sandbox); the run failed at once. Absent on older runs. */
  accessFailed?: boolean;
  /** The test environment of the step could not be used (Docker, skipped container tests, a hung test run): the run ended there and `on_failure` was not followed. Absent on older runs. */
  envFailed?: boolean;
  /** Foundry skills given to this agent session: `id@version` in load order, and the size of the block. `state` and `digest` say whether the session got the block (`loaded`, `reloaded`) or already held it (`reused`); `attached*` is what this step added to the prompt (0 when reused). `role` is set for a reviewer block. Absent without a current skill lock. `grant`: what a Claude coder session was given when the skill tools were checked; an estimate, absent on older runs, Codex and reviewer steps. */
  /** The connectors the step was granted (#1739): ids, `mcp` targets and tools left out. Set for a Claude step that names connectors, with skills on or off. */
  connectors?: { connectors: string[]; mcp: string[]; withheld: string[] };
  skills?: { grant?: SessionToolGrant; loaded: string[]; omitted?: string[]; bytes: number; estimatedTokens: number; role?: "reviewer"; state?: "loaded" | "reloaded" | "reused"; digest?: string; attachedBytes?: number; attachedEstimatedTokens?: number };
  /** A skill catalogue was put before this step's prompt: counts only, never the text. `hidden`: skills left out only because they are not pinned. */
  skillCatalogue?: { entries: number; omitted: number; estimatedTokens: number; hidden?: number; /** Skills with the same text, offered once: `id@version` only. */ mirrors?: { kept: string; collapsed: string[] }[]; mirrorsOmitted?: number; choices?: AppliedChoice[]; choicesOmitted?: number; choicesSource?: { pins: { commit: string; blob: string } }; canonical?: CanonicalSelectionRecord[]; /** Owner catalogue descriptions the agent saw, with their release. */ descriptions?: { skill: string; text: string; from: "skill-selections"; release: string }[]; descriptionsOmitted?: number; /** Technologies seen in the repository profile (observations only). */ technologies?: { name: string; confidence: string; version?: string }[] };
  /** What the output of this step is: source, trust class, content type, size, hash, who may read it, risk (see untrusted.ts). Absent on older runs. */
  label?: OutputLabel;
  /** The step did not run: the content hashes it waits for a person to approve. Absent on older runs. */
  held?: string[];
  startedAt: string;
  durationMs: number;
  logFile: string;
  /** Set for steps run by a sub-flow step, e.g. "build/test". */
  parent?: string;
}

/** Why a failed run failed, in one sentence written by a model (see failure-explain.ts). */
export interface FailureNote {
  kind: "code" | "environment";
  why: string;
  /** The agent that wrote it, e.g. "claude:anthropic:haiku". */
  by: string;
}

/** Everything needed to continue a run later. */
export interface RunState {
  /** Step to run when the run is resumed (null: nothing left). */
  next: string | null;
  steps: Record<string, Record<string, unknown>>;
  visits: Record<string, number>;
}

/** Why a run that is not a local test was refused at start by `promotion.enforce: on` (#740). Fixed text: no path, no id. */
export const PROMOTION_REFUSED =
  "refused: this run uses components that are not promoted (promotion.enforce is on); promote them, or start a local test with scf run --local-test";
/** The log line of a local test. */
export const LOCAL_TEST_LINE = "local test: this run never counts as a promoted delivery";

/** One stop at a step's time limit that the Foundry answers with a retry (auto_retry.timeouts). Only an event with `startedAt` (the retry began) counts. */
export interface TimeLimitEvent { at: string; step: string; attempt: number; of: number; startedAt?: string }

/** The history entry of a workspace fix a person approved in Ask Foundry (#951). Not a step of any flow. */
export const OWNER_FIX_STEP = "owner_fix";

/** The step where a story's chain tests found no free test slot: the run stops there and goes on later (#2133). */
export const TEST_SLOT_WAIT_STEP = "wait_for_test_slot";

/** The folder in a run folder with the read-only reference copies (#878): the server alone writes it. */
export const REFERENCE_DIR = "reference";

/** The reference repositories a run reads (#878): `owner/name` names, and whether a private one may feed a public target. */
export interface RunReferences {
  repos: string[];
  privateOk?: true;
}

/** What keeps a reference copy read only: the OS sandbox, or (admin runs without it) file modes checked before each agent step. */
export type ReferenceHold = "sandbox" | "file modes";

/** One reference at one preparation: its commit and folder (relative to the run folder) when it is there, else why not. */
export interface ReferenceRecord {
  repo: string;
  at: string;
  ok: boolean;
  commit?: string;
  folder?: string;
  held?: ReferenceHold;
  reason?: string;
}

/** A step of a run container that goes on through a restart of the server (#1467). The byte counts end at a line boundary of the step log. */
export interface KeptContainerStep {
  requestId: string;
  stepId: string;
  stdoutBytes: number;
  stderrBytes: number;
  /** The local provider whose place the step holds (#1584): a resumed run takes that place before any other run is admitted. Absent for a cloud step. */
  place?: string;
}

/** The state of the `else` switch of the step in flight (#1583). */
export interface ElseTry {
  step: string;
  /** The work tree at the start of the step (coding steps only). */
  before?: string;
  switched?: NonNullable<StepRecord["switched"]>;
  /** The label of the try that was running, and the labels of every try of the step so far (a fallback may follow the `else` try). */
  active?: string;
  tried?: string[];
  /** The first model ran out of time, so the `else` try says so. */
  afterTimeout?: boolean;
  /** The cost of the earlier tries, and the same cost by account. */
  earlier?: number;
  earlierByAccount?: Record<string, number>;
  /** A step record already holds these earlier costs (the one of the try the restart interrupted). */
  recorded?: boolean;
}

/** A wait for a place on a local model (#1584): the step, provider and model, and since when (ISO time). */
export interface ModelWaitState {
  step: string;
  provider: string;
  target: string;
  since: string;
}

export interface RunSummary {
  runId: string;
  /** Set on runs whose test runs are recorded from their start; without it the test counts are not known (older runs). */
  testRecording?: 1;
  /** Set on runs that record a switch to a routing rule's else model (#1585); without it a missing `switched` is not known (older runs). */
  elseRecording?: 1;
  /** Set when a restart found test run records no history names (see unrecordedTestRuns): the test counts are not known. */
  testCountsUnknown?: true;
  /** The workspace (#816). Absent: "default" (also older runs). */
  workspace?: string;
  flow: string;
  /** The flow definition the run started with, so resumes behave the same. */
  flowDef: Flow;
  /** The coder and reviewer specs the run started with (#1388); a resume uses them. Absent on older runs: none set. */
  roles?: { coder?: string; reviewer?: string };
  /**
   * Only in run.json (#1422): the agent/model fields saveRun wrote into flowDef for steps that take a role, so a version
   * without roles runs them on the same agent. The loaders remove them.
   */
  rolePins?: RolePin[];
  task: string;
  vars: Record<string, string>;
  repo: string;
  status: RunStatus;
  reason?: string;
  /** When a watcher saw the run's open issue without its trigger label while the run waited for answers or was cancelled while stopped. A resume removes it. */
  parkedAt?: string;
  /** When the run was resumed once by itself after a dependency it failed on came back (#1600). Never cleared. */
  dependencyRetriedAt?: string;
  runDir: string;
  /** In memory only: the stored runDir of a run that was read from runs-archive. */
  movedFrom?: string;
  workdir?: string;
  branch?: string;
  /** Commit the workspace started from (for diffs). */
  baseSha?: string;
  /** The empty-workspace base for the `paths` fact: HEAD after the first step that left a checkout. */
  pathsBaseSha?: string;
  /** Set on new runs; without it the `paths` fact is never worked out (older runs). */
  pathsTracked?: boolean;
  /** The empty-workspace base could not be read when the checkout appeared; `paths` stays incomplete for the rest of the run. */
  pathsBaseLost?: boolean;
  startedAt: string;
  finishedAt?: string;
  totalCostUsd: number;
  history: StepRecord[];
  state: RunState;
  /** Set while status is "waiting". */
  waiting?: { stepId: string; message: string; since: string };
  /** A model's one-sentence reason for a failed run; gone when the run is resumed. */
  failureNote?: FailureNote;
  /** How many times the run was resumed. */
  resumes?: number;
  /** Who made the resumes (#2163), counted from this version on: whole only when rule + owner equals resumes. Absent on older runs. */
  resumesBy?: ResumesBy;
  /** How many times a watcher restarted the run by itself after a failure of the environment (a cut network). At most 3 (see queue/env-restart.ts). */
  envRestarts?: number;
  /** The run ended because its workspace could not be made: nothing ran, so a watcher may replace it with a new run. Absent on older runs. */
  workspaceFailed?: true;
  /** The stops at a time limit that were answered with a retry, oldest first (watcher story runs). Absent on older runs. */
  timeLimits?: TimeLimitEvent[];
  /** How often `implement` was handed to the planner after its retries (the next count goes on from there). */
  timeoutHandovers?: number;
  /** After a time limit: the step to continue at once the areas are claimed again. Absent: none. */
  retryStep?: string;
  /**
   * Set while a waiting restart has paused the run before its next top-level step (#1588): when, and that step. It stays
   * while the run takes its code areas again (`claim_areas`, `wait_for_area`), and goes once another step is reached.
   */
  pausedForUpdate?: { at: string; step: string };
  /** The last 50 resumes (when, and the step each restarted at); the monitor reads it to find restart loops. */
  resumeLog?: { at: string; from: string; /** Who made the resume (#2169). Absent on older runs: the maker is not known. */ by?: "owner" | "rule" }[];
  /** #2169: how many resumes the Foundry made itself (`by: "rule"`) and how many a person made, over the whole run (the log keeps only 50). Absent on older runs. */
  resumesByRule?: number;
  resumesByOwner?: number;
  /** When each run container was started and how long it took in ms, the last 50 (#1451). */
  containerStarts?: { at: string; ms: number }[];
  /** #1462: the image of the first run container (name and Docker's image id). Later containers of the run use it while Docker has it. Absent on older runs. */
  containerImage?: { ref: string; id: string };
  /**
   * #1573: the dependency folders of the run container. `supported`: the run image can have them as volumes; `mounted`: which
   * are volumes; `filled`: which had files once (never taken back); `pending`: which a new container still has to install.
   */
  containerDeps?: { supported: boolean; mounted: DependencyFolder[]; filled: DependencyFolder[]; pending?: DependencyFolder[] };
  /** Set only while a run that a restart interrupted waits for its resume (#1467): the step that goes on in the run container, and the bytes of its output already in the step log. */
  containerStep?: KeptContainerStep;
  /** Set only while a top-level step whose routing rule has `else` runs (#1583): what a restart must not lose. */
  elseTry?: ElseTry;
  /** Process that last started or resumed the run. */
  pid?: number;
  /** When the top-level step in `state.next` started; only while that step runs. */
  stepStartedAt?: string;
  /** Set only while an agent step waits for a place on a local model (#1584); with parallel waits, the oldest one. */
  modelWait?: ModelWaitState;
  /** Who started the run, e.g. "ui", "cli" or "watcher <id> issue #7". Absent on runs of older versions. */
  source?: string;
  /** The id of the account that started the run. Absent for runs of watchers, the CLI and older versions. */
  owner?: string;
  /**
   * The shared AI accounts (#1376) of the owner, by id, recorded at start (#1378): ids only, never a secret. Trusted like `owner`
   * and kept on resume without a new read. `unreadable`: the account file was broken at start; that stays so for this run.
   * Absent: the owner has no assignment (or there is no owner), and steps use the owner's setup.
   */
  aiAccounts?: { claude?: string; codex?: string; unreadable?: true };
  /** The reference repositories of the watcher that started the run (#878), checked at start. Trusted like `owner`. Absent: none. */
  referenceRepos?: RunReferences;
  /** The connector ids (#1739) the starting watcher allowed, checked at start and again at each use (the stored value is not trusted on resume). Absent: none. */
  watcherConnectors?: string[];
  /** What each preparation of the reference copies found, oldest first (the newest 50). Absent: no reference was prepared. */
  references?: ReferenceRecord[];
  /** The declared tool profile saved at start: the parsed profile, or `null` when the supplied one could not be read (`null` always refuses). Trusted like `owner`. Absent: steps get the profile their settings give. */
  toolProfile?: unknown;
  /** True for a local test (`scf run --local-test`, evals): it is not checked against `promotion.enforce` and never counts as a promoted delivery (#740). Only evals skip governance (#665). */
  localTest?: true;
  /** Set when autonomy or a policy refused a step and the next run would be refused too (#922); gone once the run is resumed. */
  refused?: RunRefusal;
  /** The most autonomy the run may use, worked out at the start and again on each resume (#643, #905). Absent on older runs, which read as `delivery-handoff` through `autonomyOfRun`. The engine enforces it (#644). */
  autonomy?: RunAutonomy;
  /** The id of the custom flow as `scf promote` knows it (its file name), saved so a resume checks the same id (#665). Absent: the flow's name. */
  flowId?: string;
  /** The run start check of `promotion.enforce` (warn or on); absent when it is off, for a local test and for older runs. */
  promotion?: PromotionRecord;
  /** Answers a person gave on the run page to the questions the run stopped with, oldest first. */
  answers?: RunAnswer[];
  /** Summary of <runDir>/skill-lock.json. Absent on runs without a checked plan and on runs of older versions. */
  skillLock?: RunSkillLockSummary;
  /** The canonical choice made when the lock was made (skills.selection.exclusive), keyed by the plan. Not in skill-lock.json. Absent on older runs and without exclusive capabilities. */
  skillSelection?: { planHash: string; canonical: CanonicalSelectionRecord[] };
  /** Which skills of the owner's library this run uses instead of built-in ones (#2179), keyed by the plan. Not in skill-lock.json. Absent on older runs and without a choice. */
  skillLibrary?: { planHash: string; uses: LibraryUse[] };
  /** The skill resolution of the plan and what was decided about skills that could not be used. Absent on older runs and when no skill was asked for. */
  skillPlan?: RunSkillPlan;
  /** Skill-gap issues opened for the unknown skills this run stopped for (#776). While set, a stop for those skills waits and resumes by itself. */
  skillGap?: { topic: string; issue: number; url: string }[];
  /** The skill request carried from the plan record at plan_check. Absent on older runs and on runs without a plan record. */
  skillCarry?: RunSkillCarry;
  /** Checks a person can try: the plan's CHECK lines (`source: "plan"`), set after the plan gate, and the person's own (`source: "person"`, kept for the next round). `worked`: marked Works in an earlier round. Absent on older runs and when there are none. */
  checks?: PersonCheck[];
  /** The plan's one line why there is nothing to try (NO_CHECKS); only with `checks: []`. */
  checksNone?: string;
  /** The person's marks on `checks`, by check id (see plan-checks.ts); absent on older runs and before a mark. */
  checkMarks?: Record<string, CheckMark>;
  /** What plan_check found (see plan-carry.ts). Absent on older runs and on runs with their own plan gate. */
  planCheck?: RunPlanCheck;
  /** Values a step handed on in `<run dir>/outputs.json` (see run-outputs.ts), e.g. `release_url` and `release_tag` of release-build. Absent on older runs. */
  outputs?: Record<string, string>;
  /** The question rounds the Foundry decided, from `<run dir>/decided.json` (see questions.ts). Admin only; absent on older runs. */
  decidedQuestions?: DecidedRound[];
  /** The final plan's points: what the issue asked, what the planner assumed (src/engine/plan-points.ts). */
  planPoints?: PlanPoint[];
  /** The run stopped at this step because content it reads needs a person's approval (sha256 of each content). Only a resume by a person from that step approves it. Absent on older runs and when nothing is held. */
  heldContent?: { step: string; sha256: string[] };
  /** (Name kept for old runs; it holds the retries of a failed shell step or crashed top-level agent step.) A shell step that hit a brief outage and is tried again: its key (scope prefix + step id) and the retries used so far. Kept across a restart so the limit holds. Absent on older runs and when no retry is pending. */
  shellRetry?: { step: string; tries: number };
  /** A shell step that failed because Docker's file sharing stopped (#1572) and waits for Docker: its key and the deadline (ISO time). Kept across a restart; the step is not run again before Docker answers. Absent otherwise. */
  dockerHold?: { step: string; until: string };
  /** Content hashes a person approved on resume (the newest 200). Absent on older runs. */
  approvedContent?: string[];
  /** When the run was archived (taken out of the default list). Absent: not archived. */
  archivedAt?: string;
  /** The id of the account that archived it. Never shown to a user. */
  archivedBy?: string;
  /** When the clean-up removed the run's `workspace/` folder (the record, logs and evidence stay). A resume clones again and clears it. Absent: not removed. */
  workspaceRemovedAt?: string;
  /** The failures and problem stops of the run, and who started it again while one was open (#1568, see monitor/healing.ts). Written in the same save as the status. Absent on older runs and runs that never failed. */
  healing?: RunHealing;
}

/** An answer a person gave on the run page, or in comments on a work item, to the questions a run stopped with. */
export interface RunAnswer {
  at: string;
  text: string;
  by: string;
  /** The comments a work-source watcher took the answer from (workCommentRef), so a restart does not save them again (#1967). Absent otherwise. */
  comments?: string[];
  /** The question round the answer was saved for (answerWaitKey of the stop). Absent for answers saved without a round. Older versions ignore it. */
  round?: string;
}

export const ANSWER_MAX_CHARS = 4000;
export const TASK_MAX_BYTES = 100_000;
export const ANSWERS_HEADING = "## Answers to the questions of this run (oldest first)";

/** The task as the steps read it: the typed task, then all answers under one fixed heading. */
/**
 * The resume record of a run after one more resume (#2169): the log's last 50 entries, each with who made the resume, and the
 * counts of the rule's and the person's resumes over the whole run. Pure: the caller saves the result.
 */
export function withResume(prev: Pick<RunSummary, "resumeLog" | "resumesByRule" | "resumesByOwner">, entry: { at: string; from: string; by: "owner" | "rule" }): Pick<RunSummary, "resumeLog" | "resumesByRule" | "resumesByOwner"> {
  return {
    resumeLog: [...(prev.resumeLog ?? []), entry].slice(-50),
    resumesByRule: (prev.resumesByRule ?? 0) + (entry.by === "rule" ? 1 : 0),
    resumesByOwner: (prev.resumesByOwner ?? 0) + (entry.by === "owner" ? 1 : 0),
  };
}

export function taskWithAnswers(s: { task: string; answers?: RunAnswer[] }): string {
  const answers = Array.isArray(s.answers) ? s.answers : [];
  if (!answers.length) return s.task;
  return [s.task, ANSWERS_HEADING + "\n\n" + answers.map((a, i) => "Answer " + (i + 1) + ":\n" + a.text).join("\n\n")].filter(Boolean).join("\n\n");
}

/** How many bytes the text of one more answer may have. Below 1: no answer fits. */
export function answerRoom(s: { task: string; answers?: RunAnswer[] }): number {
  const old = Array.isArray(s.answers) ? s.answers : [];
  return TASK_MAX_BYTES - Buffer.byteLength(taskWithAnswers({ task: s.task, answers: [...old, { at: "", text: "", by: "" }] }));
}

/** The few fields of a run that are cheap to keep for every run. */
export interface RunBrief {
  runId: string;
  flow: string;
  status: RunStatus;
  startedAt: string;
  finishedAt?: string;
  source?: string;
  owner?: string;
  runDir: string;
  /** The name of the folder the run.json was found in (the stored runId is not a path). */
  dirName: string;
  /** When run.json was last written. */
  updatedAt: string;
  /** `vars.github_repo` and `vars.issue` of the run, when it has them. */
  githubRepo?: string;
  /** `vars.repo_id` of a local project (no GitHub repository), when it has one. */
  repoId?: string;
  /** True when run.json has archivedAt. */
  archived?: boolean;
  /** `timeLimits` of the run, when it has them. */
  timeLimits?: TimeLimitEvent[];
  /** What the run's checked test steps say about processes left behind (see testLeftoversOf). */
  testLeftovers?: RunLeftovers;
  issue?: string;
  /** `vars.pr` and `vars.ci_run` of the run, when it has them. */
  pr?: string;
  ciRun?: string;
  /** `vars.chore_day` of a schedule run (the day of its slot), when it is a string. */
  choreDay?: string;
  /** `vars.chore_watcher` of a schedule run: the watcher that started it, when it is a string. */
  choreWatcher?: string;
  /** Interrupted: stored as failed or cancelled because it was, or a "running" run.json with no live process (set by the scheduler). */
  interrupted?: boolean;
  /** The first line of the task, at most 200 characters. Absent when the task is empty. */
  taskLine?: string;
  /** The title the pull_ticket step printed ("# #37: Title"), at most 200 characters. Memory only; absent when there is none. */
  issueTitle?: string;
  /** `autonomy` of the run as stored (read it with `autonomyOfRun`); absent on older runs. */
  autonomy?: unknown;
  /** True for a local-test run. */
  localTest?: true;
  /** The workspace stored with the run (#817); absent: "default". */
  workspace?: string;
  /** `healing` of the run as stored (read it with `healingOf`). */
  healing?: unknown;
}

export const TASK_LINE_MAX = 200;
/** The first line of a task, trimmed, at most TASK_LINE_MAX characters; undefined when there is none. */
export function taskLineOf(task: unknown): string | undefined {
  if (typeof task !== "string") return undefined;
  const line = [...task.split("\n", 1)[0]!.trim()].slice(0, TASK_LINE_MAX).join("");
  return line === "" ? undefined : line;
}

/** The issue title as the pull_ticket step printed it ("# #37: Title"); "" when the output is not text or has none. */
export function ticketTitleOf(output: unknown): string {
  return typeof output === "string" ? /^# #\d+: (.+)$/m.exec(output)?.[1]?.trim() ?? "" : "";
}

function issueTitleOf(s: RunSummary): string | undefined {
  const t = [...ticketTitleOf(s.state?.steps?.pull_ticket?.output)].slice(0, TASK_LINE_MAX).join("");
  return t === "" ? undefined : t;
}

/** When run.json was last written (undefined when it cannot be read). */
export function runUpdatedAt(runDir: string): string | undefined {
  try {
    return new Date(Math.round(statSync(runFile(runDir)).mtimeMs)).toISOString();
  } catch {
    return undefined;
  }
}

/** How many full JSON.parse calls of a run.json this process made (tests read it). */
let runReads = 0;
export function runReadCount(): number {
  return runReads;
}
function parseRunText(text: string): unknown {
  runReads++;
  return JSON.parse(text);
}

/** Marks a slim run: it must never be saved over a full run.json. A symbol, so it survives a spread and never reaches JSON. */
export const SLIM_RUN: unique symbol = Symbol("slim run");
/** A run without its heavy parts: no state.steps, only the task line, a flow skeleton and cut step outputs. */
export type SlimRun = RunSummary;

export const SLIM_OUTPUT_MAX = 16_000;
/** Lines of a step output that readers look for (split parts, closed issues, planned issues, pushes): next-step.ts, failure.ts, user-view.ts. */
/** The issue title line of a pull_ticket output (the Board and "since" show it). */
const TITLE_LINE = /^# #\d+: /;
const OUTPUT_MARKERS = [
  /^SPLIT_PARTS: /, /^#\d+ \S/, /^#{2,4}\s*ISSUE\s+\d+\s*:/i, /^PUSHED:/, /closed #\d+/, TITLE_LINE,
  // safe-points.ts: push_develop, verify and changes outputs.
  // `MAIN: ` of hotfix_done is read by src/monitor/fix.ts and src/environments/deployed.ts.
  /^COMMIT: /i, /^MAIN: /, /^BATCH: /, /^TESTED: /i, /^CHECKS: /i, /^\s*(?:Merge|Resolve) #\d+: /,
];
/** A first or last output line longer than this is cut (first) or replaced (last), so memory stays small. */
export const SLIM_LINE_MAX = 2000;
/** Stands in for a last output line that is too long to keep; it matches no reader. */
const CUT_LINE = "[line cut]";

/**
 * Marker lines of a successful output, plus its first line (storyTitle: `# #n: Title`) and, for a baseline_tests step
 * (`keepLast`), its last non-blank line (greenOf: `BASE_GREEN: …`), in order. A first line over SLIM_LINE_MAX is cut; a last line over it becomes CUT_LINE,
 * so a reader never takes an earlier line for the last one.
 */
function outputLines(text: string, keepLast = false): string {
  const lines = text.split("\n");
  const last = text.trimEnd().split("\n").length - 1;
  const out: string[] = [];
  lines.forEach((l, i) => {
    if (i === 0 && TITLE_LINE.test(l)) out.push(l.slice(0, SLIM_LINE_MAX));
    else if (OUTPUT_MARKERS.some((r) => r.test(l))) out.push(l);
    else if (keepLast && i === last) out.push(l.length <= SLIM_LINE_MAX ? l : CUT_LINE);
    else if (i === 0) out.push(l.slice(0, SLIM_LINE_MAX));
  });
  return out.join("\n");
}
/** Steps whose newest output a reader shows in full (cut at SLIM_OUTPUT_MAX). */
const HEAD_STEPS = ["send_back", "ask_for_info", "reliability_question", "wait_for_story", "claim_areas"];
/** Lines of a step text that name the task or close the issue (flow/publish.ts usesTask, next-step.ts). */
const STEP_TEXT_MARKERS = [/\{\{\s*task\s*\}\}|\b(?:FACTORY|SCF)_TASK\b/, /gh issue close|(?:FACTORY|SCF)_TOOLS\}?\/story"? close\b/];
const STEP_TEXT_KEYS = ["prompt", "system_prompt", "run", "message"];

function markerLines(text: string, patterns: RegExp[]): string {
  return text.split("\n").filter((l) => patterns.some((r) => r.test(l))).join("\n");
}

function slimFlowStep(step: unknown): unknown {
  if (!step || typeof step !== "object") return step;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(step as Record<string, unknown>)) {
    if (STEP_TEXT_KEYS.includes(k)) {
      if (typeof v === "string") out[k] = markerLines(v, STEP_TEXT_MARKERS);
    } else if (k === "steps" && Array.isArray(v)) out[k] = v.map(slimFlowStep);
    else if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[k] = v;
  }
  return out;
}

/**
 * The run without its heavy parts: no state.steps (but the title line of pull_ticket), the flow without the text of its steps (only the lines that name the
 * task or close the issue), and cut step outputs. Readers of the cut parts: next-step.ts, failure.ts, user-view.ts,
 * publish.ts. A deep copy. Failed outputs keep their head and tail (a whole output up to 4 × SLIM_OUTPUT_MAX).
 */
export function slimRunOf(s: RunSummary): SlimRun {
  const { history, state, flowDef, task, ...rest } = s;
  const out = structuredClone(rest) as unknown as RunSummary;
  // The whole task stays: answer room (answerRoom) and the user's view read it. A task is at most TASK_MAX_BYTES.
  out.task = task;
  if (flowDef && typeof flowDef === "object") {
    const { steps, ...others } = flowDef as unknown as Record<string, unknown>;
    out.flowDef = { ...(structuredClone(others) as object), steps: Array.isArray(steps) ? steps.map(slimFlowStep) : steps } as unknown as Flow;
  }
  if (state && typeof state === "object") {
    // Only the title line of pull_ticket stays: the Board shows it (src/board.ts).
    const t = state.steps?.pull_ticket?.output;
    const title = typeof t === "string" ? markerLines(t, [TITLE_LINE]) : "";
    out.state = { next: state.next, steps: title ? { pull_ticket: { output: title } } : {}, visits: structuredClone(state.visits ?? {}) } as RunSummary["state"];
  }
  if (Array.isArray(history)) {
    // A sub-flow step id is "prefix/step": the step name is its last part (as stepIs in next-step.ts reads it).
    const nameOf = (id: unknown) => String(id ?? "").split("/").at(-1)!;
    const newestHead = new Map<string, number>();
    history.forEach((r, i) => {
      if (HEAD_STEPS.includes(nameOf(r?.id))) newestHead.set(nameOf(r.id), i);
    });
    out.history = history.map((r, i) => {
      const { output, ...other } = r;
      const rec = structuredClone(other) as StepRecord;
      const text = typeof output === "string" ? output : "";
      if (HEAD_STEPS.includes(nameOf(r.id)) && newestHead.get(nameOf(r.id)) === i) rec.output = text.slice(0, SLIM_OUTPUT_MAX);
      else if (!r.ok) rec.output = text.length <= 4 * SLIM_OUTPUT_MAX ? text : text.slice(0, SLIM_OUTPUT_MAX) + "\n" + text.slice(-SLIM_OUTPUT_MAX);
      else rec.output = outputLines(text, nameOf(r.id) === "baseline_tests");
      return rec;
    });
  }
  Object.defineProperty(out, SLIM_RUN, { value: true, enumerable: false });
  return out;
}

/** What the index keeps of one run. */
export interface RunIndexEntry {
  brief: RunBrief;
  totalCostUsd: number;
  /** `state.next`: the step the run is at. */
  step: string | null;
  slim: SlimRun;
}

/** One run.json in the store: its time and size when read; `entry` is absent for a file that cannot be used (kept so it is not parsed again). */
export interface IndexSlot {
  runsDir: string;
  id: string;
  mtimeMs: number;
  size: number;
  entry?: RunIndexEntry;
}
const store = new Map<string, IndexSlot>(); // key: path of run.json
let storeVersion = 0;
export const indexVersion = (): number => storeVersion;
export function indexSlots(): Iterable<IndexSlot> {
  return store.values();
}
export function indexSlotOf(runsDir: string, id: string): IndexSlot | undefined {
  return store.get(runFile(join(runsDir, id)));
}
export function dropIndexSlot(file: string): void {
  if (store.delete(file)) storeVersion++;
}
function setSlot(file: string, slot: IndexSlot): IndexSlot {
  store.set(file, slot);
  storeVersion++;
  return slot;
}

/** The entry of a run.json that was read (undefined when it has no runId or status). */
export function indexEntryOf(stored: RunSummary, dirName: string, mtimeMs: number): RunIndexEntry | undefined {
  const s = fromStoredRun(stored);
  if (!s || typeof s.runId !== "string" || typeof s.status !== "string") return undefined;
  // A cut of a long string can point into the whole string, which then stays in memory with it. The index lives as long
  // as the server, so it keeps its own copies (#913): else every run keeps all the output its steps captured.
  const entry = structuredClone({ brief: briefFrom(s, dirName, mtimeMs), totalCostUsd: s.totalCostUsd, step: typeof s.state?.next === "string" ? s.state.next : null, slim: slimRunOf(s) });
  Object.defineProperty(entry.slim, SLIM_RUN, { value: true, enumerable: false }); // a copy loses the mark
  return entry;
}

/** A brief of every run, newest first. A run.json is read again only when its time or size changed; broken files are skipped. */
export function listRunBriefs(runsDir: string): RunBrief[] {
  return listAllRunIds(runsDir).flatMap((e) => briefOf(e.runsDir, e.id) ?? []);
}

/** Like listRunBriefs, but gives the event loop a turn after every 50 runs (a cold start reads every file). */
export async function listRunBriefsAsync(runsDir: string): Promise<RunBrief[]> {
  const out: RunBrief[] = [];
  for (const [i, e] of listAllRunIds(runsDir).entries()) {
    if (i > 0 && i % 50 === 0) await new Promise<void>((r) => setImmediate(r));
    const b = briefOf(e.runsDir, e.id);
    if (b) out.push(b);
  }
  return out;
}

function briefOf(runsDir: string, id: string): RunBrief | undefined {
  return readIndexSlot(runsDir, id)?.entry?.brief;
}

/** The slot of one run.json, read again only when its time or size changed. Undefined when the file is not there. */
export function readIndexSlot(runsDir: string, id: string): IndexSlot | undefined {
  const file = runFile(join(runsDir, id));
  try {
    const st = statSync(file);
    let hit = store.get(file);
    if (!hit || hit.mtimeMs !== st.mtimeMs || hit.size !== st.size) {
      let entry: RunIndexEntry | undefined;
      try {
        entry = indexEntryOf(parseRunText(readFileSync(file, "utf8")) as RunSummary, id, st.mtimeMs);
      } catch {
        entry = undefined;
      }
      hit = setSlot(file, { runsDir, id, mtimeMs: st.mtimeMs, size: st.size, ...(entry ? { entry } : {}) });
    }
    return hit;
  } catch {
    dropIndexSlot(file);
    return undefined;
  }
}

/**
 * What a read of one run.json came to. `failed`: the file is there but could not be read or used (#1624); `slot` may
 * still hold the entry of an earlier read.
 */
export interface IndexRead {
  slot?: IndexSlot;
  status: "ok" | "missing" | "failed";
}

function readOfSlot(slot: IndexSlot | undefined): IndexRead {
  if (!slot) return { status: "missing" };
  return { slot, status: slot.entry ? "ok" : "failed" };
}

/**
 * Like readIndexSlot, with fs/promises. Never throws. A write by this process that lands while the file is read wins
 * (the slot changed), and a missing file removes the slot only when nothing wrote it meanwhile.
 */
export async function readIndexSlotAsync(runsDir: string, id: string, cancelled: () => boolean = () => false): Promise<IndexRead> {
  const file = runFile(join(runsDir, id));
  const before = store.get(file);
  try {
    const st = await stat(file);
    if (before && before.mtimeMs === st.mtimeMs && before.size === st.size) return readOfSlot(before);
    // `cancelled` (an expired index pass, #1700): after the await nothing is added, replaced or removed in the store
    if (cancelled()) return readOfSlot(store.get(file));
    const text = await readFile(file, "utf8");
    let entry: RunIndexEntry | undefined;
    try {
      entry = indexEntryOf(parseRunText(text) as RunSummary, id, st.mtimeMs);
    } catch {
      entry = undefined;
    }
    const now = store.get(file);
    if (now !== before || cancelled()) return readOfSlot(now); // written (or removed) by this process while we read
    return readOfSlot(setSlot(file, { runsDir, id, mtimeMs: st.mtimeMs, size: st.size, ...(entry ? { entry } : {}) }));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && store.get(file) === before && !cancelled()) dropIndexSlot(file);
    const slot = store.get(file);
    // ENOTDIR: a stray file in the runs folder, not a run
    if (slot !== before || code === "ENOENT" || code === "ENOTDIR") return readOfSlot(slot);
    return { ...(slot ? { slot } : {}), status: "failed" };
  }
}

/**
 * This process wrote a run.json: update its entry from the object in memory (no read). With `stat` (the default) the
 * file time and size are taken from disk; with `stat: false` the old ones stay (NaN when there are none), so the next
 * refresh reads the file once. Never throws.
 */
export function noteRunWritten(runDir: string, run: object, o: { stat?: boolean } = {}): void {
  try {
    const file = runFile(runDir);
    const old = store.get(file);
    let mtimeMs = old?.mtimeMs ?? Number.NaN;
    let size = old?.size ?? Number.NaN;
    if (o.stat !== false) {
      const st = statSync(file);
      mtimeMs = st.mtimeMs;
      size = st.size;
    }
    const entry = indexEntryOf(run as RunSummary, basename(runDir), Number.isFinite(mtimeMs) ? mtimeMs : Date.now());
    setSlot(file, { runsDir: dirname(runDir), id: basename(runDir), mtimeMs, size, ...(entry ? { entry } : {}) });
  } catch {
    // index work never breaks a write
  }
}

/** `processes`: stopped after the tests ended (0 = they left none). `at`: when the last checked step ended (ms). */
export interface RunLeftovers {
  at: number;
  processes: number;
  steps: string[];
}

/**
 * Whether the tests of a run left processes behind. Undefined when that is not known: no step was checked, or none left
 * anything and one could not be checked completely or ran into its time limit (what is stopped there was not "left behind").
 */
export function testLeftoversOf(history: StepRecord[] | undefined): RunLeftovers | undefined {
  let at = 0;
  let processes = 0;
  let unknown = false;
  const steps = new Set<string>();
  for (const r of Array.isArray(history) ? history : []) {
    const l = r?.leftovers;
    if (!l) continue;
    const left = l.stopped - (l.atLimit ?? 0);
    if (left > 0) {
      processes += left;
      steps.add(r.id);
    } else if (l.unchecked || l.atLimit) unknown = true;
    const end = Date.parse(r.startedAt) + (r.durationMs || 0);
    if (Number.isFinite(end)) at = Math.max(at, end);
  }
  return at && (processes > 0 || !unknown) ? { at, processes, steps: [...steps] } : undefined;
}

function briefFrom(s: RunSummary, id: string, mtimeMs: number): RunBrief {
  const leftovers = testLeftoversOf(s.history);
  return { ...(leftovers ? { testLeftovers: leftovers } : {}), runId: s.runId, flow: s.flow, status: s.status, startedAt: s.startedAt, finishedAt: s.finishedAt, source: s.source, owner: s.owner, runDir: s.runDir, dirName: id, updatedAt: new Date(Math.round(mtimeMs)).toISOString(), ...(typeof s.vars?.github_repo === "string" ? { githubRepo: s.vars.github_repo } : {}), ...(typeof s.vars?.repo_id === "string" && !s.vars?.github_repo ? { repoId: s.vars.repo_id } : {}), ...(typeof s.archivedAt === "string" ? { archived: true } : {}), ...(typeof s.vars?.issue === "string" ? { issue: s.vars.issue } : {}), ...(Array.isArray(s.timeLimits) ? { timeLimits: s.timeLimits } : {}), ...(typeof s.vars?.pr === "string" ? { pr: s.vars.pr } : {}), ...(typeof s.vars?.ci_run === "string" ? { ciRun: s.vars.ci_run } : {}), ...(typeof s.vars?.chore_day === "string" ? { choreDay: s.vars.chore_day } : {}), ...(typeof s.vars?.chore_watcher === "string" ? { choreWatcher: s.vars.chore_watcher } : {}), ...(taskLineOf(s.task) !== undefined ? { taskLine: taskLineOf(s.task) } : {}), ...(issueTitleOf(s) !== undefined ? { issueTitle: issueTitleOf(s) } : {}), ...(s.autonomy !== undefined ? { autonomy: s.autonomy } : {}), ...(s.localTest ? { localTest: true as const } : {}), ...(s.healing && typeof s.healing === "object" ? { healing: s.healing } : {}), ...(typeof s.workspace === "string" ? { workspace: s.workspace } : {}), ...((s.status === "failed" || s.status === "cancelled") && /^interrupted\b/.test(s.reason ?? "") ? { interrupted: true as const } : {}) };
}

export const runFile = (runDir: string) => join(runDir, "run.json");
export const liveLogFile = (runDir: string) => join(runDir, "live.log");

/**
 * The run as run.json holds it: the roles of its steps written out, and listed in `rolePins`. A flow with an outside gate
 * is kept under `gatedFlow` (#1772, see GatedFlow). `s` is not changed.
 */
function toStoredRun(s: RunSummary): RunSummary {
  const { flowDef, pins } = storedFlowDef(s);
  const gated = hasOutsideGate(flowDef);
  if (!gated && !pins.length && s.rolePins === undefined) return s;
  const { rolePins: _old, ...run } = s;
  const flow: GatedFlow = { flowDef, ...(pins.length ? { rolePins: pins } : {}) };
  if (!gated) return { ...run, ...flow };
  const { flowDef: _plain, ...rest } = run;
  return { ...rest, gatedFlow: flow } as unknown as RunSummary;
}

/** A parsed run.json as the engine works on it: without the fields toStoredRun wrote. Never throws. */
function fromStoredRun(s: RunSummary): RunSummary {
  if (!s || typeof s !== "object") return s;
  const { gatedFlow, ...rest } = s as RunSummary & { gatedFlow?: GatedFlow };
  const stored: RunSummary = gatedFlow ? { ...rest, ...gatedFlow } : s;
  if (stored.rolePins === undefined) return stored;
  const { rolePins, ...run } = stored;
  return { ...run, flowDef: unpinRoleTargets(stored.flowDef, rolePins, stored.roles) };
}

/** Is the run paused for an update? Run files are data: the field counts only with its two strings. */
export function isPausedForUpdate(r: Pick<RunSummary, "pausedForUpdate">): boolean {
  const p: unknown = r.pausedForUpdate;
  return typeof p === "object" && p !== null && "at" in p && typeof p.at === "string" && "step" in p && typeof p.step === "string";
}

export function saveRun(s: RunSummary) {
  if ((s as unknown as Record<symbol, unknown>)[SLIM_RUN]) throw new Error("a slim run cannot be saved");
  replaceRunFile(runFile(s.runDir), JSON.stringify(toStoredRun(s), null, 2));
  noteRunWritten(s.runDir, s);
}

/** Writes beside run.json and renames over it: a full disk or a kill leaves the old file whole (#1337). Keeps the old mode. */
export function replaceRunFile(file: string, text: string): void {
  let mode: number | undefined;
  try {
    mode = statSync(file).mode & 0o777;
  } catch {
    mode = undefined; // a new run
  }
  // A sandboxed Linux step holds run.json through a read-only mount, which a rename would drop (see held-run.ts).
  if (mode !== undefined && basename(file) === "run.json" && isHeldRunDir(dirname(file))) return writeHeldRun(file, text);
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, text, mode === undefined ? { flag: "wx" } : { mode, flag: "wx" });
    if (mode !== undefined) chmodSync(tmp, mode);
    renameSync(tmp, file);
  } finally {
    try { rmSync(tmp, { force: true }); } catch { /* nothing more to do */ }
  }
}

export const pidAlive = (pid: unknown): boolean => {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * Adds `owner` to a run.json that has none, and changes nothing else (not the other fields, the file time or the mode).
 * Skips a run that is live (status "running" and its process is alive). The file is written beside it and renamed over
 * it; if run.json changed in between, nothing is replaced. Returns true when the owner was added. Never throws.
 */
export function adoptRun(runDir: string, owner: string, hooks: { beforeSwap?: () => void } = {}): boolean {
  const file = runFile(runDir);
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const st = statSync(file);
    const text = readFileSync(file, "utf8");
    const s = parseRunText(text) as Record<string, unknown>;
    if (!s || typeof s !== "object" || Array.isArray(s) || typeof s.owner === "string") return false;
    if (s.status === "running" && pidAlive(s.pid)) return false;
    writeFileSync(tmp, JSON.stringify({ ...s, owner }, null, 2), { mode: st.mode & 0o777, flag: "wx" });
    chmodSync(tmp, st.mode & 0o777);
    utimesSync(tmp, st.atime, new Date(Math.round(st.mtimeMs)));
    hooks.beforeSwap?.();
    // A second look: another process may have written run.json while we worked.
    if (readFileSync(file, "utf8") !== text) return false;
    renameSync(tmp, file);
    noteRunWritten(runDir, { ...s, owner });
    return true;
  } catch {
    return false;
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * Sets (at: ISO time) or removes (at: null) the archive mark of a run.json and changes nothing else (not the file
 * time or the mode). Skips a live run. Written beside the file and renamed over it; if run.json changed in between,
 * nothing is replaced. Returns true when the file was replaced. Never throws.
 */
export function setRunArchived(runDir: string, at: string | null, by?: string, hooks: { beforeSwap?: () => void } = {}): boolean {
  return rewriteRunMark(
    runDir,
    (s) => {
      if (s.status === "running" && pidAlive(s.pid)) return undefined;
      if ((typeof s.archivedAt === "string") === (at !== null)) return undefined;
      let next: Record<string, unknown>;
      if (at !== null) next = { ...s, archivedAt: at, ...(by ? { archivedBy: by } : {}) };
      else {
        next = { ...s };
        delete next.archivedAt;
        delete next.archivedBy;
      }
      return next;
    },
    hooks,
  );
}

/** Sets the parked mark of a stopped or cancelled run (once). Changes nothing else. Returns true when the file was replaced. Never throws. */
export function setRunParked(runDir: string, at: string): boolean {
  return rewriteRunMark(runDir, (s) => {
    if ((s.status !== "stopped" && s.status !== "cancelled") || typeof s.parkedAt === "string") return undefined;
    return { ...s, parkedAt: at };
  });
}

/** Takes the parked mark off a run again (a park that could not be finished). Changes nothing else. Returns true when the file was replaced. Never throws. */
export function clearRunParked(runDir: string): boolean {
  return rewriteRunMark(runDir, (s) => {
    if (typeof s.parkedAt !== "string") return undefined;
    const next = { ...s };
    delete next.parkedAt;
    return next;
  });
}

/** The reason of a run cancelled while it was stopped: it sets this cancel apart from an aborted running run, which a watcher resumes. */
export const STOPPED_CANCEL_REASON = "cancelled by user while stopped";
/** The reason of a run the Foundry stopped before its next step to plan it again (an overrule). */
export const OVERRULED_REASON = "overruled";
export const isOverruledStop = (s: Pick<RunSummary, "status" | "reason">): boolean => s.status === "stopped" && s.reason === OVERRULED_REASON;
export const isStoppedCancel =(reason?: string): boolean => reason === STOPPED_CANCEL_REASON;

/**
 * Rewrites run.json with `change` and changes nothing else (not the file time or the mode). `change` returns the new
 * content, or undefined to skip. Written beside the file and renamed over it; if run.json changed in between, nothing
 * is replaced. Returns true when the file was replaced. Never throws.
 */
export function rewriteRunMark(runDir: string, change: (s: Record<string, unknown>) => Record<string, unknown> | undefined, hooks: { beforeSwap?: () => void } = {}): boolean {
  const file = runFile(runDir);
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const st = statSync(file);
    const text = readFileSync(file, "utf8");
    const s = parseRunText(text) as Record<string, unknown>;
    if (!s || typeof s !== "object" || Array.isArray(s)) return false;
    const next = change(s);
    if (!next) return false;
    writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: st.mode & 0o777, flag: "wx" });
    chmodSync(tmp, st.mode & 0o777);
    utimesSync(tmp, st.atime, new Date(Math.round(st.mtimeMs)));
    hooks.beforeSwap?.();
    // A second look: another process may have written run.json while we worked.
    if (readFileSync(file, "utf8") !== text) return false;
    renameSync(tmp, file);
    noteRunWritten(runDir, next);
    return true;
  } catch {
    return false;
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function loadRun(runsDir: string, runId: string): RunSummary | undefined {
  const dir = runDirOf(runsDir, runId);
  if (!dir) return undefined;
  return readRunAt(runsDir, dir);
}

/** Reads the run in one run folder (a run in the archive is marked as such). */
function readRunAt(runsDir: string, dir: string): RunSummary {
  const s = fromStoredRun(parseRunText(readFileSync(runFile(dir), "utf8")) as RunSummary);
  return dirname(dir) === runsArchiveDir(runsDir) ? fromArchive(s, dir) : s;
}

/**
 * Like loadRun, but `undefined` means the run is in no runs folder for certain. It throws when a run.json cannot be looked
 * at, or when the runs folders cannot all be listed and the run was not found (#2029).
 */
export function loadRunStrict(runsDir: string, runId: string): RunSummary | undefined {
  const dir = runDirOfStrict(runsDir, runId);
  return dir ? readRunAt(runsDir, dir) : undefined;
}

/** Like loadRun, but reads with fs/promises so the event loop stays free. A missing run.json gives undefined. */
export async function loadRunAsync(runsDir: string, runId: string): Promise<RunSummary | undefined> {
  if (!RUN_ID_RE.test(runId)) return undefined;
  const archive = runsArchiveIn(runsDir);
  for (const dir of [...allRunsDirs(runsDir), ...(archive ? [archive] : [])]) {
    try {
      const s = fromStoredRun(parseRunText(await readFile(runFile(join(dir, runId)), "utf8")) as RunSummary);
      return dir === archive ? fromArchive(s, join(dir, runId)) : s;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw e;
    }
  }
  return undefined;
}

/** What a run by id was, as far as trusted storage can say (see readRunForLock). */
export type LockRun = { run: RunSummary } | { missing: true } | { unreadable: true };

/**
 * A run by id from trusted storage, for a lock's owner: without blocking, and with the two answers kept apart. `missing` only when
 * every runs folder could be listed and none holds the run; a folder that cannot be listed, a run.json that cannot be opened
 * or parsed, or a run.json that is not a regular file (a pipe cannot stall the read: it is opened without waiting) is `unreadable`.
 * Never rejects.
 */
export async function readRunForLock(runsDir: string, runId: string): Promise<LockRun> {
  if (!RUN_ID_RE.test(runId)) return { missing: true };
  const listing = await listRunsDirsAsync(runsDir);
  const archive = await runsArchiveInAsync(runsDir);
  for (const dir of [...listing.dirs, ...(archive ? [archive] : [])]) {
    const file = runFile(join(dir, runId));
    let fh: Awaited<ReturnType<typeof open>> | undefined;
    try {
      fh = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
      if (!(await fh.stat()).isFile()) return { unreadable: true };
      const s = fromStoredRun(parseRunText(await fh.readFile({ encoding: "utf8" })) as RunSummary);
      return { run: dir === archive ? fromArchive(s, join(dir, runId)) : s };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      return { unreadable: true };
    } finally {
      try {
        await fh?.close();
      } catch {
        // a handle that fails to close is dropped
      }
    }
  }
  return listing.complete ? { missing: true } : { unreadable: true };
}

/** Reads one run from one runs folder; undefined when it is not there. */
function loadRunIn(dir: string, id: string): RunSummary | undefined {
  const p = runFile(join(dir, id));
  if (!existsSync(p)) return undefined;
  return fromStoredRun(parseRunText(readFileSync(p, "utf8")) as RunSummary);
}

export function listRunIds(runsDir: string): string[] {
  if (!existsSync(runsDir)) return [];
  return readdirSync(runsDir).filter((d) => existsSync(runFile(join(runsDir, d)))).sort().reverse();
}

export function appendLiveLog(runDir: string, line: string) {
  try {
    appendFileSync(liveLogFile(runDir), line + "\n");
  } catch {
    // run dir removed (e.g. by clean) — logging must never break a run
  }
}

/** Like appendLiveLog, but a failed write throws: the caller must know that the line is not there. */
export function appendLiveLogChecked(runDir: string, line: string): void {
  appendFileSync(liveLogFile(runDir), line + "\n");
}

/** The most bytes `liveLogFindLine` reads in one search. */
export const LIVE_LOG_FIND_MAX = 65_536;

/**
 * The size of the run's live log and whether it ends in a newline (or is empty). It reads at most one byte. A missing file is empty.
 * Any other error throws.
 */
export function liveLogTail(runDir: string): { size: number; endsWithNewline: boolean } {
  let fd: number;
  try {
    fd = openSync(liveLogFile(runDir), "r");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { size: 0, endsWithNewline: true };
    throw e;
  }
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return { size: 0, endsWithNewline: true };
    const buf = Buffer.alloc(1);
    const n = readSync(fd, buf, 0, 1, size - 1);
    return { size, endsWithNewline: n === 1 && buf[0] === 0x0a };
  } finally {
    closeSync(fd);
  }
}

/**
 * Where the live log holds `line` followed by a newline as a whole line (at the start of the file or right after a newline), looking
 * from byte `from` on. It reads at most `maxBytes` (plus one byte before `from`, to see the line start), so its cost does not grow with the
 * log. Returns the byte offset of the first match, or undefined (no match, a missing file, `from` beyond the end). Other errors throw.
 */
export function liveLogFindLine(runDir: string, from: number, line: string, maxBytes: number = LIVE_LOG_FIND_MAX): number | undefined {
  const r = liveLogSearchLine(runDir, from, line, maxBytes);
  return r.found ? r.at : undefined;
}

/**
 * The result of one bounded search: the line was found at `at`, or it was not found in what was read. Then `done` says whether the
 * search reached the end of the log (the line is absent from `from` on), and `next` is where to go on when it did not (a line that
 * crosses the end of the chunk is read again). `read` is the number of bytes read.
 */
export type LogLineSearch = { found: true; at: number; read: number } | { found: false; next: number; done: boolean; read: number };

/**
 * Like `liveLogFindLine`, but a miss says whether the whole stretch to the end of the log was searched. The window is at least the
 * line's length plus one byte, so every call makes progress. Other errors throw.
 */
export function liveLogSearchLine(runDir: string, from: number, line: string, maxBytes: number = LIVE_LOG_FIND_MAX): LogLineSearch {
  const want = Buffer.from(`${line}\n`);
  let fd: number;
  try {
    fd = openSync(liveLogFile(runDir), "r");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { found: false, next: from, done: true, read: 0 };
    throw e;
  }
  try {
    const size = fstatSync(fd).size;
    if (from < 0 || from >= size) return { found: false, next: from, done: true, read: 0 };
    const window = Math.max(maxBytes, want.length + 1);
    const base = from > 0 ? from - 1 : 0;
    const len = Math.min(window + (from - base), size - base);
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
      const n = readSync(fd, buf, got, len - got, base + got);
      if (n === 0) break;
      got += n;
    }
    return matchLine(buf.subarray(0, got), base, from, want, size);
  } finally {
    closeSync(fd);
  }
}

/** The match step of the live log searches, on the bytes read from `base` on: shared by the sync and the async search. */
function matchLine(data: Buffer, base: number, from: number, want: Buffer, size: number): LogLineSearch {
  let i = data.indexOf(want, from - base);
  while (i !== -1) {
    if (base + i === 0 || data[i - 1] === 0x0a) return { found: true, at: base + i, read: data.length };
    i = data.indexOf(want, i + 1);
  }
  const readEnd = base + data.length;
  return { found: false, next: Math.max(from + 1, readEnd - want.length + 1), done: readEnd >= size, read: data.length };
}

/** Like `appendLiveLogChecked`, without blocking the event loop. A failed write rejects. */
export async function appendLiveLogCheckedAsync(runDir: string, line: string): Promise<void> {
  await appendFile(liveLogFile(runDir), line + "\n");
}

/** Like `liveLogTail`, without blocking the event loop. */
export async function liveLogTailAsync(runDir: string): Promise<{ size: number; endsWithNewline: boolean }> {
  let fh;
  try {
    fh = await open(liveLogFile(runDir), "r");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { size: 0, endsWithNewline: true };
    throw e;
  }
  try {
    const size = (await fh.stat()).size;
    if (size === 0) return { size: 0, endsWithNewline: true };
    const buf = Buffer.alloc(1);
    const { bytesRead } = await fh.read(buf, 0, 1, size - 1);
    return { size, endsWithNewline: bytesRead === 1 && buf[0] === 0x0a };
  } finally {
    await fh.close();
  }
}

/** Like `liveLogSearchLine`, without blocking the event loop: the same results. The file handle is closed on every path. */
export async function liveLogSearchLineAsync(runDir: string, from: number, line: string, maxBytes: number = LIVE_LOG_FIND_MAX): Promise<LogLineSearch> {
  const want = Buffer.from(`${line}\n`);
  let fh;
  try {
    fh = await open(liveLogFile(runDir), "r");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { found: false, next: from, done: true, read: 0 };
    throw e;
  }
  try {
    const size = (await fh.stat()).size;
    if (from < 0 || from >= size) return { found: false, next: from, done: true, read: 0 };
    const window = Math.max(maxBytes, want.length + 1);
    const base = from > 0 ? from - 1 : 0;
    const len = Math.min(window + (from - base), size - base);
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
      const { bytesRead } = await fh.read(buf, got, len - got, base + got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    return matchLine(buf.subarray(0, got), base, from, want, size);
  } finally {
    await fh.close();
  }
}

export function readLiveLog(runDir: string): string[] {
  const p = liveLogFile(runDir);
  return existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean) : [];
}

/** What the monitor's investigations cost on one day (#1358): a file beside the runs folder. */
export const monitorSpendFile = (runsDir: string): string => join(dirname(runsDir), "monitor-investigations.json");

/** `usd: undefined`: the file is there but cannot be understood. Throws when it cannot be read. */
function readMonitorSpend(runsDir: string): { day: string; usd: number | undefined } {
  let text: string;
  try {
    text = readFileSync(monitorSpendFile(runsDir), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { day: "", usd: 0 };
    throw e;
  }
  try {
    const d = JSON.parse(text) as { day?: unknown; usd?: unknown } | null;
    if (typeof d?.day === "string" && typeof d.usd === "number" && Number.isFinite(d.usd) && d.usd >= 0) return { day: d.day, usd: d.usd };
  } catch {
    // not JSON: handled below
  }
  return { day: "", usd: undefined };
}

function writeMonitorSpend(runsDir: string, day: string, usd: number): void {
  const file = monitorSpendFile(runsDir);
  mkdirSync(dirname(file), { recursive: true });
  replaceRunFile(file, JSON.stringify({ day, usd }));
}

/** What the investigations of today cost, reserved money included. A file that cannot be read adds nothing: it must not stop every run. */
export function monitorSpentToday(runsDir: string, now = new Date()): number {
  try {
    const s = readMonitorSpend(runsDir);
    return s.day === now.toDateString() ? (s.usd ?? 0) : 0;
  } catch {
    return 0;
  }
}

/** Money set aside for one investigation. */
export interface MonitorReservation {
  day: string;
  usd: number;
}

/**
 * Sets money aside for one investigation before the call: at most `usd`, and at most what is left of `perDay`. Reads and
 * writes with no await in between, so two calls of one process cannot take the same money. Undefined when less than `least`
 * is left. Throws when the spend cannot be read or saved: then no call may be made. A file that cannot be understood is
 * replaced by "today, all of it spent".
 */
export function reserveMonitorSpend(runsDir: string, usd: number, perDay: number, now = new Date(), least = 0): MonitorReservation | undefined {
  const day = now.toDateString();
  const s = readMonitorSpend(runsDir);
  if (s.usd === undefined) {
    writeMonitorSpend(runsDir, day, perDay);
    return undefined;
  }
  const spent = s.day === day ? s.usd : 0;
  const cap = Math.min(usd, perDay - spent);
  if (!(cap > 0 && cap >= least)) return undefined;
  writeMonitorSpend(runsDir, day, spent + cap);
  return { day, usd: cap };
}

/** Puts the real cost in the place of a reservation, on its own day only. A failure keeps the reservation. */
export function settleMonitorSpend(runsDir: string, reservation: MonitorReservation, actual: number): void {
  if (!Number.isFinite(actual) || actual < 0) return;
  try {
    const s = readMonitorSpend(runsDir);
    if (s.day === reservation.day && s.usd !== undefined) writeMonitorSpend(runsDir, s.day, Math.max(0, s.usd - reservation.usd + actual));
  } catch {
    // the reserved amount stays counted
  }
}

/** Total spend of runs that started today (local time), the monitor's investigations included. Run ids start with a UTC timestamp, so read startedAt. */
export function spentToday(runsDir: string, now = new Date()): number {
  const day = now.toDateString();
  let total = monitorSpentToday(runsDir, now);
  for (const e of listAllRunIds(runsDir).slice(0, 500)) {
    const s = loadRunIn(e.runsDir, e.id);
    if (!s) continue;
    if (new Date(s.startedAt).toDateString() === day) total += s.totalCostUsd;
    else if (new Date(s.startedAt) < new Date(now.getTime() - 2 * 86_400_000)) break; // sorted newest first
  }
  return total;
}

/** The stop reason of a run that reached its owner's daily budget. It carries no amount: it reaches users. */
export const USER_BUDGET_REASON = "your daily limit is reached — resume tomorrow";
/** The stop reason of a run whose project reached its daily cap (#792). It carries no amount. */
export const PROJECT_BUDGET_REASON = "the project's daily limit is reached — resume tomorrow";
/** The stop reason of a run whose issue reached its spending limit (#786). It carries amounts: only admins see run reasons. */
export const ISSUE_LIMIT_START = "the issue's spending limit";
export function issueLimitReason(spentUsd: number, limitUsd: number): string {
  return `${ISSUE_LIMIT_START} is reached: $${spentUsd.toFixed(2)} spent of $${limitUsd.toFixed(2)} (the issue, its split parts and retries) — an administrator can raise it on the run page`;
}
export const ISSUE_LIMIT_UNCHECKED = `${ISSUE_LIMIT_START} could not be checked — an administrator can look at the run and resume it`;
export const isIssueLimitStop = (reason?: string): boolean => (reason ?? "").startsWith(ISSUE_LIMIT_START);
export const isProjectBudgetStop = (reason?: string): boolean => /^the project's daily limit is reached/.test(reason ?? "");
/** A stop by a daily spending limit, the owner's or (#792) the project's; paused work that goes on by itself. */
export const isUserBudgetStop = (reason?: string): boolean => /^your daily limit is reached/.test(reason ?? "") || isProjectBudgetStop(reason);

/** A stop by the global daily budget (`daily_budget_usd`); the runner words it `daily budget of $N reached — resume tomorrow`. */
export const isDailyBudgetStop = (reason?: string): boolean => /^daily budget of \$\S+ reached — resume tomorrow$/.test(reason ?? "");

/** A project: a GitHub repository (`vars.github_repo`) or a local one (`vars.repo_id`). */
export interface ProjectRef {
  githubRepo?: string;
  repoId?: string;
}

export function projectOfVars(vars?: Record<string, string>): ProjectRef | undefined {
  if (vars?.github_repo) return { githubRepo: vars.github_repo };
  if (vars?.repo_id) return { repoId: vars.repo_id };
  return undefined;
}

/**
 * Total spend of the runs of one project that started today. Unlike spentTodayBy there is no 500-run window:
 * a cap must not release a project because newer runs of others pushed today's runs out of the window.
 */
export function spentTodayByProject(runsDir: string, project: ProjectRef, now = new Date()): number {
  const day = now.toDateString();
  const want = project.githubRepo?.toLowerCase();
  let total = 0;
  for (const e of listAllRunIds(runsDir)) {
    let s: RunSummary | undefined;
    try {
      s = loadRunIn(e.runsDir, e.id);
    } catch {
      continue;
    }
    if (!s) continue;
    const at = new Date(s.startedAt);
    if (at.toDateString() === day) {
      const p = projectOfVars(s.vars);
      const mine = want !== undefined ? p?.githubRepo?.toLowerCase() === want : project.repoId !== undefined && p?.repoId === project.repoId && !p.githubRepo;
      if (mine && Number.isFinite(s.totalCostUsd)) total += s.totalCostUsd;
    } else if (at < new Date(now.getTime() - 2 * 86_400_000)) break; // sorted newest first
  }
  return total;
}
type RunEntry = { mtimeMs: number; size: number; startedAt: string; workspace: string; cost: number; story?: string; status: string; interrupted: boolean };
const monthCache = new Map<string, RunEntry>();

/**
 * The runs folders for spend accounting (#786): the given one, then the `runs` folder of every workspace folder. Unlike
 * allRunsDirs it THROWS when the workspaces cannot be listed or a workspace's `runs` cannot be looked at: an absent folder is
 * unused, but a failed look would understate the total and release work (fail closed).
 */
export function accountingRunsDirs(runsDir: string): string[] {
  const data = dirname(runsDir);
  const container = join(data, WORKSPACES_DIR);
  const out = [runsDir];
  // runs-archive counts too (spending stays counted); a link is skipped, any other failed look throws
  try {
    if (lstatSync(runsArchiveDir(runsDir)).isDirectory()) out.push(runsArchiveDir(runsDir));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT" && (e as NodeJS.ErrnoException).code !== "ENOTDIR") throw e;
  }
  try {
    lstatSync(container);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ENOTDIR") return out;
    throw e;
  }
  // a container that leaves the data folder is not followed (the same rule as allRunsDirs)
  if (!realInside(data, container)) return out;
  for (const d of readdirSync(container, { withFileTypes: true })) {
    if (!d.isDirectory() || !validWorkspaceId(d.name) || d.name === DEFAULT_WORKSPACE) continue;
    const runs = join(container, d.name, "runs");
    try {
      if (lstatSync(runs).isDirectory()) out.push(runs);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT" && (e as NodeJS.ErrnoException).code !== "ENOTDIR") throw e;
    }
  }
  return out;
}

/** The ids with a run.json in one folder; THROWS when the folder exists but cannot be listed. */
export function accountingRunIds(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  return names.filter((d) => {
    try {
      statSync(runFile(join(dir, d)));
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ENOTDIR") return false;
      throw e;
    }
  });
}

const STORY_ISSUE_RE = /^\d{1,15}$/;

/** What the accounting reads of one run.json, cached by the file's mtime and size. THROWS when the file cannot be read. */
function cachedRunEntry(file: string): RunEntry {
  const st = statSync(file);
  let e = monthCache.get(file);
  if (!e || e.mtimeMs !== st.mtimeMs || e.size !== st.size) {
    const s = parseRunText(readFileSync(file, "utf8")) as RunSummary;
    const repo = s.vars?.github_repo;
    const issue = s.vars?.issue;
    const story = typeof repo === "string" && repo !== "" && typeof issue === "string" && STORY_ISSUE_RE.test(issue) ? `${repo}#${issue}`.toLowerCase() : undefined;
    e = { mtimeMs: st.mtimeMs, size: st.size, startedAt: String(s.startedAt), workspace: validWorkspaceId(s.workspace) ? s.workspace : DEFAULT_WORKSPACE, cost: s.totalCostUsd, status: String(s.status), interrupted: (s.status === "failed" || s.status === "cancelled") && /^interrupted\b/.test(s.reason ?? ""), ...(story !== undefined ? { story } : {}) };
    monthCache.set(file, e);
  }
  return e;
}

/** Every run.json of the accounting folders, parsed with the mtime/size cache. THROWS when a file cannot be read. */
function monthSpend(runsDir: string, now: Date, keep: (workspace: string) => boolean): number {
  const from = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const to = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  let total = 0;
  for (const dir of accountingRunsDirs(runsDir)) {
    for (const id of accountingRunIds(dir)) {
      const e = cachedRunEntry(runFile(join(dir, id)));
      const at = Date.parse(e.startedAt);
      if (keep(e.workspace) && at >= from && at < to && Number.isFinite(e.cost)) total += e.cost;
    }
  }
  return total;
}

/**
 * Total spend of the runs of one workspace that started in the current UTC calendar month (#819), also those kept in
 * workspace folders (#824). A run without a `workspace` counts for "default". Costs that are not finite are skipped. THROWS
 * when a folder or a run file cannot be read: a caller that holds work treats that as "over" (fail closed). A small cache
 * keyed by the file's mtime and size keeps a look to one stat per run.
 */
export function spentThisMonthByWorkspace(runsDir: string, workspace: string, now = new Date()): number {
  return monthSpend(runsDir, now, (w) => w === workspace);
}

/** Total spend of all runs of all workspaces that started in the current UTC month (#786). May throw, like spentThisMonthByWorkspace. */
export function spentThisMonth(runsDir: string, now = new Date()): number {
  return monthSpend(runsDir, now, () => true);
}

/**
 * The summed cost of the runs of each story (`github_repo#issue`, lowercase), over all days, in the runs folder, runs-archive and the
 * workspace folders (#1763). A cost that is not finite is skipped. THROWS like spentThisMonth when a folder or file cannot be read.
 */
export function spentByStory(runsDir: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const dir of accountingRunsDirs(runsDir)) {
    for (const id of accountingRunIds(dir)) {
      const e = cachedRunEntry(runFile(join(dir, id)));
      if (e.story !== undefined && Number.isFinite(e.cost)) out.set(e.story, (out.get(e.story) ?? 0) + e.cost);
    }
  }
  return out;
}

/**
 * Where each story stands by its newest persisted run (#1763): done (succeeded), failed (failed or cancelled), else open. Read from the
 * run files, so a Done run older than the board's week still counts. THROWS like spentByStory.
 */
export function progressFromRuns(runsDir: string): Map<string, { state: "done" | "failed" | "open"; runId: string }> {
  const newest = new Map<string, { at: number; status: string; interrupted: boolean; runId: string }>();
  for (const dir of accountingRunsDirs(runsDir)) {
    for (const id of accountingRunIds(dir)) {
      const e = cachedRunEntry(runFile(join(dir, id)));
      if (e.story === undefined) continue;
      const parsed = Date.parse(e.startedAt);
      const at = Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
      const have = newest.get(e.story);
      if (!have || at >= have.at) newest.set(e.story, { at, status: e.status, interrupted: e.interrupted, runId: id });
    }
  }
  const out = new Map<string, { state: "done" | "failed" | "open"; runId: string }>();
  for (const [story, v] of newest) out.set(story, { state: stateOfRun(v), runId: v.runId });
  return out;
}

/**
 * The state a run gives its story. A run a restart interrupted is resumed by itself (the board's `interrupted` rule), so it is
 * open, not failed; a run the person cancelled is failed; a succeeded run is done.
 */
function stateOfRun(v: { status: string; interrupted: boolean }): "done" | "failed" | "open" {
  if (v.interrupted) return "open";
  if (v.status === "succeeded") return "done";
  if (v.status === "failed" || v.status === "cancelled") return "failed";
  return "open";
}

/** A stop that the Foundry answers with a retry after a step ran out of time (see engine/auto-retry.ts). */
export const isTimeLimitStop = (reason?: string): boolean => /^ran out of time in /.test(reason ?? "");

/** Total spend of the runs of one account that started today (same day rule, 500-run window and early break as spentToday). */
export function spentTodayBy(runsDir: string, owner: string, now = new Date()): number {
  const day = now.toDateString();
  let total = 0;
  for (const e of listAllRunIds(runsDir).slice(0, 500)) {
    let s: RunSummary | undefined;
    try {
      s = loadRunIn(e.runsDir, e.id);
    } catch {
      continue;
    }
    if (!s) continue;
    if (new Date(s.startedAt).toDateString() === day) {
      if (s.owner === owner && Number.isFinite(s.totalCostUsd)) total += s.totalCostUsd;
    } else if (new Date(s.startedAt) < new Date(now.getTime() - 2 * 86_400_000)) break; // sorted newest first
  }
  return total;
}

// ---- Workspace folders (#824) ----------------------------------------------------------------------------------------
// The runs folder is the anchor every caller passes. `default` runs stay in it; the runs of any other listed workspace
// live in `<dirname(runsDir)>/workspaces/<id>/runs/`. Folder names come only from validated ids.

export const WORKSPACES_DIR = "workspaces";
export const RUN_ID_RE = /^[\w-]+$/;
export const WORKSPACE_REMOVED = "WORKSPACE_REMOVED: this run's workspace is no longer in the list; its runs can be read but not started, resumed or changed";

export class WorkspaceFolderError extends Error {
  constructor(message: string) {
    super("WORKSPACE_FOLDER_REFUSED: " + message);
  }
}

/** Throws when `p` is a link whose real path is not inside the real data folder. A missing path is fine. */
function refuseEscapingLink(realData: string, p: string): void {
  let st;
  try {
    st = lstatSync(p);
  } catch {
    return;
  }
  if (!st.isSymbolicLink()) return;
  let real: string;
  try {
    real = realpathSync(p);
  } catch {
    throw new WorkspaceFolderError("a link in the workspace folder cannot be resolved");
  }
  if (real !== realData && !real.startsWith(realData + sep)) throw new WorkspaceFolderError("a link in the workspace folder leaves the data folder");
}

/** `<data>/workspaces/<id>` for a valid id other than `default`. Throws for a bad id or a link that leaves the data folder. */
export function workspaceFolderIn(data: string, id: string): string {
  if (!validWorkspaceId(id) || id === DEFAULT_WORKSPACE) throw new WorkspaceFolderError("that is not a workspace folder id");
  const container = join(data, WORKSPACES_DIR);
  const dir = join(container, id);
  let realData: string;
  try {
    realData = realpathSync(data);
  } catch {
    return dir; // no data folder yet: nothing can be a link
  }
  for (const p of [container, dir, join(dir, "runs"), join(dir, "locks")]) refuseEscapingLink(realData, p);
  return dir;
}

/** `<data>/workspaces/<id>/skills` (#825). Refuses a link that leaves the data folder; a bad skills link does not block the rest of the workspace. */
export function workspaceSkillsFolderIn(data: string, id: string): string {
  const dir = join(workspaceFolderIn(data, id), "skills");
  let realData: string;
  try {
    realData = realpathSync(data);
  } catch {
    return dir;
  }
  refuseEscapingLink(realData, dir);
  return dir;
}

export const workspaceDir = (runsDir: string, id: string): string => workspaceFolderIn(dirname(runsDir), id);

/** The runs folder of a workspace; the given runs folder for `default` or none. */
export function workspaceRunsDir(runsDir: string, ws?: string): string {
  return ws === undefined || ws === DEFAULT_WORKSPACE ? runsDir : join(workspaceDir(runsDir, ws), "runs");
}

/** The workspace folders under `<data>/workspaces`: real folders with a valid id other than `default` (links and files are skipped). Never throws. */
export function workspaceFoldersIn(data: string): { id: string; dir: string }[] {
  try {
    const container = join(data, WORKSPACES_DIR);
    // a container that is a link must still point inside the data folder, or nothing under it is listed
    if (!realInside(data, container)) return [];
    return readdirSync(container, { withFileTypes: true })
      .filter((d) => d.isDirectory() && validWorkspaceId(d.name) && d.name !== DEFAULT_WORKSPACE)
      .map((d) => ({ id: d.name, dir: join(container, d.name) }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  } catch {
    return [];
  }
}

export const workspaceDirsIn = (runsDir: string): { id: string; dir: string }[] => workspaceFoldersIn(dirname(runsDir));

function isRealDir(p: string): boolean {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** True when `p` exists and its real path is the data folder or inside it (a link that leaves the data folder is false). */
function realInside(data: string, p: string): boolean {
  try {
    const real = realpathSync(p);
    const root = realpathSync(data);
    return real === root || real.startsWith(root + sep);
  } catch {
    return false;
  }
}

/** The runs folders found, and whether every place was looked at (#1675): false when a look failed for a reason other than "not there". */
export interface RunsDirsListing {
  dirs: string[];
  complete: boolean;
}

/** ENOENT and ENOTDIR mean "not there": that is an answer, not a failure. */
function notThere(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * The given runs folder, then the `runs` folder of every workspace folder (only real folders), and whether the
 * listing is complete (#1675). Never throws.
 */
export function listRunsDirs(runsDir: string): RunsDirsListing {
  const dirs = [runsDir];
  let complete = true;
  try {
    const data = dirname(runsDir);
    const container = join(data, WORKSPACES_DIR);
    const real = realpathSync(container);
    const root = realpathSync(data);
    if (real !== root && !real.startsWith(root + sep)) return { dirs, complete };
    const ids = readdirSync(container, { withFileTypes: true })
      .filter((d) => d.isDirectory() && validWorkspaceId(d.name) && d.name !== DEFAULT_WORKSPACE)
      .map((d) => d.name)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const id of ids) {
      const dir = join(container, id, "runs");
      try {
        if (lstatSync(dir).isDirectory()) dirs.push(dir);
      } catch (e) {
        if (!notThere(e)) complete = false;
      }
    }
  } catch (e) {
    if (!notThere(e)) complete = false;
  }
  return { dirs, complete };
}

/** The given runs folder, then the `runs` folder of every workspace folder (only real folders). Never throws. */
export function allRunsDirs(runsDir: string): string[] {
  return listRunsDirs(runsDir).dirs;
}

/** listRunsDirs with fs/promises, by the same rules (#1666): a caller with a deadline must not be held by slow storage. Never rejects. */
export async function listRunsDirsAsync(runsDir: string): Promise<RunsDirsListing> {
  const dirs = [runsDir];
  let complete = true;
  try {
    const data = dirname(runsDir);
    const container = join(data, WORKSPACES_DIR);
    const [real, root] = await Promise.all([realpath(container), realpath(data)]);
    if (real !== root && !real.startsWith(root + sep)) return { dirs, complete };
    const ids = (await readdir(container, { withFileTypes: true }))
      .filter((d) => d.isDirectory() && validWorkspaceId(d.name) && d.name !== DEFAULT_WORKSPACE)
      .map((d) => d.name)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const id of ids) {
      const dir = join(container, id, "runs");
      try {
        if ((await lstat(dir)).isDirectory()) dirs.push(dir);
      } catch (e) {
        if (!notThere(e)) complete = false;
      }
    }
  } catch (e) {
    if (!notThere(e)) complete = false;
  }
  return { dirs, complete };
}

/** listRunsDirsAsync without the completeness flag. Never rejects. */
export async function allRunsDirsAsync(runsDir: string): Promise<string[]> {
  return (await listRunsDirsAsync(runsDir)).dirs;
}

async function isRealDirAsync(p: string): Promise<boolean> {
  try {
    return (await lstat(p)).isDirectory();
  } catch {
    return false;
  }
}

/** Ids of runs with a run.json in every runs folder, newest first. On a duplicate id the first folder (the given runs folder) wins. */
export function listAllRunIds(runsDir: string): { id: string; runsDir: string }[] {
  const seen = new Map<string, string>();
  for (const dir of allRunsDirs(runsDir)) for (const id of listRunIds(dir)) if (!seen.has(id)) seen.set(id, dir);
  return [...seen.entries()].sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0)).map(([id, dir]) => ({ id, runsDir: dir }));
}

/**
 * As listAllRunIds, but it says when the listing may be incomplete: `incomplete` counts the runs folders (or workspace listing) that could
 * not be listed and the run folders whose run.json could not be looked at (a permission error is not "no run"). Never throws.
 */
export function listAllRunIdsStrict(runsDir: string): { runs: { id: string; runsDir: string }[]; incomplete: number } {
  const seen = new Map<string, string>();
  let incomplete = 0;
  const listing = listRunsDirs(runsDir);
  if (!listing.complete) incomplete += 1;
  for (const dir of listing.dirs) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (e) {
      if (!notThere(e)) incomplete += 1;
      continue;
    }
    for (const id of names) {
      if (seen.has(id)) continue;
      try {
        statSync(runFile(join(dir, id)));
        seen.set(id, dir);
      } catch (e) {
        if (!notThere(e)) incomplete += 1; // EACCES and the like: the run may be there
      }
    }
  }
  const runs = [...seen.entries()].sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0)).map(([id, dir]) => ({ id, runsDir: dir }));
  return { runs, incomplete };
}

/** The folder of a run: the first runs folder with `<id>/run.json`. Undefined for an invalid or unknown id. */
export function runDirOf(runsDir: string, runId: string): string | undefined {
  if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) return undefined;
  const first = join(runsDir, runId);
  if (existsSync(runFile(first))) return first;
  // the same rule as allRunsDirs: a `runs` link is not followed
  for (const dir of workspaceDirsIn(runsDir).map((w) => join(w.dir, "runs")).filter(isRealDir)) {
    const d = join(dir, runId);
    if (existsSync(runFile(d))) return d;
  }
  const archive = runsArchiveIn(runsDir);
  if (archive) {
    const d = join(archive, runId);
    if (existsSync(runFile(d))) return d;
  }
  return undefined;
}

/** True when `<dir>/run.json` is there; false when it is not; throws when it cannot be looked at (EACCES and the like). */
function runFileThere(dir: string): boolean {
  try {
    statSync(runFile(dir));
    return true;
  } catch (e) {
    if (notThere(e)) return false;
    throw e;
  }
}

/** True for a real folder (a link is not followed); false when it is not there; throws when it cannot be looked at. */
function realDirThere(p: string): boolean {
  try {
    return lstatSync(p).isDirectory();
  } catch (e) {
    if (notThere(e)) return false;
    throw e;
  }
}

/**
 * Like runDirOf, but `undefined` means the run is in no runs folder for certain. It throws when a look fails for another
 * reason than "not there", or when the workspace listing is incomplete and the run was not found (#2029).
 */
export function runDirOfStrict(runsDir: string, runId: string): string | undefined {
  if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) return undefined;
  const first = join(runsDir, runId);
  if (runFileThere(first)) return first;
  const listing = listRunsDirs(runsDir);
  for (const dir of listing.dirs.slice(1)) {
    const d = join(dir, runId);
    if (runFileThere(d)) return d;
  }
  const archive = runsArchiveDir(runsDir);
  if (realDirThere(archive)) {
    const d = join(archive, runId);
    if (runFileThere(d)) return d;
  }
  if (!listing.complete) throw new Error("a runs folder cannot be listed");
  return undefined;
}

/** Old runs are moved by housekeeping to `<data>/runs-archive/<id>/`; they open by id but are in no list. */
export const RUNS_ARCHIVE_DIR = "runs-archive";
export const RUN_IN_ARCHIVE = "RUN_IN_ARCHIVE: this run was moved to runs-archive; it can be read but not resumed or changed";
export const runsArchiveDir = (runsDir: string): string => join(dirname(runsDir), RUNS_ARCHIVE_DIR);

/** The archive folder when it is a real folder (a link is never followed), else undefined. */
export function runsArchiveIn(runsDir: string): string | undefined {
  const a = runsArchiveDir(runsDir);
  return isRealDir(a) ? a : undefined;
}

export async function runsArchiveInAsync(runsDir: string): Promise<string | undefined> {
  const a = runsArchiveDir(runsDir);
  return (await isRealDirAsync(a)) ? a : undefined;
}

/** True when the run is found in runs-archive and nowhere else. Never throws. */
export function isInRunsArchive(runsDir: string, runId: string): boolean {
  try {
    const d = runDirOf(runsDir, runId);
    return d !== undefined && dirname(d) === runsArchiveDir(runsDir);
  } catch {
    return false;
  }
}

export type RunPlace = "runs" | "archive" | "absent" | "unknown";

/** Where a run's run.json is. Never throws: `absent` only when every runs folder and the archive could be looked at and none holds it (#2051). */
export function runPlace(runsDir: string, runId: string): RunPlace {
  if (!RUN_ID_RE.test(runId)) return "unknown";
  try {
    const listing = listRunsDirs(runsDir);
    for (const dir of listing.dirs) {
      try {
        statSync(runFile(join(dir, runId)));
        return "runs";
      } catch (e) {
        if (!notThere(e)) return "unknown";
      }
    }
    try {
      statSync(runFile(join(runsArchiveDir(runsDir), runId)));
      return "archive";
    } catch (e) {
      if (!notThere(e)) return "unknown";
    }
    return listing.complete ? "absent" : "unknown";
  } catch {
    return "unknown";
  }
}

/** A run read from runs-archive: runDir is the folder it was found in, the paths below the stored runDir follow it. In memory only. */
function fromArchive(s: RunSummary, dir: string): RunSummary {
  const old = s.runDir;
  if (typeof old !== "string" || old === "" || old === dir) return { ...s, runDir: dir };
  const rebase = (p: string): string => (p === old ? dir : p.startsWith(old + sep) ? dir + p.slice(old.length) : p);
  return {
    ...s,
    runDir: dir,
    movedFrom: old,
    ...(typeof s.workdir === "string" ? { workdir: rebase(s.workdir) } : {}),
    ...(Array.isArray(s.history) ? { history: s.history.map((h) => (typeof h?.logFile === "string" ? { ...h, logFile: rebase(h.logFile) } : h)) } : {}),
  };
}

/** True when any runs folder (but `except`, a runs folder) has an entry with this id, with or without run.json. */
export function runIdTaken(runsDir: string, runId: string, except?: string): boolean {
  for (const dir of allRunsDirs(runsDir)) {
    if (dir === except) continue;
    try {
      lstatSync(join(dir, runId));
      return true;
    } catch {
      // not here
    }
  }
  try {
    lstatSync(join(runsArchiveDir(runsDir), runId));
    return true;
  } catch {
    return false;
  }
}

/**
 * Reserves the run folder of `summary` (its parent is the runs folder): `mkdir` without `recursive` on the run folder itself,
 * so an existing folder, with or without run.json, is refused and never touched. Then the id must not exist in another runs
 * folder; if it does, only our own empty folder is removed again. Throws `run id <id> is already taken`.
 */
export function claimRunDir(runsDir: string, summary: Pick<RunSummary, "runDir">, hooks: { afterClaim?: () => void } = {}): void {
  const dir = summary.runDir;
  const parent = dirname(dir);
  const id = dir.slice(parent.length + 1);
  if (!RUN_ID_RE.test(id)) throw new Error("invalid run id");
  mkdirSync(parent, { recursive: true });
  try {
    mkdirSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`run id ${id} is already taken`);
    throw e;
  }
  hooks.afterClaim?.();
  if (runIdTaken(runsDir, id, parent)) {
    try {
      rmdirSync(dir);
    } catch {
      // not empty: not ours to remove
    }
    throw new Error(`run id ${id} is already taken`);
  }
}

/**
 * Test slots stay machine-wide: flows and the test gate use `<runDir>/../../test-slots`, which for a workspace run is
 * `<data>/workspaces/<id>/test-slots`. That is a relative link to `<data>/test-slots`. An existing entry is left alone.
 */
export function ensureWorkspaceTestSlots(runsDir: string, ws: string): void {
  const data = dirname(runsDir);
  const dir = workspaceDir(runsDir, ws);
  mkdirSync(join(data, "test-slots"), { recursive: true });
  mkdirSync(dir, { recursive: true });
  try {
    lstatSync(join(dir, "test-slots"));
  } catch {
    try {
      symlinkSync(join("..", "..", "test-slots"), join(dir, "test-slots"));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
}
