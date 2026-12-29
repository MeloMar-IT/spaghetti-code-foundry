import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KEYCHAIN_SERVICE, KeyError, KeyRemoveUnconfirmed, KeyWriteUnconfirmed, addItem, addItemAsync, addKey, deleteItem, deleteItemAsync, deleteKey, findItemAsync, findKey, setKeychainBackendForTests, setKeychainSpawnObserverForTests } from "../src/credentials/keychain.js";
import { addCredential, checkKeychain, readSecret, removeCredential, warmCredentialKey, WARM_KEY_MS, withWarmKeyOnly } from "../src/credentials/store.js";
import { fakeSecurity } from "./fixtures/fake-keychain-core.mjs";
import { useDefaultKeychain } from "./helpers/default-keychain.js";
import { waitUntil } from "./helpers/gate-wait.js";
import { fakeKeychain, fakeKeychainTool,fakeToken, type FakeKeychain } from "./helpers/keychain.js";
import { recordSpawn, takeToolSpawns, unexpectedSpawns } from "./helpers/keychain-spawns.js";

const OWNER = "11111111-1111-4111-8111-111111111111";
const ID = "22222222-2222-4222-8222-222222222222";
const OTHER_ID = "33333333-3333-4333-8333-333333333333";
const KEY = "ab".repeat(32);
const OTHER_KEY = "cd".repeat(32);

let kc: FakeKeychain | undefined;
let home: string;
let oldHome: string | undefined;
const dirs: string[] = [];

beforeEach(() => {
  takeToolSpawns(); // a failed try leaves its records behind; each test asserts only its own, so a retry can pass
  oldHome = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "keychain-backend-"));
  process.env.FACTORY_HOME = home;
});

afterEach(() => {
  kc?.remove();
  kc = undefined;
  process.env.FACTORY_HOME = oldHome;
  for (const d of [home, ...dirs.splice(0)]) rmSync(d, { recursive: true, force: true });
});

const caught = (f: () => unknown): unknown => {
  try {
    f();
  } catch (e) {
    return e;
  }
  return undefined;
};

/** The same calls with fixed ids and keys; one item stays stored. */
function sequence() {
  addKey(OTHER_ID, OTHER_KEY);
  addKey(ID, KEY);
  const found = findKey(ID);
  deleteKey(ID);
  return [found, findKey(ID)];
}

