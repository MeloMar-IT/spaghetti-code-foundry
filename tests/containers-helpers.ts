// Shared helpers of the container service tests (#1450): an in-memory `docker` (no process is started) and a harness of options.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import type { ContainersConfig } from "../src/config.js";
import { containerName } from "../src/containers/names.js";
import { type DockerExec, type DockerResult, type ServiceEvent, type ServiceOptions, handleRequest, newServiceState } from "../src/containers/service.js";

/** The image id of a reference in the fake (#1462): an id is its own id, a name has the id of its hash. */
export const imageId = (ref: string): string => (ref.startsWith("sha256:") ? ref : `sha256:${createHash("sha256").update(ref).digest("hex")}`);

export const INSTALL = "0123456789abcdef0123456789abcdef";
/** The name of run r1 whose run.json has no story or flow (the harness writes `{}`): `scf-run-<ending>`. */
export const NAME = containerName(INSTALL, "r1");
/** A name of the old kind (before #1512): `scf-<install12>-<run id>`; its proxy added `.egress`. */
export const oldName = (runId: string, install = INSTALL): string => `scf-${install.slice(0, 12)}-${runId}`;
/** The full id of an object that a test seeded with a short id: a 64-character hex id stays, any other text is hashed. */
export const fullId = (id: string): string => (/^[a-f0-9]{64}$/.test(id) ? id : createHash("sha256").update(`box:${id}`).digest("hex"));
/** The name of the box that an id or a name stands for now (call it before the command: `rm` takes the box away). */
export const nameOfRef = (mem: { boxes: Map<string, { id: string }> }, ref: string): string =>
  mem.boxes.has(ref) ? ref : ([...mem.boxes].find(([, b]) => fullId(b.id) === ref)?.[0] ?? ref);
/** The full id that the fake gives the box with this name now (the service acts on ids): "" when there is none. */
export const idOf = (mem: { boxes: Map<string, { id: string }> }, name: string): string => fullId(mem.boxes.get(name)?.id ?? "");
/** The id of a network in the fake: the hash of its name. */
export const netId = (name: string): string => createHash("sha256").update(`net:${name}`).digest("hex");

export interface Box {
  id: string;
  status: string;
  labels: Record<string, string>;
  /** What `docker inspect` says of an exited container (#1466). */
  exitCode?: number;
  oomKilled?: boolean;
  /** The networks this container is on (a network cannot be removed while one is). */
  networks?: string[];
  /** The processor limit after a `docker update --cpus` (the fake keeps the text it was given). */
  cpus?: string;
  /** How many times `logs` was asked (a proxy reports `listening` after `proxy.readyAfter` looks). */
  looks?: number;
  /** The image the container was made from, as it was asked for. */
  image?: string;
}

export interface Net {
  internal: boolean;
  driver: string;
  labels: Record<string, string>;
  options: Record<string, string>;
}

/** The labels of an `--label k=v` list. */
export function labelsOf(args: string[]): Record<string, string> {
  const labels: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== "--label") continue;
    const v = args[i + 1] ?? "";
    const eq = v.indexOf("=");
    labels[v.slice(0, eq)] = v.slice(eq + 1);
  }
  return labels;
}

/** The `--filter label=k=v` pairs of a list call. */
export function filtersOf(args: string[]): [string, string][] {
  return args.flatMap((a, i): [string, string][] => {
    if (args[i - 1] !== "--filter" || !a.startsWith("label=")) return [];
    const kv = a.slice("label=".length);
    const eq = kv.indexOf("=");
    return [[kv.slice(0, eq), kv.slice(eq + 1)]];
  });
}

