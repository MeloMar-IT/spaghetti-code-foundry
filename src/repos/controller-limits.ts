import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { dataHome, readJsonFile, withAuthLock, writeJsonFile } from "../auth/store.js";
import type { ControllerSettings } from "../config.js";

/**
 * The switch and the limits of the watcher-settings controller (#1317, epic #1297).
 * - The switch: `controller.enabled` in config.yaml (the whole Foundry) and `controller-off.json` (one repository). Not in
 *   `repos.json`: its schema is strict, so an older version could not read a new field.
 * - The limits: `controller-changes.json` is a ledger of what the controller changed (and rolled back). The limit check and the
 *   entry are one step under the data lock (`reserveControllerChange`), so two proposals cannot both pass a limit.
 * Everything fails closed: a file that cannot be read or written means the controller changes nothing.
 * Both files are not strict: a field a later version adds must not stop this one.
 */

export const controllerOffPath = (): string => join(dataHome(), "controller-off.json");
export const controllerChangesPath = (): string => join(dataHome(), "controller-changes.json");

export const LEDGER_KEEP_MS = 8 * 86_400_000;
/** When the ledger is this full of entries still inside the keep time, a new change is refused: an entry is never dropped early. */
export const LEDGER_MAX = 5000;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export interface ControllerChangeEntry {
  id: string;
  at: string;
  repoId: string;
  watcherId: string;
  path: string;
  kind: "change" | "rollback";
}

const OffFileSchema = z.object({ version: z.literal(1), off: z.array(z.string().min(1).max(100)).max(100_000) });
const EntrySchema = z.object({
  id: z.string().min(1).max(100),
  at: z.string().max(40),
  repoId: z.string().min(1).max(100),
  watcherId: z.string().min(1).max(100),
  path: z.string().min(1).max(100),
  kind: z.enum(["change", "rollback"]),
});
const ChangesFileSchema = z.object({ version: z.literal(1), changes: z.array(EntrySchema) });

const NO_STORE = "the controller's limits could not be read or saved, so nothing is changed";

export function readControllerOff(): Set<string> {
  return new Set(readJsonFile(controllerOffPath(), OffFileSchema, { version: 1 as const, off: [] }).off);
}

/** Turns the controller on or off for one repository. `changed` tells whether the stored state differs now. */
export function setRepoController(repoId: string, on: boolean): { on: boolean; changed: boolean } {
  return withAuthLock(() => {
    const off = readControllerOff();
    if (off.has(repoId) === !on) return { on, changed: false };
    if (on) off.delete(repoId);
    else off.add(repoId);
    if (!off.size && !existsSync(controllerOffPath())) return { on, changed: true };
    writeJsonFile(controllerOffPath(), { version: 1, off: [...off].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) });
    return { on, changed: true };
  });
}

/** Why the controller must change nothing in this repository now, or undefined when it may. */
export function controllerOffWhy(s: ControllerSettings, repoId: string): string | undefined {
  if (!s.enabled) return "the controller is off for the whole Foundry (controller.enabled)";
  try {
    if (readControllerOff().has(repoId)) return "the controller is off for this repository";
  } catch {
    return "the controller's switch could not be read, so nothing is changed";
  }
  return undefined;
}

const WHOLE_RE = /^\d{1,6}$/;
const whole = (v: unknown): number | undefined => {
  if (typeof v === "number") return Number.isInteger(v) && v >= 0 && v <= 999_999 ? v : undefined;
  return typeof v === "string" && WHOLE_RE.test(v) ? Number.parseInt(v, 10) : undefined;
};

/**
 * The step limit: a whole-number setting changes by at most `maxFactor` at a time. Skipped (undefined) when the current value is
 * not a whole number above 0, or the new value is not a whole number: the tier-1 range still applies then. Pure.
 */
export function stepProblem(path: string, current: unknown, next: unknown, maxFactor: number): string | undefined {
  const cur = whole(current);
  const nxt = whole(next);
  if (cur === undefined || cur <= 0 || nxt === undefined) return undefined;
  const low = Math.ceil(cur / maxFactor);
  const high = Math.floor(cur * maxFactor);
  if (nxt >= low && nxt <= high) return undefined;
  return `${path} may change by at most a factor ${maxFactor} at a time: from ${cur} to between ${low} and ${high}`;
}

