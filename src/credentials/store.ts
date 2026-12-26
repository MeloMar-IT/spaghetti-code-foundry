import { AsyncLocalStorage } from "node:async_hooks";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { authLockHeld, dataHome, readJsonFile, withAuthLock, writeJsonFile } from "../auth/store.js";
import { getUser } from "../auth/users.js";
import { KEYCHAIN_SERVICE, KeyError, addKey, deleteKey, findKey, findKeyAsync, secretBackend } from "./keychain.js";
import { checkSecretFile } from "./secret-file.js";

export { KEYCHAIN_SERVICE };

export type CredentialErrorCode = "bad-type" | "bad-name" | "bad-secret" | "duplicate" | "not-found" | "no-owner";

/** A problem with what the caller asked for. The message is safe to show and never holds the secret. */
export class CredentialError extends Error {
  constructor(
    public code: CredentialErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CredentialError";
  }
}

export const credentialsPath = () => join(dataHome(), "credentials.json");

export const CREDENTIAL_TYPES = ["token", "ssh-key"] as const;
export type CredentialType = (typeof CREDENTIAL_TYPES)[number];

export const TOKEN_MIN = 8;
export const TOKEN_MAX = 4096;
export const SSH_KEY_MAX = 16384;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

// ---- the file --------------------------------------------------------------------------------------

const b64 = (bytes: number) => z.string().refine((s) => {
  const b = Buffer.from(s, "base64");
  return b.length === bytes && b.toString("base64") === s;
});
const uuid = z.uuid();

const RecordSchema = z
  .object({
    id: uuid,
    userId: uuid,
    type: z.enum(CREDENTIAL_TYPES),
    name: z.string().refine((s) => s === s.trim() && s.length >= 1 && s.length <= 100 && !CONTROL.test(s)),
    created: z.iso.datetime(),
    lastUsed: z.iso.datetime().nullable(),
    fingerprint: z.string().regex(/^[0-9a-f]{16}$/),
    iv: b64(12),
    tag: b64(16),
    data: z.string().min(1).refine((s) => Buffer.from(s, "base64").toString("base64") === s),
  })
  .strict();

const FileSchema = z
  .object({
    version: z.literal(1),
    keyId: uuid.nullable(),
    retiredKeyIds: z.array(uuid),
    credentials: z.array(RecordSchema),
  })
  .strict()
  .superRefine((f, ctx) => {
    if (f.credentials.length && f.keyId === null) ctx.addIssue({ code: "custom", message: "no key", path: ["keyId"] });
    const ids = new Set<string>();
    f.credentials.forEach((c, i) => {
      if (ids.has(c.id)) ctx.addIssue({ code: "custom", message: "duplicate", path: ["credentials", i, "id"] });
      ids.add(c.id);
    });
  });

type Stored = z.infer<typeof RecordSchema>;
type CredFile = z.infer<typeof FileSchema>;

const EMPTY: CredFile = { version: 1, keyId: null, retiredKeyIds: [], credentials: [] };
const read = (): CredFile => readJsonFile(credentialsPath(), FileSchema, EMPTY);

/** What the API may show: never the secret, the key or the ciphertext. */
export interface PublicCredential {
  id: string;
  type: CredentialType;
  name: string;
  created: string;
  lastUsed: string | null;
  fingerprint: string;
}
export const publicCredential = (c: Stored): PublicCredential => ({
  id: c.id,
  type: c.type,
  name: c.name,
  created: c.created,
  lastUsed: c.lastUsed,
  fingerprint: c.fingerprint,
});

// ---- crypto ----------------------------------------------------------------------------------------

/** The fields that are bound to the ciphertext: changing one of them makes decryption fail. */
const aad = (c: Pick<Stored, "id" | "userId" | "type" | "name" | "created" | "fingerprint">) =>
  Buffer.from(JSON.stringify(["claude-factory-credential-v1", c.id, c.userId, c.type, c.name, c.created, c.fingerprint]));

export const fingerprintOf = (secret: string) => createHash("sha256").update(secret, "utf8").digest("hex").slice(0, 16);

function seal(key: Buffer, meta: Omit<Stored, "iv" | "tag" | "data">, secret: string): Stored {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad(meta));
  const data = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return { ...meta, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
}

