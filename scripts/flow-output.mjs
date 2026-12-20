// Writes the generated flows: check all of them first, stage each next to its target, then rename them into place.
//
// Files used in an output folder (none ends in .yaml, so no flow loader takes them for a flow):
//   .<name>.yaml.tmp-<pid>   a staged flow
//   .generation-incomplete   written before the first rename, removed after the last: while it is there the flows may
//                            be a mix of old and new, and src/flow/load.ts refuses them
//   .generation-lock-<pid>   one for each running generator. A pack holds one too, in flows/ and tests/fixtures/flows/:
//                            a generator of an older version does not know the pack lock, only these. It is named after
//                            the npm process, or 0 when that process cannot be told. A 0 lock counts as running while
//                            the pack lock holds; once that lock is gone, the next generator or pack removes it.
//                            (A generator of an older version always takes 0 for running.)
//
// And one in the repository root:
//   .flow-pack-lock          held from npm's prepack to its postpack, so no generator writes while the archive is made.
//                            It names the npm process that packs, and holds as long as that process runs. When the
//                            process cannot be told (Windows, no `ps`), it holds until someone deletes it. No age ends it.
//                            A generator takes it for a moment to remove a left-over 0 lock, so no pack starts then.
//
// Run as a script: `prepack` takes the pack lock, `postpack` checks and drops it, and without an argument it fails when
// an output folder holds an unfinished generation. Both hooks get npm's pid as a second argument (the hook shell's
// $PPID); `ps` is only used when that is not there.
import { execFileSync } from "node:child_process";
import { closeSync, fsyncSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
// Syncing a folder makes its entries (new, renamed or removed files) durable. Windows cannot open a folder for this.
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

export const TEMP_RE = /^\.[^/]+\.ya?ml\.tmp-\d+$/;
export const MARKER = ".generation-incomplete";
const LOCK_RE = /^\.generation-lock-(\d+)$/;
export const PACK_LOCK = ".flow-pack-lock";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
/** packOwner's answer when the system did not answer at all. */
export const NO_ANSWER = "no-answer";
const PS_TRIES = 3;
const PS_PAUSE_MS = 200;

const byCode = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function tempPathOf(path, pid) {
  return join(dirname(path), `.${basename(path)}.tmp-${pid}`);
}

export const realIo = {
  writeFile(path, text) {
    const fd = openSync(path, "w");
    try {
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  },
  rename(from, to) {
    renameSync(from, to);
  },
  syncDir(dir) {
    if (process.platform === "win32") return;
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  },
  /** Makes an empty file, or returns false when it is already there. */
  create(path) {
    try {
      closeSync(openSync(path, "wx"));
      return true;
    } catch (e) {
      if (e.code === "EEXIST") return false;
      throw e;
    }
  },
  read(path) {
    try {
      return readFileSync(path, "utf8");
    } catch (e) {
      if (e.code === "ENOENT") return undefined;
      throw e;
    }
  },
  remove(path) {
    rmSync(path, { force: true });
  },
  list(dir) {
    try {
      return readdirSync(dir);
    } catch (e) {
      if (e.code === "ENOENT") return [];
      throw e;
    }
  },
  alive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return e.code !== "ESRCH";
    }
  },
};

function problemOf(output, seen) {
  if (seen.has(output.path)) return "is written twice";
  if (!output.text.endsWith("\n")) return "does not end with a new line";
  let flow;
  try {
    flow = parse(output.text);
  } catch {
    return "is not valid YAML";
  }
  if (flow?.name !== output.name) return `name is "${flow?.name}", not "${output.name}"`;
  if (!Array.isArray(flow.steps) || flow.steps.length === 0) return "has no steps";
  return undefined;
}

export function validateOutputs(outputs) {
  const seen = new Set();
  for (const output of outputs) {
    const problem = problemOf(output, seen);
    if (problem) throw new Error(`build-flows: ${output.label}: ${problem}; no flow was changed`);
    seen.add(output.path);
  }
}

const filesIn = (dirs, io, wanted) => dirs.flatMap((dir) => io.list(dir).filter(wanted).map((n) => join(dir, n))).sort(byCode);

export function leftoverTemps(dirs, io) {
  return filesIn(dirs, io ?? realIo, (n) => TEMP_RE.test(n));
}

