import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { factoryHome } from "./flow/load.js";
import type { SystemdHost } from "./platform/linux-services.js";
import { PartUnavailableError, setupOf } from "./platform/setup.js";

/** macOS login agent that keeps `scf serve` (UI + watchers + queue) running. */
export const SERVICE_LABEL = "com.spaghetti-code-foundry.server";
export const OLD_SERVICE_LABEL = "com.claude-factory.server";

/** Above launchd's default 20 s exit timeout, which `bootout` of a KeepAlive server may wait for. */
export const LAUNCHCTL_TIMEOUT_MS = 60_000;
/** The longest `waitGone` polls, in elapsed time. */
export const WAIT_GONE_BUDGET_MS = 10_000;

/** What the service code needs from the machine; tests pass a fake so launchd is never touched. */
export interface ServiceHost {
  platform: NodeJS.Platform;
  agentsDir: string;
  domain: string;
  /** Returns stdout; throws on failure. */
  launchctl(args: string[]): string;
  /** Like `launchctl`, but the event loop stays free and `signal` ends it. Without it, `launchctl` is used. */
  launchctlAsync?(args: string[], signal?: AbortSignal): Promise<string>;
  writeFile(path: string, data: string): void;
  removeFile(path: string): void;
  /** Linux: how to reach systemd. Not set means the real machine; tests put a fake `systemctl` on PATH instead. */
  systemd?: SystemdHost;
}

/** `launchctl` did not answer in time: nothing is known about the job. */
export class LaunchctlTimeoutError extends Error {
  readonly code = "ETIMEDOUT";
  constructor(readonly subcommand: string, readonly ms: number) {
    super(`launchctl ${subcommand} did not answer within ${ms / 1000} s`);
    this.name = "LaunchctlTimeoutError";
  }
}

/** Maps an error of `execFileSync("launchctl", args)`: a timeout becomes a LaunchctlTimeoutError, anything else stays as it is. */
export function launchctlError(e: unknown, args: string[], ms: number = LAUNCHCTL_TIMEOUT_MS): unknown {
  if (typeof e === "object" && e !== null && (e as { code?: unknown }).code === "ETIMEDOUT") return new LaunchctlTimeoutError(args[0] ?? "", ms);
  return e;
}

/** True only when launchd ran and said the job is not there (status 3 or 113, or that text). A timeout or a failure to run is never absence. */
export function launchdSaysAbsent(e: unknown): boolean {
  if (e instanceof LaunchctlTimeoutError || typeof e !== "object" || e === null) return false;
  const status = (e as { status?: unknown }).status;
  if (status === 3 || status === 113) return true;
  const stderr = (e as { stderr?: unknown }).stderr;
  const text = `${stderr === undefined || stderr === null ? "" : String(stderr)}\n${e instanceof Error ? e.message : ""}`;
  return /could not find (?:specified )?service|no such process/i.test(text);
}

/** Waits without giving the processor away to other work of this process: the install command has nothing else to do. */
export const sleepSync = (ms: number) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Replaces a file in one step: a unique temporary file in the same folder, then a rename. The temporary file is removed on failure. */
export function replaceFile(path: string, data: string): void {
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, data, { flag: "wx" });
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

export function macHost(timeoutMs: number = LAUNCHCTL_TIMEOUT_MS): ServiceHost {
  return {
    platform: process.platform,
    agentsDir: join(homedir(), "Library", "LaunchAgents"),
    domain: `gui/${process.getuid?.() ?? 501}`,
    launchctl: (args) => {
      try {
        return execFileSync("launchctl", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs, killSignal: "SIGKILL" });
      } catch (e) {
        throw launchctlError(e, args, timeoutMs);
      }
    },
    launchctlAsync: (args, signal) =>
      new Promise((done, fail) => {
        execFile("launchctl", args, { encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", ...(signal ? { signal } : {}) }, (err, stdout, stderr) => {
          if (!err) return done(stdout);
          // the timeout kills the child and leaves no code: say it the way the sync call does
          if (err.killed && !signal?.aborted) return fail(new LaunchctlTimeoutError(args[0] ?? "", timeoutMs));
          fail(Object.assign(err, { status: err.code, stderr }));
        });
      }),
    writeFile: (path, data) => replaceFile(path, data),
    removeFile: (path) => rmSync(path),
  };
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Polls `print` (every 200 ms, 25 times at most, and no longer than 10 s of elapsed time): true when launchd confirms
 * the job is gone, false when it is still there. Any other `print` failure (a timeout, no launchctl) is thrown.
 */
