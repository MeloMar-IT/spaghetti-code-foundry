import { readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { auditAction } from "./auth/audit.js";
import { dataHome, type StoreError, withAuthLock, writeJsonFile } from "./auth/store.js";
import { addItem, deleteItem, findItemAsync, hasItem, KeyError, KeyRemoveUnconfirmed, KeyWriteUnconfirmed, type SecurityOptions } from "./credentials/keychain.js";
import "./credentials/secret-file.js"; // registers the encrypted file backend of keychain.ts
import { hideValueSource } from "./credentials/redact.js";
import { TOKEN_MIN } from "./credentials/store.js";
import { createSonarProject, findSonarProject, type SonarCreateResult, type SonarProjectFound, type SonarProjectSpec } from "./sonar-create.js";
import { checkSonar, type SonarCheck, type SonarCheckOptions } from "./sonar-check.js";

/**
 * The Foundry-wide SonarQube token in the macOS Keychain (#1322). Only this module reads it. The value never goes into
 * `process.env`, a file, the audit log, a log line, an answer or an error.
 */
export const SONAR_TOKEN_SERVICE = "spaghetti-code-foundry";
export const SONAR_TOKEN_ACCOUNT = "sonar-token";
export const SONAR_TOKEN_MAX = 4096;

type Log = (message: string) => void;

/** The Keychain may hold the new token, but that could not be confirmed. The message never holds the token. */
export class SonarTokenUnconfirmed extends Error {
  constructor() {
    super("the Keychain may have stored the token but could not confirm it");
    this.name = "SonarTokenUnconfirmed";
  }
}

/** The Keychain may have removed the token, but that could not be confirmed. */
export class SonarTokenRemovalUnconfirmed extends Error {
  constructor() {
    super("the Keychain may have removed the token but could not confirm it");
    this.name = "SonarTokenRemovalUnconfirmed";
  }
}

/** A logger that throws must not replace the outcome of a change. */
const quietLog = (log?: Log): Log => (message) => {
  try {
    log?.(message);
  } catch {
    // the log must not change the outcome
  }
};

/** A lock that stays after the change: one fixed line, so the outcome of the change is still reported. */
const unlockFailed = (log?: Log) => (e: StoreError) => log?.(`sonar: ${basename(e.file)} not released`);

/** The values this process has read or is about to store. Add-only until restart, so a replaced or removed token stays hidden. */
const seen = new Set<string>();

/** Registers the values with the redactor. The redactor never asks the Keychain itself. */
export function hideSonarToken(): void {
  hideValueSource("sonar-token", () => seen);
}

/** The file with the time the token was set. It holds no secret. */
export const sonarTokenPath = () => join(dataHome(), "sonar-token.json");

/** Throws when the value cannot be a token. The message never holds it. */
export function checkSonarToken(value: unknown): asserts value is string {
  if (typeof value !== "string") throw new Error("the token must be text");
  if (value.length < TOKEN_MIN) throw new Error(`the token must be at least ${TOKEN_MIN} characters`);
  if (value.length > SONAR_TOKEN_MAX) throw new Error(`the token must be at most ${SONAR_TOKEN_MAX} characters`);
  if (/[\s\u0000-\u001f\u007f-\u009f]/.test(value)) throw new Error("the token must not hold spaces, line breaks or control characters");
}

/** When the token was set, if that is known. Never throws. */
export function sonarTokenSetAt(): string | undefined {
  try {
    const { setAt } = JSON.parse(readFileSync(sonarTokenPath(), "utf8")) as { setAt?: unknown };
    return typeof setAt === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(setAt) ? setAt : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The token of the Keychain, read now, without blocking the event loop and with a time limit. Never throws: a problem is
 * one fixed line in `log`, and there is no token.
 */
export async function readSonarToken(log?: Log, opts?: SecurityOptions): Promise<string | undefined> {
  let value: string | undefined;
  try {
    value = await findItemAsync(SONAR_TOKEN_SERVICE, SONAR_TOKEN_ACCOUNT, opts);
  } catch (e) {
    if (e instanceof KeyError && e.code === "unsupported") return undefined;
    log?.(`sonar: keychain ${e instanceof KeyError ? e.code : "unexpected-error"}`);
    return undefined;
  }
  if (value === undefined) return undefined;
  try {
    checkSonarToken(value);
  } catch {
    log?.("sonar: keychain item not-valid");
    return undefined;
  }
  seen.add(value);
  hideSonarToken();
  return value;
}

/**
 * The token for the daily scan (#1224): the one place the engine asks for it, so no other file of src/ reads the Keychain.
 * Only `engine/sonar-step.ts` calls this, and only for the unchanged shipped release-daily.
 */
export function sonarTokenForScan(log?: Log): Promise<string | undefined> {
  return readSonarToken(log);
}

/** The connection check (#1323) with the stored token. This module is the only one that reads the token. */
export async function checkSonarConnection(url: string, log?: Log, opts?: SonarCheckOptions): Promise<SonarCheck> {
  return checkSonar(url, await readSonarToken(log), opts);
}

/** Makes one private project (#1223) with the stored token. This module is the only one that reads the token. */
export async function createSonarProjectWithToken(url: string, spec: SonarProjectSpec, log?: Log, opts?: SonarCheckOptions): Promise<SonarCreateResult> {
  return createSonarProject(url, await readSonarToken(log), spec, opts);
}

/** Asks whether the project is on the server (#1350), with the stored token. */
export async function findSonarProjectWithToken(url: string, key: string, log?: Log, opts?: SonarCheckOptions): Promise<SonarProjectFound> {
  return findSonarProject(url, await readSonarToken(log), key, opts);
}

/** Whether a token is stored. Does not read the value. No Keychain: false. Other Keychain errors throw. */
export function hasSonarToken(): boolean {
  try {
    return hasItem(SONAR_TOKEN_SERVICE, SONAR_TOKEN_ACCOUNT);
  } catch (e) {
    if (e instanceof KeyError && e.code === "unsupported") return false;
    throw e;
  }
}

/** Removes the time file; false when that failed. */
function removeSetTime(): boolean {
  try {
    rmSync(sonarTokenPath(), { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Stores the token in the Keychain, notes the time and writes the audit line (best effort, after the change). The old time
 * is removed before the write, so a stop in between never shows the old date for the new token. Throws
 * `SonarTokenUnconfirmed` when the token may have been stored but that is not known.
 */
export function setSonarToken(value: unknown, by = "cli", log?: Log): void {
  checkSonarToken(value);
  const say = quietLog(log);
  // Before the store: addItem writes first and checks after, so a failed read-back can leave the item stored.
  seen.add(value);
  hideSonarToken();
  const confirmed = withAuthLock(() => {
    const before = sonarTokenSetAt();
    if (!removeSetTime()) {
      // an old date that stays would be shown for the new token
      if (before) throw new KeyError("failed", "the old time of the token could not be removed; nothing was stored");
      say("sonar: old time file not removed");
    }
    try {
      addItem(SONAR_TOKEN_SERVICE, SONAR_TOKEN_ACCOUNT, value);
    } catch (e) {
      if (e instanceof KeyWriteUnconfirmed) return false;
      // refused: the old item, if it is still there, gets its date back
      if (before) restoreSetTime(before);
      throw e;
    }
    try {
      writeJsonFile(sonarTokenPath(), { version: 1, setAt: new Date().toISOString() });
    } catch {
      say(removeSetTime() ? "sonar: time file not saved" : "sonar: time file not saved, old time file not removed");
    }
    return true;
  }, undefined, unlockFailed(say));
  auditAction(say, by, "sonar-token-set", SONAR_TOKEN_ACCOUNT, confirmed ? undefined : "unconfirmed");
  if (!confirmed) throw new SonarTokenUnconfirmed();
}

/** Writes the old time back when the item is still there. Best effort: without it the status shows no date. */
function restoreSetTime(setAt: string): void {
  try {
    if (hasItem(SONAR_TOKEN_SERVICE, SONAR_TOKEN_ACCOUNT)) writeJsonFile(sonarTokenPath(), { version: 1, setAt });
  } catch {
    // no date is shown
  }
}

/**
 * Removes the token. Returns false when there was none. Running it again finishes a clean-up that failed. Throws
 * `SonarTokenRemovalUnconfirmed` when the token may have been removed but that is not known.
 */
export function clearSonarToken(by = "cli", log?: Log): boolean {
  const say = quietLog(log);
  const removed = withAuthLock((): boolean | "unknown" => {
    let gone: boolean;
    try {
      gone = deleteItem(SONAR_TOKEN_SERVICE, SONAR_TOKEN_ACCOUNT);
    } catch (e) {
      // the time file stays: the token may still be there
      if (e instanceof KeyRemoveUnconfirmed) return "unknown";
      if (e instanceof KeyError && e.code === "unsupported") return false;
      throw e;
    }
    if (!removeSetTime()) say("sonar: time file not removed");
    return gone;
  }, undefined, unlockFailed(say));
  if (removed === "unknown") {
    auditAction(say, by, "sonar-token-clear", SONAR_TOKEN_ACCOUNT, "unconfirmed");
    throw new SonarTokenRemovalUnconfirmed();
  }
  if (removed) auditAction(say, by, "sonar-token-clear", SONAR_TOKEN_ACCOUNT);
  return removed;
}
