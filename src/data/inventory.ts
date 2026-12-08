/**
 * What is in the data folder, by the catalogue (#1039). Read only: it never follows a symbolic link below the data
 * folder. It reads no file contents, except bounded parts of history files to find their times (the first and last
 * line of a `.jsonl` file, the run.json of a run, the records of a findings or day file). Every path it gives out is
 * relative to the data folder, and an error is only a path and an error code.
 */
import { constants, readdirSync, type Dirent } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { table } from "../remote/render.js";
import { CATALOGUE, couldMatchBelow, exactItem, isContainer, leftoverItem, type CatalogueItem, type EntryType } from "./catalogue.js";

export interface InventoryRow extends CatalogueItem {
  /** The files, links and folders the item's pattern names. */
  count: number;
  /** The size of the files and links that belong to the item (each is counted once, for the most specific item). */
  bytes: number;
  oldest?: string;
  newest?: string;
}

export interface UnknownPath {
  path: string;
  type: EntryType;
  bytes: number;
}

/** One matched history entry (a run folder, a log folder, a file): what its record times cover, and how large it is. */
export interface HistoryEntry {
  id: string;
  bytes: number;
  oldest: string;
  newest: string;
}

/** One entry of a tree an item owns, kept for an export (#1095). */
export interface InventoryFile {
  path: string;
  type: EntryType;
  /** The id of the item that owns it. */
  id: string;
  bytes: number;
  /** The history entry it is part of (only with `entries: true`). */
  entry?: HistoryEntry;
}

export interface InventoryOptions {
  /** Keep one `HistoryEntry` per matched history entry. */
  entries?: boolean;
  /** Keep every file, folder and link below an item this says yes to (`Inventory.files`). Not for `sharedInventory`. */
  files?: (item: CatalogueItem) => boolean;
}

export interface Inventory {
  items: InventoryRow[];
  /** Every topmost path the catalogue does not know. */
  unknown: UnknownPath[];
  totalBytes: number;
  /** False when some parts could not be read: they are in `errors`. */
  complete: boolean;
  errors: { path: string; code: string }[];
  /** Only when asked for with `entries: true`. */
  entries?: HistoryEntry[];
  /** Only when asked for with `files`; sorted by path. */
  files?: InventoryFile[];
  /** Only with `files`: the same errors, with the item that owned the path (`stray`: inside an unknown path). */
  fileErrors?: { path: string; code: string; id?: string; stray?: boolean }[];
}

export interface InventoryOps {
  readdir: (path: string) => Promise<Dirent[]>;
  lstat: typeof lstat;
  open: typeof open;
}

const REAL: InventoryOps = { readdir: (path) => readdir(path, { withFileTypes: true }), lstat, open };

const FOLDERS_AT_ONCE = 16;

const codeOf = (e: unknown) => (e as NodeJS.ErrnoException).code ?? "error";
/** An entry that was just listed and is not there any more. */
const vanished = (e: unknown) => codeOf(e) === "ENOENT" || codeOf(e) === "ENOTDIR";
const typeOf = (e: { isDirectory(): boolean; isSymbolicLink(): boolean }): EntryType => (e.isSymbolicLink() ? "link" : e.isDirectory() ? "dir" : "file");
const byPath = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The topmost paths below `root` that the catalogue does not know, sorted. For the test check: it only goes into
 * containers (everything inside an item's folder is known). Throws on an error other than a vanished entry.
 */
export function unknownDataPaths(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      if (vanished(e)) return;
      throw e;
    }
    for (const entry of entries) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      const type = typeOf(entry);
      if (exactItem(path, type)) continue;
      if (isContainer(path, type)) walk(join(dir, entry.name), path);
      else if (!leftoverItem(path, type)) out.push(path);
    }
  };
  walk(root, "");
  return out.sort(byPath);
}

const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
/** Bounds of the reads that look for a time: a record's time is in its first or last line, a document in one small file. */
const LINE_BYTES = 64 * 1024;
const RUN_JSON_BYTES = 4_000_000;
const DOCUMENT_BYTES = 8 * 1024 * 1024;

