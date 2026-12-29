import { agentsWithCopilot, agentStatuses, copilotStatus, providerStatuses, testSpec } from "../agents/health.js";
import { auditActions, prepareAuditLocked, type PreparedAudit } from "../auth/audit.js";
import { changeDetail, configChanges, type SettingChange } from "../auth/audit-changes.js";
import { StoreError } from "../auth/store.js";
import { basename } from "node:path";
import type { IncomingMessage } from "node:http";
import { CONFIG_BACKUP_FAILED, ConfigMovedError, isConfigBackupError, writeSettingsFile, type ConfigBackup } from "../settings/config-backups.js";
import { inContainer, partLevel } from "../platform/setup.js";
import { emptyRegistry, pluginsView, readFilePlugins } from "../plugins/load.js";
import { codePlatformProblems } from "../code-platforms/project.js";
import { pluginSettingsProblem, settingSections, uiView } from "../plugins/ui.js";
import { configIssues, configView, storedConfigProblem, withStoredConnectors, withStoredEnterprise, withStoredPlatformHosts, withStoredPlugins, withStoredServices, withStoredWebhook } from "./config-view.js";
import { hasIdentityProvider } from "../auth/identity.js";
import { hasAdmin } from "../auth/users.js";
import { KeyError } from "../credentials/keychain.js";
import { checkSonarConnection, checkSonarToken, clearSonarToken, hasSonarToken, setSonarToken, SonarTokenRemovalUnconfirmed, SonarTokenUnconfirmed, sonarTokenSetAt } from "../sonar.js";
import { CONFIG_NOT_DURABLE, CONFIG_PATH, ConfigSchema, writeConfigFile, sonarUrl, STALE_CONFIG, configVersion, editConfigText, parseConfigText, readConfigText, resetConfigText, storedKeysText, type Config, type StoredKeyOps } from "../config.js";
import { spentToday } from "../engine/state.js";
import { cleanRuns } from "../clean.js";
import { listEvalReports } from "../evals.js";
import { clickThrough } from "../notify.js";
import { DELETED_OWNER, ownerNames } from "../auth/run-owner.js";
import { effectiveLimits } from "../auth/limits.js";
import { computeStats, todayCostByOwner } from "../stats.js";
import { listAiAccounts } from "../auth/ai-accounts.js";
import { accountUsage, userUsage } from "./usage-view.js";
import { HttpError, readJson, send } from "./http.js";
import { hostAllowed, listenChangeProblem } from "./net.js";
import { configIdProblem, fileWatcherProblem } from "../repos/watchers.js";
import { changedWatcherProblems, problemsSummary, type WatcherProblem } from "../repos/watcher-settings.js";
import { watcherRows } from "./api-repos.js";
import { setWatcherEnabled } from "./watcher-pause.js";
import { reasonOf } from "./change-reason.js";
import { factoryHome } from "../home.js";
import { describeSettings, startupSettings } from "../settings/describe.js";
import { resolveClaudeBinAsync } from "../steps/claude.js";
import { parseNeeds, sharedSetupCheck } from "../setup-check.js";
import { resolveCodexBin } from "../steps/codex.js";
import { componentsView, listGoverned } from "../promotion/governed.js";
import { sharedInventory } from "../data/inventory.js";
import { importRoute } from "./data-import.js";
import { installRoute } from "./api-install.js";
import { selectionView, saveSelection } from "./data-selection.js";
import { exportHoldRoute } from "./data-export-hold.js";
import { placesOfWatcher } from "./access-check.js";
import { allowedAt } from "./access-scope.js";
import type { Route } from "./server.js";

/** The settings in this text of the file; undefined when it cannot be read (the running ones are used then). */
function fileSnapshot(text: string): Config | undefined {
  try {
    return parseConfigText(text);
  } catch {
    return undefined;
  }
}

/** Settings whose change must be in the audit log: without a log that can be written, config.yaml is not changed. */
const AUDIT_REQUIRED = new Set(["metrics_sharing.allowed", "identity.group_roles"]);
export const AUDIT_REQUIRED_FAILED = "the settings were not saved: the audit log cannot be written; see the server log";

/** How a save of config.yaml is backed up. */
export interface SaveBackup {
  action: ConfigBackup["action"];
  reason?: string;
  undoOf?: string;
  /** For an undo: keys put back or removed whose effective value stays. */
  storedKeys?: StoredKeyOps;
}

