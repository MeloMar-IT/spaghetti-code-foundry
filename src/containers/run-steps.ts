import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, posix, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "../config.js";
import { engineHooksDir } from "../engine/guards.js";
import { heldWorkspace } from "../engine/isolation.js";
import { packageCacheEnv } from "../engine/os-sandbox.js";
import type { RunSummary } from "../engine/state.js";
import { KNOWN_KEY_VARS } from "../agents/targets.js";
import { HOME_IN_CONTAINER, MOUNTS } from "./args.js";
import { containerRequest } from "./client.js";
import { hideValueSource } from "../credentials/redact.js";
import type { ContainerRequest, ContainerResponse, RunCredential } from "./requests.js";

/** The credential values of the runs of this process, per run id: hidden in every log and output while the run lasts (#1452). */
const heldCredentials = new Map<string, readonly string[]>();

/** Hides the values of a run's credentials until `releaseRunCredentials`. */
export function holdRunCredentials(runId: string, credentials: readonly RunCredential[]): void {
  if (credentials.length === 0) return;
  heldCredentials.set(runId, credentials.map((c) => c.value));
  hideValueSource("run-container-credentials", () => [...heldCredentials.values()].flat());
}

export function releaseRunCredentials(runId: string): void {
  heldCredentials.delete(runId);
}

/**
 * The steps of a run in its run container (#1451): the lifecycle (start before the first step, stop when the run ends or waits),
 * the step request the server writes, and the relay that the server starts for each step (see tools/containers/step-runner.mjs).
 */

export const RUN_CONTAINER_HINT = "start `scf containers` on this computer (and restart it after an upgrade)";
export const OWN_IMAGE_IN_RUN_CONTAINER = "this step has its own Docker image, which a run container cannot use; remove sandbox.docker_image for the step or turn containers.runs off";
/** 2 (#1452): a request may hold references to the run's credentials. The step runner has the same number as its protocol. */
export const REQUEST_VERSION = 2;
export const RUNNER_PROTOCOL = 2;
/** The most a request file may hold (the prompt of an agent step is in it). */
export const MAX_STEP_REQUEST_BYTES = 16 * 1024 * 1024;
const READY_WAIT_MS = 20_000;
const POLL_MS = 100;
const MAX_STARTS = 50;
export const CONTAINER_PATH = "/usr/local/bin:/usr/bin:/bin";
/** Variables of the server that a step in a container still gets (locale, time zone, terminal). */
const PASSED_VARS = ["LANG", "LC_ALL", "LC_CTYPE", "TZ", "TERM"] as const;
const TOOLS_FOLDER = fileURLToPath(new URL("../../tools", import.meta.url));
export const RELAY_SCRIPT = join(TOOLS_FOLDER, "containers", "step-runner.mjs");

export const runContainersOn = (config: Pick<Config, "containers">): boolean => config.containers.runs === "on";

/** What the engine needs of the container service. The server's own client talks to the socket; tests give another. */
export interface ContainerClient {
  request(req: ContainerRequest, o?: { signal?: AbortSignal; timeoutMs?: number }): Promise<ContainerResponse>;
}

export const socketClient = (socketPath: string): ContainerClient => ({ request: (req, o) => containerRequest(socketPath, req, o) });

/** One run container as the steps see it: the folders of the exchange and the folders that are mapped into it. */
export interface StepContainer {
  readonly runId: string;
  /** The run folder on the server: a step may use only its workspace and the folders mapped here. */
  readonly runDir: string;
  /** The request folder on the server (the container mounts it read-only). */
  readonly requestsDir: string;
  /** The result folder on the server (the container writes there). */
  readonly resultsDir: string;
  /** The folders that the container sees, as the paths a step knows them by and the paths in the container. */
  readonly roots: readonly { host: string; target: string }[];
  readonly relayScript: string;
  /**
   * The run's credentials: value -> id. A step's environment value that equals one is not written to the request file;
   * the request names the id and the step runner fills the value in. A Map, so a stray JSON.stringify shows `{}`.
   */
  readonly credentialRefs?: ReadonlyMap<string, string>;
  /** The variables that hold a provider key: a value of one of them that is not a reference is refused (default: the known ones). */
  readonly keyVars?: readonly string[];
  /** "name": a program given by a path outside the mapped folders is started by its file name (it is the one of the image). "keep": as given (tests). */
  readonly commands: "name" | "keep";
  /** The container has a Docker of its own (#1240): steps get `FACTORY_RUN_DOCKER=on` and its socket. */
  readonly docker?: boolean;
}

/** Where the run's own Docker listens inside the container (tools/containers/run-docker.mjs has the same path). */
export const RUN_DOCKER_SOCKET = "/tmp/scf-docker/docker.sock";

