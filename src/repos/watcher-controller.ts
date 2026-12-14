import { MONITOR_ACTOR, auditActions } from "../auth/audit.js";
import { VALUE_MAX, changeDetail, watcherChanges } from "../auth/audit-changes.js";
import { getUser } from "../auth/users.js";
import { liveRedactor, type Redactor } from "../credentials/redact.js";
import type { ControllerSettings } from "../config.js";
import { controllerOffWhy, reserveControllerChange, stepProblem } from "./controller-limits.js";
import { REASON_MAX, cleanReason } from "./setting-backups.js";
import { changeTier, tierWhy, type SettingTier } from "./setting-tiers.js";
import { watcherAuditPrefix } from "./watcher-preview.js";
import { RepoWatcherError, listRepoWatchers, previewRepoWatcher, updateRepoWatcher, type WatcherChangeOptions } from "./watchers.js";
import type { WatcherProblem } from "./watcher-settings.js";

/**
 * The controller of watcher settings (#1314, epic #1297). One proposal changes one setting. Tier 1 (inside its safe range) is
 * applied by the controller itself; tier 2 only with the approval of an active admin who saw exactly this preview (`shown`);
 * tier 3 never. Every change goes through the preview of the watcher validator and is saved by `updateRepoWatcher` with a
 * backup (`actor: "controller"`), so Undo works. Since #1317 a switch (Foundry-wide and per repository) stops every change, preview
 * and approval, and tier-1 changes are limited (per day, per setting, and the size of a step; `controller-limits.ts`). The switch is
 * checked again after every wait, because it can be turned off while the checks run. Nothing calls it yet: what proposes the changes is a later part of the epic.
 * An outcome never holds a secret: it has a sanitized proposal and preview, never the stored watcher.
 */

/** Who a tier-1 change is recorded as: "the Foundry". */
export const CONTROLLER_BY = MONITOR_ACTOR;
export const CHECKS_TIMEOUT_MS = 10_000;
export const EFFECT_MAX = 200;

export interface ControllerProposal {
  repoId: string;
  watcherId: string;
  /** `<option>` or `vars.<name>`. */
  path: string;
  /** The new value; `null` removes the setting. */
  value: unknown;
  /** One line; kept in the backup. */
  reason: string;
  /** One line, up to EFFECT_MAX characters: what the change is expected to do. Optional; a suggestion needs it (#1316). */
  effect?: string;
}

export interface ControllerApproval {
  /** The id of the admin who approved. */
  by: string;
  /** The `shown` of the preview they saw. */
  shown: string;
}

/** The whole checking context of a save. Missing one of them would mean validating with a part of the checks. */
export type ControllerChecks = Required<Pick<WatcherChangeOptions, "describe" | "rules" | "local" | "references" | "flowError">>;

export interface ControllerDeps {
  checksFor: (repoId: string, signal: AbortSignal) => Promise<ControllerChecks | undefined>;
  audit?: (by: string, repoId: string, lines: string[]) => void;
  isAdmin?: (id: string) => boolean;
  onSaved?: () => void;
  /** For tests: the redactor to scrub with (default: the stored secrets). */
  redactor?: Redactor;
  checksTimeoutMs?: number;
  /** The switch and the limits, read on every call so a change of the Settings applies at once. Required: it cannot be skipped by accident. */
  settings: () => ControllerSettings;
  /** For tests: the clock of the limits. */
  now?: () => Date;
}

export interface SafeProposal {
  repoId: string;
  watcherId: string;
  path: string;
  reason: string;
  /** The expected effect, scrubbed; only when the proposal had one. */
  effect?: string;
  /** Only a plain number or flag inside the tier-1 range; otherwise "(hidden)". */
  value: unknown;
}

export interface SafePreview {
  shown: string;
  changed: string[];
  lines: string[];
  problems: WatcherProblem[];
}

