import { describe, expect, it, vi } from "vitest";
import { buildMessage, dotStuff, encodeSubject, isLoopbackHost, scrubReply, sendMail, SmtpError, type SmtpSettings } from "../src/mail/smtp.js";
import { fakeSmtp, type FakeSmtp, type FakeSmtpScript } from "./helpers/fake-smtp.js";

const cfg: SmtpSettings = { host: "smtp.example.invalid", port: 587, security: "starttls", user: "ann", from: "foundry@example.invalid" };
const secret = "fake-password-placeholder";
const msg = { to: "admin@example.invalid", subject: "Hello", text: "One line\n.dot line\n" };
const b64 = (s: string) => Buffer.from(s).toString("base64");
const plain = b64(`\u0000ann\u0000${secret}`);

const send = (server: FakeSmtp, over: Partial<SmtpSettings> = {}, password: string | undefined = secret) => sendMail({ ...cfg, ...over }, password, msg, server.options);

/** The error of a send that must fail. */
async function failure(script: FakeSmtpScript, over: Partial<SmtpSettings> = {}, timeoutMs?: number) {
  const server = fakeSmtp(script);
  const e = await sendMail({ ...cfg, ...over }, secret, msg, { ...server.options, ...(timeoutMs ? { timeoutMs } : {}) }).then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(SmtpError);
  return { server, error: e as SmtpError };
}

const allDestroyed = (server: FakeSmtp) => server.sockets.length > 0 && server.sockets.every((s) => s.destroyed);

