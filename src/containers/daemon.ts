// Keeps the container service running across restarts: a login agent on a Mac, a systemd user unit on Linux. Without it
// `scf containers` is a program in a terminal that is gone after a reboot, and a server in Docker then starts no runs.
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { factoryHome } from "../flow/load.js";
import * as systemd from "../platform/linux-services.js";
import { requirePart, setupOf } from "../platform/setup.js";
import { loadAgent, macHost, unloadAgent, type ServiceHost } from "../service.js";

export const CONTAINERS_LABEL = "com.spaghetti-code-foundry.containers";
export const CONTAINERS_UNIT = "scf-containers.service";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export interface DaemonOptions {
  cliPath: string;
  /** `host:port` for a server that runs in a container; not set: the socket only. */
  tcp?: string;
  home?: string;
}

const command = (o: DaemonOptions) => [process.execPath, o.cliPath, "containers", ...(o.tcp ? ["--tcp", o.tcp] : [])];
const logFile = (home: string) => join(home, "containers", "service.log");

export function containersPlist(o: DaemonOptions & { logFile: string }): string {
  const set = process.env.SCF_HOME ?? process.env.FACTORY_HOME ?? o.home;
  const home = set ? `\n    <key>SCF_HOME</key><string>${esc(set)}</string>\n    <key>FACTORY_HOME</key><string>${esc(set)}</string>` : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${CONTAINERS_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${command(o).map((a) => `    <string>${esc(a)}</string>`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${esc(process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin")}</string>
    <key>HOME</key><string>${esc(homedir())}</string>${home}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${esc(o.logFile)}</string>
  <key>StandardErrorPath</key><string>${esc(o.logFile)}</string>
</dict>
</plist>
`;
}

export function installContainersDaemon(o: DaemonOptions, host: ServiceHost = macHost(), pause?: (ms: number) => void): string {
  const home = o.home ?? factoryHome();
  mkdirSync(join(home, "containers"), { recursive: true, mode: 0o700 });
  if (setupOf(host.platform) === "linux") {
    return systemd.installDaemon({ unit: CONTAINERS_UNIT, description: "Spaghetti Code Foundry container service", command: command(o), logFile: logFile(home), home }, host.systemd);
  }
  requirePart(host.platform, "services", "scf containers install supports macOS (launchd) and Linux (systemd) only; elsewhere keep `scf containers` running yourself");
  mkdirSync(host.agentsDir, { recursive: true });
  const path = join(host.agentsDir, `${CONTAINERS_LABEL}.plist`);
  unloadAgent(host, CONTAINERS_LABEL, pause);
  host.writeFile(path, containersPlist({ ...o, home, logFile: logFile(home) }));
  loadAgent(host, CONTAINERS_LABEL, path, pause);
  return `installed ${path}\n  log: ${logFile(home)}`;
}

export function uninstallContainersDaemon(host: ServiceHost = macHost(), pause?: (ms: number) => void): string {
  if (setupOf(host.platform) === "linux") return systemd.uninstallDaemon(CONTAINERS_UNIT, host.systemd);
  unloadAgent(host, CONTAINERS_LABEL, pause);
  const path = join(host.agentsDir, `${CONTAINERS_LABEL}.plist`);
  if (!existsSync(path)) return "the container service was not installed";
  host.removeFile(path);
  return "the container service was removed";
}

/** The login agent or user unit of the container service is there. Never throws; false on other systems. */
export function containersDaemonInstalled(host: ServiceHost = macHost()): boolean {
  try {
    const setup = setupOf(host.platform);
    if (setup === "linux") return systemd.daemonInstalled(CONTAINERS_UNIT, host.systemd);
    return setup === "macos" && existsSync(join(host.agentsDir, `${CONTAINERS_LABEL}.plist`));
  } catch {
    return false;
  }
}

/** Starts the installed container service without blocking. Returns the command it ran; throws when that failed. */
export async function startContainersDaemon(host: ServiceHost = macHost(), signal?: AbortSignal): Promise<string> {
  if (setupOf(host.platform) === "linux") {
    await systemd.startDaemon(CONTAINERS_UNIT, host.systemd, signal);
    return `systemctl --user start ${CONTAINERS_UNIT}`;
  }
  requirePart(host.platform, "services", "the Foundry starts the container service on macOS (launchd) and Linux (systemd) only");
  const args = ["kickstart", `${host.domain}/${CONTAINERS_LABEL}`];
  if (host.launchctlAsync) await host.launchctlAsync(args, signal);
  else host.launchctl(args);
  return `launchctl ${args.join(" ")}`;
}
