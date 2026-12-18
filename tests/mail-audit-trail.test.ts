import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { clearSmtpPassword, hasSmtpPassword, sendTestMail, setSmtpPassword } from "../src/mail/settings.js";
import { fakeSmtp } from "./helpers/fake-smtp.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

const secret = "fake-password-placeholder";
const ready = ConfigSchema.parse({ mail: { host: "smtp.example.invalid", user: "ann", from: "foundry@example.invalid" } });

let tmp: string;
let saved: string | undefined;
let kc: FakeKeychain;

beforeAll(() => {
  saved = process.env.FACTORY_HOME;
  tmp = mkdtempSync(join(tmpdir(), "mail-audit-trail-"));
  process.env.FACTORY_HOME = tmp;
  kc = fakeKeychain();
});
afterAll(() => {
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});

const intents = () => (JSON.parse(readFileSync(join(tmp, "mail-intents.json"), "utf8")) as { intents: unknown[] }).intents;
const lines = () =>
  readFileSync(join(tmp, "audit.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { action: string; result: string; detail?: string });

/** Runs `fn` with a folder in the place of a file of the data folder, and puts the file back after. */
async function blocked<T>(name: string, fn: () => T | Promise<T>): Promise<T> {
  const p = join(tmp, name);
  const aside = p + ".aside";
  if (existsSync(p)) renameSync(p, aside);
  mkdirSync(p);
  try {
    return await fn();
  } finally {
    rmSync(p, { recursive: true, force: true });
    if (existsSync(aside)) renameSync(aside, p);
  }
}

describe("the audit trail of the mail actions (#1419)", () => {
  it("leaves no intent after a password change, and the ok line has a reference", () => {
    setSmtpPassword(secret);
    expect(intents()).toEqual([]);
    expect(lines().at(-1)).toMatchObject({ action: "mail-password-set", result: "ok", detail: expect.stringMatching(/^ref=[0-9a-f]{8}$/) });
    expect(readFileSync(join(tmp, "audit.jsonl"), "utf8")).not.toContain(secret);
    expect(clearSmtpPassword()).toBe(true);
  });

  it("stores nothing when the audit log cannot be written", async () => {
    await blocked("audit.jsonl", () => expect(() => setSmtpPassword(secret)).toThrow());
    expect(hasSmtpPassword()).toBe(false);
  });

  it("stores nothing when the intent file cannot be written", async () => {
    await blocked("mail-intents.json", () => expect(() => setSmtpPassword(secret)).toThrow());
    expect(hasSmtpPassword()).toBe(false);
  });

  it("sends no e-mail when the audit log cannot be written, also with an empty intent store", async () => {
    const logs: string[] = [];
    const server = fakeSmtp();
    const result = await blocked("audit.jsonl", () => sendTestMail(ready, "admin@example.invalid", "cli", (m) => logs.push(m), server.options));
    expect(result).toMatchObject({ sent: false });
    expect(server.targets).toEqual([]);
    expect(logs).toHaveLength(1);
  });

  it("writes one ref line and no intent for a test send", async () => {
    setSmtpPassword(secret);
    const server = fakeSmtp();
    expect(await sendTestMail(ready, "admin@example.invalid", "cli", undefined, server.options)).toMatchObject({ sent: true });
    expect(intents()).toEqual([]);
    expect(lines().at(-1)).toMatchObject({ action: "mail-test", result: "ok", detail: expect.stringMatching(/^ref=[0-9a-f]{8}$/) });
  });

  it("resolves an intent of a stopped process at the next test send, and connects once", async () => {
    const id = "11111111-2222-4333-8444-555555555555";
    writeFileSync(join(tmp, "mail-intents.json"), JSON.stringify({ version: 1, intents: [{ id, action: "mail-test", by: "cli", pid: 2 ** 22 - 1, time: new Date().toISOString() }] }));
    const server = fakeSmtp();
    expect(await sendTestMail(ready, "admin@example.invalid", "cli", undefined, server.options)).toMatchObject({ sent: true });
    expect(server.targets).toHaveLength(1);
    expect(intents()).toEqual([]);
    const failed = lines().filter((l) => l.result === "failed" && l.detail?.includes("ref=11111111"));
    expect(failed).toHaveLength(1);
    expect(failed[0]?.detail).toContain("outcome not known");
  });
});
