import { execFile } from "node:child_process";
import { chmodSync, mkdirSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type ContainersConfig, loadConfig } from "../config.js";
import { ensureInstall } from "../data/install.js";
import { runDirOf } from "../engine/state.js";
import { factoryHome } from "../home.js";
import { inContainer } from "../platform/setup.js";
import { ContainerRefusal, checkRunMounts, containerName, credentialsArgs, detailArgs, listArgs, logsArgs, startArgs, statusArgs, stopArgs } from "./args.js";
import { acquireLock, clearStaleSocket, prepareFolder, removeOwnSocket, shelterForeignSocket, socketInode } from "./lock.js";
import { type ContainerResponse, type RunCredential, ContainerRequestSchema, MAX_REQUEST_BYTES, containersSocket } from "./requests.js";

/**
 * The container service (#1450): the only part of the Foundry that talks to Docker. It listens on a Unix socket (mode 0600
 * in a folder with mode 0700) and takes four requests that name a run id only. It builds every `docker` argument itself.
 * Nothing calls it yet.
 */

export type DockerResult = { code: number; stdout: string; stderr: string; timedOut: boolean };
/** `input` is written to the standard input of the command (the run credentials; never an argument). */
export type DockerExec = (args: string[], timeoutMs: number, signal?: AbortSignal, input?: string) => Promise<DockerResult>;

export type ServiceEvent = { kind: "refused" | "started" | "stopped" | "expired" | "expiry-skipped" | "expiry-failed"; runId?: string };

export interface ServiceOptions {
  socketPath: string;
  dataDir: string;
  runsDir: string;
  installId: string;
  config: () => ContainersConfig;
  docker: DockerExec;
  log: (line: string) => void;
  /** The Foundry's tools folder (it holds the step runner); default: the one next to this code. Only tests set it. */
  toolsDir?: string;
  /** The engine's hooks folder; default: `hooks` in the data folder. */
  hooksDir?: string;
  uid?: number;
  gid?: number;
  /** The length of a minute of the time limit; only tests shorten it. */
  minuteMs?: number;
  /** How long a client may take to send its request line; only tests shorten it. */
  receiveMs?: number;
  /** The wait between two tries to remove an expired container. */
  retryMs?: number;
  now?: () => number;
  onEvent?: (e: ServiceEvent) => void;
}

const TOOLS_FOLDER = fileURLToPath(new URL("../../tools", import.meta.url));
const OP_TIMEOUT_MS = 30_000;
const START_TIMEOUT_MS = 15 * 60_000;
const RECEIVE_TIMEOUT_MS = 5000;
const CLOSE_WAIT_MS = 5000;
const MAX_CONNECTIONS = 64;
const MAX_WAITING_PER_RUN = 8;
const MAX_LOG_BYTES = 256 * 1024;
const MAX_ERROR_CHARS = 500;
const EXPIRY_TRIES = 3;
const MAX_TIMER_MS = 2 ** 31 - 1;

interface RunState {
  chain: Promise<unknown>;
  waiting: number;
  timer?: NodeJS.Timeout;
  armedId?: string;
}

export interface ServiceState {
  runs: Map<string, RunState>;
  closed: boolean;
  controller: AbortController;
  inflight: Set<Promise<unknown>>;
}

export function newServiceState(): ServiceState {
  return { runs: new Map(), closed: false, controller: new AbortController(), inflight: new Set() };
}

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

function dockerError(r: DockerResult): ContainerResponse {
  return refuse(r.timedOut ? "docker did not answer in time" : `docker failed: ${r.stderr}`);
}

type Found = { kind: "found"; id: string; status: string; deadline: number | undefined } | { kind: "absent" } | { kind: "error"; response: ContainerResponse };

