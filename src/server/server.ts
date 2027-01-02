import { startContainerHelpers, type ContainerHelpers } from "../ops/container-helpers.js";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, parseConfigTextStrict, readConfigText, updateEveryMs, type Config } from "../config.js";
import { metricsPusher, type MetricsPusher } from "../metrics-share/pusher.js";
import { buildShareReport, defaultShareDeps, foundryVersion, sharingAccounts } from "../metrics-share/sources.js";
import { startProvenanceProbes } from "../evidence/provenance.js";
import { SKILL_UPDATE_TICK_MS, skillUpdateSweeper } from "./skill-update-sweep.js";
import { GAP_RUN_LIMIT, GAP_TICK_MS, skillGapSweeper, type SkillGapSweeper } from "./skill-gap-sweep.js";
import { discoverSkills } from "../skills/registry.js";
import { readFindings } from "../monitor/findings.js";
import { isImportPaused } from "../data/import-pause.js";
import { ensureInstall, isOtherInstallPaused, isRetired, retiredState, retiredText } from "../data/install.js";
import { otherInstallDetector } from "../queue/other-install.js";
import { allRunsDirs, listRunsDirsAsync, loadRun, type RunSummary } from "../engine/state.js";
import { needsDockerApiStory } from "../test-env-story.js";
import { hideKeyVars, redactText } from "../credentials/redact.js";
import { providerKeyVars } from "../agents/targets.js";
import { TOKEN_MIN } from "../credentials/store.js";
import { hideAiAccounts, resolvePendingAiAudit }from "../auth/ai-accounts.js";
import { aiTokenStartLine, hideAiToken } from "../auth/ai-token.js";
import { startCopilotTokenRecovery } from "../auth/copilot-token-recovery.js";
import { deployPurgeKeeperLocked, hideDeployToken, hideStoredDeployToken, startDeployTokenRecovery } from "../auth/deploy-token.js";
import { aiSignIn, probeAiSignIn, recheckAiSignIn } from "../auth/ai-sign-in.js";
import { environmentsPurgeKeeperLocked } from "../environments/config.js";
import { startDependencySweep } from "./dependency-sweep.js";
import { startHealthSweep } from "./health-sweep.js";
import { faultPollTargets, startFaultPollSweep } from "./fault-poll-sweep.js";
import { faultSourceFor } from "../fault-sources/contract.js";
import { healthChecksOf, repoChecksPaused } from "../product-faults/health.js";
import { startSignInSweep } from "./sign-in-sweep.js";
import { factoryHome } from "../home.js";
import { homeMoved } from "../home.js";
import { sweepSignInDirs } from "../engine/repo-access.js";
import { releaseEndedReservations, releaseStaleReservations } from "../agents/model-places.js";
import { recoverHeldRunCopies, recoveryLogLines, runAwaitsResume, RUNNING_SWEEP_MS, sweepStaleRunning, type StaleSweep } from "../engine/running.js";
import { settleDeadRuns } from "./dead-runs.js";
import { cleanLine } from "../errors.js";
import { BREAK_GLASS_WATCH_MS, breakGlassWatch } from "../engine/policy-break-glass.js";
import { Scheduler } from "../queue/scheduler.js";
import { reconcileSupersededInBatches, releaseSettled, retainedSuccesses } from "../release/superseded.js";
import { reportDockerApi } from "../test-env-report.js";
import { RunIndex } from "../engine/run-index.js";
import { steppedAsideFor } from "../queue/watcher.js";
import { WatcherManager } from "../queue/watchers.js";
import { RESET_DRAIN_MS, closeResets, resumeResetMails } from "./forgot-password.js";
import { hasDirectory } from "../auth/directory.js";
import { SESSION_RECHECK_MS, authRoutes, meRoutes, passwordRoutes, requireSession, sessionAlive, sessionUserFresh } from "./api-auth.js";
import { replayPlatformLoginAudits } from "../auth/platform-logins.js";
import { disposePlatformAccess, platformAccessOn, platformRoutes, preparePlatformAccess, refreshStream, usePlatformAccess, type PlatformTarget } from "./platform-access.js";
import { platformWatchTarget } from "./workspace-scope.js";
import { metricsShareRoutes } from "./api-metrics-share.js";
import { jiraMayAnswer, jiraPersonOf, linearPersonOf } from "./jira-people.js";
import { mailNotifyRoutes } from "./api-mail-notify.js";
import { adminRoutes } from "./api-admin.js";
import { connectorRoutes } from "./api-connectors.js";
import { mailRoutes } from "./api-mail.js";
import { copilotTokenRoutes } from "./api-copilot-token.js";
import { deployTokenRoutes } from "./api-deploy-token.js";
import { autonomyRoutes } from "./api-autonomy.js";
import { outcomeRoutes } from "./api-outcomes.js";
import { reliabilityRoutes } from "./api-reliability.js";
import { suppliedAlertSources } from "../alert-sources/contract.js";
import { alertsOfIncidents, sendAlerts, startAlertRetrySweep } from "./alert-service.js";
import { startAlertSourceSweep } from "./alert-source-sweep.js";
import { startSendBackProposals } from "./send-back-service.js";
import { startWeekReport } from "./week-report-service.js";
import { startBackups } from "./backup-service.js";
import { budgetService } from "./budget-service.js";
import { testTimeRoutes } from "./api-test-times.js";
import { securityGateRoutes } from "./api-security-gate.js";
import { skillRoutes } from "./api-skills.js";
import { aiAccountRoutes } from "./api-ai-accounts.js";
import { credentialRoutes } from "./api-credentials.js";
import { monitorRoutes } from "./api-monitor.js";
import { flowRoutes } from "./api-flows.js";
import { runRoutes } from "./api-runs.js";
import { HttpError, isGalleryPath, send, serveStatic } from "./http.js";
import { STARTING, untilReady, type WarmUpStage } from "./warm-up.js";
import { areaWait, forgetHistory, nextRoutes, type RestartState } from "./next.js";
import { governorRoutes } from "./api-governor.js";
import { healthRoutes } from "./health.js";
import type { UpdateView } from "../self-update.js";
import type { SupervisorView } from "../supervise.js";
import type { StartStage } from "../start-progress.js";
import { boardRoutes } from "./board.js";
import { searchRoutes } from "./search.js";
import { TurnNotifier } from "./notifier.js";
import { FeedRecorder, feedRoutes } from "./feed.js";
import { QueueWatch } from "../queue/queue-watch.js";
import { NoticeLog, noticesRoutes, succeededRuns } from "./notices.js";
import { ClarityRecorder, clarityRoutes } from "./clarity.js";
import { busyRoutes } from "./api-busy.js";
import { agentRoleRoutes } from "./api-agent-roles.js";
import { environmentRoutes, previewServiceOf, smokeServiceOf } from "./api-environments.js";
import { deployRoutes, deploysOf } from "./api-deploy.js";
import { onboardingRoutes } from "./api-onboarding.js";
import { stopSignIns } from "../onboarding.js";
import { restartRoutes, type SettingsRestart } from "./api-restart.js";
import type { SafeRestart } from "../safe-restart.js";
import type { ExportHold } from "./data-export-hold.js";
import { BUSY_RENEW_MS, syncBusyCap } from "../ops/busy.js";
import { loadPlugins, pluginBlockedDirs, type PluginRegistry } from "../plugins/load.js";
import { startStallGuard } from "../plugins/stall-guard.js";
import { PLUGIN_PATH, servePluginFile } from "./plugin-files.js";
import { CSP, HSTS, effectiveListen, listenProblem, listenWarning, localUrl, requestAccess } from "./net.js";
import { inContainer } from "../platform/setup.js";
import { ACCOUNT_SWEEP_MS, accountActive, accountSweeper } from "./account-work.js";
import { adoptRuns } from "../auth/run-owner.js";
import { hasIdentityProvider } from "../auth/identity.js";
import { hasAdmin, replayJiraAccountAudit, type User } from "../auth/users.js";
import { auditIdsKeeperLocked, replayAuditIdsChange } from "../auth/audit-ids-cli.js";
import { repoRoutes } from "./api-repos.js";
import { starterRoutes } from "./api-starters.js";
import { epicRoutes } from "./api-epics.js";
import { startCampaignSweep } from "../campaigns/sweep.js";
import { campaignRoutes, campaignSweepDeps } from "./api-campaigns.js";
import { campaignControlRoutes, endedCampaignCleanup } from "./api-campaign-control.js";
import { productFaultRoutes, productSignalRoute, secretFor } from "./api-product-faults.js";
import { scimRoute } from "./api-scim.js";
import { resumeWebhookWork, retryWebhookWork, webhookAdminRoutes, webhookRoute, webhookTicketDone } from "./api-webhooks.js";
import { recoverWebhooks } from "../webhooks/webhooks.js";
import { githubWatchRoutes } from "./api-github-watch.js";
import { safePointRoutes } from "./api-safe-points.js";
import { restoreRoutes } from "./api-restore.js";
import { backfillSonarSwitch, getRepo, listAllRepos, markEnterpriseRepos, recoverSonarHold } from "../auth/repos.js";
import { StoreError } from "../auth/store.js";
import { effectiveLimits } from "../auth/limits.js";
import { type BlockedWatcher, effectiveRepoWatchers, listRepoWatchers, removeOrphanWatchers, repoWatchersMtime, watcherRepoProblem } from "../repos/watchers.js";
import { selfBuild } from "../engine/guards.js";
import { monitorOff, ownRepoTarget, packageRepo, withMonitor } from "../monitor/builtin.js";
import { getUser } from "../auth/users.js";
import { moveConfigWatchers } from "../repos/migrate-watchers.js";
import { foldAcceptanceRun, recoverPendingFolds } from "../repos/review-acceptance.js";
import { isRefinementRun } from "../auth/run-owner.js";
import { settleFinished } from "../refinement/architect.js";
import { advanceChange } from "../refinement/change-request.js";
import { changeRoutes } from "./api-changes.js";
import { REFINEMENT_SWEEP_MS, refinementRoutes, refinementSweeper } from "./api-refinement.js";
import { startProjectBudgetSweep } from "./project-budget-sweep.js";
import { refinementBacklogRoutes } from "./api-refinement-backlog.js";
import { HELP_SWEEP_MS, helpRoutes, helpSweeper, helpTurnsOf } from "./api-help.js";
import { RunWatches } from "./help-watch.js";
import { SelfHeal } from "./help-self-heal.js";
import { previewsOf } from "./api-preview.js";
import { refinementPublishRoutes } from "./api-refinement-publish.js";
import { accessReportRoutes } from "./api-access-report.js";
import { auditRoutes } from "./api-audit.js";
import { settingBackupRoutes } from "./api-setting-backups.js";
import { configBackupRoutes } from "./api-config-backups.js";
import { serviceLineRoutes } from "./api-service-line.js";
import { promotionRoutes } from "./api-promotions.js";
import { AUDIT_SWEEP_MS, auditSweeper, type AuditRecord } from "../auth/audit.js";
import { startAuditDelivery } from "../audit-sinks/contract.js";
import { copilotPurgeKeeperLocked } from "../auth/copilot-token-pending.js";
import { resolveMailIntents } from "../mail/intents.js";
import { replayRoleAudits } from "../auth/roles.js";
import { replayDowngradeAudits } from "../auth/users-downgrade.js";
import { userRoutes } from "./api-users.js";
import { roleRoutes } from "./api-roles.js";
import { serviceAccountRoutes, checkServiceScope } from "./api-service-accounts.js";
import { ServiceSupervisor, type ServicesHandle } from "../services/supervisor.js";
import { watchServiceConfig } from "../services/watch.js";
import { auditClosedEarly, auditNetworkRefusal, auditRefused, checkServiceRepos, clientLabel, newServiceCall, serviceBearer, serviceCaller, serviceOk, serviceStillAllowed, type ServiceCall } from "./service-requests.js";
import type { LockGaps } from "../monitor/detectors.js";
import { lockReadComplete } from "../monitor/lock-scan.js";
import { logRing, readAllAreaLocks } from "../monitor/monitor.js";
import { diskIsLow, diskWatch, readFreeSpace, type FreeSpace } from "../disk.js";
import { runContainersOn, socketClient } from "../containers/run-steps.js";
import { containerTarget } from "../containers/requests.js";
import { DependencyHealth, diskState, serverDependencyChecks } from "../health/dependencies.js";
import { DependencyRepair, PERIODS_FILE, containerServiceControl, indexedStaleRuns, type ServiceControl } from "../health/repair.js";
import { WorkspaceCleaner } from "../engine/workspace-cleanup.js";
import { authorizeAsking, findRule, ruleKey, type Rule } from "./permissions.js";
import { prepareSight } from "./access-check.js";
import { ownAccessScope } from "./access-scope.js";
import { sinceRoutes } from "./since.js";
import { turnIssues, yourTurnRoutes } from "./your-turn.js";
import { USER_ERROR, movedText } from "./user-view.js";
import { turnActionRoutes } from "./turn-actions.js";
import { turnChangeRoutes } from "./turn-change.js";
import { READ_ONLY, asParam, viewAsRoutes, viewRunning, viewedUser } from "./view-as.js";
import { closeTelemetry, configureTelemetry } from "../telemetry/telemetry.js";
import { usageIdle } from "../usage/hub.js";

