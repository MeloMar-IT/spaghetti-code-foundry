import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { auditPath } from "../src/auth/audit.js";
import { readResetLinks, writeResetLinks } from "../src/auth/reset-links.js";
import { RESET_MAIL_BOOT, RESET_MAIL_STALE_MS, leftResetMails, readResetMails, resetMailsPath, type ResetMail } from "../src/auth/reset-mails.js";
import { sessionId } from "../src/auth/sessions.js";
import { withAuthLock, writeJsonFile } from "../src/auth/store.js";
import { createUser, redeemPasswordLink, setStatus } from "../src/auth/users.js";
import { ConfigSchema } from "../src/config.js";
import { setSmtpTransportForTests, type TestMailResult } from "../src/mail/settings.js";
import { MAX_RESET_SENDS, closeResets, deliverPasswordReset, forgotPasswordRoute, resetMailsPending, resetMailsSettled, resumeResetMails, type ResetSender } from "../src/server/forgot-password.js";
import type { ApiContext } from "../src/server/server.js";
import { Throttle } from "../src/server/sign-in-throttle.js";
import { fakeSmtp } from "./helpers/fake-smtp.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { startTestServer } from "./helpers/port.js";
import { TEST_PASSWORD } from "./helpers/session.js";

// test-budget: each case hashes real passwords and one starts a real server; slow only on a busy machine.
const PUBLIC = "https://foundry.example.invalid";
const NEW_PASSWORD = "test-other-password-678";
const cfg = ConfigSchema.parse({ mail: { host: "smtp.example.invalid", from: "foundry@example.invalid" }, server: { public_url: PUBLIC } });
const DEAD_PID = 2 ** 22 - 1;
const OTHER_BOOT = "00000000-0000-4000-8000-000000000000";

let tmp: string;
let home: string;
let saved: string | undefined;
let kc: FakeKeychain;
let n = 0;
let ctx: ApiContext;
let logs: string[];

beforeAll(() => {
  saved = process.env.FACTORY_HOME;
  tmp = mkdtempSync(join(tmpdir(), "reset-mails-"));
  kc = fakeKeychain();
});
beforeEach(() => {
  home = join(tmp, `home-${++n}`);
  process.env.FACTORY_HOME = home;
  logs = [];
  ctx = { config: () => cfg, opts: { log: (m: string) => void logs.push(m) } } as unknown as ApiContext;
});
afterEach(async () => {
  kc.fail();
  setSmtpTransportForTests(undefined);
  await closeResets(ctx, 0); // stops a resume timer
});
afterAll(() => {
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});

const account = (email = "ann@example.com") => createUser({ name: email, email, password: TEST_PASSWORD, role: "user" });
const tokenOf = (link: string) => link.split("/").pop()!;
const storedTokens = () => Object.keys(kc.items()).filter((k) => k.includes("reset-mail-"));
/** As if another, stopped process had written the records. */
const fromEarlierProcess = (change: Partial<ResetMail> = {}) =>
  withAuthLock(() => writeJsonFile(resetMailsPath(), { version: 1, mails: readResetMails().map((m) => ({ ...m, boot: OTHER_BOOT, pid: DEAD_PID, ...change })) }));

function recorder() {
  const tokens: string[] = [];
  const send: ResetSender = async (_cfg, to, link) => {
    tokens.push(tokenOf(link));
    return { sent: true, to };
  };
  return { tokens, send };
}

/** A send that stays open until its gate is opened. */
function gated() {
  const tokens: string[] = [];
  const gates: ((r: TestMailResult) => void)[] = [];
  const send: ResetSender = (_cfg, _to, link) => {
    tokens.push(tokenOf(link));
    return new Promise<TestMailResult>((done) => gates.push(done));
  };
  return { tokens, send, open: () => gates.forEach((g) => g({ sent: true, to: "x" })) };
}

/** A request whose send never returns: what a process that stops during the send leaves behind. */
async function interrupted(email = "ann@example.com"): Promise<string> {
  const stuck = gated();
  void deliverPasswordReset(cfg, email, { send: stuck.send });
  await vi.waitFor(() => expect(stuck.tokens).toHaveLength(1));
  return stuck.tokens[0]!;
}

/** Every file under the data folder. */
const allText = (dir: string): string =>
  readdirSync(dir, { withFileTypes: true })
    .map((e) => (e.isDirectory() ? allText(join(dir, e.name)) : readFileSync(join(dir, e.name), "utf8")))
    .join("\n");

/** Makes every write of this data file fail while reading it still works. */
function blockWrites(name: string) {
  const temp = join(home, `${name}.tmp`);
  mkdirSync(temp, { recursive: true });
  writeFileSync(join(temp, "keep"), "x");
  return () => rmSync(temp, { recursive: true, force: true });
}

