import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { copyFile, lstat, mkdir, readdir, symlink } from "node:fs/promises";
import { join, posix } from "node:path";
import { MOUNTS } from "./args.js";

/**
 * The parts of npm's on-disk cache (cacache) that the package cache (#1455) uses: where content and index files live,
 * how an index file is read, and how a run's cache is filled from the shared one. Everything a run wrote is untrusted:
 * links are never followed, and only plain files of a limited size are read.
 */

export const SHA512_RE = /^sha512-[A-Za-z0-9+/]{86}==$/;
export const MAX_BUCKET_BYTES = 16 * 1024 * 1024;
export const MAX_CONTENT_BYTES = 512 * 1024 * 1024;
const MAX_LINE_CHARS = 64 * 1024;
const BATCH = 200;

export interface IndexEntry {
  key: string;
  integrity: string | null;
  time: number;
  size: number;
  metadata?: unknown;
}

/** The folder of the npm cache inside a cache root (the folder that is mounted). */
export const cacacheOf = (root: string): string => join(root, "npm", "_cacache");

export function contentPath(cacache: string, integrity: string): string | undefined {
  if (!SHA512_RE.test(integrity)) return undefined;
  const raw = Buffer.from(integrity.slice(7), "base64");
  if (raw.length !== 64 || raw.toString("base64") !== integrity.slice(7)) return undefined;
  const hex = raw.toString("hex");
  return join(cacache, "content-v2", "sha512", hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
}

export function bucketPath(cacache: string, key: string): string {
  const hex = createHash("sha256").update(key).digest("hex");
  return join(cacache, "index-v5", hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
}

/** The text of a plain file of at most `max` bytes (not a link), or undefined. */
export function readPlain(file: string, max: number): string | undefined {
  let fd: number | undefined;
  try {
    if (!lstatSync(file).isFile()) return undefined;
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > max) return undefined;
    const buf = Buffer.alloc(st.size);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The lines of an index file whose checksum is right (a half-written line is not); lines of other shapes are left out. */
export function readBucket(file: string): IndexEntry[] {
  const text = readPlain(file, MAX_BUCKET_BYTES);
  if (text === undefined) return [];
  const out: IndexEntry[] = [];
  for (const line of text.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab !== 40 || line.length > MAX_LINE_CHARS) continue;
    const json = line.slice(tab + 1);
    if (createHash("sha1").update(json).digest("hex") !== line.slice(0, tab)) continue; // the line check of the cacache format
    try {
      const v: unknown = JSON.parse(json);
      if (typeof v !== "object" || v === null) continue;
      const e = v as Record<string, unknown>;
      if (typeof e.key !== "string" || (typeof e.integrity !== "string" && e.integrity !== null)) continue;
      out.push({ key: e.key, integrity: e.integrity, time: typeof e.time === "number" ? e.time : 0, size: typeof e.size === "number" ? e.size : 0, metadata: e.metadata });
    } catch {
      // not JSON: skipped
    }
  }
  return out;
}

export function indexLine(e: IndexEntry): string {
  const json = JSON.stringify(e);
  return `\n${createHash("sha1").update(json).digest("hex")}\t${json}`;
}

const yieldLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Real sub-folders of a folder (a link is not one); a folder that is not there has none. */
export async function realDirs(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
}

/** Plain files of a folder (a link is not one). */
export async function plainFiles(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true })).filter((d) => d.isFile()).map((d) => d.name);
  } catch {
    return [];
  }
}

/** Calls `visit` for every file in the folders `depth` levels below `root`, as its path parts; in batches that let the event loop run. */
async function eachFile(root: string, depth: number, signal: AbortSignal, visit: (parts: string[]) => Promise<void>): Promise<void> {
  let count = 0;
  const walk = async (dir: string, parts: string[]): Promise<void> => {
    if (parts.length === depth) {
      for (const f of await plainFiles(dir)) {
        if (signal.aborted) throw new Error("cancelled");
        await visit([...parts, f]);
        if (++count % BATCH === 0) await yieldLoop();
      }
      return;
    }
    for (const d of await realDirs(dir)) await walk(join(dir, d), [...parts, d]);
  };
  await walk(root, []);
}

/**
 * Fills the cache of a run from the shared one: index files are copied, each content file becomes a link to its place under
 * the read-only mount of the shared cache. A write through the link fails inside the container. Links in the shared folder are not followed.
 */
export async function seedNpmCache(sharedRoot: string, runRoot: string, signal: AbortSignal): Promise<void> {
  const from = cacacheOf(sharedRoot);
  const to = cacacheOf(runRoot);
  await mkdir(to, { recursive: true, mode: 0o700 });
  const inContainer = posix.join(MOUNTS.sharedCache.target, "npm", "_cacache");
  await eachFile(join(from, "index-v5"), 2, signal, async (parts) => {
    const src = join(from, "index-v5", ...parts);
    const st = await lstat(src);
    if (!st.isFile() || st.size > MAX_BUCKET_BYTES) return;
    const dest = join(to, "index-v5", ...parts);
    await mkdir(join(dest, ".."), { recursive: true, mode: 0o700 });
    await copyFile(src, dest);
  });
  await eachFile(join(from, "content-v2", "sha512"), 2, signal, async (parts) => {
    const dest = join(to, "content-v2", "sha512", ...parts);
    await mkdir(join(dest, ".."), { recursive: true, mode: 0o700 });
    await symlink(posix.join(inContainer, "content-v2", "sha512", ...parts), dest);
  });
}
