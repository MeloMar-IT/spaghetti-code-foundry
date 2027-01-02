import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { inGithubContainer, safeGitEnv } from "../containers/github-box.js";
import { basename, dirname, join } from "node:path";
import type { Config } from "../config.js";
import type { ConnectorListing } from "../containers/connector-hosts.js";
import { failureOf, type HealingProblem } from "../monitor/healing.js";
import { stepFinishedEvent } from "../usage/events.js";
import { emitUsage } from "../usage/hub.js";
import { recordStepStat, stepStatOf } from "../monitor/step-stats.js";
import { deliveryAfterStep, deliveryKeyEnv } from "../delivery/write.js";
import { heavySteps, markPlaceWait, withHeavySlot } from "../containers/heavy-steps.js";
import { recordWorkspace } from "../containers/workspace-record.js";
import { factoryHome } from "../home.js";
import { loadFlow } from "../flow/load.js";
import type { Flow, Step } from "../flow/schema.js";
import { refusedCommandReason } from "../agents/command-allow.js";
import type { CommandRefusal } from "../steps/claude.js";
import { runAgentStep } from "../agents/run.js";
import type { Target } from "../agents/targets.js";
import type { DependencyFolder } from "../containers/deps-volume.js";
import { containerStepRefusal, runsTests, withTestLimits, type StepContainer } from "../containers/run-steps.js";
import type { ProcessMeter } from "../steps/process.js";
import { runShell } from "../steps/shell.js";
import { conflictTreeRepair, developLoopRepair, hotfixMergeRepair, recordRepair, releaseHeldRepairs, repairRecorded, testValuesRepair } from "../monitor/repair-log.js";
import { isRefinementRun } from "../auth/run-owner.js";
import { KEY_UNREADABLE } from "../auth/repos.js";
import { DEPLOY_KEY_NO_GH, KEY_NOT_READY, KEY_REFUSED_RUN, APP_REFUSED_RUN, APP_TOKEN_EXPIRED, SIGN_IN_NOT_REMOVED, TOKEN_REFUSED_REASON, TOKEN_REFUSED_RUN, grantPush, keyRefusedScan, pushAllowEnv, stepMaxOutput, tokenRefusedScan } from "./guards.js";
import { IDENTITY_VARS, heldWorkspace, isolationEnv, stepIsolation } from "./isolation.js";
import { proxyEnv, shellHosts, sshProxyOption, startEgress, type Egress } from "./egress.js";
import { stepMirror } from "./repo-mirror.js";
import { platformHostOf } from "../code-platforms/project.js";
import { PLATFORM_CA_IN_IMAGE, PLATFORM_HOST_NO_CONTAINER, PLATFORM_HOST_NO_SIGNING, appTokenAccess, ghConfigDir, githubHostRefused, ghStandInCalled, prepareKeyStep, removeGhConfigDir, removeSignInDir, repoTokenEnv, stepRepoAccess, wantsRepoAccess } from "./repo-access.js";
import { RELEASE_SIGN_IN_VAR, releaseSignInAccess, releaseSignInRefused, wantsReleaseSignIn } from "./release-sign-in.js";
import { claimRiskyReport, finishRiskyStep, removeRiskyReport, riskyStepRecord } from "./risky-step.js";
import { raiseCommand } from "../governance/run-autonomy.js";
import { autonomyRecord, policyRecord } from "../governance/refusals.js";
import { AUTONOMY_DENIED, AUTONOMY_POLICY, autonomyOfRun, autonomyRefusal, autonomyRefuses, type AutonomyAction } from "../governance/autonomy.js";
import { lockRoot, type RestartPauseIntent } from "./running.js";
import { sonarHoldAfter, sonarHoldBefore, sonarScanAfter, sonarStepEnv } from "./sonar-step.js";
import { skillMeasureSignIn } from "./skill-measure-step.js";
import { sonarLaunchWanted, startScannerLaunch, type ScannerLaunch } from "./sonar-launch.js";
import { platformStepEnv, startPlatformChannel, type PlatformChannel, type PlatformEnv } from "./platform-requests.js";
import { SECURITY_NAMES_OFF, securityChannelStep, securityStepEnv, startSecurityChannel } from "./security-requests.js";
import { openStepSandbox, ownDir, removedLine, runSandbox, sandboxHomeEnv, stepProfile, stepSandboxPaths, workspaceCacheEnv, workspaceSlotsDir, wrapsStep, type SandboxPaths, type StepSandbox } from "./os-sandbox.js";
import { clearForNewTry, lockWaitForRecord, lockWaitLine, readLeftovers, readTestRuns, removeLeftovers, slotWaitText, removeLockWaits, removeTestRuns, SLOT_WAITS_DIR, slotWaitDirOf, slotWaitLimitMs, TRACK_FILE_NAME, uncheckedLeftoversLine, waitedLine, type SlotWaitWatch } from "../steps/slot-waits.js";
import { isTimedOut } from "../errors.js";
import { stepContextUncited } from "./context-index.js";
import { SIGN_NOT_READY, SIGN_NOT_REMOVED, SIGNING_OFF, SigningError, prepareSignStep, removeSignDir, signRefusal, signingFor } from "./repo-signing.js";
import { clearEnvStop, envStopFile, readEnvStop } from "./env-stop.js";
import { claimAfterResolve } from "./release-claim.js";
import { planPointsAfter } from "./plan-points.js";
import { readDecidedQuestions } from "./questions.js";
import { readRunOutputs } from "./run-outputs.js";
import { shortEnv,shortEnvRun } from "./short-env.js";
import { shellImage, shellSandboxed, stepAfterPaths } from "./step-facts.js";
import { DRIVER_LOST } from "./run-driver.js";
import { redBaseEnv } from "../red-base.js";
import { closeHomeWatch } from "../test-home.js";
import type { RunSummary, StepRecord } from "./state.js";
import { GitIdentitySchema, RepositorySchema, type Actor, type StepIdentity } from "../evidence/identity.js";
import { emitLiveTelemetry, telemetryEnabled } from "../telemetry/telemetry.js";
import { stepIdentity, type RunRecorder } from "../evidence/record.js";
import { drainPushLog, pushLogFile, repositoryFact, type PolicyAnswer, type PolicyDenied, type RunPolicy } from "./policy-hooks.js";
import { agentName } from "../agents/targets.js";
import { evidenceTarget } from "../agents/api-step.js";
import { unknownConnectorsText, unknownFlowConnectors } from "../tool-profile/resolve.js";
import { agentEnvName, failedEnvName, outputEnvName, ranEnvName, varEnvName, withScfAliases, type TemplateContext } from "./template.js";
import { boundEnv, capEnvValue, labelOutput, renderTrusted, stepTypesOf, trustOf, type OutputClassifier } from "./untrusted.js";

/** Shell commands may only template trusted values; task and outputs go via env. */
export const SHELL_TEMPLATE_ROOTS = ["vars", "workdir", "run"] as const;
export const DEFAULT_PERMISSION_MODE = "acceptEdits";
export const MAX_FLOW_DEPTH = 5;

export type StepContext = TemplateContext & {
  vars: Record<string, string>;
  steps: Record<string, Record<string, unknown>>;
  run: Record<string, unknown>;
};

/** One flow being executed: the top-level flow or a sub-flow. */
export interface Scope {
  flow: Flow;
  ctx: StepContext;
  visits: Record<string, number>;
  /** History id prefix for sub-flow steps, e.g. "build/". */
  prefix: string;
  depth: number;
}

export type Outcome = "succeeded" | "failed" | "stopped" | "waiting" | "cancelled";

export interface LoopResult {
  outcome: Outcome;
  reason?: string;
  /** Step to continue from if the run is resumed. */
  next: string | null;
  lastOutput: string;
  /** Evidence only: the step whose failure ended the loop. */
  failedStep?: StepIdentity;
  /** The loop ended at a step whose test environment could not be used (see StepRecord.envFailed). */
  envFailed?: boolean;
  /** The problem that stopped or ended the loop, for the run's healing record (#1568). Absent: a planned stop, or no problem. */
  problem?: HealingProblem;
  /** The loop ended for a waiting restart before a step (#1588): a planned pause, not a failure. */
  paused?: boolean;
}

