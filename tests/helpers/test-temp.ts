// The temporary folders of a test run: one run folder in the temp folder holds them all, and it is removed at the end.
// A later run removes the run folders of killed runs, and old flat leftovers of earlier versions, when it can show they
// are unused. No imports from vitest or src: tests/global-setup.ts and the browser harness load this too.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processRows } from "./stray-procs.js";

export const RUN_FOLDER_PREFIX = "scf-t-";
/** A folder with no valid owner, and an old flat folder, must be older than this before it is removed. */
export const LEFT_FOLDER_AGE_MS = 86_400_000;

const RUN_NAME = /^scf-t-[A-Za-z0-9]{6}$/;
const LEGACY_NAME = /^(?:factory-home|watch-home|docker-secrets|codex-home|git-config|test-keychain)-[A-Za-z0-9]{6}$/;

/** Makes a run folder with its owner file (the pid of this process). */
export function makeRunFolder(parent?: string): string {
  const dir = mkdtempSync(join(parent ?? tmpdir(), RUN_FOLDER_PREFIX));
  writeFileSync(join(dir, "owner.json"), JSON.stringify({ pid: process.pid, started: new Date().toISOString() }));
  return dir;
}

/** The pid in `<dir>/owner.json`, or undefined when the file is missing or not valid. */
export function readOwner(dir: string): number | undefined {
  try {
    const data: unknown = JSON.parse(readFileSync(join(dir, "owner.json"), "utf8"));
    if (typeof data !== "object" || data === null) return undefined;
    const { pid, started } = data as { pid?: unknown; started?: unknown };
    return typeof pid === "number" && Number.isInteger(pid) && pid > 0 && typeof started === "string" ? pid : undefined;
  } catch {
    return undefined;
  }
}

/** Is there a process with this pid? Only for a pid above 0: pid 0 or below would address a process group. */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The root may be removed only when the check for stray processes finished and found none. */
export function rootMayGo(checkFinished: boolean, strays: string | undefined): boolean {
  return checkFinished && strays === undefined;
}

let root: string | undefined;

/** Makes `dir` the run folder of this process. */
export function useTestTempRoot(dir: string): void {
  root = dir;
}

/** The run folder of this process. Without one from the global setup, it makes its own and removes it when the process exits. */
export function testTempRoot(): string {
  if (root === undefined) {
    const own = makeRunFolder();
    root = own;
    process.once("exit", () => {
      try {
        rmSync(own, { recursive: true, force: true });
      } catch {
        // a later run removes it
      }
    });
  }
  return root;
}

/** A new folder inside the run folder. */
export function testTempFolder(prefix: string): string {
  const base = testTempRoot();
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, prefix));
}

export interface LeftFolderSweep {
  parent?: string;
  keep?: string[];
  alive?: (pid: number) => boolean;
  /** The command lines of all processes, or undefined when they cannot be read. */
  commands?: () => string[] | undefined;
  now?: number;
  legacyLimit?: number;
  /** The sweep stops removing after this long; what is left goes in a later run. Default 5 s. */
  budgetMs?: number;
}

/** Removes the folders left behind by earlier runs that are provably unused. Returns the removed paths. */
export async function removeLeftFolders(o: LeftFolderSweep = {}): Promise<string[]> {
  const parent = o.parent ?? tmpdir();
  const alive = o.alive ?? pidAlive;
  const now = o.now ?? Date.now();
  const limit = o.legacyLimit ?? 1000;
  const keep = new Set(o.keep ?? []);
  const lines = (o.commands ?? (() => processRows()?.map((r) => r.command)))();
  if (!lines) return [];
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const removed: string[] = [];
  let legacy = 0;
  const until = Date.now() + (o.budgetMs ?? 5000);
  for (const name of await readdir(parent)) {
    if (Date.now() > until) break; // a run must not wait long for old folders
    const isRun = RUN_NAME.test(name);
    if (!isRun && !LEGACY_NAME.test(name)) continue;
    const path = join(parent, name);
    if (keep.has(path)) continue;
    try {
      const st = await lstat(path);
      if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) continue;
      if (lines.some((l) => l.includes(path))) continue;
      const old = now - st.mtimeMs > LEFT_FOLDER_AGE_MS;
      if (isRun) {
        const pid = readOwner(path);
        if (pid === undefined ? !old : alive(pid)) continue;
      } else {
        if (!old || legacy >= limit) continue;
        legacy++;
      }
      await rm(path, { recursive: true, force: true });
      removed.push(path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue; // another run removed it first
      console.error(`could not remove ${path}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return removed;
}
