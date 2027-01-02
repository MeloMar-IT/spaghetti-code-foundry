import { randomBytes } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, statSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { admitSession, openSessionRoutes, type SessionRoutes } from "../connectors/broker.js";
import { openContainerBridge, type ContainerBridge } from "../connectors/container-bridge.js";

/** A run container's connector step that cannot get a route to the broker (#2126). */
export const CONNECTOR_ROUTE_REFUSAL = "connectors: this run container cannot carry connector calls (it was started before the upgrade, or a connector has no route); run the step again in a new run container [connector-container-route]";
import { openPluginUpstreams } from "../connectors/plugin-endpoint.js";
import { CONNECTOR_DATA_NOTE, claudeConnectorCalls, codexConnectorCalls, connectorCallSink, type ConnectorCallSink } from "../connectors/calls.js";
import { isTimedOut, SIGN_IN_REASON } from "../errors.js";
import { noteSignInError } from "../auth/ai-sign-in.js";
import { planRiskScore } from "./plan-risk.js";
import type { StepRecord } from "../engine/state.js";
import { agentOutageRetry, agentOutageSpent, agentOutageStopLine, pause, shellRetryLine, transientWaits } from "../engine/transient-retry.js";
import { copilotCostNoter } from "../engine/budget-fallback.js";
import { readOnlyStep, reviewerStepProblem, stepRepoOps, type ClaudeStep, type Flow } from "../flow/schema.js";
import { MAX_REFUSALS, resolveClaudeBinAsync, runClaude } from "../steps/claude.js";
import { resolveCodexBin, runCodex, type CodexSandbox } from "../steps/codex.js";
import { COPILOT_REFUSED_TOKEN, runCopilot } from "../steps/copilot.js";
import type { ProcessMeter } from "../steps/process.js";
import { TRACK_FILE_NAME, uncheckedLeftoversLine, type SlotWaitWatch } from "../steps/slot-waits.js";
import { DEFAULT_PERMISSION_MODE, autonomyStop, pushLogFor, refuseByPolicy, slotWaitsFor, stepEnv, type Engine, type Scope, type StepResult } from "../engine/execute.js";
import { type CommitIdentity, ISOLATED_AGENT_ENV, agentNoSignInEnv, heldWorkspace, isolationEnv, stepIsolation, tokenVarNames, userAccount } from "../engine/isolation.js";
import { evaluationLimits } from "../engine/eval-limits.js";
import { skillDepsInContainer, skillSession } from "../engine/skill-lock.js";
import { boundContainerGit } from "../containers/run-git.js";
import { KEPT_SIGN_IN_LINE, keptPickup } from "../containers/kept-steps.js";
import { readProjectPinsAsync } from "../skills/project-pins.js";
import { catalogueTaskText, CATALOGUE_ISSUE_STEP, runSkillCatalogue, type RunCatalogue } from "../skills/run-catalogue.js";
import { liveCanonicalDeps } from "../skills/run-canonical.js";
import { discoverSkills } from "../skills/registry.js";
import { workspaceSkillsDir } from "../home.js";
import { dataHome } from "../auth/store.js";
import { attachSkillPayload, withSkillPayload, type SkillPayload } from "../skills/payload.js";
import { sessionToolGrant, sessionTools, sessionToolsLine, type SessionToolGrant, type SessionTools, type ToolCheck } from "../skills/tool-policy.js";
import { ghConfigDir, removeGhConfigDir } from "../engine/repo-access.js";
import { lockRoot } from "../engine/running.js";
import { noSonarEnv } from "../engine/sonar-step.js";
import { ownDir, openStepSandbox, removedLine, runSandbox, sandboxHomeEnv, stepProfile, stepSandboxPaths, workspaceCacheEnv, workspaceJavaDir, workspaceSlotsDir, type StepSandbox } from "../engine/os-sandbox.js";
import { modelHosts, proxyEnv, startEgress, type Egress } from "../engine/egress.js";
import { containerSignInEnv, shortEnv, shortEnvRun } from "../engine/short-env.js";
import { addAiToken } from "../auth/ai-token.js";
import { accountIdFor, aiAccountRefused, aiAccountSettingsConflict, claudeSettingsConflict, stepAccountSignIn } from "./ai-account-env.js";
import { refusedBefore, shellNote } from "./shell-note.js";
import { type StepCommands,gateDenied, readGateRefusals, refusedCommandStop, stepCommands, storyOfRun } from "./command-allow.js";
import { applyRepoRequests, repoRequestsEnv } from "../engine/repo-requests.js";
import { TOOLS_DIR, botIdentityEnv } from "../engine/guards.js";
import { giveContextFiles } from "../containers/context-files.js";
import { stepContextIndex } from "../engine/context-index.js";
import { referencePrompt } from "../engine/reference-repos.js";
import { checkReferences } from "../engine/reference-check.js";
import { boundAgentPrompt, boundEnv, classifyBound, stepTypesOf, UntrustedRefusal, type BoundPrompt, type OutputLabel } from "../engine/untrusted.js";
import { GuardError } from "../help/guard.js";
import { CODEX_CONTAINER_LINE, CODEX_CONTAINER_NO_KEY, CODEX_PUSH_BLOCKED_LINE, codexHomeId, codexIsolationLine, codexIsolationMode, codexLoginReturnLine, codexResumeRefusal, containerCodexHomeId, personalCodexDir, prepareCleanCodex, prepareContainerCodex, type CleanCodex, type CodexIsolation } from "./codex-home.js";
import { discoverJavaHome, javaStandIn } from "./java-gate.js";
import { quickTestEnv, stepQuickTests, type AgentQuickTests } from "./quick-tests.js";
import { agentHomeEnv, agentKeyNames, codexKeyEnv, dropLoginVars, missingAgentKey, noAgentKey } from "./boxed.js";
import { BUILTIN_PROVIDERS, claudeProviderEnv, fallbackTargets, formatSpec, isAuthError, isSignInError, isLimitError, isQuotaError, isTransientError, LOCAL_KINDS, providerKeyVars, resolveTarget, riskRuleLine, runRoles, stepRoute, stepRule, type Agent, type RoleSpecs, type Target } from "./targets.js";
import { CODEX_DEFAULT_MODEL_LINE, codexModelNotFoundError, containerCodexTarget, isCodexModelNotFound } from "./codex-model.js";
import { CODEX_NO_LOGIN } from "./codex-login.js";
import { evidenceTarget, prepareApiStep, quarantinedContext, runApiStep, type ApiPrepared } from "./api-step.js";
import { keepReservedPlace, MODEL_WAIT_CANCELLED, releaseReservedPlace, waitForModel } from "./model-places.js";
import { codingStep, elseRouteOf, failedWhy, handoffText, HANDOFF_END, keepElseTry, resumedTarget, settleElseTry, switchLine, unusableWhy, type ElseRoute, type SwitchWhy } from "./else-switch.js";
import { workState } from "../engine/diff.js";
import { containerPathsGit } from "../containers/run-git.js";
import { stepOverride, type Override } from "../analyst/overrides.js";
import { modelOf } from "../analyst/reference.js";
import type { Config } from "../config.js";
import { costOf, priceFor } from "../usage/events.js";
import { repositoryOf, stepIdentity } from "../evidence/record.js";
import { ToolIdentitySchema, type ModelPick } from "../evidence/identity.js";
import { emitLiveTelemetry } from "../telemetry/telemetry.js";
import { repositoryFact } from "../engine/policy-hooks.js";
import type { ToolProfile } from "../tool-profile/schema.js";
import type { SessionMapping } from "../tool-profile/session.js";
import { CONNECTORS_DIR, claudeConnectorRules, claudeMcpConfig, codexMcpServers, connectorConfigFile, grantedServers, writeConnectorConfig } from "../connectors/session.js";
import { agentSandboxed, claudeIsolated, codexIsolated, codexSandbox, connectorTargetRefusal, gateTarget, reachesMcp, isolationSkills, resolveStepProfile, stepConnectorGrant, type StepProfile, type StepProfiledFields } from "./tool-gate.js";
import type { StepConnectorGrant } from "../tool-profile/resolve.js";
import { workspaceConnectors } from "../workspaces/index.js";

export { codexSandbox, claudeIsolated, isolationSkills };

type Iso = { who: CommitIdentity };

/** A step result; `final` is a refusal that no other try can change (no key for a boxed step, no private Codex folder). `lostSession`: the session it asked to continue is gone. `busy`: the credential store could not be read just now. None is stored. */
type Ran = StepResult & { final?: boolean; lostSession?: boolean; noResult?: boolean; busy?: true };

type Records = Record<string, Record<string, unknown>>;

/** The note in front of the prompt of a step whose last try ran out of time. */
export const TIMED_OUT_NOTE = "Your last attempt at this step ran out of time. Go on from the work in this folder.";

/** Did the last record of this step end on a time limit? */
export function stepTimedOut(steps: Records, id: string): boolean {
  const e = steps[id]?.error;
  return typeof e === "string" && isTimedOut(e);
}

/** The step with `resume` on its own session after a time-out. A reviewer never continues a session. Otherwise the same object. */
export function ownSessionStep<T extends Pick<ClaudeStep, "id" | "resume" | "skill_role">>(step: T, steps: Records): T {
  if (step.skill_role === "reviewer" || !stepTimedOut(steps, step.id)) return step;
  return { ...step, resume: step.id };
}

/**
 * The records a session is chosen from. A sub-flow starts with none, so the own last record of a step comes from the run's
 * history, but only when that last record is a time-out: every other outcome behaves as before. `ctx.steps` is never changed.
 */
export function sessionRecords(stepId: string, scope: Pick<Scope, "ctx" | "prefix">, history: Pick<StepRecord, "id" | "parent" | "error" | "sessionId" | "codexHome" | "agent" | "skills" | "switched">[]): Records {
  const steps = scope.ctx.steps as Records;
  if (!scope.prefix || steps[stepId]) return steps;
  const parent = scope.prefix.slice(0, -1);
  const last = history.filter((h) => h.id === scope.prefix + stepId && (h.parent ?? "") === parent).at(-1);
  if (!last || !isTimedOut(last.error)) return steps;
  return {
    ...steps,
    [stepId]: {
      ok: false,
      error: last.error ?? "",
      session_id: last.sessionId ?? "",
      codex_home: last.codexHome ?? "",
      agent: last.agent ?? "",
      skills_digest: last.skills?.digest ?? "",
      ...(last.switched ? { switched: "yes" } : {}),
    },
  };
}

/** The folder of a run that holds Copilot's settings and sessions. */
export const COPILOT_HOME_DIR = "copilot-home";

/** The shell rules of a step: its own `allowed_tools`, else the flow's defaults. */
export function stepShellRules(step: Pick<ClaudeStep, "allowed_tools">, defaults: { allowed_tools?: string[] }): string[] {
  return (step.allowed_tools ?? defaults.allowed_tools ?? []).filter((rule) => {
    const text = rule.trim();
    return text === "Bash" || text.startsWith("Bash(");
  });
}

/**
 * Why a Copilot step cannot start; undefined when it may. Copilot is not held safely in these runs yet, and it runs no
 * shell commands, so a step that asks for them does not start. The text never quotes a rule: a word in it could look
 * like a usage limit.
 */
export function copilotRefusal(step: ClaudeStep, scope: Pick<Scope, "flow">, engine: Pick<Engine, "summary" | "container" | "config">): string | undefined {
  const refused = (where: string) => `GitHub Copilot steps cannot run ${where} yet`;
  if (shortEnvRun(engine.summary.owner, engine.summary.workspace)) return refused("in a user's or a team's run");
  if (engine.container) return refused("in a run container");
  if (stepRepoOps(step)) return refused("with repo_ops");
  if (agentSandboxed(step, scope, engine)) return refused("with the agent's own sandbox (sandbox)");
  const noShell = "GitHub Copilot runs no shell commands, so they cannot be held to the step's rules — run the step on Claude or Codex";
  if (step.allow_commands?.length) return `${refused("with allow_commands")}: ${noShell}, or remove allow_commands`;
  const shell = stepShellRules(step, scope.flow.defaults);
  if (shell.length) return `${refused(`with Bash rules in allowed_tools (${shell.length})`)}: ${noShell}, or remove the Bash rules`;
  return undefined;
}

