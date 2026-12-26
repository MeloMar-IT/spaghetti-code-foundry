import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ownDir } from "../engine/os-sandbox.js";
import type { StepConnectorGrant } from "../tool-profile/resolve.js";
import type { Connector } from "./schema.js";

/**
 * How an agent session loads the connectors a step was granted (#1740). Pure, apart from the small file writer.
 * `http` and `plugin` connectors are mapped here (a plugin one is reached through the run's plugin endpoint, #1942); the caller refuses `stdio` ones before it gets this far.
 */

export const CONNECTORS_DIR = "connectors";

export interface ConnectorServer {
  id: string;
  url: string;
  /** The granted tool parts (the text after `<id>/`). */
  tools: string[];
  /** Is every approved tool of the connector granted? */
  all: boolean;
}

const toolPart = (name: string): string => name.slice(name.indexOf("/") + 1);

/** One entry per granted connector id, in grant order. A connector that is not approved, or is stdio, is left out. */
export function grantedServers(grant: StepConnectorGrant, approved: readonly Connector[]): ConnectorServer[] {
  const granted = new Set(grant.mcp);
  const out: ConnectorServer[] = [];
  for (const id of grant.connectors) {
    const c = approved.find((a) => a.id === id);
    if (!c || (c.transport.type !== "http" && c.transport.type !== "plugin")) continue;
    out.push({
      id,
      // a plugin connector has no address of its own: the run's broker gives one
      url: c.transport.type === "http" ? c.transport.url : "",
      tools: c.tools.filter((t) => granted.has(t.name)).map((t) => toolPart(t.name)),
      all: c.tools.every((t) => granted.has(t.name)),
    });
  }
  return out;
}

const safe = (s: string): string => s.replaceAll(/[^A-Za-z0-9_-]/g, "_");

/** The name Claude Code gives a server: any character outside `[A-Za-z0-9_-]` becomes `_`. */
export function claudeServerName(id: string): string {
  return safe(id);
}

export const claudeToolName = (name: string): string => `mcp__${claudeServerName(name.slice(0, name.indexOf("/")))}__${safe(toolPart(name))}`;

/** `mcp__<server>__<tool>` rules: the granted tools are allowed, the withheld tools of the granted servers are denied. */
export function claudeConnectorRules(grant: StepConnectorGrant): { allow: string[]; deny: string[] } {
  const ids = new Set(grant.connectors);
  const ofGranted = (n: string): boolean => ids.has(n.slice(0, n.indexOf("/")));
  return {
    allow: grant.mcp.filter(ofGranted).map(claudeToolName),
    deny: grant.withheld.filter(ofGranted).map(claudeToolName),
  };
}

/** The generated names that two different servers or tools would share (so one rule would cover both). */
export function claudeConnectorNameCollisions(grant: StepConnectorGrant, servers: readonly ConnectorServer[]): string[] {
  const ids = new Set(grant.connectors);
  const seen = new Map<string, string>();
  const clash = new Set<string>();
  const note = (generated: string, raw: string): void => {
    const was = seen.get(generated);
    if (was !== undefined && was !== raw) clash.add(generated);
    else seen.set(generated, raw);
  };
  for (const s of servers) note(`mcp__${claudeServerName(s.id)}`, s.id);
  for (const n of [...grant.mcp, ...grant.withheld]) {
    if (ids.has(n.slice(0, n.indexOf("/")))) note(claudeToolName(n), n);
  }
  return [...clash].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function claudeMcpConfig(servers: readonly ConnectorServer[]): { mcpServers: Record<string, { type: "http"; url: string }> } {
  const mcpServers: Record<string, { type: "http"; url: string }> = {};
  for (const s of servers) mcpServers[claudeServerName(s.id)] = { type: "http", url: s.url };
  return { mcpServers };
}

/** The value of `-c mcp_servers=…` for Codex: an inline TOML table; a JSON string is a valid TOML basic string. */
export function codexMcpServers(servers: readonly ConnectorServer[]): string {
  return `{${servers.map((s) => `${JSON.stringify(s.id)}={url=${JSON.stringify(s.url)}}`).join(",")}}`;
}

/** `<runDir>/connectors/<step>-<visit>-<agent>.json`; the step key is cleaned like a log file name. */
export function connectorConfigFile(runDir: string, stepKey: string, visit: number, agent: "claude"): string {
  const key = stepKey.replaceAll(/[^A-Za-z0-9_-]/g, "_");
  return join(runDir, CONNECTORS_DIR, `${key}-${Math.trunc(visit)}-${agent}.json`);
}

/** Write the file 0600, in a folder of ours, never following a link planted at the path. Throws on failure. */
export function writeConnectorConfig(file: string, body: unknown): void {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true });
  ownDir(dir);
  rmSync(file, { force: true });
  writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600, flag: "wx" });
}
