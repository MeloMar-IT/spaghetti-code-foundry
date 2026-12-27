import { randomUUID } from "node:crypto";
import { lstatSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import { addItem, deleteItem, findItemAsync, hasItem, KeyError } from "../credentials/keychain.js";
import { hideValueSource } from "../credentials/redact.js";
import "../credentials/secret-file.js"; // registers the encrypted file backend of keychain.ts
import { checkAiToken } from "./ai-token.js";
import { type AuditRecord, appendAuditLocked, type EventAction, MONITOR_ACTOR, prepareAuditBatchLocked, prepareAuditLocked, scanAuditLocked } from "./audit.js";
import { carriesPendingRef, pendingRef } from "./copilot-token-pending.js";
import { authLockHeld, dataHome, readJsonFile, StoreError, withAuthLock, writeJsonFile } from "./store.js";

/**
 * The Foundry's GitHub deploy token in the secret store (`scf auth set-deploy-token`, #1789). No step of a flow ever
 * gets it: nothing puts it into an environment. Only the server-side deploy call (#1637 part 3) reads it, with
 * `readDeployToken`. The value never goes into `process.env`, a plain file, the audit log, a log line or an error.
 */
export const DEPLOY_TOKEN_SERVICE = "spaghetti-code-foundry";
export const DEPLOY_TOKEN_ACCOUNT = "deploy-github-token";

export type DeployTokenAction = Extract<EventAction, "deploy-token-set" | "deploy-token-clear">;

type Log = (message: string) => void;

/** The values this process has read or is about to store. Add-only until restart, so a replaced or removed token stays hidden. */
const seen = new Set<string>();

/**
 * What this process last knew of changes by other processes: the signature of the change marker (with no pending record)
 * at the time the stored value was read or written here. Undefined until then: the redactor reads the value on its
 * first call, and again on every call until a read worked.
 */
let baseline: string | undefined;

/**
 * Registers the values with the redactor. Every change of the token (by this process or another, such as the command
 * line) touches a marker file, so a changed marker means the stored value may be new: the redactor's next call reads
 * it again, before it hides anything. When it cannot be read, the source throws and the redactor hides everything
 * (it fails closed). A value read earlier stays hidden.
 */
export function hideDeployToken(): void {
  hideValueSource("deploy-token", () => {
    refreshFromStore();
    return seen;
  });
}

/** Forgets what this process knows of the token (tests). */
export function resetDeployTokenForTests(): void {
  seen.clear();
  baseline = undefined;
}

/** The marker the change writes (a random id, never the token), so other processes see that a change was made. */
export const deployTokenRevPath = () => join(dataHome(), "deploy-token-rev.json");

/**
 * The marker and the pending record as they are now; `pending` says that a change is under way (or was left by a process
 * that stopped). Throws when they cannot be looked at (not when they are missing).
 */
function storeSignature(): { sig: string; pending: boolean } {
  const look = (path: string): string => {
    try {
      const s = lstatSync(path);
      return `${s.ino}:${s.mtimeMs}:${s.size}`;
    } catch (e) {
      if (typeof e === "object" && e !== null && "code" in e && e.code === "ENOENT") return "none";
      throw e;
    }
  };
  const pending = look(deployTokenPendingPath());
  return { sig: `${look(deployTokenRevPath())}|${pending}`, pending: pending !== "none" };
}

/** Only inside withAuthLock. */
function writeRevLocked(): void {
  writeJsonFile(deployTokenRevPath(), { version: 1, rev: randomUUID() });
}

/**
 * The signature as it is now when no change is pending, else undefined (also when it cannot be looked at). Only such a
 * signature is ever taken as the baseline: while a change is pending the stored value may still change.
 */
function settledSignature(): string | undefined {
  try {
    const now = storeSignature();
    return now.pending ? undefined : now.sig;
  } catch {
    return undefined;
  }
}

/** The signature of a data folder where no change of the token was ever made: no marker, no pending record. */
const NEVER_CHANGED = "none|none";

let refreshing: Promise<void> | undefined;

/** One read of the stored value that does not block the event loop. The signature must hold still around the read. */
async function refreshOnce(): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = storeSignature();
    if (before.sig === NEVER_CHANGED) {
      baseline = before.sig;
      return;
    }
    let value: string | undefined;
    try {
      value = await findItemAsync(DEPLOY_TOKEN_SERVICE, DEPLOY_TOKEN_ACCOUNT);
    } catch (e) {
      // no secret store on this system: there is simply no token
      if (!(e instanceof KeyError && e.code === "unsupported")) throw e;
    }
    if (value !== undefined) {
      try {
        checkAiToken(value);
        seen.add(value);
      } catch {
        // a stored value that is not valid is not a token
      }
    }
    if (storeSignature().sig !== before.sig) continue; // a change came in during the read: read again
    // while a change is pending the stored value may still change: what was read is hidden, but nothing is trusted
    if (!before.pending) baseline = before.sig;
    return;
  }
}

