// `scf doctor keychain`: counts the credential key items and removes the ones credentials.json does not use.
// Only the account names are listed; no key is ever read or printed.
import { StoreError, dataHome, withAuthLock } from "../auth/store.js";
import { KeyError, deleteKey, listKeyItems } from "./keychain.js";
import "./secret-file.js"; // registers the encrypted file backend of keychain.ts
import { keyIdsInUse } from "./store.js";

export const KEYCHAIN_DOCTOR_USAGE = "usage: scf doctor keychain [--delete]";

const BATCH = 200;
const MAX_FAILURES_IN_A_ROW = 10;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type IdsInUse = ReturnType<typeof keyIdsInUse>;

/** The ids the file uses, in lower case: ignoring case can only keep more. */
const liveIds = (ids: IdsInUse) => new Set([...(ids.keyId ? [ids.keyId] : []), ...ids.retiredKeyIds].map((id) => id.toLowerCase()));

/** Sorts items (one account per item, duplicates included). Only `unused` may ever be removed. */
function sortItems(accounts: string[], ids: IdsInUse) {
  const live = liveIds(ids);
  const inUse: string[] = [];
  const unused: string[] = [];
  const other: string[] = [];
  for (const a of accounts) (!UUID.test(a) ? other : live.has(a.toLowerCase()) ? inUse : unused).push(a);
  return { inUse, unused, other };
}

export interface KeychainSurvey {
  home: string;
  items: number;
  other: number;
  file: "found" | "missing" | { problem: string };
  /** Undefined (like `unused`) when the file has a problem. */
  inUse?: number;
  unused?: string[];
}

/** Lists the items and compares them with credentials.json. Throws KeyError when the Keychain cannot be listed. */
export function surveyKeychain(): KeychainSurvey {
  const accounts = listKeyItems();
  const base = { home: dataHome(), items: accounts.length, other: accounts.filter((a) => !UUID.test(a)).length };
  let ids: IdsInUse;
  try {
    ids = keyIdsInUse();
  } catch (e) {
    if (!(e instanceof StoreError)) throw e;
    return { ...base, file: { problem: e.message } };
  }
  const sorted = sortItems(accounts, ids);
  return { ...base, file: ids.exists ? "found" : "missing", inUse: sorted.inUse.length, unused: sorted.unused };
}

export interface KeychainDoctorOptions {
  delete?: boolean;
  /** Items per lock (for tests). */
  batch?: number;
  /** How long to wait for the lock (for tests). */
  lockWaitMs?: number;
}

type Write = (line: string) => void;

const REFUSED = "refused: --delete needs a readable credentials.json in the data folder; nothing was removed";
const GONE = "credentials.json is gone; nothing more is removed";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Removes the unused items in batches, each under the auth lock with credentials.json read again.
 * Returns the exit code: 1 when the run stopped, could not be checked, or an unused item is left.
 */
function removeUnused(unused: string[], o: KeychainDoctorOptions, out: Write, err: Write): number {
  const total = unused.length;
  const size = o.batch ?? BATCH;
  let removed = 0;
  let kept = 0;
  let failed = 0;
  let inARow = 0;
  let stopped: string | undefined;
  out(`removing ${total} unused item(s)`);
  for (let at = 0; at < total && !stopped; at += size) {
    try {
      withAuthLock(() => {
        const ids = keyIdsInUse();
        if (!ids.exists) {
          stopped = GONE;
          return;
        }
        const live = liveIds(ids);
        for (const account of unused.slice(at, at + size)) {
          if (live.has(account.toLowerCase())) {
            kept++;
            continue;
          }
          try {
            deleteKey(account);
            removed++;
            inARow = 0;
          } catch (e) {
            failed++;
            if (++inARow >= MAX_FAILURES_IN_A_ROW) {
              stopped = `stopped after ${MAX_FAILURES_IN_A_ROW} failures in a row: ${messageOf(e)}`;
              return;
            }
          }
        }
      }, o.lockWaitMs);
    } catch (e) {
      if (!(e instanceof StoreError)) throw e;
      stopped = e.message;
    }
    out(`removed ${removed} of ${total}`);
  }

  let left: number | undefined;
  if (stopped) {
    err(stopped);
    left = total - removed - kept;
  } else {
    // A delete that worked does not prove that nothing is left (an account can be listed twice): list again.
    // The listing can take minutes, so it runs outside the lock; the file is read under it, after any writer is done.
    try {
      const accounts = listKeyItems();
      const ids = withAuthLock(() => keyIdsInUse(), o.lockWaitMs);
      if (ids.exists) left = sortItems(accounts, ids).unused.length;
      else err("could not check what is left: credentials.json is gone");
    } catch (e) {
      if (!(e instanceof StoreError) && !(e instanceof KeyError)) throw e;
      err(`could not check what is left: ${e.message}`);
    }
  }
  out(`removed ${removed}, kept ${kept} (in use now), failed ${failed}, left ${left ?? "unknown"}`);
  return !stopped && left === 0 ? 0 : 1;
}

export function keychainDoctorCommand(rest: string[], o: KeychainDoctorOptions, out: Write, err: Write): number {
  if (rest.length) throw new Error(KEYCHAIN_DOCTOR_USAGE);
  let survey: KeychainSurvey;
  try {
    survey = surveyKeychain();
  } catch (e) {
    if (!(e instanceof KeyError)) throw e;
    err(e.message);
    return 1;
  }
  const { file, unused } = survey;
  out(`data folder: ${survey.home}`);
  out(`credentials.json: ${typeof file === "string" ? file : file.problem}`);
  out(`credential key items: ${survey.items}`);
  out(`in use: ${survey.inUse ?? "unknown"}`);
  out(`unused: ${unused?.length ?? "unknown"}`);
  out(`other (never removed): ${survey.other}`);
  if (!o.delete) return typeof file === "string" ? 0 : 1;
  if (file !== "found" || !unused) {
    err(REFUSED);
    return 1;
  }
  if (!unused.length) {
    out("nothing to remove");
    return 0;
  }
  return removeUnused(unused, o, out, err);
}