/** Everything that shows a generation did not finish. */
export function unfinished(dirs, io) {
  return filesIn(dirs, io ?? realIo, (n) => n === MARKER || TEMP_RE.test(n));
}

// Every generator makes its own lock file first and then looks for the others, so of two that overlap at least one
// sees the other and stops. The file of a process that no longer runs is removed; no one else uses that name.
function lock(dirs, io, pid, held, packPath) {
  for (const dir of dirs) {
    const own = join(dir, `.generation-lock-${pid}`);
    io.writeFile(own, "");
    held.push(own);
    for (const name of io.list(dir)) {
      const other = Number(LOCK_RE.exec(name)?.[1] ?? pid);
      if (other === pid) continue;
      const path = join(dir, name);
      // 0 is no process: such a lock belongs to a pack, and is left over when no pack stands behind it.
      const running = other === 0 ? !removeLeftovers([path], packPath, io, pid) : io.alive(other);
      if (running) throw new Error(`build-flows: another run is writing the flows (process ${other}); no flow was changed. If no such run exists, delete ${path}`);
      if (other !== 0) io.remove(path);
    }
  }
}

/** What a pack lock says, or undefined when its text is not a JSON object. */
function lockInfo(text) {
  try {
    const { owner, near, at } = JSON.parse(text);
    return {
      owner: Number.isInteger(owner) && owner > 0 ? owner : undefined,
      near: Array.isArray(near) ? near : [],
      written: typeof at === "string",
    };
  } catch {
    return undefined;
  }
}

// Only a lock whose npm process is known to be gone is ignored. An empty or half-written lock holds.
function packHolds(text, io) {
  if (text === undefined) return false;
  const owner = lockInfo(text)?.owner;
  return owner === undefined || io.alive(owner);
}

function refusePack(path, io) {
  if (!packHolds(io.read(path), io)) return;
  throw new Error(`build-flows: a package is being made (npm pack or npm publish); no flow was changed. If none runs, delete ${path}; the next npm run flows removes the generation locks it left`);
}

// Removes generation locks of a pack that is over, or returns false when a pack may stand behind them. No pack may
// start between that check and the removal, or its own lock would be removed: the pack lock is taken for that time.
function removeLeftovers(paths, packPath, io, pid) {
  const remove = () => {
    for (const path of paths) io.remove(path);
    return true;
  };
  if (!io.create(packPath)) {
    // A lock that names a gone process is never replaced, so no pack can start while it is there. A lock that has just
    // gone says nothing: another pack may take it at once.
    const text = io.read(packPath);
    return text === undefined || packHolds(text, io) ? false : remove();
  }
  try {
    io.writeFile(packPath, `${JSON.stringify({ owner: pid, at: new Date().toISOString() })}\n`);
    return remove();
  } finally {
    io.remove(packPath);
  }
}

function replaceAll(outputs, dirs, io, pid) {
  const temps = outputs.map((o) => tempPathOf(o.path, pid));
  const markers = dirs.map((dir) => join(dir, MARKER));
  // A marker of an earlier run stays until this run has replaced every flow.
  const earlier = new Set(filesIn(dirs, io, (n) => n === MARKER));
  // Order matters after a crash: the staged files and the marker must be on disk before the first rename, and the
  // renames before the marker is removed. Each step is followed by a sync of the folders it changed.
  let current;
  try {
    for (const [i, output] of outputs.entries()) {
      current = output.label;
      io.writeFile(temps[i], output.text);
    }
    for (const dir of dirs) {
      current = dir;
      io.syncDir(dir);
    }
    for (const marker of markers) {
      current = marker;
      io.writeFile(marker, "npm run flows did not finish. Run it again.\n");
    }
    for (const dir of dirs) {
      current = dir;
      io.syncDir(dir);
    }
  } catch (e) {
    for (const path of [...temps, ...markers.filter((m) => !earlier.has(m))]) io.remove(path);
    throw new Error(`build-flows: could not write ${current} (${e.code ?? e.message}); no flow was changed`, { cause: e });
  }
  for (const [i, output] of outputs.entries()) {
    try {
      io.rename(temps[i], output.path);
    } catch (e) {
      throw new Error(`build-flows: could not replace ${output.label} (${e.code ?? e.message}); ${i} of ${outputs.length} flows were replaced — run npm run flows again`, { cause: e });
    }
  }
  for (const dir of dirs) io.syncDir(dir);
  for (const marker of markers) io.remove(marker);
  for (const dir of dirs) io.syncDir(dir);
  return earlier.size > 0;
}

