import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { prepareAuditLocked, type AuditEvent } from "./audit.js";
import { newToken, sessionId } from "./sessions.js";
import { dataHome, readJsonFile, withAuthLock, writeJsonFile, type StoreError } from "./store.js";
import { listUsers, type User } from "./users.js";

// ---- TOTP (RFC 6238) and base32 (RFC 4648), built only with node:crypto ----------------------------

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** Base32 without padding. */
export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32.charAt((value >>> (bits - 5)) & 31);
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += B32.charAt((value << (5 - bits)) & 31);
  return out;
}

/** Decodes upper-case base32 without padding; anything else gives undefined. */
export function base32Decode(s: string): Buffer | undefined {
  if (!/^[A-Z2-7]*$/.test(s)) return undefined;
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of s) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
    value &= (1 << bits) - 1;
  }
  return Buffer.from(bytes);
}

export type TotpAlgo = "sha1" | "sha256" | "sha512";

/** RFC 4226: HMAC, dynamic truncation, `digits` digits. */
export function hotp(key: Buffer, counter: number, digits = 6, algo: TotpAlgo = "sha1"): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac(algo, key).update(msg).digest();
  const offset = h.readUInt8(h.length - 1) & 0xf;
  const bin = h.readUInt32BE(offset) & 0x7fffffff;
  return String(bin % 10 ** digits).padStart(digits, "0");
}

export const TOTP_PERIOD_S = 30;
export const totpStep = (timeMs: number): number => Math.floor(timeMs / 1000 / TOTP_PERIOD_S);
export function totp(key: Buffer, timeMs: number, digits = 6, algo: TotpAlgo = "sha1"): string {
  return hotp(key, totpStep(timeMs), digits, algo);
}

const same = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** The matched step among current-1..current+1 that is later than `lastStep`, for a 6-digit code; else undefined. */
export function matchTotp(secret: string, code: string, timeMs: number, lastStep = -1): number | undefined {
  const key = base32Decode(secret);
  if (!key || !/^\d{6}$/.test(code)) return undefined;
  const now = totpStep(timeMs);
  let found: number | undefined;
  for (const step of [now - 1, now, now + 1]) {
    if (step < 0) continue;
    const ok = same(hotp(key, step), code); // all three are computed: the time does not tell which one fits
    if (ok && step > lastStep && found === undefined) found = step;
  }
  return found;
}

export const newTotpSecret = (): string => base32Encode(randomBytes(20));

const ISSUER = "Spaghetti Code Foundry";
export function otpauthUri(secret: string, account: string): string {
  return `otpauth://totp/${encodeURIComponent(ISSUER)}:${encodeURIComponent(account)}?secret=${secret}&issuer=${encodeURIComponent(ISSUER)}&algorithm=SHA1&digits=6&period=${TOTP_PERIOD_S}`;
}

// ---- the store -------------------------------------------------------------------------------------

/**
 * The second factors of local accounts (#1704), in `second-factors.json` and not in `users.json`, like `reset-links.json`:
 * an older build ignores the file, so it keeps working with the second factor silently off. This holds after a rollback
 * and for an older instance that runs on the same data folder beside this one: it signs in with the password alone,
 * so the second factor is not enforced there, even while a newer instance enforces it.
 */
export const secondFactorsPath = () => join(dataHome(), "second-factors.json");

const HEX64 = /^[0-9a-f]{64}$/;
const Factor = z
  .object({
    userId: z.uuid(),
    secret: z.string().regex(/^[A-Z2-7]{32}$/),
    created: z.iso.datetime(),
    lastStep: z.number().int().min(0),
    recovery: z.array(z.string().regex(HEX64)).max(10),
  })
  .strict();
const Pending = z.object({ userId: z.uuid(), secret: z.string().regex(/^[A-Z2-7]{32}$/), expires: z.iso.datetime() }).strict();
const FileSchema = z.object({ version: z.literal(1), required: z.boolean(), factors: z.array(Factor), pending: z.array(Pending) }).strict();
type FactorsFile = z.infer<typeof FileSchema>;
type Factor = z.infer<typeof Factor>;

