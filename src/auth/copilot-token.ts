import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { pidAlive } from "../home-migrate.js";
import { addItem, addItemAsync, deleteItem, deleteItemAsync, findItemAsync, hasItem, hasItemAsync, KeyError, type SecurityOptions } from "../credentials/keychain.js";
import { hideValueSource } from "../credentials/redact.js";
import "../credentials/secret-file.js"; // registers the encrypted file backend of keychain.ts
import { checkAiToken } from "./ai-token.js";
import { appendAuditLocked, prepareAuditBatchLocked, prepareAuditLocked, scanAuditLocked } from "./audit.js";
import {
  carriesPendingRef,
  clearBusyIfLocked,
  clearBusyIfUnlocked,
  clearPendingCopilotIfLocked,
  clearPendingCopilotLocked,
  clearToolIfLocked,
  clearToolLocked,
  copilotToolPath,
  type CopilotTokenAction,
  type PendingCopilotChange,
  pendingRef,
  readBusyLocked,
  readPendingCopilotLocked,
  readToolLocked,
  saveBusyLocked,
  savePendingCopilotLocked,
} from "./copilot-token-pending.js";
import { StoreError, withAuthLock, withAuthLockAsync } from "./store.js";

/**
 * The Foundry's GitHub Copilot token in the secret store (`scf auth set-copilot-token`). Only the Copilot process gets
 * it. The server's environment is never a source, and the value never goes into `process.env`, a plain file, the audit
 * log, a log line or an error.
 */
export const COPILOT_TOKEN_SERVICE = "spaghetti-code-foundry";
export const COPILOT_TOKEN_ACCOUNT = "copilot-github-token";
export const COPILOT_TOKEN_VAR = "COPILOT_GITHUB_TOKEN";

type Log = (message: string) => void;

/** The values this process has read or is about to store. Add-only until restart, so a replaced or removed token stays hidden. */
const seen = new Set<string>();

/** Registers the values with the redactor. The redactor never asks the secret store itself. */
export function hideCopilotToken(): void {
  hideValueSource("copilot-token", () => seen);
}

/** Before any use of a value. Registered each time, so a redaction cache that was cleared cannot lose it. */
function hide(value: string): void {
  seen.add(value);
  hideCopilotToken();
}

/** What a read of the stored token found. `missing` is a confirmed absence; `unreadable` says nothing about it. */
export type CopilotTokenRead =
  | { state: "stored"; value: string }
  | { state: "missing" }
  | { state: "invalid" }
  | { state: "unreadable"; code: string };

/** The stored token, read now, without blocking the event loop. Never throws: a problem is one line in `log`. */
export async function readCopilotToken(log?: Log): Promise<CopilotTokenRead> {
  let value: string | undefined;
  try {
    value = await findItemAsync(COPILOT_TOKEN_SERVICE, COPILOT_TOKEN_ACCOUNT);
  } catch (e) {
    // no secret store on this system: there is simply no token
    if (e instanceof KeyError && e.code === "unsupported") return { state: "missing" };
    const code = e instanceof KeyError ? e.code : "unexpected-error";
    log?.(`Copilot sign-in: the secret store could not be read (${code})`);
    return { state: "unreadable", code };
  }
  if (value === undefined) return { state: "missing" };
  try {
    checkAiToken(value);
  } catch {
    log?.("Copilot sign-in: the stored Copilot token is not valid");
    return { state: "invalid" };
  }
  hide(value);
  return { state: "stored", value };
}

/** Whether a token is stored. Does not read the value. No secret store: false. Other errors throw. */
export function hasCopilotToken(): boolean {
  try {
    return hasItem(COPILOT_TOKEN_SERVICE, COPILOT_TOKEN_ACCOUNT);
  } catch (e) {
    if (e instanceof KeyError && e.code === "unsupported") return false;
    throw e;
  }
}

/** Like `hasCopilotToken`, but the call to the secret store does not block the event loop. */
export async function hasCopilotTokenAsync(): Promise<boolean> {
  try {
    return await hasItemAsync(COPILOT_TOKEN_SERVICE, COPILOT_TOKEN_ACCOUNT);
  } catch (e) {
    if (e instanceof KeyError && e.code === "unsupported") return false;
    throw e;
  }
}

/** How long the server waits for `auth.lock` in each step of a change. The wait does not block the event loop. */
export const COPILOT_LOCK_WAIT_MS = 10_000;
let lockWaitMs = COPILOT_LOCK_WAIT_MS;

/** Tests only: a shorter wait for the lock (`undefined`: the normal one). */
export function setCopilotLockWaitForTests(ms: number | undefined): void {
  lockWaitMs = ms ?? COPILOT_LOCK_WAIT_MS;
}

/** Another change of the Copilot token is running (here or in another process); nothing was touched. */
export class CopilotChangeBusy extends Error {
  constructor() {
    super("another change of the Copilot token is in progress; try again in a moment");
    this.name = "CopilotChangeBusy";
  }
}

/** The ids of the changes this process is running now (the async ones). */
const busy = new Set<string>();

