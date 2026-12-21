import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { RunIndex } from "../engine/run-index.js";
import { allRunsDirsAsync, listRunsDirsAsync, runFile, runsArchiveDir, runsArchiveInAsync, WORKSPACES_DIR, type RunSummary } from "../engine/state.js";
import { DEFAULT_WORKSPACE, validWorkspaceId } from "../workspaces/list.js";
import { readHeal } from "../help/self-heal.js";
import { askedRuns, finishedByOlderVersion, healingFigures, healingOf, healingRunOf, healingRunOfBrief, healingRunOfRecord, healingWellFormed, hasOpenCase, inheritedHealing, settled, storyKeyOf, type HealedBy, type HealingFigures, type HealingRun, type RunHealing } from "./healing.js";

/**
 * The runs the figures and a new run look at (#1568): the listed ones plus the recent ones of runs-archive. Read without
 * blocking the event loop, in batches (#1653): the archive can hold many runs. The whole read is bounded by a deadline.
 * A read that outlives its deadline goes on, so each part of it runs at most once at a time per runs directory (#1666):
 * the scan of the active runs folders, the pass of the run index and the scan of the archive.
 */

/** A run.json not written for this long holds nothing that is in a window. */
const RECENT_MS = 35 * 86_400_000;
/** An archived run that was too old is looked at again after this long. */
const OLD_RECHECK_MS = 3_600_000;
/** Files read at once; the event loop gets a turn after each batch. */
const BATCH = 64;
/** How long a caller waits for the whole history read by default. */
const READ_WAIT_MS = 10_000;
/** Read again only when the file changed. */
const cache = new Map<string, { stamp: string; run?: HealingRun }>();
/** Archived run.json files that were too old, and when that was seen. */
const old = new Map<string, number>();

export interface HistoryOptions {
  /** An archive index up to this old is used as it is (default 0: scan now). */
  maxAgeMs?: number;
  /**
   * How long a caller waits for the whole read (default 10 s). 0: does not wait at all. A read that is not finished in time
   * goes on in the background; the caller gets the listed runs and the history counts as still being read.
   */
  waitMs?: number;
}

export interface HealingHistory {
  runs: HealingRun[];
  unreadable: number;
  /** The read was not finished in time: the history may miss runs. */
  stillReading?: true;
}

interface Part {
  runs: HealingRun[];
  unreadable: number;
}

/** A filesystem error that means "not there". Every other one means the history could not be read now. */
const isAbsent = (e: unknown): boolean => e instanceof Error && "code" in e && (e.code === "ENOENT" || e.code === "ENOTDIR");

async function namesIn(dir: string): Promise<string[] | "unreadable"> {
  try {
    return await readdir(dir);
  } catch (e) {
    return isAbsent(e) ? [] : "unreadable";
  }
}

/**
 * How many places `allRunsDirsAsync` and `runsArchiveInAsync` may have left out because they could not be looked at: both
 * skip them without saying so.
 */
async function hiddenFolders(runsDir: string): Promise<number> {
  let hidden = 0;
  const look = async (read: () => Promise<unknown>): Promise<void> => {
    try {
      await read();
    } catch (e) {
      if (!isAbsent(e)) hidden++;
    }
  };
  const container = join(dirname(runsDir), WORKSPACES_DIR);
  await look(async () => {
    await realpath(container);
    for (const d of await readdir(container, { withFileTypes: true })) {
      if (d.isDirectory() && validWorkspaceId(d.name) && d.name !== DEFAULT_WORKSPACE) await look(() => lstat(join(container, d.name, "runs")));
    }
  });
  await look(() => lstat(runsArchiveDir(runsDir)));
  return hidden;
}

type Found = HealingRun | "unreadable";