describe("which records are left (#1427)", () => {
  const now = Date.parse("2026-12-19T12:00:00.000Z");
  const other: ResetMail = {
    userId: "00000000-0000-4000-8000-000000000001",
    linkId: "a".repeat(64),
    boot: OTHER_BOOT,
    pid: 4242,
    time: new Date(now - 2 * RESET_MAIL_STALE_MS).toISOString(),
  };
  const alive = () => true;

  it("keeps a record that another live process claimed a moment ago, though it was made long ago", () => {
    const claimed = { ...other, claimed: new Date(now - 1000).toISOString() };
    expect(leftResetMails([claimed], now, alive)).toEqual([]);
  });

  it("takes over a record whose claim is stale, and a record of a live process that never claimed it", () => {
    const staleClaim = { ...other, claimed: new Date(now - 2 * RESET_MAIL_STALE_MS).toISOString() };
    expect(leftResetMails([staleClaim], now, alive)).toEqual([staleClaim]);
    expect(leftResetMails([other], now, alive)).toEqual([other]);
    expect(leftResetMails([{ ...other, time: new Date(now).toISOString() }], now, alive)).toEqual([]);
  });

  it("takes over a record of a dead process at once", () => {
    const fresh = { ...other, time: new Date(now).toISOString(), claimed: new Date(now).toISOString() };
    expect(leftResetMails([fresh], now, () => false)).toEqual([fresh]);
  });
});

