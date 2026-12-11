import type { IncomingMessage, ServerResponse } from "node:http";
import { writeAudit } from "../auth/audit.js";
import { hasIdentityProvider } from "../auth/identity.js";
import { findUserByEmail, newPasswordLink, UserError, type User } from "../auth/users.js";
import type { Config } from "../config.js";
import { sendResetMail, smtpSettings, type TestMailResult } from "../mail/settings.js";
import { appBase, appLink } from "../public-url.js";
import { HttpError, readJson, send, str } from "./http.js";
import type { ApiContext } from "./server.js";
import { retryAfter, verdictText, worst, type Throttle } from "./sign-in-throttle.js";

/**
 * POST /api/forgot-password (#1374): a one-time set-password link by e-mail. The answer is the same for every address.
 * Nothing that depends on the account runs before the answer is finished: the lookup, the link and the send start
 * when the response is done. The token, the link and the address never go into a log or an audit line.
 */
export const FORGOT_ANSWER = "If an account exists, a link was sent.";
export const RESET_OFF = "password reset by e-mail is not set up";
/** At most this many reset mails are accepted (waiting or running) at the same time. */
export const MAX_RESET_SENDS = 4;
/** On shutdown, accepted reset work is waited for this long, in ms. */
export const RESET_DRAIN_MS = 5000;
const MAX_EMAIL = 254;

export type ResetSender = (cfg: Config, to: string, link: string, log?: (msg: string) => void) => Promise<TestMailResult>;
export type ResetResult = "sent" | "failed" | "skipped";

/** The route is on: a mail host, a sender address and a public address are set, and no identity provider is in charge. */
export function resetMailReady(cfg: Config): boolean {
  return !!smtpSettings(cfg)?.from && appBase(cfg.server.public_url) !== undefined && !hasIdentityProvider();
}

/** A person with a local, active account that has a password and is not the break-glass account. The locked check in `newPasswordLink` decides. */
export const canReset = (u: User): boolean =>
  u.kind !== "service" && u.source !== "provider" && u.status === "active" && u.passwordHash !== undefined && u.breakGlass !== true;

/** Makes the link for the account of `email` and mails it to the stored address. Never throws. */
export async function deliverPasswordReset(cfg: Config, email: string, opts: { log?: (msg: string) => void; send?: ResetSender } = {}): Promise<ResetResult> {
  const log = opts.log;
  let found: User | undefined;
  try {
    found = findUserByEmail(email);
  } catch {
    log?.("auth: password reset cannot read the accounts");
    return "skipped";
  }
  if (!found || !canReset(found)) return "skipped";
  let made;
  try {
    made = await newPasswordLink(found.id, { keepPassword: true, expectEmail: found.email });
  } catch (e) {
    if (e instanceof UserError) return "skipped";
    log?.("auth: password reset link not stored");
    return "failed";
  }
  let result: ResetResult = "failed";
  const link = appLink(appBase(cfg.server.public_url), `#/set-password/${made.token}`);
  if (link !== undefined) {
    try {
      const sent = await (opts.send ?? sendResetMail)(cfg, made.user.email, link, log);
      if (sent.sent) result = "sent";
    } catch {
      // reported below
    }
  }
  if (result === "failed") log?.("mail: password reset mail not sent");
  try {
    writeAudit("anonymous", { action: "password-reset-mail", result: result === "sent" ? "ok" : "failed", userId: made.user.id }, 0);
  } catch {
    log?.("audit: audit.jsonl not written (password-reset-mail)");
  }
  return result;
}

interface ResetState {
  closing: boolean;
  pending: Set<Promise<void>>;
}
const states = new WeakMap<ApiContext, ResetState>();
const stateOf = (ctx: ApiContext): ResetState => {
  let s = states.get(ctx);
  if (!s) {
    s = { closing: false, pending: new Set() };
    states.set(ctx, s);
  }
  return s;
};

/** Registers `work` to start when the response is done (finished or closed), once. It counts as pending from now on. */
function afterResponse(state: ResetState, res: ServerResponse, work: () => Promise<unknown>, onError: () => void): void {
  let release!: () => void;
  const tracked = new Promise<void>((resolve) => {
    release = () => {
      state.pending.delete(tracked);
      resolve();
    };
  });
  state.pending.add(tracked);
  let started = false;
  const start = () => {
    if (started) return;
    started = true;
    work().then(release, () => {
      onError();
      release();
    });
  };
  res.once("finish", start);
  res.once("close", start);
}

const settled = (state: ResetState): Promise<unknown> => Promise.allSettled([...state.pending]);

/** Shutdown: accept no new reset work, then wait for the accepted work for at most `ms`. Never rejects. */
export async function closeResets(ctx: ApiContext, ms: number = RESET_DRAIN_MS): Promise<void> {
  const state = stateOf(ctx);
  state.closing = true;
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref();
  });
  try {
    await Promise.race([settled(state), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Tests: how many accepted reset mails are still waiting or running. */
export function resetMailsPending(ctx: ApiContext): number {
  return stateOf(ctx).pending.size;
}

/** Tests: resolves when all accepted reset work is done. */
export async function resetMailsSettled(ctx: ApiContext): Promise<void> {
  const state = stateOf(ctx);
  while (state.pending.size > 0) await settled(state);
}

export interface ResetThrottles {
  resetAddresses: Throttle;
  resetClients: Throttle;
}

export async function forgotPasswordRoute(
  ctx: ApiContext,
  req: IncomingMessage,
  res: ServerResponse,
  t: ResetThrottles,
  client: string,
  sender?: ResetSender,
): Promise<void> {
  const cfg = ctx.config();
  if (!resetMailReady(cfg)) throw new HttpError(404, RESET_OFF);
  const body = await readJson(req);
  const email = str(body, "email").trim().toLowerCase();
  const fits = email.length <= MAX_EMAIL;
  const v = worst(t.resetClients.check(client), fits ? t.resetAddresses.check(email) : { kind: "open" });
  if (v.kind !== "open") throw new HttpError(429, verdictText(v), { "retry-after": String(retryAfter(v.waitMs)) });
  t.resetClients.count(client);
  if (fits) t.resetAddresses.count(email);
  send(res, 200, { message: FORGOT_ANSWER });
  if (!fits) return;
  const state = stateOf(ctx);
  if (state.closing) return;
  if (state.pending.size >= MAX_RESET_SENDS) {
    ctx.opts.log?.("auth: password reset skipped, too many at once");
    return;
  }
  const log = ctx.opts.log;
  afterResponse(
    state,
    res,
    () => deliverPasswordReset(ctx.config(), email, { log, ...(sender ? { send: sender } : {}) }),
    () => log?.("auth: password reset failed"),
  );
}
