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
import {
  PendingSigningSchema,
  SigningFileSchema,
  settlePendingSigning,
  signingFileData,
  signingUnresolvedName,
  type PendingSigning,
  type SigningMap,
} from "../auth/signing-settings.js";
import { jsonFileText } from "../auth/store.js";

const HOLD = "sonar-hold.json";
const PENDING = "sonar-hold.pending.json";
const SIGNING = "repo-signing.json";
const SIGNING_PENDING = "repo-signing.pending.json";

/** The files of a bundle that are held back until all of them were read. */
export const HOLD_FILES: ReadonlySet<string> = new Set([HOLD, PENDING]);
/** The signing settings and their record (#1818), held back the same way. */
export const SIGNING_FILES: ReadonlySet<string> = new Set([SIGNING, SIGNING_PENDING]);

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

/** The record as a copy takes it, for the signing settings (#1818): the same mark as the hold's. */
export function markCopiedSigning(bytes: Buffer, repos: { sha: string; stamp: string }): Buffer | undefined {
  const r = PendingSigningSchema.safeParse(parsed(bytes));
  if (!r.success) return undefined;
  const p = r.data;
  const is = (sha: string, file: string | undefined) => repos.sha === sha && repos.stamp === file;
  const copyOf = is(p.reposAfter, p.reposFileAfter) ? "after" : is(p.reposBefore, p.reposFileBefore) ? "before" : undefined;
  return copyOf && Buffer.from(jsonFileText({ ...p, copyOf }));
}

/** The two records of an unfinished change that a copy marks, by file name. */
const MARKERS: readonly (readonly [string, typeof markCopiedHold])[] = [
  [PENDING, markCopiedHold],
  [SIGNING_PENDING, markCopiedSigning],
];

/** The export: marks the hashed pending records. A file that changed since is left to the export's own check. */
export async function markHoldSource(home: string, sources: HashedFile[]): Promise<void> {
  const repos = sources.find((s) => s.path === REPOS);
  if (!repos) return;
  for (const [name, mark] of MARKERS) {
    const record = sources.find((s) => s.path === name);
    if (!record) continue;
    const bytes = await readFile(join(home, name)).catch(() => undefined);
    if (!bytes || sha256(bytes) !== record.sha256) continue;
    const replaced = mark(bytes, { sha: repos.sha256, stamp: `${repos.ino}:${repos.fullSize}:${repos.mtimeMs}` });
    if (replaced) Object.assign(record, { replaced, size: replaced.length, sha256: sha256(replaced) });
  }
}

/** The backup: marks the records in the snapshot `to`. `copied`: the stamp of `repos.json` in `home` when it was copied. */
export async function markHoldSnapshot(home: string, to: string, copied: string | undefined): Promise<void> {
  const repos = await readFile(join(to, REPOS)).catch(() => undefined);
  const source = await lstat(join(home, REPOS)).catch(() => undefined);
  if (!repos || !source) return;
  const stamp = `${source.ino}:${source.size}:${source.mtimeMs}`;
  // the file in the data folder is still the one that was copied
  if (!copied?.startsWith(`${stamp}:`)) return;
  for (const [name, mark] of MARKERS) {
    const file = join(to, name);
    const bytes = await readFile(file).catch(() => undefined);
    if (!bytes) continue;
    const marked = mark(bytes, { sha: sha256(repos), stamp });
    if (!marked) continue;
    const st = await lstat(file);
    await writeFile(file, marked);
    await utimes(file, st.atime, st.mtime);
  }
}

/** What an import does with the signing settings of a bundle (#1818). */
export interface CopiedSigning extends CopiedHold {
  /** The hold file to use instead of the bundle's, when the record covered the hold; `none`: write no hold file. */
  hold?: CopiedFile | "none";
}

/**
 * Settles an unfinished change of the signing settings in a bundle, like `settleCopiedHold`. The record may cover the hold
 * file too. A record the files do not explain is kept under its own name, and the stricter state is written (never a
 * half applied "off").
 */
export function settleCopiedSigning(files: ReadonlyMap<string, CopiedFile>, holdFile: CopiedFile | undefined, reposSha: string | undefined, o: { id: string; now: number }): CopiedSigning {
  const signing = files.get(SIGNING);
  const pending = files.get(SIGNING_PENDING);
  const kept = signing ? [signing] : [];
  if (!pending) return { outcome: "none", files: kept };

  const entries = (): SigningMap | undefined => {
    if (!signing) return {};
    const r = SigningFileSchema.safeParse(parsed(signing.bytes));
    return r.success ? r.data.repos : undefined;
  };
  const fileOf = (map: SigningMap): CopiedFile[] => {
    const data = signingFileData(map);
    if (!data) return [];
    return [{ path: SIGNING, bytes: Buffer.from(jsonFileText(data)), mode: signing?.mode ?? 0o600, mtime: Math.trunc(o.now / 1000) }];
  };
  const setAside = (outcome: "left" | "broken", map: SigningMap | undefined, conflicts?: string[]): CopiedSigning => {
    const path = signingUnresolvedName(o.id);
    const note = conflicts?.length ? "; the allowed signers did not agree, so only the signers in every state were kept" : "";
    return {
      outcome,
      files: [...(map ? fileOf(map) : kept), { ...pending, path }],
      check: `an unfinished change of the signing settings in the bundle did not match its files; it is kept as ${path}${note}`,
    };
  };

  const record = PendingSigningSchema.safeParse(parsed(pending.bytes));
  const current = entries();
  if (!record.success) return setAside("broken", undefined);
  const p: PendingSigning = record.data;
  if (!current) return setAside("left", undefined);
  const named = p.copyOf === "after" ? p.reposFileAfter : p.copyOf === "before" ? p.reposFileBefore : undefined;
  const s = settlePendingSigning(p, current, { sha: reposSha ?? sha256(""), file: named ?? "not known" });
  if (s.outcome !== "completed" && s.outcome !== "undone") return setAside("left", s.map, s.conflicts);

  const out: CopiedSigning = { outcome: s.outcome, files: fileOf(s.map) };
  if (s.hold) {
    const on = [...s.hold].sort((a, b) => (a < b ? -1 : 1));
    out.hold = !on.length && !holdFile ? "none" : { path: HOLD, bytes: Buffer.from(jsonFileText({ version: 1, on })), mode: holdFile?.mode ?? 0o600, mtime: Math.trunc(o.now / 1000) };
  }
  return out;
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
