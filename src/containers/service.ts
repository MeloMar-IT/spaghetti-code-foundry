import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { existsSync, lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { ContainersConfig } from "../config.js";
import { sameHostList } from "./connector-hosts.js";
import { readProxyHosts, writeProxyHosts } from "./proxy-hosts.js";
import { runDirCandidates, runIsDriven } from "../engine/run-driver.js";
import { runAwaitsResume } from "../engine/running.js";
import { pidAlive, runDirOf } from "../engine/state.js";
import { factoryHome } from "../home.js";
import { inContainer } from "../platform/setup.js";
import { ContainerRefusal, type Listed, OBJECT_ID_RE, cpusUpdateArgs, containerImageArgs, imageInspectArgs, imageDepsLabelArgs, imagePullArgs, checkCacheMounts, checkRunMounts, checkToolsArgs, credentialsArgs, detailArgs, listArgs, logsArgs, parseListed, startArgs, statusArgs, stepCancelArgs, stepExecArgs, stopArgs, pauseArgs, unpauseArgs, GITHUB_BOX } from "./args.js";
import { type KeptDockerExec, keeperFileOf } from "./kept-exec.js";
import { acquireLock, clearStaleSocket, prepareFolder, removeOwnSocket, shelterForeignSocket, socketInode } from "./lock.js";
import { NAME_ATTEMPTS, runNameParts, runNames } from "./names.js";
import { type DockerCall, type RunState as NetworkRunState, findRunObjects, nameTaken, notFound, prepareRunNetwork, removeRunNetwork, sweepRunNetworks, undoPrepared } from "./network.js";
import type { RegistryLookup } from "./npm-registry.js";
import { sweepRunImages } from "./image-sweep.js";
import { dependencyFolders, type DependencyFolder } from "./deps-volume.js";
import { TOOLS_UNCHECKED, containerImageRefusal, imageMissingText, releaseVersion, runImageOf, storedRunImage, toolMissingText, versionMismatchText } from "./run-image.js";
import { baseVerdict, imageAllowed, imageLabelsArgs, notAllowedText, notOnBaseText, pinNeedsAllow } from "./repo-run-image.js";
import { PackageCache } from "./package-cache.js";
import { type ContainerResponse, type RunCredential, type RunImage, type RunTool, IMAGE_ID_RE, type StepState, ContainerRequestSchema, STEP_LOST_ERROR, MAX_REQUEST_BYTES, containersSocket, SELF_UPDATE_STAGE, stepStatesDir } from "./requests.js";

/**
 * The container service (#1450): the only part of the Foundry that talks to Docker. It listens on a Unix socket (mode 0600
 * in a folder with mode 0700) and takes four requests that name a run id only (a `start` may add credentials and the hosts the
 * run's proxy lets through). It builds every `docker` argument itself. The engine calls it for a run when `containers.runs` is on.
 */

export type DockerResult = { code: number; stdout: string; stderr: string; timedOut: boolean };
/** `input` is written to the standard input of the command (the run credentials; never an argument). */
export type DockerExec = (args: string[], timeoutMs: number, signal?: AbortSignal, input?: string) => Promise<DockerResult>;

export type ServiceEvent = { kind: "refused" | "started" | "stopped" | "expired" | "expiry-skipped" | "expiry-failed" | "orphan-removed" | "cache-merged" | "step-started" | "step-finished"; runId?: string };

export interface ServiceOptions {
  socketPath: string;
  dataDir: string;
  runsDir: string;
  installId: string;
  config: () => ContainersConfig;
  docker: DockerExec;
  /** Runs the `docker exec` of a step in a keeper process that outlives this service (#1467). Without it the exec is a child of this service. */
  keptExec?: KeptDockerExec;
  log: (line: string) => void;
  /** The Foundry's tools folder (it holds the step runner); default: the one next to this code. Only tests set it. */
  toolsDir?: string;
  /** The server version that names the local run image; default: the package's. Only tests set it. */
  version?: string;
  /** The engine's hooks folder; default: `hooks` in the data folder. */
  hooksDir?: string;
  /** A second listener on TCP for a server in a container: every connection must start with `AUTH <token>`. */
  tcp?: { host: string; port: number; token: string };
  uid?: number;
  gid?: number;
  /** The length of a minute of the time limit; only tests shorten it. */
  minuteMs?: number;
  /** How long a client may take to send its request line; only tests shorten it. */
  receiveMs?: number;
  /** The wait between two tries to remove an expired container. */
  retryMs?: number;
  /** The wait between two sweeps of the containers; only tests shorten it. */
  sweepMs?: number;
  now?: () => number;
  onEvent?: (e: ServiceEvent) => void;
  /** The npm registry's checksums (#1455); only tests set it. */
  registry?: RegistryLookup;
  /** The wait for the run's proxy to listen, and the pause between two looks (#1468); only tests shorten them. */
  proxyReadyMs?: number;
  proxyPollMs?: number;
}

const TOOLS_FOLDER = fileURLToPath(new URL("../../tools", import.meta.url));
const OP_TIMEOUT_MS = 30_000;
const START_TIMEOUT_MS = 15 * 60_000;
/** The pull of a repository's own run image (#1464). */
const PULL_TIMEOUT_MS = 10 * 60_000;
const RECEIVE_TIMEOUT_MS = 5000;
const TOKEN_LINE_MAX = 200;
const CLOSE_WAIT_MS = 5000;
const MAX_CONNECTIONS = 64;
const MAX_WAITING_PER_RUN = 8;
const MAX_LOG_BYTES = 256 * 1024;
const MAX_ERROR_CHARS = 500;
const EXPIRY_TRIES = 3;
export const SWEEP_MS = 5 * 60_000;
/** How many containers a sweep checks at once (each is one or more docker calls). */
export const SWEEP_PARALLEL = 4;
const MAX_TIMER_MS = 2 ** 31 - 1;

interface RunState {
  chain: Promise<unknown>;
  waiting: number;
  timer?: NodeJS.Timeout;
  armedId?: string;
}

export interface ServiceState {
  runs: Map<string, RunState>;
  /** The steps this service started (#1466), by "runId/stepId": a live one has its `docker exec` running; a finished one keeps its code in case the state file cannot be read. */
  steps: Map<string, { finished?: number }>;
  closed: boolean;
  controller: AbortController;
  inflight: Set<Promise<unknown>>;
  cache?: PackageCache;
  /** The last problem of the run image sweep that was logged (#1463): a lasting one is logged once. */
  imageSweep?: { note?: string };
}

export function newServiceState(): ServiceState {
  return { runs: new Map(), steps: new Map(), closed: false, controller: new AbortController(), inflight: new Set() };
}

const cacheOf = (o: ServiceOptions, st: ServiceState): PackageCache =>
  (st.cache ??= new PackageCache({ dataDir: o.dataDir, log: o.log, signal: st.controller.signal, onMerged: (runId) => o.onEvent?.({ kind: "cache-merged", runId }), ...(o.registry ? { registry: o.registry } : {}) }));

/** Runs `docker` with an argument array and no shell. */
export function dockerExec(bin: string, pre: string[] = [], env: NodeJS.ProcessEnv = process.env): DockerExec {
  return (args, timeoutMs, signal, input) =>
    new Promise((resolve) => {
      const child = execFile(bin, [...pre, ...args], { timeout: timeoutMs, maxBuffer: 1024 * 1024, env, windowsHide: true, ...(signal ? { signal } : {}) }, (err, stdout, stderr) => {
        if (!err) return resolve({ code: 0, stdout, stderr, timedOut: false });
        const e = err as NodeJS.ErrnoException & { killed?: boolean };
        const timedOut = e.killed === true && e.name !== "AbortError";
        resolve({ code: typeof e.code === "number" ? e.code : 1, stdout: stdout ?? "", stderr: stderr || e.message, timedOut });
      });
      if (input !== undefined) {
        child.stdin?.on("error", () => undefined); // a command that ends early: its exit code tells
        child.stdin?.end(input);
      }
    });
}

const cut = (s: string): string => s.trim().slice(0, MAX_ERROR_CHARS);
const ok = (): ContainerResponse => ({ ok: true });
const refuse = (error: string): ContainerResponse => ({ ok: false, error: cut(error) });

/** The docker calls of the network code, with the service's bookkeeping of calls in flight. */
const callOf = (o: ServiceOptions, st: ServiceState): DockerCall => (args, timeoutMs) => run(st, o, args, timeoutMs);

/** Removes the run's proxy and network; best effort (a failure is logged, the sweep tries again). */
async function dropNetwork(o: ServiceOptions, st: ServiceState, runId: string): Promise<void> {
  try {
    await removeRunNetwork(callOf(o, st), o.installId, runId, o.log);
  } catch {
    o.log(`could not remove the network of run ${runId}`);
  }
}

function dockerError(r: DockerResult): ContainerResponse {
  return refuse(r.timedOut ? "docker did not answer in time" : `docker failed: ${r.stderr}`);
}

/** The run's objects, found by the labels of this install and this run (#1512): never by a name. */
type RunObjects = { containers: Listed[]; github: Listed[]; proxy?: Listed } | { response: ContainerResponse };

async function findRun(o: ServiceOptions, st: ServiceState, runId: string): Promise<RunObjects> {
  const f = await findRunObjects(callOf(o, st), o.installId, runId);
  if ("error" in f) return { response: refuse(`docker failed: ${f.error}`) };
  const proxy = f.proxies[0];
  return { containers: f.containers, github: f.github, ...(proxy ? { proxy } : {}) };
}

/** Removes the containers that carry this install's and this run's labels, by their ids. Nothing is removed when the lookup fails (the deadline label and the sweep take over). */
async function removeLabelled(o: ServiceOptions, st: ServiceState, runId: string): Promise<void> {
  const found = await findRun(o, st, runId);
  if ("response" in found) {
    o.log(`could not look for the containers of run ${runId}`);
    return;
  }
  for (const c of [...found.github, ...found.containers]) await run(st, o, stopArgs(c.id), OP_TIMEOUT_MS);
}

type Found = { kind: "found"; id: string; status: string; deadline: number | undefined; exitCode: number | undefined; oomKilled: boolean } | { kind: "absent" } | { kind: "error"; response: ContainerResponse };

/** `docker inspect` of a name that does not exist. The capital differs between Docker versions (29 says "no such object"). */
const NO_SUCH_OBJECT = /no such object/i;

async function inspect(o: ServiceOptions, st: ServiceState, ref: string): Promise<Found> {
  const r = await run(st, o, detailArgs(ref), OP_TIMEOUT_MS);
  if (r.code !== 0 || r.timedOut) return !r.timedOut && NO_SUCH_OBJECT.test(r.stderr) ? { kind: "absent" } : { kind: "error", response: dockerError(r) };
  const [id, status, label, code, oom] = r.stdout.trim().split(" ");
  if (!id || !status) return { kind: "error", response: refuse("docker gave an answer that is not understood") };
  const deadline = Number.parseInt(label ?? "", 10);
  const exitCode = Number.parseInt(code ?? "", 10);
  return { kind: "found", id, status, deadline: Number.isSafeInteger(deadline) ? deadline : undefined, exitCode: Number.isSafeInteger(exitCode) ? exitCode : undefined, oomKilled: oom === "true" };
}

function run(st: ServiceState, o: ServiceOptions, args: string[], timeoutMs: number, input?: string): Promise<DockerResult> {
  const p = input === undefined ? o.docker(args, timeoutMs, st.controller.signal) : o.docker(args, timeoutMs, st.controller.signal, input);
  st.inflight.add(p);
  const done = (): void => void st.inflight.delete(p);
  void p.then(done, done);
  return p;
}

function runState(st: ServiceState, runId: string): RunState {
  let r = st.runs.get(runId);
  if (!r) {
    r = { chain: Promise.resolve(), waiting: 0 };
    st.runs.set(runId, r);
  }
  return r;
}

function release(st: ServiceState, runId: string): void {
  const r = st.runs.get(runId);
  if (r && r.waiting === 0 && !r.timer) st.runs.delete(runId);
}

/** Requests of one run run one after the other; more than a few waiting for one run are refused as busy. */
function enqueue(st: ServiceState, runId: string, fn: () => Promise<ContainerResponse>, force = false): Promise<ContainerResponse> {
  const r = runState(st, runId);
  if (!force && r.waiting >= MAX_WAITING_PER_RUN) return Promise.resolve(refuse("busy: too many requests wait for this run"));
  r.waiting++;
  const result = r.chain.then(async (): Promise<ContainerResponse> => {
    try {
      return st.closed ? refuse("the service is closing") : await fn();
    } catch (e) {
      return e instanceof ContainerRefusal ? refuse(e.message) : refuse("the request failed");
    } finally {
      r.waiting--;
      release(st, runId);
    }
  });
  r.chain = result;
  return result;
}

function disarm(st: ServiceState, runId: string): void {
  const r = st.runs.get(runId);
  if (!r) return;
  if (r.timer) clearTimeout(r.timer);
  r.timer = undefined;
  r.armedId = undefined;
  release(st, runId);
}

/** Arms the timer that removes the container with this id when its deadline passes. */
function arm(o: ServiceOptions, st: ServiceState, runId: string, id: string, deadline: number, attempt = 1): void {
  const r = runState(st, runId);
  if (r.timer) clearTimeout(r.timer);
  r.armedId = id;
  const now = o.now ?? Date.now;
  const delay = attempt === 1 ? Math.max(0, Math.min(deadline - now(), MAX_TIMER_MS)) : (o.retryMs ?? 30_000);
  const timer = setTimeout(() => {
    void enqueue(st, runId, () => expire(o, st, runId, id, deadline, attempt), true).catch(() => undefined);
  }, delay);
  timer.unref();
  r.timer = timer;
}

async function expire(o: ServiceOptions, st: ServiceState, runId: string, id: string, deadline: number, attempt: number): Promise<ContainerResponse> {
  if (runState(st, runId).armedId !== id) return ok(); // stopped or replaced meanwhile
  const found = await inspect(o, st, id);
  if (found.kind === "absent" || (found.kind === "found" && found.id !== id)) {
    disarm(st, runId);
    o.onEvent?.({ kind: "expiry-skipped", runId });
    return ok();
  }
  if (found.kind === "found") {
    const r = await run(st, o, stopArgs(id), OP_TIMEOUT_MS);
    if (r.code === 0 && !r.timedOut) {
      disarm(st, runId);
      forgetSteps(o, st, runId);
      cacheOf(o, st).release(runId);
      await dropNetwork(o, st, runId);
      o.log(`removed the container of run ${runId}: its time is up`);
      o.onEvent?.({ kind: "expired", runId });
      return ok();
    }
  }
  if (attempt >= EXPIRY_TRIES) {
    disarm(st, runId);
    o.log(`could not remove the container of run ${runId} after its time was up`);
    o.onEvent?.({ kind: "expiry-failed", runId });
    return refuse("expiry failed");
  }
  arm(o, st, runId, id, deadline, attempt + 1);
  return ok();
}

function refused(o: ServiceOptions, why: string): ContainerResponse {
  // never the text of the request: a later part sends credentials in it
  o.log(`refused a request: ${why}`);
  o.onEvent?.({ kind: "refused" });
  return refuse("refused: not a valid request");
}

const cleanPath = (p: readonly PropertyKey[]): string => p.map(String).join(".").replace(/[^\w.-]/g, "_").slice(0, 80);

const CREDENTIALS_FAILED = "the credentials could not be given to the run container";

/**
 * Writes the run's credentials into the container (#1452). The expiry timer is armed before this is called. When the write
 * fails or times out, the container is removed; the timer is disarmed only after Docker confirms the removal (otherwise expiry
 * removes it). The answer is a fixed text: what Docker said is not repeated.
 */
async function giveCredentials(o: ServiceOptions, st: ServiceState, runId: string, id: string, credentials: RunCredential[] | undefined, undo: Undo): Promise<ContainerResponse | undefined> {
  if (!credentials || credentials.length === 0) return undefined;
  const args = credentialsArgs(id, o.uid ?? 0, o.gid ?? 0);
  const r = await run(st, o, args, OP_TIMEOUT_MS, JSON.stringify(credentials));
  if (r.code === 0 && !r.timedOut) return undefined;
  await removeStarted(o, st, runId, id, undo);
  o.log(`could not give the credentials to the container of run ${runId}`);
  return refuse(CREDENTIALS_FAILED);
}

/**
 * What a refused start takes back besides the container: the proxy, and the network of this start when this start made it
 * (`created`). `undefined`: the container was there before this start, so the proxy and every network of the run go.
 */
type Undo = { network: string; created: boolean } | undefined;

/** Removes a container that must not run (a failed credentials write or tools check), by its id, with its proxy and its network. */
async function removeStarted(o: ServiceOptions, st: ServiceState, runId: string, id: string, undo: Undo): Promise<void> {
  const rm = await run(st, o, stopArgs(id), OP_TIMEOUT_MS);
  if (rm.code === 0 && !rm.timedOut) {
    disarm(st, runId);
    const call = callOf(o, st);
    if (undo) await undoPrepared(call, o.installId, runId, undo.network, undo.created, o.log); // the proxy goes with the container; the network when this start made it
    else await removeRunNetwork(call, o.installId, runId, o.log);
  }
}

/**
 * Checks that the run image has the tools the run needs (#1465): the step runner's `check` mode, run in the container. Exit 0 is
 * ok. Exit 1 must name only requested tools (one per line); then the start is refused with those names, which come from this
 * server's own list. Any other outcome is a fixed "could not be checked". What the container wrote is never repeated.
 * The container is removed on every refusal.
 */
async function checkRunTools(o: ServiceOptions, st: ServiceState, runId: string, id: string, required: RunTool[] | undefined, undo: Undo): Promise<ContainerResponse | undefined> {
  if (!required || required.length === 0) return undefined;
  const r = await run(st, o, checkToolsArgs(id, required, o.uid ?? 0, o.gid ?? 0), OP_TIMEOUT_MS);
  if (r.code === 0 && !r.timedOut) return undefined;
  let text = TOOLS_UNCHECKED;
  if (r.code === 1 && !r.timedOut) {
    const lines = r.stdout.split("\n").map((l) => l.trim()).filter((l) => l !== "");
    const valid: readonly string[] = required;
    if (lines.length > 0 && lines.every((l) => valid.includes(l))) text = toolMissingText(required.filter((t) => lines.includes(t)));
  }
  await removeStarted(o, st, runId, id, undo);
  o.log(`run ${runId}: ${text}`);
  return refuse(text);
}

const PROXY_DOWN_STATES = new Set(["created", "exited", "dead", "paused", "restarting", "removing"]);

/**
 * The state of the run's proxy (#1468). `down` only when Docker says the proxy is absent or stopped; a failed or timed-out
 * answer is `unknown`, and then the run container is left as it is (a transient Docker error must not end a running run).
 */
async function proxyState(o: ServiceOptions, st: ServiceState, proxy: Listed | undefined): Promise<"running" | "down" | "unknown"> {
  if (!proxy) return "down";
  const r = await run(st, o, statusArgs(proxy.id), OP_TIMEOUT_MS);
  if (r.timedOut) return "unknown";
  if (r.code !== 0) return notFound(r.stderr) ? "down" : "unknown";
  const status = r.stdout.trim();
  if (status === "running") return "running";
  return PROXY_DOWN_STATES.has(status) ? "down" : "unknown";
}

async function start(o: ServiceOptions, st: ServiceState, runId: string, credentials?: RunCredential[], docker?: boolean, hosts?: string[], serverVersion?: string, requiredTools?: RunTool[], repoImage?: string, deps?: DependencyFolder[]): Promise<ContainerResponse> {
  const runDir = runDirOf(o.runsDir, runId);
  if (!runDir) return refuse("no such run");
  // the service is a process of its own: after an update it may be older than the server, and must not use another release's image
  const own = o.version ?? releaseVersion();
  if (serverVersion !== undefined && own !== undefined && serverVersion !== own) return refuse(versionMismatchText(serverVersion, own));
  const hooksDir = o.hooksDir ?? join(o.dataDir, "hooks");
  mkdirSync(hooksDir, { recursive: true });
  const mounts = checkRunMounts({ runDir, dataDir: o.dataDir, runsDir: o.runsDir, runId, toolsDir: o.toolsDir ?? TOOLS_FOLDER, hooksDir });
  // the run's objects, found by the labels of this install and this run (#1512): the names can differ from start to start
  const existing = await findRun(o, st, runId);
  if ("response" in existing) return existing.response;
  // a GitHub container that an earlier process left behind goes first
  for (const c of existing.github) {
    const rm = await run(st, o, stopArgs(c.id), OP_TIMEOUT_MS);
    if (rm.code !== 0 || rm.timedOut) return dockerError(rm);
  }
  const first = existing.containers[0];
  const have: Found = first ? await inspect(o, st, first.id) : { kind: "absent" };
  if (have.kind === "error") return have.response;
  const now = o.now ?? Date.now;
  const cfg = o.config();
  // #1464: a repository's own image is checked against the allow list on every start (a resume and a kept container included),
  // from the image stored with the run, before any credentials are given
  const pinned = storedRunImage(runDir);
  const repoPin = typeof pinned === "object" && pinNeedsAllow(pinned) ? pinned : undefined;
  if (repoPin && !imageAllowed(cfg.allowed_images, repoPin.ref)) {
    o.log(`run ${runId}: its repository image ${repoPin.ref} is no longer allowed; the start is refused`);
    return refuse(notAllowedText(repoPin.ref));
  }
  if (have.kind === "found") {
    const proxy = have.status === "running" ? await proxyState(o, st, existing.proxy) : "down";
    if (proxy === "unknown") return refuse("the state of the run's proxy could not be read; the run container is left as it is");
    if (proxy === "running") {
      // #1743: a retained proxy keeps the list it was started with (the record in the run's folder, so a restart of this service
      // does not lose it). A different list is refused and the kept step is left as it is. A record that cannot be read is refused
      // too: the list cannot be verified. No record: a run started before #1743, not compared.
      const recorded = readProxyHosts(runDir);
      if (recorded === "invalid" || (recorded !== undefined && !sameHostList(recorded, hosts ?? []))) {
        o.log(`run ${runId}: the list of hosts of its running proxy cannot be verified or changed; the start is refused`);
        return refuse("the run's network list changed or cannot be read while its proxy runs; stop the run to apply it; the retained step's result is kept");
      }
      if (runState(st, runId).armedId !== have.id) arm(o, st, runId, have.id, have.deadline ?? now(), 1);
      // a running container is checked again: nothing proves that an earlier check of these tools passed
      const failed = (await giveCredentials(o, st, runId, have.id, credentials, undefined)) ?? (await checkRunTools(o, st, runId, have.id, requiredTools, undefined));
      if (failed) return failed;
      const base = repoPin && serverVersion !== undefined ? await readPinBase(o, st, runId, repoPin, own) : undefined;
      return { ok: true, state: "running", ...(base ? { imageBase: base } : {}) };
    }
    disarm(st, runId);
    for (const c of existing.containers) {
      const rm = await run(st, o, stopArgs(c.id), OP_TIMEOUT_MS);
      if (rm.code !== 0 || rm.timedOut) return dockerError(rm);
    }
    forgetSteps(o, st, runId);
  }
  const chosen = await imageForStart(o, st, runId, runDir, cfg, own, repoImage, serverVersion !== undefined);
  if (chosen.kind === "refuse") return chosen.response;
  await cacheOf(o, st).prepare(runId); // the run's own cache, filled from the shared one; it never waits for a merge
  mounts.push(...checkCacheMounts({ dataDir: o.dataDir, runId }));
  const deadline = now() + cfg.max_minutes * (o.minuteMs ?? 60_000);
  const tools = mounts.find((m) => m.name === "tools");
  if (!tools) throw new ContainerRefusal("the tools mount is missing");
  if (!hosts || hosts.length === 0) o.log(`run ${runId}: no hosts were given, so the run's proxy allows nothing`);
  // #1573: a request can only narrow the mounts: each folder must also pass the service's own file checks
  const volumes = deps === undefined ? undefined : await depsMounts(o, st, chosen.image, join(runDir, "workspace"), deps);
  if (volumes?.kind === "failed") return refuse("the dependency volumes of the run image could not be read; the run container is not started");
  const mountedDeps = volumes?.kind === "ok" ? volumes.folders : undefined;
  const call = callOf(o, st);
  // the run's own network and its proxy, ready before the run container starts; a failure has removed what it made
  // the names are made from the run's own record; Docker may say that one is taken (another run or install with the same ending),
  // and then the next ending is tried. What a failed attempt made is removed; the object that holds the name is never touched
  // #1743: the list the proxy is started with, saved first (a full disk refuses the start before anything is made)
  try {
    writeProxyHosts(runDir, hosts ?? []);
  } catch {
    return refuse("the run's network list could not be saved; the run container is not started");
  }
  const parts = runNameParts(runDir);
  let made: { id: string; undo: { network: string; created: boolean } } | undefined;
  let refusal: ContainerResponse | undefined;
  for (let attempt = 0; attempt < NAME_ATTEMPTS && !made; attempt++) {
    const names = runNames(o.installId, runId, parts, attempt);
    const prepared = await prepareRunNetwork(call, {
      installId: o.installId,
      runId,
      names,
      image: chosen.image,
      uid: o.uid ?? 0,
      gid: o.gid ?? 0,
      tools,
      hosts: hosts ?? [],
      log: o.log,
      signal: st.controller.signal,
      ...(o.proxyReadyMs !== undefined ? { readyMs: o.proxyReadyMs } : {}),
      ...(o.proxyPollMs !== undefined ? { pollMs: o.proxyPollMs } : {}),
    });
    if ("error" in prepared) {
      refusal = refuse(prepared.error);
      if (prepared.clash === true) continue;
      return refusal;
    }
    const undo = { network: prepared.network, created: prepared.networkCreated };
    const args = startArgs({
      installId: o.installId,
      runId,
      names,
      image: chosen.image,
      uid: o.uid ?? 0,
      gid: o.gid ?? 0,
      limits: { memoryMb: cfg.memory_mb, cpus: cfg.cpus, maxMinutes: cfg.max_minutes },
      deadline,
      mounts,
      docker: docker === true,
      ...(mountedDeps ? { deps: mountedDeps } : {}),
    });
    const r = await run(st, o, args, START_TIMEOUT_MS);
    if (r.code === 0 && !r.timedOut) {
      made = { id: r.stdout.trim().split("\n").pop() ?? "", undo };
      continue;
    }
    // the outcome of `run` is not known: remove what may exist (found by the labels, so never another install's container with this name)
    await removeLabelled(o, st, runId);
    await undoPrepared(call, o.installId, runId, undo.network, undo.created, o.log);
    refusal = dockerError(r);
    if (r.timedOut || !nameTaken(r.stderr)) return refusal;
  }
  if (!made) return refusal ?? refuse("a free name for the run container was not found");
  const { undo } = made;
  let id = OBJECT_ID_RE.test(made.id) ? made.id : "";
  if (!id) {
    const again = await findRun(o, st, runId);
    id = "response" in again ? "" : (again.containers[0]?.id ?? "");
  }
  if (!id) return refuse("docker did not tell the id of the container");
  // #1462: the id of the image Docker used. Without it the run could not be pinned, so the start fails and what it made is removed
  let usedId: string | undefined;
  if (serverVersion !== undefined) {
    usedId = await usedImageId(o, st, id);
    if (usedId === undefined) {
      o.log(`could not read the image of the container of run ${runId}; the start is undone`);
      await removeLabelled(o, st, runId);
      await undoPrepared(call, o.installId, runId, undo.network, undo.created, o.log);
      return refuse("the image of the run container could not be read");
    }
  }
  arm(o, st, runId, id, deadline);
  const failed = await giveCredentials(o, st, runId, id, credentials, undo);
  if (failed) return failed;
  const unchecked = await checkRunTools(o, st, runId, id, requiredTools, undo);
  if (unchecked) return unchecked;
  // the ids only (a fixed, checked pattern), never a value
  o.log(`started the container of run ${runId}${docker === true ? " with its own Docker" : ""}${credentials?.length ? ` with the credentials ${credentials.map((c) => c.id).join(", ")}` : ""}${requiredTools?.length ? `, checked ${requiredTools.join(", ")}` : ""}`);
  o.onEvent?.({ kind: "started", runId });
  // the image fields only for an engine that sent its version: older engines parse the answer strictly
  const mounted = mountedDeps ? { deps: mountedDeps } : {};
  if (usedId === undefined) return { ok: true, state: "running", ...mounted };
  return { ok: true, state: "running", ...mounted, image: { ref: chosen.ref, id: usedId, ...(chosen.repo ? { repo: true as const } : {}) }, ...(chosen.gone ? { imageGone: chosen.gone } : {}), ...(chosen.base ? { imageBase: chosen.base } : {}) };
}

/**
 * The dependency folders that get a volume (#1573). `unsupported`: the image has no label (an old base or a custom image), so it
 * gets none and says nothing. `failed`: the label could not be read or holds another value; the start is refused, because a run
 * must not go on without the volumes it had before (the engine would otherwise forget what they held).
 */
type DepsMounts = { kind: "ok"; folders: DependencyFolder[] } | { kind: "unsupported" } | { kind: "failed" };
async function depsMounts(o: ServiceOptions, st: ServiceState, image: string, workspace: string, wanted: readonly DependencyFolder[]): Promise<DepsMounts> {
  const r = await run(st, o, imageDepsLabelArgs(image), OP_TIMEOUT_MS);
  // an image that is not on this computer yet is left to the pull of `docker run`: its label cannot be read, so no volumes
  if (!r.timedOut && r.code !== 0 && r.stderr.includes("No such image")) return { kind: "unsupported" };
  if (r.code !== 0 || r.timedOut) return { kind: "failed" };
  const label = r.stdout.trim();
  if (label === "") return { kind: "unsupported" };
  if (label !== "1") return { kind: "failed" };
  const allowed = dependencyFolders(workspace).folders;
  return { kind: "ok", folders: wanted.filter((f) => allowed.includes(f) && existsSync(join(workspace, f))) };
}

/** The base version of a repository image, with the reference of the image it was read from (#1464). */
type ImageBase = { ref: string; version: string };
type ImageChoice = { kind: "use"; image: string; ref: string; gone?: RunImage; base?: ImageBase; repo?: true } | { kind: "refuse"; response: ContainerResponse };

/** The labels of an image as an object, or undefined (a Docker failure, or text that is not a JSON object). `missing`: Docker has no such image. */
async function readLabels(o: ServiceOptions, st: ServiceState, ref: string): Promise<{ labels: unknown } | { missing: true } | { failed: DockerResult | undefined }> {
  const r = await run(st, o, imageLabelsArgs(ref), OP_TIMEOUT_MS);
  if (r.timedOut) return { failed: r };
  if (r.code !== 0) return r.stderr.includes("No such image") ? { missing: true } : { failed: r };
  try {
    return { labels: JSON.parse(r.stdout.trim()) as unknown };
  } catch {
    return { failed: undefined };
  }
}

/**
 * The base version of a repository image that a run already started with (#1464), read by the id of the stored image. Best effort:
 * it never fails a start (the image passed the checks once); it only lets the engine log the older-base line and record the base again.
 */
async function readPinBase(o: ServiceOptions, st: ServiceState, runId: string, pin: RunImage, server: string | undefined): Promise<ImageBase | undefined> {
  const r = await readLabels(o, st, pin.id);
  if (!("labels" in r)) {
    o.log(`run ${runId}: the labels of its repository image ${pin.ref} could not be read`);
    return undefined;
  }
  const v = baseVerdict(r.labels, server);
  return v.kind === "not-on-base" ? undefined : { ref: pin.ref, version: v.base };
}

/**
 * The image of a new run container (#1462). A run that has a stored image uses it by its id while Docker still has it; when Docker
 * says it is gone the current image is used and `gone` names the old one. The stored value is read from the run's own record
 * (never from a request) and checked before it reaches a Docker argument. A record that cannot be read, or another Docker failure,
 * refuses the start: the image is never changed by a guess.
 */
async function imageForStart(o: ServiceOptions, st: ServiceState, runId: string, runDir: string, cfg: ContainersConfig, own: string | undefined, repoImage?: string, wantsBase = false): Promise<ImageChoice> {
  const stored = storedRunImage(runDir);
  if (stored === "unreadable") return { kind: "refuse", response: refuse("the record of the run could not be read, so its image is not known; try again") };
  let gone: RunImage | undefined;
  if (stored === "invalid") o.log(`run ${runId}: the image stored with the run is not valid; the current image is used`);
  else if (stored) {
    // #1464: a repository's image stays allowed only while the administrator's list names it
    const repoPin = pinNeedsAllow(stored);
    if (repoPin && !imageAllowed(cfg.allowed_images, stored.ref)) return { kind: "refuse", response: refuse(notAllowedText(stored.ref)) };
    const seen = await run(st, o, imageInspectArgs(stored.id), OP_TIMEOUT_MS);
    if (!seen.timedOut && seen.code === 0) {
      const base = repoPin && wantsBase ? await readPinBase(o, st, runId, stored, own) : undefined;
      return { kind: "use", image: stored.id, ref: stored.ref, ...(base ? { base } : {}), ...(repoPin ? { repo: true as const } : {}) };
    }
    if (seen.timedOut || !seen.stderr.includes("No such image")) return { kind: "refuse", response: dockerError(seen) };
    o.log(`run ${runId}: its image ${stored.ref} is gone; the current image is used`);
    gone = stored;
  }
  if (repoImage !== undefined) return repoImageForStart(o, st, runId, cfg, own, repoImage, gone);
  const chosen = runImageOf(cfg, own);
  if (!chosen) return { kind: "refuse", response: refuse(containerImageRefusal({ ...cfg, runs: "on" }, { version: undefined }) ?? "the run image is not known") };
  if (chosen.local) {
    // the local run image must exist before a network or a container is made; an override is left to Docker's own pull
    const seen = await run(st, o, imageInspectArgs(chosen.image), OP_TIMEOUT_MS);
    if (!seen.timedOut && seen.code !== 0 && seen.stderr.includes("No such image")) return { kind: "refuse", response: refuse(imageMissingText(chosen.image)) };
    if (seen.code !== 0 || seen.timedOut) return { kind: "refuse", response: dockerError(seen) };
  }
  return { kind: "use", image: chosen.image, ref: chosen.image, ...(gone ? { gone } : {}) };
}

/**
 * The own image of the run's repository (#1464). Refused before any Docker call when the administrator's list does not name it
 * exactly. Pulled by its digest when Docker has not got it; its labels must show the base version (a compatibility check: the
 * administrator approved the exact digest). An older or newer base is used as it is; the engine reports it.
 */
async function repoImageForStart(o: ServiceOptions, st: ServiceState, runId: string, cfg: ContainersConfig, own: string | undefined, ref: string, gone: RunImage | undefined): Promise<ImageChoice> {
  if (!imageAllowed(cfg.allowed_images, ref)) return { kind: "refuse", response: refuse(notAllowedText(ref)) };
  let read = await readLabels(o, st, ref);
  if ("missing" in read) {
    o.log(`run ${runId}: pulling its repository image ${ref}`);
    const pulled = await run(st, o, imagePullArgs(ref), PULL_TIMEOUT_MS);
    if (pulled.timedOut || pulled.code !== 0) return { kind: "refuse", response: dockerError(pulled) };
    read = await readLabels(o, st, ref);
  }
  if ("missing" in read) return { kind: "refuse", response: refuse(`docker has no image ${ref} after the pull`) };
  if ("failed" in read) return { kind: "refuse", response: read.failed ? dockerError(read.failed) : refuse(`the labels of the run image ${ref} could not be read`) };
  const verdict = baseVerdict(read.labels, own);
  if (verdict.kind === "not-on-base") return { kind: "refuse", response: refuse(notOnBaseText(ref)) };
  o.log(`run ${runId}: the run image of its repository is ${ref}`);
  return { kind: "use", image: ref, ref, base: { ref, version: verdict.base }, repo: true, ...(gone ? { gone } : {}) };
}

/** The id of the image a container uses, only when Docker answers with a well-formed one. */
async function usedImageId(o: ServiceOptions, st: ServiceState, ref: string): Promise<string | undefined> {
  const r = await run(st, o, containerImageArgs(ref), OP_TIMEOUT_MS);
  if (r.timedOut || r.code !== 0) return undefined;
  const id = r.stdout.trim();
  return IMAGE_ID_RE.test(id) ? id : undefined;
}

async function status(o: ServiceOptions, st: ServiceState, runId: string): Promise<ContainerResponse> {
  const listed = await findRun(o, st, runId);
  if ("response" in listed) return listed.response;
  const first = listed.containers[0];
  if (!first) return { ok: true, state: "absent" };
  const found = await inspect(o, st, first.id);
  if (found.kind === "absent") return { ok: true, state: "absent" };
  if (found.kind === "error") return found.response;
  const oom = found.oomKilled ? { oomKilled: true as const } : {};
  if (["running", "restarting", "paused"].includes(found.status)) return { ok: true, state: "running", ...oom };
  if (["exited", "dead", "created", "removing"].includes(found.status)) return { ok: true, state: "exited", ...(found.exitCode === undefined ? {} : { exitCode: found.exitCode }), ...oom };
  return refuse("docker gave a state that is not understood");
}

/** The processor limit of the run container: the base value, or the higher one of the test steps (`containers.test_cpus`, never below the base). */
async function setLimits(o: ServiceOptions, st: ServiceState, runId: string, mode: "base" | "test"): Promise<ContainerResponse> {
  const listed = await findRun(o, st, runId);
  if ("response" in listed) return listed.response;
  const first = listed.containers[0];
  if (!first) return refuse("there is no container for this run");
  const cfg = o.config();
  const cpus = mode === "test" ? Math.max(cfg.cpus, cfg.test_cpus) : cfg.cpus;
  const r = await run(st, o, cpusUpdateArgs(first.id, cpus), OP_TIMEOUT_MS);
  if (r.code !== 0) return refuse("docker could not change the processor limit");
  return ok();
}

// ── the steps of a run container (#1466) ──

const StepRecordSchema = z.discriminatedUnion("state", [
  // `pid` is only read, from records of builds that wrote it here (#1467). Writers put the pid in `<step>.keeper.json`, so the record stays the #1466 format (rollback, #1471).
  z.object({ v: z.literal(1), state: z.literal("running"), pid: z.number().int().positive().optional() }).strict(),
  z.object({ v: z.literal(1), state: z.literal("finished"), code: z.number().int().min(0).max(255) }).strict(),
]);
/** The keeper's own file next to a record (#1471): its pid. */
const KeeperFileSchema = z.object({ v: z.literal(1), pid: z.number().int().positive() }).strict();
const MAX_STEP_RECORD_BYTES = 1024;
/** A running record with no pid (no keeper file, an older service, or a keeper that never started) reads "lost" after this time. */
const KEEPER_GRACE_MS = 30_000;
/** The exit code of a step that Docker reported none for (the call timed out, or the code is not 0 to 255): the relay's "failed". */
const STEP_FAILED = 125;

const stepKey = (runId: string, stepId: string): string => `${runId}/${stepId}`;

/** Writes the state of a step (temp file, then rename; mode 0600 in a folder with mode 0700). Outside every mount of the run. */
function writeStepRecord(o: ServiceOptions, runId: string, stepId: string, rec: z.input<typeof StepRecordSchema>): void {
  const dir = stepStatesDir(o.dataDir, runId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${stepId}.json`);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(rec), { mode: 0o600 });
  renameSync(tmp, file);
}

/** The pid in the keeper file of a record; undefined when the file is missing or not understood (it never fails a step on its own). */
function readKeeperPid(recordFile: string): number | undefined {
  try {
    const file = keeperFileOf(recordFile);
    if (!lstatSync(file).isFile()) return undefined;
    const text = readFileSync(file, "utf8");
    if (text.length > MAX_STEP_RECORD_BYTES) return undefined;
    const rec = KeeperFileSchema.safeParse(JSON.parse(text));
    return rec.success ? rec.data.pid : undefined;
  } catch {
    return undefined;
  }
}

/** What the record file says (internal): the pid of the keeper and the age of the file are not part of the answer to a client. */
type StoredStep = { state: "running"; pid?: number; ageMs: number } | { state: "finished"; code: number };

/** The stored state of a step: a plain file of at most 1 KiB that the service or its keeper wrote. undefined when it is missing or not understood. */
function readStepRecord(o: ServiceOptions, runId: string, stepId: string): StoredStep | undefined {
  try {
    const file = join(stepStatesDir(o.dataDir, runId), `${stepId}.json`);
    const st = lstatSync(file);
    if (!st.isFile()) return undefined;
    const text = readFileSync(file, "utf8");
    if (text.length > MAX_STEP_RECORD_BYTES) return undefined;
    const rec = StepRecordSchema.safeParse(JSON.parse(text));
    if (!rec.success) return undefined;
    if (rec.data.state === "finished") return { state: "finished", code: rec.data.code };
    const pid = rec.data.pid ?? readKeeperPid(file);
    return { state: "running", ...(pid === undefined ? {} : { pid }), ageMs: Date.now() - st.mtimeMs };
  } catch {
    return undefined;
  }
}

/** The public state of a step: the wire format of the answer to `step`, which has neither pid nor age. */
const publicStep = (s: StoredStep): StepState => (s.state === "running" ? { state: "running" } : { state: "finished", code: s.code });

/** A record of a step that runs, with no step of this service behind it and no keeper that lives: the exit code was not seen. */
function recordLost(s: StoredStep): boolean {
  if (s.state !== "running") return false;
  return s.pid === undefined ? s.ageMs > KEEPER_GRACE_MS : !pidAlive(s.pid);
}

/** Deletes what is kept of the steps of a run: its container is gone for good (a confirmed stop, an expiry, a removal of a run that is not active). */
function forgetSteps(o: ServiceOptions, st: ServiceState, runId: string): void {
  for (const k of [...st.steps.keys()]) if (k.startsWith(`${runId}/`)) st.steps.delete(k);
  try {
    rmSync(stepStatesDir(o.dataDir, runId), { recursive: true, force: true });
  } catch {
    o.log(`could not remove the step records of run ${runId}`);
  }
}

/**
 * Starts `docker exec … step <id>` in the run's container and answers at once. The exec is NOT on the run's queue, so `status`,
 * `step`, `cancel` and `stop` still answer while the step runs. When the exec ends, the code Docker reported is stored.
 */
async function execStep(o: ServiceOptions, st: ServiceState, runId: string, stepId: string, github: boolean): Promise<ContainerResponse> {
  const key = stepKey(runId, stepId);
  if (st.steps.has(key) || readStepRecord(o, runId, stepId)) return refuse("this step was already started");
  const listed = await findRun(o, st, runId);
  if ("response" in listed) return listed.response;
  const first = (github ? listed.github : listed.containers)[0];
  if (!first) return refuse("the run container is not running");
  const found = await inspect(o, st, first.id);
  if (found.kind === "error") return found.response;
  if (found.kind === "absent" || found.status !== "running") return refuse("the run container is not running");
  const args = stepExecArgs(first.id, stepId, o.uid ?? 0, o.gid ?? 0);
  try {
    writeStepRecord(o, runId, stepId, { v: 1, state: "running" });
  } catch {
    return refuse("the state of the step could not be stored");
  }
  st.steps.set(key, {});
  const limitMs = o.config().max_minutes * (o.minuteMs ?? 60_000);
  if (o.keptExec) return keepStep(o, st, runId, stepId, args, limitMs);
  const exec = run(st, o, args, limitMs);
  o.onEvent?.({ kind: "step-started", runId });
  void exec.then(
    (r) => {
      if (st.closed) return; // the service ends: the step stays "running" until its time limit (no code that was not seen)
      if (!st.steps.has(key)) return; // the container was stopped for good meanwhile: its records are gone and stay gone
      const code = r.timedOut || !Number.isInteger(r.code) || r.code < 0 || r.code > 255 ? STEP_FAILED : r.code;
      st.steps.set(key, { finished: code });
      try {
        writeStepRecord(o, runId, stepId, { v: 1, state: "finished", code });
      } catch {
        o.log(`could not store the exit code of a step of run ${runId}`);
      }
      o.onEvent?.({ kind: "step-finished", runId });
    },
    () => undefined,
  );
  return ok();
}

/**
 * The `docker exec` of a step by a keeper process (#1467): the keeper writes the record of the step, so the step and its exit code
 * outlive this service. While this service lives it also notes the end of the keeper. The record file stays the one truth: when the
 * keeper ended without a `finished` record, nothing is stored here and the step reads "lost" (the code was not seen).
 */
async function keepStep(o: ServiceOptions, st: ServiceState, runId: string, stepId: string, args: string[], limitMs: number): Promise<ContainerResponse> {
  const key = stepKey(runId, stepId);
  const file = join(stepStatesDir(o.dataDir, runId), `${stepId}.json`);
  let kept: ReturnType<NonNullable<ServiceOptions["keptExec"]>>;
  try {
    kept = o.keptExec!(args, file, limitMs);
  } catch {
    st.steps.delete(key);
    return refuse("the step could not be started");
  }
  o.onEvent?.({ kind: "step-started", runId });
  await kept.started;
  void kept.done.then(() => {
    if (st.closed || !st.steps.has(key)) return; // the service ends, or the container was stopped for good: its records are gone and stay gone
    const rec = readStepRecord(o, runId, stepId);
    if (rec?.state === "finished") {
      st.steps.set(key, { finished: rec.code });
      o.onEvent?.({ kind: "step-finished", runId });
    } else {
      st.steps.delete(key); // the keeper ended without a result: the record says running and the keeper is gone
      o.log(`could not store the exit code of a step of run ${runId}`);
    }
  });
  return ok();
}

/** The state of a step, from its file (not queued: a file read). The memory answers when the file cannot be read. */
function stepState(o: ServiceOptions, st: ServiceState, runId: string, stepId: string): ContainerResponse {
  const mem = st.steps.get(stepKey(runId, stepId));
  const file = readStepRecord(o, runId, stepId);
  if (file?.state === "finished") return { ok: true, step: publicStep(file) };
  if (mem?.finished !== undefined) return { ok: true, step: { state: "finished", code: mem.finished } };
  // a step of an earlier service: its keeper writes the record, and a keeper that is gone left no code
  if (file && !mem && recordLost(file)) return refuse(STEP_LOST_ERROR);
  if (file) return { ok: true, step: publicStep(file) };
  return refuse("no such step");
}

/** Asks the container to stop one step: the runner's `cancel` mode ends its process group. Also for a step that an earlier service started (its record says running). */
async function cancelStep(o: ServiceOptions, st: ServiceState, runId: string, stepId: string, github: boolean): Promise<ContainerResponse> {
  const live = st.steps.get(stepKey(runId, stepId));
  if (live?.finished !== undefined) return ok();
  if (!live && readStepRecord(o, runId, stepId)?.state !== "running") return ok();
  const listed = await findRun(o, st, runId);
  if ("response" in listed) return listed.response;
  const first = (github ? listed.github : listed.containers)[0];
  if (!first) return refuse("the run container is not running");
  const r = await run(st, o, stepCancelArgs(first.id, stepId, o.uid ?? 0, o.gid ?? 0), OP_TIMEOUT_MS);
  return r.code === 0 && !r.timedOut ? ok() : refuse("the step could not be told to stop");
}

async function stop(o: ServiceOptions, st: ServiceState, runId: string): Promise<ContainerResponse> {
  const listed = await findRun(o, st, runId);
  if ("response" in listed) return listed.response;
  for (const c of [...listed.github, ...listed.containers]) {
    const r = await run(st, o, stopArgs(c.id), OP_TIMEOUT_MS);
    // the timer stays armed until Docker confirms the removal: a failed removal is still enforced by expiry
    if (r.code !== 0 || r.timedOut) return dockerError(r);
  }
  disarm(st, runId);
  forgetSteps(o, st, runId);
  cacheOf(o, st).release(runId);
  await dropNetwork(o, st, runId);
  o.onEvent?.({ kind: "stopped", runId });
  return { ok: true, state: "stopped" };
}

/**
 * The GitHub container of a run (#1522): the run container is paused, and a second one starts on the run's network with the
 * same workspace, the run's files and exchange folders of its own. It gets no AI sign-in, no package cache and no Docker, and it
 * uses the image the run container uses. It is for one step, which signs in to the repository; `github-stop` removes it.
 */
async function githubStart(o: ServiceOptions, st: ServiceState, runId: string): Promise<ContainerResponse> {
  const runDir = runDirOf(o.runsDir, runId);
  if (!runDir) return refuse("no such run");
  // a step that still runs in the run container would stand still with it
  for (const [k, step] of st.steps) if (k.startsWith(`${runId}/`) && step.finished === undefined) return refuse("another step of the run is still running");
  const listed = await findRun(o, st, runId);
  if ("response" in listed) return listed.response;
  const first = listed.containers[0];
  const have: Found = first ? await inspect(o, st, first.id) : { kind: "absent" };
  if (have.kind === "error") return have.response;
  if (have.kind !== "found" || (have.status !== "running" && have.status !== "paused")) return refuse("the run container is not running");
  for (const c of listed.github) {
    const rm = await run(st, o, stopArgs(c.id), OP_TIMEOUT_MS);
    if (rm.code !== 0 || rm.timedOut) return dockerError(rm);
  }
  const hooksDir = o.hooksDir ?? join(o.dataDir, "hooks");
  const mounts = checkRunMounts({ runDir, dataDir: o.dataDir, runsDir: o.runsDir, runId, toolsDir: o.toolsDir ?? TOOLS_FOLDER, hooksDir, github: true });
  const image = await usedImageId(o, st, have.id);
  if (image === undefined) return refuse("the image of the run container could not be read");
  const cfg = o.config();
  if (have.status !== "paused") {
    const paused = await run(st, o, pauseArgs(have.id), OP_TIMEOUT_MS);
    if (paused.code !== 0 || paused.timedOut) return dockerError(paused);
  }
  const names = runNames(o.installId, runId, runNameParts(runDir), 0);
  // the run's network carries the name of the run container, which may have a later ending than the first
  const network = first!.name;
  const args = startArgs({
    installId: o.installId,
    runId,
    names: { ...names, container: network, network, proxy: `${network}-proxy` },
    image,
    uid: o.uid ?? 0,
    gid: o.gid ?? 0,
    limits: { memoryMb: cfg.memory_mb, cpus: cfg.cpus, maxMinutes: cfg.max_minutes },
    deadline: have.deadline ?? (o.now ?? Date.now)() + cfg.max_minutes * (o.minuteMs ?? 60_000),
    mounts,
    github: true,
  });
  const r = await run(st, o, args, START_TIMEOUT_MS);
  if (r.code !== 0 || r.timedOut) {
    await githubStop(o, st, runId);
    return dockerError(r);
  }
  o.log(`started the GitHub container of run ${runId}`);
  return { ok: true, state: "running" };
}

/** Removes the GitHub container, and only when it is gone lets the run container go on. */
async function githubStop(o: ServiceOptions, st: ServiceState, runId: string): Promise<ContainerResponse> {
  const listed = await findRun(o, st, runId);
  if ("response" in listed) return listed.response;
  for (const c of listed.github) {
    const rm = await run(st, o, stopArgs(c.id), OP_TIMEOUT_MS);
    if (rm.code !== 0 || rm.timedOut) return dockerError(rm);
  }
  const first = listed.containers[0];
  if (first) {
    const have = await inspect(o, st, first.id);
    if (have.kind === "error") return have.response;
    if (have.kind === "found" && have.status === "paused") {
      const r = await run(st, o, unpauseArgs(have.id), OP_TIMEOUT_MS);
      if (r.code !== 0 || r.timedOut) return dockerError(r);
    }
  }
  return { ok: true, state: "stopped" };
}

async function logs(o: ServiceOptions, st: ServiceState, runId: string, lines: number): Promise<ContainerResponse> {
  const listed = await findRun(o, st, runId);
  if ("response" in listed) return listed.response;
  const first = listed.containers[0];
  if (!first) return refuse("the run container is not running");
  const r = await run(st, o, logsArgs(first.id, lines), OP_TIMEOUT_MS);
  if (r.code !== 0 || r.timedOut) return dockerError(r);
  const text = r.stdout + r.stderr;
  return { ok: true, logs: text.length > MAX_LOG_BYTES ? text.slice(text.length - MAX_LOG_BYTES) : text };
}

/** One request line to one response. The request is checked strictly; a refusal is logged without the request. */
/**
 * The run image of the release that self-update staged in the data folder (#1463). The folder is this service's own, so a caller
 * cannot point it elsewhere. Never throws.
 */
async function fetchStagedImage(o: ServiceOptions): Promise<ContainerResponse> {
  // a dynamic import: images.ts uses this module's `dockerExec`
  const { fetchRunImage } = await import("./images.js");
  const r = await fetchRunImage({ root: join(o.dataDir, SELF_UPDATE_STAGE), docker: o.docker });
  return r.ok ? { ok: true, fetched: { image: r.image, built: r.built } } : { ok: false, error: r.error };
}

export async function handleRequest(raw: string, o: ServiceOptions, st: ServiceState): Promise<ContainerResponse> {
  if (raw.length > MAX_REQUEST_BYTES) return refused(o, "too long");
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return refused(o, "not JSON");
  }
  const parsed = ContainerRequestSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return refused(o, issue ? `${issue.code} at ${cleanPath(issue.path) || "the request"}` : "invalid");
  }
  const req = parsed.data;
  switch (req.op) {
    case "image":
      return fetchStagedImage(o);
    case "start":
      return enqueue(st, req.runId, () => start(o, st, req.runId, req.credentials, req.docker, req.hosts, req.serverVersion, req.tools, req.repoImage, req.deps));
    case "stop":
      return enqueue(st, req.runId, () => stop(o, st, req.runId));
    case "github-start":
      return enqueue(st, req.runId, () => githubStart(o, st, req.runId));
    case "github-stop":
      return enqueue(st, req.runId, () => githubStop(o, st, req.runId));
    case "status":
      return enqueue(st, req.runId, () => status(o, st, req.runId));
    case "limits":
      return enqueue(st, req.runId, () => setLimits(o, st, req.runId, req.mode));
    case "logs":
      return enqueue(st, req.runId, () => logs(o, st, req.runId, req.lines));
    case "exec":
      return enqueue(st, req.runId, () => execStep(o, st, req.runId, req.stepId, req.github === true));
    case "step":
      return stepState(o, st, req.runId, req.stepId);
    case "cancel":
      return enqueue(st, req.runId, () => cancelStep(o, st, req.runId, req.stepId, req.github === true));
    default: {
      const never: never = req;
      return never;
    }
  }
}

/** Removes `<run folder>/container` (it may hold a step request with secrets). Never follows a link; failures are logged. */
function removeExchangeFolder(o: ServiceOptions, runId: string): void {
  for (const dir of runDirCandidates(o.runsDir, runId)) {
    for (const name of ["container", GITHUB_BOX]) {
      const folder = join(dir, name);
      try {
        if (!lstatSync(dir).isDirectory()) continue;
        if (!lstatSync(folder).isDirectory()) continue; // missing, or a link: never followed
        rmSync(folder, { recursive: true, force: true });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
        o.log(`could not remove the container folder of run ${runId}`);
      }
    }
  }
}

/** The check of one container, run on its run's queue. Returns an error text for a container that cannot be read. */
async function sweepOne(o: ServiceOptions, st: ServiceState, runId: string, ref: string, now: number, keep: Set<string>): Promise<string | undefined> {
  const found = await inspect(o, st, ref);
  if (found.kind === "absent") return undefined;
  if (found.kind === "error") {
    keep.add(runId);
    return "Cannot read a container";
  }
  // a run that a restart interrupted and that has a step going on in its container is waiting for its resume (#1467): it counts as active
  const driven = runIsDriven(o.runsDir, runId) || runAwaitsResume(o.runsDir, runId);
  if (driven) {
    // paused: a step is running in its GitHub container (#1522)
    if (found.status === "running" || found.status === "paused") {
      // the deadline of the label stays; one that is past (or missing) makes the timer fire at once and remove it, with retries
      if (runState(st, runId).armedId !== found.id) arm(o, st, runId, found.id, found.deadline ?? now);
      keep.add(runId);
      return undefined;
    }
    // the engine may still read the result of a stopped container: its exchange folder stays
    const rm = await run(st, o, stopArgs(ref), OP_TIMEOUT_MS);
    if (rm.code !== 0 || rm.timedOut) {
      o.log(`could not remove the stopped container of run ${runId}`);
      keep.add(runId);
    } else o.log(`removed the stopped container of run ${runId}`);
    return undefined;
  }
  removeExchangeFolder(o, runId);
  const rm = await run(st, o, stopArgs(ref), OP_TIMEOUT_MS);
  if (rm.code === 0 && !rm.timedOut) {
    disarm(st, runId);
    forgetSteps(o, st, runId);
    o.log(`removed the container of run ${runId}: its run is not active`);
    o.onEvent?.({ kind: "orphan-removed", runId });
    return undefined;
  }
  o.log(`could not remove the container of run ${runId}`);
  keep.add(runId);
  // still there: its deadline removes it in the end, and the next sweep tries again
  if (found.status === "running" && runState(st, runId).armedId !== found.id) arm(o, st, runId, found.id, found.deadline ?? now);
  return undefined;
}

/**
 * Removes this install's containers that stopped or whose run is not active (no live driver lock); arms the deadline timers of
 * the others from their labels. At start-up a container that cannot be read fails it; a later sweep logs it instead.
 */
export async function sweepContainers(o: ServiceOptions, st: ServiceState, atStart = false): Promise<void> {
  const list = await run(st, o, listArgs(o.installId), OP_TIMEOUT_MS);
  if (list.code !== 0 || list.timedOut) throw new Error(`Cannot list the containers: ${cut(list.timedOut ? "docker did not answer in time" : list.stderr)}`);
  const now = (o.now ?? Date.now)();
  const keep = new Set<string>(); // runs whose container may still exist: their cache folder stays
  const errors: { runId: string; error: string }[] = [];
  // found by the labels of this install (#1512); an entry without a valid `scf.run` label is not a run's and is never touched
  const all = parseListed(list.stdout);
  // a proxy (role `egress`, #1468) is not a run container: it is dealt with by the network sweep below
  const proxyRuns = all.filter((l) => l.role === "egress").map((l) => l.runId);
  // a GitHub container of a run that nothing drives any more holds a sign-in: it goes first (#1522)
  for (const g of all.filter((l) => l.role === "github")) {
    await enqueue(st, g.runId, async () => {
      if (runIsDriven(o.runsDir, g.runId)) return ok();
      removeExchangeFolder(o, g.runId); // it may hold a request with the sign-in
      const rm = await run(st, o, stopArgs(g.id), OP_TIMEOUT_MS);
      if (rm.code !== 0 || rm.timedOut) {
        keep.add(g.runId);
        o.log(`could not remove the GitHub container of run ${g.runId}`);
      }
      return ok();
    }, true);
  }
  const targets = all.filter((l) => l.role === "run");
  // a bounded pool: at most SWEEP_PARALLEL checks (and docker calls) at once; each still waits for its run's queue
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < targets.length) {
      const target = targets[next++];
      if (!target) break;
      const runId = target.runId;
      await enqueue(
        st,
        runId,
        async () => {
          try {
            const error = await sweepOne(o, st, runId, target.id, now, keep);
            if (error) errors.push({ runId, error });
          } catch {
            keep.add(runId);
            errors.push({ runId, error: "Cannot read a container" });
          }
          return ok();
        },
        true,
      );
    }
  };
  await Promise.all(Array.from({ length: Math.min(SWEEP_PARALLEL, targets.length) }, worker));
  if (atStart && errors[0]) throw new Error(errors[0].error);
  for (const e of errors) o.log(`could not read the container of run ${e.runId}`);
  // the proxies and networks of runs with no container that are not driven: decided on each run's queue, right before the removal
  const recheck = async (runId: string): Promise<NetworkRunState> => {
    const found = await findRun(o, st, runId);
    if ("response" in found) return "unknown";
    return found.containers.length === 0 ? "gone" : "present";
  };
  await sweepRunNetworks(
    callOf(o, st),
    { installId: o.installId, runsDir: o.runsDir, log: o.log },
    proxyRuns,
    (runId, fn) =>
      enqueue(
        st,
        runId,
        async () => {
          await fn();
          return ok();
        },
        true,
      ),
    recheck,
  );
  cacheOf(o, st).releaseLeftovers(keep);
  // the old run images that no run needs (#1463); it never throws, and a failure here never fails the sweep
  try {
    await sweepRunImages({ call: callOf(o, st), runsDir: o.runsDir, installId: o.installId, own: o.version ?? releaseVersion(), log: o.log, said: (st.imageSweep ??= {}) });
  } catch {
    o.log("the run image sweep failed");
  }
}

function serve(server: Server, o: ServiceOptions, st: ServiceState, sockets: Set<Socket>, token?: string): void {
  server.on("connection", (socket) => {
    if (sockets.size >= MAX_CONNECTIONS) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    let buf = "";
    let handled = false;
    const receive = setTimeout(() => socket.destroy(), o.receiveMs ?? RECEIVE_TIMEOUT_MS);
    receive.unref();
    const answer = (line: string): void => {
      if (handled) return;
      handled = true;
      clearTimeout(receive);
      handleRequest(line, o, st).then(
        (resp) => socket.end(`${JSON.stringify(resp)}\n`),
        () => socket.destroy(),
      );
    };
    socket.setEncoding("utf8");
    // a TCP connection must open with `AUTH <token>`; anything else (or a wrong token) closes it without an answer
    let authed = token === undefined;
    const check = (): boolean => {
      const nl = buf.indexOf("\n");
      if (nl < 0) return buf.length <= TOKEN_LINE_MAX;
      const given = Buffer.from(buf.slice(0, nl));
      const want = Buffer.from(`AUTH ${token}`);
      if (given.length !== want.length || !timingSafeEqual(given, want)) return false;
      authed = true;
      buf = buf.slice(nl + 1);
      return true;
    };
    socket.on("data", (chunk: string) => {
      if (handled) return;
      buf += chunk;
      if (!authed && !check()) {
        socket.destroy();
        return;
      }
      if (!authed) return;
      const nl = buf.indexOf("\n");
      if (nl >= 0) answer(buf.slice(0, Math.min(nl, MAX_REQUEST_BYTES + 1)));
      else if (buf.length > MAX_REQUEST_BYTES) answer(buf.slice(0, MAX_REQUEST_BYTES + 1));
    });
    socket.on("end", () => {
      if (authed && !handled && buf.length > 0) answer(buf.slice(0, MAX_REQUEST_BYTES + 1));
    });
  });
}

/** Starts the service. Containers keep running when it stops: the label `scf.deadline` lets the next service take over. */
export async function startContainerService(o: ServiceOptions): Promise<{ close(): Promise<void> }> {
  if (o.uid === undefined || o.uid === 0) throw new Error("The container service must run as a user that is not root.");
  prepareFolder(o.socketPath);
  const releaseLock = acquireLock(o.socketPath);
  const st = newServiceState();
  const sockets = new Set<Socket>();
  const server = createServer();
  const tcpServer = o.tcp ? createServer() : undefined;
  let ino: number | undefined;
  let closed: Promise<void> | undefined;
  let sweepTimer: NodeJS.Timeout | undefined;
  const scheduleSweep = (): void => {
    if (st.closed) return;
    sweepTimer = setTimeout(() => {
      void sweepContainers(o, st)
        .catch((e: unknown) => o.log(`container sweep failed: ${e instanceof Error ? cut(e.message) : "unknown error"}`))
        .finally(scheduleSweep);
    }, o.sweepMs ?? SWEEP_MS);
    sweepTimer.unref();
  };
  const close = (): Promise<void> => {
    closed ??= (async () => {
      st.closed = true;
      if (sweepTimer) clearTimeout(sweepTimer);
      for (const r of st.runs.values()) if (r.timer) clearTimeout(r.timer);
      for (const s of sockets) s.destroy();
      const putBack = shelterForeignSocket(o.socketPath, ino);
      await new Promise<void>((resolve) => (server.listening ? server.close(() => resolve()) : resolve()));
      if (tcpServer) await new Promise<void>((resolve) => (tcpServer.listening ? tcpServer.close(() => resolve()) : resolve()));
      putBack();
      let wait: NodeJS.Timeout | undefined;
      await Promise.race([Promise.allSettled([...st.inflight]), new Promise<void>((resolve) => (wait = setTimeout(resolve, CLOSE_WAIT_MS)))]);
      clearTimeout(wait);
      st.controller.abort();
      await st.cache?.close(); // no merge writes after the lock is released
      removeOwnSocket(o.socketPath, ino);
      releaseLock();
    })();
    return closed;
  };
  try {
    await clearStaleSocket(o.socketPath);
    // start-up first: no request is served until the containers are reconciled (they share the per-run state)
    await sweepContainers(o, st, true);
    serve(server, o, st, sockets);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(o.socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
    server.on("error", (e) => o.log(`socket error: ${e.message}`));
    if (tcpServer && o.tcp) {
      const tcp = o.tcp;
      serve(tcpServer, o, st, sockets, tcp.token);
      await new Promise<void>((resolve, reject) => {
        tcpServer.once("error", reject);
        tcpServer.listen(tcp.port, tcp.host, () => {
          tcpServer.off("error", reject);
          resolve();
        });
      });
      tcpServer.on("error", (e) => o.log(`tcp error: ${e.message}`));
    }
    ino = socketInode(o.socketPath);
    chmodSync(o.socketPath, 0o600);
    scheduleSweep();
  } catch (e) {
    await close();
    throw e;
  }
  return { close };
}

