/**
 * Is the Foundry drained (#1040)? No job in queue.json and no run that is running, in `runs/` and in the `runs` folder
 * of every workspace. It fails closed: when a place cannot be read, the answer is "unknown" and never "drained".
 * A run counts as running when its run.json says `running` and its process is alive, or no process is recorded. A
 * `running` record of a process that is gone was interrupted: nothing writes it any more, so it does not count.
 */
import { constants, type Dirent } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pidAlive } from "../home-migrate.js";
import { DEFAULT_WORKSPACE, validWorkspaceId } from "../workspaces/list.js";

export interface DrainState {
  queued: number;
  running: number;
  drained: boolean;
  /** Some part could not be read: the numbers may be too low. */
  unknown: boolean;
}

/** A larger run.json or queue file is not read: the answer is then "unknown". */
export const DRAIN_FILE_BYTES = 8 * 1024 * 1024;
const READS_AT_ONCE = 16;

const absent = (e: unknown) => ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "");

/** The JSON of a regular file; `"absent"` when there is none. Throws when it cannot be read, is too large or is not JSON. */
async function readJsonFile(file: string): Promise<{ value: unknown } | "absent"> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    if (absent(e)) return "absent";
    throw e;
  }
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size > DRAIN_FILE_BYTES) throw new Error("not a file that can be read");
    return { value: JSON.parse(await handle.readFile("utf8")) as unknown };
  } finally {
    await handle.close();
  }
}

async function entriesOf(dir: string): Promise<Dirent[]> {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (absent(e)) return [];
    throw e;
  }
}

/**
 * `home` holds queue.json. `runsDir` is the runs folder the server uses (`--runs-dir`, default `<home>/runs`); the
 * workspace folders are looked for beside it, as the server does.
 */
export async function drainState(home: string, o: { runsDir?: string } = {}): Promise<DrainState> {
  let queued = 0;
  let running = 0;
  let unknown = false;
  try {
    const queue = await readJsonFile(join(home, "queue.json"));
    if (queue !== "absent") {
      if (Array.isArray(queue.value)) queued = queue.value.length;
      else unknown = true;
    }
  } catch {
    unknown = true;
  }

  const mainRuns = o.runsDir ?? join(home, "runs");
  const runsDirs = [mainRuns];
  try {
    const container = join(dirname(mainRuns), "workspaces");
    for (const w of await entriesOf(container)) {
      if (!validWorkspaceId(w.name) || w.name === DEFAULT_WORKSPACE) continue;
      if (w.isSymbolicLink()) unknown = true; // a link is not followed, so its runs cannot be checked
      if (!w.isDirectory()) continue;
      const runs = join(container, w.name, "runs");
      try {
        if ((await lstat(runs)).isDirectory()) runsDirs.push(runs);
        else unknown = true;
      } catch (e) {
        if (!absent(e)) unknown = true;
      }
    }
  } catch {
    unknown = true;
  }

  const files: string[] = [];
  for (const dir of runsDirs) {
    try {
      for (const e of await entriesOf(dir)) if (e.isDirectory() || e.isSymbolicLink()) files.push(join(dir, e.name, "run.json"));
    } catch {
      unknown = true;
    }
  }
  let next = 0;
  const reader = async () => {
    while (next < files.length) {
      const file = files[next++]!;
      try {
        const read = await readJsonFile(file);
        if (read === "absent") continue;
        const run = read.value as { status?: unknown; pid?: unknown } | null;
        if (!run || typeof run !== "object") unknown = true;
        else if (run.status === "running" && (typeof run.pid !== "number" || pidAlive(run.pid))) running++;
      } catch {
        unknown = true;
      }
    }
  };
  await Promise.all(Array.from({ length: READS_AT_ONCE }, reader));
  return { queued, running, unknown, drained: !unknown && queued === 0 && running === 0 };
}
