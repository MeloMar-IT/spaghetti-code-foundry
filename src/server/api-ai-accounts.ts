import { basename } from "node:path";
import { AiAccountError, addAiAccount, aiAccountRefs, listAiAccounts, removeAiAccount, setAiAccountOf, type AiAccountErrorCode } from "../auth/ai-accounts.js";
import { LookupError, findAiAccountId, findPersonId } from "../auth/lookup.js";
import { ownerNames } from "../auth/run-owner.js";
import { listUsers } from "../auth/users.js";
import { StoreError } from "../auth/store.js";
import { KeyError } from "../credentials/keychain.js";
import { NO_KEY_ANSWER } from "./api-credentials.js";
import { lookupHttpError, refuseSlashInPath } from "./api-users.js";
import { HttpError, readJson, send } from "./http.js";
import type { Route } from "./server.js";

const INTERNAL = "the AI account store is not working; see the server log";
const STATUS: Record<AiAccountErrorCode, number> = {
  "bad-name": 400, "bad-kind": 400, "bad-secret": 400, "bad-agent": 400,
  duplicate: 409, "too-many": 409, "in-use": 409, incomplete: 409,
  "not-found": 404, "no-user": 404,
  "not-audited": 500, unreadable: 500, busy: 503,
};

const retryOf = (id: string): string => `scf admin ai-account-remove ${id}`;
/** The record is gone, so its name finds nothing: only the id reaches the old keys again. */
const oldKeyLeftAfterRemove = (id: string): string =>
  `the AI account was removed, but an old key is still in the Keychain, so older copies of the data could be read; try again with its id: ${retryOf(id)}, or run scf credential rotate-key`;

/** Runs store code. Input errors become 4xx; everything else is logged in fixed words and answered with a plain 500. */
function guarded<T>(log: ((m: string) => void) | undefined, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof LookupError) throw lookupHttpError(e);
    if (e instanceof AiAccountError) throw new HttpError(STATUS[e.code], e.message);
    if (e instanceof StoreError) log?.(`ai accounts: ${basename(e.file)} ${e.kind}`);
    else if (e instanceof KeyError) {
      if (e.code === "no-key") {
        log?.("ai accounts: no credential key");
        throw new HttpError(503, NO_KEY_ANSWER);
      }
      log?.(`ai accounts: keychain ${e.code === "wrong-key" ? "wrong-key" : "failed"}`);
    } else log?.(`ai accounts: unexpected ${e instanceof Error ? e.name : "error"}`);
    throw new HttpError(500, INTERNAL);
  }
}

/** A removal whose audit line could not be written still happened: keep how many old keys are left, and the message. */
function removeKeepingResult(id: string, by: string): { oldKeysLeft: number; notAudited?: string } {
  try {
    return removeAiAccount(id, by);
  } catch (e) {
    if (e instanceof AiAccountError && e.code === "not-audited") return { oldKeysLeft: e.oldKeysLeft ?? 0, notAudited: e.message };
    throw e;
  }
}

function list() {
  const names = ownerNames();
  return listAiAccounts().map((a) => ({ ...a, assigned: a.assigned.map((u) => ({ ...u, userName: names.get(u.userId) ?? "deleted account" })) }));
}

/** Shared AI accounts and who uses which, for admins (the permission table decides who gets here). A secret is only accepted, never returned. */
export const aiAccountRoutes: Route = async (ctx, req, res, seg, method, user) => {
  const log = ctx.diagLog;
  if (seg[0] === "users" && seg.length === 3 && seg[2] === "ai-account" && method === "PUT") {
    refuseSlashInPath(req);
    const body = await readJson(req);
    send(res, 200, guarded(log, () => {
      // person, then claude, then codex; all looked up before anything changes
      const userId = findPersonId(seg[1]!, listUsers());
      const refs = aiAccountRefs();
      const pick = (v: unknown): unknown => (typeof v === "string" && v !== "" ? findAiAccountId(v, refs) : v);
      const claude = pick(body.claude);
      const codex = pick(body.codex);
      return setAiAccountOf(userId, { claude, codex }, user.id);
    }));
    return true;
  }
  if (seg[0] !== "admin" || seg[1] !== "ai-accounts") return false;
  if (seg.length === 2 && method === "GET") {
    send(res, 200, guarded(log, list));
    return true;
  }
  if (seg.length === 2 && method === "POST") {
    const body = await readJson(req);
    send(res, 201, guarded(log, () => addAiAccount({ name: body.name, kind: body.kind, secret: body.secret }, user.id)));
    return true;
  }
  if (seg.length === 3 && method === "DELETE") {
    refuseSlashInPath(req);
    const id = guarded(log, () => findAiAccountId(seg[2]!, aiAccountRefs()));
    const { oldKeysLeft, notAudited } = guarded(log, () => removeKeepingResult(id, user.id));
    if (notAudited) log?.("ai accounts: a removal was made but is not in the audit log");
    if (oldKeysLeft) {
      log?.(`ai accounts: ${oldKeysLeft} old key(s) still in the Keychain; run scf credential rotate-key`);
      const message = notAudited ? `${oldKeyLeftAfterRemove(id)}; ${notAudited}` : oldKeyLeftAfterRemove(id);
      throw new HttpError(500, message, undefined, { id, retry: retryOf(id) });
    }
    if (notAudited) throw new HttpError(500, notAudited, undefined, { id });
    send(res, 200, { ok: true });
    return true;
  }
  return false;
};
