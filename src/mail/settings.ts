import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { appendAuditLocked, auditAction, prepareAuditLocked } from "../auth/audit.js";
import { StoreError, withAuthLock } from "../auth/store.js";
import type { Config } from "../config.js";
import { addItem, deleteItem, findItemAsync, hasItem, KeyError } from "../credentials/keychain.js";
import "../credentials/secret-file.js"; // registers the encrypted file backend of keychain.ts
import { hideValueSource } from "../credentials/redact.js";
import { beginMailIntentLocked, endMailIntentLocked, intentRef, withMailLock } from "./intents.js";
import { DEFAULT_PORTS, sendMail, SmtpError, type SendMailOptions, type SmtpSettings } from "./smtp.js";

/**
 * The mail settings and the SMTP password (#1373). Only this module reads the password. It never goes into
 * `process.env`, `config.yaml`, the audit log, a log line, an answer or an error.
 */
export const SMTP_PASSWORD_SERVICE = "spaghetti-code-foundry";
export const SMTP_PASSWORD_ACCOUNT = "smtp-password";
export const SMTP_PASSWORD_MAX = 1024;
const AUDIT_TARGET = "smtp";
const UNVERIFIED = "stored value not verified; the password may have changed";

type Log = (message: string) => void;

/** The values this process has read or is about to store. Add-only until restart, so a replaced password stays hidden. */
const seen = new Set<string>();

function hide(value: string): void {
  seen.add(value);
  hideValueSource("smtp-password", () => seen);
}

/** The mail server with its port filled in, or undefined when e-mail is off. */
export function smtpSettings(cfg: Pick<Config, "mail">): (Omit<SmtpSettings, "from"> & { from?: string }) | undefined {
  const { host, port, security, user, from } = cfg.mail;
  if (!host) return undefined;
  return { host, port: port ?? DEFAULT_PORTS[security], security, ...(user ? { user } : {}), ...(from ? { from } : {}) };
}

/** Throws when the value cannot be a password. The message never holds it. */
export function checkSmtpPassword(v: unknown): asserts v is string {
  if (typeof v !== "string") throw new Error("the password must be text");
  // Existing mail passwords can be short (issued by another service), so only "not empty" is required here.
  if (v.length < 1) throw new Error("the password must not be empty");
  if (v.length > SMTP_PASSWORD_MAX) throw new Error(`the password must be at most ${SMTP_PASSWORD_MAX} characters`);
  if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(v)) throw new Error("the password must be one line without control characters");
}

/** Whether a password is stored. Does not read it. No Keychain: false. Other Keychain errors throw. */
export function hasSmtpPassword(): boolean {
  try {
    return hasItem(SMTP_PASSWORD_SERVICE, SMTP_PASSWORD_ACCOUNT);
  } catch (e) {
    if (e instanceof KeyError && e.code === "unsupported") return false;
    throw e;
  }
}

/**
 * Stores the password with an audit trail that survives a crash (#1419). Under one lock: the audit log is opened, an
 * intent is saved, then the Keychain is changed, then the outcome line is written and the intent removed. A log or an
 * intent file that cannot be written stops the change before it starts.
 */
export function setSmtpPassword(v: unknown, by = "cli", log?: Log): void {
  checkSmtpPassword(v);
  // Before the store: addItem writes first and checks after, so a failed read-back can leave the item stored.
  hide(v);
  withAuthLock(() => {
    const id = randomUUID();
    const ref = intentRef(id);
    const ok = prepareAuditLocked(by, { action: "mail-password-set", result: "ok", target: AUDIT_TARGET, detail: ref });
    try {
      beginMailIntentLocked("mail-password-set", by, id);
      try {
        addItem(SMTP_PASSWORD_SERVICE, SMTP_PASSWORD_ACCOUNT, v);
      } catch (e) {
        // addItem writes before it checks, so a failed check can leave the new password stored: say so in the audit log
        try {
          appendAuditLocked(by, { action: "mail-password-set", result: "failed", target: AUDIT_TARGET, detail: `${UNVERIFIED} ${ref}` });
          endMailIntentLocked(id);
        } catch {
          log?.("audit: audit.jsonl not written (mail-password-set)");
        }
        throw e;
      }
      try {
        ok.write();
        endMailIntentLocked(id);
      } catch {
        // the intent stays: the next start writes the line
        log?.("audit: audit.jsonl not written (mail-password-set)");
      }
    } finally {
      ok.close();
    }
  });
}

/** Removes the password. Returns false when there was none. */
export function clearSmtpPassword(by = "cli", log?: Log): boolean {
  const removed = withAuthLock(() => {
    try {
      return deleteItem(SMTP_PASSWORD_SERVICE, SMTP_PASSWORD_ACCOUNT);
    } catch (e) {
      if (e instanceof KeyError && e.code === "unsupported") return false;
      throw e;
    }
  });
  if (removed) auditAction(log, by, "mail-password-clear", AUDIT_TARGET);
  return removed;
}

/** The stored password; `missing` when there is none, `unreadable` when it cannot be told or is not valid. */
async function readSmtpPassword(log?: Log): Promise<{ value: string } | "missing" | "unreadable"> {
  try {
    const value = await findItemAsync(SMTP_PASSWORD_SERVICE, SMTP_PASSWORD_ACCOUNT);
    if (value === undefined) return "missing";
    hide(value);
    checkSmtpPassword(value);
    return { value };
  } catch (e) {
    if (e instanceof KeyError && e.code === "unsupported") return "missing";
    log?.(`mail: ${e instanceof KeyError ? `keychain ${e.code}` : "stored password not-valid"}`);
    return "unreadable";
  }
}

let testTransport: SendMailOptions | undefined;

