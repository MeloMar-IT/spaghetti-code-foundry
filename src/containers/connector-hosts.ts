import { isIP } from "node:net";
import type { Connector } from "../connectors/schema.js";
import type { loadFlow } from "../flow/load.js";
import type { Flow } from "../flow/schema.js";
import { resolveStepConnectors } from "../tool-profile/resolve.js";
import type { ToolProfile } from "../tool-profile/schema.js";
import { SUB_FLOW_DEPTH } from "./credentials.js";
import { MAX_EGRESS_HOSTS, isEgressHost } from "./requests.js";

/**
 * The hosts of the connectors a run container's steps are granted (#1743). Pure, apart from `flowConnectors`, which only reads
 * the flows it is given. Reasons hold connector ids, host names and ports: never a credential name, a URL path or a secret.
 */

export interface ConnectorHostGap {
  id: string;
  why: string;
}

export interface ConnectorListing {
  /** The ids of the connectors whose hosts are on the list. */
  listed: string[];
  gaps: ConnectorHostGap[];
}

export type HostConnector = Pick<Connector, "id" | "hosts" | "transport">;

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/**
 * Why a name or a literal address can never be reached from a run container, or undefined. The same ranges the proxy refuses
 * (tools/containers/egress-proxy.mjs), checked here on literals only: no DNS lookup. An IPv6 literal cannot be written as a host
 * entry, so it is refused. A name that resolves to a private address is still the proxy's refusal at connect time.
 */
export function refusedAddress(name: string): string | undefined {
  if (name === "localhost") return "its address is this computer";
  if (isIP(name) === 6) return "an IPv6 address cannot be listed";
  const m = IPV4.exec(name);
  if (!m) return undefined;
  const [a, b] = [Number.parseInt(m[1] ?? "", 10), Number.parseInt(m[2] ?? "", 10)];
  if (a === 127) return "its address is this computer";
  const isPrivate = a === 0 || a === 10 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  return isPrivate ? "its address is private" : undefined;
}

/** The host and the port an entry covers: no port means 443. */
function splitEntry(entry: string): { name: string; port: number } {
  const colon = entry.indexOf(":");
  if (colon < 0) return { name: entry, port: 443 };
  return { name: entry.slice(0, colon), port: Number.parseInt(entry.slice(colon + 1), 10) };
}

function covers(entry: string, host: string, port: number): boolean {
  const e = splitEntry(entry);
  if (e.port !== port) return false;
  if (e.name.startsWith("*.")) return host.endsWith(e.name.slice(1)) && host.length > e.name.length - 1;
  return e.name === host;
}

/** The host and port of an http connector's address, or undefined when it cannot be read. */
function addressOf(url: string): { host: string; port: number } | undefined {
  if (!URL.canParse(url)) return undefined;
  const u = new URL(url);
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const port = u.port === "" ? (u.protocol === "http:" ? 80 : 443) : Number.parseInt(u.port, 10);
  return { host, port };
}

/**
 * The run's host list with the hosts of the given connectors added after `base`. Three passes, so the result does not depend on
 * the order of the connectors (unless the list is full): 1. each connector's entries are checked (a wildcard or an invalid
 * entry gives the connector a gap, its other hosts are still added); 2. the accepted entries are added; 3. an http connector's
 * address must be covered by an entry of the complete list, and must not be this computer. Every connector without a gap is
 * listed. The first gap of a connector is the one reported.
 */
