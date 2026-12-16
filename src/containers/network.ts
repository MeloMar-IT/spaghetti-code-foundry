import {
  type CheckedMount,
  type Listed,
  type RunNames,
  checkNetworkInspect,
  egressArgs,
  egressNetworkCreateArgs,
  egressNetworkName,
  listArgs,
  networkConnectArgs,
  networkCreateArgs,
  networkInspectArgs,
  networkListArgs,
  networkRmArgs,
  parseListed,
  proxyLogsArgs,
  startContainerArgs,
  statusArgs,
  stopArgs,
} from "./args.js";
import { runIsDriven } from "../engine/run-driver.js";
import type { DockerResult } from "./service.js";

/**
 * The network of a run container (#1468): an internal network of its own with no gateway address on the host, and a proxy container
 * on it that reaches the outside through the install's egress network. This file holds the life of both: make and check, wait until
 * the proxy listens, remove, and sweep what a crash left behind. Every argument comes from `args.ts`.
 *
 * Objects that already exist are found by their labels (`scf.install`, `scf.run`) and used by their Docker id, never by a name (#1512):
 * a name can change owner, an id cannot. Only an object that was just made by name is looked at by name.
 */

export type DockerCall = (args: string[], timeoutMs: number) => Promise<DockerResult>;

const OP_MS = 30_000;
const MAX_ERROR_CHARS = 300;
/** The proxy gets about this long to print `listening`; one look every `POLL_MS`. */
export const PROXY_READY_MS = 10_000;
export const PROXY_POLL_MS = 200;

const cut = (s: string): string => s.trim().slice(0, MAX_ERROR_CHARS);
export const notFound = (stderr: string): boolean => /No such|not found/i.test(stderr);
const failed = (r: DockerResult): boolean => r.code !== 0 || r.timedOut;
const why = (r: DockerResult): string => (r.timedOut ? "docker did not answer in time" : cut(r.stderr));
/** Docker's answer to a `create` or `run` with a name that is taken. */
export const nameTaken = (stderr: string): boolean => /already in use|Conflict/i.test(stderr);
const byId = (a: Listed, b: Listed): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** The containers and proxies of one run of this install, found by their labels; or the reason that Docker could not tell. */
export async function findRunObjects(call: DockerCall, installId: string, runId: string): Promise<{ containers: Listed[]; proxies: Listed[]; github: Listed[] } | { error: string }> {
  const r = await call(listArgs(installId, runId), OP_MS);
  if (failed(r)) return { error: why(r) };
  const all = parseListed(r.stdout).filter((l) => l.runId === runId).sort(byId);
  return { containers: all.filter((l) => l.role === "run"), proxies: all.filter((l) => l.role === "egress"), github: all.filter((l) => l.role === "github") };
}

/** The networks of one run of this install, found by their labels. */
export async function findRunNetworks(call: DockerCall, installId: string, runId: string): Promise<Listed[] | { error: string }> {
  const r = await call(networkListArgs(installId, runId), OP_MS);
  if (failed(r)) return { error: why(r) };
  return parseListed(r.stdout).filter((l) => l.runId === runId).sort(byId);
}

type Net = { kind: "absent" } | { kind: "found"; stdout: string } | { kind: "error"; why: string };

async function inspectNet(call: DockerCall, ref: string): Promise<Net> {
  const r = await call(networkInspectArgs(ref), OP_MS);
  if (!failed(r)) return { kind: "found", stdout: r.stdout };
  if (!r.timedOut && notFound(r.stderr)) return { kind: "absent" };
  return { kind: "error", why: why(r) };
}

/** `clash`: a network of the wanted name exists and is not the helper's own, so another name can be tried. */
type Ensured = { error: string; clash?: true } | { created: boolean };

/** Makes the network when it is missing, then checks what is there (also when someone else made it in between). */
async function ensureNetwork(call: DockerCall, name: string, create: string[], ok: (stdout: string) => boolean, text: string): Promise<Ensured> {
  let net = await inspectNet(call, name);
  let created = false;
  if (net.kind === "absent") {
    const c = await call(create, OP_MS);
    created = !failed(c);
    net = await inspectNet(call, name); // also after a failed create: a race may have made it
    if (net.kind === "absent") return { error: `${text} could not be made${failed(c) ? `: ${why(c)}` : ""}` };
  }
  if (net.kind === "error") return { error: `${text} could not be read: ${net.why}` };
  if (!ok(net.stdout)) return { error: `a network with the name of ${text} exists and is not the helper's own`, clash: true };
  return { created };
}

export const ensureEgressNetwork = (call: DockerCall, installId: string): Promise<Ensured> =>
  ensureNetwork(call, egressNetworkName(installId), egressNetworkCreateArgs(installId), (out) => checkNetworkInspect(out, { installId, internal: false }), "the egress network");