/** The read in progress, or nothing. A read that fails is tried again by the next redaction. */
export function deployTokenRefreshDone(): Promise<void> {
  return refreshing ?? Promise.resolve();
}

/**
 * Asks for a new read of the stored value when this process has not read it yet, when another process changed it since,
 * or when a change is pending. While a change is pending (it is under way, or a process stopped partway and left the
 * record) the stored value may change at any moment, so this throws on every call until the record is gone. A call costs
 * a stat while nothing changed. The read runs in the background, bounded by the secret store's own time limit. Until it
 * has worked this throws, so the redactor hides everything (it fails closed, also before the first read) and the event
 * loop is never held.
 */
function refreshFromStore(): void {
  const now = storeSignature();
  // no change was ever made, so no token was ever stored: nothing to read (and nothing to hide)
  if (now.sig === NEVER_CHANGED) {
    baseline = now.sig;
    return;
  }
  if (!now.pending && now.sig === baseline) return;
  refreshing ??= refreshOnce()
    .catch(() => {
      // the next redaction asks again; until then everything stays hidden
    })
    .finally(() => {
      refreshing = undefined;
    });
  throw new Error("the stored deploy token is being read");
}

/** Before any use of a value. Registered each time, so a redaction cache that was cleared cannot lose it. */
function hide(value: string): void {
  seen.add(value);
  hideDeployToken();
}

/** What a read of the stored token found. `missing` is a confirmed absence; `unreadable` says nothing about it. */
export type DeployTokenRead =
  | { state: "stored"; value: string }
  | { state: "missing" }
  | { state: "invalid" }
  | { state: "unreadable"; code: string };

/**
 * The stored token, read now, without blocking the event loop. The only reader of the value; it is for the server-side
 * deploy call (#1637 part 3). Never throws: a problem is one line in `log`.
 */
export async function readDeployToken(log?: Log): Promise<DeployTokenRead> {
  let value: string | undefined;
  // taken before the read, and kept only when it is the same after it and no change is pending: otherwise the next
  // redaction reads the value again
  const before = settledSignature();
  const keepBaseline = () => {
    if (before !== undefined && settledSignature() === before) baseline = before;
  };
  try {
    value = await findItemAsync(DEPLOY_TOKEN_SERVICE, DEPLOY_TOKEN_ACCOUNT);
  } catch (e) {
    // no secret store on this system: there is simply no token
    if (e instanceof KeyError && e.code === "unsupported") return { state: "missing" };
    const code = e instanceof KeyError ? e.code : "unexpected-error";
    log?.(`Deploy token: the secret store could not be read (${code})`);
    return { state: "unreadable", code };
  }
  if (value === undefined) {
    keepBaseline();
    return { state: "missing" };
  }
  try {
    checkAiToken(value);
  } catch {
    keepBaseline();
    log?.("Deploy token: the stored deploy token is not valid");
    return { state: "invalid" };
  }
  hide(value);
  keepBaseline();
  return { state: "stored", value };
}

/**
 * Learns the stored value, so the redactor hides it in this process even when another process (the CLI) stored it.
 * Called at server start and on every status read. Never throws.
 */
export async function hideStoredDeployToken(log?: Log): Promise<void> {
  try {
    // every change writes its marker before it touches the secret store: with no marker and no pending record no token
    // was ever stored, and the secret store is not asked (a run without credentials makes no call to it)
    const now = storeSignature();
    if (now.sig === NEVER_CHANGED) {
      baseline = now.sig;
      return;
    }
    await readDeployToken(log);
  } catch {
    // the read never throws; a throwing log must not stop the server either
  }
}

