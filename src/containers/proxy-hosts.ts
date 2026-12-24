import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_EGRESS_HOSTS } from "./requests.js";

/**
 * The list of hosts a run's proxy was started with (#1743), kept in the run's container folder. It is written before the proxy is
 * made, so a service that stops in between leaves a record for a proxy that may not exist (harmless), never a proxy without one.
 * It is not mounted into the run container (only the exchange folders are). Written to a temporary file, then renamed.
 */

export const PROXY_HOSTS_FILE = "proxy-hosts.json";

const fileOf = (runDir: string): string => join(runDir, "container", PROXY_HOSTS_FILE);

/** Saves the list. Throws when the file cannot be written; the caller refuses the start then. */
export function writeProxyHosts(runDir: string, hosts: readonly string[]): void {
  const file = fileOf(runDir);
  mkdirSync(join(runDir, "container"), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify({ hosts }), { mode: 0o600 });
  renameSync(tmp, file);
}

/**
 * The list a proxy was started with: undefined when there is no record (a run started before this change), the list when the
 * record is valid, and "invalid" when it cannot be read or does not hold a list of hosts (the caller refuses the start then).
 */
export function readProxyHosts(runDir: string): string[] | undefined | "invalid" {
  let text: string;
  try {
    text = readFileSync(fileOf(runDir), "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? undefined : "invalid";
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || !("hosts" in parsed)) return "invalid";
    const hosts = parsed.hosts;
    if (!Array.isArray(hosts) || hosts.length > MAX_EGRESS_HOSTS || !hosts.every((h): h is string => typeof h === "string")) return "invalid";
    return hosts;
  } catch {
    return "invalid";
  }
}
