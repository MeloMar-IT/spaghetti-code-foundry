// The guard that keeps a test run away from the real Keychain. No case starts the real tool.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KeyError, addItem, addKey, deleteKey, findKey, realKeychainRefusal, secretBackend, security, securityAsync } from "../src/credentials/keychain.js";
import "../src/credentials/secret-file.js"; // the encrypted file backend of keychain.ts registers itself here
import { refusalReport, useDefaultKeychain } from "./helpers/default-keychain.js";
import { allowToolBin, takeToolSpawns } from "./helpers/keychain-spawns.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

const REAL = "/usr/bin/security";
const ID = "44444444-4444-4444-8444-444444444444";
const KEY = "ef".repeat(32);
const ENV = /^(SCF_|FAKE_|VITEST$|NODE_ENV$)/;
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;

let saved: [string, string][];
let dir: string;
let refusals: string;
let kc: FakeKeychain | undefined;

beforeEach(() => {
  saved = Object.entries(process.env).filter((e): e is [string, string] => ENV.test(e[0]));
  dir = mkdtempSync(join(tmpdir(), "keychain-guard-"));
  refusals = join(dir, "refusals.jsonl");
  process.env.SCF_TEST_KEYCHAIN_REFUSALS = refusals; // its own file: these refusals must not fail the suite
  delete process.env.SCF_KEYCHAIN;
  delete process.env.SCF_TEST_REAL_KEYCHAIN;
  takeToolSpawns();
});

afterEach(() => {
  // the environment first: remove() needs a test run to put the stand-in back
  for (const k of Object.keys(process.env)) if (ENV.test(k)) delete process.env[k];
  for (const [k, v] of saved) process.env[k] = v;
  kc?.remove();
  kc = undefined;
  Object.defineProperty(process, "platform", platform);
  rmSync(dir, { recursive: true, force: true });
  takeToolSpawns();
});

