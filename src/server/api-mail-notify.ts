import { mailDeliverable, mailNotifyOf, setMailNotify, type MailNotify } from "../auth/mail-notify.js";
import { UserError, type User } from "../auth/users.js";
import { mailReady } from "../mail/settings.js";
import { guarded } from "./api-auth.js";
import { HttpError, readJson, send } from "./http.js";
import type { ApiContext, Route } from "./server.js";
import { asParam } from "./view-as.js";

// GET and PUT /api/account/mail-notifications (#1375): the caller's own e-mail switches. There is no account id: a call
// with `?as=` (a preview of another account) is refused. The switches are open only while e-mail is set up and the
// account has a real address.

export const MAIL_NOTIFY_NOT_IN_PREVIEW = "the e-mail notifications of another account are not shown or changed";
export const MAIL_NOTIFY_OFF = "e-mail is not set up, or this account has no e-mail address to notify";

const available = (ctx: ApiContext, user: User) => mailReady(ctx.config()) && mailDeliverable(user);
const fields = (ctx: ApiContext, user: User) => ({ available: available(ctx, user), ...mailNotifyOf(user) });

export const mailNotifyRoutes: Route = async (ctx, req, res, seg, method, user) => {
  if (seg.length !== 2 || seg[0] !== "account" || seg[1] !== "mail-notifications") return false;
  if (method !== "GET" && method !== "PUT") return false;
  if (asParam(req) !== undefined) throw new HttpError(403, MAIL_NOTIFY_NOT_IN_PREVIEW);
  if (method === "GET") return send(res, 200, fields(ctx, user)), true;
  const body = await readJson(req);
  const change: Partial<MailNotify> = {};
  for (const [k, v] of Object.entries(body)) {
    if ((k !== "needs" && k !== "done") || typeof v !== "boolean") throw new HttpError(400, 'only "needs" and "done" (true or false) are accepted');
    change[k] = v;
  }
  if (change.needs === undefined && change.done === undefined) throw new HttpError(400, '"needs" or "done" is required');
  if (!available(ctx, user)) throw new HttpError(409, MAIL_NOTIFY_OFF);
  await guarded(ctx, () => {
    try {
      const next = setMailNotify(user.id, change);
      send(res, 200, { available: true, ...mailNotifyOf(next) });
    } catch (e) {
      if (e instanceof UserError) throw new HttpError(e.code === "not-found" ? 404 : 403, e.message);
      throw e;
    }
  });
  return true;
};
