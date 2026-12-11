import { basename } from "node:path";
import { AiAccountError, addAiAccount, listAiAccounts, removeAiAccount, setAiAccountOf, type AiAccountErrorCode } from "../auth/ai-accounts.js";
import { ownerNames } from "../auth/run-owner.js";
import { StoreError } from "../auth/store.js";
import { KeyError } from "../credentials/keychain.js";
import { NO_KEY_ANSWER, OLD_KEY_LEFT } from "./api-credentials.js";
import { HttpError, readJson, send } from "./http.js";
import type { Route } from "./server.js";

const INTERNAL = "the AI account store is not working; see the server log";
const STATUS: Record<AiAccountErrorCode, number> = {
  "bad-name": 400, "bad-kind": 400, "bad-secret": 400, "bad-agent": 400,
  duplicate: 409, "too-many": 409, "in-use": 409, incomplete: 409,
  "not-found": 404, "no-user": 404,
  "not-audited": 500, unreadable: 500,
};

/** Runs store code. Input errors become 4xx; everything else is logged in fixed words and answered with a plain 500. */
function guarded<T>(log: ((m: string) => void) | undefined, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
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

function list() {
  const names = ownerNames();
  return listAiAccounts().map((a) => ({ ...a, assigned: a.assigned.map((u) => ({ ...u, userName: names.get(u.userId) ?? "deleted account" })) }));
}

/** Shared AI accounts and who uses which, for admins (the permission table decides who gets here). A secret is only accepted, never returned. */
export const aiAccountRoutes: Route = async (ctx, req, res, seg, method, user) => {
  const log = ctx.diagLog;
  if (seg[0] === "users" && seg.length === 3 && seg[2] === "ai-account" && method === "PUT") {
    const body = await readJson(req);
    send(res, 200, guarded(log, () => setAiAccountOf(seg[1]!, { claude: body.claude, codex: body.codex }, user.id)));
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
    const { oldKeysLeft } = guarded(log, () => removeAiAccount(seg[2]!, user.id));
    if (oldKeysLeft) {
      log?.(`ai accounts: ${oldKeysLeft} old key(s) still in the Keychain; run scf credential rotate-key`);
      throw new HttpError(500, `the AI account was removed, but ${OLD_KEY_LEFT}`);
    }
    send(res, 200, { ok: true });
    return true;
  }
  return false;
};
