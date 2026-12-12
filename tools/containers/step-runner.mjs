#!/usr/bin/env node
// The step runner and the relay of a run container (#1451). Plain JavaScript, Node built-ins only: the runner starts inside the
// container from the read-only tools mount, the relay runs on the server.
//
//   step-runner.mjs serve <seconds> [requestsDir resultsDir]   the runner (in the container)
//   step-runner.mjs relay <requestsDir> <resultsDir> <id>      the relay (on the server; one per step)
//
// The server writes a request file `<id>.json` (and, to cancel, `<id>.cancel`) into the request folder, which the container can
// only read. The runner writes `ready`, `heartbeat` and, for each step, `<id>/started`, `<id>/stdout`, `<id>/stderr` and
// `<id>/exit.json` into the result folder. The relay copies the output to its own stdout and stderr and exits with the step's
// exit code. Everything the container wrote is untrusted: the relay reads plain files only, and any doubt fails the step (125).
import { spawn } from "node:child_process";
import { closeSync, constants, createWriteStream, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const PROTOCOL = 1;
/** The exit code the relay gives when the step could not be run or its result cannot be trusted. */
export const RELAY_FAILED = 125;
const ID_RE = /^[0-9a-f]{32}$/;
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const MAX_EXIT_BYTES = 4096;
const MAX_ARGS = 20_000;
const CHUNK = 64 * 1024;
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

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
  return { ok: true, request: { cmd: r.cmd, args: r.args, cwd: r.cwd, env: r.env, stdin: r.stdin } };
}

const endStream = (s) =>
  new Promise((resolve) => {
    if (s.destroyed || s.errored) return resolve();
    s.once("error", () => resolve());
    s.end(() => resolve());
  });

/**
 * The runner: polls the request folder, runs each valid request as a process group of its own and writes its result.
 * `hostPath` maps a path of a request to a path on this machine (identity in a container; tests map /work to a folder);
 * `hostEnv` may change the environment of a step (tests only: the program of a test must find `node`).
 * Returns `stop()`, which kills the steps that still run.
 */
