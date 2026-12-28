import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { StoreError } from "../auth/store.js";
import { writeAtomic } from "../engine/policy-store.js";
import { campaignsDir, codeOf, fail, FOLDER } from "./files.js";
import { CAMPAIGN_ID_RE } from "./model.js";

/**
 * The idempotency keys of the create call (#1781): `<data folder>/campaigns/keys/<sha256(owner)>.json`, one small file per owner. The
 * folder does not end in `.json`, so an older build skips it, and the campaign files do not change. A key is saved as a SHA-256 hash.
 * A damaged file is never read as empty (a retry would then make a second campaign): it is a StoreError and is left as it is.
 * Call these only under the account lock.
 */

export const KEY_TTL_MS = 24 * 60 * 60_000;
/**
 * The most live (unexpired) keys per owner. A key is never dropped while it is live: when the owner has this many, a new keyed create is
 * refused with a StoreError (no campaign is made), so a retry can never make a second campaign.
 */
export const MAX_KEYS_PER_OWNER = 500;
const MAX_KEYS_BYTES = 256 * 1024;

export type CreateKey = { key: string; request: string };

const hex = (s: string): string => createHash("sha256").update(s).digest("hex");
const HEX64 = /^[0-9a-f]{64}$/;

const KeysSchema = z
  .object({
    version: z.literal(1),
    keys: z.array(z.object({ key: z.string().regex(HEX64), request: z.string().regex(HEX64), id: z.string().regex(CAMPAIGN_ID_RE), at: z.string().datetime() }).strict()).max(MAX_KEYS_PER_OWNER),
  })
  .strict();
type Keys = z.infer<typeof KeysSchema>["keys"];

/** The SHA-256 of the parts of a create request that make it "the same request". */
export const requestFingerprint = (parts: unknown): string => hex(JSON.stringify(parts));

const keysDir = (): string => join(campaignsDir(), "keys");
const fileOf = (owner: string): string => join(keysDir(), `${hex(owner)}.json`);
const damagedKeys = (): StoreError => new StoreError("unreadable", FOLDER, "failed (damaged keys file)");

function read(owner: string): Keys {
  const file = fileOf(owner);
  let text: string;
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.size > MAX_KEYS_BYTES) throw damagedKeys();
    text = readFileSync(file, "utf8");
  } catch (e) {
    if (e instanceof StoreError) throw e;
    const code = codeOf(e);
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw fail("unreadable", e);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw damagedKeys();
  }
  const parsed = KeysSchema.safeParse(json);
  if (!parsed.success) throw damagedKeys();
  return parsed.data.keys;
}

const live = (k: Keys[number], now: Date): boolean => {
  const age = now.getTime() - Date.parse(k.at);
  return age < KEY_TTL_MS;
};

/** The campaign a key made for this owner, and the hash of the request that made it. undefined: no such key, or it is older than a day. */
export function findKey(owner: string, key: string, now: Date): { id: string; request: string } | undefined {
  const h = hex(key);
  const k = read(owner).find((e) => e.key === h && live(e, now));
  return k ? { id: k.id, request: k.request } : undefined;
}

/**
 * Saves a key for the campaign `id` (mode 0600, atomic). The entries older than a day go; no live entry is ever dropped. At the
 * capacity of live keys it is a StoreError and nothing is written.
 */
export function saveKey(owner: string, k: CreateKey, id: string, now: Date): void {
  const h = hex(k.key);
  const keys = read(owner).filter((e) => e.key !== h && live(e, now));
  if (keys.length >= MAX_KEYS_PER_OWNER) throw new StoreError("cannot-write", FOLDER, "failed (key capacity)");
  keys.push({ key: h, request: k.request, id, at: now.toISOString() });
  try {
    mkdirSync(keysDir(), { recursive: true, mode: 0o700 });
    if (!lstatSync(keysDir()).isDirectory()) throw new StoreError("cannot-write", FOLDER, "is not a folder");
    writeAtomic(fileOf(owner), JSON.stringify({ version: 1, keys }) + "\n");
  } catch (e) {
    if (e instanceof StoreError) throw e;
    throw fail("cannot-write", e);
  }
}