/** The run of one folder; "unreadable" for a damaged record or one that cannot be read now; undefined when there is none or it is old. */
async function readRecent(dir: string, now: Date, archived: boolean): Promise<Found | undefined> {
  const file = runFile(dir);
  if (archived) {
    const seenOld = old.get(file);
    if (seenOld !== undefined && now.getTime() >= seenOld && now.getTime() - seenOld < OLD_RECHECK_MS) return undefined;
  }
  let stamp: string;
  try {
    const st = await stat(file);
    if (st.mtimeMs < now.getTime() - RECENT_MS) {
      if (archived) old.set(file, now.getTime());
      return undefined;
    }
    old.delete(file);
    stamp = `${st.mtimeMs}:${st.size}`;
  } catch (e) {
    return isAbsent(e) ? undefined : "unreadable";
  }
  let hit = cache.get(file);
  if (hit?.stamp !== stamp) {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (e) {
      // not cached: the next look tries again
      return isAbsent(e) ? undefined : "unreadable";
    }
    try {
      hit = { stamp, run: healingRunOfRecord(JSON.parse(text)) };
    } catch {
      hit = { stamp };
    }
    cache.set(file, hit);
  }
  return hit.run ?? "unreadable";
}

/** Reads the runs `ids` of one runs folder that are not in `skip`, a batch at a time. */
async function readFolder(base: string, ids: readonly string[], now: Date, archived: boolean, skip: ReadonlySet<string>, take: (id: string, run: Found) => void): Promise<void> {
  for (let at = 0; at < ids.length; at += BATCH) {
    const batch = ids.slice(at, at + BATCH).filter((id) => !skip.has(id));
    const found = await Promise.all(batch.map(async (id) => ({ id, run: await readRecent(join(base, id), now, archived) })));
    for (const { id, run } of found) if (run !== undefined) take(id, run);
    await nextTurn();
  }
}

interface ActiveScan {
  runs: Map<string, Found>;
  /** The folders that could not be looked at or listed. */
  unreadable: number;
}

/** The recent runs of every active runs folder; on a duplicate id the first folder wins. Never rejects. */
async function scanActive(runsDir: string, now: Date): Promise<ActiveScan> {
  const runs = new Map<string, Found>();
  const seen = new Set<string>();
  let unreadable = 0;
  try {
    unreadable += await hiddenFolders(runsDir);
    for (const base of await allRunsDirsAsync(runsDir)) {
      const names = await namesIn(base);
      if (names === "unreadable") unreadable++;
      else
        await readFolder(base, names, now, false, seen, (id, run) => {
          seen.add(id);
          runs.set(id, run);
        });
    }
  } catch {
    unreadable++;
  }
  return { runs, unreadable };
}

/** The one scan of the active runs folders that may be at work on each runs directory. */
const actives = new Map<string, Promise<ActiveScan>>();

/** The scan that is at work, or a new one. Never rejects. */
function activeScan(runsDir: string, now: Date): Promise<ActiveScan> {
  let scan = actives.get(runsDir);
  if (!scan) {
    scan = scanActive(runsDir, now).finally(() => actives.delete(runsDir));
    actives.set(runsDir, scan);
  }
  return scan;
}

interface ArchiveIndex {
  at: number;
  runs: Map<string, Found>;
  /** 1 when the archive itself could not be listed. */
  unreadable: number;
}

/** The recent runs of each archive, and the one scan that may be at work on it. */
const archives = new Map<string, { index?: ArchiveIndex; scan?: Promise<ArchiveIndex> }>();

/** Never rejects. */
async function scanArchive(runsDir: string, now: Date): Promise<ArchiveIndex> {
  const runs = new Map<string, Found>();
  let unreadable = 0;
  try {
    const archive = await runsArchiveInAsync(runsDir);
    const names = archive ? await namesIn(archive) : [];
    if (names === "unreadable") unreadable++;
    else if (archive) await readFolder(archive, names, now, true, new Set(), (id, run) => runs.set(id, run));
  } catch {
    unreadable++;
  }
  return { at: Date.now(), runs, unreadable };
}

