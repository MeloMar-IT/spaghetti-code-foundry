import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { SCANNER_IMAGE_RE } from "../config.js";
import { RUN_ID_RE, runsArchiveDir } from "../engine/state.js";
import { STEP_ID_RE } from "./requests.js";

/**
 * The arguments of every `docker` call of the container service (#1450). Nothing here comes from a caller:
 * a request names a run id only, the rest is built from the config and from checked folders.
 */

/**
 * The named mounts of a run container (#1451): the workspace, the request folder (read-only: the server writes step requests there),
 * the result folder (the runner writes there), the Foundry's tools (read-only; they hold the step runner) and the git hooks (read-only).
 */
export const MOUNTS = Object.freeze({
  workspace: Object.freeze({ target: "/work", writable: true }),
  requests: Object.freeze({ target: "/scf/requests", writable: false }),
  results: Object.freeze({ target: "/scf/results", writable: true }),
  tools: Object.freeze({ target: "/scf/tools", writable: false }),
  hooks: Object.freeze({ target: "/scf/hooks", writable: false }),
  sharedCache: Object.freeze({ target: "/scf/cache/shared", writable: false }),
  runCache: Object.freeze({ target: "/scf/cache/run", writable: true }),
});
/** The step runner inside the container (it sits in the tools mount). */
export const RUNNER_IN_CONTAINER = "/scf/tools/containers/step-runner.mjs";
export type MountName = keyof typeof MOUNTS;

/** A run id, a mount or a limit that the service refuses. The text is plain and holds no path. */
export class ContainerRefusal extends Error {}

export interface CheckedMount {
  readonly name: MountName;
  readonly host: string;
}

/** Only `checkWorkspaceMount` adds to this set, so a made-up object is not a checked mount. */
const CHECKED = new WeakSet<object>();

export interface ContainerLimits {
  memoryMb: number;
  cpus: number;
  maxMinutes: number;
}

export const PIDS_LIMIT = 512;
/** Where a run's own Docker keeps its data (#1240): an anonymous volume that `docker rm -v` removes with the container. */
export const DOCKER_DATA_IN_CONTAINER = "/scf/docker";
export const DOCKER_PIDS_LIMIT = 4096;
/**
 * The loosened profile of a run container that has a Docker of its own (#1240). It replaces `--security-opt no-new-privileges`
 * and is put in place only after the forbidden-options check of the base list. Nothing in it comes from a caller.
 * No `--privileged`, no host socket, no host namespaces.
 */
export const DOCKER_BLOCK: readonly string[] = Object.freeze([
  "--security-opt", "seccomp=unconfined",
  "--security-opt", "apparmor=unconfined",
  "--security-opt", "systempaths=unconfined",
  "--cap-add", "SETUID",
  "--cap-add", "SETGID",
  "--device", "/dev/net/tun",
  "--mount", `type=volume,target=${DOCKER_DATA_IN_CONTAINER}`,
  "-e", "FACTORY_OWN_DOCKER=1",
  "--label", "scf.docker=1",
]);
/** The tmpfs that holds the run's credentials (#1452): written once after the container starts, gone with the container. */
export const SECRETS_IN_CONTAINER = "/scf/secrets";
export const CREDENTIALS_FILE = "credentials.json";
export const HOME_IN_CONTAINER = "/home/scf";

export const FORBIDDEN = ["--privileged", "--network=host", "--pid=host", "--ipc=host", "--memory-reservation", "--cpu-shares", "--cpuset-cpus", "--cpu-rt-"] as const;
/** Options that the builder never passes at all (also not with another value). */
const NEVER_EXACT = new Set(["--privileged", "--network", "--net", "--pid", "--ipc", "--uts", "--userns", "--cap-add", "--device", "-v", "--volume", "--volumes-from"]);

/** Options of `docker exec` that the builder never passes: a step's command, folder and environment are in its request file, not in Docker's arguments. */
const EXEC_NEVER = new Set(["-d", "--detach", "-e", "--env", "--env-file", "-w", "--workdir", "-t", "--tty", "--privileged", "--detach-keys"]);

const isForbiddenArg = (a: string): boolean => NEVER_EXACT.has(a) || FORBIDDEN.some((f) => a.startsWith(f));

function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    throw new ContainerRefusal("the run folder cannot be used");
  }
}

