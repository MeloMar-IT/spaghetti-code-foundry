import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { endedWithoutResult } from "../errors.js";
import { agentFailureRetries, hasFailureHandler, noRetryLeft, noRetryLeftLine, ownTestRunNotStarted, pause, shellFailureRetries, shellRetryLine, stepRetryAction } from "./transient-retry.js";
import { stepAfterPaths } from "./step-facts.js";
import { repoEffectsMayHaveRun } from "./repo-requests.js";
import { clearRiskyAttempt, hasRiskyEnd, recoverRiskyStep, removeRiskyReport } from "./risky-step.js";
import { gitflowRefusal, upgradeGitflowSteps } from "./gitflow-upgrade.js";
import { listAllRepos } from "../auth/repos.js";
import { decideTechnicalFor, skillLibraryFor, type RepoSettings } from "../auth/repo-settings.js";
import { standingDecisionsEnv } from "../repos/standing-decisions.js";
import { reviewDropEnv } from "../repos/review-acceptance.js";
import { defaultOwner, isRefinementRun } from "../auth/run-owner.js";
import { nextStepEnv } from "../next-step.js";
import { loadConfig, loadRepoVars, type Config } from "../config.js";
import { factoryHome, loadFlow } from "../flow/load.js";
import { claimRunStart, workspaceHome } from "../home.js";
import { providerKeyVars, roleSpecs, runRoles } from "../agents/targets.js";
import { accountAgentsOf, aiAccountBusy, readRunAccounts } from "../agents/ai-account-env.js";
import type { AiAgent } from "../auth/ai-accounts.js";
import { closeRunBroker } from "../connectors/broker.js";
import { containerRepoVisibility, flowAgentTargets, releaseRunCredentials, runCredentials, runTools, type ContainerVisibilityDeps } from "../containers/credentials.js";
import { runEgressHosts } from "../containers/hosts.js";
import { containerRepoToken } from "./repo-broker.js";
import { CANNOT_READ, hideKeyVars, redactText, requireRedaction } from "../credentials/redact.js";
import { aiAccountIdsOf, hideAiAccounts } from "../auth/ai-accounts.js";
import { hideAiToken } from "../auth/ai-token.js";
import { hideDeployToken, hideStoredDeployToken } from "../auth/deploy-token.js";
import { stepRepoOps, type Flow, type Step } from "../flow/schema.js";
import { notifyRun } from "../notify.js";
import {
  applyChecks,
  beginStep,
  executeStep,
  newLogFile,
  recordStep,
  refuseByPolicy,
  refuseRunByPolicy,
  type ApprovalDecision,
  type Engine,
  type LoopResult,
  type Scope,
  type StepResult,
} from "./execute.js";
import { budgetFallback, budgetFallbackLine } from "./budget-fallback.js";
import { CODEX_LOGIN_NOT_RETURNED, returnCodexLogin } from "../agents/codex-login.js";
import { codexLoginReturnLine } from "../agents/codex-home.js";
import { explainFailure } from "../failure-explain.js";
import { containerServiceFailed, dependencyResumePoint, dependencyRetryDue } from "../failure.js";
import { testedDir } from "../self-update-tests.js";
import { clearPublishingMarker, releaseProvenanceAfterStep, releaseSourceRestart } from "./release-provenance.js";
import { containerReleaseTransport } from "../containers/release-copy.js";
import { RELEASE_BUILD_FLOW } from "../release/auto-build.js";
import { finalReleaseState, hotfixState, identityEnv, SKILL_WRITE_FLOW, skillPublishState, protectedBranchEnv, selfEnv, SIGN_IN_NOT_REMOVED, TOOLS_DIR } from "./guards.js";
import { heldWorkspace, stepIsolated, userAccount, workspaceRefused } from "./isolation.js";
import { containerTarget, containersSocket, type ContainerTarget } from "../containers/requests.js";
import { runDockerAllowed } from "../containers/run-docker.js";
import { reviewRulesEnv } from "../auth/review-rules.js";
import { recordRepoImageBase, repoRunImageFor } from "../containers/repo-run-image.js";
import { KeptStepUnknownError } from "../containers/kept-steps.js";
import { releaseVersion } from "../containers/run-image.js";
import { containerImageRefusal, containerRunRefusal, keepsThroughRestart, runContainersOn, socketClient, replaceRunContainer, startRunContainer, stopRunContainer, type ContainerClient, type StartDeps, type StepContainer } from "../containers/run-steps.js";
import { collectDeps, depsBeforeStep, noteContainerDeps, prepareRecorded } from "./run-deps.js";
import { DOCKER_HOLD_MS, DOCKER_SHARING_STOPPED, forgetRunHeartbeat, holdShellRetry, type HoldResult } from "../containers/heartbeats.js";

/**
 * The step of a run that was held for Docker (#1572) waits again before it runs, also after a restart: the wait ends at the stored
 * deadline. "retry" when Docker answers again, "fail" when it does not (or the container is gone), "cancelled" when the run is.
 */
function waitForDockerBeforeRetry(box: StepContainer, engine: { log: (line: string) => void; signal?: AbortSignal; summary: RunSummary }, stepId: string, prefix: string, until: string): Promise<HoldResult> {
  const deadline = Date.parse(until);
  const waitMs = Number.isFinite(deadline) ? Math.max(0, deadline - Date.now()) : 0;
  return holdShellRetry({ client: box.client, runId: box.runId, resultsDir: box.resultsDir, log: engine.log, step: prefix + stepId, retry: { attempt: engine.summary.shellRetry?.tries ?? 1, of: shellFailureRetries() }, signal: engine.signal, waitMs, everyMs: box.pollMs?.every });
}
import { sweepHeldRun } from "./held-run.js";
import { codePlatformLine, codePlatformRefused, platformHostOf } from "../code-platforms/project.js";
import { readPlainFile, runSandbox } from "./os-sandbox.js";
import { PLATFORM_HOST_NO_CONTAINER, githubHostRefused, githubReleaseTagEnv, localRepoEnv, ownerReposEnv, removeSignInDir } from "./repo-access.js";
import { subFlowHostRefused } from "./sub-flow-host.js";
import { keptStepUncollected, keptStepWaitsLine, runStepKeeper, validKeptStep } from "../containers/kept-steps.js";
import { addResume, failureOf, healerOfResume, healingAtEnd, healingOf, noteFailure, noteStart, storyKeyOf, type HealedBy, type RunHealing } from "../monitor/healing.js";
import { healingBeforeResume, healingForNewRun } from "../monitor/healing-history.js";
import { releaseReservedPlace, reserveKeptPlace } from "../agents/model-places.js";
import { lockRoot, markRunning, recoverRunBeforeRead, restartInterrupted, runAwaitsResume, RESTART_INTERRUPT, RESTART_INTERRUPTED, RESTART_PAUSE, type RestartPauseIntent, saveResumedRun, sweepRunning, unmarkRunning } from "./running.js";
import { DRIVER_LOST, takeRunDriver, type RunDriver } from "./run-driver.js";
import { isStoryRun,markRetryStart, pauseEntry, pendingRetry, retryEntry, splitAnswered, stopEntry, timeLimitAction, timeLimitHandover, timeLimitReason, timeLimitsUsed } from "./auto-retry.js";
import { recordRepair, retryRepair } from "../monitor/repair-log.js";
import { answerRoom, appendLiveLog, claimRunDir, ensureWorkspaceTestSlots, isPausedForUpdate, isStoppedCancel, listRunBriefs, loadRun, RUN_ID_RE, WORKSPACE_REMOVED, RUN_IN_ARCHIVE, isInRunsArchive, workspaceRunsDir, LOCAL_TEST_LINE, PROMOTION_REFUSED, replaceRunFile, runFile, saveRun, PROJECT_BUDGET_REASON, projectOfVars, spentToday, spentTodayBy, spentTodayByProject, runUpdatedAt, STOPPED_CANCEL_REASON, taskWithAnswers, withResume, USER_BUDGET_REASON, TASK_MAX_BYTES, type ProjectRef, type RunStatus, type RunSummary } from "./state.js";
import { outsideGateStep, outsideRequestBase, resolveGateName, type OutsideOutcome } from "./outside-gate.js";
import { approveExactCommit, prepareExactCommit, recordApprovalOutcome, verifyChange } from "../merge-approval.js";
import { gateCommands } from "../merge-scan-gate.js";
import { ranInContainer } from "../containers/workspace-record-read.js";
import { render } from "./template.js";
import { isPersonActor, type OutputClassifier } from "./untrusted.js";
import { notePersonResume } from "./person-resume.js";
import { carryDepsInContainer, carryRunSkills, markPlanCheckFailed, PLAN_CHECK_STEP } from "./plan-carry.js";
import { deliveryAfterStepInContainer } from "../delivery/write.js";
import { FINAL_CAPTURE, recordWorkspace } from "../containers/workspace-record.js";
import { endCheckRound, recordPlanChecks } from "./plan-checks.js";
import { flowSkillSource, planRunSkills, recheckRunSkills, startRunSkills } from "../skills/run-plan.js";
import { cloneStepBefore, copyInputFiles, prepareWorkspace, restoreWorkspace, type RunInputFile } from "./workspace.js";
import { contextBeforeStep, contextBeforeStepInContainer } from "./run-context.js";
import { checkedReferences, prepareReferences, referenceHold, removeReferences } from "./reference-repos.js";
import type { Actor } from "../evidence/identity.js";
import { logAutonomyProblems, recordRunAutonomy, runAutonomyAtStart, runAutonomyOnResume } from "../governance/run-autonomy.js";
import { AutonomyLevelSchema, autonomyOfRun, autonomyRefuses } from "../governance/autonomy.js";
import { dropRunEvidence, finalizeRunEvidence } from "../evidence/finalize.js";
import { gatherProvenance, startBlockProvenance, startProvenanceProbes } from "../evidence/provenance.js";
import { homeWatchEnv, recordHomeChanges } from "../test-home.js";
import { governanceCheckFailed, isProductionRun, type GovernanceDecision } from "../promotion/governance.js";
import { flowFileId } from "../promotion/flow-id.js";
import { baseFacts, loadRunPacks, repositoryFact, runPolicy, type LoadedPack, type RunPolicy } from "./policy-hooks.js";
import { issueLimitStop } from "./issue-limit.js";
import { askPluginChecks, hasPluginChecks, type CheckPoint, type PluginCheckInput } from "../plugins/checks.js";
import type { ProcessMeter } from "../steps/process.js";
import { unrecordedTestRuns } from "../steps/slot-waits.js";
import { actorOf, runHeadCommit, runRecorder, stepIdentity, SYSTEM_ACTOR, type RunRecorder } from "../evidence/record.js";
import { snapshotToolProfile } from "../tool-profile/session.js";
import { configureTelemetry } from "../telemetry/telemetry.js";
import { emitRunMeasured } from "../monitor/measures.js";
import { runEndEvents, runStartedEvent } from "../usage/events.js";
import { contractsEnv } from "../contracts/config.js";
import { emitUsage } from "../usage/hub.js";
import { knownWorkspace, workspaceForJob, workspaceSlotEnv } from "../workspaces/index.js";
import { checkedConnectorIds, DEFAULT_WORKSPACE, validWorkspaceId } from "../workspaces/list.js";
import { unknownConnectorsText, unknownFlowConnectors } from "../tool-profile/resolve.js";

export type { RunSummary, StepRecord } from "./state.js";

const DEFAULT_MAX_VISITS = 5;

interface CommonOptions {
  runsDir: string;
  claudeBin?: string;
  codexBin?: string;
  /** Tests only: the container service client and how the run container is started (default: the service's socket). */
  containerClient?: ContainerClient;
  /** Tests only: how the visibility of the run's repository is looked up for a run container (#1508). */
  containerVisibility?: ContainerVisibilityDeps;
  containerStart?: Partial<Pick<StartDeps, "readyMs" | "pollMs" | "commands" | "toolsDir" | "hooksDir" | "keptWait">>;
  /** Evals only: folders put first on the PATH of every step (a suite's fake `gh`). */
  pathPrefix?: string[];
  signal?: AbortSignal;
  /** Asked before each top-level step: a non-empty answer stops the run there with that reason (the step runs on resume). */
  stopBefore?: (stepId: string) => string | undefined;
  /** Called after `stopBefore` answered RESTART_PAUSE and run.json is saved: queues the resume. False: not saved, do not pause. */
  savePause?: (intent: RestartPauseIntent) => boolean;
  /** Called when the pause was queued but run.json could not be written: takes the queued pause back. False: it is still queued. */
  dropPause?: () => boolean;
  log?: (msg: string) => void;
  /** Called whenever run.json is written. */
  onUpdate?: (summary: RunSummary) => void;
  /** Defaults to <data folder>/config.yaml. */
  config?: Config;
  /** The daily budget of an account; without it only the global budget applies. */
  userDailyBudget?: (owner: string) => number | undefined;
  /** The daily cap in USD of a project (#792); without it no project cap applies. */
  projectDailyBudget?: (project: ProjectRef, owner?: string) => number | undefined;
  /** Evidence only: who asked for this start or resume. Without it a new run is read from `source`; a resume is the Foundry's. */
  actor?: Actor;
  /** Evidence only: when the job was put in the queue (absent for a run that was not queued). */
  queuedAt?: string;
  /** Evidence only: who cancelled the run, asked when it ends as cancelled. */
  cancelledBy?: () => Actor | undefined;
  /** Optional classifier of untrusted content (tests only; the server sets none). It can only raise risk, quarantine or require approval. */
  outputClassifier?: OutputClassifier;
  /** The delivery settings, read again for each step (the scheduler gives its live settings). Default: the run's config. */
  deliverySettings?: () => Config["delivery"];
  /** Evals only (#665): the run is not checked for governance (a new version can be evaluated before it is approved). Set by the Scheduler option for evals; never read from a job or from run.json, and passed on resume too. */
  evalRun?: boolean;
  /** Internal: the driver lock of this start or resume (run-driver.ts). Set by runFlow and resumeRun, never by a caller. */
  driver?: RunDriver;
}