async function runOn(t: Target, step: ClaudeStep, scope: Scope, engine: Engine, logFile: string, timeoutMs: number | undefined, iso: Iso | undefined, boxed: boolean, skills: SkillPayload | undefined, again: boolean, draft: boolean, catalogue: RunCatalogue | undefined, toolCheck: { tools: SessionTools; check: ToolCheck } | undefined, gate: Gate, records: Records, meter?: ProcessMeter): Promise<Ran> {
  // before anything is made or started, also when routing or a fallback picked Copilot
  const unsafe = t.agent === "copilot" ? copilotRefusal(step, scope, engine) : undefined;
  if (unsafe) {
    engine.accessFailed = true;
    engine.log(`    ! ${unsafe}`);
    return { ok: false, output: unsafe, error: unsafe, final: true };
  }
  // Both agents get the same environment: no token and no Git or GitHub sign-in, an empty gh folder of its own and the commit name.
  const base = stepEnv(scope, engine, undefined, { bound: (e) => boundEnv(e, { stepTypes: stepTypesOf(scope.flow), quarantined: gate.bounded.quarantined, patterns: engine.config.help.sensitive_patterns }) });
  const pushLog = pushLogFor(engine, scope, step, scope.visits[step.id] ?? 1);
  if (pushLog) base.FACTORY_PUSH_LOG = pushLog;
  const ghDir = ghConfigDir();
  let egress: Egress | undefined;
  let sandbox: StepSandbox | undefined;
  let commands: StepCommands | undefined;
  let routes: SessionRoutes | undefined;
  let bridge: ContainerBridge | undefined;
  let plugins: { close(): void } | undefined;
  let admitted: { release(): void } | undefined;
  let sessionDir: string | undefined;
  try {
    // Every agent session of a run is admitted before anything starts (#1741): one that could read a sibling's MCP config is refused.
    const granted = step.connectors?.length && gate.connectorGrant ? grantedServers(gate.connectorGrant, engine.config.connectors) : [];
    // a plugin connector counts as brokered too (#1942): its address is in the session's MCP config
    const brokered = granted.some((s) => {
      const c = engine.config.connectors.find((x) => x.id === s.id);
      return c?.credential !== undefined || c?.transport.type === "plugin";
    });
    const admit = admitSession(engine.summary.runId, { sandboxed: boxed, brokered });
    if ("refused" in admit) {
      engine.log(`    ! ${admit.refused}`);
      engine.accessFailed = true;
      return { ok: false, output: admit.refused, error: admit.refused, final: true };
    }
    admitted = admit;
    // A session that loads connectors gets a folder of its own for its MCP config, made before the sandbox is built.
    // (a run container's session has its config in the request folder of the container bridge instead, #2126)
    if (granted.length && !engine.container) {
      sessionDir = join(engine.summary.runDir, CONNECTORS_DIR, randomBytes(9).toString("base64url"));
      mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
      ownDir(sessionDir);
    }
    // Every call a step makes to a connector is one run-log line and one evidence event (#1742).
    const calls = granted.length ? connectorCallSink({ log: (l) => engine.log(l), record: (c) => engine.evidence?.connectorCalled(stepIdentity(step, scope.prefix, scope.visits[step.id] ?? 1), c) }) : undefined;
    // An `http` connector is reached through the run's broker: with a credential (#1741) and without one (#1742, so the broker sees its calls). The secret is read here, before anything starts: a missing or locked one stops the step.
    if (granted.length) {
      // a plugin connector is served by the run's plugin endpoint; the broker forwards to it (#1942)
      const ep = await openPluginUpstreams({ runId: engine.summary.runId, servers: granted, approved: engine.config.connectors, log: (m) => engine.log(`    · ${m}`) });
      if ("refused" in ep) {
        engine.log(`    ! ${ep.refused}`);
        engine.accessFailed = true;
        return { ok: false, output: ep.refused, error: ep.refused, final: true };
      }
      plugins = ep;
      const opened = await openSessionRoutes({ runId: engine.summary.runId, servers: granted, approved: engine.config.connectors, log: (m) => engine.log(`    · ${m}`), pluginUpstreams: ep.upstreams, publicOnly: Boolean(engine.container), ...(calls ? { onCall: calls } : {}) });
      if ("refused" in opened) {
        engine.log(`    ! ${opened.refused}`);
        if (opened.busy) return { ok: false, output: opened.refused, error: opened.refused, busy: true };
        engine.accessFailed = true;
        return { ok: false, output: opened.refused, error: opened.refused, final: true };
      }
      routes = opened;
      // in a run container the agent reaches the broker only through the relay (#2126); no fallback to the connector's own address
      if (engine.container) {
        const complete = granted.every((s) => routes?.urls.has(s.id));
        const refused = !complete || !engine.container.relayCapable ? CONNECTOR_ROUTE_REFUSAL : undefined;
        if (refused) {
          engine.log(`    ! ${refused}`);
          engine.accessFailed = true;
          return { ok: false, output: refused, error: refused, final: true };
        }
        try {
          bridge = openContainerBridge({ container: engine.container, routes: routes.urls, log: (m) => engine.log(`    · ${m}`) });
        } catch {
          engine.log(`    ! ${CONNECTOR_ROUTE_REFUSAL}`);
          engine.accessFailed = true;
          return { ok: false, output: CONNECTOR_ROUTE_REFUSAL, error: CONNECTOR_ROUTE_REFUSAL, final: true };
        }
      }
    }
    const held = heldWorkspace(engine.summary.workspace);
    const extra = agentEnv(scope.ctx.vars.agent_env, Boolean(iso));
    // A boxed step signs in by the server's token variable only: a key a flow brings in `agent_env` is ignored.
    const dropped = boxed ? dropLoginVars(extra, providerKeyVars(engine.config)) : [];
    if (dropped.length) engine.log(`    · agent_env: ${dropped.join(", ")} ignored — a user's run signs in with the server's key only`);
    // agent_env first, then the sign-in removal, so agent_env cannot put a token, the gh folder or a protocol back
    let env: Record<string, string | undefined> = { ...base, ...botIdentityEnv(engine.config), ...extra };
    env = { ...env, ...agentNoSignInEnv(engine.config, ghDir, env) };
    // no agent gets the SonarQube grant, also not one the server's own environment holds (#1404)
    env = { ...env, ...noSonarEnv(process.env, env) };
    // an agent gets only the file protocol: isolationEnv also serves shell steps, which keep https:file
    if (iso) env = { ...env, ...isolationEnv(env, engine.config, ghDir, iso.who), GIT_ALLOW_PROTOCOL: "file" };
    // The request file of a repo_ops step (made fresh for every try); any other step has no such variable.
    env = { ...env, ...repoRequestsEnv(engine, scope, step) };
    // A user's run gets only the short environment plus what this agent and provider need (see short-env.ts).
    const short = shortEnvRun(engine.summary.owner, engine.summary.workspace);
    if (short) env = shortEnv(env, engine.config, { agent: t.agent, kind: t.provider.kind });
    // an admin's step in a run container has none of the server's variables: it gets the sign-in its agent and provider permit (#1452)
    else if (engine.container) env = containerSignInEnv(env, { agent: t.agent, kind: t.provider.kind });
    if (t.agent === "claude") env = { ...env, ...claudeProviderEnv(t, tokenVarNames(engine.config)) };
    // the owner's shared AI account (#1378) replaces every other sign-in; a broken one stops the step, with no fallback
    const account = stepAccountSignIn(engine.summary.aiAccounts, t);
    // the credential store is busy: a brief outage, retried by the caller
    if (account && "busy" in account) {
      engine.log(`    ! ${account.busy}`);
      return { ok: false, output: account.busy, error: account.busy, busy: true };
    }
    const conflict = account && !("refused" in account) && t.agent === "claude" && claudeSettingsConflict(engine.summary.workdir!);
    const stopped = account && "refused" in account ? account.refused : conflict ? aiAccountSettingsConflict() : undefined;
    // a try that picks up a kept step starts no process: the step runs with the sign-in it started with (#1618)
    if (stopped && !keptPickup(engine, step.id)) {
      if (!step.skip_if_signed_out) engine.accessFailed = true;
      engine.log(`    ! ${stopped}`);
      return { ok: false, output: stopped, error: stopped, final: true };
    }
    if (stopped) {
      engine.log(`    · ${KEPT_SIGN_IN_LINE} (${stopped})`);
    } else if (account && "env" in account) {
      env ={ ...env, ...account.env };
      engine.log(`    · signs in with the AI account "${account.name}"`);
    } else {
      // the Claude token of the Keychain (`scf auth set-token`), when the step would get no key variable
      addAiToken(env, t, Boolean(short), (m) => engine.log(`    ! ${m}`));
    }
    // a team's Claude session sends nothing but the model calls (the proxy lets only the model host through)
    if (held && t.agent === "claude") env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
    // Test runs the agent starts itself go through the machine's test slots, at low priority (tools/agent-bin). A boxed step cannot write the slots folder, except a team's step: its profile opens the slots.
    let slotWaits: SlotWaitWatch | undefined;
    if (!boxed || held) {
      // without the `security` wrapper no agent starts; no other try can change that
      const guard = keychainGuardProblem();
      if (guard) {
        engine.log(`    ! ${guard}`);
        return { ok: false, output: guard, error: guard, final: true };
      }
      // allow_commands: image wrappers first on the PATH (they are made for this try only), and extra permission rules
      commands = stepCommands(step, { runDir: engine.summary.runDir, workdir: engine.summary.workdir!, path: env.PATH ?? process.env.PATH, declaredProfile: engine.toolProfile !== undefined, attempt: scope.visits[step.id] ?? 1 });
      if (commands.log) engine.log(commands.log);
      // the Java stand-in of a team's run is made by the server in a folder the step only reads
      env = { ...env, ...testGateEnv(env.PATH ?? process.env.PATH, engine.summary.runDir, env.JAVA_HOME, held ? workspaceJavaDir(engine.summary.workspace!) : undefined, stepQuickTests(scope, step.id, engine.summary.runDir, engine.summary.workdir!)) };
      if (commands.binDir) env.PATH = [commands.binDir, ...(env.PATH ?? "").split(delimiter).filter((p) => p && p !== commands!.binDir)].join(delimiter);
      // The waits for a slot are recorded in a folder of this try, so the time limit can leave them out. A read-only Codex session cannot write it.
      slotWaits = slotWaitsRecordable(t.agent, gate.mapping.codexSandbox) ? slotWaitsFor(engine, logFile) : undefined;
      if (slotWaits) {
        env.FACTORY_TEST_SLOT_WAIT_DIR = slotWaits.dir;
        // what the agent's own test runs leave running is stopped when they end
        env.FACTORY_TEST_SLOT_TRACK_FILE ??= join(slotWaits.dir, TRACK_FILE_NAME);
      } else {
        const why = slotWaitsRecordable(t.agent, gate.mapping.codexSandbox) ? "the folder for the report could not be made" : "a read-only Codex session cannot write the report";
        engine.log(`    · ${uncheckedLeftoversLine(why)}`);
        // the gate still runs this session's tests, but nothing records them
        (engine.unrecordedTests ??= new Set()).add(logFile);
      }
    } else {
      engine.log(`    · ${uncheckedLeftoversLine("a step held by the sandbox profile has no test gate")}`);
      if (step.allow_commands) engine.log("    · allow_commands: no extra commands — a step held by the sandbox profile has none");
    }
    let profile: string | undefined;
    let bin: string | undefined;
    if (boxed) {
      const missing = missingAgentKey(t, env);
      if (missing) {
        // an advisory review without its key fails its own step (on_failure is followed); other steps end the run
        if (!step.skip_if_signed_out) engine.accessFailed = true;
        return { ok: false, output: missing, error: missing, final: true };
      }
      // a team's step reaches only its model host, through its own proxy; a model host that is not allowed fails the step (#785)
      let team: { network: { proxyPort: number; localPorts: number[] }; shared: string[]; readOnly: string[]; slots: ReturnType<typeof workspaceSlotsDir> } | undefined;
      if (held) {
        const ws = engine.summary.workspace!;
        const mh = modelHosts(t, env);
        if ("refused" in mh) {
          engine.accessFailed = true;
          return { ok: false, output: mh.refused, error: mh.refused, final: true };
        }
        const cache = workspaceCacheEnv(ws, env);
        egress = await startEgress(mh.hosts);
        // the connector broker lies on this computer: it is not reached through the proxy
        Object.assign(env, proxyEnv(egress.port, env, routes?.port ? [...mh.noProxy, "127.0.0.1"] : mh.noProxy), cache.env);
        team = { network: { proxyPort: egress.port, localPorts: mh.localPorts }, shared: [cache.dir], readOnly: [workspaceJavaDir(ws)], slots: workspaceSlotsDir(engine.runsDir, ws) };
      }
      // private agent folders in the run folder, set by the server (the admin's are not inherited)
      const runDir = engine.summary.runDir;
      Object.assign(env, sandboxHomeEnv(runDir), agentHomeEnv(runDir), codexKeyEnv(t, env));
      // the learnings folder is made here: the step may write the file but not move or remove its folder
      if (env.FACTORY_LEARNINGS_FILE) mkdirSync(dirname(env.FACTORY_LEARNINGS_FILE), { recursive: true });
      // a Codex read-only step keeps the workspace read-only: Codex's own sandbox is off, so the profile holds it
      const readOnly = t.agent === "codex" && gate.mapping.codexSandbox === "read-only";
      // the exact program the step will start (also one under the home, like the Claude desktop app's): the profile opens it, and runClaude/runCodex get the same path
      bin = t.agent === "codex" ? (engine.codexBin ?? resolveCodexBin()) : (engine.claudeBin ?? (await resolveClaudeBinAsync()));
      sandbox = await openStepSandbox(
        stepSandboxPaths({
          runDir,
          learnings: env.FACTORY_LEARNINGS_FILE ?? "",
          ghDir,
          claudeBin: t.agent === "codex" ? engine.claudeBin : bin,
          codexBin: t.agent === "codex" ? bin : engine.codexBin,
          agentBin: bin,
          userRead: held ? undefined : engine.config.sandbox.user_read,
          ...team,
          workspaceReadOnly: readOnly,
          requestsDir: env.FACTORY_REPO_REQUESTS ? dirname(env.FACTORY_REPO_REQUESTS) : undefined,
          pushLogDir: env.FACTORY_PUSH_LOG ? dirname(env.FACTORY_PUSH_LOG) : undefined,
          runsDir: engine.runsDir,
          lockDir: lockRoot(engine.summary.workspace),
          ...(routes?.port ? { enginePorts: [routes.port] } : {}),
          // a sandboxed step cannot read any session's MCP config but its own (#1741)
          connectorFolder: { all: join(runDir, CONNECTORS_DIR), ...(sessionDir ? { own: sessionDir } : {}) },
        }),
      );
      profile = stepProfile(sandbox.paths);
    }
    // again, after everything that adds to the environment
    env = { ...env, ...noSonarEnv(process.env, env) };
    const extraWritable = [...(commands?.logDir ? [commands.logDir] : []), ...gateChecksScratch(engine.summary.runDir)];
    const ran = await runWith(t, step, scope, engine, logFile, timeoutMs, env, { isolated: Boolean(iso), aiAccount: Boolean(account), short, boxed, profile, bin, skills, again, draft, catalogue, toolCheck, meter, slotWaits, records, brokered: bridge ? bridge.urls : routes?.urls, containerBridge: bridge, connectorCalls: calls, connectorDir: sessionDir, extraAllowed: commands?.rules, extraWritable: extraWritable.length ? extraWritable : undefined, ...gate });
    // what the image gate refused in this try counts as denied (it is a refusal like a permission denial)
    const refused = readGateRefusals(commands?.refusalLog);
    if (!refused.length) return ran;
    const shown = gateDenied(refused);
    for (const d of shown) engine.log(`    ⚠ blocked: ${d}`);
    return { ...ran, denied: [...new Set([...shown, ...(ran.denied ?? [])])].slice(0, 5), refusals: [...refused, ...(ran.refusals ?? [])].slice(0, MAX_REFUSALS) };
  } finally {
    // the bridge ends first: its calls still running are cut and recorded, before the routes they use close (#2126)
    await bridge?.close();
    // the step's routes end with its try: a later request with its address gets a 404
    routes?.close();
    plugins?.close();
    admitted?.release();
    commands?.cleanup();
    const removed = await sandbox?.close();
    if (removed?.length) engine.log(`    ! ${step.id}: ${removedLine(removed)}`);
    if (egress) {
      const refusedHosts = egress.refused();
      await egress.close();
      if (refusedHosts.length) engine.log(`    · hosts refused: ${refusedHosts.join(", ")}`);
    }
    removeGhConfigDir(ghDir);
  }
}

