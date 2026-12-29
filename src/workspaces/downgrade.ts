import { closeSync, existsSync, fsyncSync, openSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  CONFIG_NOT_DURABLE,
  CONFIG_PATH,
  ConfigIssuesError,
  editConfigText,
  parseConfigText,
  readConfigText,
  storedConfigTree,
  syncFolder,
  writeConfigFile,
  type Config,
} from "../config.js";
import { dataHome, readJsonFile, withAuthLock, writeJsonFile } from "../auth/store.js";
import type { UserIo } from "../auth/cli.js";
import { ReviewRulesTextSchema, WORKSPACE_ID_RE, validWorkspaceId } from "./list.js";

/**
 * Going back to the version before team review rules (#1733, #2011).
 *
 * That version refuses the whole workspace list of config.yaml when a workspace has `review_rules`. `scf workspaces downgrade`
 * moves the rules of every workspace to workspaces-downgrade.json (the side file) and takes the field out of config.yaml, in
 * place: the comments and the other settings stay. `scf workspaces downgrade-undo` puts them back. It never overwrites rules: what
 * it cannot place stays in the side file until `--discard <id>` gives it up.
 *
 * Crash safety: the side file is written and flushed to disk before config.yaml changes, and prepare merges into an existing side
 * file, so a stop between the two writes is finished by running it again. Undo writes config.yaml first, and removes entries from
 * the side file only when config.yaml is confirmed on disk: a stop in between leaves entries that already exist, which a second
 * undo sees as done. A plugin's workspace list is not touched: see PLUGIN_API.md.
 */

const SideSchema = z
  .object({
    version: z.literal(1),
    prepared: z.iso.datetime(),
    rules: z.array(z.object({ id: z.string().regex(WORKSPACE_ID_RE), review_rules: ReviewRulesTextSchema }).strict()),
  })
  .strict();
type Side = z.infer<typeof SideSchema>;
type Entry = Side["rules"][number];

export const workspacesDowngradePath = (): string => join(dataHome(), "workspaces-downgrade.json");

const EMPTY: Side = { version: 1, prepared: new Date(0).toISOString(), rules: [] };
const hasSide = (): boolean => existsSync(workspacesDowngradePath());
const readSide = (): Side => readJsonFile(workspacesDowngradePath(), SideSchema, EMPTY);

/** The ids of the workspaces whose non-empty rules are saved aside. Empty without a side file; throws when it cannot be read. */
export function savedTeamRuleIds(): ReadonlySet<string> {
  if (!hasSide()) return new Set();
  return new Set(readSide().rules.filter((e) => e.review_rules !== "").map((e) => e.id));
}

export interface WorkspacesDowngradeDeps {
  now?: Date;
  /** The text of config.yaml. */
  read?: () => string;
  /** Writes config.yaml; false when the new file is in place but not confirmed on disk. */
  write?: (text: string) => boolean;
  /** Flushes a file and its folder to disk; throws when that cannot be confirmed. */
  flush?: (path: string) => void;
  /** Flushes a folder after a removal; throws when that cannot be confirmed. */
  flushDir?: (dir: string) => void;
}