describe("the calls that do not block (#1623)", () => {
  const item = ["example-service", "example-account"] as const;
  const stored = () => kc!.items()["example-service\0example-account"];
  const add = () => addItemAsync(...item, "example-value");
  /** A folder outside the data folder, removed after the test. */
  const scratch = (): string => {
    const d = mkdtempSync(join(tmpdir(), "keychain-record-"));
    dirs.push(d);
    return d;
  };

  it("store, read and remove an item through the tool, with the value on stdin only", async () => {
    kc = fakeKeychainTool();
    await add();
    expect(stored()).toBe("example-value");
    expect(await findItemAsync(...item)).toBe("example-value");
    expect(await deleteItemAsync(...item)).toBe(true);
    expect(await deleteItemAsync(...item)).toBe(false);
    expect(await findItemAsync(...item)).toBeUndefined();
    expect(kc.calls().flat()).not.toContain("example-value");
  });

  it("report a refused write, and one that could not be read back", async () => {
    kc = fakeKeychainTool();
    kc.fail("add");
    const refused = await add().catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(KeyError);
    expect(refused).not.toBeInstanceOf(KeyWriteUnconfirmed);
    kc.fail("find");
    await expect(add()).rejects.toBeInstanceOf(KeyWriteUnconfirmed);
    expect(stored()).toBe("example-value");
  });

  it("report a write without an exit code as unconfirmed", async () => {
    kc = fakeKeychain();
    setKeychainBackendForTests({ bin: process.env.SCF_SECURITY_BIN as string, run: () => ({ status: null, stdout: "" }) });
    await expect(add()).rejects.toBeInstanceOf(KeyWriteUnconfirmed);
  });

  it("report a failed removal", async () => {
    kc = fakeKeychainTool();
    await add();
    kc.fail("delete");
    await expect(deleteItemAsync(...item)).rejects.toBeInstanceOf(KeyError);
    expect(stored()).toBe("example-value");
  });

  it("record the tool before it runs (#2039): its pid is on disk while it holds, and nothing is stored yet", async () => {
    kc = fakeKeychainTool();
    const rec = join(scratch(), "tool.json");
    const gate = join(scratch(), "gate");
    process.env.FAKE_KEYCHAIN_HOLD_ADD = gate;
    const change = addItemAsync(...item, "example-value", { record: { path: rec, id: ID } }).catch((e: unknown) => e);
    try {
      await waitUntil(() => existsSync(`${gate}.started`), "the held tool");
      expect(JSON.parse(readFileSync(rec, "utf8"))).toEqual({ version: 1, id: ID, pid: Number.parseInt(readFileSync(`${gate}.started`, "utf8"), 10), time: expect.any(String) });
      expect(statSync(rec).mode & 0o777).toBe(0o600);
      expect(stored()).toBeUndefined();
      expect(readFileSync(rec, "utf8")).not.toContain("example-value");
    } finally {
      writeFileSync(gate, "");
      delete process.env.FAKE_KEYCHAIN_HOLD_ADD;
      await change; // the tool and the read-back have ended before the folders are removed
    }
    expect(await change).toBeUndefined();
    expect(stored()).toBe("example-value");
    expect(JSON.parse(readFileSync(rec, "utf8")).id).toBe(ID);
    expect(existsSync(`${rec}.tmp`)).toBe(false);
    expect(kc.calls().flat()).not.toContain("example-value");
  });

  it("do not run the tool when its record cannot be written, for an add and for a delete (#2039)", async () => {
    kc = fakeKeychainTool();
    const record = { path: join(scratch(), "missing", "tool.json"), id: ID };
    const added = await addItemAsync(...item, "example-value", { record }).catch((e: unknown) => e);
    expect(added).toBeInstanceOf(KeyError);
    expect(added).not.toBeInstanceOf(KeyWriteUnconfirmed);
    expect(stored()).toBeUndefined();
    expect(kc.calls()).toEqual([]);
    expect(kc.toolRuns()).toEqual({ self: 0, children: 0 });
    await addItemAsync(...item, "example-value");
    kc.clearLog();
    const runs = kc.toolRuns().self;
    const removed = await deleteItemAsync(...item, { record }).catch((e: unknown) => e);
    expect(removed).toBeInstanceOf(KeyError);
    expect(removed).not.toBeInstanceOf(KeyRemoveUnconfirmed);
    expect(stored()).toBe("example-value");
    expect(kc.calls()).toEqual([]);
    expect(kc.toolRuns().self).toBe(runs);
  });

  it("refuse a record with a relative path or an id that is no uuid, before any tool starts (#2039)", async () => {
    kc = fakeKeychainTool();
    await expect(addItemAsync(...item, "example-value", { record: { path: "tool.json", id: ID } })).rejects.toThrow("absolute path and a uuid");
    const rec = join(scratch(), "tool.json");
    await expect(addItemAsync(...item, "example-value", { record: { path: rec, id: "x" } })).rejects.toThrow("absolute path and a uuid");
    expect(kc.calls()).toEqual([]);
    expect(existsSync(rec)).toBe(false);
  });

  it("ignore the record in the in-process backend (#2039)", async () => {
    kc = fakeKeychain();
    const rec = join(scratch(), "tool.json");
    await addItemAsync(...item, "example-value", { record: { path: rec, id: ID } });
    expect(stored()).toBe("example-value");
    expect(existsSync(rec)).toBe(false);
  });

  it("warm the credential key, so the read that follows makes no blocking call (#1711)", async () => {
    kc = fakeKeychainTool();
    const c = addCredential({ userId: OWNER, type: "token", name: "t", secret: fakeToken() }, { ownerOk: () => true });
    takeToolSpawns(); // the blocking calls of the add are over
    const before = kc.calls().length;
    await warmCredentialKey(5_000);
    expect(kc.calls().length).toBe(before + 1); // one read of the key through the tool ...
    expect(takeToolSpawns()).toHaveLength(1);
    expect(readSecret(OWNER, c.id)).toBe(fakeToken());
    expect(kc.calls().length).toBe(before + 1); // the key was in memory: no further tool run
    expect(takeToolSpawns()).toEqual([]);
  });

  it("fail the warm-up of a Keychain that cannot be read, and keep no key", async () => {
    kc = fakeKeychainTool();
    addCredential({ userId: OWNER, type: "token", name: "t", secret: fakeToken() }, { ownerOk: () => true });
    kc.fail("find");
    await expect(warmCredentialKey(5_000)).rejects.toBeInstanceOf(KeyError);
  });

  it("fail a read that needs a key which is no longer warm, with no blocking call (#1711)", async () => {
    kc = fakeKeychainTool();
    const c = addCredential({ userId: OWNER, type: "token", name: "t", secret: fakeToken() }, { ownerOk: () => true });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await warmCredentialKey(5_000);
      expect(await withWarmKeyOnly(async () => readSecret(OWNER, c.id))).toBe(fakeToken());
      vi.setSystemTime(Date.now() + WARM_KEY_MS + 1); // the warmed key ran out (or the key changed)
      takeToolSpawns();
      const calls = kc.calls().length;
      await expect(withWarmKeyOnly(async () => readSecret(OWNER, c.id))).rejects.toBeInstanceOf(KeyError);
      expect(kc.calls().length).toBe(calls);
      expect(takeToolSpawns()).toEqual([]);
      expect(readSecret(OWNER, c.id)).toBe(fakeToken()); // outside the guard the normal read still works
    } finally {
      vi.useRealTimers();
    }
  });

  it("fail the warm-up when the Keychain has no key, with no blocking call after it", async () => {
    kc = fakeKeychainTool();
    addCredential({ userId: OWNER, type: "token", name: "t", secret: fakeToken() }, { ownerOk: () => true });
    writeFileSync(kc.file, "{}"); // the key is gone from the Keychain
    takeToolSpawns();
    await expect(warmCredentialKey(5_000)).rejects.toMatchObject({ code: "missing" });
    expect(takeToolSpawns()).toHaveLength(1); // the one asynchronous read; nothing blocking
  });
});

