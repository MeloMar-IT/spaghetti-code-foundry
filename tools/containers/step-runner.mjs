#!/usr/bin/env node
// The step runner and the relay of a run container (#1451, #1466). Plain JavaScript, Node built-ins only: the runner starts inside the
// container from the read-only tools mount, the relay runs on the server.
//
//   step-runner.mjs serve <seconds> [requestsDir resultsDir]   writes `ready` and the heartbeat (in the container; it runs no step)
//   step-runner.mjs step <id> [requestsDir resultsDir [secretsDir]]   runs one step and exits with its code (in the container, by `docker exec`)
//   step-runner.mjs cancel <id> [resultsDir]                   stops the step's process group (in the container, by `docker exec`)
//   step-runner.mjs credentials [dir]                          writes the run's credentials, read from stdin (in the container)
//   step-runner.mjs check <tool,...> [folder...]               checks that the image has the tools (fixed names), exit 1 names the missing ones (#1465)
//   step-runner.mjs relay <requestsDir> <resultsDir> <id> [stdoutBytes stderrBytes]   the relay (on the server; one per step; the byte
//                                                              counts are what an earlier relay copied: a step that went on through a restart, #1467)
//
// The server writes a request file `<id>.json` (and, to cancel, `<id>.cancel`) into the request folder, which the container can
// only read. The container service starts `step <id>` with `docker exec`; Docker's exit code of that process is the step's exit
// code, and only the server reads it from the service. The step writes `<id>/started`, `<id>/stdout`, `<id>/stderr` and
// `<id>/exit.json` into the result folder. The relay copies the output to its own stdout and stderr; it ends when the server writes
// `<id>.end` (the step is over) and it never decides the exit code: it returns 0, or 125 when the copy is not complete and safe.
// Everything the container wrote is untrusted: the relay reads plain files only, and any doubt fails the step (125).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, closeSync, constants, createWriteStream, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, opendirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { startRunDocker } from "./run-docker.mjs";
import { startConnectorRelay, validateRelaySpec } from "./connector-relay.mjs";

