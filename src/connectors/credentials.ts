import { randomUUID } from "node:crypto";
import { auditAction } from "../auth/audit.js";
import type { UserIo } from "../auth/cli.js";
import { StoreError, authLockHeld, withAuthLock } from "../auth/store.js";
import { CREDENTIAL_USAGE } from "../credentials/cli.js";
import { hideValueSource } from "../credentials/redact.js";
import {
  CredentialError,
  addCredentialLocked,
  checkCredentialName,
  checkSecret,
  listCredentials,
  readSecret,
  cleanRetiredKeysLocked,
  removeCredentialsLocked,
  type PublicCredential,
  type Removed,
} from "../credentials/store.js";
import { secretStoreName } from "../credentials/keychain.js";

/**
 * The secrets of connectors (#1741). A connector's `credential` names a `token` entry of the credential store that belongs to
 * this fixed owner, like the shared AI accounts. Only the engine reads the secret; the agent never gets it.
 */

export const CONNECTORS_OWNER = "00000000-0000-4000-8000-000000000c01";
export const CONNECTORS_OWNER_NAME = "connectors (Foundry)";

/** The connector secrets this process has read or stored: hidden in every log, record and answer, also after they are removed. */
const seen = new Set<string>();
const remember = (secret: string): void => {
  seen.add(secret);
  hideValueSource("connector-credentials", () => seen);
};

/** Stores the secret as a `token` of the connectors owner under `name` (the value of `credential` in config.yaml). */
export function setConnectorSecret(name: unknown, secret: unknown): PublicCredential {
  const checked = checkCredentialName(name);
  const token = checkSecret("token", secret);
  const made = withAuthLock(() => {
    if (listCredentials(CONNECTORS_OWNER).some((c) => c.name === checked)) {
      throw new CredentialError("duplicate", "a connector credential with that name exists already; remove it first with scf credential connector-remove <name>");
    }
    return addCredentialLocked({ id: randomUUID(), userId: CONNECTORS_OWNER, type: "token", name: checked, secret: token });
  });
  remember(token);
  auditAction(undefined, "cli", "credential-add", made.id, made.type);
  return made;
}

/** The stored connector credentials: no secret. */
export function listConnectorCredentials(): PublicCredential[] {
  return listCredentials(CONNECTORS_OWNER).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/**
 * Removes the entry with that name; `removed` is 0 when there is none. Then it still retries the removal of old keys a
 * failed delete left, and reports how many are left (#1855).
 */
export function removeConnectorSecret(name: unknown): Removed {
  const checked = checkCredentialName(name);
  const { r, found } = withAuthLock(() => {
    const entry = listCredentials(CONNECTORS_OWNER).find((c) => c.name === checked);
    if (!entry) return { r: { removed: 0, keyId: null, oldKeysLeft: cleanRetiredKeysLocked().oldKeysLeft }, found: entry };
    return { r: removeCredentialsLocked(CONNECTORS_OWNER, entry.id), found: entry };
  });
  if (r.removed && found) auditAction(undefined, "cli", "credential-remove", found.id, found.type);
  return r;
}

export type ConnectorSecret = { secret: string } | { refused: string; busy?: true };

/**
 * The secret a connector names, for the engine. A missing entry and a store that cannot be read stop the step, with a reason
 * that holds only the connector id and the config name. A busy auth lock is `busy`: the caller tries again.
 */
export function readConnectorSecret(connectorId: string, name: string): ConnectorSecret {
  if (authLockHeld()) throw new Error("readConnectorSecret must not run inside withAuthLock");
  try {
    const found = listCredentials(CONNECTORS_OWNER).find((c) => c.type === "token" && c.name === name);
    if (!found) {
      return { refused: `connectors: ${connectorId} names the credential "${name}", which is not stored; store it with scf credential connector-set ${name} [connector-credential]` };
    }
    const secret = readSecret(CONNECTORS_OWNER, found.id);
    remember(secret);
    return { secret };
  } catch (e) {
    if (e instanceof StoreError && e.kind === "locked") {
      // worded so that the retry of the step loop (isTransientError) takes it: the credential store is temporarily unavailable
      return { refused: `connectors: the credential store is temporarily unavailable (another scf process holds it), so the credential of ${connectorId} could not be read; the step is tried again [connector-credential-busy]`, busy: true };
    }
    return { refused: `connectors: the credential "${name}" of ${connectorId} cannot be read: the credential store is locked or unreadable [connector-credential-locked]` };
  }
}

const SUBCOMMANDS = ["connector-set", "connector-list", "connector-remove"] as const;

/** `scf credential connector-…`. The syntax is checked before anything is read. No line ever holds the secret. */
export async function connectorCredentialCommand(positionals: string[], io: UserIo): Promise<number> {
  const [sub, ...rest] = positionals;
  const needsName = sub === "connector-set" || sub === "connector-remove";
  if (!sub || !SUBCOMMANDS.includes(sub as (typeof SUBCOMMANDS)[number]) || rest.length !== (needsName ? 1 : 0)) throw new Error(CREDENTIAL_USAGE);
  if (sub === "connector-list") {
    const list = listConnectorCredentials();
    if (!list.length) io.out("no connector credentials");
    for (const c of list) io.out(`${c.name}  fingerprint ${c.fingerprint}  last used ${c.lastUsed ?? "never"}`);
    return 0;
  }
  const name = rest[0]!;
  if (sub === "connector-remove") {
    const r = removeConnectorSecret(name);
    io.out(r.removed ? `the connector credential "${name}" was removed from the ${secretStoreName()}` : `there is no connector credential "${name}"`);
    if (r.oldKeysLeft) {
      io.out(`${r.oldKeysLeft} old key(s) are still in the ${secretStoreName()}; run scf credential rotate-key once it works`);
      return 1;
    }
    return 0;
  }
  const secret = io.isTTY ? await io.askHidden("Connector secret: ") : await io.readStdinLine();
  if (!secret) throw new Error(io.isTTY ? "no secret given" : "no secret on stdin: give it as the first line");
  const made = setConnectorSecret(name, secret);
  io.out(`the connector credential "${made.name}" is stored in the ${secretStoreName()} (fingerprint ${made.fingerprint})`);
  return 0;
}