export interface Engine {
  /** The log file of the risky check attempt that owns the report now (#1128). */
  riskyAttempt?: string;
  summary: RunSummary;
  /** The runs folder the run was started from: the anchor of the workspace folders (#824). */
  runsDir?: string;
  config: Config;
  baseEnv: Record<string, string>;
  /** The bot's name and token (asked once per run). Only for steps that keep the machine's login. Not fetched up front when a mandatory policy cannot be used. */
  botEnv: () => Promise<Record<string, string>>;
  /** Whether this run may take the hotfix path (see hotfixState); "off" when unset. */
  hotfix?: "on" | "off" | "other";
  /** Whether this run may push main in the publish step of skill-write (see skillPublishState); "other" when unset. */
  skillPublish?: "on" | "other";
  /** Whether this run may move main in the final_merge step of release-daily (see finalReleaseState); "other" when unset. */
  finalRelease?: "on" | "other";
  /** Log files of step visits with a try whose test runs could not be recorded. */
  unrecordedTests?: Set<string>;
  /** Time (ms) the github_tests helper ran, per log file of a step's try. */
  githubWaits?: Map<string, number>;
  logsDir: string;
  claudeBin?: string;
  codexBin?: string;
  /** The declared tool profile saved with the run (`null`: it could not be read). Undefined: generated profiles. */
  toolProfile?: unknown;
  signal?: AbortSignal;
  /** Asked before each top-level step: a non-empty answer stops the run there with that reason (the step runs on resume). */
  stopBefore?: (stepId: string) => string | undefined;
  /** Called after `stopBefore` answered RESTART_PAUSE and run.json is saved: queues the resume. False: not saved, do not pause. */
  savePause?: (intent: RestartPauseIntent) => boolean;
  /** Called when the pause was queued but run.json could not be written: takes the queued pause back. False: it is still queued. */
  dropPause?: () => boolean;
  /**
   * The spending limit of the issue and the plugin checks (#786), asked before every step, also those inside a parallel step
   * and a sub-flow. A string stops the run there with that reason.
   */
  stepGate?: (step: Pick<Step, "id" | "type">, scope: Scope, visit: number) => Promise<string | undefined>;
  /** A stop inside a parallel step or a sub-flow: the loop above ends the run with this reason and does not follow `on_failure`. */
  nestedStop?: string;
  /** The problem behind `nestedStop`, when it is one (#1568). */
  nestedProblem?: HealingProblem;
  /** The plugin check lines that were written for this run start already (an allow is logged once). */
  pluginSeen?: Set<string>;
  /** Set once a budget is used up and a free fallback exists: all agent steps run there. */
  budgetFallback?: Target;
  /** Today's spend in US dollars, for the policy's daily budget rule. Only set when a daily budget is in effect. */
  dailyCostUsd?: () => number;
  log: (msg: string) => void;
  save: () => void;
  /** True once another process holds the driver lock of the run: nothing more is recorded and no agent session starts. */
  lost?: () => boolean;
  /** Remaining budget in USD for the next claude call (undefined = unlimited). */
  remainingBudget: () => number | undefined;
  runLoop: (scope: Scope, startAt: string | null) => Promise<LoopResult>;
  /** Set when a token step could not sign in: the run ends there, `on_failure` is not followed. */
  accessFailed?: boolean;
  /** A human decision for the approval step the run is waiting at (consumed on use). */
  decision?: ApprovalDecision & { stepId: string };
  /** Writes the evidence events of the run; it never throws. Absent: no evidence is written. */
  evidence?: RunRecorder;
  /** Asks the baseline and the configured policy packs at the boundaries of the run (observe mode; a mandatory pack that cannot be used denies privileged boundaries, see `refuseByPolicy`); always there for a run started by the engine. */
  policy?: RunPolicy;
  /** Evidence only: who asked for this start or resume (and so who decided at an approval step). */
  actor?: Actor;
  /** Optional content classifier (tests only; the server sets none). It can only raise risk, quarantine or require approval. */
  classifier?: OutputClassifier;
  /** The delivery settings, read again for each step. */
  deliverySettings?: () => Config["delivery"];
  /** The run container (#1451): set while it runs, and every step then goes through it. The container, not the OS sandbox, holds the steps. */
  container?: StepContainer;
  /** Set at the start of a run container (#1743): which granted connectors' hosts are on the proxy's list, and why the others are not. */
  connectorHosts?: ConnectorListing;
  /** #1573: makes a new run container with these folders as volumes, and puts it in `container`. */
  replaceContainer?: (folders: DependencyFolder[]) => Promise<void>;
  /** #1573: how many `parallel` steps run now: the container is never replaced then. */
  parallel?: number;
  /** #1573: what this process already tried or said about dependency folders. */
  depsSeen?: Set<string>;
  /** #1573: the dependencies could not be installed again: each loop up to the top one fails the run with this reason. */
  depsFailed?: string;
  /** The top-level claude or shell step that runs now and may go on in the run container through a restart of the server (#1467). */
  keptStepId?: string;
  /** #1618: the step that went on through a restart and could not be picked up: its container and record stay. */
  keptUncollected?: string;
  /** The provider whose local-model place the running try holds (#1584), so a restart can keep it for the step. */
  heldPlace?: string;
}

export interface ApprovalDecision {
  approved: boolean;
  by?: string;
  note?: string;
  /** The approval wait this decision was read for (approvalWaitKey); another wait refuses it. Older versions ignore it. */
  wait?: string;
}

export type StepResult = Pick<StepRecord, "ok" | "output" | "error" | "exitCode" | "sessionId" | "codexHome" | "costUsd" | "agent" | "tokens" | "limited" | "denied" | "unreachable" | "retried" | "switched" | "continuesSwitch" |"tools" | "contextTokens" | "agentTime" | "skills" | "connectors" | "skillCatalogue" | "held" | "slotWaitMs" | "netLostMs" | "pausedMs" | "envFailed" | "aiAccount" | "earlierCostByAccount" | "reportedModel" | "modelPick"> & {
  /** The agent's execution failed (a Codex turn or a Copilot session error): a crash, set by the adapter. Not stored. */
  crashed?: true;
  /** Why a `flow` step's sub-flow failed or stopped, for the run's healing record (#1653). Not stored. */
  problem?: HealingProblem;
  /** A shell step printed more than it kept. Not stored in the record: it shows as the `oversize` signal of its label. */
  oversize?: boolean;
  /** A step with `allow_commands` needed a command that was refused (the command): the loop stops the run there. Not stored. */
  refusedCommand?: string;
  /** The refused tool calls in full, for the decision about `refusedCommand`. Not stored. */
  refusals?: CommandRefusal[];
  /** The allow rules the session was given. Not stored. */
  allowRules?: string[];
  /** Docker's file sharing stopped (#1572): a retry waits for Docker. Not stored. */
  dockerSharing?: boolean;
  /** An outside gate refused a step without `on_failure` (#1772): the loop stops the run with this reason. Not stored. */
  outsideStop?: string;
  /** How many repository requests the broker was asked to carry out in this try; set only when at least one. A retry must not repeat them. Not stored. */
  repoRequestsRun?: number;
};

/** Position (1-based) of each step's latest record in the run history, for the steps of `scope` (keys without the scope prefix). */
export function ranOrder(history: Pick<StepRecord, "id" | "parent">[], prefix: string): Record<string, number> {
  const parent = prefix.slice(0, -1);
  const out: Record<string, number> = {};
  history.forEach((h, i) => {
    if ((h.parent ?? "") !== parent || !h.id.startsWith(prefix)) return;
    out[h.id.slice(prefix.length)] = i + 1;
  });
  return out;
}

/**
 * What the agent runs a shell step started cost, from its `FACTORY_STEP_COST_USD: <dollars>` lines (summed; `scf skills effect` prints
 * them). A shell step can only add to the run's cost this way, never lower it: other values are ignored, and one line counts at most
 * STEP_COST_LINE_MAX.
 */
export const STEP_COST_LINE_MAX = 1000;
export function shellStepCost(output: string | undefined): number {
  let usd = 0;
  for (const m of String(output ?? "").matchAll(/^FACTORY_STEP_COST_USD: ([0-9]{1,6}(?:\.[0-9]{1,8})?)\s*$/gm)) {
    const v = Number(m[1]);
    if (Number.isFinite(v) && v > 0) usd += Math.min(v, STEP_COST_LINE_MAX);
  }
  return usd;
}

/** The part of the engine that stepEnv reads (also given by the step harness, src/flow/step-harness.ts). */
export type StepEnvEngine = Pick<Engine, "baseEnv" | "config" | "hotfix" | "skillPublish" | "finalRelease" | "runsDir" | "deliverySettings"> & {
  summary?: { history: Pick<StepRecord, "id" | "parent">[]; runDir: string };
};

export function stepEnv(scope: Scope, engine: StepEnvEngine, step?: Pick<Step, "id">, o: { bound?: (env: Record<string, string>) => Record<string, string> } = {}): Record<string, string> {
  const hotfix = engine.hotfix ?? "off";
  // Never inherited from the server's own environment: only pushAllowEnv() can set it, for one step.
  // FACTORY_NO_PUSH likewise: only the run's own level (in baseEnv) sets it.
  const env: Record<string, string> = { FACTORY_NO_PUSH: "", ...engine.baseEnv, FACTORY_HOTFIX: hotfix, FACTORY_PUSH_ALLOW: "" };
  if (step) Object.assign(env, pushAllowEnv(step, scope.depth, scope.ctx.vars, hotfix, engine.skillPublish ?? "other", engine.finalRelease ?? "other"));
  for (const [k, v] of Object.entries(scope.ctx.vars)) env[varEnvName(k)] = v;
  for (const [id, s] of Object.entries(scope.ctx.steps)) env[outputEnvName(id)] = capEnvValue(String(s.output ?? ""), `steps.${id}.output`);
  const ran = ranOrder(engine.summary?.history ?? [], scope.prefix);
  for (const id of Object.keys(scope.ctx.steps)) if (ran[id]) env[ranEnvName(id)] = String(ran[id]);
  // Set or blanked for every step with a record, so nothing is inherited from the server's own environment.
  for (const [id, s] of Object.entries(scope.ctx.steps)) {
    env[agentEnvName(id)] = agentName(String(s.agent ?? "")) ?? "";
    env[failedEnvName(id)] = s.ok === false ? "1" : "";
  }
  // Every consumer gets untrusted values scrubbed (secrets and configured patterns) before the step's own credentials are
  // added by the callers. An agent step may also quarantine them (`bound`). The SCF_ aliases get the same values.
  // A story handed to the planner for timing out must reach a person with its questions: the Foundry does not decide them itself.
  if (scope.ctx.steps.implement?.too_big) env.FACTORY_DECIDE_TECHNICAL = "0";
  // A base branch known to be red: the baseline step stops at once (the sandbox hides the data folder, so the facts come by env).
  // The release gate of release-daily gets the same record, to hold the release while develop's tests are red.
  if ((step?.id === "baseline_tests" || step?.id === "release_gate") && engine.summary) Object.assign(env, redBaseEnv(engine.runsDir ?? dirname(engine.summary.runDir), scope.ctx.vars));
  const scrubbed = boundEnv(env, { stepTypes: stepTypesOf(scope.flow), patterns: engine.config.help.sensitive_patterns });
  // The trusted public key comes only from the engine, never from the server's own environment: a missing value is blank.
  const keyEnv = { FACTORY_DELIVERY_PUBLIC_KEY: "", ...deliveryKeyEnv((engine.deliverySettings ?? (() => engine.config?.delivery))(), process.env.FACTORY_HOME ?? factoryHome()) };
  return withScfAliases({ ...(o.bound ? o.bound(scrubbed) : scrubbed), ...keyEnv });
}