export interface RunOptions extends CommonOptions {
  task: string;
  repo: string;
  vars?: Record<string, string>;
  /** `vars` is the final set: the folder's own settings are not read (they were applied when the run was queued). */
  frozenVars?: boolean;
  /** The run's level when its job was queued (#968), read from the queue file: checked here, used only for the start line. */
  queuedAutonomy?: unknown;
  /** Files copied into the workspace right after it is made (only server code sets this; a failure ends the run with INPUT_FILES_MISSING). */
  files?: RunInputFile[];
  /** The workspace the queue decided (#816). Absent: it is looked up from the repository in `vars`. */
  workspace?: string;
  /** Tests only: called after the run folder is reserved, before the id is looked for in the other runs folders. */
  afterClaim?: () => void;
  /** Pre-allocated run id (e.g. so a UI can subscribe before the run starts). */
  runId?: string;
  /** Who started the run; saved in run.json. */
  source?: string;
  /** The id of the account that started the run; saved in run.json. */
  owner?: string;
  /** A declared tool profile for every agent step: checked and copied when the run starts, then saved in run.json (see snapshotToolProfile). */
  toolProfile?: unknown;
  /** The id of the custom flow as `scf promote` knows it (its file name); without it the flow's name. */
  flowId?: string;
  /** The reference repositories of the watcher that started the run (#878); checked, then saved in run.json. */
  references?: unknown;
  /** The connector ids the watcher that started the run allows (#1739); checked, then saved in run.json. */
  connectors?: unknown;
  /** A watcher's new run that replaces one whose workspace was never made: how many restarts were used, so the limit holds. */
  envRestarts?: number;
  /** A local test (#740): never checked against `promotion.enforce`, and it never counts as a promoted delivery. Governance (#665) still applies to a connected repository, unless `evalRun` is set. Set by `scf run --local-test` and by the Scheduler option for evals; never read from a job. */
  localTest?: boolean;
}

export interface ResumeOptions extends CommonOptions {
  runId: string;
  /** Step to restart at; defaults to where the run stopped. */
  from?: string;
  /** Decision for a run waiting at an approval step. */
  decision?: ApprovalDecision;
  /** A watcher restarts a run that failed because of its environment: the run counts the restart. */
  envRestart?: boolean;
  /** The one retry after the container service came back (#1600): refused when the run is no longer due for it. */
  dependencyRetry?: boolean;
  /** Who started this resume, when the job knows it better than the actor does (#1568). */
  healer?: HealedBy;
  /** The pause a waiting restart queued with this resume (see RestartPauseIntent). */
  pause?: RestartPauseIntent;
}

export function newRunId(now = new Date()): string {
  const ts = now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  return `${ts}-${randomBytes(2).toString("hex")}`;
}

/** "1" when the Foundry may decide technical questions for this repository, else "0"; any error gives "0" (then it asks). */
/** The sentence for a user's skill-write run: measuring needs the server's model login, and publishing pushes to main. */
export const SKILL_WRITE_REFUSED = "This flow measures a skill with the server's model login and pushes to main, so only an admin can run it.";

/** The reason a user's run of the skill-write flow is refused; undefined when it may run. Fails closed like `userAccount`. */
export function skillWriteRefused(flowName: string | undefined, owner: string | undefined): string | undefined {
  return flowName === SKILL_WRITE_FLOW && userAccount(owner) ? SKILL_WRITE_REFUSED : undefined;
}

/** Is this run in a repository an admin marked as a skill library, owned by someone who is not a user account? Fails closed. */
export function skillLibraryRun(githubRepo: string | undefined, owner: string | undefined, records: () => readonly { url: string; settings?: RepoSettings }[] = listAllRepos): boolean {
  try {
    return !userAccount(owner) && skillLibraryFor(githubRepo ?? "", records());
  } catch {
    return false;
  }
}

export function decideTechnicalEnv(githubRepo: string | undefined, records: () => readonly { url: string; settings?: RepoSettings }[] = listAllRepos): "1" | "0" {
  try {
    return decideTechnicalFor(githubRepo ?? "", records()) ? "1" : "0";
  } catch {
    return "0";
  }
}

/** The learnings file of a run. Without a usable `github_repo` the key is the folder name; a user's account then gets its own file. */
export function learningsFile(vars: Record<string, string>, repo: string, account?: string, workspace?: string): string {
  const named = vars.github_repo && vars.github_repo !== "owner/repo";
  const key = named ? vars.github_repo : basename(repo);
  const suffix = !named && account ? `__${account}` : "";
  const file = `${`${key}${suffix}`.replace(/[^\w.-]+/g, "__")}.md`;
  // a team's notes lie in the team's folder, so two teams on the same repository do not share them (#785); throws for a bad id
  if (heldWorkspace(workspace)) return join(workspaceHome(workspace!), "learnings", file);
  return join(process.env.FACTORY_HOME ?? factoryHome(), "learnings", file);
}

/** The variables of a run: the flow's defaults, then the folder's own settings (not for an empty workspace), then the given ones. */
/** True when a step of the flow gets the bot's token: a shell step, or a sub-flow (its steps are not known yet). */
function flowUsesBot(flow: Flow): boolean {
  return flow.steps.some((s) => s.type === "shell" || s.type === "flow");
}

export function effectiveVars(flow: Flow, repo: string, given: Record<string, string> = {}, log?: (msg: string) => void): Record<string, string> {
  let repoVars: Record<string, string> = {};
  // A config file that exists but cannot be read is recorded, so a step that must not fall back (the merge block's security gate, #1861)
  // can stop. A missing file is no error: loadRepoVars gives no variables for it.
  const failed: Record<string, string> = {};
  try {
    if (flow.workspace !== "empty") repoVars = loadRepoVars(repo);
  } catch (e) {
    const text = redactText(`! ignoring repo config: ${(e as Error).message}`);
    log?.(text);
    failed.repo_config_error = text.replace(/^! ignoring repo config: /, "").slice(0, 300);
  }
  return { ...flow.vars, ...repoVars, ...given, ...failed };
}

/** Start a new run of a flow. */
export async function runFlow(flow: Flow, opts: RunOptions): Promise<RunSummary> {
  startProvenanceProbes(); // the versions a run records are asked for in the background, once per process (#2108)
  startBlockProvenance(opts.repo); // block files are read in the background, bounded (#2160)
  const config = opts.config ?? loadConfig();
  configureTelemetry(config);
  const unknownConnectors = unknownFlowConnectors(flow.steps, config.connectors);
  if (unknownConnectors.length > 0) throw new Error(unknownConnectorsText(unknownConnectors));
  const runId = opts.runId ?? newRunId();
  if (!RUN_ID_RE.test(runId)) throw new Error("invalid run id");

  // A run nobody asked for by name (CLI, evals) belongs to the first admin; a refinement run without an owner stays without one.
  const owner = opts.owner ?? (isRefinementRun(opts.source) ? undefined : defaultOwner());
  const earlyRefused = workspaceRefused(flow.workspace, owner, opts.workspace) ?? skillWriteRefused(flow.name, owner);
  // a user's run never works in the server's folder or a branch of it: refused before the folder's settings are read or a worktree or a branch is made
  const vars = earlyRefused ? { ...flow.vars, ...opts.vars } : opts.frozenVars ? { ...opts.vars } : effectiveVars(flow, opts.repo, opts.vars, opts.log);
  // on a plugin platform host (#2008) only the records on that host decide the level and the workspace
  const platformHost = platformHostOf(config, vars.github_repo)?.host;
  const autonomy = runAutonomyAtStart({ githubRepo: vars.github_repo, flow: flow.name, host: platformHost });
  // the flow's own `workspace` setting plays no part: "empty" only means "no checkout" (#816)
  const workspace = validWorkspaceId(opts.workspace) ? opts.workspace : workspaceForJob({ githubRepo: vars.github_repo, owner, host: platformHost });
  // a workspace that is not in the list is read-only: nothing is written for a new run
  if (!knownWorkspace(workspace)) throw new Error(WORKSPACE_REMOVED);
  // a team's run (also one whose workspace came from the repository) never works in the server's folder or a branch of it
  const refused = earlyRefused ?? workspaceRefused(flow.workspace, owner, workspace) ?? githubHostRefused(vars, owner, undefined, opts.source, platformHostOf(config, vars.github_repo)?.host) ?? subFlowHostRefused(flow, vars, config, opts.repo);
  const runDir = join(workspaceRunsDir(opts.runsDir, workspace), runId);
  const referenceRepos = checkedReferences(opts.references);
  const watcherConnectors = checkedConnectorIds(opts.connectors);
  const aiAccounts = aiAccountIdsOf(owner);
  const startedAt = new Date().toISOString();
  // a new run of a story goes on with the open failure of an earlier one (#1568). The history is read once the run is saved:
  // a started run is visible at once, however long the read takes (#1666). Until then its start counts as not linked yet
  const story = { flow: flow.name, githubRepo: vars.github_repo, issue: vars.issue };
  const healingStart: { at: string; by: HealedBy } | undefined = opts.localTest || opts.evalRun || !storyKeyOf(story) ? undefined : { at: startedAt, by: opts.envRestarts ? "rule" : "owner" };
  const summary: RunSummary = {
    runId,
    ...(healingStart ? { healing: { cases: [], unlinked: { starts: [healingStart] } } } : {}),
    autonomy: autonomy.autonomy,
    pathsTracked: true,
    testRecording: 1,
    elseRecording: 1,
    flow: flow.name,
    flowDef: flow,
    roles: roleSpecs(config, vars.github_repo),
    task: opts.task,
    vars,
    repo: opts.repo,
    status: "running",
    runDir,
    startedAt,
    totalCostUsd: 0,
    history: [],
    state: { next: null, steps: {}, visits: {} },
    pid: process.pid,
    ...(opts.source ? { source: opts.source } : {}),
    ...(owner ? { owner } : {}),
    ...(aiAccounts ? { aiAccounts } : {}),
    ...(referenceRepos ? { referenceRepos } : {}),
    ...(watcherConnectors ? { watcherConnectors } : {}),
    // never the raw value: JSON would drop a function and the run would quietly get the generated profile
    ...(opts.toolProfile !== undefined ? { toolProfile: snapshotToolProfile(opts.toolProfile) } : {}),
    ...(opts.localTest ? { localTest: true as const } : {}),
    ...(opts.flowId ? { flowId: opts.flowId } : {}),
    ...(opts.envRestarts ? { envRestarts: opts.envRestarts } : {}),
    ...(workspace !== DEFAULT_WORKSPACE ? { workspace } : {}),
  };
  claimRunStart(opts.runsDir, () => {
    claimRunDir(opts.runsDir, summary, opts.afterClaim ? { afterClaim: opts.afterClaim } : undefined);
    if (workspace !== DEFAULT_WORKSPACE) ensureWorkspaceTestSlots(opts.runsDir, workspace);
    mkdirSync(join(runDir, "logs"));
    saveRun(summary);
  });
  const driver = takeRunDriver(runDir);
  try {
    if (healingStart) {
      const healing = await healingForNewRun(opts.runsDir, { ...story, runId }, healingStart);
      if (healing) summary.healing = healing;
      else delete summary.healing;
      saveRun(summary);
    }
    return await startClaimed(flow, { ...opts, driver }, config, summary, autonomy, refused);
  } finally {
    driver.release();
  }
}

/** The start of a new run, once its folder is claimed and this process drives it. */
async function startClaimed(flow: Flow, opts: RunOptions, config: Config, summary: RunSummary, autonomy: ReturnType<typeof runAutonomyAtStart>, refused: string | undefined): Promise<RunSummary> {
  const { runId, runDir } = summary;
  try {
    emitUsage(runStartedEvent(summary));
  } catch {
    /* usage is best effort */
  }
  opts.onUpdate?.(summary);
  const evidence = runRecorder(summary);
  evidence.queued(opts.queuedAt);
  evidence.created(summary, opts.actor ?? actorOf(opts.source, opts.source === "ui" ? opts.owner : undefined));
  // policy (observe mode): the run starts here, before any refusal and before the workspace is made
  const log = liveLog(summary, opts);
  const queued = AutonomyLevelSchema.safeParse(opts.queuedAutonomy);
  recordRunAutonomy(autonomy, log, evidence, queued.success ? { queued: queued.data } : {});
  if (opts.localTest) log(LOCAL_TEST_LINE);
  const platformLine = codePlatformLine(config, summary.vars.github_repo);
  if (platformLine) log(platformLine);
  // the packs are read once: the run and the promotion check below use the same list
  const packs = loadRunPacks(summary, config);
  const policy = runPolicy(summary, config, log, evidence, undefined, packs);
  const start = policy?.at("run.start");
  if (start?.denied) return finish(summary, opts, config, { outcome: "failed", reason: refuseRunByPolicy({ log, evidence }, start.denied, { summary, config }), next: null, lastOutput: "" });
  if (refused) return finish(summary, opts, config, { outcome: "failed", reason: refused, next: null, lastOutput: "" });
  // plugin checks (#786) are asked here too, before the workspace is made: a stop touches no repository. No workspace exists
  // yet, so there is nothing to resume: the run ends as failed and a new run asks again.
  const pluginBefore = await runBeforeStop(summary, log);
  if (pluginBefore) return finish(summary, opts, config, { outcome: "failed", reason: pluginBefore, next: null, lastOutput: "" });
  const ungoverned = await governanceStop(summary, opts, config, log, evidence, packs);
  if (ungoverned) return finish(summary, opts, config, { outcome: "failed", reason: ungoverned, next: null, lastOutput: "" });
  if (await promotionRefused(summary, opts, config, log, packs)) return finish(summary, opts, config, { outcome: "failed", reason: PROMOTION_REFUSED, next: null, lastOutput: "" });

  try {
    requireRedaction(); // before the workspace is made: output cannot be hidden when the stored secrets are unreadable
  } catch (e) {
    return finish(summary, opts, config, { outcome: "failed", reason: (e as Error).message, next: null, lastOutput: "" });
  }

  try {
    // making the workspace reads the repository (a worktree also changes it); an empty workspace touches no repository
    if (flow.workspace !== "empty") policy?.at("repository.access", { credential: "none" });
    const ws = prepareWorkspace(flow.workspace, opts.repo, runDir, runId);
    summary.workdir = ws.workdir;
    summary.branch = ws.branch;
    // An empty workspace has no repository yet: a run in a container never has git run in its folder on the host (#1469), and on the
    // host `git rev-parse` there could find the repository that holds the run folder. Its base is read after its first checkout (#2108).
    if (flow.workspace !== "empty") {
      try {
        summary.baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ws.workdir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      } catch {
        // not a git checkout yet (e.g. empty workspace)
      }
    }
    if (opts.files?.length) copyInputFiles(ws.workdir, opts.files);
  } catch (e) {
    summary.workspaceFailed = true;
    return finish(summary, opts, config, { outcome: "failed", reason: (e as Error).message, next: null, lastOutput: "" });
  }
  return drive(summary, opts, config, null, { policy });
}

