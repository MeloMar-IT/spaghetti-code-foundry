import { lstatSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { SCANNER_IMAGE_RE } from "../config.js";
import { RUN_ID_RE, runsArchiveDir } from "../engine/state.js";
import { DEPENDENCY_FOLDERS, DEPS_VOLUME_LABEL, type DependencyFolder } from "./deps-volume.js";
import { RUN_FILES } from "./run-files.js";
import { MAX_EGRESS_HOSTS, RUN_TOOLS, STEP_ID_RE, isEgressHost } from "./requests.js";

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
  /** The files the steps keep (`{{run.dir}}/...`), see run-files.ts (#1522). */
  files: Object.freeze({ target: "/scf/files", writable: true }),
  /** The Foundry's built code and the two packages it needs: the tools import them as `../dist/...` (#1522). */
  app: Object.freeze({ target: "/scf/dist", writable: false }),
  appPackage: Object.freeze({ target: "/scf/package.json", writable: false }),
  appYaml: Object.freeze({ target: "/scf/node_modules/yaml", writable: false }),
  appZod: Object.freeze({ target: "/scf/node_modules/zod", writable: false }),
});
/** The step runner inside the container (it sits in the tools mount). */
export const RUNNER_IN_CONTAINER = "/scf/tools/containers/step-runner.mjs";
export type MountName = keyof typeof MOUNTS;

/** The folder (in the run folder) with the exchange folders of the GitHub container (#1522). */
export const GITHUB_BOX = "container-github";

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
/**
 * Options that the builder never passes at all (also not with another value), judged by their normalized name (see `optionName`).
 * The network options are here: only `checkDockerArgs` lets the one `--network` (and the proxy's alias) through (#1468).
 */
const NEVER_NAMES = new Set([
  "--privileged", "--network", "--net", "--network-alias", "--net-alias", "--add-host", "--link", "--link-local-ip", "-p", "--publish", "-P", "--publish-all", "--expose",
  "--dns", "--dns-option", "--dns-search", "--ip", "--ip6", "--mac-address", "--pid", "--ipc", "--uts", "--userns", "--cap-add", "--device", "-v", "--volume", "--volumes-from",
]);

/** Options of `docker exec` that the builder never passes: a step's command, folder and environment are in its request file, not in Docker's arguments. */
const EXEC_NEVER = new Set(["-d", "--detach", "-e", "--env", "--env-file", "-w", "--workdir", "-t", "--tty", "--privileged", "--detach-keys"]);

/** The name of an option as Docker reads it: cut at the first `=`; a short option with a glued value (`-p8080:80`) is reduced to its two characters. */
function optionName(a: string): string {
  if (!a.startsWith("-")) return a;
  const eq = a.indexOf("=");
  const name = eq < 0 ? a : a.slice(0, eq);
  return !name.startsWith("--") && name.length > 2 ? name.slice(0, 2) : name;
}

const isForbiddenArg = (a: string): boolean => NEVER_NAMES.has(optionName(a)) || FORBIDDEN.some((f) => a.startsWith(f));

/**
 * The last check of a finished list, before it reaches Docker (#1468). `--network` must appear exactly once, as its own pair, with the
 * allowed network; `--network-alias` only with the allowed alias (the proxy's); no other option may touch the network, the ports or the host.
 */