async function inspect(o: ServiceOptions, st: ServiceState, name: string): Promise<Found> {
  const r = await run(st, o, detailArgs(name), OP_TIMEOUT_MS);
  if (r.code !== 0 || r.timedOut) return !r.timedOut && r.stderr.includes("No such object") ? { kind: "absent" } : { kind: "error", response: dockerError(r) };
  const [id, status, label] = r.stdout.trim().split(" ");
  if (!id || !status) return { kind: "error", response: refuse("docker gave an answer that is not understood") };
  const deadline = Number.parseInt(label ?? "", 10);
  return { kind: "found", id, status, deadline: Number.isSafeInteger(deadline) ? deadline : undefined };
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
function arm(o: ServiceOptions, st: ServiceState, runId: string, name: string, id: string, deadline: number, attempt = 1): void {
  const r = runState(st, runId);
  if (r.timer) clearTimeout(r.timer);
  r.armedId = id;
  const now = o.now ?? Date.now;
  const delay = attempt === 1 ? Math.max(0, Math.min(deadline - now(), MAX_TIMER_MS)) : (o.retryMs ?? 30_000);
  const timer = setTimeout(() => {
    void enqueue(st, runId, () => expire(o, st, runId, name, id, deadline, attempt), true).catch(() => undefined);
  }, delay);
  timer.unref();
  r.timer = timer;
}

async function expire(o: ServiceOptions, st: ServiceState, runId: string, name: string, id: string, deadline: number, attempt: number): Promise<ContainerResponse> {
  if (runState(st, runId).armedId !== id) return ok(); // stopped or replaced meanwhile
  const found = await inspect(o, st, name);
  if (found.kind === "absent" || (found.kind === "found" && found.id !== id)) {
    disarm(st, runId);
    o.onEvent?.({ kind: "expiry-skipped", runId });
    return ok();
  }
  if (found.kind === "found") {
    const r = await run(st, o, stopArgs(name), OP_TIMEOUT_MS);
    if (r.code === 0 && !r.timedOut) {
      disarm(st, runId);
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
  arm(o, st, runId, name, id, deadline, attempt + 1);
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
async function giveCredentials(o: ServiceOptions, st: ServiceState, runId: string, name: string, credentials: RunCredential[] | undefined): Promise<ContainerResponse | undefined> {
  if (!credentials || credentials.length === 0) return undefined;
  const args = credentialsArgs(o.installId, runId, o.uid ?? 0, o.gid ?? 0);
  const r = await run(st, o, args, OP_TIMEOUT_MS, JSON.stringify(credentials));
  if (r.code === 0 && !r.timedOut) return undefined;
  const rm = await run(st, o, stopArgs(name), OP_TIMEOUT_MS);
  if (rm.code === 0 && !rm.timedOut) disarm(st, runId);
  o.log(`could not give the credentials to the container of run ${runId}`);
  return refuse(CREDENTIALS_FAILED);
}

async function start(o: ServiceOptions, st: ServiceState, runId: string, credentials?: RunCredential[]): Promise<ContainerResponse> {
  const name = containerName(o.installId, runId);
  const runDir = runDirOf(o.runsDir, runId);
  if (!runDir) return refuse("no such run");
  const hooksDir = o.hooksDir ?? join(o.dataDir, "hooks");
  mkdirSync(hooksDir, { recursive: true });
  const mounts = checkRunMounts({ runDir, dataDir: o.dataDir, runsDir: o.runsDir, runId, toolsDir: o.toolsDir ?? TOOLS_FOLDER, hooksDir });
  const have = await inspect(o, st, name);
  if (have.kind === "error") return have.response;
  const now = o.now ?? Date.now;
  if (have.kind === "found") {
    if (have.status === "running") {
      if (runState(st, runId).armedId !== have.id) arm(o, st, runId, name, have.id, have.deadline ?? now(), 1);
      const failed = await giveCredentials(o, st, runId, name, credentials);
      return failed ?? { ok: true, state: "running" };
    }
    disarm(st, runId);
    const rm = await run(st, o, stopArgs(name), OP_TIMEOUT_MS);
    if (rm.code !== 0 || rm.timedOut) return dockerError(rm);
  }
  const cfg = o.config();
  const deadline = now() + cfg.max_minutes * (o.minuteMs ?? 60_000);
  const args = startArgs({
    installId: o.installId,
    runId,
    image: cfg.image,
    uid: o.uid ?? 0,
    gid: o.gid ?? 0,
    limits: { memoryMb: cfg.memory_mb, cpus: cfg.cpus, maxMinutes: cfg.max_minutes },
    deadline,
    mounts,
  });
  const r = await run(st, o, args, START_TIMEOUT_MS);
  if (r.code !== 0 || r.timedOut) {
    // the outcome of `run` is not known: remove what may exist, so a retry cannot leave two or one without a deadline
    const left = await inspect(o, st, name);
    if (left.kind !== "absent") await run(st, o, stopArgs(name), OP_TIMEOUT_MS);
    return dockerError(r);
  }
  let id = r.stdout.trim().split("\n").pop() ?? "";
  if (!id) {
    const made = await inspect(o, st, name);
    id = made.kind === "found" ? made.id : "";
  }
  if (!id) return refuse("docker did not tell the id of the container");
  arm(o, st, runId, name, id, deadline);
  const failed = await giveCredentials(o, st, runId, name, credentials);
  if (failed) return failed;
  // the ids only (a fixed, checked pattern), never a value
  o.log(`started the container of run ${runId}${credentials?.length ? ` with the credentials ${credentials.map((c) => c.id).join(", ")}` : ""}`);
  o.onEvent?.({ kind: "started", runId });
  return { ok: true, state: "running" };
}

async function status(o: ServiceOptions, st: ServiceState, runId: string): Promise<ContainerResponse> {
  const found = await inspect(o, st, containerName(o.installId, runId));
  if (found.kind === "absent") return { ok: true, state: "absent" };
  if (found.kind === "error") return found.response;
  if (["running", "restarting", "paused"].includes(found.status)) return { ok: true, state: "running" };
  if (["exited", "dead", "created", "removing"].includes(found.status)) return { ok: true, state: "exited" };
  return refuse("docker gave a state that is not understood");
}

async function stop(o: ServiceOptions, st: ServiceState, runId: string): Promise<ContainerResponse> {
  const r = await run(st, o, stopArgs(containerName(o.installId, runId)), OP_TIMEOUT_MS);
  // the timer stays armed until Docker confirms the removal: a failed removal is still enforced by expiry
  if (r.code !== 0 || r.timedOut) return dockerError(r);
  disarm(st, runId);
  o.onEvent?.({ kind: "stopped", runId });
  return { ok: true, state: "stopped" };
}

async function logs(o: ServiceOptions, st: ServiceState, runId: string, lines: number): Promise<ContainerResponse> {
  const r = await run(st, o, logsArgs(containerName(o.installId, runId), lines), OP_TIMEOUT_MS);
  if (r.code !== 0 || r.timedOut) return dockerError(r);
  const text = r.stdout + r.stderr;
  return { ok: true, logs: text.length > MAX_LOG_BYTES ? text.slice(text.length - MAX_LOG_BYTES) : text };
}

/** One request line to one response. The request is checked strictly; a refusal is logged without the request. */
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
    case "start":
      return enqueue(st, req.runId, () => start(o, st, req.runId, req.credentials));
    case "stop":
      return enqueue(st, req.runId, () => stop(o, st, req.runId));
    case "status":
      return enqueue(st, req.runId, () => status(o, st, req.runId));
    case "logs":
      return enqueue(st, req.runId, () => logs(o, st, req.runId, req.lines));
    default: {
      const never: never = req;
      return never;
    }
  }
}

/** At start-up: remove this install's containers that stopped or are past their deadline; arm the timers of the others from their labels. */
async function reconcile(o: ServiceOptions, st: ServiceState): Promise<void> {
  const list = await run(st, o, listArgs(o.installId), OP_TIMEOUT_MS);
  if (list.code !== 0 || list.timedOut) throw new Error(`Cannot list the containers: ${cut(list.timedOut ? "docker did not answer in time" : list.stderr)}`);
  const prefix = `scf-${o.installId.slice(0, 12)}-`;
  const now = (o.now ?? Date.now)();
  for (const name of list.stdout.split("\n").map((l) => l.trim()).filter((l) => l.startsWith(prefix))) {
    const runId = name.slice(prefix.length);
    const found = await inspect(o, st, name);
    if (found.kind === "absent") continue;
    if (found.kind === "error") throw new Error("Cannot read a container");
    if (found.status === "running") {
      // the deadline of the label stays; one that is past (or missing) makes the timer fire at once and remove it, with retries
      arm(o, st, runId, name, found.id, found.deadline ?? now);
    } else {
      const rm = await run(st, o, stopArgs(name), OP_TIMEOUT_MS);
      if (rm.code !== 0) o.log(`could not remove the stopped container of run ${runId}`);
    }
  }
}

function serve(server: Server, o: ServiceOptions, st: ServiceState, sockets: Set<Socket>): void {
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
    socket.on("data", (chunk: string) => {
      if (handled) return;
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl >= 0) answer(buf.slice(0, Math.min(nl, MAX_REQUEST_BYTES + 1)));
      else if (buf.length > MAX_REQUEST_BYTES) answer(buf.slice(0, MAX_REQUEST_BYTES + 1));
    });
    socket.on("end", () => {
      if (!handled && buf.length > 0) answer(buf.slice(0, MAX_REQUEST_BYTES + 1));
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
  let ino: number | undefined;
  let closed: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closed ??= (async () => {
      st.closed = true;
      for (const r of st.runs.values()) if (r.timer) clearTimeout(r.timer);
      for (const s of sockets) s.destroy();
      const putBack = shelterForeignSocket(o.socketPath, ino);
      await new Promise<void>((resolve) => (server.listening ? server.close(() => resolve()) : resolve()));
      putBack();
      let wait: NodeJS.Timeout | undefined;
      await Promise.race([Promise.allSettled([...st.inflight]), new Promise<void>((resolve) => (wait = setTimeout(resolve, CLOSE_WAIT_MS)))]);
      clearTimeout(wait);
      st.controller.abort();
      removeOwnSocket(o.socketPath, ino);
      releaseLock();
    })();
    return closed;
  };
  try {
    await clearStaleSocket(o.socketPath);
    // start-up first: no request is served until the containers are reconciled (they share the per-run state)
    await reconcile(o, st);
    serve(server, o, st, sockets);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(o.socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
    server.on("error", (e) => o.log(`socket error: ${e.message}`));
    ino = socketInode(o.socketPath);
    chmodSync(o.socketPath, 0o600);
  } catch (e) {
    await close();
    throw e;
  }
  return { close };
}

export interface CommandDeps {
  env?: NodeJS.ProcessEnv;
  platform?: string;
  uid?: number;
  gid?: number;
  home?: string;
  docker?: DockerExec;
}

/** `scf containers`: runs the service in the foreground until SIGINT or SIGTERM. */
export async function containersCommand(args: string[], io: { out(s: string): void }, deps?: CommandDeps): Promise<number> {
  const d = deps ?? {};
  if (args.length > 0) {
    io.out("Usage: scf containers");
    return 2;
  }
  if (inContainer(d.env ?? process.env)) {
    io.out("The container service needs a server that runs on the host. It is not available when the Foundry runs in its own container (Compose).");
    return 1;
  }
  if ((d.platform ?? process.platform) === "win32") {
    io.out("The container service is not available on Windows.");
    return 1;
  }
  const uid = d.uid ?? process.getuid?.();
  if (uid === undefined || uid === 0) {
    io.out("The container service must not run as root.");
    return 1;
  }
  const home = d.home ?? factoryHome();
  const install = ensureInstall(home);
  if (!install) {
    io.out("The install record of this data folder cannot be read or written, so the container service does not start.");
    return 1;
  }
  const log = (line: string): void => io.out(`${new Date().toISOString()} ${line}`);
  try {
    const service = await startContainerService({
      socketPath: containersSocket(home),
      dataDir: home,
      runsDir: join(home, "runs"),
      installId: install.id,
      config: () => loadConfig().containers,
      docker: d.docker ?? dockerExec("docker"),
      log,
      uid,
      gid: d.gid ?? process.getgid?.() ?? uid,
    });
    io.out(`The container service is listening on ${containersSocket(home)}`);
    await new Promise<void>((resolve) => {
      const done = (): void => resolve();
      process.once("SIGINT", done);
      process.once("SIGTERM", done);
    });
    await service.close();
    io.out(`The container service stopped. Containers keep running (folder ${dirname(containersSocket(home))}).`);
    return 0;
  } catch (e) {
    io.out(`The container service did not start: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}