describe("a store that is not confirmed", () => {
  const add = () => addItem("example-service", "example-account", "example-value");

  it("is told apart when the read-back fails", () => {
    kc = fakeKeychain();
    kc.fail("find");
    const error = caught(add);
    kc.fail();
    expect(error).toBeInstanceOf(KeyWriteUnconfirmed);
    expect(error).toMatchObject({ code: "failed", message: "the Keychain could not be read (is the login keychain locked?)" });
    expect(kc.items()["example-service\0example-account"]).toBe("example-value");
  });

  it("is told apart when the tool does not finish the write", () => {
    kc = fakeKeychain();
    setKeychainBackendForTests({
      bin: process.env.SCF_SECURITY_BIN as string,
      run: () => {
        throw new KeyError("failed", "the Keychain tool could not run (ETIMEDOUT)");
      },
    });
    expect(caught(add)).toBeInstanceOf(KeyWriteUnconfirmed);
  });

  it("is told apart when the tool ends without an exit code after storing", () => {
    kc = fakeKeychain();
    setKeychainBackendForTests({
      bin: process.env.SCF_SECURITY_BIN as string,
      run: (args, input) => {
        fakeSecurity(args, input ?? "");
        return { status: null, stdout: "" };
      },
    });
    const error = caught(add);
    expect(error).toBeInstanceOf(KeyWriteUnconfirmed);
    expect(error).toMatchObject({ code: "failed", message: "the Keychain did not accept the value" });
    expect(kc.items()["example-service\0example-account"]).toBe("example-value");
  });

  it("is told apart, without the error text, when the read-back throws another error", () => {
    kc = fakeKeychain();
    setKeychainBackendForTests({
      bin: process.env.SCF_SECURITY_BIN as string,
      run: (args, input) => {
        if (args[0] === "find-generic-password") throw new Error("boom-detail");
        return fakeSecurity(args, input ?? "");
      },
    });
    const error = caught(add);
    expect(error).toBeInstanceOf(KeyWriteUnconfirmed);
    expect(error).toMatchObject({ code: "failed", message: "the stored value could not be read back" });
    expect((error as Error).message).not.toContain("boom-detail");
    expect(kc.items()["example-service\0example-account"]).toBe("example-value");
  });

  it("is not claimed when the Keychain refuses the write", () => {
    kc = fakeKeychain();
    kc.fail("add");
    const error = caught(add);
    expect(error).toBeInstanceOf(KeyError);
    expect(error).not.toBeInstanceOf(KeyWriteUnconfirmed);
  });
});