type Handle = Awaited<ReturnType<typeof open>>;

/** Reads `length` bytes from `start`; fewer only at the end of the file. */
async function readAt(handle: Handle, start: number, length: number): Promise<string> {
  const buffer = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const { bytesRead } = await handle.read(buffer, got, length - got, start + got);
    if (bytesRead === 0) break;
    got += bytesRead;
  }
  return buffer.toString("utf8", 0, got);
}

/** The whole text of a regular file up to `cap` bytes; undefined when it is larger or not a regular file. */
async function readWhole(file: string, cap: number, ops: InventoryOps): Promise<string | undefined> {
  const handle = await ops.open(file, OPEN_FLAGS);
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size > cap) return undefined;
    return await readAt(handle, 0, st.size);
  } finally {
    await handle.close();
  }
}

export function timeOf(value: unknown): number | undefined {
  const t = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isNaN(t) ? undefined : t;
}

/** The time under `field` of one JSON record; undefined when the text is not one or has no time. */
export function timeInRecord(text: string | undefined, field: string): number | undefined {
  if (!text) return undefined;
  try {
    return timeOf((JSON.parse(text) as Record<string, unknown> | null)?.[field]);
  } catch {
    return undefined;
  }
}

/** The earliest and latest time under `field` of the records in the first array of a document (findings, days). */
function timesInDocument(text: string | undefined, field: string): { oldest: number; newest: number } | undefined {
  if (!text) return undefined;
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return undefined;
  }
  const list = doc && typeof doc === "object" ? Object.values(doc).find(Array.isArray) : undefined;
  const times = ((list as unknown[] | undefined) ?? []).flatMap((r) => {
    const t = r && typeof r === "object" ? timeOf((r as Record<string, unknown>)[field]) : undefined;
    return t === undefined ? [] : [t];
  });
  return times.length ? { oldest: Math.min(...times), newest: Math.max(...times) } : undefined;
}

/**
 * The oldest and newest time of an item, from the time field the catalogue declares for it. Where the record has no
 * usable time (or the file is too large to read in bounds), the file's mtime is used. I/O errors are thrown.
 *  - `file-name`: a digest, named by its day.
 *  - `startedAt` on a run folder: the run.json of the run.
 *  - `.jsonl`: the first line (oldest) and the last line (newest) of the file.
 *  - any other field of a file: the records of the file's first array.
 *  - `mtime`: the file time, as it is (test logs carry no time of their own).
 */
async function declaredTimes(dir: string, name: string, type: EntryType, field: string, mtime: number, ops: InventoryOps): Promise<{ oldest: number; newest: number }> {
  const same = { oldest: mtime, newest: mtime };
  if (field === "mtime" || type === "link") return same;
  if (field === "file-name") {
    const day = /^\d{4}-\d{2}-\d{2}/.exec(name)?.[0];
    const t = day ? timeOf(`${day}T00:00:00Z`) : undefined;
    return t === undefined ? same : { oldest: t, newest: t };
  }
  if (field === "startedAt") {
    if (type !== "dir") return same;
    const t = timeInRecord(await readWhole(join(dir, "run.json"), RUN_JSON_BYTES, ops), field);
    return t === undefined ? same : { oldest: t, newest: t };
  }
  if (name.endsWith(".jsonl")) {
    const handle = await ops.open(dir, OPEN_FLAGS);
    try {
      const st = await handle.stat();
      if (!st.isFile() || st.size === 0) return same;
      const head = await readAt(handle, 0, Math.min(st.size, LINE_BYTES));
      const start = Math.max(0, st.size - LINE_BYTES);
      const parts = start === 0 ? head.split("\n") : (await readAt(handle, start, st.size - start)).split("\n");
      if (start > 0) parts.shift(); // the line the window starts in is cut
      const lines = parts.filter((l) => l.trim() !== "");
      return {
        oldest: timeInRecord(head.split("\n", 1)[0], field) ?? mtime,
        newest: timeInRecord(lines[lines.length - 1], field) ?? mtime,
      };
    } finally {
      await handle.close();
    }
  }
  if (type !== "file") return same;
  const times = timesInDocument(await readWhole(dir, DOCUMENT_BYTES, ops), field);
  return times ?? same;
}