/** Why this run cannot run in a container (the run fails before its first step), or undefined. */
export function containerRunRefusal(s: Pick<RunSummary, "workspace" | "flowDef" | "workdir" | "runDir">): string | undefined {
  if (heldWorkspace(s.workspace)) return "a team's run cannot run in a run container yet; turn containers.runs off to run it";
  const mode = s.flowDef?.workspace;
  if (mode !== "empty") return `a flow with workspace "${mode ?? "?"}" cannot run in a run container yet (only "empty" can); turn containers.runs off to run it`;
  const ws = resolve(s.runDir, "workspace");
  if (!s.workdir || (resolve(s.workdir) !== ws && !resolve(s.workdir).startsWith(ws + sep))) return "the folder of this run is not inside its workspace, so it cannot run in a run container";
  return undefined;
}

/** The default of `containers.image` in config.ts. It has none of the tools a run needs, so runs refuse it. */
export const DEFAULT_CONTAINER_IMAGE = "node:22-slim";
/** The folders of a run that the container does not have yet (later #1238 parts): a step that names one is refused, not run without it. */
const UNMAPPED_RUN_FOLDERS = ["home", "sign-in"] as const;

/** Why runs cannot start in a container with this image setting, or undefined. */
export function containerImageRefusal(c: Pick<Config["containers"], "image" | "runs">): string | undefined {
  if (c.runs !== "on" || c.image !== DEFAULT_CONTAINER_IMAGE) return undefined;
  return "containers.image is still the default, which has no Claude, Codex, git or gh; set it to the Foundry server image before turning containers.runs on";
}

/** Why a step cannot run in a run container, or undefined: a shell step with its own Docker image (the host's Docker is not there). */
export function containerStepRefusal(step: { type: string; sandbox?: boolean }, image: string | undefined, inContainer: boolean): string | undefined {
  return inContainer && step.type === "shell" && step.sandbox && image ? OWN_IMAGE_IN_RUN_CONTAINER : undefined;
}

function unmappedRunFolder(c: StepContainer, value: string): boolean {
  return UNMAPPED_RUN_FOLDERS.some((f) => {
    const p = join(c.runDir, f);
    return value === p || value.startsWith(p + sep);
  });
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export interface StartDeps {
  client: ContainerClient;
  summary: Pick<RunSummary, "runId" | "runDir" | "containerStarts">;
  signal?: AbortSignal;
  log: (line: string) => void;
  /** The wait for the step runner (default 20 s) and the pause between looks; only tests shorten them. */
  readyMs?: number;
  pollMs?: number;
  /** Tests that run the step runner on this machine keep the program paths as given. */
  commands?: "name" | "keep";
  /** Folders of the tools and the hooks as the steps know them (default: the engine's own). */
  toolsDir?: string;
  hooksDir?: string;
  /** The credentials the container gets with its start (#1452); steps get them by reference. */
  credentials?: RunCredential[];
  /** The provider key variables of the config (see StepContainer.keyVars). */
  keyVars?: readonly string[];
  /** The repository may use Docker for tests (#1240): the container gets a Docker of its own. */
  docker?: boolean;
}

const box = (runDir: string): string => join(runDir, "container");

function removeBox(runDir: string): void {
  rmSync(box(runDir), { recursive: true, force: true }); // does not follow links
}

/** Asks the service to remove the container, and whether it is gone: `status` first, then `stop`. Never throws. */
async function removeContainer(client: ContainerClient, runId: string): Promise<{ gone: boolean; why: string }> {
  let why = "";
  try {
    const s = await client.request({ op: "status", runId });
    if (s.ok && s.state === "absent") return { gone: true, why };
    if (!s.ok) why = s.error;
  } catch (e) {
    why = message(e);
  }
  try {
    const r = await client.request({ op: "stop", runId });
    if (r.ok) return { gone: true, why };
    why = r.error;
  } catch (e) {
    why = message(e);
  }
  return { gone: false, why };
}

/** A plain file of at most `max` bytes that the container wrote, or undefined. Links, pipes and other things are not read. */
function readSmall(dir: string, name: string, max: number): string | undefined {
  try {
    const d = lstatSync(dir);
    if (!d.isDirectory() || d.isSymbolicLink()) return undefined;
    const file = join(dir, name);
    const st = lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) return undefined;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const fst = fstatSync(fd);
      if (!fst.isFile() || fst.ino !== st.ino || fst.dev !== st.dev) return undefined;
      const buf = Buffer.alloc(Math.min(max, fst.size));
      const n = readSync(fd, buf, 0, buf.length, 0);
      return buf.subarray(0, n).toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolveSleep) => {
    const t = setTimeout(done, ms);
    function done(): void {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolveSleep();
    }
    signal?.addEventListener("abort", done, { once: true });
  });