/**
 * Can the session write a wait record outside the workspace? Claude can (its sandbox gets the folder), and so can Codex with
 * `workspace-write` (writable roots) or no sandbox. A read-only Codex session cannot, so its limit counts every second as before.
 */
export function slotWaitsRecordable(agent: Target["agent"], codex: CodexSandbox): boolean {
  return agent !== "codex" || codex !== "read-only";
}

/** What the tool profile of the step decided for one try. */
interface Gate {
  /** The sandboxes the session runs with. */
  mapping: SessionMapping;
  /** The tool profile of the session (it decides whether Codex may push). `profile` below is the OS sandbox profile. */
  toolProfile: ToolProfile;
  /** The prompt with its data blocks, and the system prompt with the data note (see untrusted.ts). */
  bounded: BoundPrompt;
  /** Folders the agent may read but not edit (the run's context folder). Claude only; Codex reads the disk and never writes there. */
  readOnlyDirs?: string[];
  /** The connectors the step names and got (#1739); kept out of `toolCheck`, which exists only when skills are on. */
  connectorGrant?: StepConnectorGrant;
}

interface WithOptions extends Gate {
  /** Permission rules added by `allow_commands` (Claude only; Codex has no rule list). */
  extraAllowed?: string[];
  /** Folders the session may write besides the workspace (the image gate's refusal log). */
  extraWritable?: string[];
  /** The records `resume:` and the time-out note are read from (see sessionRecords). */
  records: Records;
  /** Filled by the process of this attempt (see ProcessMeter). */
  meter?: ProcessMeter;
  /** Where test-slot records the waits of this try (absent: not recorded). */
  slotWaits?: SlotWaitWatch;
  /** The broker address of each connector that has a credential, by connector id (#1741), and the folder of this session's MCP config. */
  brokered?: ReadonlyMap<string, string>;
  connectorDir?: string;
  /** A run container's session (#2126): the relay the step runner starts, and where the MCP config lies. `brokered` then holds the relay addresses. */
  containerBridge?: Pick<ContainerBridge, "relay" | "configFile">;
  /** Records each connector call the agent's own stream shows (#1742); calls of the brokered connectors are the broker's. */
  connectorCalls?: ConnectorCallSink;
  isolated: boolean;
  /** The step signs in with the owner's AI account: it runs without the owner's personal agent setup. */
  aiAccount?: boolean;
  short: boolean;
  /** Held by the OS sandbox profile: the agent's own sandbox is off. */
  boxed: boolean;
  profile?: string;
  /** The program a boxed step starts (the one the profile opens). */
  bin?: string;
  /** The skill block of this session (the run's lock, or review checks), for Claude and Codex. */
  skills?: SkillPayload;
  /** The block is for a draft plan under review: it does not isolate a Codex session and is not refused on an old CLI. */
  draft?: boolean;
  /** Not the first session of this step: a retry or a fallback. */
  again?: boolean;
  /** The skill catalogue of a `skills: catalog` step: put before the prompt on both agents. */
  catalogue?: RunCatalogue;
  /** A Claude coder session: what the step gives and how the locked skills were checked against it. */
  toolCheck?: { tools: SessionTools; check: ToolCheck };
}

/**
 * The scratch folder of `factory-check` (<runDir>/gate-checks: the copy of the index, the logs, the budget runs). A sandboxed
 * session may write it only when it is granted, so it is made here and returned once the `gate_checks` step has written its
 * settings; before that, and when it cannot be made, there is none (the command then says "not run").
 */
export function gateChecksScratch(runDir: string): string[] {
  if (!existsSync(join(runDir, "gate-checks.json"))) return [];
  const dir = join(runDir, "gate-checks");
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return [dir];
  } catch {
    return [];
  }
}

/** The folders outside the workspace a session may write: the request folder of a repo_ops step, the folder of slot waits and the push-log folder (a refused push must always be recorded). Undefined when there are none. */
export function writable(env: Record<string, string | undefined>, slotWaits?: SlotWaitWatch, extra?: string[]): string[] | undefined {
  const dirs = [...(env.FACTORY_REPO_REQUESTS ? [dirname(env.FACTORY_REPO_REQUESTS)] : []), ...(slotWaits ? [slotWaits.dir] : []), ...(env.FACTORY_PUSH_LOG ? [dirname(env.FACTORY_PUSH_LOG)] : []), ...(extra ?? [])];
  return dirs.length ? dirs : undefined;
}

/** The step's permission rules plus the extra ones of `allow_commands`, without repeats. Undefined when there are none (as before). */
export function mergeRules(base: string[] | undefined, extra: string[] | undefined): string[] | undefined {
  if (!extra?.length) return base;
  return [...new Set([...(base ?? []), ...extra])];
}

/** Which session a step with `resume:` asks to continue, and the digest of the skill block that session received. */
export function sessionToResume(
  step: Pick<ClaudeStep, "resume">,
  steps: Record<string, Record<string, unknown>>,
  agent: Agent,
): { asked: boolean; id?: string; prevAgent?: string; holds?: string; switched?: true } {
  const prev = step.resume ? steps[step.resume] : undefined;
  if (!prev) return { asked: false };
  const prevAgent = String(prev.agent || "claude").split(":")[0]!;
  // a step that switched to its rule's `else` model is never continued (#1583)
  if (prev.switched) return { asked: true, prevAgent, switched: true };
  const id = prevAgent === agent && typeof prev.session_id === "string" && prev.session_id ? prev.session_id : undefined;
  // --resume replays the transcript on any provider or model, so the resumed session still holds its block.
  const holds = id && typeof prev.skills_digest === "string" && prev.skills_digest ? prev.skills_digest : undefined;
  return { asked: true, id, prevAgent, ...(holds ? { holds } : {}) };
}

/** Must a step that asks to resume get the earlier step's answer as context, because it cannot continue that session? */
export function needsHandoff(step: Pick<ClaudeStep, "resume">, records: Records, agent: Agent): boolean {
  const { asked, prevAgent, switched } = sessionToResume(step, records, agent);
  return asked && (switched === true || prevAgent !== agent);
}

/**
 * What a Copilot step with `resume:` does: continue `id`, start a new session (`note` says why), or fail (`refused`).
 * A step that asks for a session never starts a new one by itself, except to go on after its own time-out, and where the
 * earlier answer is handed over as context (another agent, or a switch to the `else` model).
 */
export function copilotResume(step: Pick<ClaudeStep, "id" | "resume" | "skills">, records: Records): { id?: string; note?: string } | { refused: string } {
  if (!step.resume) return {};
  const { asked, id, prevAgent, switched } = sessionToResume(step, records, "copilot");
  // an asked-for step with no record (routing skipped it, or it has not run): nothing to continue, so nothing starts
  if (!asked) return { refused: `cannot resume ${step.resume}: that step has no record in this run` };
  const fresh = (why: string) => ({ note: `not resuming ${step.resume}: ${why}` });
  if (switched) return fresh("it switched to the else model of its routing rule");
  if (prevAgent !== "copilot") return fresh(`it ran on ${prevAgent}, this step on copilot`);
  const off = step.skills === "off" || step.skills === "catalog" ? `this step has skills: ${step.skills} and a resumed session may hold a skill block` : undefined;
  const why = id ? off : "it kept no session id";
  if (!why) return { id };
  if (step.resume === step.id && stepTimedOut(records, step.id)) return fresh(why);
  return { refused: `cannot resume ${step.resume}: ${why}` };
}

/** Is `error` the runner's answer for a session that is not there? (The words of `failureOf` in steps/copilot.ts.) */
export function copilotSessionGone(id: string, error: string | undefined): boolean {
  return error === `the GitHub Copilot session ${id} is not there, so it cannot be resumed`;
}