/** Tests only: the transport of every test send. */
export function setSmtpTransportForTests(opts: SendMailOptions | undefined): void {
  if (opts !== undefined && !process.env.VITEST && process.env.NODE_ENV !== "test") throw new Error("the mail test hook is for tests only");
  testTransport = opts;
}

/** Asked just before a mail starts: `go`, or why it must not start (`retired`, or `dead`: its link was replaced or ran out). */
export type StartVerdict = "go" | "retired" | "dead";

export type TestMailResult = { sent: true; to: string } | { sent: false; error: string; unconfirmed?: true; notStarted?: Exclude<StartVerdict, "go"> };

async function trySend(
  cfg: Config,
  message: { to: string; subject: string; text: string },
  log: Log | undefined,
  opts: SendMailOptions | undefined,
  start?: () => StartVerdict,
): Promise<TestMailResult> {
  const settings = smtpSettings(cfg);
  if (!settings) return { sent: false, error: "e-mail is off: no mail server is set" };
  const stored = await readSmtpPassword(log);
  if (stored === "unreadable") return { sent: false, error: "the stored password could not be read; see the server log" };
  // checked after the awaited read and right before the connection: nothing that changed during the read is sent
  const verdict = start?.() ?? "go";
  if (verdict !== "go") return { sent: false, error: `not sent: ${verdict === "retired" ? "the install is retired" : "the link is no longer live"}`, notStarted: verdict };
  try {
    await sendMail({ ...settings, from: settings.from ?? "" }, stored === "missing" ? undefined : stored.value, message, opts);
    return { sent: true, to: message.to };
  } catch (e) {
    if (e instanceof SmtpError) return { sent: false, error: e.message, ...(e.unconfirmed ? { unconfirmed: true as const } : {}) };
    log?.("mail: unexpected error");
    return { sent: false, error: "the e-mail could not be sent; see the server log" };
  }
}

/**
 * Sends the test e-mail to `to` and writes the `mail-test` audit line, `ok` or `failed`. Before it connects, the audit
 * log is checked and an intent is saved; without both, nothing is sent. The outcome line carries the intent's reference.
 */
export async function sendTestMail(cfg: Config, to: string, by: string, log?: Log, opts: SendMailOptions | undefined = testTransport): Promise<TestMailResult> {
  const message = {
    to,
    subject: "Test e-mail from Spaghetti Code Foundry",
    text: "This is a test e-mail from Spaghetti Code Foundry.\nThe mail server settings work.\n",
  };
  const id = randomUUID();
  const ref = intentRef(id);
  try {
    withMailLock(() => {
      prepareAuditLocked(by, { action: "mail-test", result: "ok", target: AUDIT_TARGET, detail: ref }).close();
      beginMailIntentLocked("mail-test", by, id);
    });
  } catch (e) {
    log?.(`audit: ${e instanceof StoreError ? `${basename(e.file)} ${e.kind}` : "audit log"} (mail-test)`);
    return { sent: false, error: "the audit log cannot be written; see the server log" };
  }
  const result = await trySend(cfg, message, log, opts);
  try {
    withMailLock(() => {
      appendAuditLocked(by, { action: "mail-test", result: result.sent ? "ok" : "failed", target: AUDIT_TARGET, detail: ref });
      endMailIntentLocked(id);
    });
  } catch {
    // the intent stays: the next start writes the line
    log?.("audit: audit.jsonl not written (mail-test)");
  }
  return result;
}

/** Is e-mail set up: a mail server and a sender address? */
export const mailReady = (cfg: Pick<Config, "mail">): boolean => !!smtpSettings(cfg)?.from;

/** `sent`; `uncertain` (the server may have taken it, its answer was lost: not repeated); `failed` (tried again later). */
export type NoticeMailResult = "sent" | "uncertain" | "failed";

/**
 * Sends a notification e-mail (#1375). Never throws, writes no audit line. Logs only a fixed category and the reply
 * code, never the server's text (it can quote the address).
 */
export async function sendNoticeMail(cfg: Config, to: string, msg: { subject: string; text: string }, log?: Log, opts: SendMailOptions | undefined = testTransport): Promise<NoticeMailResult> {
  try {
    const settings = smtpSettings(cfg);
    if (!settings?.from) {
      log?.("mail: not ready");
      return "failed";
    }
    const stored = await readSmtpPassword(log);
    if (stored === "unreadable") return "failed";
    try {
      await sendMail({ ...settings, from: settings.from }, stored === "missing" ? undefined : stored.value, { to, subject: msg.subject, text: msg.text }, opts);
      return "sent";
    } catch (e) {
      if (e instanceof SmtpError && e.unconfirmed) {
        log?.("mail: unconfirmed");
        return "uncertain";
      }
      log?.(e instanceof SmtpError && e.reply !== undefined ? `mail: refused ${e.reply}` : "mail: error");
      return "failed";
    }
  } catch {
    log?.("mail: error");
    return "failed";
  }
}

/** Sends the password reset link (#1374) to `to`. No audit line here: the caller writes `password-reset-mail`. The link is never logged. */
export async function sendResetMail(cfg: Config, to: string, link: string, log?: Log, opts: SendMailOptions | undefined = testTransport, start?: () => StartVerdict): Promise<TestMailResult> {
  const text =
    "Someone asked to reset the password of your Spaghetti Code Foundry account.\n" +
    "To choose a new password, open this link. It works once, for 24 hours:\n\n" +
    `${link}\n\n` +
    "If you did not ask for this, ignore this e-mail. Your password stays as it is.\n";
  return trySend(cfg, { to, subject: "Reset your Spaghetti Code Foundry password", text }, log, opts, start);
}
