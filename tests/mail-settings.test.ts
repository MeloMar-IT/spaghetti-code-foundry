import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { redactText } from "../src/credentials/redact.js";
import { checkSmtpPassword, clearSmtpPassword, hasSmtpPassword, sendNoticeMail, sendResetMail, sendTestMail, setSmtpPassword, smtpSettings } from "../src/mail/settings.js";

import { fakeSmtp } from "./helpers/fake-smtp.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

const secret = "fake-password-placeholder";
const config = (mail: Record<string, unknown>) => ConfigSchema.parse({ mail });
const ready = config({ host: "smtp.example.invalid", user: "ann", from: "foundry@example.invalid" });
const issues = (mail: unknown) => ConfigSchema.safeParse({ mail }).error?.issues.map((i) => i.path.join(".")) ?? [];

let tmp: string;
let saved: string | undefined;
let kc: FakeKeychain;

beforeAll(() => {
  saved = process.env.FACTORY_HOME;
  tmp = mkdtempSync(join(tmpdir(), "mail-settings-"));
  process.env.FACTORY_HOME = tmp;
  kc = fakeKeychain();
});
afterAll(() => {
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});

const auditLines = () =>
  readFileSync(join(tmp, "audit.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { action: string; result: string; target: string });

describe("the mail settings", () => {
  it("are off by default and with an empty host", () => {
    expect(ConfigSchema.parse({}).mail).toEqual({ security: "starttls" });
    expect(smtpSettings(ConfigSchema.parse({}))).toBeUndefined();
    expect(smtpSettings(config({ host: "" }))).toBeUndefined();
  });

  it("fill in the port of the security setting", () => {
    expect(smtpSettings(config({ host: "localhost" }))?.port).toBe(587);
    expect(smtpSettings(config({ host: "localhost", security: "tls" }))?.port).toBe(465);
    expect(smtpSettings(config({ host: "[::1]", security: "none" }))?.port).toBe(25);
    expect(smtpSettings(config({ host: "127.0.0.1", port: 2525 }))?.port).toBe(2525);
  });

  it("refuse bad values at their path, and a password key", () => {
    for (const host of ["smtp://example.invalid", "example.invalid:25", "a b", "[nope]", "x".repeat(254)]) expect(issues({ host }), host).toEqual(["mail.host"]);
    expect(issues({ port: 0 })).toEqual(["mail.port"]);
    expect(issues({ port: 65536 })).toEqual(["mail.port"]);
    expect(issues({ security: "ssl" })).toEqual(["mail.security"]);
    expect(issues({ from: "not an address" })).toEqual(["mail.from"]);
    expect(issues({ user: "a\r\nb" })).toEqual(["mail.user"]);
    expect(issues({ password: "x" })).toEqual(["mail"]);
  });
});

describe("the SMTP password", () => {
  it("refuses values that cannot be one, without naming them", () => {
    for (const bad of [1, "", "x".repeat(1025), "two\nlines-of-text"]) expect(() => checkSmtpPassword(bad)).toThrow(/^the password must/);
    expect(() => checkSmtpPassword("x".repeat(1024))).not.toThrow();
    expect(() => checkSmtpPassword("abc")).not.toThrow();
  });


  it("is stored, hidden from logs, removed and audited", () => {
    expect(hasSmtpPassword()).toBe(false);
    setSmtpPassword(secret);
    expect(hasSmtpPassword()).toBe(true);
    expect(redactText(`x ${secret} y`)).not.toContain(secret);
    expect(clearSmtpPassword()).toBe(true);
    expect(clearSmtpPassword()).toBe(false);
    expect(auditLines().map((l) => [l.action, l.target])).toEqual([["mail-password-set", "smtp"], ["mail-password-clear", "smtp"]]);
    expect(readFileSync(join(tmp, "audit.jsonl"), "utf8")).not.toContain(secret);
  });

  it("is audited as failed, with the fixed text, when the stored value cannot be checked", () => {
    const before = auditLines().length;
    kc.fail("find");
    try {
      expect(() => setSmtpPassword(secret)).toThrow();
    } finally {
      kc.fail();
    }
    expect(auditLines().slice(before)).toEqual([expect.objectContaining({ action: "mail-password-set", result: "failed", target: "smtp" })]);
    expect(readFileSync(join(tmp, "audit.jsonl"), "utf8")).not.toContain(secret);
    expect(clearSmtpPassword()).toBe(true);
  });
});

describe("sendTestMail", () => {
  const send = (script = {}) => {
    const server = fakeSmtp(script);
    return { server, result: sendTestMail(ready, "admin@example.invalid", "cli", undefined, server.options) };
  };

  it("sends with the stored password and audits ok", async () => {
    setSmtpPassword(secret);
    const { server, result } = send();
    expect(await result).toEqual({ sent: true, to: "admin@example.invalid" });
    expect(server.message()).toContain("Subject: Test e-mail from Spaghetti Code Foundry");
    expect(auditLines().at(-1)).toMatchObject({ action: "mail-test", result: "ok" });
  });

  it("gives a refusal and an unconfirmed delivery, and audits failed", async () => {
    expect(await send({ at: { AUTH: "535 no" } }).result).toEqual({ sent: false, error: "the mail server refused the sign-in: 535 no" });
    expect(auditLines().at(-1)).toMatchObject({ action: "mail-test", result: "failed" });
    expect(await send({ at: { END: "close" } }).result).toMatchObject({ sent: false, unconfirmed: true });
  });

  it("does not connect when the password cannot be read", async () => {
    kc.fail("find");
    const logs: string[] = [];
    const server = fakeSmtp();
    const result = await sendTestMail(ready, "admin@example.invalid", "cli", (m) => logs.push(m), server.options);
    kc.fail();
    expect(result).toEqual({ sent: false, error: "the stored password could not be read; see the server log" });
    expect(server.targets).toEqual([]);
    expect(logs).toEqual(["mail: keychain failed"]);
  });
});

describe("sendNoticeMail", () => {
  const msg = { subject: "Foundry · Fix it waits for your approval", text: "Fix it — waits for your approval\n" };
  const to = "private-person@example.invalid";

  it("sends, and is not ready without a sender address", async () => {
    setSmtpPassword(secret);
    const server = fakeSmtp();
    expect(await sendNoticeMail(ready, to, msg, undefined, server.options)).toBe("sent");
    expect(server.message()).toContain(`To: ${to}`);
    const logs: string[] = [];
    expect(await sendNoticeMail(config({ host: "smtp.example.invalid" }), to, msg, (m) => logs.push(m))).toBe("failed");
    expect(logs).toEqual(["mail: not ready"]);
  });

  it("tells a refusal from an uncertain handover, and logs no address and no server text", async () => {
    const logs: string[] = [];
    const refused = fakeSmtp({ at: { RCPT: `550 no such user ${to}` } });
    expect(await sendNoticeMail(ready, to, msg, (m) => logs.push(m), refused.options)).toBe("failed");
    const lost = fakeSmtp({ at: { END: "close" } });
    expect(await sendNoticeMail(ready, to, msg, (m) => logs.push(m), lost.options)).toBe("uncertain");
    expect(logs).toEqual(["mail: refused 550", "mail: unconfirmed"]);
    expect(logs.join("")).not.toContain("private-person");
  });

  it("does not connect when the password cannot be read", async () => {
    kc.fail("find");
    const server = fakeSmtp();
    const result = await sendNoticeMail(ready, to, msg, undefined, server.options);
    kc.fail();
    expect(result).toBe("failed");
    expect(server.targets).toEqual([]);
  });
});

describe("sendResetMail", () => {
  const link = "https://foundry.example.invalid/#/set-password/abc";

  it("sends the link with its own subject and writes no mail-test line", async () => {
    setSmtpPassword(secret);
    const before = auditLines().length;
    const server = fakeSmtp();
    expect(await sendResetMail(ready, "ann@example.invalid", link, undefined, server.options)).toEqual({ sent: true, to: "ann@example.invalid" });
    expect(server.message()).toContain("Subject: Reset your Spaghetti Code Foundry password");
    expect(server.message()).toContain(link);
    expect(auditLines()).toHaveLength(before);
  });

  it("gives a failure when the server refuses the recipient", async () => {
    const server = fakeSmtp({ at: { RCPT: "550 no" } });
    expect(await sendResetMail(ready, "ann@example.invalid", link, undefined, server.options)).toMatchObject({ sent: false });
  });
});