/** The log line of the skill block a session got. `sentAgain`: a resumed session that cannot reuse its block. */
function logSkillContext(engine: Pick<Engine, "log">, payload: SkillPayload | undefined, attach: ReturnType<typeof attachSkillPayload>, resume: string | undefined, sentAgain: boolean): void {
  if (!payload || !attach) return;
  const keys = payload.loaded.join(", ");
  if (attach.state === "reused") engine.log(`    · skill context: reused ${keys} from the session of ${resume}; nothing added`);
  else engine.log(`    · skill context: ${attach.state} ${keys} (${attach.attachedBytes} bytes, about ${attach.attachedEstimatedTokens} tokens)${attach.state === "reloaded" ? (sentAgain ? ": the full block is sent again" : ": new session") : ""}`);
}

/** The try of a Copilot step (see steps/copilot.ts). It records no cost and no tokens: Copilot reports neither. */
async function runCopilotWith(t: Target, step: ClaudeStep, scope: Scope, engine: Engine, logFile: string, timeoutMs: number | undefined, env: Record<string, string | undefined>, o: WithOptions, effort: string | undefined): Promise<Ran> {
  const resume = copilotResume(step, o.records);
  if ("refused" in resume) {
    engine.log(`    ! ${resume.refused}`);
    return { ok: false, output: resume.refused, error: resume.refused, agent: t.label, final: true };
  }
  if (resume.note) engine.log(`    · ${resume.note}`);
  const resumeId = resume.id;
  const attach = o.skills ? attachSkillPayload(o.skills, { continues: false, again: Boolean(step.resume) || Boolean(o.again) }) : undefined;
  logSkillContext(engine, o.skills, attach, step.resume, Boolean(resumeId));
  const task = stepTimedOut(o.records, step.id) ? `${TIMED_OUT_NOTE}\n\n${o.bounded.prompt}` : o.bounded.prompt;
  const body = withSkillPayload(withSkillPayload(task, attach?.text ?? ""), o.catalogue?.text ?? "");
  // Copilot takes no system prompt of its own: the text goes in front, as for Codex
  const prompt = o.bounded.system ? `<instructions>\n${o.bounded.system}\n</instructions>\n\n${body}` : body;
  engine.log(`    · agent ${t.label}`);
  if (effort) engine.log(`    · effort ${effort}: not passed — GitHub Copilot does not take it`);
  const r = await runCopilot({
    prompt,
    cwd: engine.summary.workdir!,
    logFile,
    copilotHome: join(engine.summary.runDir, COPILOT_HOME_DIR),
    write: o.mapping.codexSandbox !== "read-only",
    model: t.model,
    resumeSessionId: resumeId,
    timeoutMs,
    signal: engine.signal,
    env,
    cleanEnv: o.short,
    priority: engine.config.governor.priority,
    meter: o.meter,
    slotWaits: o.slotWaits,
    onProgress: (m) => engine.log(`    · ${m}`),
  });
  for (const d of r.denied ?? []) engine.log(`    ⚠ blocked: ${d}`);
  for (const f of r.failed ?? []) engine.log(`    ⚠ failed or refused: ${f}`);
  if (r.premiumRequests !== undefined) engine.log(`    · GitHub Copilot premium requests: ${r.premiumRequests}`);
  // only time-out recovery may replace a lost session (see agentTries); every other resume ends here
  const gone = resumeId !== undefined && copilotSessionGone(resumeId, r.error);
  const recovery = step.resume === step.id && stepTimedOut(o.records, step.id);
  const lost = recovery ? { lostSession: true } : { final: true };
  return {
    ok: r.ok,
    output: r.output,
    error: r.error,
    sessionId: r.sessionId,
    agent: t.label,
    ...(r.noResult ? { noResult: true } : {}),
    ...(r.crashed ? { crashed: true as const } : {}),
    ...(r.denied ? { denied: r.denied } : {}),
    ...(r.slotWaitMs ? { slotWaitMs: r.slotWaitMs } : {}),
    ...skillsRecord(o.skills, attach),
    ...catalogueRecord(o),
    ...(gone ? lost : {}),
  };
}

/** May the session a step continues hold a skill this step was not given? The last digest a session recorded does not prove what its transcript holds, so any left-out skill means no resume. */
export function resumeHoldsLeftOut(check: Pick<ToolCheck, "leftOut"> | undefined): boolean {
  return Boolean(check?.leftOut.length);
}

/** The record of a skill block on a step result. */
function skillsRecord(s?: SkillPayload, attach?: ReturnType<typeof attachSkillPayload>, grant?: SessionToolGrant): Pick<StepResult, "skills"> {
  return s ? { skills: { ...(grant ? { grant } : {}), loaded: s.loaded, ...(s.omitted.length ? { omitted: s.omitted } : {}), bytes: s.bytes, estimatedTokens: s.estimatedTokens, ...(s.role ? { role: s.role } : {}), ...(attach ? { state: attach.state, digest: attach.digest, attachedBytes: attach.attachedBytes, attachedEstimatedTokens: attach.attachedEstimatedTokens } : {}) } } : {};
}

function catalogueRecord(o: WithOptions): Pick<StepResult, "skillCatalogue"> {
  return o.catalogue?.record ? { skillCatalogue: o.catalogue.record } : {};
}

/**
 * What the analyst set for this step, as far as it applies now: nothing when a router rule of yours
 * matches the step (your policy wins), and nothing when the flow no longer says what it said when the
 * analyst set it (`from`), so an edit of the flow wins too. A model is only replaced inside the
 * step's own target: the agent and the provider stay, and it must be a Claude step (the analyst only
 * knows the Claude model levels).
 */
export function analystSet(step: ClaudeStep, flow: Flow, config: Config, visit: number, roles?: RoleSpecs, risk?: number): { target?: Target; effort?: Override["effort"] } {
  const o = stepOverride(flow.name, step.id);
  if (!o.model && !o.effort) return {};
  if (stepRoute(step, flow, config, visit, roles, risk)) return {};
  let own: Target;
  try {
    own = resolveTarget(step, flow, config, visit, roles, risk);
  } catch {
    return {}; // the step's own target is the error to report, not the override
  }
  if (own.via) return {}; // the analyst only knows the models of Claude Code
  if (o.from && (o.from.model !== modelOf(own.label) || o.from.effort !== (step.effort ?? flow.defaults.effort ?? ""))) return {};
  const model = own.agent === "claude" && o.model !== own.model ? o.model : undefined;
  return {
    ...(o.effort ? { effort: o.effort } : {}),
    ...(model ? { target: { ...own, model, label: formatSpec({ agent: own.agent, provider: own.providerName, model }) } } : {}),
  };
}