/** Flushes a file to disk. */
function fsyncFile(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Flushes a file and the folders that hold its name and its target: when the path is a link, a rename happens in the target's
 * folder, so that folder is flushed too (#2011 review).
 */
function flushPath(path: string): void {
  const target = realpathSync(path);
  fsyncFile(target);
  syncFolder(dirname(target));
  if (dirname(path) !== dirname(target)) syncFolder(dirname(path));
}

/** True when `f` ran without an error. */
const confirmed = (f: () => void): boolean => {
  try {
    f();
    return true;
  } catch {
    return false;
  }
};

/**
 * Writes the side file. The new text is flushed before the rename (a power cut must not leave a replaced file that was never
 * written), and the file and its folder after it. Only inside withAuthLock.
 */
function writeSide(data: Side, flush: (path: string) => void): void {
  writeJsonFile(workspacesDowngradePath(), data, (tmp) => fsyncFile(tmp));
  flush(workspacesDowngradePath());
}

export interface WorkspacesDowngradeResult {
  /** The workspaces whose rules were taken out of config.yaml now. */
  taken: string[];
  /** How many entries the side file holds now. */
  saved: number;
  /** False when the new config.yaml is in place but not confirmed on disk. */
  durable: boolean;
  /** config.yaml lists plugins: one of them may supply the workspaces. */
  plugins: boolean;
}

export interface WorkspacesUndoResult {
  /** No side file: nothing to undo. */
  none: boolean;
  restored: string[];
  skipped: { id: string; why: string }[];
  /** False when config.yaml is not confirmed on disk: then no entry was removed from the side file. */
  durable: boolean;
}

/** The config text as settings. A text that is not valid YAML gives a message without any of its lines. */
function parseSafe(text: string): Config {
  try {
    return parseConfigText(text);
  } catch (e) {
    if (e instanceof ConfigIssuesError) throw e;
    throw new Error("config.yaml is not valid YAML; nothing was changed");
  }
}

/** The new text of config.yaml for this tree. A failure names no part of the file. */
function editSafe(text: string, tree: Record<string, unknown>): string {
  try {
    return editConfigText(text, tree).text;
  } catch (e) {
    throw new Error("review_rules cannot be changed in config.yaml without touching other settings; edit the file by hand (nothing was changed)", { cause: e });
  }
}

/** The entries of the `workspaces` list of the stored tree, by id. */
function treeWorkspaces(tree: Record<string, unknown>): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  const list = tree.workspaces;
  if (!Array.isArray(list)) return out;
  for (const w of list as unknown[]) {
    if (typeof w === "object" && w !== null && !Array.isArray(w) && "id" in w && typeof w.id === "string") out.set(w.id, w as Record<string, unknown>);
  }
  return out;
}

/**
 * Saves the side file with these entries, or removes it when none are left. A removal is on disk only when its folder is
 * flushed, so that is checked too (#2011 review). Only inside withAuthLock.
 */
function settleSide(base: Side, rules: Entry[], flush: (path: string) => void, flushDir: (dir: string) => void = syncFolder): void {
  if (rules.length) {
    writeSide({ ...base, rules }, flush);
    return;
  }
  rmSync(workspacesDowngradePath(), { force: true });
  try {
    flushDir(dirname(workspacesDowngradePath()));
  } catch (e) {
    throw new Error("the saved rules were removed, but the removal could not be confirmed on disk", { cause: e });
  }
}

/**
 * Takes the `review_rules` of every workspace out of config.yaml, after they are saved (and flushed) in the side file. Writes
 * nothing when there are none. Merges into an existing side file; a saved entry that differs from the current text is never
 * overwritten (it throws, and nothing is written). Throws, with config.yaml unchanged, when the side file cannot be saved or
 * config.yaml changed while the command ran.
 */
export function prepareWorkspacesDowngrade(deps: WorkspacesDowngradeDeps = {}): WorkspacesDowngradeResult {
  const read = deps.read ?? (() => readConfigText());
  const write = deps.write ?? ((t: string) => writeConfigFile(CONFIG_PATH(), t));
  const flush = deps.flush ?? flushPath;
  return withAuthLock(() => {
    const text = read();
    const cfg = parseSafe(text);
    const side = readSide();
    const plugins = cfg.plugins.length > 0;
    const found = cfg.workspaces.filter((w) => w.review_rules !== undefined);
    if (!found.length) {
      if (!side.rules.length) return { taken: [], saved: 0, durable: true, plugins };
      // a retry after a config.yaml write that was not confirmed: the saved rules stay until config.yaml is on disk
      return { taken: [], saved: side.rules.length, durable: confirmed(() => flush(CONFIG_PATH())), plugins };
    }

    const rules = [...side.rules];
    for (const w of found) {
      const text0 = w.review_rules ?? "";
      const had = rules.find((e) => e.id === w.id);
      if (!had) rules.push({ id: w.id, review_rules: text0 });
      else if (had.review_rules !== text0) {
        throw new Error(`the side file has other review rules for the workspace ${w.id}: run scf workspaces downgrade-undo (or --discard ${w.id}) first; nothing was changed`);
      }
    }

    // 1. the side file, on disk (an existing one too: it may not be flushed yet), 2. config.yaml
    const merged: Side = { ...side, prepared: hasSide() ? side.prepared : (deps.now ?? new Date()).toISOString(), rules };
    if (rules.length !== side.rules.length || !hasSide()) writeSide(merged, flush);
    else flush(workspacesDowngradePath());

    const tree = storedConfigTree(text);
    const inTree = treeWorkspaces(tree);
    for (const w of found) delete inTree.get(w.id)?.review_rules;
    const out = editSafe(text, tree);
    if (read() !== text) throw new Error("config.yaml changed while the command ran; run it again");
    const durable = write(out);
    return { taken: found.map((w) => w.id), saved: rules.length, durable, plugins };
  });
}

/**
 * Puts the saved rules back. Nothing is overwritten: an entry is skipped, and stays in the side file, when its workspace is not in
 * config.yaml any more or has other rules now. Entries leave the side file only when config.yaml is confirmed on disk.
 */
export function undoWorkspacesDowngrade(deps: Pick<WorkspacesDowngradeDeps, "read" | "write" | "flush" | "flushDir"> = {}): WorkspacesUndoResult {
  const read = deps.read ?? (() => readConfigText());
  const write = deps.write ?? ((t: string) => writeConfigFile(CONFIG_PATH(), t));
  const flush = deps.flush ?? flushPath;
  return withAuthLock(() => {
    const result: WorkspacesUndoResult = { none: false, restored: [], skipped: [], durable: true };
    if (!hasSide()) return { ...result, none: true };
    const text = read();
    const cfg = parseSafe(text);
    const side = readSide();
    const tree = storedConfigTree(text);
    const inTree = treeWorkspaces(tree);

    const keep: Entry[] = [];
    const placed: string[] = [];
    const already: string[] = [];
    for (const e of side.rules) {
      const ws = cfg.workspaces.find((w) => w.id === e.id);
      const target = inTree.get(e.id);
      if (!ws || !target) {
        keep.push(e);
        result.skipped.push({ id: e.id, why: "the workspace is not in config.yaml any more" });
      } else if (ws.review_rules === e.review_rules) already.push(e.id);
      else if (ws.review_rules !== undefined) {
        keep.push(e);
        result.skipped.push({ id: e.id, why: "config.yaml has other review rules for this workspace now" });
      } else {
        target.review_rules = e.review_rules;
        placed.push(e.id);
      }
    }

    // 1. config.yaml, confirmed on disk, 2. the side file (a stop in between: the next run sees the entries as restored already)
    if (placed.length) {
      const out = editSafe(text, tree);
      if (read() !== text) throw new Error("config.yaml changed while the command ran; run it again");
      result.durable = write(out);
    } else if (already.length) {
      try {
        flush(CONFIG_PATH());
      } catch {
        result.durable = false;
      }
    }
    result.restored = [...already, ...placed];
    if (!result.durable) return result; // the saved entries stay until a run can confirm config.yaml
    if (keep.length !== side.rules.length || !keep.length) settleSide(side, keep, flush, deps.flushDir ?? syncFolder);
    return result;
  });
}

/** Drops the entry of one workspace from the side file. Throws when there is none. */
export function discardWorkspacesDowngradeEntry(id: string, flushDir: (dir: string) => void = syncFolder): void {
  withAuthLock(() => {
    if (!hasSide()) throw new Error("no workspace downgrade is prepared");
    const side = readSide();
    const rules = side.rules.filter((e) => e.id !== id);
    if (rules.length === side.rules.length) throw new Error(`no entry for the workspace ${id}`);
    settleSide(side, rules, flushPath, flushDir);
  });
}

/** The hint for the start lines while the side file exists; undefined when there is none. Never throws. */
export function workspacesDowngradeHint(): string | undefined {
  try {
    if (!hasSide()) return undefined;
    const n = readSide().rules.length;
    return `config.yaml is prepared for an older version and ${n} workspace review rule${n === 1 ? " is" : "s are"} saved aside; run: scf workspaces downgrade-undo`;
  } catch {
    return "config.yaml is prepared for an older version; run: scf workspaces downgrade-undo";
  }
}

export const WORKSPACES_USAGE = `usage: scf workspaces downgrade                          Prepare config.yaml for the version before team review rules; saves the review_rules of every workspace
       scf workspaces downgrade-undo [--discard <id>]    Put them back after the upgrade; --discard drops one entry that cannot be restored`;

const ALLOWED: Record<string, string[]> = { downgrade: [], "downgrade-undo": ["discard"] };
const syntax = (why: string) => new Error(`${why}\n${WORKSPACES_USAGE}`);

/** `scf workspaces downgrade` and `scf workspaces downgrade-undo`. The syntax is checked before any file is read. Exit code 1 when entries were skipped or not confirmed on disk. */
export async function workspacesCommand(args: { positionals: string[]; values: Record<string, unknown> }, io: Pick<UserIo, "out">): Promise<number> {
  const [sub, ...operands] = args.positionals;
  const allowed = sub && Object.hasOwn(ALLOWED, sub) ? ALLOWED[sub] : undefined;
  if (!sub || !allowed) throw new Error(WORKSPACES_USAGE);
  for (const [k, v] of Object.entries(args.values)) {
    if (v !== undefined && !allowed.includes(k)) throw syntax(`scf workspaces ${sub}: unexpected option --${k}`);
  }
  if (operands.length) throw syntax(`scf workspaces ${sub}: takes no operands`);
  const discard = args.values.discard;
  if (discard !== undefined && !validWorkspaceId(discard)) throw syntax("scf workspaces downgrade-undo: --discard needs a workspace id (lower-case letters, digits and -)");

  if (sub === "downgrade") {
    const r = prepareWorkspacesDowngrade();
    if (r.plugins) io.out("config.yaml loads plugins: if one supplies the workspaces, make its list() leave out review_rules before you go back (see PLUGIN_API.md, Workspaces, \"Going back to an older version\")");
    for (const id of r.taken) io.out(`took out review_rules of the workspace ${id}`);
    if (!r.durable) {
      io.out(`config.yaml: ${CONFIG_NOT_DURABLE}. The saved rules are kept; run the command again to confirm it.`);
      return 1;
    }
    if (!r.taken.length && !r.saved) {
      io.out("no workspace has review_rules: config.yaml is readable by the older version; nothing was changed");
      return 0;
    }
    if (!r.taken.length) io.out("config.yaml has no review_rules now; the saved rules stay in the side file until the undo");
    io.out("config.yaml can be read by the older version now. Stop the server before you start the older version.");
    io.out("When back on this version, run: scf workspaces downgrade-undo");
    return 0;
  }
  if (typeof discard === "string") {
    discardWorkspacesDowngradeEntry(discard);
    io.out(`discarded the entry of the workspace ${discard}`);
    return 0;
  }
  const r = undoWorkspacesDowngrade();
  if (r.none) {
    io.out("no workspace downgrade is prepared: nothing to undo");
    return 0;
  }
  for (const id of r.restored) io.out(`put back review_rules of the workspace ${id}`);
  for (const s of r.skipped) io.out(`skipped ${s.id}: ${s.why} (to give up this entry: scf workspaces downgrade-undo --discard ${s.id})`);
  if (!r.durable) io.out(`config.yaml: ${CONFIG_NOT_DURABLE}. The saved entries are kept; run the command again.`);
  return r.skipped.length || !r.durable ? 1 : 0;
}
