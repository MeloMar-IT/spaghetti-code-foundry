#!/usr/bin/env node
// The version rule of a release: read, compare and raise the version (#1845). Plain Node, only `node:` modules, so the
// release-daily flow and the GitHub check in .github/workflows/pr-policy.yml run it without `npm ci` or a build.
//
//   next-version.mjs check <base-package.json> <head-package.json> [--base-name main]
//       Exit 0 when the version of head is higher than that of base (compared number by number). Exit 1 with a message
//       that names both versions when it is not, or when one of them is missing or damaged. Bad usage exits 2.
//   next-version.mjs bump <main-package.json> --dir <checkout> --date <YYYY-MM-DD> --state <journal-dir> [--dry-run]
//       Reads package.json, package-lock.json and docs/CHANGELOG.md in <checkout> (the develop branch). Prints one line:
//         VERSION: raised A → B (minor|patch)        the three files were changed (not with --dry-run)
//         VERSION: unchanged — develop has X, main has Y   develop is already higher than main: nothing to do
//         VERSION: not raised — <reason>              a missing or damaged version, or develop lower than main
//       Exit 0, also for the last two. Exit 1 when a write failed: the files written so far are put back.
//       Minor when the Unreleased part of the changelog has a line that starts with "Added", else patch. A major
//       raise is a manual change. Only `version` of package.json, the two top version fields of package-lock.json and
//       the headings of the changelog change.
//   next-version.mjs gate
//       Reads FACTORY_VAR_RAISE_VERSION (auto|yes|no), FACTORY_SELF_REPO, FACTORY_VAR_GITHUB_REPO and FACTORY_NO_PUSH.
//       Prints "VERSION GATE: go" or "VERSION: skip — <reason>".
//
// The files are data: they are parsed, and only a value of the form MAJOR.MINOR.PATCH is ever printed whole. Anything
// else is cut and cleaned of control characters first.
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_BYTES = 20 * 1024 * 1024;
const PART = "(0|[1-9]\\d*)";
const VERSION_RE = new RegExp(`^${PART}\\.${PART}\\.${PART}$`);
const VERSION_LINE = /^(\s*"version"\s*:\s*)"([^"\\]*)"(\s*,?\s*)$/;
const MAX_CANDIDATES = 6;

/** @param {string} text @returns {{major:number, minor:number, patch:number} | undefined} */
export function parseVersion(text) {
  if (typeof text !== "string" || text.length > 100) return undefined;
  const m = VERSION_RE.exec(text);
  if (!m) return undefined;
  const [major, minor, patch] = [m[1], m[2], m[3]].map((p) => Number.parseInt(p ?? "", 10));
  if (![major, minor, patch].every((n) => n !== undefined && Number.isSafeInteger(n))) return undefined;
  return { major: major ?? 0, minor: minor ?? 0, patch: patch ?? 0 };
}

export function formatVersion(v) {
  return `${v.major}.${v.minor}.${v.patch}`;
}

/** Number by number: 0.9.9 is lower than 0.10.0. */
export function compareVersions(a, b) {
  for (const k of ["major", "minor", "patch"]) {
    if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1;
  }
  return 0;
}

