import { randomUUID } from "node:crypto";
import { connect as netConnect, isIP } from "node:net";
import { hostname } from "node:os";
import type { Duplex } from "node:stream";
import { connect as tlsConnect } from "node:tls";

/** A small SMTP client (#1373): one message, one recipient, no retries. */

export type SmtpSecurity = "starttls" | "tls" | "none";

export interface SmtpSettings {
  host: string;
  port: number;
  security: SmtpSecurity;
  user?: string;
  from: string;
}

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}

export interface SmtpTarget {
  host: string;
  port: number;
  tls: boolean;
  timeoutMs: number;
}

export interface SendMailOptions {
  connect?: (t: SmtpTarget) => Promise<Duplex>;
  startTls?: (socket: Duplex, host: string, timeoutMs: number) => Promise<Duplex>;
  timeoutMs?: number;
  clientName?: string;
}

export const SMTP_TIMEOUT_MS = 30_000;
/**
 * The most waits of SMTP_TIMEOUT_MS one send can make: connect, greeting, EHLO, STARTTLS, TLS, EHLO again, AUTH
 * (up to three replies), MAIL FROM, RCPT TO, DATA, the message and QUIT. The web interface's time limit stays above it.
 */
export const SMTP_MAX_WAITS = 14;
export const DEFAULT_PORTS: Record<SmtpSecurity, number> = { starttls: 587, tls: 465, none: 25 };

const MAX_REPLY_LINES = 100;
const MAX_LINE = 8192;
const MAX_QUEUED_REPLIES = 100;
const UNCONFIRMED = "the mail server did not confirm the e-mail; it may or may not arrive";

/** A message that is safe to show: fixed words, or the server's reply without any secret. */
export class SmtpError extends Error {
  constructor(message: string, readonly reply?: number, readonly unconfirmed = false) {
    super(message);
    this.name = "SmtpError";
  }
}

const bare = (host: string): string => (host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host);

export function isLoopbackHost(host: string): boolean {
  const h = bare(host).toLowerCase();
  return h === "localhost" || h === "::1" || (isIP(h) === 4 && h.startsWith("127."));
}

/** CRLF line ends, and a second dot before a line that starts with one. */
export function dotStuff(text: string): string {
  return text.replace(/\r\n|\r|\n/g, "\r\n").replace(/^\./gm, "..");
}

const isAscii = (s: string): boolean => /^[ -~]*$/.test(s);

/** An ASCII subject as it is; anything else as folded UTF-8 encoded words that never split a character. */
export function encodeSubject(s: string): string {
  if (isAscii(s) && !s.includes("=?")) return s;
  const words: string[] = [];
  let chunk = "";
  for (const ch of s) {
    if (chunk && Buffer.byteLength(chunk + ch) > 45) {
      words.push(chunk);
      chunk = "";
    }
    chunk += ch;
  }
  words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w).toString("base64")}?=`).join("\r\n ");
}

/** The headers and the body, with CRLF line ends and not yet dot-stuffed. */
export function buildMessage(from: string, msg: MailMessage, now: Date = new Date()): string {
  const text = msg.text.replace(/\r\n|\r|\n/g, "\r\n");
  const plain = /^[\t\r\n -~]*$/.test(text) && text.split("\r\n").every((l) => l.length <= 998);
  const body = plain ? text : (Buffer.from(text).toString("base64").match(/.{1,76}/g) ?? []).join("\r\n");
  const domain = from.slice(from.lastIndexOf("@") + 1);
  return [
    `From: ${from}`,
    `To: ${msg.to}`,
    `Subject: ${encodeSubject(msg.subject)}`,
    `Date: ${now.toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${randomUUID()}@${domain}>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    `Content-Transfer-Encoding: ${plain ? "7bit" : "base64"}`,
    "",
    body,
  ].join("\r\n");
}

/** A server reply that may be shown: secrets hidden, no control characters, at most 300 characters. */
export function scrubReply(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (secret) out = out.split(secret).join("[hidden]");
  }
  // control characters, invisible and text direction characters, and line separators
  return out.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").slice(0, 300).trim();
}

/** Socket and TLS errors in plain words; the error's own text is never used. */
function socketError(e: unknown): SmtpError {
  if (e instanceof SmtpError) return e;
  const code = typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : "";
  if (code === "ECONNREFUSED") return new SmtpError("the mail server refused the connection (check the host and port)");
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return new SmtpError("the name of the mail server is not known");
  if (code === "ETIMEDOUT") return new SmtpError("the mail server did not answer in time");
  if (/CERT|SELF_SIGNED|UNABLE_TO_|ALTNAME/.test(code)) return new SmtpError("the certificate of the mail server is not trusted");
  if (code.startsWith("ERR_SSL") || code === "EPROTO") return new SmtpError("no TLS connection could be made (check the port and the security setting)");
  return new SmtpError("could not connect to the mail server, or the connection was lost");
}