export function historySummary(summary: RunSummary): string {
  return summary.history
    .map((h) => `- ${h.id}${h.visit > 1 ? ` (visit ${h.visit})` : ""}: ${h.ok ? "ok" : `FAILED${h.error ? ` — ${h.error}` : ""}`}`)
    .join("\n");
}

/** The label of a step's output, saved with its record. */
export function outputLabel(step: Step, scope: Scope, res: StepResult): StepRecord["label"] {
  const path = `steps.${step.id}.output`;
  const oversize = step.type === "shell" && res.oversize === true;
  return labelOutput(res.output, { path, kind: trustOf(path, stepTypesOf(scope.flow)).kind ?? "log", step: step.id, stepType: step.type }, { timedOut: isTimedOut(res.error), oversize });
}

/** Store a finished step in history and in the scope's template context. */
export function recordStep(step: Step, scope: Scope, engine: Engine, res: StepResult, startedAt: Date, logFile: string, visit: number, meter?: ProcessMeter, paths?: string[]): StepRecord {
  // only the attempt that cleared the report may read it: a refused or denied one never does
  const risky = engine.riskyAttempt === logFile ? riskyStepRecord(engine.summary.runDir, res.output ?? "") : undefined;
  if (risky?.failure) res = { ...res, ok: false, error: res.ok || !res.error ? risky.failure : `${res.error}; ${risky.failure}` };
  const { problem: _problem, oversize: _oversize, refusedCommand: _refused,refusals: _refusals, allowRules: _allowRules, outsideStop: _outsideStop, repoRequestsRun: _repoRequestsRun, ...stored } = res;
  // What test-slot reported about processes the tests left behind, over every try of this visit.
  const reports = slotWaitDirOf(engine.summary.runDir, logFile);
  const leftovers = readLeftovers(reports);
  const durationMs = Date.now() - startedAt.getTime();
  const lockWait = lockWaitForRecord(reports, durationMs, startedAt.getTime());
  // Only shell and agent steps run commands. A folder that is there and cannot be read is missing evidence, not zero.
  const runsCommands = step.type === "shell" || step.type === "claude";
  const githubWait = engine.githubWaits?.get(logFile);
  engine.githubWaits?.delete(logFile);
  const githubWaitMs = githubWait ? Math.min(githubWait, durationMs) : 0;
  const unrecorded = engine.unrecordedTests?.delete(logFile) === true;
  const testRuns = runsCommands ? readTestRuns(reports) : undefined;
  const testRunsMissing = unrecorded || (runsCommands && !testRuns && existsSync(reports));
  const rec: StepRecord = {
    id: scope.prefix + step.id,
    label: outputLabel(step, scope, res),
    type: step.type,
    visit,
    startedAt: startedAt.toISOString(),
    durationMs,
    logFile,
    ...stored,
    ...(lockWait ? { lockWaitMs: lockWait } : {}),
    ...(githubWaitMs > 0 ? { githubWaitMs } : {}),
    ...(leftovers ? { leftovers } : {}),
    ...(risky ? { reliability: risky.reliability } : {}),
    ...(testRuns ? { testRuns } : {}),
    ...(testRunsMissing ? { testRunsMissing: true as const } : {}),
    ...(engine.accessFailed && !res.ok ? { accessFailed: true } : {}),
    ...(scope.prefix ? { parent: scope.prefix.slice(0, -1) } : {}),
  };
  engine.summary.history.push(rec);
  const historyIndex = engine.summary.history.length - 1;
  engine.summary.totalCostUsd += res.costUsd ?? 0;
  scope.ctx.steps[step.id] = {
    ok: res.ok,
    output: res.output,
    error: res.error ?? "",
    exit_code: res.exitCode ?? "",
    session_id: res.sessionId ?? "",
    codex_home: res.codexHome ?? "",
    agent: res.agent ?? "",
    skills_digest: res.skills?.digest ?? "",
    switched: res.switched ? "yes" : "",
    visit,
  };
  if (!scope.prefix) {
    try {
      const line = claimAfterResolve({ flow: engine.summary.flow, stepId: step.id, ok: res.ok, runDir: engine.summary.runDir, runId: engine.summary.runId, vars: scope.ctx.vars });
      if (line) engine.log(line);
    } catch (e) {
      engine.log(`  release commit claim failed: ${(e as Error).message}`);
    }
    for (const held of releaseHeldRepairs({ stepId: step.id, output: res.output ?? "", vars: scope.ctx.vars })) recordRepair(held);
    const merge = hotfixMergeRepair({ hotfix: engine.hotfix, stepId: step.id, ok: res.ok, output: res.output ?? "", runId: engine.summary.runId, visit, at: rec.startedAt, vars: scope.ctx.vars });
    if (merge) recordRepair(merge);
    const faked = testValuesRepair({ stepId: step.id, ok: res.ok, output: res.output ?? "", history: engine.summary.history.slice(0, historyIndex), runDir: engine.summary.runDir, runId: engine.summary.runId, vars: scope.ctx.vars });
    if (faked) recordRepair(faked);
    const tree = conflictTreeRepair({ stepId: step.id, ok: res.ok, output: res.output ?? "", runId: engine.summary.runId, visit, at: rec.startedAt, vars: scope.ctx.vars });
    if (tree) recordRepair(tree);
    const loop = developLoopRepair({ stepId: step.id, ok: res.ok, output: res.output ?? "", runId: engine.summary.runId, visit, at: rec.startedAt, vars: scope.ctx.vars });
    if (loop) {
      recordRepair(loop);
      // wait_quiet_develop repeats its stop until it sees that the stop was recorded. Only a stop that is in the repair log
      // (written now, or before) is acknowledged: a stop that could not be recorded stays pending, and the next run repeats it.
      if (loop.result === "failed" && repairRecorded(loop)) {
        try {
          writeFileSync(join(engine.summary.runDir, "develop-stop-recorded"), "");
        } catch (e) {
          engine.log(`  could not note that the stop was recorded: ${(e as Error).message}`);
        }
      }
    }
  }
  const outputs = readRunOutputs(engine.summary.runDir, engine.log);
  if (outputs) engine.summary.outputs = { ...engine.summary.outputs, ...outputs };
  const decided = readDecidedQuestions(engine.summary.runDir, engine.log);
  if (decided?.length) engine.summary.decidedQuestions = decided;
  const points = planPointsAfter(engine.summary.planPoints, { stepId: step.id, type: step.type, topLevel: !scope.prefix, ok: res.ok, output: res.output ?? "" });
  if (points) engine.summary.planPoints = points;
  else delete engine.summary.planPoints;
  engine.save();
  if (leftovers) removeLeftovers(reports); // saved in the record now
  if (lockWait !== undefined) removeLockWaits(reports);
  if (risky) removeRiskyReport(engine.summary.runDir); // after the save: the record holds what the report said
  if (testRuns || testRunsMissing) removeTestRuns(reports);
  const identity = stepIdentity(step, scope.prefix, visit);
  let daily: number | undefined;
  try {
    daily = engine.dailyCostUsd?.();
  } catch {
    daily = undefined;
  }
  // A process step counts only the final attempt's process time (no setup, no retries); a shell step counts what it printed, also when the call was rejected.
  const measured = step.type === "claude" || step.type === "shell";
  // step.after is asked before the step's end is recorded: an enforced deny can still turn the step into a failed one.
  const after = engine.policy?.at(
    "step.after",
    {
      repository: repositoryFact(scope.ctx.vars),
      step: step.id,
      outputBytes: step.type === "shell" && meter?.printedBytes !== undefined ? meter.printedBytes : Buffer.byteLength(res.output ?? "", "utf8"),
      // the wait for a test slot does not count against a step's limit (see slot-waits.ts)
      elapsedMs: Math.max(0, Math.round(measured ? (meter?.ms ?? 0) - (meter?.slotWaitMs ?? 0) : rec.durationMs)),
      stepCostUsd: res.costUsd ?? 0,
      runCostUsd: engine.summary.totalCostUsd,
      dailyCostUsd: daily,
      paths,
      contextUncited: stepContextUncited({ summary: engine.summary, step, topLevel: !scope.prefix, output: res.output }),
    },
    identity,
  );
  if (after?.denied) {
    const reason = refuseByPolicy(engine, identity, after.denied).error!;
    rec.error = res.ok || !rec.error ? reason : `${rec.error}; ${reason}`;
    rec.ok = false;
    rec.accessFailed = true;
    delete rec.held;
    delete rec.limited;
    scope.ctx.steps[step.id]!.ok = false;
    scope.ctx.steps[step.id]!.error = rec.error;
    engine.save();
  }
  // A push or pull request the autonomy level refused (noted by the hook or a tool) fails the step, also when the step swallowed the exit code.
  const logged = drainPushLog(pushLogFile(engine.summary.runDir, scope.prefix + step.id, visit));
  const refusedLine = logged.find((p) => p.refused);
  const autonomy = refusedLine ? autonomyStop(engine, identity, refusedLine.refused === "push" ? "push" : "pull-request") : undefined;
  if (autonomy) {
    rec.error = autonomy.error;
    rec.ok = false;
    delete rec.held;
    delete rec.limited;
    scope.ctx.steps[step.id]!.ok = false;
    scope.ctx.steps[step.id]!.error = rec.error;
    engine.save();
  }
  if (!rec.ok) dropOldRefusal(engine.summary, identity);
  // #2109: the image of the run container (agent steps only; the recorder leaves it out of other steps); an API-backed step is named as the evidence format reads it
  engine.evidence?.stepEnded(rec, {
    ...(engine.container && engine.summary.containerImage ? { containerImage: engine.summary.containerImage.id } : {}),
    ...(rec.agent?.startsWith("api:") ? { target: evidenceTarget(rec.agent, engine.config) } : {}),
  });
  if (risky) finishRiskyStep(engine); // the note goes only once the end event is written
  if (!scope.prefix) deliveryAfterStep(engine);
  const pushed = logged.filter((p) => !p.refused); // nothing was pushed for a refused line
  engine.policy?.pushes(identity, pushed);
  for (const p of pushed) {
    emitLiveTelemetry("delivery", "delivery.push_attempted", {
      runId: engine.summary.runId,
      step: identity,
      ...(p.repository && RepositorySchema.safeParse(p.repository).success ? { repository: p.repository } : {}),
      ...(GitIdentitySchema.shape.branch.safeParse(p.branch).success ? { branch: p.branch } : {}),
    });
  }
  if (res.slotWaitMs) engine.log(`    · ${waitedLine(res.slotWaitMs)}`);
  if (rec.lockWaitMs) engine.log(`    · ${lockWaitLine(rec.lockWaitMs)}`);
  if (rec.githubWaitMs && rec.githubWaitMs >= 1000) engine.log(`    · waited ${slotWaitText(rec.githubWaitMs)} for the tests on GitHub`);
  const left = leftovers ? leftovers.stopped - (leftovers.atLimit ?? 0) : 0;
  if (left > 0) engine.log(`    · the tests left ${left} process(es) behind — stopped (${leftovers!.programs.join(", ")})`);
  // the usage event of the step (once per history record; it never throws into the run)
  try {
    emitUsage(stepFinishedEvent(engine.summary, rec, historyIndex, engine.config));
  } catch {
    /* usage is best effort */
  }
  // the measures of the step (best effort: never throws into the run)
  recordStepStat(stepStatOf(engine.summary, rec, meter), { onError: (m) => engine.log(`  ${m}`) });
  const secs =(rec.durationMs / 1000).toFixed(1);
  const tok = res.tokens ? `, ${Math.round((res.tokens.input + res.tokens.output) / 1000)}k tok` : "";
  engine.log(`${rec.ok ? "✔" : "✘"} ${rec.id} (${secs}s${res.costUsd ? `, $${res.costUsd.toFixed(4)}` : ""}${tok})${rec.error ? ` — ${rec.error}` : ""}`);
  return rec;
}