/**
 * The governance check of a production run (#665), at start and on resume: a retired component, or a high-risk one whose
 * version is not approved, ends the run. Returns the reason that ends it, or undefined. Development runs and eval runs are
 * not checked and write nothing. The decision goes to the log and the evidence as kinds, ids, versions and fixed words only.
 * The gate is loaded here, like the promotion gate; one that cannot be loaded or run refuses (fails closed).
 */
async function governanceStop(summary: RunSummary, opts: CommonOptions, config: Config, log: (raw: string) => void, evidence: RunRecorder, packs: readonly LoadedPack[]): Promise<string | undefined> {
  if (opts.evalRun || !isProductionRun(summary.vars)) return undefined;
  // a run saved without its id (older runs, CLI runs) gets the file id found by content, saved so a resume checks the same id
  if (!summary.flowId && summary.flowDef) {
    const found = flowFileId(summary.flowDef, summary.repo);
    if (found) {
      summary.flowId = found;
      saveRun(summary);
    }
  }
  let decision: GovernanceDecision;
  try {
    const gate = await import("../promotion/gate.js");
    decision = gate.governanceGate({ flow: summary.flowDef, flowId: summary.flowId ?? summary.flow, repo: summary.repo, vars: summary.vars, config, toolProfile: summary.toolProfile, policyPacks: packs });
  } catch {
    decision = governanceCheckFailed();
  }
  for (const line of decision.lines) log(line);
  evidence.governanceDecided({ outcome: decision.outcome, ...(decision.failure ? { failure: decision.failure } : {}), components: decision.components });
  return decision.reason;
}

/**
 * The run start check of `promotion.enforce` (#740). True when the run must end: `on`, not a local test, something not promoted.
 * Under `warn` it logs each finding and saves them in `summary.promotion`. The gate is loaded here, not at the top: it reaches
 * the evals and the scheduler, which import this file. A gate that cannot be loaded counts as not promoted.
 */
async function promotionRefused(summary: RunSummary, opts: RunOptions, config: Config, log: (raw: string) => void, packs: readonly LoadedPack[]): Promise<boolean> {
  const enforce = config.promotion?.enforce ?? "warn";
  if (opts.localTest || enforce === "off") return false;
  let record: Awaited<ReturnType<typeof import("../promotion/gate.js").promotionGate>>;
  let line: (f: Parameters<typeof import("../promotion/gate.js").findingLine>[0]) => string;
  try {
    const gate = await import("../promotion/gate.js");
    record = gate.promotionGate({ flow: summary.flowDef, flowId: opts.flowId ?? summary.flow, repo: opts.repo, vars: summary.vars, config, toolProfile: opts.toolProfile, policyPacks: packs });
    line = gate.findingLine;
  } catch {
    log("! the promotion check could not run");
    return enforce === "on";
  }
  for (const f of record.findings) log(line(f));
  summary.promotion = { enforce, ...record };
  saveRun(summary);
  return enforce === "on" && !record.promoted;
}

/** Continue a stopped, failed, cancelled, interrupted or waiting run. */
export async function resumeRun(opts: ResumeOptions): Promise<RunSummary> {
  startProvenanceProbes();
  const config = opts.config ?? loadConfig();
  configureTelemetry(config);
  recoverRunBeforeRead(opts.runsDir, opts.runId);
  const found = loadRun(opts.runsDir, opts.runId);
  if (!found) throw new Error(`run ${opts.runId} not found`);
  startBlockProvenance(found.repo); // block files are read in the background, bounded (#2160)
  if (isInRunsArchive(opts.runsDir, opts.runId)) throw new Error(RUN_IN_ARCHIVE);
  if (!knownWorkspace(validWorkspaceId(found.workspace) ? found.workspace : DEFAULT_WORKSPACE)) throw new Error(WORKSPACE_REMOVED);
  // before anything is written: only one process drives a run (throws RunHeldError)
  const driver = takeRunDriver(found.runDir);
  try {
    // read again: only now no other driver can change it
    const summary = loadRun(opts.runsDir, opts.runId);
    if (!summary) throw new Error(`run ${opts.runId} not found`);
    // A step that went on through the restart keeps its local-model place: it is taken now, before any other run is admitted (#1584)
    const kept = summary.containerStep;
    if (validKeptStep(kept) && kept.place) reserveKeptPlace(summary.runId, kept.place);
    return await resumeHeld({ ...opts, driver }, config, summary);
  } finally {
    // no-op once the step has claimed it. A run that still waits for its resume with a step in its container keeps the place,
    // whatever ended this resume: the next resume, or the server once the run stops waiting, gives it back (#1657)
    if (!runAwaitsResume(opts.runsDir, opts.runId)) releaseReservedPlace(opts.runId);
    driver.release();
  }
}

/** A resume once this process drives the run; `summary` is the run as stored now. */
async function resumeHeld(opts: ResumeOptions, config: Config, summary: RunSummary): Promise<RunSummary> {
  if (!summary.flowDef || !summary.state) throw new Error("this run was created by an older version of Spaghetti Code Foundry and can't be resumed");
  if (opts.decision && summary.status !== "waiting") throw new Error(`run ${opts.runId} is not waiting for approval`);
  // a decision read for one approval wait is not used for another: refused before anything is written
  if (opts.decision?.wait !== undefined && approvalWaitKey(summary) !== opts.decision.wait) {
    throw new Error(`run ${opts.runId} moved on since the approval was read; the decision is not used`);
  }
  if (summary.status === "waiting" && !opts.decision && !opts.from) throw new Error("run is waiting for approval: approve or reject it");
  if (summary.status === "succeeded" && !opts.from) throw new Error("run already succeeded (pass a step to re-run from)");
  // The clean-up removes the workspace folder of an old run: make it again (empty, or a worktree on the kept branch).
  const restored = restoreWorkspace(summary);
  if (!summary.workdir || !existsSync(summary.workdir)) throw new Error("the run's workspace no longer exists");
  // an empty-workspace run that has a checkout but no recorded base cannot get one later: the base would move forward
  if (summary.pathsTracked && summary.flowDef.workspace === "empty" && !summary.pathsBaseSha && existsSync(join(summary.workdir, ".git"))) summary.pathsBaseLost = true;
  // A shipped gitflow run saved before push_develop checked the tested commit gets the current steps (saved with the run below);
  // any other copy of the flow that pushes develop unchecked is refused.
  upgradeGitflowSteps(summary.flowDef);
  const refusal = gitflowRefusal(summary.flowDef);
  if (refusal) throw new Error(refusal);
  // Records of step visits that the history does not name (a parallel sibling that finished or a step cut short by the stop)
  // are not recovered: the run's test counts are then not known, rather than too low.
  if (summary.testRecording === 1 && unrecordedTestRuns(summary.runDir, (summary.history ?? []).map((h) => h.logFile ?? ""))) summary.testCountsUnknown = true;
  // the automatic retry (#1600) is checked again here, under the driver lock: the run may have changed while it was queued
  if (opts.dependencyRetry && !dependencyRetryDue(summary)) throw new Error("the run changed meanwhile: it is not retried by itself");
  // a pause whose run.json was not written before the end of the process (#1588): the queued pause goes on
  if (opts.pause && !opts.from && !opts.decision && !isPausedForUpdate(summary)) applyPauseIntent(summary, opts.pause);
  // a run that failed on the container service before its first step has no step to go on at: it starts at the first one
  const from = opts.from ?? summary.state.next ?? (containerServiceFailed(summary) ? dependencyResumePoint(summary) : undefined);
  if (!from) throw new Error("nothing to resume");
  if (!summary.flowDef.steps.some((s) => s.id === from)) throw new Error(`unknown step "${from}"`);
  // read here: from the count of the time limits to the claim of the start below, nothing may wait
  const healingAt = new Date().toISOString();
  const beforeHeal = await healingBeforeResume(opts.runsDir, summary, healingAt);
  // With no checkout left, the run goes back to the step that clones: later steps need the files. Only for the usual resume.
  const cloneFrom = restored && !opts.from && !opts.decision && summary.flowDef.workspace === "empty" ? cloneStepBefore(summary.flowDef.steps, from) : undefined;
  if (restored) delete summary.workspaceRemovedAt;
  // a release build resolved by a version before #1723 has no source record: its build would always fail, so it resolves again (#1832)
  const sourceFrom = cloneFrom || opts.decision ? undefined : releaseSourceRestart({ flow: summary.flow, flowDef: summary.flowDef, runDir: summary.runDir, from });

  // Only a person (an account or the command line) resuming from the held step approves the content it waits for; any other resume holds it again.
  if (summary.heldContent && summary.heldContent.step === from && isPersonActor(opts.actor)) {
    summary.approvedContent = [...(summary.approvedContent ?? []), ...summary.heldContent.sha256].slice(-200);
    summary.heldContent = undefined;
  }
  const decision = opts.decision && summary.waiting ? { ...opts.decision, stepId: summary.waiting.stepId } : undefined;
  // A retry after a time limit begins here. The allowance is counted again now, over all runs of the story: two stopped runs of
  // one issue cannot both use the last retry.
  // The level is worked out again from the stores as they are now: a raise or a demotion since the stop counts.
  delete summary.refused; // a later failure for another reason is never taken for a refusal
  const autonomy = runAutonomyOnResume(summary, platformHostOf(config, summary.vars?.github_repo)?.host);
  summary.autonomy = autonomy.autonomy;
  const retry = pendingRetry(summary, from, summary.state.next);
  const retryOver = retry && timeLimitsUsed(summary, listRunBriefs(opts.runsDir)) >= retry.of ? retry : undefined;
  if (!retryOver) markRetryStart(summary, from, new Date().toISOString());
  // a resume of a paused run (also one that waited for its areas again) keeps its step visit counts (#1588)
  const keepVisits = isPausedForUpdate(summary) && !opts.from && !opts.decision && !cloneFrom && !sourceFrom
    && (restartInterrupted(summary) || summary.status === "running" || (summary.status === "stopped" && from === "claim_areas"));
  // a step kept in the run container is picked up only by the resume of a run that a restart interrupted, or that its server stopped
  // before it saved the interruption (status "running", no driver); a malformed record is ignored (#1467)
  if (!(restartInterrupted(summary) || summary.status === "running") || !validKeptStep(summary.containerStep)) delete summary.containerStep;
  // going on after a planned pause is not a repair (#1568); a status "running" means the process died, which is one
  if (!keepVisits || summary.status === "running") recordResume(opts, summary, beforeHeal, healingAt); // before the status below replaces the stored one
  const by = resumeHealer(opts);
  Object.assign(summary, { ...withResume(summary, { at: new Date().toISOString(), from, by }), status: "running" as RunStatus, reason: undefined, failureNote: undefined, finishedAt: undefined, archivedAt: undefined, archivedBy: undefined, parkedAt: undefined, resumes: (summary.resumes ?? 0) + 1, resumesBy: addResume(summary.resumesBy, by), ...(opts.envRestart ? { envRestarts: (summary.envRestarts ?? 0) + 1 } : {}), ...(opts.dependencyRetry ? { dependencyRetriedAt: new Date().toISOString() } : {}), });
  summary.pid = process.pid;
  summary.stepStartedAt = undefined; // an old step time must not show on the resumed run
  summary.modelWait = undefined;
  // A resume by a person gives red_develop a fresh count (#1972). The note is written before the run is saved: a crash between
  // the two leaves the note, which the next start reads, so the reset is not lost. A failed note means no fresh count.
  const noteFailed = notePersonResume(summary.runDir, summary.resumes ?? 0, opts.actor);
  claimRunStart(opts.runsDir, () => saveResumedRun(summary));
  if (retry) recordRepair(retryRepair({ runId: summary.runId, repo: summary.vars?.github_repo ?? "", issue: summary.vars?.issue ?? "", step: retry.step, attempt: retry.attempt, of: retry.of, at: retry.at }, !retryOver));
  dropRunEvidence(summary.runDir); // the run is no longer at the end its manifest describes
  const evidence = runRecorder(summary);
  evidence.queued(opts.queuedAt);
  evidence.resumed(from, opts.actor ?? SYSTEM_ACTOR, by);
  // the setup of this start (#2108), right after the resume: the policy is built here once, and `drive` goes on with it
  const packs = loadRunPacks(summary, config);
  const policy = runPolicy(summary, config, liveLog(summary, opts), evidence, undefined, packs);
  evidence.provenance(gatherProvenance(summary, { inContainer: runContainersOn(config), policy, claudeBin: opts.claudeBin, codexBin: opts.codexBin, cwd: summary.workdir }));
  // a risky check that the end of its process cut off: its record and its end event are finished before any step runs (#1128)
  const pending = recoverRiskyStep(summary);
  if (pending) {
    if (pending.fresh) saveResumedRun(summary);
    removeRiskyReport(summary.runDir); // the record already holds what the report said
    if (!hasRiskyEnd(summary.runDir, pending.rec)) evidence.stepEnded(pending.rec);
  }
  clearRiskyAttempt(summary.runDir);
  const resumeLog = liveLog(summary, opts);
  if (noteFailed) resumeLog(`could not note the resume by a person (${noteFailed}): red_develop keeps its count`);
  if (restored) resumeLog(`the workspace of this run was removed to free disk space: it is made again${cloneFrom && cloneFrom !== from ? `, and the run goes back to step "${cloneFrom}" to clone the repository again` : ""}`);
  if (sourceFrom) resumeLog('this release build has no record of the commit it resolved (it was resolved by an older version): the run goes back to step "resolve"');
  const gone = opts.driver?.tookOver;
  if (gone) resumeLog(`! took over the run of process ${gone.pid} (since ${gone.startedAt}): that process is gone`);
  if (autonomy.changed) recordRunAutonomy(autonomy, resumeLog, evidence, { resumed: true, was: autonomy.was });
  else logAutonomyProblems(autonomy.problems, resumeLog);
  if (!keepVisits) {
    summary.pausedForUpdate = undefined;
    summary.state.visits = {}; // fresh loop budget
  } else if (from === "claim_areas" && summary.state.visits.claim_areas) {
    summary.state.visits.claim_areas -= 1; // the claim again after a pause is not a visit
  }
  if (retryOver) {
    // the last retry went to another run of the story: this one fails as it would without retries
    summary.retryStep = undefined;
    return finish(summary, opts, config, { outcome: "failed", reason: `step "${retryOver.step}" failed: timed out`, next: summary.state.next, lastOutput: "", problem: { cause: "time-limit", step: retryOver.step } });
  }
  return drive(summary, opts, config, { startAt: cloneFrom ?? sourceFrom ?? from, decision }, { policy, packs });
}

