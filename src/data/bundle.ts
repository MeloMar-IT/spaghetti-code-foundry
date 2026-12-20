/**
 * Writes the export bundle (#1095): one tar file with `manifest.json` first, then the selected files as `data/<path>`.
 * The file is written as `<out>.<pid>.tmp`, read back and compared with its manifest, and only then renamed to `<out>`.
 * With a passphrase (#1097) the whole tar is encrypted (see crypt.ts) and secrets are included; without one they are
 * never written, only listed in the manifest as left out. Links, folders, unknown
 * paths and items of this computer are never members. The files are read twice (hash, then write) and a file that
 * changes in between fails the export; every open checks that the folders above the file are still the real ones.
 *
 * History is cut by time (#1096, see cut.ts): logs and documents keep their records in range, digests go by their day,
 * a run folder goes whole or not at all. What decides that something is left out is checked again before the rename.
 */
import { createHash } from "node:crypto";
import { constants, renameSync, rmSync, statSync } from "node:fs";
import { open, realpath, type FileHandle } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { settleSonarHoldForCopy } from "../auth/repos.js";
import { matchItem, type CatalogueItem, type HistoryType } from "./catalogue.js";
import { encryptStream } from "./crypt.js";
import { markHoldSource } from "./import-sonar-hold.js";
import { cutDocument, CutError, cutKindOf, cutLines, cutTimeOf, dayNameInRange, DOCUMENT_BYTES, runFolderOf, type CutCount } from "./cut.js";
import { readInstall } from "./install.js";
import { dataInventory, timeInRecord, type InventoryFile } from "./inventory.js";
import { buildManifest, checkBundle, DATA_PREFIX, MANIFEST_NAME, type CheckResult, type HistoryCut, type LeftOut, type Manifest, type ManifestDrain, type ManifestSnapshot, type TakenGroup } from "./manifest.js";
import type { RedoEntry } from "./redo-list.js";
import { groupOf, HISTORY_TYPES, type Selection } from "./selection.js";
import { writeTar, type TarEntry } from "./tar.js";

export class BundleError extends Error {
  constructor(message: string, readonly problems: string[] = []) {
    super(message);
  }
}

export interface BundleOptions {
  home: string;
  out: string;
  selection: Selection;
  /** The selection asks for state and the Foundry is drained (`selectedSize(...).stateIncluded`). */
  stateIncluded: boolean;
  now: number;
  /** Encrypt the bundle with this passphrase, and take secrets along. The caller checks its length. */
  passphrase?: string;
  foundry?: Manifest["foundry"];
  host?: string;
  /** The home folder and runs folder of this computer, for the import's new paths (#1042). */
  userHome?: string;
  runsDir?: string;
  /** Recorded in the manifest (#1098). */
  drain?: ManifestDrain;
  /** `home` is a copy of this data folder (a scheduled backup, #1045): the manifest names this one. */
  sourceHome?: string;
  snapshot?: ManifestSnapshot;
  /** What the new computer needs that the bundle cannot carry (#1043), recorded in the manifest. */
  redo?: RedoEntry[];
  /** Cancels the export: nothing is left behind and an existing `out` stays. */
  signal?: AbortSignal;
  /** Runs after the check, right before the bundle gets its name; a failure fails the export. */
  beforeRename?: () => Promise<void>;
  /** For tests: runs between the steps. */
  hook?: (stage: "collected" | "hashed" | "written", tmp: string) => void | Promise<void>;
}

export interface BundleResult {
  file: string;
  bytes: number;
  manifest: Manifest;
  check: CheckResult;
}

function installOf(home: string): { install?: string } {
  const id = readInstall(home)?.id;
  return id ? { install: id } : {};
}

/** The items whose files the selection takes (secrets are among them: without a passphrase they are left out later). History is cut by time later. */
export function takenItem(s: Selection, stateIncluded: boolean): (item: CatalogueItem) => boolean {
  return (item) => {
    switch (groupOf(item)) {
      case "essential":
        return true;
      case "state":
        return stateIncluded;
      case "history":
        return s.history[item.history!.type] !== "none";
      case "rebuildable":
        return s.rebuildable;
      default:
        return false;
    }
  };
}

const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const CHUNK = 256 * 1024;
const MAX_LISTED = 20;
const QUEUE_FILE = "queue.json";
/** The largest run.json and queue.json that are read to decide what goes in. */
const DECIDE_BYTES = 64 * 1024 * 1024;