/** The time of an entry; an unparsable or future time counts as now, so a broken entry never frees a limit. */
const timeOf = (e: ControllerChangeEntry, now: number): number => {
  const t = Date.parse(e.at);
  return Number.isFinite(t) && t <= now ? t : now;
};

export interface ChangeWant {
  repoId: string;
  watcherId: string;
  path: string;
}

/** The count and cooldown limits of a tier-1 change. Pure. */
export function limitProblem(changes: readonly ControllerChangeEntry[], want: ChangeWant, s: ControllerSettings, now: Date): string | undefined {
  const t = now.getTime();
  const inRepo = changes.filter((e) => e.repoId === want.repoId);
  const today = inRepo.filter((e) => e.kind === "change" && t - timeOf(e, t) < DAY_MS).length;
  if (today >= s.per_day) return `the controller made ${today} changes in this repository in the last 24 hours (at most ${s.per_day}); it tries again later`;
  const recent = inRepo.some((e) => e.watcherId === want.watcherId && e.path === want.path && t - timeOf(e, t) < s.same_setting_hours * HOUR_MS);
  if (recent) return `${want.path} of watcher ${want.watcherId} was changed by the controller less than ${s.same_setting_hours} hours ago`;
  return undefined;
}

export type Reservation = { ok: true; release: () => string | undefined } | { ok: false; why: string };

const readLedger = (): ControllerChangeEntry[] => readJsonFile(controllerChangesPath(), ChangesFileSchema, { version: 1 as const, changes: [] }).changes;
const writeLedger = (changes: ControllerChangeEntry[]): void => writeJsonFile(controllerChangesPath(), { version: 1, changes });

/** Entries still inside the keep time. Never drops one that is inside it: a limit must not lose its history. */
const fresh = (all: ControllerChangeEntry[], now: Date): ControllerChangeEntry[] => all.filter((e) => now.getTime() - timeOf(e, now.getTime()) < LEDGER_KEEP_MS);

/** Removes one entry again. Returns a message when that failed (the entry stays and counts: that is the safe side). */
function releaseEntries(ids: readonly string[]): string | undefined {
  try {
    withAuthLock(() => {
      const all = readLedger();
      const next = all.filter((e) => !ids.includes(e.id));
      if (next.length !== all.length) writeLedger(next);
    });
    return undefined;
  } catch {
    return "its entry in the controller's limits could not be removed; it counts until it is older than 8 days";
  }
}

function append(entries: (now: string, all: ControllerChangeEntry[]) => ControllerChangeEntry[] | string, now: Date, capped: boolean): Reservation {
  try {
    return withAuthLock((): Reservation => {
      const kept = fresh(readLedger(), now);
      const added = entries(now.toISOString(), kept);
      if (typeof added === "string") return { ok: false, why: added };
      if (capped && kept.length + added.length > LEDGER_MAX) return { ok: false, why: "the controller's list of recent changes is full, so nothing is changed; it tries again later" };
      writeLedger([...kept, ...added]);
      const ids = added.map((e) => e.id);
      return { ok: true, release: () => releaseEntries(ids) };
    });
  } catch {
    return { ok: false, why: NO_STORE };
  }
}

/**
 * Checks the limits and, in the same step under the lock, writes the entry of the change that is about to be saved.
 * `release()` removes it again when the save did not happen (it returns a message when that failed).
 */
export function reserveControllerChange(want: ChangeWant, s: ControllerSettings, now: Date): Reservation {
  return append((at, all) => limitProblem(all, want, s, now) ?? [{ id: randomUUID(), at, ...want, kind: "change" }], now, true);
}

/**
 * Writes the rollback entries (one per setting) before a change is undone, so a failed write stops the rollback and a restart
 * between the write and the undo cannot leave the setting restored without its cooldown. A rollback is never blocked by a limit, nor by
 * the capacity of the ledger: a harmful change must stay undoable while the list is full. One entry per undone setting, each needing a backup, so the list stays bounded.
 * `release()` removes them again when the undo did not happen.
 */
export function reserveControllerRollback(e: { repoId: string; watcherId: string; paths: readonly string[] }, now: Date): Reservation {
  const paths = [...new Set(e.paths)];
  return append((at) => paths.map((path) => ({ id: randomUUID(), at, repoId: e.repoId, watcherId: e.watcherId, path, kind: "rollback" as const })), now, false);
}