function open(key: Buffer, c: Stored): string {
  try {
    const d = createDecipheriv("aes-256-gcm", key, Buffer.from(c.iv, "base64"));
    d.setAAD(aad(c));
    d.setAuthTag(Buffer.from(c.tag, "base64"));
    const secret = Buffer.concat([d.update(Buffer.from(c.data, "base64")), d.final()]).toString("utf8");
    if (fingerprintOf(secret) !== c.fingerprint) throw new Error("fingerprint");
    return secret;
  } catch {
    throw new KeyError("wrong-key", "a stored credential cannot be decrypted (wrong key, or the file was changed)");
  }
}

const newKey = () => randomBytes(32).toString("hex");

/** How long a key read by `warmCredentialKey` is used instead of a call to the Keychain. */
export const WARM_KEY_MS = 30_000;
let warmed: { keyId: string; hex: string; until: number } | undefined;

/**
 * Reads the key of the credential file without blocking the event loop (#1711), so the next `readSecret` of the next
 * seconds makes no blocking Keychain call. A locked or slow Keychain is cut off at `timeoutMs` and throws. Nothing is
 * kept when the file has no key. The key stays in memory for `WARM_KEY_MS` only, and only for this key id.
 */
export async function warmCredentialKey(timeoutMs?: number): Promise<void> {
  const keyId = read().keyId;
  if (keyId === null) return;
  const hex = await findKeyAsync(keyId, timeoutMs === undefined ? {} : { timeoutMs });
  if (!hex) {
    // a missing key is refused here, so the read that follows never falls through to the blocking Keychain call
    warmed = undefined;
    throw new KeyError("missing", "the credential key is not in the Keychain (was the data folder copied from another Mac?)");
  }
  warmed = { keyId, hex, until: Date.now() + WARM_KEY_MS };
}

const warmOnly = new AsyncLocalStorage<true>();

/**
 * Runs `fn` so that every credential read inside it (also after an await) uses only the key `warmCredentialKey` read, and never
 * the blocking Keychain call. A key that changed or expired in between fails the read (closed) instead of blocking the server.
 */
export const withWarmKeyOnly = <T>(fn: () => Promise<T>): Promise<T> => warmOnly.run(true, fn);

/** The key of the file, from the Keychain (or the one just warmed). */
function keyOf(file: CredFile): Buffer {
  if (warmed && warmed.keyId === file.keyId && warmed.until > Date.now()) return Buffer.from(warmed.hex, "hex");
  if (warmOnly.getStore()) throw new KeyError("failed", "the credential key changed while it was read (try again)");
  const hex = findKey(file.keyId!);
  if (!hex) {
    throw new KeyError(
      "missing",
      secretBackend() === "file"
        ? "the credential key is not in the secret file (was the data folder copied from another computer?)"
        : "the credential key is not in the Keychain (was the data folder copied from another Mac?)",
    );
  }
  return Buffer.from(hex, "hex");
}

// ---- checks ----------------------------------------------------------------------------------------

const PRIVATE_KEY = /^-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY-----\n[\s\S]*\n-----END \1PRIVATE KEY-----\n$/;

export function checkType(type: unknown): CredentialType {
  if (!CREDENTIAL_TYPES.includes(type as CredentialType)) throw new CredentialError("bad-type", `the type must be one of: ${CREDENTIAL_TYPES.join(", ")}`);
  return type as CredentialType;
}

export function checkCredentialName(input: unknown): string {
  const name = typeof input === "string" ? input.trim() : "";
  if (name.length < 1 || name.length > 100 || CONTROL.test(name)) {
    throw new CredentialError("bad-name", "the name must be 1 to 100 characters, without control characters");
  }
  return name;
}

/** The secret as it is stored: a token trimmed, a key with LF line ends and one final newline. */
export function checkSecret(type: CredentialType, input: unknown): string {
  if (typeof input !== "string") throw new CredentialError("bad-secret", "the secret must be text");
  if (type === "token") {
    const s = input.trim();
    if (s.length < TOKEN_MIN) throw new CredentialError("bad-secret", `a token must be at least ${TOKEN_MIN} characters`);
    if (s.length > TOKEN_MAX) throw new CredentialError("bad-secret", `a token must be at most ${TOKEN_MAX} characters`);
    if (!/^[\x20-\x7e]+$/.test(s)) throw new CredentialError("bad-secret", "a token must be one line of printable ASCII characters");
    return s;
  }
  if (input.length > SSH_KEY_MAX) throw new CredentialError("bad-secret", `a key must be at most ${SSH_KEY_MAX} characters`);
  const s = input.replace(/\r\n/g, "\n").trim() + "\n";
  if (!/^[\x20-\x7e\n]+$/.test(s) || !PRIVATE_KEY.test(s)) throw new CredentialError("bad-secret", "an ssh-key must be a private key in PEM form (-----BEGIN … PRIVATE KEY-----)");
  return s;
}

