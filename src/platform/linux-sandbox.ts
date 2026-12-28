// The Linux setup, part "sandbox" (#1236): bubblewrap (`bwrap`) holds a user's run.
//
// Why bubblewrap and not Landlock: Landlock (kernel 5.13+) has no node binding without a new dependency or a helper
// program, cannot hide a path (a step would still see that `/home/other` exists and could list the parent folders),
// has no mount or PID view of its own, and its file rules need a recent kernel for rename, truncate and networking.
// bubblewrap is one small program in every distribution (`apt install bubblewrap`), needs no root, and gives the step
// a new, almost empty file system: what is not mounted does not exist. It also hides other processes (PID namespace),
// so a step cannot read `/proc/<pid>/environ` of the server or of another run.
//
// The rules are the macOS profile's (see `sandboxProfile` in os-sandbox.ts), written as mounts: the step sees the system
// (`/usr`, `/etc`, read-only), a private `/tmp`, `/dev` and `/proc`, and exactly the folders the profile opens. It
// sees no home, no data folder, no other run. It writes only in its run folder (and its tmp inside), the lock folder,
// the mirror and gh folders of the step. What the server alone writes (run.json, live.log, logs, evidence, context,
// delivery, reference copies, step-pids, the lock markers) is mounted read-only over the writable run folder.
//
// A team's step (#785) has a network namespace of its own with one way out, the ports of its profile (linux-net.ts),
// a seccomp filter, and the test slots. What the server writes during a step is handled in held-run.ts.
//
// Limits that differ from macOS, said plainly: a file that the server creates later and that does not exist when the
// step starts (for example `evidence.incomplete`) cannot be mounted read-only, so a step could create it (it is removed
// when the step ends). Outside a team's run the network is shared with the host (no per-port rules, so a step with an
// outbound list is refused, see `LINUX_NETWORK_RULES`) and the host's abstract Unix sockets stay reachable; Unix sockets
// in the file system are not visible at all.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, statSync, mkdirSync, openSync, closeSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, sep } from "node:path";
import { CONTEXT_ATTEMPT_FILE, CONTEXT_BUNDLE_FILE, CONTEXT_SOURCES_DIR } from "../context/version.js";
import { EVIDENCE_DIFF_FILE, EVIDENCE_EVENTS_FILE, EVIDENCE_INCOMPLETE_FILE, EVIDENCE_MANIFEST_FILE } from "../evidence/version.js";
import { REFERENCE_DIR } from "../engine/state.js";
import { DELIVERY_KEYS_DIR, installDir, RUN_DELIVERY_DIR, RUN_PROVENANCE_DIR, type SandboxPaths } from "../engine/os-sandbox.js";
import type { Platform } from "./index.js";
import { NET_DIR, seccompFilter } from "./linux-net.js";

/** The start of a profile text that holds bubblewrap arguments (a macOS profile starts with `(version 1)`). */
export const LINUX_PROFILE_PREFIX = "bwrap:";
export const LINUX_NETWORK_RULES = "The Linux sandbox cannot limit a step to some network ports outside a team's run (an evaluation limit asks for it), so the step was not started.";
/** Why a team's run stops on a Linux computer that cannot give a step its own network. */
export const linuxTeamRefused = (why: string): string => `This computer cannot hold a team's run in a sandbox, so the run was not started. A team's step needs a network of its own and a system call filter: ${why}`;

type Real = (p: string) => string;
const within = (p: string, root: string): boolean => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

/** The file system facts the argument builder needs; a test gives its own. */
export interface LinuxFs {
  exists(p: string): boolean;
  isDir(p: string): boolean;
  /** The target of a symbolic link, or undefined when `p` is not one. */
  link(p: string): string | undefined;
  list(p: string): string[];
}

export const realFs: LinuxFs = {
  exists: (p) => existsSync(p),
  isDir: (p) => {
    try {
      return statSync(p).isDirectory();
    } catch {
      return false;
    }
  },
  link: (p) => {
    try {
      return lstatSync(p).isSymbolicLink() ? readlinkSync(p) : undefined;
    } catch {
      return undefined;
    }
  },
  list: (p) => {
    try {
      return readdirSync(p);
    } catch {
      return [];
    }
  },
};