/**
 * Where the pre-push hook logs the pushes of this visit of a step (FACTORY_PUSH_LOG). Undefined without policy packs,
 * unless telemetry is on and the protected-branch/secret-scan hook is installed anyway; the hook is never installed for this.
 * Also undefined when the folder can't be made.
 */
export function pushLogFor(engine: Engine, scope: Scope, step: Pick<Step, "id">, visit: number): string | undefined {
  const hook = engine.config.protected_branches.length > 0 || engine.config.secret_scan;
  const noPush = engine.summary ? autonomyRefuses(autonomyOfRun(engine.summary), "push") : false;
  if (!engine.policy && !noPush && !(telemetryEnabled() && hook)) return undefined;
  const file = pushLogFile(engine.summary.runDir, scope.prefix + step.id, visit);
  try {
    mkdirSync(dirname(file), { recursive: true });
  } catch {
    return undefined; // pushes are then not observed; the step runs as before
  }
  return file;
}

/**
 * The folder where test-slot records the waits of this try of a step (FACTORY_TEST_SLOT_WAIT_DIR), made fresh,
 * with the most time that may be left out of the step's limit. Undefined when the folder can't be made: the step then
 * runs as before, its limit counting every second.
 */
export function slotWaitsFor(engine: Pick<Engine, "summary">, logFile: string): SlotWaitWatch | undefined {
  const root = join(engine.summary.runDir, SLOT_WAITS_DIR);
  const dir = slotWaitDirOf(engine.summary.runDir, logFile);
  try {
    mkdirSync(root, { recursive: true });
    ownDir(root);
    clearForNewTry(dir);
    ownDir(dir);
  } catch {
    return undefined;
  }
  return { dir, maxExtraMs: slotWaitLimitMs() };
}

/** A visit of a step begins: the evidence event, then the policy question for `step.before`. Every step visit passes here. */
export function beginStep(engine: Engine, scope: Scope, step: Pick<Step, "id" | "type"> & { sandbox?: boolean }, identity: StepIdentity): PolicyAnswer | undefined {
  engine.evidence?.stepStarted(identity);
  return engine.policy?.at("step.before", { repository: repositoryFact(scope.ctx.vars), step: step.id, sandboxed: shellSandboxed(engine, scope, step) }, identity);
}

const stepAt = (step: StepIdentity) => ({ step: `${step.parent ? `${step.parent}/` : ""}${step.id}`, visit: step.visit });
const noteRefusal = (summary: RunSummary, record: RunSummary["refused"]): void => {
  if (record) summary.refused = record;
};

/**
 * A step that failed for another reason ends the refusal of an earlier step (its `on_failure` path went on and failed
 * elsewhere): the run is then not a refused run.
 */
function dropOldRefusal(summary: RunSummary, step: StepIdentity): void {
  const r = summary.refused;
  if (!r) return;
  const at = stepAt(step);
  if (!(r.step === at.step && r.visit === at.visit) && !r.step?.startsWith(`${at.step}/`)) delete summary.refused;
}

/** A mandatory policy cannot be used at a privileged boundary: the step is refused and the run ends there (`on_failure` is not followed). */
export function refuseByPolicy(engine: Engine, step: StepIdentity, denied: PolicyDenied): StepResult {
  engine.accessFailed = true;
  if (engine.summary) noteRefusal(engine.summary, policyRecord(engine.summary, denied, engine.config, stepAt(step)));
  if (denied.denial) engine.evidence?.stepDenied(step, denied.denial);
  engine.log(`    ! ${denied.reason}`);
  return { ok: false, output: denied.reason, error: denied.reason };
}

/**
 * The autonomy level of the run (worked out at the start and again on each resume) does not allow this action: the step fails with a
 * fixed sentence and the denial goes into the evidence. Undefined when the action is allowed. Unlike `refuseByPolicy` it does not
 * stop the run: the flow's own `on_failure` path runs.
 */
export function autonomyStop(engine: Pick<Engine, "summary" | "log" | "evidence"> & Partial<Pick<Engine, "config">>, step: StepIdentity, action: AutonomyAction): StepResult | undefined {
  const level = autonomyOfRun(engine.summary);
  if (!autonomyRefuses(level, action)) return undefined;
  const sentence = autonomyRefusal(level, action);
  const cmd = action === "push" || action === "pull-request" ? raiseCommand(engine.summary ?? {}, engine.config ? platformHostOf(engine.config, engine.summary?.vars?.github_repo)?.host : undefined) : undefined;
  const reason = cmd ? `${sentence}: ${cmd}, then approve it and resume this run` : sentence;
  engine.evidence?.stepDenied(step, { kind: "policy", policy: AUTONOMY_POLICY, reasonCode: AUTONOMY_DENIED });
  if (engine.summary) noteRefusal(engine.summary, autonomyRecord(engine.summary, action, stepAt(step)));
  engine.log(`    ! ${reason}`);
  return { ok: false, output: reason, error: reason };
}

/** An enforced policy refused the run itself (run.start, run.complete): logged and recorded as a step.denied without a step. Returns the reason. */
export function refuseRunByPolicy(to: Pick<Engine, "log" | "evidence">, denied: PolicyDenied, run?: { summary: RunSummary; config: Config }): string {
  if (run) noteRefusal(run.summary, policyRecord(run.summary, denied, run.config));
  if (denied.denial) to.evidence?.runDenied(denied.denial);
  to.log(`! ${denied.reason}`);
  return denied.reason;
}