const UI_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../ui");
const YAML_BROWSER_DIR = join(dirname(createRequire(import.meta.url).resolve("yaml/package.json")), "browser");

export interface ServerOptions {
  /** How often the scheduled skill-source check looks whether a check is due, in ms (default 60000). */
  skillUpdateTickMs?: number;
  /** How often the shared metrics push looks for a day to send, in ms (default 60000; off with FACTORY_NO_METRICS_PUSH=1). */
  metricsTickMs?: number;
  repo: string;
  runsDir: string;
  /** 0: a free port picked by the system (tests); the result's `port` is the real one. */
  port: number;
  claudeBin?: string;
  /** Run the watchers (default true). */
  watchers?: boolean;
  /** A new version whose start is not confirmed: no queued run and no watcher starts until releaseStartHold(). */
  startHeld?: boolean;
  /** Development aids (default false): serve the component gallery at /gallery/. */
  dev?: boolean;
  log?: (msg: string) => void;
  /** How often an open response re-checks its session, in ms (default 4000). */
  sessionRecheckMs?: number;
  /** How often runs without an owner are given to the first admin, in ms (default 60000). */
  adoptEveryMs?: number;
  /** How often config.yaml is checked for a change to `services:` (#941). Default 1000. */
  servicesWatchMs?: number;
  /** How often blocked and deleted accounts are checked, in ms (default 2000). */
  accountSweepMs?: number;
  /** How often dropped refinement sessions past their 30 days are removed, in ms (default 600000). */
  refinementSweepMs?: number;
  /** How often stopped runs that the daily cap of their project stopped are looked at again, in ms (#792; default 300000). */
  projectBudgetSweepMs?: number;
  /** How often the approved campaigns file their next stories, in ms (#1763; default 60000). */
  campaignSweepMs?: number;
  /** How often runs that stopped for the AI sign-in are looked at again, in ms (default 60000). */
  signInSweepMs?: number;
  /** How often the alert sources that plugins supply are polled, in ms (#1774; default 60000). */
  alertSourceSweepMs?: number;
  /** How often urgent alerts that not every channel got are tried again, in ms (default 60000; the backoff of 1 and 5 minutes still holds). */
  alertRetrySweepMs?: number;
  /** The clock of the sign-in waits and locks, in ms (default Date.now). A test moves it. */
  signInClock?: () => number;
  /** The clock of the "view as user" previews, in ms (default Date.now). A test moves it. */
  viewAsClock?: () => number;
  /** How often old audit lines are removed, in ms (default one day). */
  auditSweepMs?: number;
  /** How often the stored watchers are read again after the file could not be read, in ms (default 30000). */
  watcherRetryMs?: number;
  /** How long the publish plan waits for GitHub, in ms (default 15000). A test makes it short. */
  ghTimeoutMs?: number;
  /** How many pages of 100 open issues are read to find dependants (default 10). A test makes it small. */
  openIssuePages?: number;
  /** How often the change feed takes a snapshot, in ms (#868; default 5000). A test makes it short. */
  feedTickMs?: number;
  /**
   * Called once the server listens. The heavy start-up work (starting queued runs, the first look at the runs, the watchers and
   * the managed services) waits until it settles, at most `afterListenMaxMs`. Without it, that work is done at once.
   */
  afterListen?: (url: string) => unknown;
  /** The longest the start-up work waits for `afterListen`, in ms (default 60000). */
  afterListenMaxMs?: number;
  /** Reads the free space of a disk (default: the real one; off when FACTORY_NO_DISK_CHECK=1). A test passes its own. */
  freeSpace?: FreeSpace;
  /** How often a new run held for the run container service is looked at again, in ms (default 30000). A test makes it short. */
  containersRecheckMs?: number;
  /** The self-repair (#1599) with its own service control and waits. Tests only: without it, FACTORY_NO_SELF_REPAIR=1 turns the repair off. */
  repair?: { service: ServiceControl; waitMs?: number; pollMs?: number };
  /** The clock of the workspace clean-up (default: the real one; the clean-up is off when FACTORY_NO_WORKSPACE_CLEANUP=1 unless a clock is given). A test passes its own. */
  cleanupNow?: () => number;
  /**
   * Start read-only: load, build the run index and listen, but write nothing and start no work or timers until `begin()`.
   * The API answers only /api/ready and /api/live until then.
   */
  warmUp?: boolean;
  /** The stages of a warm-up start, as they are reached. */
  onStage?: (stage: WarmUpStage) => void;
  /** Test hook: the probe of the AI sign-in. */
  signInProbe?: NonNullable<Parameters<typeof probeAiSignIn>[0]>["probe"];
  /** Called at each start-up stage, so a supervisor can see that the start goes on. */
  onStartStage?: (stage: StartStage) => void;
}

export interface ApiContext {
  opts: ServerOptions;
  scheduler: Scheduler;
  watchers: WatcherManager;
  /** The config with the effective watcher list: the ones in config.yaml and the runnable ones of the repository store. */
  config: () => Config;
  /** Only what is in config.yaml (what GET and PUT /api/config show and write). */
  fileConfig: () => Config;
  /** Stored watchers that cannot run now, each with its `problem`. */
  blockedWatchers: () => BlockedWatcher[];
  reloadConfig: () => void;
  /** Set while the server waits to restart (new version, moved data folder, changed setting, health). */
  restart?: RestartState;
  /** Set while a new version's start is not confirmed: no queued run and no watcher starts. */
  startHeld?: { since: string };
  /** The self-updater of the running server: which version runs and whether an update waits. */
  selfUpdate?: { view(): UpdateView };
  /** The supervisor of this server; only on a supervised server started by the CLI. */
  supervisor?: SupervisorView;
  /** The address the server is bound to (a changed setting applies after a restart). */
  listen: string;
  /** The restart an admin asked for after a settings change; only on a server started by the CLI. */
  settingsRestart?: SettingsRestart;
  /** The restart at a safe moment, for the health checks; only on a server started by the CLI. */
  safeRestart?: SafeRestart;
  /** After the owner confirmed an import (#1042): start the watchers and the queue. */
  importConfirmed?: () => void;
  /** The install was retired, made active again, or watches again after another one was seen (#1044). */
  installChanged?: () => void;
  /** Set once an export held the runs (#1098). */
  exportHold?: ExportHold;
  /** Set for good once a container is being stopped (#1369): nothing starts again. */
  stopping?: true;
  /** config.yaml as it was when the server started (settings that apply after a restart). */
  started?: Config;
  /** The plugins, loaded once at start; absent on a context built without startServer. */
  plugins?: PluginRegistry;
  /** The managed services (#867), started after the server listens; absent on a context built without startServer. */
  services?: ServicesHandle;
  /**
   * The log without redaction, only for diagnostics the code built itself from fixed words (a file name and a kind),
   * never for exception text. They must stay readable when the credential store is the thing that is broken.
   */
  diagLog?: (msg: string) => void;
  /** The change feed (#868); set by startServer. */
  feed?: FeedRecorder;
  /** The queue's watchdog (#913); set by startServer. */
  queueWatch?: QueueWatch;
  /** The notices for programs (#871); set by startServer. */
  notices?: NoticeLog;
}

