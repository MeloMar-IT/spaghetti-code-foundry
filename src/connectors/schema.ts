import { z } from "zod";
import { FLOW_PLUGIN_NAME } from "../plugins/rules.js";
import { isTarget } from "../tool-profile/schema.js";
import { CONNECTOR_ID_RE, HostEntry } from "../workspaces/list.js";

export { CONNECTOR_ID_RE };

/** Approved MCP connectors (#1738): the shape of the `connectors` list in config.yaml. Pure: no file system, no clock. */
export const CONNECTOR_ACCESS = ["read", "write"] as const;
export type ConnectorAccess = (typeof CONNECTOR_ACCESS)[number];

export const MAX_CONNECTORS = 50;
export const MAX_CONNECTOR_TOOLS = 200;
export const MAX_CONNECTOR_HOSTS = 50;
export const MAX_CONNECTOR_ARGS = 50;

const CONTROL = /[\u0000-\u001f\u007f]/;
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/;
const noControl = (v: string): boolean => !CONTROL.test(v);

/** An address of an http connector: https, or plain http for this computer only; no user, password, `?` or `#`. */
export function isConnectorUrl(s: string): boolean {
  if (typeof s !== "string" || s.length > 2048 || /[\s\p{Cc}]/u.test(s) || s.includes("?") || s.includes("#")) return false;
  if (!URL.canParse(s)) return false;
  const u = new URL(s);
  if (u.username !== "" || u.password !== "" || u.hostname === "") return false;
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && LOOPBACK.test(u.hostname);
}

const TOOL_NAME_MESSAGE = 'must be an MCP tool as "<connector id>/<tool>"';

export const ConnectorToolSchema = z
  .object({
    name: z
      .string()
      .refine((n) => isTarget("mcp", n) && !n.includes("*") && n.split("/").length === 2, TOOL_NAME_MESSAGE),
    access: z.enum(CONNECTOR_ACCESS, { error: "must be read or write" }),
  })
  .strict();

const text = (max: number) => z.string().trim().min(1).max(max).refine(noControl, "no control characters");

const StdioTransport = z
  .object({
    type: z.literal("stdio"),
    command: z
      .string()
      .min(1)
      .max(1024)
      .refine(noControl, "no control characters")
      .refine((c) => c === c.trim(), "no spaces at the ends"),
    args: z.array(z.string().max(4096).refine(noControl, "no control characters")).max(MAX_CONNECTOR_ARGS).default([]),
  })
  .strict();

const HttpTransport = z
  .object({
    type: z.literal("http"),
    url: z.string().refine(isConnectorUrl, "must be an https address (plain http only for this computer) without user, password, ? or #"),
  })
  .strict();

/** A plugin label as `scf plugins` shows it: a package name or a file name, never a path (no `\`, a `/` only in `@scope/name`). */
function isPluginLabel(s: string): boolean {
  if (!FLOW_PLUGIN_NAME.test(s) || s.includes("\\")) return false;
  return !s.includes("/") || /^@[^/]+\/[^/]+$/.test(s);
}

const PluginTransport = z
  .object({
    type: z.literal("plugin"),
    plugin: z.string().refine(isPluginLabel, "must be a plugin name as scf plugins shows it (the package name or the file name), not a path"),
  })
  .strict();

export const ConnectorTransportSchema = z.discriminatedUnion("type", [StdioTransport, HttpTransport, PluginTransport], {
  error: "must be a transport of type stdio, http or plugin",
});

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** A plugin connector may leave out `hosts`: it parses as `[]`. Any other value is passed on unchanged. The input is never changed. */
function pluginHostsDefault(v: unknown): unknown {
  if (!isObj(v) || v.hosts !== undefined) return v;
  const transport = v.transport;
  if (isObj(transport) && transport.type === "plugin") return { ...v, hosts: [] };
  return v;
}

const ConnectorObject = z
  .object({
    id: z.string().regex(CONNECTOR_ID_RE, "must be a slug: lower case letters, digits, . _ - (at most 100)"),
    title: text(100),
    transport: ConnectorTransportSchema,
    hosts: z
      .array(HostEntry)
      .max(MAX_CONNECTOR_HOSTS)
      .refine((l) => new Set(l).size === l.length, "names the same host twice"),
    tools: z.array(ConnectorToolSchema).min(1, "needs at least one tool").max(MAX_CONNECTOR_TOOLS),
    credential: text(100).optional(),
  })
  .strict()
  .superRefine((c, ctx) => {
    if (c.transport.type === "plugin") {
      if (c.credential !== undefined) ctx.addIssue({ code: "custom", message: "a plugin connector has no credential", path: ["credential"] });
      if (c.hosts.length) ctx.addIssue({ code: "custom", message: "a plugin connector has no hosts: leave the list out or empty", path: ["hosts"] });
    }
    const seen = new Set<string>();
    c.tools.forEach((t, j) => {
      if (t.name.split("/")[0] !== c.id) {
        ctx.addIssue({ code: "custom", message: `must start with "${c.id}/", the id of this connector`, path: ["tools", j, "name"] });
      }
      if (seen.has(t.name)) ctx.addIssue({ code: "custom", message: "names the same tool twice", path: ["tools", j, "name"] });
      seen.add(t.name);
    });
  });

export const ConnectorSchema = z.preprocess(pluginHostsDefault, ConnectorObject);

export const ConnectorListSchema = z
  .array(ConnectorSchema)
  .max(MAX_CONNECTORS)
  .superRefine((list, ctx) => {
    const seen = new Set<string>();
    list.forEach((c, i) => {
      if (seen.has(c.id)) ctx.addIssue({ code: "custom", message: `the id "${c.id}" is used by another connector`, path: [i, "id"] });
      seen.add(c.id);
    });
  });

export type Connector = z.infer<typeof ConnectorObject>;

/** ` (connector "<id>")` for an issue under `connectors.<n>`, else ` (connector <n+1>)`; "" for any other path. Raw text that is not a slug is never echoed. */
export function connectorLabel(doc: unknown, path: readonly PropertyKey[]): string {
  const n = path[1];
  if (path[0] !== "connectors" || typeof n !== "number") return "";
  const list = isObj(doc) ? doc.connectors : undefined;
  const entry: unknown = Array.isArray(list) ? list[n] : undefined;
  const id = isObj(entry) ? entry.id : undefined;
  if (typeof id === "string" && CONNECTOR_ID_RE.test(id)) return ` (connector "${id}")`;
  return ` (connector ${n + 1})`;
}
