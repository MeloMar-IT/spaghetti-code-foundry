import { inContainer } from "../platform/setup.js";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, posix, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "../config.js";
import { CONTEXT_SOURCES_DIR } from "../context/version.js";
import { engineHooksDir } from "../engine/guards.js";
import { heldWorkspace } from "../engine/isolation.js";
import { packageCacheEnv } from "../engine/os-sandbox.js";
import type { RunSummary } from "../engine/state.js";
import { KNOWN_KEY_VARS } from "../agents/targets.js";
import { proxyEnv } from "../engine/egress.js";
import { EGRESS_ALIAS, EGRESS_PORT, HOME_IN_CONTAINER, MOUNTS, GITHUB_BOX } from "./args.js";
import { containerRequest } from "./client.js";
import { ACCEPTED_ENV, ACCEPTED_IN_CONTAINER, APPROVED_ENV, APPROVED_IN_CONTAINER, giveAcceptedFindings, giveGateApproval, giveMergeApproval, MERGE_APPROVAL_ENV, MERGE_APPROVAL_IN_CONTAINER, takeGateFiles } from "./accepted-files.js";
import { CONTEXT_IN_CONTAINER } from "./context-files.js";
import type { DependencyFolder } from "./deps-volume.js";
import { HEARTBEAT_STALE_MS, forgetRunHeartbeat, readHeartbeat, readSmall, sharingStopped, watchRunHeartbeat } from "./heartbeats.js";
import { giveRunFiles, loadState, prepareRunFiles, takeRunFiles, type RunFilesState } from "./run-files.js";
import { hideValueSource } from "../credentials/redact.js";
import { KeptStepUnknownError, keptStepGone, type StepKeeper } from "./kept-steps.js";
import { IMAGE_MISSING_ERROR, TOOL_MISSING_ERROR, TOOLS_UNCHECKED, VERSION_MISMATCH_ERROR, releaseVersion, shortImageId } from "./run-image.js";
import { IMAGE_NOT_ALLOWED_ERROR, IMAGE_NOT_ON_BASE_ERROR, baseLine } from "./repo-run-image.js";
import { STEP_LOST_ERROR, type ContainerRequest, type ContainerResponse, type ContainerTarget, type RunImage, type RunCredential, type RunTool, type StepState } from "./requests.js";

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
/** 3 (#1466): the exit code of a step comes from Docker through the container service (`exec`, `step`, `cancel`). The step runner has the same number as its protocol. */
export const REQUEST_VERSION = 3;
export const RUNNER_PROTOCOL = 3;
/** The exit code of a step that could not be run or followed (the same as the relay's own). */
export const RELAY_FAILED = 125;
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

export const socketClient = (socketPath: ContainerTarget): ContainerClient => ({ request: (req, o) => containerRequest(socketPath, req, o) });

/**
 * The connector relay of one step (#2126): a small server the step runner starts inside the container, on 127.0.0.1. It writes the
 * agent's MCP calls as files into the results folder and reads the answers from the requests folder (see src/connectors/container-bridge.ts).
 * It holds no secret, no broker token and no address of the server.
 */
export interface ConnectorRelaySpec {
  /** 32 hex characters: the subfolder `connector-<dir>` in both exchange folders. */
  readonly dir: string;
  /** The port on 127.0.0.1 inside the container. */
  readonly port: number;
  /** A random path segment: the relay serves only `/<path>/<connector id>`. */
  readonly path: string;
  /** The connectors the relay serves. */
  readonly connectors: readonly string[];
}

/** Whether a step keeps running through a restart of the server (#1467). A Claude step with connectors does not: its broker routes and bridge die with the process (#2126). */
export function keepsThroughRestart(step: { type: string; connectors?: readonly string[] }, top: boolean): boolean {
  if (!top) return false;
  if (step.type === "shell") return true;
  return step.type === "claude" && !(step.connectors && step.connectors.length > 0);
}

/** One run container as the steps see it: the folders of the exchange and the folders that are mapped into it. */
/** Whether a shell step runs the tests: its command goes through the test slot (`tools/test-slot`), as every test step of the built-in flows does. */
export const runsTests = (step: { type: string; run?: string }): boolean => step.type === "shell" && typeof step.run === "string" && step.run.includes("test-slot");

