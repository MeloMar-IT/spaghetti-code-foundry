import { execFile } from "node:child_process";
import { statfsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { runsArchiveDir } from "./engine/state.js";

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
  /** Size of the data folder on its own disk (disks mounted inside it are not counted). */
  dataBytes?: number;
  /** Used space outside the data folder, estimated when the sizes were read (total - free - data). */
  otherBytes?: number;
  /** Size of runs-archive/. */
  archiveBytes?: number;
  /** Sizes of the parts of the run folders. */
  runParts?: RunParts;
  /** True when a size reading failed. */
  sizesUnknown?: boolean;
  /** Why a reading failed. For the log only, never in evidence. */
  unknownWhy?: string;
}

export interface RunParts {
  workspaceBytes: number;
  homeBytes: number;
  tmpBytes: number;
  /** Run folders that still have a workspace/ folder. */
  workspaces: number;
}

export type DiskSizesValue = Pick<DiskInput, "runsBytes" | "biggest" | "dataBytes" | "archiveBytes" | "runParts" | "sizesUnknown" | "unknownWhy">;
export type DiskSizes = (dataDir: string, runsDir: string) => Promise<DiskSizesValue>;

export interface DuReading {
  ok: boolean;
  total?: number;
  entries: { rel: string[]; bytes: number }[];
  why?: string;
}

/** Reads the output of `du -k` of `dir`. A failure makes the whole reading unknown: no partial numbers. */
export function parseDu(dir: string, stdout: string, failure?: string): DuReading {
  const entries: { rel: string[]; bytes: number }[] = [];
  let total: number | undefined;
  const prefix = `${dir}/`;
  for (const line of stdout.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab < 1) continue;
    const kb = line.slice(0, tab).trim();
    if (!/^\d+$/.test(kb)) continue;
    const path = line.slice(tab + 1);
    const bytes = Number.parseInt(kb, 10) * 1024;
    if (path === dir) total = bytes;
    else if (path.startsWith(prefix)) entries.push({ rel: path.slice(prefix.length).split("/"), bytes });
  }
  const why = failure ?? (total === undefined ? "du printed no total" : undefined);
  if (why !== undefined) return { ok: false, entries: [], why };
  return { ok: true, total, entries };
}

/** The reason a `du` run failed, or undefined when it did not. */
export function duFailure(err: (Error & { code?: unknown; killed?: boolean; signal?: unknown }) | null): string | undefined {
  if (!err) return undefined;
  if (err.killed || err.signal) return "it took too long";
  if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return "its output was too large";
  if (err.code === "ENOENT") return "du is not installed";
  return `du exited with code ${String(err.code)}`;
}

/** The arguments of `du`. With `sameDisk`, `-x` keeps it on the disk of `dir` (no mounted folders). */
export function duArgs(dir: string, depth: 0 | 1 | 2, sameDisk = false): string[] {
  return ["-k", ...(sameDisk ? ["-x"] : []), "-d", String(depth), dir];
}

/** `du -k -d N` of a folder. Never rejects; a failure gives an unknown reading. */
export function duReading(dir: string, depth: 0 | 1 | 2, maxBuffer: number, timeoutMs: number, bin = "du", sameDisk = false): Promise<DuReading> {
  return new Promise((resolve) => {
    execFile(bin, duArgs(dir, depth, sameDisk), { timeout: timeoutMs, maxBuffer }, (err, stdout) => {
      resolve(parseDu(dir, String(stdout ?? ""), duFailure(err)));
    });
  });
}

/** Puts the two readings together. A reading that failed adds nothing and marks the sizes unknown. */
export function sizesOf(runs: DuReading, data: DuReading, runsName: string, archive: DuReading): DiskSizesValue {
  let runParts: RunParts | undefined;
  if (runs.ok) {
    runParts = { workspaceBytes: 0, homeBytes: 0, tmpBytes: 0, workspaces: 0 };
    for (const e of runs.entries) {
      if (e.rel.length !== 2) continue;
      const kind = e.rel[1];
      if (kind === "workspace") {
        runParts.workspaceBytes += e.bytes;
        runParts.workspaces += 1;
      } else if (kind === "workspace.removing") runParts.workspaceBytes += e.bytes;
      else if (kind === "home" || kind === "home.removing") runParts.homeBytes += e.bytes;
      else if (kind === "tmp") runParts.tmpBytes += e.bytes;
    }
  }
  const named: { name: string; bytes: number }[] = [];
  if (runs.ok) for (const e of runs.entries) if (e.rel.length === 1) named.push({ name: `runs/${e.rel[0]}`, bytes: e.bytes });
  if (data.ok) for (const e of data.entries) if (e.rel.length === 1 && e.rel[0] !== runsName) named.push({ name: e.rel[0]!, bytes: e.bytes });
  const biggest = named.sort((a, b) => b.bytes - a.bytes).slice(0, 5);
  // No fallback to the data reading: it stays on its own disk (du -x), so its runs entry may not count mounts.
  const runsBytes = runs.ok ? runs.total : undefined;
  const out: DiskSizesValue = { runsBytes, biggest };
  if (runParts) out.runParts = runParts;
  if (data.ok) out.dataBytes = data.total;
  if (archive.ok) out.archiveBytes = archive.total ?? 0;
  if (!runs.ok || !data.ok || !archive.ok) {
    out.sizesUnknown = true;
    out.unknownWhy = [
      !runs.ok ? `runs/: ${runs.why}` : "",
      !data.ok ? `data folder: ${data.why}` : "",
      !archive.ok ? `runs-archive/: ${archive.why}` : "",
    ].filter(Boolean).join("; ");
  }
  return out;
}