export const ensureRunNetwork = (call: DockerCall, installId: string, runId: string, network: string): Promise<Ensured> =>
  ensureNetwork(call, network, networkCreateArgs(installId, runId, network), (out) => checkNetworkInspect(out, { installId, runId, internal: true }), "the run network");

/** Removes the proxies that were listed (by id). True when they are gone. */
async function removeListedProxies(call: DockerCall, proxies: readonly Listed[], runId: string, log: (line: string) => void): Promise<boolean> {
  let all = true;
  for (const p of proxies) {
    const rm = await call(stopArgs(p.id), OP_MS);
    if (!failed(rm) || (!rm.timedOut && notFound(rm.stderr))) continue;
    log(`could not remove the proxy of run ${runId}`);
    all = false;
  }
  return all;
}

/** Removes every proxy of the run that carries this install's labels. True when none is left (or none was there). */
export async function removeProxies(call: DockerCall, installId: string, runId: string, log: (line: string) => void): Promise<boolean> {
  const found = await findRunObjects(call, installId, runId);
  if ("error" in found) {
    log(`could not read the proxy of run ${runId}`);
    return false;
  }
  return removeListedProxies(call, found.proxies, runId, log);
}

/** Removes a network by its id or its fresh name, when it carries this install's label (the inspect is the check). */
async function removeNetwork(call: DockerCall, installId: string, ref: string, runId: string, log: (line: string) => void): Promise<boolean> {
  const net = await inspectNet(call, ref);
  if (net.kind === "absent") return true;
  if (net.kind === "error") {
    log(`could not read the network of run ${runId}`);
    return false;
  }
  if (net.stdout.split(" ")[2] !== installId) return true; // not this install's: never touched
  const rm = await call(networkRmArgs(ref), OP_MS);
  if (!failed(rm) || (!rm.timedOut && notFound(rm.stderr))) return true;
  log(`could not remove the network of run ${runId}`);
  return false;
}

/** Removes the proxies and the networks of a run (the proxies first: a network with a member cannot go). True when all are gone. */
export async function removeRunNetwork(call: DockerCall, installId: string, runId: string, log: (line: string) => void): Promise<boolean> {
  if (!(await removeProxies(call, installId, runId, log))) return false;
  const nets = await findRunNetworks(call, installId, runId);
  if ("error" in nets) {
    log(`could not read the network of run ${runId}`);
    return false;
  }
  let all = true;
  for (const n of nets) if (!(await removeNetwork(call, installId, n.id, runId, log))) all = false;
  return all;
}

/** The cleanup of a start that did not finish: the proxies of the run, and the network of this attempt only when this attempt made it. */
export async function undoPrepared(call: DockerCall, installId: string, runId: string, network: string, networkCreated: boolean, log: (line: string) => void): Promise<void> {
  const proxy = await removeProxies(call, installId, runId, log);
  if (proxy && networkCreated) await removeNetwork(call, installId, network, runId, log);
}

