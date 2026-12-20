// The failures around a pending reset mail (#1623): the secret store, the send, the claim, the cleanup and retirement.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { auditPath } from "../src/auth/audit.js";
import { readResetLinks, writeResetLinks } from "../src/auth/reset-links.js";
import {
  RESET_MAIL_BOOT,
  RESET_MAIL_RETRY_MAX_MS,
  holdResetMail,
  leftResetMails,
  readResetMails,
  releaseResetMail,
  resetMailRetryDelay,
  type ResetMail,
} from "../src/auth/reset-mails.js";
import { sessionId } from "../src/auth/sessions.js";
import { withAuthLock } from "../src/auth/store.js";
import { redeemPasswordLink } from "../src/auth/users.js";
import { setKeychainBackendForTests, type SecurityResult } from "../src/credentials/keychain.js";
import { fileAccounts } from "../src/credentials/secret-file.js";
import { retireInstall } from "../src/data/install.js";
import { sendResetMail, setSmtpTransportForTests } from "../src/mail/settings.js";
import { deliverPasswordReset, forgotPasswordRoute, resetMailsSettled, resumeResetMails, type ResetSender } from "../src/server/forgot-password.js";
import { Throttle } from "../src/server/sign-in-throttle.js";
import { fakeSecurity } from "./fixtures/fake-keychain-core.mjs";
import { fakeSmtp, type FakeSmtpScript } from "./helpers/fake-smtp.js";
import { fakeKeychain, fakeKeychainTool } from "./helpers/keychain.js";
import { startTestServer } from "./helpers/port.js";
import { PUBLIC, account, cfg, fromEarlierProcess, gated, interrupted, ownedBy, recorder, storedTokens, tokenOf, useResetWorld, OTHER_BOOT } from "./helpers/reset-mails.js";
import { signInAs } from "./helpers/session.js";

// test-budget: each case hashes real passwords and one starts a real server; slow only on a busy machine.

/** Set by a test: the next release of the auth lock for which it says yes fails, after the lock is gone. */
const unlock = vi.hoisted(() => ({ fails: undefined as (() => boolean) | undefined }));
vi.mock("../src/home-migrate.js", async (original) => {
  const real = await original<typeof import("../src/home-migrate.js")>();
  return {
    ...real,
    releaseLock: (lock: string) => {
      real.releaseLock(lock);
      if (lock.endsWith("auth.lock") && unlock.fails?.()) {
        unlock.fails = undefined;
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      }
    },
  };
});

const world = useResetWorld();
afterEach(() => {
  unlock.fails = undefined;
  vi.restoreAllMocks();
});

const NEW_PASSWORD = "test-other-password-678";
const refused = { sent: false as const, error: "refused" };
const linkIds = () => readResetMails().map((m) => m.linkId);
const audited = () =>
  readFileSync(auditPath(), "utf8")
    .split("\n")
    .filter((l) => l.includes('"password-reset-mail"'))
    .map((l) => (JSON.parse(l) as { result: string }).result);

/** The fake Keychain without its blocking form for the calls `gate` picks: they wait until `open()`. */
function slowStore(gate: (args: string[]) => boolean) {
  const bin = process.env.SCF_SECURITY_BIN as string;
  const run = (args: string[], input?: string): SecurityResult => fakeSecurity(args, input ?? "");
  const blocking: string[][] = [];
  const waiting: (() => void)[] = [];
  let shut = true;
  setKeychainBackendForTests({
    bin,
    run: (args, input) => {
      blocking.push(args);
      return run(args, input);
    },
    runAsync: async (args, input) => {
      if (shut && gate(args)) await new Promise<void>((done) => waiting.push(done));
      return run(args, input);
    },
  });
  return {
    blocking,
    waiting,
    open: () => {
      shut = false;
      waiting.splice(0).forEach((done) => done());
    },
    restore: () => setKeychainBackendForTests({ bin, run }),
  };
}
const tick = () => new Promise<boolean>((done) => setTimeout(() => done(true), 0));

