// The health faults that must open but are not written yet (#1800), kept on disk so a restart does not lose an outage whose write failed.
// Written before the fault itself (write-ahead) and emptied once the fault is written. Only the health sweep of this process writes it.
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { dataHome } from "../auth/store.js";
import { writeAtomic } from "../engine/policy-store.js";

export interface PendingOpen {
  repo: string;
  url: string;
  reason: string;
  /** When the outage became owed (ISO time). */
  at: string;
}

export interface PendingJournal {
  /** What an earlier run left. A missing or damaged file is empty. Other read errors throw. */
  load(): PendingOpen[];
  /** Makes the file hold exactly `list` (no file for an empty list). Writes nothing when it is already so. Throws when the write fails. */
  save(list: readonly PendingOpen[]): void;
}

const MAX_PENDING = 500;
export const pendingFile = (): string => join(dataHome(), "product-health-pending.json");

const text = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;

function parse(raw: string): PendingOpen[] {
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    return [];
  }
  if (typeof j !== "object" || j === null || (j as { version?: unknown }).version !== 1) return [];
  const list = (j as { pending?: unknown }).pending;
  if (!Array.isArray(list)) return [];
  const out: PendingOpen[] = [];
  for (const e of list.slice(0, MAX_PENDING) as unknown[]) {
    if (typeof e !== "object" || e === null) continue;
    const { repo, url, reason, at } = e as Record<string, unknown>;
    // "owner/name" is 100 + 1 + 100 characters at most (the pattern of config.yaml)
    if (text(repo, 201) && text(url, 2048) && text(reason, 300) && text(at, 40) && !Number.isNaN(Date.parse(at))) out.push({ repo, url, reason, at });
  }
  return out;
}

export function fileJournal(file: () => string = pendingFile): PendingJournal {
  let last: string | undefined;
  return {
    load() {
      let raw: string;
      try {
        raw = readFileSync(file(), "utf8");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") {
          last = "[]";
          return [];
        }
        throw e;
      }
      const list = parse(raw);
      last = JSON.stringify(list);
      return list;
    },
    save(list) {
      const s = JSON.stringify(list);
      if (s === last) return;
      if (list.length === 0) rmSync(file(), { force: true });
      else {
        mkdirSync(dirname(file()), { recursive: true, mode: 0o700 });
        writeAtomic(file(), JSON.stringify({ version: 1, pending: list }, null, 2) + "\n");
      }
      last = s;
    },
  };
}