export function commitOutputs(outputs, io, pid, packLock) {
  const files = io ?? realIo;
  const own = pid ?? process.pid;
  validateOutputs(outputs);
  const dirs = [...new Set(outputs.map((o) => dirname(o.path)))].sort(byCode);
  const locks = [];
  const packPath = packLock ?? join(ROOT, PACK_LOCK);
  try {
    try {
      lock(dirs, files, own, locks, packPath);
    } catch (e) {
      // A pack holds generation locks too, and its own message is clearer.
      refusePack(packPath, files);
      throw e;
    }
    // After our own locks, as startPack looks for them after it made its lock: of the two at least one sees the other.
    refusePack(packPath, files);
    const removed = leftoverTemps(dirs, files);
    for (const path of removed) files.remove(path);
    const interrupted = replaceAll(outputs, dirs, files, own);
    return { written: outputs.map((o) => o.label), removed, resumed: interrupted || removed.length > 0 };
  } finally {
    for (const path of locks) files.remove(path);
  }
}

const packDirs = (root) => [join(root, "flows"), join(root, "tests", "fixtures", "flows")];

/** Why this checkout must not be packaged, or undefined. */
export function packProblem(root, io) {
  const left = unfinished(packDirs(root), io);
  return left.length ? `build-flows: an unfinished flow generation is left (${left.join(", ")}); run npm run flows` : undefined;
}

const holdPath = (dir, pid) => join(dir, `.generation-lock-${pid}`);

// The pack's own generation locks, for a generator that does not know the pack lock. A path is noted before it is
// written, so that a half-written file is removed too.
function holdForPack(root, io, pid, held) {
  for (const dir of packDirs(root)) {
    const path = holdPath(dir, pid);
    held.push(path);
    try {
      io.writeFile(path, `npm pack or npm publish (see ${PACK_LOCK})\n`);
    } catch (e) {
      if (e.code !== "ENOENT") throw e; // a folder that is not there has no flows to protect
    }
  }
}

function releaseHolds(root, io, pid) {
  for (const dir of packDirs(root)) io.remove(holdPath(dir, pid));
}

function runningGenerator(root, io, own) {
  for (const dir of packDirs(root)) {
    for (const name of io.list(dir)) {
      const pid = Number(LOCK_RE.exec(name)?.[1] ?? 0);
      if (pid && pid !== own && io.alive(pid)) return `build-flows: npm run flows is writing the flows (process ${pid}); pack again when it has finished`;
    }
  }
  return undefined;
}

function psOf(pid) {
  const line = execFileSync("ps", ["-o", "ppid=", "-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  const space = line.indexOf(" ");
  const ppid = Number(line.slice(0, space));
  if (space < 0 || !Number.isInteger(ppid)) throw new Error("ps gave no usable answer");
  return { ppid, command: line.slice(space + 1).trim() };
}

function npmIn(parent, ps) {
  const first = ps(parent);
  if (first.command.startsWith("npm ")) return parent;
  return ps(first.ppid).command.startsWith("npm ") ? first.ppid : undefined;
}

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * The npm process that runs this lifecycle script: the parent, or the grandparent when npm's shell stays in between.
 * Undefined when neither is npm or there is no `ps`, so that a short-lived shell is never taken for the owner.
 * NO_ANSWER when `ps` failed on every try.
 */
export function packOwner(parent = process.ppid, ps = psOf, tries = PS_TRIES, wait = pause) {
  for (let i = 1; i <= tries; i++) {
    try {
      return npmIn(parent, ps);
    } catch (e) {
      if (e?.code === "ENOENT") return undefined;
      if (i < tries) wait(PS_PAUSE_MS);
    }
  }
  return NO_ANSWER;
}

/** The parent of a process as Linux's /proc tells it, or undefined. */
function procParent(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The command name, in brackets, may hold spaces: the fields are counted from its end.
    return Number.parseInt(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1], 10);
  } catch {
    return undefined;
  }
}

