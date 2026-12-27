import { Worker } from "node:worker_threads";

/** How long after a plugin's own limit the guard ends the process: the normal timeout always reports first. */
export const STALL_GRACE_MS = 5_000;

/** The longest the guard waits for its one line to be written before it ends the process anyway (a full or stuck stderr). */
const WRITE_WAIT_MS = 500;

export interface StallGuard {
  /** From now on, `ms` + the grace later, write `text` to stderr and end the process with SIGKILL, unless disarmed. */
  arm(text: string, ms: number): void;
  disarm(): void;
  /** Ends the guard thread. Call it when the plugins are loaded. */
  stop(): void;
}

// A timer on the main loop cannot fire while a plugin blocks that loop, so the clock runs in a worker with its own loop.
// It must not use `console`: the output of a worker goes through the main thread, which is the blocked one. The line is
// written with an asynchronous fs call, and the kill does not wait for it longer than WRITE_WAIT_MS.
// The source is an ES module in a data: URL, so it is read the same way whatever the package type of the folder it runs in.
const WORKER_SOURCE = `
import { parentPort, workerData } from "node:worker_threads";
import fs from "node:fs";
let timer;
parentPort.postMessage("ready");
const kill = () => { try { process.kill(process.pid, "SIGKILL"); } catch { process.exit(1); } };
parentPort.on("message", (m) => {
  clearTimeout(timer);
  if (!m || !m.arm) return;
  timer = setTimeout(() => {
    const backstop = setTimeout(kill, workerData.writeWaitMs);
    try {
      fs.write(2, new Date().toISOString() + " " + m.arm.text + "\\n", () => { clearTimeout(backstop); kill(); });
    } catch {
      clearTimeout(backstop);
      kill();
    }
  }, m.arm.ms);
});
`;

/** How long to wait for the thread to be up; after that the start fails. */
const START_WAIT_MS = 5_000;

/**
 * Starts the guard thread and waits until it runs: a thread that is still starting does not get going while the main
 * thread is blocked, so the guard must be up before a plugin gets the chance to block. It never keeps the process alive.
 */
export async function startStallGuard(o: { graceMs?: number; writeWaitMs?: number; source?: string; startWaitMs?: number } = {}): Promise<StallGuard> {
  const grace = o.graceMs ?? STALL_GRACE_MS;
  // Without a working guard a blocking plugin would hang the start for good, so every failure here stops the start.
  const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(o.source ?? WORKER_SOURCE)}`), { workerData: { writeWaitMs: o.writeWaitMs ?? WRITE_WAIT_MS } });
  let stopped = false;
  let gone: string | undefined;
  worker.on("error", (e) => {
    gone ??= `the plugin stall guard failed (${String((e as Error)?.message ?? e).split("\n")[0]})`;
  });
  worker.on("exit", () => {
    if (!stopped) gone ??= "the plugin stall guard stopped";
  });
  await new Promise<void>((up, fail) => {
    const wait = setTimeout(() => fail(new Error("the plugin stall guard did not start")), o.startWaitMs ?? START_WAIT_MS);
    worker.once("message", () => {
      clearTimeout(wait);
      up();
    });
    const early = (): void => {
      clearTimeout(wait);
      fail(new Error(gone ?? "the plugin stall guard did not start"));
    };
    worker.once("error", early);
    worker.once("exit", early);
  }).catch((e: unknown) => {
    stopped = true;
    worker.terminate().catch(() => undefined);
    throw e;
  });
  worker.unref();
  return {
    // armed on a dead thread would mean no protection: that stops the load instead
    arm: (text, ms) => {
      if (gone) throw new Error(gone);
      worker.postMessage({ arm: { text, ms: ms + grace } });
    },
    disarm: () => {
      if (!gone) worker.postMessage({ disarm: true });
    },
    stop: () => {
      stopped = true;
      worker.terminate().catch(() => undefined);
    },
  };
}