const EMPTY: FactorsFile = { version: 1, required: false, factors: [], pending: [] };
const readFile = (): FactorsFile => readJsonFile(secondFactorsPath(), FileSchema, EMPTY);

export class SecondFactorError extends Error {
  constructor(
    readonly code: "on" | "off" | "required" | "gone",
    message: string,
  ) {
    super(message);
    this.name = "SecondFactorError";
  }
}

export const RECOVERY_CODES = 10;
export const ENROL_TTL_MS = 10 * 60 * 1000;
const REQUIRED_TARGET = "second-factor-required";

export const secondFactorRequired = (): boolean => readFile().required;
/** The ids of the accounts with a second factor. A file that cannot be read is a StoreError. */
export const secondFactorUsers = (): Set<string> => new Set(readFile().factors.map((f) => f.userId));
export function secondFactorStatus(userId: string): { on: boolean; recoveryLeft: number; required: boolean } {
  const file = readFile();
  const f = file.factors.find((x) => x.userId === userId);
  return { on: f !== undefined, recoveryLeft: f?.recovery.length ?? 0, required: file.required };
}

/** "code" with a factor; "enroll" when required for a local person account without one; else undefined. */
export function secondStepOf(user: Pick<User, "id" | "source" | "kind">): "code" | "enroll" | undefined {
  if (user.source === "provider" || user.kind === "service") return undefined;
  const file = readFile();
  if (file.factors.some((f) => f.userId === user.id)) return "code";
  return file.required ? "enroll" : undefined;
}

/** The account exists, is active, and has the checked hash when one is given. Reads the accounts file. */
function accountFits(userId: string, verifiedHash?: string): boolean {
  const u = listUsers().find((x) => x.id === userId);
  if (!u || u.status !== "active") return false;
  return verifiedHash === undefined || u.passwordHash === verifiedHash;
}

/** Drops what belongs to deleted accounts and pending set-ups that ran out. */
function pruned(file: FactorsFile, now: number): FactorsFile {
  const ids = new Set(listUsers().map((u) => u.id));
  return {
    ...file,
    factors: file.factors.filter((f) => ids.has(f.userId)),
    pending: file.pending.filter((p) => ids.has(p.userId) && Date.parse(p.expires) > now),
  };
}

/** The audit line first, then the file: a log that cannot be written stops the change. Only inside withAuthLock. */
function commitLocked(by: string, event: AuditEvent | undefined, file: FactorsFile, now = Date.now()): void {
  const next = pruned(file, now);
  const log = event ? prepareAuditLocked(by, event) : undefined;
  try {
    log?.write();
    writeJsonFile(secondFactorsPath(), next);
  } finally {
    log?.close();
  }
}

const hashCode = (normal: string) => createHash("sha256").update(normal).digest("hex");
const normalCode = (code: string) => code.trim().toUpperCase().replace(/[-\s]/g, "");
const RECOVERY_RE = /^[A-Z2-7]{10}$/;

function newCodes(): { shown: string[]; hashes: string[] } {
  const seen = new Set<string>();
  while (seen.size < RECOVERY_CODES) seen.add(base32Encode(randomBytes(7)).slice(0, 10));
  const plain = [...seen];
  return { shown: plain.map((c) => `${c.slice(0, 5)}-${c.slice(5)}`), hashes: plain.map(hashCode) };
}

type Fit = { kind: "totp"; step: number } | { kind: "recovery"; index: number };

function fitOf(f: Factor, code: string, now: number): Fit | undefined {
  if (typeof code !== "string" || code.length > 64) return undefined;
  const step = matchTotp(f.secret, code.replace(/\s/g, ""), now, f.lastStep);
  if (step !== undefined) return { kind: "totp", step };
  const normal = normalCode(code);
  if (!RECOVERY_RE.test(normal)) return undefined;
  const hash = hashCode(normal);
  let index = -1;
  f.recovery.forEach((h, i) => {
    if (same(h, hash) && index < 0) index = i; // every hash is compared
  });
  return index >= 0 ? { kind: "recovery", index } : undefined;
}