/** A route handler: returns true when it handled the request. */
export type Route = (ctx: ApiContext, req: IncomingMessage, res: ServerResponse, seg: string[], method: string, user: User) => Promise<boolean>;

/**
 * What an open stream keeps checking for platform access (#1711): the call it serves, not the repository record. Every tick finds
 * the repository again, so a record that changed its method or went away is seen at once.
 */
interface PlatformWatch {
  rule: Pick<Rule, "method" | "path">;
  seg: string[];
}

/**
 * The watch of an open stream, for any caller (an admin too: the role is read again on every tick). Taken whatever the setting is
 * now: a stream opened while the setting is off is checked on its ticks once it is turned on. Undefined: nothing to check.
 */
function platformWatch(ctx: ApiContext, user: User, rule: Rule, seg: string[]): PlatformWatch | undefined {
  return platformWatchTarget(ctx, user, rule, seg) ? { rule: { method: rule.method, path: rule.path }, seg: [...seg] } : undefined;
}

/**
 * One tick for a stream under platform access: a provider session is asked again, then the effective account (the viewed one under
 * view-as, the person a service account acts for) is checked, with its current role, against the repository found again now.
 * False ends the stream; so does a repository that is gone, for anyone but an admin.
 */
async function platformStillAllowed(ctx: ApiContext, req: IncomingMessage, as: string | undefined, w: PlatformWatch): Promise<boolean> {
  const caller = await sessionUserFresh(ctx, req);
  const who = as !== undefined ? viewedUser(ctx, req, caller, as) : caller;
  const target = platformWatchTarget(ctx, who, w.rule, w.seg);
  if (!target) return who.role === "admin";
  return refreshStream(who, target, "read");
}

/** The changes a retired install (#1044) still takes: the way back, and an export of its data. */
const RETIRED_WRITES: ReadonlySet<string> = new Set(["POST admin/install/activate", "POST admin/data/export-hold", "POST admin/data/export-release"]);
const ROUTES: Route[] = [webhookAdminRoutes, settingBackupRoutes, passwordRoutes, meRoutes, metricsShareRoutes, mailNotifyRoutes, monitorRoutes, credentialRoutes, aiAccountRoutes, agentRoleRoutes, environmentRoutes, deployRoutes, repoRoutes, epicRoutes, campaignRoutes, campaignControlRoutes, productFaultRoutes, safePointRoutes, githubWatchRoutes, restoreRoutes, refinementBacklogRoutes, refinementPublishRoutes, refinementRoutes, changeRoutes, helpRoutes, platformRoutes, userRoutes, roleRoutes, serviceAccountRoutes, auditRoutes, accessReportRoutes, serviceLineRoutes, skillRoutes, configBackupRoutes, adminRoutes, connectorRoutes, mailRoutes, copilotTokenRoutes, deployTokenRoutes, outcomeRoutes, reliabilityRoutes, testTimeRoutes,autonomyRoutes, flowRoutes, promotionRoutes, securityGateRoutes, runRoutes, nextRoutes, yourTurnRoutes, turnActionRoutes, turnChangeRoutes, sinceRoutes, feedRoutes, noticesRoutes, boardRoutes, searchRoutes, healthRoutes, clarityRoutes, viewAsRoutes, restartRoutes, busyRoutes, governorRoutes, onboardingRoutes, starterRoutes];

/** One line at the start: the built-in monitor is in use, or the monitor is off. */
function logMonitorStart(config: Config, log: (msg: string) => void) {
  const off = monitorOff(config);
  if (off) return log(`! the monitor is off (${off === "setting" ? "monitor.enabled: false" : "its watcher is disabled"}): self-repair, SLO checks and CI watching do not run`);
  const mon = config.watchers.find((w) => w.source === "monitor" && w.builtin);
  if (mon) log(`[${mon.id}] config.yaml names no monitor, so the built-in monitor checks the Foundry every ${mon.every}; bug stories go to ${config.monitor.report_to ?? "no repository (findings are only shown)"} (monitor.enabled: false turns it off)`);
}

type StartedServer = {
  url: string;
  port: number;
  /** Stops the server; resolves when the listener is closed (open connections are dropped). */
  close: () => Promise<void>;
  ctx: ApiContext;
  notifier?: TurnNotifier;
  /** Only with `warmUp`: moves to `port`, reads fresh state, does the skipped start-up work. Once; resolves to the URL. */
  begin?: (port: number, beforeWork?: () => void) => Promise<string>;
};

export { pluginBlockedDirs };

export async function startServer(given: ServerOptions): Promise<StartedServer> {
  const loaded: { plugins?: PluginRegistry; runIndex?: RunIndex } = {};
  try {
    return await start(given, loaded);
  } catch (e) {
    loaded.runIndex?.stop();
    // a start that fails after the plugins loaded (a bind error, for example) never reaches close(): their handlers go now
    loaded.plugins?.dispose?.();
    throw e;
  }
}