/** Waits for `ready` on a socket that is connecting; destroys it on an error or after the time limit. */
function opened<T extends Duplex>(socket: T, ready: string, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const fail = (e: SmtpError): void => {
      clearTimeout(timer);
      socket.destroy();
      reject(e);
    };
    const timer = setTimeout(() => fail(new SmtpError("the mail server did not answer in time")), timeoutMs);
    socket.on("error", (e) => fail(socketError(e)));
    socket.once(ready, () => {
      clearTimeout(timer);
      resolve(socket);
    });
  });
}

/** Server name indication is only for names, not for IP addresses. */
const sni = (host: string): { servername?: string } => (isIP(host) ? {} : { servername: host });

const defaultConnect = ({ host, port, tls, timeoutMs }: SmtpTarget): Promise<Duplex> =>
  tls ? opened(tlsConnect({ host, port, ...sni(host) }), "secureConnect", timeoutMs) : opened(netConnect({ host, port }), "connect", timeoutMs);

const defaultStartTls = (socket: Duplex, host: string, timeoutMs: number): Promise<Duplex> =>
  // `host` is what the certificate is checked against
  opened(tlsConnect({ socket, host, ...sni(host) }), "secureConnect", timeoutMs);

interface Reply {
  code: number;
  lines: string[];
}

const tooLong = (): SmtpError => new SmtpError("the mail server sent a reply that is too long");

/** Reads the replies of one socket. */
class Replies {
  private buffer = "";
  private lines: string[] = [];
  private readonly ready: Reply[] = [];
  private failure: SmtpError | undefined;
  private wake: (() => void) | undefined;

  private readonly onData = (chunk: Buffer | string): void => {
    if (this.failure) return; // nothing more is read after a failure
    this.buffer += chunk.toString();
    for (let end = this.buffer.indexOf("\n"); end >= 0 && !this.failure; end = this.buffer.indexOf("\n")) {
      // the limit applies to every line, also to one whose line end came in the same packet
      if (end > MAX_LINE) {
        this.fail(tooLong());
        break;
      }
      this.line(this.buffer.slice(0, end).replace(/\r$/, ""));
      this.buffer = this.buffer.slice(end + 1);
    }
    if (this.buffer.length > MAX_LINE) this.fail(tooLong());
    this.wake?.();
  };

  private readonly onClose = (): void => {
    this.fail(new SmtpError("the mail server closed the connection"));
  };

  private readonly onError = (e: unknown): void => {
    this.fail(socketError(e));
  };

  constructor(private readonly socket: Duplex) {
    socket.on("data", this.onData);
    socket.on("end", this.onClose);
    socket.on("close", this.onClose);
    // never removed: an error after the last read must not end the process
    socket.on("error", this.onError);
  }

  private line(line: string): void {
    const m = /^([2-5]\d\d)(?:([ -])(.*))?$/.exec(line);
    if (!m) return this.fail(new SmtpError("the server did not answer like a mail server (check the port and the security setting)"));
    this.lines.push(m[3] ?? "");
    if (this.lines.length > MAX_REPLY_LINES) return this.fail(new SmtpError("the mail server sent a reply that is too long"));
    if (m[2] === "-") return;
    if (this.ready.length >= MAX_QUEUED_REPLIES) {
      // nobody asked for these replies: the connection is not used any more, so nothing queued is read
      this.ready.length = 0;
      return this.fail(new SmtpError("the mail server sent too many replies"));
    }
    this.ready.push({ code: Number(m[1]), lines: this.lines });
    this.lines = [];
  }

  private fail(e: SmtpError): void {
    this.failure ??= e;
    this.wake?.();
  }

  /** True when the server sent more than was read. */
  pending(): boolean {
    return this.buffer !== "" || this.lines.length > 0 || this.ready.length > 0;
  }

  async next(timeoutMs: number): Promise<Reply> {
    const timer = setTimeout(() => this.fail(new SmtpError("the mail server did not answer in time")), timeoutMs);
    try {
      while (!this.ready.length && !this.failure) {
        await new Promise<void>((resolve) => (this.wake = resolve));
      }
    } finally {
      clearTimeout(timer);
      this.wake = undefined;
    }
    const reply = this.ready.shift();
    if (reply) return reply;
    throw this.failure ?? new SmtpError("the mail server closed the connection");
  }

  /** Stops reading. */
  detach(): void {
    this.socket.off("data", this.onData);
    this.socket.off("end", this.onClose);
    this.socket.off("close", this.onClose);
  }
}

const base64 = (s: string): string => Buffer.from(s).toString("base64");
const plainToken = (user: string, secret: string): string => base64(`\u0000${user}\u0000${secret}`);

const ADDRESS = /^[^\s@<>\u0000-\u001f\u007f-\u009f]+@[^\s@<>\u0000-\u001f\u007f-\u009f]+$/;

/** Refuses what must not be sent, before any connection is made. */
function checkSend(cfg: SmtpSettings, password: string | undefined, msg: MailMessage): void {
  if (!ADDRESS.test(cfg.from)) throw new SmtpError("the sender address is not an e-mail address");
  if (!ADDRESS.test(msg.to)) throw new SmtpError("the recipient address is not an e-mail address");
  if (/[\r\n]/.test(msg.subject)) throw new SmtpError("the subject must be one line");
  if (cfg.user && !password) throw new SmtpError("a user is set but no password is stored; set both, or neither");
  if (!cfg.user && password) throw new SmtpError("a password is stored but no user is set; set both, or neither");
  if (cfg.security === "none" && password && !isLoopbackHost(cfg.host)) {
    throw new SmtpError("the password is only sent over TLS or to this computer; choose starttls or tls, or remove the user and password");
  }
}

