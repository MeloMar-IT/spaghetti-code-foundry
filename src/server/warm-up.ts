// The warm-up start: `scf ui` started with FACTORY_WARM_UP=1 and a message channel. The server listens read-only and does
// its work only after `go`. This module holds the messages. It imports nothing from the server.

/** The supervisor reads this line in the built file, as text, before it starts a build next to a running one (#1112). */
export const WARM_UP_VERSION = 1;

export type WarmUpStage = "config" | "plugins" | "index" | "listening";
export type WarmUpMessage = { type: "stage"; stage: WarmUpStage } | { type: "ready" };

/** The part of `process` the warm-up uses. */
export interface WarmUpProcess {
  send?: (message: WarmUpMessage, handle?: undefined, options?: undefined, callback?: (e: Error | null) => void) => unknown;
  connected?: boolean;
  on(event: "message" | "disconnect", listener: (m?: unknown) => void): unknown;
  off(event: "message" | "disconnect", listener: (m?: unknown) => void): unknown;
}

export interface WarmUp {
  /** Where to listen until `go`: a free port the supervisor picked. */
  port?: number;
  stage(stage: WarmUpStage): void;
  ready(): void;
  /** Resolves with the port of `go`, or undefined when the channel closed first. */
  go(): Promise<{ port: number } | undefined>;
}

/** The answer of the API while the server warms up. */
export const STARTING = "the server is starting";
export const WARM_UP_NO_CHANNEL = "warm-up: there is no message channel, so the server starts normally";

/** The run index as the warm-up sees it. */
export interface IndexWait {
  readonly ready: boolean;
  whenReady(): Promise<void>;
  refresh(): Promise<void>;
  /** Stops the index: a pass still running publishes nothing after this. */
  stop(): void;
}

const NOT_COMPLETE = "the run index is not complete; the start is stopped, try again";

/**
 * Waits until the run index is complete. A pass that ended incomplete (a folder could not be listed) is run again every
 * `retryMs`. Every wait, also one on a stalled pass, is limited by `deadlineMs`: past it the index is stopped (an expired
 * pass publishes nothing) and this throws, so a warm-up never announces a half-built index.
 */
export async function untilReady(
  index: IndexWait,
  o: { deadlineMs?: number; retryMs?: number; now?: () => number; wait?: (ms: number) => Promise<void> } = {},
): Promise<void> {
  const now = o.now ?? Date.now;
  const wait = o.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const until = now() + (o.deadlineMs ?? 60_000);
  const expire = (): Error => {
    index.stop();
    return new Error(NOT_COMPLETE);
  };
  const bounded = async (work: () => Promise<void>): Promise<void> => {
    const left = until - now();
    if (left <= 0) throw expire();
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<"expired">((r) => {
      timer = setTimeout(() => r("expired"), left);
    });
    try {
      // the race keeps a handler on the abandoned work, so a late rejection is not unhandled
      if ((await Promise.race([work().then(() => "done" as const), expired])) === "expired") throw expire();
    } finally {
      clearTimeout(timer);
    }
  };
  await bounded(() => index.whenReady());
  while (!index.ready) {
    if (now() >= until) throw expire();
    await bounded(() => wait(Math.min(o.retryMs ?? 500, Math.max(0, until - now()))));
    await bounded(() => index.refresh());
  }
}

const goPort =(m: unknown): number | undefined => {
  const g = m as { type?: unknown; port?: unknown } | null | undefined;
  const port = g?.port;
  return g?.type === "go" && typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
};

/** Reads the warm-up marker once and removes it, so no child ever sees it. Undefined: a normal start. */
export function warmUpFromEnv(o: { env?: NodeJS.ProcessEnv; proc?: WarmUpProcess; log?: (m: string) => void } = {}): WarmUp | undefined {
  const env = o.env ?? process.env;
  const proc = o.proc ?? (process as unknown as WarmUpProcess);
  const marker = env.FACTORY_WARM_UP;
  delete env.FACTORY_WARM_UP;
  delete env.SCF_WARM_UP;
  const raw = env.FACTORY_WARM_UP_PORT ?? "";
  delete env.FACTORY_WARM_UP_PORT;
  delete env.SCF_WARM_UP_PORT;
  const listen = /^\d{1,5}$/.test(raw) && Number(raw) >= 1 && Number(raw) <= 65535 ? Number(raw) : undefined;
  if (marker !== "1") return undefined;
  if (!proc.send || !proc.connected) {
    (o.log ?? ((m: string) => void process.stdout.write(m + "\n")))(WARM_UP_NO_CHANNEL);
    return undefined;
  }
  // listens at once: a `go` or a closed channel during the start is kept
  let settle!: (go: { port: number } | undefined) => void;
  const result = new Promise<{ port: number } | undefined>((r) => (settle = r));
  const end = (go: { port: number } | undefined) => {
    proc.off("message", onMessage);
    proc.off("disconnect", onGone);
    settle(go);
  };
  const onMessage = (m?: unknown) => {
    const port = goPort(m);
    if (port !== undefined) end({ port });
  };
  const onGone = () => end(undefined);
  proc.on("message", onMessage);
  proc.on("disconnect", onGone);
  const send = (message: WarmUpMessage) => {
    if (!proc.connected) return;
    try {
      proc.send!(message, undefined, undefined, () => {});
    } catch {
      // the channel is gone: `disconnect` says so
    }
  };
  return { ...(listen !== undefined ? { port: listen } : {}), stage: (stage) => send({ type: "stage", stage }), ready: () => send({ type: "ready" }), go: () => result };
}
