import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { addItem, deleteItem, findItemAsync, hasItem, KeyError } from "../credentials/keychain.js";
import { hideValueSource } from "../credentials/redact.js";
import "../credentials/secret-file.js"; // registers the encrypted file backend of keychain.ts
import { checkAiToken } from "./ai-token.js";
import { appendAuditLocked, prepareAuditBatchLocked, prepareAuditLocked, scanAuditLocked } from "./audit.js";
import { carriesPendingRef, clearPendingCopilotLocked, type CopilotTokenAction, pendingRef, readPendingCopilotLocked, savePendingCopilotLocked } from "./copilot-token-pending.js";
import { StoreError, withAuthLock } from "./store.js";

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

/** `done`: no record, or its line was already there. `written`: the line was written. `locked`/`failed`: the record stays. */
export type CopilotPendingOutcome = "done" | "written" | "locked" | "failed";

/** One attempt to settle the record. Never throws; the message uses fixed words only. */
export function tryResolveCopilotTokenPending(waitMs = 500): { outcome: CopilotPendingOutcome; message?: string } {
  try {
    if (withAuthLock(() => resolvePendingCopilotLocked(), waitMs)) {
      return { outcome: "written", message: "audit: the outcome of an unfinished Copilot token change was written" };
    }
    return { outcome: "done" };
  } catch (e) {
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