interface Cut {
  kind: "lines" | "document";
  field: string;
  /** Null: everything stays; the records are only counted. */
  at: number | null;
}

interface Source {
  path: string;
  /** The size and SHA-256 of what goes into the bundle. */
  size: number;
  sha256: string;
  /** The size of the file in the data folder. */
  fullSize: number;
  replaced?: Buffer;
  cut?: Cut;
  mode: number;
  mtimeMs: number;
  dev: number;
  ino: number;
}

const codeOf = (e: unknown) => (e as NodeJS.ErrnoException).code ?? "error";

/**
 * Opens a data file without following a link at the end, and checks that the folders above it are still the real
 * folders (an ancestor swapped for a link would lead out of the data folder). Undefined when it is not there.
 */
async function openData(realHome: string, rel: string): Promise<FileHandle | undefined> {
  const full = join(realHome, rel);
  let handle: FileHandle;
  try {
    handle = await open(full, OPEN_FLAGS);
  } catch (e) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes(codeOf(e))) return undefined;
    throw new BundleError(`${rel} cannot be read (${codeOf(e)})`);
  }
  try {
    if ((await realpath(dirname(full))) !== dirname(full)) throw new BundleError(`${rel}: a folder above it changed while it was exported`);
    return handle;
  } catch (e) {
    await handle.close();
    if (e instanceof BundleError) throw e;
    return undefined;
  }
}

const changed = (rel: string) => new BundleError(`${rel} changed while it was exported`);

async function* chunksOf(handle: FileHandle, size: number, rel: string): AsyncGenerator<Buffer> {
  const buf = Buffer.alloc(Math.min(CHUNK, Math.max(size, 1)));
  for (let got = 0; got < size; ) {
    const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, size - got), got);
    if (bytesRead === 0) throw changed(rel);
    got += bytesRead;
    yield Buffer.from(buf.subarray(0, bytesRead));
  }
}

/** The whole of a file (the caller checked that its size is bounded). */
async function wholeOf(handle: FileHandle, size: number, rel: string): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of chunksOf(handle, size, rel)) parts.push(chunk);
  return Buffer.concat(parts);
}

/** What goes into the bundle of one open file: as it is, or cut. Clears `cut` for a document that cannot be cut. */
async function* outputOf(handle: FileHandle, src: { path: string; fullSize: number; cut?: Cut }, count: CutCount): AsyncGenerator<Buffer> {
  const { cut, path, fullSize } = src;
  try {
    if (!cut) yield* chunksOf(handle, fullSize, path);
    else if (cut.kind === "lines") yield* cutLines(chunksOf(handle, fullSize, path), cut.field, cut.at, count);
    else if (fullSize > DOCUMENT_BYTES) {
      if (cut.at !== null) throw new CutError("the document is too large to be cut by time");
      src.cut = undefined;
      yield* chunksOf(handle, fullSize, path);
    } else {
      const bytes = await wholeOf(handle, fullSize, path);
      const out = cutDocument(bytes, cut.field, cut.at, count);
      if (!out) src.cut = undefined;
      yield out ?? bytes;
    }
  } catch (e) {
    if (e instanceof CutError) throw new BundleError(`${path}: ${e.message}`);
    throw e;
  }
}

/** Pass 1: size, identity and SHA-256 of one file. Undefined when it is gone or not a regular file. */
async function hashFile(realHome: string, rel: string, cut: Cut | undefined, count: CutCount): Promise<Source | undefined> {
  const handle = await openData(realHome, rel);
  if (!handle) return undefined;
  try {
    const st = await handle.stat();
    if (!st.isFile()) return undefined;
    const hash = createHash("sha256");
    const input = { path: rel, fullSize: st.size, cut };
    let size = 0;
    for await (const chunk of outputOf(handle, input, count)) {
      hash.update(chunk);
      size += chunk.length;
    }
    const after = await handle.stat();
    if (after.size !== st.size || after.mtimeMs !== st.mtimeMs) throw changed(rel);
    return { ...input, size, mode: st.mode & 0o777, mtimeMs: st.mtimeMs, dev: st.dev, ino: st.ino, sha256: hash.digest("hex") };
  } finally {
    await handle.close();
  }
}

