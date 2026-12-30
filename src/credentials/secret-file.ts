// The encrypted file for stored secrets on systems without the macOS Keychain (#1234): `secrets.json` in the data folder.
// Each item is sealed with AES-256-GCM under a key derived from the master key (see key-source.ts); its service and account
// are bound to the ciphertext. The master key is never written. Writes need the auth lock and go through writeJsonFile.
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { authLockHeld, dataHome, readJsonFile, withAuthLock, withAuthLockAsync, writeJsonFile } from "../auth/store.js";
import { registerFileBackend } from "./keychain.js";
import { runInWorker, secretFileWorkerMode } from "./secret-file-runner.js";
import { KeyError, NO_KEY_HELP, findMasterKeys, originText, type KeySourceOptions, type MasterKey } from "./key-source.js";

export const secretFilePath = () => join(dataHome(), "secrets.json");

const INFO = "scf-secret-store-v1";
const CHECK_TEXT = "scf-secret-store-key-check-v1";
const b64 = (bytes: number) => z.string().refine((s) => {
  const b = Buffer.from(s, "base64");
  return b.length === bytes && b.toString("base64") === s;
});

/** The longest service or account name. */
export const NAME_MAX = 200;

const ItemSchema = z
  .object({
    service: z.string().min(1).max(NAME_MAX),
    account: z.string().min(1).max(NAME_MAX),
    iv: b64(12),
    tag: b64(16),
    data: z.string().min(1).refine((s) => Buffer.from(s, "base64").toString("base64") === s),
  })
  .strict();

const VaultSchema = z
  .object({ version: z.literal(1), keyCheck: z.string().regex(/^[0-9a-f]{16}$/), items: z.array(ItemSchema) })
  .strict()
  .superRefine((v, ctx) => {
    const seen = new Set<string>();
    v.items.forEach((it, i) => {
      const id = JSON.stringify([it.service, it.account]);
      if (seen.has(id)) ctx.addIssue({ code: "custom", message: "duplicate", path: ["items", i] });
      seen.add(id);
    });
  });

type Item = z.infer<typeof ItemSchema>;
type Vault = z.infer<typeof VaultSchema>;

const read = (): Vault | undefined => {
  const empty = { version: 1 as const, keyCheck: "0".repeat(16), items: [] };
  const v = readJsonFile(secretFilePath(), VaultSchema, empty);
  return v === empty ? undefined : v;
};

const itemKey = (master: Buffer): Buffer => Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), INFO, 32));
const aad = (service: string, account: string) => Buffer.from(JSON.stringify([INFO, service, account]));
/** Tells which master key a file was written with. It is not secret-bearing: it cannot be used to find the key. */
const checkOf = (master: Buffer): string => createHmac("sha256", master).update(CHECK_TEXT).digest("hex").slice(0, 16);

const WRONG_KEY = "the secret file was not made with the current credential key; give the old key (SCF_CREDENTIAL_OLD_KEY_FILE) and run scf credential rotate-key";
const CHANGED = "a stored secret cannot be decrypted (the file was changed)";

