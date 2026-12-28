import { CONNECTOR_ID_RE } from "../workspaces/list.js";
import type { Connector } from "./schema.js";

/**
 * The read-only connector a plugin can supply (#1941, part 1 of the plugin connector): the strict check of the object a plugin
 * gives `api.connector`, the registry of what is supplied, and the health problems of the config that names it. The Foundry does
 * call `call()` through the per-run plugin endpoint (#1942). Problems are fixed words; they echo only values that passed a check (ids, tool names, plugin labels).
 * Only type imports besides the id pattern, so plugins/load.ts gets no import cycle.
 */

export const PLUGIN_TOOL_NAME_RE = /^[A-Za-z0-9_.-]{1,100}$/;
export const MAX_PLUGIN_CONNECTOR_TOOLS = 200;
export const MAX_TOOL_DESCRIPTION = 1000;
export const MAX_INPUT_SCHEMA_BYTES = 16_384;
const MAX_SHOWN = 10;

/** One tool of a plugin connector. Read-only: a tool that writes is refused. */
export interface PluginConnectorTool {
  readonly name: string;
  readonly access: "read";
  readonly description?: string;
  readonly inputSchema?: Readonly<Record<string, unknown>>;
}
/** What a plugin gives `api.connector`. The name must equal the `id` of the connector in config.yaml. */
export interface PluginConnector {
  readonly name: string;
  readonly tools: readonly PluginConnectorTool[];
  call(tool: string, args: Readonly<Record<string, unknown>>, signal: AbortSignal): string | PromiseLike<string>;
}
/** A supplied connector without its `call`. */
export interface PluginConnectorView {
  readonly name: string;
  readonly plugin: string;
  readonly tools: readonly PluginConnectorTool[];
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function deepFreeze<T>(v: T): T {
  if (typeof v === "object" && v !== null && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Object.keys(v)) deepFreeze((v as Record<string, unknown>)[k]);
  }
  return v;
}

/** A copy of a plain-object schema through JSON, checked again after the copy; undefined when it is not valid. */
function copySchema(v: unknown): Readonly<Record<string, unknown>> | undefined {
  if (!isRecord(v)) return undefined;
  try {
    const text = JSON.stringify(v);
    if (typeof text !== "string" || text.length > MAX_INPUT_SCHEMA_BYTES || Buffer.byteLength(text) > MAX_INPUT_SCHEMA_BYTES) return undefined;
    const copy: unknown = JSON.parse(text);
    return isRecord(copy) ? deepFreeze(copy) : undefined;
  } catch {
    return undefined;
  }
}

function readTool(raw: unknown, n: number): { tool: PluginConnectorTool } | { problem: string } {
  if (!isRecord(raw)) return { problem: `tool ${n} must be an object` };
  let name: unknown;
  let access: unknown;
  let description: unknown;
  let schema: unknown;
  try {
    name = raw.name;
    access = raw.access;
    description = raw.description;
    schema = raw.inputSchema;
  } catch {
    return { problem: `tool ${n} could not be read` };
  }
  if (typeof name !== "string" || !PLUGIN_TOOL_NAME_RE.test(name)) return { problem: `tool ${n}: the name must be 1 to 100 letters, digits, . _ or -` };
  if (access !== "read") return { problem: `tool ${n}: access must be "read" (a plugin connector is read-only)` };
  if (description !== undefined && (typeof description !== "string" || description.length > MAX_TOOL_DESCRIPTION || CONTROL.test(description))) {
    return { problem: `tool ${n}: description must be a text of at most ${MAX_TOOL_DESCRIPTION} characters without control characters` };
  }
  let inputSchema: Readonly<Record<string, unknown>> | undefined;
  if (schema !== undefined) {
    inputSchema = copySchema(schema);
    if (!inputSchema) return { problem: `tool ${n}: inputSchema must be a JSON object of at most 16 KB` };
  }
  return {
    tool: Object.freeze({ name, access: "read" as const, ...(typeof description === "string" ? { description } : {}), ...(inputSchema ? { inputSchema } : {}) }),
  };
}

/** Reads each part of `server` once and checks that copy; the copy is what gets supplied (a getter cannot change it later). */
export function readPluginConnector(server: unknown): { connector: PluginConnector } | { problem: string } {
  try {
    return readPluginConnectorUnguarded(server);
  } catch {
    // a proxy or getter that throws anywhere in the walk: fixed words, never the plugin's text
    return { problem: "the connector could not be read" };
  }
}

