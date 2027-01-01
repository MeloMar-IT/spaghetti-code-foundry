import { backupStatus, type BackupStatus } from "../data/backup-state.js";
import type { RunSummary } from "../engine/state.js";
import { AGENTS } from "../flow/schema.js";
import { briefFailure, FAILURE_SHOWN_MS, LIMIT_SHOWN_MS, nextStep, type NextStep } from "../next-step.js";
import type { UpdateView } from "../self-update.js";
import type { UpdateStatus } from "../self-update-status.js";
import { supersededRuns } from "../stats.js";
import { monitorAlarm } from "../monitor/builtin.js";
import { isImportPaused } from "../data/import-pause.js";
import { isOtherInstallPaused, otherInstall, retiredState, retiredText } from "../data/install.js";
import { readFindings } from "../monitor/findings.js";
import { loadGuard } from "../monitor/guard.js";
import { activeMutes, muteFor } from "../monitor/mutes.js";
import { findingState } from "../monitor/state.js";
import { runOrigin } from "../your-turn.js";
import { cachedSkillRegistry } from "../skills/registry.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { foundryDir } from "../self-update-state.js";
import { factoryHome } from "../home.js";
import { changesToday } from "../ops/governor.js";
import { pluginProblems, readFilePlugins, type PluginProblem } from "../plugins/load.js";
import { codePlatformProblems } from "../code-platforms/project.js";
import { pluginConnectorProblems } from "../connectors/plugin-contract.js";
import { pluginHostLookup } from "../plugins/needs.js";
import type { ServiceView } from "../services/supervisor.js";
import type { SupervisorView } from "../supervise.js";
import { auditIdsProblem } from "../auth/audit-ids.js";
import { send } from "./http.js";
import { nextFor, runSince, watcherProblem } from "./next.js";
import { asideCheck, withNotNow } from "./your-turn.js";
import { lateChores } from "./late-chores.js";
import type { ApiContext, Route } from "./server.js";

/** What GET /api/health answers: the problems of the Foundry itself, in one sentence each. */
export interface Health {
  ok: boolean;
  /** "All good", "1 problem" or "N problems". */
  summary: string;
  problems: NextStep[];
  /** Per repository of an enabled watcher: the oldest last successful check (none when one watcher never had one). */
  repos: { repo: string; lastOk?: string }[];
  /** The commit and date of the running version (a checkout only). */
  version?: UpdateView["version"];
  /** The active supervisor, next to the server's version. Absent when the server is not supervised. Not a problem: it does not change `ok`. */
  supervisor?: SupervisorView;
  /** The findings of the monitor: how many are open and how many are stored. Absent when none is stored. A count only, never a name. */
  monitorFindings?: { open: number; total: number; /** The findings file cannot be read. */ unreadable?: true };
  /** The scheduled backups and their restore drill (#1045); absent while no backup folder is set. */
  backup?: BackupStatus;
  /** "An update is waiting" or why self-update does nothing. Not a problem: it does not change `ok`. */
  update?: UpdateView["update"];
  /** What self-update knows and does, in fields (#1009). The `runs` of a tested update are the active runs it waits for. */
  selfUpdate?: UpdateStatus;
  /** Problems with the skill folders: labels and package folder names, never paths. At most 20 are listed. Absent when there are none. */
  skillProblems?: { source: string; root: string; package?: string; reason: string }[];
  /** How many skill problems are not listed (`scf skills` lists all). */
  skillProblemsMore?: number;
  /** How often the load governor changed the limits today (local time). A count only. Not a problem: it does not change `ok`. Absent when 0. */
  governor?: { changesToday: number };
  /** Problems with plugins: labels and reasons, never paths or options. At most 20 are listed. Absent when there are none. */
  pluginProblems?: PluginProblem[];
  /** `audit-ids.json` cannot be read: audit lines get no id until it is fixed (#2168). Counts as a problem. Absent while it can be used. */
  auditIdsProblem?: { reason: string; since: string };
  /** The managed services (#867): state, restarts and last exit. Absent when none is configured. */
  services?: ServiceView[];
  /** Set while the run index is built after a start: the checks that read runs are left out until it is done. Not a problem: it does not change `ok`. */
  runIndexBuilding?: string;
  /** The `version` of the Foundry's package.json (#876), on a checkout and on an install. Absent when it cannot be read. */
  package?: string;
}

