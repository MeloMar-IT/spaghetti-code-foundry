// The async Copilot token change (#1779): waiting for auth.lock without blocking, the marker of a change that is running,
// and a change that is killed at each step. The kill cases run dist/ (`npm run build` first).
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  clearCopilotToken,
  clearCopilotTokenAsync,
  COPILOT_TOKEN_ACCOUNT,
  COPILOT_TOKEN_SERVICE,
  CopilotChangeBusy,
  resolveCopilotTokenPending,
  setCopilotLockWaitForTests,
  setCopilotToken,
  setCopilotTokenAsync,
  tryResolveCopilotTokenPending,
  UNKNOWN_COPILOT_OUTCOME,
} from "../src/auth/copilot-token.js";
import { clearPendingCopilotIfLocked, copilotBusyPath, copilotTokenPendingPath, pendingRef, readPendingCopilotLocked } from "../src/auth/copilot-token-pending.js";
import { authLockHeld, readJsonFile, StoreError, withAuthLock, withAuthLockAsync } from "../src/auth/store.js";
import { acquireLock, releaseLock } from "../src/home-migrate.js";
import { KeyError } from "../src/credentials/keychain.js";
import { fakeKeychain, holdKeychainAdd, type FakeKeychain } from "./helpers/keychain.js";

// Built at run time, so this file holds no token-shaped string.
const A = "fake-" + "Aq7".repeat(10);

let dir: string;
let home: string;
let kc: FakeKeychain;
let savedHome: string | undefined;

beforeEach(() => {
  savedHome = process.env.FACTORY_HOME;
  dir = mkdtempSync(join(tmpdir(), "copilot-async-"));
  home = join(dir, "data");
  mkdirSync(home);
  process.env.FACTORY_HOME = home;
  kc = fakeKeychain();
});
afterEach(() => {
  kc.remove();
  if (savedHome === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = savedHome;
  rmSync(dir, { recursive: true, force: true });
});

const stored = () => kc.items()[`${COPILOT_TOKEN_SERVICE}\0${COPILOT_TOKEN_ACCOUNT}`];
const auditFile = () => join(home, "audit.jsonl");
const auditText = () => (existsSync(auditFile()) ? readFileSync(auditFile(), "utf8") : "");
const auditLines = () => auditText().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, string>);
const lockDir = () => join(home, "auth.lock");
const gone = (path: string) => !existsSync(path);
const everyFile = () =>
  readdirSync(home, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => readFileSync(join(e.parentPath, e.name), "utf8"))
    .join("\n");

/** The id of a pid that is certainly gone: a child that has ended. */
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

/** Leaves the record of a change, and its marker when `pid` is given. */
function plant(id: string, marker?: { pid: number; time?: string }): void {
  const time = new Date().toISOString();
  writeFileSync(copilotTokenPendingPath(), JSON.stringify({ version: 1, id, action: "copilot-token-set", by: "cli", time }));
  if (marker) writeFileSync(copilotBusyPath(), JSON.stringify({ version: 1, id, pid: marker.pid, time: marker.time ?? time }));
}

describe("withAuthLockAsync", () => {
  it("runs `fn` under the lock and gives its value", async () => {
    expect(await withAuthLockAsync(() => authLockHeld())).toBe(true);
    expect(authLockHeld()).toBe(false);
    expect(gone(lockDir())).toBe(true);
  });

  it("waits for a lock held by someone else without blocking, then runs", async () => {
    expect(acquireLock(lockDir())).toBe(true);
    let state = "waiting";
    const done = withAuthLockAsync(() => "ran").then((v) => (state = v));
    // other work keeps running while it waits: the event loop is free
    for (let i = 0; i < 5; i++) await new Promise<void>((next) => setImmediate(next));
    expect(state).toBe("waiting");
    releaseLock(lockDir());
    expect(await done).toBe("ran");
  });

  it("gives a `locked` StoreError when the lock is not released in time", async () => {
    expect(acquireLock(lockDir())).toBe(true);
    try {
      const e = await withAuthLockAsync(() => 1, 120).catch((err: unknown) => err);
      expect(e).toBeInstanceOf(StoreError);
      expect((e as StoreError).kind).toBe("locked");
    } finally {
      releaseLock(lockDir());
    }
  });

  it("never runs a `fn` that started twice, also when it throws a `locked` error", async () => {
    let runs = 0;
    const e = await withAuthLockAsync(() => {
      runs++;
      throw new StoreError("locked", lockDir(), "is held");
    }).catch((err: unknown) => err);
    expect(e).toBeInstanceOf(StoreError);
    expect(runs).toBe(1);
  });
});