/** The answer for a settings write that failed because of its backup or because the file moved; undefined for any other error. */
export function settingsWriteError(diagLog: ((m: string) => void) | undefined, e: unknown): HttpError | undefined {
  if (e instanceof ConfigMovedError) return new HttpError(409, STALE_CONFIG);
  if (!isConfigBackupError(e)) return undefined;
  diagLog?.(`backup: ${basename(e.file)} ${e.kind}`);
  return new HttpError(500, CONFIG_BACKUP_FAILED);
}

interface ConfigWrite {
  text: string;
  nextText: string;
  before: Config;
  after: Config;
  changes: SettingChange[];
  backup: SaveBackup;
}

/**
 * Writes config.yaml with a backup of the change. For a change of a setting in AUDIT_REQUIRED, the audit lines are prepared under
 * the auth lock before the file is written (fail closed) and added after it. Returns the details of the other changes, for the
 * best-effort log, and the backup.
 */
function writeConfig(ctx: Parameters<Route>[0], by: string, w: ConfigWrite): { details: string[]; backup: ConfigBackup | undefined; warning?: string } {
  const prefix = w.backup.action === "undo" ? "undo: " : "";
  const required = w.changes.filter((c) => AUDIT_REQUIRED.has(c.path)).map((c) => changeDetail(c, prefix));
  const logs: PreparedAudit[] = [];
  let backup: ConfigBackup | undefined;
  let durable = true;
  try {
    backup = writeSettingsFile({
      meta: { by, reason: w.backup.reason }, action: w.backup.action, source: "settings", undoOf: w.backup.undoOf,
      before: w.before, after: w.after, currentText: w.text, nextText: w.nextText,
      write: () => {
        durable = writeConfigFile(CONFIG_PATH(), w.nextText);
      },
      beforeWrite: () => {
        for (const detail of required) logs.push(prepareAuditLocked(by, { action: "settings-change", result: "ok", target: "config.yaml", detail }));
      },
      afterWrite: () => {
        for (const log of logs) log.write();
      },
    });
  } catch (e) {
    const known = settingsWriteError(ctx.diagLog, e);
    if (known) throw known;
    if (!required.length) throw e;
    ctx.diagLog?.(e instanceof StoreError ? `audit: ${basename(e.file)} ${e.kind} (settings-change)` : "audit: audit.jsonl not-valid (settings-change)");
    throw new HttpError(500, AUDIT_REQUIRED_FAILED);
  } finally {
    for (const log of logs) log.close();
  }
  if (!durable) ctx.diagLog?.("settings: config.yaml replaced, folder flush failed");
  return { details: w.changes.filter((c) => !AUDIT_REQUIRED.has(c.path)).map((c) => changeDetail(c, prefix)), backup, ...(durable ? {} : { warning: CONFIG_NOT_DURABLE }) };
}

/** A watcher setting (the monitor) that PUT /api/config refuses: the watcher's id and all problems. */
class WatcherSettingsIssue extends Error {
  constructor(readonly id: string, readonly problems: WatcherProblem[]) {
    super(problemsSummary(problems));
  }
}

/** A plugin setting that PUT /api/config refuses: the dotted key path and the reason. */
class PluginSettingsIssue extends Error {
  constructor(readonly path: string, message: string) {
    super(message);
  }
}

/** Logs a SonarQube token failure in fixed words (never the error text, which could hold a value) and returns the answer. */
function sonarFailure(ctx: Parameters<Route>[0], e: unknown, message: string, extra?: Record<string, unknown>): HttpError {
  try {
    ctx.diagLog?.(e instanceof SonarTokenUnconfirmed ? "sonar: keychain write not confirmed" : e instanceof SonarTokenRemovalUnconfirmed ? "sonar: keychain removal not confirmed" : e instanceof KeyError ? `sonar: keychain ${e.code}` : e instanceof StoreError ? `sonar: ${basename(e.file)} ${e.kind}` : "sonar: unexpected error");
  } catch {
    // the log must not hide the answer
  }
  return new HttpError(500, message, undefined, extra);
}

/**
 * Saves a whole settings body as PUT /api/config does, with every check, on the text `text` of config.yaml. No await: the
 * caller reads the text and calls this in one go.
 */