export function checkDockerArgs(args: readonly string[], allowed: { network: string; alias?: string }): void {
  const skip = new Set<number>();
  let networks = 0;
  args.forEach((a, i) => {
    if (a === "--network") {
      networks++;
      if (args[i + 1] !== allowed.network) throw new ContainerRefusal("a forbidden Docker option");
      skip.add(i);
      skip.add(i + 1);
    } else if (a === "--network-alias") {
      if (allowed.alias === undefined || args[i + 1] !== allowed.alias) throw new ContainerRefusal("a forbidden Docker option");
      skip.add(i);
      skip.add(i + 1);
    }
  });
  if (networks !== 1) throw new ContainerRefusal("a forbidden Docker option");
  args.forEach((a, i) => {
    if (!skip.has(i) && isForbiddenArg(a)) throw new ContainerRefusal("a forbidden Docker option");
  });
}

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
export function checkRunMounts(o: { runDir: string; dataDir: string; runsDir: string; runId: string; toolsDir: string; hooksDir: string; appDir?: string; github?: boolean }): CheckedMount[] {
  const workspace = checkWorkspaceMount(o);
  const realRun = real(resolve(o.runDir));
  const realData = real(resolve(o.dataDir));
  const realRuns = real(resolve(o.runsDir));
  // the GitHub container has exchange folders of its own, which the run container does not see (#1522)
  const boxName = o.github ? GITHUB_BOX : "container";
  const box = join(resolve(o.runDir), boxName);
  if (!isRealDirectory(box) || real(box) !== join(realRun, boxName)) throw new ContainerRefusal("the run has no container folder");
  const exchange = (name: "requests" | "results"): string => {
    const dir = join(box, name);
    if (!isRealDirectory(dir) || real(dir) !== join(realRun, boxName, name)) throw new ContainerRefusal(`the container folder "${name}" is not a real folder`);
    return join(realRun, boxName, name);
  };
  const tools = real(resolve(o.toolsDir));
  if (tools === realData || realData.startsWith(tools + sep) || tools.startsWith(realData + sep)) throw new ContainerRefusal("the tools folder is the data folder or inside it");
  if (!isRealDirectory(tools)) throw new ContainerRefusal("the tools folder is not a real folder");
  // the hooks folder is the engine's own, inside the data folder; it must be a real folder and not the data or the runs folder
  if (!isRealDirectory(resolve(o.hooksDir))) throw new ContainerRefusal("the hooks folder is not a real folder");
  const hooks = real(resolve(o.hooksDir));
  if (hooks === realData || hooks === realRuns || realData.startsWith(hooks + sep) || hooks.startsWith(realRuns + sep)) throw new ContainerRefusal("the hooks folder is not allowed");
  const files = join(resolve(o.runDir), RUN_FILES);
  if (!isRealDirectory(files) || real(files) !== join(realRun, RUN_FILES)) throw new ContainerRefusal("the run has no files folder");
  // the built code and its packages are the Foundry's own, next to the tools
  const root = o.appDir ?? fileURLToPath(new URL("../..", import.meta.url));
  const own = createRequire(import.meta.url);
  const appPart = (what: string, find: () => string): string => {
    let path: string;
    try {
      path = real(find());
    } catch {
      throw new ContainerRefusal(`the Foundry's ${what} is missing (run npm run build)`);
    }
    if (path === realData || realData.startsWith(path + sep) || path.startsWith(realData + sep)) throw new ContainerRefusal(`the Foundry's ${what} is the data folder or inside it`);
    return path;
  };
  const made: [MountName, string][] = [
    ["requests", exchange("requests")], ["results", exchange("results")], ["tools", tools], ["hooks", hooks], ["files", join(realRun, RUN_FILES)],
    ["app", appPart("built code", () => join(root, "dist"))],
    ["appPackage", appPart("package.json", () => join(root, "package.json"))],
    ["appYaml", appPart("yaml package", () => dirname(own.resolve("yaml/package.json")))],
    ["appZod", appPart("zod package", () => dirname(own.resolve("zod/package.json")))],
  ];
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

/** The names of one run's Docker objects (#1512): the run container, its network (the same text) and its proxy. */
export interface RunNames {
  readonly container: string;
  readonly network: string;
  readonly proxy: string;
}

/** The rule for a name this service makes: Docker's own rule, at most 63 characters. */
export const OBJECT_NAME_RE = /^[a-z0-9][a-z0-9_.-]{1,62}$/i;
/** A name that Docker lists: also the old names (`scf-<install12>-<run id of up to 128>`, and `.egress` after them). */
export const LISTED_NAME_RE = /^[a-z0-9][a-z0-9_.-]{0,199}$/i;
/** The full id of a Docker object. */
export const OBJECT_ID_RE = /^[a-f0-9]{64}$/;

/** A name that this service made (refused otherwise). */
export function checkObjectName(name: string): string {
  if (typeof name !== "string" || !OBJECT_NAME_RE.test(name)) throw new ContainerRefusal("not a valid container name");
  return name;
}

/** A reference to an existing container: an id, a new name or an old name. Never text that could be read as an option. */
export function checkObjectRef(ref: string): string {
  if (typeof ref !== "string" || !(OBJECT_ID_RE.test(ref) || LISTED_NAME_RE.test(ref))) throw new ContainerRefusal("not a valid container reference");
  return ref;
}

/** The three names must belong together: the network is the container's name, the proxy adds `-proxy`. */
export function checkRunNames(n: RunNames): RunNames {
  checkObjectName(n.container);
  checkObjectName(n.network);
  checkObjectName(n.proxy);
  if (n.network !== n.container || n.proxy !== `${n.container}-proxy`) throw new ContainerRefusal("the names of the run do not belong together");
  return n;
}
/** The one non-internal network of the install; the proxies sit on it. */
export function egressNetworkName(installId: string): string {
  if (!/^[\w.-]+$/.test(installId)) throw new ContainerRefusal("not a valid install id");
  return `scf-${installId.slice(0, 12)}.egress`;
}

/** The name the run container gives its proxy, the port it listens on, and the program in the tools mount. */
export const EGRESS_ALIAS = "scf-egress";
export const EGRESS_PORT = 3128;
export const EGRESS_IN_CONTAINER = "/scf/tools/containers/egress-proxy.mjs";
export const EGRESS_PIDS_LIMIT = 64;

export function networkCreateArgs(installId: string, runId: string, network: string): string[] {
  return [
    "network", "create", "--internal", "--driver", "bridge",
    "--opt", "com.docker.network.bridge.inhibit_ipv4=true",
    "--label", `scf.install=${installId}`, "--label", `scf.run=${runId}`, "--label", "scf.role=run",
    checkObjectName(network),
  ];
}

export function egressNetworkCreateArgs(installId: string): string[] {
  return [
    "network", "create", "--driver", "bridge",
    "--opt", "com.docker.network.bridge.enable_icc=false",
    "--label", `scf.install=${installId}`, "--label", "scf.role=egress",
    egressNetworkName(installId),
  ];
}

const NETWORK_FORMAT = '{{.Internal}} {{.Driver}} {{index .Labels "scf.install"}} {{index .Labels "scf.run"}} {{index .Options "com.docker.network.bridge.inhibit_ipv4"}} {{index .Options "com.docker.network.bridge.enable_icc"}}';
export const networkInspectArgs = (name: string): string[] => ["network", "inspect", "--format", NETWORK_FORMAT, name];
export const networkConnectArgs = (network: string, container: string): string[] => ["network", "connect", network, container];
export const networkRmArgs = (name: string): string[] => ["network", "rm", name];
export const startContainerArgs = (name: string): string[] => ["start", name];
export const proxyLogsArgs = (name: string): string[] => ["logs", "--tail", "50", name];

function labelFilters(installId: string, runId?: string): string[] {
  if (typeof installId !== "string" || !/^[\w.-]+$/.test(installId)) throw new ContainerRefusal("not a valid install id");
  const filters = ["--filter", `label=scf.install=${installId}`];
  if (runId !== undefined) {
    if (!RUN_ID_RE.test(runId) || runId.length > 128) throw new ContainerRefusal("not a valid run id");
    filters.push("--filter", `label=scf.run=${runId}`);
  }
  return filters;
}

/** The run networks of this install (of one run when `runId` is given), found by their labels: `<id> <name> <run id>`. */
export const networkListArgs = (installId: string, runId?: string): string[] => [
  "network", "ls", "--no-trunc", ...labelFilters(installId, runId), "--filter", "label=scf.role=run",
  "--format", '{{.ID}} {{.Name}} {{.Label "scf.run"}}',
];

/** One listed Docker object: its full id, its name, the run it belongs to and its role. */
export interface Listed {
  id: string;
  name: string;
  runId: string;
  role: "run" | "egress" | "github";
}

/**
 * The lines of `listArgs` or `networkListArgs`: `<id> <name> <run id> [<role>]`. A line that is not understood is dropped, so a name
 * or an id that Docker sent back never reaches an argument unchecked. An empty role is a run container (older ones have none).
 */
export function parseListed(stdout: string): Listed[] {
  const out: Listed[] = [];
  for (const line of stdout.split("\n")) {
    const [id = "", name = "", runId = "", role = ""] = line.replace(/\r$/, "").split(" ");
    if (!OBJECT_ID_RE.test(id) || !LISTED_NAME_RE.test(name) || !RUN_ID_RE.test(runId) || runId.length > 128) continue;
    if (role !== "" && role !== "run" && role !== "egress" && role !== "github") continue;
    out.push({ id, name, runId, role: role === "egress" || role === "github" ? role : "run" });
  }
  return out;
}

/** Does the output of `networkInspectArgs` describe the network the helper makes? Run network: internal, no host gateway address. Egress network: not internal, no traffic between proxies. */
export function checkNetworkInspect(stdout: string, want: { installId: string; runId?: string; internal: boolean }): boolean {
  const f = stdout.replace(/(?<![\r\n])[\r\n]+$/, "").split(" ");
  if (f.length !== 6) return false;
  if (f[1] !== "bridge" || f[2] !== want.installId) return false;
  if (want.internal) return f[0] === "true" && want.runId !== undefined && f[3] === want.runId && f[4] === "true";
  return f[0] === "false" && f[3] === "" && f[5] === "false";
}

/** The arguments that make the run's proxy container (#1468): created, then connected to the egress network and started. */
export function egressArgs(o: { installId: string; runId: string; names: RunNames; image: string; uid: number; gid: number; tools: CheckedMount; hosts: readonly string[] }): string[] {
  const { proxy: name, network } = checkRunNames(o.names);
  if (!/^[\w.-]+$/.test(o.installId)) throw new ContainerRefusal("not a valid install id");
  if (!RUN_ID_RE.test(o.runId) || o.runId.length > 128) throw new ContainerRefusal("not a valid run id");
  if (!SCANNER_IMAGE_RE.test(o.image) || o.image.length > 400) throw new ContainerRefusal("not a Docker image name");
  if (!Number.isInteger(o.uid) || !Number.isInteger(o.gid) || o.uid <= 0 || o.gid < 0) throw new ContainerRefusal("the container must not run as root");
  if (typeof o.tools !== "object" || o.tools === null || !CHECKED.has(o.tools) || o.tools.name !== "tools") throw new ContainerRefusal("the tools mount was not checked");
  const hosts = [...new Set(o.hosts)];
  if (hosts.length > MAX_EGRESS_HOSTS) throw new ContainerRefusal("too many hosts for the proxy");
  if (!hosts.every((h) => isEgressHost(h))) throw new ContainerRefusal("not a valid host for the proxy");
  const args = [
    "create", "--init", "--name", name,
    "--label", `scf.install=${o.installId}`, "--label", `scf.run=${o.runId}`, "--label", "scf.role=egress",
    "--user", `${o.uid}:${o.gid}`,
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--read-only",
    "--tmpfs", "/tmp:rw,nosuid,nodev,size=16m,mode=1777",
    "--memory", "256m", "--memory-swap", "256m", "--cpus", "0.5", "--pids-limit", String(EGRESS_PIDS_LIMIT),
    "--network", network, "--network-alias", EGRESS_ALIAS,
    "--mount", mountText(o.tools),
    "--entrypoint", "node",
    o.image,
    EGRESS_IN_CONTAINER, "serve", String(EGRESS_PORT), ...hosts,
  ];
  checkDockerArgs(args, { network, alias: EGRESS_ALIAS });
  return args;
}

export function startArgs(o: {
  installId: string;
  runId: string;
  /** The names of this run's container and network. */
  names: RunNames;
  image: string;
  uid: number;
  gid: number;
  limits: ContainerLimits;
  deadline: number;
  mounts: CheckedMount[];
  /** A Docker of the run's own (#1240): the fixed `DOCKER_BLOCK` replaces `no-new-privileges`. */
  docker?: boolean;
  /** The GitHub container of a run (#1522): a name and a role of its own, no package cache and no Docker. */
  github?: boolean;
  /** The dependency folders of the checkouts that get an anonymous volume (#1573), from the fixed list; never with `github`. */
  deps?: readonly DependencyFolder[];
}): string[] {
  const { container: name, network } = checkRunNames(o.names);
  if (!/^[\w.-]+$/.test(o.installId)) throw new ContainerRefusal("not a valid install id");
  if (!RUN_ID_RE.test(o.runId) || o.runId.length > 128) throw new ContainerRefusal("not a valid run id");
  if (!SCANNER_IMAGE_RE.test(o.image) || o.image.length > 400) throw new ContainerRefusal("not a Docker image name");
  if (!Number.isInteger(o.uid) || !Number.isInteger(o.gid) || o.uid <= 0 || o.gid < 0) throw new ContainerRefusal("the container must not run as root");
  const { memoryMb, cpus, maxMinutes } = o.limits;
  if (!Number.isInteger(memoryMb) || memoryMb < 1) throw new ContainerRefusal("not a valid memory limit");
  if (!Number.isFinite(cpus) || cpus <= 0) throw new ContainerRefusal("not a valid processor limit");
  if (!Number.isInteger(maxMinutes) || maxMinutes < 1) throw new ContainerRefusal("not a valid time limit");
  if (!Number.isSafeInteger(o.deadline) || o.deadline <= 0) throw new ContainerRefusal("not a valid deadline");
  if (o.mounts.some((m) => typeof m !== "object" || m === null || !CHECKED.has(m))) throw new ContainerRefusal("a mount was not checked");
  // every named mount exactly once, and no other
  const wanted = Object.keys(MOUNTS).filter((n) => !(o.github && (n === "sharedCache" || n === "runCache")));
  for (const name of wanted) if (o.mounts.filter((m) => m.name === name).length !== 1) throw new ContainerRefusal(`the mount "${name}" must be given once`);
  if (o.mounts.length !== wanted.length) throw new ContainerRefusal("a mount that is not known");
  const mounts = o.mounts.flatMap((m) => ["--mount", mountText(m)]);
  const deps = o.deps ?? [];
  if (deps.length > 0 && o.github) throw new ContainerRefusal("the GitHub container gets no dependency volume");
  if (new Set(deps).size !== deps.length || deps.some((d) => !DEPENDENCY_FOLDERS.includes(d))) throw new ContainerRefusal("not a valid dependency folder");
  // anonymous volumes: `rm -v` removes them with the container
  for (const d of deps) mounts.push("--mount", `type=volume,target=${MOUNTS.workspace.target}/${d}`);
  const home = HOME_IN_CONTAINER;
  // A quarter of the memory limit (what a tmpfs holds counts as memory), at least 256 MB, at most 2 GB: a test run of a big repository fills 256 MB.
  const tmpMb = Math.min(2048, Math.max(256, Math.floor(memoryMb / 4)));
  const args = [
    "run", "-d", "--init", "--name", o.github ? checkObjectName(`${name}-github`) : name,
    "--label", `scf.install=${o.installId}`,
    "--label", `scf.run=${o.runId}`,
    "--label", `scf.role=${o.github ? "github" : "run"}`,
    "--label", `scf.deadline=${o.deadline}`,
    "--user", `${o.uid}:${o.gid}`,
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--read-only",
    // Docker makes a tmpfs noexec unless told not to. Builds and tests write programs to /tmp and HOME and run them.
    "--tmpfs", `/tmp:rw,exec,nosuid,nodev,size=${tmpMb}m,mode=1777`,
    "--tmpfs", `${home}:rw,exec,nosuid,nodev,size=256m,mode=0700,uid=${o.uid},gid=${o.gid}`,
    "--tmpfs", `${SECRETS_IN_CONTAINER}:rw,nosuid,nodev,noexec,size=1m,mode=0700,uid=${o.uid},gid=${o.gid}`,
    "-e", `HOME=${home}`,
    "--memory", `${memoryMb}m`,
    "--memory-swap", `${memoryMb}m`,
    "--cpus", String(cpus),
    "--pids-limit", String(o.docker === true ? DOCKER_PIDS_LIMIT : PIDS_LIMIT),
    "--network", network,
    "--workdir", MOUNTS.workspace.target,
    ...mounts,
    "--entrypoint", "node",
    o.image,
    RUNNER_IN_CONTAINER, "serve", String(maxMinutes * 60),
  ];
  // a last check of the finished list, before it can reach Docker
  checkDockerArgs(args, { network });
  if (o.docker !== true) return args;
  const at = args.indexOf("no-new-privileges") - 1;
  return [...args.slice(0, at), ...DOCKER_BLOCK, ...args.slice(at + 2)];
}

/**
 * The call that writes the run's credentials into the container (#1452): the runner's `credentials` mode reads them from stdin.
 * Nothing secret is in these arguments.
 */
export function credentialsArgs(ref: string, uid: number, gid: number): string[] {
  const name = checkObjectRef(ref);
  if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid <= 0 || gid < 0) throw new ContainerRefusal("the container must not run as root");
  return checkExec(["exec", "-i", "--user", `${uid}:${gid}`, name, "node", RUNNER_IN_CONTAINER, "credentials", SECRETS_IN_CONTAINER]);
}

