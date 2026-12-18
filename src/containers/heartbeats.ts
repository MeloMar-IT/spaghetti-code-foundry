/**
 * The heartbeats of the run containers as the server sees them (#1572). When every run container stops beating at once, Docker's
 * file sharing stopped: the step says so, and its retry waits until Docker answers again.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { pause } from "../engine/transient-retry.js";
import type { ContainerClient } from "./run-steps.js";

export const DOCKER_SHARING_STOPPED = "Docker's file sharing stopped (the run containers do not answer); restart Docker Desktop";

/** How long a heartbeat must not change before it counts as stopped. Below the relay's own 30 s. */
export const HEARTBEAT_STALE_MS = 20_000;
const TICK_MS = 1000;
/** How long a held retry waits for Docker (10 minutes). Persisted as a deadline, so a restart keeps it. */
export const DOCKER_HOLD_MS = 600_000;
const HOLD_EVERY_MS = 5000;
const ASK_TIMEOUT_MS = 10_000;
/** Heartbeat changes in a row that show a live step runner again: one late write is not enough. */
const PROGRESS_NEEDED = 2;

/** A plain file of at most `max` bytes that the container wrote, or undefined. Links, pipes and other things are not read. */
export function readSmall(dir: string, name: string, max: number): string | undefined {
  try {
    const d = lstatSync(dir);
    if (!d.isDirectory() || d.isSymbolicLink()) return undefined;
    const file = join(dir, name);
    const st = lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) return undefined;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const fst = fstatSync(fd);
      if (!fst.isFile() || fst.ino !== st.ino || fst.dev !== st.dev) return undefined;
      const buf = Buffer.alloc(Math.min(max, fst.size));
      const n = readSync(fd, buf, 0, buf.length, 0);
      return buf.subarray(0, n).toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

export const readHeartbeat = (resultsDir: string): string | undefined => readSmall(resultsDir, "heartbeat", 64);

/** The result folder of every run container this process has now, by run id. */
const active = new Map<string, string>();
/** Runs that were found stopped with all the others: their removal does not take that evidence away from a check still going on. */
const foundStopped = new Set<string>();

export function watchRunHeartbeat(runId: string, resultsDir: string): void {
  foundStopped.delete(runId);
  active.set(runId, resultsDir);
}

export function forgetRunHeartbeat(runId: string): void {
  active.delete(runId);
}

export const watchedRuns = (): ReadonlyMap<string, string> => new Map(active);

export interface SharingAsk {
  client: ContainerClient;
  runId: string;
  /** How long the other heartbeats must not change (default: as long as the run's own). */
  sampleMs?: number;
  askTimeoutMs?: number;
  signal?: AbortSignal;
  /** Only tests give another one. */
  pause?: typeof pause;
}

/**
 * Whether the other run containers stopped beating too. With no other run to compare with: whether the container service does not
 * answer. A run that ends normally while it is looked at is left out. False when the signal aborts.
 */
export async function sharingStopped(o: SharingAsk): Promise<boolean> {
  const sleep = o.pause ?? pause;
  const sampleMs = o.sampleMs ?? HEARTBEAT_STALE_MS;
  const tickMs = Math.max(1, Math.min(TICK_MS, Math.ceil(sampleMs / 4)));
  let peers = [...active].filter(([id]) => id !== o.runId).map(([id, dir]) => ({ id, dir, first: readHeartbeat(dir) }));
  for (let waited = 0; peers.length > 0 && waited < sampleMs; waited += tickMs) {
    if (!(await sleep(tickMs, o.signal))) return false;
    peers = peers.filter((p) => active.get(p.id) === p.dir || foundStopped.has(p.id));
    // one that still beats: only this container hangs
    if (peers.some((p) => active.has(p.id) && readHeartbeat(p.dir) !== p.first)) return false;
  }
  let stopped = peers.length > 0;
  if (!stopped) {
    try {
      const r = await o.client.request({ op: "status", runId: o.runId }, { timeoutMs: o.askTimeoutMs ?? ASK_TIMEOUT_MS, ...(o.signal ? { signal: o.signal } : {}) });
      stopped = !r.ok;
    } catch {
      stopped = true;
    }
  }
  if (o.signal?.aborted) return false;
  if (stopped) foundStopped.add(o.runId);
  return stopped;
}

export type HoldResult = "retry" | "fail" | "cancelled";

export interface HoldAsk {
  client: ContainerClient;
  runId: string;
  resultsDir: string;
  log: (line: string) => void;
  step: string;
  /** The retry that waits, for the log. */
  retry: { attempt: number; of: number };
  signal?: AbortSignal;
  waitMs?: number;
  everyMs?: number;
  askTimeoutMs?: number;
  /** Only tests give another clock and pause. */
  now?: () => number;
  pause?: typeof pause;
}

/**
 * Holds back the retry of a step until the container service says the run container runs and its heartbeat goes on again
 * ("retry"). "fail" when the container is gone, or nothing of this happens within the wait.
 */
export async function holdShellRetry(o: HoldAsk): Promise<HoldResult> {
  const sleep = o.pause ?? pause;
  const now = o.now ?? Date.now;
  const waitMs = o.waitMs ?? DOCKER_HOLD_MS;
  const until = now() + waitMs;
  o.log(`    ⏸ ${o.step}: waiting for Docker to answer again before retry ${o.retry.attempt} of ${o.retry.of} (at most ${Math.ceil(waitMs / 60_000)} min)`);
  let last = readHeartbeat(o.resultsDir);
  let progress = 0;
  for (;;) {
    if (!(await sleep(o.everyMs ?? HOLD_EVERY_MS, o.signal))) return "cancelled";
    let state: string | undefined;
    try {
      const r = await o.client.request({ op: "status", runId: o.runId }, { timeoutMs: o.askTimeoutMs ?? ASK_TIMEOUT_MS, ...(o.signal ? { signal: o.signal } : {}) });
      if (r.ok) state = r.state ?? "unknown";
    } catch {
      // no answer: ask again
    }
    if (o.signal?.aborted) return "cancelled";
    if (state !== undefined && state !== "running") {
      o.log(`    ! ${o.step}: ${DOCKER_SHARING_STOPPED} — the run container is gone after Docker came back; no retry`);
      return "fail";
    }
    const beat = readHeartbeat(o.resultsDir);
    progress = beat !== undefined && last !== undefined && beat !== last ? progress + 1 : 0;
    last = beat;
    if (state === "running" && progress >= PROGRESS_NEEDED) {
      o.log(`    ▶ ${o.step}: Docker answers again — trying again now`);
      return "retry";
    }
    if (now() >= until) {
      o.log(`    ! ${o.step}: ${DOCKER_SHARING_STOPPED} — Docker did not answer in time; no retry`);
      return "fail";
    }
  }
}