/** The index of the archive: a young one, the scan that is at work, or a new scan. Never rejects. */
function archiveIndex(runsDir: string, now: Date, o: HistoryOptions): Promise<ArchiveIndex> {
  let entry = archives.get(runsDir);
  if (!entry) archives.set(runsDir, (entry = {}));
  const e = entry;
  if (e.index && Date.now() - e.index.at < (o.maxAgeMs ?? 0)) return Promise.resolve(e.index);
  e.scan ??= scanArchive(runsDir, now).then((index) => {
    e.index = index;
    delete e.scan;
    return index;
  });
  return e.scan;
}

/** The run index of each runs directory, and the one pass that may be at work on it. It has no timer: a history read refreshes it. */
const indexes = new Map<string, { index: RunIndex; pass?: Promise<void>; built: boolean }>();

function indexOf(runsDir: string): { index: RunIndex; pass?: Promise<void>; built: boolean } {
  let entry = indexes.get(runsDir);
  if (!entry) indexes.set(runsDir, (entry = { index: new RunIndex(runsDir, { listDirs: listRunsDirsAsync }), built: false }));
  return entry;
}

/** Waits for the pass that is at work, or starts one. */
function refreshListed(runsDir: string): Promise<void> {
  const e = indexOf(runsDir);
  if (!e.pass) {
    const pass = e.built ? e.index.refresh() : e.index.build();
    e.built = true;
    e.pass = pass.finally(() => delete e.pass);
  }
  return e.pass;
}

/** The runs of the index after a refresh, without those the refresh could not confirm. Reads nothing. */
const listedRuns = (runsDir: string): HealingRun[] => indexOf(runsDir).index.confirmedBriefs().map(healingRunOfBrief);

/** The runs the caller already has, and the ones of them that cannot be read. Reads nothing. */
function listedPart(known: readonly HealingRun[]): Part {
  const runs: HealingRun[] = [];
  let unreadable = 0;
  // a listed run whose healing record is malformed is incomplete history, as an unreadable file is
  for (const r of known) {
    if (healingWellFormed(r.healing)) runs.push(r);
    else unreadable++;
  }
  return { runs, unreadable };
}

/** The whole read: the listed runs, the runs folders and the archive. Never rejects. */
async function readHistory(runsDir: string, known: readonly HealingRun[], listed: Part, now: Date, o: HistoryOptions): Promise<HealingHistory> {
  const runs = [...listed.runs];
  let unreadable = listed.unreadable;
  const seen = new Set(known.map((r) => r.runId));
  const take = (id: string, run: Found) => {
    if (seen.has(id)) return;
    seen.add(id);
    if (run === "unreadable") unreadable++;
    else runs.push(run);
  };
  try {
    const active = await activeScan(runsDir, now);
    unreadable += active.unreadable;
    for (const [id, run] of active.runs) take(id, run);
    const archive = await archiveIndex(runsDir, now, o);
    unreadable += archive.unreadable;
    for (const [id, run] of archive.runs) take(id, run);
  } catch {
    unreadable++; // the listed runs are still counted
  }
  return { runs, unreadable };
}

/**
 * The reads that callers still wait for, per runs directory. A read that outlives its callers' deadlines keeps its
 * continuations until it ends, so new callers stop joining once this many are pending (#1666 review).
 */
const MAX_PENDING_READS = 16;
const pending = new Map<string, number>();

/** How many reads of a runs directory have a caller still waiting for them (bounded by MAX_PENDING_READS). */
export function pendingReads(runsDir: string): number {
  return pending.get(runsDir) ?? 0;
}

/** Counts `work` as pending until it settles. */
function track(runsDir: string, work: Promise<HealingHistory>): Promise<HealingHistory> {
  pending.set(runsDir, pendingReads(runsDir) + 1);
  return work.finally(() => {
    const left = pendingReads(runsDir) - 1;
    if (left > 0) pending.set(runsDir, left);
    else pending.delete(runsDir);
  });
}

/**
 * Starts the read with `start` and waits for it up to `waitMs`. A read that is not finished by then goes on in the
 * background, and the caller gets `fallback` marked as still being read. When too many reads are pending, no new one
 * is started. Never rejects.
 */
