import { basename } from "node:path";
import { AI_ACCOUNTS_OWNER } from "../auth/ai-accounts.js";
import { auditAction } from "../auth/audit.js";
import { CONNECTORS_OWNER, CONNECTORS_OWNER_NAME } from "../connectors/credentials.js";
import { StoreError } from "../auth/store.js";
import { KeyError } from "../credentials/keychain.js";
import { removeUserCredential } from "../auth/repos.js";
import { ownerNames } from "../auth/run-owner.js";
import { CredentialError, addCredential, listAllCredentials, listCredentials } from "../credentials/store.js";
import { HttpError, readJson, send } from "./http.js";
import type { Route } from "./server.js";

const INTERNAL = "the credential store is not working; see the server log";
const STATUS = { "bad-type": 400, "bad-name": 400, "bad-secret": 400, duplicate: 409, "not-found": 404, "no-owner": 404 } as const;

/** The rest of the answer when an old key is still in the Keychain after a wipe (admin text). */
export const OLD_KEY_LEFT = "an old key is still in the Keychain, so older copies of the data could be read; try again, or run scf credential rotate-key";

/** The answer when there is no credential key (503). It holds nothing secret, so every user gets the same text. */
export const NO_KEY_ANSWER = "secrets cannot be stored: an administrator must set up a credential key (see the user guide)";

/** Runs store code. Input errors become 4xx; everything else is logged (file and kind, never a value) and answered with a plain 500. */
function guarded<T>(log: ((m: string) => void) | undefined, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof CredentialError) throw new HttpError(STATUS[e.code], e.message);
    if (e instanceof StoreError) log?.(`credentials: ${basename(e.file)} ${e.kind}`);
    else if (e instanceof KeyError) {
      if (e.code === "no-key") {
        log?.("credentials: no credential key");
        throw new HttpError(503, NO_KEY_ANSWER);
      }
      log?.(`credentials: keychain ${e.code === "wrong-key" ? "wrong-key" : "failed"}`);
    } else log?.(`credentials: unexpected ${e instanceof Error ? e.name : "error"}`);
    throw new HttpError(500, INTERNAL);
  }
}

/** A row of the admin list: the public fields and the owner. Built field by field, so nothing else can get in. */
export function adminCredentialList() {
  const names = ownerNames();
  names.set(CONNECTORS_OWNER, CONNECTORS_OWNER_NAME);
  return listAllCredentials()
    .filter((c) => c.userId !== AI_ACCOUNTS_OWNER) // the shared AI accounts have their own list
    .map((c) => ({ id: c.id, type: c.type, name: c.name, created: c.created, lastUsed: c.lastUsed, fingerprint: c.fingerprint,
      owner: c.userId, ownerName: names.get(c.userId) ?? "deleted account" }))
    .sort((a, b) => a.ownerName.localeCompare(b.ownerName) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/** The caller's own stored credentials: list, add, delete. A secret is only ever accepted, never returned. Also the admin list of all accounts' credentials (metadata only). */
export const credentialRoutes: Route = async (ctx, req, res, seg, method, user) => {
  if (seg[0] === "admin" && seg[1] === "credentials") {
    // the permission table lets only an admin through
    if (seg.length !== 2 || method !== "GET") return false;
    send(res, 200, guarded(ctx.diagLog, adminCredentialList));
    return true;
  }
  if (seg[0] !== "credentials" || seg.length > 2) return false;
  const log = ctx.diagLog; // fixed-word diagnostics only (see ApiContext.diagLog)

  if (seg.length === 1) {
    if (method === "GET") {
      send(res, 200, guarded(log, () => listCredentials(user.id)));
    } else if (method === "POST") {
      const body = await readJson(req);
      const created = guarded(log, () => addCredential({ userId: user.id, type: body.type, name: body.name, secret: body.secret }));
      auditAction(log, user.id, "credential-add", created.id, created.type);
      send(res, 201, created);
    } else throw new HttpError(405, "method not allowed");
    return true;
  }

  if (method !== "DELETE") throw new HttpError(405, "method not allowed");
  const before = guarded(log, () => listCredentials(user.id).find((c) => c.id === seg[1]));
  const r = guarded(log, () => removeUserCredential(user.id, seg[1]!));
  if (r.removed && before) auditAction(log, user.id, "credential-remove", before.id, before.type);
  if (r.oldKeysLeft) {
    log?.(`credentials: ${r.oldKeysLeft} old key(s) still in the Keychain; run scf credential rotate-key`);
    // the wipe is not complete: say so, and let a retry of this call clean up
    const removed = r.removed ? "the credential was removed, but " : "";
    throw new HttpError(500, user.role === "admin"
      ? `${removed}${OLD_KEY_LEFT}`
      : `${removed}the clean-up is not complete; try again, or ask the administrator`);
  }
  if (!r.removed) throw new HttpError(404, "no such credential");
  send(res, 200, { ok: true });
  return true;
};
