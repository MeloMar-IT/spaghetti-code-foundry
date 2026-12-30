// The main-thread side of the secret-file worker (#2040): on systems without the macOS Keychain, one whole operation on
// `secrets.json` (the wait for `auth.lock`, the read, the decryption, the write) runs in a worker thread, so a slow disk
// or a big file does not hold up the server. One worker per operation, one at a time (an in-process queue).
//
// Lock ownership: a worker shares the pid of this process, so a pid file cannot tell them apart. This is safe because
// (1) the main thread takes `auth.lock` and the move lock only inside synchronous code, so when a worker's `exit` runs,
// the main thread holds nothing; and (2) the queue starts the next worker only after the last one has exited and its
// locks are cleaned. A lock with our pid that is seen at that point was left by that worker.
//
// The value of an `add` travels only in `postMessage`: never in `workerData`, an error or a log line.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { StoreError, authLockPath, dataHome, type StoreErrorKind } from "../auth/store.js";
import { homePaths } from "../home.js";
import { releaseLockIfOurs } from "../home-migrate.js";
import { KeyError, KeyRemoveUnconfirmed, KeyWriteUnconfirmed, type KeyErrorCode } from "./key-error.js";
import type { FileOp, FileOpResult } from "./keychain.js";

export type SecretFileWorkerMode = "worker" | "in-process";

const ENTRY = new URL("./secret-file-worker.js", import.meta.url);
// Under vitest this file is `src/**/*.ts` and has no `.js` sibling: the in-process path stays. Chosen once.
const MODE: SecretFileWorkerMode = existsSync(fileURLToPath(ENTRY)) ? "worker" : "in-process";

export const secretFileWorkerMode = (): SecretFileWorkerMode => MODE;

/** The limit of one operation: the wait in the queue, the worker start, the wait for the lock and the work. */
export const WORKER_LIMIT_MS = 30_000;

const TIMED_OUT = "the secret file did not answer in time";
const BUSY = "the secret file is busy; try again";
const COULD_NOT = "the secret file could not be used";

const TEXT_MAX = 2000;
const KEY_CODES: readonly KeyErrorCode[] = ["missing", "failed", "unsupported", "wrong-key", "no-key"];
const STORE_KINDS: readonly StoreErrorKind[] = ["unreadable", "not-json", "wrong-format", "locked", "cannot-write", "too-large"];

export type WireError =
  | { type: "key"; code: KeyErrorCode; message: string }
  | { type: "store"; kind: StoreErrorKind; file: string; detail: string }
  | { type: "other" };

/** What goes over the wire for an error. KeyError and StoreError texts are fixed by their contracts; anything else loses its message. */
export function encodeError(e: unknown): WireError {
  if (e instanceof KeyError) return { type: "key", code: e.code, message: e.message };
  if (e instanceof StoreError) {
    const prefix = `${e.file} `;
    return { type: "store", kind: e.kind, file: e.file, detail: e.message.startsWith(prefix) ? e.message.slice(prefix.length) : e.message };
  }
  return { type: "other" };
}

const isText = (v: unknown): v is string => typeof v === "string" && v.length <= TEXT_MAX;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** The error for a wire error. Anything that is not a known shape becomes a fixed-text `KeyError("failed")`. */
export function decodeError(w: unknown): Error {
  if (isObject(w)) {
    const { type, code, kind, message, file, detail } = w;
    const knownCode = KEY_CODES.find((c) => c === code);
    const knownKind = STORE_KINDS.find((k) => k === kind);
    if (type === "key" && isText(message) && knownCode) return new KeyError(knownCode, message);
    if (type === "store" && isText(file) && isText(detail) && knownKind) return new StoreError(knownKind, file, detail);
  }
  return new KeyError("failed", COULD_NOT);
}

/** The operation in a message, or undefined when it is not one. */
export function parseFileOp(m: unknown): FileOp | undefined {
  if (!isObject(m)) return undefined;
  const { op, service, account, value } = m;
  if (typeof service !== "string" || typeof account !== "string") return undefined;
  if (op === "add") return typeof value === "string" ? { op, service, account, value } : undefined;
  if ((op === "has" || op === "find" || op === "remove") && value === undefined) return { op, service, account };
  return undefined;
}

/** Whether `value` is a result that operation can have. */
function resultFits(op: FileOp["op"], value: unknown): boolean {
  if (op === "has" || op === "remove") return typeof value === "boolean";
  if (op === "find") return value === undefined || typeof value === "string";
  return value === undefined;
}

const inTestRun = (): boolean => !!process.env.VITEST || process.env.NODE_ENV === "test";

let limitForTests: number | undefined;
let starts = 0;