interface Folder {
  dir: string;
  rel: string;
  /** The item whose tree this folder is in. */
  owner?: Totals;
  /** The history entry this folder is part of (only with `entries: true`). */
  entry?: HistoryEntry;
  /** The unknown path this folder is in: only sizes are added up. */
  stray?: UnknownPath;
}

interface Totals {
  item: CatalogueItem;
  count: number;
  bytes: number;
  oldest: number;
  newest: number;
}

export async function dataInventory(root: string, ops: InventoryOps = REAL, o: InventoryOptions = {}): Promise<Inventory> {
  const entries: HistoryEntry[] = [];
  const totals = new Map(CATALOGUE.map((item) => [item.id, { item, count: 0, bytes: 0, oldest: Infinity, newest: -Infinity } as Totals]));
  const unknown: UnknownPath[] = [];
  const errors: Inventory["errors"] = [];
  const files: InventoryFile[] = [];
  const fileErrors: NonNullable<Inventory["fileErrors"]> = [];
  const queue: Folder[] = [{ dir: root, rel: "" }];
  const failed = (path: string, e: unknown, id?: string, stray?: boolean) => {
    if (vanished(e)) return;
    errors.push({ path: path || ".", code: codeOf(e) });
    if (o.files) fileErrors.push({ path: path || ".", code: codeOf(e), ...(id ? { id } : {}), ...(stray ? { stray } : {}) });
  };

  const visit = async (folder: Folder, name: string) => {
    const rel = folder.rel ? `${folder.rel}/${name}` : name;
    const dir = join(folder.dir, name);
    let stats;
    try {
      stats = await ops.lstat(dir);
    } catch (e) {
      return failed(rel, e, folder.owner?.item.id, !!folder.stray);
    }
    const type = typeOf(stats);
    const size = type === "dir" ? 0 : Number(stats.size);
    const next: Folder = { dir, rel };
    let owner = folder.owner;
    let stray = folder.stray;
    let entry = folder.entry;
    // Inside a tree, names are only matched where an item of its own could be (never in a run workspace or a cache).
    const match = !stray && (!owner || couldMatchBelow(folder.rel));
    let own = match ? exactItem(rel, type) : undefined;
    if (match && !own && !owner) {
      if (isContainer(rel, type)) {
        queue.push(next);
        return;
      }
      own = leftoverItem(rel, type);
      if (!own) {
        stray = { path: rel, type, bytes: 0 };
        unknown.push(stray);
      }
    }
    if (own) {
      owner = totals.get(own.id)!;
      const mtime = Number(stats.mtimeMs);
      let times = { oldest: mtime, newest: mtime };
      if (own.history) {
        try {
          times = await declaredTimes(dir, name, type, own.history.time, mtime, ops);
        } catch (e) {
          failed(rel, e, own.id); // the file's own time is unreadable: its mtime stands
        }
      }
      owner.count++;
      owner.oldest = Math.min(owner.oldest, times.oldest);
      owner.newest = Math.max(owner.newest, times.newest);
      // an item of its own ends the entry around it: its bytes are counted there, not here
      entry = undefined;
      if (o.entries && own.history) {
        entry = { id: own.id, bytes: 0, oldest: new Date(times.oldest).toISOString(), newest: new Date(times.newest).toISOString() };
        entries.push(entry);
      }
    }
    if (stray) stray.bytes += size;
    else {
      owner!.bytes += size;
      if (entry) entry.bytes += size;
      if (o.files?.(owner!.item)) files.push({ path: rel, type, id: owner!.item.id, bytes: size, ...(entry ? { entry } : {}) });
    }
    if (type === "dir") queue.push({ ...next, ...(stray ? { stray } : { owner, entry }) });
  };

  const read = async (folder: Folder) => {
    let entries: Dirent[];
    try {
      entries = await ops.readdir(folder.dir);
    } catch (e) {
      return failed(folder.rel, e, folder.owner?.item.id, !!folder.stray);
    }
    for (const entry of entries) await visit(folder, entry.name);
  };

  await new Promise<void>((resolve, reject) => {
    let running = 0;
    const pump = () => {
      while (running < FOLDERS_AT_ONCE && queue.length) {
        running++;
        read(queue.pop()!).then(() => {
          running--;
          pump();
        }, reject);
      }
      if (!running && !queue.length) resolve();
    };
    pump();
  });

  const iso = (ms: number) => (Number.isFinite(ms) ? new Date(ms).toISOString() : undefined);
  const items = [...totals.values()].map((t): InventoryRow => {
    const oldest = iso(t.oldest);
    const newest = iso(t.newest);
    return { ...t.item, count: t.count, bytes: t.bytes, ...(oldest ? { oldest } : {}), ...(newest ? { newest } : {}) };
  });
  unknown.sort((a, b) => byPath(a.path, b.path));
  errors.sort((a, b) => byPath(a.path, b.path));
  const totalBytes = [...items, ...unknown].reduce((sum, x) => sum + x.bytes, 0);
  return { items, unknown, totalBytes, complete: errors.length === 0, errors, ...(o.entries ? { entries } : {}),
    ...(o.files ? { files: files.sort((a, b) => byPath(a.path, b.path)), fileErrors } : {}) };
}