/** Log file of the step that runs after `historyLength` finished steps. */
export function stepLogFile(logsDir: string, historyLength: number, id: string): string {
  return join(logsDir, `${String(historyLength + 1).padStart(3, "0")}-${id.replace(/\//g, "__")}.log`);
}

/**
 * The log file of a new visit of a step, main loop or parallel child alike. The visit starts clean: a resume after a crash
 * reuses the folder, so a lock wait a crashed attempt left there is removed before it can count.
 */
export function newLogFile(engine: Engine, id: string): string {
  const file = stepLogFile(engine.logsDir, engine.summary.history.length, id);
  removeLockWaits(slotWaitDirOf(engine.summary.runDir, file));
  return file;
}

/**
 * The helper may take its budget (2900 s) plus the clean-up (300 s) of tools/github-ci.mjs, plus 300 s for one call that overruns.
 * It stays under the one hour that the GitHub App token lives, so the deletion and the report still hold a valid token.
 * A test ties it to BUDGET_SEC and CLEANUP_SEC of the tool.
 */
export const GITHUB_HELPER_TIMEOUT_SEC = 3500;

/**
 * The trusted step that asks GitHub for the tests of `step`. A step whose text names GITHUB_TESTS_RESULT hands the answer to
 * its test command (#1689), so the helper then also answers for a command that would otherwise use GitHub itself.
 */
export function githubHelperStep(step: Step): Step {
  const handoff = step.type === "shell" && step.run.includes("GITHUB_TESTS_RESULT") ? " --handoff" : "";
  return { id: `${step.id}__github`, type: "shell", repo_access: true, timeout_sec: GITHUB_HELPER_TIMEOUT_SEC, run: `node "$FACTORY_TOOLS/github-ci.mjs" run "{{run.dir}}"${handoff}` } as Step;
}

/**
 * A test step with `github_tests: true` (#1548): before it runs, a small trusted step gets the committed code tested by the
 * repository's GitHub Actions and writes github-tests.json into the run folder. The helper is the only code that holds the
 * repository's sign-in (in the GitHub container of a run container); the test step itself, which runs the repository's own
 * code, never does, and only reads the file. Anything that goes wrong here is no answer: the step then runs the tests itself.
 */
export async function githubTestsBefore(step: Step, scope: Scope, engine: Engine, logFile: string, meter?: ProcessMeter): Promise<void> {
  const off = /^(no|off|false)$/i.test(scope.ctx.vars.github_tests ?? "");
  if (off || !scope.ctx.vars.github_repo) return;
  // "unless_quick": a story's own test steps run only the quick tests when quick_test_cmd is set; the full suite on GitHub would cost more.
  if (step.type === "shell" && step.github_tests === "unless_quick" && !/^(|off|no|none)$/i.test((scope.ctx.vars.quick_test_cmd ?? "").trim())) return;
  const helper = githubHelperStep(step);
  // Only a step that can sign in: a refusal would end the run, and here it only means that GitHub is not asked.
  const access = stepRepoAccess(helper, scope.depth, scope.flow.name, engine.summary, scope.ctx.vars, engine.config);
  if ((access?.kind !== "token" && access?.kind !== "app") || (access.kind === "token" && access.gitOnly)) {
    engine.log(`    · ${step.id}: the tests do not run on GitHub (no sign-in for the repository); they run here`);
    return;
  }
  const failedBefore = engine.accessFailed;
  try {
    const r = await timeGithubHelper(engine, logFile, () => executeStep(helper, scope, engine, logFile.replace(/\.log$/, "-github.log"), meter));
    engine.log(`    · ${step.id}: ${r.ok ? "GitHub was asked for the tests" : "GitHub could not be asked; the tests run here"}`);
  } catch (e) {
    engine.log(`    · ${step.id}: GitHub could not be asked (${e instanceof Error ? e.message : String(e)}); the tests run here`);
  } finally {
    engine.accessFailed = failedBefore;
  }
}

/**
 * Runs the github_tests helper and adds the time it took (also when it fails) to the wait of the test step's log file (#2177).
 * The clock is read through `now`, so a test can drive it with a fake clock.
 */
export async function timeGithubHelper<T>(engine: Pick<Engine, "githubWaits">, logFile: string, run: () => Promise<T>, now: () => number = Date.now): Promise<T> {
  const began = now();
  try {
    return await run();
  } finally {
    addGithubWait(engine, logFile, now() - began);
  }
}

/** Adds the time (ms) the github_tests helper ran to the entry of a step's log file. Zero, negative and non-finite values are ignored. */
export function addGithubWait(engine: Pick<Engine, "githubWaits">, logFile: string, ms: number): void {
  if (!Number.isFinite(ms) || ms <= 0) return;
  const map = (engine.githubWaits ??= new Map<string, number>());
  map.set(logFile, (map.get(logFile) ?? 0) + Math.round(ms));
}

/** The read paths of a sandboxed step: the admin's own, and the CA file of a code platform host (#2007) so that git can read it. */
function caRead(userRead: string[] | undefined, caFile: string | undefined): string[] | undefined {
  if (!caFile) return userRead;
  return [...(userRead ?? []), caFile];
}

/** The branches of a `parallel` step: together, or one after another. */
async function runParallel<T>(branches: (() => Promise<T>)[], oneByOne: boolean): Promise<T[]> {
  if (!oneByOne) return Promise.all(branches.map((b) => b()));
  const out: T[] = [];
  for (const b of branches) out.push(await b());
  return out;
}

const heavyLimit = (engine: Engine) => ({ slots: heavySteps, limit: engine.config.containers.heavy_steps });

/** The built-in steps that only wait: for the merge turn (#1590), or for develop to move (#1972). */
const TURN_WAITS: ReadonlySet<string> = new Set(["wait_develop", "wait_back", "wait_develop_move", "merge_approval_turn", "backmerge_approval_turn"]);

/**
 * A step that only waits for the merge turn takes no place for heavy steps: the run that holds the turn may need that very
 * place to test and push, and neither would ever go on.
 */
export function waitsForTurn(step: Pick<Step, "id">, scope: Pick<Scope, "depth" | "flow">): boolean {
  return scope.depth === 0 && scope.flow.name === "issue-gitflow" && TURN_WAITS.has(step.id);
}

/**
 * A shell step in a run container whose token is an App's takes a place for heavy steps before it runs (the token lives one
 * hour). A turn wait takes none, here as in executeStep's other path (#1972).
 */
export function takesAppPlaceFirst(step: Pick<Step, "id">, scope: Pick<Scope, "depth" | "flow">, appToken: boolean): boolean {
  return appToken && !waitsForTurn(step, scope);
}

/**
 * Execute a claude, shell, parallel or flow step (approvals are handled by the loop). `placed`: the step already holds its
 * place for heavy steps (only this function passes it).
 */
