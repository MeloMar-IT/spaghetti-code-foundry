import { basename } from "node:path";
import { checkAiToken } from "../auth/ai-token.js";
import { clearDeployToken, hasDeployToken, hideStoredDeployToken, setDeployToken } from "../auth/deploy-token.js";
import { StoreError } from "../auth/store.js";
import { KeyError, KeyRemoveUnconfirmed, KeyWriteUnconfirmed } from "../credentials/keychain.js";
import { HttpError, readJson, send } from "./http.js";
import type { Route } from "./server.js";

/** The deploy token routes (#1789): admin only, never granted (src/server/permissions.ts). The token is never in an answer or a log line. */

/**
 * Logs a failure in fixed words (never the error text, which could hold a value) and returns the answer. Only a
 * plain KeyError is certain that nothing changed (not the unconfirmed write or removal); any other error may come after the change.
 */
function deployFailure(ctx: Parameters<Route>[0], e: unknown, certain: string, unsure: string): HttpError {
  try {
    ctx.diagLog?.(e instanceof KeyError ? `deploy token: keychain ${e.code}` : e instanceof StoreError ? `deploy token: ${basename(e.file)} ${e.kind}` : "deploy token: unexpected error");
  } catch {
    // the log must not hide the answer
  }
  const unchanged = e instanceof KeyError && !(e instanceof KeyWriteUnconfirmed) && !(e instanceof KeyRemoveUnconfirmed);
  return new HttpError(500, unchanged ? certain : unsure);
}

export const deployTokenRoutes: Route = async (ctx, req, res, seg, method, user) => {
  if (seg[0] !== "admin" || seg[1] !== "deploy") return false;
  if (seg.length === 2 && method === "GET") {
    let tokenSet: boolean;
    try {
      tokenSet = hasDeployToken();
    } catch (e) {
      throw deployFailure(ctx, e, "the secret store could not be read; see the server log", "the secret store could not be read; see the server log");
    }
    // a value the command line stored or replaced is learned here, so the redactor hides it in this process
    if (tokenSet) await hideStoredDeployToken(ctx.diagLog);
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
      setDeployToken(token, user.id);
    } catch (e) {
      throw deployFailure(ctx, e, "the token was not stored; see the server log", "the token may have been stored, but the change could not be confirmed; see the server log");
    }
    return send(res, 200, { tokenSet: true }), true;
  }
  if (seg[2] === "token" && seg.length === 3 && method === "DELETE") {
    let removed: boolean;
    try {
      removed = clearDeployToken(user.id);
    } catch (e) {
      throw deployFailure(ctx, e, "the token was not removed; see the server log", "the token may have been removed, but the change could not be confirmed; see the server log");
    }
    return send(res, 200, { removed }), true;
  }
  return false;
};
