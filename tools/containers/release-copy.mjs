// Runs in the run container for the server (#1787): reads the release plan, streams the files of `release/out`, and writes or removes
// the two provenance files there. Only `node:` built-ins; no import of the server code.
//   node release-copy.mjs plan <releaseDir>   the bytes of plan.json
//   node release-copy.mjs out <releaseDir>    per file: {"path","size"} line + size raw bytes; then {"end":true,"files":N}
//   node release-copy.mjs put <outDir>        stdin {name: hex}; prints {name: sha256 of what was read back}
//   node release-copy.mjs remove <outDir>     removes the two provenance names
// Exit codes: 0 ok, 1 other failure, 2 usage, 3 refused (a link, a special file, a limit), 4 no plan.
import { createHash, randomBytes } from "node:crypto";
import { constants, closeSync, fstatSync, lstatSync, openSync, readdirSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const NAMES = ["provenance.intoto.json", "provenance.intoto.json.sig", "security-report.json"];
// the largest stdin: a security report of 4 MiB, written as hex, and the two provenance files (#1725)
const STDIN_MAX = 9 * 1024 * 1024;
const PLAN_MAX = 1_000_000;
const MAX_DEPTH = 32;
const MAX_ENTRIES = 5000;
const MAX_FILES = 1000;
const CHUNK = 1024 * 1024;

class Refused extends Error {}

const [mode, dir] = process.argv.slice(2);

function write(chunk) {
  return new Promise((resolve, reject) => {
    process.stdout.write(chunk, (e) => (e ? reject(e) : resolve()));
  });
}

function openPlain(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const st = fstatSync(fd);
  if (!st.isFile()) {
    closeSync(fd);
    throw new Refused("not a plain file");
  }
  return { fd, size: st.size };
}

async function plan(releaseDir) {
  let file;
  try {
    const st = lstatSync(join(releaseDir, "plan.json"));
    if (!st.isFile() || st.size > PLAN_MAX) return 4;
    file = openPlain(join(releaseDir, "plan.json"));
  } catch {
    return 4;
  }
  try {
    if (file.size > PLAN_MAX) return 4;
    const buf = Buffer.alloc(file.size);
    let got = 0;
    while (got < file.size) {
      const n = readSync(file.fd, buf, got, file.size - got, got);
      if (n === 0) break;
      got += n;
    }
    await write(buf.subarray(0, got));
    return 0;
  } finally {
    closeSync(file.fd);
  }
}

const counts = { entries: 0, files: 0 };

async function sendFile(abs, rel) {
  const { fd, size } = openPlain(abs);
  try {
    await write(`${JSON.stringify({ path: rel, size })}\n`);
    const buf = Buffer.alloc(CHUNK);
    let left = size;
    let at = 0;
    while (left > 0) {
      const n = readSync(fd, buf, 0, Math.min(CHUNK, left), at);
      if (n === 0) throw new Refused("short read");
      await write(Buffer.from(buf.subarray(0, n)));
      left -= n;
      at += n;
    }
  } finally {
    closeSync(fd);
  }
}

async function walk(abs, rel, depth) {
  if (depth > MAX_DEPTH) throw new Refused("too deep");
  const names = readdirSync(abs).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of names) {
    if (++counts.entries > MAX_ENTRIES) throw new Refused("too many entries");
    const path = join(abs, name);
    const relPath = rel ? `${rel}/${name}` : name;
    const st = lstatSync(path);
    if (st.isDirectory()) await walk(path, relPath, depth + 1);
    else if (st.isFile()) {
      if (++counts.files > MAX_FILES) throw new Refused("too many files");
      await sendFile(path, relPath);
    } else throw new Refused("not a plain file or folder");
  }
}

async function out(releaseDir) {
  const outDir = join(releaseDir, "out");
  if (!lstatSync(outDir).isDirectory()) throw new Refused("out is not a folder");
  await walk(outDir, "", 1);
  await write(`${JSON.stringify({ end: true, files: counts.files })}\n`);
  return 0;
}

function readStdin() {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    process.stdin.on("data", (c) => {
      size += c.length;
      if (size > STDIN_MAX) reject(new Refused("input too large"));
      else parts.push(c);
    });
    process.stdin.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
    process.stdin.on("error", reject);
  });
}

function sha256Of(path) {
  const { fd, size } = openPlain(path);
  try {
    const h = createHash("sha256");
    const buf = Buffer.alloc(CHUNK);
    let at = 0;
    while (at < size) {
      const n = readSync(fd, buf, 0, Math.min(CHUNK, size - at), at);
      if (n === 0) break;
      h.update(buf.subarray(0, n));
      at += n;
    }
    return h.digest("hex");
  } finally {
    closeSync(fd);
  }
}

// true when something (a file, a link, a folder) is at the path; a name that cannot be looked at counts as there
function present(path) {
  try {
    lstatSync(path);
    return true;
  } catch (e) {
    return e.code !== "ENOENT";
  }
}

// removes the two names where they are plain files or links; a folder is never removed. True only when both are gone.
function removeNames(outDir) {
  for (const name of NAMES) {
    const path = join(outDir, name);
    try {
      if (present(path) && !lstatSync(path).isDirectory()) rmSync(path, { force: true });
    } catch {
      // checked below: a name that is still there makes the removal fail
    }
  }
  return NAMES.every((name) => !present(join(outDir, name)));
}

async function put(outDir) {
  if (!lstatSync(outDir).isDirectory()) throw new Refused("out is not a folder");
  const given = JSON.parse(await readStdin());
  const names = Object.keys(given);
  if (names.length === 0 || names.some((n) => !NAMES.includes(n) || typeof given[n] !== "string" || !/^(?:[0-9a-f]{2})*$/.test(given[n]))) throw new Refused("bad input");
  const temps = [];
  const result = {};
  try {
    // the signature first: the statement is what the upload looks for
    for (const name of [...names].sort((a, b) => (a < b ? 1 : -1))) {
      const tmp = join(outDir, `.${name}.${randomBytes(8).toString("hex")}.tmp`);
      temps.push(tmp);
      writeFileSync(tmp, Buffer.from(given[name], "hex"), { flag: "wx", mode: 0o644 });
      renameSync(tmp, join(outDir, name));
    }
    for (const name of names) result[name] = sha256Of(join(outDir, name));
  } catch (e) {
    for (const t of temps) rmSync(t, { force: true });
    removeNames(outDir);
    throw e;
  }
  await write(`${JSON.stringify(result)}\n`);
  return 0;
}

async function main() {
  if (!dir || !["plan", "out", "put", "remove"].includes(mode)) return 2;
  try {
    if (mode === "plan") return await plan(dir);
    if (mode === "out") return await out(dir);
    if (mode === "put") return await put(dir);
    return removeNames(dir) ? 0 : 1;
  } catch (e) {
    return e instanceof Refused ? 3 : 1;
  }
}

process.exitCode = await main();
