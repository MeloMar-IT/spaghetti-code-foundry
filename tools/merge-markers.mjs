#!/usr/bin/env node
// Counts conflict-marker lines in the result of a merge that had conflicts (#1923).
//
//   merge-markers.mjs staged
//       the result is the index; ours is HEAD, theirs is MERGE_HEAD
//   merge-markers.mjs committed <ours> <theirs> [<result>]
//       the result is a commit (default HEAD); ours and theirs are commits (or refs)
//
// The owner's rule (#1923, 2026-12-29): a marker line is a line that starts with `<<<<<<< ` or `>>>>>>> `. For each exact
// marker line in a file, the merge result may hold at most `ours + theirs - base` copies (never fewer than 0). More is a
// marker git left from this merge, and is refused. This accepts on purpose: a marker block that only moved, an unchanged
// example block with edits around it, and a swap (an old example line removed while git leaves a marker with exactly the
// same text in the same file: the count is the same). With several merge bases, `base` is the largest count; with none, 0.
// A file with a new name is compared under its old path in each version (git's rename detection).
//
// Every version is read from git (the index or commits), never from working files. Names and lines come from git's NUL
// separated output and go back to git as arguments (never through a shell); the tool writes nothing.
// Exit codes: 0 clean (no output); 3 some file holds more marker lines than allowed (the names, one per line; a name with
// a control character, a quote or a backslash is JSON-quoted); 2 the scan failed (one line `merge-markers: <reason>`):
// bad usage, an unknown revision, a git error, a timeout, a git call ended by a signal, too many files or output, a name
// that is not UTF-8. A caller must treat every code but 0 and 3 as a failed scan.
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** For `git grep -E`. */
export const MARKER_PATTERN = "^(<<<<<<< |>>>>>>> )";
export const FOUND = 3;
export const MAX_FILES = 500;
export const MAX_BASES = 8;
export const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
/** A blob larger than this is refused before git reads it: git loads a blob whole, so the output cap does not bound its memory. */
export const MAX_BLOB_BYTES = 32 * 1024 * 1024;
export const GIT_TIMEOUT_MS = 60_000;
export const TOTAL_TIMEOUT_MS = 300_000;
export const GIT_GLOBAL = [
  "--no-pager", "--literal-pathspecs", "-c", "core.quotePath=false", "-c", "grep.lineNumber=false",
  "-c", "grep.column=false", "-c", "color.ui=false", "-c", "diff.relative=false",
];

class ScanError extends Error {}

const utf8 = new TextDecoder("utf-8", { fatal: true });
const decodeName = (buf) => {
  try {
    return utf8.decode(buf);
  } catch (e) {
    throw new ScanError("a file name is not UTF-8", { cause: e });
  }
};

/** `git grep -z -l` output → names. `prefix` ("<oid>:" for a tree search, "" for the index) is stripped. */
export function parseNames(buf, prefix) {
  const names = [];
  let pos = 0;
  while (pos < buf.length) {
    let end = buf.indexOf(0, pos);
    if (end < 0) end = buf.length;
    if (end > pos) names.push(stripPrefix(decodeName(buf.subarray(pos, end)), prefix));
    pos = end + 1;
  }
  return names;
}

function stripPrefix(name, prefix) {
  if (!name.startsWith(prefix)) throw new ScanError("git printed a name without the expected prefix");
  return name.slice(prefix.length);
}

/**
 * `git grep --null` output: name NUL line LF, repeated. A name ends at its first NUL (it may hold LF), a line at the next LF
 * (it may hold NUL). Names are UTF-8, lines are kept as exact bytes (latin1). → Map<path, Map<line, count>>
 */
export function parseGrepLines(buf, prefix) {
  const files = new Map();
  let pos = 0;
  while (pos < buf.length) {
    const nul = buf.indexOf(0, pos);
    if (nul < 0) throw new ScanError("git printed a record without a line");
    let lf = buf.indexOf(10, nul + 1);
    if (lf < 0) lf = buf.length;
    const name = stripPrefix(decodeName(buf.subarray(pos, nul)), prefix);
    const line = buf.toString("latin1", nul + 1, lf);
    let counts = files.get(name);
    if (!counts) {
      counts = new Map();
      files.set(name, counts);
    }
    counts.set(line, (counts.get(line) ?? 0) + 1);
    pos = lf + 1;
  }
  return files;
}