export type DuReader = (dir: string, depth: 0 | 1 | 2, maxBuffer: number, sameDisk: boolean) => Promise<DuReading>;
export type LookAt = (path: string) => Promise<unknown>;

/** The error code of a caught value, or "unknown". Never reads the message (it holds a path). */
function codeOf(err: unknown): string {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code)) return code;
  }
  return "unknown";
}

/** Reads runs-archive/. Only a missing folder (ENOENT) is empty; any other failure is an unknown reading. Never rejects. */
export async function archiveReading(dir: string, look: LookAt, read: (dir: string) => Promise<DuReading>): Promise<DuReading> {
  try {
    await look(dir);
  } catch (err) {
    if (codeOf(err) === "ENOENT") return { ok: true, total: 0, entries: [] };
    return { ok: false, entries: [], why: `it could not be looked at (${codeOf(err)})` };
  }
  try {
    return await read(dir);
  } catch (err) {
    return { ok: false, entries: [], why: `it could not be read (${codeOf(err)})` };
  }
}

/** The sizes with an injected du reader and an injected stat. Never throws. */
export function diskSizesWith(read: DuReader, look: LookAt): DiskSizes {
  return async (dataDir, runsDir) => {
    // runs-archive/ sits beside the runs folder, which may be outside the data folder.
    // The data folder is read on its own disk only (du -x), so the residual "used outside" compares like with like.
    const safe = async (dir: string, depth: 0 | 1 | 2, maxBuffer: number, sameDisk: boolean): Promise<DuReading> => {
      try {
        return await read(dir, depth, maxBuffer, sameDisk);
      } catch (err) {
        return { ok: false, entries: [], why: `it could not be read (${codeOf(err)})` };
      }
    };
    const [runs, data, arch] = await Promise.all([
      safe(runsDir, 2, 32 * 1024 * 1024, false),
      safe(dataDir, 1, 16 * 1024 * 1024, true),
      archiveReading(runsArchiveDir(runsDir), look, (d) => safe(d, 0, 1024 * 1024, false)),
    ]);
    return sizesOf(runs, data, basename(runsDir), arch);
  };
}

/** The real sizes: the data folder, the runs folder and its parts, runs-archive/, and the biggest folders. Never throws. */
export const readDiskSizes: DiskSizes = diskSizesWith(
  (dir, depth, maxBuffer, sameDisk) => duReading(dir, depth, maxBuffer, 120_000, "du", sameDisk),
  (p) => stat(p),
);

export interface DiskWatchOptions {
  dataDir: string;
  runsDir: string;
  freeSpace?: FreeSpace;
  sizes?: DiskSizes;
  now?: () => number;
  log?: (line: string) => void;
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
  let kept: { at: number; value: Partial<DiskInput> } | undefined;
  return async (percent) => {
    const space = free(o.dataDir);
    if (!space) return undefined;
    if (!underPercent(space, percent)) return space;
    if (!kept || now() - kept.at >= SIZES_EVERY_MS) {
      let value: Partial<DiskInput>;
      try {
        value = await sizes(o.dataDir, o.runsDir);
      } catch {
        value = { sizesUnknown: true, unknownWhy: "the sizes could not be read" };
      }
      if (value.dataBytes !== undefined) value = { ...value, otherBytes: Math.max(0, space.totalBytes - space.freeBytes - value.dataBytes) };
      if (value.sizesUnknown) o.log?.(`the sizes of the data folder are unknown: ${value.unknownWhy ?? "unknown"}`);
      kept = { at: now(), value };
    }
    return { ...space, ...kept.value };
  };
}
