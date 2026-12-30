import { spawn, spawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { appendFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { Writable } from "node:stream";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { setupOf } from "../platform/setup.js";
import { KeyError, KeyRemoveUnconfirmed, KeyWriteUnconfirmed, type KeyErrorCode } from "./key-error.js";

export { KeyError, KeyRemoveUnconfirmed, KeyWriteUnconfirmed, type KeyErrorCode };

/**
 * The encrypted file backend (secret-file.ts). It registers itself when that module is loaded, so this module does not
 * import the data folder code: tests/setup-keychain.ts loads this module for every test file, and the code of the data folder
 * must stay free to be loaded later (a test may wrap its file functions first).
 */
export interface FileBackend {
  has(service: string, account: string): boolean;
  find(service: string, account: string): string | undefined;
  add(service: string, account: string, value: string): void;
  remove(service: string, account: string): boolean;
  accounts(service: string): string[];
  /** Runs a sync file access under the auth lock, waiting for the lock without blocking the event loop. */
  lockAsync?<T>(access: () => T): Promise<T>;
  /**
   * Runs the whole operation (the wait for the lock, the read, the decryption, the write) off the main thread.
   * When it is there, the async calls use it instead of `lockAsync`.
   */
  runAsync?<O extends FileOp>(op: O, o?: { timeoutMs?: number }): Promise<FileOpResult[O["op"]]>;
}

/** One operation on the secret file, as it travels to a worker. `value` goes only in the message of `add`. */
export type FileOp =
  | { op: "has"; service: string; account: string }
  | { op: "find"; service: string; account: string }
  | { op: "add"; service: string; account: string; value: string }
  | { op: "remove"; service: string; account: string };

export interface FileOpResult {
  has: boolean;
  find: string | undefined;
  add: undefined;
  remove: boolean;
}

let fileImpl: FileBackend | undefined;

export function registerFileBackend(backend: FileBackend): void {
  fileImpl = backend;
}

function fileBackend(): FileBackend {
  if (!fileImpl) throw new KeyError("failed", "the secret file is not available in this process");
  return fileImpl;
}

/**
 * A file operation of the async calls. With `runAsync` the whole operation runs in a worker. Without it the wait for
 * `auth.lock` does not block the event loop, and the access runs here.
 */
async function fileOp<O extends FileOp>(op: O, access: (b: FileBackend) => FileOpResult[O["op"]], opts?: { timeoutMs?: number }): Promise<FileOpResult[O["op"]]> {
  const b = fileBackend();
  if (b.runAsync) return b.runAsync(op, opts?.timeoutMs === undefined ? undefined : { timeoutMs: opts.timeoutMs });
  return b.lockAsync ? b.lockAsync(() => access(b)) : access(b);
}

export const KEYCHAIN_SERVICE = "claude-factory-credential-key";
const TIMEOUT_MS = 10_000;
const ASYNC_MAX_BUFFER = 1024 * 1024;
const REAL_TOOL = "/usr/bin/security";

const inTestRun = (env: NodeJS.ProcessEnv): boolean => !!env.VITEST || env.NODE_ENV === "test";

/** The path with all links followed, as the system sees it (`.native`: a link is followed before a `..` after it). */
function canonical(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

/** True when `bin` is the real tool, under any name. A name without a folder would be looked up on PATH. */
function isRealTool(bin: string): boolean {
  if (!bin.includes("/") || canonical(bin) === canonical(REAL_TOOL)) return true;
  try {
    const a = statSync(bin);
    const b = statSync(REAL_TOOL);
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

/** True only for an existing file that is inside the temp folder after all links are followed. */
function tempKeychainFile(path: string | undefined): boolean {
  if (!path || !isAbsolute(path)) return false;
  try {
    const real = realpathSync.native(path);
    if (!statSync(real).isFile()) return false;
    const rel = relative(realpathSync.native(tmpdir()), real);
    return rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
  } catch {
    return false; // a path that cannot be resolved is refused
  }
}

/** Why the tool at `bin` must not be used, or undefined when it may. Only a test run refuses, and only the real tool. */
export function realKeychainRefusal(bin: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!inTestRun(env) || !isRealTool(bin)) return undefined;
  if (env.SCF_TEST_REAL_KEYCHAIN === "1" && tempKeychainFile(env.SCF_KEYCHAIN)) return undefined;
  return "the real Keychain tool is refused in a test run; use fakeKeychain(), or set SCF_TEST_REAL_KEYCHAIN=1 and SCF_KEYCHAIN to a keychain file in the temp folder";
}

/** Refuses a call. A test run records it (the operation only), so the suite fails even when the error is caught. */
function refuse(op: string, message: string): never {
  const file = process.env.SCF_TEST_KEYCHAIN_REFUSALS;
  if (file && inTestRun(process.env)) {
    try {
      appendFileSync(file, JSON.stringify({ pid: process.pid, op }) + "\n");
    } catch {
      // the call is refused either way
    }
  }
  throw new KeyError("unsupported", message);
}

/** `SCF_SECURITY_BIN` replaces the macOS tool (for tests). Without it only macOS is supported. */
function securityBin(op: string): string {
  const set = process.env.SCF_SECURITY_BIN;
  if (!set && setupOf(process.platform) !== "macos") throw new KeyError("unsupported", "stored credentials need the macOS Keychain; other systems are not supported yet");
  const bin = set || REAL_TOOL;
  const refusal = realKeychainRefusal(bin);
  if (refusal) refuse(op, refusal);
  return bin;
}

export interface SecurityResult {
  status: number | null;
  stdout: string;
}

/** Where a tool call records itself (#2039): an absolute file path and the uuid of the change. */
export interface ToolRecord {
  path: string;
  id: string;
}

export interface SecurityOptions {
  timeoutMs?: number;
  maxBuffer?: number;
  /**
   * securityAsync only: the tool starts through /bin/sh. The parent writes `{version:1,id,pid,time}` to `path` before it
   * sends `go` on fd 3, so the tool runs only after its record is on disk. A record that cannot be written kills the
   * tool before it runs.
   */
  record?: ToolRecord;
}

/** Starts the tool only after the parent said `go` on fd 3; end of file (the parent is gone) ends it with 125. */
const SH = "/bin/sh";
const WRAPPER = 'read _ <&3 || exit 125\nexec "$@"';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The call did not start: the tool never ran and nothing changed. Not an "unconfirmed" write or removal. */
class KeyNotRun extends KeyError {
  constructor(message: string) {
    super("failed", message);
    this.name = "KeyNotRun";
  }
}

/** The program and arguments to spawn. With a record the tool runs behind the shell gate. */
function toolCommand(bin: string, full: string[], record?: ToolRecord): { file: string; args: string[] } {
  if (!record) return { file: bin, args: full };
  if (!isAbsolute(record.path) || !UUID.test(record.id)) throw new Error("securityAsync: a tool record needs an absolute path and a uuid");
  return { file: SH, args: ["-c", WRAPPER, "scf-keychain-tool", bin, ...full] };
}

/** Through a tmp file and a rename: a failed write never destroys the earlier record. */
function writeRecord(record: ToolRecord, pid: number): void {
  const tmp = `${record.path}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: 1, id: record.id, pid, time: new Date().toISOString() }) + "\n", { mode: 0o600 });
  renameSync(tmp, record.path);
}

/** The calls that take a keychain file as their last argument. */
const KEYCHAIN_LAST = new Set(["find-generic-password", "delete-generic-password", "dump-keychain"]);

export interface KeychainTestBackend {
  /** The SCF_SECURITY_BIN path this backend stands in for. */
  bin: string;
  run(args: string[], input?: string): SecurityResult;
  /** Answers `securityAsync`; without it `run` does. */
  runAsync?(args: string[], input?: string): Promise<SecurityResult>;
}

let testBackend: KeychainTestBackend | undefined;
let spawnObserver: ((bin: string) => void) | undefined;
let beforeRecordHook: ((shellPid: number) => void) | undefined;

/** Tests only: called with the pid of the shell after a recorded call spawned it, before the record is written. */
export function setBeforeRecordHookForTests(hook: ((shellPid: number) => void) | undefined): void {
  testsOnly(hook);
  beforeRecordHook = hook;
}

/** Test hooks can only be set in a test run; clearing them is always allowed. */
function testsOnly(value: unknown): void {
  if (value !== undefined && !inTestRun(process.env)) throw new Error("the Keychain test hooks are for tests only");
}

/** Tests only: answers in this process instead of running the tool at `backend.bin`. */
export function setKeychainBackendForTests(backend: KeychainTestBackend | undefined): void {
  testsOnly(backend);
  testBackend = backend;
}

/** Tests only: told the tool path (never arguments or input) before each time the tool is started. */
export function setKeychainSpawnObserverForTests(observer: ((bin: string) => void) | undefined): void {
  testsOnly(observer);
  spawnObserver = observer;
}

/** The checks and the arguments of a call. `SCF_KEYCHAIN` names the keychain file to find, delete or dump in. */
function prepareCall(args: string[]): { bin: string; full: string[] } {
  const op = args[0] ?? "";
  const keychain = process.env.SCF_KEYCHAIN;
  if (keychain && op === "add-generic-password") refuse(op, "SCF_KEYCHAIN cannot be used to store an item: -w must be the last argument");
  const bin = securityBin(op);
  return { bin, full: keychain && KEYCHAIN_LAST.has(op) ? [...args, keychain] : args };
}

const cannotRun = (code: string) => new KeyError("failed", `the Keychain tool could not run (${code})`);

/** A call of a test backend, with the same time limit as the real tool. */
function limited(call: Promise<SecurityResult>, timeoutMs: number): Promise<SecurityResult> {
  return new Promise((done, fail) => {
    const timer = setTimeout(() => fail(cannotRun("ETIMEDOUT")), timeoutMs);
    void call.then(done, fail).finally(() => clearTimeout(timer));
  });
}

/**
 * Like `security()`, but it does not block the event loop. `input` goes to the tool's stdin. The tool is killed after
 * the time limit. With `opts.record` the tool starts through /bin/sh and runs only after its pid is on disk (#2039).
 */
export async function securityAsync(args: string[], opts?: SecurityOptions & { input?: string }): Promise<SecurityResult> {
  const { bin, full } = prepareCall(args);
  const timeoutMs = opts?.timeoutMs ?? TIMEOUT_MS;
  const input = opts?.input;
  if (testBackend?.bin === bin) return testBackend.runAsync ? limited(testBackend.runAsync(full, input), timeoutMs) : testBackend.run(full, input);
  const record = opts?.record;
  const command = toolCommand(bin, full, record);
  spawnObserver?.(bin);
  const maxBuffer = opts?.maxBuffer ?? ASYNC_MAX_BUFFER;
  return new Promise((done, fail) => {
    const child = record
      ? input === undefined
        ? spawn(command.file, command.args, { detached: true, stdio: ["ignore", "pipe", "ignore", "pipe"] })
        : spawn(command.file, command.args, { detached: true, stdio: ["pipe", "pipe", "ignore", "pipe"] })
      : input === undefined
        ? spawn(command.file, command.args, { detached: true, stdio: ["ignore", "pipe", "ignore"] })
        : spawn(command.file, command.args, { detached: true, stdio: ["pipe", "pipe", "ignore"] });
    // a tool that ends without reading its input (EPIPE) is told by its exit code
    child.stdin?.on("error", () => {});
    const chunks: Buffer[] = [];
    let size = 0;
    let problem: string | undefined;
    let notRun = false;
    const stop = (code: string) => {
      problem ??= code;
      child.kill("SIGKILL");
      child.stdout?.destroy(); // a grandchild may hold the pipe open
    };
    if (record) {
      const gate = child.stdio[3];
      const out = gate instanceof Writable ? gate : undefined;
      out?.on("error", () => {});
      try {
        if (child.pid === undefined) throw new Error("no pid"); // the 'error' event tells why
        beforeRecordHook?.(child.pid);
        writeRecord(record, child.pid);
        out?.end("go\n"); // only now may the shell run the tool
      } catch {
        notRun = true;
        stop("ERECORD"); // the shell still waits for `go`: it never runs the tool
      }
      if (!notRun) child.stdin?.end(input);
      else child.stdin?.destroy();
    } else {
      child.stdin?.end(input);
    }
    const timer = setTimeout(() => stop("ETIMEDOUT"), timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBuffer) stop("ENOBUFS");
      else chunks.push(chunk);
    });
    child.on("error", (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      fail(cannotRun(e.code ?? "error"));
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      if (notRun) fail(new KeyNotRun(`the Keychain tool could not run (${problem})`));
      else if (problem) fail(cannotRun(problem));
      else done({ status, stdout: Buffer.concat(chunks).toString("utf8") });
    });
  });
}

/**
 * Runs the tool. `detached` gives it no controlling terminal, so a password prompt reads stdin.
 * The arguments never hold the key (it goes through stdin). Storing is refused while `SCF_KEYCHAIN` is set. After the
 * time limit the tool is killed (SIGKILL), so one that ignores SIGTERM cannot hang the call.
 */
export function security(args: string[], input?: string, opts: SecurityOptions = {}): SecurityResult {
  const { bin, full } = prepareCall(args);
  if (testBackend?.bin === bin) return testBackend.run(full, input);
  spawnObserver?.(bin);
  // `detached` is honoured by spawnSync but missing from its type
  const options = { input, encoding: "utf8", detached: true, timeout: opts.timeoutMs ?? TIMEOUT_MS, killSignal: "SIGKILL", ...(opts.maxBuffer !== undefined && { maxBuffer: opts.maxBuffer }), stdio: ["pipe", "pipe", "pipe"] } as SpawnSyncOptionsWithStringEncoding;
  const r = spawnSync(bin, full, options);
  if (r.error) throw cannotRun((r.error as NodeJS.ErrnoException).code ?? "error");
  return r;
}

const NOT_FOUND = 44;

export type SecretBackend = "keychain" | "file";

/** The macOS Keychain on a Mac, and always where `SCF_SECURITY_BIN` names a tool (tests); the encrypted file elsewhere (#1234). */
export function secretBackend(p: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): SecretBackend {
  return env.SCF_SECURITY_BIN || setupOf(p) === "macos" ? "keychain" : "file";
}

/** What the secret store is called in a message. */
export const secretStoreName = (): string => (secretBackend() === "keychain" ? "Keychain" : "secret file");

/** What the tool prints for an item (with its newline), or undefined when there is no such item. */
function readItem(service: string, account: string, problem: string): string | undefined {
  if (secretBackend() === "file") return readFileItem(service, account);
  return itemOutput(security(findArgs(service, account)), problem);
}

const findArgs = (service: string, account: string) => ["find-generic-password", "-s", service, "-a", account, "-w"];

/** The encrypted file's item, in the form the tool prints it. */
function readFileItem(service: string, account: string): string | undefined {
  const value = fileBackend().find(service, account);
  return value === undefined ? undefined : `${value}\n`;
}

function itemOutput(r: SecurityResult, problem: string): string | undefined {
  if (r.status === NOT_FOUND) return undefined;
  if (r.status !== 0) throw new KeyError("failed", problem);
  return r.stdout ?? "";
}

const addArgs = (service: string, account: string) => ["add-generic-password", "-U", "-s", service, "-a", account, "-w"];
const addInput = (value: string) => `${value}\n${value}\n`;
const deleteArgs = (service: string, account: string) => ["delete-generic-password", "-s", service, "-a", account];

/** The tool did not finish (for example a timeout): the item may have changed. */
function unfinishedWrite(e: unknown): never {
  if (e instanceof KeyError && e.code === "failed" && !(e instanceof KeyNotRun)) throw new KeyWriteUnconfirmed(e.message);
  throw e;
}

function checkWritten(r: SecurityResult, problem: string): void {
  // no exit code (the tool was ended by a signal) may mean the item was written: unconfirmed, not refused
  if (r.status === null) throw new KeyWriteUnconfirmed(problem);
  // a non-zero exit is a refusal: nothing was written
  if (r.status !== 0) throw new KeyError("failed", problem);
}

/** The tool did not finish (for example a timeout): the item may be gone. */
function unfinishedRemove(e: unknown): never {
  if (e instanceof KeyError && e.code === "failed" && !(e instanceof KeyNotRun)) throw new KeyRemoveUnconfirmed(e.message);
  throw e;
}

function checkRemoved(r: SecurityResult, problem: string): boolean {
  // no exit code (the tool was ended by a signal) may mean the item was removed: unconfirmed, not refused
  if (r.status === null) throw new KeyRemoveUnconfirmed(problem);
  if (r.status === NOT_FOUND) return false;
  if (r.status !== 0) throw new KeyError("failed", problem);
  return true;
}

/** Adds or replaces an item. `-w` is last, so the tool asks for the value (twice) and reads it from stdin. */
function writeItem(service: string, account: string, value: string, problem: string): void {
  if (secretBackend() === "file") return fileBackend().add(service, account, value);
  let r: SecurityResult;
  try {
    r = security(addArgs(service, account), addInput(value));
  } catch (e) {
    unfinishedWrite(e);
  }
  checkWritten(r, problem);
}

async function writeItemAsync(service: string, account: string, value: string, problem: string, opts?: SecurityOptions): Promise<void> {
  if (secretBackend() === "file") {
    await fileOp({ op: "add", service, account, value }, (b) => {
      b.add(service, account, value);
      return undefined;
    }, opts);
    return;
  }
  let r: SecurityResult;
  try {
    r = await securityAsync(addArgs(service, account), { ...opts, input: addInput(value) });
  } catch (e) {
    unfinishedWrite(e);
  }
  checkWritten(r, problem);
}

/**
 * True when an item was removed, false when there was none.
 * Throws `KeyRemoveUnconfirmed` when the item may be gone but the tool did not say so.
 */
function removeItem(service: string, account: string, problem: string): boolean {
  if (secretBackend() === "file") return fileBackend().remove(service, account);
  let r: SecurityResult;
  try {
    r = security(deleteArgs(service, account));
  } catch (e) {
    unfinishedRemove(e);
  }
  return checkRemoved(r, problem);
}

const UNREADABLE = "the Keychain could not be read (is the login keychain locked?)";

/** Whether a generic password item is there. Asks for its attributes only (no `-w`), so no value is read. */
export function hasItem(service: string, account: string): boolean {
  if (secretBackend() === "file") return fileBackend().has(service, account);
  return hasOutcome(security(hasArgs(service, account)));
}

const hasArgs = (service: string, account: string) => ["find-generic-password", "-s", service, "-a", account];

function hasOutcome(r: SecurityResult): boolean {
  if (r.status === NOT_FOUND) return false;
  if (r.status !== 0) throw new KeyError("failed", UNREADABLE);
  return true;
}

/** Like `hasItem`, but the call to the tool does not block the event loop. */
export async function hasItemAsync(service: string, account: string, opts?: SecurityOptions): Promise<boolean> {
  if (secretBackend() === "file") return fileOp({ op: "has", service, account }, (b) => b.has(service, account), opts);
  return hasOutcome(await securityAsync(hasArgs(service, account), opts));
}

/** The value of a generic password item, or undefined when there is no such item. */
export function findItem(service: string, account: string): string | undefined {
  return itemValue(readItem(service, account, UNREADABLE));
}

/** Like `findItem`, but the call to the tool does not block the event loop (the encrypted file is read at once). */
export async function findItemAsync(service: string, account: string, opts?: SecurityOptions): Promise<string | undefined> {
  if (secretBackend() === "file") return itemValue(withNewline(await fileOp({ op: "find", service, account }, (b) => b.find(service, account), opts)));
  return itemValue(itemOutput(await securityAsync(findArgs(service, account), opts), UNREADABLE));
}

/** A file value in the form the tool prints it. */
const withNewline = (value: string | undefined): string | undefined => (value === undefined ? undefined : `${value}\n`);

function itemValue(out: string | undefined): string | undefined {
  if (out === undefined) return undefined;
  const value = out.replace(/\n$/, "");
  if (!value) throw new KeyError("failed", UNREADABLE);
  return value;
}

const READ_BACK_FAILED = "the stored value could not be read back";
const NOT_ACCEPTED = "the Keychain did not accept the value";
const NOT_REMOVED = "the Keychain did not remove the item";

function checkOneLine(value: string): void {
  if (!value || /[\r\n]/.test(value)) throw new KeyError("failed", "the Keychain can only be given a value of one line");
}

/** The write is done: whatever went wrong with the read back, it is not known what the store holds. */
const notReadBack = (e: unknown) => new KeyWriteUnconfirmed(e instanceof KeyError ? e.message : READ_BACK_FAILED);
const mismatch = () => new KeyError("failed", "the Keychain item does not hold the value that was written");

/**
 * Stores a one-line value and reads it back; an item that does not hold it is removed again.
 * Throws `KeyWriteUnconfirmed` when the item may hold the value but that could not be checked.
 */
export function addItem(service: string, account: string, value: string): void {
  checkOneLine(value);
  writeItem(service, account, value, NOT_ACCEPTED);
  let held: string | undefined;
  try {
    held = findItem(service, account);
  } catch (e) {
    throw notReadBack(e);
  }
  if (held !== value) {
    try {
      deleteItem(service, account);
    } catch {
      // best effort
    }
    throw mismatch();
  }
}

/** Like `addItem`, but the calls to the tool do not block the event loop. */
export async function addItemAsync(service: string, account: string, value: string, opts?: SecurityOptions): Promise<void> {
  checkOneLine(value);
  await writeItemAsync(service, account, value, NOT_ACCEPTED, opts);
  let held: string | undefined;
  try {
    held = await findItemAsync(service, account, opts);
  } catch (e) {
    throw notReadBack(e);
  }
  if (held !== value) {
    try {
      await deleteItemAsync(service, account, opts);
    } catch {
      // best effort
    }
    throw mismatch();
  }
}

/** Removes an item: true when it did, false when there was none. */
export function deleteItem(service: string, account: string): boolean {
  return removeItem(service, account, NOT_REMOVED);
}

/** Like `deleteItem`, but the call to the tool does not block the event loop. */
export async function deleteItemAsync(service: string, account: string, opts?: SecurityOptions): Promise<boolean> {
  if (secretBackend() === "file") return fileOp({ op: "remove", service, account }, (b) => b.remove(service, account), opts);
  let r: SecurityResult;
  try {
    r = await securityAsync(deleteArgs(service, account), opts);
  } catch (e) {
    unfinishedRemove(e);
  }
  return checkRemoved(r, NOT_REMOVED);
}

const KEY_PROBLEM = "the Keychain did not give the credential key (is the login keychain locked?)";

function checkedKey(out: string | undefined): string | undefined {
  if (out === undefined) return undefined;
  const key = out.trim();
  if (!/^[0-9a-f]{64}$/.test(key)) throw new KeyError("failed", KEY_PROBLEM);
  return key;
}

/** The key (64 hex digits) of an item, or undefined when there is no such item. */
export function findKey(keyId: string): string | undefined {
  return checkedKey(readItem(KEYCHAIN_SERVICE, keyId, KEY_PROBLEM));
}

/** Like `findKey`, but the call to the tool does not block the event loop (the encrypted file is read at once). */
export async function findKeyAsync(keyId: string, opts?: SecurityOptions): Promise<string | undefined> {
  if (secretBackend() === "file") {
    const b = fileBackend();
    if (!b.runAsync) return checkedKey(readFileItem(KEYCHAIN_SERVICE, keyId));
    return checkedKey(withNewline(await fileOp({ op: "find", service: KEYCHAIN_SERVICE, account: keyId }, (x) => x.find(KEYCHAIN_SERVICE, keyId), opts)));
  }
  return checkedKey(itemOutput(await securityAsync(findArgs(KEYCHAIN_SERVICE, keyId), opts), KEY_PROBLEM));
}

/** Stores the key as a new item and reads it back; a wrong write contract is an error here, never a silent leak. */
export function addKey(keyId: string, keyHex: string): void {
  writeItem(KEYCHAIN_SERVICE, keyId, keyHex, "the Keychain did not accept the credential key");
  if (findKey(keyId) !== keyHex) {
    try {
      deleteKey(keyId);
    } catch {
      // best effort
    }
    throw new KeyError("failed", "the Keychain item does not hold the key that was written");
  }
}

/** Removes an item. An item that is already gone is fine. */
export function deleteKey(keyId: string): void {
  removeItem(KEYCHAIN_SERVICE, keyId, "the Keychain did not remove the old credential key");
}

/**
 * The accounts of the credential key items in the output of `dump-keychain`, in order, one per item.
 * An account that is not printed as quoted text (`<NULL>`, hex) is returned as it is printed.
 */
export function parseKeyItems(dump: string): string[] {
  const accounts: string[] = [];
  for (const block of dump.split(/^(?=class: )/m)) {
    const lines = block.split("\n").map((l) => l.trim());
    if (lines[0] !== 'class: "genp"' || !lines.includes(`"svce"<blob>="${KEYCHAIN_SERVICE}"`)) continue;
    const prefix = '"acct"<blob>=';
    const value = lines.find((l) => l.startsWith(prefix))?.slice(prefix.length) ?? "";
    accounts.push(/^"(.*)"$/.exec(value)?.[1] ?? value);
  }
  return accounts;
}

/** The accounts of all credential key items. Lists attributes only (no `-d`), so no key is read. */
export function listKeyItems(): string[] {
  if (secretBackend() === "file") return fileBackend().accounts(KEYCHAIN_SERVICE);
  // a large keychain can take minutes to list and prints a lot
  const r = security(["dump-keychain"], undefined, { timeoutMs: 600_000, maxBuffer: 512 * 1024 * 1024 });
  if (r.status !== 0) throw new KeyError("failed", "the Keychain could not be listed (is the login keychain locked?)");
  return parseKeyItems(r.stdout ?? "");
}