describe("setCopilotTokenAsync and clearCopilotTokenAsync", () => {
  it("store and remove with one `ok` line each, and leave no record and no marker", async () => {
    await setCopilotTokenAsync(A, "cli");
    expect(stored()).toBe(A);
    expect(auditLines()).toMatchObject([{ action: "copilot-token-set", result: "ok" }]);
    expect(auditLines()[0]!.detail).toMatch(/^ref=[0-9a-f-]{36}$/);
    expect(gone(copilotTokenPendingPath()) && gone(copilotBusyPath())).toBe(true);
    expect(await clearCopilotTokenAsync()).toBe(true);
    expect(await clearCopilotTokenAsync()).toBe(false);
    expect(auditLines().map((l) => [l.action, l.result])).toEqual([
      ["copilot-token-set", "ok"],
      ["copilot-token-clear", "ok"],
      ["copilot-token-clear", "ok"],
    ]);
    expect(auditText()).not.toContain(A);
  });

  it("write a `failed` line and keep nothing when the store refuses", async () => {
    kc.fail("add");
    await expect(setCopilotTokenAsync(A)).rejects.toBeInstanceOf(KeyError);
    expect(stored()).toBeUndefined();
    expect(auditLines()).toMatchObject([{ action: "copilot-token-set", result: "failed" }]);
    expect(gone(copilotTokenPendingPath()) && gone(copilotBusyPath())).toBe(true);
  });

  it("stop before the store when the log cannot be opened", async () => {
    mkdirSync(auditFile());
    await expect(setCopilotTokenAsync(A)).rejects.toBeInstanceOf(StoreError);
    expect(stored()).toBeUndefined();
    expect(gone(copilotTokenPendingPath()) && gone(copilotBusyPath())).toBe(true);
  });

  it("keep the record, and say so, when the line cannot be written after the change", async () => {
    const hold = holdKeychainAdd();
    const change = setCopilotTokenAsync(A);
    const failed = change.catch((e: unknown) => e);
    await hold.started;
    rmSync(auditFile());
    mkdirSync(auditFile()); // the log breaks while the store works
    hold.open();
    expect(String(await failed)).toContain("the Copilot token was stored, but the change is not in the audit log");
    expect(stored()).toBe(A);
    expect(existsSync(copilotTokenPendingPath())).toBe(true);
    expect(gone(copilotBusyPath())).toBe(true); // no longer running: the next change settles the record
    expect(everyFile()).not.toContain(A);
  });

  it("refuse a second change while one runs, here and in the sync path, and write no line for it", async () => {
    const hold = holdKeychainAdd();
    const first = setCopilotTokenAsync(A);
    try {
      await hold.started;
      expect(existsSync(copilotBusyPath())).toBe(true);
      expect(() => setCopilotToken(A)).toThrow(CopilotChangeBusy);
      expect(() => clearCopilotToken()).toThrow(CopilotChangeBusy);
      await expect(clearCopilotTokenAsync()).rejects.toBeInstanceOf(CopilotChangeBusy);
      expect(tryResolveCopilotTokenPending()).toEqual({ outcome: "busy" });
      expect(existsSync(copilotTokenPendingPath())).toBe(true);
      expect(auditLines()).toEqual([]);
    } finally {
      hold.open();
    }
    await first;
    expect(auditLines()).toMatchObject([{ action: "copilot-token-set", result: "ok" }]);
    expect(tryResolveCopilotTokenPending()).toEqual({ outcome: "done" });
  });
});