/** The call that checks the run image for its tools (#1465): the runner's `check` mode, with names from the fixed list only. */
export function checkToolsArgs(ref: string, tools: readonly string[], uid: number, gid: number): string[] {
  const name = checkObjectRef(ref);
  if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid <= 0 || gid < 0) throw new ContainerRefusal("the container must not run as root");
  const known: readonly string[] = RUN_TOOLS;
  if (tools.length === 0 || new Set(tools).size !== tools.length || tools.some((t) => !known.includes(t))) throw new ContainerRefusal("not a valid tool list");
  return checkExec(["exec", "--user", `${uid}:${gid}`, name, "node", RUNNER_IN_CONTAINER, "check", tools.join(",")]);
}

/** The last check of every `docker exec` list, before it can reach Docker. */
function checkExec(args: string[]): string[] {
  if (args.some((a) => isForbiddenArg(a) || EXEC_NEVER.has(a))) throw new ContainerRefusal("a forbidden Docker option");
  return args;
}

function stepRunnerArgs(mode: "step" | "cancel", ref: string, stepId: string, uid: number, gid: number): string[] {
  const name = checkObjectRef(ref);
  if (!STEP_ID_RE.test(stepId)) throw new ContainerRefusal("not a valid step id");
  if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid <= 0 || gid < 0) throw new ContainerRefusal("the container must not run as root");
  return checkExec(["exec", "--user", `${uid}:${gid}`, name, "node", RUNNER_IN_CONTAINER, mode, stepId]);
}

