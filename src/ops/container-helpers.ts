// In a container there is no launchd or systemd, so the server starts the helpers itself: each one as `scf <name> run`,
// the same command a timer would run. Docker restarts a server that stops, so there is no watchdog here.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const TICK_MS = 60_000;
const HOUSEKEEPING_MS = 3 * 3600_000;
const DIGEST_MINUTE = 7 * 60 + 30;

export interface ContainerHelpers {
  stop(): void;
}

export interface HelperDeps {
  /** Runs one helper; `done` is called when it has ended. */
  run?: (name: string, done: () => void) => void;
  now?: () => Date;
  tickMs?: number;
}

function runCli(name: string, done: () => void): void {
  const cli = fileURLToPath(new URL("../cli.js", import.meta.url));
  const child = spawn(process.execPath, [cli, name, "run"], { stdio: ["ignore", "inherit", "inherit"] });
  child.on("error", (e) => {
    console.error(`helper ${name} could not start: ${e.message}`);
    done();
  });
  child.on("exit", done);
}

/** The load governor every minute, housekeeping at the start and every 3 hours, the digest once a day at 07:30. */
export function startContainerHelpers(deps: HelperDeps = {}): ContainerHelpers {
  const run = deps.run ?? runCli;
  const now = deps.now ?? (() => new Date());
  const busy = new Set<string>();
  const start = (name: string) => {
    if (busy.has(name)) return; // the last one still works
    busy.add(name);
    run(name, () => busy.delete(name));
  };
  const minuteOf = (d: Date) => d.getHours() * 60 + d.getMinutes();
  let housekeptAt = -Infinity;
  // a server that starts after 07:30 does not send today's digest again
  let digestDay = minuteOf(now()) >= DIGEST_MINUTE ? now().toDateString() : "";
  const tick = () => {
    const at = now();
    start("governor");
    if (at.getTime() - housekeptAt >= HOUSEKEEPING_MS) {
      housekeptAt = at.getTime();
      start("housekeeping");
    }
    if (minuteOf(at) >= DIGEST_MINUTE && digestDay !== at.toDateString()) {
      digestDay = at.toDateString();
      start("digest");
    }
  };
  const timer = setInterval(tick, deps.tickMs ?? TICK_MS);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