/**
 * Starts the container of a run, with its exchange folders, and waits until the step runner in it is ready. A container that a
 * crashed process left behind is removed first. When the start fails, is cancelled or loses its answer, the service may have started
 * the container anyway: it is asked for its status and told to stop before this throws. Records the start time in the run.
 */
export async function startRunContainer(d: StartDeps): Promise<StepContainer> {
  const { client, summary } = d;
  const runDir = summary.runDir;
  const fail = (what: string): Error => new Error(`${what}; ${RUN_CONTAINER_HINT}`);
  // a container of an earlier process: confirmed gone before its files are deleted and a new one is made
  try {
    const s = await client.request({ op: "status", runId: summary.runId }, { signal: d.signal });
    if (!s.ok) throw new Error(s.error);
    if (s.state !== "absent") {
      const r = await client.request({ op: "stop", runId: summary.runId }, { signal: d.signal });
      if (!r.ok) throw new Error(r.error);
      d.log("· removed the run container that an earlier process left behind");
    }
  } catch (e) {
    throw fail(`the run container service did not answer: ${message(e)}`);
  }
  removeBox(runDir);
  const requestsDir = join(box(runDir), "requests");
  const resultsDir = join(box(runDir), "results");
  mkdirSync(requestsDir, { recursive: true, mode: 0o700 });
  mkdirSync(resultsDir, { recursive: true, mode: 0o700 });
  const began = Date.now();
  const undo = async (): Promise<void> => {
    const { gone } = await removeContainer(client, summary.runId);
    if (gone) removeBox(runDir);
  };
  try {
    const r = await client.request({ op: "start", runId: summary.runId, ...(d.credentials?.length ? { credentials: d.credentials } : {}), ...(d.docker ? { docker: true as const } : {}) }, { signal: d.signal });
    if (!r.ok) throw new Error(r.error);
  } catch (e) {
    await undo();
    if (d.signal?.aborted) throw new Error("cancelled while the run container started");
    throw fail(`the run container could not be started: ${message(e)}`);
  }
  // the step runner writes `ready` first thing; an old service would start a container without it
  // counted from the answer of the start: an image pull may take minutes, and the runner gets its full wait after it
  const readyBy = Date.now() + (d.readyMs ?? READY_WAIT_MS);
  let ready: string | undefined;
  while (!d.signal?.aborted) {
    ready = readSmall(resultsDir, "ready", 256);
    if (ready !== undefined || Date.now() >= readyBy) break;
    await sleep(d.pollMs ?? POLL_MS, d.signal);
  }
  if (d.signal?.aborted) {
    await undo();
    throw new Error("cancelled while the run container started");
  }
  let protocol: unknown;
  try {
    protocol = (JSON.parse(ready ?? "null") as { protocol?: unknown } | null)?.protocol;
  } catch {
    protocol = undefined;
  }
  if (protocol !== RUNNER_PROTOCOL) {
    await undo();
    throw fail(ready === undefined ? "the step runner in the run container did not start in time" : "the step runner in the run container is of another version");
  }
  const ms = Date.now() - began;
  summary.containerStarts = [...(summary.containerStarts ?? []), { at: new Date(began).toISOString(), ms }].slice(-MAX_STARTS);
  d.log(`· run container started in ${ms} ms`);
  const hooks = d.hooksDir ?? engineHooksDir();
  const tools = d.toolsDir ?? TOOLS_FOLDER;
  const workspace = join(runDir, "workspace");
  const hosts = (p: string): string[] => {
    let real = p;
    try {
      real = realpathSync(p);
    } catch {
      // not there: the given path only
    }
    return [...new Set([p, real])];
  };
  return {
    runId: summary.runId,
    runDir,
    requestsDir,
    resultsDir,
    roots: [
      ...hosts(workspace).map((host) => ({ host, target: MOUNTS.workspace.target })),
      ...hosts(tools).map((host) => ({ host, target: MOUNTS.tools.target })),
      ...hosts(hooks).map((host) => ({ host, target: MOUNTS.hooks.target })),
    ],
    relayScript: join(tools, "containers", "step-runner.mjs"),
    credentialRefs: new Map((d.credentials ?? []).map((c) => [c.value, c.id])),
    keyVars: d.keyVars ?? KNOWN_KEY_VARS,
    commands: d.commands ?? "name",
    docker: d.docker === true,
  };
}

/**
 * Removes the container of the run and, once the service confirms it is gone, the exchange folders (they may hold a request
 * with a step's secrets). Never throws: a container that cannot be removed is logged and its folder stays; the service removes it
 * when its time is up.
 */