/** The call that runs one step in the run container (#1466): the runner's `step` mode reads the request file of this id. */
export const stepExecArgs = (ref: string, stepId: string, uid: number, gid: number): string[] => stepRunnerArgs("step", ref, stepId, uid, gid);
/** The run container stands still while the GitHub container works (#1522): nothing in it can change the workspace then. */
export const pauseArgs = (ref: string): string[] => ["pause", checkObjectRef(ref)];
export const unpauseArgs = (ref: string): string[] => ["unpause", checkObjectRef(ref)];
/** The call that stops one step: the runner's `cancel` mode ends the step's process group. */
export const stepCancelArgs = (ref: string, stepId: string, uid: number, gid: number): string[] => stepRunnerArgs("cancel", ref, stepId, uid, gid);

/** `-v` removes the anonymous volumes with the container: a run's own Docker (#1240) and the dependency folders (#1573). */
export const stopArgs = (name: string): string[] => ["rm", "-f", "-v", name];

/** `docker update --cpus`: changes the processor limit of a running container, nothing else. */
export function cpusUpdateArgs(id: string, cpus: number): string[] {
  if (!OBJECT_ID_RE.test(id)) throw new ContainerRefusal("not a valid container reference");
  if (!Number.isFinite(cpus) || cpus < 0.5 || cpus > 64) throw new ContainerRefusal("not a valid processor limit");
  return ["update", "--cpus", String(cpus), id];
}
export const statusArgs = (name: string): string[] => ["inspect", "--format", "{{.State.Status}}", name];
export const logsArgs = (name: string, lines: number): string[] => ["logs", "--tail", String(lines), name];
/** The run containers and proxies of this install (of one run when `runId` is given), found by their labels: `<id> <name> <run id> <role>`. */
export const listArgs = (installId: string, runId?: string): string[] => [
  "ps", "-a", "--no-trunc", ...labelFilters(installId, runId),
  "--format", '{{.ID}} {{.Names}} {{.Label "scf.run"}} {{.Label "scf.role"}}',
];
export const detailArgs = (name: string): string[] => ["inspect", "--format", '{{.Id}} {{.State.Status}} {{index .Config.Labels "scf.deadline"}} {{.State.ExitCode}} {{.State.OOMKilled}}', name];
/** The id of the image a container uses (#1462). */
export const containerImageArgs = (name: string): string[] => ["inspect", "--format", "{{.Image}}", name];

