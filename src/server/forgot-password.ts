import type { IncomingMessage, ServerResponse } from "node:http";
import { writeAudit } from "../auth/audit.js";
import { hasIdentityProvider } from "../auth/identity.js";
import {
  ResetMailNotKept,
  claimResetMailLocked,
  dropResetMail,
  holdResetMail,
  leftResetMails,
  noteResetMailFailed,
  noteResetMailSent,
  readResetMails,
  readResetMailToken,
  releaseResetMail,
  resetMailDue,
  resetMailSentHere,
  type ResetMail,
} from "../auth/reset-mails.js";
import { sessionId } from "../auth/sessions.js";
import { withAuthLock } from "../auth/store.js";
import { findUserByEmail, leftResetRecord, liveResetEmail, newPasswordLink, UserError, type User } from "../auth/users.js";
import type { Config } from "../config.js";
import { sendResetMail, smtpSettings, type StartVerdict, type TestMailResult } from "../mail/settings.js";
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

export type ResetSender = (cfg: Config, to: string, link: string, log?: (msg: string) => void, start?: () => StartVerdict) => Promise<TestMailResult>;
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

export interface DeliverOptions {
  log?: (msg: string) => void;
  send?: ResetSender;
  /** Called when a record stays behind, so a later pass takes care of it. */
  retry?: () => void;
  /** The wait after the first failed send; it doubles with each further one. */
  retryMs?: number;
}

/** Makes the link for the account of `email` and mails it to the stored address. Never throws. */
export async function deliverPasswordReset(cfg: Config, email: string, opts: DeliverOptions = {}): Promise<ResetResult> {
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
    made = await newPasswordLink(found.id, {
      keepPassword: true,
      expectEmail: found.email,
      mailPending: true,
      onUnlockFailed: () => log?.("auth: the auth lock was not released"),
    });
  } catch (e) {
    if (leftResetRecord(e)) opts.retry?.();
    if (e instanceof UserError) return "skipped";
    log?.(e instanceof ResetMailNotKept ? "auth: password reset mail cannot be kept; the earlier link stays" : "auth: password reset link not stored");
    return "failed";
  }
  const linkId = sessionId(made.token);
  try {
    if (made.mailKept === false) log?.("auth: password reset mail is not kept for a restart");
    const { result, left } = await sendLink(
      cfg,
      { userId: made.user.id, email: made.user.email, token: made.token },
      { log: opts.log, send: opts.send, retryMs: opts.retryMs, start: liveStart(made.user.id, linkId) },
    );
    if (left || made.recordsLeft) opts.retry?.();
    return result;
  } finally {
    releaseResetMail(linkId);
  }
}

/** True while the record of the link is there, or when that cannot be told. */
function hasRecord(linkId: string): boolean {
  try {
    return readResetMails().some((m) => m.linkId === linkId);
  } catch {
    return true;
  }
}

/**
 * Mails the link and writes the audit line. A send that may have reached the server ends what was kept for a restart; a
 * send that failed keeps it for a later try. `left`: a record stays behind. The caller holds the link. Never throws.
 */
interface SendLinkOptions {
  log?: (msg: string) => void;
  send?: ResetSender;
  retryMs?: number;
  /** Asked before the mail starts and again after the SMTP password is read (see `liveStart`). */
  start?: () => StartVerdict;
}

/**
 * What a send checks before it starts: the install is not retired (recovery only), and the link is still live: a newer
 * request may have replaced it, or it has run out. Never throws.
 */
const liveStart =
  (userId: string, linkId: string, off?: () => boolean) =>
  (): StartVerdict => {
    if (off?.()) return "retired";
    try {
      return liveResetEmail(userId, linkId) === undefined ? "dead" : "go";
    } catch {
      return "go"; // the accounts cannot be read: the mail goes as it did before this check
    }
  };

/**
 * A send that did not start. Retired: the record stays until the install is active again, and nothing is written.
 * Dead: the link is no longer live, so its mail is not sent and its record goes. Never throws.
 */