const PACKAGE_VERSION = /^\d+\.\d+\.\d+(?!\d)[0-9A-Za-z.+-]*$/;
let packageCache: { value: string | undefined } | undefined;

/** The version in the Foundry's own package.json, read once. Undefined when the file cannot be read or the version has an odd shape. */
export function packageVersion(): string | undefined {
  if (packageCache) return packageCache.value;
  let value: string | undefined;
  try {
    const v = (JSON.parse(readFileSync(join(foundryDir(), "package.json"), "utf8")) as { version?: unknown }).version;
    value = typeof v === "string" && v.length <= 64 && PACKAGE_VERSION.test(v) ? v : undefined;
  } catch {
    value = undefined;
  }
  packageCache = { value };
  return value;
}

/** The notice while the run index is built. */
export const RUN_INDEX_BUILDING = "the run index is still being built";

const RUNS = { label: "Runs page", url: "#/runs" };
const MAX_FAILURES = 5;
const MAX_SKILL_PROBLEMS = 20;
const MAX_PLUGIN_PROBLEMS = 20;
/** "11:52", "3:50pm (Europe/Amsterdam)", "the next check": the only shapes of `until` a limit may carry. */
const RESET_TIME = /^(?:the next check|\d{1,2}(?::\d{2})?\s?(?:am|pm)?(?: \([A-Za-z_]+(?:\/[A-Za-z_+-]+)*\))?)$/i;
const ended = (r: RunSummary) => Date.parse(r.finishedAt ?? r.startedAt);

