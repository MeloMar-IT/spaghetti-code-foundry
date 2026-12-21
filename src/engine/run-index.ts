import { readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { listRunsDirs, dropIndexSlot, indexSlotOf, indexSlots, indexVersion, listAllRunIds, monitorSpentToday, readIndexSlot, readIndexSlotAsync, runFile, type IndexSlot, type RunBrief, type RunIndexEntry, type RunsDirsListing, allRunsDirs } from "./state.js";

type DirsAnswer = string[] | RunsDirsListing;
type ListDirs = (runsDir: string) => DirsAnswer | Promise<DirsAnswer>;

export const RUN_INDEX_REFRESH_MS = 5000;
export const RUN_INDEX_BATCH = 50;

export interface RunIndexOptions {
  /** False (the CLI, tests): every read looks at the files, as before. Default true. */
  live?: boolean;
  refreshMs?: number;
  batch?: number;
  /** Gives the event loop a turn (default: setImmediate). */
  yieldTurn?: () => Promise<void>;
  /**
   * The runs folders of a pass (default: listRunsDirs, which lists them synchronously). A plain list counts as complete;
   * a listing with `complete: false` keeps the folders of the last pass that it left out (#1675).
   */
  listDirs?: ListDirs;
}

/** The order key of a runs folder: "" for the main folder (it comes first), else the workspace id (#1675). */
const idRank = (dir: string, runsDir: string): string => (dir === runsDir ? "" : basename(dirname(dir)));

const defaultYield = (): Promise<void> => new Promise<void>((r) => setImmediate(r));

/**
 * The runs folder as one small entry per run, kept in memory. It holds no data of its own: the entries live in the
 * store of state.ts, which this process's writes (`saveRun`, `rewriteRunMark`, `adoptRun`) update at once. `build()` and
 * `refresh()` read the files with fs/promises in batches and give the event loop a turn between batches.
 * A refresh picks up writes of other processes: it re-reads only run.json files whose time or size changed.
 */
export class RunIndex {
  readonly live: boolean;
  private readonly batch: number;
  private readonly refreshMs: number;
  private readonly yieldTurn: () => Promise<void>;
  private dirs: string[];
  private built = false;
  /** Set by the last complete pass: every folder was listed and every listed run.json was read (#1611). */
  private allRead = true;
  private unread: readonly string[] = [];
  /** The runs folders the last complete pass could not list. */
  private unlisted: readonly string[] = [];
  private readonly listDirs: ListDirs;
  private building?: Promise<void>;
  private running = false;
  private stopped = false;
  private timer?: NodeJS.Timeout;
  private cache?: { key: string; entries: RunIndexEntry[]; byId: Map<string, RunIndexEntry> };

  constructor(readonly runsDir: string, o: RunIndexOptions = {}) {
    this.live = o.live !== false;
    this.batch = o.batch ?? RUN_INDEX_BATCH;
    this.refreshMs = o.refreshMs ?? RUN_INDEX_REFRESH_MS;
    this.yieldTurn = o.yieldTurn ?? defaultYield;
    this.listDirs = o.listDirs ?? listRunsDirs;
    this.dirs = [runsDir];
  }

  /** True once the first pass is done. Always true in sync mode. */
  get ready(): boolean {
    return !this.live || this.built;
  }

  /**
   * True when the last pass read every run it listed. A run.json that could not be read or used (damaged JSON, no runId
   * or status) is missing from the entries or out of date, so a list taken then is not complete: a caller that must see
   * every run (the clean-up of stale containers) waits for this too.
   */
  get readAll(): boolean {
    return !this.live || this.allRead;
  }

  /** The ids of the run folders whose run.json was there but could not be read or used, at the last complete pass. */
  get unreadRuns(): readonly string[] {
    return this.live ? this.unread : [];
  }

  /** Resolves when the index is ready (at once in sync mode). Lets request handlers wait without reading the files. */
  whenReady(): Promise<void> {
    return this.ready ? Promise.resolve() : this.settle();
  }

  /** The first pass; when it ended incomplete (a folder could not be listed) one more pass is tried. `ready` tells the result. */
  private async settle(): Promise<void> {
    await this.build();
    if (this.built || this.stopped) return;
    await this.pass();
  }

  /** The first pass; a second call returns the same promise. */
  build(): Promise<void> {
    if (!this.live) return Promise.resolve();
    return (this.building ??= this.pass().then(() => undefined));
  }

  /** One pass over the folders. Never throws; skipped while another pass runs or after stop(). */
  async refresh(): Promise<void> {
    if (!this.live || !this.building) return; // before build() nothing is refreshed
    await this.pass();
  }

  /** Builds, then refreshes every `refreshMs`. */
  start(): void {
    if (!this.live || this.timer || this.stopped) return;
    void this.build();
    this.timer = setInterval(() => void this.refresh(), this.refreshMs);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private async pass(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      // The slots as they were before the listing starts: a run saved while the folders are listed is not in the copy,
      // so the clean-up below never drops it (#1700). indexSlots() is a live iterator, so the copy is an array.
      const snapshot = [...indexSlots()];
      const answer = await this.listDirs(this.runsDir);
      const found = Array.isArray(answer) ? answer : answer.dirs;
      const discovered = Array.isArray(answer) ? true : answer.complete;
      // An incomplete discovery is not a short list: the folders of the last pass it left out are kept, not read (#1675).
      const kept = discovered ? [] : this.dirs.filter((d) => !found.includes(d));
      // On a duplicate id the earlier folder wins: the main folder, then the workspaces by id, as allRunsDirs orders them.
      // Kept folders are merged back into that order, so a kept workspace keeps its place against a found one (#1675).
      const dirs = discovered ? found : [...found, ...kept].sort((a, b) => (idRank(a, this.runsDir) < idRank(b, this.runsDir) ? -1 : idRank(a, this.runsDir) > idRank(b, this.runsDir) ? 1 : 0));
      const unlisted: string[] = [...kept];
      const wanted: { dir: string; id: string }[] = [];
      const seenIds = new Set<string>();
      const seenFiles = new Set<string>();
      let readFailed = false;
      const readOk = new Set<string>();
      for (const dir of found) {
        let names: string[];
        try {
          names = await readdir(dir);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
            readFailed = true;
            unlisted.push(dir);
          } else readOk.add(dir);
          continue;
        }
        readOk.add(dir);
        for (const id of names) {
          seenFiles.add(runFile(join(dir, id)));
          if (!seenIds.has(id)) {
            seenIds.add(id);
            wanted.push({ dir, id });
          }
        }
      }
      // What was there before the pass (the copy above): a slot written (or created) while we read is a different object
      // or not in it, and is kept. A folder that left the list (a workspace removed) counts too: its slots are dropped below.
      const known = new Set([...this.dirs, ...dirs]);
      const before = new Map<string, IndexSlot>();
      for (const s of snapshot) if (known.has(s.runsDir)) before.set(runFile(join(s.runsDir, s.id)), s);
      const unread: string[] = [];
      for (let i = 0; i < wanted.length; i += this.batch) {
        if (i > 0) await this.yieldTurn();
        if (this.stopped) return;
        const batch = wanted.slice(i, i + this.batch);
        const got = await Promise.all(batch.map((w) => readIndexSlotAsync(w.dir, w.id, () => this.stopped)));
        // a file that is gone is not a short list
        for (const [j, w] of batch.entries()) if (got[j]?.status === "failed") unread.push(w.id);
      }
      if (this.stopped) return;
      const complete = discovered && !readFailed;
      this.allRead = unread.length === 0 && complete;
      this.unread = unread;
      this.unlisted = unlisted;
      // A folder that could not be listed is not treated as empty: its runs stay as they were. After an incomplete
      // discovery only the folders that were listed and read are cleaned: the kept ones are not touched (#1675).
      if (!readFailed) {
        for (const [file, slot] of before) {
          if (seenFiles.has(file)) continue;
          if (!discovered && !readOk.has(slot.runsDir)) continue;
          if (indexSlotOf(slot.runsDir, slot.id) === slot) dropIndexSlot(file);
        }
      }
      this.dirs = dirs;
      if (complete) this.built = true;
    } catch {
      // a pass that fails is tried again by the next refresh
    } finally {
      this.running = false;
    }
  }

  /** One entry per run, newest first. On a duplicate id the main runs folder wins. */
  entries(): RunIndexEntry[] {
    return this.view().entries;
  }

  /** The entry of one run id (the same rule as entries()); undefined when there is none. */
  entryOf(id: string): RunIndexEntry | undefined {
    if (!this.live) {
      for (const d of allRunsDirs(this.runsDir)) {
        const e = readIndexSlot(d, id)?.entry;
        if (e) return e;
      }
      return undefined;
    }
    return this.view().byId.get(id);
  }

  private view(): { entries: RunIndexEntry[]; byId: Map<string, RunIndexEntry> } {
    if (!this.live) {
      const entries = listAllRunIds(this.runsDir).flatMap((e) => readIndexSlot(e.runsDir, e.id)?.entry ?? []);
      return { entries, byId: new Map(entries.map((e) => [e.brief.dirName, e])) };
    }
    // The cache is keyed by the store's version and by the folder list: a folder that leaves the list changes the answer.
    const key = `${indexVersion()}\n${this.dirs.join("\n")}`;
    if (this.cache?.key === key) return this.cache;
    const order = new Map(this.dirs.map((d, i) => [d, i]));
    const best = new Map<string, IndexSlot>();
    for (const s of indexSlots()) {
      const rank = order.get(s.runsDir);
      if (rank === undefined || !s.entry) continue;
      const have = best.get(s.id);
      if (!have || rank < order.get(have.runsDir)!) best.set(s.id, s);
    }
    const sorted = [...best.entries()].sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0));
    const entries = sorted.map(([, s]) => s.entry!);
    const byId = new Map(sorted.map(([id, s]) => [id, s.entry!]));
    this.cache = { key, entries, byId };
    return this.cache;
  }

  briefs(): RunBrief[] {
    return this.entries().map((e) => e.brief);
  }

  /**
   * The briefs without those the last complete pass could not confirm: a run.json it could not read, or one in a folder
   * it could not list. Their entries are kept from an earlier read and may be out of date (#1666).
   */
  confirmedBriefs(): RunBrief[] {
    const unread = new Set(this.unreadRuns);
    const kept = (e: RunIndexEntry): boolean => this.unlisted.some((d) => indexSlotOf(d, e.brief.dirName)?.entry === e);
    return this.entries().filter((e) => !unread.has(e.brief.dirName) && !kept(e)).map((e) => e.brief);
  }

  /** Total spend of runs that started today (local time): the rule of state.spentToday. */
  spentToday(now = new Date(), owner?: string): number {
    const day = now.toDateString();
    let total = owner === undefined ? monitorSpentToday(this.runsDir, now) : 0;
    for (const e of this.entries().slice(0, 500)) {
      const started = new Date(e.brief.startedAt);
      if (started.toDateString() === day) {
        if (owner === undefined) total += e.totalCostUsd;
        else if (e.brief.owner === owner && Number.isFinite(e.totalCostUsd)) total += e.totalCostUsd;
      } else if (started < new Date(now.getTime() - 2 * 86_400_000)) break;
    }
    return total;
  }
}
