#!/usr/bin/env node
// Says what a test run changed on this computer: new login Keychain items, and new or changed top-level entries of the
// home folder and of ~/Library/Preferences.
//
//   home-watch.mjs before <run-dir>   before the tests: writes <run-dir>/home-before.json (hashes only, no names)
//   home-watch.mjs after <run-dir>    after the tests: prints the changes and adds them to <run-dir>/home-changes.json
//
// The home folder is FACTORY_WATCH_HOME and the Keychain tool FACTORY_WATCH_SECURITY (both set by the engine). The
// Keychain is read with `security dump-keychain` without -d: attributes only, never a value.
// Every line starts with "home-watch: ". Exit 0 always (the check never changes a step's result); 2 on bad usage.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const BEFORE_FILE = "home-before.json";
export const REPORT_FILE = "home-changes.json";
export const MAX_LINES = 20;
export const MAX_CHANGES = 50;
const NAME_CHARS = 200;
const TIMEOUT_MS = 60_000;
const MAX_DUMP = 256 * 1024 * 1024;
const MAX_BEFORE = 64 * 1024 * 1024;
const MAX_REPORT = 64 * 1024;

/** Not looked at. The home entry that holds the run folder is left out too. */
export const EXCLUDED_HOME = new Set([".DS_Store", ".Trash", "Library"]);
export const EXCLUDED_PREFERENCES = new Set([".DS_Store"]);
/** Other programs rewrite these by themselves: a mere change is shown, but does not count for the notice. */
export const BACKGROUND_HOME = new Set([
  ".claude", ".claude.json", ".claude.json.backup", ".codex", ".docker", ".CFUserTextEncoding",
  ".zsh_history", ".zsh_sessions", ".bash_history", ".bash_sessions", ".lesshst", ".viminfo", ".python_history", ".node_repl_history",
]);
// macOS services whose preference files have no com.apple. prefix.
const SYSTEM_PREFERENCES = new Set(["ContextStoreAgent.plist", "TokenBucketRateLimiter.plist"]);
export const isBackgroundPreference = (name) => /^(com\.apple\.|com\.docker\.|\.GlobalPreferences)/.test(name) || name === "ByHost" || SYSTEM_PREFERENCES.has(name);
const BACKGROUND_NOTE = " (other programs often write this; not counted for the notice)";

/** A name as it is printed and saved: one line, no control or direction characters, at most 200 characters. */
export const cleanName = (s) => String(s).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?").slice(0, NAME_CHARS);

export const hashed = (s) => createHash("sha256").update(String(s)).digest("hex");

/** A value of `dump-keychain`: "text", 0xHEX  "escaped text", or <NULL>. */
function dumpValue(raw) {
  const hex = /^0x([0-9A-Fa-f]+)/.exec(raw);
  if (hex) return Buffer.from(hex[1], "hex").toString("utf8").replace(/(?<!\0)\0+$/, "");
  const quoted = /^"(.*)"\s*$/.exec(raw);
  return quoted ? quoted[1] : "";
}

/** The items of a `dump-keychain` output: their class, service (or server, or label) and account. */
export function parseDump(text) {
  const items = [];
  let item;
  const done = () => {
    if (item) items.push({ class: item.class, service: item.svce || item.srvr || item.label || "", account: item.acct || "" });
    item = undefined;
  };
  for (const line of String(text).split("\n")) {
    if (line.startsWith("keychain: ")) {
      done();
      continue;
    }
    const start = /^class: (?:"([^"]*)"|(\S+))/.exec(line);
    if (start) {
      done();
      item = { class: start[1] ?? start[2] };
      continue;
    }
    const attr = item && /^\s+(?:"(acct|svce|srvr|labl)"|(0x00000007|0x00000001))\s*<[^>]*>=(.*)$/.exec(line);
    if (!attr) continue;
    const value = dumpValue(attr[3]);
    if (attr[1] && attr[1] !== "labl") item[attr[1]] = value;
    // 0x00000007 is the label of a password item; a key has its name in 0x00000001.
    else if (value && (attr[2] !== "0x00000001" || !item.label)) item.label = value;
  }
  done();
  return items;
}

/** The items of the login Keychain, counted by class, service and account. Attributes only. */
export function keychainSnapshot({ home, platform = process.platform, security = "/usr/bin/security", timeoutMs = TIMEOUT_MS }) {
  if (platform !== "darwin") return { state: "skipped", platform: cleanName(platform) };
  try {
    const out = execFileSync(security, ["dump-keychain", join(home, "Library", "Keychains", "login.keychain-db")], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: MAX_DUMP,
    });
    const items = new Map();
    for (const i of parseDump(out)) {
      const key = JSON.stringify([i.class, i.service, i.account]);
      const e = items.get(key);
      if (e) e.count++;
      else items.set(key, { service: i.service, account: i.account, count: 1 });
    }
    return { state: "checked", items };
  } catch (e) {
    let reason = "security failed";
    if (e?.code === "ETIMEDOUT") reason = "security did not finish in time";
    else if (e?.code === "ENOBUFS") reason = "the list of items is too large";
    else if (typeof e?.code === "string") reason = `security could not be run: ${e.code}`;
    return { state: "failed", reason };
  }
}