export function saveConfigBody(ctx: Parameters<Route>[0], req: IncomingMessage, by: string, text: string, body: unknown, backup: SaveBackup): { text: string; config: Config; backup: ConfigBackup | undefined; warning?: string } {
  let saved;
  let out: { text: string } | undefined;
  let before: Config;
  try {
    before = parseConfigText(text);
  } catch (e) {
    throw new HttpError(400, `invalid config: ${storedConfigProblem(e)}`);
  }
  if (typeof body === "object" && body !== null && Object.hasOwn(body, "plugins")) {
    throw new HttpError(400, "plugins are set in config.yaml only: edit the file, then restart the server");
  }
  if (typeof body === "object" && body !== null && Object.hasOwn(body, "services")) {
    throw new HttpError(400, "services are set in config.yaml only: edit the file, then restart the server");
  }
  if (typeof body === "object" && body !== null && Object.hasOwn(body, "connectors")) {
    throw new HttpError(400, "connectors are set in config.yaml only: edit the file");
  }
  if (typeof body === "object" && body !== null && Object.hasOwn(body, "github_enterprise")) {
    throw new HttpError(400, "github_enterprise is set in config.yaml only: edit the file");
  }
  if (typeof body === "object" && body !== null && Object.hasOwn(body, "code_platform_hosts")) {
    throw new HttpError(400, "code_platform_hosts is set in config.yaml only: edit the file");
  }
  const merged = withStoredPlatformHosts(withStoredEnterprise(withStoredConnectors(withStoredServices(withStoredPlugins(withStoredWebhook(body, before.notify.slack_webhook), before.plugins), before.services), before.connectors), before.github_enterprise), before.code_platform_hosts);
  try {
    // Do not let a change shut out the browser that sends it (or the proxy it comes through).
    // The monitor goes through the one watcher validator first: plain messages, and only what changed is checked.
    const watcherBad = changedWatcherProblems(typeof merged === "object" && merged !== null ? (merged as { watchers?: unknown }).watchers : undefined, before.watchers);
    if (watcherBad) throw new WatcherSettingsIssue(watcherBad.id, watcherBad.problems);
    const parsed = ConfigSchema.parse(merged);
    const next = parsed.server;
    if (!hostAllowed(req.headers.host, next.allowed_hosts, ctx.opts.port)) {
      throw new Error(`allowed_hosts must keep "${req.headers.host}", the name you are using now`);
    }
    const problem = listenChangeProblem(next.listen, req.socket.localAddress, () => hasIdentityProvider() || hasAdmin(), inContainer());
    if (problem) throw new Error(problem);
    const inFile = before.watchers;
    // ids are unique on the whole install: only new duplicates and new collisions with the store are refused
    const stored = [...ctx.config().watchers.filter((w) => w.repoId !== undefined), ...ctx.blockedWatchers()];
    const bad = fileWatcherProblem(parsed.watchers, inFile) ?? configIdProblem(parsed.watchers, inFile, stored);
    if (bad) throw new Error(bad);
    // A body without plugin_settings keeps what is stored (the schema default {} would remove it). Obsolete keys of loaded plugins are dropped, never an error.
    // An undo writes back what the backup holds and keeps every other stored setting as it is: plugin settings are not cleaned.
    let toWrite = merged;
    if (backup.action !== "undo" && typeof merged === "object" && merged !== null) {
      if (Object.hasOwn(merged, "plugin_settings")) {
        const checked = pluginSettingsProblem(parsed.plugin_settings, before.plugin_settings, ctx.plugins?.ui ?? []);
        if (checked.problem) throw new PluginSettingsIssue(checked.problem.path, checked.problem.message);
        toWrite = { ...merged, plugin_settings: checked.cleaned };
      } else {
        toWrite = { ...merged, plugin_settings: before.plugin_settings };
      }
    }
    const edited = editConfigText(text, toWrite);
    out = backup.storedKeys ? { text: storedKeysText(edited.text, backup.storedKeys) } : edited;
    saved = edited.config;
  } catch (e) {
    if (e instanceof WatcherSettingsIssue) {
      throw new HttpError(400, `invalid config: watcher "${e.id}": ${problemsSummary(e.problems)}`, undefined, { issues: e.problems });
    }
    if (e instanceof PluginSettingsIssue) {
      throw new HttpError(400, `invalid config: ${e.path}: ${e.message}`, undefined, { issues: [{ path: e.path, message: e.message }] });
    }
    const issues = configIssues(e);
    throw new HttpError(400, `invalid config: ${(e as Error).message}`, undefined, issues ? { issues } : undefined);
  }
  const changes = configChanges(before, saved);
  // still no await since the version check: two saves cannot interleave
  const written = out.text !== text
    ? writeConfig(ctx, by, { text, nextText: out.text, before, after: saved, changes, backup })
    : { details: changes.map((c) => changeDetail(c)), backup: undefined, warning: undefined };
  // an undo of a stored default changes no effective value, so the change of the file itself is logged
  const stored = backup.storedKeys && !changes.length && out.text !== text
    ? [...backup.storedKeys.put.map((p) => `undo: ${p.path.join(".")}: put back into config.yaml`), ...backup.storedKeys.drop.map((p) => `undo: ${p.join(".")}: removed from config.yaml`)]
    : [];
  auditActions(ctx.diagLog, by, "settings-change", "config.yaml", [...written.details, ...stored]);
  ctx.reloadConfig();
  ctx.watchers.sync();
  return { text: out.text, config: saved, backup: written.backup, warning: written.warning };
}