/** The name this computer gives in EHLO: only characters a host name can have. */
function ownName(): string {
  return hostname().replace(/[^A-Za-z0-9.-]/g, "").slice(0, 253) || "localhost";
}

/** The words of the EHLO lines, without the greeting line. */
const extensions = (hello: Reply): string[][] => hello.lines.slice(1).map((l) => l.toUpperCase().split(/[ =]/));

/** One conversation: sends commands and checks the replies of the socket in use. */
class Session {
  private readonly sockets: Duplex[] = [];
  private socket!: Duplex;
  private replies!: Replies;

  constructor(private readonly timeoutMs: number, private readonly secrets: readonly string[]) {}

  use(socket: Duplex): void {
    this.socket = socket;
    this.sockets.push(socket);
    this.replies = new Replies(socket);
  }

  pending(): boolean {
    return this.replies.pending();
  }

  /** Stops reading the socket in use, before it is upgraded. */
  release(): Duplex {
    this.replies.detach();
    return this.socket;
  }

  write(data: string): void {
    this.socket.write(data);
  }

  async expect(step: string, ...codes: number[]): Promise<Reply> {
    const reply = await this.replies.next(this.timeoutMs);
    if (codes.includes(reply.code)) return reply;
    throw new SmtpError(`the mail server refused ${step}: ${scrubReply(`${reply.code} ${reply.lines.join(" ")}`, this.secrets)}`, reply.code);
  }

  command(line: string, step: string, ...codes: number[]): Promise<Reply> {
    this.write(`${line}\r\n`);
    return this.expect(step, ...codes);
  }

  close(): void {
    this.replies?.detach();
    for (const s of [...this.sockets].reverse()) s.destroy();
  }
}

async function signIn(session: Session, hello: Reply, user: string, secret: string): Promise<void> {
  const methods = extensions(hello).filter((w) => w[0] === "AUTH").flat();
  if (methods.includes("PLAIN")) {
    await session.command(`AUTH PLAIN ${plainToken(user, secret)}`, "the sign-in", 235);
  } else if (methods.includes("LOGIN")) {
    await session.command("AUTH LOGIN", "the sign-in", 334);
    await session.command(base64(user), "the sign-in", 334);
    await session.command(base64(secret), "the sign-in", 235);
  } else {
    throw new SmtpError("the mail server offers no sign-in with PLAIN or LOGIN");
  }
}

/** Hands over the message. After the end-of-data mark, only an explicit 4xx or 5xx means it was not taken. */
async function handOver(session: Session, content: string): Promise<void> {
  session.write(`${dotStuff(content)}\r\n.\r\n`);
  try {
    await session.expect("the message", 250);
  } catch (e) {
    if (e instanceof SmtpError && e.reply !== undefined && e.reply >= 400) throw e;
    throw new SmtpError(UNCONFIRMED, undefined, true);
  }
}

export async function sendMail(cfg: SmtpSettings, password: string | undefined, msg: MailMessage, opts: SendMailOptions = {}): Promise<void> {
  checkSend(cfg, password, msg);
  const timeoutMs = opts.timeoutMs ?? SMTP_TIMEOUT_MS;
  const host = bare(cfg.host);
  const secrets = password ? [password, base64(password), plainToken(cfg.user ?? "", password)] : [];
  const session = new Session(timeoutMs, secrets);

  try {
    session.use(await (opts.connect ?? defaultConnect)({ host, port: cfg.port, tls: cfg.security === "tls", timeoutMs }));
    await session.expect("the connection", 220);
    const ehlo = `EHLO ${opts.clientName ?? ownName()}`;
    let hello = await session.command(ehlo, "the greeting", 250);

    if (cfg.security === "starttls") {
      if (!extensions(hello).some((w) => w[0] === "STARTTLS")) throw new SmtpError("the mail server does not offer STARTTLS; choose another security setting");
      await session.command("STARTTLS", "STARTTLS", 220);
      // Bytes sent before the TLS handshake could be injected by someone in between.
      if (session.pending()) throw new SmtpError("the mail server sent data before TLS started");
      session.use(await (opts.startTls ?? defaultStartTls)(session.release(), host, timeoutMs));
      hello = await session.command(ehlo, "the greeting", 250);
    }

    if (cfg.user && password) await signIn(session, hello, cfg.user, password);

    await session.command(`MAIL FROM:<${cfg.from}>`, "the sender", 250);
    await session.command(`RCPT TO:<${msg.to}>`, "the recipient", 250, 251);
    await session.command("DATA", "the message", 354);
    await handOver(session, buildMessage(cfg.from, msg));
    try {
      await session.command("QUIT", "the goodbye", 221);
    } catch {
      // the message is accepted
    }
  } catch (e) {
    throw socketError(e);
  } finally {
    session.close();
  }
}