/** The top-level entries of a folder with their modification times. */
function entriesOf(dir, skip, { missingIsEmpty = false } = {}) {
  let names;
  try {
    names = readdirSync(dir);
  } catch (e) {
    if (missingIsEmpty && e?.code === "ENOENT") return { entries: new Map() };
    return { error: e?.code ?? "error" };
  }
  const entries = new Map();
  for (const name of names.sort()) {
    if (skip.has(name)) continue;
    try {
      entries.set(name, lstatSync(join(dir, name)).mtimeMs);
    } catch { /* gone in the meantime */ }
  }
  return { entries };
}

const real = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/** The home entry that holds the run folder (the Foundry's own files), if there is one. */
function ownEntry(home, runDir) {
  if (!runDir) return undefined;
  const rel = relative(real(home), real(runDir));
  const first = rel.split(sep)[0];
  return first && first !== ".." ? first : undefined;
}

export function homeSnapshot(home, runDir) {
  const own = ownEntry(home, runDir);
  return {
    home: entriesOf(home, own ? new Set([...EXCLUDED_HOME, own]) : EXCLUDED_HOME),
    preferences: entriesOf(join(home, "Library", "Preferences"), EXCLUDED_PREFERENCES, { missingIsEmpty: true }),
  };
}

/** A snapshot as the "before" file keeps it: names are hashed, so the file names nothing. */
function sealed(keychain, folders) {
  const section = (s) => (s.entries ? { entries: Object.fromEntries([...s.entries].map(([n, at]) => [hashed(n), at])) } : { error: s.error });
  return {
    keychain: keychain.items
      ? { state: keychain.state, items: Object.fromEntries([...keychain.items].map(([k, v]) => [hashed(k), v.count])) }
      : keychain,
    home: section(folders.home),
    preferences: section(folders.preferences),
  };
}

const isCounted = (c) => !c.background;

/** The changes between a sealed "before" snapshot and a snapshot with names. */
export function compare(before, keychain, folders) {
  const changes = [];
  if (before.keychain?.items && keychain.items) {
    for (const [key, item] of keychain.items) {
      const more = item.count - (before.keychain.items[hashed(key)] ?? 0);
      if (more > 0) changes.push({ kind: "keychain", service: cleanName(item.service), account: cleanName(item.account), count: more });
    }
  }
  for (const kind of ["home", "preferences"]) {
    const old = before[kind]?.entries;
    if (!old || !folders[kind].entries) continue;
    const prefix = kind === "home" ? "~/" : "~/Library/Preferences/";
    for (const [name, at] of folders[kind].entries) {
      const id = hashed(name);
      const isNew = !Object.hasOwn(old, id);
      if (!isNew && old[id] === at) continue;
      const background = !isNew && (kind === "home" ? BACKGROUND_HOME.has(name) : isBackgroundPreference(name));
      changes.push({ kind, change: isNew ? "new" : "changed", path: cleanName(prefix + name), ...(background ? { background: true } : {}) });
    }
  }
  // counted changes first: they are the ones that are kept and shown when there are many
  return [...changes.filter(isCounted), ...changes.filter((c) => !isCounted(c))];
}

const idOf = (c) => (c.kind === "keychain" ? JSON.stringify([c.kind, c.service, c.account]) : JSON.stringify([c.kind, c.path]));
const worse = (a, b) => (a === "failed" || b === "failed" ? "failed" : b);

/** The run's report with one more observation. */
export function mergeReport(prev, seen, at = new Date()) {
  const byId = new Map((prev?.changes ?? []).map((c) => [idOf(c), { ...c }]));
  for (const c of seen.changes) {
    const old = byId.get(idOf(c));
    if (!old) byId.set(idOf(c), { ...c });
    else if (c.kind === "keychain") old.count += c.count;
    else {
      if (c.change === "new") old.change = "new";
      if (!c.background) delete old.background;
    }
  }
  const all = [...byId.values()];
  const ordered = [...all.filter(isCounted), ...all.filter((c) => !isCounted(c))];
  return {
    version: 1,
    at: at.toISOString(),
    checks: (prev?.checks ?? 0) + 1,
    incomplete: (prev?.incomplete ?? 0) + (seen.incomplete ? 1 : 0),
    keychain: worse(prev?.keychain, seen.keychain),
    home: worse(prev?.home, seen.home),
    changes: ordered.slice(0, MAX_CHANGES),
    more: (prev?.more ?? 0) + Math.max(0, ordered.length - MAX_CHANGES),
  };
}

