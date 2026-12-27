import { spawn, type ChildProcess } from "node:child_process";

/** As much output as an untimed call takes. */
const MAX_OUTPUT = 20_000_000;

/** POSIX only: there the child can lead a process group of its own, which one signal ends. */
const GROUPS = process.platform !== "win32";

/** The calls that are running. Their own groups get no Ctrl+C, so they are ended when this process exits. */
const live = new Set<ChildProcess>();
let exitHook = false;

/** SIGKILL to the call and to everything it started, also when the child itself has ended and a child of its own has not. */
function killGroup(c: ChildProcess): void {
  if (c.pid === undefined) return;
  try {
    if (GROUPS) process.kill(-c.pid, "SIGKILL");
    else c.kill("SIGKILL");
  } catch {
    // the whole group has ended
  }
}

function hold(c: ChildProcess): void {
  live.add(c);
  if (exitHook) return;
  exitHook = true;
  process.on("exit", () => {
    for (const child of live) killGroup(child);
  });
}

/**
 * A `gh` call with a time limit; resolves with stdout, fails with the error shape of `execFile`. At the limit the child and every
 * process it started (a `gh` behind a wrapper script) are killed before the call rejects with `killed: true`, so nothing of it
 * can still change something after the caller goes on. Only a process that leaves the group itself (`setsid`) escapes.
 * `abort` ends the call the same way (rejects with `killed: true` once the process has closed); an aborted signal starts no process.
 */
export function ghTimed(bin: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number, input?: string, abort?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (abort?.aborted) {
      reject(Object.assign(new Error("gh: the call was stopped"), { cmd: [bin, ...args].join(" "), killed: true, code: "ABORT_ERR" }));
      return;
    }
    const child = spawn(bin, args, { env, detached: GROUPS, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    hold(child);
    let stdout = "";
    let stderr = "";
    let expired = false;
    let tooMuch = false;
    const stop = () => {
      killGroup(child);
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    };
    let stopped = false;
    const onAbort = () => {
      stopped = true;
      stop();
    };
    abort?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      expired = true;
      stop();
    }, timeoutMs);
    const take = (chunk: string, add: (s: string) => void) => {
      if (stdout.length + stderr.length + chunk.length <= MAX_OUTPUT) return add(chunk);
      tooMuch = true;
      stop();
    };
    child.stdout.setEncoding("utf8").on("data", (s: string) => take(s, (t) => (stdout += t)));
    child.stderr.setEncoding("utf8").on("data", (s: string) => take(s, (t) => (stderr += t)));
    child.stdin.on("error", () => {}); // gh may exit before it reads everything; its exit code tells
    if (input !== undefined) child.stdin.end(input);

    const fail = (message: string, more: Record<string, unknown>) =>
      reject(Object.assign(new Error(message), { cmd: [bin, ...args].join(" "), stdout, stderr, ...more }));
    let spawnError: NodeJS.ErrnoException | undefined;
    child.on("error", (e) => {
      spawnError = e;
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      abort?.removeEventListener("abort", onAbort);
      live.delete(child);
      const failed = `Command failed: ${[bin, ...args].join(" ")}\n${stderr}`;
      if (expired) fail(`${failed}gh: timeout — the call was stopped after ${Math.round(timeoutMs / 1000)} s`, { killed: true, code, signal });
      else if (stopped) fail(`${failed}gh: the call was stopped`, { killed: true, code, signal });
      else if (tooMuch) fail("gh: output larger than maxBuffer", { killed: true, code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", signal });
      else if (spawnError) fail(spawnError.message, { killed: false, code: spawnError.code, signal });
      else if (code === 0) resolve(stdout);
      else fail(failed, { killed: false, code, signal });
    });
  });
}