/** Starts a set-up and returns the new key. Replaces a set-up that was pending. Throws `on` when the factor is on already. */
export function startEnrollment(userId: string, now = Date.now()): { secret: string } {
  return withAuthLock(() => {
    if (!accountFits(userId)) throw new SecondFactorError("gone", "no such active account");
    const file = readFile();
    if (file.factors.some((f) => f.userId === userId)) throw new SecondFactorError("on", "the second factor is on already");
    const secret = newTotpSecret();
    const pending = [...file.pending.filter((p) => p.userId !== userId), { userId, secret, expires: new Date(now + ENROL_TTL_MS).toISOString() }];
    commitLocked(userId, undefined, { ...file, pending }, now);
    return { secret };
  });
}

const pendingOf = (file: FactorsFile, userId: string, now: number) => file.pending.find((p) => p.userId === userId && Date.parse(p.expires) > now);

/** Read-only: does the code fit the pending set-up? */
export function enrollmentCodeFits(userId: string, code: string, now = Date.now()): boolean {
  const p = pendingOf(readFile(), userId, now);
  return p !== undefined && matchTotp(p.secret, typeof code === "string" ? code.replace(/\s/g, "") : "", now) !== undefined;
}

/**
 * Turns the factor on when the code fits the pending set-up. Gives the recovery codes (shown once), or undefined when the
 * account changed, the set-up ran out or the code is wrong; then nothing changes.
 */
export function confirmEnrollment(
  userId: string,
  code: string,
  by: string,
  verifiedHash?: string,
  now = Date.now(),
  onUnlockFailed?: (e: StoreError) => void,
): { recoveryCodes: string[] } | undefined {
  return withAuthLock(
    () => {
      if (!accountFits(userId, verifiedHash)) return undefined;
      const file = readFile();
      if (file.factors.some((f) => f.userId === userId)) return undefined;
      const p = pendingOf(file, userId, now);
      const step = p && matchTotp(p.secret, typeof code === "string" ? code.replace(/\s/g, "") : "", now);
      if (!p || step === undefined) return undefined;
      const { shown, hashes } = newCodes();
      const factor: Factor = { userId, secret: p.secret, created: new Date(now).toISOString(), lastStep: step, recovery: hashes };
      commitLocked(by, { action: "second-factor-on", result: "ok", userId }, { ...file, factors: [...file.factors, factor], pending: file.pending.filter((x) => x.userId !== userId) }, now);
      return { recoveryCodes: shown };
    },
    undefined,
    onUnlockFailed,
  );
}

/** Read-only: does the code fit the account's factor (a TOTP code of a new step, or a recovery code)? */
export function secondFactorCodeFits(userId: string, code: string, now = Date.now()): "totp" | "recovery" | undefined {
  const f = readFile().factors.find((x) => x.userId === userId);
  return f ? fitOf(f, code, now)?.kind : undefined;
}

/**
 * Uses the code up under the lock: checks the account (and the hash) and the code again, then moves `lastStep` or removes
 * the recovery code. Writes no audit line (the sign-in line comes from startSession). Returns undefined when nothing fits.
 */
export function useSecondFactorCode(
  userId: string,
  code: string,
  verifiedHash: string,
  now = Date.now(),
  onUnlockFailed?: (e: StoreError) => void,
): { kind: "totp" | "recovery"; recoveryLeft: number } | undefined {
  return withAuthLock(
    () => {
      if (!accountFits(userId, verifiedHash)) return undefined;
      const file = readFile();
      const f = file.factors.find((x) => x.userId === userId);
      const fit = f && fitOf(f, code, now);
      if (!f || !fit) return undefined;
      const next: Factor = fit.kind === "totp" ? { ...f, lastStep: fit.step } : { ...f, recovery: f.recovery.filter((_, i) => i !== fit.index) };
      commitLocked(userId, undefined, { ...file, factors: file.factors.map((x) => (x === f ? next : x)) }, now);
      return { kind: fit.kind, recoveryLeft: next.recovery.length };
    },
    undefined,
    onUnlockFailed,
  );
}