export type ControllerOutcome =
  | { status: "applied"; tier: 1 | 2; proposal: SafeProposal; lines: string[]; backupId?: string; warning?: string }
  | { status: "needs-approval"; tier: 2; proposal: SafeProposal; preview: SafePreview }
  | { status: "refused"; tier: SettingTier; proposal: SafeProposal; why: string; problems?: WatcherProblem[] }
  | { status: "failed"; tier: SettingTier; proposal: SafeProposal; why: string };

const PATH_RE = /^(?:vars\.)?[a-z][a-z0-9_]{0,63}$/;
const HIDDEN = "(hidden)";
const defaultIsAdmin = (id: string): boolean => {
  const u = getUser(id);
  return u?.role === "admin" && u.status === "active";
};
const defaultAudit = (by: string, repoId: string, lines: string[]): void => auditActions(undefined, by, "repo-change", repoId, lines);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "(invalid)");

const inside = (leaf: string, path: string): boolean => leaf === path || leaf.startsWith(`${path}.`);

/** Every check a save makes. `rules.flowVars` must be there: without it the flow's defaults are not seen, so a change could pass that a save refuses. */
function completeChecks(c: unknown): c is ControllerChecks {
  if (!isObject(c) || !isObject(c.rules)) return false;
  return (
    typeof c.describe === "function" && "read" in c.rules && typeof c.rules.flowVars === "function" &&
    typeof c.flowError === "function" && typeof c.local === "boolean" && typeof c.references === "function"
  );
}

const storedOf = (repoId: string, watcherId: string) => listRepoWatchers().find((w) => w.repoId === repoId && w.id === watcherId);
const valueIn = (w: { vars?: Record<string, unknown> } | undefined, path: string): string =>
  JSON.stringify(path.startsWith("vars.") ? w?.vars?.[path.slice("vars.".length)] : (w as Record<string, unknown> | undefined)?.[path]) ?? "";

/** The value the step limit starts from: the stored one, or for a variable the flow's default. */
function currentValue(stored: { vars?: Record<string, unknown>; flow?: unknown; source?: unknown }, path: string, checks: ControllerChecks): unknown {
  if (!path.startsWith("vars.")) return (stored as Record<string, unknown>)[path];
  const name = path.slice("vars.".length);
  if (stored.vars && Object.hasOwn(stored.vars, name)) return stored.vars[name];
  const flow = typeof stored.flow === "string" ? stored.flow : "";
  const source = typeof stored.source === "string" ? stored.source : "";
  const defaults = checks.rules.flowVars?.({ flow, source });
  return defaults && Object.hasOwn(defaults, name) ? defaults[name] : undefined;
}