// ---- writing ---------------------------------------------------------------------------------------

/** Removes the retired key items that can be removed; returns the ones that are still there. */
function dropRetired(ids: string[]): string[] {
  return ids.filter((id) => {
    try {
      deleteKey(id);
      return false;
    } catch {
      return true;
    }
  });
}

const attempt = (fn: () => void) => {
  try {
    fn();
  } catch {
    // best effort
  }
};

/** Writes the file; when that fails the key that was just added is removed again. */
function writeFile(next: CredFile, addedKeyId?: string) {
  try {
    writeJsonFile(credentialsPath(), next);
  } catch (e) {
    if (addedKeyId) attempt(() => deleteKey(addedKeyId));
    throw e;
  }
}

/**
 * Re-encrypts `keep` under a new key (or drops the key when nothing is kept), writes the file and removes the old key.
 * An old key that cannot be removed is kept in `retiredKeyIds` and retried later.
 */
function replaceKey(file: CredFile, keep: Stored[]): { next: CredFile; oldKeysLeft: number } {
  const oldKeyId = file.keyId;
  const retired = dropRetired(file.retiredKeyIds);
  let keyId: string | null = null;
  let credentials: Stored[] = [];
  if (keep.length) {
    const oldKey = keyOf(file);
    const plain = keep.map((c) => ({ c, secret: open(oldKey, c) }));
    keyId = randomUUID();
    const hex = newKey();
    addKey(keyId, hex);
    const key = Buffer.from(hex, "hex");
    credentials = plain.map(({ c, secret }) => {
      const { iv: _i, tag: _t, data: _d, ...meta } = c;
      return seal(key, meta, secret);
    });
  }
  // The old key is recorded as retired in the same write that replaces the ciphertext, so a crash cannot orphan it.
  const next: CredFile = { version: 1, keyId, retiredKeyIds: oldKeyId ? [...retired, oldKeyId] : retired, credentials };
  writeFile(next, keyId ?? undefined);
  if (oldKeyId) {
    try {
      deleteKey(oldKeyId);
      next.retiredKeyIds = retired;
      // a failed write here only leaves an id of an item that is already gone, which the next write cleans up
      attempt(() => writeFile(next));
    } catch {
      // the id stays in retiredKeyIds and is retried later
    }
  }
  return { next, oldKeysLeft: next.retiredKeyIds.length };
}

// ---- API -------------------------------------------------------------------------------------------

/** Names that start with this belong to the Foundry (a repository's token is `repo:<repository id>`). */
export const RESERVED_PREFIX = "repo:";

export interface NewCredential {
  userId: string;
  type: unknown;
  name: unknown;
  secret: unknown;
}

/** Encrypts and saves a credential. `ownerOk` says whether the account exists (default: it is in users.json). */
export function addCredential(input: NewCredential, opts: { ownerOk?: (userId: string) => boolean } = {}): PublicCredential {
  const type = checkType(input.type);
  const name = checkCredentialName(input.name);
  if (name.toLowerCase().startsWith(RESERVED_PREFIX)) throw new CredentialError("bad-name", `a name must not start with "${RESERVED_PREFIX}"`);
  const secret = checkSecret(type, input.secret);
  const ownerOk = opts.ownerOk ?? ((id: string) => getUser(id) !== undefined);
  return withAuthLock(() => {
    if (!ownerOk(input.userId)) throw new CredentialError("no-owner", "no such account");
    return saveCredential(input.userId, type, name, secret);
  });
}

/**
 * Saves a credential under a chosen `id` and a reserved name. Only inside withAuthLock; the caller has checked the owner.
 * Used for the tokens of repositories, so the record and the token can be saved without an orphan.
 */
