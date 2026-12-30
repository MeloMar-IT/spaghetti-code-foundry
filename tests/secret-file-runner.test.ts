// The main-thread side of the secret-file worker (#2040): the wire codec, the operation check, the mode and the lock
// release. Unit cases only; the worker itself runs in tests/secret-file-worker.test.ts (dist/).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StoreError } from "../src/auth/store.js";
import { KeyError } from "../src/credentials/key-error.js";
import {
  decodeError,
  encodeError,
  parseFileOp,
  secretFileWorkerMode,
  secretFileWorkerStartsForTests,
  setSecretFileWorkerLimitForTests,
} from "../src/credentials/secret-file-runner.js";
import { releaseLockIfOurs } from "../src/home-migrate.js";

describe("secret file worker: mode", () => {
  it("is in-process when only src/ is loaded", () => {
    expect(secretFileWorkerMode()).toBe("in-process");
  });

  it("test hooks work in a test run and throw outside one", () => {
    const saved = { v: process.env.VITEST, n: process.env.NODE_ENV };
    try {
      expect(secretFileWorkerStartsForTests()).toBe(0);
      delete process.env.VITEST;
      delete process.env.NODE_ENV;
      expect(() => setSecretFileWorkerLimitForTests(5)).toThrow(/tests only/);
      expect(() => secretFileWorkerStartsForTests()).toThrow(/tests only/);
      expect(() => setSecretFileWorkerLimitForTests(undefined)).not.toThrow();
    } finally {
      if (saved.v === undefined) delete process.env.VITEST;
      else process.env.VITEST = saved.v;
      if (saved.n === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = saved.n;
    }
  });
});

describe("secret file worker: errors on the wire", () => {
  it("brings a KeyError back with its code and text", () => {
    const e = decodeError(encodeError(new KeyError("wrong-key", "fixed text")));
    expect(e).toBeInstanceOf(KeyError);
    expect((e as KeyError).code).toBe("wrong-key");
    expect(e.message).toBe("fixed text");
  });

  it("brings a StoreError back with its kind, file and text", () => {
    const before = new StoreError("not-json", "/x/secrets.json", "is not valid JSON");
    const e = decodeError(encodeError(before));
    expect(e).toBeInstanceOf(StoreError);
    expect((e as StoreError).kind).toBe("not-json");
    expect((e as StoreError).file).toBe("/x/secrets.json");
    expect(e.message).toBe(before.message);
  });

  it("replaces any other error by a fixed text without its message", () => {
    const placeholder = "placeholder-value-for-the-test";
    const e = decodeError(encodeError(new Error(`failed with ${placeholder}`)));
    expect(e).toBeInstanceOf(KeyError);
    expect((e as KeyError).code).toBe("failed");
    expect(e.message).not.toContain(placeholder);
  });

  it("turns an unknown code or kind, a non-object and a long text into KeyError failed", () => {
    const bad = [
      { type: "key", code: "other", message: "m" },
      { type: "store", kind: "other", file: "f", detail: "d" },
      "text",
      null,
      { type: "key", code: "failed", message: "x".repeat(2001) },
    ];
    for (const w of bad) {
      const e = decodeError(w);
      expect(e).toBeInstanceOf(KeyError);
      expect((e as KeyError).code).toBe("failed");
    }
  });
});

describe("secret file worker: parseFileOp", () => {
  it("accepts the four operations", () => {
    expect(parseFileOp({ op: "has", service: "s", account: "a" })).toEqual({ op: "has", service: "s", account: "a" });
    expect(parseFileOp({ op: "find", service: "s", account: "a" })).toEqual({ op: "find", service: "s", account: "a" });
    expect(parseFileOp({ op: "remove", service: "s", account: "a" })).toEqual({ op: "remove", service: "s", account: "a" });
    expect(parseFileOp({ op: "add", service: "s", account: "a", value: "v" })).toEqual({ op: "add", service: "s", account: "a", value: "v" });
  });

  it("refuses anything else", () => {
    expect(parseFileOp({ op: "drop", service: "s", account: "a" })).toBeUndefined();
    expect(parseFileOp({ op: "has", account: "a" })).toBeUndefined();
    expect(parseFileOp({ op: "has", service: "s", account: 1 })).toBeUndefined();
    expect(parseFileOp({ op: "has", service: "s", account: "a", value: "v" })).toBeUndefined();
    expect(parseFileOp({ op: "add", service: "s", account: "a" })).toBeUndefined();
    expect(parseFileOp(null)).toBeUndefined();
    expect(parseFileOp("has")).toBeUndefined();
  });
});

describe("releaseLockIfOurs", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lock-ours-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const lockWith = (pid: string | undefined): string => {
    const lock = join(dir, "auth.lock");
    mkdirSync(lock);
    if (pid !== undefined) writeFileSync(join(lock, "pid"), pid);
    return lock;
  };

  it("removes a lock whose pid is this process", () => {
    const lock = lockWith(String(process.pid));
    expect(releaseLockIfOurs(lock)).toBe(true);
    expect(existsSync(lock)).toBe(false);
  });

  it("keeps a lock of another live process", () => {
    const lock = lockWith(String(process.ppid));
    expect(releaseLockIfOurs(lock)).toBe(false);
    expect(existsSync(lock)).toBe(true);
  });

  it("keeps a lock with no pid file", () => {
    const lock = lockWith(undefined);
    expect(releaseLockIfOurs(lock)).toBe(false);
    expect(existsSync(lock)).toBe(true);
  });

  it("does nothing when there is no lock", () => {
    expect(releaseLockIfOurs(join(dir, "missing.lock"))).toBe(false);
  });
});
