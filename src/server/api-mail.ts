import { basename } from "node:path";
import { StoreError } from "../auth/store.js";
import { KeyError } from "../credentials/keychain.js";
import { checkSmtpPassword, clearSmtpPassword, hasSmtpPassword, sendTestMail, setSmtpPassword, smtpSettings } from "../mail/settings.js";
import { HttpError, readJson, send } from "./http.js";
import type { Route } from "./server.js";

/** The mail server routes (#1373): admin only (src/server/permissions.ts). */

/** Logs a password failure in fixed words (never the error text, which could hold a value) and returns the answer. */
function mailFailure(ctx: Parameters<Route>[0], e: unknown, message: string): HttpError {
  try {
    ctx.diagLog?.(e instanceof KeyError ? `mail: keychain ${e.code}` : e instanceof StoreError ? `mail: ${basename(e.file)} ${e.kind}` : "mail: unexpected error");
  } catch {
    // the log must not hide the answer
  }
  return new HttpError(500, message);
}

let sending = false;

export const mailRoutes: Route = async (ctx, req, res, seg, method, user) => {
  if (seg[0] !== "admin" || seg[1] !== "mail") return false;
  if (seg.length === 2 && method === "GET") {
    const cfg = ctx.config();
    let passwordSet: boolean;
    try {
      passwordSet = hasSmtpPassword();
    } catch (e) {
      throw mailFailure(ctx, e, "the Keychain could not be read; see the server log");
    }
    const smtp = smtpSettings(cfg);
    const { host = "", port, security, user: smtpUser = "", from = "" } = cfg.mail;
    return send(res, 200, { enabled: !!smtp, host, port: smtp?.port ?? port ?? null, security, user: smtpUser, from, passwordSet }), true;
  }
  if (seg[2] === "password" && seg.length === 3 && method === "PUT") {
    const { password } = await readJson(req);
    try {
      checkSmtpPassword(password);
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    try {
      setSmtpPassword(password, user.id, ctx.diagLog);
    } catch (e) {
      throw mailFailure(ctx, e, "the password could not be stored and checked; see the server log");
    }
    return send(res, 200, { passwordSet: true }), true;
  }
  if (seg[2] === "password" && seg.length === 3 && method === "DELETE") {
    try {
      return send(res, 200, { removed: clearSmtpPassword(user.id, ctx.diagLog) }), true;
    } catch (e) {
      throw mailFailure(ctx, e, "the password was not removed; see the server log");
    }
  }
  if (seg[2] === "test" && seg.length === 3 && method === "POST") {
    const cfg = ctx.config();
    const smtp = smtpSettings(cfg);
    if (!smtp) throw new HttpError(400, "set the mail server in Settings first");
    if (!smtp.from) throw new HttpError(400, "set the sender address in Settings first");
    if (sending) throw new HttpError(409, "a test e-mail is being sent; wait for it to finish");
    sending = true;
    try {
      // the recipient is always the signed-in admin: the body is not read
      return send(res, 200, await sendTestMail(cfg, user.email, user.id, ctx.diagLog)), true;
    } finally {
      sending = false;
    }
  }
  return false;
};
