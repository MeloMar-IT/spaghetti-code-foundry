// How `scf ui` starts its supervisor. It is part of the supervisor's own code (SUPERVISOR_FILES in supervise.ts), so a
// change to the guard or the options here also makes a running supervisor start its new code.
import { loadPerCore } from "./ops/load.js";
import { guardEnvOptions, selfUpdateEnv } from "./self-update-env.js";
import { selfRestart, startGuard } from "./self-update-state.js";
import { supervise, type SelfRestart } from "./supervise.js";

/** The new supervisor's side of the handover: says "ready", waits for "go" and closes the channel. False: the channel closed first. */
export function handshake(): Promise<boolean> {
  return new Promise((done) => {
    if (!process.send || !process.connected) return done(false);
    const end = (go: boolean) => {
      process.off("message", onMessage);
      process.off("disconnect", onGone);
      if (go && process.connected) process.disconnect?.();
      done(go);
    };
    const onMessage = (m: unknown) => {
      if (m === "go") end(true);
    };
    const onGone = () => end(false);
    process.on("message", onMessage);
    process.on("disconnect", onGone);
    process.send("ready", undefined, undefined, (e) => {
      if (e) end(false);
    });
  });
}

/**
 * The handshake, when an original supervisor started this process to take over: the marker must name the parent, and
 * there must be a channel to it. The marker is removed once read, so no child ever sees it.
 */
export function takeOverFromEnv(env: NodeJS.ProcessEnv = process.env): SelfRestart["takeOver"] {
  const relay = env.FACTORY_SUPERVISOR_RELAY;
  delete env.FACTORY_SUPERVISOR_RELAY;
  delete env.SCF_SUPERVISOR_RELAY;
  return relay === String(process.ppid) && process.connected ? handshake : undefined;
}

/** Runs the server (`cliPath` with `args`) as a supervised child process. Resolves to the exit code. */
export function startSupervisor(cliPath: string, args: string[]): Promise<number> {
  // supervise() sets these FACTORY_ variables for the child; drop the SCF_ copies so its mirror can't undo them.
  for (const k of ["SUPERVISED", "NO_OPEN", "START_GUARD", "START_RETRY", "SUPERVISOR_CODE", "SUPERVISOR_COMMIT", "SUPERVISOR_RENEW"]) delete process.env[`SCF_${k}`];
  const takeOver = takeOverFromEnv();
  const say = (m: string) => process.stdout.write(`${new Date().toISOString()} ${m}\n`);
  return supervise(cliPath, args, say, startGuard(say, { load: () => loadPerCore().load1, ...guardEnvOptions(selfUpdateEnv()) }), { ...selfRestart(), ...(takeOver ? { takeOver } : {}) });
}