/** The healing record of a resume (#1568): an interruption nobody saved yet, then who started the run again. Saved with the resumed run. */
function recordResume(opts: ResumeOptions, summary: RunSummary, before: RunHealing | undefined, at: string): void {
  let healing = before;
  if (summary.status === "running") healing = noteFailure(healing, { cause: "interrupted", at: runUpdatedAt(summary.runDir) ?? at, runId: summary.runId });
  healing = noteStart(healing, { at, by: resumeHealer(opts) });
  if (healing) summary.healing = healing;
}

/** Who made a resume: a person ("owner") or a rule. Written to the healing record and to the `run.resumed` evidence event. */
function resumeHealer(opts: ResumeOptions): HealedBy {
  return healerOfResume({ decision: !!opts.decision, healer: opts.healer, envRestart: !!opts.envRestart || !!opts.dependencyRetry, person: isPersonActor(opts.actor) });
}

/** The log of a run: redacted, in the live log and to the caller. A driver that lost its lock writes no more to the run. */
function liveLog(summary: RunSummary, opts: CommonOptions): (raw: string) => void {
  return (raw) => {
    const line = redactText(raw);
    if (!opts.driver?.lost()) appendLiveLog(summary.runDir, line);
    opts.log?.(line);
  };
}

async function drive(
  summary: RunSummary,
  opts: CommonOptions,
  config: Config,
  resume: { startAt: string; decision?: Engine["decision"] } | null,
  /**
   * A new run has asked `run.start` already (before its workspace was made): its policy goes on here. A resume builds its policy
   * and reads its packs before (for `run.provenance`): it gives both, and `run.start` is asked here.
   */
  early?: { policy: RunPolicy; packs?: LoadedPack[] },
): Promise<RunSummary> {
  const log = liveLog(summary, opts);
  const lost = () => opts.driver?.lost() ?? false;
  const evidence = runRecorder(summary);
  evidence.muted = lost;
  // before anything else of this start, also before the early failure paths below
  // a resume reads the packs once: the policy and the governance check use the same list
  const packs = early ? early.packs : loadRunPacks(summary, config);
  const policy = early ? early.policy : runPolicy(summary, config, log, evidence, undefined, packs);
  if (packs) {
    const start = policy?.at("run.start");
    if (start?.denied) return finish(summary, opts, config, { outcome: "failed", reason: refuseRunByPolicy({ log, evidence }, start.denied, { summary, config }), next: summary.state.next, lastOutput: "" });
    const ungoverned = await governanceStop(summary, opts, config, log, evidence, packs);
    if (ungoverned) return finish(summary, opts, config, { outcome: "failed", reason: ungoverned, next: summary.state.next, lastOutput: "" });
    // a resume asks the plugin checks again (#786); the run waits at the step it was at
    const pluginBefore = await runBeforeStop(summary, log);
    if (pluginBefore) return finish(summary, opts, config, { outcome: "stopped", reason: pluginBefore, next: resume?.startAt ?? summary.state.next, lastOutput: "" });
  }
  // Linux: what a step made of the server's files in a run that was cut off is removed before the run goes on (held-run.ts)
  sweepHeldRun(summary.runDir, process.env.FACTORY_HOME ?? factoryHome());
  // a user's run in the server's own folder or a branch of it never runs a step (start, resume, approve, reject, answer and the queue all pass here)
  const refused = workspaceRefused(summary.flowDef?.workspace, summary.owner, summary.workspace) ?? skillWriteRefused(summary.flowDef?.name, summary.owner) ?? githubHostRefused(summary.vars, summary.owner, undefined, summary.source, platformHostOf(config, summary.vars.github_repo)?.host) ?? (summary.flowDef ? subFlowHostRefused(summary.flowDef, summary.vars, config, summary.repo) : undefined) ?? codePlatformRefused(config, summary.vars.github_repo);
  if (refused) return finish(summary, opts, config, { outcome: "failed", reason: refused, next: summary.state.next, lastOutput: "" });
  // a user's run that cannot be held in an OS sandbox never runs a step (also on resume), unless an admin allowed it; a team's run always needs it
  // With containers.runs on, the run's container holds every step: the OS sandbox and its refusals do not apply. A run that cannot
  // have a container fails here, before its first step; it never runs on the host while the setting is on (#1451).
  const inContainer = runContainersOn(config);
  const noContainer = inContainer ? containerRunRefusal(summary) : undefined;
  if (noContainer) return finish(summary, opts, config, { outcome: "failed", reason: noContainer, next: summary.state.next, lastOutput: "" });
  const noImage = inContainer ? containerImageRefusal(config.containers, { version: releaseVersion() }) : undefined;
  if (noImage) return finish(summary, opts, config, { outcome: "failed", reason: noImage, next: summary.state.next, lastOutput: "" });
  // a server in a container reaches the container service over TCP (SCF_CONTAINERS_URL); a setting that is not valid fails the run here
  let target: ContainerTarget = containersSocket(process.env.FACTORY_HOME ?? factoryHome());
  if (inContainer && !opts.containerClient) {
    try {
      target = containerTarget(process.env.FACTORY_HOME ?? factoryHome(), process.env);
    } catch (e) {
      return finish(summary, opts, config, { outcome: "failed", reason: e instanceof Error ? e.message : "The container service is not set up.", next: summary.state.next, lastOutput: "" });
    }
  }
  const sandbox = inContainer ? "off" : runSandbox(summary, config);
  if (typeof sandbox === "object") return finish(summary, opts, config, { outcome: "failed", reason: sandbox.refused, next: summary.state.next, lastOutput: "" });
  // a key folder that an interrupted run left behind is removed before anything runs; one that stays blocks the run
  if (!removeSignInDir(summary.runDir)) return finish(summary, opts, config, { outcome: "failed", reason: SIGN_IN_NOT_REMOVED, next: summary.state.next, lastOutput: "" });
  // a lent Codex login that an interrupted run left behind is returned first; one that stays blocks the run (fails closed)
  const lent = returnCodexLogin(summary.runDir);
  if (lent === "write-back-failed" || lent === "not-removed") return finish(summary, opts, config, { outcome: "failed", reason: CODEX_LOGIN_NOT_RETURNED, next: summary.state.next, lastOutput: "" });
  hideKeyVars(providerKeyVars(config));
  hideAiToken();
  hideAiAccounts();
  // the deploy token is never given to a step, but a stored one is hidden in every output, also in a fresh process (the command line)
  hideDeployToken();
  await hideStoredDeployToken(log);
  // A credential read that fails before a kept step is picked up interrupts the run again: the next resume finds the step (#1618).
  const startRefused = (e: unknown): Promise<RunSummary> => {
    let reason = (e as Error).message;
    if (summary.containerStep) {
      log(`! ${keptStepWaitsLine(summary.containerStep.stepId, reason)}`);
      reason = RESTART_INTERRUPTED;
    }
    return finish(summary, opts, config, { outcome: "failed", reason, next: summary.state.next, lastOutput: "" });
  };
  try {
    requireRedaction();
  } catch (e) {
    return startRefused(e);
  }
  const save = () => {
    if (lost()) return;
    saveRun(summary);
    opts.onUpdate?.(summary);
  };
  let lf: string;

  // The bot's name and token, asked once per run; only shell steps get the token (agent steps get the name only).
  let botOnce: Promise<Record<string, string>> | undefined;
  const botEnv = () => (botOnce ??= identityEnv(config).catch((e) => ((botOnce = undefined), Promise.reject(e))));
  const task = taskWithAnswers(summary);
  let baseEnv: Record<string, string>;
  try {
    lf = learningsFile(summary.vars, summary.repo, userAccount(summary.owner), summary.workspace);
    baseEnv = {
      FACTORY_TASK: task,
      FACTORY_RUN_ID: summary.runId,
      ...workspaceSlotEnv(summary.workspace),
      FACTORY_WORKDIR: summary.workdir!,
      FACTORY_BRANCH: summary.branch ?? "",
      FACTORY_LEARNINGS_FILE: lf,
      FACTORY_TOOLS: TOOLS_DIR,
      ...contractsEnv(config.contracts.enabled, config.contracts.nightly_tools, config.contracts),
      FACTORY_TESTED_DIR: testedDir(), // where release-daily records a passed check for the self-update
      ...(validWorkspaceId(summary.workspace) && summary.workspace !== DEFAULT_WORKSPACE ? { FACTORY_LOCK_DIR: lockRoot(summary.workspace), SCF_LOCK_DIR: lockRoot(summary.workspace) } : {}),
      FACTORY_BASE_SHA: summary.baseSha ?? "",
      FACTORY_DECIDE_TECHNICAL: decideTechnicalEnv(summary.vars.github_repo),
      // The style rules the owner accepts for a while (#1758), read at every start and resume; "" when none or unreadable.
      FACTORY_STANDING_DECISIONS: standingDecisionsEnv(summary.vars.github_repo),
      // The kinds of pr-review comments this repository's people rarely accept (#1737); "" when none, off or unreadable.
      FACTORY_REVIEW_DROP_KINDS: reviewDropEnv(summary.vars.github_repo),
      ...localRepoEnv(summary.vars.github_repo),
      ...githubReleaseTagEnv(summary.vars.github_repo, summary.owner),
      // the team's and the repository's review rules for pr-review (#1733); FACTORY_REVIEW_RULES_ERROR when one cannot be read
      ...reviewRulesEnv({ githubRepo: summary.vars.github_repo, owner: summary.owner, workspace: summary.workspace }),
      // the GitHub names of the owner's repositories, which a wait may name as owner/name#N (names only, no credential)
      ...ownerReposEnv(summary.owner),
      // the run's watcher answers questions itself (auto_defaults): question comments say that nothing is needed
      ...nextStepEnv({ autoDefaults: summary.vars.auto_defaults === "true" }),
      // below delivery-handoff the hook refuses every push; the level is worked out at the start and again on each resume
      // A final release (see finalReleaseState) needs the hook folder in the environment, or its grant is never recognised: observe it.
      ...protectedBranchEnv(config.protected_branches, config.secret_scan, policy.observesPushes || finalReleaseState(summary.flowDef, summary.vars.github_repo) === "on", autonomyRefuses(autonomyOfRun(summary), "push") ? autonomyOfRun(summary) : undefined),
      ...selfEnv(),
      ...homeWatchEnv(),
      ...(opts.pathPrefix?.length ? { PATH: [...opts.pathPrefix, process.env.PATH ?? ""].join(delimiter) } : {}),
    };
    // fails before any step, as before, when the run starts with the machine's login and has a step that uses the token
    // (shell, or a sub-flow whose steps are not known yet) — unless a mandatory policy cannot be used: then every step
    // with that login is denied, and no token is fetched at all
    if (!stepIsolated(summary.owner, summary.vars.github_repo, summary.workspace, config) && !policy.mandatoryUnusable && flowUsesBot(summary.flowDef)) await botEnv();
  } catch (e) {
    return startRefused(e);
  }

  const runCap = config.cost_limits ? summary.flowDef.limits.max_cost_usd : undefined;
  const dailyCap = config.cost_limits ? config.daily_budget_usd : undefined;
  const userLeft = (): number | undefined => {
    if (!config.cost_limits || !summary.owner || !opts.userDailyBudget) return undefined;
    let cap: number | undefined;
    try {
      cap = opts.userDailyBudget(summary.owner);
    } catch {
      cap = undefined;
    }
    return typeof cap === "number" && Number.isFinite(cap) && cap > 0 ? cap - spentTodayBy(opts.runsDir, summary.owner) : undefined;
  };
  // what the project of this run may still spend today (#792); undefined: no cap
  const projectLeft = (): number | undefined => {
    const ref = projectOfVars(summary.vars);
    if (!config.cost_limits || !ref || !opts.projectDailyBudget) return undefined;
    let cap: number | undefined;
    try {
      cap = opts.projectDailyBudget(ref, summary.owner);
    } catch {
      cap = undefined;
    }
    return typeof cap === "number" && Number.isFinite(cap) && cap > 0 ? cap - spentTodayByProject(opts.runsDir, ref) : undefined;
  };
  const engine: Engine = {
    summary,
    runsDir: opts.runsDir,
    config,
    baseEnv,
    botEnv,
    hotfix: hotfixState(summary.flowDef, config),
    finalRelease: finalReleaseState(summary.flowDef, summary.vars.github_repo),
    skillPublish: skillPublishState(summary.flowDef, skillLibraryRun(summary.vars.github_repo, summary.owner)),
    logsDir: join(summary.runDir, "logs"),
    claudeBin: opts.claudeBin,
    codexBin: opts.codexBin,
    toolProfile: summary.toolProfile,
    deliverySettings: opts.deliverySettings ?? (() => config.delivery),
    signal: opts.signal,
    stopBefore: opts.stopBefore,
    savePause: opts.savePause,
    dropPause: opts.dropPause,
    lost,
    ...(dailyCap !== undefined ? { dailyCostUsd: () => spentToday(opts.runsDir) } : {}),
    log,
    save,
    decision: resume?.decision,
    evidence,
    policy,
    actor: opts.actor,
    classifier: opts.outputClassifier,
    remainingBudget: () => {
      const left = [
        runCap !== undefined ? runCap - summary.totalCostUsd : undefined,
        dailyCap !== undefined ? dailyCap - spentToday(opts.runsDir) : undefined,
        userLeft(),
        projectLeft(),
      ].filter((n): n is number => n !== undefined);
      return left.length ? Math.min(...left) : undefined;
    },
    runLoop: (scope, startAt) => loop(engine, scope, startAt, opts.runsDir, userLeft, projectLeft),
    pluginSeen: new Set<string>(),
    // the issue's spending limit (agent steps only; a free fallback does not lift it) and the plugin checks (#786)
    stepGate: async (step, scope, visit) => {
      if (step.type !== "shell" && step.type !== "approval") {
        const stop = issueLimitStop(opts.runsDir, summary, config);
        if (stop) return stop;
      }
      if (!hasPluginChecks("step.before")) return undefined;
      const r = await askPluginChecks("step.before", checkInput(summary, "step.before", { step, scope, visit }), log, engine.pluginSeen);
      return r.stop ? `stopped by plugin ${r.stop.plugin}: ${r.stop.reason}` : undefined;
    },
  };

  const scope: Scope = {
    flow: summary.flowDef,
    ctx: {
      task,
      vars: summary.vars,
      workdir: summary.workdir!,
      run: { id: summary.runId, dir: summary.runDir, branch: summary.branch ?? "", history: "" },
      steps: summary.state.steps,
      // a sandboxed step may have put a link or a pipe there: only a plain file is read
      learnings: sandbox === "on" ? readPlainFile(lf) : existsSync(lf) ? readFileSync(lf, "utf8") : "",
    },
    visits: summary.state.visits,
    prefix: "",
    depth: 0,
  };

  log(resume
    ? `↻ resuming run ${summary.runId} at "${resume.startAt}"${resume.decision ? ` (${resume.decision.approved ? "approved" : "rejected"})` : ""}`
    : `run ${summary.runId} · flow ${summary.flow} · ${summary.workdir}${summary.branch ? ` (branch ${summary.branch})` : ""}`);
  if (!resume && flowSkillSource(summary.flowDef).mode === "off") log("· skills: off for this flow");
  save();

  // a marker for tools/area-lock: this run is running (a step may not read other runs' folders)
  const skillStop = resume ? recheckRunSkills(summary, config, resume.startAt, log) : startRunSkills(summary, config, log);
  // where a stop before the first step of this start or resume goes on
  const stopNext = (): string => resume?.startAt ?? summary.flowDef!.steps.find((s) => !s.jump_only)?.id ?? summary.flowDef!.steps[0]!.id;
  if (skillStop) return finish(summary, opts, config, { outcome: "stopped", reason: skillStop, next: stopNext(), lastOutput: "", problem: { cause: "skills" } });
  // the read-only copies of the reference repositories (#878), made again at every start and resume
  if (summary.referenceRepos) {
    await prepareReferences(summary, config, { log, policy, signal: opts.signal, hold: referenceHold(sandbox === "on" ? "on" : "off", summary.owner), container: inContainer });
    save();
    // the marker below would replace the one of the process that drives the run now
    if (lost()) return finish(summary, opts, config, { outcome: "stopped", reason: DRIVER_LOST, next: summary.state.next, lastOutput: "" });
  }
  sweepRunning(opts.runsDir);
  const marker = markRunning(summary.runId, summary.workspace);
  if (!marker) log("! the running marker could not be written; area locks of this run follow its run.json");
  let result: LoopResult;
  if (!resume) {
    engine.evidence?.started(summary);
    engine.evidence?.provenance(gatherProvenance(summary, { inContainer, policy, claudeBin: opts.claudeBin, codexBin: opts.codexBin, cwd: summary.workdir }));
  }
  const client = opts.containerClient ?? socketClient(target);
  let box: StepContainer | undefined;
  try {
    // the container starts inside the try whose finally removes it: a failure while starting or saving cannot leave one behind
    if (inContainer) {
      try {
        // #1464: the repository's own run image; an unreadable setting fails the run before its first step (fail closed)
        const own = repoRunImageFor(scope.ctx.vars);
        if (own && "error" in own) throw new Error(own.error);
        if (own) log(`· run container: the run image of this repository: ${own.image}`);
        // a run with work behind it is never refused for its sign-in: a kept step's result must still be picked up (#1508)
        const fresh = summary.history.length === 0 && !summary.containerStep;
        // a repository on a code platform host: no run container yet (#2007), refused before any credential or visibility lookup
        if (platformHostOf(config, scope.ctx.vars.github_repo)) throw new Error(PLATFORM_HOST_NO_CONTAINER);
        // the AI accounts are read first: a busy credential store is waited for, not taken as "no credential" (#1428)
        // only the agents the flow's steps sign in with are read: an unused account never delays or stops the start (#1428 review).
        // A flow that cannot be walked reads both, as before.
        let agents: AiAgent[] = [];
        if (summary.flowDef) {
          try {
            agents = accountAgentsOf(summary.aiAccounts, flowAgentTargets(summary.flowDef, config, summary.repo, loadFlow, runRoles(summary)));
          } catch {
            agents = ["claude", "codex"];
          }
        }
        // saved before a possible wait: a restart or the end of the process during it leaves a run that can be resumed (#1428)
        const nextBefore = summary.state.next;
        if (agents.length > 0) {
          summary.state.next = stopNext();
          save();
        }
        const accounts = await readRunAccounts(summary.aiAccounts, { signal: opts.signal, log, agents });
        // a restart keeps the saved step; a good read and a cancel by the user put back what was there
        if (!("cancelled" in accounts) || opts.signal?.reason !== RESTART_INTERRUPT) summary.state.next = nextBefore;
        if ("cancelled" in accounts) {
          if (opts.signal?.reason === RESTART_INTERRUPT) return finish(summary, opts, config, { outcome: "failed", reason: RESTART_INTERRUPTED, next: summary.state.next, lastOutput: "" });
          return finish(summary, opts, config, { outcome: "cancelled", reason: "cancelled by user", next: summary.state.next, lastOutput: "" });
        }
        // a kept step goes on as before, so its result is still picked up
        if ("busy" in accounts && !summary.containerStep) {
          const reason = `usage limit reached: ${aiAccountBusy(accounts.agent)}`;
          log(`! ${reason}`);
          return finish(summary, opts, config, { outcome: "stopped", reason, next: stopNext(), lastOutput: "" });
        }
        const readAccount = "read" in accounts ? accounts.read : undefined;
        // the credentials this run's steps need, chosen here and given to the container with its start (#1452); the log names kinds only
        const chosen = summary.flowDef
          ? await runCredentials({
              runId: summary.runId,
              config,
              flow: summary.flowDef,
              repo: summary.repo,
              vars: scope.ctx.vars,
              accounts: summary.aiAccounts,
              readAccount,
              roles: runRoles(summary),
              repoToken: () => containerRepoToken({ engine, vars: scope.ctx.vars }),
              ...(fresh ? { codexCheck: true, githubSteps: { owner: summary.owner, source: summary.source } } : {}),
              ...(fresh ? { visibility:() => containerRepoVisibility({ vars: scope.ctx.vars, owner: summary.owner }, config, opts.containerVisibility) } : {}),
            })
          : undefined;
        for (const line of chosen?.lines ?? []) log(`· run container: ${line}`);
        if (chosen?.stop) throw new Error(chosen.stop);
        const docker = runDockerAllowed(scope.ctx.vars);
        if (docker) log("· run container: Docker for tests is on for this repository (a rootless Docker of its own, removed with the run)");
        // the hosts the run's proxy lets through: GitHub, the package registries, the workspace's hosts and the model hosts (#1468)
        const egress = summary.flowDef
          ? runEgressHosts({ config, flow: summary.flowDef, repo: summary.repo, roles: runRoles(summary), workspace: summary.workspace, vars: scope.ctx.vars, aiAccounts: summary.aiAccounts, readAccount, watcherConnectors: summary.watcherConnectors, toolProfile: summary.toolProfile })
          : undefined;
        for (const line of egress?.lines ?? []) log(`· run container: ${line}`);
        if (egress) engine.connectorHosts = egress.connectors;
        // the tools the run needs: the service checks the run image for them before the first step (#1465)
        const tools = summary.flowDef ? runTools({ config, flow: summary.flowDef, repo: summary.repo, roles: runRoles(summary) }) : undefined;
        const keeper = runStepKeeper(summary, { current: () => engine.keptStepId, place: () => engine.heldPlace, save, restartReason: RESTART_INTERRUPT, log });
        // #1573: what an earlier container left about its dependency folders is read before its exchange folder goes
        collectDeps(engine);
        const wanted = summary.containerDeps?.mounted ?? [];
        prepareRecorded(summary.runDir, wanted);
        const startDeps = { client, summary, signal: opts.signal, log, save, keyVars: providerKeyVars(config), keeper, ...(docker ? { docker } : {}), ...(own ? { repoImage: own.image, onImageBase: (ref: string, version: string): void => { recordRepoImageBase(own.id, ref, version); } } : {}), ...(chosen ? { credentials: chosen.credentials } : {}), ...(egress ? { hosts: egress.hosts } : {}), ...(tools ? { tools } : {}), ...opts.containerStart };
        box = await startRunContainer({ ...startDeps, deps: wanted, ...(resume ? { resumeAt: resume.startAt } : {}) });
        // a step kept through a restart is still recorded: its container, with its volumes, is the old one
        if (!summary.containerStep) noteContainerDeps(summary, wanted, box.deps);
        else if (summary.containerDeps?.supported) box = { ...box, deps: summary.containerDeps.mounted };
        engine.replaceContainer = async (folders) => {
          box = await replaceRunContainer({ ...startDeps, deps: folders });
          noteContainerDeps(summary, folders, box.deps);
          engine.container = box;
          save();
        };
        if (tools) log(`· run container: the run image has ${tools.join(", ")}`);
      } catch (e) {
        // a kept step that could not be looked up, or a restart during the lookup: the container and the record stay, and the run is
        // interrupted as by a restart, so the next resume (and the sweep) find the step still there (#1467)
        if (e instanceof KeptStepUnknownError || (opts.signal?.aborted && opts.signal.reason === RESTART_INTERRUPT && summary.containerStep)) {
          log(`! ${(e as Error).message}`);
          return finish(summary, opts, config, { outcome: "failed", reason: RESTART_INTERRUPTED, next: summary.state.next, lastOutput: "" });
        }
        if (opts.signal?.aborted) return finish(summary, opts, config, { outcome: "cancelled", reason: "cancelled by user", next: summary.state.next, lastOutput: "" });
        log(`! ${(e as Error).message}`);
        return finish(summary, opts, config, { outcome: "failed", reason: (e as Error).message, next: summary.state.next, lastOutput: "" });
      }
      engine.container = box;
      save();
    }
    // A kept step that was discarded (container gone, another step resumed) runs from its start and waits like any other: its
    // reserved place goes back now, or it would wait behind itself (#1584).
    if (!box || !summary.containerStep) releaseReservedPlace(summary.runId);
    result = await loop(engine, scope, resume?.startAt ?? null, opts.runsDir, userLeft, projectLeft);
    // #1618: a gate (a stop before the step, a budget, a plugin check) ended the run at the kept step before it was picked up. Its
    // container and record would be removed as for any other end, so the run is interrupted instead, as for a failed pickup.
    const pending = summary.containerStep;
    if (pending && result.outcome !== "succeeded" && result.next === pending.stepId && !opts.signal?.aborted && !lost()) {
      engine.keptUncollected = pending.stepId;
      log(`! ${keptStepWaitsLine(pending.stepId, result.reason ?? "no result")}`);
      result = { outcome: "failed", reason: RESTART_INTERRUPTED, next: pending.stepId, lastOutput: result.lastOutput };
    }
  } catch (e) {
    const next = summary.state.next;
    let reason = `internal error: ${(e as Error).message}`;
    if (next !== null && keptStepUncollected(summary, next, { top: true, inContainer: Boolean(box), aborted: Boolean(opts.signal?.aborted) })) {
      engine.keptUncollected = next;
      log(`! ${keptStepWaitsLine(next, reason)}`);
      reason = RESTART_INTERRUPTED;
    }
    result = { outcome: "failed", reason, next, lastOutput: "" };
  } finally {
    // the container goes before the run is marked as no longer running; a run another process took over keeps its container
    // a restart of the server leaves the step that was kept running in the container; every other end removes it (#1467)
    const uncollected = engine.keptUncollected !== undefined && engine.keptUncollected === summary.containerStep?.stepId;
    const keptStep = opts.signal?.reason === RESTART_INTERRUPT || uncollected ? summary.containerStep : undefined;
    if (box && !lost()) {
      if (keptStep) log(`· the run container keeps running: step "${keptStep.stepId}" goes on in it and is picked up when the run resumes`);
      else {
        delete summary.containerStep;
        // the last look at the workspace, while the container is still there (#1473)
        await recordWorkspace(engine, FINAL_CAPTURE);
        await stopRunContainer({ client, summary, log });
      }
    }
    releaseRunCredentials(summary.runId);
    // the run's connector broker (#1741): its port refuses connections from here on
    await closeRunBroker(summary.runId);
    forgetRunHeartbeat(summary.runId);
    unmarkRunning(summary.runId, marker, summary.workspace);
  }
  result = completeRun(policy, evidence, result, summary.totalCostUsd, log);
  return finish(summary, opts, config, result);
}