/** Whether a token is stored. Does not read the value. No secret store: false. Other errors throw. */
export function hasDeployToken(): boolean {
  try {
    return hasItem(DEPLOY_TOKEN_SERVICE, DEPLOY_TOKEN_ACCOUNT);
  } catch (e) {
    if (e instanceof KeyError && e.code === "unsupported") return false;
    throw e;
  }
}

/** The audit detail of a change that stopped before its line was written. */
export const UNKNOWN_DEPLOY_OUTCOME: Record<DeployTokenAction, string> = {
  "deploy-token-set": "outcome not known: the process stopped before it finished; the deploy token may have changed",
  "deploy-token-clear": "outcome not known: the process stopped before it finished; the deploy token may have been removed",
};

// --- the pending record: a change whose audit line may not be written yet. Action, actor and time, never the token.

export const deployTokenPendingPath = () => join(dataHome(), "deploy-token-pending.json");

const PendingSchema = z
  .object({
    version: z.literal(1),
    id: z.uuid(),
    action: z.enum(["deploy-token-set", "deploy-token-clear"]),
    by: z.union([z.literal("cli"), z.literal("anonymous"), z.literal(MONITOR_ACTOR), z.uuid()]),
    time: z.iso.datetime(),
  })
  .strict();

type PendingDeployChange = z.infer<typeof PendingSchema>;

const isDeployAction = (a: string): boolean => a === "deploy-token-set" || a === "deploy-token-clear";

/** The leftover record, if any. A file that cannot be read or is not valid is a StoreError. Only inside withAuthLock. */
function readPendingDeployLocked(): PendingDeployChange | undefined {
  if (!authLockHeld()) throw new Error("readPendingDeployLocked must run inside withAuthLock");
  return readJsonFile(deployTokenPendingPath(), PendingSchema.optional(), undefined);
}

function savePendingDeployLocked(p: PendingDeployChange): void {
  if (!authLockHeld()) throw new Error("savePendingDeployLocked must run inside withAuthLock");
  const checked = PendingSchema.safeParse(p);
  if (!checked.success) throw new StoreError("wrong-format", deployTokenPendingPath(), "cannot hold this change");
  writeJsonFile(deployTokenPendingPath(), checked.data);
}

/** Best effort: a record that stays is looked at again, and its line is then found. */
function clearPendingDeployLocked(): void {
  try {
    rmSync(deployTokenPendingPath(), { force: true });
  } catch {
    // nothing more to do
  }
}

/**
 * The check the audit clean-up uses: a line that stays however old it is. With a record, the deploy token lines of that
 * record; with a record that cannot be read, every deploy token line; without a record, nothing. Only inside withAuthLock.
 */
export function deployPurgeKeeperLocked(): (r: AuditRecord) => boolean {
  if (!authLockHeld()) throw new Error("deployPurgeKeeperLocked must run inside withAuthLock");
  let p: PendingDeployChange | undefined;
  try {
    p = readPendingDeployLocked();
  } catch (e) {
    if (e instanceof StoreError) return (r) => isDeployAction(r.action);
    throw e;
  }
  if (!p) return () => false;
  const id = p.id;
  return (r) => isDeployAction(r.action) && carriesPendingRef(r, id);
}

/**
 * Settles the record of a change that stopped partway: when the log has no line with its reference, one `failed` line
 * is written. The secret store is not asked. Returns whether a line was written. A read or write failure throws and the
 * record stays. Only inside withAuthLock.
 */
function resolvePendingDeployLocked(): boolean {
  const p = readPendingDeployLocked();
  if (!p) return false;
  let written = false;
  scanAuditLocked(
    (r) => {
      if (r.action === p.action && r.by === p.by && carriesPendingRef(r, p.id)) written = true;
    },
    undefined,
    '"deploy-token-',
  );
  if (!written) {
    // the time of the change that stopped, not of this recovery
    const audit = prepareAuditBatchLocked(p.by, [{ action: p.action, result: "failed", target: DEPLOY_TOKEN_ACCOUNT, detail: `${UNKNOWN_DEPLOY_OUTCOME[p.action]} ${pendingRef(p.id)}` }], p.time);
    try {
      audit.write();
    } finally {
      audit.close();
    }
  }
  clearPendingDeployLocked();
  return !written;
}