/** True when the open file is still the one that was hashed. */
async function sameFile(handle: FileHandle, src: Source): Promise<boolean> {
  const st = await handle.stat();
  return st.isFile() && st.size === src.fullSize && (st.mode & 0o777) === src.mode && st.mtimeMs === src.mtimeMs && st.dev === src.dev && st.ino === src.ino;
}

/** Pass 2: the bytes of one file, for the tar. It fails when the file is not the one that was hashed. */
async function* fileBytes(realHome: string, src: Source): AsyncGenerator<Buffer> {
  const handle = await openData(realHome, src.path);
  if (!handle) throw changed(src.path);
  try {
    if (!(await sameFile(handle, src))) throw changed(src.path);
    if (src.replaced) return void (yield src.replaced);
    const hash = createHash("sha256");
    for await (const chunk of outputOf(handle, { ...src }, { kept: 0, dropped: 0 })) {
      hash.update(chunk);
      yield chunk;
    }
    const after = await handle.stat();
    if (after.size !== src.fullSize || after.mtimeMs !== src.mtimeMs || hash.digest("hex") !== src.sha256) throw changed(src.path);
  } finally {
    await handle.close();
  }
}

/** A file whose content decides what goes in, with its SHA-256. Undefined when it is not there or not a regular file. */
async function readToDecide(realHome: string, rel: string): Promise<{ text: string; sha256: string } | undefined> {
  const handle = await openData(realHome, rel);
  if (!handle) return undefined;
  try {
    const st = await handle.stat();
    if (!st.isFile()) return undefined;
    if (st.size > DECIDE_BYTES) throw new BundleError(`${rel} is too large to be read`);
    const bytes = await wholeOf(handle, st.size, rel);
    return { text: bytes.toString("utf8"), sha256: createHash("sha256").update(bytes).digest("hex") };
  } finally {
    await handle.close();
  }
}

/** The runs that queued resume jobs name. A queue that cannot be parsed names none. */
function resumeRunIds(text: string): string[] {
  let queue: unknown;
  try {
    queue = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(queue)) return [];
  return queue.flatMap((q: { job?: { kind?: unknown; runId?: unknown } } | null) => (q?.job?.kind === "resume" && typeof q.job.runId === "string" ? [q.job.runId] : []));
}

interface RunFolder {
  /** The catalogue item of the folder. */
  id: string;
  kept: boolean;
  /** Only when run.json was read to decide: its SHA-256, or null when there was none. */
  decidedBy?: string | null;
}

/** One decision per run folder, by `startedAt` in its run.json. A run without a readable time is kept. */
async function decideRuns(realHome: string, files: InventoryFile[], selection: Selection, now: number): Promise<Map<string, RunFolder>> {
  const keep = selection.history.runs;
  const at = cutTimeOf(keep, now);
  const runs = new Map<string, RunFolder>();
  for (const f of files) {
    if (f.type !== "dir" || runFolderOf(f.path) !== f.path) continue;
    const run: RunFolder = { id: f.id, kept: keep !== "none" };
    if (at !== null) {
      const read = await readToDecide(realHome, `${f.path}/run.json`);
      const started = timeInRecord(read?.text, "startedAt");
      run.kept = started === undefined || started >= at;
      run.decidedBy = read?.sha256 ?? null;
    }
    runs.set(f.path, run);
  }
  return runs;
}

export async function writeBundle(o: BundleOptions): Promise<BundleResult> {
  const out = resolve(o.out);
  const tmp = `${out}.${process.pid}.tmp`;
  let owned = false;
  try {
    return await write(o, out, tmp, () => void (owned = true));
  } catch (e) {
    if (owned) rmSync(tmp, { force: true });
    // whatever the abort made fail, it is reported as the cancel it is
    if (o.signal?.aborted) throw new BundleError("cancelled");
    throw e;
  }
}

function checkCancel(signal?: AbortSignal): void {
  if (signal?.aborted) throw new BundleError("cancelled");
}

