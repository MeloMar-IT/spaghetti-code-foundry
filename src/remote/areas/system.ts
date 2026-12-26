import { cols, fields, table } from "../render.js";
import type { Cmd } from "../spec.js";

interface PluginsAnswer {
  plugins?: { label: string; version: string; kind?: string; needsApi?: string; module: string; registered?: { point: string; name: string }[]; needs?: { settings?: string[]; secrets?: string[]; hosts?: string[] } }[];
  problems?: { plugin: string; reason: string }[];
}

/** One declared list: "not declared" without `needs` (or without `settings`), "none" when empty. */
function needText(list: string[] | undefined, declared: boolean): string {
  if (!declared || !Array.isArray(list)) return "not declared";
  return list.length ? list.join(", ") : "none";
}

/** The plugin table `scf plugins` and `scf plugins check` print. */
export function pluginsText(d: unknown): string {
  const a = (d ?? {}) as PluginsAnswer;
  const rows = (a.plugins ?? []).map((p) => ({
    plugin: p.label, version: p.version, kind: p.kind ?? "not declared", api: p.needsApi ?? "not declared", module: p.module,
    registered: p.registered?.length ? p.registered.map((x) => `${x.point} ${x.name}`).join(", ") : "nothing yet",
    settings: needText(p.needs?.settings, p.needs !== undefined),
    secrets: needText(p.needs?.secrets, p.needs !== undefined),
    hosts: needText(p.needs?.hosts, p.needs !== undefined),
  }));
  const problems = (a.problems ?? []).map((p) => `problem: ${p.plugin}: ${p.reason}`);
  return [table(rows, cols("plugin", "version", "kind", "api", "registered", "settings", "secrets", "hosts", "module"), "no plugins loaded"), ...problems].join("\n");
}

interface ServicesAnswer {
  services?: { name: string; state: string; restarts: number; lastExit?: { code: number | null; signal: string | null; at: string }; problem?: string }[];
}

function servicesText(d: unknown): string {
  const rows = ((d ?? {}) as ServicesAnswer).services ?? [];
  return table(rows.map((s) => ({
    name: s.name, state: s.state, restarts: String(s.restarts),
    "last exit": s.lastExit ? `${s.lastExit.code !== null ? `code ${s.lastExit.code}` : `signal ${s.lastExit.signal}`} at ${s.lastExit.at}` : "",
    problem: s.problem ?? "",
  })), cols("name", "state", "restarts", "last exit", "problem"), "no services configured");
}