export const PROTOCOL = 3;
/** The run's credentials (#1452): `credentials` mode writes them here from stdin; a step names them by id. */
export const SECRETS_DIR = "/scf/secrets";
export const CREDENTIALS_FILE = "credentials.json";
const CREDENTIAL_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const CREDENTIAL_VALUE_RE = /^[\x21-\x7e]{8,4096}$/;
const MAX_CREDENTIALS = 8;
const MAX_CREDENTIALS_BYTES = 64 * 1024;
const MASK = "***";
/** The exit code the relay gives when the step could not be run or its result cannot be trusted. */
export const RELAY_FAILED = 125;
const ID_RE = /^[0-9a-f]{32}$/;
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const MAX_EXIT_BYTES = 4096;
const MAX_END_BYTES = 256;
const MAX_ARGS = 20_000;
const CHUNK = 64 * 1024;
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** What the server may say with `<id>.end` (#1466): a fixed table, so the container's output never decides a text. */
const END_REASONS = Object.freeze({
  oom: { text: "the run container ran out of memory", fails: false },
  gone: { text: "the run container stopped", fails: true },
  lost: { text: "the run container service did not answer", fails: true },
  refused: { text: "the run container service did not take the step; restart `scf containers` after an upgrade", fails: true },
});

/** The dependency folders that can be volumes of the container (#1573): a copy of DEPENDENCY_FOLDERS in src/containers/deps-volume.ts. */
export const DEPENDENCY_FOLDERS = Object.freeze(["node_modules", "repo/node_modules"]);

function hasFiles(folder) {
  try {
    if (!lstatSync(folder).isDirectory()) return false;
    const dir = opendirSync(folder);
    try {
      return dir.readSync() !== null;
    } finally {
      dir.closeSync();
    }
  } catch {
    return false;
  }
}

/** Says which dependency folders have files after a step: `deps-<id>.json`, one file a step. Throws when it cannot be written. */
function writeDepsReport(resultsDir, id, hostPath) {
  const filled = DEPENDENCY_FOLDERS.filter((f) => hasFiles(hostPath(`/work/${f}`)));
  if (filled.length > 0) writeAtomic(join(resultsDir, `deps-${id}.json`), JSON.stringify({ filled }));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function writeAtomic(file, text) {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
}

const isText = (v, max) => typeof v === "string" && v.length <= max && !v.includes("\u0000");

/** Checks every field of a request. Returns `{ ok: true, request }` or `{ ok: false, error }`. */
export function validateRequest(raw, id) {
  let r;
  try {
    r = JSON.parse(raw);
  } catch {
    return { ok: false, error: "the request is not JSON" };
  }
  if (typeof r !== "object" || r === null || Array.isArray(r)) return { ok: false, error: "the request is not an object" };
  if (r.v !== PROTOCOL) return { ok: false, error: "the request has another version" };
  if (r.id !== id || !ID_RE.test(id)) return { ok: false, error: "the request id does not match" };
  if (!isText(r.cmd, 4096) || r.cmd === "") return { ok: false, error: "the command is not valid" };
  if (!Array.isArray(r.args) || r.args.length > MAX_ARGS || !r.args.every((a) => isText(a, MAX_REQUEST_BYTES))) return { ok: false, error: "the arguments are not valid" };
  if (!isText(r.cwd, 4096) || !r.cwd.startsWith("/")) return { ok: false, error: "the folder is not valid" };
  if (typeof r.env !== "object" || r.env === null || Array.isArray(r.env)) return { ok: false, error: "the environment is not valid" };
  for (const [k, v] of Object.entries(r.env)) if (!NAME_RE.test(k) || k.length > 256 || !isText(v, MAX_REQUEST_BYTES)) return { ok: false, error: "the environment is not valid" };
  if (typeof r.stdin !== "string" || r.stdin.length > MAX_REQUEST_BYTES) return { ok: false, error: "the input is not valid" };
  // references to the run's credentials: variable name -> credential id (never a value)
  let credentials = {};
  if (r.credentials !== undefined) {
    const bad = typeof r.credentials !== "object" || r.credentials === null || Array.isArray(r.credentials) || Object.keys(r.credentials).length > 32;
    if (bad || Object.entries(r.credentials).some(([k, v]) => !NAME_RE.test(k) || k.length > 256 || typeof v !== "string" || !CREDENTIAL_ID_RE.test(v))) return { ok: false, error: "the credentials are not valid" };
    credentials = r.credentials;
  }
  // the Codex folder of the step (#1511): exactly { push: boolean }; the runner makes the folder, the request names no path
  let codexHome;
  if (r.codexHome !== undefined) {
    const h = r.codexHome;
    const ok = typeof h === "object" && h !== null && !Array.isArray(h) && Object.keys(h).length === 1 && typeof h.push === "boolean";
    if (!ok) return { ok: false, error: "the Codex folder is not valid" };
    codexHome = { push: h.push };
  }
  // the connector relay of the step (#2126): checked as a whole, never partly accepted
  let connectorRelay;
  if (r.connectorRelay !== undefined) {
    const c = validateRelaySpec(r.connectorRelay);
    if (!c.ok) return { ok: false, error: c.error };
    connectorRelay = c.spec;
  }
  return { ok: true, request: { cmd: r.cmd, args: r.args, cwd: r.cwd, env: r.env, stdin: r.stdin, credentials, ...(codexHome ? { codexHome } : {}), ...(connectorRelay ? { connectorRelay } : {}) } };
}

// ── the Codex folder of a run container (#1511) ──

/** Copies of src/agents/codex-home.ts (a test compares them): the runner runs in the container with only the tools mount. */
export const CODEX_HOME_DIR = "/home/scf/.codex";
export const CODEX_CONFIG_ENTRIES = Object.freeze(["config.toml", "managed_config.toml", ".env", "AGENTS.md", "AGENTS.override.md", "skills", "rules", "plugins", "hooks", "hooks.json", "prompts"]);
export const CODEX_PUSH_RULES = "foundry.rules";
export const CODEX_PUSH_RULES_TEXT = `# Written by Spaghetti Code Foundry for this run: pushing is done by the flow, never by the agent.
prefix_rule(
    pattern = ["git", "push"],
    decision = "forbidden",
)
`;
const CODEX_LOGIN_FILE = "auth.json";

const isPlainDir = (path) => {
  try {
    const st = lstatSync(path);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
};

/**
 * Makes the clean Codex folder `dir`: no configuration, no `~/.agents`, no sign-in; the push rule unless `push`. `sessions/` stays.
 * A link in place of the folder is removed, never followed. The folder's parent (the home) must be a plain folder.
 * Returns false when it could not be made; never throws.
 */
export function prepareCodexHome(dir, push) {
  try {
    const home = dirname(dir);
    if (!isPlainDir(home)) return false;
    let st;
    try {
      st = lstatSync(dir);
    } catch {
      st = undefined;
    }
    if (st && (st.isSymbolicLink() || !st.isDirectory())) {
      rmSync(dir, { recursive: true, force: true });
      st = undefined;
    }
    if (!st) mkdirSync(dir, { mode: 0o700 });
    for (const name of CODEX_CONFIG_ENTRIES) rmSync(join(dir, name), { recursive: true, force: true });
    rmSync(join(home, ".agents"), { recursive: true, force: true });
    rmSync(join(dir, `.${CODEX_LOGIN_FILE}.tmp`), { recursive: true, force: true });
    rmSync(join(dir, CODEX_LOGIN_FILE), { recursive: true, force: true });
    const rules = join(dir, "rules");
    mkdirSync(rules, { mode: 0o700 });
    if (!push) {
      const tmp = join(rules, `.${CODEX_PUSH_RULES}.tmp`);
      rmSync(tmp, { force: true });
      writeFileSync(tmp, CODEX_PUSH_RULES_TEXT, { flag: "wx", mode: 0o600 });
      renameSync(tmp, join(rules, CODEX_PUSH_RULES));
    }
    return isPlainDir(dir);
  } catch {
    return false;
  }
}

/** Removes the sign-in Codex wrote (and its temp file) and checks the folder is still a plain folder. True when nothing of it is left; never throws. */
export function clearCodexLogin(dir) {
  try {
    const names = [CODEX_LOGIN_FILE, `.${CODEX_LOGIN_FILE}.tmp`];
    for (const name of names) rmSync(join(dir, name), { recursive: true, force: true });
    if (!isPlainDir(dir)) return false;
    for (const name of names) {
      try {
        lstatSync(join(dir, name));
        return false;
      } catch (e) {
        if (e?.code !== "ENOENT") return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

class LockError extends Error {}

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
};

const LOCK_STALE_MS = 10_000;

/** The owner text of a lock folder ("<pid> <token>"), or undefined when there is none yet. */
function ownerOf(lockDir) {
  try {
    return readFileSync(join(lockDir, "owner"), "utf8");
  } catch {
    return undefined;
  }
}

/** A lock folder that its owner left: the owner's process is gone, or it never wrote its owner and the folder is old. Read-only. */
function lockStale(lockDir) {
  const pid = Number.parseInt((ownerOf(lockDir) ?? "").split(" ")[0], 10);
  if (Number.isSafeInteger(pid) && pid > 1) return !pidAlive(pid);
  try {
    return Date.now() - statSync(lockDir).mtimeMs > LOCK_STALE_MS;
  } catch {
    return false;
  }
}

/**
 * Removes a stale lock folder. Only one process at a time does it: it holds the `<lock>.reap` folder (made with mkdir), and it looks
 * at the lock again while it holds it, so a lock that another process took over meanwhile is never removed. Returns true when the
 * caller should look at the lock again at once; false when it must wait (a live lock, or another process is reaping).
 */
function takeOverStale(lockDir, beforeRemove) {
  const reap = `${lockDir}.reap`;
  try {
    mkdirSync(reap, { mode: 0o700 });
  } catch (e) {
    if (e?.code !== "EEXIST") return false;
    // a reaper that died holds the folder: it is removed by age, as a stale lock is
    try {
      if (Date.now() - statSync(reap).mtimeMs > LOCK_STALE_MS) {
        rmSync(reap, { recursive: true, force: true });
        return true;
      }
    } catch {
      // gone already: the caller tries again
    }
    return false;
  }
  try {
    if (!lockStale(lockDir)) return false;
    beforeRemove?.();
    rmSync(lockDir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  } finally {
    rmSync(reap, { recursive: true, force: true });
  }
}

/**
 * Takes the lock `lockDir` (a folder made with mkdir, with the owner's pid and a token in `owner`) and returns its release function.
 * The wait ends when `signal` aborts, `cancelled()` says so, or `waitMs` is over (LockError). A lock whose owner is gone is taken over
 * (see takeOverStale). `beforeRemove` is a test hook that runs while a stale lock is being taken over.
 */
export async function acquireCodexLock(lockDir, o = {}) {
  const pollMs = o.pollMs ?? 100;
  const until = Date.now() + (o.waitMs ?? 20 * 60_000);
  const owner = `${process.pid} ${randomBytes(16).toString("hex")}`;
  for (;;) {
    if (o.signal?.aborted || o.cancelled?.()) throw new LockError("cancelled while it waited for the Codex folder");
    try {
      mkdirSync(lockDir, { mode: 0o700 });
    } catch (e) {
      if (e?.code !== "EEXIST") throw new LockError("the Codex folder could not be locked");
      if (takeOverStale(lockDir, o.beforeRemove)) continue;
      if (Date.now() >= until) throw new LockError("it waited too long for the Codex folder of another step");
      await sleep(pollMs);
      continue;
    }
    try {
      writeFileSync(join(lockDir, "owner"), owner, { mode: 0o600 });
    } catch {
      rmSync(lockDir, { recursive: true, force: true });
      throw new LockError("the Codex folder could not be locked");
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      // only the folder this call made: a lock taken over by another process is left alone
      if (ownerOf(lockDir) === owner) rmSync(lockDir, { recursive: true, force: true });
    };
  }
}

/** Runs `fn` with the lock held; the lock is released on every path. */
export async function withCodexLock(lockDir, o, fn) {
  const release = await acquireCodexLock(lockDir, o);
  try {
    return await fn();
  } finally {
    release();
  }
}

// ── the run's credentials ──

/**
 * `credentials` mode: checks the list the service sends on stdin (`[{ id, value }]`) and writes `<dir>/credentials.json`
 * (an object id -> value, mode 0600, temp file then rename). Throws an Error with a fixed text that never holds a value.
 */
export function writeCredentials(text, dir) {
  let list;
  try {
    list = JSON.parse(text);
  } catch {
    throw new Error("the credentials are not JSON");
  }
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_CREDENTIALS) throw new Error("the credentials are not a valid list");
  const out = {};
  for (const c of list) {
    const ok = typeof c === "object" && c !== null && !Array.isArray(c) && Object.keys(c).length === 2 && typeof c.id === "string" && typeof c.value === "string";
    if (!ok || !CREDENTIAL_ID_RE.test(c.id) || !CREDENTIAL_VALUE_RE.test(c.value) || Object.hasOwn(out, c.id)) throw new Error("a credential is not valid");
    out[c.id] = c.value;
  }
  const file = join(dir, CREDENTIALS_FILE);
  try {
    writeAtomic(file, JSON.stringify(out));
  } catch {
    rmSync(`${file}.tmp`, { force: true });
    throw new Error("the credentials could not be written");
  }
  return Object.keys(out);
}

/** The credentials of the run (id -> value): `{}` when there is no file, undefined when it cannot be trusted. Plain file only, size-capped. */
export function readCredentials(dir) {
  const file = join(dir, CREDENTIALS_FILE);
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_CREDENTIALS_BYTES) return undefined;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let text;
    try {
      const buf = Buffer.alloc(st.size);
      const n = readSync(fd, buf, 0, buf.length, 0);
      text = buf.subarray(0, n).toString("utf8");
    } finally {
      closeSync(fd);
    }
    const data = JSON.parse(text);
    if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
    const out = {};
    for (const [id, value] of Object.entries(data)) {
      if (!CREDENTIAL_ID_RE.test(id) || typeof value !== "string" || !CREDENTIAL_VALUE_RE.test(value)) return undefined;
      out[id] = value;
    }
    return out;
  } catch (e) {
    return e?.code === "ENOENT" ? {} : undefined;
  }
}

/**
 * Hides the values in a stream of chunks: every value becomes `***`. The last `longest - 1` characters of a chunk are kept back,
 * so a value that is split across two chunks is still found. `push(buf)` and `end()` return the Buffer to write.
 * Values are printable ASCII, so the bytes are looked at as latin1 text (one character a byte).
 */
export function makeMasker(values) {
  const list = [...new Set(values)].filter((v) => v.length > 0).sort((a, b) => b.length - a.length);
  // `masked()` tells whether a value was hidden: the server reads it from exit.json, never from the text (#1469)
  if (list.length === 0) return { push: (buf) => buf, end: () => Buffer.alloc(0), masked: () => false };
  const longest = list[0].length;
  const first = new Set(list.map((v) => v[0]));
  let carry = "";
  let hid = false;
  const scan = (text, final) => {
    const safeEnd = final ? text.length : text.length - (longest - 1);
    const parts = [];
    let runStart = 0;
    let i = 0;
    while (i < safeEnd) {
      const hit = first.has(text[i]) ? list.find((v) => text.startsWith(v, i)) : undefined;
      if (hit) {
        hid = true;
        parts.push(text.slice(runStart, i), MASK);
        i += hit.length;
        runStart = i;
      } else {
        i++;
      }
    }
    parts.push(text.slice(runStart, i));
    carry = final ? "" : text.slice(i);
    return Buffer.from(parts.join(""), "latin1");
  };
  return {
    push: (buf) => scan(carry + buf.toString("latin1"), false),
    end: () => scan(carry, true),
    masked: () => hid,
  };
}

const endStream = (s) =>
  new Promise((resolve) => {
    if (s.destroyed || s.errored) return resolve();
    s.once("error", () => resolve());
    s.end(() => resolve());
  });

/**
 * The runner of a container: writes `ready` and a heartbeat into the result folder, so the server knows the container is up and
 * that it is not frozen. It runs no step (`runStep` does, one process for each step). Returns `stop()`.
 */
export function startStepRunner(o) {
  const { resultsDir } = o;
  writeAtomic(join(resultsDir, "ready"), JSON.stringify({ protocol: PROTOCOL }));
  let beat = 0;
  const heartbeat = () => {
    try {
      writeAtomic(join(resultsDir, "heartbeat"), String(++beat));
    } catch {
      // the next beat tries again
    }
  };
  heartbeat();
  const beater = setInterval(heartbeat, o.heartbeatMs ?? 1000);
  return {
    async stop() {
      clearInterval(beater);
    },
  };
}

/** The exit code of a finished process, the way a shell shows it: its code, or 128 and the signal number. */
const codeOf = (code, signal) => (code !== null && code !== undefined ? code : 128 + (osConstants.signals[signal] ?? 1));

/**
 * Runs the step `id` in the foreground as a process group of its own and returns its exit code (the process exit code of
 * `step` mode, which Docker reports to the container service). Writes the output files and `exit.json` (for the relay's byte
 * counts; its code is not trusted by anyone). 125 for a request that is missing or not valid, or a step that could not start.
 * `hostPath` maps a path of a request to a path on this machine (identity in a container; tests map /work to a folder);
 * `hostEnv` may change the environment of a step (tests only: the program of a test must find `node`).
 * `signal` stops the step (SIGTERM, and SIGKILL after `killGraceMs`); so does a file `<id>.cancel` in the request folder.
 */
export async function runStep(o) {
  const { requestsDir, resultsDir, id } = o;
  if (!ID_RE.test(id)) return Promise.resolve(RELAY_FAILED);
  const pollMs = o.pollMs ?? 100;
  const graceMs = o.killGraceMs ?? 5000;
  const hostPath = o.hostPath ?? ((p) => p);
  const secretsDir = o.secretsDir ?? SECRETS_DIR;
  const dir = join(resultsDir, id);
  const cancelFile = join(requestsDir, `${id}.cancel`);
  const writeResult = (body) => writeAtomic(join(dir, "exit.json"), JSON.stringify({ v: PROTOCOL, ...body }));
  const failure = (error) => {
    try {
      writeResult({ code: null, signal: null, stdoutBytes: 0, stderrBytes: 0, error });
    } catch {
      // nothing more can be done: the relay fails the step when no result comes
    }
    return RELAY_FAILED;
  };

  let raw;
  try {
    const file = join(requestsDir, `${id}.json`);
    const st = lstatSync(file);
    if (!st.isFile() || st.size > MAX_REQUEST_BYTES * 2) throw new Error("not a plain file");
    raw = readFileSync(file, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return Promise.resolve(RELAY_FAILED); // the relay gave up and removed it
    raw = "";
  }
  const checked = validateRequest(raw, id);
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch {
    return Promise.resolve(RELAY_FAILED); // a folder of this id exists: it is not ours to trust or to write
  }
  if (!checked.ok) return Promise.resolve(failure(`invalid request: ${checked.error}`));
  const req = checked.request;
  if (existsSync(cancelFile)) return Promise.resolve(failure("cancelled before it started"));

  // the run's credentials: a step names them by id; its environment gets the values here, and they are hidden in its output
  const all = secretsDir ? readCredentials(secretsDir) : {};
  const wanted = Object.entries(req.credentials ?? {});
  let stepEnv = req.env;
  if (wanted.length > 0) {
    if (!all || wanted.some(([, credentialId]) => !Object.hasOwn(all, credentialId))) return Promise.resolve(failure("the run container has no credential this step needs"));
    stepEnv = { ...req.env };
    for (const [varName, credentialId] of wanted) stepEnv[varName] = all[credentialId];
  }
  // a Codex step (#1511): a clean Codex folder in the container, made before the session and cleared after it, one session at a time
  let release = () => {};
  let afterEnd;
  if (req.codexHome) {
    const codexDir = o.codexHomeDir ?? CODEX_HOME_DIR;
    try {
      release = await acquireCodexLock(o.codexLockDir ?? `${codexDir}.lock`, { signal: o.signal, cancelled: () => existsSync(cancelFile), waitMs: o.codexLockWaitMs, pollMs: o.codexLockPollMs });
    } catch (e) {
      return failure(e instanceof LockError ? e.message : "the Codex folder of the run container could not be used");
    }
    if (!prepareCodexHome(codexDir, req.codexHome.push)) {
      release();
      return failure("the clean Codex folder could not be made in the run container");
    }
    stepEnv = { ...stepEnv, CODEX_HOME: codexDir };
    afterEnd = () => clearCodexLogin(codexDir);
  }
  // the connector relay (#2126): up before the agent starts, down when it ends. A port that cannot be taken fails the step.
  let relay;
  if (req.connectorRelay) {
    try {
      relay = await startConnectorRelay({ requestsDir, resultsDir, spec: req.connectorRelay, pollMs: o.connectorRelayPollMs, waitMs: o.connectorRelayWaitMs });
    } catch {
      release();
      afterEnd?.();
      return failure("the connector relay could not start in the run container");
    }
  }
  const closeRelay = async () => {
    const r = relay;
    relay = undefined;
    await r?.close();
  };
  const hidden = Object.values(all ?? {});
  const outMask = makeMasker(hidden);
  const errMask = makeMasker(hidden);
  // `openOutput` is for tests: a stand-in for a disk that is full
  const open = o.openOutput ?? ((file) => createWriteStream(file, { flags: "wx", mode: 0o600 }));
  const out = open(join(dir, "stdout"));
  const err = open(join(dir, "stderr"));
  const bytes = { stdout: 0, stderr: 0 };
  let outputError = false;
  let flushOutput = () => {};
  let child;
  let ended = false;
  let killTimer;
  const signalGroup = (sig) => {
    if (!child?.pid) return;
    try {
      process.kill(-child.pid, sig);
    } catch {
      // already gone
    }
  };
  const outputFailed = () => {
    if (outputError) return;
    outputError = true;
    signalGroup("SIGKILL");
    child?.stdout?.resume();
    child?.stderr?.resume();
  };
  out.on("error", outputFailed);
  err.on("error", outputFailed);
  const cancel = () => {
    if (ended || killTimer) return;
    signalGroup("SIGTERM");
    killTimer = setTimeout(() => signalGroup("SIGKILL"), graceMs);
  };

  const finished = new Promise((resolve) => {
    let watcher;
    const onAbort = () => cancel();
    const conclude = async (code, signal, error) => {
      ended = true;
      clearTimeout(killTimer);
      clearInterval(watcher);
      o.signal?.removeEventListener("abort", onAbort);
      signalGroup("SIGKILL"); // what the step left running does not outlive it
      await closeRelay();
      flushOutput(); // the characters kept back for the masker
      await endStream(out);
      await endStream(err);
      // nothing of a Codex sign-in stays after the session; a folder that cannot be cleared fails the step (a text with no secret)
      if (afterEnd && !afterEnd()) error = error ?? "the Codex sign-in could not be removed in the run container";
      try {
        writeDepsReport(resultsDir, id, hostPath);
      } catch {
        error = error ?? "the dependency report could not be written";
      }
      let wrote = true;
      try {
        // stdoutMasked: a run credential was hidden in the stdout file (the server then refuses it as a git fact, #1469)
        writeResult({ code, signal, stdoutBytes: bytes.stdout, stderrBytes: bytes.stderr, ...(outMask.masked() ? { stdoutMasked: true } : {}), ...(outputError ? { error: "output write failed" } : error ? { error } : {}) });
      } catch {
        wrote = false; // no result: the relay fails the step
      }
      resolve(outputError || error || !wrote ? RELAY_FAILED : codeOf(code, signal));
    };
    let exited;
    try {
      child = spawn(hostPath(req.cmd), req.args, { cwd: hostPath(req.cwd), env: o.hostEnv ? o.hostEnv(stepEnv) : stepEnv, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    } catch (e) {
      void conclude(null, null, `failed to start: ${e?.code ?? "error"}`);
      return;
    }
    watcher = setInterval(() => {
      if (existsSync(cancelFile)) cancel();
    }, pollMs);
    if (o.signal?.aborted) cancel();
    else o.signal?.addEventListener("abort", onAbort, { once: true });
    // what is written (and counted) is the masked text: the result files never hold a credential value
    const sink = (stream, file, name, mask) => {
      const write = (buf) => {
        if (buf.length === 0) return true;
        bytes[name] += buf.length;
        return file.write(buf);
      };
      stream.on("data", (chunk) => {
        if (outputError) return;
        if (!write(mask.push(chunk))) {
          stream.pause();
          file.once("drain", () => stream.resume());
        }
      });
      stream.on("error", outputFailed);
      return () => {
        if (!outputError) write(mask.end());
      };
    };
    const flushStdout = sink(child.stdout, out, "stdout", outMask);
    const flushStderr = sink(child.stderr, err, "stderr", errMask);
    flushOutput = () => {
      flushStdout();
      flushStderr();
    };
    child.stdin.on("error", () => {});
    child.stdin.end(req.stdin);
    child.on("error", (e) => void conclude(null, null, `failed to start: ${e?.code ?? "error"}`));
    child.on("spawn", () => {
      try {
        writeAtomic(join(dir, "started"), JSON.stringify({ pid: child.pid }));
      } catch {
        outputFailed();
      }
      if (existsSync(cancelFile)) cancel();
    });
    child.on("exit", (code, signal) => {
      exited = { code, signal };
      signalGroup("SIGKILL");
      // the streams end when nothing holds them; a process that left the group may keep them: stop waiting after 3 s
      const t = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
      }, 3000);
      child.once("close", () => clearTimeout(t));
    });
    child.on("close", (code, signal) => {
      if (ended) return;
      void conclude(exited?.code ?? code, exited?.signal ?? signal, undefined);
    });
  });
  try {
    return await finished;
  } finally {
    await closeRelay();
    release();
  }
}

/**
 * `cancel` mode: ends the process group of the step `id` (SIGTERM, then SIGKILL after `graceMs`). The group is the one in
 * `<id>/started`. A step that has not started has no such file: nothing to do (the request file `<id>.cancel` stops it at its start).
 */
export async function cancelStep(resultsDir, id, graceMs = 5000) {
  if (!ID_RE.test(id)) return 2;
  let pid;
  try {
    pid = JSON.parse(readPlain(resultsDir, [id, "started"], 0, 256)?.data.toString("utf8") ?? "null")?.pid;
  } catch {
    return 0;
  }
  if (!Number.isSafeInteger(pid) || pid <= 1) return 0;
  const signal = (sig) => {
    try {
      process.kill(-pid, sig);
    } catch {
      // already gone
    }
  };
  const alive = () => {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (e) {
      return e?.code === "EPERM";
    }
  };
  signal("SIGTERM");
  const until = Date.now() + graceMs;
  while (alive() && Date.now() < until) await sleep(50);
  if (alive()) signal("SIGKILL");
  return 0;
}

// ── the relay ──

class Unsafe extends Error {}

/**
 * Reads up to `max` bytes at `offset` of a plain file below `root`. Every folder and the file are looked at with lstat before
 * and after the open (no link, a folder or a plain file as it should be); the open does not follow links and does not block.
 * Returns undefined when the file is not there; throws Unsafe for anything that is not a plain file.
 */
function readPlain(root, parts, offset, max, beforeOpen) {
  let rootStat;
  try {
    rootStat = lstatSync(root);
  } catch {
    throw new Unsafe("the result folder is not there");
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Unsafe("the result folder is not a plain folder");
  let p = root;
  for (let i = 0; i < parts.length; i++) {
    p = join(p, parts[i]);
    let st;
    try {
      st = lstatSync(p);
    } catch (e) {
      if (e?.code === "ENOENT") return undefined;
      throw new Unsafe("a result file cannot be looked at");
    }
    if (st.isSymbolicLink()) throw new Unsafe("a result path is a link");
    if (i < parts.length - 1 ? !st.isDirectory() : !st.isFile()) throw new Unsafe("a result path is not a plain file");
  }
  // a test hook: the window between the checks above and the open is where a container could swap a folder
  beforeOpen?.(p);
  let fd;
  try {
    fd = openSync(p, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    if (e?.code === "ENOENT") return undefined;
    throw new Unsafe("a result file cannot be opened");
  }
  try {
    // Node has no openat: a parent folder swapped for a link is seen here, as the path that the open really followed
    if (!leadsTo(p, root, parts)) throw new Unsafe("a result path leads outside its result folder");
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Unsafe("a result path is not a plain file");
    const again = lstatSync(p);
    if (again.isSymbolicLink() || again.dev !== st.dev || again.ino !== st.ino) throw new Unsafe("a result file was replaced");
    const buf = Buffer.alloc(Math.max(0, Math.min(max, st.size - offset)));
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, offset + got);
      if (n <= 0) break;
      got += n;
    }
    return { data: buf.subarray(0, got), size: st.size };
  } finally {
    closeSync(fd);
  }
}

/** Whether the real location of `p` is `parts` below the real result folder (a link on the way is followed by realpath too). */
function leadsTo(p, root, parts) {
  let real;
  try {
    real = realpathSync(p);
  } catch {
    throw new Unsafe("a result file cannot be looked at");
  }
  return real === join(realpathSync(root), ...parts);
}

function checkExit(text) {
  let r;
  try {
    r = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof r !== "object" || r === null || Array.isArray(r) || r.v !== PROTOCOL) return undefined;
  const count = (n) => Number.isSafeInteger(n) && n >= 0;
  if (!count(r.stdoutBytes) || !count(r.stderrBytes)) return undefined;
  if (!(r.code === null || Number.isInteger(r.code)) || !(r.signal === null || (typeof r.signal === "string" && /^SIG[A-Z0-9]{1,12}$/.test(r.signal)))) return undefined;
  if (r.error !== undefined && !(typeof r.error === "string" && r.error.length <= 200)) return undefined;
  if (r.error === undefined && (r.code === null) === (r.signal === null)) return undefined;
  return { code: r.code, signal: r.signal, stdoutBytes: r.stdoutBytes, stderrBytes: r.stderrBytes, error: r.error };
}

/** The marker `<id>.end` that the server writes when the step is over: `{}` or `{ "why": "<key of END_REASONS>" }`. A key that is not known is ignored. */
function readEnd(requestsDir, id) {
  const got = readPlain(requestsDir, [`${id}.end`], 0, MAX_END_BYTES + 1);
  if (!got) return undefined;
  if (got.size > MAX_END_BYTES) throw new Unsafe("the end marker of the step is too long");
  let r;
  try {
    r = JSON.parse(got.data.toString("utf8"));
  } catch {
    throw new Unsafe("the end marker of the step is not valid");
  }
  if (typeof r !== "object" || r === null || Array.isArray(r)) throw new Unsafe("the end marker of the step is not valid");
  return { why: typeof r.why === "string" && Object.hasOwn(END_REASONS, r.why) ? r.why : undefined };
}

const writeTo = (stream, buf) =>
  new Promise((resolve, reject) => {
    if (stream.destroyed) return reject(new Error("the output is closed"));
    stream.write(buf, (e) => (e ? reject(e) : resolve()));
  });

/**
 * The relay of one step: copies its output to `stdout` and `stderr` as it arrives, until the server writes `<id>.end`.
 * It never decides the exit code of the step (that comes from Docker, through the server): it returns 0 when the copy is
 * complete and safe, and 125 (RELAY_FAILED) for a step that never ran, an untrusted result, an output that is not complete,
 * a failed relay, and an end marker with a reason that fails the step (the container stopped).
 * `signal` aborts: the relay asks the step to stop and keeps relaying until the end marker comes (at most `cancelWaitMs`).
 */
export async function relayStep(o) {
  const { requestsDir, resultsDir, id, stdout, stderr } = o;
  const takeMs = o.takeMs ?? 60_000;
  const staleMs = o.staleMs ?? 30_000;
  const pollMs = o.pollMs ?? 50;
  const cancelWaitMs = o.cancelWaitMs ?? 8000;
  const say = (text) => void stderr.write(`step relay: ${text}\n`, () => {});
  const failed = (text) => {
    say(text);
    return RELAY_FAILED;
  };
  if (!ID_RE.test(id)) return failed("not a valid step id");
  const swallow = () => {};
  stdout.on("error", swallow);
  stderr.on("error", swallow);
  const reqFile = join(requestsDir, `${id}.json`);
  const cancelFile = join(requestsDir, `${id}.cancel`);
  const stepDir = join(resultsDir, id);
  // a step that went on through a restart of the server (#1467): the bytes already copied are not copied again
  const offsets = { stdout: o.from?.stdout ?? 0, stderr: o.from?.stderr ?? 0 };
  const began = Date.now();
  let cancelAt;
  let forced = false;
  let started = false;
  let dirIno;
  let beatText;
  let beatAt = began;
  const cancel = () => {
    if (cancelAt !== undefined) return;
    cancelAt = Date.now();
    try {
      writeFileSync(cancelFile, "", { mode: 0o600 });
    } catch {
      // the wait below ends the step as failed
    }
  };
  const onAbort = () => cancel();
  if (o.signal?.aborted) cancel();
  else o.signal?.addEventListener("abort", onAbort, { once: true });

  const pump = async (name, all) => {
    const target = name === "stdout" ? stdout : stderr;
    for (let round = 0; all || round < 16; round++) {
      const got = readPlain(resultsDir, [id, name], offsets[name], CHUNK, o.beforeOpen);
      if (!got || got.data.length === 0) return;
      await writeTo(target, got.data);
      offsets[name] += got.data.length;
    }
  };
  const dirCheck = () => {
    let st;
    try {
      st = lstatSync(stepDir);
    } catch (e) {
      if (e?.code === "ENOENT") return false;
      throw new Unsafe("the result folder of the step cannot be looked at");
    }
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Unsafe("the result folder of the step is not a plain folder");
    if (dirIno === undefined) dirIno = `${st.dev}:${st.ino}`;
    else if (dirIno !== `${st.dev}:${st.ino}`) throw new Unsafe("the result folder of the step was replaced");
    return true;
  };

  try {
    for (;;) {
      let exit;
      let end;
      try {
        // the marker is read first: when it is there, the step is over and everything it wrote is on disk, so the last pump takes it all
        end = readEnd(requestsDir, id);
        if (dirCheck()) {
          const got = readPlain(resultsDir, [id, "exit.json"], 0, MAX_EXIT_BYTES + 1, o.beforeOpen);
          if (got) {
            if (got.size > MAX_EXIT_BYTES) throw new Unsafe("the result of the step is too long");
            exit = checkExit(got.data.toString("utf8"));
            if (!exit) throw new Unsafe("the result of the step is not valid");
          }
          if (!started && readPlain(resultsDir, [id, "started"], 0, 1)) {
            started = true;
            rmSync(reqFile, { force: true }); // the request holds the step's environment: it goes as soon as the step runs
          }
          await pump("stdout", Boolean(end));
          await pump("stderr", Boolean(end));
        }
      } catch (e) {
        if (e instanceof Unsafe) {
          cancel();
          say(e.message);
        } else {
          say(`the output could not be copied (${e?.code ?? "error"})`);
          cancel();
        }
        return RELAY_FAILED;
      }
      if (end) {
        if (dirIno === undefined) return failed(end.why ? END_REASONS[end.why].text : "the step did not run");
        // what the step wrote about itself is only checked, never believed: a failure it names, and the bytes it counted
        if (exit?.error) return failed(exit.error);
        if (exit && (offsets.stdout !== exit.stdoutBytes || offsets.stderr !== exit.stderrBytes)) return failed("the output of the step is not complete");
        if (forced) return RELAY_FAILED;
        if (end.why) {
          const reason = END_REASONS[end.why];
          say(reason.text);
          return reason.fails ? RELAY_FAILED : 0;
        }
        return 0;
      }
      const now = Date.now();
      if (cancelAt !== undefined && now - cancelAt > cancelWaitMs) {
        return failed("the step did not end after it was asked to stop");
      }
      if (cancelAt === undefined) {
        let text;
        try {
          text = readPlain(resultsDir, ["heartbeat"], 0, 64)?.data.toString("utf8");
        } catch {
          text = undefined;
        }
        if (text !== undefined && text !== beatText) {
          beatText = text;
          beatAt = now;
        }
        if (!started && !dirIno && now - began > takeMs) {
          forced = true;
          say("the container did not take the step in time");
          rmSync(reqFile, { force: true });
          cancel();
        } else if (now - beatAt > staleMs) {
          forced = true;
          say("the step runner of the container does not answer");
          rmSync(reqFile, { force: true });
          cancel();
        }
      }
      await sleep(pollMs);
    }
  } finally {
    o.signal?.removeEventListener("abort", onAbort);
    rmSync(reqFile, { force: true });
    stdout.off("error", swallow);
    stderr.off("error", swallow);
  }
}

// ── command line ──

/** A byte count of the command line: digits only, a safe integer. undefined for anything else. */
export function parseOffset(text) {
  if (typeof text !== "string" || !/^[0-9]{1,16}$/.test(text)) return undefined;
  const n = Number.parseInt(text, 10);
  return Number.isSafeInteger(n) ? n : undefined;
}

/** The tools a run may need (#1465): a copy of RUN_TOOLS in src/containers/requests.ts (a test compares them). */
export const RUN_TOOLS = Object.freeze(["claude", "codex", "git", "gh"]);
/** Where a step looks for a program: the step's PATH (CONTAINER_PATH in src/containers/run-steps.ts; a test compares them). */
export const TOOL_DIRS = Object.freeze(["/usr/local/bin", "/usr/bin", "/bin"]);
const CHECK_USAGE = "usage: step-runner.mjs check <tool,...> [absolute folder...]  (tools: claude, codex, git, gh)\n";

/** A program this user can run: a file (after following links) with the execute permission. */
function isProgram(path) {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks that the run image has the tools in `list` (comma-separated names from RUN_TOOLS, nothing else) in the step's PATH
 * folders (#1465). Never throws. code 0: all there; 1: stdout names each missing tool on its own line; 2: a usage error.
 */
export function checkTools(list, dirs = TOOL_DIRS) {
  const usage = { code: 2, stdout: "", stderr: CHECK_USAGE };
  if (typeof list !== "string" || !Array.isArray(dirs) || dirs.length > 8 || dirs.some((d) => typeof d !== "string" || !isAbsolute(d))) return usage;
  const names = list.split(",");
  if (names.length > RUN_TOOLS.length || new Set(names).size !== names.length || names.some((n) => !RUN_TOOLS.includes(n))) return usage;
  const missing = names.filter((n) => !dirs.some((d) => isProgram(join(d, n))));
  return { code: missing.length > 0 ? 1 : 0, stdout: missing.map((n) => `${n}\n`).join(""), stderr: "" };
}

async function main(argv) {
  const [mode, a, b, c, d, e] = argv;
  if (mode === "check") {
    const r = checkTools(a, argv.length > 2 ? argv.slice(2) : undefined); // no folders given: the step's PATH
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    return r.code;
  }
  if (mode === "credentials") {
    // the service pipes the run's credentials in on stdin (never an argument); nothing is printed but a fixed text on failure
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > MAX_CREDENTIALS_BYTES) {
        process.stderr.write("step runner: the credentials are too long\n");
        return 2;
      }
      chunks.push(chunk);
    }
    try {
      writeCredentials(Buffer.concat(chunks).toString("utf8"), a ?? SECRETS_DIR);
      return 0;
    } catch (e) {
      process.stderr.write(`step runner: ${e instanceof Error ? e.message : "the credentials were not written"}\n`);
      return 2;
    }
  }
  if (mode === "serve") {
    const seconds = Number.parseInt(a ?? "", 10);
    if (!Number.isSafeInteger(seconds) || seconds < 1) {
      process.stderr.write("usage: step-runner.mjs serve <seconds> [requestsDir resultsDir [secretsDir]]\n");
      return 2;
    }
    const runner = startStepRunner({ requestsDir: b ?? "/scf/requests", resultsDir: c ?? "/scf/results", secretsDir: d ?? SECRETS_DIR });
    // a Docker of the run's own (#1240), only when the service started this container with it
    const docker = process.env.FACTORY_OWN_DOCKER === "1" ? startRunDocker() : undefined;
    await new Promise((resolve) => {
      const done = () => resolve();
      const timer = setTimeout(done, seconds * 1000);
      process.once("SIGTERM", () => (clearTimeout(timer), done()));
      process.once("SIGINT", () => (clearTimeout(timer), done()));
    });
    await runner.stop();
    await docker?.stop();
    return 0;
  }
  if (mode === "step" && a) {
    const controller = new AbortController();
    process.once("SIGTERM", () => controller.abort());
    process.once("SIGINT", () => controller.abort());
    return runStep({ requestsDir: b ?? "/scf/requests", resultsDir: c ?? "/scf/results", id: a, secretsDir: d ?? SECRETS_DIR, signal: controller.signal });
  }
  if (mode === "cancel" && a) return cancelStep(b ?? "/scf/results", a);
  if (mode === "relay" && a && b && c) {
    const controller = new AbortController();
    process.once("SIGTERM", () => controller.abort());
    process.once("SIGINT", () => controller.abort());
    // optional: the bytes of stdout and stderr that were copied before (#1467); anything but a safe non-negative integer is refused
    const from = d === undefined && e === undefined ? undefined : { stdout: parseOffset(d), stderr: parseOffset(e) };
    if (from && (from.stdout === undefined || from.stderr === undefined)) {
      process.stderr.write("usage: step-runner.mjs relay <requestsDir> <resultsDir> <id> [stdoutBytes stderrBytes]\n");
      return 2;
    }
    return relayStep({ requestsDir: a, resultsDir: b, id: c, stdout: process.stdout, stderr: process.stderr, signal: controller.signal, ...(from ? { from } : {}) });
  }
  process.stderr.write("usage: step-runner.mjs serve <seconds> | step <id> | cancel <id> | credentials [dir] | check <tool,...> | relay <requestsDir> <resultsDir> <id> [stdoutBytes stderrBytes]\n");
  return 2;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      process.stderr.write(`step runner: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exitCode = RELAY_FAILED;
    },
  );
}