/**
 * Runs `fn` with the container at its test processor limit (`containers.test_cpus`) when `tests` is true, and puts the base limit back
 * when it ends, however it ends. A limit that cannot be changed never fails the step: it is said in the log and the step goes on.
 */
export async function withTestLimits<T>(container: Pick<StepContainer, "runId" | "client"> | undefined, tests: boolean, log: (line: string) => void, fn: () => Promise<T>): Promise<T> {
  if (!container || !tests) return fn();
  const set = async (mode: "base" | "test"): Promise<void> => {
    try {
      const r = await container.client.request({ op: "limits", runId: container.runId, mode });
      if (!r.ok) log(`    · the processor limit of the run container was not changed (${mode}): ${r.error}`);
    } catch {
      log(`    · the processor limit of the run container was not changed (${mode})`);
    }
  };
  await set("test");
  try {
    return await fn();
  } finally {
    await set("base");
  }
}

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
  /** The container service: it runs the steps, and tells the exit code that Docker reported (#1466). */
  readonly client: ContainerClient;
  /**
   * How often a step's state and the container's state are asked, how long the service may stay silent, and how long the last look
   * waits for Docker's code. `stale`, `sample`, `hold` and `every` are the waits around a stopped heartbeat (heartbeats.ts).
   * Only tests shorten them.
   */
  readonly pollMs?: { step?: number; status?: number; lost?: number; final?: number; stale?: number; sample?: number; hold?: number; every?: number };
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
  /** The run's egress proxy as the container reaches it (#1468): every step gets the proxy variables for it. */
  readonly proxy?: { readonly host: string; readonly port: number };
  /** The step that may go on through a restart of the server (#1467); set by the engine for a run that has the container. */
  readonly restart?: StepKeeper;
  /**
   * Set for one Codex step (#1511): the runner in the container makes a clean Codex folder in the container's own home before the
   * session and removes the sign-in after it. `push` is whether the session may push (no command rule then). No folder of the run
   * on the server is involved.
   */
  readonly codexHome?: { readonly push: boolean };
  /** Set for one step that loads connectors (#2126): the runner starts the relay before the step and stops it after. */
  readonly connectorRelay?: ConnectorRelaySpec;
  /**
   * The container was started by this process, so its tools folder has the connector relay (#2126). A container kept from before a
   * restart has the older mount: it is not given a relay, and a connector step is refused there.
   */
  readonly relayCapable?: boolean;
  /** What the run folder and `<run>/files` looked like when they were last made the same (#1522). */
  readonly files?: RunFilesState;
  /** The GitHub container (#1522): the step's request gets no AI sign-in, and the service starts it there. */
  readonly github?: boolean;
  /** The dependency folders that are volumes of this container (#1573). Undefined: its image has no such volumes. */
  readonly deps?: readonly DependencyFolder[];
}

/** The clean Codex folder of a Codex step in a run container (the runner has the same path). */
export const CODEX_HOME_IN_CONTAINER = posix.join(HOME_IN_CONTAINER, ".codex");

/** Where the run's own Docker listens inside the container (tools/containers/run-docker.mjs has the same path). */
export const RUN_DOCKER_SOCKET = "/tmp/scf-docker/docker.sock";

/** Why this run cannot run in a container (the run fails before its first step), or undefined. */
export function containerRunRefusal(s: Pick<RunSummary, "workspace" | "flowDef" | "workdir" | "runDir">, serverInContainer = inContainer()): string | undefined {
  if (heldWorkspace(s.workspace)) {
    // A server in Docker has no sandbox of its own, so turning run containers off would only be refused again.
    return serverInContainer
      ? "a team's run does not work yet in a Foundry that runs in Docker; use a Foundry installed on a Mac or on a Linux machine"
      : "a team's run cannot run in a run container yet; turn containers.runs off to run it";
  }
  const mode = s.flowDef?.workspace;
  if (mode !== "empty") return `a flow with workspace "${mode ?? "?"}" cannot run in a run container yet (only "empty" can); turn containers.runs off to run it`;
  const ws = resolve(s.runDir, "workspace");
  if (!s.workdir || (resolve(s.workdir) !== ws && !resolve(s.workdir).startsWith(ws + sep))) return "the folder of this run is not inside its workspace, so it cannot run in a run container";
  return undefined;
}

