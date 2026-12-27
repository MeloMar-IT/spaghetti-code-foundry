import { statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { localRepoName } from "../auth/local-name.js";
import { githubKey, githubNameOf } from "../auth/repo-url.js";
import { GO_STATE } from "../stories/story-file.js";
import { authLockHeld, dataHome, readJsonFile, withAuthLock, writeJsonFile } from "../auth/store.js";
import { watcherChanges } from "../auth/audit-changes.js";
import { previewHash, type ChangeActor, type WatcherPreview } from "./watcher-preview.js";
import { problemsSummary, validateWatcherSettings, type DescribeVars, type WatcherProblem } from "./watcher-settings.js";
import type { SettingsRules } from "./settings-rules.js";
import { entryKey, findSettingBackup, planUndo, settleBackups, shownSettingBackups, withBackupLocked, type BackupMeta, type EntryReader, type SettingBackup } from "./setting-backups.js";
import { RepoWatcherSchema, type RepoWatcherOptions, type WatcherConfig } from "../config.js";
import { downgradeWatcherProblem, newerWatcherKeys } from "./watchers-newer.js";

/**
 * The watchers that belong to a repository connection: `repo-watchers.json` in the data folder,
 * `{ version: 1, watchers: [{ repoId, …options }] }`. The options are those of a watcher in config.yaml, except
 * `github_repo` and `owner` (they come from the repository record) and source "monitor". An entry may also hold `repoName`:
 * the spelling of the GitHub name the watcher had in config.yaml when it differs from the repository's lower-case name
 * (status comments and run history match on it).
 * This module does not import src/auth/repos.ts (import cycle); the API layer checks that the repository exists.
 */

export const repoWatchersPath = () => join(dataHome(), "repo-watchers.json");

export type RepoWatcherErrorCode = "bad-watcher" | "duplicate" | "not-found" | "stale";
export const STALE_WATCHER = "the watcher or the change is not the one the preview showed; look at the preview again";

export class RepoWatcherError extends Error {
  constructor(public code: RepoWatcherErrorCode, message: string, public problems?: WatcherProblem[]) {
    super(message);
    this.name = "RepoWatcherError";
  }
}

export type StoredWatcher = RepoWatcherOptions & { repoId: string; repoName?: string };

const RepoNameSchema = z.string().regex(/^[\w.-]+\/[\w.-]+$/);

const EntrySchema = z
  .object({ repoId: z.uuid() })
  .passthrough()
  .transform((e, ctx): StoredWatcher => {
    const { repoId, repoName, ...rest } = e;
    const r = RepoWatcherSchema.safeParse(rest);
    const name = repoName === undefined ? undefined : RepoNameSchema.safeParse(repoName);
    if (!r.success || (name && !name.success)) {
      ctx.addIssue({ code: "custom", message: "invalid" });
      return z.NEVER;
    }
    return { repoId, ...r.data, ...(name?.success ? { repoName: name.data } : {}) };
  });

const FileSchema = z
  .object({ version: z.literal(1), watchers: z.array(EntrySchema) })
  .strict()
  .refine((f) => new Set(f.watchers.map((w) => w.id)).size === f.watchers.length, { message: "an id is used twice", path: ["watchers"] });

const read = (): StoredWatcher[] => readJsonFile(repoWatchersPath(), FileSchema, { version: 1 as const, watchers: [] }).watchers;
const save = (watchers: StoredWatcher[]) => writeJsonFile(repoWatchersPath(), { version: 1, watchers });

/** All stored watchers. Throws a StoreError when the file cannot be read. */
export const listRepoWatchers = (): StoredWatcher[] => read();

const bad = (message: string) => new RepoWatcherError("bad-watcher", message);
const notFound = () => new RepoWatcherError("not-found", "no such watcher");
const dup = (id: string) => new RepoWatcherError("duplicate", `a watcher with the id "${id}" exists already; choose another id`);

export type { DescribeVars };

/** The problem of a list of reference repositories (without the option's name), or undefined when it may be used (#878). */
export type ReferenceCheck = (names: string[]) => string | undefined;

/** A sentence (starting with the option's name) when a watcher with these options needs GitHub, so a local repository cannot have it. */
export function localWatcherProblem(o: { source: string; release_build?: boolean; pause_while_pr_open?: string }): string | undefined {
  if (o.source === "pr-feedback") return "source: a local project has no pull requests, so it cannot have a watcher for review comments";
  if (o.source === "pr-review") return "source: a local project has no pull requests, so it cannot have a watcher that reviews them";
  if (o.source === "ci-failures") return "source: a local project has no GitHub CI, so it cannot have a watcher for CI failures";
  if (o.release_build) return "release_build: a local project has no GitHub releases, so it cannot build release files";
  if (o.pause_while_pr_open) return "pause_while_pr_open: a local project has no pull requests";
  return undefined;
}

export type WatcherChangeRequest = { kind: "add"; input: unknown } | { kind: "change"; id: string; patch: unknown };

export interface WatcherChangeOptions {
  /** Ids that exist elsewhere (config.yaml); an id is unique on the whole install. Only used by an add. */
  taken?: string[];
  /** Only used by an add. */
  repoName?: string;
  /** Turns on the variable check. */
  describe?: DescribeVars;
  /** The rules between settings. */
  rules?: SettingsRules;
  /** Refuses options that need GitHub. */
  local?: boolean;
  references?: ReferenceCheck;
  /** Why the flow of the watcher cannot be loaded, or undefined. Checked when the flow, source or vars are named, and for an add. */
  flowError?: (w: { flow: string; source: string }) => string | undefined;
  actor?: ChangeActor;
  /** The `shown` of a preview: a save is refused when the change is not that one any more. */
  shown?: string;
  /** Who changes it and why: the change is then saved with a backup (see setting-backups.ts). */
  backup?: BackupMeta;
}

interface WatcherPlan {
  preview: WatcherPreview;
  /** The error a save throws; undefined when it may be saved. */
  refusal?: RepoWatcherError;
  /** The watcher to save; present when the options parse. */
  watcher?: StoredWatcher;
  /** The place of the changed watcher in the list; -1 for an add. */
  at: number;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The options a request asks for. For a change: the stored watcher with the patch over it (`null` removes an option). */
function requested(all: StoredWatcher[], repoId: string, request: WatcherChangeRequest) {
  if (request.kind === "add") return { at: -1, before: null, repoName: undefined, input: request.input, named: undefined };
  const { id, patch } = request;
  if (!isObject(patch)) throw bad("the change must be an object");
  if ("id" in patch && patch.id !== id) throw bad("the id of a watcher cannot be changed");
  const at = all.findIndex((w) => w.id === id && w.repoId === repoId);
  if (at < 0) throw notFound();
  const { repoId: _r, repoName, ...current } = all[at]!;
  const input: Record<string, unknown> = { ...current };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete input[k];
    else input[k] = v;
  }
  return { at, before: current as Record<string, unknown>, repoName, input, named: Object.keys(patch) };
}

/** The problems of options that parse, each with the error a save throws for it. */
function otherRefusals(all: StoredWatcher[], request: WatcherChangeRequest, options: RepoWatcherOptions, named: string[] | undefined, opts: WatcherChangeOptions) {
  // `error` is set when a save without a preview is refused too; a problem without one only keeps the preview from offering a save
  const out: { problem: WatcherProblem; error?: RepoWatcherError }[] = [];
  const local = opts.local ? localWatcherProblem(options) : undefined;
  if (local) out.push({ problem: { path: "", message: local }, error: bad(local) });
  // A flow that cannot be loaded leaves its variables and rules unchecked. The preview then has no `shown`, so a confirmed save
  // is refused as stale; a save without one is not refused, as before (existing clients save such watchers, #878's API tests).
  // Disabling an existing watcher is the one change that is always allowed: it is how a broken watcher is switched off.
  // Every other preview (enabling included) reports the flow.
  const disabling = request.kind === "change" && named?.length === 1 && named[0] === "enabled" && options.enabled === false;
  const flowWhy = opts.flowError && !disabling ? opts.flowError(options) : undefined;
  if (flowWhy) out.push({ problem: { path: "flow", message: flowWhy } });
  const names = options.reference_repos;
  const asked = !named || named.includes("reference_repos");
  const reference = asked && names?.length ? opts.references?.(names) : undefined;
  if (reference) out.push({ problem: { path: "reference_repos", message: reference }, error: bad(`reference_repos: ${reference}`) });
  // While repo-watchers.json is prepared for an older version, nothing that brings in what that version rejects may be saved.
  // A change counts only for what its patch sets (a leftover watcher may still be disabled or have an option removed).
  const brings = request.kind === "add" ? options : Object.fromEntries(Object.entries(isObject(request.patch) ? request.patch : {}).filter(([, v]) => v !== null));
  const prepared = downgradeWatcherProblem(brings);
  if (prepared) out.push({ problem: { path: newerWatcherKeys(brings)[0] ?? "", message: prepared }, error: bad(prepared) });
  if (request.kind === "add" && (all.some((w) => w.id === options.id) || (opts.taken ?? []).includes(options.id))) {
    const error = dup(options.id);
    out.push({ problem: { path: "id", message: error.message }, error });
  }
  return out;
}

/** The id a request is about, also when its options do not parse; "" when an add has none. */
function requestedId(request: WatcherChangeRequest): string {
  if (request.kind === "change") return request.id;
  return isObject(request.input) && typeof request.input.id === "string" ? request.input.id : "";
}

/**
 * What an add or a change does to the list `all`, with every problem. Writes nothing and takes no lock. The preview and
 * the save both use it, so nothing is saved that does not pass the preview. With `describe` or `rules`, a change that names
 * vars, flow or source is checked; one that only enables or disables is not.
 */
function planWatcherChange(all: StoredWatcher[], repoId: string, request: WatcherChangeRequest, opts: WatcherChangeOptions): WatcherPlan {
  const { at, before, repoName, input, named } = requested(all, repoId, request);
  const checked = validateWatcherSettings(input, "repo", { describe: opts.describe, rules: opts.rules, named });
  const options = checked.ok ? checked.watcher : undefined;
  const others = options ? otherRefusals(all, request, options, named, opts) : [];
  const problems = checked.ok ? others.map((o) => o.problem) : checked.problems;
  const refusal = checked.ok ? others.find((o) => o.error)?.error : new RepoWatcherError("bad-watcher", problemsSummary(checked.problems), checked.problems);

  const after: Record<string, unknown> | null = options ?? null;
  const id = options?.id ?? requestedId(request);
  const old = before ?? {};
  const changed = after ? [...new Set([...Object.keys(old), ...Object.keys(after)])].filter((k) => JSON.stringify(old[k]) !== JSON.stringify(after[k])) : [];
  const ok = problems.length === 0;
  const preview: WatcherPreview = {
    action: request.kind, repoId, id, actor: opts.actor ?? "person", before, after, changed,
    diff: after ? watcherChanges(old, after, Number.POSITIVE_INFINITY) : [],
    problems, ok, ...(ok && after ? { shown: previewHash(repoId, id, before, after) } : {}),
  };
  const name = repoName ?? (request.kind === "add" ? opts.repoName : undefined);
  const watcher = options ? { repoId, ...options, ...(name ? { repoName: name } : {}) } : undefined;
  return { preview, refusal, watcher, at };
}

/** What adding or changing a watcher would do. Writes nothing. Throws for an unknown watcher or a change that is none. */
export function previewRepoWatcher(repoId: string, request: WatcherChangeRequest, opts: WatcherChangeOptions = {}): WatcherPreview {
  return planWatcherChange(read(), repoId, request, opts).preview;
}

/** The watcher to save; throws when the plan may not be saved. */
function checkPlan(plan: WatcherPlan, shown: string | undefined): StoredWatcher {
  if (shown !== undefined && shown !== plan.preview.shown) throw new RepoWatcherError("stale", STALE_WATCHER);
  if (plan.refusal || !plan.watcher) throw plan.refusal ?? bad("the watcher is not valid");
  return plan.watcher;
}

/** Adds a watcher. */
export function addRepoWatcher(repoId: string, input: unknown, opts: WatcherChangeOptions = {}): StoredWatcher {
  return withAuthLock(() => {
    const all = read();
    settleFirst(all);
    const w = checkPlan(planWatcherChange(all, repoId, { kind: "add", input }, opts), opts.shown);
    const write = () => save([...all, w]);
    if (opts.backup) withBackupLocked({ meta: opts.backup, action: "add", repoId, watcherId: w.id, before: null, after: w, entryOf: entriesOf(all) }, write);
    else write();
    return w;
  });
}

/** Changes a watcher: a value sets, `null` removes an option. The id cannot change. `changed` names the options that differ. */
export function updateRepoWatcher(repoId: string, id: string, patch: unknown, opts: WatcherChangeOptions = {}): { watcher: StoredWatcher; changed: string[]; before: Record<string, unknown>; after: Record<string, unknown>; backupId?: string } {
  return withAuthLock(() => {
    const all = read();
    settleFirst(all);
    const plan = planWatcherChange(all, repoId, { kind: "change", id, patch }, opts);
    const watcher = checkPlan(plan, opts.shown);
    const { changed, before, after } = plan.preview;
    let backupId: string | undefined;
    if (changed.length) {
      const old = all[plan.at]!;
      const write = () => save(all.map((w, i) => (i === plan.at ? watcher : w)));
      if (opts.backup) backupId = withBackupLocked({ meta: opts.backup, action: "change", repoId, watcherId: id, before: old, after: watcher, entryOf: entriesOf(all) }, write).backup.id;
      else write();
    }
    return { watcher, changed, before: before!, after: after!, ...(backupId ? { backupId } : {}) };
  });
}

/** Removes one watcher. */
export function removeRepoWatcher(repoId: string, id: string, backup?: BackupMeta): StoredWatcher {
  return withAuthLock(() => {
    const all = read();
    settleFirst(all);
    const found = all.find((w) => w.id === id && w.repoId === repoId);
    if (!found) throw notFound();
    const write = () => save(all.filter((w) => w !== found));
    if (backup) withBackupLocked({ meta: backup, action: "remove", repoId, watcherId: id, before: found, after: null, entryOf: entriesOf(all) }, write);
    else write();
    return found;
  });
}

const parseEntry = (v: unknown): StoredWatcher | undefined => {
  const r = EntrySchema.safeParse(v);
  return r.success ? r.data : undefined;
};

/** The stored watcher an entry of the file is, or undefined when it does not parse (for `scf watchers downgrade-undo`). */
export const parseStoredWatcher = parseEntry;

/**
 * The stored watchers and their save, for a caller that holds the auth lock (it throws when it does not). Pending setting backups
 * are completed first, so the watcher file is not written over an unfinished change.
 */
export function repoWatchersLocked(): { all: StoredWatcher[]; save: (next: StoredWatcher[]) => void } {
  if (!authLockHeld()) throw new Error("repoWatchersLocked must run inside withAuthLock");
  const all = read();
  settleFirst(all);
  return { all, save };
}

/** The stored entry of a watcher in `all` by its `entryKey` (a hash of repository and id), for the backup settling. */
const entriesOf = (all: readonly StoredWatcher[]): EntryReader => {
  const byKey = new Map(all.map((w) => [entryKey(w.repoId, w.id), w] as const));
  return (key) => byKey.get(key);
};

/**
 * Completes the pending backups of an interrupted change before the watcher file is changed again, so no later write can leave a
 * completed change without its history. It throws when the backups cannot be read or written: the watcher file is then not changed.
 * Without a backups file it does nothing.
 */
function settleFirst(all: readonly StoredWatcher[]): void {
  settleBackups(entriesOf(all));
}

/** The stored watchers as a lookup, for listing the backups (reads the file once). Throws a StoreError when it cannot be read. */
export function storedEntryOf(): EntryReader {
  return entriesOf(read());
}

/** Why a change cannot be undone now (a plain sentence), or undefined. Reads the stored watchers and the backups once. `taken` holds ids used elsewhere. */
export function undoProblems(taken: readonly string[] = []): (b: SettingBackup) => string | undefined {
  const all = read();
  const history = shownSettingBackups(entriesOf(all));
  return (b) => {
    try {
      const plan = planUndo(all, b, history, parseEntry, taken);
      return plan.restored ? downgradeWatcherProblem(plan.restored) : undefined;
    } catch (e) {
      if (e instanceof Error && e.name === "SettingBackupError") return e.message;
      throw e;
    }
  };
}

export interface UndoResult {
  /** The change that was undone. */
  backup: SettingBackup;
  /** The backup of the undo. */
  undo: SettingBackup;
  before: StoredWatcher | null;
  after: StoredWatcher | null;
}

/**
 * Puts the watcher back to its value before the change of backup `backupId`, and keeps a backup of the undo. Throws a
 * SettingBackupError when the undo is refused (nothing is written then). The caller checks that the repository still exists.
 */
export function undoWatcherChange(backupId: string, meta: BackupMeta, taken: readonly string[] = []): UndoResult {
  return withAuthLock(() => {
    const all = read();
    const { shown: history } = settleBackups(entriesOf(all));
    const b = findSettingBackup(backupId, history);
    const plan = planUndo(all, b, history, parseEntry, taken);
    const prepared = plan.restored ? downgradeWatcherProblem(plan.restored) : undefined;
    if (prepared) throw bad(prepared);
    const { backup } = withBackupLocked(
      { meta, action: "undo", repoId: b.repoId, watcherId: b.watcherId, before: plan.replaced, after: plan.restored, undoOf: b.id, entryOf: entriesOf(all) },
      () => save(plan.next),
    );
    return { backup: b, undo: backup, before: plan.replaced, after: plan.restored };
  });
}

/**
 * Gives the watchers of one repository to another (same ids and options; a local-name `repoName` is dropped). With `label`, an
 * issues watcher gets that label. Writes nothing when there is nothing to change; returns the moved watchers as they are now.
 */
export function moveRepoWatchers(fromRepoId: string, toRepoId: string, label?: string): StoredWatcher[] {
  return withAuthLock(() => {
    const all = read();
    settleFirst(all);
    const moved: StoredWatcher[] = [];
    const next = all.map((w) => {
      if (w.repoId !== fromRepoId) return w;
      const { repoName: _n, ...rest } = w;
      const m: StoredWatcher = { ...rest, repoId: toRepoId, ...(label !== undefined && w.source === "issues" ? { label } : {}) };
      moved.push(m);
      return m;
    });
    if (moved.length) save(next);
    return moved;
  });
}

/** Removes the watchers of these repositories and returns them. Writes nothing when there are none. */
export function removeWatchersOfRepos(repoIds: string[]): StoredWatcher[] {
  if (!repoIds.length) return [];
  return withAuthLock(() => {
    const all = read();
    settleFirst(all);
    const gone = all.filter((w) => repoIds.includes(w.repoId));
    if (gone.length) save(all.filter((w) => !repoIds.includes(w.repoId)));
    return gone;
  });
}

/**
 * Like removeWatchersOfRepos, for a caller that holds the auth lock (and throws when it does not). `undo()` writes the
 * old list back (a no-op when nothing was removed), for a caller whose next write fails.
 */
export function removeWatchersOfReposLocked(repoIds: string[]): { gone: StoredWatcher[]; undo: () => void } {
  if (!authLockHeld()) throw new Error("removeWatchersOfReposLocked must run inside withAuthLock");
  if (!repoIds.length) return { gone: [], undo: () => {} };
  const all = read();
  settleFirst(all);
  const gone = all.filter((w) => repoIds.includes(w.repoId));
  if (!gone.length) return { gone, undo: () => {} };
  save(all.filter((w) => !repoIds.includes(w.repoId)));
  return { gone, undo: () => save(all) };
}

/**
 * Removes the watchers whose repository is not in the list `repoIds` returns, and returns them. `repoIds` is not called
 * for an empty store, and nothing is written when there is no leftover. A file that cannot be read throws a StoreError.
 */
export function removeOrphanWatchers(repoIds: () => string[]): StoredWatcher[] {
  return withAuthLock(() => {
    const all = read();
    if (!all.length) return [];
    settleFirst(all);
    const known = new Set(repoIds());
    const gone = all.filter((w) => !known.has(w.repoId));
    if (gone.length) save(all.filter((w) => known.has(w.repoId)));
    return gone;
  });
}

/** The modification time of the file (0 when there is none); a cheap way to see that nothing was written. */
export const repoWatchersMtime = (): number => {
  try {
    return statSync(repoWatchersPath()).mtimeMs;
  } catch {
    return 0;
  }
};

// ---- who may have a watcher, and what runs ----------------------------------------------------------

interface RepoLike {
  id?: string;
  url: string;
  method: string;
  owner: string;
}
interface UserLike {
  email: string;
  role: string;
  status: string;
}

/** A sentence when a repository cannot have a watcher; undefined when it can. */
export function watcherRepoProblem(rec: RepoLike, owner: UserLike | undefined): string | undefined {
  if (rec.method === "local") {
    if (!owner) return "the owner of this repository is not an account any more";
    return owner.role === "admin" ? undefined : "a watcher on a local repository needs an owner who is an admin";
  }
  if (githubNameOf(rec.url) === undefined) return "a watcher needs a GitHub repository";
  if (rec.method === "ssh-deploy-key" || rec.method === "https-token") {
    return "this repository's sign-in cannot call the GitHub API; use a GitHub token, the GitHub App, or the server's own access";
  }
  if (!owner) return "the owner of this repository is not an account any more";
  if (rec.method === "none" && owner.role !== "admin") return 'a watcher on a repository with the server\'s own access ("none") needs an owner who is an admin';
  return undefined;
}

/** The problem of a watcher whose owner is blocked; the words of the "paused" state. */
export const OWNER_BLOCKED = "paused: the owner is blocked";

export interface BlockedWatcher extends Omit<WatcherConfig, "github_repo" | "owner"> {
  github_repo: string;
  owner?: string;
  repoId: string;
  /** Why it cannot run. */
  problem: string;
  /** True when it waits only because its owner is blocked (it starts again on unblock). */
  paused?: true;
}

/** Splits the stored watchers into the ones that can run (as `WatcherConfig`) and the ones that cannot (with their problem). Every watcher is in exactly one list. */
export function effectiveRepoWatchers(
  stored: StoredWatcher[],
  getRepo: (id: string) => (RepoLike & { id: string }) | undefined,
  getUser: (id: string) => UserLike | undefined,
  /** Ids that config.yaml uses: a stored watcher with one of them cannot run (the file's watcher keeps the id). */
  taken: string[] = [],
): { runnable: WatcherConfig[]; blocked: BlockedWatcher[] } {
  const runnable: WatcherConfig[] = [];
  const blocked: BlockedWatcher[] = [];
  for (const { repoName, ...w } of stored) {
    const rec = getRepo(w.repoId);
    if (taken.includes(w.id)) {
      blocked.push({ ...w, github_repo: (rec && githubNameOf(rec.url)) || "", problem: "this watcher's id is used by another watcher in config.yaml; change the id or delete the watcher" });
      continue;
    }
    if (!rec) {
      blocked.push({ ...w, github_repo: "", problem: "this watcher's repository is not connected any more; delete the watcher" });
      continue;
    }
    const owner = getUser(rec.owner);
    const local = rec.method === "local";
    const lower = local ? localRepoName({ id: rec.id, url: rec.url }) : (githubNameOf(rec.url) ?? "");
    // the spelling the watcher had in config.yaml, when it names this repository
    const github_repo = !local && repoName && githubKey(repoName) === `github.com/${lower}` ? repoName : lower;
    if (owner && owner.status !== "active") {
      // a blocked owner wins over the other problems of the repository; the watcher starts again on unblock
      blocked.push({ ...w, github_repo, owner: owner.email, problem: OWNER_BLOCKED, paused: true });
      continue;
    }
    const problem = watcherRepoProblem(rec, owner) ?? (local ? localWatcherProblem(w) : undefined);
    if (problem || !owner) {
      blocked.push({ ...w, github_repo, owner: owner?.email, problem: problem ?? "the owner of this repository is not an account any more" });
    } else runnable.push({ ...w, github_repo, ...(local ? { label: GO_STATE } : {}), owner: owner.email, ownerId: rec.owner });
  }
  return { runnable, blocked };
}

/** A sentence when a new config.yaml adds or changes a watcher other than the monitor. One that is in the file unchanged still saves. */
export function fileWatcherProblem(next: WatcherConfig[], current: WatcherConfig[]): string | undefined {
  const had = new Set(current.map((w) => JSON.stringify(w)));
  for (const w of next) {
    if (w.source !== "monitor" && !had.has(JSON.stringify(w))) {
      return `watcher "${w.id}": watchers other than the monitor are not kept in config.yaml any more; add or change it on the Watchers page`;
    }
  }
  return undefined;
}

/**
 * A sentence when the watcher ids of a new config.yaml are not unique on the install. Only what is new counts: a duplicate
 * the file already had, or a stored id that the file already shared, still saves.
 */
export function configIdProblem(next: { id: string }[], current: { id: string }[], stored: { id: string }[]): string | undefined {
  const count = (list: { id: string }[], id: string) => list.filter((w) => w.id === id).length;
  const storedIds = new Set(stored.map((w) => w.id));
  for (const w of next) {
    if (count(next, w.id) > 1 && count(current, w.id) < 2) return `the watcher id "${w.id}" is used twice; ids must be different`;
    if (storedIds.has(w.id) && count(current, w.id) === 0) return `the watcher id "${w.id}" is used by a watcher of a repository; choose another id`;
  }
  return undefined;
}