/** A version of this package as part of an image tag (#1461): `1.2.3`, with an optional plain suffix. */
export const IMAGE_VERSION_RE = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.]{1,40})?$/;
/** The pinned Claude Code version: exact `x.y.z`. */
export const PIN_RE = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;

/**
 * The last check of every `docker image`, `pull`, `build` and `tag` list of `scf images build` (#1461): the command never pushes
 * and never exports an image, so `push`, `--push`, `--output`, `-o` and `--load` are refused.
 */
export function checkImageCall(args: readonly string[]): string[] {
  const first = args[0];
  if (first !== "image" && first !== "pull" && first !== "build" && first !== "tag") throw new ContainerRefusal("a forbidden Docker option");
  const bad = (a: string): boolean => a === "push" || a.startsWith("--push") || a.startsWith("--output") || a.startsWith("--load") || (a.startsWith("-o") && !a.startsWith("--"));
  if (args.some(bad)) throw new ContainerRefusal("a forbidden Docker option");
  return [...args];
}

function imageRef(ref: string): string {
  if (typeof ref !== "string" || !SCANNER_IMAGE_RE.test(ref) || ref.length > 400) throw new ContainerRefusal("not a Docker image name");
  return ref;
}

function absolutePath(p: string): string {
  if (typeof p !== "string" || !p.startsWith("/") || /[\u0000-\u001f]/.test(p)) throw new ContainerRefusal("not a usable path");
  return p;
}

