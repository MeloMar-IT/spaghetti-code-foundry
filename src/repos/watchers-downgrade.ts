import { existsSync, rmSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { parse } from "yaml";
import { readConfigText } from "../config.js";
import { readJsonFile, withAuthLock, writeJsonFile } from "../auth/store.js";
import type { UserIo } from "../auth/cli.js";
import { parseStoredWatcher, repoWatchersLocked, type StoredWatcher } from "./watchers.js";
import { NEWER_WATCHER_OPTIONS, NEWER_WATCHER_SOURCES, watchersDowngradePath } from "./watchers-newer.js";

/**
 * Going back to the version before pr-review watchers (#1732, #1962).
 *
 * That version rejects the whole of repo-watchers.json when a watcher has `source: pr-review`, `max_reviews_per_day` or
 * `connectors`. `scf watchers downgrade` moves a pr-review watcher whole, and the newer options of every other watcher, to
 * repo-watchers-downgrade.json (the side file). `scf watchers downgrade-undo` puts them back. It never overwrites a watcher: what
 * it cannot place stays in the side file until `--discard <id>` gives it up.
 *
 * Crash safety: the side file is written before repo-watchers.json changes, and prepare merges into an existing side file, so a
 * stop between the two writes is finished by running it again. Undo writes repo-watchers.json first and the side file after: a
 * stop in between leaves entries that already exist, which a second undo sees as done.
 */

const NEWER: readonly string[] = NEWER_WATCHER_OPTIONS;

const WholeSchema = z.object({ repoId: z.uuid(), id: z.string().min(1) }).passthrough();
const OptionsSchema = z
  .object({
    repoId: z.uuid(),
    id: z.string().min(1),
    /** The stored watcher without the newer options, as it was when they were taken out. */
    base: z.record(z.string(), z.unknown()),
    values: z.record(z.string(), z.unknown()).refine((v) => Object.keys(v).every((k) => NEWER.includes(k)), { message: "an option the older version knows" }),
  })
  .strict();
const SideSchema = z
  .object({ version: z.literal(1), prepared: z.iso.datetime(), watchers: z.array(WholeSchema), options: z.array(OptionsSchema) })
  .strict();
type Side = z.infer<typeof SideSchema>;
type WholeEntry = z.infer<typeof WholeSchema>;
type OptionsEntry = z.infer<typeof OptionsSchema>;

export interface WatcherRef {
  repoId: string;
  id: string;
}
export interface WatchersDowngradeResult {
  /** The pr-review watchers that were moved whole. */
  watchers: WatcherRef[];
  /** The watchers that lost newer options, with the names of the options. */
  options: (WatcherRef & { keys: string[] })[];
  /** How many entries the side file holds now. */
  saved: number;
}
export interface WatchersUndoResult {
  /** No side file: nothing to undo. */
  none: boolean;
  restored: (WatcherRef & { keys?: string[] })[];
  skipped: { id: string; why: string }[];
}

const EMPTY: Side = { version: 1, prepared: new Date(0).toISOString(), watchers: [], options: [] };
const hasSide = (): boolean => existsSync(watchersDowngradePath());
const readSide = (): Side => readJsonFile(watchersDowngradePath(), SideSchema, EMPTY);
const total = (s: Side): number => s.watchers.length + s.options.length;
const norm = (v: unknown): unknown => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const same = (a: unknown, b: unknown): boolean => isDeepStrictEqual(norm(a), norm(b));
const ref = (w: WatcherRef): WatcherRef => ({ repoId: w.repoId, id: w.id });

/** The stored watcher without the options the older version rejects. */
function without(w: StoredWatcher): StoredWatcher {
  const { max_reviews_per_day: _m, connectors: _c, ...rest } = w;
  return rest;
}

/** The newer options a stored watcher holds, and only those. */
function newerValues(w: StoredWatcher): Record<string, unknown> {
  return Object.fromEntries(NEWER_WATCHER_OPTIONS.filter((k) => w[k] !== undefined).map((k) => [k, w[k]]));
}

/**
 * The ids of the watchers in config.yaml (an id is unique on the whole install). Unlike storedConfigTree, a file that does not
 * parse throws: an unreadable config must not look like one without watchers, or an undo could take an id that is in use.
 */
function configWatcherIds(): Set<string> {
  const text = readConfigText();
  const doc: unknown = text.trim() === "" ? undefined : parse(text);
  const ids = new Set<string>();
  if (doc === undefined || doc === null) return ids;
  if (typeof doc !== "object" || Array.isArray(doc)) throw new Error("config.yaml is not a settings file; nothing was changed");
  const list = (doc as Record<string, unknown>).watchers;
  if (list === undefined) return ids;
  if (!Array.isArray(list)) throw new Error("config.yaml: watchers is not a list; nothing was changed");
  for (const w of list as unknown[]) {
    if (typeof w === "object" && w !== null && "id" in w && typeof w.id === "string") ids.add(w.id);
  }
  return ids;
}

/** Saves the side file with these entries, or removes it when none are left. Only inside withAuthLock. */
function settleSide(base: Side, watchers: WholeEntry[], options: OptionsEntry[]): void {
  if (!watchers.length && !options.length) rmSync(watchersDowngradePath(), { force: true });
  else writeJsonFile(watchersDowngradePath(), { ...base, watchers, options });
}

/**
 * Takes what the older version rejects out of repo-watchers.json: a pr-review watcher whole, the newer options of any other
 * watcher. Every other watcher stays as it is. Writes nothing when there is nothing to take. Merges into an existing side file; a
 * saved entry that differs from the current watcher is never overwritten (it throws, and nothing is written).
 */
export function prepareWatchersDowngrade(now = new Date()): WatchersDowngradeResult {
  return withAuthLock(() => {
    const { all, save } = repoWatchersLocked();
    const side = readSide();
    const wholes: StoredWatcher[] = [];
    const strips: { before: StoredWatcher; after: StoredWatcher }[] = [];
    const next = all.flatMap((w): StoredWatcher[] => {
      if (NEWER_WATCHER_SOURCES.includes(w.source)) {
        wholes.push(w);
        return [];
      }
      const values = newerValues(w);
      if (!Object.keys(values).length) return [w];
      const after = without(w);
      strips.push({ before: w, after });
      return [after];
    });
    if (!wholes.length && !strips.length) return { watchers: [], options: [], saved: total(side) };

    const watchers = [...side.watchers];
    for (const w of wholes) {
      const had = watchers.find((e) => e.id === w.id);
      if (!had) watchers.push(WholeSchema.parse(norm(w)));
      else if (!same(had, w)) throw new Error(`the side file has a different watcher with the id ${w.id}: run scf watchers downgrade-undo (or --discard ${w.id}) first; nothing was changed`);
    }
    const options = [...side.options];
    for (const { before, after } of strips) {
      const entry = OptionsSchema.parse(norm({ repoId: before.repoId, id: before.id, base: after, values: newerValues(before) }));
      const had = options.find((e) => e.repoId === entry.repoId && e.id === entry.id);
      if (watchers.some((e) => e.id === before.id)) throw new Error(`the side file has a pr-review watcher with the id ${before.id}: run scf watchers downgrade-undo (or --discard ${before.id}) first; nothing was changed`);
      if (!had) options.push(entry);
      else if (!same(had, entry)) throw new Error(`the side file has other options for the watcher ${before.id}: run scf watchers downgrade-undo (or --discard ${before.id}) first; nothing was changed`);
    }
    const bad = next.find((w) => !parseStoredWatcher(norm(w)));
    if (bad) throw new Error(`the watcher ${bad.id} would not be valid without its newer options; nothing was changed`);

    // 1. the side file, 2. repo-watchers.json
    const merged: Side = { ...side, prepared: hasSide() ? side.prepared : now.toISOString(), watchers, options };
    if (total(merged) !== total(side) || !hasSide()) writeJsonFile(watchersDowngradePath(), merged);
    save(next);
    return { watchers: wholes.map(ref), options: strips.map((s) => ({ ...ref(s.before), keys: Object.keys(newerValues(s.before)) })), saved: total(merged) };
  });
}

/**
 * Puts the saved watchers and options back. `repoIds` is the list of connected repositories (the one the server uses to remove
 * orphan watchers at start). Nothing is overwritten: an entry is skipped, and stays in the side file, when
 * - a whole watcher's repository is not connected, its id is used by another stored or config.yaml watcher, or it is not valid;
 * - the watcher of an options entry is gone, differs from the one the options were taken from, or has another value of an option.
 */
export function undoWatchersDowngrade(repoIds: () => string[]): WatchersUndoResult {
  return withAuthLock(() => {
    const result: WatchersUndoResult = { none: false, restored: [], skipped: [] };
    if (!hasSide()) return { ...result, none: true };
    const { all, save } = repoWatchersLocked();
    const side = readSide();
    let known: Set<string> | undefined;
    const connected = (id: string): boolean => (known ??= new Set(repoIds())).has(id);
    const configIds = configWatcherIds();

    const next = [...all];
    const keepWhole: WholeEntry[] = [];
    const keepOptions: OptionsEntry[] = [];
    let changed = false;
    const skip = (id: string, why: string) => result.skipped.push({ id, why });

    for (const e of side.watchers) {
      if (all.some((w) => same(w, e))) {
        result.restored.push(ref(e)); // restored already
        continue;
      }
      keepWhole.push(e);
      if (next.some((w) => w.id === e.id) || configIds.has(e.id)) skip(e.id, "the id is used by another watcher now");
      else if (!connected(e.repoId)) skip(e.id, "its repository is not connected any more");
      else {
        const parsed = parseStoredWatcher(e);
        if (!parsed) skip(e.id, "the saved watcher is not valid for this version");
        else {
          next.push(parsed);
          keepWhole.pop();
          result.restored.push(ref(e));
          changed = true;
        }
      }
    }

    for (const e of side.options) {
      const at = next.findIndex((w) => w.repoId === e.repoId && w.id === e.id);
      const cur = next[at];
      if (!cur) {
        keepOptions.push(e);
        skip(e.id, "the watcher does not exist any more");
        continue;
      }
      const keys = Object.keys(e.values);
      const current: Record<string, unknown> = cur;
      if (keys.every((k) => same(current[k], e.values[k]))) {
        result.restored.push({ ...ref(e), keys }); // restored already
        continue;
      }
      keepOptions.push(e);
      const other = NEWER_WATCHER_OPTIONS.some((k) => cur[k] !== undefined && !same(cur[k], e.values[k]));
      if (!same(without(cur), e.base)) skip(e.id, "the watcher is not the one the options were taken from: it was changed since the downgrade");
      else if (other) skip(e.id, "the watcher has another value of the option now");
      else {
        const merged = parseStoredWatcher(norm({ ...cur, ...e.values }));
        if (!merged) skip(e.id, "the saved options are not valid for the watcher");
        else {
          next[at] = merged;
          keepOptions.pop();
          result.restored.push({ ...ref(e), keys });
          changed = true;
        }
      }
    }

    // 1. repo-watchers.json, 2. the side file (a stop in between: the next run sees the entries as restored already)
    if (changed) save(next);
    if (keepWhole.length !== side.watchers.length || keepOptions.length !== side.options.length || (!keepWhole.length && !keepOptions.length)) settleSide(side, keepWhole, keepOptions);
    return result;
  });
}

/** Drops one entry (a watcher and its options) of the side file that cannot be restored. Throws when there is none. */
export function discardWatchersDowngradeEntry(id: string): void {
  withAuthLock(() => {
    if (!hasSide()) throw new Error("no watcher downgrade is prepared");
    const side = readSide();
    const watchers = side.watchers.filter((e) => e.id !== id);
    const options = side.options.filter((e) => e.id !== id);
    if (watchers.length === side.watchers.length && options.length === side.options.length) throw new Error(`no entry for the watcher ${id}`);
    settleSide(side, watchers, options);
  });
}

/** The hint for the start lines while the side file exists; undefined when there is none. Never throws. */
export function watchersDowngradeHint(): string | undefined {
  try {
    if (!hasSide()) return undefined;
    const n = total(readSide());
    return `repo-watchers.json is prepared for an older version and ${n} watcher entr${n === 1 ? "y is" : "ies are"} saved aside; run: scf watchers downgrade-undo`;
  } catch {
    return "repo-watchers.json is prepared for an older version; run: scf watchers downgrade-undo";
  }
}

export const WATCHERS_USAGE = `usage: scf watchers downgrade                          Prepare repo-watchers.json for the version before pr-review watchers; saves the watchers and options it cannot read
       scf watchers downgrade-undo [--discard <id>]    Put them back after the upgrade; --discard drops one entry that cannot be restored`;

const ALLOWED: Record<string, string[]> = { downgrade: [], "downgrade-undo": ["discard"] };
const syntax = (why: string) => new Error(`${why}\n${WATCHERS_USAGE}`);

/** `scf watchers downgrade` and `scf watchers downgrade-undo`. The syntax is checked before any file is read. Exit code 1 when entries were skipped. */
export async function watchersCommand(args: { positionals: string[]; values: Record<string, unknown> }, io: Pick<UserIo, "out">, repoIds: () => string[]): Promise<number> {
  const [sub, ...operands] = args.positionals;
  const allowed = sub && Object.hasOwn(ALLOWED, sub) ? ALLOWED[sub] : undefined;
  if (!sub || !allowed) throw new Error(WATCHERS_USAGE);
  for (const [k, v] of Object.entries(args.values)) {
    if (v !== undefined && !allowed.includes(k)) throw syntax(`scf watchers ${sub}: unexpected option --${k}`);
  }
  if (operands.length) throw syntax(`scf watchers ${sub}: takes no operands`);

  if (sub === "downgrade") {
    const r = prepareWatchersDowngrade();
    if (!r.watchers.length && !r.options.length) {
      io.out("no watcher has source pr-review or a newer option: repo-watchers.json is readable by the older version; nothing was changed");
      return 0;
    }
    for (const w of r.watchers) io.out(`took out the pr-review watcher ${w.id}`);
    for (const w of r.options) io.out(`took out ${w.keys.join(", ")} of the watcher ${w.id}`);
    io.out("repo-watchers.json can be read by the older version now. Stop the server before you start the older version.");
    io.out("When back on this version, run: scf watchers downgrade-undo");
    return 0;
  }
  const discard = args.values.discard;
  if (discard !== undefined) {
    if (typeof discard !== "string" || !/^[\w-]+$/.test(discard)) throw syntax("scf watchers downgrade-undo: --discard needs a watcher id (letters, digits, - and _)");
    discardWatchersDowngradeEntry(discard);
    io.out(`discarded the entry of the watcher ${discard}`);
    return 0;
  }
  const r = undoWatchersDowngrade(repoIds);
  if (r.none) {
    io.out("no watcher downgrade is prepared: nothing to undo");
    return 0;
  }
  for (const w of r.restored) io.out(w.keys ? `put back ${w.keys.join(", ")} of the watcher ${w.id}` : `put back the pr-review watcher ${w.id}`);
  for (const s of r.skipped) io.out(`skipped ${s.id}: ${s.why} (to give up this entry: scf watchers downgrade-undo --discard ${s.id})`);
  return r.skipped.length ? 1 : 0;
}