async function write(o: BundleOptions, out: string, tmp: string, own: () => void): Promise<BundleResult> {
  const taken = takenItem(o.selection, o.stateIncluded);
  settleSonarHoldForCopy(o.home);
  const realHome = await realpath(o.home);
  const { passphrase } = o;
  const withSecrets = passphrase !== undefined;
  const writable = (i: Pick<CatalogueItem, "sensitivity">) => withSecrets || i.sensitivity !== "secret";
  // history that is not taken is listed too: to count it, and to know which runs are left out
  const listed = (i: CatalogueItem) => (taken(i) || groupOf(i) === "history") && writable(i);
  const inv = await dataInventory(o.home, undefined, { entries: true, files: listed });

  const byId = new Map(inv.items.map((i) => [i.id, i]));
  const unread = (inv.fileErrors ?? []).filter((e) => {
    if (e.stray) return false;
    const item = e.id ? byId.get(e.id) : (matchItem(e.path, "file") ?? matchItem(e.path, "dir"));
    return !item || (taken(item) && writable(item));
  });
  if (unread.length) throw new BundleError("some parts of the data folder could not be read", unread.slice(0, MAX_LISTED).map((e) => `${e.path}: ${e.code}`));

  const leftOut: LeftOut[] = inv.items.filter((i) => taken(i) && !writable(i) && i.count > 0).map((i) => ({ id: i.id, path: i.path, reason: "secret-not-encrypted" }));

  // ASSUMED: "in range" is a time at or after `now - days`; the manifest stays format 1, `history` is an addition
  const history = Object.fromEntries(
    HISTORY_TYPES.map((type): [HistoryType, HistoryCut] => {
      const keep = o.selection.history[type];
      const at = cutTimeOf(keep, o.now);
      const records = keep === "none" ? null : { kept: 0, dropped: 0 };
      return [type, { keep, cut: at === null ? null : new Date(at).toISOString(), records, files: { kept: 0, dropped: 0 } }];
    }),
  ) as Record<HistoryType, HistoryCut>;

  // ASSUMED: a run folder counts as one record of the runs history, and a digest as one record of the digests
  const runs = await decideRuns(realHome, inv.files ?? [], o.selection, o.now);
  for (const run of runs.values()) {
    const records = history.runs.records;
    if (records) records[run.kept ? "kept" : "dropped"]++;
  }
  await o.hook?.("collected", tmp);

  const sources: Source[] = [];
  /** Cut files with nothing in range: left out, but they must not change until the bundle is written. */
  const emptied: Source[] = [];
  const referenced = new Set<string>();
  const groupOfFile = new Map<string, { id: string; schema: number; group: TakenGroup }>();
  for (const f of inv.files ?? []) {
    if (f.type !== "file") continue;
    checkCancel(o.signal);
    const item = byId.get(f.id)!;
    const group = groupOf(item);
    const kind = group === "history" ? cutKindOf(item) : undefined;
    const type = kind ? history[item.history!.type] : undefined;
    let cut: Cut | undefined;
    if (!type) {
      // a run's workspace, temporary and reference folders follow the run's decision, whatever the rebuildable choice
      const run = runs.get(runFolderOf(f.path) ?? "");
      if (!taken(item) || (run && !run.kept)) continue;
    } else {
      const at = cutTimeOf(type.keep, o.now);
      let keep = type.keep !== "none";
      if (kind === "run") keep = runs.get(runFolderOf(f.path) ?? "")?.kept ?? keep;
      else if (keep && kind === "day-name") {
        keep = dayNameInRange(f.path, at);
        type.records![keep ? "kept" : "dropped"]++;
      } else if (keep && (kind === "lines" || kind === "document")) cut = { kind, field: item.history!.time, at };
      if (!keep) {
        type.files.dropped++;
        continue;
      }
    }

    const count: CutCount = { kept: 0, dropped: 0, runIds: referenced };
    const src = await hashFile(realHome, f.path, cut, count);
    // a file that is gone (or is no longer a file) since the walk: the bundle would be incomplete, so the export fails
    if (!src) throw new BundleError(`${f.path} disappeared or is no longer a file while it was exported`);
    if (type) {
      if (cut) {
        type.records!.kept += count.kept;
        type.records!.dropped += count.dropped;
        // ASSUMED: a cut file without a record in range is left out, unless everything is kept
        if (src.cut && count.kept === 0 && type.keep !== "all") {
          type.files.dropped++;
          emptied.push(src);
          continue;
        }
      }
      type.files.kept++;
    }
    sources.push(src);
    groupOfFile.set(f.path, { id: item.id, schema: item.schema.version, group: group as TakenGroup });
  }
  await markHoldSource(realHome, sources);
  await o.hook?.("hashed", tmp);

  const hashOf = new Map(sources.map((s) => [s.path, s.sha256]));
  for (const [folder, run] of runs) {
    // the run.json in the bundle must be the one the decision was made on
    const path = `${folder}/run.json`;
    if (run.kept && run.decidedBy !== undefined && (hashOf.get(path) ?? null) !== run.decidedBy) throw changed(path);
  }
  if (hashOf.has(QUEUE_FILE)) {
    const queue = await readToDecide(realHome, QUEUE_FILE);
    if (!queue || queue.sha256 !== hashOf.get(QUEUE_FILE)) throw changed(QUEUE_FILE);
    for (const id of resumeRunIds(queue.text)) referenced.add(id);
  }
  // ASSUMED: a reference is a queued resume job, or the top-level `runId` of a kept history record
  for (const [folder, run] of [...runs].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (!run.kept && referenced.has(folder.slice(folder.lastIndexOf("/") + 1))) leftOut.push({ id: run.id, path: folder, reason: "out-of-range" });
  }

  const foundry = o.foundry ?? (await defaultFoundry());
  const sourceHome = o.sourceHome ?? o.home;
  const manifest = buildManifest({
    createdAt: new Date(o.now).toISOString(),
    foundry,
    source: { host: o.host ?? hostname(), dataFolder: resolve(sourceHome), home: o.userHome ?? homedir(), runsDir: resolve(o.runsDir ?? join(sourceHome, "runs")), ...installOf(sourceHome) },
    selection: o.selection,
    files: sources.map((s) => ({ path: s.path, size: s.size, sha256: s.sha256, ...groupOfFile.get(s.path)! })),
    leftOut,
    history,
    drain: o.drain,
    snapshot: o.snapshot,
    redo: o.redo,
    encrypted: withSecrets,
  });
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);

  let handle: FileHandle;
  try {
    handle = await open(tmp, "wx", 0o600);
  } catch (e) {
    throw new BundleError(`the bundle cannot be created (${codeOf(e)})`);
  }
  own();
  async function* entries(): AsyncGenerator<TarEntry> {
    yield { path: MANIFEST_NAME, type: "file", size: manifestBytes.length, content: manifestBytes, mtime: Math.floor(o.now / 1000) };
    for (const s of sources) {
      checkCancel(o.signal);
      yield { path: DATA_PREFIX + s.path, type: "file", size: s.size, mtime: Math.floor(s.mtimeMs / 1000), mode: s.mode, content: () => fileBytes(realHome, s) };
    }
  }
  try {
    const tar = writeTar(entries());
    await pipeline(Readable.from(passphrase === undefined ? tar : encryptStream(tar, passphrase)), handle.createWriteStream(), { signal: o.signal });
  } finally {
    await handle.close();
  }
  await o.hook?.("written", tmp);

  checkCancel(o.signal);
  const check = await checkBundle(tmp, { passphrase, signal: o.signal });
  checkCancel(o.signal);
  const problems = [...check.problems];
  if (check.manifestSha256 !== createHash("sha256").update(manifestBytes).digest("hex")) problems.push("manifest.json is not what was written");
  if (problems.length) throw new BundleError("the check of the bundle failed", problems);
  await checkLeftOut(realHome, runs, emptied);
  const bytes = statSync(tmp).size;
  try {
    await o.beforeRename?.();
  } catch (e) {
    throw new BundleError((e as Error).message);
  }
  // no await between this check and the rename
  checkCancel(o.signal);
  renameSync(tmp, out);
  return { file: out, bytes, manifest, check };
}

/** What was left out because of its content must still hold that content. */
async function checkLeftOut(realHome: string, runs: Map<string, RunFolder>, emptied: Source[]): Promise<void> {
  for (const [folder, run] of runs) {
    if (run.kept || run.decidedBy === undefined) continue;
    const path = `${folder}/run.json`;
    if (((await readToDecide(realHome, path))?.sha256 ?? null) !== run.decidedBy) throw changed(path);
  }
  for (const src of emptied) {
    const handle = await openData(realHome, src.path);
    try {
      if (!handle || !(await sameFile(handle, src))) throw changed(src.path);
    } finally {
      await handle?.close();
    }
  }
}

async function defaultFoundry(): Promise<Manifest["foundry"]> {
  const [{ packageVersion }, { readVersion, foundryDir }] = await Promise.all([import("../server/health.js"), import("../self-update-state.js")]);
  return { version: packageVersion() ?? null, commit: readVersion(foundryDir())?.commit ?? null };
}