describe("a removal that is not confirmed", () => {
  const remove = () => deleteItem("example-service", "example-account");
  /** Stores an item, then answers the delete with `lost` after it has happened. */
  const losing = (lost: () => { status: null; stdout: string }) => {
    kc = fakeKeychain();
    addItem("example-service", "example-account", "example-value");
    setKeychainBackendForTests({
      bin: process.env.SCF_SECURITY_BIN as string,
      run: (args, input) => {
        fakeSecurity(args, input ?? "");
        return lost();
      },
    });
  };

  it("is told apart when the tool does not finish", () => {
    losing(() => {
      throw new KeyError("failed", "the Keychain tool could not run (ETIMEDOUT)");
    });
    const error = caught(remove);
    expect(error).toBeInstanceOf(KeyRemoveUnconfirmed);
    expect(error).toBeInstanceOf(KeyError);
    expect(error).toMatchObject({ code: "failed" });
    expect(kc!.items()).toEqual({});
  });

  it("is told apart when the tool ends without an exit code", () => {
    losing(() => ({ status: null, stdout: "" }));
    const error = caught(remove);
    expect(error).toBeInstanceOf(KeyRemoveUnconfirmed);
    expect(error).toMatchObject({ code: "failed", message: "the Keychain did not remove the item" });
    expect(kc!.items()).toEqual({});
  });

  it("is not claimed when the Keychain refuses, or when there is no item", () => {
    kc = fakeKeychain();
    expect(remove()).toBe(false);
    addItem("example-service", "example-account", "example-value");
    kc.fail("delete");
    const error = caught(remove);
    expect(error).toBeInstanceOf(KeyError);
    expect(error).not.toBeInstanceOf(KeyRemoveUnconfirmed);
  });
});