const running = new Map<string, Promise<Inventory>>();

/** One walk at a time per folder: callers that ask while it runs get the same answer. Nothing is kept afterwards. */
export function sharedInventory(root: string, ops: InventoryOps = REAL, o: InventoryOptions = {}): Promise<Inventory> {
  if (o.files) return dataInventory(root, ops, o);
  const key = `${o.entries ? "entries" : "plain"}:${root}`;
  let walk = running.get(key);
  if (!walk) {
    walk = dataInventory(root, ops, o).finally(() => running.delete(key));
    running.set(key, walk);
  }
  return walk;
}

const USAGE = `usage: scf data inventory [--json]   List what the data folder holds; and what the catalogue does not know
       scf data export [--selection f] [--save f] [--out f [--encrypt [--passphrase-stdin]]] [--json]   Choose what a move or backup takes along`;

export function sizeText(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let n = bytes;
  let u = 0;
  while (n >= 1024 && u < units.length - 1) {
    n /= 1024;
    u++;
  }
  return `${u ? n.toFixed(1) : n} ${units[u]}`;
}

/** A file name may hold control characters: none of them reaches the terminal. */
const printable = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");

export async function dataCommand(args: string[], o: { json?: boolean; home: string }, out: (line: string) => void): Promise<number> {
  if (args.length !== 1 || args[0] !== "inventory") {
    out(USAGE);
    return 1;
  }
  const inventory = await dataInventory(o.home);
  if (o.json) {
    out(JSON.stringify(inventory, null, 2));
    return 0;
  }
  const day = (iso?: string) => iso?.slice(0, 10);
  const rows = inventory.items.map((i) => ({ ...i, size: sizeText(i.bytes), oldest: day(i.oldest), newest: day(i.newest) }));
  out(table(rows, ["path", "kind", "scope", "sensitivity", "count", "size", "oldest", "newest"].map((key) => ({ key }))));
  out(`\nTotal: ${sizeText(inventory.totalBytes)}`);
  out("\nNot in the catalogue:");
  for (const u of inventory.unknown) out(`  ${printable(u.path)}${u.type === "dir" ? "/" : ""}  ${sizeText(u.bytes)}`);
  if (!inventory.unknown.length) {
    out(inventory.complete ? "  Everything in the data folder is in the catalogue." : "  Nothing found in the parts that could be read.");
  }
  if (!inventory.complete) {
    out("\nPartial result: some parts could not be read:");
    for (const e of inventory.errors) out(`  ${printable(e.path)}  ${e.code}`);
  }
  return 0;
}