export { containerImageRefusal, DEFAULT_CONTAINER_IMAGE } from "./run-image.js";
/** The folders of a run that the container does not have: a step that names one is refused, not run without it. A Codex step gets its folder from the runner (#1511), not from here. */
const UNMAPPED_RUN_FOLDERS = ["home", "sign-in"] as const;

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
  summary: Pick<RunSummary, "runId" | "runDir" | "containerStarts" | "containerStep" | "containerImage">;
  signal?: AbortSignal;
  log: (line: string) => void;
  /** The wait for the step runner (default 20 s) and the pause between looks; only tests shorten them. */
  readyMs?: number;
  pollMs?: number;
  /** Only tests shorten the other waits of the container (see StepContainer.pollMs). */
  waits?: StepContainer["pollMs"];
  /** Saves the run record (#1462): called as soon as the service has named the image of a new container. */
  save?: () => void;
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
  /** The hosts the run's proxy lets through (#1468); sent with the start. Without it the proxy allows nothing. */
  hosts?: string[];
  /** The tools the run needs (#1465); the service checks that the run image has them. */
  tools?: readonly RunTool[];
  /** The run image the run's repository names as its own (#1464), by its digest; the service uses it only when an administrator allowed it. */
  repoImage?: string;
  /** The dependency folders that should be volumes (#1573); `[]` only asks whether the image can have them. */
  deps?: readonly DependencyFolder[];
  /** Called with the image and the base version the service found on it (#1464); the engine records it on the repository for that image only. */
  onImageBase?: (ref: string, version: string) => void;
  /** The step that the resumed run starts at, and the keeper of the step in flight (#1467): a step kept through a restart is reused. */
  resumeAt?: string;
  keeper?: StepKeeper;
  /** The window and the pause of the questions that decide whether the kept step is still there; only tests shorten them. */
  keptWait?: { windowMs?: number; stepMs?: number };
}

const box = (runDir: string): string => join(runDir, "container");

// `container` goes last: a removal that stops halfway leaves the folder every version looks for (#1624)
function removeBox(runDir: string): void {
  rmSync(join(runDir, GITHUB_BOX), { recursive: true, force: true }); // does not follow links
  rmSync(box(runDir), { recursive: true, force: true });
}

/** Whether a run still has one of its exchange folders. */
export function hasRunContainerFolder(runDir: string): boolean {
  return existsSync(box(runDir)) || existsSync(join(runDir, GITHUB_BOX));
}

/**
 * Removes the exchange folders of a run. Only for a container the service has confirmed is gone. A caller that must be
 * sure checks `hasRunContainerFolder` and tries again.
 */