/**
 * Whether the change of this record is running now: its marker names it and the process of the marker is this one (and
 * the change is in `busy`) or another one that is alive; or, for a version 3 record (#2039), the Keychain tool it
 * started is still alive (also when the process that started it is gone). There is no age limit: a live owner or tool
 * is never taken for gone, or two writers could delete each other's token. A file that cannot be read means busy. No
 * signal is sent to a pid read from a file. Only inside withAuthLock.
 */
function inFlight(p: PendingCopilotChange): boolean {
  const id = p.id;
  let marker;
  try {
    marker = readBusyLocked();
  } catch (e) {
    // fail closed: a marker that cannot be read may belong to a live change, so the record is kept (the 409 log line names the file)
    if (e instanceof StoreError) return true;
    throw e;
  }
  if (marker?.id === id && (marker.pid === process.pid ? busy.has(id) : pidAlive(marker.pid))) return true;
  if (p.version !== 3) return false;
  let tool;
  try {
    tool = readToolLocked();
  } catch (e) {
    if (e instanceof StoreError) return true;
    throw e;
  }
  return tool?.id === id && pidAlive(tool.pid);
}

/** The audit detail of a change that stopped before its line was written. */
export const UNKNOWN_COPILOT_OUTCOME: Record<CopilotTokenAction, string> = {
  "copilot-token-set": "outcome not known: the process stopped before it finished; the Copilot token may have changed",
  "copilot-token-clear": "outcome not known: the process stopped before it finished; the Copilot token may have been removed",
};

/**
 * Settles the record of a change that stopped partway: when the log has no line with its reference, one `failed` line
 * is written. The secret store is not asked. Returns whether a line was written. A read or write failure throws and the
 * record stays. Only inside withAuthLock.
 */
export function resolvePendingCopilotLocked(): boolean {
  const p = readPendingCopilotLocked();
  if (!p) return false;
  if (inFlight(p)) throw new CopilotChangeBusy();
  const ref = pendingRef(p.id);
  let written = false;
  scanAuditLocked(
    (r) => {
      if (r.action === p.action && r.by === p.by && carriesPendingRef(r, p.id)) written = true;
    },
    undefined,
    '"copilot-token-',
  );
  if (!written) {
    // the time of the change that stopped, not of this recovery: the log says when it was attempted
    const audit = prepareAuditBatchLocked(p.by, [{ action: p.action, result: "failed", target: COPILOT_TOKEN_ACCOUNT, detail: `${UNKNOWN_COPILOT_OUTCOME[p.action]} ${ref}` }], p.time);
    try {
      audit.write();
    } finally {
      audit.close();
    }
  }
  clearPendingCopilotLocked();
  clearBusyIfLocked(p.id); // the marker of a change that is gone
  clearToolIfLocked(p.id);
  return !written;
}

/** The same, for the server start. Best effort: never throws, and names the outcome in `log` (fixed words only). */
export function resolveCopilotTokenPending(log?: Log): CopilotPendingOutcome {
  const { outcome, message } = tryResolveCopilotTokenPending(500);
  try {
    if (message) log?.(message);
  } catch {
    // the log itself must not stop the server
  }
  return outcome;
}

/** `done`: no record, or its line was already there. `written`: the line was written. `busy`: the change is still running. `locked`/`failed`: the record stays. */
export type CopilotPendingOutcome = "done" | "written" | "busy" | "locked" | "failed";

/** One attempt to settle the record. Never throws; the message uses fixed words only. */
export function tryResolveCopilotTokenPending(waitMs = 500): { outcome: CopilotPendingOutcome; message?: string } {
  try {
    if (withAuthLock(() => resolvePendingCopilotLocked(), waitMs)) {
      return { outcome: "written", message: "audit: the outcome of an unfinished Copilot token change was written" };
    }
    return { outcome: "done" };
  } catch (e) {
    if (e instanceof CopilotChangeBusy) return { outcome: "busy" };
    const why = e instanceof StoreError ? `${basename(e.file)} ${e.kind}` : "unexpected error";
    const outcome = e instanceof StoreError && e.kind === "locked" ? "locked" : "failed";
    return { outcome, message: `audit: an unfinished Copilot token change could not be resolved (${why})` };
  }
}

/**
 * One change of the secret store with its audit line. A leftover change is settled first. The log is opened and a
 * pending record (no secret) is saved before the store changes, so a failure of either stops the change, and a process
 * that stops partway still ends up in the log. The record stays until the line is written. Only inside withAuthLock.
 */
function auditedChange<T>(by: string, action: CopilotTokenAction, change: () => T, done: (result: T) => string): T {
  resolvePendingCopilotLocked();
  const id = randomUUID();
  const entry = (result: "ok" | "failed") => ({ action, result, target: COPILOT_TOKEN_ACCOUNT, detail: pendingRef(id) });
  const audit = prepareAuditLocked(by, entry("ok"));
  try {
    savePendingCopilotLocked({ version: 1, id, action, by, time: new Date().toISOString() });
    let result: T;
    try {
      result = change();
    } catch (e) {
      try {
        appendAuditLocked(by, entry("failed"));
        clearPendingCopilotLocked();
      } catch {
        // the error of the secret store is the one to report
      }
      throw e;
    }
    try {
      audit.write();
    } catch {
      throw new Error(`${done(result)}, but the change is not in the audit log`);
    }
    clearPendingCopilotLocked();
    return result;
  } finally {
    audit.close();
  }
}

