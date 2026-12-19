// scripts/flow-output.mjs as it was before #1613 (git show e6ef80cb^:scripts/flow-output.mjs), unchanged: the tests check that a pack holds off a generator that is already loaded.
// Writes the generated flows: check all of them first, stage each next to its target, then rename them into place.
//
// Files used in an output folder (none ends in .yaml, so no flow loader takes them for a flow):
//   .<name>.yaml.tmp-<pid>   a staged flow
//   .generation-incomplete   written before the first rename, removed after the last: while it is there the flows may
//                            be a mix of old and new, and src/flow/load.ts refuses them
//   .generation-lock-<pid>   one for each running generator
//
// Run as a script (npm's prepack) it fails when an output folder holds an unfinished generation.
import { closeSync, fsyncSync, openSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
// Syncing a folder makes its entries (new, renamed or removed files) durable. Windows cannot open a folder for this.
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

export const TEMP_RE = /^\.[^/]+\.ya?ml\.tmp-\d+$/;
export const MARKER = ".generation-incomplete";
const LOCK_RE = /^\.generation-lock-(\d+)$/;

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

export function commitOutputs(outputs, io, pid) {
  const files = io ?? realIo;
  const own = pid ?? process.pid;
  validateOutputs(outputs);
  const dirs = [...new Set(outputs.map((o) => dirname(o.path)))].sort(byCode);
  const locks = [];
  try {
    lock(dirs, files, own, locks);
    const removed = leftoverTemps(dirs, files);
    for (const path of removed) files.remove(path);
    const interrupted = replaceAll(outputs, dirs, files, own);
    return { written: outputs.map((o) => o.label), removed, resumed: interrupted || removed.length > 0 };
  } finally {
    for (const path of locks) files.remove(path);
  }
}

/** Why this checkout must not be packaged, or undefined. */
export function packProblem(root) {
  const left = unfinished([join(root, "flows"), join(root, "tests", "fixtures", "flows")]);
  return left.length ? `build-flows: an unfinished flow generation is left (${left.join(", ")}); run npm run flows` : undefined;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problem = packProblem(join(dirname(fileURLToPath(import.meta.url)), ".."));
  if (problem) {
    console.error(problem);
    process.exitCode = 1;
  }
}