interface ConnectorRow {
  id: string; title: string; hosts: string[]; credential?: string;
  transport: { type: "stdio"; command: string; arg_count: number } | { type: "http"; origin: string } | { type: "plugin"; plugin: string };
  tools: { name: string; access: string }[];
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/** The answer of GET /api/connectors, checked before it is shown: a malformed answer is an error, never an empty list (#1738). */
export function connectorRows(d: unknown): ConnectorRow[] {
  if (!isRecord(d) || !Array.isArray(d.connectors)) throw new Error("the server sent an answer without a connectors list");
  return d.connectors.map((c: unknown) => {
    if (!isRecord(c) || typeof c.id !== "string" || typeof c.title !== "string" || !isStrings(c.hosts)) throw new Error("the server sent a connector the CLI does not understand");
    if (c.credential !== undefined && typeof c.credential !== "string") throw new Error("the server sent a connector the CLI does not understand");
    const t = c.transport;
    if (!isRecord(t)) throw new Error("the server sent a connector the CLI does not understand");
    let transport: ConnectorRow["transport"];
    if (t.type === "stdio" && typeof t.command === "string" && typeof t.arg_count === "number") transport = { type: "stdio", command: t.command, arg_count: t.arg_count };
    else if (t.type === "http" && typeof t.origin === "string") transport = { type: "http", origin: t.origin };
    else if (t.type === "plugin" && typeof t.plugin === "string") transport = { type: "plugin", plugin: t.plugin };
    else throw new Error("the server sent a connector the CLI does not understand");
    if (!Array.isArray(c.tools) || !c.tools.every((x: unknown) => isRecord(x) && typeof x.name === "string" && typeof x.access === "string")) {
      throw new Error("the server sent a connector the CLI does not understand");
    }
    const tools = c.tools as { name: string; access: string }[];
    return { id: c.id, title: c.title, hosts: c.hosts, transport, tools, ...(c.credential !== undefined ? { credential: c.credential as string } : {}) };
  });
}

export function connectorsText(d: unknown): string {
  const out = table(connectorRows(d).map((c) => ({
    id: c.id, title: c.title,
    transport: c.transport.type === "stdio" ? `stdio ${c.transport.command} (+${c.transport.arg_count} args)` : c.transport.type === "http" ? `http ${c.transport.origin}` : `plugin ${c.transport.plugin}`,
    tools: c.tools.map((t) => `${t.name} (${t.access})`).join(", "),
    hosts: c.hosts.length ? c.hosts.join(", ") : "none",
    credential: c.credential ?? "",
  })), cols("id", "title", "transport", "tools", "hosts", "credential"), "no connectors approved");
  if (isRecord(d) && d.applied === false) {
    return `${out}\n! config.yaml changed since the server read it: new runs use this list after a restart or a settings save`;
  }
  return out;
}

/** The server itself and its watchers: the template for the other areas. */
export const SYSTEM: Cmd[] = [
  { area: "server", action: "info", method: "GET", path: "info", show: (d) => fields(d) },
  { area: "server", action: "health", method: "GET", path: "health" },
  { area: "server", action: "queue", method: "GET", path: "queue" },
  { area: "server", action: "stats", method: "GET", path: "stats" },
  { area: "server", action: "clean", method: "POST", path: "clean", confirm: "This removes the workspaces of old runs.", fixed: { dryRun: false },
    flags: { "older-than": { type: "string", as: "number", key: "olderThanDays", help: "only runs older than this many days (default 7)" }, "evidence-older-than": { type: "string", as: "number", key: "evidenceOlderThanDays", help: "also remove the evidence of cleaned runs older than this many days" }, purge: { type: "boolean", help: "remove the runs too, not only their workspaces" }, "include-paused": { type: "boolean", help: "also clean paused runs" }, "dry-run": { type: "boolean", help: "only say what would be removed" } } },
  { area: "watchers", action: "list", method: "GET", path: "watchers",
    show: (d) => table(Array.isArray(d) ? d : ((d as { watchers?: unknown[] })?.watchers ?? []), [...cols("id", "source", "flow", "every", "enabled"), { key: "github_repo", head: "repository" }], "no watchers") },
  { area: "admin", action: "import-status", method: "GET", path: "admin/data/import", help: "whether an imported bundle waits for your confirmation (scf data import)", show: (d) => fields(d) },
  { area: "admin", action: "import-confirm", method: "POST", path: "admin/data/import-confirm", help: "start watchers, schedules and queued runs after an import",
    confirm: "The Foundry on the old computer must be stopped. This starts watchers, schedules and queued runs here.",
    flags: { override: { type: "boolean", help: "start although a required item of the redo list is missing (see scf doctor --new-machine)" } } },
  { area: "admin", action: "install", method: "GET", path: "admin/install", help: "this install: its id, retired or not, another install seen, and the hand-over file", show: (d) => JSON.stringify(d, null, 2) },
  { area: "admin", action: "retire", method: "POST", path: "admin/install/retire", help: "on the old computer: stop this Foundry for good (--to <name>, or --data @handover.json from the new computer)",
    confirm: "Watchers, schedules, queued runs and helpers stop here and the data becomes read-only. `scf admin activate` is the way back.",
    flags: { to: { type: "string", help: "the name of the computer that took over" } } },
  { area: "admin", action: "activate", method: "POST", path: "admin/install/activate", help: "make a retired install active again",
    confirm: "The Foundry on the other computer must be stopped. This starts watchers, schedules and queued runs here." },
  { area: "admin", action: "watch-again", method: "POST", path: "admin/install/resume", help: "start the watchers again after another install was seen",
    confirm: "The other Foundry must be stopped, or two installs work on the same repositories." },
  { area: "plugins", action: "list", method: "GET", path: "plugins", help: "the plugins loaded at server start, in order", show: pluginsText },
  { area: "services", action: "list", method: "GET", path: "health", help: "the managed services: state, restarts and last exit", show: servicesText },
  { area: "connectors", action: "list", method: "GET", path: "connectors", help: "the approved MCP connectors and their tools (read or write)", show: connectorsText },
  { area: "watchers", action: "tick", method: "POST", path: "watchers/:id/tick", args: ["id"], help: "run a watcher's check now" },
  { area: "watchers", action: "pause", method: "POST", path: "watchers/:id/pause", args: ["id"], help: "pause a watcher: no new runs, running runs go on", show: (d) => fields(d) },
  { area: "watchers", action: "resume", method: "POST", path: "watchers/:id/resume", args: ["id"], help: "resume a paused watcher", show: (d) => fields(d) },
];