export function addCredentialLocked(input: NewCredential & { id: string }): PublicCredential {
  if (!authLockHeld()) throw new Error("addCredentialLocked must run inside withAuthLock");
  const type = checkType(input.type);
  const name = checkCredentialName(input.name);
  return saveCredential(input.userId, type, name, checkSecret(type, input.secret), input.id);
}

function saveCredential(userId: string, type: CredentialType, name: string, secret: string, id: string = randomUUID()): PublicCredential {
  const file = read();
  if (file.credentials.some((c) => c.userId === userId && c.name === name)) {
    throw new CredentialError("duplicate", "you have a credential with that name already");
  }
  if (file.credentials.some((c) => c.id === id)) throw new CredentialError("duplicate", "a credential with that id exists already");
  let keyId = file.keyId;
  let key: Buffer;
  let added: string | undefined;
  if (keyId) key = keyOf(file);
  else {
    keyId = added = randomUUID();
    const hex = newKey();
    addKey(keyId, hex);
    key = Buffer.from(hex, "hex");
  }
  const record = seal(key, { id, userId, type, name, created: new Date().toISOString(), lastUsed: null, fingerprint: fingerprintOf(secret) }, secret);
  const retired = dropRetired(file.retiredKeyIds);
  writeFile({ version: 1, keyId, retiredKeyIds: retired, credentials: [...file.credentials, record] }, added);
  return publicCredential(record);
}

/** The credentials of one user, without any Keychain call. */
export function listCredentials(userId: string): PublicCredential[] {
  return read()
    .credentials.filter((c) => c.userId === userId)
    .map(publicCredential);
}

/** The credentials of all accounts with their owner, without any Keychain call. For the admin page. */
export function listAllCredentials(): (PublicCredential & { userId: string })[] {
  return read().credentials.map((c) => ({ ...publicCredential(c), userId: c.userId }));
}

/** The secret of one of the user's credentials; sets `lastUsed`. */
export function readSecret(userId: string, id: string): string {
  return withAuthLock(() => {
    const file = read();
    const c = file.credentials.find((x) => x.id === id && x.userId === userId);
    if (!c) throw new CredentialError("not-found", "no such credential");
    const secret = open(keyOf(file), c);
    writeFile({ ...file, credentials: file.credentials.map((x) => (x === c ? { ...x, lastUsed: new Date().toISOString() } : x)) });
    return secret;
  });
}

export interface Removed {
  removed: number;
  keyId: string | null;
  oldKeysLeft: number;
}

/** A retry still cleans old keys that could not be removed before; writes only when something changed. */
function cleanRetired(file: CredFile): { keyId: string | null; oldKeysLeft: number } {
  if (!file.retiredKeyIds.length) return { keyId: file.keyId, oldKeysLeft: 0 };
  const retired = dropRetired(file.retiredKeyIds);
  if (retired.length !== file.retiredKeyIds.length) writeFile({ ...file, retiredKeyIds: retired });
  return { keyId: file.keyId, oldKeysLeft: retired.length };
}

/** Retries the removal of old keys, without removing a credential. Only inside withAuthLock. */
export function cleanRetiredKeysLocked(): { keyId: string | null; oldKeysLeft: number } {
  if (!authLockHeld()) throw new Error("cleanRetiredKeysLocked must run inside withAuthLock");
  return cleanRetired(read());
}

/**
 * Removes one credential (`id`) or all of a user's, then replaces the key so older copies of the file are useless.
 * Only inside withAuthLock. With no file nothing is created.
 */
export function removeCredentialsLocked(userId: string, id?: string): Removed {
  if (!authLockHeld()) throw new Error("removeCredentialsLocked must run inside withAuthLock");
  const file = read();
  const gone = file.credentials.filter((c) => c.userId === userId && (id === undefined || c.id === id));
  if (!gone.length) return { removed: 0, ...cleanRetired(file) };
  const keep = file.credentials.filter((c) => !gone.includes(c));
  if (file.keyId && keep.length && findKey(file.keyId) === undefined) {
    // the key was removed by hand: nothing left can be read, so only the entries go
    writeFile({ ...file, credentials: keep });
    return { removed: gone.length, keyId: file.keyId, oldKeysLeft: file.retiredKeyIds.length };
  }
  const { next, oldKeysLeft } = replaceKey(file, keep);
  return { removed: gone.length, keyId: next.keyId, oldKeysLeft };
}