export function waitGone(host: ServiceHost, label: string, pause: (ms: number) => void = sleepSync, now: () => number = Date.now): boolean {
  const start = now();
  for (let i = 0; i < 25; i++) {
    try {
      host.launchctl(["print", `${host.domain}/${label}`]);
    } catch (e) {
      if (launchdSaysAbsent(e)) return true;
      throw e;
    }
    if (now() - start >= WAIT_GONE_BUDGET_MS) return false;
    pause(200);
  }
  return false;
}

/** Unloads the job. Returns when it unloaded or launchd confirms it was not loaded; throws otherwise (also on a timeout). */
export function unloadAgent(host: ServiceHost, label: string, pause: (ms: number) => void = sleepSync): void {
  try {
    host.launchctl(["bootout", `${host.domain}/${label}`]);
  } catch (e) {
    if (launchdSaysAbsent(e)) return;
    if (e instanceof LaunchctlTimeoutError) throw e;
    if (waitGone(host, label, pause)) return; // the job is gone all the same
    throw e;
  }
}

/**
 * Loads a login agent whose old copy was just booted out. launchd answers `bootout` before the old job is gone,
 * and a `bootstrap` in that moment fails with "Input/output error": so wait until `print` no longer finds the job,
 * then try `bootstrap` up to three times. Throws the last error; a timeout is thrown at once.
 */
export function loadAgent(host: ServiceHost, label: string, path: string, pause: (ms: number) => void = sleepSync): void {
  waitGone(host, label, pause);
  for (let attempt = 1; ; attempt++) {
    try {
      host.launchctl(["bootstrap", host.domain, path]);
      return;
    } catch (e) {
      if (attempt >= 3 || e instanceof LaunchctlTimeoutError) throw e;
      pause(1000);
    }
  }
}

export function servicePlist(o: { cliPath: string; port: number; repo: string; logFile: string; home?: string }): string {
  const args = [process.execPath, o.cliPath, "serve", "--port", String(o.port), "--repo", o.repo];
  const home = o.home
    ? `\n    <key>SCF_HOME</key><string>${esc(o.home)}</string>\n    <key>FACTORY_HOME</key><string>${esc(o.home)}</string>`
    : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${esc(a)}</string>`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${esc(process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin")}</string>
    <key>HOME</key><string>${esc(homedir())}</string>${home}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>WorkingDirectory</key><string>${esc(o.repo)}</string>
  <key>StandardOutPath</key><string>${esc(o.logFile)}</string>
  <key>StandardErrorPath</key><string>${esc(o.logFile)}</string>
</dict>
</plist>
`;
}

function requireMac(host: ServiceHost) {
  // the launchd functions: Linux has its own (src/platform/linux-services.ts)
  if (host.platform !== "darwin") {
    throw new PartUnavailableError(setupOf(host.platform), "services", "the launchd service code runs on macOS only; on Linux `scf service install` makes a systemd unit, elsewhere run `scf serve` under your own service manager");
  }
}

const plistPath = (host: ServiceHost, label: string) => join(host.agentsDir, `${label}.plist`);

/**
 * Stop the agent and delete its plist. Returns whether the plist existed. Only "launchd says it is not loaded" is
 * ignored: any other failure throws and the plist stays.
 */
function removeAgent(host: ServiceHost, label: string, pause?: (ms: number) => void): boolean {
  unloadAgent(host, label, pause);
  const path = plistPath(host, label);
  if (!existsSync(path)) return false;
  host.removeFile(path);
  return true;
}

const SERVICE_LABELS = [OLD_SERVICE_LABEL, SERVICE_LABEL];
const backupDirOf = (dataDir: string) => join(dataDir, "service-backup");
const backupPathOf = (dataDir: string, label: string) => join(backupDirOf(dataDir), `${label}.plist`);

