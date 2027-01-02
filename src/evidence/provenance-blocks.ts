import { lstat, opendir } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { compareCodeUnits } from "../code-unit-order.js";
import { blockDir, parseBlock } from "../flow/blocks.js";
import { canonicalJson } from "./canonical.js";
import { sha256Hex } from "./identity.js";
import type { ProvenanceRun } from "./provenance.js";
import { BLOCK_ID_RE, type ProvenanceFields } from "./schema.js";
import { readPlainBytesAsync } from "./stream.js";

/**
 * The blocks a run records (#2160). The block folders are read by a bounded background job, never by the gather:
 * - a job lists at most BLOCK_ENTRIES_MAX names per folder, reads at most BLOCK_FILE_MAX_BYTES per file and BLOCK_TOTAL_MAX_BYTES in all,
 *   and has a deadline; nothing it finds is waited for;
 * - the result is cached per repository, tied to a fingerprint of the folders; a job on an unchanged state reads no file;
 * - `blockProvenanceOf` is sync and reads only a finished result: "unknown" while a job runs, after a failure, or with no job.
 * A job whose deadline passed is dropped (its result is not kept) and stops at its next step; its repository is not scanned again
 * until the work has really ended, so stuck file system calls cannot pile up.
 */

const UNKNOWN = "unknown";
export const BLOCK_ENTRIES_MAX = 200;
export const BLOCK_FILE_MAX_BYTES = 256 * 1024;
export const BLOCK_TOTAL_MAX_BYTES = 4 * 1024 * 1024;
export const BLOCK_SCAN_DEADLINE_MS = 5_000;
export const BLOCK_CACHE_MAX = 32;
/** The most jobs whose work is running at once. */
export const BLOCK_JOBS_MAX = 8;

export interface BlockEntryStat { ino: number; size: number; mtimeMs: number; ctimeMs: number; mode: number }

export interface BlockScanDeps {
  /** Names in a folder, at most max + 1 (so "more than max" shows). Rejects like fs does (ENOENT, ENOTDIR, EACCES). */
  listDir(dir: string, max: number): Promise<string[]>;
  /** lstat: never follows a link. */
  stat(path: string): Promise<BlockEntryStat>;
  /** The bytes of a plain file; undefined when it is gone; rejects for a link, a pipe, or more than maxBytes. */
  readPlain(path: string, maxBytes: number): Promise<Buffer | undefined>;
  deadlineMs: number;
  totalMaxBytes: number;
}

/** What a finished scan knows of one block file. `steps` is missing when the file could not be read. */
interface ScannedBlock { id: string; sha256: string; steps?: string[] }
type Scan = ScannedBlock[] | typeof UNKNOWN;
interface ScanResult { scan: Scan; /** fingerprint to reuse this scan with; undefined when it must not be reused */ state: string | undefined }

interface Entry {
  gen: number;
  /** The latest job has published its result. */
  done: boolean;
  /** Its work is still running (it may have passed its deadline). */
  running: boolean;
  scan: Scan;
  state: string | undefined;
  abort?: { aborted: boolean };
}

const entries = new Map<string, Entry>();
/** The jobs that have not published yet (tests wait for them). */
const publishing = new Set<Promise<void>>();

const defaultDeps = (): BlockScanDeps => ({
  async listDir(dir, max) {
    const d = await opendir(dir);
    const names: string[] = [];
    try {
      for await (const e of d) {
        names.push(e.name);
        if (names.length > max) break;
      }
    } finally {
      await d.close().catch(() => undefined); // already closed when the loop ended by itself
    }
    return names;
  },
  async stat(path) {
    const s = await lstat(path);
    return { ino: s.ino, size: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs, mode: s.mode };
  },
  readPlain: readPlainBytesAsync,
  deadlineMs: BLOCK_SCAN_DEADLINE_MS,
  totalMaxBytes: BLOCK_TOTAL_MAX_BYTES,
});

class Stopped extends Error {}

const codeOf = (e: unknown): string | undefined => (typeof e === "object" && e !== null ? (e as NodeJS.ErrnoException).code : undefined);
const isBlockFile = (name: string): boolean => extname(name) === ".yaml" || extname(name) === ".yml";

