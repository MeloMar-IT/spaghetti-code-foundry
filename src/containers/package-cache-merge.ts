import { createHash, randomBytes } from "node:crypto";
import { appendFile, lstat, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join } from "node:path";
import { type IndexEntry, MAX_CONTENT_BYTES, SHA512_RE, bucketPath, cacacheOf, contentPath, indexLine, plainFiles, readBucket, realDirs } from "./cacache.js";
import { type RegistryLookup, parseTarballKey } from "./npm-registry.js";

/**
 * The merge of a finished run's npm cache into the shared one (#1455). The service does this, never the run, and only after
 * the container is gone. An entry is shared only when its key is a tarball on registry.npmjs.org, its content has the sha512
 * it names, and the registry publishes the same checksum for that version. The index line is written here with fixed
 * metadata: nothing of what the run wrote about an entry (status, redirects, headers, size) reaches the shared cache.
 */

export interface MergeReport {
  shared: number;
  dropped: number;
  skipped: number;
}

export interface MergeOptions {
  runId: string;
  runRoot: string;
  sharedRoot: string;
  registry: RegistryLookup;
  signal: AbortSignal;
  budgetMs: number;
  log: (line: string) => void;
  now?: () => number;
  /** Index lines read per merge (default 100 000); only tests lower it. */
  maxIndexLines?: number;
}

const MAX_INDEX_LINES = 100_000;
const CHUNK = 64 * 1024;
const WHY = {
  hash: "its content does not match its sha512 checksum",
  registry: "the registry has another checksum",
  unchecked: "it could not be checked with the registry",
  missing: "its content is missing",
} as const;

const exists = async (p: string): Promise<boolean> => {
  try {
    return (await lstat(p)).isFile();
  } catch {
    return false;
  }
};

/** The index files of a cache (plain files in real folders). Listing stops early when `stop()` says so. */
async function bucketFiles(cacache: string, stop: () => boolean): Promise<string[]> {
  const out: string[] = [];
  const base = join(cacache, "index-v5");
  for (const a of await realDirs(base)) {
    for (const b of await realDirs(join(base, a))) {
      if (stop()) return out;
      for (const f of await plainFiles(join(base, a, b))) out.push(join(base, a, b, f));
    }
  }
  return out;
}

/**
 * The newest line of each key in the index files of a cache. Files are read one at a time, with a yield between them.
 * `stop()` is asked before each file (cancel or time is up); reading ends at `limit` lines. `unread` counts the index files
 * that were not started (a file that was started is counted as read, even if its lines were cut at the limit).
 */