describe("a change in progress", () => {
  const settle = () => resolveCopilotTokenPending();

  it("of another live process refuses a new change at any age, and writes no line", async () => {
    const id = randomUUID();
    plant(id, { pid: process.ppid, time: new Date(Date.now() - 10 * 86_400_000).toISOString() });
    expect(() => setCopilotToken(A)).toThrow(CopilotChangeBusy);
    await expect(setCopilotTokenAsync(A)).rejects.toBeInstanceOf(CopilotChangeBusy);
    await expect(clearCopilotTokenAsync()).rejects.toBeInstanceOf(CopilotChangeBusy);
    expect(settle()).toBe("busy");
    expect(auditLines()).toEqual([]);
    expect(stored()).toBeUndefined();
    expect(existsSync(copilotTokenPendingPath())).toBe(true);
  });

  it("of a dead process is settled as before, and its marker goes", () => {
    const id = randomUUID();
    plant(id, { pid: deadPid() ?? 0 });
    expect(settle()).toBe("written");
    expect(auditLines()).toMatchObject([{ action: "copilot-token-set", result: "failed", detail: `${UNKNOWN_COPILOT_OUTCOME["copilot-token-set"]} ${pendingRef(id)}` }]);
    expect(gone(copilotTokenPendingPath()) && gone(copilotBusyPath())).toBe(true);
  });

  it("of this process that is not running is settled", () => {
    plant(randomUUID(), { pid: process.pid });
    expect(settle()).toBe("written");
    expect(gone(copilotBusyPath())).toBe(true);
  });

  it("is not taken for another change: a marker with another id says nothing", () => {
    plant(randomUUID());
    writeFileSync(copilotBusyPath(), JSON.stringify({ version: 1, id: randomUUID(), pid: process.ppid, time: new Date().toISOString() }));
    expect(settle()).toBe("written");
  });

  it("is kept when the marker cannot be read: no recovery and no competing writer", async () => {
    plant(randomUUID());
    writeFileSync(copilotBusyPath(), "{ not json");
    expect(settle()).toBe("busy");
    expect(() => setCopilotToken(A)).toThrow(CopilotChangeBusy);
    await expect(setCopilotTokenAsync(A)).rejects.toBeInstanceOf(CopilotChangeBusy);
    expect(auditLines()).toEqual([]);
    expect(stored()).toBeUndefined();
    expect(existsSync(copilotTokenPendingPath())).toBe(true);
  });

  it("is refused by an older version, which does not know the marker, and its record stays", async () => {
    // Frozen copy of what version 0.13.1 does first, under the lock, in every change and at every recovery: it reads the
    // record with this schema. An error there stops it before it touches the log, the record or the secret store.
    const OldSchema = z
      .object({
        version: z.literal(1),
        id: z.uuid(),
        action: z.enum(["copilot-token-set", "copilot-token-clear"]),
        by: z.union([z.literal("cli"), z.literal("anonymous"), z.literal("monitor"), z.uuid()]),
        time: z.iso.datetime(),
      })
      .strict();
    const oldRead = () => withAuthLock(() => readJsonFile(copilotTokenPendingPath(), OldSchema.optional(), undefined));

    const id = randomUUID();
    plant(id);
    expect(oldRead()?.id).toBe(id); // the copy does read a record of its own version
    expect(settle()).toBe("written");

    const hold = holdKeychainAdd();
    const change = setCopilotTokenAsync(A);
    try {
      await hold.started;
      expect(oldRead).toThrow(StoreError);
      expect(existsSync(copilotTokenPendingPath())).toBe(true);
    } finally {
      hold.open();
    }
    await change;
    expect(oldRead()).toBeUndefined(); // after the change the older version works again
    expect(stored()).toBe(A);
  });

  it("removes a record only with its own id", () => {
    const id = randomUUID();
    plant(id);
    withAuthLock(() => clearPendingCopilotIfLocked(randomUUID()));
    expect(existsSync(copilotTokenPendingPath())).toBe(true);
    withAuthLock(() => clearPendingCopilotIfLocked(id));
    expect(withAuthLock(() => readPendingCopilotLocked())).toBeUndefined();
  });
});