export const RUN_COMPLETE_DENIED = "the run is marked failed; work it already pushed stays";

/** run.complete for a succeeded result: an enforced deny marks the run failed. Any other result is returned unchanged. Never throws. */
export function completeRun(policy: Pick<RunPolicy, "at"> | undefined, evidence: RunRecorder | undefined, result: LoopResult, runCostUsd: number, log: (msg: string) => void): LoopResult {
  if (result.outcome !== "succeeded") return result;
  const done = policy?.at("run.complete", { runCostUsd });
  if (!done?.denied) return result;
  const reason = refuseRunByPolicy({ log, evidence }, done.denied);
  return { outcome: "failed", reason: `${reason} — ${RUN_COMPLETE_DENIED}`, next: null, lastOutput: result.lastOutput };
}

/** A run of a workspace that is no longer in the list is read-only: nothing is written for it (#824). */
const readOnlyRun = (s: RunSummary): boolean => !knownWorkspace(validWorkspaceId(s.workspace) ? s.workspace : DEFAULT_WORKSPACE);

/** Cancel a run that waits for approval (no process runs for it). Returns the saved run; undefined when it is not waiting, or its workspace is removed. */
export function cancelWaitingRun(runsDir: string, runId: string, config: Config = loadConfig(), by?: Actor): RunSummary | undefined {
  const s = loadRun(runsDir, runId);
  if (!s || s.status !== "waiting" || readOnlyRun(s)) return undefined;
  s.status = "cancelled";
  s.reason = "cancelled by user";
  s.waiting = undefined;
  s.finishedAt = new Date().toISOString();
  if (!removeSignInDir(s.runDir)) appendLiveLog(s.runDir, "! the sign-in folder of this run could not be removed");
  if (!removeReferences(s.runDir)) appendLiveLog(s.runDir, REFERENCES_NOT_REMOVED);
  saveRun(s);
  runRecorder(s).ended(s, { cancelledBy: by });
  finalizeRunEvidence(s);
  emitRunMeasured(s);
  emitRunEnd(s);
  appendLiveLog(s.runDir, "■ cancelled while waiting for approval");
  void notifyRun(config, s).catch(() => {});
  return s;
}