describe("what a process is busy with", () => {
  it("leaves an own record only when no work holds it", () => {
    const own: ResetMail = { userId: "00000000-0000-4000-8000-000000000001", linkId: "b".repeat(64), boot: RESET_MAIL_BOOT, pid: process.pid, time: new Date().toISOString() };
    expect(holdResetMail(own.linkId)).toBe(true);
    expect(holdResetMail(own.linkId)).toBe(false);
    expect(leftResetMails([own])).toEqual([]);
    releaseResetMail(own.linkId);
    expect(leftResetMails([own])).toEqual([own]);
  });

  it("doubles the wait from the base, up to 30 minutes", () => {
    expect([1, 2, 3].map((n) => resetMailRetryDelay(n, 60_000))).toEqual([60_000, 120_000, 240_000]);
    expect(resetMailRetryDelay(20, 60_000)).toBe(RESET_MAIL_RETRY_MAX_MS);
    expect(RESET_MAIL_RETRY_MAX_MS).toBe(30 * 60_000);
  });
});

describe("a secret store that cannot keep the new token", () => {
  it("leaves the older link, its record and its token, and sends nothing", async () => {
    await account();
    const older = await interrupted();
    world.kc.fail("add");
    const { tokens, send } = recorder();
    expect(await deliverPasswordReset(cfg, "ann@example.com", { send, log: (m) => world.logs.push(m) })).toBe("failed");
    world.kc.fail();
    expect(tokens).toEqual([]);
    expect(world.logs).toEqual(["auth: password reset mail cannot be kept; the earlier link stays"]);
    expect(linkIds()).toEqual([sessionId(older)]);
    expect(storedTokens(world.kc)).toHaveLength(1);
    fromEarlierProcess();
    await resumeResetMails(world.ctx, { send });
    expect(tokens).toEqual([older]);
    expect(await redeemPasswordLink(older, NEW_PASSWORD)).toBeDefined();
  });

  it("does not count the token as kept when another process took the record meanwhile", async () => {
    await account();
    const store = slowStore((args) => args[0] === "add-generic-password");
    const { tokens, send } = recorder();
    const done = deliverPasswordReset(cfg, "ann@example.com", { send, log: (m) => world.logs.push(m) });
    await vi.waitFor(() => expect(store.waiting).toHaveLength(1));
    ownedBy(process.ppid);
    store.open();
    expect(await done).toBe("sent");
    store.restore();
    expect(tokens).toHaveLength(1);
    expect(world.logs).toContain("auth: password reset mail is not kept for a restart");
  });
});

describe("another live process", () => {
  it("keeps its record when a new request comes for the same account", async () => {
    await account();
    const older = await interrupted();
    ownedBy(process.ppid);
    expect(await deliverPasswordReset(cfg, "ann@example.com", { send: recorder().send })).toBe("sent");
    expect(readResetMails()).toMatchObject([{ linkId: sessionId(older), boot: OTHER_BOOT, pid: process.ppid }]);
    expect(storedTokens(world.kc)).toHaveLength(1);
  });
});

describe("an auth lock that is not released", () => {
  it("keeps the new link, record and token after the link is written", async () => {
    await account();
    const older = await interrupted();
    unlock.fails = () => readResetLinks()[0]?.id !== sessionId(older);
    const failing = recorder(() => refused);
    expect(await deliverPasswordReset(cfg, "ann@example.com", { send: failing.send, log: (m) => world.logs.push(m) })).toBe("failed");
    expect(unlock.fails).toBeUndefined();
    const token = failing.tokens[0]!;
    expect(world.logs).toContain("auth: the auth lock was not released");
    expect(readResetLinks().map((l) => l.id)).toEqual([sessionId(token)]);
    expect(linkIds()).toContain(sessionId(token));
    fromEarlierProcess();
    const { tokens, send } = recorder();
    await resumeResetMails(world.ctx, { send });
    expect(tokens).toEqual([token]);
  });

  it("still sends the mail it has just claimed", async () => {
    await account();
    const token = await interrupted();
    fromEarlierProcess();
    unlock.fails = () => readResetMails()[0]?.claimed !== undefined;
    const { tokens, send } = recorder();
    await resumeResetMails(world.ctx, { send });
    expect(unlock.fails).toBeUndefined();
    expect(tokens).toEqual([token]);
    expect(readResetMails()).toEqual([]);
  });
});