export async function executeStep(step: Step, scope: Scope, engine: Engine, logFile: string, meter?: ProcessMeter, placed = false): Promise<StepResult> {
  const d = scope.flow.defaults;
  const timeoutSec = step.timeout_sec ?? d.timeout_sec;
  const timeoutMs = timeoutSec ? timeoutSec * 1000 : undefined;
  const { ctx } = scope;
  ctx.run.history = historySummary(engine.summary);

  switch (step.type) {
    case "claude":
      return runAgentStep(step, scope, engine, logFile, timeoutMs, meter);

    case "shell": {
      // First, before this step takes a place for heavy steps: the helper is a step of its own that needs one too.
      if (!placed && step.github_tests) await githubTestsBefore(step, scope, engine, logFile, meter);
      // The App's token lives one hour from when it is made: a step that gets one waits for its place for heavy steps first.
      const appToken = !placed && engine.container !== undefined && !wantsReleaseSignIn(step, scope.depth, scope.flow.name, ctx.vars) && stepRepoAccess(step, scope.depth, scope.flow.name, engine.summary, ctx.vars, engine.config)?.kind === "app";
      if (takesAppPlaceFirst(step, scope, appToken)) {
        // While it waits, the run is not held by a restart (safe-restart reads isPlaceWaiting); once the place is granted the step is held again.
        const runId = engine.summary.runId;
        const cancelled = (): StepResult => ({ ok: false, output: "", error: "cancelled" });
        markPlaceWait(runId, true);
        try {
          return await withHeavySlot(
            heavyLimit(engine),
            { logFile, signal: engine.signal },
            () => {
              markPlaceWait(runId, false);
              return executeStep(step, scope, engine, logFile, meter, true);
            },
            cancelled,
          );
        } finally {
          markPlaceWait(runId, false);
        }
      }
      // a step with its own Docker image needs the host's Docker, which a run container does not have: it fails at once
      const own = containerStepRefusal({ type: step.type, sandbox: step.sandbox }, shellImage(scope, engine), Boolean(engine.container));
      if (own) return { ok: false, output: own, error: own };
      // A step that works in the repository with a sign-in is refused below plan-only, before any credential is looked up.
      if (wantsRepoAccess(step, scope.depth, scope.flow.name, engine.summary.source)) {
        const stopped = autonomyStop(engine, stepIdentity(step, scope.prefix, scope.visits[step.id] ?? 1), "repo-access");
        if (stopped) return stopped;
      }
      // a risky check owns the one report of the run from here until its record is saved (#1128)
      const unclaimed = claimRiskyReport(engine, scope, step, logFile);
      if (unclaimed) return { ok: false, output: "", error: unclaimed };
      // a team's run (#785) is always held by the OS sandbox: the Docker image is not used there
      const held = heldWorkspace(engine.summary.workspace);
      const configured = shellImage(scope, engine);
      const image = held || engine.container ? undefined : configured;
      if (held && step.sandbox && configured) engine.log(`    · ${step.id}: a team's run does not use the Docker image; the step runs in the OS sandbox`);
      else if (step.sandbox && !image && !held && !engine.container) engine.log(`    ⚠ ${step.id}: not sandboxed (no sandbox.docker_image configured)`);
      const env = stepEnv(scope, engine, step);
      const envStop = envStopFile(engine.summary.runDir, logFile);
      clearEnvStop(envStop);
      env.FACTORY_ENV_STOP_FILE = envStop;
      // Only a step that signs (#1819) sees the switch: an inherited value is removed from every other shell step.
      Object.assign(env, { FACTORY_SIGNING: undefined, SCF_SIGNING: undefined, FACTORY_REQUIRE_SIGNED: undefined, SCF_REQUIRE_SIGNED: undefined });
      // Only the security-learning steps of the built-in release-daily get the channel of #1987; an inherited value is removed everywhere else.
      Object.assign(env, SECURITY_NAMES_OFF);
      // The stored token of the repository, looked up now, only for a step with repo_access (or the old grant by name).
      // The release sign-in (#1688) takes its place for release_pr of the built-in release-daily: the owner's token, or a refusal.
      // On a code platform host (#2007) the release sign-in is not used: the step signs in with the owner's record on that host.
      const release = platformHostOf(engine.config, ctx.vars.github_repo) ? undefined : releaseSignInAccess(step, scope.depth, scope.flow, engine.summary, ctx.vars);
      const access = release ?? stepRepoAccess(step, scope.depth, scope.flow.name, engine.summary, ctx.vars, engine.config);
      // A step that cannot sign in ends the run there: `on_failure` is not followed.
      const refuse = (reason: string): StepResult => {
        engine.accessFailed = true;
        return { ok: false, output: reason, error: reason };
      };
      if (access?.kind === "refused") {
        if (access.detail) engine.log(`    ! ${step.id}: the stored ${access.reason === KEY_UNREADABLE ? "deploy key" : "token"} could not be read: ${access.detail}`);
        return refuse(access.reason);
      }
      // On a code platform host (#2007) every step is isolated, and no signing key of a GitHub namesake is ever read.
      const hostedPlatform = platformHostOf(engine.config, ctx.vars.github_repo) !== undefined;
      // The repository's signing key (#1819), only for a step marked `sign`; a key that cannot be used stops the run before the script.
      if (hostedPlatform && step.sign === true) return refuse(PLATFORM_HOST_NO_SIGNING);
      const signing = step.sign === true ? signingFor(engine.summary.owner, ctx.vars.github_repo) : SIGNING_OFF;
      const signStop = signRefusal(signing, { container: Boolean(engine.container), dockerImage: Boolean(step.sandbox && image) });
      if (signStop) return refuse(signStop);
      // A step of an isolated run never sees the machine's login or the bot's token (see isolation.ts).
      const holds = access?.kind === "token" || access?.kind === "app" || access?.kind === "key";
      // A step on a code platform host is always isolated (#2007): the machine's GitHub credentials never reach it, sign-in or not.
      const iso = stepIsolation(engine, ctx.vars, holds || hostedPlatform);
      if (iso && "refused" in iso) return refuse(iso.refused);
      // The step works in the repository's checkout, with a sign-in or without one (policy: a mandatory policy that cannot be used stops it).
      const identity = stepIdentity(step, scope.prefix, scope.visits[step.id] ?? 1);
      const asked = engine.policy?.repository(identity, {
        repository: repositoryFact(ctx.vars),
        step: step.id,
        credential: holds ? "repository" : !iso ? "machine" : "none",
        isolated: Boolean(iso),
      });
      if (asked?.denied) return refuseByPolicy(engine, identity, asked.denied);
      // The code platform of the step's repository (#1876): a platform no plugin supplies refuses a step with repo_access before any
      // channel or gh call; a plugin platform gives the step its code platform's name and, on the host, a request folder of its own.
      let plat: PlatformEnv;
      try {
        plat = platformStepEnv(engine, scope, step, { contained: Boolean(step.sandbox && image) });
      } catch (e) {
        return refuse(e instanceof Error ? e.message : "the request folder of the step could not be made");
      }
      if (plat.refuse) return refuse(plat.refuse);
      Object.assign(env, plat.env);
      const pushLog = pushLogFor(engine, scope, step, scope.visits[step.id] ?? 1);
      if (pushLog) env.FACTORY_PUSH_LOG = pushLog;
      if (!iso) Object.assign(env, await engine.botEnv()); // nothing is made yet, so a throw leaves nothing behind
      // The SonarQube grant (#1224): only the step sonar_scan of the unchanged built-in release-daily, at the top level.
      const sonar = await sonarStepEnv(step, scope.depth, scope.flow, engine.summary, engine.config, engine.log);
      if (sonar) Object.assign(env, sonar);
      // The AI sign-in of the skill measurement (#2137): only the steps screen and measure of the unchanged built-in skill-write.
      const measure = skillMeasureSignIn(step, scope.depth, scope.flow, engine.summary, engine.config, Boolean(engine.container), engine.log);
      if (measure && "refused" in measure) return { ok: false, output: measure.refused, error: measure.refused };
      if (measure) Object.assign(env, measure.env);
      // The release hold (#1536): the built-in step sonar_draft gets the switch and the scan records as a file of the run folder.
      const hold = sonarHoldBefore(step, scope.depth, scope.flow, engine.summary, engine.config, engine.summary.runDir, engine.log);
      // The GitHub App: a new token limited to this repository, for this step only (never stored).
      let tokenAccess = access?.kind === "token" ? access : undefined;
      let appExpires: number | undefined;
      if (access?.kind === "app") {
        const t = await appTokenAccess(access, engine.config);
        if (!t.ok) return refuse(t.reason);
        tokenAccess = { kind: "token", token: t.token, url: access.url, username: "x-access-token" };
        appExpires = t.expires;
      }
      if (tokenAccess?.gitOnly && engine.container) return refuse(PLATFORM_HOST_NO_CONTAINER);
      // only a sandboxed step runs in the Docker image (the launch below): a plain step on the host reads the CA file itself
      if (tokenAccess?.gitOnly && tokenAccess.caFile && step.sandbox && image) return refuse(PLATFORM_CA_IN_IMAGE);
      const keyAccess = access?.kind === "key" ? access : undefined;
      const refinement = isRefinementRun(engine.summary.source);
      const ghDir = iso ? ghConfigDir() : undefined;
      const runDir = engine.summary.runDir;
      let readEnv: Record<string, string | undefined> = {};
      let marker = "";
      if (iso) Object.assign(env, isolationEnv(env, engine.config, ghDir!, iso.who));
      if (tokenAccess) readEnv = repoTokenEnv(tokenAccess, env, ghDir);
      if (keyAccess) {
        try {
          ({ env: readEnv, marker } = prepareKeyStep(keyAccess, runDir, env, ghDir));
        } catch {
          removeSignInDir(runDir);
          if (ghDir) removeGhConfigDir(ghDir);
          return refuse(KEY_NOT_READY);
        }
      }
      Object.assign(env, readEnv);
      const signs = signing.kind === "on";
      // The local mirror of this repository for this owner and credential (#1325): an id the tool turns into a folder; undefined removes an inherited one.
      const mirror = stepMirror({ owner: engine.summary.owner, githubRepo: ctx.vars.github_repo, access: tokenAccess?.gitOnly ? undefined : access, held, contained: Boolean(step.sandbox && image) });
      delete env.FACTORY_MIRROR_ID;
      if (mirror) env.FACTORY_MIRROR_ID = mirror.id;
      const readNames = Object.keys(readEnv).filter((k) => readEnv[k] !== undefined);
      // the git config entries stay whole in a container, and an isolated step keeps its commit name there
      const count = readNames.includes("GIT_CONFIG_COUNT") ? Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10) || 0 : 0;
      const dockerEnv = [...readNames];
      for (let i = 0; i < count; i++) for (const k of ["GIT_CONFIG_KEY_" + i, "GIT_CONFIG_VALUE_" + i]) if (env[k] !== undefined && !dockerEnv.includes(k)) dockerEnv.push(k);
      if (iso) for (const k of IDENTITY_VARS) if (!dockerEnv.includes(k)) dockerEnv.push(k);
      // The push exception is a one-time token that only this step gets (see grantPush), not a plain name.
      const grant = env.FACTORY_PUSH_ALLOW ? grantPush(env.FACTORY_PUSH_ALLOW) : undefined;
      if (grant) Object.assign(env, grant.env);
      // A step of a user's run gets only the short environment, not the server's (see short-env.ts).
      const short = shortEnvRun(engine.summary.owner, engine.summary.workspace);
      // The signing key (#1819) is written last, just before the step's own try: nothing that can throw comes after it.
      if (signing.kind === "on") {
        try {
          Object.assign(env, prepareSignStep(signing, runDir, env).env);
          engine.log(`    · ${step.id}: commits and tags of this step are signed`);
        } catch (e) {
          grant?.revoke();
          // the key goes first, and the run stops when the folder cannot be removed
          const signGone = removeSignDir(runDir);
          const allGone = removeSignInDir(runDir);
          if (ghDir) removeGhConfigDir(ghDir);
          if (!signGone || !allGone) return refuse(SIGN_NOT_REMOVED);
          return refuse(e instanceof SigningError ? e.message : SIGN_NOT_READY);
        }
      }
      let r: Awaited<ReturnType<typeof runShell>> | undefined;
      let thrown: unknown;
      let gone = true;
      let signGone = true;
      let noGh = false;
      let egress: Egress | undefined;
      let sandbox: StepSandbox | undefined;
      let launch: ScannerLaunch | undefined;
      let channel: PlatformChannel | undefined;
      let platformProblem: string | undefined;
      let securityChannel: PlatformChannel | undefined;
      let securityProblem: string | undefined;
      try {
        // A shell step of a user's or a team's run is held in an OS sandbox (a user's step in a Docker image is held by the container).
        // in a run container the container holds the step: no OS sandbox and none of its refusals
        const sb = engine.container ? "off" : runSandbox(engine.summary, engine.config);
        if (typeof sb === "object") throw new Error(sb.refused);
        const boxed = held || (short && wrapsStep(sb, step.sandbox ? image : undefined));
        const stepEnvVars = short ? shortEnv(env, engine.config) : env;
        // the security-learning steps of a sandboxed run ask the engine for the store work (#1987): a request folder of their own
        const secReq = boxed && securityChannelStep(step, scope.depth, scope.flow) ? securityStepEnv(engine) : undefined;
        if (secReq) Object.assign(stepEnvVars, secReq.env);
        let sandboxProfileText: string | undefined;
        if (boxed) {
          Object.assign(stepEnvVars, sandboxHomeEnv(runDir));
          // the learnings folder is made here: the step may write the file but not move or remove its folder
          if (env.FACTORY_LEARNINGS_FILE) mkdirSync(dirname(env.FACTORY_LEARNINGS_FILE), { recursive: true });
          const team: Partial<Pick<SandboxPaths, "network" | "shared" | "slots">> = {};
          // The sandbox denies Unix sockets, so the engine starts the scanner container itself (#1352); the step only asks it to.
          if (sonar && sonarLaunchWanted(sonar) && engine.summary.workdir) {
            try {
              launch = await startScannerLaunch({
                projectDir: engine.summary.workdir, url: sonar.FOUNDRY_SONAR_URL, projectKey: sonar.FOUNDRY_SONAR_PROJECT, image: sonar.FOUNDRY_SONAR_IMAGE,
                token: sonar.FOUNDRY_SONAR_TOKEN, runId: engine.summary.runId, signal: engine.signal, log: engine.log,
              });
              Object.assign(stepEnvVars, launch.env);
            } catch {
              engine.log(`    · ${step.id}: the engine could not start the scanner launch`);
            }
          }
          if (held) {
            // a team's step reaches the network only through its own proxy, and has its workspace's cache and test slots (#785)
            const ws = engine.summary.workspace!;
            const cache = workspaceCacheEnv(ws, stepEnvVars);
            egress = await startEgress(shellHosts(ws));
            Object.assign(stepEnvVars, proxyEnv(egress.port, stepEnvVars, launch ? ["127.0.0.1"] : []), cache.env);
            if (keyAccess && stepEnvVars.GIT_SSH_COMMAND) stepEnvVars.GIT_SSH_COMMAND += ` -o ${sshProxyOption(egress.port)}`;
            Object.assign(team, { network: { proxyPort: egress.port, localPorts: [] }, shared: [cache.dir], slots: workspaceSlotsDir(engine.runsDir, ws) });
          }
          sandbox = await openStepSandbox(
            stepSandboxPaths({ runDir, learnings: env.FACTORY_LEARNINGS_FILE ?? "", ghDir, claudeBin: engine.claudeBin, codexBin: engine.codexBin, userRead: caRead(held ? undefined : engine.config.sandbox.user_read, tokenAccess?.caFile), runsDir: engine.runsDir, lockDir: lockRoot(engine.summary.workspace), mirrorDir: mirror?.dir, platformRequestsOwn: plat.own, securityRequestsOwn: secReq?.own, ...(launch ? { enginePorts: [launch.port] } : {}), ...team }),
          );
          sandboxProfileText = stepProfile(sandbox.paths);
        }
        // The step's folder holds its test run records and the waits of test-slot. A container gets it mounted for the records;
        // its waits still count against the time limit.
        const contained = Boolean(step.sandbox && image);
        const stepDir = slotWaitsFor(engine, logFile);
        const slotWaits = contained ? undefined : stepDir;
        if (stepDir) stepEnvVars.FACTORY_TEST_SLOT_WAIT_DIR = stepDir.dir;
        else (engine.unrecordedTests ??= new Set()).add(logFile);
        if (slotWaits) {
          // what the tests leave running is stopped when they end; a script's own track file wins
          stepEnvVars.FACTORY_TEST_SLOT_TRACK_FILE ??= join(slotWaits.dir, TRACK_FILE_NAME);
        } else if (step.run.includes("test-slot")) {
          engine.log(`    · ${step.id}: ${uncheckedLeftoversLine(step.sandbox && image ? "the step runs in a Docker container, which ends its processes itself" : "the folder for the report could not be made")}`);
        }
        const pinned = [...(tokenAccess ? [tokenAccess.token, ...(tokenAccess.caFile ? [tokenAccess.caFile] : [])] : keyAccess ? [keyAccess.key] : []), ...(signing.kind === "on" ? [signing.key] : []), ...(measure?.secrets ?? [])];
        const command: Parameters<typeof runShell>[0] = {
          slotWaits,
          command: renderTrusted(step.run, ctx, stepTypesOf(scope.flow), SHELL_TEMPLATE_ROOTS),
          cwd: engine.summary.workdir!,
          env: stepEnvVars,
          sandboxProfile: sandboxProfileText,
          priority: engine.config.governor.priority,
          cleanEnv: short,
          logFile,
          timeoutMs,
          signal: engine.signal,
          dockerImage: step.sandbox ? image : undefined,
          container: engine.container,
          heavy: engine.container && !placed && !waitsForTurn(step, scope) ? heavyLimit(engine) : undefined,
          dockerEnv,
          dockerMounts: contained && stepDir ? [{ path: stepDir.dir, writable: true }] : undefined,
          // the token or key of this step stays hidden even if the stored one is changed or removed while it runs
          pinnedSecrets: pinned.length ? pinned : undefined,
          scan: tokenAccess ? tokenRefusedScan : keyAccess ? keyRefusedScan : undefined,
          maxOutput: stepMaxOutput(step, scope.depth, scope.flow.name),
          ownGroup: Boolean(tokenAccess || keyAccess || signs),
          meter,
        };
        // a step that signs in does not run beside the AI: it gets the GitHub container of the run (#1522)
        // a step on a plugin code platform gets its request channel just before it starts (#1876); never in a container
        if (plat.own) channel = startPlatformChannel({ engine, scope, identity, logFile, own: plat.own, stepTimeoutMs: timeoutMs });
        if (secReq) securityChannel = startSecurityChannel({ engine, scope, own: secReq.own });
        if (engine.container && keyAccess) throw new Error("a deploy key cannot be used in a run container; choose a token or the GitHub App for this repository");
        if (engine.container && tokenAccess) {
          safeGitEnv(stepEnvVars);
          r = await inGithubContainer(engine.container, { repoUrl: tokenAccess.url, signal: engine.signal, log: engine.log }, (box) => runShell({ ...command, env: stepEnvVars, container: box }));
        } else r = await withTestLimits(engine.container, runsTests(step), engine.log, () => runShell(command));
      } catch (e) {
        thrown = e;
      } finally {
        // the channel first: no request is taken or carried out once the step has ended; a problem is returned after this block
        try {
          platformProblem = await channel?.stop();
        } catch {
          // stop never throws by its contract; a throw must still leave the cleanup below to run
          platformProblem = "the request channel of the step could not be stopped";
        }
        try {
          securityProblem = await securityChannel?.stop();
        } catch {
          securityProblem = "the security request channel of the step could not be stopped";
        }
        // the signing key goes first: nothing below (closing the sandbox, revoking a grant, other folders) can skip it (#1819)
        if (signs) {
          try {
            signGone = removeSignDir(runDir);
          } catch {
            signGone = false;
          }
        }
        // a step that was killed left its home folder check open: it is closed before the step's end is recorded
        const unfinished = closeHomeWatch(runDir);
        if (unfinished) {
          try {
            appendFileSync(logFile, `\n${unfinished}\n`);
          } catch {
            /* the live log still has the line */
          }
          engine.log(`    · ${unfinished}`);
        }
        const removed = await sandbox?.close();
        if (removed?.length) engine.log(`    ! ${step.id}: ${removedLine(removed)}`);
        if (launch) await launch.close();
        if (egress) {
          const refusedHosts = egress.refused();
          await egress.close();
          if (refusedHosts.length) engine.log(`    · ${step.id}: hosts refused: ${refusedHosts.join(", ")}`);
        }
        grant?.revoke();
        try {
          if (ghDir) removeGhConfigDir(ghDir);
        } finally {
          if (keyAccess) {
            noGh = ghStandInCalled(marker);
            gone = removeSignInDir(runDir);
          } else if (signs) signGone = removeSignInDir(runDir) && signGone;
        }
      }
      if (signs && !signGone) {
        engine.log(`    ! ${step.id}: the signing folder could not be removed`);
        return refuse(SIGN_NOT_REMOVED);
      }
      // A folder with the key that cannot be removed fails the step, whatever else happened.
      if (keyAccess && !gone) {
        engine.log(`    ! ${step.id}: the sign-in folder could not be removed`);
        return refuse(SIGN_IN_NOT_REMOVED);
      }
      if (thrown) throw thrown;
      if (!r) return refuse(KEY_NOT_READY);
      const channelProblem = platformProblem ?? securityProblem;
      if (channelProblem) {
        engine.log(`    ! ${step.id}: ${channelProblem}`);
        return { ok: false, output: r.output, error: channelProblem, exitCode: r.exitCode };
      }
      // A refusal on stderr fails the step even when the script goes on; on a failed step the output counts too.
      const stopped = r.error === "cancelled"; // a refusal that came before a timeout still counts
      const denied = (tokenAccess || keyAccess) && !stopped && (r.ok ? r.scanned?.stderr : r.scanned?.output) === true;
      if (noGh) return refuse(DEPLOY_KEY_NO_GH);
      if (denied) {
        const expired = appExpires !== undefined && Date.now() >= appExpires;
        const reason = release ? releaseSignInRefused(ctx.vars[RELEASE_SIGN_IN_VAR] ?? "") : keyAccess ? KEY_REFUSED_RUN : access?.kind === "app" ? (expired ? APP_TOKEN_EXPIRED : APP_REFUSED_RUN) : refinement ? TOKEN_REFUSED_REASON : TOKEN_REFUSED_RUN;
        engine.accessFailed = true;
        return { ok: false, output: r.output, error: reason, exitCode: r.exitCode, ...(r.truncated ? { oversize: true } : {}), ...(r.slotWaitMs ? { slotWaitMs: r.slotWaitMs } : {}), ...(r.pausedMs ? { pausedMs: r.pausedMs } : {}) };
      }
      const spent = shellStepCost(r.output);
      // only a command that ended with a failure code: a time limit or a cancel keeps its own reason
      const noEnv = !r.ok && r.error?.startsWith("exit code") ? readEnvStop(envStop) : undefined;
      if (hold && r.ok) sonarHoldAfter(hold, engine.summary.runDir, engine.log);
      if (sonar && r.ok) sonarScanAfter(step, engine.summary, r.output, engine.log);
      return { ok: r.ok, output: r.output, ...(noEnv ? { envFailed: true } : {}), error: noEnv ?? r.error, exitCode: r.exitCode, ...(r.dockerSharing ? { dockerSharing: true } : {}), ...(spent > 0 ? { costUsd: spent } : {}), ...(r.truncated ? { oversize: true } : {}), ...(r.slotWaitMs ? { slotWaitMs: r.slotWaitMs } : {}), ...(r.pausedMs ? { pausedMs: r.pausedMs } : {}) };
    }

    case "parallel": {
      const byId = new Map(scope.flow.steps.map((s) => [s.id, s]));
      engine.log(`  ⇉ running ${step.steps.join(", ")} in parallel`);
      // A team's steps on Linux run one after another: what a sandboxed step makes of the server's files is only removed when
      // that step ends (held-run.ts), so no other step of the run may work meanwhile.
      const oneByOne = process.platform === "linux" && !engine.container && heldWorkspace(engine.summary.workspace);
      engine.parallel = (engine.parallel ?? 0) + 1;
      const results = await runParallel(
        step.steps.map((id) => async () => {
          const sub = byId.get(id)!;
          const visit = (scope.visits[id] = (scope.visits[id] ?? 0) + 1);
          const started = new Date();
          const lf = newLogFile(engine, scope.prefix + id);
          const identity = stepIdentity(sub, scope.prefix, visit);
          const gate = await engine.stepGate?.(sub, scope, visit);
          if (engine.lost?.()) return { id, res: { ok: false, output: "", error: DRIVER_LOST } as StepResult };
          if (gate) {
            engine.nestedStop ??= gate;
            scope.visits[id] = visit - 1;
            return { id, res: { ok: false, output: "", error: gate } as StepResult };
          }
          const began = beginStep(engine, scope, sub, identity);
          const meter: ProcessMeter = {};
          let res: StepResult;
          if (began?.denied) {
            res = refuseByPolicy(engine, identity, began.denied);
          } else {
            try {
              res = await executeStep(sub, scope, engine, lf, meter);
            } catch (e) {
              res = { ok: false, output: "", error: (e as Error).message };
            }
            res = applyChecks(sub, res);
          }
          const paths = await stepAfterPaths(engine);
          if (engine.lost?.()) return { id, res };
          const rec = recordStep(sub, scope, engine, res, started, lf, visit, meter, paths);
          // a child of a parallel step is recorded like any step; the captures of one run never overlap (#1473)
          if (engine.container && sub.type !== "approval") await recordWorkspace(engine, scope.prefix + id);
          res = { ...res, ok: rec.ok, error: rec.error, held: rec.held, limited: rec.limited };
          // a step that still needs a refused command stops the run, not only this branch
          if (res.refusedCommand) {
            if (engine.nestedStop === undefined) engine.nestedProblem = { cause: "refused-command", step: scope.prefix + sub.id };
            engine.nestedStop ??= res.error ?? refusedCommandReason(sub.id, res.refusedCommand);
          }
          return { id, res };
        }),
        oneByOne,
      ).finally(() => {
        engine.parallel = (engine.parallel ?? 1) - 1;
      });
      const failed = results.filter((r) => !r.res.ok).map((r) => r.id);
      // A hold needs a person at this step; inside a parallel step it cannot be kept, so the run ends here (on_failure is not followed).
      if (results.some((r) => r.res.held)) {
        engine.accessFailed = true;
        const reason = "content held for approval inside a parallel step; run that step outside the parallel block";
        return { ok: false, output: reason, error: reason };
      }
      const noEnv = results.find((r) => !r.res.ok && r.res.envFailed);
      return {
        ok: failed.length === 0,
        output: results.map((r) => `## ${r.id}\n${r.res.output}`).join("\n\n"),
        error: failed.length ? `failed: ${failed.join(", ")}${noEnv ? ` — ${noEnv.id}: ${noEnv.res.error}` : ""}` : undefined,
        ...(noEnv ? { envFailed: true } : {}),
      };
    }

    case "flow": {
      if (scope.depth >= MAX_FLOW_DEPTH) return { ok: false, output: "", error: `sub-flows nested deeper than ${MAX_FLOW_DEPTH}` };
      const { flow } = loadFlow(step.flow, engine.summary.repo);
      const unknownConnectors = unknownFlowConnectors(flow.steps, engine.config.connectors);
      if (unknownConnectors.length > 0) return { ok: false, output: "", error: unknownConnectorsText(unknownConnectors) };
      if (flow.steps.some((s) => s.type === "approval")) {
        return { ok: false, output: "", error: `sub-flow "${flow.name}" contains approval steps; put approvals in the parent flow` };
      }
      const vars = { ...flow.vars, ...ctx.vars };
      for (const [k, v] of Object.entries(step.vars ?? {})) vars[k] = renderTrusted(v, ctx, stepTypesOf(scope.flow), SHELL_TEMPLATE_ROOTS);
      // a sub-flow cannot introduce an Enterprise host or repository (#1729): its own variables are checked as the run's are
      const hostGate = githubHostRefused(vars, engine.summary.owner, undefined, engine.summary.source, platformHostOf(engine.config, vars.github_repo)?.host);
      if (hostGate) return { ok: false, output: "", error: hostGate };
      const subScope: Scope = {
        flow,
        ctx: { ...ctx, vars, steps: {}, run: { ...ctx.run } },
        visits: {},
        prefix: `${scope.prefix}${step.id}/`,
        depth: scope.depth + 1,
      };
      engine.policy?.subFlow(subScope.prefix.slice(0, -1), flow, subScope.depth);
      engine.log(`  ↳ sub-flow ${flow.name}`);
      const r = await engine.runLoop(subScope, null);
      const ok = r.outcome === "succeeded";
      // a limit or plugin stop inside the sub-flow sets engine.nestedStop: the parent loop ends the run there, `on_failure` is not followed
      // the cause goes on to the parent step: the loop's own problem (a loop limit, say), else the inner failed step
      const problem = ok ? undefined : r.problem ?? (r.failedStep ? failureOf({ outcome: "failed", failedStep: r.failedStep, ...(r.envFailed ? { envFailed: true } : {}) }, false) : undefined);
      return { ...(!ok && r.envFailed ? { envFailed: true } : {}), ...(problem ? { problem } : {}), ok,output: r.lastOutput,error: ok ? undefined : `sub-flow ${flow.name} ${r.outcome}${r.reason ? `: ${r.reason}` : ""}` };
    }

    case "approval":
      throw new Error("approval steps are handled by the loop");
  }
}

export function applyChecks(step: Step, res: StepResult): StepResult {
  if (!res.ok) return res;
  if (step.fail_if && new RegExp(step.fail_if, "m").test(res.output)) {
    return { ...res, ok: false, error: `output matched fail_if /${step.fail_if}/` };
  }
  if (step.pass_if && !new RegExp(step.pass_if, "m").test(res.output)) {
    return { ...res, ok: false, error: `output did not match pass_if /${step.pass_if}/` };
  }
  return res;
}