/** Deletes the saved copies. Returns a sentence when that failed, so the caller can tell the person. */
function clearCopies(dataDir: string): string | undefined {
  try {
    for (const label of SERVICE_LABELS) rmSync(backupPathOf(dataDir, label), { force: true });
    return undefined;
  } catch (e) {
    return `could not remove the copies in ${backupDirOf(dataDir)} (${msg(e)}); remove them by hand`;
  }
}

interface SavedPlist { label: string; path: string; xml: string }

/**
 * After a failed install: a copy is deleted only when its plist is back in place: restored, or never touched and
 * already holding the same content. A label whose put-back failed keeps its copy, and so does any other copy, because
 * it may be the only good version. Returns a sentence when copies are kept or cannot be deleted.
 */
function dropCopies(dataDir: string, saved: SavedPlist[], restoredLabels: ReadonlySet<string>, failedLabels: ReadonlySet<string>): string | undefined {
  const kept: string[] = [];
  const failures: string[] = [];
  for (const s of saved) {
    const inPlace = existsSync(s.path) && readFileSync(s.path, "utf8") === s.xml;
    if (failedLabels.has(s.label) || (!restoredLabels.has(s.label) && !inPlace)) {
      kept.push(s.label);
      continue;
    }
    try {
      rmSync(backupPathOf(dataDir, s.label), { force: true });
    } catch (e) {
      failures.push(msg(e));
    }
  }
  const parts: string[] = [];
  if (kept.length) parts.push(`a copy of the previous service is in ${backupDirOf(dataDir)} (kept for ${kept.join(", ")})`);
  if (failures.length) parts.push(`could not remove a copy in ${backupDirOf(dataDir)} (${failures.join(", ")}); remove it by hand`);
  return parts.length ? parts.join("; ") : undefined;
}

