// The stored deploy token (#1789), its pending record and clean-up rule, and its `scf auth` commands.
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { aiTokenCommand, AUTH_USAGE } from "../src/auth/ai-token-cli.js";
import { AI_TOKEN_VARS } from "../src/auth/ai-token.js";
import { purgeAudit, writeAudit } from "../src/auth/audit.js";
import type { UserIo } from "../src/auth/cli.js";
import { pendingRef } from "../src/auth/copilot-token-pending.js";
import {
  clearDeployToken,
  DEPLOY_TOKEN_ACCOUNT,
  DEPLOY_TOKEN_SERVICE,
  deployPurgeKeeperLocked,
  deployTokenRefreshDone,
  deployTokenRevPath,
  hideDeployToken,
  deployTokenPendingPath,
  hasDeployToken,
  hideStoredDeployToken,
  readDeployToken,
  resetDeployTokenForTests,
  resolveDeployTokenPending,
  setDeployToken,
  UNKNOWN_DEPLOY_OUTCOME,
} from "../src/auth/deploy-token.js";
import { StoreError, withAuthLock } from "../src/auth/store.js";
import { redactText, resetRedactCache } from "../src/credentials/redact.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

// Built at run time, so this file holds no token-shaped string.
const A = "fake-" + "Dq7".repeat(10);
const B = "fake-" + "Dw8".repeat(10);
const VARS = [...AI_TOKEN_VARS, "DEPLOY_TOKEN", "FACTORY_HOME", "SCF_SECURITY_BIN", "SCF_CREDENTIAL_KEY_FILE", "SCF_CREDENTIAL_OLD_KEY_FILE"];

let dir: string;
let home: string;
let kc: FakeKeychain;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of VARS) saved[k] = process.env[k];
  for (const k of AI_TOKEN_VARS) delete process.env[k];
  delete process.env.SCF_CREDENTIAL_KEY_FILE;
  delete process.env.SCF_CREDENTIAL_OLD_KEY_FILE;
  dir = mkdtempSync(join(tmpdir(), "deploy-token-"));
  home = join(dir, "data");
  mkdirSync(home);
  process.env.FACTORY_HOME = home;
  kc = fakeKeychain();
});
afterEach(() => {
  kc.remove();
  for (const k of VARS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(dir, { recursive: true, force: true });
});

const stored = () => kc.items()[`${DEPLOY_TOKEN_SERVICE}\0${DEPLOY_TOKEN_ACCOUNT}`];
const auditFile = () => join(home, "audit.jsonl");
const auditText = () => (existsSync(auditFile()) ? readFileSync(auditFile(), "utf8") : "");
const auditLines = () => auditText().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, string>);
const thrown = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return (e as Error).message;
  }
  return "";
};
const plant = (action: "deploy-token-set" | "deploy-token-clear", id = randomUUID(), time = new Date().toISOString()): string => {
  writeFileSync(deployTokenPendingPath(), JSON.stringify({ version: 1, id, action, by: "cli", time }));
  return pendingRef(id);
};