/** Only text the response may carry: a repository name (a local run has a path) and an https or in-page link. */
function safe(n: NextStep): NextStep {
  return {
    ...n,
    title: "", // issue titles come from GitHub; the issue number links to it
    repo: /^[\w.-]+\/[\w.-]+$/.test(n.repo) ? n.repo : "",
    where: /^(https:\/\/|#\/)/.test(n.where?.url ?? "") ? n.where : RUNS,
  };
}

/** How many findings of the monitor are open (not gone, not muted) and how many are stored; undefined when none is stored. Counts only. */
function findingsCount(target: string | undefined): Health["monitorFindings"] {
  const { findings, broken } = readFindings();
  if (broken) return { open: 0, total: 0, unreadable: true };
  if (!findings.length) return undefined;
  const mutes = activeMutes(loadGuard(), new Date());
  const open = findings.filter((f) => {
    const s = findingState(f, { target, muted: !!muteFor(mutes, f) });
    return s !== "gone" && s !== "muted";
  }).length;
  return { open, total: findings.length };
}

/** The problems of the Foundry itself and the last successful check of every repository. Reads the context when called. */
export function health(ctx: ApiContext, now = new Date()): Health {
  const cfg = ctx.config();
  const q = ctx.scheduler.queue();
  const tracked = ctx.watchers.tracked();
  // While the run index is built, nothing here reads a run: the checks that need runs wait for the next call.
  const building = !ctx.scheduler.runIndexReady();
  const runs = building ? [] : ctx.scheduler.slimRuns(200);
  const replaced = supersededRuns(runs);
  const t = now.getTime();
  const problems: NextStep[] = [];

  if (ctx.restart) {
    problems.push(nextStep("restart", {}, { restartWhy: ctx.restart.why, runsLeft: ctx.scheduler.draining ? q.active.length : q.active.length + q.pending.length }));
  }

  const limits = new Map<string, RunSummary>();
  for (const r of runs) {
    if (r.status !== "stopped" || !/usage limit reached/.test(r.reason ?? "") || replaced.has(r.runId) || t - ended(r) > LIMIT_SHOWN_MS) continue;
    const agent = AGENTS.find((a) => a === r.history.at(-1)?.agent?.split(":")[0]) ?? "AI";
    const have = limits.get(agent);
    if (!have || ended(r) > ended(have)) limits.set(agent, r);
  }
  for (const [limitAgent, r] of limits) {
    const data = { limitAgent, finishedAt: r.finishedAt ?? r.startedAt, now, ...(r.history.at(-1)?.unreachable ? { unreachable: true } : {}) };
    const rec = nextStep("usage_limit", {}, { ...data, reason: r.reason });
    // The reset time is quoted from the agent's message: keep it only when it looks like a time.
    problems.push(RESET_TIME.test(rec.until ?? "") ? rec : nextStep("usage_limit", {}, data));
  }

  const budgetUsed = !!cfg.cost_limits && cfg.daily_budget_usd !== undefined && !building && ctx.scheduler.spentToday(now) >= cfg.daily_budget_usd;
  if (budgetUsed) problems.push(nextStep("daily_budget"));

  const seen = new Set<string>();
  for (const w of tracked) {
    const p = watcherProblem(w.watcher, w.status, t);
    if (!p || (p.kind === "watcher_stale" && ctx.restart)) continue;
    const key = `${p.kind}|${p.repo}|${p.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    problems.push(p);
  }

  // The monitor is not in `tracked` (it has no repository): a check that fails is a problem of its own.
  for (const w of ctx.watchers.statuses()) {
    if (w.source !== "monitor" || !w.enabled || !w.status?.lastError) continue;
    const p = watcherProblem(w, w.status, t);
    if (p) problems.push(p);
  }

  const home = process.env.FACTORY_HOME ?? factoryHome();
  const retired = retiredState(home);
  if (retired) problems.unshift(nextStep("install_retired", {}, { retiredAs: retiredText(retired), keptUntil: retired.keepUntil.slice(0, 10) || undefined }));
  else if (isOtherInstallPaused(home)) problems.unshift(nextStep("other_install", { repo: otherInstall(home)?.repo || undefined }));

  const alarm = monitorAlarm({ config: cfg, watchersOn: ctx.opts?.watchers !== false && !isImportPaused(home) && !retired && !isOtherInstallPaused(home), lastCheck: () => ctx.watchers.monitorLastCheck?.(), startedAt: ctx.watchers.startedAt, now });
  if (alarm?.long) problems.push(nextStep("monitor_silent", { title: "Monitor" }, { lastCheck: alarm.lastCheck, now, ...(alarm.off ? { monitorOff: alarm.off } : {}) }));

  // The status of a watcher: `tracked()` still has it after stopAll(), `statuses()` does not.
  // A retired install, or one that saw another, runs no schedule on purpose: nothing is late there.
  if (!retired && !isOtherInstallPaused(home)) problems.push(...lateChores({
    watchers: ctx.watchers.statuses().map((w) => ({ ...w, status: tracked.find((x) => x.watcher.id === w.id)?.status ?? w.status })),
    pending: q.pending, active: q.active, briefs: () => (building ? [] : ctx.scheduler.briefs()),
    concurrency: cfg.concurrency, waitsToRestart: !!ctx.restart || !!ctx.scheduler.draining, dailyBudgetUsed: budgetUsed,
    ownerBudgetUsed: (owner) => !building && ctx.scheduler.ownerBudgetUsed(owner, now), now,
  }));

  const busy = new Set([...q.active.map((a) => a.runId), ...q.pending.map((p) => p.runId)]);
  const closed = new Set<string>();
  for (const w of building ? [] : tracked) {
    for (const h of w.status.holds ?? []) {
      const id = h.next.runId;
      if (h.next.kind !== "closed_elsewhere" || !id || closed.has(id)) continue;
      const status = ctx.scheduler.statusOf(id);
      if (!busy.has(id) && status !== "running" && status !== "waiting") continue;
      closed.add(id);
      problems.push(h.next);
    }
  }

  const next = nextFor(ctx, runs);
  // A failed run that was put aside is left out until it has something new, as on the owner's list. Read only when needed.
  let check: ReturnType<typeof asideCheck> | undefined;
  const aside = () => (check ??= asideCheck());
  problems.push(...runs
    .filter((r) => r.status === "failed" && runOrigin(r.source) !== "refinement" && !replaced.has(r.runId) && t - ended(r) <= FAILURE_SHOWN_MS)
    .map((r) => ({ r, n: next(r) }))
    .filter(({ r, n }) => n.kind === "failed" && n.cause === "factory" && !withNotNow(n, runSince(r), aside()).notNow)
    .slice(0, MAX_FAILURES)
    .map(({ n }) => briefFailure(n)));

  const lastOk = new Map<string, string | undefined>();
  for (const w of ctx.watchers.statuses()) {
    if (!w.enabled) continue;
    if (w.source === "monitor") continue;
    const ok = tracked.find((x) => x.watcher.id === w.id)?.status.lastOk ?? w.status?.lastOk;
    if (!lastOk.has(w.github_repo)) lastOk.set(w.github_repo, ok);
    else {
      const have = lastOk.get(w.github_repo);
      lastOk.set(w.github_repo, have && ok ? (ok < have ? ok : have) : undefined);
    }
  }
  const repos = [...lastOk].map(([repo, ok]) => (ok ? { repo, lastOk: ok } : { repo }));

  const reg = cachedSkillRegistry(cfg.skills, t, undefined, { repo: ctx.opts.repo });
  // Integrity and lock problems first, then root problems, then package errors (the sort is stable), so the cap never hides a tampered package or a named root behind package errors.
  const level = (k: string) => (k === "integrity" || k === "lock" ? 0 : k === "invalid-package" || k === "duplicate" ? 2 : 1);
  const skillAll = [...reg.problems].sort((a, b) => level(a.kind) - level(b.kind)).map((p) => ({ source: p.source, root: p.label, ...(p.package ? { package: p.package } : {}), reason: p.reason.slice(0, 400) }));
  const skillProblems = skillAll.slice(0, MAX_SKILL_PROBLEMS);

  const list = problems.map(safe);
  const pluginAll = [...(ctx.plugins ? pluginProblems(ctx.plugins, readFilePlugins()) : []), ...codePlatformProblems(cfg), ...pluginConnectorProblems(cfg.connectors, (l) => pluginHostLookup(l).kind)];
  const services = ctx.services?.view() ?? [];
  const serviceProblems = services.filter((x) => x.state === "refused" || x.state === "waiting" || x.problem !== undefined).length;
  const idsProblem = auditIdsProblem();
  const auditIdsText = idsProblem
    ? { reason: `audit-ids.json cannot be used (${idsProblem.kind}): new audit lines get no id until it is fixed; "scf audit ids status" shows the error`, since: idsProblem.since }
    : undefined;
  const count = list.length + skillAll.length + pluginAll.length + serviceProblems + (auditIdsText ? 1 : 0);
  const self = ctx.selfUpdate?.view();
  const status = self?.status;
  const selfUpdate = status?.stage?.kind === "tested" ? { ...status, stage: { ...status.stage, runs: q.active.map((a) => a.runId) } } : status;
  const monitorFindings = findingsCount(cfg.monitor.report_to);
  const backup = backupStatus(process.env.FACTORY_HOME ?? factoryHome(), cfg.backup);
  const governorChanges = changesToday(join(process.env.FACTORY_HOME ?? factoryHome(), "governor"), now);
  const pkg = packageVersion();
  return {
    ok: count === 0,
    summary: retired ? `This Foundry is ${retiredText(retired)}` : count === 0 ? "All good" : count === 1 ? "1 problem" : `${count} problems`,
    problems: list,
    ...(building ? { runIndexBuilding: RUN_INDEX_BUILDING } : {}),
    repos,
    ...(skillProblems.length ? { skillProblems } : {}),
    ...(skillAll.length > skillProblems.length ? { skillProblemsMore: skillAll.length - skillProblems.length } : {}),
    ...(pluginAll.length ? { pluginProblems: pluginAll.slice(0, MAX_PLUGIN_PROBLEMS) } : {}),
    ...(auditIdsText ? { auditIdsProblem: auditIdsText } : {}),
    ...(services.length ? { services } : {}),
    ...(monitorFindings ? { monitorFindings } : {}),
    ...(backup ? { backup } : {}),
    ...(governorChanges > 0 ? { governor: { changesToday: governorChanges } } : {}),
    ...(self?.version ? { version: self.version } : {}),
    ...(ctx.supervisor ? { supervisor: ctx.supervisor } : {}),
    ...(self?.update ? { update: self.update } : {}),
    ...(selfUpdate ? { selfUpdate } : {}),
    ...(pkg !== undefined ? { package: pkg } : {}),
  };
}

export const healthRoutes: Route = async (ctx, _req, res, seg, method) => {
  if (seg[0] !== "health" || seg[1] || method !== "GET") return false;
  return send(res, 200, health(ctx)), true;
};