export interface MemoryDocker {
  exec: DockerExec;
  /** Every call, as its argument list, in order. */
  calls: string[][];
  /** What was written to the standard input of a call (the run credentials), in order. */
  inputs: string[];
  boxes: Map<string, Box>;
  /** Commands that fail like a stopped daemon (not "No such object"). */
  fail: Set<string>;
  /** `run` makes the container and then fails (an unknown outcome). */
  failAfterRun: boolean;
  /** How `inspect` says that a name does not exist. The default is Docker 29's wording. */
  noSuchObject: string;
  /** A command waits for the function's promise before it answers. */
  gate: Map<string, () => Promise<void>>;
  /** The networks (#1468), by name. */
  networks: Map<string, Net>;
  /** The images on this computer (#1461), by reference. */
  images: Set<string>;
  /** Tags made with `docker tag`: the id they name (#1463). Every other name has the id of its hash. */
  tagIds: Map<string, string>;
  /** The labels of an image (#1464), by reference; an image without an entry has none (`null` in the answer). */
  imageLabels: Map<string, Record<string, string>>;
  /** The references a `docker pull` can fetch (#1464); the pull adds them to `images`. */
  pullable: Set<string>;
  /** How the proxy container behaves: it prints `listening` after `readyAfter` looks (never: `Infinity`), or exits when it starts. */
  proxy: { readyAfter: number; exitOnStart: boolean };
}

/** The key of a failing command: `network create` for `docker network create`. */
const commandKey = (args: string[]): string => (args[0] === "network" ? `network ${args[1] ?? ""}` : (args[0] ?? ""));

const ok = (stdout = ""): DockerResult => ({ code: 0, stdout, stderr: "", timedOut: false });
const fails = (stderr: string, code = 1): DockerResult => ({ code, stdout: "", stderr, timedOut: false });

