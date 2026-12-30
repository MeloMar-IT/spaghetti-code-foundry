#!/usr/bin/env node
// Fixes by fixed rules, without a model (#1757): the repository's own formatter for a failed static check, and a simple version bump
// that a code review asks for. Run in the shell step `rule_fix` of issue-gitflow, between findings_list and fix_findings.
//
//   rule-fix.mjs <run-dir>      (the working folder is the checkout)
//
// Finding text is untrusted (AI reviews of issue text): it is only parsed here, against a fixed sentence shape, and never reaches a
// shell or git. Commands come only from the repository's config and from tools/detect-commands. Every line the tool prints starts
// with `rule_fix: `, `RULE_FIX: ` or `rule_fix log: `, except ROUND_CAUSE, FINDINGS_LEFT and the last line `NEXT: fix|none`, which
// alone decides the route. Exit 0; 2 for a usage error; 1 when the repository state could not be restored or verified.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { clean, readSnapshot, roundCause, writeSnapshot } from "./findings-list.mjs";
import { STATE_DIR, clearManifest, findingsDigest, openNew, readCopy, readManifest, removeRecord, sha256, writeManifest, writeNew } from "./rule-fix-state.mjs";

export const VERSION_FILES = ["package.json", "Cargo.toml", "pyproject.toml", "gradle.properties"];
const SEMVER = /^v?(\d{1,9})\.(\d{1,9})\.(\d{1,9})$/;
const TAGS = /\[(?:high|medium|low|changed|untouched|not changed|unchanged)\]/gi;
const IDS = /\(f[1-9]\d{0,3}\)/gi;
const SHAPE = /^(?:(\S+):\s+)?(?:bump|set|update|raise) the version(?: (?:in|of) (\S+))? to (\S+)$/i;
const PATH_OK = /^[A-Za-z0-9_@./-]+$/;
const FORMAT_MS = 600000;
const STATIC_MS = 1200000;
const TEST_MS = 900000;
const DETECT_MS = 30000;
/** The commands one run can chain: formatter, static check twice, tests, and up to five detect calls. The flow's limit must exceed it. */
export const RULE_FIX_BUDGET_MS = FORMAT_MS + 2 * STATIC_MS + TEST_MS + 5 * DETECT_MS;
const BATCH = 200;
const ZEROS = "0".repeat(40);
const GIT_MS = 120000;
const FORMATTER_PID = "formatter.pid"; // in the record folder: empty before the formatter starts, then its process group id
const ENV_KEEP = ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "CI", "FACTORY_TOOLS"];
const SECRET_NAME = /(?:TOKEN|SECRET|PASSWORD|CREDENTIAL|API_?KEY|PRIVATE)/i;
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** A failure to restore or verify the repository state: the run stops. */
export class RestoreError extends Error {}

// ── The version rule: pure functions ──────────────────────────────────────────────────────────────────────────────────────────────

const parseSemver = (v) => {
  const m = SEMVER.exec(String(v ?? "").trim());
  return m ? [Number.parseInt(m[1], 10), Number.parseInt(m[2], 10), Number.parseInt(m[3], 10)] : undefined;
};
const normalize = (v) => parseSemver(v)?.join(".");
const higher = (a, b) => {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
};

/** The manifest and version a finding asks for, by the fixed sentence shape. `{ file, version }` or `{ reason }`. */
export function versionBump(finding) {
  if (!finding || !Array.isArray(finding.sources) || finding.sources.length !== 1 || finding.sources[0] !== "review") return { reason: "not a plain review finding" };
  let text = clean(finding.text, 2000).replace(TAGS, " ").replace(IDS, " ").replaceAll("`", "").replace(/\s+/g, " ").trim();
  if (text.endsWith(".")) text = text.slice(0, -1);
  if (!text || text.length > 300) return { reason: "not a version sentence" };
  const m = SHAPE.exec(text);
  if (!m) return { reason: "not a version sentence" };
  const [, lead, inPath, to] = m;
  if (lead && inPath && lead !== inPath) return { reason: "two files are named" };
  const file = inPath ?? lead;
  if (!file) return { reason: "no file is named" };
  if (file.startsWith("/") || file.split("/").includes("..") || file.split("/").includes("") || !PATH_OK.test(file)) return { reason: "the path is not allowed" };
  if (!VERSION_FILES.includes(file.split("/").at(-1))) return { reason: "the file is not a supported manifest" };
  const version = normalize(to);
  if (!version) return { reason: "the version is not x.y.z" };
  return { file, version };
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const TABLE = /^\s*\[\s*([^\]]*?)\s*\]\s*(?:#.*)?$/;
const FIELD = /^(\s*version\s*=\s*)"([^"\n]*)"(\s*(?:#.*)?)$/;

/** The lines of one table (`[package]`, `[project]`), or the top level of a properties file (table undefined). */
function tableLines(text, table) {
  const lines = text.split("\n");
  const out = [];
  let current;
  for (const [i, line] of lines.entries()) {
    const t = TABLE.exec(line.replace(/\r$/, ""));
    if (t) current = t[1];
    else if (current === table) out.push({ i, line });
  }
  return { lines, body: out };
}