/** `done`: no record, or its line was already there. `written`: the line was written. `locked`/`failed`: the record stays. */
export type DeployPendingOutcome = "done" | "written" | "locked" | "failed";

/** One attempt to settle the record. Never throws; the message uses fixed words only. */
export function tryResolveDeployTokenPending(waitMs = 500): { outcome: DeployPendingOutcome; message?: string } {
  try {
    if (withAuthLock(() => resolvePendingDeployLocked(), waitMs)) {
      return { outcome: "written", message: "audit: the outcome of an unfinished deploy token change was written" };
    }
    return { outcome: "done" };
  } catch (e) {
    const why = e instanceof StoreError ? `${basename(e.file)} ${e.kind}` : "unexpected error";
    const outcome = e instanceof StoreError && e.kind === "locked" ? "locked" : "failed";
    return { outcome, message: `audit: an unfinished deploy token change could not be resolved (${why})` };
  }
}

/** The same, for the server start. Best effort: never throws, and names the outcome in `log` (fixed words only). */
export function resolveDeployTokenPending(log?: Log, waitMs = 500): DeployPendingOutcome {
  const { outcome, message } = tryResolveDeployTokenPending(waitMs);
  try {
    if (message) log?.(message);
  } catch {
    // the log itself must not stop the server
  }
  return outcome;
}

// --- recovery in the background (the Copilot schedule)

/** Delays of the first retries after the start-up attempt, then the delay of the periodic ones. */
export const DEPLOY_RECOVERY_RETRY_MS: readonly number[] = [1_000, 5_000, 15_000, 60_000];
export const DEPLOY_RECOVERY_EVERY_MS = 5 * 60_000;

export interface DeployRecoveryOptions {
  log?: Log;
  /** Skips an attempt (retired install); the timer stays. */
  off?: () => boolean;
  retryMs?: readonly number[];
  everyMs?: number;
  /** Lock wait of one attempt. The wait blocks the event loop, so it stays short. */
  waitMs?: number;
  /** Test hook: every attempt, and "done" on every check that finds no record. */
  onAttempt?: (outcome: DeployPendingOutcome) => void;
}

/** True only when the record is confirmed absent; any other error means it may still be there. */
function recordGone(): boolean {
  try {
    lstatSync(deployTokenPendingPath());
    return false;
  } catch (e) {
    return typeof e === "object" && e !== null && "code" in e && e.code === "ENOENT";
  }
}

/**
 * Settles the record of an unfinished deploy token change at server start. The first attempt runs now; while the record
 * stays (lock held by another process, unreadable record or log), it is tried again after each of `retryMs`, then every
 * `everyMs`. After the record is settled it keeps checking every `everyMs` (one lstat when there is no record), so a
 * record left later is settled too. Gives the function that stops it. Timers never keep the process alive.
 */