/** The label that holds the pinned Claude Code version of a local run image. */
export const CLAUDE_CODE_LABEL = "com.spaghetti-code-foundry.claude-code";
/** The pin label of an image (#1463): an empty line when the image has none. */
export const imagePinArgs = (ref: string): string[] => checkImageCall(["image", "inspect", "--format", `{{index .Config.Labels "${CLAUDE_CODE_LABEL}"}}`, imageRef(ref)]);
/** The dependency volume label of a run image (#1573): an empty line when the image has none. */
export const imageDepsLabelArgs = (ref: string): string[] => checkImageCall(["image", "inspect", "--format", `{{index .Config.Labels "${DEPS_VOLUME_LABEL}"}}`, imageRef(ref)]);
/** The local run image tags and claim tags with their ids (#1463): `<repository>:<tag> sha256:<id>` per line. */
export const runImageListArgs = (): string[] =>
  checkImageCall(["image", "ls", "--no-trunc", "--filter", "reference=scf-run", "--filter", "reference=scf-run-claim", "--format", "{{.Repository}}:{{.Tag}} {{.ID}}"]);

export const imageInspectArgs = (ref: string): string[] => checkImageCall(["image", "inspect", "--format", "{{.Id}}", imageRef(ref)]);
export const imagePullArgs = (ref: string): string[] => checkImageCall(["pull", imageRef(ref)]);
/** Moves a tag onto an image that was built and checked (the promotion of a candidate). */
export const imageTagArgs = (from: string, to: string): string[] => checkImageCall(["tag", imageRef(from), imageRef(to)]);
/** Removes a tag (the candidate's, after the promotion). */
export const imageRmArgs = (ref: string): string[] => checkImageCall(["image", "rm", imageRef(ref)]);