/** A text from a file, safe to show: cleaned of control characters and cut to 40 characters. */
function shown(value) {
  // also no @, backtick or angle bracket: the text may be posted in a pull request comment
  const s = String(value).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069@`<>]/g, " ");
  return s.length > 40 ? `${s.slice(0, 40)}…` : s;
}

/** @returns {{version?: string, problem?: string}} problem is a phrase that follows the name of the branch ("has no version"). */
export function readPackageVersion(text) {
  if (text === undefined || text === "") return { problem: "has no package.json" };
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { problem: "has a package.json that is not valid JSON" };
  }
  if (data === null || typeof data !== "object" || Array.isArray(data) || typeof data.version !== "string") return { problem: "has no version in package.json" };
  if (!parseVersion(data.version)) return { problem: `has version "${shown(data.version)}" that is not MAJOR.MINOR.PATCH` };
  return { version: data.version };
}

/** The Unreleased part of the changelog: its lines, or undefined when there is none. */
function unreleasedLines(changelog) {
  const lines = changelog.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trimEnd() === "## Unreleased");
  if (start < 0) return undefined;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith("## "));
  return end < 0 ? rest : rest.slice(0, end);
}

/** minor when a line of the Unreleased part starts with "Added" (also as a list item); else patch. */
export function bumpLevel(changelog) {
  if (typeof changelog !== "string") return "patch";
  const lines = unreleasedLines(changelog) ?? [];
  return lines.some((l) => /^(?:[-*] +)?(?:\*\*)?Added\b/.test(l)) ? "minor" : "patch";
}

export function nextVersion(v, level) {
  return level === "minor" ? { major: v.major, minor: v.minor + 1, patch: 0 } : { major: v.major, minor: v.minor, patch: v.patch + 1 };
}

/**
 * Replaces the "version" lines named by `froms` (one value per line to change, in file order) with `to`. Only a result that parses
 * to `expected` is accepted, so a nested "version" key or any other change is never made. Undefined when no such edit exists.
 */
function editVersionLines(text, froms, to, expected) {
  if (froms.length === 0) return text;
  const lines = text.split("\n");
  const candidates = froms.map((from) => {
    const found = [];
    for (let i = 0; i < lines.length && found.length < MAX_CANDIDATES; i++) {
      const m = VERSION_LINE.exec(lines[i] ?? "");
      if (m && m[2] === from) found.push(i);
    }
    return found;
  });
  const want = JSON.stringify(expected);
  const search = (k, min, chosen) => {
    if (k === froms.length) {
      const copy = [...lines];
      chosen.forEach((i) => {
        const m = VERSION_LINE.exec(lines[i] ?? "");
        copy[i] = `${m?.[1] ?? ""}"${to}"${m?.[3] ?? ""}`;
      });
      const out = copy.join("\n");
      try {
        return JSON.stringify(JSON.parse(out)) === want ? out : undefined;
      } catch {
        return undefined;
      }
    }
    for (const i of candidates[k] ?? []) {
      if (i < min) continue;
      const r = search(k + 1, i + 1, [...chosen, i]);
      if (r !== undefined) return r;
    }
    return undefined;
  };
  return search(0, 0, []);
}

function expectedWith(data, to, paths) {
  const copy = structuredClone(data);
  for (const p of paths) p(copy).version = to;
  return copy;
}

/** package.json with only the top-level version changed; undefined when that cannot be done exactly. */
export function setPackageVersion(text, from, to) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (data === null || typeof data !== "object" || data.version !== from) return undefined;
  return editVersionLines(text, [from], to, expectedWith(data, to, [(d) => d]));
}

/** package-lock.json with only the root version and packages[""].version changed. A lock with neither is returned as it is. */
export function setLockVersions(text, to) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) return undefined;
  const paths = [];
  const froms = [];
  if (typeof data.version === "string") {
    paths.push((d) => d);
    froms.push(data.version);
  }
  const root = data.packages?.[""];
  if (root !== null && typeof root === "object" && typeof root.version === "string") {
    paths.push((d) => d.packages[""]);
    froms.push(root.version);
  }
  return editVersionLines(text, froms, to, expectedWith(data, to, paths));
}

/** `## Unreleased` becomes `## Unreleased`, an empty line and `## <version> — <date>`. Undefined without an Unreleased heading. */
export function releaseChangelog(text, version, date) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((l) => l.trimEnd() === "## Unreleased");
  if (at < 0) return undefined;
  lines.splice(at, 1, "## Unreleased", "", `## ${version} — ${date}`);
  return lines.join(eol);
}

