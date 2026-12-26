import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { githubKey } from "../auth/repo-url.js";
import { writeAtomic } from "../engine/policy-store.js";
import type { LogEntry } from "../monitor/guard.js";
import { appendStoryLines, storyCounted, type StoryNote } from "../monitor/story-ledger.js";
import type { LockFn } from "./investigate.js";
import { isObject, isTime, productFaultsFile } from "./store.js";

/**
 * The accounting of the bug stories of product faults (#1844): every id and line is tied to one repository.
 *
 * A story whose ledger line could not be written is kept in the OWED file, `<name>.owed.json`, beside the fault record. It is its own file
 * because the stories file is rewritten whole by every older version, which would drop an obligation it does not know. An older version
 * never opens this file. Every change to it is made under the same lock as the fault record (the caller's `lock`), read again inside the lock.
 */

/** The hidden hash that finds the story of a fault again; also the id of its accounting line. */
export const faultHash = (repo: string, id: string): string => createHash("sha256").update(`${githubKey(repo)}|${id}`).digest("hex").slice(0, 24);

/** The id of a fault story in the story ledger: the same fault of another repository, or the same issue number there, has another one. */
export const faultAccountId = (repo: string, id: string): string => `pf-${faultHash(repo, id)}`;

/** The `story-made` line of a fault's story. */
export const faultAccountEntry = (f: { id: string; repo: string }, issue: number): LogEntry => ({
  event: "story-made", detector: "product-fault", fingerprint: f.id, repo: f.repo, issue, id: faultAccountId(f.repo, f.id),
});

/** A story the owed file holds: the repository, the issue and the time the story was made. */
export interface OwedEntry {
  repo: string;
  issue: number;
  at: string;
}

/** The owed file of a fault record (`product-faults.json` -> `product-faults.owed.json`). */
export const owedFileOf = (file: string): string => `${file.replace(/\.json$/, "")}.owed.json`;

/**
 * The owed stories by fault id. An empty map when there is no file; undefined when the file cannot be read (the caller holds the stories
 * then: the count is not known). Never throws.
 */
export function readOwed(file: string = productFaultsFile()): Map<string, OwedEntry> | undefined {
  let text: string;
  try {
    text = readFileSync(owedFileOf(file), "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? new Map() : undefined;
  }
  try {
    const v = JSON.parse(text) as unknown;
    if (!isObject(v) || v.version !== 1 || !isObject(v.owed)) return undefined;
    const map = new Map<string, OwedEntry>();
    for (const [id, e] of Object.entries(v.owed)) {
      if (!isObject(e) || typeof e.repo !== "string" || typeof e.issue !== "number" || !Number.isSafeInteger(e.issue) || e.issue < 1 || !isTime(e.at)) return undefined;
      map.set(id, { repo: e.repo, issue: e.issue, at: e.at });
    }
    return map;
  } catch {
    return undefined;
  }
}

/**
 * Changes the owed file: read again, changed, written atomically. Throws when the file cannot be read (it is not overwritten then) or
 * cannot be written. The caller holds the lock of the fault record.
 */
export function updateOwed(file: string, change: (owed: Map<string, OwedEntry>) => void): void {
  const owed = readOwed(file);
  if (owed === undefined) throw new Error("the owed story file cannot be read");
  change(owed);
  mkdirSync(dirname(owedFileOf(file)), { recursive: true, mode: 0o700 });
  writeAtomic(owedFileOf(file), `${JSON.stringify({ version: 1, owed: Object.fromEntries(owed) }, null, 2)}\n`);
}

/** The owed stories as notes for the count of the day (a Reporter counts them too). Undefined when the file cannot be read. */
export function owedStoryNotes(file: string = productFaultsFile()): StoryNote[] | undefined {
  const owed = readOwed(file);
  if (owed === undefined) return undefined;
  return [...owed.values()].map((o) => ({ repo: o.repo, issue: o.issue, at: o.at, detector: "product-fault" }));
}

/**
 * Writes the ledger lines that the owed file still holds (#1844). A line the ledger has already settles its entry without a write. The rest
 * are written in ONE batch under the ledger lock. An entry is cleared only when the LEDGER has the story (a log line never settles it), and
 * only while it is still the same entry, read again under the lock. Returns the stories still owed, for the day limit. Never throws.
 */
export function settleOwed(
  owed: ReadonlyMap<string, OwedEntry>,
  d: { lock: LockFn; file: string; ledger?: string; waitMs?: number; log: (m: string) => void },
): OwedStory[] {
  try {
    const items = [...owed].map(([id, o]) => ({ id, ...o }));
    if (!items.length) return [];
    const ledger = d.ledger ? { ledger: d.ledger } : {};
    const inLedger = items.map((o) => storyCounted({ repo: o.repo, issue: o.issue, id: faultAccountId(o.repo, o.id) }, ledger));
    const todo = items.filter((_, i) => !inLedger[i]);
    const wrote = todo.length === 0 || appendStoryLines(todo.map((o) => ({ e: faultAccountEntry(o, o.issue), at: new Date(o.at) })), { ...ledger, ...(d.waitMs !== undefined ? { waitMs: d.waitMs } : {}) });
    const settled = (i: number): boolean => inLedger[i] === true || wrote;
    items.forEach((o, i) => {
      if (settled(i)) clear(o, d);
    });
    return items.flatMap((o, i) => (settled(i) ? [] : [{ repo: o.repo, issue: o.issue, at: o.at }]));
  } catch (e) {
    d.log(`the owed bug stories could not be settled now: ${(e as Error).message}`);
    return [];
  }
}

/** A settled entry is removed, when it is still the same entry. A failed write is logged; the entry is settled again at a later check. */
function clear(o: OwedEntry & { id: string }, d: { lock: LockFn; file: string; log: (m: string) => void }): void {
  try {
    d.lock(() => updateOwed(d.file, (m) => {
      if (m.get(o.id)?.at === o.at) m.delete(o.id);
    }));
  } catch (e) {
    d.log(`the owed mark of a bug story could not be cleared now: ${(e as Error).message}`);
  }
}

export interface OwedStory {
  repo: string;
  issue: number;
  at: string;
}