/** Waits for the checks, at most `ms`. A late answer is ignored and the signal tells the caller to stop. */
async function boundedChecks(deps: ControllerDeps, repoId: string, controller: AbortController): Promise<ControllerChecks | undefined | "timeout"> {
  const ms = deps.checksTimeoutMs ?? CHECKS_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve("timeout");
    }, ms);
  });
  try {
    const answer = deps.checksFor(repoId, controller.signal);
    // a rejection after the timeout must not be unhandled
    answer.catch(() => undefined);
    return await Promise.race([answer, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function applyControllerChange(p: ControllerProposal, deps: ControllerDeps, approval?: ControllerApproval): Promise<ControllerOutcome> {
  const redactor = deps.redactor ?? liveRedactor();
  const scrub = (t: string): string => cleanReason(t, redactor) ?? "";
  const pathOk = typeof p?.path === "string" && PATH_RE.test(p.path);
  const tier = pathOk ? changeTier(p.path, p.value) : 3;
  // a tier-3 value (secrets, commands) is never shown; a tier-1/2 value is shown, scrubbed, so an admin sees what they approve
  const value = !pathOk || tier === 3 ? HIDDEN : p.value === null ? null : scrub(JSON.stringify(p.value) ?? HIDDEN).slice(0, VALUE_MAX);
  const proposal: SafeProposal = {
    repoId: text(p?.repoId, 100), watcherId: text(p?.watcherId, 100), path: pathOk ? p.path : "(invalid)",
    reason: typeof p?.reason === "string" ? scrub(p.reason.slice(0, REASON_MAX)) : "(invalid)",
    ...(p?.effect === undefined ? {} : { effect: typeof p.effect === "string" ? scrub(p.effect.slice(0, EFFECT_MAX)) : "(invalid)" }), value,
  };
  const refuse = (why: string, problems?: WatcherProblem[]): ControllerOutcome => ({ status: "refused", tier, proposal, why, ...(problems ? { problems } : {}) });

  const reasonOk = typeof p?.reason === "string" && p.reason.length >= 1 && p.reason.length <= REASON_MAX && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(p.reason) && p.reason.trim() !== "";
  const effectOk = p?.effect === undefined || (typeof p.effect === "string" && p.effect.length >= 1 && p.effect.length <= EFFECT_MAX && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(p.effect) && p.effect.trim() !== "");
  if (!pathOk || !effectOk || typeof p.repoId !== "string" || !p.repoId || typeof p.watcherId !== "string" || !p.watcherId || !reasonOk || p.value === undefined) {
    return refuse("the proposal is not valid: it needs a repository, a watcher, a setting name, a value and a one-line reason (and, when given, a one-line effect)");
  }
  if (tier === 3) return refuse(`${p.path} is never changed by the controller: ${tierWhy(p.path)}`);

  const off = controllerOffWhy(deps.settings(), p.repoId);
  if (off) return refuse(off);

  const controller = new AbortController();
  try {
    const checks = await boundedChecks(deps, p.repoId, controller);
    if (checks === "timeout") return { status: "failed", tier, proposal, why: "the checks did not answer in time" };
    if (!completeChecks(checks)) return refuse("the checks of the watcher are not complete, so nothing is changed");

    const stored = listRepoWatchers().find((w) => w.repoId === p.repoId && w.id === p.watcherId);
    if (!stored) return refuse("no such watcher");
    // The patch names every option of the watcher, not only the one changed: a patch names only its keys, and the validator
    // skips the variable and rules checks unless `vars`, `flow` or `source` is named. A save must check what a person's save checks.
    const { repoId: _repo, repoName: _name, ...current } = stored;
    const patch: Record<string, unknown> = { ...current };
    if (p.path.startsWith("vars.")) {
      const name = p.path.slice("vars.".length);
      const vars: Record<string, unknown> = { ...stored.vars };
      if (p.value === null) delete vars[name];
      else vars[name] = p.value;
      patch.vars = vars;
    } else {
      // `null` removes the option (the stored watcher is overlaid by the patch)
      patch[p.path] = p.value;
    }
    const opts: WatcherChangeOptions = { describe: checks.describe, rules: checks.rules, local: checks.local, references: checks.references, flowError: checks.flowError, actor: "controller" };
    const preview = previewRepoWatcher(p.repoId, { kind: "change", id: p.watcherId, patch }, opts);
    if (!preview.ok || !preview.shown) {
      const problems = preview.problems.map((x) => (x.path === "" || inside(x.path, p.path) ? { path: x.path, message: scrub(x.message) } : { path: x.path, message: "another setting of the watcher is not valid" }));
      return refuse("the watcher validator refuses this change", problems);
    }
    if (!preview.changed.length || !preview.diff.length) return refuse("unchanged: the watcher has this value already");
    if (preview.diff.some((c) => !inside(c.path, p.path))) return refuse("the change touches more than the proposed setting");

    // the diff masks what must not be shown (agent_env, notify secrets, task, owner); every other old and new value is shown, scrubbed
    const safePreview: SafePreview = { shown: preview.shown, changed: [...preview.changed], lines: preview.diff.map((c) => scrub(changeDetail(c))), problems: [] };
    // the switch can change while the checks run: look again before anything is returned or saved
    const offNow = controllerOffWhy(deps.settings(), p.repoId);
    if (offNow) return refuse(offNow);
    if (tier === 2 && !approval) return { status: "needs-approval", tier: 2, proposal, preview: safePreview };
    if (tier === 2 && approval) {
      const isAdmin = deps.isAdmin ?? defaultIsAdmin;
      if (typeof approval.by !== "string" || !approval.by || !isAdmin(approval.by)) return refuse("the approval is not by an active admin");
      if (approval.shown !== preview.shown) return refuse("the approval is for another preview than the change now; look at the preview again");
    }

    const by = tier === 2 && approval ? approval.by : CONTROLLER_BY;
    if (controller.signal.aborted) return { status: "failed", tier, proposal, why: "the checks did not answer in time" };
    let release: (() => string | undefined) | undefined;
    if (tier === 1) {
      // from here to the save nothing is awaited: the limit check and the entry are one step
      const s = deps.settings();
      const step = stepProblem(p.path, currentValue(stored, p.path, checks), p.value, s.max_factor);
      if (step) return refuse(step);
      const got = reserveControllerChange({ repoId: p.repoId, watcherId: p.watcherId, path: p.path }, s, (deps.now ?? (() => new Date()))());
      if (!got.ok) return refuse(got.why);
      release = got.release;
    }
    const before = valueIn(storedOf(p.repoId, p.watcherId), p.path);
    let saved: ReturnType<typeof updateRepoWatcher>;
    try {
      saved = updateRepoWatcher(p.repoId, p.watcherId, patch, { ...opts, shown: preview.shown, backup: { by, actor: "controller", reason: p.reason, ...(deps.redactor ? { redactor: deps.redactor } : {}) } });
    } catch (e) {
      // Only a confirmed non-write gives the quota back: a validation refusal, or the stored value is still the old one.
      // A failed unlock after a successful write keeps the entry, so that change still counts.
      let unchanged = e instanceof RepoWatcherError;
      if (!unchanged) {
        try {
          unchanged = valueIn(storedOf(p.repoId, p.watcherId), p.path) === before;
        } catch {
          unchanged = false;
        }
      }
      const left = unchanged ? release?.() : undefined;
      if (left) throw new Error(`${e instanceof Error ? e.message : "the change failed"}; ${left}`, { cause: e });
      throw e;
    }

    const lines = watcherChanges(saved.before, saved.after).map((c) => scrub(changeDetail(c, watcherAuditPrefix(p.watcherId, "controller"))));
    const warnings: string[] = [];
    try {
      (deps.audit ?? defaultAudit)(by, p.repoId, lines);
    } catch {
      warnings.push("the change is saved, but its audit lines could not be written");
    }
    try {
      deps.onSaved?.();
    } catch {
      warnings.push("the change is saved, but the follow-up after the save failed");
    }
    return { status: "applied", tier: tier === 1 ? 1 : 2, proposal, lines, ...(saved.backupId ? { backupId: saved.backupId } : {}), ...(warnings.length ? { warning: warnings.join("; ") } : {}) };
  } catch (e) {
    if (e instanceof RepoWatcherError) return refuse(scrub(e.message), e.problems?.map((x) => ({ path: x.path, message: scrub(x.message) })));
    return { status: "failed", tier, proposal, why: scrub(e instanceof Error ? e.message : "the change failed") || "the change failed" };
  } finally {
    controller.abort();
  }
}

/** Applies proposals one after another, without approvals. One outcome per proposal, in order, whatever happens to the others. */
export async function applyControllerChanges(ps: readonly ControllerProposal[], deps: ControllerDeps): Promise<ControllerOutcome[]> {
  const out: ControllerOutcome[] = [];
  for (const p of ps) out.push(await applyControllerChange(p, deps));
  return out;
}
