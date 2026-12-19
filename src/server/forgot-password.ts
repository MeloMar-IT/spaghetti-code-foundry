import type { IncomingMessage, ServerResponse } from "node:http";
import { writeAudit } from "../auth/audit.js";
import { hasIdentityProvider } from "../auth/identity.js";
import { claimResetMailLocked, dropResetMailLocked, endResetMail, leftResetMails, RESET_MAIL_BOOT, readResetMails, readResetMailToken, type ResetMail } from "../auth/reset-mails.js";
import { sessionId } from "../auth/sessions.js";
import { withAuthLock } from "../auth/store.js";
import { findUserByEmail, liveResetEmail, newPasswordLink, UserError, type User } from "../auth/users.js";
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
/** The answer, for every address, when no more mail can be accepted (#1427). */
export const RESET_BUSY = "Too many password reset requests right now. Try again in a minute.";
export const RESET_BUSY_RETRY_S = 10;
/** How long after a pass that left work the next one runs. Passes go on for the lifetime of a link. */
export const RESET_RESUME_RETRY_MS = 60_000;
const RESET_RESUME_MAX_MS = 24 * 60 * 60 * 1000;
const RESET_LOCK_WAIT_MS = 500;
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

interface LinkMail {
  userId: string;
  email: string;
  token: string;
}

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
    made = await newPasswordLink(found.id, { keepPassword: true, expectEmail: found.email, mailPending: true });
  } catch (e) {
    if (e instanceof UserError) return "skipped";
    log?.("auth: password reset link not stored");
    return "failed";
  }
  if (made.mailKept === false) log?.("auth: password reset mail is not kept for a restart");
  return sendLink(cfg, { userId: made.user.id, email: made.user.email, token: made.token }, opts);
}

/** Mails the link, writes the audit line and removes what was kept for a restart. Never throws. */
async function sendLink(cfg: Config, mail: LinkMail, opts: { log?: (msg: string) => void; send?: ResetSender }): Promise<"sent" | "failed"> {
  const log = opts.log;
  let result: "sent" | "failed" = "failed";
  const link = appLink(appBase(cfg.server.public_url), `#/set-password/${mail.token}`);
  if (link !== undefined) {
    try {
      const sent = await (opts.send ?? sendResetMail)(cfg, mail.email, link, log);
      if (sent.sent) result = "sent";
    } catch {
      // reported below
    }
  }
  if (result === "failed") log?.("mail: password reset mail not sent");
  try {
    writeAudit("anonymous", { action: "password-reset-mail", result: result === "sent" ? "ok" : "failed", userId: mail.userId }, 0);
  } catch {
    log?.("audit: audit.jsonl not written (password-reset-mail)");
  }
  if (!endResetMail(sessionId(mail.token))) log?.("auth: password reset mail record not removed");
  return result;
}

interface ResetState {
  closing: boolean;
  pending: Set<Promise<void>>;
  /** A resume loop runs or waits for its next pass. */
  resuming: boolean;
  resumeTimer?: NodeJS.Timeout;
}
const states = new WeakMap<ApiContext, ResetState>();
const stateOf = (ctx: ApiContext): ResetState => {
  let s = states.get(ctx);
  if (!s) {
    s = { closing: false, pending: new Set(), resuming: false };
    states.set(ctx, s);
  }
  return s;
};

/** Takes a send place: the work counts as pending until the returned function is called. */
function takePlace(state: ResetState): () => void {
  let release!: () => void;
  const tracked = new Promise<void>((resolve) => {
    release = () => {
      state.pending.delete(tracked);
      resolve();
    };
  });
  state.pending.add(tracked);
  return release;
}