/** The docker commands of the service, answered from memory. */
export function memoryDocker(): MemoryDocker {
  let nextId = 1;
  const idOfRef = (ref: string): string => mem.tagIds.get(ref) ?? imageId(ref);
  const mem: MemoryDocker = {
    calls: [],
    inputs: [],
    boxes: new Map(),
    fail: new Set(),
    failAfterRun: false,
    noSuchObject: "error: no such object",
    gate: new Map(),
    networks: new Map(),
    images: new Set(),
    tagIds: new Map(),
    imageLabels: new Map(),
    pullable: new Set(),
    proxy: { readyAfter: 0, exitOnStart: false },
    exec: async (args, _timeoutMs, _signal, input) => {
      mem.calls.push(args);
      if (input !== undefined) mem.inputs.push(input);
      const cmd = args[0] ?? "";
      const key = commandKey(args);
      await (mem.gate.get(key) ?? mem.gate.get(cmd))?.();
      if (mem.fail.has(key) || mem.fail.has(cmd)) return fails("Cannot connect to the Docker daemon. Is the docker daemon running?");
      const last = args[args.length - 1] ?? "";
      const after = (flag: string): string => args[args.indexOf(flag) + 1] ?? "";
      if (cmd === "network") return network(args);
      switch (cmd) {
        case "run":
        case "create": {
          const name = after("--name");
          if (mem.boxes.has(name)) return fails(`Conflict. The container name "/${name}" is already in use by container "x"`, 125);
          const labels = labelsOf(args);
          const net = after("--network");
          if (net && !mem.networks.has(net)) return fails(`docker: Error response from daemon: network ${net} not found.`, 125);
          const image = args[args.indexOf("--entrypoint") + 2] ?? "";
          if (image.startsWith("sha256:") && ![...mem.images].some((i) => imageId(i) === image)) return fails(`Unable to find image '${image}' locally`, 125);
          if (image && !image.startsWith("sha256:")) mem.images.add(image); // Docker pulls what is not there
          const id = `id${String(nextId++).padStart(4, "0")}`;
          mem.boxes.set(name, { id, status: cmd === "run" ? "running" : "created", labels, networks: net ? [net] : [], image });
          return mem.failAfterRun && cmd === "run" ? fails("context deadline exceeded") : ok(`${fullId(id)}\n`);
        }
        case "start": {
          const box = boxOf(last)?.[1];
          if (!box) return fails(`Error: No such container: ${last}`);
          box.status = mem.proxy.exitOnStart ? "exited" : "running";
          return ok(`${last}\n`);
        }
        case "exec":
          // `docker exec -i … credentials`: fails when the container is not there (an id or a name)
          return boxOf(args[args.indexOf("--user") + 2] ?? "") ? ok() : fails("Error: No such container");
        case "pause":
        case "unpause": {
          const box = boxOf(last)?.[1];
          if (!box) return fails(`Error: No such container: ${last}`);
          if (box.status !== (cmd === "pause" ? "running" : "paused")) return fails(`Error response from daemon: container is ${box.status}`);
          box.status = cmd === "pause" ? "paused" : "running";
          return ok(`${last}\n`);
        }
        case "update": {
          // `docker update --cpus N <id>`: the processor limit of a running container
          const hit = boxOf(last);
          if (!hit) return fails(`Error: No such container: ${last}`);
          hit[1].cpus = args[args.indexOf("--cpus") + 1];
          return ok(`${last}\n`);
        }
        case "rm": {
          const hit = boxOf(last);
          if (!hit) return fails(`Error: No such container: ${last}`);
          mem.boxes.delete(hit[0]);
          return ok();
        }
        case "inspect": {
          const box = boxOf(last)?.[1];
          if (!box) return fails(`${mem.noSuchObject}: ${last}`);
          const format = after("--format");
          if (format === "{{.Image}}") return ok(`${imageId(box.image ?? "")}\n`);
          if (format.includes(".Id")) return ok(`${fullId(box.id)} ${box.status} ${box.labels["scf.deadline"] ?? ""} ${box.exitCode ?? 0} ${box.oomKilled === true}\n`);
          return ok(`${box.status}\n`);
        }
        case "logs": {
          const box = boxOf(last)?.[1];
          if (!box) return fails(`Error: No such container: ${last}`);
          if (box.labels["scf.role"] === "egress") {
            box.looks = (box.looks ?? 0) + 1;
            return ok(box.status === "running" && box.looks > mem.proxy.readyAfter ? "listening 3128\n" : "");
          }
          const n = Number.parseInt(after("--tail"), 10);
          return ok(Array.from({ length: n }, (_, i) => `line ${i + 1}\n`).join(""));
        }
        case "ps": {
          // `ps -a --no-trunc --filter label=k=v … --format "{{.ID}} {{.Names}} {{.Label "scf.run"}} {{.Label "scf.role"}}"`: every filter must match
          const wanted = filtersOf(args);
          const rows = [...mem.boxes].filter(([, b]) => wanted.every(([k, v]) => b.labels[k] === v));
          return ok(rows.map(([name, b]) => `${fullId(b.id)} ${name} ${b.labels["scf.run"] ?? ""} ${b.labels["scf.role"] ?? ""}\n`).join(""));
        }
        case "pull":
          // `docker pull <ref>` (#1464): only what `mem.pullable` names can be fetched
          if (!mem.pullable.has(last)) return fails(`Error response from daemon: manifest for ${last} not found`);
          mem.images.add(last);
          return ok();
        case "build":
          mem.images.add(args[args.indexOf("--tag") + 1] ?? "");
          return ok("sha256:built\n");
        case "tag":
          // the new tag names the same image (#1463)
          if (!mem.images.has(args[1] ?? "")) return fails(`Error response from daemon: No such image: ${args[1] ?? ""}`);
          mem.images.add(args[2] ?? "");
          mem.tagIds.set(args[2] ?? "", idOfRef(args[1] ?? ""));
          return ok();
        case "image": {
          // `docker image ls` (#1463): `<repository>:<tag> <id>` for the references of scf-run and its claim tags
          if (args[1] === "ls") return ok([...mem.images].filter((i) => i.startsWith("scf-run:") || i.startsWith("scf-run-claim:")).map((i) => `${i} ${idOfRef(i)}\n`).join(""));
          // `docker image rm <ref>`: never forced, so it refuses the last tag of an image that a container uses
          if (args[1] === "rm") {
            if (!mem.images.has(last)) return fails(`Error response from daemon: No such image: ${last}`);
            const id = idOfRef(last);
            const lastTag = ![...mem.images].some((i) => i !== last && idOfRef(i) === id);
            if (lastTag && [...mem.boxes.values()].some((b) => b.image !== undefined && idOfRef(b.image) === id)) {
              return fails(`Error response from daemon: conflict: unable to remove repository reference "${last}" (must force) - container is using its referenced image`);
            }
            mem.images.delete(last);
            mem.tagIds.delete(last);
            return ok(`Untagged: ${last}\n`);
          }
          // `docker image inspect --format … <ref>` (#1461)
          const found = args[1] === "inspect" && (mem.images.has(last) || [...mem.images].some((i) => idOfRef(i) === last));
          if (!found) return fails(`Error response from daemon: No such image: ${last}`);
          if (after("--format").includes(".Config.Labels")) {
            const key = [...mem.images].find((i) => i === last || idOfRef(i) === last) ?? last;
            const labels = mem.imageLabels.get(key);
            // the pin check asks for one label (#1463), the base check for all of them (#1464)
            const one = /Config\.Labels "([^"]+)"/.exec(after("--format"));
            if (one) return ok(`${labels?.[one[1] ?? ""] ?? ""}\n`);
            return ok(`${JSON.stringify(labels ?? null)}\n`);
          }
          return ok("sha256:present\n");
        }
        default:
          return fails(`unknown command ${cmd}`);
      }
    },
  };
  /** A container by its id or its name: `[name, box]`. */
  function boxOf(ref: string): [string, Box] | undefined {
    const byName = mem.boxes.get(ref);
    if (byName) return [ref, byName];
    return [...mem.boxes].find(([, b]) => fullId(b.id) === ref);
  }
  /** A network's name by its id or its name. */
  function netOf(ref: string): string | undefined {
    return mem.networks.has(ref) ? ref : [...mem.networks.keys()].find((n) => netId(n) === ref);
  }
  /** `docker network …`: create (fails when the name exists), inspect, connect, rm (fails while a container is on it) and ls. */
  function network(args: string[]): DockerResult {
    const sub = args[1] ?? "";
    const last = args[args.length - 1] ?? "";
    const after = (flag: string): string => args[args.indexOf(flag) + 1] ?? "";
    switch (sub) {
      case "create": {
        if (mem.networks.has(last)) return fails(`Error response from daemon: network with name ${last} already exists`);
        const options: Record<string, string> = {};
        for (let i = 0; i < args.length; i++) {
          if (args[i] !== "--opt") continue;
          const [k = "", ...v] = (args[i + 1] ?? "").split("=");
          options[k] = v.join("=");
        }
        mem.networks.set(last, { internal: args.includes("--internal"), driver: after("--driver") || "bridge", labels: labelsOf(args), options });
        return ok(`${last}\n`);
      }
      case "inspect": {
        const n = mem.networks.get(netOf(last) ?? "");
        if (!n) return fails(`Error: No such network: ${last}`);
        return ok(`${n.internal} ${n.driver} ${n.labels["scf.install"] ?? ""} ${n.labels["scf.run"] ?? ""} ${n.options["com.docker.network.bridge.inhibit_ipv4"] ?? ""} ${n.options["com.docker.network.bridge.enable_icc"] ?? ""}\n`);
      }
      case "connect": {
        const box = boxOf(last)?.[1];
        const name = args[2] ?? "";
        if (!mem.networks.has(name)) return fails(`Error response from daemon: network ${name} not found`);
        if (!box) return fails(`Error: No such container: ${last}`);
        box.networks = [...(box.networks ?? []), name];
        return ok();
      }
      case "rm": {
        const name = netOf(last);
        if (name === undefined) return fails(`Error: No such network: ${last}`);
        if ([...mem.boxes.values()].some((b) => b.networks?.includes(name))) return fails(`Error response from daemon: network ${last} has active endpoints`);
        mem.networks.delete(name);
        return ok(`${last}\n`);
      }
      case "ls": {
        // `network ls --no-trunc --filter label=k=v … --format "{{.ID}} {{.Name}} {{.Label "scf.run"}}"`: every filter must match
        const wanted = filtersOf(args);
        const has = (n: Net): boolean => wanted.every(([k, v]) => n.labels[k] === v);
        return ok([...mem.networks].filter(([, n]) => has(n)).map(([name, n]) => `${netId(name)} ${name} ${n.labels["scf.run"] ?? ""}\n`).join(""));
      }
      default:
        return fails(`unknown command network ${sub}`);
    }
  }
  return mem;
}