export function startDeployTokenRecovery(o?: DeployRecoveryOptions): () => void {
  const retryMs = o?.retryMs ?? DEPLOY_RECOVERY_RETRY_MS;
  const everyMs = o?.everyMs ?? DEPLOY_RECOVERY_EVERY_MS;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let retryIndex = 0;
  let lastFailed: string | undefined;
  let saidLocked = false;
  let saidPeriodic = false;
  let watching = false;

  const say = (message: string): void => {
    try {
      o?.log?.(message);
    } catch {
      // the log itself must not stop the server
    }
  };
  const hook = (outcome: DeployPendingOutcome): void => {
    try {
      o?.onAttempt?.(outcome);
    } catch {
      // a test hook must not break the driver
    }
  };

  const schedule = (): void => {
    if (stopped) return;
    let delay = everyMs;
    const next = retryMs[retryIndex];
    if (next !== undefined) {
      retryIndex++;
      delay = next;
    } else if (!saidPeriodic) {
      saidPeriodic = true;
      say("audit: an unfinished deploy token change is still not resolved; it is tried again every few minutes");
    }
    timer = setTimeout(tick, delay);
    timer.unref();
  };

  /** The record is settled or gone: look again every `everyMs`, so a record left later is settled too. */
  const watch = (): void => {
    if (stopped) return;
    watching = true;
    timer = setTimeout(tick, everyMs);
    timer.unref();
  };

  const attempt = (): void => {
    const { outcome, message } = tryResolveDeployTokenPending(o?.waitMs ?? 500);
    hook(outcome);
    if (outcome === "locked") {
      if (!saidLocked) {
        saidLocked = true;
        say("audit: an unfinished deploy token change waits for auth.lock; it is tried again");
      }
    } else if (outcome === "failed") {
      if (message !== lastFailed) {
        lastFailed = message;
        if (message) say(message);
      }
    } else if (message) {
      say(message);
    }
    // the line is written (or was there), but removing the record can fail: look again, never write a second line
    if ((outcome === "done" || outcome === "written") && recordGone()) {
      watch();
      return;
    }
    watching = false;
    schedule();
  };

  const tick = (): void => {
    if (stopped) return;
    if (o?.off?.()) {
      if (watching) watch();
      else schedule();
      return;
    }
    // no record: one lstat, no lock, no log
    if (recordGone()) {
      hook("done");
      watch();
      return;
    }
    if (watching) {
      // a new record turned up: it starts its own round
      watching = false;
      retryIndex = 0;
      saidLocked = false;
      saidPeriodic = false;
      lastFailed = undefined;
    }
    attempt();
  };

  attempt();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = undefined;
  };
}

// --- the change itself

/**
 * One change of the secret store with its audit line. A leftover change is settled first. The log is opened and a
 * pending record (no secret) is saved before the store changes, so a failure of either stops the change, and a process
 * that stops partway still ends up in the log. The record stays until the line is written. Only inside withAuthLock.
 */
function auditedChange<T>(by: string, action: DeployTokenAction, change: () => T, done: (result: T) => string): T {
  resolvePendingDeployLocked();
  const id = randomUUID();
  const entry = (result: "ok" | "failed") => ({ action, result, target: DEPLOY_TOKEN_ACCOUNT, detail: pendingRef(id) });
  const audit = prepareAuditLocked(by, entry("ok"));
  try {
    savePendingDeployLocked({ version: 1, id, action, by, time: new Date().toISOString() });
    // tells the other processes that a change starts; when the marker cannot be written, the store is not changed
    try {
      writeRevLocked();
    } catch (e) {
      clearPendingDeployLocked();
      throw e;
    }
    let result: T;
    try {
      result = change();
    } catch (e) {
      try {
        writeRevLocked();
        appendAuditLocked(by, entry("failed"));
        clearPendingDeployLocked();
      } catch {
        // the error of the secret store is the one to report
      }
      throw e;
    }
    try {
      // the marker again, now that the store has changed: the first one may have been seen before the change
      writeRevLocked();
    } catch {
      // the first marker and the pending record already tell the other processes to look again
    }
    try {
      audit.write();
    } catch {
      throw new Error(`${done(result)}, but the change is not in the audit log`);
    }
    clearPendingDeployLocked();
    // this process holds the value it stored (or knows it removed), so nothing is new to it
    baseline = settledSignature();
    return result;
  } finally {
    audit.close();
  }
}

/** Stores the token and writes the audit line. */
export function setDeployToken(value: string, by = "cli"): void {
  checkAiToken(value);
  hide(value);
  withAuthLock(() =>
    auditedChange(
      by,
      "deploy-token-set",
      () => addItem(DEPLOY_TOKEN_SERVICE, DEPLOY_TOKEN_ACCOUNT, value),
      () => "the deploy token was stored",
    ),
  );
}

/** Removes the token. Returns false when there was none. */
export function clearDeployToken(by = "cli"): boolean {
  return withAuthLock(() =>
    auditedChange(
      by,
      "deploy-token-clear",
      () => deleteItem(DEPLOY_TOKEN_SERVICE, DEPLOY_TOKEN_ACCOUNT),
      (removed) => (removed ? "the deploy token was removed" : "there was no deploy token"),
    ),
  );
}