/** Registers `work` to start when the response is done (finished or closed), once. It counts as pending from now on. */
function afterResponse(state: ResetState, res: ServerResponse, work: () => Promise<unknown>, onError: () => void): void {
  const release = takePlace(state);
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
  clearTimeout(state.resumeTimer);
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

export interface ResumeOptions {
  send?: ResetSender;
  alive?: (pid: number) => boolean;
  retryMs?: number;
}

/** Checks one left-over record under the lock and claims it. Undefined: nothing to send. Throws when it cannot be told. */
function claimLeft(record: ResetMail, alive?: (pid: number) => boolean): LinkMail | undefined {
  return withAuthLock(() => {
    const now = Date.now();
    const current = leftResetMails(readResetMails(), now, alive).find((m) => m.linkId === record.linkId);
    if (!current) return undefined;
    const email = liveResetEmail(current.userId, current.linkId, now);
    const token = email === undefined ? undefined : readResetMailToken(current.linkId);
    if (email === undefined || token === undefined) {
      dropResetMailLocked(current.linkId);
      return undefined;
    }
    claimResetMailLocked(current.linkId);
    return { userId: current.userId, email, token };
  }, RESET_LOCK_WAIT_MS);
}

/** One pass over the left-over records, one at a time. True when another pass is needed. */
async function resumePass(ctx: ApiContext, state: ResetState, opts: ResumeOptions): Promise<boolean> {
  const log = ctx.opts.log;
  const failed = () => log?.("auth: a password reset mail cannot be sent again yet");
  let records: ResetMail[];
  try {
    records = readResetMails();
  } catch {
    failed();
    return true;
  }
  const left = leftResetMails(records, Date.now(), opts.alive);
  // a record of another process that may still be alive is looked at again later
  let again = records.some((m) => m.boot !== RESET_MAIL_BOOT && !left.some((l) => l.linkId === m.linkId));
  for (const record of left) {
    if (state.closing) return false;
    const cfg = ctx.config();
    if (!resetMailReady(cfg) || state.pending.size >= MAX_RESET_SENDS) return true;
    const release = takePlace(state);
    try {
      const mail = claimLeft(record, opts.alive);
      if (mail) await sendLink(cfg, mail, { log, ...(opts.send ? { send: opts.send } : {}) });
    } catch {
      failed();
      again = true;
    } finally {
      release();
    }
  }
  return again;
}

/**
 * Sends the reset mails an earlier process left, with the same link (#1427). Resolves after the first pass; further
 * passes run on a timer while work is left. One loop per context. Never rejects; logs fixed words only.
 */
export async function resumeResetMails(ctx: ApiContext, opts: ResumeOptions = {}): Promise<void> {
  const state = stateOf(ctx);
  if (state.resuming || state.closing) return;
  state.resuming = true;
  const until = Date.now() + RESET_RESUME_MAX_MS;
  const pass = async (): Promise<void> => {
    let again = false;
    try {
      again = await resumePass(ctx, state, opts);
    } catch {
      ctx.opts.log?.("auth: password reset mails cannot be resumed");
    }
    if (!again || state.closing || Date.now() >= until) {
      state.resuming = false;
      return;
    }
    state.resumeTimer = setTimeout(() => void pass(), opts.retryMs ?? RESET_RESUME_RETRY_MS);
    state.resumeTimer.unref();
  };
  await pass();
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
  // Before counting and for every address alike. Nothing is awaited from here to afterResponse, so a 200 has its place.
  const state = stateOf(ctx);
  if (state.closing || state.pending.size >= MAX_RESET_SENDS) {
    throw new HttpError(503, RESET_BUSY, { "retry-after": String(RESET_BUSY_RETRY_S) });
  }
  t.resetClients.count(client);
  if (fits) t.resetAddresses.count(email);
  send(res, 200, { message: FORGOT_ANSWER });
  if (!fits) return;
  const log = ctx.opts.log;
  afterResponse(
    state,
    res,
    () => deliverPasswordReset(ctx.config(), email, { log, ...(sender ? { send: sender } : {}) }),
    () => log?.("auth: password reset failed"),
  );
}
