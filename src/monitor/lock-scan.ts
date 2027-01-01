import { closeSync, constants, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { open, opendir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { allLockRoots, allLockRootsAsync } from "../engine/running.js";
import { factoryHome } from "../flow/load.js";
import { DEFAULT_WORKSPACE } from "../workspaces/list.js";
import type { LockGaps } from "./detectors.js";
import type { StopFileHandle } from "./red-stops.js";

// The lock files of tools/area-lock, read for the monitor and for the workspace cleaner. A step may write in the lock folder, so
// nothing here trusts what it finds: files are opened without waiting (a pipe cannot stall), must be regular files, and are read
// up to a limit. The monitor's read is asynchronous and bounded by a timeout (AreaLockScanner); the cleaner's is synchronous.

/** At most this many locks are read. */
export const MAX_LOCKS = 500;
/** A lock file is a few hundred bytes; a larger one is not read and leaves its folder unsure. */
export const MAX_LOCK_BYTES = 16_384;
/** Limits of one scan of the monitor: directory entries, opened files and bytes read in all. */
export const MAX_SCAN_ENTRIES = 5_000;
export const MAX_SCAN_FILES = 1_000;
export const MAX_SCAN_BYTES = 1_048_576;
/** How long one scan may take before the caller goes on without it. */
export const SCAN_TIMEOUT_MS = 5_000;

/** Where the lock tool keeps its locks (a folder per repository). */
export const areaLockDir = (): string => process.env.SCF_LOCK_DIR || process.env.FACTORY_LOCK_DIR || join(process.env.FACTORY_HOME ?? factoryHome(), "locks");

export interface LockFile { key: string; repo: string; runId: string; runDir: string; areas: string[]; at: string; marker?: true }

/** The workspace a lock key belongs to (`workspaces/<id>/<repo>/<file>`); the default one otherwise. */
export function lockWorkspaceOf(key: string): string {
  const parts = key.split("/");
  return parts[0] === "workspaces" && parts.length >= 4 && parts[1] ? parts[1] : DEFAULT_WORKSPACE;
}

const codeOf = (e: unknown): unknown => (e as { code?: unknown } | null)?.code;
/** Not there (or not a folder): no lock, and no gap. */
const isGone = (e: unknown): boolean => codeOf(e) === "ENOENT" || codeOf(e) === "ENOTDIR";

/** The lock in a file's text; undefined when it is not JSON or has no string runId, an absolute runDir, areas or at. `marker` is read only when it is `true`. */
export function parseLock(repo: string, file: string, text: string): LockFile | undefined {
  let l: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    l = parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const { runId, runDir, at, areas } = l;
  if (typeof runId !== "string" || typeof runDir !== "string" || !isAbsolute(runDir) || typeof at !== "string" || !Array.isArray(areas) || !areas.every((a) => typeof a === "string")) return undefined;
  return { key: `${repo}/${file}`, repo, runId, runDir, areas: areas as string[], at, ...(l.marker === true ? { marker: true as const } : {}) };
}

type SyncRead = { text: string } | { gap: true } | { gone: true };

/** One lock file: opened without waiting, a regular file, at most MAX_LOCK_BYTES. Never throws. */
function readLockFileSync(path: string): SyncRead {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_LOCK_BYTES) return { gap: true };
    const buf = Buffer.alloc(MAX_LOCK_BYTES + 1);
    let pos = 0;
    while (pos < buf.length) {
      const n = readSync(fd, buf, pos, buf.length - pos, pos);
      if (n === 0) break;
      pos += n;
    }
    return pos > MAX_LOCK_BYTES ? { gap: true } : { text: buf.toString("utf8", 0, pos) };
  } catch (e) {
    return isGone(e) ? { gone: true } : { gap: true };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // a descriptor that fails to close is dropped
      }
    }
  }
}