function seal(master: Buffer, service: string, account: string, value: string): Item {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", itemKey(master), iv);
  cipher.setAAD(aad(service, account));
  const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return { service, account, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
}

function open(master: Buffer, it: Item): string {
  try {
    const d = createDecipheriv("aes-256-gcm", itemKey(master), Buffer.from(it.iv, "base64"));
    d.setAAD(aad(it.service, it.account));
    d.setAuthTag(Buffer.from(it.tag, "base64"));
    return Buffer.concat([d.update(Buffer.from(it.data, "base64")), d.final()]).toString("utf8");
  } catch {
    throw new KeyError("wrong-key", CHANGED);
  }
}

/** Which of the given keys the file was made with. */
function matching(v: Vault, current?: MasterKey, old?: MasterKey): { key: Buffer; which: "current" | "old" } | undefined {
  if (current && checkOf(current.key) === v.keyCheck) return { key: current.key, which: "current" };
  if (old && checkOf(old.key) === v.keyCheck) return { key: old.key, which: "old" };
  return undefined;
}

function wrongKey(problem?: string): KeyError {
  return new KeyError("wrong-key", problem ? `${WRONG_KEY} (${problem})` : WRONG_KEY);
}

/** The keys; throws "no-key" when there is no current one. */
function needKeys(o: KeySourceOptions): { current: MasterKey; old?: MasterKey; oldProblem?: string } {
  const k = findMasterKeys(o);
  if (!k.current) throw new KeyError("no-key", NO_KEY_HELP);
  return { ...k, current: k.current };
}

const mustLock = () => {
  if (!authLockHeld()) throw new Error("the secret file can only be changed inside withAuthLock");
};

export const fileHas = (service: string, account: string): boolean => read()?.items.some((i) => i.service === service && i.account === account) ?? false;

/** The accounts of one service. Needs no key: names are not secret. */
export const fileAccounts = (service: string): string[] => (read()?.items ?? []).filter((i) => i.service === service).map((i) => i.account);

/** The value of an item, or undefined when there is none. An item that is there needs the key (KeyError "no-key"). */
export function fileFind(service: string, account: string, o: KeySourceOptions = {}): string | undefined {
  const v = read();
  const it = v?.items.find((i) => i.service === service && i.account === account);
  if (!v || !it) return undefined;
  const keys = needKeys(o);
  const m = matching(v, keys.current, keys.old);
  if (!m) throw wrongKey(keys.oldProblem);
  return open(m.key, it);
}

/** Every item in clear, with the key it was under. Needs the current key. */
function openAll(v: Vault | undefined, o: KeySourceOptions): { current: MasterKey; plain: { service: string; account: string; value: string }[]; from: "current" | "old" | "none" } {
  const { current, old, oldProblem } = needKeys(o);
  if (!v?.items.length) return { current, plain: [], from: "none" };
  const m = matching(v, current, old);
  if (!m) throw wrongKey(oldProblem);
  return { current, plain: v.items.map((i) => ({ service: i.service, account: i.account, value: open(m.key, i) })), from: m.which };
}

/** Seals and writes the whole file. The vault is checked against its schema first, so a bad item never reaches the disk. */
function writeAll(current: MasterKey, plain: { service: string; account: string; value: string }[]): void {
  const vault = { version: 1 as const, keyCheck: checkOf(current.key), items: plain.map((p) => seal(current.key, p.service, p.account, p.value)) };
  if (!VaultSchema.safeParse(vault).success) throw new KeyError("failed", "the secret file would not be valid; nothing was changed");
  writeJsonFile(secretFilePath(), vault);
}

/** Checks the name and the value of an item before anything is read or written. */
function checkItem(service: string, account: string, value: string): void {
  if (!service || service.length > NAME_MAX || !account || account.length > NAME_MAX) {
    throw new KeyError("failed", `a secret name must be 1 to ${NAME_MAX} characters`);
  }
  if (!value) throw new KeyError("failed", "an empty value cannot be stored");
}

/** Adds or replaces an item and seals the whole file under the current key. Only inside withAuthLock. Without a key nothing is written. */
export function fileAdd(service: string, account: string, value: string, o: KeySourceOptions = {}): void {
  mustLock();
  checkItem(service, account, value);
  const { current, plain } = openAll(read(), o);
  writeAll(current, [...plain.filter((p) => !(p.service === service && p.account === account)), { service, account, value }]);
}

/**
 * Removes an item: true when it did, false when there was none. Needs no key: the rest of the ciphertext and the key check stay
 * as they are. Only inside withAuthLock.
 */
export function fileRemove(service: string, account: string): boolean {
  mustLock();
  const v = read();
  if (!v?.items.some((i) => i.service === service && i.account === account)) return false;
  writeJsonFile(secretFilePath(), { ...v, items: v.items.filter((i) => !(i.service === service && i.account === account)) });
  return true;
}

export interface Rewrapped {
  /** The key the file was under: "none" when it holds no item. */
  from: "current" | "old" | "none";
  count: number;
}

/** Seals the file under the current key; it can be read with the old key. Only inside withAuthLock. Writes only when the key changes. */
export function rewrapSecretFile(o: KeySourceOptions = {}): Rewrapped {
  mustLock();
  const { current, plain, from } = openAll(read(), o);
  if (from === "old") writeAll(current, plain);
  return { from, count: plain.length };
}

export interface FileCheck {
  ok: boolean;
  lines: string[];
}

/** Checks the key and that every item can be decrypted. Writes nothing. Throws KeyError "no-key" without a key. */
export function checkSecretFile(o: KeySourceOptions = {}): FileCheck {
  const { current, old } = needKeys(o);
  const lines = [`credential key: ${originText(current)}`];
  const v = read();
  if (!v?.items.length) return { ok: true, lines: [...lines, "secret file: no items"] };
  const m = matching(v, current, old);
  if (!m) {
    return { ok: false, lines: [...lines, "secret file: it was made with another key; give the old key (SCF_CREDENTIAL_OLD_KEY_FILE) and run: scf credential rotate-key"] };
  }
  if (m.which === "old") return { ok: false, lines: [...lines, "secret file: it is still encrypted with the old key; run: scf credential rotate-key"] };
  for (const it of v.items) open(m.key, it);
  return { ok: true, lines: [...lines, `secret file: ${v.items.length} item(s) can be decrypted`] };
}

/**
 * A change that comes through keychain.ts takes the auth lock itself when its caller does not hold it: the calls that do
 * not block (`addItemAsync`, `deleteItemAsync`) run outside the lock, because the Keychain tool is slow (#1623).
 */
const underLock = <T>(change: () => T): T => (authLockHeld() ? change() : withAuthLock(change, undefined, () => {})); // a lock left behind: the change is done

// keychain.ts reaches this file through this registration (it does not import it)
registerFileBackend({
  has: fileHas,
  find: (service, account) => fileFind(service, account),
  add: (service, account, value) => underLock(() => fileAdd(service, account, value)),
  remove: (service, account) => underLock(() => fileRemove(service, account)),
  accounts: fileAccounts,
  lockAsync: (access) => withAuthLockAsync(access, undefined, () => {}), // a lock left behind: the access is done
  // only where the worker module exists (the built code); the source run under vitest keeps the `lockAsync` path
  ...(secretFileWorkerMode() === "worker" && { runAsync: runInWorker }),
});