/** A file of the run folder: only a plain file of a bounded size is read. */
function readJson(path, max) {
  const st = lstatSync(path);
  if (!st.isFile() || st.size > max) throw new Error("not a readable file");
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeJson(path, value) {
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function keep(runDir, seen, now) {
  const path = join(runDir, REPORT_FILE);
  let prev;
  try {
    const r = readJson(path, MAX_REPORT);
    if (Array.isArray(r?.changes)) prev = r;
  } catch { /* no report yet, or a broken one */ }
  writeJson(path, mergeReport(prev, seen, now));
}

const lost = { changes: [], incomplete: true, keychain: "skipped", home: "failed" };

/** Is the shell that took a snapshot still running? */
function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const NOT_CHECKED = "home-watch: not checked — ";
const why = (e) => cleanName(e?.code ?? "error");

/** Takes the snapshot before the tests. Returns the lines to print. Never throws. */
export function before(runDir, o = {}) {
  const { home, now = new Date(), owner = process.ppid } = o;
  if (!home) return []; // `after` says so
  const path = join(runDir, BEFORE_FILE);
  const out = [];
  try {
    let left;
    try {
      left = readJson(path, MAX_BEFORE);
    } catch (e) {
      if (e?.code !== "ENOENT") left = {};
    }
    if (left) {
      // a step that is still running keeps its own (earlier, so wider) snapshot
      if (left.owner !== owner && alive(left.owner)) return [];
      rmSync(path, { force: true });
      keep(runDir, lost, now);
      out.push(`${NOT_CHECKED}an earlier check did not finish`);
    }
    writeJson(path, { version: 1, owner, ...sealed(keychainSnapshot(o), homeSnapshot(home, runDir)) });
  } catch { /* `after` finds no snapshot and says so */ }
  return out;
}

function changeLine(c) {
  if (c.kind === "keychain") return `home-watch: new Keychain item: service "${c.service}", account "${c.account}"${c.count > 1 ? ` (${c.count} items)` : ""}`;
  const where = c.kind === "home" ? "the home folder" : "~/Library/Preferences";
  return `home-watch: ${c.change} in ${where}: ${c.path}${c.background ? BACKGROUND_NOTE : ""}`;
}

/** The lines of one observation. */
export function lines({ changes, keychain, home }) {
  const out = changes.slice(0, MAX_LINES).map(changeLine);
  if (changes.length > MAX_LINES) out.push(`home-watch: and ${changes.length - MAX_LINES} more (see ${REPORT_FILE}, which keeps up to ${MAX_CHANGES} changes)`);
  if (keychain.state === "skipped") out.push(`home-watch: the Keychain is not checked on ${keychain.platform} (macOS only)`);
  if (keychain.state === "failed") out.push(`home-watch: the Keychain was not checked (${keychain.reason})`);
  for (const e of home.errors) out.push(`home-watch: not checked: ${e}`);
  if (!changes.length && keychain.state !== "failed" && !home.errors.length) {
    out.push(`home-watch: the tests changed nothing in the home folder${keychain.state === "checked" ? " or the Keychain" : ""}`);
  }
  return out;
}

/** Compares with the snapshot of `before` and adds the result to the run's report. Returns the lines. Never throws. */
export function after(runDir, o = {}) {
  const { home, now = new Date() } = o;
  if (!home) return [`${NOT_CHECKED}FACTORY_WATCH_HOME is not set`];
  const path = join(runDir, BEFORE_FILE);
  try {
    let old;
    try {
      old = readJson(path, MAX_BEFORE);
      if (!old?.keychain || !old.home || !old.preferences) throw new Error("broken");
    } catch {
      keep(runDir, lost, now);
      return [`${NOT_CHECKED}there is no usable snapshot from before the tests`];
    }
    // a Keychain that could not be read before the tests is not read again: there is nothing to compare with
    const keychain = old.keychain.state === "checked" ? keychainSnapshot(o) : old.keychain;
    const folders = homeSnapshot(home, runDir);
    const errors = [];
    for (const [kind, name] of [["home", "the home folder"], ["preferences", "~/Library/Preferences"]]) {
      const error = old[kind].error ?? folders[kind].error;
      if (error) errors.push(`${name} could not be read (${cleanName(error)})`);
    }
    const changes = compare(old, keychain, folders);
    const out = lines({ changes, keychain, home: { errors } });
    try {
      keep(runDir, { changes, incomplete: false, keychain: keychain.state, home: errors.length ? "failed" : "checked" }, now);
    } catch (e) {
      out.push(`home-watch: ${REPORT_FILE} could not be written (${why(e)})`);
    }
    return out;
  } catch (e) {
    return [`${NOT_CHECKED}the check failed (${why(e)})`];
  } finally {
    try {
      rmSync(path, { force: true });
    } catch { /* the next `before` finds it */ }
  }
}

function main() {
  const [phase, runDir, ...rest] = process.argv.slice(2);
  if (!["before", "after"].includes(phase) || !runDir || rest.length) {
    process.stderr.write("usage: home-watch.mjs before|after <run-dir>\n");
    process.exitCode = 2;
    return;
  }
  const o = { home: process.env.FACTORY_WATCH_HOME, security: process.env.FACTORY_WATCH_SECURITY || undefined };
  const out = (phase === "before" ? before : after)(runDir, o);
  if (out.length) process.stdout.write(`${out.join("\n")}\n`);
}

let isMain = false;
try {
  isMain = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch {
  isMain = false;
}
if (isMain) main();