/** The lock files of the lock tool. Skips unreadable files and entries of an unknown shape. At most 500. Never throws. */
export function readAreaLocks(dir: string = areaLockDir(), gaps?: LockGaps): LockFile[] {
  const out: LockFile[] = [];
  // A gap is a file or folder that could not be read, other than "not there": its lock may exist, so its folder is not complete.
  const gap = (folder: string) => {
    if (gaps) gaps.folders.push(folder);
  };
  try {
    for (const repo of readdirSync(dir)) {
      let files: string[];
      try {
        files = readdirSync(join(dir, repo)).filter((f) => f.endsWith(".json"));
      } catch (e) {
        if (!isGone(e)) gap(repo); // a file, not a repository folder (ENOTDIR: no gap)
        continue;
      }
      for (const f of files) {
        if (out.length >= MAX_LOCKS) return out;
        const r = readLockFileSync(join(dir, repo, f));
        if ("gone" in r) continue; // vanished meanwhile: released
        if (!("text" in r)) {
          gap(repo); // broken, not a regular file, or too large
          continue;
        }
        const lock = parseLock(repo, f, r.text);
        if (lock) out.push(lock);
        else gap(repo); // half-written or of unknown shape: its holder is unknown
      }
    }
  } catch (e) {
    // no lock folder: no locks; a folder that is there but cannot be listed leaves every folder unknown
    if (gaps && !isGone(e)) gaps.all++;
  }
  return out;
}

/** One lock folder; its gaps are named with the workspace, so a gap of one workspace does not touch another. */
function rootLocks(dir: string, workspace: string, gaps?: LockGaps): LockFile[] {
  const local: LockGaps | undefined = gaps ? { all: 0, folders: [] } : undefined;
  const out = readAreaLocks(dir, local);
  if (gaps && local) {
    gaps.all += local.all;
    gaps.folders.push(...local.folders.map((f) => `${workspace}/${f}`));
  }
  return out;
}

/** The locks of the default lock folder and of every workspace lock folder (key prefix `workspaces/<id>/`, #824). At most 500 in all. Never throws. */
export function readAllAreaLocks(gaps?: LockGaps): LockFile[] {
  const out = rootLocks(areaLockDir(), DEFAULT_WORKSPACE, gaps);
  for (const r of allLockRoots()) {
    if (r.workspace === undefined) continue;
    if (out.length >= MAX_LOCKS) break;
    for (const l of rootLocks(r.dir, r.workspace, gaps)) {
      if (out.length >= MAX_LOCKS) break;
      out.push({ ...l, key: `workspaces/${r.workspace}/${l.key}` });
    }
  }
  return out;
}

/** True when a read of the locks saw everything: the list is not cut and no file, folder or list was left out. */
export function lockReadComplete(locks: readonly unknown[], gaps: LockGaps): boolean {
  return locks.length < MAX_LOCKS && gaps.all === 0 && gaps.folders.length === 0;
}

/** A lock folder to scan. `unreadable`: it is known to exist but could not be looked at, so its workspace is unsure and not read. */
export interface LockRoot { workspace: string; dir: string; unreadable?: true }

/** The lock folders to scan: the default one, then one per workspace. Rejects when the workspaces cannot be listed. */
export async function lockScanRoots(): Promise<LockRoot[]> {
  const roots = await allLockRootsAsync();
  return roots.map((r): LockRoot => ({
    workspace: r.workspace ?? DEFAULT_WORKSPACE,
    dir: r.workspace === undefined ? areaLockDir() : r.dir,
    ...(r.unreadable ? { unreadable: true as const } : {}),
  }));
}

/** The part of fs/promises the scanner uses; tests pass a fake. */
export interface LockScanFs {
  opendir(path: string): Promise<AsyncIterable<{ name: string }> & { close(): Promise<void> }>;
  open(path: string): Promise<StopFileHandle>;
}

export interface LockScanOptions {
  timeoutMs?: number;
  maxEntries?: number;
  maxFiles?: number;
  maxBytes?: number;
  maxLocks?: number;
  fs?: LockScanFs;
}

