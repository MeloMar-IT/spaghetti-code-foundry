import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { auditAction } from "./auth/audit.js";
import { dataHome, withAuthLock, writeJsonFile } from "./auth/store.js";
import { addItem, deleteItem, findItem, findItemAsync, hasItem, KeyError, type SecurityOptions } from "./credentials/keychain.js";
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

/** Stores the token in the Keychain, notes the time and writes the audit line (best effort, after the change). */
export function setSonarToken(value: unknown, by = "cli", log?: Log): void {
  checkSonarToken(value);
  // Before the store: addItem writes first and checks after, so a failed read-back can leave the item stored.
  seen.add(value);
  hideSonarToken();
  withAuthLock(() => {
    try {
      addItem(SONAR_TOKEN_SERVICE, SONAR_TOKEN_ACCOUNT, value);
    } catch (e) {
      // a bad read-back removes the item: then there is no time to keep
      try {
        if (findItem(SONAR_TOKEN_SERVICE, SONAR_TOKEN_ACCOUNT) === undefined) removeSetTime();
      } catch {
        // not known: the time stays
      }
      throw e;
    }
    try {
      writeJsonFile(sonarTokenPath(), { version: 1, setAt: new Date().toISOString() });
    } catch {
      log?.(removeSetTime() ? "sonar: time file not saved" : "sonar: time file not saved, old time file not removed");
    }
  });
  auditAction(log, by, "sonar-token-set", SONAR_TOKEN_ACCOUNT);
}

/** Removes the token. Returns false when there was none. Running it again finishes a clean-up that failed. */
export function clearSonarToken(by = "cli", log?: Log): boolean {
  const removed = withAuthLock(() => {
    let gone: boolean;
    try {
      gone = deleteItem(SONAR_TOKEN_SERVICE, SONAR_TOKEN_ACCOUNT);
    } catch (e) {
      if (e instanceof KeyError && e.code === "unsupported") return false;
      throw e;
    }
    if (!removeSetTime()) log?.("sonar: time file not removed");
    return gone;
  });
  if (removed) auditAction(log, by, "sonar-token-clear", SONAR_TOKEN_ACCOUNT);
  return removed;
}