/** The work of one job. Rejects only with Stopped; every other failure is a result. */
async function scanBlocks(repo: string | undefined, prev: Entry | undefined, deps: BlockScanDeps, ctl: { aborted: boolean }): Promise<ScanResult> {
  const alive = () => {
    if (ctl.aborted) throw new Stopped("scan dropped");
  };
  const scopes = (repo ? ["repo", "global", "builtin"] : ["global", "builtin"]) as ("repo" | "global" | "builtin")[];
  const folders: { dir: string; names: string[] }[] = [];
  const fingerprint: string[] = [];
  for (const scope of scopes) {
    const dir = blockDir(scope, repo ?? "");
    let names: string[];
    try {
      names = await deps.listDir(dir, BLOCK_ENTRIES_MAX);
    } catch (e) {
      alive();
      const code = codeOf(e);
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      return { scan: UNKNOWN, state: undefined };
    }
    alive();
    if (names.length > BLOCK_ENTRIES_MAX) return { scan: UNKNOWN, state: undefined };
    names = [...names].sort(compareCodeUnits);
    fingerprint.push(`dir\0${dir}`);
    for (const name of names) {
      fingerprint.push(name);
      if (!isBlockFile(name)) continue;
      try {
        const s = await deps.stat(join(dir, name));
        fingerprint.push(`${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}:${s.mode}`);
      } catch (e) {
        fingerprint.push(`err:${codeOf(e) ?? "?"}`);
      }
      alive();
    }
    folders.push({ dir, names });
  }
  const state = sha256Hex(fingerprint.join("\n"));
  if (prev?.state === state && prev.scan !== UNKNOWN) return { scan: prev.scan, state };

  let transient = false; // a failure that may pass: this scan is not reused
  let remaining = deps.totalMaxBytes;
  const seen = new Set<string>();
  const out: ScannedBlock[] = [];
  for (const { dir, names } of folders) {
    for (const file of names) {
      if (!isBlockFile(file)) continue;
      const id = basename(file, extname(file));
      if (seen.has(id)) continue;
      seen.add(id);
      if (!BLOCK_ID_RE.test(id)) continue;
      const path = join(dir, file);
      let bytes: Buffer | undefined;
      try {
        bytes = await deps.readPlain(path, Math.min(BLOCK_FILE_MAX_BYTES, Math.max(0, remaining)));
      } catch (e) {
        alive();
        const code = codeOf(e);
        if (code !== undefined && code !== "ELOOP") transient = true; // a file system error; a link (ELOOP), a pipe or a size is not
        out.push({ id, sha256: UNKNOWN });
        continue;
      }
      alive();
      if (bytes === undefined) {
        transient = true; // listed, then gone or moved: not a gap to keep
        out.push({ id, sha256: UNKNOWN });
        continue;
      }
      remaining -= bytes.length;
      try {
        const block = parseBlock(bytes.toString("utf8"), id);
        out.push({ id, sha256: sha256Hex(bytes), steps: block.steps.map((s) => canonicalJson(s)) });
      } catch {
        // not a block: left out
      }
    }
  }
  return { scan: out, state: transient ? undefined : state };
}

function evict(): boolean {
  for (const [key, e] of entries) {
    if (e.running) continue;
    entries.delete(key);
    return true;
  }
  return false;
}

/**
 * Starts (or joins) the background scan of the block folders of a repository. Does nothing while the repository's previous work is
 * still running, or when too many scans run. Never throws, never waits.
 */
export function startBlockProvenance(repo: string | undefined, o: { deps?: Partial<BlockScanDeps> } = {}): void {
  try {
    const key = repo ?? "";
    let entry = entries.get(key);
    if (entry?.running) return;
    let running = 0;
    for (const e of entries.values()) if (e.running) running++;
    if (running >= BLOCK_JOBS_MAX) {
      // the refresh cannot start: the cached result may be of older blocks, so it is not given out until a job finishes
      if (entry) {
        entry.done = false;
        entry.scan = UNKNOWN;
        entry.state = undefined;
      }
      return;
    }
    if (!entry) {
      if (entries.size >= BLOCK_CACHE_MAX && !evict()) return;
      entry = { gen: 0, done: false, running: false, scan: UNKNOWN, state: undefined };
      entries.set(key, entry);
    }
    const e = entry;
    const deps: BlockScanDeps = { ...defaultDeps(), ...o.deps };
    const gen = ++e.gen;
    const ctl = { aborted: false };
    e.done = false;
    e.running = true;
    e.abort = ctl;
    const prev = { ...e };
    let published = false;
    const publish = (r: ScanResult) => {
      if (published) return;
      published = true;
      if (entries.get(key) !== e || e.gen !== gen) return;
      e.scan = r.scan;
      e.state = r.scan === UNKNOWN ? undefined : r.state;
      e.done = true;
    };
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<ScanResult>((resolve) => {
      timer = setTimeout(() => {
        ctl.aborted = true;
        resolve({ scan: UNKNOWN, state: undefined });
      }, deps.deadlineMs);
      timer.unref();
    });
    const work: Promise<ScanResult> = scanBlocks(repo, prev, deps, ctl).catch(() => ({ scan: UNKNOWN, state: undefined }));
    // the work keeps the repository busy until it has really ended, whatever the deadline did
    void work.then(() => {
      e.running = false;
    });
    const job: Promise<void> = Promise.race([work, deadline])
      .then(publish)
      .finally(() => {
        clearTimeout(timer);
        publishing.delete(job);
      });
    publishing.add(job);
  } catch {
    // no scan: the blocks stay "unknown"
  }
}

/** The blocks of a run from the finished scan of its repository. Sync; "unknown" when there is none or it is not finished. */
export function blockProvenanceOf(run: Pick<ProvenanceRun, "repo" | "flowDef">): ProvenanceFields["blocks"] {
  const steps = run.flowDef?.steps;
  if (!Array.isArray(steps)) return [];
  const entry = entries.get(run.repo ?? "");
  if (!entry?.done || entry.scan === UNKNOWN) return UNKNOWN;
  const inFlow = new Set(steps.map((s) => canonicalJson(s)));
  const out: { id: string; sha256: string }[] = [];
  for (const b of entry.scan) {
    if (b.steps === undefined) out.push({ id: b.id, sha256: UNKNOWN });
    else if (b.steps.every((s) => inFlow.has(s))) out.push({ id: b.id, sha256: b.sha256 });
  }
  out.sort((a, b) => compareCodeUnits(a.id, b.id));
  return out.length > BLOCK_ENTRIES_MAX ? UNKNOWN : out;
}

/** Tests only: resolves when every running job has published (at the latest at its deadline). */
export async function blockProvenanceSettled(): Promise<void> {
  while (publishing.size > 0) await Promise.all([...publishing]);
}

/** Tests: forget every result and drop the jobs that run. */
export function resetBlockProvenance(): void {
  for (const e of entries.values()) if (e.abort) e.abort.aborted = true;
  entries.clear();
  publishing.clear();
}