describe("a send that fails", () => {
  it("is tried again by itself with the same link", async () => {
    await account();
    const { tokens, send } = recorder((n) => (n === 1 ? refused : { sent: true, to: "x" }));
    const retry = () => void resumeResetMails(world.ctx, { send, retryMs: 10 });
    expect(await deliverPasswordReset(cfg, "ann@example.com", { send, retry, retryMs: 10 })).toBe("failed");
    await vi.waitFor(() => expect(readResetMails()).toEqual([]), { timeout: 5000 });
    expect(tokens).toEqual([tokens[0], tokens[0]]);
    expect(storedTokens(world.kc)).toEqual([]);
    expect(audited()).toEqual(["failed", "ok"]);
  });

  it("is not tried again when the server may have taken the mail", async () => {
    await account();
    const retry = vi.fn();
    const { send } = recorder(() => ({ ...refused, unconfirmed: true }));
    expect(await deliverPasswordReset(cfg, "ann@example.com", { send, retry })).toBe("failed");
    expect(retry).not.toHaveBeenCalled();
    expect(readResetMails()).toEqual([]);
    expect(storedTokens(world.kc)).toEqual([]);
  });

  it("is dropped without a send once its link has expired", async () => {
    await account();
    await deliverPasswordReset(cfg, "ann@example.com", { send: recorder(() => refused).send, retryMs: 1 });
    expect(readResetMails()).toHaveLength(1);
    withAuthLock(() => writeResetLinks(readResetLinks().map((l) => ({ ...l, expires: new Date(Date.now() - 1000).toISOString() }))));
    fromEarlierProcess();
    const { tokens, send } = recorder();
    await resumeResetMails(world.ctx, { send });
    expect(tokens).toEqual([]);
    expect(readResetMails()).toEqual([]);
    expect(storedTokens(world.kc)).toEqual([]);
  });

  it("gets its full retry time when the loop is close to its end", async () => {
    await account();
    await account("bo@example.com");
    await interrupted("bo@example.com"); // held, so the loop keeps running
    const real = Date.now.bind(Date);
    let later = 0;
    vi.spyOn(Date, "now").mockImplementation(() => real() + later);
    const { tokens, send } = recorder((n) => (n === 1 ? refused : { sent: true, to: "x" }));
    const opts = { send, retryMs: 20 };
    await resumeResetMails(world.ctx, opts);
    later = 24 * 60 * 60 * 1000 - 5;
    await deliverPasswordReset(cfg, "ann@example.com", { send, retryMs: 20, retry: () => void resumeResetMails(world.ctx, opts) });
    later += 60_000; // past the end the loop had at its start
    await vi.waitFor(() => expect(tokens).toHaveLength(2), { timeout: 5000 });
    expect(tokens[1]).toBe(tokens[0]);
  });
});

describe("a record that stays after a send", () => {
  it("is removed later without a second mail", async () => {
    await account();
    const tokens: string[] = [];
    const send: ResetSender = async (_cfg, _to, link) => {
      tokens.push(tokenOf(link));
      world.kc.fail("delete");
      return { sent: true, to: "x" };
    };
    const retry = () => void resumeResetMails(world.ctx, { send, retryMs: 10 });
    await deliverPasswordReset(cfg, "ann@example.com", { send, retry, log: (m) => world.logs.push(m) });
    expect(world.logs).toContain("auth: password reset mail record not removed");
    expect(readResetMails()).toHaveLength(1);
    world.kc.fail();
    await vi.waitFor(() => expect(readResetMails()).toEqual([]), { timeout: 5000 });
    expect(storedTokens(world.kc)).toEqual([]);
    expect(tokens).toHaveLength(1);
  });
});

describe("a slow secret store", () => {
  it("holds neither the lock nor the event loop while a token is stored", async () => {
    await account();
    const store = slowStore((args) => args[0] === "add-generic-password");
    const done = deliverPasswordReset(cfg, "ann@example.com", { send: recorder().send });
    await vi.waitFor(() => expect(store.waiting).toHaveLength(1));
    expect(withAuthLock(() => true, 0)).toBe(true);
    expect(await tick()).toBe(true);
    store.open();
    expect(await done).toBe("sent");
    expect(store.blocking.filter((a) => a.join(" ").includes("reset-mail-"))).toEqual([]);
    store.restore();
  });

  it("holds neither while the mail password is read", async () => {
    const store = slowStore((args) => args.includes("smtp-password"));
    setSmtpTransportForTests(fakeSmtp().options);
    const done = sendResetMail(cfg, "ann@example.invalid", `${PUBLIC}/#/set-password/x`);
    await vi.waitFor(() => expect(store.waiting).toHaveLength(1));
    expect(withAuthLock(() => true, 0)).toBe(true);
    expect(await tick()).toBe(true);
    store.open();
    expect(await done).toMatchObject({ sent: true });
    expect(store.blocking.filter((a) => a.includes("smtp-password"))).toEqual([]);
    store.restore();
  });
});

