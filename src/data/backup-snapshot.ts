/**
 * A copy of the files a backup takes (#1045), made while the Foundry works: copy, then look what changed and copy that
 * again, a few times. Runs that were going on are marked as interrupted in the copy. The copy is a data folder of its
 * own that `writeBundle` reads. Without a passphrase a secret is never copied: an empty file stands in for it, so that
 * the manifest still lists it as left out. Links are never followed.
 */
import { constants, copyFileSync, lstatSync, mkdirSync, rmSync, utimesSync, writeFileSync as writeFileSyncNode } from "node:fs";
import { copyFile, lstat, mkdir, readFile, realpath, rm, truncate, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { settleSonarHoldForCopy } from "../auth/repos.js";
import { markHoldSnapshot } from "./import-sonar-hold.js";
import { withAuthLock } from "../auth/store.js";
import { pidAlive } from "../home-migrate.js";
import { BundleError, takenItem } from "./bundle.js";
import { matchItem, type CatalogueItem } from "./catalogue.js";
import { cutTimeOf, runFolderOf } from "./cut.js";
import { dataInventory, timeInRecord } from "./inventory.js";
import type { ManifestSnapshot } from "./manifest.js";
import type { Selection } from "./selection.js";
import { compareCodeUnits } from "../code-unit-order.js";

export const RUNNING_REASON = "interrupted: it was still running when the backup was made";
/** How often what changed is copied again. */
const ROUNDS = 3;
const MAX_LISTED = 50;
/** Files that are copied together, under the auth lock (the data keys of the credentials are in the secret file). */
const PAIR = ["credentials.json", "secrets.json"];
const RUN_JSON_BYTES = 4_000_000;

export interface SnapshotOptions {
  home: string;
  /** An empty folder outside the data folder. */
  to: string;
  selection: Selection;
  /** Copy secrets too (the bundle is encrypted). */
  secrets: boolean;
  now: number;
  signal?: AbortSignal;
  /** For tests: runs after each round of copying. */
  afterCopy?: (round: number) => void | Promise<void>;
}

const codeOf = (e: unknown) => (e as NodeJS.ErrnoException).code ?? "error";
const gone = (e: unknown) => ["ENOENT", "ENOTDIR", "ELOOP"].includes(codeOf(e));

/** What tells that a file is another one than before; undefined when it is not a regular file inside the data folder. */
async function stampOf(full: string): Promise<{ stamp: string; atime: Date; mtime: Date } | undefined> {
  try {
    const st = await lstat(full);
    if (!st.isFile() || (await realpath(dirname(full))) !== dirname(full)) return undefined;
    return { stamp: `${st.ino}:${st.size}:${st.mtimeMs}:${st.mode}`, atime: st.atime, mtime: st.mtime };
  } catch (e) {
    if (gone(e)) return undefined;
    throw new BundleError(`a file cannot be read (${codeOf(e)})`);
  }
}

export async function snapshotData(o: SnapshotOptions): Promise<ManifestSnapshot> {
  const home = await realpath(o.home);
  settleSonarHoldForCopy(home);
  const taken = takenItem(o.selection, o.selection.state);
  const cut = cutTimeOf(o.selection.history.runs, o.now);
  /** path -> stamp of the file when it was copied */
  const copied = new Map<string, string>();
  const old = new Map<string, boolean>();

  /** A run folder that the bundle will leave out: only its run.json is copied. */
  const dropped = async (folder: string): Promise<boolean> => {
    if (o.selection.history.runs === "none") return true;
    if (cut === null) return false;
    let known = old.get(folder);
    if (known === undefined) {
      const file = join(home, folder, "run.json");
      const st = await lstat(file).catch(() => undefined);
      const text = st?.isFile() && st.size <= RUN_JSON_BYTES ? await readFile(file, "utf8").catch(() => undefined) : undefined;
      const started = timeInRecord(text, "startedAt");
      known = started !== undefined && started < cut;
      old.set(folder, known);
    }
    return known;
  };

  /**
   * `credentials.json` and `secrets.json` belong together (the data keys of the credentials are in the secret file), so both
   * are copied inside one auth lock: a key change cannot land between the two copies.
   */
  const copyPair = (item: CatalogueItem): void => {
    withAuthLock(() => {
      for (const name of PAIR) {
        const from = join(home, name);
        const to = join(o.to, name);
        let st;
        try {
          st = lstatSync(from);
        } catch (e) {
          if (gone(e)) {
            rmSync(to, { force: true });
            copied.delete(name);
            continue;
          }
          throw new BundleError(`a file cannot be read (${codeOf(e)})`);
        }
        if (!st.isFile()) continue;
        mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
        rmSync(to, { force: true });
        if (item.sensitivity === "secret" && !o.secrets) writeFileSyncNode(to, "", { mode: 0o600 });
        else {
          try {
            copyFileSync(from, to, constants.COPYFILE_FICLONE);
          } catch (e) {
            throw new BundleError(`${name} cannot be copied (${codeOf(e)})`);
          }
          utimesSync(to, st.atime, st.mtime);
        }
        copied.set(name, `${st.ino}:${st.size}:${st.mtimeMs}:${st.mode}`);
      }
    });
  };

  const copy = async (path: string, item: CatalogueItem, found: { stamp: string; atime: Date; mtime: Date }) => {
    if (PAIR.includes(path)) return copyPair(item);
    const from = join(home, path);
    const to = join(o.to, path);
    await mkdir(dirname(to), { recursive: true, mode: 0o700 });
    await rm(to, { force: true });
    if (item.sensitivity === "secret" && !o.secrets) await writeFile(to, "", { mode: 0o600 });
    else {
      try {
        // a clone where the file system can: instant, and no extra space
        await copyFile(from, to, constants.COPYFILE_FICLONE);
      } catch (e) {
        if (gone(e)) return;
        throw new BundleError(`${path} cannot be copied (${codeOf(e)})`);
      }
      await utimes(to, found.atime, found.mtime);
    }
    copied.set(path, found.stamp);
  };

  /** One pass over the data folder: copies what is new or changed, removes what is gone. Gives the paths it touched. */
  const pass = async (): Promise<string[]> => {
    const inv = await dataInventory(home, undefined, { files: taken });
    const byId = new Map(inv.items.map((i) => [i.id, i]));
    const unread = (inv.fileErrors ?? []).filter((e) => {
      if (e.stray) return false;
      const item = e.id ? byId.get(e.id) : (matchItem(e.path, "file") ?? matchItem(e.path, "dir"));
      return !item || taken(item);
    });
    if (unread.length) throw new BundleError("some parts of the data folder could not be read", unread.slice(0, 20).map((e) => `${e.path}: ${e.code}`));
    const touched: string[] = [];
    const there = new Set<string>();
    for (const f of inv.files ?? []) {
      if (o.signal?.aborted) throw new BundleError("cancelled");
      if (f.type !== "file") continue;
      const folder = runFolderOf(f.path);
      if (folder && f.path !== `${folder}/run.json` && (await dropped(folder))) continue;
      const found = await stampOf(join(home, f.path));
      if (!found) continue;
      there.add(f.path);
      if (copied.get(f.path) === found.stamp) continue;
      await copy(f.path, byId.get(f.id)!, found);
      touched.push(f.path);
    }
    for (const path of [...copied.keys()]) {
      if (there.has(path)) continue;
      await rm(join(o.to, path), { force: true });
      copied.delete(path);
      touched.push(path);
    }
    return touched;
  };

  await pass();
  await o.afterCopy?.(0);
  let changed: string[] = [];
  for (let round = 1; round <= ROUNDS; round++) {
    changed = await pass();
    if (!changed.length) break;
    await o.afterCopy?.(round);
  }
  await markHoldSnapshot(home, o.to, copied.get("repos.json"));
  // a log that was still being written may end in half a line
  for (const path of changed) if (path.endsWith(".jsonl") && copied.has(path)) await endAtLine(join(o.to, path));

  const running: string[] = [];
  for (const path of copied.keys()) {
    const folder = runFolderOf(path);
    if (!folder || path !== `${folder}/run.json` || (await dropped(folder))) continue;
    if (await markRunning(join(o.to, path))) running.push(folder.slice(folder.lastIndexOf("/") + 1));
  }
  return { at: new Date(o.now).toISOString(), running: running.sort(compareCodeUnits), changed: changed.sort(compareCodeUnits).slice(0, MAX_LISTED) };
}

async function endAtLine(file: string): Promise<void> {
  const bytes = await readFile(file);
  const end = bytes.lastIndexOf(10) + 1;
  if (end < bytes.length) await truncate(file, end);
}

/** Saves the copy of a run that was going on as interrupted. A record of a process that is gone stays as it is. */
async function markRunning(file: string): Promise<boolean> {
  let run: Record<string, unknown>;
  try {
    run = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  } catch {
    return false;
  }
  if (run?.status !== "running" || (typeof run.pid === "number" && !pidAlive(run.pid))) return false;
  const st = await lstat(file);
  const next: Record<string, unknown> = { ...run, status: "failed", reason: RUNNING_REASON, finishedAt: run.finishedAt ?? st.mtime.toISOString() };
  delete next.pid;
  delete next.stepStartedAt;
  delete next.modelWait;
  delete next.waiting;
  await writeFile(file, JSON.stringify(next, null, 2));
  await utimes(file, st.atime, st.mtime);
  return true;
}