/**
 * Like `auditedChange`, but the secret store is changed outside the auth lock and without blocking the event loop (the
 * Keychain tool can be slow, #1623). Four steps: (1) under the lock: settle a leftover record, check the log opens, save
 * the record and the marker of this change; (2) the change; (3) under the lock: the audit line, then the record and the
 * marker are removed; (4) forget the change. Another change finds the record and the marker and is refused (busy). The
 * line is written in step 3 and not before, because the log may be rewritten while the change runs.
 */
async function auditedChangeAsync<T>(by: string, action: CopilotTokenAction, change: (opts: SecurityOptions) => Promise<T>, done: (result: T) => string): Promise<T> {
  const id = randomUUID();
  const entry = (result: "ok" | "failed") => ({ action, result, target: COPILOT_TOKEN_ACCOUNT, detail: pendingRef(id) });
  // a lock that cannot be released after the work is done must not hide the outcome: the work stays done
  const locked = <R>(fn: () => R): Promise<R> => withAuthLockAsync(fn, lockWaitMs, () => {});
  await locked(() => {
    resolvePendingCopilotLocked();
    prepareAuditLocked(by, entry("ok")).close(); // a log that cannot be opened stops the change first
    const time = new Date().toISOString();
    // no live change can own the tool file here (resolve passed): a leftover is removed, or the change stops
    clearToolLocked();
    // version 3: an older process, which does not know the marker or the tool file, refuses this record instead of settling it
    savePendingCopilotLocked({ version: 3, id, action, by, time });
    try {
      saveBusyLocked({ version: 1, id, pid: process.pid, time });
    } catch (e) {
      clearPendingCopilotIfLocked(id);
      throw e;
    }
    busy.add(id);
  });
  try {
    let result: T;
    try {
      // every tool call records its pid in the tool file before it runs (the path is absolute, the data folder may be relative)
      result = await change({ record: { path: copilotToolPath(), id } });
    } catch (e) {
      try {
        await locked(() => {
          try {
            appendAuditLocked(by, entry("failed"));
            clearPendingCopilotIfLocked(id);
          } finally {
            clearBusyIfLocked(id);
            clearToolIfLocked(id);
          }
        });
      } catch {
        // the error of the secret store is the one to report
      }
      throw e;
    }
    try {
      await locked(() => {
        try {
          appendAuditLocked(by, entry("ok"));
          clearPendingCopilotIfLocked(id);
        } finally {
          clearBusyIfLocked(id);
          clearToolIfLocked(id);
        }
      });
    } catch {
      // the record stays: the next change or the recovery settles it
      throw new Error(`${done(result)}, but the change is not in the audit log`);
    }
    return result;
  } finally {
    // a last step that could not get the lock leaves the marker of a change that is over: without this, other processes
    // would see a live owner for as long as this server lives. It acts only while the record of this change is on disk.
    // The tool file is never removed here: only code that holds auth.lock removes it
    clearBusyIfUnlocked(id);
    busy.delete(id);
  }
}

/** Like `setCopilotToken`, but the change does not block the event loop. Another change in progress: `CopilotChangeBusy`. */
export async function setCopilotTokenAsync(value: string, by = "cli"): Promise<void> {
  checkAiToken(value);
  hide(value);
  await auditedChangeAsync(
    by,
    "copilot-token-set",
    (opts) => addItemAsync(COPILOT_TOKEN_SERVICE, COPILOT_TOKEN_ACCOUNT, value, opts),
    () => "the Copilot token was stored",
  );
}

/** Like `clearCopilotToken`, but the change does not block the event loop. */
export async function clearCopilotTokenAsync(by = "cli"): Promise<boolean> {
  return auditedChangeAsync(
    by,
    "copilot-token-clear",
    (opts) => deleteItemAsync(COPILOT_TOKEN_SERVICE, COPILOT_TOKEN_ACCOUNT, opts),
    (removed) => (removed ? "the Copilot token was removed" : "there was no Copilot token"),
  );
}

/** Stores the token and writes the audit line. */
export function setCopilotToken(value: string, by = "cli"): void {
  checkAiToken(value);
  hide(value);
  withAuthLock(() =>
    auditedChange(
      by,
      "copilot-token-set",
      () => addItem(COPILOT_TOKEN_SERVICE, COPILOT_TOKEN_ACCOUNT, value),
      () => "the Copilot token was stored",
    ),
  );
}

/** Removes the token. Returns false when there was none. */
export function clearCopilotToken(by = "cli"): boolean {
  return withAuthLock(() =>
    auditedChange(
      by,
      "copilot-token-clear",
      () => deleteItem(COPILOT_TOKEN_SERVICE, COPILOT_TOKEN_ACCOUNT),
      (removed) => (removed ? "the Copilot token was removed" : "there was no Copilot token"),
    ),
  );
}