/** What the bump does, from the package.json of main and of develop and the changelog of develop. */
export function decideRaise(mainText, developText, changelog) {
  const main = readPackageVersion(mainText);
  if (main.problem) return { action: "not raised", reason: `main ${main.problem}` };
  const develop = readPackageVersion(developText);
  if (develop.problem) return { action: "not raised", reason: `develop ${develop.problem}` };
  const m = parseVersion(main.version ?? "");
  const d = parseVersion(develop.version ?? "");
  if (!m || !d) return { action: "not raised", reason: "a version could not be read" };
  const c = compareVersions(d, m);
  if (c > 0) return { action: "unchanged", develop: formatVersion(d), main: formatVersion(m) };
  if (c < 0) return { action: "not raised", reason: `develop has ${formatVersion(d)}, which is lower than ${formatVersion(m)} on main` };
  const level = bumpLevel(changelog);
  return { action: "raise", from: formatVersion(d), to: formatVersion(nextVersion(d, level)), level };
}

/** The check of a pull request into main: the version of the head must be higher than that of the base. */
export function checkPullRequest(baseText, headText, baseName = "main") {
  const base = readPackageVersion(baseText);
  if (base.problem) return { ok: false, message: `The version of ${shown(baseName)} cannot be compared: ${shown(baseName)} ${base.problem}.` };
  const head = readPackageVersion(headText);
  if (head.problem) return { ok: false, message: `The version of this pull request cannot be read: it ${head.problem}.` };
  const b = parseVersion(base.version ?? "");
  const h = parseVersion(head.version ?? "");
  if (!b || !h) return { ok: false, message: "A version could not be read." };
  if (compareVersions(h, b) > 0) return { ok: true, message: `VERSION OK: ${shown(baseName)} has ${base.version}, this pull request has ${head.version}` };
  return { ok: false, message: `The version in package.json must be higher than on ${shown(baseName)}: ${shown(baseName)} has ${base.version}, this pull request has ${head.version}.` };
}

const repoKey = (s) => s.trim().toLowerCase().replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "");

/** Whether the flow raises the version at all: raise_version auto (own repository only), yes or no; never when pushing is off. */
export function raiseGate(env) {
  const mode = (env.FACTORY_VAR_RAISE_VERSION ?? "auto").trim().toLowerCase() || "auto";
  if (!["auto", "yes", "no"].includes(mode)) return { go: false, reason: "raise_version must be auto, yes or no" };
  if (mode === "no") return { go: false, reason: "raise_version is no" };
  if (env.FACTORY_NO_PUSH) return { go: false, reason: "pushing is off at this autonomy level" };
  if (mode === "yes") return { go: true };
  const self = (env.FACTORY_SELF_REPO ?? "").trim();
  const repo = (env.FACTORY_VAR_GITHUB_REPO ?? "").trim();
  if (self === "" || repo === "" || self.startsWith("local:") || repo.startsWith("local:")) return { go: false, reason: "raise_version is auto and this is not the Foundry's own repository" };
  if (repoKey(self) !== repoKey(repo)) return { go: false, reason: "raise_version is auto and this is not the Foundry's own repository" };
  return { go: true };
}

function parseArgs(args) {
  const pos = [];
  const opt = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--dry-run") opt.dryRun = true;
    else if (a === "--dir" || a === "--date" || a === "--base-name" || a === "--state") {
      const v = args[++i];
      if (v === undefined) return undefined;
      opt[a.slice(2)] = v;
    } else if (a.startsWith("--")) return undefined;
    else pos.push(a);
  }
  return { pos, opt };
}

const USAGE = "usage: next-version.mjs check <base-package.json> <head-package.json> [--base-name main] | bump <main-package.json> --dir <dir> --date <YYYY-MM-DD> --state <journal-dir> [--dry-run] | gate";

/**
 * The command line, with its files and output given in `io` (readFile: text or undefined; writeFile; env; out), so a test needs no process.
 * Returns the exit code.
 */