describe("a retired install", () => {
  it("claims and sends nothing, also when it retires during a pass or a token read", async () => {
    await account();
    await account("bo@example.com");
    await interrupted();
    await interrupted("bo@example.com");
    fromEarlierProcess();
    let retired = true;
    const off = () => retired;
    const slow = gated();
    await resumeResetMails(world.ctx, { send: slow.send, off });
    expect(readResetMails().map((m) => m.boot)).toEqual([OTHER_BOOT, OTHER_BOOT]);

    retired = false;
    const store = slowStore((args) => args[0] === "find-generic-password" && args.join(" ").includes("reset-mail-"));
    const reading = resumeResetMails(world.ctx, { send: slow.send, off });
    await vi.waitFor(() => expect(store.waiting).toHaveLength(1));
    retired = true;
    store.open();
    await reading;
    store.restore();
    expect(slow.tokens).toEqual([]);
    expect(readResetMails()).toHaveLength(2);

    retired = false;
    const during = resumeResetMails(world.ctx, { send: slow.send, off });
    await vi.waitFor(() => expect(slow.tokens).toHaveLength(1));
    retired = true;
    slow.open();
    await during;
    expect(slow.tokens).toHaveLength(1);
    expect(readResetMails()).toHaveLength(1);
  });

  it("keeps the record and its token when it retires during a token read that finds no token", async () => {
    await account();
    const token = await interrupted();
    fromEarlierProcess();
    let retired = false;
    const { tokens, send } = recorder();
    const opts = { send, off: () => retired, retryMs: 10 };
    const bin = process.env.SCF_SECURITY_BIN as string;
    const run = (args: string[], input?: string): SecurityResult => fakeSecurity(args, input ?? "");
    setKeychainBackendForTests({
      bin,
      run,
      runAsync: async (args, input) => {
        if (args[0] === "find-generic-password" && args.join(" ").includes("reset-mail-")) {
          retired = true;
          return { status: 44, stdout: "" };
        }
        return run(args, input);
      },
    });
    try {
      await resumeResetMails(world.ctx, opts);
      expect(tokens).toEqual([]);
      expect(readResetMails()).toHaveLength(1);
      expect(storedTokens(world.kc)).toHaveLength(1);

      setKeychainBackendForTests({ bin, run });
      retired = false;
      await resumeResetMails(world.ctx, opts); // the loop of the first call is still waiting: its next pass sends
      await vi.waitFor(() => expect(readResetMails()).toEqual([]), { timeout: 5000 });
      expect(tokens).toEqual([token]);
      expect(storedTokens(world.kc)).toEqual([]);
    } finally {
      setKeychainBackendForTests({ bin, run });
    }
  });

  it("sends its pending mail after the install is activated", async () => {
    await account();
    const token = await interrupted();
    fromEarlierProcess();
    writeFileSync(join(world.home, "config.yaml"), `mail:\n  host: smtp.example.invalid\n  from: foundry@example.invalid\nserver:\n  public_url: ${PUBLIC}\n`);
    retireInstall(world.home, { movedTo: "newmac", at: new Date(), keepDays: 30 });
    const smtp = fakeSmtp();
    setSmtpTransportForTests(smtp.options);
    mkdirSync(join(world.tmp, "repo"), { recursive: true });
    const server = await startTestServer({ repo: join(world.tmp, "repo"), runsDir: join(world.home, "runs"), claudeBin: resolve("tests/fixtures/fake-claude.mjs"), watchers: false, log: () => {} });
    try {
      expect(smtp.targets).toEqual([]);
      expect(readResetMails()).toHaveLength(1);
      const admin = await signInAs(server.base);
      const res = await fetch(`${server.base}/api/admin/install/activate`, { method: "POST", headers: admin.headers("POST") });
      expect(res.status).toBe(200);
      await vi.waitFor(() => expect(readResetMails()).toEqual([]), { timeout: 10_000 });
      expect(smtp.message()).toContain(`#/set-password/${token}`);
    } finally {
      server.close();
    }
  });
});

