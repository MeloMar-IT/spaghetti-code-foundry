import { addItem, deleteItem, findItemAsync, hasItem, KeyError } from "../credentials/keychain.js";
import { hideValueSource } from "../credentials/redact.js";
import "../credentials/secret-file.js"; // registers the encrypted file backend of keychain.ts
import { checkAiToken } from "./ai-token.js";
import { appendAuditLocked, type EventAction, prepareAuditLocked } from "./audit.js";
import { withAuthLock } from "./store.js";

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

/** The stored token, read now, without blocking the event loop. Never throws: a problem is one line in `log`. */
export async function readCopilotToken(log?: Log): Promise<string | undefined> {
  let value: string | undefined;
  try {
    value = await findItemAsync(COPILOT_TOKEN_SERVICE, COPILOT_TOKEN_ACCOUNT);
  } catch (e) {
    // no secret store on this system: there is simply no token
    if (e instanceof KeyError && e.code === "unsupported") return undefined;
    log?.(`Copilot sign-in: the secret store could not be read (${e instanceof KeyError ? e.code : "unexpected-error"})`);
    return undefined;
  }
  if (value === undefined) return undefined;
  try {
    checkAiToken(value);
  } catch {
    log?.("Copilot sign-in: the stored Copilot token is not valid");
    return undefined;
  }
  hide(value);
  return value;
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

/** One change of the secret store with its audit line. The log is opened first, so a log that cannot be opened stops the change. Only inside withAuthLock. */
function auditedChange<T>(by: string, action: EventAction, change: () => T, done: (result: T) => string): T {
  const entry = (result: "ok" | "failed") => ({ action, result, target: COPILOT_TOKEN_ACCOUNT });
  const audit = prepareAuditLocked(by, entry("ok"));
  try {
    let result: T;
    try {
      result = change();
    } catch (e) {
      try {
        appendAuditLocked(by, entry("failed"));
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