async function notStarted(verdict: Exclude<StartVerdict, "go">, linkId: string, log?: (msg: string) => void): Promise<{ result: "skipped"; left: boolean }> {
  if (verdict === "retired") return { result: "skipped", left: true };
  log?.("auth: password reset mail not sent: its link was replaced or has run out");
  const removed = await dropResetMail(linkId);
  if (!removed) log?.("auth: password reset mail record not removed");
  return { result: "skipped", left: !removed };
}

/** Mails the link, unless it is no longer live, and writes the audit line. Never throws. */
async function sendLink(cfg: Config, mail: LinkMail, opts: SendLinkOptions): Promise<{ result: "sent" | "failed" | "skipped"; left: boolean }> {
  const log = opts.log;
  const linkId = sessionId(mail.token);
  const before = opts.start?.() ?? "go";
  if (before !== "go") return notStarted(before, linkId, log);
  let outcome: "sent" | "unconfirmed" | "retry" = "retry";
  let refused: Exclude<StartVerdict, "go"> | undefined;
  const link = appLink(appBase(cfg.server.public_url), `#/set-password/${mail.token}`);
  if (link !== undefined) {
    try {
      const send: ResetSender = opts.send ?? ((c, to, l, g, s) => sendResetMail(c, to, l, g, undefined, s));
      const sent = await send(cfg, mail.email, link, log, opts.start);
      if (sent.sent) outcome = "sent";
      else if (sent.notStarted) refused = sent.notStarted;
      else if (sent.unconfirmed) outcome = "unconfirmed";
    } catch {
      // reported below
    }
  }
  if (refused !== undefined) return notStarted(refused, linkId, log);
  const result = outcome === "sent" ? "sent" : "failed";
  if (result === "failed") log?.("mail: password reset mail not sent");
  try {
    writeAudit("anonymous", { action: "password-reset-mail", result: result === "sent" ? "ok" : "failed", userId: mail.userId }, 0);
  } catch {
    log?.("audit: audit.jsonl not written (password-reset-mail)");
  }
  if (outcome === "retry") {
    noteResetMailFailed(linkId, opts.retryMs ?? RESET_RESUME_RETRY_MS);
    return { result, left: hasRecord(linkId) };
  }
  // not sent again by this process, also when the record cannot be removed now
  noteResetMailSent(linkId);
  const removed = await dropResetMail(linkId);
  if (!removed) log?.("auth: password reset mail record not removed");
  return { result, left: !removed };
}