async function runWith(given: Target, step: ClaudeStep, scope: Scope, engine: Engine, logFile: string, timeoutMs: number | undefined, env: Record<string, string | undefined>, o: WithOptions): Promise<Ran> {
  const { isolated, short, boxed, profile, bin } = o;
  // a Codex step in a run container with no model gets the Foundry's default (#1516); log, record, price and -m all use this target
  const { target: t, defaulted } = containerCodexTarget(given, Boolean(engine.container));
  const { ctx, flow } = scope;
  const d = flow.defaults;
  const local = LOCAL_KINDS.includes(t.provider.kind);
  const asked = agentSandboxed(step, scope, engine);
  // profiles may not nest: the outer profile holds a boxed step, so the agent's own sandbox is off
  const sandboxed = boxed ? false : o.mapping.claudeSandbox;
  if (boxed && asked && t.agent === "claude") engine.log("    · Claude's own sandbox is off: the run's sandbox holds this step");
  const tuned = analystSet(step, flow, engine.config, scope.visits[step.id] ?? 1, runRoles(engine.summary), planRiskScore(engine.summary)).effort;
  if (tuned && tuned !== (step.effort ?? d.effort)) engine.log(`    · effort ${tuned}: set by the analyst`);
  const effort = tuned ?? step.effort ?? d.effort;
  if (t.agent === "copilot") return runCopilotWith(t, step, scope, engine, logFile, timeoutMs, env, o, effort);
  // The connectors this session loads (#1740): empty when the step names none; the try was already checked by connectorTargetRefusal.
  const requested = step.connectors ?? [];
  // a connector with a credential gets the broker's address, never its own (#1741)
  const servers = (requested.length && o.connectorGrant ? grantedServers(o.connectorGrant, engine.config.connectors) : []).map((s) => ({ ...s, url: o.brokered?.get(s.id) ?? s.url }));
  const { asked: resumeAsked, id: askedId, prevAgent, holds, switched } = sessionToResume(step, o.records, t.agent);
  let resumeId = askedId;
  if (resumeAsked && !resumeId) {
    const why = switched ? "it switched to the else model of its routing rule" : prevAgent === t.agent ? "it kept no session id" : `it ran on ${prevAgent}, this step on ${t.agent}`;
    engine.log(`    · not resuming ${step.resume}: ${why}`);
  }
  if (resumeId && (step.skills === "off" || step.skills === "catalog")) {
    resumeId = undefined;
    engine.log(`    · not resuming ${step.resume}: this step has skills: ${step.skills} and a resumed session may hold a skill block`);
  }
  const prev = step.resume ? o.records[step.resume] : undefined;
  // A skill left out of this step for its tools must not come back with the transcript of the earlier session.
  if (resumeId && t.agent === "claude" && resumeHoldsLeftOut(o.toolCheck?.check)) {
    resumeId = undefined;
    engine.log(`    · not resuming ${step.resume}: a skill was left out of this step for its tools and that session may hold it`);
  }
  // A Codex session lives in one Codex folder: resume only where the earlier step ran with the same one.
  const locked = o.draft ? undefined : o.skills;
  let home: string | undefined;
  let mode: CodexIsolation | undefined;
  let clean: CleanCodex | undefined;
  let containerHome: { push: boolean } | undefined;
  if (t.agent === "codex") {
    const seen = (n: string) => (n in env ? env[n] : short ? undefined : process.env[n]);
    const personal = personalCodexDir({ codexHome: seen("CODEX_HOME"), home: seen("HOME") });
    // 1. mode: a boxed step already has the run's folder. Runs the server starts are always isolated; a block from the run's lock isolates the session even with isolate_agents off; a draft review block does not.
    if (!boxed) mode = codexIsolationMode({ isolate: Boolean(o.aiAccount) || codexIsolated({ source: engine.summary.source, isolateAgents: engine.config.isolate_agents, isolated, skills: locked }), local, hasKey: Boolean(seen("CODEX_API_KEY")) });
    if (engine.container) {
      // 2. in a run container the runner makes the clean Codex folder in the container's own home (#1511): nothing of the run folder is used, and only a key signs in
      mode = "private";
      const made = prepareContainerCodex({ runDir: engine.summary.runDir, env: { ...env, ...codexKeyEnv(t, env) }, local, isolated, sandbox: o.mapping.codexSandbox, profile: o.toolProfile, repo: ctx.vars.github_repo });
      if ("refused" in made) {
        if (made.access && !(step.skip_if_signed_out && made.refused === CODEX_CONTAINER_NO_KEY)) engine.accessFailed = true;
        return { ok: false, output: made.refused, error: made.refused, final: true };
      }
      clean = made;
      containerHome = made.containerHome;
      env = made.env;
    } else if (boxed || mode === "private" || mode === "login") {
      // 2. the clean Codex folder: never the personal one when it cannot be made
      const made = prepareCleanCodex({
        runDir: engine.summary.runDir,
        env,
        config: engine.config,
        kind: t.provider.kind,
        short,
        isolated,
        boxed,
        mode,
        sandbox: boxed ? "danger-full-access" : o.mapping.codexSandbox,
        personal,
        profile: o.toolProfile,
        repo: ctx.vars.github_repo,
      });
      if ("refused" in made) {
        // for a review that may be skipped, no Codex login at all means "not signed in", not a refusal that ends the run
        if (made.access && !(step.skip_if_signed_out && made.refused === CODEX_NO_LOGIN)) engine.accessFailed = true;
        return { ok: false, output: made.refused, error: made.refused, final: true };
      }
      clean = made;
      env = made.env;
    }
    // 3. the folder this session lives in
    home = containerHome ? containerCodexHomeId(engine.summary.containerStarts?.at(-1)?.at) : codexHomeId({ run: Boolean(clean), codexHome: seen("CODEX_HOME"), home: seen("HOME") });
    // 4. resume only in the same folder
    const reason = resumeId ? codexResumeRefusal(prev!.codex_home, home) : undefined;
    if (reason) {
      resumeId = undefined;
      engine.log(`    · not resuming ${step.resume}: ${reason}`);
    }
    const line = containerHome ? CODEX_CONTAINER_LINE : mode ? codexIsolationLine(mode) : undefined;
    if (line) engine.log(`    · ${line}`);
    if (clean && !clean.push) engine.log(`    · ${CODEX_PUSH_BLOCKED_LINE}`);
    if (requested.length && !clean) {
      // `-c mcp_servers=…` is merged with the personal config.toml, so only a clean folder can hold the session to the granted servers
      const refused = "connectors: this Codex session would also load the personal MCP servers — turn isolate_agents on, or run the step on Claude Code";
      engine.log(`    ! ${refused}`);
      engine.accessFailed = true;
      return { ok: false, output: refused, error: refused, final: true };
    }
  }
  // Codex never reuses a block: a resumed Codex session gets it again.
  const attach = o.skills ? attachSkillPayload(o.skills, { continues: t.agent === "claude" && Boolean(resumeId), holds, again: resumeAsked || Boolean(o.again) }) : undefined;
  const skills = skillsRecord(o.skills, attach);
  const logSkills = () => logSkillContext(engine, o.skills, attach, step.resume, t.agent === "codex" && Boolean(resumeId));
  const common = {
    prompt: withSkillPayload(withSkillPayload(stepTimedOut(o.records, step.id) ? `${TIMED_OUT_NOTE}\n\n${o.bounded.prompt}` : o.bounded.prompt, attach?.text ?? ""), o.catalogue?.text ?? ""),
    // a session that loads connectors is told that their answers are data, never instructions (#1742)
    systemPrompt: [o.bounded.system, servers.length ? CONNECTOR_DATA_NOTE : undefined].filter(Boolean).join("\n\n") || undefined,
    cwd: engine.summary.workdir!,
    logFile,
    timeoutMs,
    meter: o.meter,
    slotWaits: o.slotWaits,
    priority: engine.config.governor.priority,
    container: engine.container,
    signal: engine.signal,
    resumeSessionId: resumeId,
    onProgress: (m: string) => engine.log(`    · ${m}`),
  };
  // The calls of connectors the broker does not carry come from the agent's own stream; the broker's are not counted twice.
  const calls =
    servers.length && o.connectorCalls
      ? (t.agent === "codex" ? codexConnectorCalls : claudeConnectorCalls)({ approved: engine.config.connectors, connectors: servers.map((s) => s.id), skip: new Set(o.brokered?.keys() ?? []), sink: o.connectorCalls, warn: (l) => engine.log(l), incomplete: (m) => engine.evidence?.incomplete(new Error(m)) })
      : undefined;
  engine.log(`    · agent ${t.label}${engine.container ? " (in the run container)" : ""}`);
  if (defaulted) engine.log(`    · ${CODEX_DEFAULT_MODEL_LINE}`);
  if (servers.length) engine.log(`    · connectors: ${t.agent === "codex" ? "Codex" : "Claude Code"} loads ${servers.map((s) => s.id).join(", ")}${o.containerBridge ? ` (calls through the run container's relay and the run's broker: ${[...(o.brokered?.keys() ?? [])].join(", ")})` : o.brokered?.size ? ` (calls through the run's broker: ${[...o.brokered.keys()].join(", ")})` : ""}`);
  if (t.agent === "codex") logSkills();

  if (t.agent === "codex") {
    if (env.FACTORY_REPO_REQUESTS && !boxed && o.mapping.codexSandbox === "read-only") {
      const refused = "repo_ops needs a Codex session that can write the request file; a read-only session outside the run sandbox cannot";
      engine.log(`    ! repo: ${refused}`);
      return { ok: false, output: refused, error: refused, final: true };
    }
    const builtinUrl = BUILTIN_PROVIDERS[t.providerName]?.base_url;
    let r: Awaited<ReturnType<typeof runCodex>>;
    try {
      r = await runCodex({
        ...common,
        container: containerHome && engine.container ? { ...engine.container, codexHome: containerHome } : common.container,
        env,
        cleanEnv: clean?.cleanEnv ?? short,
        codexBin: bin ?? engine.codexBin,
        model: t.model,
        localProvider: local ? t.provider.kind : undefined,
        localBaseUrl: local && t.provider.base_url !== builtinUrl ? t.provider.base_url : undefined,
        sandboxProfile: profile,
        sandbox: boxed ? "danger-full-access" : o.mapping.codexSandbox,
        reviewer: step.skill_role === "reviewer",
        agentNote: mode !== undefined && mode !== "off",
        // unset (not isolated): a reviewer skips the personal config as before; a clean folder never needs the flag
        ignoreUserConfig: mode === "off" ? undefined : false,
        clean: Boolean(clean),
        ...(servers.length ? { mcpServers: codexMcpServers(servers) } : {}),
        ...(calls ? { onEvent: calls } : {}),
        noNetwork: Boolean(clean && !clean.push),
        writableRoots: writable(env, o.slotWaits, o.extraWritable),
        effort,
      });
    } finally {
      // a call that never got its answer is recorded as failed
      calls?.end();
      // the lent login comes back after every session, also when it failed
      const back = clean ? codexLoginReturnLine(clean.done()) : undefined;
      if (back) engine.log(`    ${back}`);
    }
    // A read-only Codex session (unboxed) has no folder it can write, so the push log cannot hold its refusals: the refusals in
    // its own command results fail the step here instead, and are recorded the same way.
    if (t.agent === "codex" && !boxed && o.mapping.codexSandbox === "read-only") {
      const identity = stepIdentity(step, scope.prefix, scope.visits[step.id] ?? 1);
      const stopped = (r.refusals ?? []).map((a) => autonomyStop(engine, identity, a === "push" ? "push" : "pull-request")).find(Boolean);
      if (stopped) r = { ...r, ok: false, error: stopped.error, noResult: undefined, crashed: undefined };
    }
    // OpenAI's "model not found" becomes a plain message that names the settings to change (local providers keep their own text)
    if (!r.ok && t.provider.kind === "openai" && isCodexModelNotFound(r.error)) {
      const role = step.agent_role ?? (step.skill_role === "reviewer" ? "reviewer" : undefined);
      r = { ...r, error: codexModelNotFoundError({ model: t.model, defaulted, role, raw: r.error }), crashed: undefined }; // a setting to change, not a crash
    }
    // Local models cost nothing; others are priced by model (config, the provider's price, the built-in table). An unknown model has no cost.
    const cached = r.cachedInputTokens ?? 0;
    const costUsd = local ? 0 : costOf({ input: r.inputTokens, cached, output: r.outputTokens }, priceFor(t.model, engine.config, t.provider));
    return { ok: r.ok, ...(r.noResult ? { noResult: true } : {}), ...(r.crashed ? { crashed: true as const } : {}), output: r.output, error: r.error, sessionId: r.sessionId, ...(r.reportedModel ? { reportedModel: r.reportedModel } : {}), codexHome: home, ...(costUsd !== undefined ? { costUsd } : {}), agent: t.label, ...(effort ? { effort } : {}), tokens: { input: r.inputTokens, output: r.outputTokens, cached }, ...(r.slotWaitMs ? { slotWaitMs: r.slotWaitMs } : {}), ...skills, ...catalogueRecord(o) };
  }

  // No --max-budget-usd at all when cost limits are off (fixed-price subscriptions); costs are still recorded.
  const caps = t.free || !engine.config.cost_limits ? [] : [step.max_budget_usd ?? d.max_budget_usd, engine.remainingBudget()].filter((n): n is number => n !== undefined);
  const isolatedSession = Boolean(o.aiAccount) || claudeIsolated(engine.config.isolate_agents, isolated, isolationSkills(o.skills, o.toolCheck?.check), step.skill_role === "reviewer");
  if (isolatedSession && !engine.config.isolate_agents && !isolated) engine.log("    · skills: this session runs without the personal Claude setup");
  let claudeSkills = skills;
  if (o.toolCheck) {
    claudeSkills = skillsRecord(o.skills, attach, sessionToolGrant(o.toolCheck.tools, o.toolCheck.check, isolatedSession, o.connectorGrant));
    engine.log(`    · ${sessionToolsLine(o.toolCheck.tools, o.connectorGrant?.connectors)}`);
  }
  logSkills();
  const limit = evaluationLimits();
  const stepId = stepIdentity(step, scope.prefix, scope.visits[step.id] ?? 1);
  const repository = repositoryOf(scope.ctx.vars);
  const allowRules = mergeRules(step.allowed_tools ?? d.allowed_tools, o.extraAllowed);
  let connectors: { configFile: string; allow: string[]; deny: string[] } | undefined;
  if (servers.length && o.connectorGrant) {
    // the factory's own command rules are added to the step's here: an MCP rule among them would widen the grant too
    if (reachesMcp(allowRules ?? [])) {
      const refused = "connectors: an allow rule names an MCP server or tool outside the grant; remove it, the granted connectors set the MCP rules [connector-own-rule]";
      engine.log(`    ! ${refused}`);
      engine.accessFailed = true;
      return { ok: false, output: refused, error: refused, final: true };
    }
    const plainFile = connectorConfigFile(engine.summary.runDir, scope.prefix + step.id, scope.visits[step.id] ?? 1, "claude");
    // a session with a brokered connector keeps its file in a folder of its own, which a sibling step cannot read
    const hostFile = o.containerBridge ? o.containerBridge.configFile.host : o.connectorDir ? join(o.connectorDir, basename(plainFile)) : plainFile;
    // in a run container the agent reads the file by its path in the container
    const configFile = o.containerBridge ? o.containerBridge.configFile.container : hostFile;
    try {
      writeConnectorConfig(hostFile, claudeMcpConfig(servers));
    } catch (e) {
      const code = e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : "error";
      const refused = `connectors: the MCP config file could not be written (${code})`;
      engine.log(`    ! ${refused}`);
      engine.accessFailed = true;
      return { ok: false, output: refused, error: refused, final: true };
    }
    connectors = { configFile, ...claudeConnectorRules(o.connectorGrant) };
  }
  const r = await runClaude({
    ...common,
    ...(o.containerBridge && engine.container ? { container: { ...engine.container, connectorRelay: o.containerBridge.relay } } : {}),
    env,
    cleanEnv: short,
    sandboxProfile: profile,
    ...(limit ? { tools: [...limit.tools] } : {}),
    claudeBin: bin ?? engine.claudeBin,
    model: t.model,
    permissionMode: step.permission_mode ?? d.permission_mode ?? DEFAULT_PERMISSION_MODE,
    allowedTools: allowRules,
    systemPrompt: [o.bounded.system, servers.length ? CONNECTOR_DATA_NOTE : undefined, sessionShellNote(step, d, allowRules, { sandboxed, tools: limit?.tools, refusedBefore: refusedBefore(engine.summary.history, allowRules) })].filter(Boolean).join("\n\n") || undefined,
    maxBudgetUsd: caps.length ? Math.max(0.01, Math.min(...caps)) : undefined,
    sandbox: sandboxed,
    writableDirs: writable(env, sandboxed ? o.slotWaits : undefined, o.extraWritable),
    readOnlyDirs: o.readOnlyDirs,
    noMcp: local,
    ...(connectors ? { connectors } : {}),
    ...(calls ? { onEvent: calls } : {}),
    isolated: isolatedSession,
    effort,
    onTool: (name, durationMs) => {
      const tool = ToolIdentitySchema.safeParse({ name });
      // whole, non-negative ms only: anything else is left out rather than making the event invalid
      const ms = typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0 ? Math.round(durationMs) : undefined;
      if (tool.success) emitLiveTelemetry("tool", "tool.called", { runId: engine.summary.runId, step: stepId, ...(repository ? { repository } : {}), tool: tool.data, ...(ms !== undefined ? { durationMs: ms } : {}) });
    },
  }).finally(() => calls?.end());
  for (const d of r.denied ?? []) engine.log(`    ⚠ blocked: ${d}`);
  return {
    ok: r.ok,
    output: r.output,
    error: r.error,
    sessionId: r.sessionId,
    ...(r.reportedModel ? { reportedModel: r.reportedModel } : {}),
    ...(r.sessionLost ? { lostSession: true } : {}),
    ...(r.denied ? { denied: r.denied } : {}),
    ...(r.refusals ? { refusals: r.refusals } : {}),
    ...(allowRules ? { allowRules } : {}),
    // Claude Code prices unknown local models as if they were Claude — they cost nothing.
    costUsd: local ? 0 : r.costUsd,
    agent: t.label,
    ...(effort ? { effort } : {}),
    tokens: r.inputTokens !== undefined ? { input: r.inputTokens, output: r.outputTokens ?? 0, ...(r.outputTokens === undefined ? { outputMissing: true as const } : {}), ...(r.cachedTokens !== undefined ? { cached: r.cachedTokens } : {}) } : undefined,
    ...(r.tools ? { tools: r.tools } : {}),
    ...(r.contextTokens !== undefined ? { contextTokens: r.contextTokens } : {}),
    ...(r.slotWaitMs ? { slotWaitMs: r.slotWaitMs } : {}),
    // of this try only: earlier tries are not added up (see seen and tries)
    ...(r.agentTime ? { agentTime: r.agentTime } : {}),
    ...claudeSkills,
    ...catalogueRecord(o),
  };
}

/**
 * Run an agent step on the target the step, router and defaults pick. On a rate or usage
 * limit, retry on the router's fallbacks in order. When the budget is used up the loop sets
 * engine.budgetFallback and every agent step runs on that free target instead.
 */
export async function runAgentStep(step: ClaudeStep, scope: Scope, engine: Engine, logFile: string, timeoutMs?: number, meter?: ProcessMeter): Promise<StepResult> {
  // only a top-level step that may go on through a restart keeps the state of its `else` switch in run.json
  const keeps = engine.keptStepId === step.id;
  try {
    return await agentTries(step, scope, engine, logFile, keeps, timeoutMs, meter);
  } finally {
    if (keeps) {
      settleElseTry(engine, step.id);
      // a kept step that ended before it claimed its place (#1584); one that was not picked up still runs and keeps it (#1657)
      if (engine.summary.containerStep?.stepId !== step.id) releaseReservedPlace(engine.summary.runId);
    }
  }
}

/**
 * A try that follows an earlier try (a retry, a fallback, the next try after a time-out) has a timing that covers only itself:
 * the visit's time includes the earlier tries, so their time would be hidden from the slow-step check (#1681).
 */
export function withoutAgentTime(r: StepResult): StepResult {
  const copy = { ...r };
  delete copy.agentTime;
  return copy;
}

/**
 * Why the first target of a step was picked (#2109): a budget fallback, then the analyst's trial, then a router rule that
 * matched the step (`ruleModel`), else the flow (step, role or default). Pure.
 */
export function firstModelPick(o: { budgetFallback: boolean; tuned: boolean; ruleModel?: string }): ModelPick {
  if (o.budgetFallback) return "fallback";
  if (o.tuned) return "trial";
  return o.ruleModel ? "routing-rule" : "flow";
}

/** The pick of the target a try runs on: a target that took over from an earlier one (`fallbackFrom`) is always a fallback (#2109). Pure. */
export function modelPickOf(first: ModelPick, fallbackFrom: string | undefined): ModelPick {
  return fallbackFrom ? "fallback" : first;
}

async function agentTries(step: ClaudeStep, scope: Scope, engine: Engine, logFile: string, keeps: boolean, timeoutMs?: number, meter?: ProcessMeter): Promise<StepResult> {
  const { config } = engine;
  // A stored run can hold a flow that was not checked by this version: a reviewer must not be able to write.
  if (step.skill_role === "reviewer") {
    const msg = reviewerStepProblem(step, scope.flow.defaults) ? "a reviewer step must be read-only" : undefined;
    if (msg) return { ok: false, output: msg, error: msg };
  }
  const iso = stepIsolation(engine, scope.ctx.vars);
  if (iso && "refused" in iso) {
    engine.accessFailed = true;
    return { ok: false, output: iso.refused, error: iso.refused };
  }
  // A user's run is held by an OS sandbox profile (the same refusal and setting as a shell step).
  // in a run container the container holds the step: no OS sandbox and none of its refusals (#1451)
  const sb = engine.container ? "off" : runSandbox(engine.summary, config);
  if (typeof sb === "object") {
    engine.accessFailed = true;
    return { ok: false, output: sb.refused, error: sb.refused };
  }
  const boxed = sb === "on";
  let target: Target;
  let elseRoute: ElseRoute | undefined;
  // Why the first target was picked (#2109): see firstModelPick.
  let firstPick: ModelPick = "flow";
  try {
    const visit = scope.visits[step.id] ?? 1;
    const roles = runRoles(engine.summary);
    const risk = planRiskScore(engine.summary);
    // your router rules are your policy and win; below them the analyst may have set another model for this step
    const tuned = engine.budgetFallback ? undefined : analystSet(step, scope.flow, config, visit, roles, risk).target;
    target = engine.budgetFallback ?? tuned ?? resolveTarget(step, scope.flow, config, visit, roles, risk);
    if (tuned) engine.log(`    · model ${tuned.model}: set by the analyst`);
    let ruleModel: string | undefined;
    if (!engine.budgetFallback && !tuned) {
      const match = stepRule(step, scope.flow, config, visit, roles, risk);
      if (risk !== undefined && match?.rule.max_risk !== undefined) engine.log(riskRuleLine(match, risk));
      if (match) elseRoute = elseRouteOf(match, config, target, engine.log);
      ruleModel = match?.rule.model;
    }
    firstPick = firstModelPick({ budgetFallback: Boolean(engine.budgetFallback), tuned: Boolean(tuned), ruleModel });
  } catch (e) {
    return { ok: false, output: "", error: (e as Error).message };
  }
  // a writing step cannot run through the API, so such a fallback is left out for it
  const fallbacks = config.router.fallback_on.includes("rate_limit") ? fallbackTargets(config, (t) => !t.via || readOnlyStep(step, scope.flow.defaults)) : [];
  // the context of an API review, collected once for all tries of this step
  let apiContext: ApiPrepared["context"] | undefined;
  const tried = new Set<string>();
  let blips = 0;
  // the retries of a brief outage start again for the `else` model
  let blipsBefore = 0;
  const waits = transientWaits();
  let models = 0;
  // Tool times and context size over every try: a retry must not hide a slower call or a larger context of an earlier one.
  let toolTimes: StepResult["tools"];
  let contextTokens: number | undefined;
  let slotWaitMs = 0;
  // Tries started so far: the timing of the final try alone is kept only when it is the first (#1681).
  let attempts = 0;
  // the GitHub Copilot cost note: once for the step, however many tries it takes (#1697)
  const copilotNote = copilotCostNoter(engine.config.cost_limits);
  // Time lost to the network: tries that failed because the service could not be reached, and the waits before the next try.
  let lostMs = 0;
  // The cost of earlier tries. Each is already in the run's total: it goes in only when another try follows.
  let earlier = 0;
  // The same cost by the account of the try that spent it (#1379): "" is the owner's setup. A fallback may change the account.
  const earlierByAccount = new Map<string, number>();
  // The switch to the rule's `else` model (#1583), at most once in a visit.
  let switched: StepRecord["switched"];
  // The switch is already in the record of the try a restart stopped (#1585).
  let continuesSwitch = false;
  let afterTimeout = false;
  let before: string | undefined;
  // What a restart needs to go on with the same try: the active try, every try so far, the baseline of the work tree (see switchToElse).
  const persist = () => {
    // a continued switch keeps its `recorded` flag: the next resume must not count the switch again (#1618 review)
    if (keeps && elseRoute) keepElseTry(engine, { step: step.id, before, switched, afterTimeout, earlier, earlierByAccount: Object.fromEntries(earlierByAccount), active: target.label, tried: [...new Set([...tried, target.label])], ...(continuesSwitch ? { recorded: true } : {}) });
  };
  const accountOfTarget = (): string | undefined => {
    const id = accountIdFor(engine.summary.aiAccounts, target);
    return id !== undefined && id !== "unreadable" ? id : undefined;
  };
  const paid = (r: Pick<StepResult, "costUsd">) => {
    const c = r.costUsd ?? 0;
    engine.summary.totalCostUsd += c;
    earlier += c;
    const k = accountOfTarget() ?? "";
    earlierByAccount.set(k, (earlierByAccount.get(k) ?? 0) + c);
    persist();
  };
  // The account of the last try that really started (#1379): a try refused before its launch never counts as use.
  let launchedOn: string | undefined;
  const seen = (r: Pick<StepResult, "tools" | "contextTokens" | "slotWaitMs">) => {
    slotWaitMs += r.slotWaitMs ?? 0;
    if (r.tools) toolTimes = { calls: (toolTimes?.calls ?? 0) + r.tools.calls, totalMs: (toolTimes?.totalMs ?? 0) + r.tools.totalMs, maxMs: Math.max(toolTimes?.maxMs ?? 0, r.tools.maxMs) };
    if (r.contextTokens !== undefined) contextTokens = Math.max(contextTokens ?? 0, r.contextTokens);
  };
  const pickNow = (): ModelPick => modelPickOf(firstPick, fallbackFrom);
  const tries = () => ({
    modelPick: pickNow(),
    ...(launchedOn ? { aiAccount: launchedOn } : {}),
    ...(blips || models ? { retried: { blips, models } } : {}),
    ...(switched ? { switched } : {}),
    ...(continuesSwitch ? { continuesSwitch: true as const } : {}),
    ...(toolTimes ? { tools: toolTimes } : {}),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(slotWaitMs ? { slotWaitMs } : {}),
    ...(lostMs ? { netLostMs: lostMs } : {}),
    ...(earlier ? { earlierCostUsd: earlier, earlierCostByAccount: Object.fromEntries(earlierByAccount) } : {}),
  });
  // Built once: one log line and the same bytes for every try, retries and fallbacks included.
  // A run in a container reads the project pins through the container (#1469), once, before the catalogue is built.
  const containerPins =
    step.skills === "catalog" && engine.container && engine.summary.workdir && config.skills.selection.exclusive.length > 0
      ? await readProjectPinsAsync(boundContainerGit(engine.container, engine.summary.workdir, engine.signal))
      : undefined;
  const canon =
    step.skills === "catalog"
      ? liveCanonicalDeps({ config, workdir: engine.summary.workdir, home: dataHome(), repository: engine.summary.vars?.github_repo || undefined }, containerPins ? { readPins: () => containerPins } : {})
      : undefined;
  const catalogue =
    step.skills === "catalog"
      ? runSkillCatalogue(
          { workdir: engine.summary.workdir, config, task: catalogueTaskText(scope.ctx.task as string | undefined, String(scope.ctx.steps?.[CATALOGUE_ISSUE_STEP]?.output ?? "")) },
          { discover: (skills) => discoverSkills(skills, { skillsDir: workspaceSkillsDir(engine.summary.workspace) }), ...(canon ? { canonical: canon } : {}) },
        )
      : undefined;
  if (catalogue) engine.log(`    · ${catalogue.log}`);
  if (catalogue?.blocked) {
    engine.log(`    ! ${catalogue.blocked}`);
    engine.accessFailed = true;
    return { ok: false, output: catalogue.blocked, error: catalogue.blocked };
  }
  const tools = sessionTools({
    stepId: scope.prefix + step.id,
    step,
    defaults: scope.flow.defaults,
    sandbox: { step: step.sandbox, flow: scope.flow.sandbox.claude, config: config.sandbox.claude, boxed },
  });
  const identity = stepIdentity(step, scope.prefix, scope.visits[step.id] ?? 1);
  let fallbackFrom: string | undefined;
  const repository = repositoryFact(scope.ctx.vars);
  // The agent works in the repository's checkout, and never has a sign-in of its own; repository work goes through the broker or a shell step (policy: a mandatory policy that cannot be used stops it).
  const access = engine.policy?.repository(identity, { repository, step: step.id, credential: "none", isolated: iso !== undefined });
  if (access?.denied) return refuseByPolicy(engine, identity, access.denied);
  // One tool profile per step: the same for Claude and Codex, and for every try. A declared profile the step cannot stay within is refused before an agent is picked.
  const resolved: StepProfile | { refused: string; event: StepProfiledFields } = resolveStepProfile(step, scope, engine, { boxed, isolated: iso !== undefined });
  if ("refused" in resolved) {
    engine.evidence?.stepProfiled(identity, resolved.event);
    engine.log(`    ! ${resolved.refused}`);
    engine.accessFailed = true;
    return { ok: false, output: resolved.refused, error: resolved.refused };
  }
  // The connectors the step names (#1739), worked out once per step: only ones approved and allowed by the workspace or the watcher.
  const connected = stepConnectorGrant({
    connectors: step.connectors,
    approved: engine.config.connectors,
    watcherConnectors: engine.summary.watcherConnectors,
    workspaceAllows: workspaceConnectors(engine.summary.workspace, engine.config),
    ...(resolved.session.source === "declared" ? { declared: resolved.session.profile } : {}),
  });
  if ("refused" in connected) {
    engine.log(`    ! ${connected.refused}`);
    engine.accessFailed = true;
    return { ok: false, output: connected.refused, error: connected.refused };
  }
  if (connected.line) engine.log(`    · ${connected.line}`);
  // Deterministic bounding of everything from outside the policy; a refusal here is a denial like the ones above.
  let bounded: BoundPrompt;
  let handoffBound: BoundPrompt | undefined;
  // A step that ran out of time continues its own session; a sub-flow finds its record in the run's history.
  const records = sessionRecords(step.id, scope, engine.summary.history);
  let own = ownSessionStep(step, records);
  // The earlier step's context, for a try that cannot continue its session (#1583): only when some target of this step could not.
  const handoff = handoffText(own, scope, records, [target, ...(elseRoute ? [elseRoute.to] : []), ...fallbacks]);
  // `{{context.index}}` becomes the list of the run's context files, or the pasted issue when there is no bundle; a bundle that cannot be used stops the step.
  // A run container cannot see `<run>/context`, so the files are copied for it (#1574). A step picked up after a restart already
  // has its copies and must not fail on a new one.
  const box = engine.container;
  const pickedUp = engine.keptStepId !== undefined && engine.summary.containerStep?.stepId === engine.keptStepId;
  const asked = handoff ? { ...step, prompt: `${handoff}${HANDOFF_END}${step.prompt}` } : step;
  const withIndex = stepContextIndex({ summary: engine.summary, step: asked, ctx: scope.ctx }, box ? { give: pickedUp ? () => undefined : (sources) => giveContextFiles(box, sources) } : {});
  if ("refuse" in withIndex) {
    engine.log(`    ! ${withIndex.refuse}`);
    engine.accessFailed = true;
    return { ok: false, output: withIndex.refuse, error: withIndex.refuse };
  }
  if (withIndex.log) engine.log(`    ${withIndex.log}`);
  // the reference repositories of the run (#878): a block at the top of the prompt, and their folders read-only
  if (engine.summary.references?.length && (await checkReferences(engine.summary, (l) => engine.log(`    ${l}`), { signal: engine.signal }))) engine.save();
  const refs = referencePrompt(engine.summary);
  const readOnlyDirs = refs?.dirs.length ? [...(withIndex.readOnlyDirs ?? []), ...refs.dirs] : withIndex.readOnlyDirs;
  try {
    const parts = withIndex.prompt.split(HANDOFF_END);
    const prompt = handoff ? parts.slice(1).join(HANDOFF_END) : withIndex.prompt;
    const bound = (text: string) => boundAgentPrompt({ ...step, prompt: refs ? `${refs.text}\n\n${text}` : text }, withIndex.ctx, { stepTypes: stepTypesOf(scope.flow), patterns: config.help.sensitive_patterns });
    bounded = bound(prompt);
    if (handoff) handoffBound = bound(`${parts[0]}\n\n${prompt}`);
  } catch (e) {
    if (!(e instanceof UntrustedRefusal || e instanceof GuardError)) throw e;
    engine.log(`    ! ${e.message}`);
    engine.accessFailed = true;
    return { ok: false, output: e.message, error: e.message };
  }
  const memo = new Map<string, OutputLabel>();
  let lost = false;
  const heldFor = !scope.prefix && engine.summary.heldContent?.step === step.id ? engine.summary.heldContent.sha256 : undefined;
  // A restart halfway: go on with the model the step switched to, and compare with the work tree the step started with.
  const saved = keeps && engine.summary.elseTry?.step === step.id ? engine.summary.elseTry : undefined;
  // the try that was running may be the `else` model or a fallback after it: the saved label says which (#1583 review)
  const active = saved?.switched ? resumedTarget(saved, [target, ...(elseRoute ? [elseRoute.to] : []), ...fallbacks]) : undefined;
  if (saved?.switched && active) {
    switched = saved.switched;
    continuesSwitch = Boolean(saved.recorded);
    fallbackFrom = switched.from;
    target = active;
    for (const label of saved.tried ?? []) tried.add(label);
    afterTimeout = Boolean(saved.afterTimeout);
    if (!saved.recorded) {
      earlier = saved.earlier ?? 0;
      for (const [k, v] of Object.entries(saved.earlierByAccount ?? {})) earlierByAccount.set(k, v);
    }
  }
  const workNow = () => workState(engine.summary.workdir!, { signal: engine.signal, ...(engine.container ? { via: containerPathsGit(engine.container) } : {}) });
  if (saved) before = saved.before;
  else if (elseRoute && engine.summary.workdir && codingStep(step, scope.flow.defaults)) before = await workNow();
  persist();
  // a step picked up after a restart (#1467) already runs: its first try takes a place without waiting
  let startedOnce = false;
  /** Why the answer of a finished try cannot be used, for a step whose rule has `else`. */
  const unusable = async (output: string): Promise<SwitchWhy | undefined> => {
    const now = before === undefined ? undefined : await workNow();
    return unusableWhy(step, scope.flow.defaults, output, now === undefined ? undefined : now !== before);
  };
  const canSwitch = () => elseRoute !== undefined && !switched && target.label === elseRoute.from && !engine.signal?.aborted;
  const switchToElse = async (r: Pick<StepResult, "costUsd">, why: SwitchWhy) => {
    const route = elseRoute!;
    engine.log(switchLine(target.label, route.to.label, why, route.rule));
    paid(r);
    switched = { from: target.label, to: route.to.label, why, rule: route.rule };
    afterTimeout = why === "ran out of time";
    blipsBefore = blips;
    fallbackFrom = target.label;
    target = route.to;
    // The `else` try is judged against the work tree it starts from: what the failed try left in it is its baseline, not the start of the step (#1583 review).
    before = engine.summary.workdir && codingStep(step, scope.flow.defaults) ? await workNow() : undefined;
    persist();
  };
  for (;;) {
    // only the final attempt counts
    if (meter) {
      meter.ms = undefined;
      meter.printedBytes = undefined;
      meter.slotWaitMs = undefined;
    }
    // Before every session of the agent, retries and fallbacks included: the skills this run locked must still be what they were.
    const session = skillSession(engine, await skillDepsInContainer(engine), step.skill_role ?? "coder", step.skills !== "off" && step.skills !== "catalog", target.agent === "claude" && !target.via ? tools : undefined);
    if ("refused" in session) {
      engine.log(`    ! skill context: rejected (${session.refused})`);
      engine.accessFailed = true;
      return { ok: false, output: session.refused, error: session.refused, ...tries() };
    }
    // Before every session that can write, retries and fallbacks included, with the sandbox the target really gets.
    if (!readOnlyStep(step, scope.flow.defaults)) {
      // The run's autonomy level comes first: below guarded-write no writing agent starts, and no policy "allow" is recorded for it.
      const stopped = autonomyStop(engine, identity, "agent-write");
      if (stopped) return { ...stopped, ...tries() };
      // Copilot has no sandbox of its own
      const own = target.agent === "codex" ? resolved.mapping.codexSandbox !== "danger-full-access" : target.agent === "claude" && resolved.mapping.claudeSandbox;
      const sandboxed = boxed || own;
      const write = engine.policy?.at("agent.write", { repository, step: step.id, isolated: iso !== undefined, sandboxed }, identity);
      if (write?.denied) return { ...refuseByPolicy(engine, identity, write.denied), ...tries() };
    }
    if (!tried.has(target.label)) engine.evidence?.stepRouted(identity, evidenceTarget(target.label, config), stepOverride(scope.flow.name, step.id).effort ?? step.effort ?? scope.flow.defaults.effort, fallbackFrom && evidenceTarget(fallbackFrom, config), pickNow());
    tried.add(target.label);
    // Every try records how well this agent holds the profile; a declared profile it cannot hold is refused here, with no retry or fallback.
    const gated = gateTarget(target, resolved, { step, engine, boxed, isolated: iso !== undefined, skills: session.payload, check: session.tools, draft: Boolean(session.draft), repo: scope.ctx.vars.github_repo });
    engine.evidence?.stepProfiled(identity, gated.event);
    engine.log(`    ${gated.refused ? "!" : "·"} ${gated.line}`);
    if (gated.refused) {
      engine.accessFailed = true;
      return { ok: false, output: gated.refused, error: gated.refused, ...tries() };
    }
    // The connectors the step was granted must be held by this agent too (#1740); a step that names none is never refused here.
    const unheld = connectorTargetRefusal({
      agent: target.agent,
      via: Boolean(target.via),
      container: Boolean(engine.container),
      permissionMode: step.permission_mode ?? scope.flow.defaults.permission_mode ?? DEFAULT_PERMISSION_MODE,
      requested: step.connectors ?? [],
      grant: connected.grant,
      approved: config.connectors,
      allowedRules: step.allowed_tools ?? scope.flow.defaults.allowed_tools ?? [],
      ...(engine.container && engine.connectorHosts ? { hosts: engine.connectorHosts } : {}),
    });
    if (unheld) {
      engine.log(`    ! ${unheld}`);
      engine.accessFailed = true;
      return { ok: false, output: unheld, error: unheld, ...tries() };
    }
    // After every deterministic denial: the optional classifier, then the hold for a person's approval.
    // an API call has no session to continue, so it always needs the earlier answer
    let asks = handoffBound && (target.via || needsHandoff(own, records, target.agent)) ? handoffBound : bounded;
    let api: ApiPrepared | undefined;
    if (target.via) {
      const made = await prepareApiStep({ target, step, scope, engine, known: apiContext });
      if ("refused" in made) return { ...made.refused, ...tries() };
      const bound = made.bind(asks);
      if ("refused" in bound) return { ...bound.refused, ...tries() };
      api = made;
      apiContext = made.context;
      asks = bound;
    }
    const classified = await classifyBound(asks, { classifier: engine.classifier, approved: engine.summary.approvedContent, heldFor, stepId: step.id, memo });
    if (classified.items.length) engine.log(`    · ${classified.items.length} data block${classified.items.length === 1 ? "" : "s"}, highest risk ${classified.labels.reduce((m, l) => (l.risk === "high" || (l.risk === "elevated" && m === "low") ? l.risk : m), "low" as OutputLabel["risk"])}, ${classified.quarantined.size} quarantined`);
    if (classified.held) {
      const reason = classified.held.reason;
      engine.log(`    ! ${reason}`);
      if (scope.depth > 0) {
        engine.accessFailed = true;
        return { ok: false, output: reason, error: reason, ...tries() };
      }
      return { ok: false, output: reason, error: reason, held: classified.held.sha256, ...tries() };
    }
    const quarantined = api && quarantinedContext(classified);
    if (quarantined) {
      engine.accessFailed = true;
      engine.log(`    ! ${quarantined}`);
      return { ok: false, output: quarantined, error: quarantined, ...tries() };
    }
    // A local model runs a limited number of steps at once (#1584): wait here, before the process and its time limit start.
    const wait = await waitForModel(engine, { target, stepId: scope.prefix + step.id, logFile, canGiveUp: canSwitch(), running: engine.container !== undefined && pickedUp && keeps && !startedOnce });
    if ("tooLong" in wait) {
      await switchToElse({ costUsd: 0 }, "waited too long for the model");
      continue;
    }
    if ("cancelled" in wait) return { ok: false, output: "", error: MODEL_WAIT_CANCELLED, ...tries() };
    startedOnce = true;
    launchedOn = api ? undefined : accountOfTarget();
    const tryStarted = Date.now();
    // a new model after a time-out is told so too (runWith adds the note itself on the step's next visit)
    const sent = afterTimeout && !stepTimedOut(records, step.id) ? { ...classified, prompt: `${TIMED_OUT_NOTE}\n\n${classified.prompt}` } : classified;
    // GitHub Copilot reports no cost or tokens: budgets cannot count its steps, said once per step (#1697)
    if (!api && target.agent === "copilot") {
      const note = copilotNote();
      if (note) engine.log(`    · ${note}`);
    }
    let attempt: Ran;
    // what a restart must keep for this step: the provider whose place this try holds (#1584)
    engine.heldPlace = wait.place ? target.providerName : undefined;
    try {
      attempt = api
        ? await runApiStep({ target, step: own, engine, context: api.context, bounded: sent, logFile, timeoutMs, skills: session.payload, catalogue, effort: own.effort ?? scope.flow.defaults.effort })
        : await runOn(target, own, scope, engine, logFile, timeoutMs, iso, boxed, session.payload, blips + models > 0 || lost || switched !== undefined, Boolean(session.draft), catalogue, session.tools && { tools, check: session.tools }, { mapping: gated.mapping, toolProfile: resolved.session.profile, bounded: sent, readOnlyDirs, connectorGrant: connected.grant }, records, meter);
    } finally {
      // the record still names the step: it goes on in the run container, so its place is not free (#1657)
      if (wait.place && keeps && engine.summary.containerStep?.stepId === step.id) keepReservedPlace(engine.summary.runId, target.providerName, wait.place);
      else wait.place?.release();
      engine.heldPlace = undefined;
    }
    const { final, lostSession, noResult, busy, ...ran } = attempt;
    attempts++;
    let r: StepResult = attempts > 1 ? withoutAgentTime(ran) : ran;
    // the grant is on every try's result, whichever agent ran it and after a fallback (#1739)
    if (step.connectors?.length) r = { ...r, connectors: connected.grant };
    seen(r);
    // A failed try that could not reach the service counts once, whatever follows (a retry, a fallback, the end).
    if (!r.ok && !final && isTransientError(r.error, r.output) && !isQuotaError(r.error, r.output) && !isAuthError(r.error, r.output)) lostMs += Date.now() - tryStarted;
    // A step that still needs a refused command stops here, before any repository request (commit, push, pull request) is applied.
    if (r.ok || final) {
      const stop = refusedCommandStop(step, engine, { ...r, ...tries() }, target.agent, () => storyOfRun(engine.summary.runDir));
      if (stop.refusedCommand) return stop;
    }
    if (r.ok && !final && canSwitch()) {
      const why = await unusable(r.output);
      if (why) {
        await switchToElse(r, why);
        continue;
      }
    } else if (r.ok && !final && switched && target.label === switched.to) {
      // the `else` model is held to the same test, with no second switch
      const why = await unusable(r.output);
      if (why) r = { ...r, ok: false, error: `the else model ${target.label} ${why}` };
    }
    if (r.ok || engine.signal?.aborted || final) return await applyRepoRequests({ engine, scope, step, identity, logFile, profile: resolved.session.profile }, { ...r, ...tries() });
    // The session this step would continue is gone: a new session, in this same try. Never for a flow's own `resume:`.
    if (lostSession && own !== step) {
      engine.log(`    · the session of ${step.id} is gone: starting a new session`);
      paid(r);
      const { resume: _resume, ...fresh } = own;
      own = fresh;
      lost = true;
      continue;
    }
    // The service was briefly unavailable (overloaded, "at capacity", a network blip): wait and try
    // the same step again a few times before treating it as a limit.
    const outageAsk = { error: r.error, output: r.output, used: blips - blipsBefore, waits };
    const outage = agentOutageRetry(outageAsk);
    if (outage) {
      const wait = outage.waitMs;
      blips++;
      engine.log(shellRetryLine(target.label, r.error, r.output, outage));
      // cancelled during the wait: the failed try is the step's own result, and recordStep adds its cost
      const waitStarted = Date.now();
      const waited = await pause(wait, engine.signal);
      if (!isQuotaError(r.error, r.output)) lostMs += Date.now() - waitStarted; // also when cancelled: the time was spent
      if (!waited) return { ...r, ...tries() };
      paid(r);
      engine.evidence?.stepRetried(identity, "outage");
      continue;
    }
    // Still busy after the retries: pause. No other model, which could sign in with other credentials.
    if (busy) {
      if (agentOutageSpent(outageAsk)) engine.log(agentOutageStopLine(target.label));
      return { ...r, ...tries(), limited: true, unreachable: true, error: `usage limit reached: ${r.output}` };
    }
    // The rule's model cannot do this step: one try on the rule's `else` model (#1583).
    const why = canSwitch() ? failedWhy({ error: r.error, output: r.output, noResult }) : undefined;
    if (why) {
      const stop = refusedCommandStop(step, engine, { ...r, ...tries() }, target.agent, () => storyOfRun(engine.summary.runDir));
      if (stop.refusedCommand) return stop;
      await switchToElse(r, why);
      continue;
    }
    // Signed out: pause like a usage limit (the run is tried again by itself) instead of failing.
    if (isAuthError(r.error, r.output)) {
      const ai = target.agent === "claude" && target.provider.kind === "anthropic";
      // A step that signed in with the owner's AI account: a refused key ends the run, there is no Mac sign-in to wait for (#1378)
      const byAccount = accountIdFor(engine.summary.aiAccounts, target) !== undefined;
      // An advisory review does not wait for a sign-in: it fails, and the flow follows its `on_failure`.
      if (step.skip_if_signed_out) {
        if (ai && !byAccount && userAccount(engine.summary.owner) === undefined) noteSignInError((m) => engine.log(`    ! ${m}`));
        const names = { claude: "Claude", codex: "Codex", copilot: "GitHub Copilot" };
        return { ...r, ...tries(), error: `the ${names[target.agent]} reviewer is signed out` };
      }
      if (byAccount) {
        engine.accessFailed = true;
        return { ...r, ...tries(), error: aiAccountRefused(target.agent) };
      }
      // Copilot signs in with the stored token only: the run waits until a person sets one
      if (target.agent === "copilot") {
        const what = r.error?.startsWith("GitHub Copilot is not signed in") ? r.error : COPILOT_REFUSED_TOKEN;
        return { ...r, ...tries(), limited: true, error: `signed out — ${what}. The run continues by itself after that.` };
      }
      // A boxed step has no login of the Mac to renew: the server's key is missing or wrong, and the run ends here.
      // A Claude token that expired or cannot be renewed is different: a new sign-in fixes it, so that run waits.
      // A Codex step in a run container is the same: its key is missing or wrong, "codex login" cannot fix it (#1511)
      if ((boxed || (engine.container && target.agent === "codex")) && !LOCAL_KINDS.includes(target.provider.kind) && !(ai && isSignInError(r.error, r.output))) {
        engine.accessFailed = true;
        return { ...r, ...tries(), error: noAgentKey(agentKeyNames(target)) };
      }
      if (ai) {
        // Only an admin's run says that the Foundry has no sign-in: a user's run waits alone (also without the sandbox).
        if (userAccount(engine.summary.owner) === undefined) noteSignInError((m) => engine.log(`    ! ${m}`));
        return { ...r, ...tries(), limited: true, error: SIGN_IN_REASON };
      }
      const error =
        target.agent === "codex"
          ? 'signed out — the Codex login has expired. Sign in again: run "codex login". The run continues by itself after that.'
          : `signed out — Claude Code could not sign in to the ${target.providerName} provider. Check its key, or run "claude" in a terminal and type /login. The run continues by itself after that.`;
      return { ...r, ...tries(), limited: true, error };
    }
    // Still unavailable after the retries: pause the run like a limit (it is tried again later).
    if (!isLimitError(r.error, r.output) && !isTransientError(r.error, r.output)) return refusedCommandStop(step, engine, { ...r, ...tries() }, target.agent, () => storyOfRun(engine.summary.runDir));
    const next = fallbacks.find((t) => !tried.has(t.label));
    // No model left to try: the loop pauses the run until the limit resets.
    if (!next && agentOutageSpent(outageAsk)) engine.log(agentOutageStopLine(target.label));
    if (!next) return { ...r, ...tries(), limited: true, ...(isTransientError(r.error, r.output) && !isQuotaError(r.error, r.output) ? { unreachable: true } : {}), error: `usage limit reached: ${r.output.trim().split("\n")[0] || r.error}` };
    engine.log(`    ↪ ${target.label} hit a limit — retrying on ${next.label}`);
    paid(r);
    models++;
    engine.evidence?.stepRetried(identity, "limit");
    fallbackFrom = target.label;
    target = next;
    persist();
  }
}

const NO_SHELL_NOTE = "This step is read-only: you have no shell of your own. Read and search files with Read, Glob and Grep, not with shell commands. Where the prompt asks for a git command, run that command alone, without pipes, redirects or further commands.";

/** The note for a session that is read-only and was granted no shell rule; undefined otherwise. */
export function readOnlyNote(step: ClaudeStep, defaults: Flow["defaults"], rules: string[] | undefined): string | undefined {
  return readOnlyStep(step, defaults) && !rules?.some((r) => /^Bash\b/.test(r)) ? NO_SHELL_NOTE : undefined;
}

/** The shell note of a Claude session: the read-only note, else the commands its rules allow (not when Claude's sandbox lets Bash through, or Bash is not one of its tools). */
export function sessionShellNote(step: ClaudeStep, defaults: Flow["defaults"], rules: string[] | undefined, o: { sandboxed: boolean; tools?: readonly string[]; refusedBefore?: readonly string[] }): string | undefined {
  const readOnly = readOnlyNote(step, defaults, rules);
  if (readOnly) return readOnly;
  const noShellList = o.sandboxed || (o.tools !== undefined && !o.tools.includes("Bash"));
  return noShellList ? undefined : shellNote(rules, o.refusedBefore);
}

/** Why the `security` wrapper of tools/agent-bin cannot guard the Keychain, or undefined when it can. Changes nothing. */
export function keychainGuardProblem(bin: string = join(TOOLS_DIR, "agent-bin")): string | undefined {
  const file = join(bin, "security");
  try {
    if (statSync(file).isFile()) {
      accessSync(file, constants.X_OK);
      return undefined;
    }
  } catch {
    // missing or not executable
  }
  return `the Keychain guard ${file} is missing or not executable: reinstall the Foundry or run npm run build`;
}

/**
 * The environment of the test gate of agent steps: tools/agent-bin first on the PATH and the machine's slots folder
 * (next to `runs/`, where the test steps of a flow take theirs). The gate sends test commands through tools/test-slot.
 * `quick` says whether the gate may run the quick tests instead of a full run (see quick-tests.ts).
 * FACTORY_GATE_CHECKS_FILE names the settings of `factory-check` (tools/gate-checks.mjs), which the `gate_checks` step of
 * issue-gitflow writes into the run folder; the command says so itself when the file is not there.
 */
export function testGateEnv(path: string | undefined, runDir: string, javaHome?: string, standInDir?: string, quick?: AgentQuickTests): Record<string, string> {
  const bin = join(TOOLS_DIR, "agent-bin");
  const rest = (path ?? "").split(delimiter).filter((p) => p && p !== bin);
  const env: Record<string, string> = { PATH: [bin, ...rest].join(delimiter), FACTORY_TEST_SLOTS_DIR: join(runDir, "..", "..", "test-slots"), FACTORY_GATE_CHECKS_FILE: join(runDir, "gate-checks.json"), ...quickTestEnv(quick) };
  // A wrapper started by its path (./gradlew, ./mvnw) ends in $JAVA_HOME/bin/java: JAVA_HOME becomes a stand-in JDK whose
  // java goes through the gate (the JDK the wrapper would find itself, when JAVA_HOME is not set). Without one: the PATH only.
  const home = javaHome || discoverJavaHome(path);
  const stand = home ? javaStandIn(home, standInDir ?? join(runDir, "..", "..", "agent-java")) : undefined;
  if (stand) {
    env.JAVA_HOME = stand.home;
    env.FACTORY_REAL_JAVA_HOME = stand.real;
  }
  return env;
}

/**
 * Extra environment for agent steps from the `agent_env` flow variable: `KEY=value` pairs, one per
 * line or separated by `;` (e.g. `JAVA_HOME=/path/to/jdk`), so agents can run the project's build.
 * Names with the FACTORY_ or SCF_ prefix and a few sensitive ones are ignored.
 */
export function agentEnv(spec: string | undefined, isolated = false): Record<string, string> {
  const env: Record<string, string> = {};
  for (const part of (spec ?? "").split(/[\n;]/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)(?<!\s)\s*$/.exec(part);
    if (m && !/^(PATH|HOME|FACTORY_.*|SCF_.*|ANTHROPIC_.*|OPENAI_.*|GH_TOKEN|GITHUB_TOKEN)$/.test(m[1]!) && !(isolated && ISOLATED_AGENT_ENV.test(m[1]!))) env[m[1]!] = m[2]!;
  }
  return env;
}