function readPluginConnectorUnguarded(server: unknown): { connector: PluginConnector } | { problem: string } {
  if (!server || typeof server !== "object") return { problem: "the connector must be an object" };
  const s = server as Record<string, unknown>;
  let name: unknown;
  let tools: unknown;
  let call: unknown;
  try {
    name = s.name;
    tools = s.tools;
    call = s.call;
  } catch {
    return { problem: "the connector could not be read" };
  }
  if (name === undefined || name === null || name === "") return { problem: "the connector needs a name" };
  if (typeof name !== "string" || !CONNECTOR_ID_RE.test(name)) {
    return { problem: "the name must be a connector id: 1 to 100 lower-case letters, digits, . _ or -, starting with a letter or digit" };
  }
  if (!Array.isArray(tools) || tools.length < 1 || tools.length > MAX_PLUGIN_CONNECTOR_TOOLS) {
    return { problem: `tools must be a list of 1 to ${MAX_PLUGIN_CONNECTOR_TOOLS} tools` };
  }
  const list: PluginConnectorTool[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < tools.length; i++) {
    let item: unknown;
    try {
      item = (tools as unknown[])[i];
    } catch {
      return { problem: `tool ${i + 1} could not be read` };
    }
    const r = readTool(item, i + 1);
    if ("problem" in r) return r;
    if (seen.has(r.tool.name)) return { problem: `tool ${i + 1}: the name "${r.tool.name}" is listed twice` };
    seen.add(r.tool.name);
    list.push(r.tool);
  }
  if (call === undefined) return { problem: "call() is missing" };
  if (typeof call !== "function") return { problem: "call must be a function" };
  const fn = call as PluginConnector["call"];
  // call is read once, then run on the plugin's own object: `this` and private fields of a class keep working
  const connector: PluginConnector = Object.freeze({
    name,
    tools: Object.freeze(list),
    call: (tool: string, args: Readonly<Record<string, unknown>>, signal: AbortSignal) => fn.call(s, tool, args, signal),
  });
  return { connector };
}

// ---- the registry ----
interface Registration {
  owner: string;
  plugin: string;
  connector: PluginConnector;
}
const registry = new Map<string, Registration>();

/** Takes the name. `readPluginConnector` must have passed already. */
export function supplyPluginConnector(s: { owner: string; plugin: string; connector: PluginConnector }): "ok" | { taken: string } {
  const held = registry.get(s.connector.name);
  if (held) return { taken: held.plugin };
  registry.set(s.connector.name, { owner: s.owner, plugin: s.plugin, connector: s.connector });
  return "ok";
}

/** Removes the connectors of this owner. */
export function disposePluginConnectors(owner: string): void {
  for (const [name, r] of registry) {
    if (r.owner === owner) registry.delete(name);
  }
}

/** The connector a `plugin` transport names: exactly one registration with that plugin label, whose name is the connector id (#1942). */
export function pluginConnectorFor(c: Pick<Connector, "id" | "transport">): PluginConnector | undefined {
  if (c.transport.type !== "plugin") return undefined;
  const label = c.transport.plugin;
  const held = [...registry.values()].filter((r) => r.plugin === label);
  return held.length === 1 && held[0]!.connector.name === c.id ? held[0]!.connector : undefined;
}

/** The names of the tools the plugin offers for this connector; undefined when no plugin supplies it. */
export function offeredPluginTools(c: Pick<Connector, "id" | "transport">): ReadonlySet<string> | undefined {
  const p = pluginConnectorFor(c);
  return p ? new Set(p.tools.map((t) => t.name)) : undefined;
}

/** The supplied connectors in registration order, without `call`. */
export function suppliedPluginConnectors(): PluginConnectorView[] {
  return [...registry.values()].map((r) => Object.freeze({ name: r.connector.name, plugin: r.plugin, tools: r.connector.tools }));
}

// ---- health ----
const shown = (names: readonly string[]): string => {
  const head = names.slice(0, MAX_SHOWN).join(", ");
  return names.length > MAX_SHOWN ? `${head} (+${names.length - MAX_SHOWN} more)` : head;
};
const toolPart = (name: string): string => name.slice(name.indexOf("/") + 1);

/**
 * What is wrong between the plugin connectors named in config.yaml and the plugins loaded. One problem per connector and kind.
 * `loaded` tells whether a plugin label is missing, shared by two plugins, or ok.
 */
export function pluginConnectorProblems(
  connectors: readonly Connector[],
  loaded: (label: string) => "missing" | "shared" | "ok",
): { plugin: string; reason: string }[] {
  const out: { plugin: string; reason: string }[] = [];
  const add = (reason: string): void => void out.push({ plugin: "config.yaml", reason });
  for (const c of connectors) {
    if (c.transport.type !== "plugin") continue;
    const label = c.transport.plugin;
    const write = c.tools.filter((t) => t.access === "write").map((t) => t.name);
    if (write.length) add(`connector "${c.id}": ${shown(write)} listed as write; a plugin connector is read-only`);
    const state = loaded(label);
    if (state === "missing") {
      add(`connector "${c.id}": no loaded plugin is named "${label}"; steps cannot use it`);
      continue;
    }
    if (state === "shared") {
      add(`connector "${c.id}": the plugin name "${label}" is shared by two plugins; steps cannot use it`);
      continue;
    }
    const held = [...registry.values()].find((r) => r.plugin === label);
    if (!held) {
      add(`connector "${c.id}": plugin "${label}" supplies no connector`);
      continue;
    }
    if (held.connector.name !== c.id) {
      add(`connector "${c.id}": plugin "${label}" supplies the connector "${held.connector.name}", not "${c.id}"`);
      continue;
    }
    const offered = new Set(held.connector.tools.map((t) => t.name));
    const missing = c.tools.map((t) => toolPart(t.name)).filter((t) => !offered.has(t));
    if (missing.length) add(`connector "${c.id}": plugin "${label}" does not offer ${shown(missing)}`);
  }
  return out;
}
