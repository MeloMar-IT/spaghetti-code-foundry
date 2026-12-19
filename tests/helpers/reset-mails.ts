import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from "vitest";
import { forgetResetMailStateForTests, readResetMails, resetMailsPath, type ResetMail } from "../../src/auth/reset-mails.js";
import { withAuthLock, writeJsonFile } from "../../src/auth/store.js";
import { createUser } from "../../src/auth/users.js";
import { ConfigSchema } from "../../src/config.js";
import { setSmtpTransportForTests, type TestMailResult } from "../../src/mail/settings.js";
import { closeResets, deliverPasswordReset, type ResetSender } from "../../src/server/forgot-password.js";
import type { ApiContext } from "../../src/server/server.js";
import { fakeKeychain, type FakeKeychain } from "./keychain.js";
import { TEST_PASSWORD } from "./session.js";

export const PUBLIC = "https://foundry.example.invalid";
export const cfg = ConfigSchema.parse({ mail: { host: "smtp.example.invalid", from: "foundry@example.invalid" }, server: { public_url: PUBLIC } });
export const DEAD_PID = 2 ** 22 - 1;
export const OTHER_BOOT = "00000000-0000-4000-8000-000000000000";

/** What the running test works with. */
export interface ResetWorld {
  tmp: string;
  home: string;
  kc: FakeKeychain;
  ctx: ApiContext;
  logs: string[];
}

/** A fresh data folder and context for every test, one fake Keychain for the file. */
export function useResetWorld(): ResetWorld {
  const world = {} as ResetWorld;
  let saved: string | undefined;
  let n = 0;
  beforeAll(() => {
    saved = process.env.FACTORY_HOME;
    world.tmp = mkdtempSync(join(tmpdir(), "reset-mails-"));
    world.kc = fakeKeychain();
  });
  beforeEach(() => {
    world.home = join(world.tmp, `home-${++n}`);
    process.env.FACTORY_HOME = world.home;
    world.logs = [];
    writeFileSync(world.kc.file, "{}"); // no token of an earlier test
    world.ctx = { config: () => cfg, opts: { log: (m: string) => void world.logs.push(m) } } as unknown as ApiContext;
  });
  afterEach(async () => {
    world.kc.fail();
    setSmtpTransportForTests(undefined);
    await closeResets(world.ctx, 0); // stops a resume timer
    forgetResetMailStateForTests();
  });
  afterAll(() => {
    world.kc.remove();
    if (saved === undefined) delete process.env.FACTORY_HOME;
    else process.env.FACTORY_HOME = saved;
    rmSync(world.tmp, { recursive: true, force: true });
  });
  return world;
}

export const account = (email = "ann@example.com") => createUser({ name: email, email, password: TEST_PASSWORD, role: "user" });
export const tokenOf = (link: string) => link.split("/").pop()!;
export const storedTokens = (kc: FakeKeychain) => Object.keys(kc.items()).filter((k) => k.includes("reset-mail-"));

const rewrite = (change: Partial<ResetMail>) =>
  withAuthLock(() => writeJsonFile(resetMailsPath(), { version: 1, mails: readResetMails().map((m) => ({ ...m, ...change })) }));
/** As if another process had written the records; what this process holds stays. */
export const ownedBy = (pid: number) => rewrite({ boot: OTHER_BOOT, pid, claimed: new Date().toISOString() });
/** As if another, stopped process had written the records, and this one had just started. */
export function fromEarlierProcess(change: Partial<ResetMail> = {}): void {
  rewrite({ boot: OTHER_BOOT, pid: DEAD_PID, ...change });
  forgetResetMailStateForTests();
}

export function recorder(result: (n: number) => TestMailResult = () => ({ sent: true, to: "x" })) {
  const tokens: string[] = [];
  const send: ResetSender = async (_cfg, _to, link) => {
    tokens.push(tokenOf(link));
    return result(tokens.length);
  };
  return { tokens, send };
}

/** A send that stays open until its gate is opened. */
export function gated() {
  const tokens: string[] = [];
  const gates: ((r: TestMailResult) => void)[] = [];
  const send: ResetSender = (_cfg, _to, link) => {
    tokens.push(tokenOf(link));
    return new Promise<TestMailResult>((done) => gates.push(done));
  };
  return { tokens, send, open: () => gates.forEach((g) => g({ sent: true, to: "x" })) };
}

/** A request whose send never returns: what a process that stops during the send leaves behind. */
export async function interrupted(email = "ann@example.com"): Promise<string> {
  const stuck = gated();
  void deliverPasswordReset(cfg, email, { send: stuck.send });
  await vi.waitFor(() => expect(stuck.tokens).toHaveLength(1));
  return stuck.tokens[0]!;
}