describe("the in-process fake Keychain", () => {
  it("starts no tool for any Keychain call", () => {
    kc = fakeKeychain();
    sequence();
    checkKeychain();
    const c = addCredential({ userId: OWNER, type: "token", name: "t", secret: fakeToken() }, { ownerOk: () => true });
    expect(readSecret(OWNER, c.id)).toBe(fakeToken());
    removeCredential(OWNER, c.id);
    expect(kc.calls().length).toBeGreaterThan(0);
    expect(takeToolSpawns()).toEqual([]);
    expect(kc.toolRuns()).toEqual({ self: 0, children: 0 });
  });

  it("answers for the stand-in of tests/setup.ts too, also after a fake is removed", () => {
    const standIn = process.env.SCF_SECURITY_BIN;
    fakeKeychain().remove();
    expect(process.env.SCF_SECURITY_BIN).toBe(standIn);
    expect(sequence()).toEqual([KEY, undefined]);
    deleteKey(OTHER_ID); // the stand-in is shared by this file: leave it empty
    expect(takeToolSpawns()).toEqual([]);
  });

  it("has the same call log and items as the tool", () => {
    kc = fakeKeychain();
    expect(sequence()).toEqual([KEY, undefined]);
    const inProcess = { calls: kc.calls(), items: kc.items() };
    expect(takeToolSpawns()).toEqual([]);
    kc.remove();

    kc = fakeKeychainTool();
    expect(sequence()).toEqual([KEY, undefined]);
    expect({ calls: kc.calls(), items: kc.items() }).toEqual(inProcess);
    expect(Object.values(inProcess.items)).toEqual([OTHER_KEY]);
    expect(kc.toolRuns()).toEqual({ self: kc.calls().length, children: 0 });
    expect(takeToolSpawns()).toEqual(Array(kc.calls().length).fill(join(kc.dir, "security")));
  });

  it("follows the fail switches and the items file", () => {
    kc = fakeKeychain();
    addKey(ID, KEY);
    kc.fail("find");
    const e = caught(() => findKey(ID));
    expect(e).toBeInstanceOf(KeyError);
    expect((e as KeyError).code).toBe("failed");
    kc.fail("add");
    expect(() => addKey(OTHER_ID, OTHER_KEY)).toThrow(KeyError);
    kc.fail();
    process.env.FAKE_KEYCHAIN_FAIL_ONCE = "delete";
    try {
      expect(() => deleteKey(ID)).toThrow(KeyError);
      deleteKey(ID);
    } finally {
      delete process.env.FAKE_KEYCHAIN_FAIL_ONCE;
    }
    addKey(ID, KEY);
    writeFileSync(kc.file, "{}");
    expect(findKey(ID)).toBeUndefined();
    writeFileSync(kc.file, "not json");
    expect(() => findKey(ID)).toThrow(KeyError);
    expect(takeToolSpawns()).toEqual([]);
    expect(kc.toolRuns()).toEqual({ self: 0, children: 0 });
  });

  it("shares its items with the script a child process runs", () => {
    kc = fakeKeychain();
    addKey(ID, KEY);
    const r = spawnSync(join(kc.dir, "security"), ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", ID, "-w"], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(KEY);
    expect(kc.toolRuns()).toEqual({ self: 1, children: 0 }); // this test started the script itself, past the seam
    expect(takeToolSpawns()).toEqual([]);
  });

  it("does not answer for another tool path", () => {
    kc = fakeKeychain();
    const missing = join(kc.dir, "missing");
    process.env.SCF_SECURITY_BIN = missing;
    expect(() => findKey(ID)).toThrow("could not run (ENOENT)");
    expect(takeToolSpawns()).toEqual([missing]);
  });

  it("is cleared by remove(), and the observer stays", () => {
    kc = fakeKeychain();
    const bin = join(kc.dir, "security");
    kc.remove();
    // the same path as the removed fake: a backend that was left behind would answer for it
    mkdirSync(kc.dir);
    dirs.push(kc.dir);
    const marker = join(kc.dir, "ran");
    writeFileSync(bin, `#!/bin/sh\n: > "${marker}"\nexit 44\n`, { mode: 0o755 });
    process.env.SCF_SECURITY_BIN = bin;
    try {
      expect(findKey(ID)).toBeUndefined();
    } finally {
      useDefaultKeychain();
    }
    expect(existsSync(marker)).toBe(true);
    expect(takeToolSpawns()).toEqual([bin]);
  });
});

describe("the spawn guard", () => {
  afterEach(() => void takeToolSpawns());

  it("reports a fake used in-process and any other path", () => {
    kc = fakeKeychain();
    const bins = [join(kc.dir, "security"), "/somewhere/security"];
    bins.forEach(recordSpawn);
    expect(unexpectedSpawns("/repo/tests/x.test.ts")).toEqual(bins);
  });

  it("allows the path of fakeKeychainTool()", () => {
    kc = fakeKeychainTool();
    recordSpawn(join(kc.dir, "security"));
    expect(unexpectedSpawns("/repo/tests/x.test.ts")).toEqual([]);
  });

  it("allows the bad-security script only in tests/repos.test.ts", () => {
    const bin = "/tmp/bad-security-abc/security";
    recordSpawn(bin);
    expect(unexpectedSpawns("/repo/tests/repos.test.ts")).toEqual([]);
    expect(unexpectedSpawns("/repo/tests/x.test.ts")).toEqual([bin]);
  });
});

describe("outside a test run", () => {
  it("refuses the test hooks, and Keychain calls go to the tool", () => {
    kc = fakeKeychainTool();
    const saved = { VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV };
    delete process.env.VITEST;
    delete process.env.NODE_ENV;
    try {
      const refused = "the Keychain test hooks are for tests only";
      expect(() => setKeychainBackendForTests({ bin: join(kc!.dir, "security"), run: () => ({ status: 0, stdout: KEY }) })).toThrow(refused);
      expect(() => setKeychainSpawnObserverForTests(() => {})).toThrow(refused);
      expect(() => setKeychainBackendForTests(undefined)).not.toThrow();
      expect(() => setKeychainSpawnObserverForTests(undefined)).not.toThrow();
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
      setKeychainSpawnObserverForTests(recordSpawn);
    }
    expect(findKey(ID)).toBeUndefined();
    expect(kc.toolRuns().self).toBe(1);
    expect(takeToolSpawns()).toEqual([join(kc.dir, "security")]);
  });

  it("accepts the hooks with only NODE_ENV=test", () => {
    const saved = { VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV };
    delete process.env.VITEST;
    process.env.NODE_ENV = "test";
    try {
      expect(() => setKeychainBackendForTests({ bin: "/nowhere", run: () => ({ status: 44, stdout: "" }) })).not.toThrow();
    } finally {
      setKeychainBackendForTests(undefined);
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