export function removeRunContainerFolder(runDir: string): void {
  removeBox(runDir);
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
  // a step that went on through a restart (#1467): its container is reused only when it still runs and the service knows the step
  const keptStep = summary.containerStep;
  let reuse = false;
  if (keptStep) {
    const gone = d.keeper ? await keptStepGone(client, summary.runId, keptStep, d.resumeAt, d.signal, d.keptWait) : { why: "the run has no keeper for it" };
    reuse = gone === undefined;
    // no confirmed answer: the container may still run the step, so nothing is removed and the record stays for the next resume
    if (gone?.unknown) throw new KeptStepUnknownError(`the step "${keptStep.stepId}" that went on through the restart could not be looked up (${gone.why}); the run container is left as it is, resume the run again`);
    if (gone) {
      d.log(`· the step "${keptStep.stepId}" runs again: ${gone.why}`);
      delete summary.containerStep;
    }
  }
  // a container of an earlier process: confirmed gone before its files are deleted and a new one is made
  if (!reuse) {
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
  }
  const requestsDir = join(box(runDir), "requests");
  const resultsDir = join(box(runDir), "results");
  mkdirSync(requestsDir, { recursive: true, mode: 0o700 });
  mkdirSync(resultsDir, { recursive: true, mode: 0o700 });
  prepareRunFiles(runDir);
  const began = Date.now();
  const undo = async (): Promise<void> => {
    delete summary.containerStep;
    const { gone } = await removeContainer(client, summary.runId);
    if (gone) removeBox(runDir);
  };
  let image: RunImage | undefined;
  let imageGone: RunImage | undefined;
  let imageBase: { ref: string; version: string } | undefined;
  let deps: readonly DependencyFolder[] | undefined;
  try {
    const serverVersion = releaseVersion();
    const r = await client.request({ op: "start", runId: summary.runId, ...(serverVersion ? { serverVersion } : {}), ...(d.credentials?.length ? { credentials: d.credentials } : {}), ...(d.docker ? { docker: true as const } : {}), ...(d.hosts ? { hosts: d.hosts } : {}), ...(d.tools?.length ? { tools: [...d.tools] } : {}), ...(d.repoImage ? { repoImage: d.repoImage } : {}), ...(d.deps ? { deps: [...d.deps] } : {}) }, { signal: d.signal });
    if (!r.ok) throw new Error(r.error);
    image = r.image;
    imageGone = r.imageGone;
    imageBase = r.imageBase;
    deps = r.deps;
  } catch (e) {
    await undo();
    if (d.signal?.aborted) throw new Error("cancelled while the run container started");
    // the image is missing or the service is of another version: the text says what to do, not "start the service"
    if ([IMAGE_MISSING_ERROR, VERSION_MISMATCH_ERROR, TOOL_MISSING_ERROR, TOOLS_UNCHECKED, IMAGE_NOT_ALLOWED_ERROR, IMAGE_NOT_ON_BASE_ERROR].some((p) => message(e).startsWith(p))) throw new Error(message(e));
    throw fail(`the run container could not be started: ${message(e)}`);
  }
  // #1462: the image is saved before the wait for the step runner, so a stop or a crash during that wait keeps the pin of the run
  if (image) {
    summary.containerImage = image;
    try {
      d.save?.();
    } catch (e) {
      await undo(); // a container that is not saved must not stay: a later start could not keep its image
      throw e;
    }
  } else if (imageGone) delete summary.containerImage;
  // #1464: the base of the image the service read it from (a run's pin may be another image than the repository names now):
  // reported in the log whatever the setting is now, and recorded only for that image (the callback checks it)
  if (imageBase) {
    const line = baseLine(imageBase.ref, imageBase.version, releaseVersion());
    if (line) d.log(line);
    try {
      d.onImageBase?.(imageBase.ref, imageBase.version);
    } catch (e) {
      d.log(`! the base of the run image could not be recorded on the repository: ${message(e)}`);
    }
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
  if (reuse && keptStep) d.log(`· run container kept from before the restart: step "${keptStep.stepId}" went on in it`);
  else {
    summary.containerStarts = [...(summary.containerStarts ?? []), { at: new Date(began).toISOString(), ms }].slice(-MAX_STARTS);
    if (imageGone) d.log(`! the image this run started with is gone: ${imageGone.ref} (${shortImageId(imageGone.id)}); the run uses the current image${image ? ` ${image.ref}` : ""}`);
    d.log(`· run container started in ${ms} ms${image ? ` with the image ${image.ref} (${shortImageId(image.id)})` : ""}`);
  }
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
  watchRunHeartbeat(summary.runId, resultsDir);
  return {
    runId: summary.runId,
    runDir,
    requestsDir,
    resultsDir,
    roots: [
      ...hosts(workspace).map((host) => ({ host, target: MOUNTS.workspace.target })),
      ...hosts(tools).map((host) => ({ host, target: MOUNTS.tools.target })),
      ...hosts(hooks).map((host) => ({ host, target: MOUNTS.hooks.target })),
      // the run folder is the files folder in the container (#1522); the workspace above is the longer path and wins
      ...hosts(runDir).flatMap((host) => [
        { host, target: MOUNTS.files.target },
        // the context files are copied into the read-only request folder (#1574)
        { host: join(host, CONTEXT_SOURCES_DIR), target: CONTEXT_IN_CONTAINER },
        // flows name two folders of the data folder from the run folder; a container has its own, gone with it
        { host: `${host}/../../test-slots`, target: "/tmp/scf-test-slots" },
        { host: `${host}/../../tested-v2`, target: "/tmp/scf-tested" },
      ]),
    ],
    files: loadState(runDir),
    relayScript: join(tools, "containers", "step-runner.mjs"),
    client,
    // only tests give a short poll: the steps then follow the service as fast as the start did
    ...(d.pollMs === undefined && !d.waits ? {} : { pollMs: { ...(d.pollMs === undefined ? {} : { step: d.pollMs, status: d.pollMs * 10 }), ...d.waits } }),
    credentialRefs: new Map((d.credentials ?? []).map((c) => [c.value, c.id])),
    keyVars: d.keyVars ?? KNOWN_KEY_VARS,
    commands: d.commands ?? "name",
    docker: d.docker === true,
    ...(deps ? { deps } : {}),
    proxy: { host: EGRESS_ALIAS, port: EGRESS_PORT },
    ...(d.keeper ? { restart: d.keeper } : {}),
    ...(reuse ? {} : { relayCapable: true }),
  };
}

/**
 * Replaces the run container between two steps (#1573): the old one must be gone before the new one is made. Mounts are fixed
 * when a container starts, so this is how a checkout that appeared gets its dependency volume.
 */
export async function replaceRunContainer(d: StartDeps): Promise<StepContainer> {
  // the old container stops beating on purpose: other runs must not count it as stopped (#1572); the new start watches again
  forgetRunHeartbeat(d.summary.runId);
  const { gone, why } = await removeContainer(d.client, d.summary.runId);
  if (!gone) throw new Error(`the run container could not be replaced (${why || "unknown reason"}); ${RUN_CONTAINER_HINT}`);
  removeBox(d.summary.runDir);
  const { resumeAt: dropped, ...rest } = d;
  void dropped;
  return startRunContainer(rest);
}

/**
 * Removes the container of the run and, once the service confirms it is gone, the exchange folders (they may hold a request
 * with a step's secrets). Never throws: a container that cannot be removed is logged and its folder stays; the service removes it
 * when its time is up.
 */
export async function stopRunContainer(d: { client: ContainerClient; summary: Pick<RunSummary, "runId" | "runDir">; log: (line: string) => void }): Promise<void> {
  releaseRunCredentials(d.summary.runId);
  forgetRunHeartbeat(d.summary.runId);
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

const SIGN_IN_VARS: readonly string[] = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN"];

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
    // the GitHub container gets no AI sign-in at all (#1522)
    if (c.github && (keyVars.includes(k) || c.credentialRefs?.has(v))) continue;
    const ref = c.credentialRefs?.get(v);
    // no other GitHub sign-in of the server (the bot's token, its own environment) reaches the container of the AI (#1522)
    if (!c.github && ref === undefined && SIGN_IN_VARS.includes(k)) continue;
    if (ref !== undefined) credentials[k] = ref;
    // a sign-in that was not given to the container (it changed during the run, e.g. a rotated AI account): it would reach the
    // host's request file and no output mask, so the step is refused instead
    else if (keyVars.includes(k)) throw new Error(`the sign-in in ${k} was not given to the run container when the run started; the step cannot run in the run container`);
    else env[k] = mapText(c, v);
  }
  Object.assign(env, packageCacheEnv(MOUNTS.runCache.target, env.MAVEN_OPTS, posix.join));
  // set after the step's own variables: a flow cannot turn Docker on, or point at another one
  delete env.DOCKER_HOST;
  // the security gate reads the accepted findings only from here (#1721): the server's copy in the read-only request folder,
  // never from the run folder of the container, which every step can write; a flow cannot name another file
  env[ACCEPTED_ENV] = ACCEPTED_IN_CONTAINER;
  // the merge block reads the commit the gate approved only from here (#1861), for the same reason
  env[APPROVED_ENV] = APPROVED_IN_CONTAINER;
  // the push steps read the commit an outside gate approved only from here (#1722), never from the files a step can write
  env[MERGE_APPROVAL_ENV] = MERGE_APPROVAL_IN_CONTAINER;
  env.FACTORY_RUN_DOCKER = c.docker ? "on" : "off";
  if (c.docker) {
    env.DOCKER_HOST = `unix://${RUN_DOCKER_SOCKET}`;
    env.TESTCONTAINERS_RYUK_DISABLED = "true";
  }
  // the container has no route out but its proxy: these replace any proxy variable the step brought (#1468)
  // only a step with a connector relay reaches 127.0.0.1 inside the container without the proxy (#2126)
  if (c.proxy) Object.assign(env, proxyEnv(c.proxy.port, env, c.connectorRelay ? ["127.0.0.1"] : [], c.proxy.host), { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" });
  env.HOME = HOME_IN_CONTAINER;
  if (c.codexHome) env.CODEX_HOME = CODEX_HOME_IN_CONTAINER;
  env.PATH = CONTAINER_PATH;
  env.TMPDIR = "/tmp";
  // gh keeps its settings in a folder of the server, which the GitHub container does not have (#1522)
  if (c.github && env.GH_CONFIG_DIR !== undefined) env.GH_CONFIG_DIR = "/tmp/scf-gh";
  let cmd = mapText(c, o.cmd);
  if (c.commands === "name" && cmd.startsWith("/") && !cmd.startsWith("/work/") && !cmd.startsWith("/scf/") && !SYSTEM_PATH.test(cmd)) cmd = basename(cmd);
  return { v: REQUEST_VERSION, id, cmd, args: o.args.map((a) => mapText(c, a)), cwd: mapCwd(c, o.cwd), env, stdin: mapText(c, o.stdin), ...(Object.keys(credentials).length > 0 ? { credentials } : {}), ...(c.codexHome ? { codexHome: { push: c.codexHome.push } } : {}), ...(c.connectorRelay ? { connectorRelay: { dir: c.connectorRelay.dir, port: c.connectorRelay.port, path: c.connectorRelay.path, connectors: [...c.connectorRelay.connectors] } } : {}) };
}

/** The step's files of the run folder go into the container's folder before a step, and come back after it (#1522). */
export const giveStepFiles = (c: StepContainer): void => {
  if (c.files) giveRunFiles(c.runDir, c.files);
};
/** Both takes run, also when the first fails; the first error is thrown (#1897). */
export const takeStepFiles = (c: StepContainer): void => {
  let failure: { error: unknown } | undefined;
  try {
    if (c.files) takeRunFiles(c.runDir, c.files);
  } catch (e) {
    failure = { error: e };
  }
  try {
    takeGateFiles(c.runDir);
  } catch (e) {
    failure ??= { error: e };
  }
  if (failure) throw failure.error;
};

/** Writes the request (mode 0600, temp file then rename) and returns its id. The relay removes it when the step has started. */
export function writeStepRequest(c: StepContainer, o: StepRequestInput): string {
  const id = randomBytes(16).toString("hex");
  giveAcceptedFindings(c);
  giveGateApproval(c);
  giveMergeApproval(c);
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
export function relayTarget(c: StepContainer, id: string, from?: { stdoutBytes: number; stderrBytes: number }): { cmd: string; args: string[] } {
  const offsets = from ? [String(from.stdoutBytes), String(from.stderrBytes)] : [];
  return { cmd: process.execPath, args: [c.relayScript, "relay", c.requestsDir, c.resultsDir, id, ...offsets] };
}

// ── the exit code of a step comes from Docker (#1466) ──

/** What `followContainerStep` found: the step's exit code as Docker reported it, or `failed` when the follower could not do its work. */
export interface StepOutcome {
  code: number | null;
  /** Set when the end marker could not be written: the relay would wait for it for ever, so the caller stops it and fails the step. */
  failed?: string;
  /** Docker's file sharing stopped: this container and the others stopped beating together (#1572). */
  sharing?: true;
}

export interface StepFollower {
  /** Asks the service to stop the step (once). The follower goes on until the step is over, and gives up after a limit. */
  stop(): void;
  /** Stops following and does not touch the step (the server restarts, #1467): no `cancel`. `done` resolves with no code. */
  detach(): void;
  /** Resolves when the follower is done (the end marker is written, or it gave up). Never rejects. */
  done: Promise<StepOutcome>;
  /**
   * The step's exit code once the relay ended with `relayCode`: when the relay copied everything (0) it is Docker's code; any other
   * relay result is the step's result, and the follower stops. A failed relay with a stopped heartbeat is looked at once more
   * (`sharing`, #1572); `signal` ends that look. Never rejects.
   */
  result(relayCode: number | null, signal?: AbortSignal): Promise<StepOutcome>;
}

const STEP_POLL_MS = 250;
const STATUS_POLL_MS = 2000;
/** 2 minutes (#1467): a restart of the container service must not fail a step that goes on. The relay's own heartbeat check still sees a frozen container. */
const LOST_MS = 120_000;
/** How long a step may take to end after the service was asked to stop it. */
const STOP_WAIT_MS = 15_000;
const FINAL_WAIT_MS = 3000;
const ASK_TIMEOUT_MS = 10_000;

type EndReason = "oom" | "gone" | "lost" | "refused";

/** Writes `<id>.end` (temp file, then rename) into the request folder, which the container can only read. The reason is a key of a fixed table in the relay. */
function writeEndMarker(c: StepContainer, id: string, why: EndReason | undefined): void {
  const file = join(c.requestsDir, `${id}.end`);
  const tmp = `${file}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(why ? { why } : {}), { mode: 0o600 });
    renameSync(tmp, file);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // the write error below is the one that counts
    }
    throw e;
  }
}

/**
 * Follows one step of a run container for the server: asks the service to run it (`exec`), asks for its state until Docker reports an
 * exit code, and looks at the container's own state (gone, out of memory). Then it writes the end marker for the relay, which copies
 * the last output and ends. The relay never decides the exit code and an `exit.json` of the container is not read for it.
 * A final look at the container's state comes before the marker, so an out-of-memory kill or a removal that happened since the last poll is seen.
 */
export function followContainerStep(c: StepContainer, id: string, o: { attached?: boolean } = {}): StepFollower {
  const stepMs = c.pollMs?.step ?? STEP_POLL_MS;
  const statusMs = c.pollMs?.status ?? STATUS_POLL_MS;
  const lostMs = c.pollMs?.lost ?? LOST_MS;
  const finalMs = c.pollMs?.final ?? FINAL_WAIT_MS;
  const stopWaitMs = Math.min(lostMs, STOP_WAIT_MS);
  const wait = new AbortController();
  let stopAt: number | undefined;
  let halted = false;
  let detached = false;
  const base = { runId: c.runId, stepId: id } as const;
  const inBox = c.github ? ({ github: true } as const) : {};
  const ask = async (req: ContainerRequest, signal?: AbortSignal): Promise<ContainerResponse | undefined> => {
    try {
      return await c.client.request(req, { timeoutMs: ASK_TIMEOUT_MS, ...(signal ? { signal } : {}) });
    } catch {
      return undefined; // the service did not answer: the caller counts the silence
    }
  };
  const lookStep = async (): Promise<StepState | "lost" | undefined> => {
    const r = await ask({ op: "step", ...base }, wait.signal);
    if (r && !r.ok && r.error === STEP_LOST_ERROR) return "lost"; // confirmed: the keeper is gone and left no exit code
    return r?.ok ? r.step : undefined;
  };
  const lookStatus = async (): Promise<(ContainerResponse & { ok: true }) | undefined> => {
    const r = await ask({ op: "status", runId: c.runId }, wait.signal);
    return r?.ok ? r : undefined;
  };
  // the server's own view of the heartbeat: what a step prints never decides why it failed (#1572)
  let beatText: string | undefined;
  let beatAt = Date.now();
  const lookBeat = (): void => {
    const text = readHeartbeat(c.resultsDir);
    if (text === undefined || text === beatText) return;
    beatText = text;
    beatAt = Date.now();
  };
  // the reason of the end marker the follower wrote (none when the code was known or the marker was not written)
  let endedWhy: EndReason | undefined;
  const end = (code: number, why?: EndReason): StepOutcome => {
    endedWhy = why;
    // a detached follower leaves the step to the next process: an end marker would fail the step that goes on (#1467)
    if (detached) return { code: null };
    try {
      writeEndMarker(c, id, why);
      return { code };
    } catch (e) {
      return { code: RELAY_FAILED, failed: `the end of the step could not be written (${(e as NodeJS.ErrnoException).code ?? "error"})` };
    }
  };

  /** The step is over, or its container is: one more look at the container, then the marker. `known` is Docker's code, when it is known. */
  const finish = async (known: number | undefined, lost = false): Promise<StepOutcome> => {
    let code = known;
    const container = await lookStatus();
    // the container is going: Docker's code for the step comes a moment later (not for a step whose code the service says is lost)
    if (code === undefined && !lost) {
      const until = Date.now() + finalMs;
      while (!halted) {
        const s = await lookStep();
        if (s === "lost") break;
        if (s?.state === "finished") {
          code = s.code;
          break;
        }
        if (Date.now() >= until) break;
        await sleep(stepMs, wait.signal);
      }
    }
    const gone = container !== undefined && container.state !== "running";
    // the flag stays set for the container's life: a step that exits 0 is not failed for it (a later step would fail too)
    if (container?.oomKilled && code !== 0) return end(code ?? 137, "oom"); // 137: the kernel's kill, as a shell shows it
    // a container that is gone fails the step, also when Docker's code is 0
    if (gone) return end(RELAY_FAILED, "gone");
    if (code === 0) return end(0);
    if (code !== undefined) return end(code);
    return end(RELAY_FAILED, "lost");
  };

  const follow = async (): Promise<StepOutcome> => {
    lookBeat();
    // a step that went on through a restart is running already: no `exec`
    if (!o.attached) {
      const started = await ask({ op: "exec", ...base, ...inBox }, wait.signal);
      // a restart between the launch and the answer leaves the step with the helper: the next process takes it over
      if (detached) return { code: null };
      if (!started?.ok) return end(RELAY_FAILED, started ? "refused" : "lost");
    }
    let heardAt = Date.now();
    let statusAt = heardAt;
    while (!halted) {
      const s = await lookStep();
      lookBeat();
      let now = Date.now();
      if (s === "lost") return finish(undefined, true);
      if (s) {
        heardAt = now;
        if (s.state === "finished") return finish(s.code);
      }
      if (now - statusAt >= statusMs) {
        const container = await lookStatus();
        now = Date.now();
        statusAt = now;
        // the container's health does not count as an answer about the step: a service that cannot tell the state of the step is silent about it
        if (container && container.state !== "running") return finish(undefined);
      }
      if (now - heardAt > lostMs || (stopAt !== undefined && now - stopAt > stopWaitMs)) return end(RELAY_FAILED, "lost");
      await sleep(stepMs, wait.signal);
    }
    return { code: null };
  };

  const done: Promise<StepOutcome> = follow().catch(() => ({ code: RELAY_FAILED, failed: "the step could not be followed" }));
  const stop = (): void => {
    if (stopAt !== undefined || detached) return;
    stopAt = Date.now();
    void ask({ op: "cancel", ...base, ...inBox });
  };
  return {
    stop,
    detach() {
      detached = true;
      halted = true;
      wait.abort();
    },
    done,
    async result(relayCode, signal) {
      if (relayCode === 0) {
        const o = await done;
        return o.failed ? { code: RELAY_FAILED, failed: o.failed } : o;
      }
      lookBeat();
      // A container the service reports gone or out of memory explains its own end. "lost" (or no reason) is what a silent service or a
      // cancel that finished during the relay's wait leaves: the heartbeat decides then, as the relay's own forced failure did (#1572).
      const selfExplained = endedWhy !== undefined && endedWhy !== "lost";
      // a GitHub container is not compared
      const stale = relayCode === RELAY_FAILED && !selfExplained && !c.github && !detached && Date.now() - beatAt >= (c.pollMs?.stale ?? HEARTBEAT_STALE_MS);
      stop();
      halted = true;
      wait.abort();
      if (!stale) return { code: relayCode };
      try {
        const sharing = await sharingStopped({ client: c.client, runId: c.runId, sampleMs: c.pollMs?.sample, signal });
        return { code: relayCode, ...(sharing ? { sharing: true as const } : {}) };
      } catch {
        return { code: relayCode };
      }
    },
  };
}