export const adminRoutes: Route = async (ctx, req, res, seg, method, user) => {
  const { opts, scheduler, watchers } = ctx;

  if (seg[0] === "info" && method === "GET") {
    const config = ctx.config();
    return send(res, 200, {
      repo: opts.repo,
      runsDir: opts.runsDir,
      configPath: CONFIG_PATH(),
      spentToday: spentToday(opts.runsDir),
      dailyBudget: config.cost_limits ? config.daily_budget_usd : undefined,
      costLimits: config.cost_limits,
      redesign: config.ui.redesign,
      listening: ctx.listen,
      clickThrough: partLevel(process.platform, "notifications") === "full" ? clickThrough() : undefined,
    }), true;
  }

  if (seg[0] === "plugins" && seg[1] === "ui" && seg.length === 2 && method === "GET") {
    return send(res, 200, uiView(ctx.plugins?.ui ?? [], user.role)), true;
  }

  if (seg[0] === "settings" && !seg[1] && method === "GET") {
    const plugins = settingSections(ctx.plugins?.ui ?? [], ctx.fileConfig().plugin_settings);
    return send(res, 200, {
      settings: describeSettings(),
      ...(plugins.length ? { plugins } : {}),
      startup: startupSettings({
        home: process.env.FACTORY_HOME ?? factoryHome(),
        port: opts.port,
        repo: opts.repo,
        claudeBin: opts.claudeBin ?? (await resolveClaudeBinAsync()),
        codexBin: resolveCodexBin(),
        ghBin: process.env.FACTORY_GH_BIN ?? "gh",
      }),
    }), true;
  }

  if (seg[0] === "settings" && seg[1] === "reset" && seg.length === 2 && method === "POST") {
    const body = await readJson(req);
    const key = typeof body.key === "string" ? body.key : "";
    if (!describeSettings().some((d) => d.key === key)) throw new HttpError(400, '"key" must name a setting');
    const reason = reasonOf(req);
    // From here to the write there is no await, so two saves cannot interleave.
    const text = readConfigText();
    const sent = req.headers["x-config-version"];
    if (typeof sent === "string" && sent !== configVersion(text)) throw new HttpError(409, STALE_CONFIG);
    let before: Config;
    try {
      before = parseConfigText(text);
    } catch (e) {
      throw new HttpError(400, `invalid config: ${storedConfigProblem(e)}`);
    }
    let out: { text: string; config: Config };
    try {
      out = resetConfigText(text, key);
    } catch (e) {
      throw new HttpError(400, `invalid config: ${(e as Error).message}`);
    }
    const removed = out.text !== text;
    let warning: string | undefined;
    if (removed) {
      const changes = configChanges(before, out.config);
      const { details, ...written } = writeConfig(ctx, user.id, { text, nextText: out.text, before, after: out.config, changes, backup: { action: "reset", reason } });
      // An effective value that stays the same (a stored default) is not a change, so the removal itself is logged.
      auditActions(ctx.diagLog, user.id, "settings-change", "config.yaml", changes.length ? details : [`${key}: removed from config.yaml`]);
      warning = written.warning;
      ctx.reloadConfig();
      watchers.sync();
    }
    res.setHeader("x-config-version", configVersion(out.text));
    return send(res, 200, { key, removed, ...(warning ? { warning } : {}) }), true;
  }

  if (seg[0] === "plugins" && !seg[1] && method === "GET") {
    const view = pluginsView(ctx.plugins ?? emptyRegistry(), readFilePlugins());
    return send(res, 200, { ...view, problems: [...view.problems, ...codePlatformProblems(ctx.config())] }), true;
  }

  if (seg[0] === "config") {
    if (method === "GET") {
      const text = readConfigText();
      res.setHeader("x-config-version", configVersion(text));
      return send(res, 200, configView(fileSnapshot(text) ?? ctx.fileConfig())), true;
    }
    if (method === "PUT") {
      const body = await readJson(req);
      const reason = reasonOf(req);
      // From here to the write there is no await, so two saves cannot interleave.
      const text = readConfigText();
      const sent = req.headers["x-config-version"];
      if (typeof sent === "string" && sent !== configVersion(text)) throw new HttpError(409, STALE_CONFIG);
      const out = saveConfigBody(ctx, req, user.id, text, body, { action: "change", reason });
      res.setHeader("x-config-version", configVersion(out.text));
      return send(res, 200, { ...configView(out.config), ...(out.warning ? { save_warning: out.warning } : {}) }), true;
    }
  }

  if (seg[0] === "watchers") {
    if (!seg[1] && method === "GET") {
      const text = readConfigText();
      res.setHeader("x-config-version", configVersion(text));
      const file = fileSnapshot(text)?.watchers.find((w) => w.source === "monitor");
      const rows = watcherRows(ctx).filter((w) => allowedAt(user, "see-work", () => placesOfWatcher(w))).map((w) => (file && w.source === "monitor" && w.id === file.id ? { ...w, file: { id: file.id, every: file.every, enabled: file.enabled } } : w));
      return send(res, 200, rows), true;
    }
    if (seg[1] && seg[2] === "tick" && method === "POST") return send(res, 200, await watchers.runNow(seg[1])), true;
    if (seg[1] && seg.length === 3 && (seg[2] === "pause" || seg[2] === "resume") && method === "POST") return send(res, 200, setWatcherEnabled(ctx, seg[1], seg[2] === "resume", user.id, reasonOf(req))), true;
  }

  if (seg[0] === "clean" && method === "POST") {
    const body = await readJson(req);
    const days = Number(body.olderThanDays ?? 7);
    if (!(days >= 0)) throw new HttpError(400, "olderThanDays must be >= 0");
    const evidenceDays = body.evidenceOlderThanDays;
    if (evidenceDays !== undefined && !(typeof evidenceDays === "number" && evidenceDays >= 0)) throw new HttpError(400, "evidenceOlderThanDays must be a number >= 0");
    return send(res, 200, cleanRuns({
      runsDir: opts.runsDir,
      olderThanDays: days,
      evidenceOlderThanDays: evidenceDays,
      purge: body.purge === true,
      includePaused: body.includePaused === true,
      dryRun: body.dryRun !== false,
      isActive: (id) => scheduler.isActive(id) || scheduler.isQueued(id),
    })), true;
  }

  if (seg[0] === "providers" && method === "GET") {
    const [agents, providers, copilot] = await Promise.all([agentStatuses(), providerStatuses(ctx.config()), copilotStatus()]);
    return send(res, 200, { agents: agentsWithCopilot(agents, copilot), providers }), true;
  }

  if (seg[0] === "setup-check" && seg.length === 1 && method === "GET") {
    let needs;
    try {
      needs = parseNeeds(new URL(req.url ?? "/", "http://x").searchParams.getAll("need"));
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    return send(res, 200, await sharedSetupCheck({ claudeBin: opts.claudeBin, needs })), true;
  }

  if (seg[0] === "providers" && seg[1] === "test" && method === "POST") {
    const body = await readJson(req);
    if (typeof body.spec !== "string" || !body.spec.trim() || body.spec.length > 200) throw new HttpError(400, "spec required");
    try {
      return send(res, 200, await testSpec(body.spec, ctx.config(), { claudeBin: opts.claudeBin })), true;
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
  }

  if (seg[0] === "evals" && method === "GET") return send(res, 200, listEvalReports()), true;

  if (seg[0] === "stats" && method === "GET") {
    const now = new Date(); // one clock for every "today" number
    await scheduler.whenIndexReady();
    const runs = scheduler.slimRuns(2000);
    const stats = computeStats(runs, 30, now);
    const active = new Map<string, number>();
    for (const a of scheduler.queue().active) {
      const o = scheduler.ownerOf(a.runId) ?? "";
      active.set(o, (active.get(o) ?? 0) + 1);
    }
    const byUser = userUsage(stats.byUser, {
      names: ownerNames(),
      active,
      runsToday: scheduler.startedTodayByOwner(now),
      costToday: todayCostByOwner(runs, now),
      limitsOf: (id) => effectiveLimits(id, ctx.diagLog),
      deletedName: DELETED_OWNER,
    });
    let names: Map<string, string> | undefined;
    try {
      names = new Map(listAiAccounts().map((a) => [a.id, a.name]));
    } catch {
      ctx.diagLog?.("stats: ai-accounts.json could not be read");
    }
    return send(res, 200, { ...stats, byUser, byAccount: accountUsage(stats.byAccount, names) }), true;
  }
  if (seg[0] === "admin" && seg[1] === "components" && seg.length === 2 && method === "GET") return send(res, 200, componentsView(listGoverned())), true;
  if (seg[0] === "admin" && seg[1] === "data" && seg[2] === "inventory" && seg.length === 3 && method === "GET") {
    return send(res, 200, await sharedInventory(process.env.FACTORY_HOME ?? factoryHome())), true;
  }
  if (seg[0] === "admin" && seg[1] === "data" && seg[2] === "selection" && seg.length === 3 && (method === "GET" || method === "PUT")) {
    const home = process.env.FACTORY_HOME ?? factoryHome();
    if (method === "GET") return send(res, 200, await selectionView(home, opts.runsDir)), true;
    return send(res, 200, saveSelection(home, (await readJson(req)).selection)), true;
  }
  if (seg[0] === "admin" && seg[1] === "sonar" && seg.length === 2 && method === "GET") {
    const cfg = ctx.config();
    let tokenSet: boolean;
    try {
      tokenSet = hasSonarToken();
    } catch (e) {
      throw sonarFailure(ctx, e, "the Keychain could not be read; see the server log");
    }
    const at = tokenSet ? sonarTokenSetAt() : undefined;
    return send(res, 200, {
      url: sonarUrl(cfg) ?? null,
      scanner: cfg.sonar.scanner,
      scannerImage: cfg.sonar.scanner_image,
      tokenSet,
      ...(at ? { tokenSetAt: at } : {}),
    }), true;
  }
  if (seg[0] === "admin" && seg[1] === "sonar" && seg[2] === "token" && seg.length === 3 && (method === "PUT" || method === "DELETE")) {
    if (method === "PUT") {
      const body = await readJson(req);
      try {
        checkSonarToken(body.token);
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
      try {
        setSonarToken(body.token, user.id, ctx.diagLog);
      } catch (e) {
        if (e instanceof SonarTokenUnconfirmed) {
          throw sonarFailure(ctx, e, "the Keychain may have stored the token but could not confirm it; refresh the status before you try again; see the server log", { stored: "unknown" });
        }
        throw sonarFailure(ctx, e, "the token was not stored; see the server log");
      }
      const at = sonarTokenSetAt();
      return send(res, 200, { tokenSet: true, ...(at ? { tokenSetAt: at } : {}) }), true;
    }
    try {
      return send(res, 200, { removed: clearSonarToken(user.id, ctx.diagLog) }), true;
    } catch (e) {
      if (e instanceof SonarTokenRemovalUnconfirmed) {
        throw sonarFailure(ctx, e, "the Keychain may have removed the token but could not confirm it; refresh the status before you try again; see the server log", { removed: "unknown" });
      }
      throw sonarFailure(ctx, e, "the token was not removed; see the server log");
    }
  }
  if (seg[0] === "admin" && seg[1] === "sonar" && seg[2] === "check" && seg.length === 3 && method === "POST") {
    const url = sonarUrl(ctx.config());
    if (!url) throw new HttpError(400, "set the SonarQube server address in Settings first");
    return send(res, 200, await checkSonarConnection(url, ctx.diagLog)), true;
  }
  if (seg[0] === "admin" && seg[1] === "install" && seg.length <= 3) {
    return installRoute(ctx, req, res, process.env.FACTORY_HOME ?? factoryHome(), seg[2], method, user);
  }
  if (seg[0] === "admin" && seg[1] === "data" && (seg[2] === "import" || seg[2] === "import-confirm") && seg.length === 3) {
    return importRoute(ctx, req, res, process.env.FACTORY_HOME ?? factoryHome(), seg[2], method, user);
  }
  if (seg[0] === "admin" && seg[1] === "data" && (seg[2] === "export-hold" || seg[2] === "export-release") && seg.length === 3) {
    return exportHoldRoute(ctx, req, res, seg, method, user);
  }
  return false;
};
