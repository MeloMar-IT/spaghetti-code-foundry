import { createHash, randomUUID } from "node:crypto";
import { existsSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { RepoSettings } from "./repo-settings.js";
import type { ReposNow } from "./sonar-switch.js";
import { StoreError, authLockHeld, dataHome, readJsonFile, writeJsonFile } from "./store.js";

/**
 * The signing settings of a repository (#1818): the SSH key that signs, whether signed commits are required, and the
 * public keys of the allowed signers. They are not in `repos.json`: that file's schema is strict, so an older version
 * could not read a field it does not know. `auth/repos.ts` merges them into the records on read and splits them out on
 * save. Runs do not use them yet. A missing file means "off"; a broken file is an error, never read as "off".
 */
export const SIGNER_TYPES = [
  "ssh-ed25519",
  "ssh-rsa",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "sk-ssh-ed25519@openssh.com",
  "sk-ecdsa-sha2-nistp256@openssh.com",
] as const;

/** The longest signer line (type, one space and the base64 blob). */
export const MAX_SIGNER = 8192;
/** At most this many signers per repository. */
export const MAX_SIGNERS = 50;

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const POINT_LENGTH: Record<string, number> = { nistp256: 65, nistp384: 97, nistp521: 133 };

/** The length-prefixed strings of an SSH blob; undefined when it is cut short or a length does not fit. */
function sshStrings(blob: Buffer): Buffer[] | undefined {
  const out: Buffer[] = [];
  let at = 0;
  while (at < blob.length) {
    if (at + 4 > blob.length) return undefined;
    const n = blob.readUInt32BE(at);
    at += 4;
    if (n > blob.length - at) return undefined;
    out.push(blob.subarray(at, at + n));
    at += n;
  }
  return out;
}

function validPoint(curve: Buffer | undefined, point: Buffer | undefined, name: string): boolean {
  if (!curve || !point || curve.toString("latin1") !== name) return false;
  return point.length === POINT_LENGTH[name] && point[0] === 0x04;
}

/** True when the strings of the blob have the shape of the key type. */
function shapeOk(type: string, s: Buffer[]): boolean {
  const nonEmpty = (b: Buffer | undefined) => b !== undefined && b.length > 0;
  switch (type) {
    case "ssh-ed25519":
      return s.length === 2 && s[1]?.length === 32;
    case "sk-ssh-ed25519@openssh.com":
      return s.length === 3 && s[1]?.length === 32 && nonEmpty(s[2]);
    case "ssh-rsa":
      return s.length === 3 && nonEmpty(s[1]) && nonEmpty(s[2]);
    case "sk-ecdsa-sha2-nistp256@openssh.com":
      return s.length === 4 && validPoint(s[1], s[2], "nistp256") && nonEmpty(s[3]);
    default: {
      if (!type.startsWith("ecdsa-sha2-")) return false;
      return s.length === 3 && validPoint(s[1], s[2], type.slice("ecdsa-sha2-".length));
    }
  }
}

/**
 * True for one SSH public key as `type base64` (no comment): a known type, canonical base64, a blob that walks cleanly as
 * length-prefixed strings with nothing left over, naming the same type, with the shape that type has.
 */
export function validSignerKey(key: unknown): boolean {
  if (typeof key !== "string" || key.length === 0 || key.length > MAX_SIGNER) return false;
  const parts = key.split(" ");
  const [type, text] = parts;
  if (parts.length !== 2 || !type || !text) return false;
  if (!(SIGNER_TYPES as readonly string[]).includes(type) || !BASE64.test(text)) return false;
  const blob = Buffer.from(text, "base64");
  if (blob.toString("base64") !== text) return false;
  const strings = sshStrings(blob);
  if (!strings || strings[0]?.toString("latin1") !== type) return false;
  return shapeOk(type, strings);
}

// ---- the entries and the file -----------------------------------------------------------------------

export interface SigningEntry {
  signing_key?: string;
  require_signed?: true;
  signers?: string[];
}
/** The entries by repository id. */
export type SigningMap = Record<string, SigningEntry>;

const EntrySchema = z
  .object({
    signing_key: z.uuid().optional(),
    require_signed: z.literal(true).optional(),
    signers: z.array(z.string().refine(validSignerKey)).max(MAX_SIGNERS).optional(),
  })
  .refine((e) => e.signing_key !== undefined || e.require_signed === true || (e.signers?.length ?? 0) > 0)
  .refine((e) => e.require_signed !== true || e.signing_key !== undefined);

// not strict: a field a later version adds must not stop this one
export const SigningFileSchema = z.object({ version: z.literal(1), repos: z.record(z.uuid(), EntrySchema) });
const FileSchema = SigningFileSchema;

export const signingPath = (): string => join(dataHome(), "repo-signing.json");

/** An entry with its keys in a fixed order, without empty parts. */
function tidy(e: SigningEntry): SigningEntry {
  return {
    ...(e.signing_key !== undefined ? { signing_key: e.signing_key } : {}),
    ...(e.require_signed === true ? { require_signed: true as const } : {}),
    ...(e.signers?.length ? { signers: [...e.signers] } : {}),
  };
}

const ids = (m: SigningMap): string[] => Object.keys(m).sort((a, b) => (a < b ? -1 : 1));

/** The entries; none without a file. A broken file is a StoreError. */
export function readSigning(): SigningMap {
  const file = readJsonFile(signingPath(), FileSchema, { version: 1 as const, repos: {} });
  const out: SigningMap = {};
  for (const id of ids(file.repos)) out[id] = tidy(file.repos[id] ?? {});
  return out;
}

export function sameSigning(a: SigningMap, b: SigningMap): boolean {
  const ka = ids(a);
  const kb = ids(b);
  return ka.length === kb.length && ka.every((id, i) => id === kb[i] && JSON.stringify(tidy(a[id] ?? {})) === JSON.stringify(tidy(b[id] ?? {})));
}

/** The entries with no empty ones, sorted by id. */
function entriesOf(map: SigningMap): SigningMap {
  const next: SigningMap = {};
  for (const id of ids(map)) {
    const e = tidy(map[id] ?? {});
    if (Object.keys(e).length) next[id] = e;
  }
  return next;
}

/** Writes the entries, only when they differ from the file's (no file is made for an empty map). Only inside withAuthLock. */
export function writeSigningLocked(map: SigningMap): void {
  const next = entriesOf(map);
  if (sameSigning(readSigning(), next)) return;
  if (!ids(next).length && !existsSync(signingPath())) return;
  writeJsonFile(signingPath(), { version: 1, repos: next });
}

/** The entries as the file's data (entries with their keys in a fixed order, sorted by id); undefined for an empty map. */
export function signingFileData(map: SigningMap): { version: 1; repos: SigningMap } | undefined {
  const repos: SigningMap = {};
  for (const id of ids(map)) {
    const e = tidy(map[id] ?? {});
    if (Object.keys(e).length) repos[id] = e;
  }
  return Object.keys(repos).length ? { version: 1, repos } : undefined;
}

/**
 * The stricter of the states, the first one first: signing on if any has it on, and only the signers that every state
 * allows (in the order of the first). That never brings back a removed signer, never adds one, and always fits MAX_SIGNERS.
 */
export function stricterSigning(...maps: SigningMap[]): SigningMap {
  const out: SigningMap = {};
  const all = [...new Set(maps.flatMap((m) => ids(m)))].sort((a, b) => (a < b ? -1 : 1));
  for (const id of all) {
    const es = maps.map((m) => m[id] ?? {});
    const signers = (es[0]?.signers ?? []).filter((s) => es.every((e) => e.signers?.includes(s) === true));
    const key = es.find((e) => e.signing_key !== undefined)?.signing_key;
    const required = es.some((e) => e.require_signed === true);
    out[id] = tidy({ ...(key !== undefined ? { signing_key: key } : {}), ...(required ? { require_signed: true as const } : {}), signers });
  }
  return out;
}

/** The sorted ids of the repositories whose allowed signers differ between the maps (compared as sets). */
export function signerConflicts(...maps: SigningMap[]): string[] {
  const all = [...new Set(maps.flatMap((m) => ids(m)))].sort((a, b) => (a < b ? -1 : 1));
  return all.filter((id) => {
    const sets = new Set(maps.map((m) => [...new Set(m[id]?.signers ?? [])].sort((a, b) => (a < b ? -1 : 1)).join("\n")));
    return sets.size > 1;
  });
}

// ---- the records ------------------------------------------------------------------------------------

const SIGNING_KEYS = ["signing_key", "require_signed", "signers"] as const;

/** True when the settings hold a signing field. */
export const hasSigning = (s?: RepoSettings): boolean => s !== undefined && SIGNING_KEYS.some((k) => k in s);

/** The settings without the signing fields; undefined when nothing is left (stored settings are never empty). */
export function withoutSigning(s?: RepoSettings): RepoSettings | undefined {
  if (!s) return undefined;
  const { signing_key: _k, require_signed: _r, signers: _s, ...rest } = s;
  return Object.keys(rest).length ? rest : undefined;
}

/** The entries of the records' settings, by repository id. */
export function signingOf(repos: readonly { id: string; settings?: RepoSettings }[]): SigningMap {
  const out: SigningMap = {};
  for (const r of repos) {
    const s = r.settings;
    if (!s) continue;
    const e = tidy({ signing_key: s.signing_key, require_signed: s.require_signed, signers: s.signers });
    if (Object.keys(e).length) out[r.id] = e;
  }
  return out;
}

// ---- the journal ------------------------------------------------------------------------------------

/**
 * An unfinished change of the signing settings. `auth/repos.ts` writes it before the first write of a save that changes
 * the signing file and one more of `repos.json` and the hold file, and removes it when the save ends. A stop in between
 * leaves it, and the files then tell whether the change happened (like the hold's record, #1620).
 */
export const signingPendingPath = (): string => join(dataHome(), "repo-signing.pending.json");
export const signingUnresolvedName = (id: string): string => `repo-signing.unresolved.${id}.json`;
export const signingUnresolvedPath = (id: string): string => join(dataHome(), signingUnresolvedName(id));

const Ids = z.array(z.string().min(1).max(100)).max(100_000);
const Sha = z.string().regex(/^[0-9a-f]{64}$/);
/** `kept`: the id of the file that holds the original record. `conflicts`: the repositories whose allowed signers differed. */
const DecidedSchema = z.object({ kept: z.string().regex(/^[0-9a-f-]{36}$/), conflicts: z.array(z.uuid()).max(100_000).optional() });
export type SigningDecided = z.infer<typeof DecidedSchema>;

export const PendingSigningSchema = z.object({
  version: z.literal(1),
  /** The entries before the save and the ones it ends with. */
  before: z.record(z.uuid(), EntrySchema),
  after: z.record(z.uuid(), EntrySchema),
  /** The SHA-256 of `repos.json` before the save, and of the text the save writes (equal: it is not written). */
  reposBefore: Sha,
  reposAfter: Sha,
  /** Which file `repos.json` was (identity, size and time), before the save and as the save writes it. */
  reposFileBefore: z.string().max(100),
  reposFileAfter: z.string().max(100).optional(),
  /** Only when the hold changes in the same save: its ids before (null: unreadable) and after. */
  holdBefore: Ids.nullable().optional(),
  holdAfter: Ids.optional(),
  /** Set only in a copy (export or backup): `repos.json` was still the file named for the save's start or end. */
  copyOf: z.enum(["before", "after"]).optional(),
  /** Set by a recovery that found no explanation: before and after are the entries to keep (see decideSigningPendingLocked). */
  decided: DecidedSchema.optional(),
});

export type PendingSigning = z.infer<typeof PendingSigningSchema>;

export function readSigningPending(): PendingSigning | undefined {
  return readJsonFile<PendingSigning | undefined>(signingPendingPath(), PendingSigningSchema, undefined);
}

export function writeSigningPendingLocked(p: PendingSigning): void {
  writeJsonFile(signingPendingPath(), p);
}

export function clearSigningPendingLocked(): void {
  if (!authLockHeld()) throw new Error("clearSigningPendingLocked must run inside withAuthLock");
  try {
    rmSync(signingPendingPath(), { force: true });
  } catch (e) {
    throw new StoreError("cannot-write", signingPendingPath(), `cannot be removed (${(e as NodeJS.ErrnoException).code ?? "error"})`);
  }
}

/**
 * Turns a record that the files do not explain into a decided one (#1826), before the signing file is written. First a copy
 * of the record is kept (its name comes from its content, so a second try makes no second copy), then the record is replaced
 * in one write. The decided record has the entries to keep as its before and its after, so a restart, an import and an
 * older version (which does not know `decided`) all settle it without bringing back a removed signer.
 */
export function decideSigningPendingLocked(p: PendingSigning, settled: SigningSettled): SigningDecided {
  const hex = createHash("sha256").update(JSON.stringify(p)).digest("hex");
  const id = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join("-");
  if (!existsSync(signingUnresolvedPath(id))) writeJsonFile(signingUnresolvedPath(id), p);
  const decided: SigningDecided = { kept: id, ...(settled.conflicts ? { conflicts: settled.conflicts } : {}) };
  const map = entriesOf(settled.map);
  writeSigningPendingLocked({ version: 1, before: map, after: map, reposBefore: p.reposBefore, reposAfter: p.reposBefore, reposFileBefore: p.reposFileBefore, decided });
  return decided;
}

/** Moves the record to a new name, never over an earlier one; returns that file name. */
export function setAsideSigningPendingLocked(): string {
  if (!authLockHeld()) throw new Error("setAsideSigningPendingLocked must run inside withAuthLock");
  const id = randomUUID();
  try {
    renameSync(signingPendingPath(), signingUnresolvedPath(id));
  } catch (e) {
    throw new StoreError("cannot-write", signingPendingPath(), `cannot be moved (${(e as NodeJS.ErrnoException).code ?? "error"})`);
  }
  return signingUnresolvedName(id);
}

/** `waiting`: `repos.json` cannot be read now, so the record stays. `left`: the files prove nothing. */
export type SigningOutcome = "completed" | "undone" | "left" | "waiting";

export interface SigningSettled {
  outcome: SigningOutcome;
  /** The entries to use: for `left`, the stricter of before, after and now. */
  map: SigningMap;
  /** The hold ids to use; only when the record covers the hold, and then not for `left` and `waiting`. */
  hold?: Set<string>;
  /** The repositories whose allowed signers differ between the states; only for `left`, and only when there are any. */
  conflicts?: string[];
}

/** What a left-over record means, from the signing file and `repos.json` now (undefined: unreadable). */
export function settlePendingSigning(p: PendingSigning, current: SigningMap, repos: ReposNow | undefined): SigningSettled {
  const covers = p.holdAfter !== undefined;
  const completed = (): SigningSettled => ({ outcome: "completed", map: p.after, ...(covers ? { hold: new Set(p.holdAfter) } : {}) });
  const undone = (): SigningSettled => ({ outcome: "undone", map: p.before, ...(covers ? { hold: new Set(p.holdBefore ?? []) } : {}) });
  // an earlier recovery decided this record: the same answer again, whatever it had written when it stopped
  if (p.decided) {
    const { conflicts } = p.decided;
    return { outcome: "left", map: stricterSigning(current, p.after), ...(conflicts?.length ? { conflicts } : {}) };
  }
  const left = (outcome: "left" | "waiting"): SigningSettled => {
    if (outcome !== "left") return { outcome, map: current };
    const conflicts = signerConflicts(current, p.before, p.after);
    return { outcome, map: stricterSigning(current, p.before, p.after), ...(conflicts.length ? { conflicts } : {}) };
  };
  if (sameSigning(current, p.after)) {
    // the signing file is the last write of a change that leaves `repos.json` alone
    if (p.reposBefore === p.reposAfter) return completed();
    if (repos === undefined) return left("waiting");
    if (repos.sha === p.reposAfter && repos.file === p.reposFileAfter) return completed();
    return repos.sha === p.reposBefore && repos.file === p.reposFileBefore ? undone() : left("left");
  }
  return sameSigning(current, p.before) ? undone() : left("left");
}