function isRealDirectory(p: string): boolean {
  try {
    const s = lstatSync(p);
    return s.isDirectory() && !s.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * The workspace of exactly this run, as a mount. Refused when the run is archived, when the run folder or the workspace
 * is a link or a missing folder, when a link in the path leads elsewhere, and when the folder is (or holds) the data folder.
 */
export function checkWorkspaceMount(o: { runDir: string; dataDir: string; runsDir: string; runId: string }): CheckedMount {
  if (!RUN_ID_RE.test(o.runId) || o.runId.length > 128) throw new ContainerRefusal("not a valid run id");
  const runDir = resolve(o.runDir);
  if (dirname(runDir) === resolve(runsArchiveDir(o.runsDir))) throw new ContainerRefusal("the run is archived");
  if (basename(runDir) !== o.runId) throw new ContainerRefusal("the run folder is not the folder of this run");
  if (!isRealDirectory(runDir)) throw new ContainerRefusal("the run folder is not a real folder");

  // no link in any folder above the run folder may lead elsewhere
  const lexData = resolve(o.dataDir);
  const rel = relative(lexData, dirname(runDir));
  if (rel === "" || rel.startsWith("..") || resolve(lexData, rel) !== dirname(runDir)) throw new ContainerRefusal("the run folder is outside the data folder");
  const realData = real(lexData);
  if (real(dirname(runDir)) !== join(realData, rel)) throw new ContainerRefusal("a link leads the run folder elsewhere");
  const realRun = real(runDir);
  if (realRun !== join(realData, rel, o.runId)) throw new ContainerRefusal("the run folder is a link to another folder");

  const ws = join(runDir, "workspace");
  if (!isRealDirectory(ws)) throw new ContainerRefusal("the run has no workspace folder");
  const realWs = real(ws);
  if (realWs !== join(realRun, "workspace")) throw new ContainerRefusal("the workspace is not inside the run folder");

  const realRuns = real(resolve(o.runsDir));
  if (realWs === realData || realWs === realRuns || realData.startsWith(realWs + sep) || realRuns.startsWith(realWs + sep)) throw new ContainerRefusal("the workspace is the data folder");
  if (realWs.split(sep).includes("docker.sock")) throw new ContainerRefusal("the workspace path is not allowed");
  mountText({ name: "workspace", host: realWs }); // the path must be usable in a --mount value

  const mount: CheckedMount = Object.freeze({ name: "workspace" as const, host: realWs });
  CHECKED.add(mount);
  return mount;
}

function mountText(m: CheckedMount): string {
  if (!Object.hasOwn(MOUNTS, m.name)) throw new ContainerRefusal("not a known mount");
  if (typeof m.host !== "string" || !m.host.startsWith("/")) throw new ContainerRefusal("a mount path must be absolute");
  // a comma, a quote or a line break would add options to the --mount value
  if (/[,"\u0000-\u001f]/.test(m.host)) throw new ContainerRefusal("a mount path has a character that is not allowed");
  const spec = MOUNTS[m.name];
  return `type=bind,source=${m.host},target=${spec.target}${spec.writable ? "" : ",readonly"}`;
}

/**
 * All mounts of a run container: the workspace, the two exchange folders under `<run>/container/` (real folders, no links),
 * the tools and the hooks. Refused when one is a link, missing, or the data folder or a folder inside the run folders.
 */
export function checkRunMounts(o: { runDir: string; dataDir: string; runsDir: string; runId: string; toolsDir: string; hooksDir: string }): CheckedMount[] {
  const workspace = checkWorkspaceMount(o);
  const realRun = real(resolve(o.runDir));
  const realData = real(resolve(o.dataDir));
  const realRuns = real(resolve(o.runsDir));
  const box = join(resolve(o.runDir), "container");
  if (!isRealDirectory(box) || real(box) !== join(realRun, "container")) throw new ContainerRefusal("the run has no container folder");
  const exchange = (name: "requests" | "results"): string => {
    const dir = join(box, name);
    if (!isRealDirectory(dir) || real(dir) !== join(realRun, "container", name)) throw new ContainerRefusal(`the container folder "${name}" is not a real folder`);
    return join(realRun, "container", name);
  };
  const tools = real(resolve(o.toolsDir));
  if (tools === realData || realData.startsWith(tools + sep) || tools.startsWith(realData + sep)) throw new ContainerRefusal("the tools folder is the data folder or inside it");
  if (!isRealDirectory(tools)) throw new ContainerRefusal("the tools folder is not a real folder");
  // the hooks folder is the engine's own, inside the data folder; it must be a real folder and not the data or the runs folder
  if (!isRealDirectory(resolve(o.hooksDir))) throw new ContainerRefusal("the hooks folder is not a real folder");
  const hooks = real(resolve(o.hooksDir));
  if (hooks === realData || hooks === realRuns || realData.startsWith(hooks + sep) || hooks.startsWith(realRuns + sep)) throw new ContainerRefusal("the hooks folder is not allowed");
  const made: [MountName, string][] = [["requests", exchange("requests")], ["results", exchange("results")], ["tools", tools], ["hooks", hooks]];
  return [
    workspace,
    ...made.map(([name, host]) => {
      mountText({ name, host });
      const m: CheckedMount = Object.freeze({ name, host });
      CHECKED.add(m);
      return m;
    }),
  ];
}

/**
 * The two package cache mounts of a run container (#1455): the shared cache (read-only) and the run's own (writable).
 * Both must be real folders at their place under `<data>/containers/package-cache`; a link or another place is refused.
 */
export function checkCacheMounts(o: { dataDir: string; runId: string }): CheckedMount[] {
  if (!RUN_ID_RE.test(o.runId) || o.runId.length > 128) throw new ContainerRefusal("not a valid run id");
  const base = join(real(resolve(o.dataDir)), "containers", "package-cache");
  const make = (name: "sharedCache" | "runCache", lexical: string, expected: string): CheckedMount => {
    if (!isRealDirectory(lexical) || real(lexical) !== expected) throw new ContainerRefusal("the package cache folder is not a real folder");
    const host = expected;
    mountText({ name, host });
    const m: CheckedMount = Object.freeze({ name, host });
    CHECKED.add(m);
    return m;
  };
  const lex = join(resolve(o.dataDir), "containers", "package-cache");
  return [make("sharedCache", join(lex, "shared"), join(base, "shared")), make("runCache", join(lex, "runs", o.runId), join(base, "runs", o.runId))];
}

export function containerName(installId: string, runId: string): string {
  if (!/^[\w.-]+$/.test(installId)) throw new ContainerRefusal("not a valid install id");
  if (!RUN_ID_RE.test(runId) || runId.length > 128) throw new ContainerRefusal("not a valid run id");
  return `scf-${installId.slice(0, 12)}-${runId}`;
}

export function startArgs(o: {
  installId: string;
  runId: string;
  image: string;
  uid: number;
  gid: number;
  limits: ContainerLimits;
  deadline: number;
  mounts: CheckedMount[];
  /** A Docker of the run's own (#1240): the fixed `DOCKER_BLOCK` replaces `no-new-privileges`. */
  docker?: boolean;
}): string[] {
  const name = containerName(o.installId, o.runId);
  if (!SCANNER_IMAGE_RE.test(o.image) || o.image.length > 400) throw new ContainerRefusal("not a Docker image name");
  if (!Number.isInteger(o.uid) || !Number.isInteger(o.gid) || o.uid <= 0 || o.gid < 0) throw new ContainerRefusal("the container must not run as root");
  const { memoryMb, cpus, maxMinutes } = o.limits;
  if (!Number.isInteger(memoryMb) || memoryMb < 1) throw new ContainerRefusal("not a valid memory limit");
  if (!Number.isFinite(cpus) || cpus <= 0) throw new ContainerRefusal("not a valid processor limit");
  if (!Number.isInteger(maxMinutes) || maxMinutes < 1) throw new ContainerRefusal("not a valid time limit");
  if (!Number.isSafeInteger(o.deadline) || o.deadline <= 0) throw new ContainerRefusal("not a valid deadline");
  if (o.mounts.some((m) => typeof m !== "object" || m === null || !CHECKED.has(m))) throw new ContainerRefusal("a mount was not checked");
  // every named mount exactly once, and no other
  for (const name of Object.keys(MOUNTS)) if (o.mounts.filter((m) => m.name === name).length !== 1) throw new ContainerRefusal(`the mount "${name}" must be given once`);
  if (o.mounts.length !== Object.keys(MOUNTS).length) throw new ContainerRefusal("a mount that is not known");
  const mounts = o.mounts.flatMap((m) => ["--mount", mountText(m)]);
  const home = HOME_IN_CONTAINER;
  const args = [
    "run", "-d", "--init", "--name", name,
    "--label", `scf.install=${o.installId}`,
    "--label", `scf.run=${o.runId}`,
    "--label", `scf.deadline=${o.deadline}`,
    "--user", `${o.uid}:${o.gid}`,
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--read-only",
    "--tmpfs", "/tmp:rw,nosuid,nodev,size=256m,mode=1777",
    "--tmpfs", `${home}:rw,nosuid,nodev,size=256m,mode=0700,uid=${o.uid},gid=${o.gid}`,
    "--tmpfs", `${SECRETS_IN_CONTAINER}:rw,nosuid,nodev,noexec,size=1m,mode=0700,uid=${o.uid},gid=${o.gid}`,
    "-e", `HOME=${home}`,
    "--memory", `${memoryMb}m`,
    "--memory-swap", `${memoryMb}m`,
    "--cpus", String(cpus),
    "--pids-limit", String(o.docker === true ? DOCKER_PIDS_LIMIT : PIDS_LIMIT),
    "--workdir", MOUNTS.workspace.target,
    ...mounts,
    "--entrypoint", "node",
    o.image,
    RUNNER_IN_CONTAINER, "serve", String(maxMinutes * 60),
  ];
  // a last check of the finished list, before it can reach Docker
  const bad = args.find(isForbiddenArg);
  if (bad !== undefined) throw new ContainerRefusal("a forbidden Docker option");
  if (o.docker !== true) return args;
  const at = args.indexOf("no-new-privileges") - 1;
  return [...args.slice(0, at), ...DOCKER_BLOCK, ...args.slice(at + 2)];
}

/**
 * The call that writes the run's credentials into the container (#1452): the runner's `credentials` mode reads them from stdin.
 * Nothing secret is in these arguments.
 */
export function credentialsArgs(installId: string, runId: string, uid: number, gid: number): string[] {
  const name = containerName(installId, runId);
  if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid <= 0 || gid < 0) throw new ContainerRefusal("the container must not run as root");
  return checkExec(["exec", "-i", "--user", `${uid}:${gid}`, name, "node", RUNNER_IN_CONTAINER, "credentials", SECRETS_IN_CONTAINER]);
}

/** The last check of every `docker exec` list, before it can reach Docker. */
function checkExec(args: string[]): string[] {
  if (args.some((a) => isForbiddenArg(a) || EXEC_NEVER.has(a))) throw new ContainerRefusal("a forbidden Docker option");
  return args;
}

function stepRunnerArgs(mode: "step" | "cancel", installId: string, runId: string, stepId: string, uid: number, gid: number): string[] {
  const name = containerName(installId, runId);
  if (!STEP_ID_RE.test(stepId)) throw new ContainerRefusal("not a valid step id");
  if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid <= 0 || gid < 0) throw new ContainerRefusal("the container must not run as root");
  return checkExec(["exec", "--user", `${uid}:${gid}`, name, "node", RUNNER_IN_CONTAINER, mode, stepId]);
}

/** The call that runs one step in the run container (#1466): the runner's `step` mode reads the request file of this id. */
export const stepExecArgs = (installId: string, runId: string, stepId: string, uid: number, gid: number): string[] => stepRunnerArgs("step", installId, runId, stepId, uid, gid);
/** The call that stops one step: the runner's `cancel` mode ends the step's process group. */
export const stepCancelArgs = (installId: string, runId: string, stepId: string, uid: number, gid: number): string[] => stepRunnerArgs("cancel", installId, runId, stepId, uid, gid);

/** `-v` removes the anonymous volume of a run's own Docker (#1240) with the container. */
export const stopArgs = (name: string): string[] => ["rm", "-f", "-v", name];
export const statusArgs = (name: string): string[] => ["inspect", "--format", "{{.State.Status}}", name];
export const logsArgs = (name: string, lines: number): string[] => ["logs", "--tail", String(lines), name];
export const listArgs = (installId: string): string[] => ["ps", "-a", "--filter", `label=scf.install=${installId}`, "--format", "{{.Names}}"];
export const detailArgs = (name: string): string[] => ["inspect", "--format", '{{.Id}} {{.State.Status}} {{index .Config.Labels "scf.deadline"}} {{.State.ExitCode}} {{.State.OOMKilled}}', name];
