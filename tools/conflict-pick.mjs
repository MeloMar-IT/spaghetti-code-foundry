#!/usr/bin/env node
// Keeps one side, or both sides, of chosen merge-conflict blocks of one file, so an agent does not retype them (#2043).
//
//   conflict-pick.mjs list <file>
//       prints `revision <r>` (a hash of the file's bytes), then the numbered blocks: lines and line counts per side
//   conflict-pick.mjs <file> <all|n[,n…]> <ours|theirs|both> <revision>
//       ours = the lines after `<<<<<<<` (the checked-out branch), theirs = the lines before `>>>>>>>` (the merged branch),
//       both = ours, then theirs. A diff3 base section (`|||||||`) is dropped.
//       The revision must be the one `list` printed for this file: after any change the numbers mean other blocks, so
//       a stale retry is refused.
// Exit 0; 2 when the file is not changed: bad usage, a path outside the current folder, a symlink, not a regular file,
// invalid UTF-8, markers that do not parse, a stale revision, an unknown block number, or a failed write.
// The file is replaced through a temp file in the same folder, then a rename. Prints no file content, only numbers.
// Node has no openat, so a folder swapped for a symlink between the checks and the rename is not fully excluded: the
// folder identities are checked again just before the rename and a change refuses the write.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeSync as fsWriteSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_BYTES = 20 * 1024 * 1024;
const SIDES = new Set(["ours", "theirs", "both"]);
const WHICH = /^(?:all|[1-9]\d{0,4}(?:,[1-9]\d{0,4})*)$/;
const REV = /^[0-9a-f]{16}$/;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const BOM = "\uFEFF";

/** The line without one trailing carriage return (for marker tests only). */
const bare = (line) => (line.endsWith("\r") ? line.slice(0, -1) : line);
/** The label after a marker of 7 characters, or undefined when the line is not that marker. */
function marker(line, ch) {
  const m = ch.repeat(7);
  const l = bare(line);
  if (l === m) return "";
  return l.startsWith(m + " ") ? l.slice(8) : undefined;
}
/** Appends every item with a loop: spreading a long array into push() overflows the argument limit. */
function appendAll(target, items, from = 0, to = items.length) {
  for (let i = from; i < to; i++) target.push(items[i]);
  return target;
}

/** Splits the text into conflict blocks. Anything the parser does not fully understand is an error (with the line number). */
export function parseConflicts(text) {
  const lines = text.split("\n");
  const blocks = [];
  let cur;
  let part = "ours";
  const fail = (i, msg) => ({ blocks: [], error: `line ${i + 1}: ${msg}` });
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const open = marker(line, "<");
    const base = marker(line, "|");
    const close = marker(line, ">");
    if (!cur) {
      if (open !== undefined) {
        cur = { start: i, end: i, ours: [], theirs: [], oursLabel: open, theirsLabel: "" };
        part = "ours";
      } else if (close !== undefined) return fail(i, "closing marker outside a conflict");
      else if (base !== undefined) return fail(i, "base marker outside a conflict");
      continue;
    }
    if (open !== undefined) return fail(i, "opening marker inside a conflict");
    if (base !== undefined) {
      if (part !== "ours" || cur.base) return fail(i, "misplaced or repeated base marker");
      cur.base = [];
      part = "base";
    } else if (bare(line) === "=======") {
      if (part === "theirs") return fail(i, "second separator in one conflict");
      part = "theirs";
    } else if (close !== undefined) {
      if (part !== "theirs") return fail(i, "closing marker before the separator");
      cur.end = i;
      cur.theirsLabel = close;
      blocks.push(cur);
      cur = undefined;
    } else if (part === "ours") cur.ours.push(line);
    else if (part === "base") cur.base.push(line);
    else cur.theirs.push(line);
  }
  if (cur) return fail(cur.start, "conflict is not closed");
  return { blocks };
}

/** One text line per block: "<n>: lines <a>-<b>, ours <k> lines (<label>), theirs <m> lines (<label>)". */
export function describeConflicts(blocks) {
  return blocks.map((b, i) => `${i + 1}: lines ${b.start + 1}-${b.end + 1}, ours ${b.ours.length} lines (${b.oursLabel}), theirs ${b.theirs.length} lines (${b.theirsLabel})`);
}

/** Replaces the chosen blocks (all, or 1-based numbers) with a side. Throws on a parse error or an unknown number. */
export function pickConflicts(text, which, side) {
  if (!SIDES.has(side)) throw new Error(`unknown side: ${side}`);
  const { blocks, error } = parseConflicts(text);
  if (error) throw new Error(error);
  const chosen = new Set(which === "all" ? blocks.map((_, i) => i + 1) : which);
  for (const n of chosen) if (!Number.isInteger(n) || n < 1 || n > blocks.length) throw new Error(`no conflict number ${n} (the file has ${blocks.length})`);
  const lines = text.split("\n");
  const out = [];
  let at = 0;
  blocks.forEach((b, i) => {
    if (!chosen.has(i + 1)) return;
    appendAll(out, lines, at, b.start);
    if (side !== "theirs") appendAll(out, b.ours);
    if (side !== "ours") appendAll(out, b.theirs);
    at = b.end + 1;
  });
  appendAll(out, lines, at);
  return { text: out.join("\n"), picked: chosen.size, left: blocks.length - chosen.size };
}

/** The revision of a file's bytes: the first 16 hex digits of its SHA-256. */
export function revisionOf(bytes) {
  return createHash("sha256").update(bytes).digest("hex").slice(0, 16);
}