export function installService(
  o: { cliPath: string; port: number; repo: string },
  host: ServiceHost = macHost(),
  pause: (ms: number) => void = sleepSync,
): string {
  requireMac(host);
  const dataDir = process.env.FACTORY_HOME ?? factoryHome();
  const backupDir = backupDirOf(dataDir);
  const logFile = join(dataDir, "service.log");
  const home = process.env.SCF_HOME ?? process.env.FACTORY_HOME;
  mkdirSync(host.agentsDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const newPath = plistPath(host, SERVICE_LABEL);
  // Save what is installed before any change, so a failure (or a kill) can put it back exactly. A copy left over
  // from an interrupted install is the last good version: it wins over the current file.
  let saved: { label: string; path: string; xml: string }[];
  try {
    saved = SERVICE_LABELS.flatMap((label) => {
      const path = plistPath(host, label);
      const copy = backupPathOf(dataDir, label);
      const source = existsSync(copy) ? copy : existsSync(path) ? path : undefined;
      return source ? [{ label, path, xml: readFileSync(source, "utf8") }] : [];
    });
    mkdirSync(backupDir, { recursive: true });
    for (const s of saved) if (!existsSync(backupPathOf(dataDir, s.label))) replaceFile(backupPathOf(dataDir, s.label), s.xml);
  } catch (e) {
    throw new Error(`could not install the service: could not save a copy of the installed service in ${backupDir} (${msg(e)}); nothing was changed`);
  }
  const hadOld = saved.some((s) => s.label === OLD_SERVICE_LABEL);

  // What was done, so a failure puts back only that.
  const unloaded = new Set<string>();
  let wroteNew = false;
  try {
    unloadAgent(host, OLD_SERVICE_LABEL, pause);
    unloaded.add(OLD_SERVICE_LABEL);
    const oldPath = plistPath(host, OLD_SERVICE_LABEL);
    if (existsSync(oldPath)) host.removeFile(oldPath);
    unloadAgent(host, SERVICE_LABEL, pause);
    unloaded.add(SERVICE_LABEL);
    host.writeFile(newPath, servicePlist({ ...o, logFile, home }));
    wroteNew = true;
    loadAgent(host, SERVICE_LABEL, newPath, pause);
  } catch (e) {
    const parts = [`could not install the service: ${msg(e)}`];
    let newUnloaded = unloaded.has(SERVICE_LABEL);
    if (wroteNew) {
      // a bootstrap that timed out may have loaded the new agent: unload it before anything is put back
      try {
        unloadAgent(host, SERVICE_LABEL, pause);
      } catch (e2) {
        newUnloaded = false;
        parts.push(`could not unload the new service: ${msg(e2)}; it is left as it is`);
      }
      if (newUnloaded && !saved.some((s) => s.label === SERVICE_LABEL)) {
        try {
          host.removeFile(newPath);
        } catch (e2) {
          parts.push(`could not remove ${newPath}: ${msg(e2)}`);
        }
      }
    }
    const failed: string[] = [];
    const restoredLabels = new Set<string>();
    const failedLabels = new Set<string>();
    for (const s of saved) {
      const changed = s.label === SERVICE_LABEL ? newUnloaded : unloaded.has(s.label);
      if (!changed) continue; // never unloaded, or not confirmed: left as it was
      try {
        host.writeFile(s.path, s.xml);
        loadAgent(host, s.label, s.path, pause);
        restoredLabels.add(s.label);
      } catch (e3) {
        failedLabels.add(s.label);
        failed.push(`${s.label}: ${msg(e3)}`);
      }
    }
    if (failed.length) parts.push(`putting the previous service back failed: ${failed.join(", ")}`);
    else if (restoredLabels.size) parts.push("the previous service was put back");
    else if (saved.length && !wroteNew) parts.push("the installed service was left as it was");
    const left = dropCopies(dataDir, saved, restoredLabels, failedLabels);
    if (left) parts.push(left);
    throw new Error(parts.join("; "));
  }
  const left = clearCopies(dataDir);
  return (
    (hadOld ? `removed the old service ${OLD_SERVICE_LABEL}\n` : "") +
    `installed ${newPath}\n  UI:  http://localhost:${o.port}\n  log: ${logFile}` +
    (left ? `\n  ${left}` : "")
  );
}

export function uninstallService(host: ServiceHost = macHost(), pause?: (ms: number) => void): string {
  requireMac(host);
  const failed: string[] = [];
  for (const label of SERVICE_LABELS) {
    try {
      removeAgent(host, label, pause);
    } catch (e) {
      failed.push(`${label}: ${msg(e)}`);
    }
  }
  if (failed.length) throw new Error(`could not remove the service: ${failed.join(", ")}`);
  // no copy may outlive the service: a later failed install would put it back
  const left = clearCopies(process.env.FACTORY_HOME ?? factoryHome());
  return `service removed${left ? `\n${left}` : ""}`;
}

/** A hint when the installed service still logs outside the current data folder. */
function logHint(plist: string): string {
  const raw = /<key>StandardOutPath<\/key>\s*<string>([^<]*)<\/string>/.exec(readFileSync(plist, "utf8"))?.[1];
  if (!raw) return "";
  const logPath = raw.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  const dataDir = process.env.FACTORY_HOME ?? factoryHome();
  if (logPath.startsWith(dataDir + sep)) return "";
  return `\n  the service still logs to ${logPath} — run \`scf service install\` once to use ${dataDir}`;
}

export function serviceStatus(host: ServiceHost = macHost()): string {
  requireMac(host);
  if (!existsSync(plistPath(host, SERVICE_LABEL))) {
    if (existsSync(plistPath(host, OLD_SERVICE_LABEL))) {
      return `only the old service (${OLD_SERVICE_LABEL}) is installed — run \`scf service install\` to replace it`;
    }
    return "not installed";
  }
  try {
    const out = host.launchctl(["print", `${host.domain}/${SERVICE_LABEL}`]);
    const state = /state = (\w+)/.exec(out)?.[1] ?? "unknown";
    const pid = /pid = (\d+)/.exec(out)?.[1];
    return `installed · ${state}${pid ? ` (pid ${pid})` : ""}${logHint(plistPath(host, SERVICE_LABEL))}`;
  } catch (e) {
    const hint = logHint(plistPath(host, SERVICE_LABEL));
    if (launchdSaysAbsent(e)) return `installed but not loaded${hint}`;
    return `installed · launchd could not be asked (${msg(e).split("\n")[0]})${hint}`;
  }
}