/** Turns the factor off with a right code. Throws `off` / `required`; false is a wrong code. */
export function disableSecondFactor(userId: string, code: string, now = Date.now()): boolean {
  return withAuthLock(() => {
    if (!accountFits(userId)) throw new SecondFactorError("gone", "no such active account");
    const file = readFile();
    const f = file.factors.find((x) => x.userId === userId);
    if (!f) throw new SecondFactorError("off", "the second factor is not on");
    if (file.required) throw new SecondFactorError("required", "an admin requires a second factor");
    if (!fitOf(f, code, now)) return false;
    commitLocked(userId, { action: "second-factor-off", result: "ok", userId }, { ...file, factors: file.factors.filter((x) => x !== f), pending: file.pending.filter((p) => p.userId !== userId) }, now);
    return true;
  });
}

/** Replaces all recovery codes; the new ones are shown once. Throws `off` when the factor is not on. */
export function newRecoveryCodes(userId: string): string[] {
  return withAuthLock(() => {
    if (!accountFits(userId)) throw new SecondFactorError("gone", "no such active account");
    const file = readFile();
    const f = file.factors.find((x) => x.userId === userId);
    if (!f) throw new SecondFactorError("off", "the second factor is not on");
    const { shown, hashes } = newCodes();
    commitLocked(userId, { action: "second-factor-codes", result: "ok", userId }, { ...file, factors: file.factors.map((x) => (x === f ? { ...f, recovery: hashes } : x)) });
    return shown;
  });
}

/** An admin takes a person's second factor away. False when there is none. */
export function resetSecondFactor(userId: string, by: string): boolean {
  return withAuthLock(() => {
    const file = readFile();
    if (!file.factors.some((f) => f.userId === userId)) return false;
    commitLocked(by, { action: "second-factor-reset", result: "ok", userId }, { ...file, factors: file.factors.filter((f) => f.userId !== userId), pending: file.pending.filter((p) => p.userId !== userId) });
    return true;
  });
}

/** Turns the requirement on or off. False when it was that already. */
export function setSecondFactorRequired(required: boolean, by: string): boolean {
  return withAuthLock(() => {
    const file = readFile();
    if (file.required === required) return false;
    commitLocked(by, { action: "settings-change", result: "ok", target: REQUIRED_TARGET, detail: `${file.required ? "on" : "off"} -> ${required ? "on" : "off"}` }, { ...file, required });
    return true;
  });
}

// ---- sign-in challenges (in memory) ---------------------------------------------------------------

export const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const CHALLENGE_CAP = 1000;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export interface Challenge {
  userId: string;
  email: string;
  verifiedHash: string;
  breakGlass: boolean;
  mode: "code" | "enroll";
  /** The session id the browser came with; dropped only after the code is used up. */
  replaces?: string | undefined;
  passwordTry: { giveBack(): void };
  expires: number;
}
export interface ChallengeOptions {
  now?: (() => number) | undefined;
  cap?: number | undefined;
}

/** The sign-in steps waiting for a code. Only in memory: a restart asks for the password again. */
export class SignInChallenges {
  private readonly items = new Map<string, Challenge>();
  private readonly now: () => number;
  private readonly cap: number;

  constructor(opts?: ChallengeOptions) {
    this.now = opts?.now ?? Date.now;
    this.cap = opts?.cap ?? CHALLENGE_CAP;
  }

  add(c: Omit<Challenge, "expires">): string {
    const t = this.now();
    if (this.items.size >= this.cap) {
      for (const [k, v] of this.items) if (v.expires <= t) this.items.delete(k);
      while (this.items.size >= this.cap) {
        const oldest = this.items.keys().next();
        if (oldest.done) break;
        this.items.delete(oldest.value);
      }
    }
    const token = newToken();
    this.items.set(sessionId(token), { ...c, expires: t + CHALLENGE_TTL_MS });
    return token;
  }

  find(token: unknown): Challenge | undefined {
    if (typeof token !== "string" || !TOKEN_RE.test(token)) return undefined;
    const key = sessionId(token);
    const c = this.items.get(key);
    if (!c) return undefined;
    if (c.expires <= this.now()) {
      this.items.delete(key);
      return undefined;
    }
    return c;
  }

  drop(token: unknown): void {
    if (typeof token === "string" && TOKEN_RE.test(token)) this.items.delete(sessionId(token));
  }
}