/** Holds the next answers of one command: `arrived` resolves when a call reaches the fake, `release` lets it answer. */
export function hold(mem: MemoryDocker, cmd: string): { arrived: Promise<void>; release: () => void } {
  let arrive!: () => void;
  let release!: () => void;
  const arrived = new Promise<void>((r) => (arrive = r));
  const open = new Promise<void>((r) => (release = r));
  mem.gate.set(cmd, async () => {
    arrive();
    await open;
  });
  return { arrived, release: () => release() };
}

export function makeRoot(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "csv-")));
}

let seq = 0;

/** Writes a live driver lock (this process) into a run folder. */
export function drive(runDir: string): void {
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "driver.lock"), JSON.stringify({ version: 1, pid: process.pid, host: hostname(), startedAt: new Date().toISOString(), token: "t" }));
}

/** Makes `runs/<id>` of a harness with its workspace, exchange folders and run.json; returns the run folder. */
export function addRun(h: { data: string }, runId: string, run: object = {}): string {
  const dir = join(h.data, "runs", runId);
  mkdirSync(join(dir, "workspace"), { recursive: true });
  for (const sub of ["requests", "results"]) mkdirSync(join(dir, "container", sub), { recursive: true });
  mkdirSync(join(dir, "files"), { recursive: true });
  writeFileSync(join(dir, "run.json"), JSON.stringify(run));
  return dir;
}