describe("sendMail", () => {
  it("upgrades with STARTTLS, says EHLO again, signs in with PLAIN and sends the message", async () => {
    const server = fakeSmtp();
    await send(server);
    expect(server.lines.filter((l) => /^(EHLO|STARTTLS|AUTH|MAIL|RCPT|DATA|QUIT)/.test(l))).toEqual([
      "EHLO client.example.invalid",
      "STARTTLS",
      "EHLO client.example.invalid",
      `AUTH PLAIN ${plain}`,
      "MAIL FROM:<foundry@example.invalid>",
      "RCPT TO:<admin@example.invalid>",
      "DATA",
      "QUIT",
    ]);
    expect(server.upgrades).toEqual(["smtp.example.invalid"]);
    expect(server.targets).toEqual([{ host: "smtp.example.invalid", port: 587, tls: false, timeoutMs: 30_000 }]);
    expect(server.message()).toContain("Subject: Hello");
    expect(server.message()).toContain("\r\n..dot line\r\n");
    expect(allDestroyed(server)).toBe(true);
  });

  it("refuses a server that does not offer STARTTLS, before any sign-in", async () => {
    const { server, error } = await failure({ starttls: false });
    expect(error.message).toContain("does not offer STARTTLS");
    expect(server.lines.some((l) => l.startsWith("AUTH"))).toBe(false);
    expect(allDestroyed(server)).toBe(true);
  });

  it("refuses bytes that came with the STARTTLS answer", async () => {
    const { server, error } = await failure({ inject: "250 injected" });
    expect(error.message).toBe("the mail server sent data before TLS started");
    expect(server.upgrades).toEqual([]);
  });

  it("connects with TLS from the start and does not send STARTTLS", async () => {
    const server = fakeSmtp();
    await send(server, { security: "tls", port: 465 });
    expect(server.targets[0]).toMatchObject({ tls: true, port: 465 });
    expect(server.upgrades).toEqual([]);
    expect(server.lines).not.toContain("STARTTLS");
  });

  it("signs in with LOGIN when PLAIN is not offered, and refuses when neither is", async () => {
    const server = fakeSmtp({ auth: "LOGIN" });
    await send(server);
    const at = server.lines.indexOf("AUTH LOGIN");
    expect(server.lines.slice(at + 1, at + 3)).toEqual([b64("ann"), b64(secret)]);
    const { error } = await failure({ auth: "XOAUTH2" });
    expect(error.message).toContain("no sign-in with PLAIN or LOGIN");
  });

  it("sends no AUTH without a user and a password, and refuses only one of the two", async () => {
    const server = fakeSmtp();
    await sendMail({ ...cfg, user: undefined }, undefined, msg, server.options);
    expect(server.lines.some((l) => l.startsWith("AUTH"))).toBe(false);
    for (const [user, password] of [["ann", undefined], [undefined, secret]] as const) {
      const other = fakeSmtp();
      await expect(sendMail({ ...cfg, user }, password, msg, other.options)).rejects.toThrow("set both, or neither");
      expect(other.targets).toEqual([]);
    }
  });

  it("sends a password without TLS only to this computer", async () => {
    const remote = fakeSmtp();
    await expect(send(remote, { security: "none" })).rejects.toThrow("only sent over TLS or to this computer");
    expect(remote.targets).toEqual([]);
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
      const local = fakeSmtp();
      await send(local, { security: "none", host });
      expect(local.lines).toContain(`AUTH PLAIN ${plain}`);
    }
    expect(["127.example.invalid", "10.0.0.1", "::2"].some(isLoopbackHost)).toBe(false);
  });

  it("hides the password in a refused sign-in", async () => {
    const { server, error } = await failure({ at: { AUTH: `535 5.7.8 bad ${secret} ${plain} ${b64(secret)}` } });
    expect(error.message).toBe("the mail server refused the sign-in: 535 5.7.8 bad [hidden] [hidden] [hidden]");
    expect(error.reply).toBe(535);
    expect(allDestroyed(server)).toBe(true);
  });

  it("refuses a reply that is not SMTP, too long, or has too many lines", async () => {
    expect((await failure({ at: { greeting: "HTTP/1.1 400 Bad Request" } })).error.message).toContain("did not answer like a mail server");
    expect((await failure({ raw: `220 ${"x".repeat(9000)}` })).error.message).toContain("too long");
    expect((await failure({ raw: `220 ${"x".repeat(9000)}\r\n` })).error.message).toContain("too long");
  });

  it("refuses a burst of replies that nobody asked for, and reads none of them", async () => {
    const { server, error } = await failure({ raw: "220 ready\r\n" + "250 extra\r\n".repeat(150) });
    expect(error.message).toBe("the mail server sent too many replies");
    expect(server.lines).toEqual([]);
    expect(allDestroyed(server)).toBe(true);
    const many = await failure({ at: { greeting: "220-a\r\n".repeat(101) + "220 b" } });
    expect(many.error.message).toContain("too long");
    expect(allDestroyed(many.server)).toBe(true);
  });

  it("gives up on a server that does not answer, and the next send works", async () => {
    const { server, error } = await failure({ at: { greeting: "silent" } }, {}, 20);
    expect(error.message).toBe("the mail server did not answer in time");
    expect(error.unconfirmed).toBe(false);
    expect(allDestroyed(server)).toBe(true);
    await expect(send(fakeSmtp())).resolves.toBeUndefined();
  });

  it("destroys the socket when the TLS upgrade fails", async () => {
    const { server, error } = await failure({ failUpgrade: true });
    expect(error.message).toBe("the certificate of the mail server is not trusted");
    expect(allDestroyed(server)).toBe(true);
  });

  it.each([
    ["close", undefined],
    ["error", undefined],
    ["silent", 20],
  ])("says unconfirmed when the connection ends with %s after the message", async (how, timeoutMs) => {
    const { server, error } = await failure({ at: { END: how } }, {}, timeoutMs);
    expect(error.unconfirmed).toBe(true);
    expect(error.message).toContain("may or may not arrive");
    expect(server.lines.filter((l) => l === "DATA")).toHaveLength(1);
    expect(allDestroyed(server)).toBe(true);
  });

  it("takes an explicit refusal after the message as a refusal, and a failed QUIT as success", async () => {
    const { error } = await failure({ at: { END: "554 rejected" } });
    expect(error.unconfirmed).toBe(false);
    expect(error.message).toContain("554 rejected");
    await expect(send(fakeSmtp({ at: { QUIT: "close" } }))).resolves.toBeUndefined();
  });

  it("refuses header injection before connecting", async () => {
    const server = fakeSmtp();
    await expect(sendMail(cfg, secret, { ...msg, subject: "a\r\nBcc: x@example.invalid" }, server.options)).rejects.toThrow("one line");
    await expect(sendMail(cfg, secret, { ...msg, to: "a@example.invalid>\r\nRCPT" }, server.options)).rejects.toThrow("recipient");
    expect(server.targets).toEqual([]);
  });

  it("clears its timers", async () => {
    vi.useFakeTimers();
    try {
      await send(fakeSmtp());
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("message building", () => {
  it("stuffs dots and uses CRLF", () => {
    expect(dotStuff(".a\nb\r..c\r\n.")).toBe("..a\r\nb\r\n...c\r\n..");
  });

  it("encodes a UTF-8 subject in short words that split no character", () => {
    expect(encodeSubject("Plain subject")).toBe("Plain subject");
    const subject = "Prüfung 🚀 ".repeat(20);
    const words = encodeSubject(subject).split("\r\n ");
    expect(words.length).toBeGreaterThan(1);
    expect(words.every((w) => w.length <= 75)).toBe(true);
    expect(words.map((w) => Buffer.from(w.slice(10, -2), "base64").toString("utf8")).join("")).toBe(subject);
  });

  it("sends ASCII text as 7bit and other text as base64", () => {
    const now = new Date("2026-01-02T03:04:05Z");
    const ascii = buildMessage(cfg.from, msg, now);
    expect(ascii).toContain("Content-Transfer-Encoding: 7bit");
    expect(ascii).toContain("Date: Fri, 02 Jan 2026 03:04:05 +0000");
    expect(ascii).toMatch(/Message-ID: <[0-9a-f-]+@example\.invalid>/);
    const other = buildMessage(cfg.from, { ...msg, text: "Grüße" }, now);
    expect(other).toContain("Content-Transfer-Encoding: base64");
    expect(Buffer.from(other.split("\r\n\r\n")[1]!, "base64").toString("utf8")).toBe("Grüße");
  });

  it("removes control characters from a shown reply and cuts it", () => {
    expect(scrubReply(`a\u{7}\u{202e}b${"y".repeat(400)}`, [])).toMatch(/^a by+$/);
    expect(scrubReply("z".repeat(400), [])).toHaveLength(300);
  });
});