/** Cancel a run that stopped (no process runs for it). Returns the saved run; undefined when it is not stopped. */
export function cancelStoppedRun(runsDir: string, runId: string, config: Config = loadConfig(), by?: Actor): RunSummary | undefined {
  const s = loadRun(runsDir, runId);
  if (!s || s.status !== "stopped" || readOnlyRun(s)) return undefined;
  s.status = "cancelled";
  s.reason = STOPPED_CANCEL_REASON;
  s.finishedAt = new Date().toISOString();
  if (!removeSignInDir(s.runDir)) appendLiveLog(s.runDir, "! the sign-in folder of this run could not be removed");
  if (!removeReferences(s.runDir)) appendLiveLog(s.runDir, REFERENCES_NOT_REMOVED);
  saveRun(s);
  runRecorder(s).ended(s, { cancelledBy: by });
  finalizeRunEvidence(s);
  emitRunMeasured(s);
  emitRunEnd(s);
  appendLiveLog(s.runDir, "■ cancelled while stopped");
  void notifyRun(config, s).catch(() => {});
  return s;
}

/** The approval wait of a waiting run (its resumes, step and start): a decision read for one wait is refused in another. Undefined when the run does not wait. */
export function approvalWaitKey(s: Pick<RunSummary, "resumes" | "waiting">): string | undefined {
  return s.waiting ? `${s.resumes ?? 0}@${s.waiting.stepId}@${s.waiting.since}` : undefined;
}

export class AnswerRefused extends Error {
  constructor(public kind: "state" | "size" | "secrets" | "text", message: string) {
    super(message);
  }
}

/** The question round of a stopped run: an answer read for one round must not land in a later one. */
export function answerWaitKey(s: Pick<RunSummary, "resumes" | "finishedAt">): string {
  return `${s.resumes ?? 0}@${s.finishedAt ?? ""}`;
}

/**
 * Saves an answer with a stopped run that no engine runs. Throws AnswerRefused and writes nothing when it cannot. `undo` puts the old bytes of run.json back.
 * With a `waitKey` (see answerWaitKey) the answer is saved only while the run is still in the round the key names.
 */
export function saveAnswer(runsDir: string, runId: string, text: string, by: string, comments?: string[], waitKey?: string): { run: RunSummary; undo: () => void } {
  const s = loadRun(runsDir, runId);
  if (!s || s.status !== "stopped" || !s.flowDef || !s.state?.next) throw new AnswerRefused("state", "this run did not stop with questions");
  if (waitKey !== undefined && answerWaitKey(s) !== waitKey) throw new AnswerRefused("state", "the run went on since its questions were read");
  let clean: string;
  try {
    clean = requireRedaction().redact(text);
  } catch {
    throw new AnswerRefused("secrets", CANNOT_READ);
  }
  if (Buffer.byteLength(clean) > answerRoom(s)) throw new AnswerRefused("size", `the task and all answers together can be at most ${TASK_MAX_BYTES} bytes`);
  const before = readFileSync(runFile(s.runDir));
  s.answers = [...(Array.isArray(s.answers) ? s.answers : []), {
    at: new Date().toISOString(), text: clean, by, ...(comments?.length ? { comments: [...comments] } : {}), ...(waitKey !== undefined ? { round: waitKey } : {}),
  }];
  saveRun(s);
  // the old bytes go back through the same atomic write as every run.json change: a failed restore keeps the file that is there
  return { run: s, undo: () => replaceRunFile(runFile(s.runDir), before.toString("utf8")) };
}

/** The usage events of a run that ended (nothing for a run that is only stopped or waiting). Never throws. */
function emitRunEnd(run: RunSummary): void {
  try {
    emitUsage(runEndEvents(run));
  } catch {
    /* usage is best effort */
  }
}

const REFERENCES_NOT_REMOVED = "! the reference copies of this run could not be removed";

/** What a driver that lost its lock returns: the run as it is stored now. It writes nothing. */
function leftToOther(summary: RunSummary, opts: CommonOptions): RunSummary {
  opts.log?.(`■ ${DRIVER_LOST}: this process stops and writes nothing more to the run`);
  try {
    return loadRun(opts.runsDir, summary.runId) ?? summary;
  } catch {
    return summary;
  }
}

async function finish(summary: RunSummary, opts: CommonOptions, config: Config, r: LoopResult): Promise<RunSummary> {
  if (opts.driver?.lost()) return leftToOther(summary, opts);
  if (!removeSignInDir(summary.runDir)) appendLiveLog(summary.runDir, "! the sign-in folder of this run could not be removed");
  if (!removeReferences(summary.runDir)) appendLiveLog(summary.runDir, REFERENCES_NOT_REMOVED);
  const back = codexLoginReturnLine(returnCodexLogin(summary.runDir));
  if (back) appendLiveLog(summary.runDir, back);
  summary.status = r.outcome;
  // the fixed interruption text holds no secret, and an unreadable credential store would replace it (#1618)
  summary.reason = r.reason === undefined || r.reason === RESTART_INTERRUPTED ? r.reason : redactText(r.reason);
  summary.state.next = r.next;
  if (r.outcome !== "waiting") summary.waiting = undefined;
  summary.stepStartedAt = undefined;
  summary.modelWait = undefined;
  summary.finishedAt = new Date().toISOString();
  // a planned pause for an update (#1588) is not a failure: the healing figures (#1568) do not count it
  const healing = healingAtEnd(healingOf(summary.healing), r, { at: summary.finishedAt, runId: summary.runId, interrupted: r.reason === RESTART_INTERRUPTED && !r.paused });
  if (healing) summary.healing = healing;
  // The real outcome is saved first: a crash during the model call must not lose it.
  saveRun(summary);
  // what the tests of this run changed on this computer, counted per repository (never throws)
  recordHomeChanges(summary, { log: (l) => appendLiveLog(summary.runDir, l) });
  opts.onUpdate?.(summary);
  runRecorder(summary).ended(summary, { failedStep: r.failedStep, cancelledBy: opts.cancelledBy?.() });
  finalizeRunEvidence(summary); // only for a run that ended; a failure is one line in the live log and no manifest
  if (r.outcome === "failed") {
    // One short model call for the cause; its note and cost are saved in a second update.
    const ex = await explainFailure({ run: summary, config, runsDir: opts.runsDir, claudeBin: opts.claudeBin, signal: opts.signal, userDailyBudget: opts.userDailyBudget }).catch(() => undefined);
    if (opts.driver?.lost()) return leftToOther(summary, opts);
    if (ex) {
      summary.totalCostUsd += ex.costUsd;
      if (ex.note) {
        summary.failureNote = ex.note;
        appendLiveLog(summary.runDir, redactText(`✎ why it failed: ${ex.note.why}`));
      }
      saveRun(summary);
      opts.onUpdate?.(summary);
    }
  }
  emitRunMeasured(summary); // after the evidence is final and the last cost is added; nothing for a run that is only stopped or waiting
  emitRunEnd(summary);
  await notifyRun(config, summary).catch(() => {});
  if (summary.status === "stopped") {
    // Cancelled while the notification ran: the saved cancel stands, and the caller must see it.
    const disk = loadRun(opts.runsDir, summary.runId);
    if (disk?.status === "cancelled" && isStoppedCancel(disk.reason)) Object.assign(summary, { status: disk.status, reason: disk.reason, finishedAt: disk.finishedAt });
  }
  return summary;
}

/** Where a resume should restart after the run stopped at `step`. */
function resumePoint(step: Step, scope: Scope, engine: Engine): string {
  if (step.resume_from) return step.resume_from;
  if (!step.jump_only) return step.id;
  // A handler: go back to the step that jumped here.
  const mine = engine.summary.history.filter((h) => (h.parent ?? "") === scope.prefix.slice(0, -1));
  return mine.at(-2)?.id.slice(scope.prefix.length) ?? step.id;
}

/**
 * Ends the run before `stepId` for a waiting restart (#1588). The resume is queued first, with where it goes on
 * (`savePause`), then run.json is written. A crash between the two writes leaves the queued resume, which applies the
 * pause (`applyPauseIntent`). False when the resume could not be queued, or run.json could not be written and the queued
 * resume was taken back: the run goes on. A queued resume that cannot be taken back keeps the run paused.
 */
function pauseRun(engine: Engine, flow: Pick<Flow, "steps">, stepId: string): boolean {
  const { summary } = engine;
  const before = { next: summary.state.next, retryStep: summary.retryStep, pausedForUpdate: summary.pausedForUpdate };
  const entry = pauseEntry(flow, summary.history, stepId);
  // paused again while it still takes its areas back: the step it was first paused before stays
  const intent: RestartPauseIntent = { step: before.pausedForUpdate?.step ?? stepId, next: entry.next, retryStep: entry.retryStep ?? summary.retryStep };
  let problem = "the resume could not be saved";
  if (engine.savePause?.(intent) !== false) {
    applyPauseIntent(summary, intent);
    try {
      engine.save();
      engine.log(`■ paused before "${stepId}" for an update: it goes on with this step after the restart${entry.next === stepId ? "" : " (it takes its code areas again first)"}`);
      return true;
    } catch (e) {
      problem = (e as Error).message;
      // the run goes on only when its queued resume is gone: else a later start would repeat what it does from here
      if (engine.dropPause?.() === false) {
        engine.log(`! run.json could not be written before "${stepId}" (${problem}) and the queued resume cannot be removed: the run stays paused, and that resume goes on with it`);
        return true;
      }
    }
  }
  summary.state.next = before.next;
  summary.retryStep = before.retryStep;
  summary.pausedForUpdate = before.pausedForUpdate;
  engine.log(`! could not pause before "${stepId}" for an update: ${problem} — the run goes on`);
  return false;
}

/** Puts a queued pause into the run: where it goes on, and the step it waits before. */
function applyPauseIntent(summary: RunSummary, p: RestartPauseIntent): void {
  summary.state.next = p.next;
  summary.retryStep = p.retryStep;
  summary.pausedForUpdate = { at: new Date().toISOString(), step: p.step };
}

/** What a plugin check gets (#786): ids, names and counts only. No task, issue text or paths. */
function checkInput(summary: RunSummary, point: CheckPoint, at?: { step: { id: string; type: string }; scope: Scope; visit: number }): PluginCheckInput {
  const facts = baseFacts(summary);
  const n = Number(summary.vars?.issue);
  const repository = repositoryFact(summary.vars);
  return {
    point,
    runId: summary.runId,
    flow: String(facts.flow ?? summary.flow),
    workspace: summary.workspace ?? "default",
    owner: facts.owner as PluginCheckInput["owner"],
    ...(repository ? { repository } : {}),
    ...(Number.isInteger(n) && n > 0 ? { issue: n } : {}),
    ...(at ? { step: `${at.scope.prefix}${at.step.id}`, stepType: at.step.type, visit: at.visit } : {}),
    runCostUsd: Number.isFinite(summary.totalCostUsd) ? summary.totalCostUsd : 0,
  };
}

/** The run.before check (#786): the reason that stops the run, or undefined. */
async function runBeforeStop(summary: RunSummary, log: (l: string) => void): Promise<string | undefined> {
  if (!hasPluginChecks("run.before")) return undefined;
  const r = await askPluginChecks("run.before", checkInput(summary, "run.before"), log);
  return r.stop ? `stopped by plugin ${r.stop.plugin}: ${r.stop.reason}` : undefined;
}

