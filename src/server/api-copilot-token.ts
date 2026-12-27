import { basename } from "node:path";
import { checkAiToken } from "../auth/ai-token.js";
import { clearCopilotTokenAsync, CopilotChangeBusy, hasCopilotTokenAsync, setCopilotTokenAsync } from "../auth/copilot-token.js";
import { copilotBusyPath } from "../auth/copilot-token-pending.js";
import { StoreError } from "../auth/store.js";
import { KeyError, KeyRemoveUnconfirmed, KeyWriteUnconfirmed } from "../credentials/keychain.js";
import { HttpError, readJson, send } from "./http.js";
import type { Route } from "./server.js";

/**
 * The GitHub Copilot token routes (#1694): admin only (src/server/permissions.ts). The token is never in an answer or a
 * log line. No call blocks the event loop (#1779): the secret store and `auth.lock` are used with async calls.
 */

/**
 * Logs a failure in fixed words (never the error text, which could hold a value) and returns the answer. Only a
 * plain KeyError is certain that nothing changed (not the unconfirmed write or removal); any other error (a lock that did not release, an audit line) may come after the change.
 */
function copilotFailure(ctx: Parameters<Route>[0], e: unknown, certain: string, unsure: string): HttpError {
  if (e instanceof CopilotChangeBusy) {
    try {
      ctx.diagLog?.(`copilot token: change in progress; marker: ${copilotBusyPath()}`);
    } catch {
      // the log must not hide the answer
    }
    return new HttpError(409, e.message);
  }
  try {
    ctx.diagLog?.(e instanceof KeyError ? `copilot token: keychain ${e.code}` : e instanceof StoreError ? `copilot token: ${basename(e.file)} ${e.kind}` : "copilot token: unexpected error");
  } catch {
    // the log must not hide the answer
  }
  // an unconfirmed write or removal is a KeyError too, but the secret store may have made the change
  const unchanged = e instanceof KeyError && !(e instanceof KeyWriteUnconfirmed) && !(e instanceof KeyRemoveUnconfirmed);
  return new HttpError(500, unchanged ? certain : unsure);
}

export const copilotTokenRoutes: Route = async (ctx, req, res, seg, method, user) => {
  if (seg[0] !== "admin" || seg[1] !== "copilot") return false;
  if (seg.length === 2 && method === "GET") {
    let tokenSet: boolean;
    try {
      tokenSet = await hasCopilotTokenAsync();
    } catch (e) {
      throw copilotFailure(ctx, e, "the secret store could not be read; see the server log", "the secret store could not be read; see the server log");
    }
    return send(res, 200, { tokenSet }), true;
  }
  if (seg[2] === "token" && seg.length === 3 && method === "PUT") {
    const { token } = await readJson(req);
    if (typeof token !== "string") throw new HttpError(400, "the token must be text");
    try {
      checkAiToken(token);
    } catch (e) {
      if (e instanceof Error) throw new HttpError(400, e.message);
      throw e;
    }
    try {
      await setCopilotTokenAsync(token, user.id);
    } catch (e) {
      throw copilotFailure(ctx, e, "the token was not stored; see the server log", "the token may have been stored, but the change could not be confirmed; see the server log");
    }
    return send(res, 200, { tokenSet: true }), true;
  }
  if (seg[2] === "token" && seg.length === 3 && method === "DELETE") {
    let removed: boolean;
    try {
      removed = await clearCopilotTokenAsync(user.id);
    } catch (e) {
      throw copilotFailure(ctx, e, "the token was not removed; see the server log", "the token may have been removed, but the change could not be confirmed; see the server log");
    }
    return send(res, 200, { removed }), true;
  }
  return false;
};