interface ResetState {
  closing: boolean;
  pending: Set<Promise<void>>;
  /** A resume loop runs or waits for its next pass. */
  resuming: boolean;
  resumeTimer?: NodeJS.Timeout;
  /** The options of the last start of the loop. */
  opts: ResumeOptions;
  /** New work came in during a pass: run another one. */
  kicked: boolean;
  /** When the loop gives up; new work moves it. */
  until: number;
}
const states = new WeakMap<ApiContext, ResetState>();
const stateOf = (ctx: ApiContext): ResetState => {
  let s = states.get(ctx);
  if (!s) {
    s = { closing: false, pending: new Set(), resuming: false, opts: {}, kicked: false, until: 0 };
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
  /** True while nothing may be claimed or sent (a retired install). */
  off?: () => boolean;
}

/** Claims one left-over record under the lock and holds it. Undefined: not ours to take. Throws when it cannot be told. */
function claimLeft(record: ResetMail, log: ((msg: string) => void) | undefined, alive?: (pid: number) => boolean): ResetMail | undefined {
  return withAuthLock(
    () => {
      const current = leftResetMails(readResetMails(), Date.now(), alive).find((m) => m.linkId === record.linkId);
      // checked before the hold: a held record is not left
      if (!current || !holdResetMail(current.linkId)) return undefined;
      try {
        claimResetMailLocked(current.linkId);
      } catch (e) {
        releaseResetMail(current.linkId);
        throw e;
      }
      return current;
    },
    RESET_LOCK_WAIT_MS,
    () => log?.("auth: the auth lock was not released"),
  );
}

/** Sends one claimed record, or removes it when its link is dead. True when another pass is needed. */
async function sendClaimed(ctx: ApiContext, cfg: Config, claimed: ResetMail, opts: ResumeOptions): Promise<boolean> {
  const { userId, linkId } = claimed;
  if (opts.off?.()) return true;
  const email = liveResetEmail(userId, linkId);
  if (email === undefined) return !(await dropResetMail(linkId));
  const token = await readResetMailToken(linkId);
  if (opts.off?.()) return true; // retired during the read: the record and its token stay until activation
  if (token === undefined) return !(await dropResetMail(linkId));
  // retirement is checked again by sendLink after the awaited password read, and the link after both reads
  const { left } = await sendLink(cfg, { userId, email, token }, { log: ctx.opts.log, send: opts.send, retryMs: opts.retryMs, start: liveStart(userId, linkId, opts.off) });
  return left;
}

/** Removes the record of a link this process sent already. True when another pass is needed. */
async function cleanUpSent(linkId: string): Promise<boolean> {
  if (!holdResetMail(linkId)) return true;
  try {
    return !(await dropResetMail(linkId));
  } finally {
    releaseResetMail(linkId);
  }
}

/** Claims and sends one left-over record. True when another pass is needed. */
async function resumeRecord(ctx: ApiContext, cfg: Config, record: ResetMail, opts: ResumeOptions): Promise<boolean> {
  const claimed = claimLeft(record, ctx.opts.log, opts.alive);
  if (!claimed) return false;
  try {
    return await sendClaimed(ctx, cfg, claimed, opts);
  } finally {
    releaseResetMail(claimed.linkId);
  }
}

/** One pass over the left-over records, one at a time. True when another pass is needed. */
async function resumePass(ctx: ApiContext, state: ResetState): Promise<boolean> {
  const { opts } = state;
  const failed = () => ctx.opts.log?.("auth: a password reset mail cannot be sent again yet");
  if (opts.off?.()) return false;
  let records: ResetMail[];
  try {
    records = readResetMails();
  } catch {
    failed();
    return true;
  }
  const left = leftResetMails(records, Date.now(), opts.alive);
  // a record that is being worked on, or of another process that may still be alive, is looked at again later
  let again = records.some((m) => !left.some((l) => l.linkId === m.linkId));
  for (const record of left) {
    if (state.closing || opts.off?.()) return false;
    const sentHere = resetMailSentHere(record.linkId);
    if (!sentHere && !resetMailDue(record.linkId)) {
      again = true;
      continue;
    }
    const cfg = ctx.config();
    if (!sentHere && (!resetMailReady(cfg) || state.pending.size >= MAX_RESET_SENDS)) return true;
    const release = takePlace(state);
    try {
      const more = sentHere ? await cleanUpSent(record.linkId) : await resumeRecord(ctx, cfg, record, opts);
      again ||= more;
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
 * Sends the reset mails that nobody is working on, with the same link (#1427, #1623): those an earlier process left, and
 * those whose send, claim or cleanup failed here. Resolves after the first pass; further passes run on a timer while
 * work is left. One loop per context; a call while it runs asks for another pass. Never rejects; logs fixed words only.
 */
export async function resumeResetMails(ctx: ApiContext, opts: ResumeOptions = {}): Promise<void> {
  const state = stateOf(ctx);
  state.opts = opts;
  if (opts.off?.() || state.closing) return;
  state.until = Date.now() + RESET_RESUME_MAX_MS;
  if (state.resuming) {
    state.kicked = true;
    return;
  }
  state.resuming = true;
  const pass = async (): Promise<void> => {
    state.kicked = false;
    let again = false;
    try {
      again = await resumePass(ctx, state);
    } catch {
      ctx.opts.log?.("auth: password reset mails cannot be resumed");
    }
    if (!(again || state.kicked) || state.closing || Date.now() >= state.until) {
      state.resuming = false;
      return;
    }
    state.resumeTimer = setTimeout(() => void pass(), state.opts.retryMs ?? RESET_RESUME_RETRY_MS);
    state.resumeTimer.unref();
  };
  await pass();
}

/** New work for the loop: starts it, or keeps it going, with the options it has. */
function kickResetMails(ctx: ApiContext): void {
  void resumeResetMails(ctx, stateOf(ctx).opts);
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
    () => deliverPasswordReset(ctx.config(), email, { log, send: sender, retry: () => kickResetMails(ctx), retryMs: state.opts.retryMs }),
    () => log?.("auth: password reset failed"),
  );
}
