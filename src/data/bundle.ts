/**
 * Writes the export bundle (#1095): one tar file with `manifest.json` first, then the selected files as `data/<path>`.
 * The file is written as `<out>.<pid>.tmp`, read back and compared with its manifest, and only then renamed to `<out>`.
 * Secrets are never written (no encryption yet): they are listed in the manifest as left out. Links, folders, unknown
 * paths and items of this computer are never members. The files are read twice (hash, then write) and a file that
 * changes in between fails the export; every open checks that the folders above the file are still the real ones.
 */
import { createHash } from "node:crypto";
import { constants, renameSync, rmSync, statSync } from "node:fs";
import { open, realpath, type FileHandle } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { matchItem, type CatalogueItem } from "./catalogue.js";
import { dataInventory } from "./inventory.js";
import { buildManifest, checkBundle, DATA_PREFIX, MANIFEST_NAME, type CheckResult, type LeftOut, type Manifest, type ManifestDrain, type TakenGroup } from "./manifest.js";
import { DAYS, groupOf, type Selection } from "./selection.js";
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
  foundry?: Manifest["foundry"];
  host?: string;
  /** Recorded in the manifest (#1098). */
  drain?: ManifestDrain;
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

/** The items whose files the selection takes (secrets are among them: they are left out later). History is cut by time per entry. */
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

interface Source {
  path: string;
  size: number;
  mode: number;
  mtimeMs: number;
  dev: number;
  ino: number;
  sha256: string;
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

/** Pass 1: size, identity and SHA-256 of one file. Undefined when it is gone or not a regular file. */
async function hashFile(realHome: string, rel: string): Promise<Source | undefined> {
  const handle = await openData(realHome, rel);
  if (!handle) return undefined;
  try {
    const st = await handle.stat();
    if (!st.isFile()) return undefined;
    const hash = createHash("sha256");
    for await (const chunk of chunksOf(handle, st.size, rel)) hash.update(chunk);
    const after = await handle.stat();
    if (after.size !== st.size || after.mtimeMs !== st.mtimeMs) throw changed(rel);
    return { path: rel, size: st.size, mode: st.mode & 0o777, mtimeMs: st.mtimeMs, dev: st.dev, ino: st.ino, sha256: hash.digest("hex") };
  } finally {
    await handle.close();
  }
}

/** Pass 2: the bytes of one file, for the tar. It fails when the file is not the one that was hashed. */
async function* fileBytes(realHome: string, src: Source): AsyncGenerator<Buffer> {
  const handle = await openData(realHome, src.path);
  if (!handle) throw changed(src.path);
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size !== src.size || (st.mode & 0o777) !== src.mode || st.mtimeMs !== src.mtimeMs || st.dev !== src.dev || st.ino !== src.ino) throw changed(src.path);
    const hash = createHash("sha256");
    for await (const chunk of chunksOf(handle, src.size, src.path)) {
      hash.update(chunk);
      yield chunk;
    }
    const after = await handle.stat();
    if (after.size !== src.size || after.mtimeMs !== src.mtimeMs || hash.digest("hex") !== src.sha256) throw changed(src.path);
  } finally {
    await handle.close();
  }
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
  const realHome = await realpath(o.home);
  const inv = await dataInventory(o.home, undefined, { entries: true, files: (i) => taken(i) && i.sensitivity !== "secret" });

  const byId = new Map(inv.items.map((i) => [i.id, i]));
  const unread = (inv.fileErrors ?? []).filter((e) => {
    if (e.stray) return false;
    const item = e.id ? byId.get(e.id) : (matchItem(e.path, "file") ?? matchItem(e.path, "dir"));
    return !item || (taken(item) && item.sensitivity !== "secret");
  });
  if (unread.length) throw new BundleError("some parts of the data folder could not be read", unread.slice(0, MAX_LISTED).map((e) => `${e.path}: ${e.code}`));

  const leftOut: LeftOut[] = inv.items.filter((i) => taken(i) && i.sensitivity === "secret" && i.count > 0).map((i) => ({ id: i.id, path: i.path, reason: "secret-not-encrypted" }));

  // ASSUMED: a history entry is in the range when its newest record is not older than `now - days`; it is then taken whole
  const keepFile = (f: NonNullable<typeof inv.files>[number]): boolean => {
    if (f.type !== "file") return false;
    const item = byId.get(f.id)!;
    if (groupOf(item) !== "history") return true;
    const keep = o.selection.history[item.history!.type];
    if (keep === "all") return true;
    if (keep === "none" || !f.entry) return false;
    return Date.parse(f.entry.newest) >= o.now - DAYS[keep] * 86_400_000;
  };
  const selected = (inv.files ?? []).filter(keepFile);
  await o.hook?.("collected", tmp);

  const sources: Source[] = [];
  const groupOfFile = new Map<string, { id: string; schema: number; group: TakenGroup }>();
  for (const f of selected) {
    checkCancel(o.signal);
    const src = await hashFile(realHome, f.path);
    // a file that is gone (or is no longer a file) since the walk: the bundle would be incomplete, so the export fails
    if (!src) throw new BundleError(`${f.path} disappeared or is no longer a file while it was exported`);
    sources.push(src);
    const item = byId.get(f.id)!;
    groupOfFile.set(f.path, { id: item.id, schema: item.schema.version, group: groupOf(item) as TakenGroup });
  }
  await o.hook?.("hashed", tmp);

  const foundry = o.foundry ?? (await defaultFoundry());
  const manifest = buildManifest({
    createdAt: new Date(o.now).toISOString(),
    foundry,
    source: { host: o.host ?? hostname(), dataFolder: resolve(o.home) },
    selection: o.selection,
    files: sources.map((s) => ({ path: s.path, size: s.size, sha256: s.sha256, ...groupOfFile.get(s.path)! })),
    leftOut,
    drain: o.drain,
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
    await pipeline(Readable.from(writeTar(entries())), handle.createWriteStream(), { signal: o.signal });
  } finally {
    await handle.close();
  }
  await o.hook?.("written", tmp);

  checkCancel(o.signal);
  const check = await checkBundle(tmp, o.signal);
  checkCancel(o.signal);
  const problems = [...check.problems];
  if (check.manifestSha256 !== createHash("sha256").update(manifestBytes).digest("hex")) problems.push("manifest.json is not what was written");
  if (problems.length) throw new BundleError("the check of the bundle failed", problems);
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

async function defaultFoundry(): Promise<Manifest["foundry"]> {
  const [{ packageVersion }, { readVersion, foundryDir }] = await Promise.all([import("../server/health.js"), import("../self-update-state.js")]);
  return { version: packageVersion() ?? null, commit: readVersion(foundryDir())?.commit ?? null };
}