async function loop(engine: Engine, scope: Scope, startAt: string | null, runsDir: string, userLeft: () => number | undefined, projectLeft: () => number | undefined): Promise<LoopResult> {
  const { flow, ctx, visits } = scope;
  const { summary, config } = engine;
  const steps = flow.steps;
  const indexOf = new Map(steps.map((s, i) => [s.id, i]));
  const sequential = (i: number) => {
    while (i < steps.length && steps[i]!.jump_only) i++;
    return i;
  };
  const top = scope.depth === 0;
  const setNext = (id: string | null) => {
    if (top) summary.state.next = id;
  };

  let idx = startAt ? (indexOf.get(startAt) ?? -1) : sequential(0);
  if (idx < 0) return { outcome: "failed", reason: `unknown step "${startAt}"`, next: null, lastOutput: "" };
  let lastOutput = "";

  // a restart of the server stops the run with the "interrupted" reason, so the watchers resume it
  const stopReason = (fallback: string) => (engine.signal?.reason === RESTART_INTERRUPT ? RESTART_INTERRUPTED : fallback);
  // a driver that lost its lock records nothing more, also inside a sub-flow; finish() then writes nothing
  const lostResult = (): LoopResult => ({ outcome: "stopped", reason: DRIVER_LOST, next: summary.state.next, lastOutput });
  while (idx < steps.length) {
    if (engine.lost?.()) return lostResult();
    const step = steps[idx]!;
    setNext(step.id);
    const here = () => ({ next: summary.state.next, lastOutput });
    if (engine.signal?.aborted) return { outcome: "cancelled", reason: stopReason("cancelled by user"), ...here() };
    // no await between the abort check and stopBefore: a safe restart relies on it to never cut a push or merge step
    const stopNow = top ? engine.stopBefore?.(step.id) : undefined;
    if (stopNow === RESTART_PAUSE) {
      // a step still running in the kept container is picked up first (#1618): pausing before it would leave it uncollected.
      // false from pauseRun: the pause could not be saved, so the run goes on with the step (the drain limit is the backstop)
      const kept = Boolean(engine.container) && summary.containerStep?.stepId === step.id;
      if (!kept && pauseRun(engine, flow, step.id)) return { outcome: "cancelled", reason: RESTART_INTERRUPTED, paused: true, ...here() };
    } else if (stopNow) {
      engine.log(`■ stopped before "${step.id}": ${stopNow}`);
      return { outcome: "stopped", reason: stopNow, ...here() };
    }

    // The cap of the project (#792) stops the run at every step boundary, whatever the free fallback or the kind of step:
    // it is the only budget a fallback does not lift, and the run goes on by itself the next day.
    const pl = projectLeft();
    if (pl !== undefined && pl <= 0) {
      engine.log(`■ stopped before "${scope.prefix}${step.id}": the project's daily limit is reached`);
      return { outcome: "stopped", reason: PROJECT_BUDGET_REASON, ...here() };
    }

    // The spending limit of the issue and the plugin checks (#786): a stop here is not a failure. Inside a sub-flow the
    // parent loop ends the run too (engine.nestedStop), so `on_failure` is not followed.
    const gate = await engine.stepGate?.(step, scope, (visits[step.id] ?? 0) + 1);
    if (engine.lost?.()) return lostResult();
    if (gate) {
      engine.log(`■ stopped before "${scope.prefix}${step.id}": ${gate}`);
      if (!top) engine.nestedStop ??= gate;
      return { outcome: "stopped", reason: gate, ...here() };
    }

    const runCap = config.cost_limits ? summary.flowDef.limits.max_cost_usd : undefined;
    const overRun = runCap !== undefined && summary.totalCostUsd >= runCap;
    const overDay = config.cost_limits && config.daily_budget_usd !== undefined && spentToday(runsDir) >= config.daily_budget_usd;
    // Shell and approval steps cost nothing, so they still run (e.g. posting what was already paid for).
    const costsMoney = step.type !== "shell" && step.type !== "approval";
    let overUser = false;
    if (costsMoney && !overRun && !overDay && !engine.budgetFallback) {
      const l = userLeft();
      overUser = l !== undefined && l <= 0;
    }
    if (costsMoney && (overRun || overDay || overUser) && !engine.budgetFallback) {
      // in a user's boxed run only a local model is free: Codex there is paid by key
      const free = budgetFallback(config, runSandbox(summary, config) === "on");
      if (free) {
        engine.budgetFallback = free;
        engine.log(budgetFallbackLine(overRun ? "run" : overDay ? "daily" : "owner", free));
      } else if (overRun) {
        return { outcome: "failed", reason: `run budget of $${runCap} reached`, ...here() };
      } else if (!overDay) {
        return { outcome: "stopped", reason: USER_BUDGET_REASON, ...here() };
      } else {
        return { outcome: "stopped", reason: `daily budget of $${config.daily_budget_usd} reached — resume tomorrow`, ...here() };
      }
    }

    // #1573: the dependency volumes of the run container: between two steps, and before the visit is counted
    if (engine.container && step.type !== "approval") {
      const failed = await depsBeforeStep(engine, step);
      if (engine.lost?.()) return lostResult();
      if (engine.signal?.aborted) return { outcome: "cancelled", reason: stopReason("cancelled by user"), ...here() };
      if (failed) {
        engine.log(`! ${failed}`);
        if (!top) engine.depsFailed = failed;
        return { outcome: "failed", reason: failed, ...here() };
      }
    }

    // past the lock steps a paused run has its areas again: the pause is over
    if (top && summary.pausedForUpdate && step.id !== "claim_areas" && step.id !== "wait_for_area") summary.pausedForUpdate = undefined;
    const visit = (visits[step.id] = (visits[step.id] ?? 0) + 1);
    const maxVisits = step.max_visits ?? flow.defaults.max_visits ?? DEFAULT_MAX_VISITS;
    if (visit > maxVisits) return { outcome: "failed", reason: `step "${scope.prefix}${step.id}" exceeded max_visits (${maxVisits})`, ...here(), problem: { cause: "loop-limit", step: scope.prefix + step.id } };
    if (top && step.type !== "shell" && step.type !== "approval") {
      if (engine.container) {
        await contextBeforeStepInContainer(engine);
        if (engine.lost?.()) return lostResult(); // the context wait may have cost the run its owner
      } else {
        contextBeforeStep(engine);
      }
    }

    engine.log(`▶ ${scope.prefix}${step.id} (${step.type}${visit > 1 ? `, visit ${visit}` : ""})`);
    const startedAt = new Date();
    const logFile = newLogFile(engine, scope.prefix + step.id);
    const meter: ProcessMeter = {};
    let res: StepResult;
    let ranAndFailed = false;
    if (top && step.type !== "approval") {
      summary.stepStartedAt = startedAt.toISOString();
      engine.save();
    }

    const identity = stepIdentity(step, scope.prefix, visit);
    if (step.type === "approval") {
      const d = engine.decision;
      if (top && d && d.stepId === step.id) {
        engine.decision = undefined;
        engine.accessFailed = false;
        const began = beginStep(engine, scope, step, identity);
        const consumed = began?.denied ? undefined : engine.policy?.at("approval.consume", { step: step.id }, identity);
        if (began?.denied) res = refuseByPolicy(engine, identity, began.denied);
        else if (consumed?.denied) res = refuseByPolicy(engine, identity, consumed.denied);
        else {
          engine.evidence?.stepDecided(identity, d.approved, engine.actor ?? SYSTEM_ACTOR);
          res = { ok: d.approved, output: `${d.approved ? "approved" : "rejected"} by ${d.by ?? "someone"}${d.note ? `: ${d.note}` : ""}` };
          if (!d.approved) res.error = "rejected";
          if (!d.approved && top) endCheckRound(summary); // the round ends: what worked is kept as "worked", the marks go
        }
      } else if (top && step.outside) {
        // an outside gate (#1772): a plugin's gate answers instead of a person; the run waits here by asking it
        engine.accessFailed = false;
        const began = beginStep(engine, scope, step, identity);
        if (began?.denied) res = refuseByPolicy(engine, identity, began.denied);
        else {
          summary.stepStartedAt = startedAt.toISOString();
          engine.save();
          // The gate is told which occurrence of the step this is. `visit` is not that: a resume clears the visit counters, so it
          // would ask about "visit 1" again. The saved history is not cleared; an interrupted ask records nothing, so a resume
          // keeps its number, and each recorded pass or refusal gives the next occurrence a new one.
          const occurrence = summary.history.filter((h) => h.id === step.id).length + 1;
          // the gate may be named by a setting (`{{vars.merge_approval_gate}}`); an exact-commit approval (#1722) also reads the facts of the change
          const gateName = resolveGateName(step.outside.gate, (s) => render(s, ctx));
          const requestBase = outsideRequestBase(summary, step.id, occurrence, step.outside.wait_for);
          const exact = step.outside.exact_commit === true;
          const recordAs = (commit: string) => ({ step: step.id, gate: gateName ?? "-", commit, at: new Date().toISOString() });
          const record = (commit: string, o: OutsideOutcome): void => {
            // every outcome is a record; a record that cannot be written is said, and there is no approval either way
            const written = recordApprovalOutcome(summary.runDir, { ...recordAs(commit), ...o, reason: redactText(o.reason), ...(o.answeredCommit ? { answeredCommit: o.answeredCommit } : {}) });
            if (!written) engine.log("! the outside approval could not be recorded — there is no approval");
          };
          const asked = exact ? prepareExactCommit(summary.runDir, runHeadCommit(summary)) : undefined;
          // the facts file is written by a step: where the engine has git, it counts the change again and makes the security part from the run folder
          const prepared = asked && "change" in asked
            ? verifyChange(summary.workdir, summary.runDir, asked.change, { gateOn: gateCommands(summary.vars?.merge_gate_cmds).commands.length > 0, inContainer: ranInContainer(summary) })
            : asked;
          const preflight = gateName === undefined
            ? "the approval gate name is not valid (1 to 40 lower-case letters, digits or dashes)"
            : prepared && "stop" in prepared ? prepared.stop : undefined;
          let got: StepResult | "cancelled";
          if (preflight !== undefined) {
            const commit = prepared && "change" in prepared ? prepared.change.commit : (runHeadCommit(summary) ?? "0".repeat(40));
            if (exact) record(commit, { outcome: "none", reason: preflight });
            engine.log(redactText(`! outside approval: ${preflight}`));
            got = { ok: false, output: preflight, error: preflight, outsideStop: preflight };
          } else {
            const change = prepared && "change" in prepared ? prepared.change : undefined;
            got = await outsideGateStep({ on_failure: step.on_failure, outside: { ...step.outside, gate: gateName ?? step.outside.gate } }, { ...requestBase, ...(change ? { change } : {}) }, {
              log: (l) => engine.log(redactText(l)),
              signal: engine.signal,
              lost: engine.lost,
              message: redactText(render(step.message, ctx)),
              // a plugin's pass is an approval decision: the policy sees it as one
              beforePass: ({ plugin, answer }) => {
                const consumed = engine.policy?.at("approval.consume", { step: step.id }, identity);
                if (consumed?.denied) return refuseByPolicy(engine, identity, consumed.denied);
                if (!change) return undefined;
                // the yes names this commit (waitForOutsideGate checked); the approval is the server's, written only when its record is
                const reason = redactText(answer.reason ?? "");
                if (approveExactCommit(summary.runDir, { ...recordAs(change.commit), plugin, reason })) return undefined;
                const why = "the outside approval could not be recorded — resume the run to ask again";
                return { ok: false, output: why, error: why, outsideStop: why };
              },
              decided: (o) => {
                if (change) record(change.commit, { ...o, reason: o.reason });
              },
            });
          }
          if (engine.lost?.()) return lostResult();
          if (got === "cancelled") {
            // nothing is recorded: the step asks again when the run goes on (a restart resumes it here)
            visits[step.id] = visit - 1;
            setNext(step.id);
            summary.stepStartedAt = undefined;
            return { outcome: "cancelled", reason: stopReason(`cancelled during step "${step.id}"`), ...here() };
          }
          res = got;
        }
      } else {
        visits[step.id] = visit - 1; // waiting is not a visit
        if (!top) return { outcome: "failed", reason: "approval steps are not supported in sub-flows", ...here() };
        const message = render(step.message, ctx);
        summary.waiting = { stepId: step.id, message, since: new Date().toISOString() };
        engine.log(`⏸ waiting for approval: ${message}`);
        return { outcome: "waiting", reason: message, next: step.id, lastOutput };
      }
    } else {
      engine.accessFailed = false;
      const began = beginStep(engine, scope, step, identity);
      if (began?.denied) res = refuseByPolicy(engine, identity, began.denied);
      else {
        // only a top-level claude or shell step can go on in the run container through a restart (one record in run.json, #1467)
        // a retry that was held for Docker (#1572) is not run before Docker answers again (also after a restart); a hold that ends
        // without an answer fails the step, and nothing of it runs
        const hold = summary.dockerHold;
        const box = engine.container;
        const waited = box && hold?.step === scope.prefix + step.id ? await waitForDockerBeforeRetry(box, engine, step.id, scope.prefix, hold.until) : undefined;
        if (waited === "cancelled") return { outcome: "cancelled", reason: stopReason(`cancelled during step "${step.id}"`), ...here() };
        if (waited !== undefined) summary.dockerHold = undefined;
        if (waited === "fail") {
          res = { ok: false, output: "", error: DOCKER_SHARING_STOPPED, dockerSharing: true };
          ranAndFailed = false; // nothing ran: the failure is not retried
        } else {
          if (keepsThroughRestart(step, top)) engine.keptStepId = step.id;
          try {
            res = await executeStep(step, scope, engine, logFile, meter);
          } catch (e) {
            res = { ok: false, output: "", error: (e as Error).message };
          } finally {
            engine.keptStepId = undefined;
          }
          ranAndFailed = !res.ok; // before the checks: a command that ran fine is never run again for a failed check
          // a step with repo_ops was checked before its requests ran (repo-requests.ts)
          if (!(step.type === "claude" && stepRepoOps(step))) res = applyChecks(step, res);
        }
      }
    }
    // #1618: whatever ended the step (a refusal, a failed credential read, an error), a kept step that was not picked up has no
    // result: nothing is recorded, `on_failure` is not followed, and the run is interrupted again
    if (keptStepUncollected(summary, step.id, { top, inContainer: Boolean(engine.container), aborted: Boolean(engine.signal?.aborted) })) {
      engine.keptUncollected = step.id;
      engine.log(`! ${keptStepWaitsLine(step.id, res.error || res.output || "no result")}`);
      visits[step.id] = visit - 1;
      setNext(step.id);
      return { outcome: "failed", reason: RESTART_INTERRUPTED, next: step.id, lastOutput };
    }
    if (top) summary.stepStartedAt = undefined; // recordStep saves it
    res ={ ...res, output: redactText(res.output), ...(res.error === undefined ? {} : { error: redactText(res.error) }) };
    const paths = await stepAfterPaths(engine);
    // looked at after the last wait before the record: the step may have run for hours
    if (engine.lost?.()) return lostResult();
    // the build provenance of a release (#1723): the server records the commit after `resolve` and signs after `build`
    if (top && res.ok) {
      const prov = await releaseProvenanceAfterStep({
        flow: summary.flow, flowDef: summary.flowDef, stepId: step.id, ok: res.ok, runDir: summary.runDir, runId: summary.runId, startedAt: summary.startedAt,
        vars: scope.ctx.vars, ...(engine.container ? { container: containerReleaseTransport(engine.container) } : {}), delivery: engine.deliverySettings?.() ?? config.delivery,
        dataDir: process.env.FACTORY_HOME ?? factoryHome(), runsDir: engine.runsDir ?? dirname(summary.runDir), signal: engine.signal, lost: engine.lost,
      });
      if (prov.line) engine.log(prov.line);
      if (prov.failure) res = { ...res, ok: false, error: prov.failure, output: `${res.output}\n${prov.failure}` };
      if (engine.lost?.()) return lostResult();
    }
    const retryKey = scope.prefix + step.id;
    const tries = summary.shellRetry?.step === retryKey ? summary.shellRetry.tries : 0;
    const failureRetries = shellFailureRetries();
    // only the top level keeps a resume position, so only there a crashed agent step can be tried again safely
    const agentRetries = top ? agentFailureRetries() : 0;
    const ownFailurePath = step.on_failure !== undefined || (step.type === "claude" && step.on_no_result !== undefined);
    const failureHandler = hasFailureHandler(step);
    // a repo_ops step whose requests did not run and that has no connectors has no effect to repeat (requests run only after success)
    const externalEffects = step.type === "claude" && repoEffectsMayHaveRun(step, res);
    const shellRetryBefore = summary.shellRetry;
    const notRun = !res.ok && ownTestRunNotStarted(res.output, logFile);
    // set before the record is saved: the failed record and the retry used are written together
    if (!res.ok && stepRetryAction({ stepType: step.type, ownFailurePath, failureHandler, notRun, error: res.error, output: res.output, accessFailed: engine.accessFailed, envFailed: res.envFailed, ranAndFailed, tries, failureRetries, agentRetries, crashed: res.crashed, externalEffects })) {
      summary.shellRetry = { step: retryKey, tries: tries + 1 };
    }
    const rec = recordStep(step, scope, engine, res, startedAt, logFile, visit, meter, paths);
    // the statement written into a run container counts as published only now (#1787); a crash before this line is recovered by the next build
    if (top && rec.ok && res.ok && engine.container && step.id === "build" && summary.flow === RELEASE_BUILD_FLOW) clearPublishingMarker(summary.runDir);
    if (engine.container) collectDeps(engine);
    // the delivery contract of a run in a container reads its git facts through the container, after the step is recorded (#1469)
    if (!scope.prefix && engine.container) {
      await deliveryAfterStepInContainer(engine);
      if (engine.lost?.()) return lostResult();
    }
    // the workspace of a run in a container is recorded after every step, also a nested one (#1473)
    if (engine.container && step.type !== "approval") {
      await recordWorkspace(engine, scope.prefix + step.id);
      if (engine.lost?.()) return lostResult();
    }
    res = { ...res, ok: rec.ok, error: rec.error, held: rec.held, limited: rec.limited };
    lastOutput = res.output;
    if (res.held && top) {
      summary.shellRetry = shellRetryBefore;
      // Content waits for a person: stop here, keep the hold in run.json, and run this step again on resume.
      summary.heldContent = { step: step.id, sha256: res.held };
      visits[step.id] = visit - 1;
      setNext(step.id);
      return { outcome: "stopped", reason: res.error ?? "content needs a person's approval", next: step.id, lastOutput };
    }
    if (res.limited) {
      summary.shellRetry = shellRetryBefore;
      visits[step.id] = visit - 1; // try again from here; a limit is not a real attempt
      setNext(step.id);
      // A sign-out says what to do itself; a usage limit just needs time.
      const reason = /^signed out —/.test(res.error ?? "") ? res.error! : `${res.error} — continues automatically after the limit resets (or resume it)`;
      return { outcome: "stopped", reason, next: step.id, lastOutput };
    }
    if (res.refusedCommand) {
      summary.shellRetry = shellRetryBefore;
      // The step needs a command that is refused: one stop that names it, not a loop through the fix steps. A resume runs the step again.
      visits[step.id] = visit - 1;
      setNext(step.id);
      const reason = res.error ?? res.refusedCommand;
      const problem = { cause: "refused-command" as const, step: scope.prefix + step.id };
      if (!top) {
        if (engine.nestedStop === undefined) engine.nestedProblem = problem;
        engine.nestedStop ??= reason;
      }
      return { outcome: "stopped", reason, next: step.id, lastOutput, problem };
    }
    if (res.outsideStop !== undefined && top) {
      // an outside gate refused, or could not decide (#1772): one stop that names why; a resume asks the gate again
      summary.shellRetry = shellRetryBefore;
      visits[step.id] = visit - 1;
      setNext(step.id);
      return { outcome: "stopped", reason: res.outsideStop, next: step.id, lastOutput };
    }
    if (engine.signal?.aborted) return { outcome: "cancelled", reason: stopReason(`cancelled during step "${step.id}"`), ...here() };
    if (engine.depsFailed !== undefined) {
      // a failed restore inside a sub-flow fails the run: `on_failure` of the parent step is not followed
      const reason = engine.depsFailed;
      if (top) engine.depsFailed = undefined;
      visits[step.id] = visit - 1;
      setNext(step.id);
      return { outcome: "failed", reason, next: step.id, lastOutput };
    }
    if (engine.nestedStop !== undefined) {
      // a limit or plugin stop inside a parallel step or a sub-flow: each loop up to the top one stops here, and only the
      // top loop clears it, so the parent of a sub-flow never sees an ordinary failure (on_failure is not followed)
      summary.shellRetry = shellRetryBefore;
      const reason = engine.nestedStop;
      const problem = engine.nestedProblem;
      if (top) {
        engine.nestedStop = undefined;
        engine.nestedProblem = undefined;
      }
      visits[step.id] = visit - 1;
      setNext(step.id);
      return { outcome: "stopped", reason, next: step.id, lastOutput, ...(problem ? { problem } : {}) };
    }

    if (!res.ok) {
      const again = stepRetryAction({ stepType: step.type, ownFailurePath, failureHandler, notRun, error: res.error, output: res.output, accessFailed: engine.accessFailed, envFailed: res.envFailed, ranAndFailed, tries, failureRetries, agentRetries, crashed: res.crashed, externalEffects });
      if (again) {
        // Docker's file sharing stopped (#1572): the retry waits for Docker, not for a set time
        const box = res.dockerSharing ? engine.container : undefined;
        if (!box) engine.log(shellRetryLine(scope.prefix + step.id, res.error, res.output, again));
        if (again.cause === "outage") engine.evidence?.stepRetried(identity, "outage");
        // saved before the wait: a restart during it resumes this step with the retries already used, and waits for Docker first
        summary.shellRetry = { step: retryKey, tries: tries + 1 };
        if (box) summary.dockerHold = { step: retryKey, until: new Date(Date.now() + (box.pollMs?.hold ?? DOCKER_HOLD_MS)).toISOString() };
        setNext(step.id);
        engine.save();
        const held = box
          ? await holdShellRetry({ client: box.client, runId: box.runId, resultsDir: box.resultsDir, log: engine.log, step: scope.prefix + step.id, retry: again, signal: engine.signal, waitMs: box.pollMs?.hold, everyMs: box.pollMs?.every })
          : (await pause(again.waitMs, engine.signal)) ? "retry" : "cancelled";
        if (held === "cancelled") return { outcome: "cancelled", reason: stopReason(`cancelled during step "${step.id}"`), ...here() };
        if (engine.lost?.()) return lostResult();
        if (box) summary.dockerHold = undefined; // Docker answered, or the hold ended: no hold is pending any more
        if (held === "retry") {
          visits[step.id] = visit - 1; // a try again is not a new visit
          continue;
        }
        // a step with a failure path that now fails for another reason was not out of retries: no such line
      } else if (noRetryLeft({ stepType: step.type, ownFailurePath, failureHandler, notRun, error: res.error, output: res.output, ranAndFailed, tries, crashed: res.crashed, externalEffects })) engine.log(noRetryLeftLine(scope.prefix + step.id, tries));
    }
    if (summary.shellRetry?.step === retryKey) summary.shellRetry = undefined; // no try again is pending for this step

    const routed = res.ok ? step.routes?.find((r) => new RegExp(r.if, "m").test(res.output))?.goto : undefined;
    // A story handed over for being too big: only a real split or a real question goes on.
    const tooBig = top && step.id === "force_split" ? ctx.steps.implement?.too_big : undefined;
    if (tooBig && !splitAnswered(routed, res.output)) {
      return { outcome: "failed", reason: `step "force_split" failed: ${res.ok ? "the planner gave no split and no question" : (res.error ?? "the planner failed")} (${tooBig})`, ...here(), failedStep: identity };
    }
    if (top && !res.ok) markPlanCheckFailed(summary, step.id);
    // a run in a container gets the git facts of plan carry from the container first; the owner is checked again after the wait
    const carryDeps = top && res.ok && engine.container && (step.id === "post_plan" || step.id === PLAN_CHECK_STEP) ? await carryDepsInContainer(summary, step.id, engine.container, engine.signal) : {};
    if (engine.container && engine.lost?.()) return lostResult();
    const carryStop = top && res.ok ? carryRunSkills(summary, config, step.id, engine.log, carryDeps) : undefined;
    const skillStop = carryStop ?? (top && res.ok ? planRunSkills(summary, config, step.id, engine.log) : undefined);
    if (top && res.ok) recordPlanChecks(summary, step.id, engine.log);
    // after a retry: once the areas are claimed again, go on at the step that ran out of time (a WAIT_AREA route keeps it)
    const retryStep = top && res.ok && !routed && step.id === "claim_areas" && summary.retryStep && indexOf.has(summary.retryStep) ? summary.retryStep : undefined;
    if (retryStep) summary.retryStep = undefined;
    // a step that could not sign in, or whose test environment could not be used, ends the run: `on_failure` is not followed
    // an agent that ended without a result (no result event, or out of time) may have its own jump (`on_no_result`); other failures follow on_failure
    const noResultTo = !res.ok && step.type === "claude" && endedWithoutResult(res.error) ? step.on_no_result : undefined;
    const target = res.ok ? (routed ?? retryStep ?? step.on_success ?? "next") : engine.accessFailed || res.envFailed ? "fail" : (noResultTo ?? step.on_failure ?? "fail");
    if (skillStop && target === "end") {
      // the gate ends the flow: stop at the gate itself, so a resume runs it again and checks the skills again
      setNext(step.id);
      return { outcome: "stopped", reason: skillStop, ...here(), problem: { cause: "skills" } };
    }
    if (target === "end") return { outcome: "succeeded", next: null, lastOutput };
    if (target === "fail") {
      // A story of a watcher that ran out of time is tried again: the run stops (no failure path, no model call) and the watcher resumes it.
      const asked = {
        top,
        stepType: step.type,
        ownFailurePath: step.on_failure !== undefined,
        error: res.error,
        accessFailed: engine.accessFailed,
        storyRun: isStoryRun(summary),
        limit: config.auto_retry?.timeouts ?? 2,
        used: () => timeLimitsUsed(summary, listRunBriefs(runsDir)),
      };
      const again = timeLimitAction(asked);
      if (again) {
        const reason = timeLimitReason(step.id, again.attempt, again.of);
        summary.timeLimits = [...(summary.timeLimits ?? []), { at: new Date().toISOString(), step: step.id, attempt: again.attempt, of: again.of }];
        const entry = retryEntry(flow, summary.history, step.id);
        setNext(entry.next);
        summary.retryStep = entry.retryStep ?? (step.id === "claim_areas" ? summary.retryStep : undefined);
        engine.log(`■ ${reason}`);
        return { outcome: "stopped", reason, ...here(), problem: { cause: "time-limit", step: step.id } };
      }
      // The retries are used up: a further time-out of `implement` goes to the planner to be split (if the flow can take it).
      const handover = timeLimitHandover({ ...asked, stepId: step.id, flow, coded: () => timeLimitsUsed(summary, listRunBriefs(runsDir), step.id) + (summary.timeoutHandovers ?? 0) });
      if (handover) {
        summary.timeoutHandovers = (summary.timeoutHandovers ?? 0) + 1;
        ctx.steps.implement = { ...ctx.steps.implement, too_big: handover };
        engine.log(`■ ${handover}: to the planner`);
        idx = indexOf.get("force_split")!;
        setNext("force_split");
        engine.save();
        continue;
      }
      return { outcome: "failed", reason: `step "${scope.prefix}${step.id}" failed${res.error ? `: ${res.error}` : ""}`, ...here(), failedStep: identity, ...(res.envFailed ? { envFailed: true } : {}), ...(res.problem ? { problem: res.problem } : {}) };
    }
    if (target === "stop") {
      if (top) {
        const entry = stopEntry(flow, summary.history, step.id, resumePoint(step, scope, engine));
        summary.state.next = entry.next;
        if (entry.retryStep) summary.retryStep = entry.retryStep;
      }
      // a failed step that its own `on_failure: stop` ends is a failure in the record; a planned stop (the step succeeded) is not (#1568)
      const failure = res.ok ? undefined : res.problem ?? failureOf({ outcome: "failed", ...(res.envFailed ? { envFailed: true } : {}), failedStep: identity }, false);
      return { outcome: "stopped", reason: `stopped at step "${scope.prefix}${step.id}" — needs attention`, ...here(), ...(failure ? { problem: failure } : {}) };
    }
    idx = target === "next" ? sequential(idx + 1) : indexOf.get(target)!;
    setNext(steps[idx]?.id ?? null);
    if (skillStop) {
      if (!steps[idx] || carryStop) setNext(step.id); // a carry stop runs the check again on resume
      return { outcome: "stopped", reason: skillStop, ...here(), problem: { cause: "skills" } };
    }
    engine.save();
  }
  return { outcome: "succeeded", next: null, lastOutput };
}
