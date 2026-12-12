import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { SCANNER_IMAGE_RE } from "../config.js";
import { RUN_ID_RE, runsArchiveDir } from "../engine/state.js";

/**
 * The arguments of every `docker` call of the container service (#1450). Nothing here comes from a caller:
 * a request names a run id only, the rest is built from the config and from checked folders.
 */

/** The one place later parts extend: the named mounts. In this part there is only the workspace of the run. */
export const MOUNTS = Object.freeze({ workspace: Object.freeze({ target: "/work", writable: true }) });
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
export const HOME_IN_CONTAINER = "/home/scf";

export const FORBIDDEN = ["--privileged", "--network=host", "--pid=host", "--ipc=host", "--memory-reservation", "--cpu-shares", "--cpuset-cpus", "--cpu-rt-"] as const;
/** Options that the builder never passes at all (also not with another value). */
const NEVER_EXACT = new Set(["--privileged", "--network", "--net", "--pid", "--ipc", "--uts", "--userns", "--cap-add", "--device", "-v", "--volume", "--volumes-from"]);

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
}): string[] {
  const name = containerName(o.installId, o.runId);
  if (!SCANNER_IMAGE_RE.test(o.image) || o.image.length > 400) throw new ContainerRefusal("not a Docker image name");
  if (!Number.isInteger(o.uid) || !Number.isInteger(o.gid) || o.uid <= 0 || o.gid < 0) throw new ContainerRefusal("the container must not run as root");
  const { memoryMb, cpus, maxMinutes } = o.limits;
  if (!Number.isInteger(memoryMb) || memoryMb < 1) throw new ContainerRefusal("not a valid memory limit");
  if (!Number.isFinite(cpus) || cpus <= 0) throw new ContainerRefusal("not a valid processor limit");
  if (!Number.isInteger(maxMinutes) || maxMinutes < 1) throw new ContainerRefusal("not a valid time limit");
  if (!Number.isSafeInteger(o.deadline) || o.deadline <= 0) throw new ContainerRefusal("not a valid deadline");
  if (o.mounts.length === 0 || o.mounts.some((m) => typeof m !== "object" || m === null || !CHECKED.has(m))) throw new ContainerRefusal("a mount was not checked");
  const mounts = o.mounts.flatMap((m) => ["--mount", mountText(m)]);
  const home = HOME_IN_CONTAINER;
  const args = [
    "run", "-d", "--name", name,
    "--label", `scf.install=${o.installId}`,
    "--label", `scf.run=${o.runId}`,
    "--label", `scf.deadline=${o.deadline}`,
    "--user", `${o.uid}:${o.gid}`,
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--read-only",
    "--tmpfs", "/tmp:rw,nosuid,nodev,size=256m,mode=1777",
    "--tmpfs", `${home}:rw,nosuid,nodev,size=256m,mode=0700,uid=${o.uid},gid=${o.gid}`,
    "-e", `HOME=${home}`,
    "--memory", `${memoryMb}m`,
    "--memory-swap", `${memoryMb}m`,
    "--cpus", String(cpus),
    "--pids-limit", String(PIDS_LIMIT),
    "--workdir", MOUNTS.workspace.target,
    ...mounts,
    o.image,
    "sleep", String(maxMinutes * 60),
  ];
  // a last check of the finished list, before it can reach Docker
  const bad = args.find(isForbiddenArg);
  if (bad !== undefined) throw new ContainerRefusal("a forbidden Docker option");
  return args;
}

export const stopArgs = (name: string): string[] => ["rm", "-f", name];
export const statusArgs = (name: string): string[] => ["inspect", "--format", "{{.State.Status}}", name];
export const logsArgs = (name: string, lines: number): string[] => ["logs", "--tail", String(lines), name];
export const listArgs = (installId: string): string[] => ["ps", "-a", "--filter", `label=scf.install=${installId}`, "--format", "{{.Names}}"];
export const detailArgs = (name: string): string[] => ["inspect", "--format", '{{.Id}} {{.State.Status}} {{index .Config.Labels "scf.deadline"}}', name];