function deepReal(p: string, real: Real): string {
  try {
    return real(p);
  } catch {
    const parent = dirname(p);
    return parent === p ? p : join(deepReal(parent, real), p.slice(parent.length).replace(/^\/+/, ""));
  }
}

/** Real path of the folder that holds `p`, then the name as given (a link at `p` itself is not followed). */
const namedReal = (p: string, real: Real): string => join(deepReal(dirname(p), real), p.slice(dirname(p).length).replace(/^\/+/, ""));

/** Where `bwrap` is, or undefined. */
export function findBwrap(path = process.env.PATH ?? ""): string | undefined {
  for (const d of [...path.split(delimiter), "/usr/bin", "/usr/local/bin"]) {
    if (!d || !isAbsolute(d)) continue;
    const f = join(d, "bwrap");
    if (existsSync(f)) return f;
  }
  return undefined;
}

/** The flags every step starts with; the probe uses the same ones, so a probe that works means a step starts. */
const BASE_FLAGS = ["--die-with-parent", "--unshare-pid", "--unshare-ipc", "--unshare-cgroup-try"];

export interface BwrapProbe {
  ok: boolean;
  bwrap?: string;
  /** One sentence, for a person: what is wrong and how to fix it. */
  problem?: string;
}

export const BWRAP_MISSING = "bubblewrap is not installed, so a user's run cannot be held. Install it: `sudo apt install bubblewrap` (Debian, Ubuntu), `sudo dnf install bubblewrap` (Fedora, RHEL).";
export const USERNS_OFF = "bubblewrap cannot start because this computer does not allow unprivileged user namespaces, so a user's run cannot be held. Ubuntu 24.04: `sudo apt install apparmor-profiles && sudo cp /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/ && sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict`. Debian: `sudo sysctl -w kernel.unprivileged_userns_clone=1`. If `user.max_user_namespaces` is 0, raise it. A Docker container blocks it by default: run the server on the host, or start the container with `--security-opt seccomp=unconfined --security-opt systempaths=unconfined`.";