const VERSION_KEY_RE = /^[A-Z][A-Z0-9_]{0,40}$/;
const VERSION_VALUE_RE = /^[A-Za-z0-9._+-]{1,128}$/;

/**
 * The build of the base run image from this code (`scf images build --source`), for a release whose images are not published.
 * The build arguments are the lines of `images/run/versions.env`; the label is the one the published base carries (#1464).
 */
export function imageBuildBaseArgs(o: { dockerfile: string; context: string; versions: Record<string, string>; version: string; tag: string }): string[] {
  const dockerfile = absolutePath(o.dockerfile);
  const context = absolutePath(o.context);
  if (dirname(dockerfile) !== context) throw new ContainerRefusal("the Dockerfile is not inside the build folder");
  if (!VERSION_VALUE_RE.test(o.version)) throw new ContainerRefusal("not a release version");
  const args = ["build", "--quiet", "--file", dockerfile];
  for (const [k, v] of Object.entries(o.versions)) {
    if (!VERSION_KEY_RE.test(k) || !VERSION_VALUE_RE.test(v)) throw new ContainerRefusal("a version line that is not usable");
    args.push("--build-arg", `${k}=${v}`);
  }
  args.push("--label", `com.spaghetti-code-foundry.base-version=${o.version}`, "--tag", imageRef(o.tag), context);
  return checkImageCall(args);
}

/** The build of the local run image: the published base plus Claude Code at the pin. Docker tags only when the build succeeds. */
export function imageBuildArgs(o: { dockerfile: string; context: string; base: string; claudeCodeVersion: string; tag: string }): string[] {
  if (!PIN_RE.test(o.claudeCodeVersion)) throw new ContainerRefusal("not a Claude Code version");
  const dockerfile = absolutePath(o.dockerfile);
  const context = absolutePath(o.context);
  if (dirname(dockerfile) !== context) throw new ContainerRefusal("the Dockerfile is not inside the build folder");
  return checkImageCall([
    "build", "--quiet", "--pull=false", "--file", dockerfile,
    "--build-arg", `BASE_IMAGE=${imageRef(o.base)}`,
    "--build-arg", `CLAUDE_CODE_VERSION=${o.claudeCodeVersion}`,
    "--label", `${CLAUDE_CODE_LABEL}=${o.claudeCodeVersion}`,
    "--tag", imageRef(o.tag),
    context,
  ]);
}