async function start(given: ServerOptions, loaded: { plugins?: PluginRegistry; runIndex?: RunIndex }):Promise<StartedServer> {
  // the versions a run records (`run.provenance`) are asked for now, in the background, so the first run does not meet "unknown" (#2108)
  startProvenanceProbes();
  // every free-form server, watcher and notifier log line passes the redaction (fail closed)
  const sink = given.log ?? (() => {});
  const ring = logRing(); // the newest redacted lines, for the monitor
  const log = (msg: string) => {
    const text = redactText(msg);
    ring.push(text);
    sink(text);
  };
  const opts: ServerOptions = { ...given, log };
  // set from a warm-up start until begin() has read fresh state: nothing is written and no work or timer starts
  let warming = !!opts.warmUp;
  const stage = (s: WarmUpStage) => {
    if (warming) opts.onStage?.(s);
  };
  // loadConfig(), then the values of the provider key variables are hidden; a key too short to hide is named once
  const shortKeys = new Set<string>();
  const readConfig = (): Config => {
    const c = loadConfig();
    configureTelemetry(c, { log });
    for (const name of hideKeyVars(providerKeyVars(c))) {
      if (shortKeys.has(name)) continue;
      shortKeys.add(name);
      log(`! the key in ${name} is shorter than ${TOKEN_MIN} characters, so it is not hidden in output`);
    }
    hideAiToken();
    hideDeployToken();
    hideAiAccounts();
    return c;
  };
  let config = readConfig();
  stage("config");
  log(aiTokenStartLine(log));
  // The effective config: config.yaml plus the runnable stored watchers (refreshed in every sync()).
  let effective: Config = config;
  let blocked: BlockedWatcher[] = [];
  let stored: Config["watchers"] = [];
  /** The ids of every stored watcher, also the blocked ones. */
  let storedIds: string[] = [];
  let failure: string | undefined;
  let retryTimer: NodeJS.Timeout | undefined;
  const rebuild = () => {
    effective = withMonitor(config, stored, { builtin: process.env.FACTORY_NO_BUILTIN_MONITOR !== "1", takenIds: storedIds, ownRepo: ownRepo() });
  };
  /** The Foundry's own repository, when a connected record of it can call the GitHub API. */
  const ownRepo = () => {
    try {
      const usable = listAllRepos().filter((r) => {
        const owner = getUser(r.owner);
        return owner?.status === "active" && !watcherRepoProblem(r, owner);
      });
      return ownRepoTarget(config.self_update.repo ?? selfBuild()?.repo ?? packageRepo(), usable);
    } catch {
      return undefined; // an unreadable store: findings are only shown
    }
  };
  const listen = effectiveListen(config.server.listen, inContainer());
  // Plugins load once, in order, before the queue and the watchers exist. A failure stops the start.
  let plugins: PluginRegistry;
  opts.onStartStage?.("plugins");
  // A plugin stuck in a synchronous loop cannot be timed out on this event loop: the guard thread ends the process instead.
  const guard = config.plugins.length ? await startStallGuard() : undefined;
  try {
    plugins = await loadPlugins(config.plugins, {
      blockedDirs: pluginBlockedDirs(opts.runsDir, process.env.FACTORY_HOME ?? factoryHome(), opts.repo),
      log,
      pluginSettings: () => config.plugin_settings,
      ...(guard ? { guard } : {}),
    });
  } catch (e) {
    log((e as Error).message);
    throw e;
  } finally {
    guard?.stop();
  }
  loaded.plugins = plugins;
  stage("plugins");
  // Before the queue and the watchers start: a non-local address needs accounts, or an identity provider (it registers above).
  const problem = listenProblem(listen, () => hasIdentityProvider() || hasAdmin(), inContainer());
  if (problem) {
    log(problem);
    throw new Error(problem);
  }
  // Busy mode set by hand outlasts a restart: its cap is put back before the scheduler can pump, and renewed every minute (a cap always has an end).
  const renewBusy = (busyRuns: number) => {
    try {
      syncBusyCap(busyRuns, new Date());
    } catch (e) {
      log(`! busy mode: ${(e as Error).message}`);
    }
  };
  let startSweep: StaleSweep = { markers: [], locks: [] };
  let lastUnreadableCopies = "";
  const recoverRuns = (o: { ownPidDead?: boolean } = {}) => {
    const said = recoveryLogLines(recoverHeldRunCopies(process.env.FACTORY_HOME ?? factoryHome(), o), lastUnreadableCopies);
    lastUnreadableCopies = said.lastUnreadable;
    for (const line of said.lines) log(line);
  };
  /** What a start writes before the queue exists. */
  const writeBeforeQueue = () => {
    renewBusy(config.governor.busy_runs);
    // a deploy key that a crash left in a run folder is removed now, not only when the run is resumed
    const swept = { removed: 0, failed: 0 };
    opts.onStartStage?.("sweep");
    for (const dir of allRunsDirs(opts.runsDir)) {
      const part = sweepSignInDirs(dir);
      swept.removed += part.removed;
      swept.failed += part.failed;
    }
    if (swept.removed > 0) log(`${swept.removed} leftover sign-in folder(s) of interrupted runs removed`);
    if (swept.failed > 0) log(`! ${swept.failed} leftover sign-in folder(s) could not be removed; delete the folder "sign-in" in those run folders`);
    // run records that a cut-off write left damaged are restored before anything reads them (#1653)
    recoverRuns({ ownPidDead: true });
    // a crash leaves markers and code-area locks of runs that no longer run: free them before anything can wait for them
    startSweep = sweepStaleRunning(opts.runsDir, () => false, { atStart: true });
  };
  if (!warming) writeBeforeQueue();
  let gapSweep: SkillGapSweeper | undefined;
  // The run index is built in the background and refreshed every few seconds. Tests set FACTORY_RUN_INDEX_SYNC=1: every read looks at the files.
  // Before the queue exists: restored jobs must not start before a missing AI sign-in is known. The probe has a time limit and never throws.
  const probeSignIn = () => probeAiSignIn({ claudeBin: opts.claudeBin, probe: opts.signInProbe });
  if (!warming) {
    opts.onStartStage?.("sign-in");
    await probeSignIn(); // a warm-up start asks in begin()
  }
  opts.onStartStage?.("index");
  const runIndex = new RunIndex(opts.runsDir, { live: process.env.FACTORY_RUN_INDEX_SYNC !== "1", listDirs: listRunsDirsAsync });
  loaded.runIndex = runIndex;
  if (!warming) runIndex.start();
  else {
    await untilReady(runIndex); // complete, or the start fails; the refresh timer starts in begin()
    stage("index");
  }
  // With `afterListen`, the queue and the watchers are held until the start is confirmed (see startWork below).
  let holding = !!opts.afterListen || warming;
  let endHold: (() => void) | undefined;
  const held = holding ? new Promise<void>((r) => (endHold = r)) : undefined;
  // After an import (#1042) nothing starts until the owner confirms.
  const importWaits = () => isImportPaused(process.env.FACTORY_HOME ?? factoryHome());
  // A retired install (#1044) starts nothing; after another install was seen only the watchers wait.
  const retired = () => isRetired(process.env.FACTORY_HOME ?? factoryHome());
  const queueWaits = () => importWaits() || retired();
  // Free space: the monitor warns under `monitor.disk_low.percent`, and no new run starts under `limits.min_free_gb`.
  const freeSpace: FreeSpace | undefined = opts.freeSpace ?? (process.env.FACTORY_NO_DISK_CHECK === "1" ? undefined : readFreeSpace);
  const dataDir = process.env.FACTORY_HOME ?? factoryHome();
  // One look at the disk, shared by the queue and the health report.
  const disk = () => diskState(freeSpace, dataDir, effective.limits.min_free_gb);
  // Health of what runs depend on (#1598): new runs wait while the container service or its Docker is down.
  let wake: (() => void) | undefined;
  // Self-repair and notices (#1599), fed by every health check once it exists.
  let repairs: DependencyRepair | undefined;
  let kickDependencySweep: () => void = () => {};
  const health = new DependencyHealth({
    checks: serverDependencyChecks({ home: dataDir, env: process.env, containersOn: () => runContainersOn(effective), disk, claudeBin: opts.claudeBin }),
    onChange: (why) => {
      wake?.();
      if (!why) kickDependencySweep();
    },
    onChecked: (entries) => {
      if (!warming && !retired()) repairs?.observe(entries);
    },
    log,
  });
  /** Asks the container service again: a resume is not held by the queue, so it goes only on a fresh answer (#1600). */
  const containersUp = async () => {
    await health.refreshContainers();
    return health.containersUp();
  };
  if (!warming) await health.waitForContainers(); // before the queue exists; a warm-up start asks in begin()
  const scheduler = new Scheduler({
    importPaused: queueWaits,
    lowDisk: freeSpace
      ? () => {
          const d = disk();
          return d.state === "down" ? d.reason : undefined;
        }
      : undefined,
    containerService: { down: () => health.containersDown(), dockerDown: () => health.dockerDown(), stale: () => health.containersStale(), recheck: () => health.refreshContainers() },
    containersRecheckMs: opts.containersRecheckMs,
    aiSignIn: { missing: () => aiSignIn().missing, recheck: () => void recheckAiSignIn() },
    runIndex,
    runsDir: opts.runsDir,
    claudeBin: opts.claudeBin,
    config: () => effective,
    queueFile: join(process.env.FACTORY_HOME ?? factoryHome(), "queue.json"),
    accountActive,
    userLimits: (id) => effectiveLimits(id, log),
    // The run has left the active list: a release run can be archived (a later success replaces older failures).
    // A refused Docker API version files a bug story in the repository, also when no watcher watches it.
    onSettled: (s) => {
      void releaseSettled(scheduler, s, log);
      void reportDockerApi({ run: s, others: () => scheduler.listWhere((b) => b.githubRepo === s.vars?.github_repo && needsDockerApiStory(b)), runsDir: opts.runsDir, config: () => effective, log });
    },
    onFinished: (s) => {
      // A new succeeded run is a new sample: the next estimate must see it.
      if (s.status === "succeeded") forgetHistory(ctx);
      // The kinds of line comments people accepted or rejected (#1737): folded into the data file; never throws, a failed fold is retried at start-up.
      if (s.flow === "pr-review") foldAcceptanceRun({ flow: s.flow, githubRepo: s.vars?.github_repo, runDir: s.runDir, startedAt: s.startedAt }, log);
      ctx.feed?.kick();
      // while something is down, every finished run is a chance to see it came back
      if (s.status === "failed" || repairs?.hasOpen()) checkHealth();
      // A run that stopped for a missing skill may be the reason for a skill gap issue.
      if (s.status === "stopped" && s.skillPlan?.action === "stop") gapSweep?.kick();
      // The architect's read for a refinement session: the session takes in the end; no watcher has anything to do with it.
      if (isRefinementRun(s.source)) {
        settleFinished({ scheduler, repo: opts.repo, log: sink }, s);
        // A change request goes on by itself: its next step starts here, never by polling.
        advanceChange({ scheduler, repo: opts.repo, log: sink }, s);
        return;
      }
      // When a run ends, the watchers of its repository check at once instead of at the next interval.
      // (A run that only stepped aside for a busy code area freed nothing: no check for that.)
      if (s.vars?.github_repo && !steppedAsideFor(s)) watchers.kickRepo(s.vars.github_repo);
    },
  });
  if (held) scheduler.holdUntil(held);
  wake = () => scheduler.recheck();
  /** The full report, in the background. It does not reject; the catch keeps that true for a later change. */
  const checkHealth = () => void health.refresh().catch(() => undefined);
  if (!warming) checkHealth();
  // Ended runs lose their workspace folder after `limits.workspace_keep_days` (sooner while the disk is nearly full):
  // once at start, then at most once an hour.
  const workspaceCleaner = process.env.FACTORY_NO_WORKSPACE_CLEANUP === "1" && !opts.cleanupNow
    ? undefined
    : new WorkspaceCleaner({
        runsDir: opts.runsDir,
        days: () => effective.limits.workspace_keep_days,
        diskLow: freeSpace ? () => diskIsLow(freeSpace, dataDir, effective.monitor.disk_low.percent) : undefined,
        candidates: (match) => scheduler.newestWhere(match, Number.MAX_SAFE_INTEGER),
        isBusy: (id) => scheduler.isActive(id) || scheduler.isQueued(id) || !!scheduler.heldBy(id),
        isScheduled: (id) => scheduler.isActive(id) || scheduler.isQueued(id),
        holders: () => {
          const gaps: LockGaps = { all: 0, folders: [] };
          const locks = readAllAreaLocks(gaps);
          return { ids: new Set(locks.flatMap((l) => [l.runId, resolve(l.runDir)])), complete: lockReadComplete(locks, gaps) };
        },
        ready: () => runIndex.whenReady(),
        now: opts.cleanupNow,
        log: (m) => log(`[clean-up] ${m}`),
      });
  // before the first pump (the constructor queues it)
  if (opts.startHeld) scheduler.drain();
  /**
   * Reads the stored watchers again. Fails closed: when the file cannot be read, no stored watcher runs (a run for an
   * owner that cannot be checked must not start); the log names the file and the kind once, and a timer tries again.
   */
  const refreshStored = () => {
    try {
      const all = listRepoWatchers();
      storedIds = all.map((w) => w.id);
      const r = effectiveRepoWatchers(all, getRepo, getUser, config.watchers.map((w) => w.id));
      stored = r.runnable;
      blocked = r.blocked;
      failure = undefined;
      clearTimeout(retryTimer);
      retryTimer = undefined;
    } catch (e) {
      stored = [];
      storedIds = [];
      blocked = [];
      const what = e instanceof StoreError ? `${basename(e.file)} ${e.kind}` : "unexpected error";
      if (failure !== what) sink(`repo-watchers: ${what}`);
      failure = what;
      if (!retryTimer && !warming) {
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          syncStored();
        }, opts.watcherRetryMs ?? 30_000);
        retryTimer.unref();
      }
    }
    rebuild();
  };
  /** Brings the watchers in line with the stores. On a server without watchers, or while it waits to restart for a new data folder: only the lists. */
  const syncStored = () => {
    if (warming || opts.watchers === false || ctx.restart?.why === "data_folder") return void refreshStored();
    watchers.sync();
  };
  opts.onStartStage?.("watchers");
  let budgetFor: ReturnType<typeof budgetService> | undefined;
  const watchers = new WatcherManager({ jiraPerson: jiraPersonOf, linearPerson: linearPersonOf, linearMayAnswer: jiraMayAnswer, scheduler, runsDir: opts.runsDir, repo: opts.repo, config: () => effective, areaWait, log, serverLog: ring.lines, claudeBin: opts.claudeBin, restart: () => ctx.restart, hold: () => !!ctx.startHeld, containersUp,
    // Read on every monitor check; files only. It must never throw into the monitor, not even before ctx exists.
    needsYou: () => { try { return turnIssues(ctx); } catch { return undefined; } },
    disk: freeSpace ? diskWatch({ dataDir, runsDir: opts.runsDir, freeSpace, log: (m) => log(`[disk] ${m}`) }) : undefined,
        reliabilityBudget: (repo, signal) => (budgetFor ??= budgetService(ctx))(repo, signal),
    onIncidents: (fresh) => void sendAlerts(ctx, alertsOfIncidents(fresh)),
    watcherStarted: (id) => resumeWebhookWork(ctx, id),
    checkEnded: (id) => retryWebhookWork(ctx, id),
    ticketDone: (id, ticket) => webhookTicketDone(ctx, id, ticket),
    startedAt: new Date(), beforeSync: refreshStored, held: () => holding || importWaits() || !!ctx.exportHold?.active(),
    stopped: () => retired() || isOtherInstallPaused(process.env.FACTORY_HOME ?? factoryHome()),
    otherInstall: otherInstallDetector({
      home: () => process.env.FACTORY_HOME ?? factoryHome(),
      log,
      // after the check that saw it has ended
      found: () => void setImmediate(() => watchers.sync()),
    }) });
  const ctx: ApiContext = {
    opts,
    diagLog: sink,
    scheduler,
    watchers,
    config: () => effective,
    fileConfig: () => config,
    blockedWatchers: () => blocked,
    reloadConfig: () => {
      config = readConfig();
      rebuild();
    },
    listen,
    started: config,
    plugins,
    ...(opts.startHeld ? { startHeld: { since: new Date().toISOString() } } : {}),
  };
  if (opts.repair || process.env.FACTORY_NO_SELF_REPAIR !== "1") {
    repairs = new DependencyRepair({
      periodsFile: join(dataDir, PERIODS_FILE),
      runsDir: opts.runsDir,
      service: opts.repair?.service ?? containerServiceControl({ env: process.env }),
      ...(opts.repair?.waitMs === undefined ? {} : { waitMs: opts.repair.waitMs }),
      ...(opts.repair?.pollMs === undefined ? {} : { pollMs: opts.repair.pollMs }),
      containersOn: () => runContainersOn(effective),
      recheck: async () => {
        await health.refreshContainers();
        return health.entries().find((e) => e.id === "container-service")?.state;
      },
      staleRuns: (skip) => indexedStaleRuns(runIndex, skip),
      busy: (id) => scheduler.isActive(id) || scheduler.isQueued(id) || !!scheduler.heldBy(id),
      client: () => socketClient(containerTarget(dataDir, process.env)),
      notify: (alerts) => sendAlerts(ctx, alerts),
      log,
    });
    // what the check before the queue found
    if (!warming && !retired()) repairs.observe(health.entries());
  }
  // platform access (#1711): a cache of GitHub permissions per account; it reads nothing while the setting is off
  usePlatformAccess({ config: ctx.config, log: (m) => log(m) }); // the default reader logs through this log too
  ctx.importConfirmed = () => {
    syncStored();
    scheduler.kick();
  };
  /** The services that config.yaml asks for; a retired install runs none of them. */
  let wantedServices: readonly (typeof config.services)[number][] = config.services;
  ctx.installChanged = () => {
    syncStored();
    scheduler.kick();
    void (ctx.services as ServiceSupervisor | undefined)?.update(retired() ? [] : wantedServices);
    // pending reset mails wait while the install is retired
    if (!warming && !retired()) void resumeResetMails(ctx, { off: retired });
  };
  const gone = retiredState(process.env.FACTORY_HOME ?? factoryHome());
  if (gone) log(`! this install is ${retiredText(gone)}: nothing starts and the data is read-only (\`scf admin activate\` is the way back)`);
  if (isOtherInstallPaused(process.env.FACTORY_HOME ?? factoryHome())) log("! another Foundry was seen on the same repositories: the watchers are paused (Your turn)");
  if (importWaits()) log("! this install was imported: watchers, schedules and queued runs wait until an administrator confirms (Your turn, or `scf admin import-confirm`)");
  let sweep: () => void = () => {};
  let refinementSweep: () => void = () => {};
  let helpSweep: () => void = () => {};
  let auditSweep: () => void = () => {};
  let stopProjectSweep: () => void = () => {};
  let stopCampaignSweep: () => void = () => {};
  let stopSignInSweep: () => void = () => {};
  let stopDependencySweep: () => void = () => {};
  let stopHealthSweep: () => void = () => {};
  let stopFaultPollSweep: () => void = () => {};
  let stopAlertSourceSweep: () => Promise<void> = () => Promise.resolve();
  let stopAlertRetrySweep: () => Promise<void> = () => Promise.resolve();
  let stopCopilotRecovery: () => void = () => {};
  let stopDeployRecovery: () => void = () => {};
  const unlessRetired = (fn: () => void) => () => {
    if (!retired()) fn();
  };
  /** What a start writes and starts once the queue and the watchers exist. */
  const writeAfterQueue = () => {
    ensureInstall(process.env.FACTORY_HOME ?? factoryHome());
    // a stored watcher without a repository is removed before the lists are built
    try {
      for (const w of removeOrphanWatchers(() => listAllRepos().map((r) => r.id))) {
        log(`repo-watchers: removed leftover watcher "${w.id}" (its repository is gone)`);
      }
    } catch (e) {
      log(`! repo-watchers: leftover watchers could not be removed: ${e instanceof StoreError ? `${basename(e.file)} ${e.kind}` : "unexpected error"}`);
    }
    // A signed webhook whose creation a stop cut off is undone (#1751).
    try {
      const undone = recoverWebhooks();
      if (undone) log(`webhooks: ${undone} unfinished webhook(s) undone`);
    } catch (e) {
      log(`! webhooks: an unfinished webhook could not be undone: ${e instanceof StoreError ? `${basename(e.file)} ${e.kind}` : "unexpected error"}`);
    }
    // A change of the release hold that a stop cut off is finished or undone (#1620).
    try {
      const recovered = recoverSonarHold();
      if (recovered === "completed" || recovered === "undone") log(`repos: an unfinished change of the release hold was ${recovered === "completed" ? "finished" : "undone"}`);
    } catch (e) {
      log(`! repos: an unfinished change of the release hold could not be put right: ${e instanceof StoreError ? `${basename(e.file)} ${e.kind}` : "unexpected error"}`);
    }
    // The SonarQube switch of an older install goes into repos.json too, so a rollback keeps those repositories off (#1409).
    try {
      if (backfillSonarSwitch()) log("repos: the SonarQube switch was written into repos.json (#1409)");
    } catch (e) {
      log(`! repos: the SonarQube switch could not be written to repos.json: ${e instanceof StoreError ? `${basename(e.file)} ${e.kind}` : "unexpected error"}`);
    }
    // The records on a GitHub Enterprise Server host are marked in repo-enterprise.json at the first start after the upgrade (#1860).
    try {
      const marked = markEnterpriseRepos((config.github_enterprise ?? []).map((e) => e.host));
      if (marked > 0) log(`repos: ${marked} repositories on a GitHub Enterprise Server host were marked (#1860)`);
    } catch (e) {
      log(`! repos: the GitHub Enterprise Server marks could not be written: ${e instanceof StoreError ? `${basename(e.file)} ${e.kind}` : "unexpected error"}`);
    }
    // Existing watchers of config.yaml move to their repositories (the store first, the file second) before they are read.
    if (moveConfigWatchers({ log }).changed) config = readConfig();
    refreshStored();
    if (opts.watchers !== false) logMonitorStart(effective, log);

    // Before the first pump and before adopt(): jobs of blocked accounts never start, and a stop-work request made while
    // the server was down does not reach a run that is adopted later.
    sweep = accountSweeper(scheduler, log, { changed: syncStored, stamp: repoWatchersMtime });
    sweep();
    refinementSweep = unlessRetired(refinementSweeper(log));
    refinementSweep();
    // Ask Foundry: a reply that a stopped server left unfinished is marked as interrupted, and the retention policy is applied.
    // Stopped runs of a project at its daily cap go on by themselves the next day (#792): at start, then every few minutes.
    stopProjectSweep = startProjectBudgetSweep({ scheduler, runsDir: opts.runsDir, log: sink, off: retired }, opts.projectBudgetSweepMs);
    // Approved campaigns file their next stories within their limits (#1763); nothing runs on a retired or import-paused install.
    stopCampaignSweep = startCampaignSweep({ ...campaignSweepDeps(ctx, () => retired() || importWaits(), sink), cleanup: (c) => endedCampaignCleanup(ctx, c, sink) }, opts.campaignSweepMs).stop;
    // Runs that stopped for the AI sign-in and that no issues watcher handles go on by themselves once it is set.
    stopSignInSweep = startSignInSweep(
      { scheduler, runsDir: opts.runsDir, watchers: () => ctx.config().watchers, log: sink, reprobe: probeSignIn, off: retired },
      opts.signInSweepMs,
    );
    // Runs that failed because the run container service did not answer go on once by themselves when it answers again (#1600).
    const dependencySweep = startDependencySweep({ scheduler, runsDir: opts.runsDir, watchers: () => ctx.config().watchers, containersUp, log: sink, off: retired });
    stopDependencySweep = dependencySweep.stop;
    kickDependencySweep = () => void dependencySweep.kick();
    // The Foundry calls the health addresses of products itself; two failed checks in a row open a fault (#1800).
    stopHealthSweep = startHealthSweep({
      checks: () => healthChecksOf(ctx.config().product_signals),
      paused: (r) => repoChecksPaused(r, ctx.config().watchers, ctx.blockedWatchers()) || !!ctx.exportHold?.active(),
      log: sink,
      // a held start (a new version not yet confirmed) holds the watchers too: no call and no write until it is confirmed
      off: () => retired() || importWaits() || !!ctx.startHeld || isOtherInstallPaused(process.env.FACTORY_HOME ?? factoryHome()),
    }).stop;
    // Fault sources with `poll_minutes` are asked for new faults through their plugin (#2038); the token is read for each poll.
    stopFaultPollSweep = startFaultPollSweep({
      targets: () => faultPollTargets(ctx.config().product_signals),
      handle: (source) => faultSourceFor(source),
      token: (t) => secretFor({ secret: t.credential, owner: t.owner }),
      paused: (r) => repoChecksPaused(r, ctx.config().watchers, ctx.blockedWatchers()) || !!ctx.exportHold?.active() || !!homeMoved(),
      log: sink,
      off: () => retired() || importWaits() || !!ctx.startHeld || isOtherInstallPaused(process.env.FACTORY_HOME ?? factoryHome()),
    }).stop;
    // (the alert sweeps start in live(), once the notice log exists: an alert sent before it would skip that channel)
    helpSweep = unlessRetired(helpSweeper(log, () => ctx.config().help.keep_days, () => helpTurnsOf(ctx).live()));
    helpSweep();
    auditSweep = unlessRetired(auditSweeper(() => ctx.config().audit.retention_days, ctx.diagLog, () => {
      const copilot = copilotPurgeKeeperLocked();
      const deploy = deployPurgeKeeperLocked();
      const environments = environmentsPurgeKeeperLocked();
      const auditIds = auditIdsKeeperLocked();
      return (r: AuditRecord) => copilot(r) || deploy(r) || environments(r) || auditIds(r);
    }));
    // before the clean-up, so it sees the lines a removal that stopped partway left behind
    resolvePendingAiAudit(ctx.diagLog);
    stopCopilotRecovery = startCopilotTokenRecovery({ log: ctx.diagLog, off: retired });
    stopDeployRecovery = startDeployTokenRecovery({ log: ctx.diagLog, off: retired });
    // deploys of environments (#1790): a start that was cut off is finished, open runs are followed again
    if (!retired()) deploysOf(ctx, retired).resume();
    // previews of waiting stories (#1791): started and followed by one sweep; a start waits while the install is import-paused
    if (!retired()) previewServiceOf(ctx, retired).start();
    // the running app is checked after a deploy or a ready preview (#1933); held while the install is import-paused
    if (!retired()) smokeServiceOf(ctx, retired).start();
    // Audit sinks of plugins (#1713) go on where they stopped; before the clean-up, so it knows which lines are not sent yet.
    startAuditDelivery({ off: queueWaits });
    // a pending switch change is settled without blocking the start (#2187): the keeper keeps its lines through the clean-up,
    // and a log replaced by the clean-up leads to a new look
    replayAuditIdsChange(ctx.diagLog).catch(() => undefined);
    auditSweep();
    resolveMailIntents(ctx.diagLog);
    replayRoleAudits(ctx.diagLog);
    replayDowngradeAudits(ctx.diagLog);
    replayPlatformLoginAudits(ctx.diagLog);
    replayJiraAccountAudit(ctx.diagLog);
    void resumeResetMails(ctx, { off: retired });
  };
  if (!warming) writeAfterQueue();
  else refreshStored(); // only reads
  // Scheduled skill-source checks (skills.update_check): no folder means off; a Settings change applies at the next tick.
  const skillSweep = skillUpdateSweeper({
    config: () => {
      const u = ctx.config().skills.update_check;
      return { folder: u.folder, everyMs: updateEveryMs(u.every)! };
    },
    log,
    findingsIdle: (fn) => watchers.monitorIdle(fn),
    skills: () => ctx.config().skills,
  });
  // Skill gap issues (skills.authoring): empty repository means off. Reads at most the 500 newest recent runs once an hour.
  gapSweep = skillGapSweeper({
    config: () => ctx.config(),
    runs: () => {
      const since = Date.now() - 30 * 86_400_000;
      const out: RunSummary[] = [];
      for (const b of scheduler.briefs()) {
        if (out.length >= GAP_RUN_LIMIT) break;
        if (b.status === "running" || !(Date.parse(b.updatedAt) >= since)) continue;
        try {
          const r = scheduler.get(b.runId);
          if (r) out.push(r);
        } catch { /* an unreadable run is left out */ }
      }
      return out;
    },
    findings: () => readFindings().findings,
    skills: () => discoverSkills(ctx.config().skills).skills,
    isBusy: (id) => scheduler.isQueued(id) || scheduler.isActive(id),
    load: (id) => loadRun(opts.runsDir, id),
    log,
  });

  async function api(req: IncomingMessage, res: ServerResponse, path: string) {
    const method = req.method ?? "GET";
    const seg = path.split("/").filter(Boolean).slice(1); // drop "api"
    // before any sign-in or audit: nothing is looked up or written while warming up
    if (warming) return warmingAnswer(req, res, method, seg);
    // A service token (#866) is recognised before anything else, also before the public sign-in routes. Every such request
    // gets one audit line: for a read the `ok` line before the handler runs, for a change the line with the status when the
    // response is done (after the same check before the handler), or a `failed` line here when it is refused before that.
    const token = serviceBearer(req);
    if (token === undefined) return apiRequest(req, res, method, seg);
    const call = newServiceCall(token, method, seg, clientLabel(req));
    try {
      await apiRequest(req, res, method, seg, call);
    } catch (e) {
      auditRefused(ctx, call, e);
      throw e;
    }
    // A request that returns without a line left during its checks (its client disconnected): it still gets its one line.
    if (!call.written) auditClosedEarly(ctx, call);
  }

  /**
   * While warming up: /api/ready and /api/live (as authRoutes answers them) and nothing else. A service token is not looked
   * at here, as that would write an audit line: these two say nothing.
   */
  async function warmingAnswer(req: IncomingMessage, res: ServerResponse, method: string, seg: string[]) {
    if (method === "GET" && seg.length === 1 && (seg[0] === "ready" || seg[0] === "live") && (await authRoutes(ctx, req, res, seg, method))) return;
    throw new HttpError(503, STARTING, { "retry-after": "5" });
  }

  /** One request, with its own answers of the access decider (#1710). */
  function apiRequest(req: IncomingMessage, res: ServerResponse, method: string, seg: string[], call?: ServiceCall): Promise<void> {
    return ownAccessScope(() => answerRequest(req, res, method, seg, call));
  }

  async function answerRequest(req: IncomingMessage, res: ServerResponse, method: string, seg: string[], call?: ServiceCall): Promise<void> {
    // The guard comes first: without a session nothing is answered, not even the moved-folder message with its path.
    const as = asParam(req);
    if (as !== undefined && method !== "GET") throw new HttpError(403, READ_ONLY);
    // GET /api/session is the one call that ignores `as`; every other call with `as` passes the view checks below
    const plain = as === undefined || (seg.length === 1 && seg[0] === "session");
    if (!call && plain && (await authRoutes(ctx, req, res, seg, method))) return;
    // a product's signed alert (#1799): no session, the signature is the check
    if (!call && plain && (await productSignalRoute(ctx, req, res, seg, method))) return;
    // the company directory (#1709): no session, a SCIM bearer token is the check
    if (!call && plain && (await scimRoute(ctx, req, res, seg, method))) return;
    // a signed webhook that starts a watcher's check (#1751): no session, the signature is the check
    if (!call && plain && (await webhookRoute(ctx, req, res, seg, method))) return;
    // a request that disconnects stops its checks and its route (#1710, #2017): the listener is attached before the first wait
    const gone = new AbortController();
    const onClose = (): void => gone.abort();
    res.on("close", onClose);
    let caller: User;
    try {
      caller = call ? serviceCaller(ctx, req, call, as) : await requireSession(ctx, req, method);
    } catch (e) {
      res.off("close", onClose);
      throw e;
    }
    // in a view an unexpected error gets the fixed sentence of a user
    const admin = as === undefined && caller.role === "admin";
    let user = caller;
    let where = seg.join("/");
    try {
      if (as !== undefined) user = viewedUser(ctx, req, caller, as);
      // The table decides first: a call without a rule is 404, and a user only gets what the table gives.
      const rule = findRule(method, seg);
      if (!rule) throw new HttpError(404, "not found");
      where = rule.path;
      // the GitHub reads for platform access (#1711) happen here, so that authorize() and the list filters stay synchronous
      try {
        if (gone.signal.aborted) return;
        await preparePlatformAccess(user);
        if (gone.signal.aborted) return;
        await authorizeAsking(ctx, user, rule, seg, gone.signal);
        if (gone.signal.aborted) return;
        // the answers that the filters of a list need are asked here too, so that they can stay synchronous
        await prepareSight(ctx, user, rule, seg, gone.signal);
      } finally {
        res.off("close", onClose);
      }
      if (gone.signal.aborted) return;
      checkServiceRepos(ctx, user, rule, seg, new URL(req.url ?? "/", "http://x").searchParams);
      const moved = method === "GET" ? undefined : homeMoved();
      if (moved) throw new HttpError(503, movedText(moved, admin));
      const old = method === "GET" || RETIRED_WRITES.has(ruleKey(rule)) ? undefined : retiredState(process.env.FACTORY_HOME ?? factoryHome());
      if (old) throw new HttpError(409, `This Foundry is ${retiredText(old)}. Its data is read-only.`);
      if (call) serviceOk(ctx, call, res);
      for (const route of ROUTES) {
        if (await route(ctx, req, res, seg, method, user)) return watchSession(req, res, as, call, platformWatch(ctx, user, rule, seg));
      }
      throw new HttpError(404, "not found");
    } catch (e) {
      // An unexpected error can hold a folder, a setting or a command: a user gets a fixed sentence, the log the message.
      if (admin || e instanceof HttpError) throw e;
      log(`api ${method} ${where}: ${(e as Error).message}`);
      throw new HttpError(500, USER_ERROR);
    } finally {
      // every path, also the ones before the checks and the ones after the route
      res.off("close", onClose);
    }
  }

  /** A response that stays open (the run log stream) is closed when its session ends. */
  function watchSession(req: IncomingMessage, res: ServerResponse, as?: string, call?: ServiceCall, platform?: PlatformWatch) {
    if (res.writableEnded || res.destroyed) return;
    let checking = false;
    const timer = setInterval(() => {
      if (!sessionAlive(ctx, req) || (as !== undefined && !viewRunning(ctx, req, as))) res.destroy();
      // a service stream also ends when its route leaves the scope, or the token, account or computer no longer fits
      else if (call && !serviceStillAllowed(ctx, req, call)) res.destroy();
      else if (platform && platformAccessOn() && !checking) {
        // platform access (#1711): the provider is asked again, then the effective account's GitHub access is checked
        checking = true;
        void platformStillAllowed(ctx, req, as, platform)
          .then((ok) => {
            if (!ok) res.destroy();
          }, () => res.destroy())
          .finally(() => {
            checking = false;
          });
      } else if (!call && hasDirectory() && !checking) {
        // a directory session (#1708) is rechecked on an open stream too, whether or not platform access is on; a refusal or an error ends the stream
        checking = true;
        void sessionUserFresh(ctx, req)
          .then(
            () => undefined,
            () => res.destroy(),
          )
          .finally(() => {
            checking = false;
          });
      }
    }, opts.sessionRecheckMs ?? SESSION_RECHECK_MS);
    timer.unref();
    res.on("close", () => clearInterval(timer));
  }

  const server = createServer((req, res) => {
    res.setHeader("content-security-policy", CSP);
    res.setHeader("x-content-type-options", "nosniff");
    // Only answer to our own host and origin: blocks DNS rebinding and cross-site requests,
    // since this server can execute code on the machine.
    const acc = requestAccess(req, config.server, opts.port);
    if (acc.https) res.setHeader("strict-transport-security", HSTS);
    if (acc.refusal) {
      // a service request refused by the network guard is audited too (#866); the answer stays the guard's own
      if (!warming) auditNetworkRefusal(ctx, req, acc.refusal);
      return void res.writeHead(403).end(acc.refusal);
    }
    let path: string;
    try {
      path = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
    } catch {
      return void res.writeHead(400).end("bad request");
    }
    if (path.startsWith("/api/")) {
      api(req, res, path).catch((e: Error) => {
        const status = e instanceof HttpError ? e.status : 400;
        if (!res.headersSent) {
          if (e instanceof HttpError) for (const [k, v] of Object.entries(e.headers ?? {})) res.setHeader(k, v);
          send(res, status, { ...(e instanceof HttpError ? e.extra : undefined), error: e.message });
        }
        else res.end();
      });
      return;
    }
    if (path.startsWith(PLUGIN_PATH) && warming) return void send(res, 503, { error: STARTING });
    if (path.startsWith(PLUGIN_PATH)) return void servePluginFile(ctx, req, res, path);
    if (path.startsWith("/vendor/yaml/")) return serveStatic(res, YAML_BROWSER_DIR, path.slice("/vendor/yaml/".length));
    // The gallery is a development aid: without `dev` every path under /gallery answers 404.
    if (opts.dev !== true && isGalleryPath(path)) return void res.writeHead(404).end("not found");
    serveStatic(res, UI_DIR, path === "/gallery" || path === "/gallery/" ? "gallery/index.html" : path === "/" ? "index.html" : path === "/user" || path === "/user/" ? "user/index.html" : path.slice(1));
  });

  const listenOn = async (port: number) => {
    await new Promise<void>((ok, fail) => {
      server.once("error", fail);
      server.listen(port, listen, () => {
        server.off("error", fail);
        ok();
      });
    });
    // started with port 0, the system picked the port: the cookie name, the host check and the URL use the real one
    opts.port = (server.address() as AddressInfo).port;
  };
  opts.onStartStage?.("listen");
  await listenOn(opts.port);
  stage("listening");
  const exposed = listenWarning(listen, config.server.allow_insecure_http, inContainer());
  if (exposed) log(exposed);
  // Runs of older versions have no owner. The first admin takes them: now, and again later, since the admin may be
  // made with `scf user create --admin` while we run, and runs that were live are skipped until they end.
  const adopt = () => {
    try {
      adoptRuns(opts.runsDir, log);
    } catch (e) {
      log(`! could not give runs to the first admin: ${(e as Error).message}`);
    }
  };
  // The first look at every run waits for the run index, so the server answers (health, login) while a big folder is read.
  // Release runs that a later success replaced are archived once, in small batches, so a big backlog does not hold up the server.
  const tidyReleases = () => {
    if (retired()) return;
    reconcileSupersededInBatches(scheduler, { log, retained: () => retainedSuccesses(opts.runsDir) }).catch((e: Error) => log(`! could not archive old release runs: ${e.message}`));
  };
  // Runs whose process is gone are saved as interrupted: those behind a freed marker at once, every other stored running
  // run when the run index is there and then with every sweep, so a write that did not work is tried again.
  const settle = (o: { ids?: string[]; ownPidDead?: boolean } = {}) =>
    void settleDeadRuns(scheduler, { ...o, log, act: (m) => watchers.monitorAct(m), retained: () => retainedSuccesses(opts.runsDir) });
  let closed = false;
  const firstLook = () => {
    adopt();
    if (closed) return;
    // Nothing runs yet in this process: a run that names this pid is a leftover of a process that had the same pid.
    settle({ ownPidDead: true });
    tidyReleases();
  };
  let adoptTimer: NodeJS.Timeout | undefined;
  let sweepTimer: NodeJS.Timeout | undefined;
  let refinementTimer: NodeJS.Timeout | undefined;
  let helpTimer: NodeJS.Timeout | undefined;
  let auditTimer: NodeJS.Timeout | undefined;
  let skillTimer: NodeJS.Timeout | undefined;
  let gapTimer: NodeJS.Timeout | undefined;
  let breakGlassTimer: NodeJS.Timeout | undefined;
  let busyTimer: NodeJS.Timeout | undefined;
  let staleTimer: NodeJS.Timeout | undefined;
  let servicesWatch: ReturnType<typeof watchServiceConfig> | undefined;
  let containerHelpers: ContainerHelpers | undefined;
  let notices: NoticeLog | undefined;
  let clearTimer: NodeJS.Timeout | undefined;
  let weekTimer: NodeJS.Timeout | undefined;
  let sendBack: { stop(): Promise<void> } | undefined;
  let stopBackups: (() => void) | undefined;
  let notifier: TurnNotifier | undefined;
  let runWatches: RunWatches | undefined;
  let selfHeal: SelfHeal | undefined;
  let metrics: MetricsPusher | undefined;
  let clarity: ClarityRecorder | undefined;
  let feed: FeedRecorder | undefined;
  /** Everything after listen: the timers, the services, the start-up work and the recorders. */
  const live = () => {
    adoptTimer = setInterval(adopt, opts.adoptEveryMs ?? 60_000);
    adoptTimer.unref();
    sweepTimer = setInterval(sweep, opts.accountSweepMs ?? ACCOUNT_SWEEP_MS);
    sweepTimer.unref();
    refinementTimer = setInterval(refinementSweep, opts.refinementSweepMs ?? REFINEMENT_SWEEP_MS);
    refinementTimer.unref();
    helpTimer = setInterval(helpSweep, HELP_SWEEP_MS);
    helpTimer.unref();
    auditTimer = setInterval(auditSweep, opts.auditSweepMs ?? AUDIT_SWEEP_MS);
    auditTimer.unref();
    skillTimer = setInterval(() => void (queueWaits() || skillSweep.tick()), opts.skillUpdateTickMs ?? SKILL_UPDATE_TICK_MS);
    skillTimer.unref();
    gapTimer = setInterval(() => void (queueWaits() || gapSweep?.tick()), GAP_TICK_MS);
    gapTimer.unref();
    const breakGlassTick = breakGlassWatch(log);
    breakGlassTick();
    breakGlassTimer = setInterval(breakGlassTick, BREAK_GLASS_WATCH_MS);
    breakGlassTimer.unref();
    // Managed services (#867): after the server listens and the watchers are in place; config.yaml as it was at start
    // always made, so services added to config.yaml later can start (#941); an empty supervisor creates no files
    const supervisor = new ServiceSupervisor({
      services: retired() ? [] : (ctx.started?.services ?? config.services),
      home: process.env.FACTORY_HOME ?? factoryHome(),
      runsDir: opts.runsDir,
      url: localUrl(listen, opts.port),
      log,
      checkScope: (scope) => {
        try {
          checkServiceScope(scope);
          return undefined;
        } catch {
          return "the scope is not valid";
        }
      },
    });
    ctx.services = supervisor;
    wantedServices = ctx.started?.services ?? config.services;
    servicesWatch = watchServiceConfig({
      read: () => readConfigText(),
      parse: (t) => parseConfigTextStrict(t).services,
      initial: ctx.started?.services ?? config.services,
      apply: (l) => {
        wantedServices = l;
        void supervisor.update(retired() ? [] : l);
      },
      log,
      everyMs: opts.servicesWatchMs,
    });
    // What the sweeps freed goes to the log and the monitor's activity; the monitor closes the orphan-lock finding at its next check.
    const reportFreed = (s: StaleSweep, atStart = false) => {
      for (const id of s.markers) {
        const m = `freed the running marker of run ${id} (it is not running)`;
        log(m);
        watchers.monitorAct(m);
      }
      for (const l of s.locks) {
        const m = `freed the code-area lock of run ${l.runId} in ${l.repo} (${l.areas.map((a) => cleanLine(a).slice(0, 120)).join(", ")})`;
        log(m);
        watchers.monitorAct(m);
      }
      // saved before the watchers look again: they must not find a dead run that still says running
      settle({ ids: s.markers, ownPidDead: atStart });
      if (s.locks.length) watchers.locksFreed([...new Set(s.locks.map((l) => l.repo))]);
    };
    /** The heavy start-up work: with `afterListen` it waits, so the start is confirmed on a server that is not busy yet. */
    const startWork = () => {
      if (closed) return;
      holding = false;
      endHold?.(); // the queue starts
      if (runIndex.ready) firstLook();
      else void runIndex.build().then(firstLook);
      // Comment outcomes of pr-review runs whose fold failed earlier (#1737), in the background once the run index can list the runs.
      void runIndex
        .whenReady()
        .then(() =>
          recoverPendingFolds(scheduler.newestWhere((b) => b.flow === "pr-review", Number.MAX_SAFE_INTEGER), {
            load: (id) => {
              const s = scheduler.get(id);
              return s && { githubRepo: s.vars?.github_repo, runDir: s.runDir, startedAt: s.startedAt };
            },
            busy: (id) => scheduler.isActive(id) || scheduler.isQueued(id),
            stopped: () => closed,
            log,
          }),
        )
        .catch((e: unknown) => log(`[review-acceptance] pending folds were not retried: ${e instanceof Error ? e.message : String(e)}`));
      if (opts.watchers !== false) watchers.sync();
      workspaceCleaner?.start();
      supervisor.start();
      servicesWatch?.start();
      if (inContainer() && opts.watchers !== false) containerHelpers = startContainerHelpers();
      reportFreed(startSweep, true);
    };
    const hook = opts.afterListen;
    if (!hook) startWork();
    else {
      let limit: NodeJS.Timeout | undefined;
      const waited = new Promise<void>((r) => {
        limit = setTimeout(r, opts.afterListenMaxMs ?? 60_000);
        limit.unref();
      });
      const confirmed = Promise.resolve().then(() => hook(localUrl(listen, opts.port))).catch(() => {});
      void Promise.race([confirmed, waited]).then(() => {
        clearTimeout(limit);
        try {
          startWork();
        } catch (e) {
          log(`! the start-up work failed: ${(e as Error).message}`);
        }
      });
    }
    busyTimer = setInterval(() => renewBusy(ctx.config().governor.busy_runs), BUSY_RENEW_MS);
    busyTimer.unref();
    let settlingPlaces = false; // one check at a time: a container service that is slow must not pile them up
    staleTimer = setInterval(() => {
      recoverRuns();
      reportFreed(sweepStaleRunning(opts.runsDir, (id) => scheduler.isActive(id)));
      // a local-model place kept for a step in a run container is free once its run no longer waits (#1657)
      releaseStaleReservations((id) => scheduler.isActive(id) || runAwaitsResume(opts.runsDir, id));
      // and one whose step ended in its container, or whose container is gone, without any resume (#1657 review)
      if (!settlingPlaces) {
        settlingPlaces = true;
        releaseEndedReservations({
          client: () => socketClient(containerTarget(process.env.FACTORY_HOME ?? factoryHome(), process.env)),
          load: (id) => loadRun(opts.runsDir, id),
          isActive: (id) => scheduler.isActive(id),
        }).then(
          (ids) => {
            if (ids.length) log(`${ids.length} local-model place(s) given back: their step in the run container ended`);
          },
          () => undefined,
        ).finally(() => {
          settlingPlaces = false;
        });
      }
      if (scheduler.runIndexReady()) settle();
    }, RUNNING_SWEEP_MS);
    staleTimer.unref();
    ctx.queueWatch = new QueueWatch({ scheduler, log });
    ctx.queueWatch.start();
    const record = new NoticeLog({ log });
    notices = record;
    ctx.notices = record;
    record.start();
    // Urgent alerts that an earlier server did not finish are sent now and then every minute (after 1 and 5 minutes, then kept as failed).
    stopAlertRetrySweep = startAlertRetrySweep(ctx, { off: retired, everyMs: opts.alertRetrySweepMs }).stop;
    // Alert sources that plugins supply are polled every minute; their alerts go through sendAlerts like the built-in ones (#1774).
    stopAlertSourceSweep = startAlertSourceSweep({ sources: () => suppliedAlertSources(), send: (a, signal) => sendAlerts(ctx, a, new Date(), signal), log: sink, off: retired }, opts.alertSourceSweepMs).stop;
    // Turn notices of a run that succeeded are removed, also when notifications are off.
    clearTimer = setInterval(() => {
      try {
        if (scheduler.runIndexReady()) record.clearTurns(succeededRuns(scheduler.briefs()));
      } catch (e) {
        log(`notices: ${(e as Error).message}`);
      }
    }, 30_000);
    clearTimer.unref();
    if (process.env.FACTORY_NO_NOTIFY !== "1") {
      notifier = new TurnNotifier(ctx, { baseUrl: localUrl(listen, opts.port), log, record: (n) => record.record(n) });
      notifier.start();
    }
    // Shared metrics (#889): the daily report goes to the receiver while sharing is active; a stop sends one delete.
    if (process.env.FACTORY_NO_METRICS_PUSH !== "1") {
      metrics = metricsPusher({
        config: () => (retired() ? { ...ctx.config().metrics_sharing, allowed: false } : ctx.config().metrics_sharing),
        accounts: () => sharingAccounts(true),
        build: (day, accounts, install) => buildShareReport(day, accounts, { ...defaultShareDeps(opts.runsDir), install }),
        version: foundryVersion(),
        log,
      });
      metrics.start(opts.metricsTickMs);
    }
    // "Watch it" of Ask Foundry: tells a conversation how its watched run ended.
    runWatches = new RunWatches(ctx, { turns: () => helpTurnsOf(ctx), baseUrl: localUrl(listen, opts.port) });
    runWatches.start(undefined, retired);
    // Self-healing of Ask Foundry: investigates failed runs that no rule explains (`help.self_heal`, off by default).
    selfHeal = new SelfHeal(ctx, { claudeBin: opts.claudeBin });
    selfHeal.start(undefined, retired);
    weekTimer = startWeekReport(ctx, log);
    sendBack = startSendBackProposals(ctx, log);
    stopBackups = startBackups(ctx, log);
    clarity = new ClarityRecorder(ctx, { log });
    clarity.start();
    feed = new FeedRecorder(ctx, { tickMs: opts.feedTickMs, log });
    ctx.feed = feed;
    feed.start();
  };

  let began = false;
  const begin = async (port: number, beforeWork?: () => void): Promise<string> => {
    if (began) throw new Error("the server has already begun");
    began = true;
    const stillOpen = () => {
      if (closed) throw new Error("the server is closed");
    };
    stillOpen();
    // the warm-up listener goes first; `warming` stays set, so the new one answers only /api/ready for now
    await new Promise<void>((r) => {
      server.close(() => r());
      server.closeAllConnections();
    });
    stillOpen();
    await listenOn(port);
    await probeSignIn(); // before any job can start
    try {
      // the reads come first: when one fails, nothing is written and the new listener is closed
      await untilReady(runIndex);
      ctx.reloadConfig();
      // the redactor learns a deploy token that the CLI stored, before any run or job can print output (the redactor never asks the secret store itself)
      await hideStoredDeployToken(ctx.diagLog);
      await health.waitForContainers(); // with the settings as they are now, before the queue is released
      scheduler.reload();
    } catch (e) {
      result.close();
      throw e;
    }
    stillOpen();
    ctx.started = config;
    runIndex.start();
    // no await from here on: no request is handled between reading the state and the start of the work
    beforeWork?.();
    writeBeforeQueue();
    writeAfterQueue();
    warming = false;
    live();
    checkHealth();
    result.url = localUrl(listen, opts.port);
    result.port = opts.port;
    result.notifier = notifier;
    return result.url;
  };

  const result: StartedServer = {
    url: localUrl(listen, opts.port),
    port: opts.port,
    ctx,
    close: () => {
      closed = true;
      const listenerClosed = new Promise<void>((resolve) => {
        server.close(() => resolve()); // the callback also runs with an error when it was not listening
        server.closeAllConnections();
      });
      // still warming: nothing was started, and nothing may be written
      if (warming) {
        scheduler.close();
        health.close();
        repairs?.close();
        runIndex.stop();
        plugins.dispose?.();
        return Promise.all([listenerClosed, disposePlatformAccess()]).then(() => undefined);
      }
      ctx.exportHold?.stop();
      clarity?.stop();
      feed?.stop();
      clearInterval(adoptTimer);
      clearInterval(sweepTimer);
      clearInterval(refinementTimer);
      stopProjectSweep();
      stopCampaignSweep();
      stopSignInSweep();
      stopDependencySweep();
      stopHealthSweep();
      stopFaultPollSweep();
      // deliveries in progress are cancelled; the close waits (at most 5 s) until they gave back their attempt
      const alertsIdle = Promise.race([Promise.all([stopAlertSourceSweep(), stopAlertRetrySweep()]), new Promise<void>((resolve) => setTimeout(resolve, 5000).unref())]);
      stopCopilotRecovery();
      stopDeployRecovery();
      deploysOf(ctx).stop();
      void previewServiceOf(ctx).stop();
      // waits (at most 20 s) for a check that is running; the close promise below includes it
      const smokeStopped = smokeServiceOf(ctx).stop();
      clearInterval(helpTimer);
      runWatches?.stop();
      selfHeal?.stop();
      helpTurnsOf(ctx).stopAll();
      void previewsOf(ctx).stopAll();
      servicesWatch?.stop();
      containerHelpers?.stop();
      void ctx.services?.stop();
      clearInterval(auditTimer);
      clearInterval(clearTimer);
      clearInterval(weekTimer);
      // no further step starts; the one that runs is waited for (up to 20 s) before close() resolves
      const sendBackStopped = sendBack?.stop() ?? Promise.resolve();
      stopBackups?.();
      clearInterval(skillTimer);
      clearInterval(gapTimer);
      gapSweep?.stop();
      clearInterval(breakGlassTimer);
      clearInterval(staleTimer);
      clearInterval(clearTimer);
      clearInterval(busyTimer);
      skillSweep.stop();
      metrics?.stop();
      clearTimeout(retryTimer);
      scheduler.close();
      health.close();
      repairs?.close();
      workspaceCleaner?.stop();
      ctx.queueWatch?.stop();
      runIndex.stop();
      notifier?.stop();
      notices?.stop();
      watchers.stopAll();
      stopSignIns();
      void closeResets(ctx, RESET_DRAIN_MS); // no new reset mail; accepted ones are given 5 s
      void closeTelemetry();
      // no plugin handler gets another event; queued ones are dropped
      plugins.dispose?.();
      void usageIdle(2000);
      // the listener is closed and the reads of platform access are settled (their sign-ins disposed) before this resolves
      return Promise.all([listenerClosed, disposePlatformAccess(), sendBackStopped, alertsIdle, smokeStopped]).then(() => undefined);
    },
  };
  if (warming) result.begin = begin;
  else {
    live();
    result.notifier = notifier;
  }
  return result;
}