describe("a change while a send waits", () => {
  it("sends nothing when the install retires while the SMTP password is read, and keeps the record", async () => {
    await account();
    await interrupted();
    fromEarlierProcess();
    const smtp = fakeSmtp();
    setSmtpTransportForTests(smtp.options);
    const store = slowStore((args) => args.includes("smtp-password"));
    let retired = false;
    const done = resumeResetMails(world.ctx, { off: () => retired });
    await vi.waitFor(() => expect(store.waiting).toHaveLength(1));
    retired = true;
    store.open();
    await done;
    store.restore();
    expect(smtp.targets).toEqual([]);
    expect(readResetMails()).toHaveLength(1);
  });

  it("does not send a link that a newer request replaced while the older request was still cleaning up", async () => {
    await account();
    const older = await interrupted(); // left by an earlier process: the older request removes it during its cleanup
    fromEarlierProcess();
    let gateOnce = true;
    const store = slowStore((args) => {
      if (!gateOnce || args[0] !== "delete-generic-password" || !args.join(" ").includes(`reset-mail-${sessionId(older)}`)) return false;
      gateOnce = false;
      return true;
    });
    const first = recorder();
    const firstDone = deliverPasswordReset(cfg, "ann@example.com", { send: first.send });
    await vi.waitFor(() => expect(store.waiting).toHaveLength(1));
    const second = recorder();
    expect(await deliverPasswordReset(cfg, "ann@example.com", { send: second.send })).toBe("sent");
    store.open();
    expect(await firstDone).toBe("skipped");
    store.restore();
    expect(first.tokens).toEqual([]);
    expect(second.tokens).toHaveLength(1);
    expect(readResetLinks().map((l) => l.id)).toEqual([sessionId(second.tokens[0]!)]);
    expect(readResetMails()).toEqual([]);
    expect(storedTokens(world.kc)).toEqual([]);
  });
});

describe("the real encrypted file backend", () => {
  it("keeps the token of a failed send, sends it again and removes it", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const bin = process.env.SCF_SECURITY_BIN;
    const keyFile = join(world.tmp, "credential-key");
    writeFileSync(keyFile, randomBytes(32).toString("hex") + "\n", { mode: 0o600 });
    delete process.env.SCF_SECURITY_BIN;
    process.env.SCF_CREDENTIAL_KEY_FILE = keyFile;
    Object.defineProperty(process, "platform", { value: "linux" });
    try {
      await account();
      const { tokens, send } = recorder((n) => (n === 1 ? refused : { sent: true, to: "x" }));
      expect(await deliverPasswordReset(cfg, "ann@example.com", { send, log: (m) => world.logs.push(m) })).toBe("failed");
      expect(world.logs).toEqual(["mail: password reset mail not sent"]);
      expect(fileAccounts("spaghetti-code-foundry")).toEqual([`reset-mail-${sessionId(tokens[0]!)}`]);
      fromEarlierProcess();
      await resumeResetMails(world.ctx, { send });
      expect(tokens).toEqual([tokens[0], tokens[0]]);
      expect(readResetMails()).toEqual([]);
      expect(fileAccounts("spaghetti-code-foundry")).toEqual([]);
    } finally {
      Object.defineProperty(process, "platform", platform);
      process.env.SCF_SECURITY_BIN = bin;
      delete process.env.SCF_CREDENTIAL_KEY_FILE;
    }
  });
});

describe("the real chain", () => {
  it("retries a request whose mail server answered with an error, through the credential tool and SMTP", async () => {
    world.kc.remove();
    world.kc = fakeKeychainTool();
    try {
      await account();
      const script: FakeSmtpScript = { at: { RCPT: "451 later" } };
      const smtp = fakeSmtp(script);
      setSmtpTransportForTests(smtp.options);
      await resumeResetMails(world.ctx, { retryMs: 50 });
      const now = () => 1_000_000;
      const throttles = { resetAddresses: new Throttle({ lock: false, now }), resetClients: new Throttle({ lock: false, now }) };
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ email: "ann@example.com" }))]), { headers: { "content-type": "application/json" } });
      const res = { writeHead: () => res, setHeader: () => {}, end: () => {}, once: (e: string, start: () => void) => void (e === "finish" && setImmediate(start)) };
      await forgotPasswordRoute(world.ctx, req as never, res as never, throttles, "c");
      await vi.waitFor(() => expect(world.logs).toContain("mail: password reset mail not sent"), { timeout: 10_000 });
      await resetMailsSettled(world.ctx);
      expect(readResetMails()).toHaveLength(1);
      const linkId = readResetMails()[0]!.linkId;
      script.at = {};
      await vi.waitFor(() => expect(readResetMails()).toEqual([]), { timeout: 10_000 });
      expect(sessionId(/#\/set-password\/([A-Za-z0-9_-]{43})/.exec(smtp.message())![1]!)).toBe(linkId);
      expect(storedTokens(world.kc)).toEqual([]);
    } finally {
      world.kc.remove();
      world.kc = fakeKeychain();
    }
  });
});
