// The Linux setup, part "services", "schedules" and "watchdog" (#1235): systemd.
//
// Decision: the Foundry runs as a systemd USER unit of its own, unprivileged account (`systemctl --user`, with
// `loginctl enable-linger` so it starts at boot and survives a logout). No root is needed to install or run it, the
// unit cannot do more than the account can, and `scf service install` and the CLI are the same account. A system
// unit with `User=` would need root for every install and update; it is not supported. Running as root is refused.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { factoryHome } from "../flow/load.js";
import { replaceFile, sleepSync } from "../service.js";
import type { Job, JobState } from "../ops/schedule.js";
import type { Platform } from "./index.js";

/** What the Linux code needs from the machine; tests use the real one with a fake `systemctl` and `loginctl` on PATH. */
export interface SystemdHost {
  /** `systemctl --user <args>`; returns stdout and throws on failure (the error has `status` and `stderr`). */
  systemctl(args: string[]): string;
  /** Like `systemctl`, but the event loop stays free and `signal` ends it. Without it, `systemctl` is used. */
  systemctlAsync?(args: string[], signal?: AbortSignal): Promise<string>;
  loginctl(args: string[]): string;
  unitDir: string;
  uid: number;
  user: string;
  pause(ms: number): void;
}

export const SERVER_UNIT = "scf-server.service";
export const JOB_PREFIX = "scf-";
const LINGER_MARK = "linger-enabled-by-scf";
const CALL_TIMEOUT_MS = 30_000;

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const stderrOf = (e: unknown) => {
  const s = (e as { stderr?: unknown } | null)?.stderr;
  return s === undefined || s === null ? "" : String(s).trim();
};