async function bounded(runsDir: string, start: () => Promise<HealingHistory>, fallback: () => Part, o: HistoryOptions): Promise<HealingHistory> {
  const stillReading = (): HealingHistory => ({ ...fallback(), stillReading: true });
  if (pendingReads(runsDir) >= MAX_PENDING_READS) return stillReading();
  const safe = track(
    runsDir,
    Promise.resolve()
      .then(start)
      .catch((): HealingHistory => {
        const part = fallback();
        return { runs: part.runs, unreadable: part.unreadable + 1 };
      }),
  );
  const waitMs = o.waitMs ?? READ_WAIT_MS;
  if (waitMs <= 0) {
    // the read goes on, and what it finds serves the next caller that waits
    void safe;
    return stillReading();
  }
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((done) => {
    timer = setTimeout(() => done(undefined), waitMs);
  });
  try {
    return (await Promise.race([safe, late])) ?? stillReading();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `known` plus every recent run that is not in it (archived ones), and how many recent records cannot be read — a write
 * into a held run.json that stopped halfway leaves such a record. The read is bounded by `waitMs`. Never rejects.
 */
export async function healingHistory(runsDir: string, known: readonly HealingRun[], now: Date, o: HistoryOptions = {}): Promise<HealingHistory> {
  const listed = listedPart(known);
  return bounded(runsDir, () => readHistory(runsDir, known, listed, now, o), () => listed, o);
}

export async function healingReport(runsDir: string, known: readonly HealingRun[], now: Date, o: HistoryOptions = {}): Promise<HealingFigures> {
  const history = await healingHistory(runsDir, known, now, o);
  return healingFigures(history.runs, askedRuns(readHeal()), now, history.unreadable, history.stillReading === true);
}

/**
 * The history with the runs of the index as the listed ones. The refresh of the index is inside the deadline (#1666). A
 * caller that does not wait for it gets none of them: a cached entry may be of a record that is gone or damaged by now.
 */
function listed(runsDir: string, now: Date, o: HistoryOptions): Promise<HealingHistory> {
  let confirmed: readonly HealingRun[] = [];
  const start = () =>
    refreshListed(runsDir).then(() => {
      confirmed = listedRuns(runsDir);
      return readHistory(runsDir, confirmed, listedPart(confirmed), now, o);
    });
  return bounded(runsDir, start, () => listedPart(confirmed), o);
}

/**
 * The record a new run of a story starts with, when an earlier run of it left a case open. When none is seen but not all of
 * the history is known, the run keeps its starts as unlinked, for the figures to link later. `run.runId` is the new run
 * itself when it is saved already: it is not part of its own history. Never rejects.
 */
export async function healingForNewRun(runsDir: string, run: { flow: string; githubRepo?: string; issue?: string; runId?: string }, start: { at: string; by: HealedBy }, o: HistoryOptions = {}): Promise<RunHealing | undefined> {
  const story = storyKeyOf(run);
  if (!story) return undefined;
  const unlinked: RunHealing = { cases: [], unlinked: { starts: [start] } };
  try {
    const history = await listed(runsDir, new Date(start.at), o);
    const runs = history.runs.filter((r) => r.runId !== run.runId);
    const incomplete = history.unreadable > 0 || history.stillReading || runs.some((r) => storyKeyOf(r) === story && finishedByOlderVersion(r));
    return inheritedHealing(runs, story, start) ?? (incomplete ? unlinked : undefined);
  } catch {
    return unlinked;
  }
}

/** The record of a run that is resumed: its open case is closed first when a later run of the story closed it. Never rejects. */
export async function healingBeforeResume(runsDir: string, summary: RunSummary, now: string, o: HistoryOptions = {}): Promise<RunHealing | undefined> {
  const h = healingOf(summary.healing);
  if (!h || !hasOpenCase(h) || !storyKeyOf(healingRunOf(summary))) return h;
  try {
    return settled(h, (await listed(runsDir, new Date(now), o)).runs);
  } catch {
    return h;
  }
}