/** `roots`: the lock folders that discovery gave (none when discovery failed), for the callers that look at a folder of their own. */
export interface LockScan { locks: LockFile[]; gaps: LockGaps; cut: boolean; roots: readonly LockRoot[] }

/** A limit was reached: the scan stops, and the folders it did not finish are unsure. */
class LimitReached extends Error {}

interface Progress {
  roots?: readonly LockRoot[];
  done: Set<string>;
  locks: LockFile[];
  all: number;
  folders: string[];
}

interface Job { abandoned: boolean; entries: number; files: number; bytes: number }

const realFs: LockScanFs = {
  opendir: (path) => opendir(path),
  open: (path) => open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)),
};

/**
 * Reads the lock folders without blocking the event loop, within a time the caller can rely on. The whole read (also the listing
 * of the workspaces) is one background job; `scan` gives up on it after `timeoutMs` and returns what the job had read so far,
 * with every lock folder root that was not finished marked unsure (`<workspace>/*`). A job that has not settled keeps the scanner
 * busy: a new `scan` does not start another read but says everything is unsure (`all: 1`). The job stops at its next step once
 * abandoned and closes its handle or folder, so a stalled file system holds at most one read.
 * Limits (entries, files, bytes) stop the job the same way. Never throws.
 */
export class AreaLockScanner {
  private readonly timeoutMs: number;
  private readonly maxEntries: number;
  private readonly maxFiles: number;
  private readonly maxBytes: number;
  private readonly maxLocks: number;
  private readonly fs: LockScanFs;
  private pending: Promise<void> | undefined;

  constructor(opts: LockScanOptions = {}) {
    this.timeoutMs = opts.timeoutMs ?? SCAN_TIMEOUT_MS;
    this.maxEntries = opts.maxEntries ?? MAX_SCAN_ENTRIES;
    this.maxFiles = opts.maxFiles ?? MAX_SCAN_FILES;
    this.maxBytes = opts.maxBytes ?? MAX_SCAN_BYTES;
    this.maxLocks = opts.maxLocks ?? MAX_LOCKS;
    this.fs = opts.fs ?? realFs;
  }

  /** True while an earlier read has not settled. */
  get busy(): boolean { return this.pending !== undefined; }

