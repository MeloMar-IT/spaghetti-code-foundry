import {
  type CheckedMount,
  checkNetworkInspect,
  egressArgs,
  egressName,
  egressNetworkCreateArgs,
  egressNetworkName,
  networkConnectArgs,
  networkCreateArgs,
  networkInspectArgs,
  networkListArgs,
  networkRmArgs,
  proxyLabelsArgs,
  proxyLogsArgs,
  runNetworkName,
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

type Net = { kind: "absent" } | { kind: "found"; stdout: string } | { kind: "error"; why: string };

async function inspectNet(call: DockerCall, name: string): Promise<Net> {
  const r = await call(networkInspectArgs(name), OP_MS);
  if (!failed(r)) return { kind: "found", stdout: r.stdout };
  if (!r.timedOut && notFound(r.stderr)) return { kind: "absent" };
  return { kind: "error", why: why(r) };
}

type Ensured = { error: string } | { created: boolean };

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
  if (!ok(net.stdout)) return { error: `a network with the name of ${text} exists and is not the helper's own` };
  return { created };
}

export const ensureEgressNetwork = (call: DockerCall, installId: string): Promise<Ensured> =>
  ensureNetwork(call, egressNetworkName(installId), egressNetworkCreateArgs(installId), (out) => checkNetworkInspect(out, { installId, internal: false }), "the egress network");

export const ensureRunNetwork = (call: DockerCall, installId: string, runId: string): Promise<Ensured> =>
  ensureNetwork(call, runNetworkName(installId, runId), networkCreateArgs(installId, runId), (out) => checkNetworkInspect(out, { installId, runId, internal: true }), "the run network");

/** The state of a proxy container: absent, ours (this install and this run) or someone else's. */
async function proxyState(call: DockerCall, installId: string, runId: string): Promise<"absent" | "ours" | "foreign" | "unknown"> {
  const r = await call(proxyLabelsArgs(egressName(installId, runId)), OP_MS);
  if (failed(r)) return !r.timedOut && notFound(r.stderr) ? "absent" : "unknown";
  const [install, run] = r.stdout.trim().split(" ");
  return install === installId && run === runId ? "ours" : "foreign";
}

/** Removes the run's proxy when it carries this install's labels. True when it is gone (or was never there or never ours). */
async function removeProxy(call: DockerCall, installId: string, runId: string, log: (line: string) => void): Promise<boolean> {
  const state = await proxyState(call, installId, runId);
  if (state === "absent" || state === "foreign") return true;
  if (state === "unknown") {
    log(`could not read the proxy of run ${runId}`);
    return false;
  }
  const rm = await call(stopArgs(egressName(installId, runId)), OP_MS);
  if (!failed(rm) || (!rm.timedOut && notFound(rm.stderr))) return true;
  log(`could not remove the proxy of run ${runId}`);
  return false;
}

/** Removes the run's network when it carries this install's label. */
async function removeNetwork(call: DockerCall, installId: string, runId: string, log: (line: string) => void): Promise<boolean> {
  const name = runNetworkName(installId, runId);
  const net = await inspectNet(call, name);
  if (net.kind === "absent") return true;
  if (net.kind === "error") {
    log(`could not read the network of run ${runId}`);
    return false;
  }
  if (net.stdout.split(" ")[2] !== installId) return true; // not this install's: never touched
  const rm = await call(networkRmArgs(name), OP_MS);
  if (!failed(rm) || (!rm.timedOut && notFound(rm.stderr))) return true;
  log(`could not remove the network of run ${runId}`);
  return false;
}

/** Removes the proxy and the network of a run (the proxy first: a network with a member cannot go). True when both are gone. */
export async function removeRunNetwork(call: DockerCall, installId: string, runId: string, log: (line: string) => void): Promise<boolean> {
  const proxy = await removeProxy(call, installId, runId, log);
  if (!proxy) return false;
  return removeNetwork(call, installId, runId, log);
}

/** The cleanup of a start that did not finish: the proxy this attempt made, and the network only when this attempt made it. */
export async function undoPrepared(call: DockerCall, installId: string, runId: string, networkCreated: boolean, log: (line: string) => void): Promise<void> {
  const proxy = await removeProxy(call, installId, runId, log);
  if (proxy && networkCreated) await removeNetwork(call, installId, runId, log);
}

export interface PrepareOptions {
  installId: string;
  runId: string;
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
  installId: string;
  runId: string;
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
  const name = egressName(o.installId, o.runId);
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
 * made. A network that already has the run's name and is not the helper's own is refused and never removed; a proxy with labels
 * that are not this install's is never removed.
 */
export async function prepareRunNetwork(call: DockerCall, o: PrepareOptions): Promise<{ network: string; networkCreated: boolean } | { error: string }> {
  const { installId, runId, log } = o;
  const proxyArgs = egressArgs({ installId, runId, image: o.image, uid: o.uid, gid: o.gid, tools: o.tools, hosts: o.hosts }); // refuses before anything is made
  const refuse = (text: string): { error: string } => ({ error: `the run network could not be made: ${cut(text)}` });
  const proxy = egressName(installId, runId);
  // a proxy of an earlier attempt: removed when it is this install's and this run's, otherwise it stays (and its name blocks the create)
  const stale = await proxyState(call, installId, runId);
  if (stale === "ours" && !(await removeProxy(call, installId, runId, log))) return refuse("the proxy of an earlier start could not be removed");
  if (stale === "unknown") return refuse("the proxy of an earlier start could not be read");
  const egress = await ensureEgressNetwork(call, installId);
  if ("error" in egress) return refuse(egress.error);
  const net = await ensureRunNetwork(call, installId, runId);
  if ("error" in net) return refuse(net.error); // nothing of this attempt exists yet; a network that failed the check stays
  const network = runNetworkName(installId, runId);
  let problem: string | undefined;
  let proxyMade = false;
  try {
    const create = await call(proxyArgs, OP_MS);
    if (failed(create)) {
      // the outcome of a timed-out create is not known: the proxy goes when it is ours
      problem = why(create);
      proxyMade = create.timedOut;
    } else {
      proxyMade = true;
      const connect = await call(networkConnectArgs(egressNetworkName(installId), proxy), OP_MS);
      if (failed(connect)) problem = why(connect);
      else {
        const start = await call(startContainerArgs(proxy), OP_MS);
        if (failed(start)) problem = why(start);
        else problem = await waitForProxy(call, o);
      }
    }
  } catch (e) {
    problem = e instanceof Error ? e.message : "the proxy could not be started";
  }
  if (problem !== undefined) {
    if (proxyMade) await removeProxy(call, installId, runId, log);
    if (net.created) await removeNetwork(call, installId, runId, log);
    return refuse(problem);
  }
  return { network, networkCreated: net.created };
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
  else {
    const prefix = `scf-${o.installId.slice(0, 12)}-`;
    for (const line of list.stdout.split("\n")) {
      const name = line.trim();
      if (name.startsWith(prefix) && name.length > prefix.length) ids.add(name.slice(prefix.length));
    }
  }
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
