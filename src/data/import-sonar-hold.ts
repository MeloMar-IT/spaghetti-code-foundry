/**
 * An unfinished change of the release hold in a bundle (#1663). It is settled during the import, from the bundle's own
 * files and before `repos.json` gets new paths: in the new folder the text and the file would no longer match the record.
 * A copy has another identity than the file, so the export (and the backup snapshot) marks the record while it can still
 * see that `repos.json` is the file the record names. Without the mark, a half written change is not finished or undone.
 */
import { createHash } from "node:crypto";
import { lstat, readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HoldSchema, PendingSchema, settlePendingHold, sonarHoldUnresolvedName, type PendingHold } from "../auth/sonar-switch.js";
import { jsonFileText } from "../auth/store.js";

const HOLD = "sonar-hold.json";
const PENDING = "sonar-hold.pending.json";

/** The files of a bundle that are held back until all of them were read. */
export const HOLD_FILES: ReadonlySet<string> = new Set([HOLD, PENDING]);

export interface CopiedFile {
  path: string;
  bytes: Buffer;
  mode: number;
  /** In seconds. */
  mtime: number;
}

export type CopiedOutcome = "none" | "completed" | "undone" | "left" | "broken";

export interface CopiedHold {
  outcome: CopiedOutcome;
  /** What to write into the new folder for the two files. */
  files: CopiedFile[];
  /** A line for the person to check by hand. */
  check?: string;
}

function parsed(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    return undefined;
  }
}

/** The ids of the bundle's hold file; none without one, undefined when it cannot be read. */
function idsOf(hold: CopiedFile | undefined): Set<string> | undefined {
  if (!hold) return new Set();
  const r = HoldSchema.safeParse(parsed(hold.bytes));
  return r.success ? new Set(r.data.on) : undefined;
}

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const REPOS = "repos.json";

/**
 * The record as a copy takes it, marked when `repos.json` (its SHA-256, and `stamp`: identity, size and time) is the file
 * it names. Undefined: the record is taken as it is.
 */
export function markCopiedHold(bytes: Buffer, repos: { sha: string; stamp: string }): Buffer | undefined {
  const r = PendingSchema.safeParse(parsed(bytes));
  if (!r.success) return undefined;
  const p = r.data;
  const is = (sha: string, file: string | undefined) => repos.sha === sha && repos.stamp === file;
  const copyOf = is(p.reposAfter, p.reposFileAfter) ? "after" : is(p.reposBefore, p.reposFileBefore) ? "before" : undefined;
  return copyOf && Buffer.from(jsonFileText({ ...p, copyOf }));
}

/** A file the export has hashed; `replaced` goes into the bundle instead of its bytes. */
export interface HashedFile {
  path: string;
  size: number;
  sha256: string;
  ino: number;
  fullSize: number;
  mtimeMs: number;
  replaced?: Buffer;
}

/** The export: marks the hashed pending record. A file that changed since is left to the export's own check. */
export async function markHoldSource(home: string, sources: HashedFile[]): Promise<void> {
  const record = sources.find((s) => s.path === PENDING);
  const repos = sources.find((s) => s.path === REPOS);
  if (!record || !repos) return;
  const bytes = await readFile(join(home, PENDING)).catch(() => undefined);
  if (!bytes || sha256(bytes) !== record.sha256) return;
  const replaced = markCopiedHold(bytes, { sha: repos.sha256, stamp: `${repos.ino}:${repos.fullSize}:${repos.mtimeMs}` });
  if (replaced) Object.assign(record, { replaced, size: replaced.length, sha256: sha256(replaced) });
}

/** The backup: marks the record in the snapshot `to`. `copied`: the stamp of `repos.json` in `home` when it was copied. */
export async function markHoldSnapshot(home: string, to: string, copied: string | undefined): Promise<void> {
  const file = join(to, PENDING);
  const bytes = await readFile(file).catch(() => undefined);
  const repos = await readFile(join(to, REPOS)).catch(() => undefined);
  const source = await lstat(join(home, REPOS)).catch(() => undefined);
  if (!bytes || !repos || !source) return;
  const stamp = `${source.ino}:${source.size}:${source.mtimeMs}`;
  // the file in the data folder is still the one that was copied
  if (!copied?.startsWith(`${stamp}:`)) return;
  const marked = markCopiedHold(bytes, { sha: sha256(repos), stamp });
  if (!marked) return;
  const st = await lstat(file);
  await writeFile(file, marked);
  await utimes(file, st.atime, st.mtime);
}

/** `reposSha`: the SHA-256 of `repos.json` as the bundle has it; undefined when it has none. */
export function settleCopiedHold(files: ReadonlyMap<string, CopiedFile>, reposSha: string | undefined, o: { id: string; now: number }): CopiedHold {
  const hold = files.get(HOLD);
  const pending = files.get(PENDING);
  const kept = hold ? [hold] : [];
  if (!pending) return { outcome: "none", files: kept };

  const setAside = (outcome: "left" | "broken"): CopiedHold => {
    const path = sonarHoldUnresolvedName(o.id);
    return {
      outcome,
      files: [...kept, { ...pending, path }],
      check: `an unfinished change of the release hold in the bundle did not match its files; it is kept as ${path}`,
    };
  };

  const record = PendingSchema.safeParse(parsed(pending.bytes));
  if (!record.success) return setAside("broken");
  const p: PendingHold = record.data;
  // only the export saw the file's identity: without its mark no file of the record matches
  const named = p.copyOf === "after" ? p.reposFileAfter : p.copyOf === "before" ? p.reposFileBefore : undefined;
  const { outcome, ids } = settlePendingHold(p, idsOf(hold), { sha: reposSha ?? sha256(""), file: named ?? "not known" });
  if (outcome !== "completed" && outcome !== "undone") return setAside("left");

  const on = [...(ids ?? [])].sort((a, b) => (a < b ? -1 : 1));
  if (!on.length && !hold) return { outcome, files: [] };
  const bytes = Buffer.from(jsonFileText({ version: 1, on }));
  return { outcome, files: [{ path: HOLD, bytes, mode: hold?.mode ?? 0o600, mtime: Math.trunc(o.now / 1000) }] };
}