/** Tests only: the limit of an operation that has no `timeoutMs` of its own. */
export function setSecretFileWorkerLimitForTests(ms: number | undefined): void {
  if (ms !== undefined && !inTestRun()) throw new Error("the secret file worker test hooks are for tests only");
  limitForTests = ms;
}

/** Tests only: how many workers were started. */
export function secretFileWorkerStartsForTests(): number {
  if (!inTestRun()) throw new Error("the secret file worker test hooks are for tests only");
  return starts;
}

interface Job {
  op: FileOp;
  home: string;
  locks: string[];
  settled: boolean;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer?: NodeJS.Timeout;
  worker?: Worker;
}

const queue: Job[] = [];
let running: Job | undefined;
let idleWaiters: (() => void)[] = [];

/** Resolves when no operation is queued or running and the last worker has exited and been cleaned up. */
export function whenSecretFileWorkerIdle(): Promise<void> {
  if (!running && queue.length === 0) return Promise.resolve();
  return new Promise((done) => idleWaiters.push(done));
}

/** A write or removal that did not finish may have changed the vault; a read did not. */
function unconfirmed(op: FileOp, text: string): KeyError {
  if (op.op === "add") return new KeyWriteUnconfirmed(text);
  if (op.op === "remove") return new KeyRemoveUnconfirmed(text);
  return new KeyError("failed", text);
}

function settle(job: Job, outcome: { value: unknown } | { error: unknown }): void {
  if (job.settled) return;
  job.settled = true;
  clearTimeout(job.timer);
  if ("error" in outcome) job.reject(outcome.error);
  else job.resolve(outcome.value);
}

function interpret(job: Job, m: unknown): { value: unknown } | { error: unknown } {
  if (isObject(m) && m.ok === true && resultFits(job.op.op, m.value)) return { value: m.value };
  if (isObject(m) && m.ok === false) return { error: decodeError(m.error) };
  return { error: unconfirmed(job.op, COULD_NOT) };
}

/** After a worker has exited: a lock with our pid is its leftover (see the top of this file). */
function cleanLocks(job: Job): void {
  for (const lock of [...job.locks, homePaths().lock]) {
    try {
      releaseLockIfOurs(lock);
    } catch {
      // a lock that cannot be removed is left for the next caller to break or report
    }
  }
}

function onLimit(job: Job): void {
  if (job.settled) return;
  if (running === job) {
    settle(job, { error: unconfirmed(job.op, TIMED_OUT) });
    const w = job.worker;
    w?.terminate().catch(() => undefined);
    w?.unref(); // terminate() references the worker again: it must not keep the process alive
    return;
  }
  const i = queue.indexOf(job);
  if (i >= 0) queue.splice(i, 1);
  settle(job, { error: new KeyError("failed", BUSY) }); // nothing ran
}

function start(job: Job): void {
  let worker: Worker;
  try {
    worker = new Worker(ENTRY, { workerData: { home: job.home } });
  } catch {
    running = undefined;
    settle(job, { error: new KeyError("failed", COULD_NOT) }); // the worker never started: nothing ran
    pump();
    return;
  }
  starts++;
  job.worker = worker;
  worker.on("message", (m: unknown) => settle(job, interpret(job, m)));
  worker.on("error", () => settle(job, { error: unconfirmed(job.op, COULD_NOT) }));
  worker.once("exit", () => {
    cleanLocks(job);
    settle(job, { error: unconfirmed(job.op, COULD_NOT) }); // no answer before the exit
    running = undefined;
    pump();
  });
  try {
    worker.postMessage(job.op);
  } catch {
    settle(job, { error: unconfirmed(job.op, COULD_NOT) });
    worker.terminate().catch(() => undefined);
  }
  // last: a 'message' listener references the worker's port again, so `unref` comes after the listeners (#2040)
  worker.unref();
}

function pump(): void {
  if (running) return;
  const job = queue.shift();
  if (!job) {
    const waiting = idleWaiters;
    idleWaiters = [];
    for (const done of waiting) done();
    return;
  }
  running = job;
  start(job);
}

/** Runs one operation in a worker thread. Rejects with the errors of the in-process path (KeyError, StoreError). */
export function runInWorker<O extends FileOp>(op: O, o?: { timeoutMs?: number }): Promise<FileOpResult[O["op"]]> {
  const limit = o?.timeoutMs ?? limitForTests ?? WORKER_LIMIT_MS;
  const home = dataHome();
  const done = new Promise<unknown>((resolve, reject) => {
    const job: Job = { op, home, locks: [authLockPath(home)], settled: false, resolve, reject };
    // the timer stays ref'd until the call settles, so a command that waits for it does not end early
    job.timer = setTimeout(() => onLimit(job), limit);
    queue.push(job);
    pump();
  });
  // `interpret` checked the type of the value against the operation
  return done as Promise<FileOpResult[O["op"]]>;
}