/** `git diff -z --name-status` output: R<score> NUL old NUL new NUL … → Map<new, old>. Other statuses are ignored. */
export function parseRenames(buf) {
  const parts = parseNames(buf, "");
  const renames = new Map();
  let i = 0;
  while (i < parts.length) {
    const status = parts[i];
    if (status.startsWith("R") || status.startsWith("C")) {
      const [from, to] = [parts[i + 1], parts[i + 2]];
      if (from === undefined || to === undefined) throw new ScanError("git printed a rename without its names");
      if (status.startsWith("R")) renames.set(to, from);
      i += 3;
    } else i += 2;
  }
  return renames;
}

const countOf = (m, line) => m?.get(line) ?? 0;

/** True when some line of `result` occurs more often than max(0, ours + theirs - max(bases)). Missing maps count 0. */
export function overLimit(result, ours, theirs, bases) {
  for (const [line, n] of result) {
    let base = 0;
    for (const b of bases) base = Math.max(base, countOf(b, line));
    const allowed = Math.max(0, countOf(ours, line) + countOf(theirs, line) - base);
    if (n > allowed) return true;
  }
  return false;
}

/** One line per name: a name with a character below U+0020, U+007F, a quote or a backslash comes out JSON-quoted. */
export function formatName(name) {
  return /[\u0000-\u001f\u007f"\\]/.test(name) ? JSON.stringify(name) : name;
}

const defaultGit = (args, cwd, timeout, input) =>
  spawnSync("git", [...GIT_GLOBAL, ...args], { cwd, input, maxBuffer: MAX_OUTPUT_BYTES, timeout, killSignal: "SIGKILL" });

/** → { code: 0 | 2 | 3, out }. options.git(args, input) → { status, stdout, error? } (args without GIT_GLOBAL); options.now() → ms. */
export function main(argv, cwd, options = {}) {
  const now = options.now ?? (() => performance.now());
  const started = now();
  const maxBlob = options.maxBlobBytes ?? MAX_BLOB_BYTES;
  const call = (args, ok = [0], input) => {
    const left = TOTAL_TIMEOUT_MS - (now() - started);
    if (left <= 0) throw new ScanError("the scan took too long");
    const r = options.git ? options.git(args, input) : defaultGit(args, cwd, Math.min(GIT_TIMEOUT_MS, left), input);
    if (r.error) throw new ScanError(`git failed: ${r.error.code ?? r.error.message}`);
    if (r.status === null || r.status === undefined) throw new ScanError("git was ended by a signal");
    if (!ok.includes(r.status)) {
      // git's own message may hold a file name: one short line, control characters escaped
      const why = JSON.stringify(Buffer.from(r.stderr ?? "").toString("utf8").trim().split("\n")[0]?.slice(0, 200) ?? "");
      throw new ScanError(`git ${args[0]} failed with exit ${r.status}: ${why}`);
    }
    return { status: r.status, stdout: Buffer.from(r.stdout ?? "") };
  };
  const oidOf = (rev) => {
    const r = call(["rev-parse", "-q", "--verify", `${rev}^{commit}`], [0, 1]);
    const oid = r.stdout.toString("utf8").trim();
    if (r.status !== 0 || !oid) throw new ScanError(`unknown revision ${rev}`);
    return oid;
  };
  try {
    const [mode, ...rest] = argv;
    let ours, theirs, resultRev;
    if (mode === "staged" && rest.length === 0) [ours, theirs] = ["HEAD", "MERGE_HEAD"];
    else if (mode === "committed" && (rest.length === 2 || rest.length === 3)) [ours, theirs, resultRev] = [rest[0], rest[1], rest[2] ?? "HEAD"];
    else throw new ScanError("usage: merge-markers staged | committed <ours> <theirs> [<result>]");
    if (argv.some((a) => a.startsWith("-"))) throw new ScanError("an argument starts with a dash");
    const staged = mode === "staged";
    const oursOid = oidOf(ours);
    const theirsOid = oidOf(theirs);
    const resultOid = staged ? "" : oidOf(resultRev);
    const baseRes = call(["merge-base", "--all", oursOid, theirsOid], [0, 1]);
    const bases = baseRes.status === 1 ? [] : baseRes.stdout.toString("utf8").split("\n").filter((l) => l !== "");
    if (bases.length > MAX_BASES) throw new ScanError("too many merge bases");

    const where = staged ? ["--cached"] : [resultOid];
    const prefix = staged ? "" : `${resultOid}:`;
    const cand = call(["grep", "-z", "-a", "-l", "-E", ...(staged ? ["--cached"] : []), "-e", MARKER_PATTERN, ...(staged ? [] : [resultOid])], [0, 1]);
    const candidates = cand.status === 1 ? [] : parseNames(cand.stdout, prefix);
    if (candidates.length > MAX_FILES) throw new ScanError("too many files with marker lines");
    if (candidates.length === 0) return { code: 0, out: "" };

    // Blob sizes are checked before any blob is read: a blob over the limit refuses the scan.
    /** The blob sizes of `paths` in `source` (the index for "", else a commit): every blob is at most maxBlob bytes. */
    const checkSizes = (source, paths) => {
      if (paths.length === 0) return;
      const listed = source === ""
        ? call(["ls-files", "--stage", "-z", "--", ...paths])
        : call(["ls-tree", "-r", "-z", source, "--", ...paths]);
      const oids = [];
      for (const rec of listed.stdout.toString("utf8").split("\0")) {
        const tab = rec.indexOf("\t");
        if (tab < 0) continue;
        // index: "<mode> <oid> <stage>"; tree: "<mode> <type> <oid>"
        oids.push(rec.slice(0, tab).split(" ")[source === "" ? 1 : 2]);
      }
      if (oids.length === 0) return;
      const sized = call(["cat-file", "--batch-check"], [0], `${oids.join("\n")}\n`);
      for (const line of sized.stdout.toString("latin1").split("\n")) {
        const [, type, size] = line.split(" ");
        if (type === "blob" && Number.parseInt(size, 10) > maxBlob) throw new ScanError("a file is too large to scan");
      }
    };
    checkSizes(staged ? "" : resultOid, candidates);
    const resultCounts = parseGrepLines(call(["grep", "--null", "-a", "-E", "-e", MARKER_PATTERN, ...where, "--", ...candidates], [0, 1]).stdout, prefix);
    const versionCounts = (oid) => {
      const diff = staged ? ["diff", "--cached", "-M", "-z", "--name-status", "--diff-filter=R", oid] : ["diff", "-M", "-z", "--name-status", "--diff-filter=R", oid, resultOid];
      const renames = parseRenames(call(diff).stdout);
      const oldOf = (p) => renames.get(p) ?? p;
      const paths = [...new Set(candidates.map(oldOf))];
      checkSizes(oid, paths);
      const counts = parseGrepLines(call(["grep", "--null", "-a", "-E", "-e", MARKER_PATTERN, oid, "--", ...paths], [0, 1]).stdout, `${oid}:`);
      return (p) => counts.get(oldOf(p));
    };
    const [inOurs, inTheirs, ...inBases] = [oursOid, theirsOid, ...bases].map(versionCounts);
    const found = candidates.filter((p) =>
      overLimit(resultCounts.get(p) ?? new Map(), inOurs(p), inTheirs(p), inBases.map((f) => f(p))));
    return found.length === 0 ? { code: 0, out: "" } : { code: FOUND, out: found.map(formatName).join("\n") };
  } catch (e) {
    if (e instanceof ScanError) return { code: 2, out: `merge-markers: ${e.message}` };
    return { code: 2, out: `merge-markers: ${e instanceof Error ? e.message : String(e)}` };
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
  if (r.out) process.stdout.write(r.out + "\n");
  process.exitCode = r.code;
}