export function startStepRunner(o) {
  const { requestsDir, resultsDir } = o;
  const pollMs = o.pollMs ?? 100;
  const graceMs = o.killGraceMs ?? 5000;
  const hostPath = o.hostPath ?? ((p) => p);
  const seen = new Set();
  const running = new Map();
  let stopped = false;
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

  const writeResult = (id, body) => writeAtomic(join(resultsDir, id, "exit.json"), JSON.stringify({ v: PROTOCOL, ...body }));

  function execute(id, req) {
    const dir = join(resultsDir, id);
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch {
      return; // a folder of this id exists: it is not ours to trust or to write
    }
    const fail = (error) => {
      try {
        writeResult(id, { code: null, signal: null, stdoutBytes: 0, stderrBytes: 0, error });
      } catch {
        // nothing more can be done: the relay fails the step when no result comes
      }
    };
    if (existsSync(join(requestsDir, `${id}.cancel`))) return fail("cancelled before it started");
    // `openOutput` is for tests: a stand-in for a disk that is full
    const open = o.openOutput ?? ((file) => createWriteStream(file, { flags: "wx", mode: 0o600 }));
    const out = open(join(dir, "stdout"));
    const err = open(join(dir, "stderr"));
    const bytes = { stdout: 0, stderr: 0 };
    let outputError = false;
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
    const entry = {
      cancel() {
        if (ended || killTimer) return;
        signalGroup("SIGTERM");
        killTimer = setTimeout(() => signalGroup("SIGKILL"), graceMs);
      },
      kill() {
        signalGroup("SIGKILL");
      },
      done: Promise.resolve(),
    };
    running.set(id, entry);
    entry.done = new Promise((resolve) => {
      const conclude = async (code, signal, error) => {
        ended = true;
        clearTimeout(killTimer);
        signalGroup("SIGKILL"); // what the step left running does not outlive it
        await endStream(out);
        await endStream(err);
        try {
          writeResult(id, { code, signal, stdoutBytes: bytes.stdout, stderrBytes: bytes.stderr, ...(outputError ? { error: "output write failed" } : error ? { error } : {}) });
        } catch {
          // no result: the relay fails the step
        }
        running.delete(id);
        resolve();
      };
      let exited;
      try {
        child = spawn(hostPath(req.cmd), req.args, { cwd: hostPath(req.cwd), env: o.hostEnv ? o.hostEnv(req.env) : req.env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
      } catch (e) {
        void conclude(null, null, `failed to start: ${e?.code ?? "error"}`);
        return;
      }
      const sink = (stream, file, name) => {
        stream.on("data", (buf) => {
          if (outputError) return;
          bytes[name] += buf.length;
          if (!file.write(buf)) {
            stream.pause();
            file.once("drain", () => stream.resume());
          }
        });
        stream.on("error", outputFailed);
      };
      sink(child.stdout, out, "stdout");
      sink(child.stderr, err, "stderr");
      child.stdin.on("error", () => {});
      child.stdin.end(req.stdin);
      child.on("error", (e) => void conclude(null, null, `failed to start: ${e?.code ?? "error"}`));
      child.on("spawn", () => {
        try {
          writeAtomic(join(dir, "started"), JSON.stringify({ pid: child.pid }));
        } catch {
          outputFailed();
        }
        if (existsSync(join(requestsDir, `${id}.cancel`))) entry.cancel();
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
  }

  function begin(id) {
    const file = join(requestsDir, `${id}.json`);
    let raw;
    try {
      const st = lstatSync(file);
      if (!st.isFile() || st.size > MAX_REQUEST_BYTES * 2) throw new Error("not a plain file");
      raw = readFileSync(file, "utf8");
    } catch (e) {
      if (e?.code === "ENOENT") return; // the relay gave up and removed it
      raw = "";
    }
    const checked = validateRequest(raw, id);
    if (!checked.ok) {
      try {
        mkdirSync(join(resultsDir, id), { mode: 0o700 });
        writeResult(id, { code: null, signal: null, stdoutBytes: 0, stderrBytes: 0, error: `invalid request: ${checked.error}` });
      } catch {
        // a folder of this id exists already
      }
      return;
    }
    execute(id, checked.request);
  }

  const scan = () => {
    if (stopped) return;
    let names;
    try {
      names = readdirSync(requestsDir);
    } catch {
      return;
    }
    for (const n of names) {
      if (n.endsWith(".cancel")) {
        running.get(n.slice(0, -7))?.cancel();
      } else if (n.endsWith(".json")) {
        const id = n.slice(0, -5);
        if (!ID_RE.test(id) || seen.has(id)) continue;
        seen.add(id);
        begin(id);
      }
    }
  };
  const poller = setInterval(scan, pollMs);
  scan();

  return {
    async stop() {
      stopped = true;
      clearInterval(poller);
      clearInterval(beater);
      const all = [...running.values()];
      for (const e of all) e.kill();
      await Promise.all(all.map((e) => e.done));
    },
  };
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

const writeTo = (stream, buf) =>
  new Promise((resolve, reject) => {
    if (stream.destroyed) return reject(new Error("the output is closed"));
    stream.write(buf, (e) => (e ? reject(e) : resolve()));
  });

/**
 * The relay of one step: copies its output to `stdout` and `stderr` as it arrives and returns the exit code of the step.
 * 125 (RELAY_FAILED) for a step that never ran, an untrusted or missing result, an output that is not complete and a failed relay.
 * `signal` aborts: the relay asks the runner to stop the step and keeps relaying until the runner reports its exit (at most `cancelWaitMs`).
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
  const offsets = { stdout: 0, stderr: 0 };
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
      try {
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
          await pump("stdout", Boolean(exit));
          await pump("stderr", Boolean(exit));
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
      if (exit) {
        if (exit.error) return failed(exit.error);
        if (offsets.stdout !== exit.stdoutBytes || offsets.stderr !== exit.stderrBytes) return failed("the output of the step is not complete");
        if (forced) return RELAY_FAILED;
        if (exit.code !== null) return exit.code;
        return 128 + (osConstants.signals[exit.signal] ?? 1);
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

async function main(argv) {
  const [mode, a, b, c] = argv;
  if (mode === "serve") {
    const seconds = Number.parseInt(a ?? "", 10);
    if (!Number.isSafeInteger(seconds) || seconds < 1) {
      process.stderr.write("usage: step-runner.mjs serve <seconds> [requestsDir resultsDir]\n");
      return 2;
    }
    const runner = startStepRunner({ requestsDir: b ?? "/scf/requests", resultsDir: c ?? "/scf/results" });
    await new Promise((resolve) => {
      const done = () => resolve();
      const timer = setTimeout(done, seconds * 1000);
      process.once("SIGTERM", () => (clearTimeout(timer), done()));
      process.once("SIGINT", () => (clearTimeout(timer), done()));
    });
    await runner.stop();
    return 0;
  }
  if (mode === "relay" && a && b && c) {
    const controller = new AbortController();
    process.once("SIGTERM", () => controller.abort());
    process.once("SIGINT", () => controller.abort());
    return relayStep({ requestsDir: a, resultsDir: b, id: c, stdout: process.stdout, stderr: process.stderr, signal: controller.signal });
  }
  process.stderr.write("usage: step-runner.mjs serve <seconds> | relay <requestsDir> <resultsDir> <id>\n");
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