describe("a killed async Copilot token change", () => {
  const KILL = pathToFileURL(resolve("tests/fixtures/kill-copilot-write.mjs")).href;
  const DRIVER = resolve("tests/fixtures/copilot-async-driver.mjs");
  let keyFile: string;

  it("is not needed to go on: when the last step cannot get the lock, another process can change the token", async () => {
    setCopilotLockWaitForTests(150);
    const hold = holdKeychainAdd();
    const failed = setCopilotTokenAsync(A).catch((e: unknown) => e);
    try {
      await hold.started;
      expect(acquireLock(lockDir())).toBe(true); // someone else holds auth.lock while the change ends
      hold.open();
      expect(String(await failed)).toContain("but the change is not in the audit log");
    } finally {
      hold.open();
      releaseLock(lockDir());
      setCopilotLockWaitForTests(undefined);
    }
    expect(gone(copilotBusyPath())).toBe(true);
    expect(existsSync(copilotTokenPendingPath())).toBe(true);
    // this process is still alive; the other one settles the record and makes its own change
    expect(await killedAt("never")).toBeNull();
    expect(auditLines().map((l) => l.result)).toEqual(["failed", "ok"]);
    expect(gone(copilotTokenPendingPath()) && gone(copilotBusyPath())).toBe(true);
  });

  /** Runs the driver on the encrypted file and kills it at `at` (`never`: it runs to its end). Gives the signal it ended with. */
  const killedAt = (at: "after-busy" | "before-audit" | "before-clear" | "never") =>
    new Promise<NodeJS.Signals | null>((done) => {
      const env: NodeJS.ProcessEnv = { ...process.env, SCF_HOME: home, SCF_TEST_KILL_AT: at, SCF_CREDENTIAL_KEY_FILE: keyFile, SCF_DRIVER_VALUE: A };
      delete env.FACTORY_HOME;
      delete env.SCF_SECURITY_BIN;
      const child = spawn(process.execPath, ["--import", KILL, DRIVER], { env, stdio: "ignore" });
      const timer = setTimeout(() => child.kill("SIGTERM"), 15_000);
      child.on("close", (_code, signal) => {
        clearTimeout(timer);
        done(signal);
      });
    });

  beforeEach(() => {
    keyFile = join(dir, "key");
    writeFileSync(keyFile, randomBytes(32).toString("hex") + "\n", { mode: 0o600 });
  });

  /** One settle gives the outcome, a second adds nothing, and the token is in no file. */
  function settledOnce(): void {
    const ref = pendingRef((JSON.parse(readFileSync(copilotTokenPendingPath(), "utf8")) as { id: string }).id);
    expect(settle().outcome).toBe("written");
    expect(auditLines().filter((l) => l.detail?.endsWith(ref))).toHaveLength(1);
    expect(settle().outcome).toBe("done");
    expect(auditLines()).toHaveLength(1);
    expect(gone(copilotTokenPendingPath()) && gone(copilotBusyPath())).toBe(true);
    expect(everyFile()).not.toContain(A);
  }
  const settle = () => tryResolveCopilotTokenPending();

  it("after the marker is saved, before the store: one failed line, once", async () => {
    expect(await killedAt("after-busy")).toBe("SIGKILL");
    expect(existsSync(copilotBusyPath())).toBe(true);
    expect(auditLines()).toEqual([]);
    settledOnce();
    expect(auditLines()[0]).toMatchObject({ action: "copilot-token-set", result: "failed" });
  });

  it("after the store write, before the line: one failed line, once", async () => {
    expect(await killedAt("before-audit")).toBe("SIGKILL");
    expect(auditLines()).toEqual([]);
    expect(existsSync(join(home, "secrets.json"))).toBe(true);
    settledOnce();
  });

  it("after the line, before the record goes: no line is added", async () => {
    expect(await killedAt("before-clear")).toBe("SIGKILL");
    expect(auditLines()).toMatchObject([{ action: "copilot-token-set", result: "ok" }]);
    const before = auditText();
    expect(settle().outcome).toBe("done");
    expect(auditText()).toBe(before);
    expect(settle().outcome).toBe("done");
    expect(gone(copilotTokenPendingPath()) && gone(copilotBusyPath())).toBe(true);
    expect(everyFile()).not.toContain(A);
  });
});