export function withConnectorHosts(base: readonly string[], connectors: readonly HostConnector[], max: number = MAX_EGRESS_HOSTS): { hosts: string[]; added: string[] } & ConnectorListing {
  const hosts = [...base];
  const have = new Set(hosts);
  const added: string[] = [];
  const gap = new Map<string, string>();
  const seenIds = new Set<string>();
  const unique: HostConnector[] = [];
  for (const c of connectors) {
    if (seenIds.has(c.id)) continue;
    seenIds.add(c.id);
    unique.push(c);
  }
  const accepted = new Map<string, string[]>();
  for (const c of unique) {
    const list: string[] = [];
    for (const raw of c.hosts) {
      const h = raw.toLowerCase();
      const literal = refusedAddress(isIP(h) ? h : splitEntry(h).name);
      if (h.startsWith("*.")) {
        if (!gap.has(c.id)) gap.set(c.id, `the host ${h} is a wildcard, which a run container does not allow`);
      } else if (literal) {
        if (!gap.has(c.id)) gap.set(c.id, `the host ${h} cannot be listed: ${literal}`);
      } else if (!isEgressHost(h)) {
        if (!gap.has(c.id)) gap.set(c.id, "a host entry is not valid");
      } else list.push(h);
    }
    accepted.set(c.id, list);
  }
  for (const c of unique) {
    for (const h of accepted.get(c.id) ?? []) {
      if (have.has(h)) continue;
      if (hosts.length >= max) {
        if (!gap.has(c.id)) gap.set(c.id, "the run's list of hosts is full");
        continue;
      }
      have.add(h);
      hosts.push(h);
      added.push(h);
    }
  }
  for (const c of unique) {
    if (gap.has(c.id) || c.transport.type !== "http") continue;
    const a = addressOf(c.transport.url);
    const why = a && refusedAddress(a.host);
    if (!a) gap.set(c.id, "its address could not be read");
    else if (why) gap.set(c.id, why);
    else if (!hosts.some((e) => covers(e, a.host, a.port))) gap.set(c.id, `its address ${a.host}:${a.port} is not covered by its hosts`);
  }
  return {
    hosts,
    added,
    listed: unique.filter((c) => !gap.has(c.id)).map((c) => c.id),
    gaps: unique.flatMap((c) => {
      const why = gap.get(c.id);
      return why === undefined ? [] : [{ id: c.id, why }];
    }),
  };
}

export interface FlowConnectorInputs {
  approved: readonly Connector[];
  /** The connectors the workspace allows. */
  allowed: readonly string[];
  /** The connectors the watcher allows (already checked). */
  watcherAllowed: readonly string[];
  /** The run's declared tool profile; `null` when it cannot be read (no step is then granted anything); undefined: generated profiles. */
  profile: ToolProfile | null | undefined;
  repo: string;
  load: typeof loadFlow;
}

/**
 * The approved connectors that a `claude` step of the flow, or of a sub-flow, is granted, by the rule a step uses at its own start
 * (`resolveStepConnectors`), in the order they are first named. Never throws: a sub-flow that does not load adds nothing.
 */
export function flowConnectors(flow: Flow, o: FlowConnectorInputs, seen: ReadonlySet<string> = new Set(), depth = 0): Connector[] {
  const out: Connector[] = [];
  const add = (c: Connector): void => {
    if (!out.some((x) => x.id === c.id)) out.push(c);
  };
  for (const step of flow.steps) {
    try {
      if (step.type === "claude") {
        if (!Array.isArray(step.connectors) || step.connectors.length === 0 || o.profile === null) continue;
        const r = resolveStepConnectors({
          step: step.connectors,
          approved: o.approved,
          allowed: { workspace: o.allowed, repository: o.watcherAllowed },
          ...(o.profile ? { profile: o.profile } : {}),
        });
        if (!r.ok) continue;
        for (const id of r.grant.connectors) {
          const c = o.approved.find((x) => x.id === id);
          if (c) add(c);
        }
      } else if (step.type === "flow" && depth < SUB_FLOW_DEPTH) {
        const child = o.load(step.flow, o.repo);
        if (seen.has(child.path)) continue;
        for (const c of flowConnectors(child.flow, o, new Set([...seen, child.path]), depth + 1)) add(c);
      }
    } catch {
      // a sub-flow that cannot be loaded reports its own error when it runs
    }
  }
  return out;
}

/** Is the list a retained proxy was started with the same as the one worked out now? No record (an older run): nothing to compare. */
export function sameHostList(recorded: readonly string[] | undefined, now: readonly string[]): boolean {
  if (recorded === undefined) return true;
  if (recorded.length !== now.length) return false;
  const a = [...recorded].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
  const b = [...now].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
  return a.every((h, i) => h === b[i]);
}