const setPlatform = (value: string) => Object.defineProperty(process, "platform", { ...platform, value });
const recorded = () => (existsSync(refusals) ? readFileSync(refusals, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const line = (op: string) => ({ pid: process.pid, op });

function caught(f: () => unknown): KeyError {
  try {
    f();
  } catch (e) {
    expect(e).toBeInstanceOf(KeyError);
    return e as KeyError;
  }
  throw new Error("expected a KeyError");
}

function expectRefused(f: () => unknown): void {
  const e = caught(f);
  expect(e.code).toBe("unsupported");
  expect(e.message).toContain("SCF_TEST_REAL_KEYCHAIN");
  expect(e.message).not.toContain(KEY);
}

describe("the real Keychain tool in a test run", () => {
  it("is refused when SCF_SECURITY_BIN is unset on macOS", () => {
    delete process.env.SCF_SECURITY_BIN;
    setPlatform("darwin");
    expectRefused(() => findKey(ID));
    expectRefused(() => addKey(ID, KEY));
    expectRefused(() => deleteKey(ID));
    expect(takeToolSpawns()).toEqual([]);
    expect(recorded()).toEqual(["find", "add", "delete"].map((op) => line(`${op}-generic-password`)));
  });

  it("is refused when SCF_SECURITY_BIN names it, with one line per call and no key", () => {
    process.env.SCF_SECURITY_BIN = REAL;
    expectRefused(() => findKey(ID));
    expectRefused(() => addKey(ID, KEY));
    expectRefused(() => deleteKey(ID));
    expect(takeToolSpawns()).toEqual([]);
    expect(recorded()).toEqual(["find", "add", "delete"].map((op) => line(`${op}-generic-password`)));
    expect(readFileSync(refusals, "utf8")).not.toContain(KEY);
  });

  it("is refused with only NODE_ENV=test", () => {
    delete process.env.VITEST;
    process.env.NODE_ENV = "test";
    process.env.SCF_SECURITY_BIN = REAL;
    expectRefused(() => findKey(ID));
    expect(takeToolSpawns()).toEqual([]);
    expect(recorded()).toEqual([line("find-generic-password")]);
  });

  it("is refused under a name that is looked up on PATH", () => {
    process.env.SCF_SECURITY_BIN = "security";
    expectRefused(() => findKey(ID));
    expect(takeToolSpawns()).toEqual([]);
  });

  it.skipIf(!existsSync(REAL))("is refused through a link to it", () => {
    const link = join(dir, "security");
    symlinkSync(REAL, link);
    process.env.SCF_SECURITY_BIN = link;
    expectRefused(() => findKey(ID));
    expect(takeToolSpawns()).toEqual([]);
  });

  it("leaves the message for a direct call of the tool on other systems as it was, with no line", () => {
    delete process.env.SCF_SECURITY_BIN;
    setPlatform("linux");
    expect(caught(() => security(["find-generic-password"])).message).toContain("need the macOS Keychain");
    expect(recorded()).toEqual([]);
  });

  it("chooses the encrypted file off macOS, unless a replacement tool is named", () => {
    expect(secretBackend("linux", {})).toBe("file");
    expect(secretBackend("win32", {})).toBe("file");
    expect(secretBackend("linux", { SCF_SECURITY_BIN: "/tmp/fake" })).toBe("keychain");
    expect(secretBackend("darwin", {})).toBe("keychain");
  });

  it("never starts the tool for a key lookup off macOS", () => {
    delete process.env.SCF_SECURITY_BIN;
    setPlatform("linux");
    expect(findKey(ID)).toBeUndefined();
    expect(recorded()).toEqual([]);
    expect(takeToolSpawns()).toEqual([]);
  });
});

describe("the opt-in for the real tool", () => {
  const file = () => {
    const path = join(dir, "x.keychain-db");
    writeFileSync(path, "");
    return path;
  };
  const optIn = (keychain: string) => ({ VITEST: "true", SCF_TEST_REAL_KEYCHAIN: "1", SCF_KEYCHAIN: keychain });

  it("allows a keychain file in the temp folder, a run that is no test, and another tool", () => {
    expect(realKeychainRefusal(REAL, optIn(file()))).toBeUndefined();
    expect(realKeychainRefusal(REAL, {})).toBeUndefined();
    expect(realKeychainRefusal(join(dir, "security"), { VITEST: "true" })).toBeUndefined();
  });

  it("needs both variables", () => {
    const keychain = file();
    for (const env of [{ SCF_TEST_REAL_KEYCHAIN: "1" }, { SCF_KEYCHAIN: keychain }, { SCF_TEST_REAL_KEYCHAIN: "true", SCF_KEYCHAIN: keychain }]) {
      expect(realKeychainRefusal(REAL, { VITEST: "true", ...env })).toContain("SCF_TEST_REAL_KEYCHAIN");
    }
  });

  it("refuses a path that is no file in the temp folder", () => {
    mkdirSync(join(dir, "folder"));
    const outside = process.execPath;
    const throughDots = `${tmpdir()}/${relative(tmpdir(), outside)}`;
    const paths = [relative(process.cwd(), file()), join(dir, "missing"), tmpdir(), join(dir, "folder"), outside, throughDots];
    for (const p of paths) expect(realKeychainRefusal(REAL, optIn(p)), p).toBeDefined();
  });

  it.skipIf(process.platform === "win32")("follows every link before it looks where the file is", () => {
    file();
    symlinkSync(process.execPath, join(dir, "t.keychain-db"));
    symlinkSync(dirname(process.execPath), join(dir, "dir"));
    symlinkSync(join(dir, "gone"), join(dir, "dangling"));
    // the last one: a `..` after a folder link goes up from the link's target, not from the link
    const paths = [join(dir, "t.keychain-db"), join(dir, "dir", basename(process.execPath)), join(dir, "dangling"), `${dir}/dir/../x.keychain-db`];
    for (const p of paths) expect(realKeychainRefusal(REAL, optIn(p)), p).toBeDefined();
  });
});

describe("SCF_KEYCHAIN", () => {
  it("is the last argument of find, delete and dump calls", () => {
    kc = fakeKeychain();
    const path = join(dir, "x.keychain-db");
    process.env.SCF_KEYCHAIN = path;
    findKey(ID);
    deleteKey(ID);
    security(["dump-keychain"]);
    expect(kc.calls().map((c) => [c[0], c.at(-1)])).toEqual(["find-generic-password", "delete-generic-password", "dump-keychain"].map((op) => [op, path]));
    expect(recorded()).toEqual([]);
  });

  it("refuses to store an item, before any call", () => {
    kc = fakeKeychain();
    process.env.SCF_KEYCHAIN = join(dir, "x.keychain-db");
    expect(caught(() => addKey(ID, KEY)).code).toBe("unsupported");
    expect(kc.calls()).toEqual([]);
    expect(recorded()).toEqual([line("add-generic-password")]);
    expect(readFileSync(refusals, "utf8")).not.toContain(KEY);
    expect(caught(() => addItem("service", "account", "value")).code).toBe("unsupported");
    expect(kc.calls()).toEqual([]);
    expect(recorded()).toHaveLength(2);
  });

  it("refuses to store outside a test run too, and records nothing there", () => {
    kc = fakeKeychain();
    process.env.SCF_KEYCHAIN = join(dir, "x.keychain-db");
    delete process.env.VITEST;
    delete process.env.NODE_ENV;
    expect(caught(() => addKey(ID, KEY)).code).toBe("unsupported");
    expect(kc.calls()).toEqual([]);
    expect(recorded()).toEqual([]);
  });
});

describe("the default fake", () => {
  it("holds what a test stores without fakeKeychain()", () => {
    const { bin, items } = useDefaultKeychain();
    const stored = () => Object.values(JSON.parse(readFileSync(items, "utf8")));
    expect(process.env.SCF_SECURITY_BIN).toBe(bin);
    addKey(ID, KEY);
    try {
      expect(stored()).toContain(KEY);
    } finally {
      deleteKey(ID);
    }
    expect(stored()).not.toContain(KEY);
    expect(takeToolSpawns()).toEqual([]);
  });

  it("is back after remove(), also when the variable was unset before", () => {
    delete process.env.SCF_SECURITY_BIN;
    fakeKeychain().remove();
    expect(process.env.SCF_SECURITY_BIN).toBe(useDefaultKeychain().bin);
  });
});

describe("security()", () => {
  it.skipIf(process.platform === "win32")("takes its own time limit", () => {
    const bin = join(dir, "security");
    writeFileSync(bin, "#!/bin/sh\nexec sleep 5\n", { mode: 0o755 });
    allowToolBin(bin);
    process.env.SCF_SECURITY_BIN = bin;
    expect(caught(() => security(["dump-keychain"], undefined, { timeoutMs: 100 })).message).toContain("ETIMEDOUT");
  });

  it.skipIf(process.platform === "win32")("kills a tool that ignores SIGTERM", () => {
    const bin = join(dir, "security");
    const pidFile = join(dir, "pid");
    writeFileSync(bin, `#!/bin/sh\ntrap '' TERM\necho $$ > "${pidFile}"\nexec sleep 30\n`, { mode: 0o755 });
    allowToolBin(bin);
    process.env.SCF_SECURITY_BIN = bin;
    let pid = 0;
    try {
      const start = Date.now();
      // long enough for the shell to set its trap on a busy machine, and far below the sleep
      expect(caught(() => security(["fake-hang"], undefined, { timeoutMs: 2000 })).message).toContain("ETIMEDOUT");
      expect(Date.now() - start).toBeLessThan(15_000);
      pid = Number.parseInt(readFileSync(pidFile, "utf8"), 10);
      expect(() => process.kill(pid, 0)).toThrow("ESRCH");
    } finally {
      if (pid > 0) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
  });
});

describe("securityAsync()", () => {
  it.skipIf(process.platform === "win32")("kills a tool that does not answer, and leaves the event loop free", async () => {
    const bin = join(dir, "security");
    const pidFile = join(dir, "pid");
    writeFileSync(bin, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 5\n`, { mode: 0o755 });
    allowToolBin(bin);
    process.env.SCF_SECURITY_BIN = bin;
    let ticked = false;
    setTimeout(() => (ticked = true), 10);
    let pid = 0;
    try {
      await expect(securityAsync(["find-generic-password"], { timeoutMs: 500 })).rejects.toThrow("ETIMEDOUT");
      expect(ticked).toBe(true);
      pid = Number.parseInt(readFileSync(pidFile, "utf8"), 10);
      expect(() => process.kill(pid, 0)).toThrow("ESRCH");
    } finally {
      // the child is ended even when an assertion above failed
      if (pid > 0) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
  });
});

describe("the report of refused calls", () => {
  it("is empty without lines", () => {
    expect(refusalReport(refusals)).toBeUndefined();
    writeFileSync(refusals, "");
    expect(refusalReport(refusals)).toBeUndefined();
  });

  it("counts and lists the calls, at most 20 of them", () => {
    const calls = (n: number) => Array.from({ length: n }, (_, i) => `{"pid":${i + 1},"op":"find-generic-password"}\n`).join("");
    writeFileSync(refusals, calls(2));
    expect(refusalReport(refusals)).toMatch(/^2 Keychain call\(s\) were refused[^\n]*\n {2}pid 1: find-generic-password\n {2}pid 2: find-generic-password$/);
    writeFileSync(refusals, calls(25));
    const lines = refusalReport(refusals)!.split("\n");
    expect(lines).toHaveLength(22);
    expect(lines.at(-1)).toBe("  … and 5 more");
    writeFileSync(refusals, "half a li\n");
    expect(refusalReport(refusals)).toMatch(/^1 Keychain call/);
  });
});
