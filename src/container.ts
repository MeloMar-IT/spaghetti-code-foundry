// Container mode (#1369): the decisions of the clean stop and the liveness check. The server wires them in cli.ts.
import { EventEmitter } from "node:events";
import { get, type IncomingMessage } from "node:http";
import { parseArgs } from "node:util";
import type { Scheduler } from "./queue/scheduler.js";
import { uncuttableRuns } from "./safe-restart.js";

export const DEFAULT_STOP_GRACE_SECONDS = 20;
export const MAX_STOP_GRACE_SECONDS = 3600;
/** How long the stop waits for the interrupted runs to end. */
export const STOP_INTERRUPT_MS = 10_000;
const SAVE_TRIES = 3;
const DEFAULT_PORT = 4777;
const LIVE_TIMEOUT_MS = 5_000;
const LIVE_MAX_BYTES = 1024;

/** The grace time of SCF_STOP_GRACE_SECONDS; a bad value gives the default and a line that says so. */
export function stopGrace(env: NodeJS.ProcessEnv = process.env): { ms: number; problem?: string } {
  const raw = env.SCF_STOP_GRACE_SECONDS;
  const fallback = DEFAULT_STOP_GRACE_SECONDS * 1000;
  if (!raw) return { ms: fallback };
  const n = /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : Number.NaN;
  if (n <= MAX_STOP_GRACE_SECONDS) return { ms: n * 1000 };
  return { ms: fallback, problem: `SCF_STOP_GRACE_SECONDS must be a whole number of seconds from 0 to ${MAX_STOP_GRACE_SECONDS}; using ${DEFAULT_STOP_GRACE_SECONDS}` };
}

/** Only SIGTERM in a container takes the clean stop; everything else stops as before. */
export function stopsInContainer(signal: NodeJS.Signals, container: boolean): boolean {
  return container && signal === "SIGTERM";
}

export interface ContainerStopOptions {
  scheduler: Pick<Scheduler, "queue" | "currentStep" | "interrupt" | "retryResumes" | "reserveResumes" | "drain" | "close">;
  graceMs: number;
  /** True for the source of a run that a watcher resumes. All other interrupted runs get a saved resume job. */
  watcherResumes?: (source: string | undefined) => boolean;
  log: (m: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  everyMs?: number;
  interruptMs?: number;
}

export interface ContainerStopResult {
  /** Runs that were still in a step that must not be cut when the grace time was over. */
  cut: { runId: string; step: string }[];
  interrupted: string[];
  stopped: boolean;
  saved: boolean;
}

/**
 * The clean stop: nothing starts any more, runs in a step that must not be cut get the grace time, then every active run is
 * interrupted. A resume is saved before the run ends, because the process may be killed at any moment. Never throws.
 */
export async function stopForContainer(o: ContainerStopOptions): Promise<ContainerStopResult> {
  const s = o.scheduler;
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const every = o.everyMs ?? 500;
  const result: ContainerStopResult = { cut: [], interrupted: [], stopped: false, saved: false };
  const names = (runs: { runId: string; step: string }[]) =>
    runs.slice(0, 5).map((r) => `${r.runId} (${r.step})`).join(", ") + (runs.length > 5 ? `, and ${runs.length - 5} more` : "");
  try {
    s.drain();
    // close() too: an export or a cancelled restart that calls resume() during the stop must not start anything
    s.close();
    o.log("container: stopping — no new runs start");
    // the resumes are saved before the wait: a process killed during the grace time keeps them
    s.reserveResumes((q) => !o.watcherResumes?.(q.source));
    const start = now();
    let told = "";
    for (let held = uncuttableRuns(s); held.length && now() - start < o.graceMs; held = uncuttableRuns(s)) {
      const line = names(held);
      if (line !== told) o.log(`container: waits up to ${Math.round(o.graceMs / 1000)} s for ${line}`);
      told = line;
      await sleep(every);
    }
    result.cut = uncuttableRuns(s);
    if (result.cut.length) o.log(`container: the grace time is over; cutting ${names(result.cut)}`);
    const ids = s.queue().active.map((a) => a.runId);
    result.interrupted = ids;
    const resume = (q: { source?: string }) => !o.watcherResumes?.(q.source);
    result.stopped = !ids.length || (await s.interrupt(ids, o.interruptMs ?? STOP_INTERRUPT_MS, { resume, saveFirst: true }).catch(() => false));
    if (!result.stopped) o.log("container: not every run stopped in time");
    result.saved = s.retryResumes();
    for (let tries = 1; !result.saved && tries < SAVE_TRIES; tries++) {
      await sleep(every);
      result.saved = s.retryResumes();
    }
    if (!result.saved) o.log(`container: ✘ a resume could not be saved; a run of these that does not resume by itself can be resumed on its page: ${ids.join(", ")}`);
    o.log("container: runs stopped; exiting");
  } catch (e) {
    result.stopped = false;
    result.saved = false;
    o.log(`container: ✘ the clean stop failed (${e instanceof Error ? e.message : String(e)}); exiting`);
  }
  return result;
}

/** Errors that mean nothing listens on this address, so the next one is tried. */
const NOT_THERE = new Set(["ECONNREFUSED", "EADDRNOTAVAIL", "ENETUNREACH", "EAFNOSUPPORT"]);

interface Answer {
  ok: boolean;
  why?: string;
  next?: true;
}

/** The parts of a response and a request that the check uses: the real ones from node:http, or fakes in tests. */
export interface LiveResponse extends EventEmitter {
  statusCode?: number;
  setEncoding(encoding: "utf8"): void;
}
export interface LiveRequest extends EventEmitter {
  destroy(): void;
}
/** How the check reaches the server and counts its time. Tests pass fakes; the real one uses node:http and the clock. */
export interface LiveTransport {
  request(o: { host: string; port: number; path: string }, onResponse: (res: LiveResponse) => void): LiveRequest;
  /** Calls `fn` once after `ms`; the result cancels the call. */
  setTimer(fn: () => void, ms: number): () => void;
}

export const realLiveTransport: LiveTransport = {
  request: (o, onResponse) => get({ ...o, agent: false }, (res: IncomingMessage) => onResponse(res)),
  setTimer: (fn, ms) => {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
};

/** One request, ended at the latest when `timeoutMs` is over, however slowly the answer trickles in. */
function ask(host: string, port: number, timeoutMs: number, transport: LiveTransport): Promise<Answer> {
  return new Promise((resolve) => {
    let cancelTimer = () => {};
    let req: LiveRequest | undefined;
    let done = false;
    const finish = (a: Answer) => {
      if (done) return;
      done = true;
      cancelTimer();
      req?.destroy();
      resolve(a);
    };
    const failed = (e: NodeJS.ErrnoException) => finish({ ok: false, why: e.code ?? e.message, ...(NOT_THERE.has(e.code ?? "") ? { next: true as const } : {}) });
    const read = (res: LiveResponse) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d: string) => {
        body += d;
        if (body.length > LIVE_MAX_BYTES) finish({ ok: false, why: "the answer is too long" });
      });
      res.on("error", failed);
      res.on("end", () => finish(judge(res.statusCode, body)));
      // a connection that closes before the answer is complete does not always give an error
      res.on("close", () => finish({ ok: false, why: "the answer was cut off" }));
    };
    cancelTimer = transport.setTimer(() => finish({ ok: false, why: "no answer in time" }), timeoutMs);
    req = transport.request({ host, port, path: "/api/live" }, read);
    req.on("error", failed);
  });
}