describe("a reset mail cut off by a restart (#1427)", () => {
  it("is sent once with the same link, which works once, and nothing is left", async () => {
    const user = await account();
    const token = await interrupted();
    expect(readResetMails()).toMatchObject([{ userId: user.id, linkId: sessionId(token), boot: RESET_MAIL_BOOT }]);
    expect(storedTokens()).toHaveLength(1);
    expect(allText(home)).not.toContain(token);
    const expires = readResetLinks()[0]!.expires;
    fromEarlierProcess();
    const { tokens, send } = recorder();
    await Promise.all([resumeResetMails(ctx, { send }), resumeResetMails(ctx, { send })]);
    await resetMailsSettled(ctx);
    expect(tokens).toEqual([token]);
    expect(readResetLinks()[0]!.expires).toBe(expires);
    expect(readResetMails()).toEqual([]);
    expect(storedTokens()).toEqual([]);
    expect(readFileSync(auditPath(), "utf8")).toContain('"password-reset-mail"');
    expect(allText(home)).not.toContain(token);
    expect(await redeemPasswordLink(token, NEW_PASSWORD)).toBeDefined();
    expect(await redeemPasswordLink(token, NEW_PASSWORD)).toBeUndefined();
  });

  it("keeps a record of this process and of a live other process, and takes over an old one", async () => {
    await account();
    const token = await interrupted();
    const { tokens, send } = recorder();
    const alive = () => true;
    await resumeResetMails(ctx, { send, alive });
    expect(tokens).toEqual([]);
    await closeResets(ctx, 0);
    fromEarlierProcess({ pid: process.pid + 1 });
    const fresh = { config: ctx.config, opts: ctx.opts } as unknown as ApiContext;
    await resumeResetMails(fresh, { send, alive });
    expect(tokens).toEqual([]);
    expect(readResetMails()).toHaveLength(1);
    await closeResets(fresh, 0);
    fromEarlierProcess({ pid: process.pid + 1, time: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString() });
    const later = { config: ctx.config, opts: ctx.opts } as unknown as ApiContext;
    await resumeResetMails(later, { send, alive });
    expect(tokens).toEqual([token]);
  });

  it.each([
    ["expired", async () => withAuthLock(() => writeResetLinks(readResetLinks().map((l) => ({ ...l, expires: new Date(Date.now() - 1000).toISOString() }))))],
    ["never stored", async () => withAuthLock(() => writeResetLinks([]))],
    ["for an old e-mail", async () => withAuthLock(() => writeResetLinks(readResetLinks().map((l) => ({ ...l, email: "old@example.com" }))))],
    ["for an old password", async () => withAuthLock(() => writeResetLinks(readResetLinks().map((l) => ({ ...l, passwordFingerprint: "0".repeat(64) }))))],
    ["of a blocked account", async (id: string) => void (await setStatus(id, "blocked"))],
  ])("sends nothing for a link that is %s, and removes it", async (_name, kill) => {
    const user = await account();
    await interrupted();
    await kill(user.id);
    fromEarlierProcess();
    const { tokens, send } = recorder();
    await resumeResetMails(ctx, { send });
    expect(tokens).toEqual([]);
    expect(readResetMails()).toEqual([]);
    expect(storedTokens()).toEqual([]);
  });

  it("checks each link again just before its send", async () => {
    await account();
    const second = await account("bo@example.com");
    await interrupted();
    await interrupted("bo@example.com");
    fromEarlierProcess();
    const slow = gated();
    const done = resumeResetMails(ctx, { send: slow.send });
    await vi.waitFor(() => expect(slow.tokens).toHaveLength(1));
    await setStatus(second.id, "blocked");
    slow.open();
    await done;
    expect(slow.tokens).toHaveLength(1);
    expect(readResetMails()).toEqual([]);
  });

  it("keeps the older link's mail when the newer link cannot be stored", async () => {
    await account();
    const token = await interrupted();
    const unblock = blockWrites("reset-links.json");
    expect(await deliverPasswordReset(cfg, "ann@example.com", { send: recorder().send })).toBe("failed");
    unblock();
    fromEarlierProcess();
    const { tokens, send } = recorder();
    await resumeResetMails(ctx, { send });
    expect(tokens).toEqual([token]);
    expect(readResetMails()).toEqual([]);
    expect(storedTokens()).toEqual([]);
  });

  it("makes no link when the record cannot be written, so the older link still works", async () => {
    await account();
    const token = await interrupted();
    const unblock = blockWrites("reset-mails.json");
    const { tokens, send } = recorder();
    expect(await deliverPasswordReset(cfg, "ann@example.com", { send })).toBe("failed");
    unblock();
    expect(tokens).toEqual([]);
    expect(await redeemPasswordLink(token, NEW_PASSWORD)).toBeDefined();
  });

  it("still sends, and keeps no record, when the token cannot be stored", async () => {
    await account();
    kc.fail("add");
    const { tokens, send } = recorder();
    const lines: string[] = [];
    expect(await deliverPasswordReset(cfg, "ann@example.com", { send, log: (m) => lines.push(m) })).toBe("sent");
    expect(tokens).toHaveLength(1);
    expect(lines).toEqual(["auth: password reset mail is not kept for a restart"]);
    expect(existsSync(resetMailsPath()) ? readResetMails() : []).toEqual([]);
  });

  it("tries again later when the secret store cannot be read or the lock is held", async () => {
    await account();
    const token = await interrupted();
    fromEarlierProcess();
    kc.fail("find");
    const { tokens, send } = recorder();
    await resumeResetMails(ctx, { send, retryMs: 20 });
    expect(tokens).toEqual([]);
    expect(readResetMails()).toHaveLength(1);
    mkdirSync(join(home, "auth.lock"));
    writeFileSync(join(home, "auth.lock", "pid"), String(process.ppid));
    kc.fail();
    await vi.waitFor(() => expect(logs.length).toBeGreaterThan(1), { timeout: 5000 });
    expect(tokens).toEqual([]);
    rmSync(join(home, "auth.lock"), { recursive: true, force: true });
    await vi.waitFor(() => expect(tokens).toEqual([token]), { timeout: 5000 });
    expect(logs.join("\n")).not.toContain(token);
    expect(logs.join("\n")).not.toContain("example.com");
  });

  it("waits while all send places are taken", async () => {
    await account();
    const token = await interrupted();
    fromEarlierProcess();
    const busy = gated();
    const now = () => 1_000_000;
    const t = { resetAddresses: new Throttle({ lock: false, now }), resetClients: new Throttle({ lock: false, now }) };
    const { Readable } = await import("node:stream");
    for (let i = 0; i < MAX_RESET_SENDS; i++) {
      await account(`p${i}@example.com`);
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ email: `p${i}@example.com` }))]), { headers: { "content-type": "application/json" } });
      const res = { writeHead: () => res, setHeader: () => {}, end: () => {}, once: (e: string, start: () => void) => void (e === "finish" && setImmediate(start)) };
      await forgotPasswordRoute(ctx, req as never, res as never, t, `c${i}`, busy.send);
    }
    await vi.waitFor(() => expect(busy.tokens).toHaveLength(MAX_RESET_SENDS));
    const { tokens, send } = recorder();
    await resumeResetMails(ctx, { send, retryMs: 20 });
    expect(tokens).toEqual([]);
    busy.open();
    await vi.waitFor(() => expect(tokens).toEqual([token]), { timeout: 5000 });
    await vi.waitFor(() => expect(resetMailsPending(ctx)).toBe(0));
  });

  it("is sent when a server starts", async () => {
    await account();
    const token = await interrupted();
    fromEarlierProcess();
    writeFileSync(join(home, "config.yaml"), `mail:\n  host: smtp.example.invalid\n  from: foundry@example.invalid\nserver:\n  public_url: ${PUBLIC}\n`);
    const smtp = fakeSmtp();
    setSmtpTransportForTests(smtp.options);
    const started = await startTestServer({ repo: tmp, runsDir: join(home, "runs"), claudeBin: resolve("tests/fixtures/fake-claude.mjs"), watchers: false, log: () => {} });
    try {
      await vi.waitFor(() => expect(readResetMails()).toEqual([]), { timeout: 10_000 });
      expect(smtp.message()).toContain(`#/set-password/${token}`);
    } finally {
      started.close();
    }
  });
});