/**
 * Gives a credential to another account: it is decrypted and encrypted again for the new owner (the owner is part of what
 * the encryption binds), with the same key. Only inside withAuthLock; the caller has checked both accounts.
 * "already" when it belongs to the new owner under that id and name (a repeat), "missing" when it is not the old owner's.
 */
export function moveCredentialLocked(fromUserId: string, toUserId: string, id: string, name: string): "moved" | "already" | "missing" {
  if (!authLockHeld()) throw new Error("moveCredentialLocked must run inside withAuthLock");
  const file = read();
  const c = file.credentials.find((x) => x.id === id && x.userId === fromUserId && x.name === name);
  if (!c) return file.credentials.some((x) => x.id === id && x.userId === toUserId && x.name === name) ? "already" : "missing";
  if (file.credentials.some((x) => x.userId === toUserId && x.name === name)) throw new CredentialError("duplicate", "the new owner has a credential with that name already");
  const { iv: _i, tag: _t, data: _d, ...meta } = c;
  const key = keyOf(file);
  const moved = seal(key, { ...meta, userId: toUserId }, open(key, c));
  writeFile({ ...file, credentials: file.credentials.map((x) => (x === c ? moved : x)) });
  return "moved";
}

/** The key ids the file uses, and whether it exists. Only reads the file. Throws StoreError. */
export function keyIdsInUse(): { exists: boolean; keyId: string | null; retiredKeyIds: string[] } {
  const missing: CredFile = { ...EMPTY };
  const file = readJsonFile(credentialsPath(), FileSchema, missing);
  return { exists: file !== missing, keyId: file.keyId, retiredKeyIds: file.retiredKeyIds };
}

/** How many old keys are still in the Keychain, after their removal failed. Only reads the file. */
export const oldKeysLeft = (): number => read().retiredKeyIds.length;

export const removeCredential =(userId: string, id: string): Removed => withAuthLock(() => removeCredentialsLocked(userId, id));

export interface Rotated {
  rotated: boolean;
  count: number;
  keyId: string | null;
  oldKeysLeft: number;
}

/** Re-encrypts every credential under a new key. */
export function rotateKey(): Rotated {
  return withAuthLock(() => {
    const file = read();
    if (!file.credentials.length) {
      if (file.retiredKeyIds.length) {
        const retired = dropRetired(file.retiredKeyIds);
        if (retired.length !== file.retiredKeyIds.length) writeFile({ ...file, retiredKeyIds: retired });
        return { rotated: false, count: 0, keyId: file.keyId, oldKeysLeft: retired.length };
      }
      return { rotated: false, count: 0, keyId: file.keyId, oldKeysLeft: 0 };
    }
    const { next, oldKeysLeft } = replaceKey(file, file.credentials);
    return { rotated: true, count: next.credentials.length, keyId: next.keyId, oldKeysLeft };
  });
}

/** Every stored secret, for redaction. Reads the Keychain once. Throws StoreError or KeyError. */
export function allSecrets(): string[] {
  const file = read();
  if (!file.credentials.length) return [];
  const key = keyOf(file);
  return file.credentials.map((c) => open(key, c));
}

export interface SecretStoreCheck {
  ok: boolean;
  lines: string[];
}

/**
 * Checks the secret store. On the Keychain: stores, reads and removes a probe item. On the encrypted file: the master key and
 * that every item and every stored credential can be decrypted; nothing is written. Runs under the auth lock, so a key change in
 * progress cannot look like damage. Throws KeyError (also "no-key") or StoreError.
 */
export function checkSecretStore(): SecretStoreCheck {
  if (secretBackend() === "keychain") {
    checkKeychain();
    return { ok: true, lines: ["Keychain works: the credential key can be stored, read and removed"] };
  }
  return withAuthLock(() => {
    const r = checkSecretFile();
    if (!r.ok) return r;
    return { ok: true, lines: [...r.lines, `stored credentials: ${allSecrets().length} can be decrypted`] };
  });
}

/** Adds and removes a probe item to prove the Keychain works. Throws KeyError. */
export function checkKeychain(): void {
  const id = randomUUID();
  const hex = newKey();
  addKey(id, hex);
  try {
    if (findKey(id) !== hex) throw new KeyError("failed", "the Keychain did not give back what was stored");
  } finally {
    deleteKey(id);
  }
}