/** The parent and, where it can be told without `ps`, the grandparent of this process. */
function ancestors() {
  return [process.ppid, procParent(process.ppid)].filter((pid) => pid > 1);
}

/** The process that packs: the pid npm's hook shell passes as $PPID, else what `discover` (ps) says. */
export function hookOwner(arg, discover = packOwner) {
  const pid = /^\d{1,10}$/.test(arg ?? "") ? Number.parseInt(arg, 10) : 0;
  return pid > 1 ? pid : discover();
}

/** Takes the pack lock (npm's prepack). Returns why the package cannot be made, or undefined. */
export function startPack(root, io, owner, mine = ancestors) {
  if (owner === NO_ANSWER) {
    return "build-flows: could not tell which npm process makes the package (ps did not answer); nothing was locked, pack again";
  }
  const files = io ?? realIo;
  const path = join(root, PACK_LOCK);
  // Only one of two can make the file, and a lock that is there is never replaced.
  if (!files.create(path)) {
    return `build-flows: another package is being made, or one stopped halfway; if none runs, delete ${path}; the next pack or npm run flows then removes the generation locks it left`;
  }
  const held = [];
  let problem;
  try {
    // Without an owner the lock keeps the processes around this one, so that postpack can still know it as its own.
    const near = owner === undefined ? mine() : undefined;
    files.writeFile(path, `${JSON.stringify({ owner, near, at: new Date().toISOString() })}\n`);
    // We hold the pack lock, so a 0 lock here is left over from a pack without an owner.
    if (owner !== undefined) releaseHolds(root, files, 0);
    holdForPack(root, files, owner ?? 0, held);
    problem = packProblem(root, files) ?? runningGenerator(root, files, owner);
  } catch (e) {
    problem = `build-flows: could not take the pack lock (${e.code ?? e.message})`;
  }
  if (problem) {
    for (const hold of held) files.remove(hold);
    files.remove(path);
  }
  return problem;
}

// Is this the lock that this pack's prepack wrote? `owner` is what packOwner says now, which need not be what it said
// then. Two different npm processes are never the same pack; without an answer now, the recorded one must be above us.
function isOurs(lock, owner, mine) {
  if (!lock) return false;
  const known = typeof owner === "number";
  if (lock.owner !== undefined) return known ? lock.owner === owner : mine().includes(lock.owner);
  return lock.written && (!known || lock.near.includes(owner));
}

/** Checks and drops the pack lock (npm's postpack). Returns why the package must not be used, or undefined. */
export function endPack(root, io, owner, mine = ancestors) {
  const files = io ?? realIo;
  const path = join(root, PACK_LOCK);
  const own = typeof owner === "number" ? owner : undefined;
  const text = files.read(path);
  if (text === undefined) {
    // No pack holds the lock, so a generation lock without a process is left over too.
    if (own !== undefined) releaseHolds(root, files, own);
    removeLeftovers(packDirs(root).map((dir) => holdPath(dir, 0)), path, files, process.pid);
    return "build-flows: the pack lock was removed while the package was made, so a flow generation may have run; do not use this package, make it again";
  }
  const lock = lockInfo(text);
  // The lock of another pack stays, with its generation locks: it still protects that one.
  if (!isOurs(lock, owner, mine)) {
    if (own !== undefined) releaseHolds(root, files, own);
    return `build-flows: the pack lock belongs to another package, so a flow generation may have run; do not use this package, make it again. If none runs, delete ${path}; the next pack or npm run flows then removes the generation locks it left`;
  }
  const problem = packProblem(root, files);
  releaseHolds(root, files, lock.owner ?? 0);
  files.remove(path);
  return problem;
}

function runScript(step) {
  const owner = () => (process.platform === "win32" ? undefined : hookOwner(process.argv[3]));
  if (step === "prepack") return startPack(ROOT, realIo, owner());
  if (step === "postpack") return endPack(ROOT, realIo, owner());
  return packProblem(ROOT);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problem = runScript(process.argv[2]);
  if (problem) {
    console.error(problem);
    process.exitCode = 1;
  }
}