  async scan(discover: () => Promise<readonly LockRoot[]>): Promise<LockScan> {
    if (this.pending) return { locks: [], gaps: { all: 1, folders: [] }, cut: false, roots: [] };
    const progress: Progress = { done: new Set(), locks: [], all: 0, folders: [] };
    const job: Job = { abandoned: false, entries: 0, files: 0, bytes: 0 };
    // the scanner is freed when the job settles, also when the caller has already given up on it
    const work = this.run(discover, progress, job).then(() => {
      this.pending = undefined;
    });
    this.pending = work;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => resolve("late"), this.timeoutMs);
    });
    let timedOut = false;
    try {
      timedOut = (await Promise.race([work.then(() => "done" as const), late])) === "late";
    } finally {
      clearTimeout(timer);
    }
    if (timedOut) job.abandoned = true;
    return this.result(progress, timedOut);
  }

  private result(p: Progress, timedOut: boolean): LockScan {
    const locks = p.locks.slice(0, this.maxLocks);
    const cut = locks.length >= this.maxLocks;
    const gaps: LockGaps = { all: p.all, folders: [...p.folders] };
    if (!p.roots) {
      if (timedOut) gaps.all++; // the listing of the workspaces did not finish
    } else if (!cut) {
      for (const r of p.roots) if (!p.done.has(r.workspace)) gaps.folders.push(`${r.workspace}/*`);
    }
    gaps.folders = [...new Set(gaps.folders)];
    return { locks, gaps, cut, roots: p.roots ?? [] };
  }

  /** The job. It never rejects. */
  private async run(discover: () => Promise<readonly LockRoot[]>, p: Progress, job: Job): Promise<void> {
    try {
      p.roots = await discover();
    } catch {
      p.all++; // the workspaces could not be listed: every folder is unsure
      return;
    }
    try {
      for (const root of p.roots) {
        if (job.abandoned || p.locks.length >= this.maxLocks) return;
        await this.root(root, p, job);
      }
    } catch (e) {
      if (!(e instanceof LimitReached)) p.all++; // a limit leaves the unfinished roots marked; any other failure marks everything
    }
  }

  private async root(root: LockRoot, p: Progress, job: Job): Promise<void> {
    if (root.unreadable) return; // not read, so not done: the result marks it unsure
    const prefix = root.workspace === DEFAULT_WORKSPACE ? "" : `workspaces/${root.workspace}/`;
    let repos: string[];
    try {
      repos = await this.names(root.dir, job);
    } catch (e) {
      if (e instanceof LimitReached) throw e;
      if (isGone(e)) p.done.add(root.workspace);
      return; // another error: the root stays unfinished, so it is marked unsure
    }
    for (const repo of repos) {
      if (job.abandoned) return;
      if (p.locks.length >= this.maxLocks) return;
      let files: string[];
      try {
        files = (await this.names(join(root.dir, repo), job)).filter((f) => f.endsWith(".json"));
      } catch (e) {
        if (e instanceof LimitReached) throw e;
        if (!isGone(e)) p.folders.push(`${root.workspace}/${repo}`);
        continue;
      }
      for (const f of files) {
        if (job.abandoned) return;
        if (p.locks.length >= this.maxLocks) return;
        if (++job.files > this.maxFiles) throw new LimitReached("files");
        const r = await this.file(join(root.dir, repo, f), job);
        if (job.abandoned) return;
        if ("gone" in r) continue;
        const lock = "text" in r ? parseLock(repo, f, r.text) : undefined;
        if (lock) p.locks.push({ ...lock, key: `${prefix}${lock.key}` });
        else p.folders.push(`${root.workspace}/${repo}`);
      }
    }
    if (!job.abandoned) p.done.add(root.workspace);
  }

  /** The entry names of a folder; the folder is closed on every path. Throws LimitReached past `maxEntries`. */
  private async names(path: string, job: Job): Promise<string[]> {
    let dir: Awaited<ReturnType<LockScanFs["opendir"]>> | undefined;
    const out: string[] = [];
    try {
      dir = await this.fs.opendir(path);
      for await (const entry of dir) {
        if (job.abandoned) break;
        if (++job.entries > this.maxEntries) throw new LimitReached("entries");
        out.push(entry.name);
      }
      return out;
    } finally {
      try {
        await dir?.close();
      } catch {
        // already closed by the end of the listing
      }
    }
  }

  /** The text of one lock file; `gone` when it is not there, `gap` when it cannot be used (not a regular file, too large, an error). */
  private async file(path: string, job: Job): Promise<SyncRead> {
    let fh: StopFileHandle | undefined;
    try {
      fh = await this.fs.open(path); // a late handle is closed below, also when the scan is abandoned
      if (job.abandoned) return { gap: true };
      const st = await fh.stat();
      if (!st.isFile() || st.size > MAX_LOCK_BYTES) return { gap: true };
      const buf = Buffer.alloc(MAX_LOCK_BYTES + 1);
      let pos = 0;
      while (pos < buf.length) {
        const { bytesRead } = await fh.read(buf, pos, buf.length - pos, pos);
        if (bytesRead === 0) break;
        pos += bytesRead;
        if (job.abandoned) return { gap: true };
      }
      job.bytes += pos;
      if (job.bytes > this.maxBytes) throw new LimitReached("bytes");
      return pos > MAX_LOCK_BYTES ? { gap: true } : { text: buf.toString("utf8", 0, pos) };
    } catch (e) {
      if (e instanceof LimitReached) throw e;
      return isGone(e) ? { gone: true } : { gap: true };
    } finally {
      try {
        await fh?.close();
      } catch {
        // a handle that fails to close is dropped; nothing else holds it
      }
    }
  }
}