/** Really starts a step with an empty file system: `bwrap` exists and a start with its own namespaces works. */
export function linuxSandboxProbe(find: () => string | undefined = findBwrap, run: typeof spawnSync = spawnSync): BwrapProbe {
  const bwrap = find();
  if (!bwrap) return { ok: false, problem: BWRAP_MISSING };
  try {
    const sys = systemMounts(realpathSync, realFs).mounts.flatMap((m) => [m.flag, ...(m.src !== undefined ? [m.src] : []), m.dest]);
    const r = run(bwrap, [...BASE_FLAGS, ...sys, "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "/usr/bin/true"], { encoding: "utf8", stdio: ["ignore", "ignore", "pipe"], timeout: 10_000 });
    if (r.status === 0) return { ok: true, bwrap };
    const err = String(r.stderr ?? "").trim().split("\n")[0] ?? "";
    const userns = /namespace|uid map|Operation not permitted|Permission denied|setting up|Creating new/i.test(err);
    return { ok: false, bwrap, problem: userns ? USERNS_OFF : `bubblewrap does not start here (${err || "no message"}), so a user's run cannot be held.` };
  } catch {
    return { ok: false, bwrap, problem: "bubblewrap did not answer in time, so a user's run cannot be held." };
  }
}

/** The shell words that hand bwrap the seccomp filter on file descriptor 9. */
const WITH_FILTER = ["-c", 'exec 9<"$1" || exit 125; shift; exec "$@"', "sh"];

/** What more a team's step needs: a processor the filter is written for, a network namespace and seccomp. */
export function linuxTeamProbe(bwrap: string, arch: string = process.arch, run: typeof spawnSync = spawnSync): string | undefined {
  const filter = seccompFilter(arch);
  if (!filter) return `the filter is written for x64 and arm64, not ${arch}.`;
  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), "scf-probe-"));
    const file = join(dir, "seccomp.bpf");
    writeFileSync(file, filter, { mode: 0o400 });
    const sys = systemMounts(realpathSync, realFs, false).mounts.flatMap((m) => [m.flag, ...(m.src !== undefined ? [m.src] : []), m.dest]);
    const r = run("/bin/sh", [...WITH_FILTER, file, bwrap, ...BASE_FLAGS, "--unshare-net", "--seccomp", "9", ...sys, "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "/usr/bin/true"], { encoding: "utf8", stdio: ["ignore", "ignore", "pipe"], timeout: 10_000 });
    if (r.status === 0) return undefined;
    return `bubblewrap could not set them up (${String(r.stderr ?? "").trim().split("\n")[0] || "no message"}).`;
  } catch {
    return "the trial did not finish.";
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

let cached: BwrapProbe | undefined;
let teamCached: { problem: string | undefined } | undefined;

/** Why this computer cannot hold a team's step, asked once per process; undefined when it can. */
export function linuxTeamProblem(): string | undefined {
  const base = linuxSandboxStatus();
  if (!base.ok || !base.bwrap) return base.problem ?? BWRAP_MISSING;
  return (teamCached ??= { problem: linuxTeamProbe(base.bwrap) }).problem;
}

/** Forget the trial (tests); with a value, the next probe answers it. */
export function resetLinuxSandboxCache(value?: boolean): void {
  cached = value === undefined ? undefined : { ok: value, bwrap: value ? "/usr/bin/bwrap" : undefined };
  teamCached = value ? { problem: undefined } : undefined;
}

/** The answer of the probe, asked once per process. */
export function linuxSandboxStatus(): BwrapProbe {
  return (cached ??= linuxSandboxProbe());
}

type Mount = { flag: string; src?: string; dest: string };

/** The system the step sees: `/usr` and `/etc` read-only, the `/bin`, `/lib` links, and the folder `resolv.conf` points into. */
function systemMounts(real: Real, fs: LinuxFs, names = true): { mounts: Mount[]; roots: string[] } {
  const mounts: Mount[] = [];
  const roots: string[] = [];
  mounts.push({ flag: "--ro-bind", src: "/usr", dest: "/usr" });
  for (const d of ["/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32"]) {
    const target = fs.link(d);
    if (target !== undefined) mounts.push({ flag: "--symlink", src: target, dest: d });
    else if (fs.isDir(d)) {
      mounts.push({ flag: "--ro-bind", src: d, dest: d });
      roots.push(d);
    }
  }
  mounts.push({ flag: "--ro-bind-try", src: "/etc", dest: "/etc" });
  // /etc/resolv.conf is often a link into /run (systemd-resolved): the folder it points into is mounted read-only.
  // Not for a team's step: it looks up no names, and the folder holds sockets of the resolver that would do it for it.
  const resolv = names ? fs.link("/etc/resolv.conf") : undefined;
  if (resolv !== undefined) {
    const target = isAbsolute(resolv) ? resolv : join("/etc", resolv);
    const folder = dirname(deepReal(target, real));
    if (!within(folder, "/etc") && !within(folder, "/usr") && folder !== "/") {
      mounts.push({ flag: "--ro-bind-try", src: folder, dest: folder });
      roots.push(folder);
    }
  }
  return { mounts, roots };
}

/**
 * The bubblewrap arguments for one step. Pure: `real` is `realpathSync` and `fs` the real file system unless a test gives
 * others. The order is the meaning: the system, a private tmp, read-only folders, writable folders, read-only parts of
 * the writable ones, and last the folders hidden again (the evaluation limit and the delivery keys).
 */
export function bwrapArgs(paths: SandboxPaths, real: Real = realpathSync, fs: LinuxFs = realFs): string[] {
  // a network rule is only held by the bridge of openStepSandbox: without one the step does not start
  const bridge = paths.network?.bridge;
  if (paths.network && !bridge) throw new Error(LINUX_NETWORK_RULES);
  if (!paths.network && paths.outbound && paths.outbound.length > 0) throw new Error(LINUX_NETWORK_RULES);
  const home = deepReal(paths.home, real);
  const data = deepReal(paths.data, real);
  const runDir = namedReal(paths.runDir, real);
  const lockDir = namedReal(paths.lockDir, real);
  const tools = deepReal(paths.tools, real);
  const ro: string[] = [];
  const rw: string[] = [];
  const add = (list: string[], p: string | undefined) => {
    if (p && isAbsolute(p) && !list.includes(p)) list.push(p);
  };

  // the agents' own folders hold their login and settings: no program folder may open them
  const secretDirs = [join(home, ".claude"), join(home, ".codex")];
  const opensSecrets = (d: string) => secretDirs.some((x) => within(x, d));
  const bin = (p: string | undefined) => {
    if (!p || !isAbsolute(p)) return;
    for (const f of [p, deepReal(p, real)]) {
      const d = dirname(f);
      if (d !== "/" && d !== home && !opensSecrets(d)) add(ro, d);
    }
  };
  for (const p of paths.programs ?? []) {
    bin(p);
    if (!p || !isAbsolute(p)) continue;
    // a program that is a script of an npm package (npm, claude) needs the files of its package
    const pkg = installDir(deepReal(p, real));
    if (pkg && !opensSecrets(pkg)) add(ro, pkg);
    // node from a prefix like /opt/node/22 or ~/.nvm/versions/node/v22 (bin/, lib/node_modules/npm): the whole prefix, read-only
    if (p.endsWith("/node")) {
      const prefix = dirname(dirname(deepReal(p, real)));
      if (prefix.split(sep).length > 2 && prefix !== home && !within(prefix, "/usr") && !opensSecrets(prefix)) add(ro, prefix);
    }
  }
  const agent = paths.agentProgram && isAbsolute(paths.agentProgram) ? paths.agentProgram : undefined;
  bin(agent);
  const agentInstall = agent ? installDir(deepReal(agent, real)) : undefined;
  if (agentInstall && !opensSecrets(agentInstall)) add(ro, agentInstall);
  for (const p of paths.userRead ?? []) if (isAbsolute(p)) add(ro, deepReal(p, real));
  add(ro, tools);
  add(ro, paths.hooks ? deepReal(paths.hooks, real) : undefined);
  add(ro, join(data, "known_hosts"));
  if (paths.compiled) {
    add(ro, deepReal(paths.compiled.dir, real));
    for (const f of paths.compiled.files) add(ro, deepReal(f, real));
    for (const d of paths.compiled.dirs ?? []) add(ro, deepReal(d, real));
  }
  for (const p of paths.readOnly ?? []) add(ro, deepReal(p, real));

  const mirror = paths.mirrorDir ? namedReal(paths.mirrorDir, real) : undefined;
  const learnings = namedReal(paths.learnings, real);
  const readOnlyWs = Boolean(paths.workspaceReadOnly);
  const runTmp = join(runDir, "tmp");
  if (readOnlyWs) {
    add(ro, runDir);
    for (const p of [join(runDir, "home"), runTmp, paths.requestsDir ? deepReal(paths.requestsDir, real) : undefined, paths.pushLogDir ? namedReal(paths.pushLogDir, real) : undefined]) add(rw, p);
  } else {
    add(rw, runDir);
    add(rw, lockDir);
    add(rw, mirror);
    add(rw, paths.ghDir ? deepReal(paths.ghDir, real) : undefined);
    add(rw, learnings);
    for (const p of paths.shared ?? []) add(rw, deepReal(p, real));
  }

  // what the server alone writes: read-only over the writable run folder (only what exists can be mounted)
  const serverOnly = [
    join(runDir, "run.json"), join(runDir, "live.log"), join(runDir, "logs"), join(runDir, "skill-lock.json"),
    join(runDir, EVIDENCE_EVENTS_FILE), join(runDir, EVIDENCE_MANIFEST_FILE), join(runDir, EVIDENCE_DIFF_FILE), join(runDir, EVIDENCE_INCOMPLETE_FILE),
    join(runDir, CONTEXT_BUNDLE_FILE), join(runDir, CONTEXT_ATTEMPT_FILE), join(runDir, CONTEXT_SOURCES_DIR),
    join(runDir, RUN_DELIVERY_DIR), join(runDir, RUN_PROVENANCE_DIR), join(runDir, REFERENCE_DIR), join(runDir, "step-pids"), join(lockDir, ".running"),
  ];

  const mounts: Mount[] = [];
  const roots = new Set<string>(["/usr", "/etc", "/tmp"]);
  const system = systemMounts(real, fs, !paths.network);
  mounts.push(...system.mounts);
  for (const r of system.roots) roots.add(r);
  mounts.push({ flag: "--proc", dest: "/proc" }, { flag: "--dev", dest: "/dev" }, { flag: "--tmpfs", dest: "/tmp" });
  const byDepth = (a: string, b: string) => a.split(sep).length - b.split(sep).length;
  for (const p of [...ro].sort(byDepth)) {
    if (within(p, "/usr") || within(p, "/etc")) continue;
    mounts.push({ flag: "--ro-bind-try", src: p, dest: p });
    roots.add(p);
  }
  for (const p of [...rw].sort(byDepth)) {
    mounts.push({ flag: p === runDir ? "--bind" : "--bind-try", src: p, dest: p });
    roots.add(p);
  }
  // the learnings file is a single file: the server makes it (and its folder) before the step
  for (const p of serverOnly) if (!readOnlyWs && fs.exists(p)) mounts.push({ flag: "--ro-bind", src: p, dest: p });
  // the test slots (#785): the slot root to read the governor's files, writable only the slot folders and the workspace's own
  if (paths.slots) {
    const root = deepReal(paths.slots.root, real);
    const own = join(root, "workspaces", paths.slots.workspace);
    mounts.push({ flag: "--ro-bind", src: root, dest: root }, { flag: "--tmpfs", dest: join(root, "workspaces") });
    for (const p of [own, join(root, "shared"), join(root, "large", "shared")]) mounts.push({ flag: "--bind", src: p, dest: p });
    mounts.push({ flag: "--remount-ro", dest: join(root, "workspaces") });
    if (paths.slots.link) mounts.push({ flag: "--symlink", src: root, dest: namedReal(paths.slots.link, real) });
    roots.add(root);
  }
  if (bridge) mounts.push({ flag: "--ro-bind", src: bridge.dir, dest: NET_DIR });
  // the evaluation limit and the delivery keys: hidden again, after every mount that could open them
  const hidden = [...(paths.denyRead ?? []).map((p) => deepReal(p, real)), join(data, DELIVERY_KEYS_DIR)];
  const hide = (p: string) => {
    if (!fs.exists(p) || ![...roots].some((r) => within(p, r))) return;
    mounts.push(fs.isDir(p) ? { flag: "--tmpfs", dest: p } : { flag: "--ro-bind", src: "/dev/null", dest: p });
  };
  for (const p of new Set(hidden)) hide(p);
  // a credentialed connector (#1741): the other steps' config folders are hidden, this step's own stays (read-only)
  if (paths.connectorFolder) {
    const all = namedReal(paths.connectorFolder.all, real);
    // hidden even when it does not exist yet: a sibling step may make it after this profile is built
    if ([...roots].some((r) => within(all, r))) {
      mounts.push({ flag: "--tmpfs", dest: all });
      const own = paths.connectorFolder.own ? namedReal(paths.connectorFolder.own, real) : undefined;
      if (own && fs.exists(own)) mounts.push({ flag: "--ro-bind", src: own, dest: own });
    }
  }
  // the request folders of the shell channels (#1876): the other steps' folders are hidden, this step's own stays writable
  for (const folder of [paths.platformRequests, paths.securityRequests]) {
    if (!folder) continue;
    const all = namedReal(folder.all, real);
    if ([...roots].some((r) => within(all, r))) {
      mounts.push({ flag: "--tmpfs", dest: all });
      const own = folder.own ? namedReal(folder.own, real) : undefined;
      // a mount point inside the sandbox: the step cannot rename or replace it
      if (own && fs.exists(own)) mounts.push({ flag: "--bind", src: own, dest: own });
    }
  }
  // the run folder's files that exist only in a read-only workspace are covered by the read-only run folder itself

  const out = [...BASE_FLAGS];
  // an empty list of outbound hosts means no network at all (a command that needs none: a fix without an install)
  if (bridge) out.push("--unshare-net", "--seccomp", "9");
  else if (paths.outbound) out.push("--unshare-net");
  for (const m of mounts) out.push(m.flag, ...(m.src !== undefined ? [m.src] : []), m.dest);
  return out;
}

/** A profile text for one step: the bubblewrap program and its arguments, as JSON (spawnTarget reads it). */
export function linuxProfile(paths: SandboxPaths, real: Real = realpathSync, fs: LinuxFs = realFs, bwrap: string | undefined = linuxSandboxStatus().bwrap): string {
  if (!bwrap) throw new Error(BWRAP_MISSING);
  // the learnings file is mounted by itself, so it must exist (its folder is made by the server)
  if (fs === realFs && paths.learnings && !paths.workspaceReadOnly) {
    try {
      const f = namedReal(paths.learnings, real);
      if (!existsSync(f) && existsSync(dirname(f))) closeSync(openSync(f, "a", 0o600));
      else if (!existsSync(dirname(f))) {
        mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
        closeSync(openSync(f, "a", 0o600));
      }
    } catch {
      /* the mount is optional; the step then cannot write learnings */
    }
  }
  // The connectors folder (#1741) is hidden by a tmpfs on it, which bwrap cannot make on a read-only run folder when the folder
  // is missing: the server makes it before the step starts, as it makes the learnings file.
  if (fs === realFs && paths.connectorFolder) {
    try {
      mkdirSync(namedReal(paths.connectorFolder.all, real), { recursive: true, mode: 0o700 });
    } catch {
      /* the mount then fails with bwrap's own message */
    }
  }
  // the same for the request folders (#1876): a tmpfs hides them, so the folder is there before the step starts
  for (const folder of [paths.platformRequests, paths.securityRequests]) {
    if (fs !== realFs || !folder) continue;
    try {
      mkdirSync(namedReal(folder.all, real), { recursive: true, mode: 0o700 });
    } catch {
      /* the mount then fails with bwrap's own message */
    }
  }
  const bridge = paths.network?.bridge;
  const wrap = bridge && bridge.ports.length > 0 ? [process.execPath, join(deepReal(paths.tools, real), "net-forward.mjs"), ...bridge.ports.map((p) => `${p}=${NET_DIR}/${p}.sock`), "--"] : undefined;
  return LINUX_PROFILE_PREFIX + JSON.stringify({ bwrap, args: bwrapArgs(paths, real, fs), ...(bridge ? { filter: bridge.filter } : {}), ...(wrap ? { wrap } : {}) });
}

/** The words that start a command inside the profile `text` (from `linuxProfile`), or undefined when it is no Linux profile. */
export function linuxSpawnWords(text: string, cmd: string, args: string[]): string[] | undefined {
  if (!text.startsWith(LINUX_PROFILE_PREFIX)) return undefined;
  const p = JSON.parse(text.slice(LINUX_PROFILE_PREFIX.length)) as { bwrap: string; args: string[]; filter?: string; wrap?: string[] };
  const words = [p.bwrap, ...p.args, "--", ...(p.wrap ?? []), cmd, ...args];
  return p.filter ? ["/bin/sh", ...WITH_FILTER, p.filter, ...words] : words;
}

export const linuxSandbox = (): Platform["sandbox"] => ({ available: () => linuxSandboxStatus().ok });