/** The folders from cwd down to the file, each with its identity (device and inode). Throws on a symlink in any part. */
function chainOf(cwd, file) {
  if (isAbsolute(file)) throw new Error("the path must be relative");
  const root = realpathSync(cwd);
  const abs = resolve(root, file);
  const rel = relative(root, abs);
  if (rel === "" || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) throw new Error("the path must stay inside the current folder");
  const steps = [];
  let at = root;
  for (const part of rel.split(sep)) {
    at = join(at, part);
    const st = lstatSync(at);
    if (st.isSymbolicLink()) throw new Error("the path has a symlink");
    steps.push({ path: at, dev: st.dev, ino: st.ino });
  }
  return { abs, steps };
}
const sameChain = (a, b) => a.steps.length === b.steps.length && a.steps.every((s, i) => s.path === b.steps[i].path && s.dev === b.steps[i].dev && s.ino === b.steps[i].ino);

/** Reads the file through a descriptor that does not follow a symlink; checks it is the same regular file as the chain. */
function readChecked(chain, maxBytes) {
  const fd = openSync(chain.abs, constants.O_RDONLY | NOFOLLOW);
  try {
    const st = fstatSync(fd);
    const last = chain.steps[chain.steps.length - 1];
    if (!st.isFile()) throw new Error("not a regular file");
    if (st.dev !== last.dev || st.ino !== last.ino) throw new Error("the file changed while it was read");
    if (st.size > maxBytes) throw new Error("the file is too large");
    return { bytes: readFileSync(fd), mode: st.mode & 0o7777 };
  } finally {
    closeSync(fd);
  }
}

/** Writes every byte, looping over short writes. A write that makes no progress is an error. */
function writeAll(fd, buf, write) {
  let at = 0;
  while (at < buf.length) {
    const n = write(fd, buf, at, buf.length - at);
    if (!(n > 0)) throw new Error("the write made no progress");
    at += n;
  }
}

/** Writes the bytes next to the target and renames them over it. Removes only the temp file this call made. */
function writeAtomically(chain, cwd, file, content, mode, io) {
  const tmp = join(dirname(chain.abs), `.${basename(chain.abs)}.conflict-pick-${randomBytes(8).toString("hex")}.tmp`);
  // The folders must still be the ones that were checked; a change (a symlink swapped in) refuses the write.
  const stillSame = () => {
    try {
      return sameChain(chain, chainOf(cwd, file));
    } catch {
      return false;
    }
  };
  let made = false;
  let fd;
  try {
    fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
    made = true;
    writeAll(fd, content, io.writeSync);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    chmodSync(tmp, mode);
    io.beforeRename?.(tmp, chain.abs);
    if (!stillSame()) throw new Error("the folder changed while the file was being written");
    io.rename(tmp, chain.abs);
  } catch (e) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already failing */ }
    }
    if (made && stillSame()) {
      try { unlinkSync(tmp); } catch { /* the temp file is gone already */ }
    }
    throw e;
  }
}

/** Runs the command. `{ code, out }`: code 2 means the file is unchanged. */
export function main(argv, cwd, options = {}) {
  const io = {
    rename: options.rename ?? renameSync,
    writeSync: options.writeSync ?? fsWriteSync,
    beforeRename: options.beforeRename,
    maxBytes: options.maxBytes ?? MAX_BYTES,
  };
  const usage = "usage: conflict-pick list <file> | conflict-pick <file> <all|1,2,…> <ours|theirs|both> <revision>";
  const isList = argv[0] === "list" && argv.length === 2;
  const isPick = argv.length === 4 && WHICH.test(String(argv[1])) && SIDES.has(String(argv[2])) && REV.test(String(argv[3]));
  if (!isList && !isPick) return { code: 2, out: usage };
  const file = String(isList ? argv[1] : argv[0]);
  try {
    const chain = chainOf(cwd, file);
    const { bytes, mode } = readChecked(chain, io.maxBytes);
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new Error("not valid UTF-8");
    }
    const bom = text.startsWith(BOM) ? BOM : "";
    const body = text.slice(bom.length);
    const rev = revisionOf(bytes);
    const parsed = parseConflicts(body);
    if (parsed.error) return { code: 2, out: `${file}: ${parsed.error}; file not changed` };
    if (isList) {
      const rows = parsed.blocks.length ? describeConflicts(parsed.blocks) : [`no conflicts left in ${file}`];
      return { code: 0, out: [`revision ${rev}`, ...rows].join("\n") };
    }
    if (argv[3] !== rev) return { code: 2, out: `${file}: the file changed since conflict-pick list (revision ${rev}); run list again; file not changed` };
    const which = argv[1] === "all" ? "all" : String(argv[1]).split(",").map((n) => Number.parseInt(n, 10));
    const r = pickConflicts(body, which, String(argv[2]));
    if (r.picked === 0) return { code: 0, out: `no conflicts to pick in ${file}; file not changed` };
    const content = Buffer.from(bom + r.text, "utf8");
    writeAtomically(chain, cwd, file, content, mode, io);
    const rows = describeConflicts(parseConflicts(r.text).blocks);
    return {
      code: 0,
      out: [`picked ${r.picked} in ${file} (${argv[2]}); ${r.left} left`, `revision ${revisionOf(content)}`, ...(rows.length ? rows : [`no conflicts left in ${file}`])].join("\n"),
    };
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return { code: 2, out: `${file}: ${why}; file not changed` };
  }
}

let isMain = false;
try {
  isMain = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch {
  isMain = false;
}
if (isMain) {
  const r = main(process.argv.slice(2), process.cwd());
  process.stdout.write(r.out + "\n");
  process.exitCode = r.code;
}
