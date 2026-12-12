// The lock's holder file and the process groups of tools/repo-mirror (#1448): moved out of the tool so they can be tested
// without a clone. Importing this file starts nothing.
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, statSync, writeSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";

export const NO_HOLDER_STALE_MS = 30_000;
export const GROUP_END_MS = 5_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Signals a whole process group (git-retry's shell and the git it runs); a gone group is not an error. */
export function signalGroup(pgid, signal) {
  try {
    process.kill(-pgid, signal);
  } catch {
    // the group is gone already
  }
}

export const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
};

/** Whether a process group still has a process (a group we may not signal counts as there). */
export const groupAlive = (pgid) => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
};

/** The holder file of a lock folder, parsed; undefined when there is none or it is not JSON. */
export const holderFile = (dir) => {
  try {
    return JSON.parse(readFileSync(join(dir, "holder"), "utf8"));
  } catch {
    return undefined;
  }
};

/** Writes the holder file: flushed to disk in a temporary file, then renamed over the old one. */
export function writeHolder(dir, holder) {
  const tmp = join(dir, `holder.${process.pid}.tmp`);
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, JSON.stringify(holder));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, join(dir, "holder"));
}

/** "live": its holder runs; "dead": it is gone (`groups`: its git groups); "free": released, or no holder for 30 s. */
export function stateOf(dir) {
  const h = holderFile(dir);
  if (Number.isInteger(h?.pid) && h.pid > 0) {
    if (pidAlive(h.pid)) return { state: "live" };
    const booted = Date.now() - uptime() * 1000;
    const groups = Array.isArray(h.groups) && statSync(join(dir, "holder")).mtimeMs > booted ? h.groups.filter((g) => Number.isInteger(g) && g > 0) : [];
    return { state: "dead", groups };
  }
  if (h && h.pid === null) return { state: "free" };
  try {
    return { state: Date.now() - statSync(dir).mtimeMs > NO_HOLDER_STALE_MS ? "free" : "live" };
  } catch {
    return { state: "free" }; // gone already
  }
}

/** Waits until a process group is gone, for at most endMs. */
export async function waitGroupGone(pgid, pollMs, endMs = GROUP_END_MS) {
  const limit = Date.now() + endMs;
  while (groupAlive(pgid)) {
    if (Date.now() > limit) return false;
    await sleep(pollMs);
  }
  return true;
}

/**
 * Ends what a dead holder started: SIGTERM, then SIGKILL after `termMs`. True when none of those groups is left
 * (after SIGKILL the groups get `killMs` to disappear).
 */
export async function endGroups(pgids, pollMs, termMs = GROUP_END_MS, killMs = GROUP_END_MS) {
  for (const g of pgids) {
    if (!groupAlive(g)) continue;
    signalGroup(g, "SIGTERM");
    if (await waitGroupGone(g, pollMs, termMs)) continue;
    signalGroup(g, "SIGKILL");
    if (!(await waitGroupGone(g, pollMs, killMs))) return false;
  }
  return true;
}