export function runCli(args, io) {
  const cmd = args[0];
  const parsed = parseArgs(args.slice(1));
  if (!parsed) {
    io.out(USAGE);
    return 2;
  }
  const { pos, opt } = parsed;
  try {
    if (cmd === "gate" && pos.length === 0) {
      const g = raiseGate(io.env);
      io.out(g.go ? "VERSION GATE: go" : `VERSION: skip — ${g.reason}`);
      return 0;
    }
    if (cmd === "check" && pos.length === 2) {
      const r = checkPullRequest(io.readFile(pos[0] ?? ""), io.readFile(pos[1] ?? ""), opt["base-name"] ?? "main");
      io.out(r.message);
      return r.ok ? 0 : 1;
    }
    // A real raise needs --state (the journal of its writes); a dry run writes nothing and needs none.
    const stateOk = opt.dryRun === true || opt.state !== undefined;
    if (cmd === "bump" && pos.length === 1 && opt.dir !== undefined && stateOk && /^\d{4}-\d{2}-\d{2}$/.test(opt.date ?? "")) {
      return bump(pos[0] ?? "", opt.dir, opt.date ?? "", opt.dryRun === true, opt.state, io);
    }
  } catch (e) {
    io.out(`VERSION: failed — ${shown(e instanceof Error ? e.message : e)}`);
    return 1;
  }
  io.out(USAGE);
  return 2;
}

const KEYS = ["pkg", "lock", "log"];
const JOURNAL = "journal.json";

/**
 * Puts back the originals a killed or failed run had journaled (state/journal.json lists them; state/<key>.orig holds each one),
 * so the next decision starts from the files as they were before the raise. Returns false when that cannot be done (the journal stays).
 */
function restoreJournal(state, paths, io) {
  const raw = io.readFile(join(state, JOURNAL));
  if (raw === undefined) {
    // no journal: the writes were finished or never began, so backups left by a stop during cleanup are only clutter
    for (const k of KEYS) io.remove(join(state, `${k}.orig`));
    return true;
  }
  let keys;
  try {
    keys = JSON.parse(raw).keys;
  } catch {
    return false;
  }
  if (!Array.isArray(keys) || keys.some((k) => !KEYS.includes(k))) return false;
  for (const k of keys) {
    const orig = io.readFile(join(state, `${k}.orig`));
    if (orig === undefined) return false;
    io.writeFile(paths[k], orig);
  }
  io.remove(join(state, JOURNAL));
  for (const k of keys) io.remove(join(state, `${k}.orig`));
  return true;
}

/**
 * The bump. Order: restore a journal of an earlier stopped run, read and check all required files, decide, then write the
 * journal (the originals), then the three files (package.json last), then remove the journal. A stop anywhere leaves a journal
 * or nothing changed, and the next run restores the originals before it decides again.
 */
/** restoreJournal, but a disk that fails again is "not restored" rather than an exception. */
function tryRestore(state, paths, io) {
  try {
    return restoreJournal(state, paths, io);
  } catch {
    return false;
  }
}

