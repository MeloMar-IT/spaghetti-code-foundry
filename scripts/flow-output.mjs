// Writes the generated flows: check all of them first, stage each next to its target, then rename them into place.
//
// Files used in an output folder (none ends in .yaml, so no flow loader takes them for a flow):
//   .<name>.yaml.tmp-<pid>   a staged flow
//   .generation-incomplete   written before the first rename, removed after the last: while it is there the flows may
//                            be a mix of old and new, and src/flow/load.ts refuses them
//   .generation-lock-<pid>   one for each running generator
//
// And one in the repository root:
//   .flow-pack-lock          held from npm's prepack to its postpack, so no generator writes while the archive is made.
//                            It names the npm process that packs, and holds as long as that process runs. When the
//                            process cannot be told (Windows), it holds until someone deletes it. No age ends it.
//
// Run as a script: `prepack` takes the pack lock, `postpack` checks and drops it, and without an argument it fails when
// an output folder holds an unfinished generation.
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
function lock(dirs, io, pid, held) {
  for (const dir of dirs) {
    const own = join(dir, `.generation-lock-${pid}`);
    io.writeFile(own, "");
    held.push(own);
    for (const name of io.list(dir)) {
      const other = Number(LOCK_RE.exec(name)?.[1] ?? pid);
      if (other === pid) continue;
      if (io.alive(other)) throw new Error(`build-flows: another run is writing the flows (process ${other}); no flow was changed. If no such run exists, delete ${join(dir, name)}`);
      io.remove(join(dir, name));
    }
  }
}

/** The process a pack lock names, or undefined when its text does not say. */
function lockOwner(text) {
  try {
    const owner = JSON.parse(text)?.owner;
    return Number.isInteger(owner) && owner > 0 ? owner : undefined;
  } catch {
    return undefined;
  }
}

// Only a lock whose npm process is known to be gone is ignored. An empty or half-written lock holds.
function refusePack(path, io) {
  const text = io.read(path);
  if (text === undefined) return;
  const owner = lockOwner(text);
  if (owner !== undefined && !io.alive(owner)) return;
  throw new Error(`build-flows: a package is being made (npm pack or npm publish); no flow was changed. If none runs, delete ${path}`);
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
  try {
    lock(dirs, files, own, locks);
    // After our own locks, as startPack looks for them after it made its lock: of the two at least one sees the other.
    refusePack(packLock ?? join(ROOT, PACK_LOCK), files);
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

function runningGenerator(root, io) {
  for (const dir of packDirs(root)) {
    for (const name of io.list(dir)) {
      const pid = Number(LOCK_RE.exec(name)?.[1] ?? 0);
      if (pid && io.alive(pid)) return `build-flows: npm run flows is writing the flows (process ${pid}); pack again when it has finished`;
    }
  }
  return undefined;
}

function psOf(pid) {
  const line = execFileSync("ps", ["-o", "ppid=", "-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  const space = line.indexOf(" ");
  return { ppid: Number(line.slice(0, space)), command: line.slice(space + 1).trim() };
}

/**
 * The npm process that runs this lifecycle script: the parent, or the grandparent when npm's shell stays in between.
 * Undefined when neither is npm or the system cannot tell, so that a short-lived shell is never taken for the owner.
 */
export function packOwner(parent = process.ppid, ps = psOf) {
  try {
    const first = ps(parent);
    if (first.command.startsWith("npm ")) return parent;
    return ps(first.ppid).command.startsWith("npm ") ? first.ppid : undefined;
  } catch {
    return undefined;
  }
}

/** Takes the pack lock (npm's prepack). Returns why the package cannot be made, or undefined. */
export function startPack(root, io, owner) {
  const files = io ?? realIo;
  const path = join(root, PACK_LOCK);
  // Only one of two can make the file, and a lock that is there is never replaced.
  if (!files.create(path)) {
    return `build-flows: another package is being made, or one stopped halfway; if none runs, delete ${path}`;
  }
  let problem;
  try {
    files.writeFile(path, `${JSON.stringify({ owner, at: new Date().toISOString() })}\n`);
    problem = packProblem(root, files) ?? runningGenerator(root, files);
  } catch (e) {
    problem = `build-flows: could not take the pack lock (${e.code ?? e.message})`;
  }
  if (problem) files.remove(path);
  return problem;
}

/** Checks and drops the pack lock (npm's postpack). Returns why the package must not be used, or undefined. */
export function endPack(root, io, owner) {
  const files = io ?? realIo;
  const path = join(root, PACK_LOCK);
  const text = files.read(path);
  if (text === undefined) {
    return "build-flows: the pack lock was removed while the package was made, so a flow generation may have run; do not use this package, make it again";
  }
  // The lock of another pack stays: it still protects that one.
  if (lockOwner(text) !== owner) {
    return `build-flows: the pack lock belongs to another package, so a flow generation may have run; do not use this package, make it again. If none runs, delete ${path}`;
  }
  const problem = packProblem(root, files);
  files.remove(path);
  return problem;
}

function runScript(step) {
  if (step === "prepack") return startPack(ROOT, realIo, packOwner());
  if (step === "postpack") return endPack(ROOT, realIo, packOwner());
  return packProblem(ROOT);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problem = runScript(process.argv[2]);
  if (problem) {
    console.error(problem);
    process.exitCode = 1;
  }
}
