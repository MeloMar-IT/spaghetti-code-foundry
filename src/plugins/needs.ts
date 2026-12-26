import { isIP } from "node:net";
import { refusedAddress } from "../containers/connector-hosts.js";
import { isEgressHost } from "../containers/requests.js";
import { checkSecretName } from "./secrets.js";

/**
 * What a plugin declares it needs (`export const needs = { settings, secrets, hosts }`). It limits what the Foundry hands out
 * (options, secrets, run-container hosts); it is not a sandbox: plugin code runs in the server with full rights. Problems are
 * fixed words and never hold an option value.
 */
export const MAX_NEED_SETTINGS = 50;
export const MAX_NEED_SECRETS = 10;
export const MAX_NEED_HOSTS = 10;

export interface PluginNeeds {
  /** The option keys the plugin gets; undefined when it declared no `settings` (it then gets all options). */
  settings?: string[];
  /** The names of the stored tokens `api.secret` gives. */
  secrets: string[];
  /** Hosts (`host` or `host:port`) a run container's proxy lets through when a flow names the plugin. */
  hosts: string[];
}

const KEY = /^[A-Za-z_][A-Za-z0-9_-]{0,39}$/;
const KNOWN = ["settings", "secrets", "hosts"];

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The key of an `{ option: key }` entry, or a problem. */
function optionKey(entry: unknown, where: string, settings: readonly string[] | undefined): { key: string } | { problem: string } {
  if (!isRecord(entry)) return { problem: `${where}: an entry must be a text or { option: "<key>" }` };
  const keys = Object.keys(entry);
  if (keys.length !== 1 || keys[0] !== "option") return { problem: `${where}: an object entry must have the one key "option"` };
  const key = entry.option;
  if (typeof key !== "string" || !KEY.test(key)) return { problem: `${where}: option must name an option key` };
  if (settings && !settings.includes(key)) return { problem: `${where}: option ${key} is not listed in needs.settings` };
  return { key };
}

/** A host entry as the run container's list holds it, or a problem (without the value). */
function hostEntry(raw: string, where: string): { host: string } | { problem: string } {
  const h = raw.toLowerCase();
  if (h.startsWith("*.")) return { problem: `${where}: a wildcard host is not allowed` };
  const name = isIP(h) ? h : h.split(":")[0] ?? "";
  if (refusedAddress(name)) return { problem: `${where}: a host that is this computer, private or an IPv6 address is not allowed` };
  if (!isEgressHost(h)) return { problem: `${where}: not a valid host or host:port` };
  return { host: h };
}

// mirrors LOOPBACK in connectors/schema.ts (not imported: that module pulls in the flow schema)
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/;

/** The host (and port) of an https address, `{ skip }` for a plain-http address of this computer, or a problem. */
function hostOfAddress(value: unknown, key: string): { host: string } | { problem: string } | { skip: true } {
  const bad = { problem: `needs.hosts: option ${key} is not an https address` };
  if (typeof value !== "string" || !URL.canParse(value)) return bad;
  const u = new URL(value);
  if (u.protocol === "http:" && LOOPBACK.test(u.hostname)) return { skip: true };
  if (u.protocol !== "https:" || u.hostname === "") return bad;
  const port = u.port === "" || u.port === "443" ? "" : `:${u.port}`;
  return hostEntry(`${u.hostname}${port}`, `needs.hosts: option ${key}`);
}

/**
 * Checks the `needs` export and resolves its `{ option }` entries against the plugin's options. `undefined` means the plugin
 * declared nothing. Never throws.
 */
export function readPluginNeeds(raw: unknown, options: Readonly<Record<string, unknown>>): { needs: PluginNeeds | undefined } | { problem: string } {
  if (raw === undefined) return { needs: undefined };
  if (!isRecord(raw)) return { problem: "needs must be an object" };
  for (const k of Object.keys(raw)) if (!KNOWN.includes(k)) return { problem: "needs has a key other than settings, secrets and hosts" };
  for (const k of KNOWN) if (raw[k] !== undefined && !Array.isArray(raw[k])) return { problem: `needs.${k} must be a list` };

  let settings: string[] | undefined;
  if (raw.settings !== undefined) {
    const list = raw.settings as unknown[];
    if (list.length > MAX_NEED_SETTINGS) return { problem: `needs.settings: at most ${MAX_NEED_SETTINGS} entries` };
    settings = [];
    for (const [i, s] of list.entries()) {
      if (typeof s !== "string" || !KEY.test(s)) return { problem: `needs.settings: entry ${i + 1} is not an option key` };
      if (!settings.includes(s)) settings.push(s);
    }
  }

  const secrets: string[] = [];
  const secretList = (raw.secrets ?? []) as unknown[];
  if (secretList.length > MAX_NEED_SECRETS) return { problem: `needs.secrets: at most ${MAX_NEED_SECRETS} entries` };
  for (const [i, s] of secretList.entries()) {
    let name: string | undefined;
    if (typeof s === "string") {
      try {
        name = checkSecretName(s);
      } catch {
        return { problem: `needs.secrets: entry ${i + 1} is not a valid secret name` };
      }
    } else {
      const k = optionKey(s, `needs.secrets: entry ${i + 1}`, settings);
      if ("problem" in k) return k;
      const v = options[k.key];
      if (v === undefined) continue;
      try {
        name = checkSecretName(v);
      } catch {
        return { problem: `needs.secrets: ${k.key} must be the name of a stored token` };
      }
    }
    if (!secrets.includes(name)) secrets.push(name);
  }

  const hosts: string[] = [];
  const hostList = (raw.hosts ?? []) as unknown[];
  if (hostList.length > MAX_NEED_HOSTS) return { problem: `needs.hosts: at most ${MAX_NEED_HOSTS} entries` };
  for (const [i, e] of hostList.entries()) {
    let r: { host: string } | { problem: string } | { skip: true } | undefined;
    if (typeof e === "string") r = hostEntry(e, `needs.hosts: entry ${i + 1}`);
    else {
      const k = optionKey(e, `needs.hosts: entry ${i + 1}`, settings);
      if ("problem" in k) return k;
      if (options[k.key] === undefined) continue;
      r = hostOfAddress(options[k.key], k.key);
    }
    if ("skip" in r) continue;
    if ("problem" in r) return r;
    if (!hosts.includes(r.host)) hosts.push(r.host);
  }
  return { needs: { ...(settings ? { settings } : {}), secrets, hosts } };
}

// ---- the hosts of the loaded plugins, by label (read by runEgressHosts) ----

interface Supplied {
  owner: string;
  plugin: string;
  hosts: readonly string[];
}
let supplied: Supplied[] = [];

/** Records the declared hosts of a loaded plugin (also an empty list: the label is then known). */
export function supplyPluginHosts(owner: string, plugin: string, hosts: readonly string[]): void {
  supplied.push({ owner, plugin, hosts: [...hosts] });
}

export function disposePluginHosts(owner: string): void {
  supplied = supplied.filter((s) => s.owner !== owner);
}

export type PluginHostLookup = { kind: "missing" } | { kind: "shared" } | { kind: "ok"; hosts: readonly string[] };

/** The hosts of the loaded plugin of this label. Two loaded plugins with one label make it `shared`. */
export function pluginHostLookup(plugin: string): PluginHostLookup {
  const found = supplied.filter((s) => s.plugin === plugin);
  const [first] = found;
  if (!first) return { kind: "missing" };
  if (found.length > 1) return { kind: "shared" };
  return { kind: "ok", hosts: first.hosts };
}

/** For tests. */
export function resetPluginHosts(): void {
  supplied = [];
}
