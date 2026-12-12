// The run's own rootless Docker (#1240), started by the step runner inside a run container when FACTORY_OWN_DOCKER=1.
// Its socket and data folder are fixed; src/containers/run-steps.ts (RUN_DOCKER_SOCKET) and args.ts (DOCKER_DATA_IN_CONTAINER)
// hold the same paths, and a test checks that they agree.
import { spawn } from "node:child_process";
import { accessSync, constants, mkdirSync } from "node:fs";

export const DOCKER_DIR = "/tmp/scf-docker";
export const DOCKER_SOCKET = `${DOCKER_DIR}/docker.sock`;
export const DOCKER_DATA = "/scf/docker";

const text = (e) => (e && typeof e.code === "string" ? e.code : "error");

/**
 * Starts the daemon in its own process group. It never throws: when the program is missing or stops, a fixed line is logged
 * and the step runner goes on (steps that do not need Docker still work; `test-env docker` fails the ones that do).
 * `stop()` sends SIGTERM to the group, waits up to `stopWaitMs`, then SIGKILL.
 */
export function startRunDocker(o = {}) {
  const bin = o.bin ?? "dockerd-rootless.sh";
  const dir = o.dir ?? DOCKER_DIR;
  const dataRoot = o.dataRoot ?? DOCKER_DATA;
  const spawnFn = o.spawnFn ?? spawn;
  const log = o.log ?? ((t) => process.stderr.write(`step runner: ${t}\n`));
  const stopWaitMs = o.stopWaitMs ?? 10_000;
  let child;
  let exited = false;
  let onExit = () => {};
  const gone = new Promise((resolve) => (onExit = resolve));
  // the volume at /scf/docker takes the ownership of the image's folder: when the run's user cannot write it, the daemon
  // would fail later with an unclear message, so the cause is logged here and no daemon is started
  try {
    accessSync(dataRoot, constants.W_OK);
  } catch {
    log(`the run's Docker was not started: the data folder ${dataRoot} is not writable by this user (the image must provide it)`);
    return { stop: async () => {} };
  }
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    child = spawnFn(bin, ["--data-root", dataRoot, "--exec-root", `${dir}/exec`, "--pidfile", `${dir}/docker.pid`, "-H", `unix://${dir}/docker.sock`], {
      detached: true,
      stdio: ["ignore", "inherit", "inherit"],
      env: { PATH: process.env.PATH, HOME: process.env.HOME, XDG_RUNTIME_DIR: dir },
    });
  } catch (e) {
    log(`the run's Docker could not be started: ${text(e)}`);
    return { stop: async () => {} };
  }
  child.on("error", (e) => {
    log(`the run's Docker could not be started: ${text(e)}`);
    exited = true;
    onExit();
  });
  child.on("exit", (code, signal) => {
    if (!exited) log(`the run's Docker stopped (exit ${code ?? signal})`);
    exited = true;
    onExit();
  });
  const kill = (sig) => {
    try {
      if (child.pid) process.kill(-child.pid, sig);
    } catch {
      // the group is gone
    }
  };
  return {
    async stop() {
      if (exited) return;
      kill("SIGTERM");
      let timer;
      const timeout = new Promise((resolve) => (timer = setTimeout(() => resolve("late"), stopWaitMs)));
      const r = await Promise.race([gone.then(() => "done"), timeout]);
      clearTimeout(timer);
      if (r === "late") {
        kill("SIGKILL");
        await Promise.race([gone, new Promise((resolve) => setTimeout(resolve, 2000).unref())]);
      }
    },
  };
}