export interface Harness {
  o: ServiceOptions;
  st: ReturnType<typeof newServiceState>;
  mem: MemoryDocker;
  logs: string[];
  events: ServiceEvent[];
  data: string;
  runDir: string;
  req(r: unknown): ReturnType<typeof handleRequest>;
  /** Resolves when `count` events of `kind` have been emitted (possibly already). */
  waitFor(kind: ServiceEvent["kind"], count?: number): Promise<void>;
}

/** Options of a service for one test: a data folder with run r1 and its workspace, the in-memory docker and a fixed config. */
export function harness(root: string, over: Partial<ServiceOptions> = {}, config: Partial<ContainersConfig> = {}): Harness {
  const data = join(root, `t${seq++}`, "data");
  const runDir = join(data, "runs", "r1");
  mkdirSync(join(runDir, "workspace"), { recursive: true });
  // the exchange folders the engine makes before it asks for a start, and the tools and hooks folders of the mounts
  for (const sub of ["requests", "results"]) mkdirSync(join(runDir, "container", sub), { recursive: true });
  mkdirSync(join(runDir, "files"), { recursive: true });
  const toolsDir = join(root, `t${seq - 1}`, "tools");
  mkdirSync(toolsDir, { recursive: true });
  writeFileSync(join(runDir, "run.json"), "{}");
  const mem = memoryDocker();
  const logs: string[] = [];
  const events: ServiceEvent[] = [];
  const waiting: { kind: string; count: number; resolve: () => void }[] = [];
  const emitted = (kind: string, count: number): boolean => events.filter((e) => e.kind === kind).length >= count;
  const o: ServiceOptions = {
    socketPath: join(data, "containers", "service.sock"),
    dataDir: data,
    runsDir: join(data, "runs"),
    toolsDir,
    installId: INSTALL,
    config: () => ({ image: "example.invalid/scf-run:test", memory_mb: 2048, cpus: 2, test_cpus: 4, max_minutes: 120, runs: "off", allowed_images: [], ...config }),
    docker: mem.exec,
    log: (l) => logs.push(l),
    uid: 501,
    gid: 20,
    retryMs: 10,
    registry: async () => undefined, // tests never reach the network
    onEvent: (e) => {
      events.push(e);
      for (const w of waiting.filter((x) => x.kind === e.kind && emitted(x.kind, x.count))) w.resolve();
    },
    ...over,
  };
  const st = newServiceState();
  return {
    o,
    st,
    mem,
    logs,
    events,
    data,
    runDir,
    req: (r) => handleRequest(typeof r === "string" ? r : JSON.stringify(r), o, st),
    waitFor: (kind, count = 1) =>
      new Promise<void>((resolve) => {
        if (emitted(kind, count)) resolve();
        else waiting.push({ kind, count, resolve });
      }),
  };
}