function bump(mainFile, dir, date, dryRun, state, io) {
  const paths = { pkg: join(dir, "package.json"), lock: join(dir, "package-lock.json"), log: join(dir, "docs", "CHANGELOG.md") };
  if (!dryRun && !tryRestore(state, paths, io)) {
    io.out("VERSION: not raised — an earlier run left a journal that could not be restored");
    return 0;
  }
  let pkg, lock, log, main;
  try {
    main = io.readFile(mainFile);
    pkg = io.readFile(paths.pkg);
    lock = io.readFile(paths.lock);
    log = io.readFile(paths.log);
  } catch (e) {
    io.out(`VERSION: not raised — a file could not be read (${shown(e instanceof Error ? e.message : e)})`);
    return 0;
  }
  // The changelog is required: its Unreleased part sets the level, and its heading is renamed. The lock is optional only when absent.
  if (log === undefined) {
    io.out("VERSION: not raised — docs/CHANGELOG.md is missing");
    return 0;
  }
  if (releaseChangelog(log, "0.0.0", date) === undefined) {
    io.out("VERSION: not raised — docs/CHANGELOG.md has no ## Unreleased");
    return 0;
  }
  const d = decideRaise(main, pkg, log);
  if (d.action === "unchanged") {
    io.out(`VERSION: unchanged — develop has ${d.develop}, main has ${d.main}`);
    return 0;
  }
  if (d.action === "not raised") {
    io.out(`VERSION: not raised — ${d.reason}`);
    return 0;
  }
  // Every new text is made and checked before the first file is written: a text that cannot be made changes nothing.
  const newPkg = setPackageVersion(pkg ?? "", d.from, d.to);
  if (newPkg === undefined) {
    io.out("VERSION: not raised — package.json could not be changed without touching anything else");
    return 0;
  }
  const newLock = lock === undefined ? undefined : setLockVersions(lock, d.to);
  if (lock !== undefined && newLock === undefined) {
    io.out("VERSION: not raised — package-lock.json could not be changed without touching anything else");
    return 0;
  }
  const newLog = releaseChangelog(log, d.to, date);
  const line = `VERSION: raised ${d.from} → ${d.to} (${d.level})`;
  if (dryRun) {
    io.out(line);
    return 0;
  }
  const current = { pkg, lock, log };
  const next = { pkg: newPkg, lock: newLock, log: newLog };
  const keys = KEYS.filter((k) => current[k] !== undefined);
  // The journal: the originals first, the list last. A stop before the list is written changes nothing.
  try {
    for (const k of keys) io.writeFile(join(state, `${k}.orig`), current[k]);
    io.writeFile(join(state, JOURNAL), JSON.stringify({ keys }));
  } catch (e) {
    io.out(`VERSION: failed — the journal could not be written (${shown(e instanceof Error ? e.message : e)})`);
    return 1;
  }
  // package.json goes last: it is what a second run reads, so a run that stopped halfway is never taken for a finished raise.
  const order = ["log", "lock", "pkg"];
  try {
    for (const k of order) {
      if (next[k] !== undefined && next[k] !== current[k]) io.writeFile(paths[k], next[k]);
    }
  } catch (e) {
    const msg = shown(e instanceof Error ? e.message : e);
    if (tryRestore(state, paths, io)) {
      io.out(`VERSION: failed — a file could not be written (${msg}); the files written so far are put back`);
    } else {
      io.out(`VERSION: failed — a file could not be written (${msg}); the journal is kept and the next run puts the files back`);
    }
    return 1;
  }
  io.remove(join(state, JOURNAL));
  for (const k of keys) io.remove(join(state, `${k}.orig`));
  io.out(line);
  return 0;
}

/**
 * The file I/O of the CLI, made from the given file-system functions (node:fs in production; a test wraps them to inject faults).
 * @param {{statSync: Function, readFileSync: Function, writeFileSync: Function, renameSync: Function, rmSync: Function, mkdirSync: Function}} fsOps
 */
export function fileIo(fsOps) {
  return {
    // undefined only for a file that does not exist; any other failure (unreadable, larger than the limit) throws
    readFile: (path) => {
      let st;
      try {
        st = fsOps.statSync(path);
      } catch (e) {
        if (e && typeof e === "object" && "code" in e && e.code === "ENOENT") return undefined;
        throw e;
      }
      if (st.size > MAX_BYTES) throw new Error(`${path} is larger than the limit`);
      return fsOps.readFileSync(path, "utf8");
    },
    // written beside the file and renamed into place: a full disk or a stop never leaves half a file
    writeFile: (path, text) => {
      fsOps.mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.tmp-${process.pid}`;
      try {
        fsOps.writeFileSync(tmp, text);
        fsOps.renameSync(tmp, path);
      } catch (e) {
        fsOps.rmSync(tmp, { force: true });
        throw e;
      }
    },
    remove: (path) => fsOps.rmSync(path, { force: true }),
  };
}

function realIo() {
  return {
    env: process.env,
    out: (l) => console.log(l),
    ...fileIo({ statSync, readFileSync, writeFileSync, renameSync, rmSync, mkdirSync }),
  };
}

let isMain = false;
try {
  isMain = realpathSync(process.argv[1] ?? "") === realpathSync(fileURLToPath(import.meta.url));
} catch {
  isMain = false;
}
if (isMain) process.exitCode = runCli(process.argv.slice(2), realIo());