async function latestEntries(cacache: string, limit: number, stop: () => boolean): Promise<{ entries: IndexEntry[]; unread: number }> {
  const latest = new Map<string, IndexEntry>();
  const files = await bucketFiles(cacache, stop);
  let lines = 0;
  let read = 0;
  for (const file of files) {
    if (stop() || lines >= limit) break;
    read++;
    for (const e of readBucket(file)) {
      if (lines >= limit) break;
      lines++;
      latest.set(e.key, e);
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return { entries: [...latest.values()], unread: files.length - read };
}

/** A sink that may take fewer bytes than it is given at each call, as a file handle may. */
export interface ByteSink {
  write(data: Uint8Array, offset: number, length: number): Promise<{ bytesWritten: number }>;
}

/** Writes all of `data`, looping over short writes. Exported so the short write can be tested with a fake sink. */
export async function writeAll(sink: ByteSink, data: Uint8Array): Promise<void> {
  let off = 0;
  while (off < data.length) {
    const { bytesWritten } = await sink.write(data, off, data.length - off);
    if (bytesWritten <= 0) throw new Error("the write made no progress");
    off += bytesWritten;
  }
}

/** Streams a plain file into a temp file and returns its size when its sha512 is `integrity`; the temp file is removed otherwise. */
async function copyVerified(src: string, tmp: string, integrity: string, signal: AbortSignal): Promise<number | undefined> {
  const input = await open(src, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let out: Awaited<ReturnType<typeof open>> | undefined;
  let ok = false;
  try {
    const st = await input.stat();
    if (!st.isFile() || st.size > MAX_CONTENT_BYTES) return undefined;
    out = await open(tmp, "wx", 0o600);
    const hash = createHash("sha512");
    const buf = Buffer.alloc(CHUNK);
    let total = 0;
    for (;;) {
      if (signal.aborted) throw new Error("cancelled");
      const { bytesRead } = await input.read(buf, 0, CHUNK, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_CONTENT_BYTES) return undefined;
      hash.update(buf.subarray(0, bytesRead));
      await writeAll(out, buf.subarray(0, bytesRead));
    }
    ok = `sha512-${hash.digest("base64")}` === integrity;
    return ok ? total : undefined;
  } finally {
    await input.close();
    await out?.close();
    if (!ok) await rm(tmp, { force: true });
  }
}

export async function mergeNpmCache(o: MergeOptions): Promise<MergeReport> {
  const now = o.now ?? Date.now;
  const deadline = now() + o.budgetMs;
  const report: MergeReport = { shared: 0, dropped: 0, skipped: 0 };
  const run = cacacheOf(o.runRoot);
  const shared = cacacheOf(o.sharedRoot);
  const tmpDir = join(shared, "tmp");
  await mkdir(tmpDir, { recursive: true, mode: 0o700 });
  const stop = (): boolean => o.signal.aborted || now() >= deadline;
  const { entries, unread } = await latestEntries(run, o.maxIndexLines ?? MAX_INDEX_LINES, stop);
  if (unread > 0) {
    report.skipped += unread;
    o.log(`npm cache of run ${o.runId}: the index was not read to the end (${unread} index files not read)`);
  }
  if (o.signal.aborted) return report;
  const lookups = new Map<string, Promise<ReadonlyMap<string, string> | undefined>>();
  const lookup = (name: string): Promise<ReadonlyMap<string, string> | undefined> => {
    let p = lookups.get(name);
    if (!p) {
      p = o.registry(name, o.signal).catch(() => undefined);
      lookups.set(name, p);
    }
    return p;
  };

  for (const [i, e] of entries.entries()) {
    if (o.signal.aborted) return report;
    if (now() >= deadline) {
      report.skipped += entries.length - i;
      o.log(`npm cache of run ${o.runId}: the time for the merge is over`);
      break;
    }
    const tar = parseTarballKey(e.key);
    if (!tar || e.integrity === null || !SHA512_RE.test(e.integrity)) {
      report.skipped++;
      continue;
    }
    const integrity = e.integrity;
    const bucket = bucketPath(shared, e.key);
    const have = readBucket(bucket).filter((x) => x.key === e.key).pop();
    if (have?.integrity === integrity) continue; // the shared cache has it
    const drop = (why: string): void => {
      report.dropped++;
      o.log(`dropped ${tar.name}@${tar.version} from the npm cache of run ${o.runId}: ${why}`);
    };
    const sharedContent = contentPath(shared, integrity);
    const runContent = contentPath(run, integrity);
    if (!sharedContent || !runContent) {
      report.skipped++;
      continue;
    }
    const tmp = join(tmpDir, `${randomBytes(12).toString("hex")}.tmp`);
    let size: number | undefined;
    const present = await exists(sharedContent);
    if (present) {
      size = (await lstat(sharedContent)).size; // verified when it was shared; never overwritten
    } else {
      try {
        size = await copyVerified(runContent, tmp, integrity, o.signal);
      } catch {
        // a missing file, a link (ELOOP), or a read error: the content cannot be used
        if (o.signal.aborted) return report;
        drop(WHY.missing);
        continue;
      }
      if (size === undefined) {
        drop(WHY.hash);
        continue;
      }
    }
    try {
      const versions = await lookup(tar.name);
      if (o.signal.aborted) return report;
      const published = versions?.get(tar.version);
      if (published === undefined) {
        drop(WHY.unchecked);
        continue;
      }
      if (published !== integrity) {
        drop(WHY.registry);
        continue;
      }
      if (!present) {
        await mkdir(dirname(sharedContent), { recursive: true, mode: 0o700 });
        if (await exists(sharedContent)) await rm(tmp, { force: true });
        else await rename(tmp, sharedContent);
      }
      await mkdir(dirname(bucket), { recursive: true, mode: 0o700 });
      await appendFile(
        bucket,
        indexLine({
          key: e.key,
          integrity,
          time: now(),
          size,
          metadata: { url: tar.url, reqHeaders: {}, resHeaders: { "content-type": "application/octet-stream", "content-length": String(size) } },
        }),
        { mode: 0o600 },
      );
      report.shared++;
    } finally {
      await rm(tmp, { force: true });
    }
  }
  o.log(`npm cache of run ${o.runId}: shared ${report.shared}, dropped ${report.dropped}, not shared ${report.skipped}`);
  return report;
}

/** Removes the temp files of merges that were cut off (only when no merge runs). */
export async function clearMergeTemp(sharedRoot: string): Promise<void> {
  const tmp = join(cacacheOf(sharedRoot), "tmp");
  try {
    for (const f of await readdir(tmp)) await rm(join(tmp, f), { recursive: true, force: true });
  } catch {
    // no such folder
  }
}
