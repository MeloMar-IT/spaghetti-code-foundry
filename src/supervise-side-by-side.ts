// One side-by-side start (#1112): the new version warms up next to the running server. This file is part of the
// supervisor: it imports only `node:` modules, and types.
import type { ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import type { Exit } from "./supervise.js";

export const WARM_UP_MARK = /^export const WARM_UP_VERSION = (\d+);$/m;

/** Does the installed build support warm-up? The file is read as text: the supervisor never loads new code. Never throws. */
export function warmUpSupported(distDir: string): boolean {
  try {
    return Number(WARM_UP_MARK.exec(readFileSync(join(distDir, "server", "warm-up.js"), "utf8"))?.[1] ?? 0) >= 1;
  } catch {
    return false;
  }
}

/** A port that is free now: bound to port 0, read, and released. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, () => {
      const address = server.address();
      server.close(() => (address && typeof address === "object" ? resolve(address.port) : reject(new Error("no port"))));
    });
  });
}

const typeOf = (m: unknown): unknown => (typeof m === "object" && m !== null && "type" in m ? m.type : undefined);

/** The port of `{type:"handover", port}`; anything else is undefined. */
export function handoverRequest(m: unknown): number | undefined {
  if (typeof m !== "object" || m === null || !("type" in m) || m.type !== "handover" || !("port" in m)) return undefined;
  const { port } = m;
  return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
}

/** Sends a message; a closed channel is not an error here (the exit says what happened). */
export function tell(c: ChildProcess, m: object): void {
  if (!c.connected) return;
  try {
    c.send(m, () => {});
  } catch {
    // the channel is gone
  }
}

export type Overdue = "silent" | "stall" | "limit";

/** The start rules of #1111: `allowedMs` before any progress, then `stallMs` of silence or `maxMs` in total. */
export function warmUpOverdue(o: { started: number; now: number; lastProgress: number | undefined; allowedMs: number; stallMs: number; maxMs: number }): Overdue | undefined {
  if (o.lastProgress === undefined) return o.now >= o.started + o.allowedMs ? "silent" : undefined;
  const stalled = o.lastProgress + o.stallMs;
  const limit = o.started + o.maxMs;
  if (o.now < Math.min(stalled, limit)) return undefined;
  return limit <= stalled ? "limit" : "stall";
}

/** Stops a warm-up child and waits until it is gone: its channel is closed, SIGTERM, and SIGKILL after 5 seconds. */
export async function stopWarm(c: ChildProcess, exit: Promise<unknown>): Promise<void> {
  if (c.connected) c.disconnect();
  c.kill("SIGTERM");
  const hard = setTimeout(() => c.kill("SIGKILL"), 5_000);
  await exit;
  clearTimeout(hard);
}

export interface SideBySideOptions {
  /** The running server, and its exit. */
  old: ChildProcess;
  oldExit: Promise<Exit>;
  /** Starts the new version in warm-up mode on this port, with a message channel. */
  spawnWarm: (port: number) => ChildProcess;
  progress: (m: unknown) => { stage?: string } | undefined;
  /** The wait before any progress; asked again at every check, and the longest answer counts. */
  allowedMs: () => number;
  stallMs: number;
  maxMs: number;
  pollMs?: number;
  /** How long the old server has to say `cancelled` (default 10 000). */
  cancelMs?: number;
  /** The free port for the new version (default: `freePort`). Tests give a fixed one. */
  freePort?: () => Promise<number>;
  /** Gets the function that ends this start because the supervisor stops. */
  onStop: (stop: () => void) => void;
  log: (m: string) => void;
}

export type SideBySideResult =
  /** The old server has exited as asked; the new one waits for `go`. */
  | { kind: "taken"; child: ChildProcess; exit: Promise<Exit> }
  /** The new version did not get ready. It is stopped. `oldGone`: the old server has exited too. `cancelled`: the old server
   *  answered `cancelled` (or has exited), so its stop is off. */
  | { kind: "failed"; why: "exit" | "timeout"; detail: "exit" | Overdue; stage: string; oldGone: boolean; cancelled: boolean }
  | { kind: "no-start" }
  /** The old server exited for another reason. */
  | { kind: "old-ended" }
  | { kind: "stopped" };

type Ending = "old" | "stopped" | "exit" | Overdue;

export async function sideBySide(o: SideBySideOptions): Promise<SideBySideResult> {
  let oldGone = false;
  let stopped = false;
  let end: (how: Ending) => void = () => {};
  const ended = new Promise<Ending>((r) => (end = r));
  void o.oldExit.then(() => {
    oldGone = true;
    end("old");
  });
  o.onStop(() => {
    stopped = true;
    end("stopped");
  });
  let child: ChildProcess;
  try {
    const port = await (o.freePort ?? freePort)();
    if (stopped) return { kind: "stopped" };
    if (oldGone) return { kind: "old-ended" };
    child = o.spawnWarm(port);
  } catch {
    return { kind: "no-start" };
  }
  let alive = true;
  const exit = new Promise<Exit>((r) => {
    child.once("exit", (code, signal) => r({ code, signal }));
    child.on("error", () => {
      if (child.pid === undefined) r({ code: 1, signal: null });
    });
  });
  if (child.pid === undefined) return { kind: "no-start" };
  void exit.then(() => {
    alive = false;
    end("exit");
  });

  const started = Date.now();
  let lastProgress: number | undefined;
  let stage = "unknown";
  let allowed = 0;
  let ready = false;
  const onMessage = (m: unknown) => {
    const p = o.progress(m);
    if (p) {
      lastProgress = Date.now();
      stage = p.stage ?? stage;
    } else if (!ready && typeOf(m) === "ready") {
      ready = true;
      o.log("self-update: the new version is ready; the running server stops at a safe moment");
      tell(o.old, { type: "stop" });
    }
  };
  child.on("message", onMessage); // added before any await: nothing is missed
  tell(o.old, { type: "warming" });
  const timer = setInterval(() => {
    allowed = Math.max(allowed, o.allowedMs());
    const now = Date.now();
    // a ready version only waits for the old server, which may take long: only silence counts against it then
    if (ready) {
      if (lastProgress !== undefined && now >= lastProgress + o.stallMs) end("stall");
      return;
    }
    const late = warmUpOverdue({ started, now, lastProgress, allowedMs: allowed, stallMs: o.stallMs, maxMs: o.maxMs });
    if (late) end(late);
  }, o.pollMs ?? 1_000);
  const how = await ended;
  clearInterval(timer);
  child.off("message", onMessage);

  if (how === "old" && ready && alive) return { kind: "taken", child, exit };
  if (how === "stopped" || (how === "old" && alive)) {
    await stopWarm(child, exit);
    return { kind: how === "stopped" ? "stopped" : "old-ended" };
  }
  // The new version failed. Before anything is put back, the old server must not stop any more: it has to answer
  // `cancelled` (or exit). A timeout is not an answer; the caller then keeps the checkout as it is.
  let cancelled = oldGone;
  if (!oldGone) {
    let answered: () => void = () => {};
    const answer = new Promise<"answered">((r) => (answered = () => r("answered")));
    const onAnswer = (m: unknown) => {
      if (typeOf(m) === "cancelled") answered();
    };
    o.old.on("message", onAnswer);
    tell(o.old, { type: "cancel" });
    let wait: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((r) => (wait = setTimeout(() => r("timeout"), o.cancelMs ?? 10_000)));
    const outcome = await Promise.race([answer, timeout, o.oldExit.then(() => "exited" as const)]);
    clearTimeout(wait);
    o.old.off("message", onAnswer);
    cancelled = outcome === "answered";
  }
  await stopWarm(child, exit);
  const detail = how === "old" ? "exit" : how;
  return { kind: "failed", why: detail === "exit" ? "exit" : "timeout", detail, stage, oldGone, cancelled };
}