export interface PrepareOptions {
  installId: string;
  runId: string;
  names: RunNames;
  image: string;
  uid: number;
  gid: number;
  tools: CheckedMount;
  hosts: readonly string[];
  log: (line: string) => void;
  signal?: AbortSignal;
  /** The wait for the proxy and the pause between looks; only tests shorten them. */
  readyMs?: number;
  pollMs?: number;
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface ReadyOptions {
  /** The name of the proxy that was just made. */
  proxy: string;
  signal?: AbortSignal;
  readyMs?: number;
  pollMs?: number;
  /** The clock and the pause; tests inject a fake clock. */
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}

/**
 * Waits until the proxy printed `listening`, for at most `readyMs` measured on the clock. Every docker call is given no more than
 * the time left, so a slow Docker cannot stretch the wait. Returns an error text, or undefined when the proxy is ready.
 */
export async function waitForProxy(call: DockerCall, o: ReadyOptions): Promise<string | undefined> {
  const name = o.proxy;
  const pause = o.pollMs ?? PROXY_POLL_MS;
  const now = o.now ?? Date.now;
  const wait = o.wait ?? sleep;
  const deadline = now() + (o.readyMs ?? PROXY_READY_MS);
  const left = (): number => deadline - now();
  while (left() > 0) {
    if (o.signal?.aborted) return "the start was cancelled";
    const logs = await call(proxyLogsArgs(name), Math.min(OP_MS, left()));
    if (!failed(logs) && /^listening \d+$/m.test(logs.stdout + logs.stderr)) return undefined;
    if (left() <= 0) break;
    const st = await call(statusArgs(name), Math.min(OP_MS, left()));
    if (!failed(st) && st.stdout.trim() !== "running") return `the proxy stopped (${cut(st.stdout) || "unknown state"})`;
    if (left() <= 0) break;
    await wait(Math.min(pause, left()));
  }
  return "the proxy did not report that it listens in time";
}

/**
 * Makes the run's network and its proxy, and waits until the proxy listens: the egress network (made or checked), the run network
 * (made or checked), the proxy (`create`, connected to the egress network, `start`). On any failure it removes what this attempt
 * made. A network that already has the run's name and is not the helper's own is refused and never removed (`clash`: another name can
 * be tried); proxies are found by their labels, so one of another install is never removed.
 */
export async function prepareRunNetwork(call: DockerCall, o: PrepareOptions): Promise<{ network: string; networkCreated: boolean } | { error: string; clash?: true }> {
  const { installId, runId, log, names } = o;
  const proxyArgs = egressArgs({ installId, runId, names, image: o.image, uid: o.uid, gid: o.gid, tools: o.tools, hosts: o.hosts }); // refuses before anything is made
  const refuse = (text: string, clash = false): { error: string; clash?: true } => ({ error: `the run network could not be made: ${cut(text)}`, ...(clash ? { clash: true as const } : {}) });
  const proxy = names.proxy;
  // proxies of an earlier attempt: removed by their labels (this install's, this run's)
  const stale = await findRunObjects(call, installId, runId);
  if ("error" in stale) return refuse("the proxy of an earlier start could not be read");
  if (!(await removeListedProxies(call, stale.proxies, runId, log))) return refuse("the proxy of an earlier start could not be removed");
  const egress = await ensureEgressNetwork(call, installId);
  if ("error" in egress) return refuse(egress.error);
  const net = await ensureRunNetwork(call, installId, runId, names.network);
  if ("error" in net) return refuse(net.error, net.clash === true); // nothing of this attempt exists yet; a network that failed the check stays
  let problem: string | undefined;
  let proxyMade = false;
  let clash = false;
  try {
    const create = await call(proxyArgs, OP_MS);
    if (failed(create)) {
      // the outcome of a timed-out create is not known: the proxies of the run go (by label)
      problem = why(create);
      proxyMade = create.timedOut;
      clash = !create.timedOut && nameTaken(create.stderr);
    } else {
      proxyMade = true;
      const connect = await call(networkConnectArgs(egressNetworkName(installId), proxy), OP_MS);
      if (failed(connect)) problem = why(connect);
      else {
        const start = await call(startContainerArgs(proxy), OP_MS);
        if (failed(start)) problem = why(start);
        else problem = await waitForProxy(call, { proxy, ...(o.signal ? { signal: o.signal } : {}), ...(o.readyMs !== undefined ? { readyMs: o.readyMs } : {}), ...(o.pollMs !== undefined ? { pollMs: o.pollMs } : {}), ...(o.now ? { now: o.now } : {}), ...(o.wait ? { wait: o.wait } : {}) });
      }
    }
  } catch (e) {
    problem = e instanceof Error ? e.message : "the proxy could not be started";
  }
  if (problem !== undefined) {
    if (proxyMade) await removeProxies(call, installId, runId, log);
    if (net.created) await removeNetwork(call, installId, names.network, runId, log);
    return refuse(problem, clash);
  }
  return { network: names.network, networkCreated: net.created };
}

export type RunState = "gone" | "present" | "unknown";

/**
 * Removes the proxies and the run networks of runs that have no run container and are not driven. Each decision is made on the
 * run's queue, right before the removal: the container is looked at again (`recheck`) and so is the driver lock. A container that is
 * there, or cannot be read, keeps everything. The egress network is never removed.
 */
export async function sweepRunNetworks(
  call: DockerCall,
  o: { installId: string; runsDir: string; log: (line: string) => void },
  proxyRuns: readonly string[],
  onQueue: (runId: string, fn: () => Promise<void>) => Promise<unknown>,
  recheck: (runId: string) => Promise<RunState>,
): Promise<void> {
  const ids = new Set(proxyRuns);
  const list = await call(networkListArgs(o.installId), OP_MS);
  if (failed(list)) o.log(`could not list the run networks: ${why(list)}`);
  else for (const n of parseListed(list.stdout)) ids.add(n.runId);
  for (const runId of ids) {
    await onQueue(runId, async () => {
      try {
        if ((await recheck(runId)) !== "gone") return;
        if (runIsDriven(o.runsDir, runId)) return;
        if (await removeRunNetwork(call, o.installId, runId, o.log)) o.log(`removed the proxy and network of run ${runId}: no container is left`);
      } catch {
        o.log(`could not clean the network of run ${runId}`);
      }
    });
  }
}