export function systemdHost(): SystemdHost {
  const uid = process.getuid?.() ?? 1000;
  const options = () => {
    const runtime = process.env.XDG_RUNTIME_DIR ?? `/run/user/${uid}`;
    const env = { ...process.env, XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS ?? `unix:path=${runtime}/bus` };
    return { encoding: "utf8" as const, timeout: CALL_TIMEOUT_MS, killSignal: "SIGKILL" as const, env };
  };
  const named = <E>(e: E, cmd: string, args: string[], stderr: string): E => {
    if (stderr && e instanceof Error) e.message = `${cmd} ${args.join(" ")}: ${stderr}`;
    return e;
  };
  const run = (cmd: string, args: string[]) => {
    try {
      return execFileSync(cmd, args, { ...options(), stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      throw named(e, cmd, args, stderrOf(e));
    }
  };
  const runAsync = (cmd: string, args: string[], signal?: AbortSignal) =>
    new Promise<string>((done, fail) => {
      execFile(cmd, args, { ...options(), ...(signal ? { signal } : {}) }, (err, stdout, stderr) => {
        if (err) fail(named(err, cmd, args, stderr.trim()));
        else done(stdout);
      });
    });
  let user = String(uid);
  try {
    user = userInfo().username;
  } catch {
    // keep the number: loginctl accepts it
  }
  return {
    systemctl: (args) => run("systemctl", ["--user", ...args]),
    systemctlAsync: (args, signal) => runAsync("systemctl", ["--user", ...args], signal),
    loginctl: (args) => run("loginctl", args),
    unitDir: join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "systemd", "user"),
    uid,
    user,
    pause: sleepSync,
  };
}

const dataDir = () => process.env.FACTORY_HOME ?? factoryHome();
const unitPath = (h: SystemdHost, unit: string) => join(h.unitDir, unit);

/** A value for a unit file: quoted, with `\`, `"`, `%` and `$` escaped so systemd takes it as it is. */
const q = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;
const noNewline = (s: string) => {
  if (/[\r\n\0]/.test(s)) throw new Error("a path or value with a line break cannot go into a systemd unit");
  return s;
};

function environmentLines(): string {
  const lines = [`Environment=${q(`PATH=${noNewline(process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin")}`)}`];
  const home = process.env.SCF_HOME ?? process.env.FACTORY_HOME;
  if (home) lines.push(`Environment=${q(`SCF_HOME=${noNewline(home)}`)}`, `Environment=${q(`FACTORY_HOME=${noNewline(home)}`)}`);
  return lines.join("\n");
}

/**
 * The unit of the server. It listens where `server.listen` says (this computer only by default): the unit passes no
 * address. `Restart=always` brings it back after any exit, which includes the exit of a self-update and of the
 * restart at a safe moment (the supervisor inside `scf serve` handles those, systemd handles a crash and `kill -9`).
 * `KillMode=mixed`: the server gets SIGTERM and time to drain; what is left after the timeout is killed.
 */
export function serverUnit(o: { cliPath: string; port: number; repo: string; logFile: string }): string {
  const exec = [process.execPath, o.cliPath, "serve", "--port", String(o.port), "--repo", o.repo].map((a) => q(noNewline(a))).join(" ");
  return `[Unit]
Description=Spaghetti Code Foundry server
After=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
ExecStart=${exec}
WorkingDirectory=${noNewline(o.repo).replace(/%/g, "%%")}
${environmentLines()}
Restart=always
RestartSec=3
KillMode=mixed
TimeoutStopSec=90
StandardOutput=append:${noNewline(o.logFile)}
StandardError=append:${noNewline(o.logFile)}

[Install]
WantedBy=default.target
`;
}

const clock = (d: { hour: number; minute: number }) => `${String(d.hour).padStart(2, "0")}:${String(d.minute).padStart(2, "0")}`;
const unitNameOf = (name: string) => {
  if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error(`not a helper name: ${name}`);
  return `${JOB_PREFIX}${name}`;
};

/** The service (one run of `scf <name> run`) and the timer of a helper. */
export function jobUnits(job: Job, o: { cliPath: string; logFile: string }): { service: string; timer: string } {
  const exec = [process.execPath, o.cliPath, job.name, "run"].map((a) => q(noNewline(a))).join(" ");
  const service = `[Unit]
Description=Spaghetti Code Foundry helper: ${job.name}

[Service]
Type=oneshot
ExecStart=${exec}
${environmentLines()}
StandardOutput=append:${noNewline(o.logFile)}
StandardError=append:${noNewline(o.logFile)}
`;
  // an interval counts from the end of the last run (no overlap); the first run is shortly after the timer starts
  const when = job.daily
    ? `OnCalendar=*-*-* ${clock(job.daily)}:00\nPersistent=true`
    : `OnActiveSec=10s\nOnUnitInactiveSec=${Math.max(1, Math.round(job.everySec ?? 3600))}s`;
  const timer = `[Unit]
Description=Spaghetti Code Foundry helper timer: ${job.name}

[Timer]
${when}

[Install]
WantedBy=timers.target
`;
  return { service, timer };
}

/** `show -p` of one unit as a map. A unit systemd does not know shows `LoadState=not-found`; only a failure to ask throws. */
function props(h: SystemdHost, unit: string, names: string[]): Record<string, string> {
  const out = h.systemctl(["show", unit, ...names.flatMap((n) => ["-p", n])]);
  const r: Record<string, string> = {};
  for (const line of out.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) r[line.slice(0, i)] = line.slice(i + 1).trim();
  }
  return r;
}

function requireAccount(h: SystemdHost) {
  if (h.uid === 0) throw new Error('the Foundry never runs as root: make an account for it (see the install guide, "Install on a Linux server") and run this command as that account');
}

const askManager = (h: SystemdHost): unknown => {
  try {
    h.systemctl(["show", "--property=Version"]);
    return undefined;
  } catch (e) {
    return e;
  }
};

function managerError(h: SystemdHost, e: unknown): Error {
  return new Error(
    `cannot reach the systemd user manager of ${h.user} (${msg(e).split("\n")[0]}); ` +
      `an admin runs \`sudo loginctl enable-linger ${h.user}\` once, then log in again (or set XDG_RUNTIME_DIR=/run/user/${h.uid}) and retry`,
  );
}

/** The user manager answers? A server without a login has none until linger is on. */
function requireManager(h: SystemdHost) {
  const e = askManager(h);
  if (e) throw managerError(h, e);
}

/**
 * For an install: switches linger on (which starts the user manager of an account with no login) and waits for the
 * manager. Returns a warning sentence when linger could not be switched on but the manager is there.
 */
function startManager(h: SystemdHost): string {
  const warn = ensureLinger(h);
  let e = askManager(h);
  for (let i = 0; e && !warn && i < 30; i++) {
    h.pause(200);
    e = askManager(h);
  }
  if (e) throw managerError(h, e);
  return warn;
}

const lingerOn = (h: SystemdHost): boolean => {
  try {
    return /Linger=yes/.test(h.loginctl(["show-user", String(h.uid), "--property=Linger"]));
  } catch {
    return false;
  }
};

/** Keeps the user's units running without a login. Returns a warning sentence when that failed. */
function ensureLinger(h: SystemdHost): string {
  if (lingerOn(h)) return "";
  try {
    h.loginctl(["enable-linger", h.user]);
  } catch (e) {
    return `\n  warning: linger is off, so this stops when ${h.user} logs out and does not start at boot (${msg(e).split("\n")[0]}); an admin runs \`sudo loginctl enable-linger ${h.user}\``;
  }
  try {
    mkdirSync(dataDir(), { recursive: true });
    writeFileSync(join(dataDir(), LINGER_MARK), "");
  } catch {
    // the mark only lets uninstall undo it
  }
  return "";
}

const ourUnits = (h: SystemdHost) => (existsSync(h.unitDir) ? readdirSync(h.unitDir).filter((f) => f.startsWith(JOB_PREFIX)) : []);

/** Undoes the linger this install switched on, once nothing of the Foundry is left. */
function releaseLinger(h: SystemdHost): string {
  const mark = join(dataDir(), LINGER_MARK);
  if (!existsSync(mark) || ourUnits(h).length) return "";
  try {
    h.loginctl(["disable-linger", h.user]);
    rmSync(mark, { force: true });
    return "";
  } catch (e) {
    return `\n  could not switch linger off again (${msg(e).split("\n")[0]}): \`sudo loginctl disable-linger ${h.user}\``;
  }
}

function writeUnit(h: SystemdHost, unit: string, text: string) {
  mkdirSync(h.unitDir, { recursive: true });
  replaceFile(unitPath(h, unit), text);
}

/** Waits until the unit is active (up to ~8 s); returns its properties. */
function settle(h: SystemdHost, unit: string): Record<string, string> {
  const ask = () => props(h, unit, ["ActiveState", "SubState", "MainPID", "Result"]);
  let p = ask();
  for (let i = 0; i < 40 && p.ActiveState !== "active" && p.ActiveState !== "failed"; i++) {
    h.pause(200);
    p = ask();
  }
  return p;
}

export function installServer(o: { cliPath: string; port: number; repo: string }, h: SystemdHost = systemdHost()): string {
  requireAccount(h);
  const logFile = join(dataDir(), "service.log");
  mkdirSync(dataDir(), { recursive: true });
  const path = unitPath(h, SERVER_UNIT);
  const before = existsSync(path) ? readFileSync(path, "utf8") : undefined;
  const warn = startManager(h);
  try {
    writeUnit(h, SERVER_UNIT, serverUnit({ ...o, logFile }));
    h.systemctl(["daemon-reload"]);
    h.systemctl(["enable", SERVER_UNIT]);
    h.systemctl(["restart", SERVER_UNIT]);
    const p = settle(h, SERVER_UNIT);
    if (p.ActiveState !== "active") throw new Error(`the unit is ${p.ActiveState}/${p.SubState}; see \`journalctl --user -u ${SERVER_UNIT}\` and ${logFile}`);
  } catch (e) {
    const parts = [`could not install the service: ${msg(e)}`];
    try {
      if (before !== undefined) {
        writeUnit(h, SERVER_UNIT, before);
        h.systemctl(["daemon-reload"]);
        h.systemctl(["restart", SERVER_UNIT]);
        parts.push("the previous service was put back");
      } else {
        try {
          h.systemctl(["disable", "--now", SERVER_UNIT]);
        } catch {
          // it may never have been enabled
        }
        rmSync(path, { force: true });
        h.systemctl(["daemon-reload"]);
      }
    } catch (e2) {
      parts.push(`putting things back failed: ${msg(e2)}`);
    }
    throw new Error(parts.join("; "));
  }
  return `installed ${path}\n  UI:  http://localhost:${o.port}\n  log: ${logFile}${warn}`;
}

/** A long-running user unit next to the server (the container service): restarted whenever it ends, back after a reboot. */
export function installDaemon(o: { unit: string; description: string; command: string[]; logFile: string; home: string }, h: SystemdHost = systemdHost()): string {
  requireAccount(h);
  const warn = startManager(h);
  writeUnit(
    h,
    o.unit,
    `[Unit]
Description=${o.description}
StartLimitIntervalSec=0

[Service]
Type=simple
ExecStart=${o.command.map((a) => q(noNewline(a))).join(" ")}
${environmentLines()}
Environment=${q(`SCF_HOME=${noNewline(o.home)}`)}
Environment=${q(`FACTORY_HOME=${noNewline(o.home)}`)}
Restart=always
RestartSec=5
StandardOutput=append:${noNewline(o.logFile)}
StandardError=append:${noNewline(o.logFile)}

[Install]
WantedBy=default.target
`,
  );
  h.systemctl(["daemon-reload"]);
  h.systemctl(["enable", o.unit]);
  h.systemctl(["restart", o.unit]);
  const p = settle(h, o.unit);
  if (p.ActiveState !== "active") throw new Error(`the unit ${o.unit} is ${p.ActiveState}/${p.SubState}; see ${o.logFile}`);
  return `installed ${unitPath(h, o.unit)}\n  log: ${o.logFile}${warn}`;
}

/** The unit file of this daemon is there. */
export function daemonInstalled(unit: string, h: SystemdHost = systemdHost()): boolean {
  return existsSync(unitPath(h, unit));
}

/** Starts an installed daemon; the unit file is not touched. */
export async function startDaemon(unit: string, h: SystemdHost = systemdHost(), signal?: AbortSignal): Promise<void> {
  requireAccount(h);
  if (h.systemctlAsync) await h.systemctlAsync(["start", unit], signal);
  else h.systemctl(["start", unit]);
}

export function uninstallDaemon(unit: string, h: SystemdHost = systemdHost()): string {
  const path = unitPath(h, unit);
  if (!existsSync(path)) return "the container service was not installed";
  requireManager(h);
  h.systemctl(["disable", "--now", unit]);
  rmSync(path, { force: true });
  h.systemctl(["daemon-reload"]);
  return `the container service was removed${releaseLinger(h)}`;
}

export function uninstallServer(h: SystemdHost = systemdHost()): string {
  requireManager(h);
  const path = unitPath(h, SERVER_UNIT);
  if (existsSync(path)) {
    try {
      h.systemctl(["disable", "--now", SERVER_UNIT]);
    } catch (e) {
      throw new Error(`could not remove the service: ${msg(e)}`);
    }
    rmSync(path, { force: true });
  }
  h.systemctl(["daemon-reload"]);
  try {
    h.systemctl(["reset-failed", SERVER_UNIT]);
  } catch {
    // nothing failed
  }
  return `service removed${releaseLinger(h)}`;
}

export function serverStatus(h: SystemdHost = systemdHost()): string {
  if (!existsSync(unitPath(h, SERVER_UNIT))) return "not installed";
  try {
    const p = props(h, SERVER_UNIT, ["ActiveState", "SubState", "MainPID", "UnitFileState"]);
    const pid = Number(p.MainPID);
    const state = p.ActiveState === "active" ? "running" : p.ActiveState === "failed" ? "failed" : (p.SubState ?? p.ActiveState ?? "unknown");
    const enabled = p.UnitFileState === "enabled" ? "" : `, not enabled (${p.UnitFileState ?? "unknown"}): it does not start at boot`;
    const linger = lingerOn(h) ? "" : `, linger is off: it stops when ${h.user} logs out (sudo loginctl enable-linger ${h.user})`;
    return `installed · ${state}${pid > 0 ? ` (pid ${pid})` : ""}${enabled}${linger}`;
  } catch (e) {
    return `installed · systemd could not be asked (${msg(e).split("\n")[0]})`;
  }
}

/** The pid systemd has for the server unit (the process of `scf serve`); undefined when it is not running. */
export function serverPid(h: SystemdHost = systemdHost()): number | undefined {
  try {
    const n = Number(props(h, SERVER_UNIT, ["MainPID"]).MainPID);
    return Number.isSafeInteger(n) && n > 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

/** Restarts the server unit. Throws when systemctl fails. */
export function restartServer(h: SystemdHost = systemdHost()): void {
  h.systemctl(["restart", SERVER_UNIT]);
}

function describe(sec: number): string {
  return sec % 3600 === 0 ? `${sec / 3600} hour${sec === 3600 ? "" : "s"}` : `${Math.round(sec / 60)} minute${sec === 60 ? "" : "s"}`;
}

export function installJob(job: Job, cliPath: string, h: SystemdHost = systemdHost()): string {
  requireAccount(h);
  const base = unitNameOf(job.name);
  const dir = join(dataDir(), job.name);
  mkdirSync(dir, { recursive: true });
  const warn = startManager(h);
  const u = jobUnits(job, { cliPath, logFile: join(dir, `${job.name}.log`) });
  writeUnit(h, `${base}.service`, u.service);
  writeUnit(h, `${base}.timer`, u.timer);
  h.systemctl(["daemon-reload"]);
  h.systemctl(["enable", `${base}.timer`]);
  h.systemctl(["restart", `${base}.timer`]);
  const when = job.daily ? `every day at ${clock(job.daily)}` : `every ${describe(job.everySec ?? 3600)}`;
  return `installed ${unitPath(h, `${base}.timer`)}\n  runs ${when}${warn}`;
}

export function uninstallJob(name: string, h: SystemdHost = systemdHost()): string {
  const base = unitNameOf(name);
  const files = [`${base}.timer`, `${base}.service`].map((u) => unitPath(h, u));
  if (!files.some(existsSync)) return `${name} was not installed`;
  requireManager(h);
  if (existsSync(files[0]!)) h.systemctl(["disable", "--now", `${base}.timer`]);
  try {
    h.systemctl(["stop", `${base}.service`]);
  } catch {
    // not running
  }
  for (const f of files) rmSync(f, { force: true });
  h.systemctl(["daemon-reload"]);
  try {
    h.systemctl(["reset-failed", `${base}.service`]);
  } catch {
    // nothing failed
  }
  return `${name} removed${releaseLinger(h)}`;
}

/** "loaded": the timer is active. "not loaded": its file is there but the timer is not active. "unknown": systemd could not be asked. */
export function jobState(name: string, h: SystemdHost = systemdHost()): JobState {
  const timer = `${unitNameOf(name)}.timer`;
  if (!existsSync(unitPath(h, timer))) return "not installed";
  try {
    return props(h, timer, ["ActiveState"]).ActiveState === "active" ? "loaded" : "not loaded";
  } catch {
    return "unknown";
  }
}

export const linuxServices = (h?: SystemdHost): Platform["services"] => ({
  install: (o) => installServer(o, h),
  uninstall: () => uninstallServer(h),
  status: () => serverStatus(h),
});
export const linuxSchedules = (h?: SystemdHost): Platform["schedules"] => ({
  install: (job, cliPath) => installJob(job, cliPath, h),
  uninstall: (name) => uninstallJob(name, h),
  state: (name) => jobState(name, h),
});
export const linuxWatchdog = (h?: SystemdHost): Platform["watchdog"] => ({ serverPid: () => serverPid(h), restartServer: () => restartServer(h) });
