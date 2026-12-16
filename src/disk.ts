import { execFile } from "node:child_process";
import { statfsSync } from "node:fs";
import { basename } from "node:path";

/** Free and total bytes of the disk a folder is on. */
export interface DiskSpace {
  freeBytes: number;
  totalBytes: number;
}

/** Reads the free space of the disk of `path`. Injected in tests, so no real disk is looked at. */
export type FreeSpace = (path: string) => DiskSpace | undefined;

/** The real free space (what a normal user may still write). Undefined when it cannot be read. Never throws. */
export const readFreeSpace: FreeSpace = (path) => {
  try {
    const s = statfsSync(path);
    const free = Number(s.bavail) * Number(s.bsize);
    const total = Number(s.blocks) * Number(s.bsize);
    return Number.isFinite(free) && Number.isFinite(total) && total > 0 ? { freeBytes: free, totalBytes: total } : undefined;
  } catch {
    return undefined;
  }
};

export const GB = 1024 ** 3;
export const freePercent = (d: DiskSpace): number => (d.totalBytes > 0 ? (d.freeBytes / d.totalBytes) * 100 : 100);

/** True when less than `percent` of the disk is free (0 turns the check off). */
export const underPercent = (d: DiskSpace, percent: number): boolean => percent > 0 && freePercent(d) < percent;

/** True when the free space of the disk of `path` can be read and is under `percent` (0 turns it off). Never throws. */
export function diskIsLow(freeSpace: FreeSpace, path: string, percent: number): boolean {
  try {
    const d = freeSpace(path);
    return !!d && underPercent(d, percent);
  } catch {
    return false;
  }
}

/** True when less than `gb` GB are free (0 turns the check off). */
export const underGb = (d: DiskSpace, gb: number): boolean => gb > 0 && d.freeBytes < gb * GB;

export const gbText = (bytes: number): string => `${(bytes / GB).toFixed(1)} GB`;

/** What the monitor says about a disk that is nearly full. */
export interface DiskInput extends DiskSpace {
  /** Size of the runs folder. */
  runsBytes?: number;
  /** The biggest folders (run folders, and the folders of the data folder), biggest first. Names only, no paths. */
  biggest?: { name: string; bytes: number }[];
}

export type DiskSizes = (dataDir: string, runsDir: string) => Promise<Pick<DiskInput, "runsBytes" | "biggest">>;

/** `du -k -d 1` of a folder: the size of each folder in it and of the folder itself. Empty when du fails or takes too long. */
function duDepthOne(dir: string, timeoutMs: number): Promise<{ total?: number; entries: { name: string; bytes: number }[] }> {
  return new Promise((resolve) => {
    // du exits non-zero when it could not read one file, but still prints the sizes it found
    execFile("du", ["-k", "-d", "1", dir], { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (_err, stdout) => {
      const entries: { name: string; bytes: number }[] = [];
      let total: number | undefined;
      for (const line of String(stdout ?? "").split("\n")) {
        const m = /^(\d+)\s+(\S.*)$/.exec(line);
        if (!m) continue;
        const bytes = Number(m[1]) * 1024;
        if (m[2] === dir) total = bytes;
        else entries.push({ name: basename(m[2]!), bytes });
      }
      resolve({ total, entries });
    });
  });
}

/** The real sizes: the runs folder and the biggest folders of it and of the data folder (at most 5 in all). Never throws. */
export const readDiskSizes: DiskSizes = async (dataDir, runsDir) => {
  const [runs, data] = await Promise.all([duDepthOne(runsDir, 120_000), duDepthOne(dataDir, 120_000)]);
  const named = (list: { name: string; bytes: number }[], prefix: string) => list.map((e) => ({ name: prefix + e.name, bytes: e.bytes }));
  const biggest = [...named(runs.entries, "runs/"), ...named(data.entries.filter((e) => e.name !== basename(runsDir)), "")]
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 5);
  return { runsBytes: runs.total ?? data.entries.find((e) => e.name === basename(runsDir))?.bytes, biggest };
};

export interface DiskWatchOptions {
  dataDir: string;
  runsDir: string;
  freeSpace?: FreeSpace;
  sizes?: DiskSizes;
  now?: () => number;
}

const SIZES_EVERY_MS = 60 * 60_000;

/**
 * The reading the monitor needs: the free space, and, only while it is under `percent`, the sizes. The sizes cost a walk
 * over the data folder, so they are kept for an hour. Undefined when the free space cannot be read.
 */
export function diskWatch(o: DiskWatchOptions): (percent: number) => Promise<DiskInput | undefined> {
  const free = o.freeSpace ?? readFreeSpace;
  const sizes = o.sizes ?? readDiskSizes;
  const now = o.now ?? Date.now;
  let kept: { at: number; value: Pick<DiskInput, "runsBytes" | "biggest"> } | undefined;
  return async (percent) => {
    const space = free(o.dataDir);
    if (!space) return undefined;
    if (!underPercent(space, percent)) return space;
    if (!kept || now() - kept.at >= SIZES_EVERY_MS) {
      try {
        kept = { at: now(), value: await sizes(o.dataDir, o.runsDir) };
      } catch {
        kept = { at: now(), value: {} };
      }
    }
    return { ...space, ...kept.value };
  };
}
