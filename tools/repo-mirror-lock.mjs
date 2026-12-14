// The lock's holder file and the process groups of tools/repo-mirror (#1448): moved out of the tool so they can be tested
// without a clone. Importing this file starts nothing.
// The holder file also has `starts` (#1408): the start time of each group's leader, null when it could not be read. A group is
// signalled only when its leader still has that start time; a holder of the old format (no `starts`) is checked against the
// second the file was last written. A group that cannot be verified is never signalled and keeps the lock. Start times have
// one-second precision: a reused number whose new leader started in the same second as the recorded one is not told apart.
import { spawnSync } from "node:child_process";
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, statSync, writeSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";

export const NO_HOLDER_STALE_MS = 30_000;
export const GROUP_END_MS = 5_000;

export const START_RE = /^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d{1,2}:\d{2}:\d{2} \d{4}$/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The start time of a process as `ps -o lstart=` prints it (C locale, UTC); undefined when it cannot be told. */
export function processStart(pid) {
  const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    env: { ...process.env, LC_ALL: "C", TZ: "UTC0" }, encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"],
  });
  if (r.status !== 0 || typeof r.stdout !== "string") return undefined;
  const text = r.stdout.trim().replace(/\s+/g, " ");
  return START_RE.test(text) ? text : undefined;
}

/** Epoch ms (UTC) of a start time text; undefined when it is not one. */
export function parseStart(text) {
  const m = /^[A-Z][a-z]{2} ([A-Z][a-z]{2}) (\d{1,2}) (\d{1,2}):(\d{2}):(\d{2}) (\d{4})$/.exec(String(text));
  const month = m ? MONTHS.indexOf(m[1]) : -1;
  if (!m || month < 0) return undefined;
  return Date.UTC(Number(m[6]), month, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]));
}

/**
 * Whether a recorded group is still the one the dead holder started: "gone" (no process), "ours" (its leader has the
 * recorded start), "other" (a reused number), "unknown" (it cannot be told: never signal it).
 */
export function groupVerdict({ alive, leaderStart, recorded, holderMs }) {
  if (!alive) return "gone";
  if (leaderStart === undefined || recorded === null) return "unknown";
  if (typeof recorded === "string") return recorded === leaderStart ? "ours" : "other";
  const started = parseStart(leaderStart);
  if (started === undefined || holderMs === undefined) return "unknown";
  const written = Math.floor(holderMs / 1000);
  const second = Math.floor(started / 1000);
  if (second < written) return "ours";
  return second > written ? "other" : "unknown";
}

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
    const holderMs = statSync(join(dir, "holder")).mtimeMs;
    const groups = Array.isArray(h.groups) && holderMs > booted ? h.groups.filter((g) => Number.isInteger(g) && g > 0) : [];
    let starts;
    if (h.starts && typeof h.starts === "object" && !Array.isArray(h.starts)) {
      starts = {};
      for (const g of groups) starts[g] = typeof h.starts[g] === "string" && START_RE.test(h.starts[g]) ? h.starts[g] : null;
    }
    return { state: "dead", groups, starts, holderMs };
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
 * Ends what a dead holder started: SIGTERM, then SIGKILL after `termMs`. `dead` is `{ groups, starts, holderMs }` from
 * stateOf. A group is signalled only while its leader has the recorded start time (checked before each signal and on each
 * poll). A group that is no longer the recorded one counts as gone. True when none of those groups is left (after SIGKILL
 * the groups get `killMs` to disappear); false when one is left or cannot be verified.
 */
export async function endGroups(dead, pollMs, termMs = GROUP_END_MS, killMs = GROUP_END_MS, startOf = processStart) {
  // groups verified as ours before their SIGTERM: a number is not reused while any member lives, so a group that stays
  // alive after its leader has gone (a child that ignored SIGTERM) is still the one we verified
  const verified = new Set();
  const verdictOf = (g) => {
    const alive = groupAlive(g);
    const leaderStart = alive ? startOf(g) : undefined;
    const recorded = dead.starts ? (dead.starts[g] ?? null) : undefined;
    const v = groupVerdict({ alive, leaderStart, recorded, holderMs: dead.holderMs });
    return v === "unknown" && verified.has(g) && alive && leaderStart === undefined ? "ours" : v;
  };
  // "done": gone or not ours any more; "unknown": cannot be verified; "late": still ours after endMs
  const waitEnd = async (g, endMs) => {
    const limit = Date.now() + endMs;
    for (;;) {
      const v = verdictOf(g);
      if (v === "gone" || v === "other") return "done";
      if (v === "unknown") return "unknown";
      if (Date.now() > limit) return "late";
      await sleep(pollMs);
    }
  };
  for (const g of dead.groups) {
    let v = verdictOf(g);
    if (v === "unknown") return false;
    if (v !== "ours") continue;
    verified.add(g);
    signalGroup(g, "SIGTERM");
    let w = await waitEnd(g, termMs);
    if (w === "unknown") return false;
    if (w === "done") continue;
    v = verdictOf(g);
    if (v === "unknown") return false;
    if (v !== "ours") continue;
    signalGroup(g, "SIGKILL");
    w = await waitEnd(g, killMs);
    if (w !== "done") return false;
  }
  return true;
}