describe("the stored deploy token", () => {
  it("is stored and read as given, and cleared with an audit line for each change", async () => {
    expect(hasDeployToken()).toBe(false);
    setDeployToken(A);
    expect(stored()).toBeDefined();
    expect(hasDeployToken()).toBe(true);
    expect(await readDeployToken()).toEqual({ state: "stored", value: A });
    expect(clearDeployToken()).toBe(true);
    expect(clearDeployToken()).toBe(false);
    expect(await readDeployToken()).toEqual({ state: "missing" });
    expect(auditLines().map((l) => [l.action, l.target, l.result, l.by])).toEqual([
      ["deploy-token-set", DEPLOY_TOKEN_ACCOUNT, "ok", "cli"],
      ["deploy-token-clear", DEPLOY_TOKEN_ACCOUNT, "ok", "cli"],
      ["deploy-token-clear", DEPLOY_TOKEN_ACCOUNT, "ok", "cli"],
    ]);
    expect(auditText()).not.toContain(A);
    expect(existsSync(deployTokenPendingPath())).toBe(false);
  });

  it("refuses a value that cannot be a token, without storing or auditing", () => {
    for (const value of ["short77", "has a space in it", "line\nbreak-value", "bell\u0007in-the-value", "x".repeat(4097)]) {
      const message = thrown(() => setDeployToken(value));
      expect(message).toContain("the token must");
      expect(message).not.toContain(value);
    }
    expect(stored()).toBeUndefined();
    expect(auditText()).toBe("");
  });

  it("writes a failed audit line, and leaves no record, when the secret store does not take it", () => {
    kc.fail("add");
    expect(thrown(() => setDeployToken(A))).not.toBe("");
    expect(auditLines().map((l) => [l.action, l.result])).toEqual([["deploy-token-set", "failed"]]);
    expect(auditText()).not.toContain(A);
    expect(existsSync(deployTokenPendingPath())).toBe(false);
  });

  it("is masked after a set, after a stored-value read, and after a clear", async () => {
    setDeployToken(A);
    expect(redactText(`x ${A} y`)).not.toContain(A);
    resetRedactCache();
    await hideStoredDeployToken();
    expect(redactText(`x ${A} y`)).not.toContain(A);
    clearDeployToken();
    expect(redactText(`x ${A} y`)).not.toContain(A);
  });

  it("learns a value another process stored", async () => {
    // the fake keychain is the store of "another process": a value planted without setDeployToken, with the marker that every change leaves
    writeFileSync(kc.file, JSON.stringify({ [`${DEPLOY_TOKEN_SERVICE}\0${DEPLOY_TOKEN_ACCOUNT}`]: B }));
    writeFileSync(deployTokenRevPath(), "{}");
    resetDeployTokenForTests();
    resetRedactCache();
    await hideStoredDeployToken();
    expect(redactText(`x ${B} y`)).not.toContain(B);
  });

  it("makes no call to the secret store when no change was ever made", async () => {
    resetDeployTokenForTests();
    resetRedactCache();
    kc.clearLog();
    await hideStoredDeployToken();
    expect(redactText("an ordinary line")).toBe("an ordinary line");
    expect(kc.calls()).toEqual([]);
  });

  it("learns a value another process replaced, once the stored value is read again; the old one stays hidden", async () => {
    setDeployToken(A);
    // another process replaces the stored value; this process has not read it yet
    writeFileSync(kc.file, JSON.stringify({ [`${DEPLOY_TOKEN_SERVICE}\0${DEPLOY_TOKEN_ACCOUNT}`]: B }));
    // as at server start: the redactor is reset, the source is registered again (readConfig), then the stored value is learned
    resetRedactCache();
    hideDeployToken();
    expect(redactText(`x ${A} y`)).not.toContain(A);
    await hideStoredDeployToken();
    expect(redactText(`x ${B} y`)).not.toContain(B);
    expect(redactText(`x ${A} y`)).not.toContain(A);
  });

  it("is not taken from the environment, and a store that cannot be read is one line", async () => {
    process.env.DEPLOY_TOKEN = B;
    expect(await readDeployToken()).toEqual({ state: "missing" });
    setDeployToken(A);
    kc.fail("find");
    const log: string[] = [];
    expect(await readDeployToken((l) => log.push(l))).toEqual({ state: "unreadable", code: "failed" });
    expect(log).toHaveLength(1);
    expect(log[0]).toContain("could not be read");
    expect(log[0]).not.toContain(A);
  });

  it("tells a stored value that is not valid from no value", async () => {
    setDeployToken(A);
    const items = kc.items();
    writeFileSync(kc.file, JSON.stringify(Object.fromEntries(Object.keys(items).map((k) => [k, "short"]))));
    expect(await readDeployToken()).toEqual({ state: "invalid" });
  });

  it("is read by the server-side deploy, preview, smoke-check and deploy-watch calls only (#1790, #1791, #1933, #1793): no other file under src/ names it", () => {
    const files = readdirSync("src", { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts"))
      .map((f) => `src/${f}`)
      .filter((f) => readFileSync(f, "utf8").includes("readDeployToken"));
    expect(files).toEqual(["src/auth/deploy-token.ts", "src/environments/deploy.ts", "src/environments/preview.ts", "src/environments/smoke-service.ts", "src/environments/watch.ts"]);
  });
});

describe("the redactor and the stored deploy token", () => {
  const plantStored = (value: string) => writeFileSync(kc.file, JSON.stringify({ [`${DEPLOY_TOKEN_SERVICE}\0${DEPLOY_TOKEN_ACCOUNT}`]: value }));

  beforeEach(() => {
    resetDeployTokenForTests();
    resetRedactCache();
    hideDeployToken();
    // the marker that a change of the token (by another process) leaves
    writeFileSync(deployTokenRevPath(), "{}");
  });

  /** The first redaction asks for the read, which runs in the background: it hides everything until it is done. */
  const learn = async (): Promise<string> => {
    const first = redactText("an ordinary line");
    await deployTokenRefreshDone();
    return first;
  };

  it("hides everything on its first call, reads the stored value in the background, then hides only the value", async () => {
    plantStored(B);
    expect(await learn()).not.toContain("ordinary");
    expect(redactText(`x ${B} y`)).not.toContain(B);
    expect(redactText("an ordinary line")).toBe("an ordinary line");
  });

  it("fails closed while the read fails, and tries again with the next redaction", async () => {
    plantStored(B);
    kc.fail("find");
    expect(await learn()).not.toContain("ordinary");
    expect(redactText(`an ordinary line ${B}`)).not.toContain("ordinary");
    await deployTokenRefreshDone();
    kc.fail(undefined);
    expect(redactText("an ordinary line")).not.toContain("ordinary"); // asks for a new read
    await deployTokenRefreshDone();
    expect(redactText(`x ${B} y`)).not.toContain(B);
    expect(redactText("an ordinary line")).toBe("an ordinary line");
  });

  it("hides everything for as long as a change is pending, also right after a read, and reads again when it is gone", async () => {
    plantStored(A);
    plant("deploy-token-set");
    expect(await learn()).not.toContain("ordinary");
    // the read is done, but a change is pending: nothing passes through
    expect(redactText("an ordinary line")).not.toContain("ordinary");
    await deployTokenRefreshDone();
    // a process that stopped after it changed the store and before it wrote its marker again: no time has passed
    plantStored(B);
    expect(redactText(`an ordinary line ${B}`)).not.toContain("ordinary");
    await deployTokenRefreshDone();
    expect(redactText(`an ordinary line ${B}`)).not.toContain("ordinary");
    // the record is settled: the stored value is read again, and then only the values are hidden
    rmSync(deployTokenPendingPath());
    expect(redactText("an ordinary line")).not.toContain("ordinary");
    await deployTokenRefreshDone();
    expect(redactText(`ordinary ${B}`)).toMatch(/^ordinary /);
    expect(redactText(`ordinary ${B}`)).not.toContain(B);
    expect(redactText(`ordinary ${A}`)).not.toContain(A);
  });

  it("fails closed while a change is pending and the store cannot be read", async () => {
    plantStored(A);
    plant("deploy-token-set");
    kc.fail("find");
    expect(await learn()).not.toContain("ordinary");
    expect(redactText("an ordinary line")).not.toContain("ordinary");
  });
});

describe("a leftover deploy token change", () => {
  const settle = () => {
    const log: string[] = [];
    resolveDeployTokenPending((m) => log.push(m));
    return log;
  };

  it("is written with the text of its action, once, and its record is removed", () => {
    const ref = plant("deploy-token-clear");
    expect(settle()).toEqual(["audit: the outcome of an unfinished deploy token change was written"]);
    expect(auditLines()).toMatchObject([{ action: "deploy-token-clear", result: "failed", detail: `${UNKNOWN_DEPLOY_OUTCOME["deploy-token-clear"]} ${ref}` }]);
    expect(existsSync(deployTokenPendingPath())).toBe(false);
    expect(settle()).toEqual([]);
    expect(auditLines()).toHaveLength(1);
  });

  it("whose line exists is only dropped", () => {
    const id = randomUUID();
    plant("deploy-token-set", id);
    writeAudit("cli", { action: "deploy-token-set", result: "ok", target: DEPLOY_TOKEN_ACCOUNT, detail: pendingRef(id) }, 0);
    expect(settle()).toEqual([]);
    expect(auditLines()).toHaveLength(1);
    expect(existsSync(deployTokenPendingPath())).toBe(false);
  });

  it("is settled by the next change, before that change's line, and keeps its own time", () => {
    const time = "2026-01-02T03:04:05.000Z";
    plant("deploy-token-set", randomUUID(), time);
    clearDeployToken();
    expect(auditLines().map((l) => [l.action, l.result])).toEqual([
      ["deploy-token-set", "failed"],
      ["deploy-token-clear", "ok"],
    ]);
    expect(auditLines()[0]!.time).toBe(time);
    expect(existsSync(deployTokenPendingPath())).toBe(false);
  });

  it("that is broken blocks a change and stays as it is", () => {
    writeFileSync(deployTokenPendingPath(), "{ not json");
    expect(() => setDeployToken(A)).toThrow(StoreError);
    expect(readFileSync(deployTokenPendingPath(), "utf8")).toBe("{ not json");
    expect(stored()).toBeUndefined();
    expect(settle()).toEqual(["audit: an unfinished deploy token change could not be resolved (deploy-token-pending.json not-json)"]);
  });

  it("stops the change when the record cannot be saved, with the store unchanged", () => {
    mkdirSync(`${deployTokenPendingPath()}.tmp`);
    expect(() => setDeployToken(A)).toThrow(StoreError);
    expect(stored()).toBeUndefined();
    expect(auditLines()).toEqual([]);
  });

  it("stays when the audit log cannot be used, and a later attempt writes exactly one line", () => {
    plant("deploy-token-set");
    mkdirSync(auditFile());
    expect(settle()).toEqual(["audit: an unfinished deploy token change could not be resolved (audit.jsonl unreadable)"]);
    expect(existsSync(deployTokenPendingPath())).toBe(true);
    rmSync(auditFile(), { recursive: true });
    settle();
    expect(auditLines()).toHaveLength(1);
    expect(existsSync(deployTokenPendingPath())).toBe(false);
  });

  it("does not touch the Copilot record", () => {
    const path = join(home, "copilot-token-pending.json");
    writeFileSync(path, "{ left alone");
    setDeployToken(A);
    expect(readFileSync(path, "utf8")).toBe("{ left alone");
    expect(stored()).toBeDefined();
  });
});

describe("the clean-up rule for deploy token lines", () => {
  const DAY = 86_400_000;
  const line = (time: string, id: string, action = "deploy-token-set") => JSON.stringify({ time, by: "cli", action, result: "ok", target: DEPLOY_TOKEN_ACCOUNT, detail: pendingRef(id) });
  const old = new Date(Date.now() - 10 * DAY).toISOString();
  const FIRST = "11111111-1111-4111-8111-111111111111";
  const SECOND = "11111111-2222-4222-8222-222222222222";

  it("keeps only the lines that carry the reference of the open record", () => {
    plant("deploy-token-set", FIRST);
    const keep = withAuthLock(() => deployPurgeKeeperLocked());
    const record = (id: string, action: string) => ({ time: old, by: "cli", action, result: "ok", target: DEPLOY_TOKEN_ACCOUNT, detail: pendingRef(id) }) as Parameters<typeof keep>[0];
    expect(keep(record(FIRST, "deploy-token-set"))).toBe(true);
    expect(keep(record(SECOND, "deploy-token-set"))).toBe(false);
    expect(keep(record(FIRST, "run-start"))).toBe(false);
  });

  it("keeps every deploy token line when the record cannot be read, and none without a record", () => {
    const some = { time: old, by: "cli", action: "deploy-token-clear", result: "ok", target: DEPLOY_TOKEN_ACCOUNT } as Parameters<ReturnType<typeof deployPurgeKeeperLocked>>[0];
    expect(withAuthLock(() => deployPurgeKeeperLocked())(some)).toBe(false);
    writeFileSync(deployTokenPendingPath(), "{ not json");
    expect(withAuthLock(() => deployPurgeKeeperLocked())(some)).toBe(true);
  });

  it("throws outside the lock", () => {
    expect(() => deployPurgeKeeperLocked()).toThrow(/withAuthLock/);
  });

  it("keeps the old line of an open record when the log is cleaned up", () => {
    plant("deploy-token-set", FIRST);
    writeFileSync(auditFile(), [line(old, FIRST), line(old, SECOND)].map((l) => `${l}\n`).join(""));
    expect(purgeAudit(1, { keepLocked: deployPurgeKeeperLocked })).toBe(1);
    expect(auditText()).toContain(FIRST);
    expect(auditText()).not.toContain(SECOND);
  });
});

describe("scf auth for the deploy token", () => {
  const io = (input = A) => {
    const out: string[] = [];
    const err: string[] = [];
    const fake: UserIo = { isTTY: false, ask: async () => input, out: (l) => void out.push(l), err: (l) => void err.push(l), readStdinLine: async () => input, askHidden: async () => input };
    return { out, err, fake };
  };
  const run = (positionals: string[], t = io(), values: Record<string, unknown> = {}) => aiTokenCommand({ positionals, values }, t.fake);

  it("sets, shows and clears it, and never prints it", async () => {
    const t = io();
    expect(await run(["set-deploy-token"], t)).toBe(0);
    expect(t.out[0]).toContain("the deploy token is stored in the");
    expect(stored()).toBeDefined();
    expect(await run(["status"], t)).toBe(0);
    expect(t.out).toContain("deploy token: stored");
    await run(["clear-deploy-token"], t);
    expect(t.out.at(-1)).toContain("removed");
    await run(["clear-deploy-token"], t);
    expect(t.out.at(-1)).toContain("there is no deploy token");
    expect(t.out.join("\n")).not.toContain(A);
    expect(auditLines().map((l) => l.action)).toEqual(["deploy-token-set", "deploy-token-clear", "deploy-token-clear"]);
  });

  it("asks on a terminal", async () => {
    const t = io();
    t.fake.isTTY = true;
    await run(["set-deploy-token"], t);
    expect(stored()).toBeDefined();
  });

  it("refuses empty input, an operand and an option, before it reads", async () => {
    await expect(run(["set-deploy-token"], io(""))).rejects.toThrow(/no token on stdin/);
    await expect(run(["set-deploy-token", "now"])).rejects.toThrow(AUTH_USAGE);
    await expect(run(["clear-deploy-token", "now"])).rejects.toThrow(AUTH_USAGE);
    await expect(run(["set-deploy-token"], io(), { force: true })).rejects.toThrow(AUTH_USAGE);
    expect(stored()).toBeUndefined();
    expect(auditText()).toBe("");
  });

  it("status says so, and exits with 1, when the store cannot be read", async () => {
    setDeployToken(A);
    kc.fail("find");
    const t = io();
    expect(await run(["status"], t)).toBe(1);
    expect(t.out.join("\n") + t.err.join("\n")).not.toContain(A);
  });
});

describe("on the encrypted file", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  let keyFile: string;

  beforeEach(() => {
    delete process.env.SCF_SECURITY_BIN;
    keyFile = join(dir, "key");
    writeFileSync(keyFile, randomBytes(32).toString("hex") + "\n", { mode: 0o600 });
    process.env.SCF_CREDENTIAL_KEY_FILE = keyFile;
    Object.defineProperty(process, "platform", { value: "linux" });
    kc.clearLog();
  });
  afterEach(() => Object.defineProperty(process, "platform", platform));

  const everyFile = () =>
    readdirSync(home, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => readFileSync(join(e.parentPath, e.name), "utf8"))
      .join("\n");

  it("sets, reads, replaces and clears it, never as plain text; a missing key gives a clear error", async () => {
    setDeployToken(A);
    expect(hasDeployToken()).toBe(true);
    expect(await readDeployToken()).toEqual({ state: "stored", value: A });
    setDeployToken(B);
    expect(await readDeployToken()).toEqual({ state: "stored", value: B });
    expect(everyFile()).not.toContain(A);
    expect(everyFile()).not.toContain(B);

    delete process.env.SCF_CREDENTIAL_KEY_FILE;
    expect(thrown(() => setDeployToken(A))).not.toBe("");
    expect(auditLines().at(-1)).toMatchObject({ action: "deploy-token-set", result: "failed" });
    process.env.SCF_CREDENTIAL_KEY_FILE = keyFile;
    expect(await readDeployToken()).toEqual({ state: "stored", value: B });

    writeFileSync(keyFile, randomBytes(32).toString("hex") + "\n", { mode: 0o600 });
    expect((await readDeployToken()).state).not.toBe("stored");
    expect(kc.calls()).toEqual([]);
  });
});