/** The one version field of a manifest, by its structure: `{ value, edit(v) }` or `{ reason }`. The same read serves the check after a write. */
function readVersion(name, text) {
  const base = String(name).split("/").at(-1);
  if (base === "package.json") {
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return { reason: "package.json is not valid JSON" };
    }
    if (!data || typeof data !== "object" || Array.isArray(data) || typeof data.version !== "string") return { reason: "package.json has no version string" };
    const re = new RegExp(`("version"\\s*:\\s*")${escapeRe(data.version)}(")`, "g");
    if ((text.match(re) ?? []).length !== 1) return { reason: "the version field is not found exactly once" };
    return { value: data.version, edit: (v) => text.replace(re, (_, a, b) => `${a}${v}${b}`) };
  }
  const table = base === "Cargo.toml" ? "package" : base === "pyproject.toml" ? "project" : undefined;
  if (base !== "gradle.properties" && table === undefined) return { reason: "the file is not a supported manifest" };
  const { lines, body } = tableLines(text, table);
  if (base === "gradle.properties") {
    const keys = body.filter(({ line }) => /^\s*version\s*[=:]/.test(line));
    const hit = keys.length === 1 ? /^(version=)(\S+)(\s*)$/.exec(keys[0].line.replace(/\r$/, "")) : null;
    if (!hit) return { reason: "no single top-level version=<x.y.z> line" };
    return { value: hit[2], edit: (v) => lines.map((l, i) => (i === keys[0].i ? `${hit[1]}${v}${hit[3]}${l.endsWith("\r") ? "\r" : ""}` : l)).join("\n") };
  }
  if (!body.length && !lines.some((l) => TABLE.exec(l.replace(/\r$/, ""))?.[1] === table)) return { reason: `no [${table}] table` };
  const inherited = body.some(({ line }) => /^\s*version\s*\.\s*workspace\b/.test(line) || /^\s*version\s*=\s*\{/.test(line));
  if (inherited) return { reason: "the version is inherited" };
  if (table === "project") {
    const joined = body.map((b) => b.line).join("\n");
    const dyn = /^\s*dynamic\s*=\s*\[([^\]]*)\]/m.exec(joined);
    if (dyn && /["']version["']/.test(dyn[1])) return { reason: "the version is dynamic" };
  }
  const keys = body.filter(({ line }) => /^\s*version\s*=/.test(line));
  const hit = keys.length === 1 ? FIELD.exec(keys[0].line.replace(/\r$/, "")) : null;
  if (!hit) return { reason: `no single version = "x.y.z" line in [${table}]` };
  return { value: hit[2], edit: (v) => lines.map((l, i) => (i === keys[0].i ? `${hit[1]}"${v}"${hit[3]}${l.endsWith("\r") ? "\r" : ""}` : l)).join("\n") };
}

/** Sets the version of a manifest text. `{ text, old }` or `{ reason }` (not found once, inherited, not higher, ...). */
export function setVersion(name, text, version) {
  const next = parseSemver(version);
  if (!next) return { reason: "the version is not x.y.z" };
  const r = readVersion(name, text);
  if (r.reason) return { reason: r.reason };
  const old = parseSemver(r.value);
  if (!old) return { reason: "the current version is not x.y.z" };
  if (!higher(next, old)) return { reason: `${next.join(".")} is not higher than ${r.value}` };
  return { text: r.edit(next.join(".")), old: r.value };
}

/** Whether the version field of a manifest text is exactly this version (the read-back after a write). */
export function hasVersion(name, text, version) {
  const r = readVersion(name, text);
  return !r.reason && r.value === normalize(version);
}

// ── Commands ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The environment of the formatter and the checks: a short list, and the repository's own variables; no credential variable. */
export function safeEnv(env) {
  const out = {};
  for (const k of ENV_KEEP) if (env[k] !== undefined) out[k] = env[k];
  for (const [k, v] of Object.entries(env)) if (k.startsWith("FACTORY_VAR_") && !SECRET_NAME.test(k) && v !== undefined) out[k] = v;
  return out;
}

/** The static check command as run_tests picks it: "" when it is off. `detect(kind)` prints the command of tools/detect-commands. */
export function staticCommand(env, runDir, detect) {
  if (existsSync(join(runDir, "static-check-off"))) return "";
  const sc = String(env.FACTORY_VAR_STATIC_CHECK_CMD ?? "").trim();
  if (["", "off", "no", "none"].includes(sc)) return "";
  return sc === "auto" ? String(detect("check") ?? "").trim() : sc;
}

/** The test command that checks a version bump: "" when it is off or not set (then no bump is applied). */
export function testCommand(env, detect) {
  const cmd = String(env.FACTORY_VAR_TEST_CMD ?? "").trim();
  if (["", "off", "no", "none"].includes(cmd)) return "";
  return cmd === "auto" ? String(detect("test") ?? "").trim() : cmd;
}

/**
 * Runs `sh -c cmd` in its own process group; output to `logFile`. On a timeout the whole group gets SIGKILL before this resolves.
 * `deps` replaces the process and timer functions in tests (a fake child and a fake clock); the defaults are the real ones.
 */
export function runCommand(cmd, { timeoutMs, env, cwd, logFile, onStart }, deps = {}) {
  const spawnFn = deps.spawn ?? spawn;
  const setTimer = deps.setTimer ?? setTimeout;
  const clearTimer = deps.clearTimer ?? clearTimeout;
  const kill = deps.kill ?? ((pid, signal) => process.kill(pid, signal));
  return new Promise((resolvePromise) => {
    let fd;
    try {
      fd = openNew(logFile);
    } catch {
      resolvePromise({ status: 127, timedOut: false });
      return;
    }
    let timedOut = false;
    let done = false;
    let timer;
    let child;
    const killGroup = () => {
      try {
        if (child?.pid) kill(-child.pid, "SIGKILL");
      } catch {
        // the group is gone already
      }
    };
    const finish = (status) => {
      if (done) return;
      done = true;
      clearTimer(timer);
      killGroup(); // children that outlive the shell stay in the group and go too
      try {
        closeSync(fd);
      } catch {
        // already closed
      }
      resolvePromise({ status, timedOut });
    };
    try {
      child = spawnFn("sh", ["-c", cmd], { cwd, env, detached: true, stdio: ["ignore", fd, fd] });
    } catch {
      finish(127);
      return;
    }
    child.on("error", () => finish(127));
    child.on("close", (code, signal) => finish(timedOut ? 124 : (code ?? (signal ? 128 : 1))));
    try {
      onStart?.(child.pid); // the record learns the group id before the command does anything else; if it cannot, the command is stopped
    } catch {
      finish(127);
      return;
    }
    timer = setTimer(() => {
      timedOut = true;
      killGroup();
    }, timeoutMs);
  });
}

const detectIn = (cwd, env) => (kind) => {
  try {
    return execFileSync("sh", [join(dirname(fileURLToPath(import.meta.url)), "detect-commands"), kind], { cwd, env: safeEnv(env), encoding: "utf8", timeout: DETECT_MS, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};

// ── Saving and restoring the repository state ─────────────────────────────────────────────────────────────────────────────────────

/** A git call with a bound: a stalled git stops the step (a RestoreError when it is part of a restore), the record is kept. */
const git = (cwd, args, input) => execFileSync("git", args, { cwd, input, timeout: GIT_MS, maxBuffer: 256 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] });
const nul = (buf) => buf.toString("utf8").split("\0").filter(Boolean);

/** The paths the working tree has changed against HEAD (also deleted) and the untracked ones (not ignored). Throws when git fails. */
export function changedPaths(cwd) {
  return {
    tracked: nul(git(cwd, ["diff", "--name-only", "--no-renames", "-z", "HEAD"])),
    untracked: nul(git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"])),
  };
}

/** The index: path → its `mode sha stage\tpath` lines, from the output of `git ls-files -s -z`. */
function parseIndex(buf) {
  const out = new Map();
  for (const entry of nul(buf)) {
    const path = entry.slice(entry.indexOf("\t") + 1);
    out.set(path, [...(out.get(path) ?? []), entry]);
  }
  return out;
}
const indexMap = (cwd) => parseIndex(git(cwd, ["ls-files", "-s", "-z"]));

const inside = (cwd, p) => {
  const abs = resolve(cwd, p);
  return !isAbsolute(p) && !p.split("/").includes("..") && abs.startsWith(resolve(cwd) + sep) ? abs : undefined;
};

/** The run folder as a path of the checkout ("" when it is outside). */
const runRelOf = (cwd, runDir) => {
  const rel = relative(resolve(cwd), resolve(runDir)).split(sep).join("/");
  return rel.startsWith("..") || isAbsolute(rel) ? "" : rel;
};
/** A path under the git folder, in any letter case (a case-insensitive file system treats `.GIT` as `.git`). */
const isGitPath = (p) => p.split("/")[0].normalize("NFD").toLowerCase() === ".git";
const inRun = (runRel, p) => runRel !== "" && (p === runRel || p.startsWith(runRel + "/"));

/**
 * The state before the formatter: every changed or untracked path (content or absence), and the whole index. The copies and a
 * manifest go to `dir` (the recovery record); the manifest is written last. Refuses when an unfinished record is there.
 */
function saveState(cwd, dir, runRel, digest, hooks) {
  if (readManifest(dir) !== undefined) throw new Error("an unfinished recovery record is there");
  const { tracked, untracked } = changedPaths(cwd);
  const indexRaw = git(cwd, ["ls-files", "-s", "-z"]);
  const idx = parseIndex(indexRaw);
  const head = git(cwd, ["rev-parse", "--verify", "HEAD"]).toString("utf8").trim();
  rmSync(dir, { recursive: true, force: true }); // an older copy, or a link planted there: a link itself is removed, never its target
  mkdirSync(dir, { recursive: true });
  const files = new Map();
  const entries = [];
  const all = [...new Set([...tracked, ...untracked])].filter((p) => !inRun(runRel, p) && !isGitPath(p));
  let n = 0;
  for (const p of all) {
    const abs = inside(cwd, p);
    if (!abs) continue;
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      st = undefined;
    }
    if (!st) {
      files.set(p, { exists: false });
      entries.push({ path: p, exists: false });
    } else if (st.isSymbolicLink()) {
      const link = readlinkSync(abs);
      files.set(p, { exists: true, link });
      entries.push({ path: p, exists: true, link });
    } else if (st.isFile()) {
      const content = readFileSync(abs);
      const copy = String(n++);
      writeNew(join(dir, copy), content);
      const mode = st.mode & 0o777;
      files.set(p, { exists: true, content, mode });
      entries.push({ path: p, exists: true, mode, copy, sha256: sha256(content) });
    }
  }
  writeNew(join(dir, "index"), indexRaw);
  hooks?.beforeManifest?.(); // a seam for the tests: a write that fails before the manifest
  writeManifest(dir, { version: 1, id: randomBytes(6).toString("hex"), head, findings: digest, paths: entries.map((e) => e.path), index: { copy: "index", sha256: sha256(indexRaw) }, files: entries });
  return { paths: new Set(all), files, idx };
}

/**
 * Walks from the checkout root down to the folder of `abs`: none of the folders may be a link (a command that ran in between could
 * have swapped one). Missing folders are made when `make`. Returns false when a folder is missing and is not to be made.
 */
function safeParent(cwd, abs, make) {
  const root = resolve(cwd);
  const rel = relative(root, abs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error(`${abs} is outside the checkout`);
  let dir = root;
  for (const part of rel.split(sep).slice(0, -1)) {
    dir = join(dir, part);
    let st;
    try {
      st = lstatSync(dir);
    } catch {
      st = undefined;
    }
    if (!st) {
      if (!make) return false;
      mkdirSync(dir);
    } else if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${dir} is not a plain folder`);
  }
  return true;
}

/**
 * Writes a file of the checkout (`v` is `{ exists: false }`, `{ exists: true, link }` or `{ exists: true, content, mode }`) without
 * following a link: the folders are checked from the root, what is at the path is removed (a link itself, never its target), and the
 * file is made new with O_EXCL | O_NOFOLLOW. The commands that could swap a path have ended (their process group is killed) before
 * this runs.
 */
export function safeWrite(cwd, abs, v, afterCheck) {
  if (!safeParent(cwd, abs, v.exists)) return;
  afterCheck?.(); // a seam for the tests: a folder swapped between the check and the write
  // Node has no directory-descriptor (openat) calls, so the folder is checked again where it really is, right before each change
  // and once more after the file was made; what was made through a swapped folder is removed again.
  if (!folderInside(cwd, abs)) throw new Error(`${dirname(abs)} is not inside the checkout any more`);
  if (!v.exists) {
    rmSync(abs, { force: true });
    return;
  }
  // The new content is made as a sibling (O_EXCL | O_NOFOLLOW, flushed) and renamed over the original: the original stays whole until
  // the rename, which is atomic and replaces a link at the path, never what it points to. A failure (a full disk, an interruption,
  // a swapped folder) leaves the original as it was and removes the sibling.
  const tmp = `${abs}.rule-fix-${randomBytes(6).toString("hex")}`;
  try {
    if (v.link !== undefined) symlinkSync(v.link, tmp);
    else {
      const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, v.mode);
      try {
        writeFileSync(fd, v.content);
        fchmodSync(fd, v.mode);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
    if (!folderInside(cwd, tmp)) throw new Error(`${dirname(abs)} moved outside the checkout`);
    renameSync(tmp, abs);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // the original error is the one to report
    }
    throw e;
  }
}

/** Whether the folder of `abs` really is where the checkout puts it (no folder on the way is a link now). */
function folderInside(cwd, abs) {
  try {
    const dir = dirname(abs);
    return realpathSync(dir) === join(realpathSync(resolve(cwd)), relative(resolve(cwd), dir));
  } catch {
    return false;
  }
}

/** The state a path has in HEAD, as its index entry says (a submodule has none here). */
const headState = (cwd, p, entries) => {
  const mode = Number.parseInt(entries[0].split(" ")[0], 8);
  if (mode === 0o160000) return undefined;
  const content = git(cwd, ["show", `HEAD:${p}`]);
  return mode === 0o120000 ? { exists: true, link: content.toString("utf8") } : { exists: true, content, mode: mode & 0o111 ? 0o755 : 0o644 };
};

/**
 * After the formatter: every path the story had not changed goes back to its content and index entry (paths the formatter made are
 * removed), and the result is read back and compared. Throws RestoreError when it cannot be done or verified.
 */
function restoreOthers(cwd, runRel, before) {
  try {
    const after = changedPaths(cwd);
    const idxAfter = indexMap(cwd);
    const cand = new Set([...after.tracked, ...after.untracked]);
    for (const [p, v] of idxAfter) if (JSON.stringify(v) !== JSON.stringify(before.idx.get(p))) cand.add(p);
    for (const p of before.idx.keys()) if (!idxAfter.has(p)) cand.add(p);
    const todo = [...cand].filter((p) => !before.paths.has(p) && !(runRel && (p === runRel || p.startsWith(runRel + "/"))) && inside(cwd, p)).sort(compare);
    const want = new Map();
    for (const p of todo) want.set(p, before.idx.has(p) ? headState(cwd, p, before.idx.get(p)) : { exists: false });
    const lines = [];
    for (const p of todo) {
      const v = want.get(p);
      if (v === undefined) continue; // a submodule is not touched
      safeWrite(cwd, inside(cwd, p), v);
      lines.push(...(before.idx.get(p) ?? [`0 ${ZEROS}\t${p}`]));
    }
    for (let i = 0; i < lines.length; i += BATCH) git(cwd, ["update-index", "-z", "--index-info"], lines.slice(i, i + BATCH).join("\0") + "\0");
    const idxNow = indexMap(cwd);
    for (const p of todo) {
      const v = want.get(p);
      if (v === undefined) continue;
      if (JSON.stringify(idxNow.get(p)) !== JSON.stringify(before.idx.get(p))) throw new Error(`index entry of ${p} differs`);
      const abs = inside(cwd, p);
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        st = undefined;
      }
      if (!v.exists ? st !== undefined : !st || (v.link !== undefined ? readlinkSync(abs) !== v.link : !st.isFile() || !readFileSync(abs).equals(v.content))) throw new Error(`content of ${p} differs`);
    }
    return todo;
  } catch (e) {
    throw new RestoreError(`could not restore the files the formatter changed (${e?.message ?? "error"})`, { cause: e });
  }
}

/**
 * The text and mode of the regular file at `abs`, read only when its folder is still where the checkout puts it. The file is opened
 * without following a link and without blocking (a FIFO is refused by its type, never read). Undefined for anything else.
 */
function regularFile(cwd, abs) {
  if (!folderInside(cwd, abs)) return undefined;
  let fd;
  try {
    fd = openSync(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile()) return undefined;
    return { text: readFileSync(fd, "utf8"), mode: st.mode & 0o777 };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Whether the file at `abs` is a regular file, in a folder that is still inside the checkout, with exactly the content and mode of `v`. */
function sameFile(cwd, abs, v) {
  const now = regularFile(cwd, abs);
  return now !== undefined && now.mode === v.mode && now.text === v.content;
}

/** Puts one file back as it was; a failure is a RestoreError (the run stops: the state is not what it was). */
function restoreFile(cwd, abs, v) {
  try {
    safeWrite(cwd, abs, v);
  } catch (e) {
    throw new RestoreError(`could not put ${relative(resolve(cwd), abs)} back (${clean(e?.message, 100)})`, { cause: e });
  }
}

/** Puts the files the story had changed back to the saved copies (used when the list cannot be written). */
function restoreStory(cwd, before) {
  for (const [p, v] of before.files) {
    const abs = inside(cwd, p);
    if (abs) restoreFile(cwd, abs, v);
  }
}

/** Whether a path has the saved content, mode-free (the read-back of a recovery). */
function hasState(abs, v) {
  let st;
  try {
    st = lstatSync(abs);
  } catch {
    st = undefined;
  }
  if (!v.exists) return st === undefined;
  if (!st) return false;
  if (v.link !== undefined) return st.isSymbolicLink() && readlinkSync(abs) === v.link;
  return st.isFile() && readFileSync(abs).equals(v.content);
}

/**
 * Puts the story's own files and their index entries back from the saved state, then reads them back. Throws RestoreError when that
 * cannot be done or verified. `hooks.afterIndex` is a test seam (it runs before the index entries are written).
 */
function putBackStory(cwd, before, hooks) {
  try {
    for (const [p, v] of before.files) restoreFile(cwd, inside(cwd, p), v);
    hooks?.afterIndex?.();
    const now = indexMap(cwd);
    const lines = [];
    for (const p of before.files.keys()) if (JSON.stringify(now.get(p)) !== JSON.stringify(before.idx.get(p))) lines.push(...(before.idx.get(p) ?? [`0 ${ZEROS}\t${p}`]));
    for (let i = 0; i < lines.length; i += BATCH) git(cwd, ["update-index", "-z", "--index-info"], lines.slice(i, i + BATCH).join("\0") + "\0");
    const idxNow = indexMap(cwd);
    for (const [p, v] of before.files) {
      if (JSON.stringify(idxNow.get(p)) !== JSON.stringify(before.idx.get(p))) throw new Error(`the index entry of ${p} differs`);
      if (!hasState(inside(cwd, p), v)) throw new Error(`the content of ${p} differs`);
    }
  } catch (e) {
    if (e instanceof RestoreError) throw e;
    throw new RestoreError(`could not put the story's files back (${clean(e?.message, 100)})`, { cause: e });
  }
}

/** Whether a process group with this id still exists (EPERM means it exists, owned by someone else). */
const groupAlive = (pid) => {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
};

/**
 * Whether the formatter of a stopped run may still run: its pid file is there but holds no pid (the stop came between the start and
 * the pid), or its process group is alive. No pid file means the formatter never started.
 */
function formatterMayRun(file, alive) {
  let st;
  try {
    st = lstatSync(file);
  } catch (e) {
    if (e?.code === "ENOENT") return false;
    return true;
  }
  if (!st.isFile()) return true;
  const text = readFileSync(file, "utf8").trim();
  if (!/^\d{1,9}$/.test(text)) return true;
  return alive(Number.parseInt(text, 10));
}

/**
 * An unfinished recovery record (the step was stopped while the formatter ran): the story's files and their index entries are put
 * back from the copies. Everything is checked and read before the first write; a record that is damaged or does not match this run
 * (HEAD or findings.json changed: later steps may have changed the files) is never applied. The record is removed only after the
 * result is read back, so the same call can run again after a stop. Throws RestoreError.
 */
function recoverInterrupted(cwd, runDir, say, hooks, alive) {
  const dir = join(runDir, STATE_DIR);
  const stop = (why) => new RestoreError(`${why} — the copies in ${STATE_DIR}/ of the run folder are kept`);
  try {
    let m;
    try {
      m = readManifest(dir);
    } catch (e) {
      throw stop(`the record of an interrupted formatter run cannot be used (${clean(e?.message, 120)})`);
    }
    if (!m) return;
    let digest;
    let head;
    try {
      digest = findingsDigest(runDir);
      head = git(cwd, ["rev-parse", "--verify", "HEAD"]).toString("utf8").trim();
    } catch (e) {
      throw stop(`the record of an interrupted formatter run cannot be checked (${clean(e?.message, 120)})`);
    }
    if (m.head !== head || m.findings !== digest) {
      throw stop(`the record of an interrupted formatter run does not match this run (the commit or findings.json changed since); later steps may have changed the story files, so it is not applied. A person must check the work of the later steps and move ${STATE_DIR}/ aside`);
    }
    const runRel = runRelOf(cwd, runDir);
    const files = new Map();
    let idxRaw;
    try {
      for (const f of m.files) {
        if (!inside(cwd, f.path) || inRun(runRel, f.path)) throw new Error(`the path ${clean(f.path, 80)} is not allowed`);
        files.set(f.path, !f.exists ? { exists: false } : f.link !== undefined ? { exists: true, link: f.link } : { exists: true, content: readCopy(dir, f.copy, f.sha256), mode: f.mode });
      }
      idxRaw = readCopy(dir, m.index.copy, m.index.sha256);
    } catch (e) {
      throw stop(`the record of an interrupted formatter run is damaged (${clean(e?.message, 120)})`);
    }
    // The formatter of the stopped run must not be able to write any more: its process group is not alive (the pid file is checked first).
    if (formatterMayRun(join(dir, FORMATTER_PID), alive ?? groupAlive)) throw stop("the formatter of the interrupted run may still be running (its process group is alive, or its pid is not known)");
    const before = { paths: new Set(m.paths), files, idx: parseIndex(idxRaw) };
    const others = restoreOthers(cwd, runRel, before);
    hooks?.afterRestore?.();
    putBackStory(cwd, before, hooks);
    clearManifest(dir);
    removeRecord(dir);
    say(`an interrupted formatter run was found — ${files.size} story file(s) were put back from the saved copies, ${others.length} other file(s) as in the commit`);
  } catch (e) {
    if (e instanceof RestoreError) throw e;
    throw stop(`the interrupted formatter run could not be put back (${clean(e?.message, 120)})`);
  }
}

// ── The step ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const isStatic = (f) => f.sources.length === 1 && f.sources[0] === "static";
const isReview = (f) => f.sources.length === 1 && f.sources[0] === "review";

function tail(file, n = 20) {
  try {
    return readFileSync(file, "utf8").split("\n").filter((l) => l.trim()).slice(-n).map((l) => `rule_fix log: ${clean(l, 200)}`);
  } catch {
    return [];
  }
}

/** A manifest file inside the checkout: a regular file (not a link), and its real path stays inside. */
function manifestPath(cwd, file) {
  const abs = inside(cwd, file);
  if (!abs) return undefined;
  try {
    if (!lstatSync(abs).isFile()) return undefined;
    const real = realpathSync(abs);
    return real === join(realpathSync(cwd), relative(resolve(cwd), abs)) ? abs : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The rule fixes. Order: the formatter and the static check; then the version bumps, checked by the repository's test command (a
 * model is not run here, so the review itself is not repeated); then the static check once more if a bump was kept. A fix counts
 * only when every check after it passed. Throws RestoreError when the repository state cannot be restored.
 */
export async function ruleFix(env, runDir, cwd, deps = {}) {
  const out = [];
  const say = (line) => out.push(`rule_fix: ${line}`);
  const result = (next, left, changed = false) => ({
    text: [...out, ...(next === "none" || changed ? [`ROUND_CAUSE: ${roundCause(left)}`] : []), `NEXT: ${next}`].join("\n"),
    next,
    left,
    changed,
  });
  const run = deps.run ?? runCommand;
  recoverInterrupted(cwd, runDir, say, deps.hooks, deps.groupAlive); // before anything is read or saved: an earlier run may have been stopped mid-formatter
  let snap;
  try {
    snap = readSnapshot(runDir);
  } catch (e) {
    say(`no list to work on (${e?.message ?? "error"}) — the whole list goes to the fix step`);
    return result("fix", []);
  }
  const list = snap.collect?.findings;
  if (!Array.isArray(list)) {
    say("no list to work on (findings.json has no collect list) — the whole list goes to the fix step");
    return result("fix", []);
  }
  if (list.length === 0) {
    // a repeat after a success: nothing to do, nothing is run or written
    say("the list is empty — nothing to fix");
    out.push("RULE_FIX: left for the fix step: none", "FINDINGS_LEFT: 0 (0 block)");
    return result("none", [], true);
  }
  if (Number.parseInt(env.FACTORY_RAN_RISKY_COLLECT ?? "0", 10) > 0) {
    say("skipped (risky collect ran; approval is not repeated for rule edits)");
    return result("fix", list);
  }
  const detect = deps.detect ?? detectIn(cwd, env);
  const runEnv = safeEnv(env);
  const check = async () => {
    const cmd = staticCommand(env, runDir, detect);
    if (!cmd) return { state: "none" };
    const log = join(runDir, "rule-fix-static.log");
    const r = await run(cmd, { timeoutMs: STATIC_MS, env: runEnv, cwd, logFile: log });
    if (r.status === 0 && !r.timedOut) return { state: "ok", log };
    return { state: r.timedOut || r.status === 126 || r.status === 127 ? "unknown" : "failed", log, status: r.status };
  };

  // 1. the formatter, for a finding that only the static check raised
  let staticFixed = false;
  let before;
  const statics = list.filter(isStatic);
  if (statics.length) {
    const fmt = detect("format");
    if (!fmt) say("no formatter is configured — the static finding goes to the fix step");
    else if (!staticCommand(env, runDir, detect)) say("the static check is off or not found — the static finding goes to the fix step");
    else {
      try {
        before = saveState(cwd, join(runDir, STATE_DIR), runRelOf(cwd, runDir), findingsDigest(runDir), deps.hooks);
      } catch (e) {
        say(`the files could not be saved (${clean(e?.message, 100)}) — the formatter is not run`);
      }
    }
    if (before) {
      say(`formatter: ${clean(fmt, 200)}`);
      const pidFile = join(runDir, STATE_DIR, FORMATTER_PID);
      writeNew(pidFile, ""); // the marker is there before the formatter can start; a stop before its pid is written is then refused
      const r = await run(fmt, { timeoutMs: FORMAT_MS, env: runEnv, cwd, logFile: join(runDir, "rule-fix-format.log"), onStart: (pid) => writeNew(pidFile, `${pid}\n`) });
      const restored = restoreOthers(cwd, runRelOf(cwd, runDir), before);
      // A formatter that failed or timed out may have written anything: the story's files go back to the saved state before the record is
      // removed, so that a failed run leaves no damage. A failure to do so is a RestoreError and the record stays for the next run.
      if (r.timedOut || r.status !== 0) putBackStory(cwd, before);
      try {
        clearManifest(join(runDir, STATE_DIR)); // the record is done: what the story's files hold now is the formatter's output, to be kept
        removeRecord(join(runDir, STATE_DIR));
      } catch (e) {
        throw new RestoreError(`could not record that the formatter step ended (${clean(e?.message, 100)})`, { cause: e });
      }
      if (restored.length) say(`${restored.length} file(s) the story had not changed were put back`);
      if (r.timedOut) say("the formatter timed out (its process group was killed)");
      else if (r.status !== 0) say(`the formatter exited ${r.status}`);
      out.push(...tail(join(runDir, "rule-fix-format.log"), 8));
      if (!r.timedOut) {
        const c = await check();
        if (c.state === "ok") staticFixed = true;
        else {
          say(c.state === "failed" ? `the static check still fails (exit ${c.status}) — the finding stays` : c.state === "none" ? "the static check is not run — the finding stays" : "the static check could not run — the finding stays");
          out.push(...tail(c.log ?? "", 20));
        }
      }
    }
  }

  // 2. the version bumps: each file's original content is kept once, so every bump of a file can be undone in one step
  const originals = new Map();
  const present = new Map(); // manifests that already had the asked version: never written unless a command changed them
  const bumps = [];
  const asks = [];
  for (const f of list.filter((x) => isReview(x) && !x.appliedByRule)) {
    const b = versionBump(f);
    if (b.reason) continue;
    const abs = manifestPath(cwd, b.file);
    if (!abs) say(`${f.id}: ${b.file} is not a regular file in the checkout — not applied`);
    else asks.push({ f, b, abs });
  }
  // Findings that ask for different versions of one file contradict each other: none of them is applied.
  const wanted = new Map();
  for (const a of asks) wanted.set(a.abs, new Set([...(wanted.get(a.abs) ?? []), a.b.version]));
  for (const { f, b, abs } of asks) {
    if ((wanted.get(abs)?.size ?? 0) > 1) {
      say(`${f.id}: not applied (other findings ask for a different version of ${b.file})`);
      continue;
    }
    const current = { exists: true, content: readFileSync(abs, "utf8"), mode: lstatSync(abs).mode & 0o777 };
    // a second finding for the same version of the same file: the bump of this run already satisfies it
    const first = bumps.find((x) => x.abs === abs);
    if (first && hasVersion(b.file, current.content, b.version)) {
      bumps.push({ f, abs, file: b.file, from: first.from, to: b.version, already: first.already });
      continue;
    }
    // The manifest has the version already (a restart after the write, before the list was saved): nothing is written; the test
    // command checks it again. The state at the start is kept only to put back what a command changed, never rewritten when equal.
    if (hasVersion(b.file, current.content, b.version)) {
      present.set(abs, current);
      bumps.push({ f, abs, file: b.file, from: b.version, to: b.version, already: true });
      say(`${f.id}: ${b.file} already has ${b.version} — checked again by the tests`);
      continue;
    }
    const r = setVersion(b.file, current.content, b.version);
    if (r.reason) {
      say(`${f.id}: not applied (${r.reason})`);
      continue;
    }
    try {
      safeWrite(cwd, abs, { ...current, content: r.text });
      if (!hasVersion(b.file, readFileSync(abs, "utf8"), b.version)) throw new Error("the version field does not read back");
    } catch (e) {
      restoreFile(cwd, abs, current);
      say(`${f.id}: not applied (${clean(e?.message, 100)}; the file is as it was)`);
      continue;
    }
    if (!originals.has(abs)) originals.set(abs, current);
    bumps.push({ f, abs, file: b.file, from: r.old, to: b.version });
  }
  const undoBumps = () => {
    for (const [abs, old] of originals) restoreFile(cwd, abs, old);
    for (const [abs, old] of present) if (!sameFile(cwd, abs, old)) restoreFile(cwd, abs, old);
  };

  // 3. the bumps are kept only when the repository's test command passes with them (it is not run again for the review itself)
  let kept = bumps;
  if (bumps.length) {
    const cmd = testCommand(env, detect);
    const logFile = join(runDir, "rule-fix-tests.log");
    const t = cmd ? await run(cmd, { timeoutMs: TEST_MS, env: runEnv, cwd, logFile }) : undefined;
    if (!t || t.timedOut || t.status !== 0) {
      undoBumps();
      kept = [];
      say(!cmd
        ? "no test command is set (test_cmd) — the version bumps are not applied; the review points stay"
        : `the tests ${t.timedOut ? "timed out" : `did not pass (exit ${t.status})`} with the version bumps — the bumps are undone; the review points stay`);
      for (const b of bumps) if (b.already) say(`${b.f.id}: ${b.file} had ${b.to} before this step — left as it is; the review point stays`);
      if (t) out.push(...tail(logFile, 20));
    }
  }

  // 4. the static check once more when a bump was kept after the static fix
  if (kept.length && staticFixed) {
    const c = await check();
    if (c.state !== "ok") {
      staticFixed = false;
      say("the static check fails after the version bumps — the static finding goes back on the list");
      out.push(...tail(c.log ?? "", 20));
    }
  }

  // The commands above ran after the bumps: a bump counts only when the file still has exactly its version now. A file that does not
  // is put back as it was, and its findings stay.
  if (kept.length) {
    const changed = new Set();
    for (const b of kept) {
      const now = regularFile(cwd, b.abs);
      const ok = now !== undefined && hasVersion(b.file, now.text, b.to);
      if (!ok) changed.add(b.abs);
    }
    for (const abs of changed) {
      restoreFile(cwd, abs, originals.get(abs) ?? present.get(abs));
      say(`${relative(resolve(cwd), abs)} does not have the bumped version after the checks — it is put back, the review points stay`);
    }
    kept = kept.filter((b) => !changed.has(b.abs));
  }

  // 5. A static finding that the formatter cleared (the same static check passes now) comes off the list. A version finding does not:
  // the bump is applied and checked, but the finding stays on the list, marked `appliedByRule`, until the review of the confirm pass
  // confirms it. The fix step is told not to apply it again, and the run goes through the confirm pass before docs.
  const fixed = staticFixed ? statics.map((f) => ({ f, by: "formatter" })) : [];
  for (const x of fixed) out.push(`RULE_FIX: ${x.f.id} fixed by the formatter (the static check passes)`);
  const appliedIds = new Set(kept.map((b) => b.f.id));
  for (const b of kept) {
    out.push(b.already
      ? `RULE_FIX: ${b.f.id} already satisfied (${b.file} has ${b.to}, the tests pass); it stays on the list until the review confirms it`
      : `RULE_FIX: ${b.f.id} applied by the version bump (${b.file} ${b.from} → ${b.to}); it stays on the list until the review confirms it`);
  }
  const fixedIds = new Set(fixed.map((x) => x.f.id));
  const left = list.filter((f) => !fixedIds.has(f.id)).map((f) => (appliedIds.has(f.id) ? { ...f, appliedByRule: "version" } : f));
  const fixedList = fixed.map((x) => ({ id: x.f.id, sources: x.f.sources, text: clean(x.f.text, 300), by: x.by }));
  if (!fixed.length && !kept.length) {
    out.push("RULE_FIX: left for the fix step: " + (left.map((f) => f.id).join(" ") || "none"));
    return result("fix", left);
  }

  // 6. the list. When it cannot be written, every edit of this run is undone and the whole list goes on.
  try {
    writeSnapshot(runDir, { ...snap, collect: { ...snap.collect, findings: left, cause: roundCause(left), fixedByRule: [...(Array.isArray(snap.collect.fixedByRule) ? snap.collect.fixedByRule : []), ...fixedList] } });
  } catch (e) {
    undoBumps();
    if (before) restoreStory(cwd, before);
    say(`the list could not be written (${e?.code ?? "error"}) — the edits were undone, the whole list goes to the fix step`);
    return result("fix", list);
  }
  if (staticFixed) rmSync(join(runDir, "static-failed"), { force: true });
  out.push("RULE_FIX: left for the fix step: " + (left.map((f) => f.id).join(" ") || "none"));
  out.push(`FINDINGS_LEFT: ${left.length} (${left.filter((f) => f.blocking).length} block)`);
  return result(left.length ? "fix" : "none", left, true);
}

async function main() {
  const [runDir, ...rest] = process.argv.slice(2);
  if (!runDir || rest.length) {
    process.stderr.write("usage: rule-fix.mjs <run-dir>\n");
    process.exitCode = 2;
    return;
  }
  try {
    const r = await ruleFix(process.env, runDir, process.cwd());
    console.log(r.text);
  } catch (e) {
    console.log(`rule_fix: ${e instanceof RestoreError ? e.message : `failed (${e?.message ?? "error"})`} — the run stops here, the work is kept`);
    process.exitCode = 1;
  }
}

let isMain = false;
try {
  isMain = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch {
  isMain = false;
}
if (isMain) await main();