export async function stopRunContainer(d: { client: ContainerClient; summary: Pick<RunSummary, "runId" | "runDir">; log: (line: string) => void }): Promise<void> {
  releaseRunCredentials(d.summary.runId);
  let why = "";
  let gone = false;
  try {
    const r = await d.client.request({ op: "stop", runId: d.summary.runId });
    gone = r.ok;
    if (!r.ok) why = r.error;
  } catch (e) {
    why = message(e);
  }
  if (!gone) ({ gone } = await removeContainer(d.client, d.summary.runId));
  if (!gone) {
    d.log(`! the run container could not be removed (${why || "unknown reason"}); the container service removes it when its time is up`);
    return;
  }
  try {
    removeBox(d.summary.runDir);
  } catch (e) {
    d.log(`! the container folder of the run could not be removed: ${message(e)}`);
  }
}

// ── the step request ──

export interface StepRequestInput {
  cmd: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin: string;
}

const escapeRegExp = (s: string): string => s.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

/** Replaces every folder of the server that the container sees by its place in the container (also inside longer text). */
function mapText(c: StepContainer, text: string): string {
  let out = text;
  for (const r of [...c.roots].sort((a, b) => b.host.length - a.host.length)) out = out.replace(new RegExp(`${escapeRegExp(r.host)}(?![\\w-]|\\.[\\w-])`, "g"), r.target);
  return out;
}

function mapCwd(c: StepContainer, cwd: string): string {
  const abs = resolve(cwd);
  for (const r of c.roots) {
    if (r.target !== MOUNTS.workspace.target) continue;
    if (abs === r.host) return r.target;
    if (abs.startsWith(r.host + sep)) return r.target + abs.slice(r.host.length);
  }
  throw new Error("the step's folder is outside the workspace of the run, so it cannot run in the run container");
}

const SYSTEM_PATH = /^\/(?:bin|sbin|usr|opt)\//;

/** The request of one step: paths mapped into the container, and an environment of the step's own variables only. */
export function stepRequest(c: StepContainer, id: string, o: StepRequestInput): Record<string, unknown> {
  if (Object.values(o.env).some((v) => v !== undefined && unmappedRunFolder(c, v))) {
    throw new Error("this step needs a folder of the run that a run container does not have yet; turn containers.runs off to run it");
  }
  const env: Record<string, string> = {};
  for (const k of PASSED_VARS) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  // a value that is one of the run's credentials is never written: the request names its id, the runner fills it in
  const credentials: Record<string, string> = {};
  const keyVars = c.keyVars ?? KNOWN_KEY_VARS;
  for (const [k, v] of Object.entries(o.env)) {
    if (v === undefined) continue;
    const ref = c.credentialRefs?.get(v);
    if (ref !== undefined) credentials[k] = ref;
    // a sign-in that was not given to the container (it changed during the run, e.g. a rotated AI account): it would reach the
    // host's request file and no output mask, so the step is refused instead
    else if (keyVars.includes(k)) throw new Error(`the sign-in in ${k} was not given to the run container when the run started; the step cannot run in the run container`);
    else env[k] = mapText(c, v);
  }
  Object.assign(env, packageCacheEnv(MOUNTS.runCache.target, env.MAVEN_OPTS, posix.join));
  // set after the step's own variables: a flow cannot turn Docker on, or point at another one
  delete env.DOCKER_HOST;
  env.FACTORY_RUN_DOCKER = c.docker ? "on" : "off";
  if (c.docker) {
    env.DOCKER_HOST = `unix://${RUN_DOCKER_SOCKET}`;
    env.TESTCONTAINERS_RYUK_DISABLED = "true";
  }
  env.HOME = HOME_IN_CONTAINER;
  env.PATH = CONTAINER_PATH;
  env.TMPDIR = "/tmp";
  let cmd = mapText(c, o.cmd);
  if (c.commands === "name" && cmd.startsWith("/") && !cmd.startsWith("/work/") && !cmd.startsWith("/scf/") && !SYSTEM_PATH.test(cmd)) cmd = basename(cmd);
  return { v: REQUEST_VERSION, id, cmd, args: o.args.map((a) => mapText(c, a)), cwd: mapCwd(c, o.cwd), env, stdin: mapText(c, o.stdin), ...(Object.keys(credentials).length > 0 ? { credentials } : {}) };
}

/** Writes the request (mode 0600, temp file then rename) and returns its id. The relay removes it when the step has started. */
export function writeStepRequest(c: StepContainer, o: StepRequestInput): string {
  const id = randomBytes(16).toString("hex");
  const text = JSON.stringify(stepRequest(c, id, o));
  if (text.length > MAX_STEP_REQUEST_BYTES) throw new Error("the request of the step is too large for the run container");
  const file = join(c.requestsDir, `${id}.json`);
  const tmp = join(c.requestsDir, `${id}.tmp`);
  try {
    writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return id;
}

/** The process the server starts for a step: the relay. It has no environment of its own. */
export function relayTarget(c: StepContainer, id: string): { cmd: string; args: string[] } {
  return { cmd: process.execPath, args: [c.relayScript, "relay", c.requestsDir, c.resultsDir, id] };
}