function judge(status: number | undefined, body: string): Answer {
  if (status !== 200) return { ok: false, why: `status ${status}` };
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === "object" && parsed !== null && "ok" in parsed && parsed.ok === true) return { ok: true };
  } catch {
    // not JSON: the same wrong answer
  }
  return { ok: false, why: "not the expected answer" };
}

/** Asks /api/live on this computer. `timeoutMs` covers all addresses together. Never rejects. */
export async function liveCheck(o: { port: number; hosts?: string[]; timeoutMs?: number; transport?: LiveTransport; now?: () => number }): Promise<{ ok: boolean; why?: string }> {
  const transport = o.transport ?? realLiveTransport;
  const now = o.now ?? Date.now;
  const until = now() + (o.timeoutMs ?? LIVE_TIMEOUT_MS);
  let last: Answer = { ok: false, why: "no address to ask" };
  for (const host of o.hosts ?? ["127.0.0.1", "::1"]) {
    try {
      last = await ask(host, o.port, Math.max(1, until - now()), transport);
    } catch (e) {
      last = { ok: false, why: e instanceof Error ? e.message : String(e) };
    }
    if (!last.next) break;
  }
  return { ok: last.ok, ...(last.why ? { why: last.why } : {}) };
}

/** `scf live [--port n]`: exit code 0 when the server answers, else 1. Reads no config and no data folder. */
export async function liveCommand(argv: string[], io: { out: (s: string) => void; err: (s: string) => void }): Promise<number> {
  let port = Number.NaN;
  try {
    const raw = parseArgs({ args: argv, options: { port: { type: "string" } } }).values.port ?? String(DEFAULT_PORT);
    if (/^\d+$/.test(raw)) port = Number.parseInt(raw, 10);
  } catch {
    // an unknown flag or argument: the usage line
  }
  if (!(port >= 1 && port <= 65535)) {
    io.err(`usage: scf live [--port ${DEFAULT_PORT}]\n`);
    return 1;
  }
  const r = await liveCheck({ port });
  if (r.ok) io.out("live\n");
  else io.err(`not live: ${r.why}\n`);
  return r.ok ? 0 : 1;
}
