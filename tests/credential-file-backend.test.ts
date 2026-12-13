// The credential store on the encrypted file (#1234): the real chain, with the key given as a file in a temp folder.
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withAuthLock } from "../src/auth/store.js";
import { clearAiToken, readAiToken, setAiToken } from "../src/auth/ai-token.js";
import { addItem, findItem, KeyWriteUnconfirmed, registerFileBackend, secretBackend } from "../src/credentials/keychain.js";
import { credentialCommand } from "../src/credentials/cli.js";
import { KeyError } from "../src/credentials/key-source.js";
import { fileAccounts, fileAdd, fileFind, fileHas, fileRemove, secretFilePath } from "../src/credentials/secret-file.js";
import { addCredential, credentialsPath, readSecret, removeCredential, rotateKey } from "../src/credentials/store.js";
import { snapshotData } from "../src/data/backup-snapshot.js";
import { DEFAULT_SELECTION } from "../src/data/selection.js";
import { otherPlatform } from "../src/platform/index.js";
import { hasSonarToken, setSonarToken, SonarTokenUnconfirmed, sonarTokenSetAt } from "../src/sonar.js";
import { fakeKeychain, fakeToken, type FakeKeychain } from "./helpers/keychain.js";

let dir: string;
let kc: FakeKeychain;
const saved: Record<string, string | undefined> = {};
const VARS = ["FACTORY_HOME", "SCF_SECURITY_BIN", "SCF_CREDENTIAL_KEY_FILE", "SCF_CREDENTIAL_OLD_KEY_FILE"];
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const A = randomUUID();
const ok = () => true;

beforeEach(() => {
  for (const k of VARS) saved[k] = process.env[k];
  dir = mkdtempSync(join(tmpdir(), "file-backend-"));
  process.env.FACTORY_HOME = join(dir, "data");
  mkdirSync(process.env.FACTORY_HOME);
  kc = fakeKeychain();
  delete process.env.SCF_SECURITY_BIN;
  delete process.env.SCF_CREDENTIAL_KEY_FILE;
  delete process.env.SCF_CREDENTIAL_OLD_KEY_FILE;
  Object.defineProperty(process, "platform", { value: "linux" });
  kc.clearLog();
});
afterEach(() => {
  useRealFileBackend();
  Object.defineProperty(process, "platform", platform);
  kc.remove();
  for (const k of VARS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(dir, { recursive: true, force: true });
});

/** Makes a key file outside the data folder and returns the key. */
function giveKey(name: string, variable = "SCF_CREDENTIAL_KEY_FILE"): string {
  const file = join(dir, name);
  // the same name gives the same key again
  const key = existsSync(file) ? readFileSync(file, "utf8").trim() : randomBytes(32).toString("hex");
  if (!existsSync(file)) writeFileSync(file, key + "\n", { mode: 0o600 });
  process.env[variable] = file;
  return key;
}
const add = (name: string, secret = fakeToken()) => addCredential({ userId: A, type: "token", name, secret }, { ownerOk: ok });
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof KeyError ? e.code : `other:${String(e)}`;
  }
  return "none";
};
const lines = (args: string[]) => {
  const out: string[] = [];
  const status = credentialCommand(args, (l) => out.push(l));
  return { status, text: out.join("\n") };
};
const files = () => [credentialsPath(), secretFilePath()].filter(existsSync);

describe("without a key", () => {
  it("stores nothing, writes nothing and never calls the security tool", () => {
    expect(secretBackend()).toBe("file");
    expect(code(() => add("one"))).toBe("no-key");
    expect(code(() => setAiToken(fakeToken()))).toBe("no-key");
    expect(code(() => setSonarToken(fakeToken()))).toBe("no-key");
    expect(files()).toEqual([]);
    expect(kc.calls()).toEqual([]);
    try {
      add("one");
    } catch (e) {
      for (const word of ["SCF_CREDENTIAL_KEY_FILE", "systemd", "Docker"]) expect((e as Error).message).toContain(word);
    }
  });

  it("check throws the guidance", () => {
    expect(code(() => lines(["check"]))).toBe("no-key");
  });
});

describe("with a key", () => {
  it("adds, reads, rotates and removes a credential; the files never hold the secret or the key", () => {
    const key = giveKey("k");
    const secret = fakeToken();
    const c = add("one", secret);
    expect(readSecret(A, c.id)).toBe(secret);
    expect(rotateKey().rotated).toBe(true);
    expect(readSecret(A, c.id)).toBe(secret);
    for (const f of files()) {
      const text = readFileSync(f, "utf8");
      expect(text).not.toContain(secret);
      expect(text).not.toContain(key);
    }
    expect(removeCredential(A, c.id).removed).toBe(1);
    expect(kc.calls()).toEqual([]);
  });

  it("keeps the AI token and the SonarQube token", () => {
    giveKey("k");
    const token = fakeToken();
    setAiToken(token);
    expect(readAiToken()).toBe(token);
    setSonarToken(fakeToken());
    expect(hasSonarToken()).toBe(true);
    expect(readFileSync(secretFilePath(), "utf8")).not.toContain(token);
    expect(clearAiToken()).toBe(true);
    expect(readAiToken()).toBeUndefined();
  });

  it("removes with no key only where no decryption is needed", () => {
    giveKey("k");
    const a = add("one");
    const b = add("two");
    delete process.env.SCF_CREDENTIAL_KEY_FILE;
    const before = [readFileSync(credentialsPath(), "utf8"), readFileSync(secretFilePath(), "utf8")];
    expect(code(() => removeCredential(A, a.id))).toBe("no-key");
    expect([readFileSync(credentialsPath(), "utf8"), readFileSync(secretFilePath(), "utf8")]).toEqual(before);
    // the last credential: nothing has to be decrypted
    giveKey("k");
    expect(removeCredential(A, a.id).removed).toBe(1);
    delete process.env.SCF_CREDENTIAL_KEY_FILE;
    expect(removeCredential(A, b.id).removed).toBe(1);
  });
});

describe("scf credential", () => {
  it("check prints the origin and counts, and fails when the store is under the old key", () => {
    giveKey("old");
    add("one");
    const r = lines(["check"]);
    expect(r.status).toBe(0);
    expect(r.text).toContain("SCF_CREDENTIAL_KEY_FILE");
    expect(r.text).toContain("1 item(s)");
    expect(r.text).toContain("1 can be decrypted");
    giveKey("new");
    const bad = lines(["check"]);
    expect(bad.status).toBe(1);
    expect(bad.text).toContain("rotate-key");
  });

  it("rotate-key moves the store to the current key when the old key is given", () => {
    giveKey("old");
    const secret = fakeToken();
    const c = add("one", secret);
    giveKey("new");
    giveKey("old", "SCF_CREDENTIAL_OLD_KEY_FILE");
    const r = lines(["rotate-key"]);
    expect(r.status).toBe(0);
    expect(r.text).toContain("now uses the current credential key");
    delete process.env.SCF_CREDENTIAL_OLD_KEY_FILE;
    expect(lines(["check"]).status).toBe(0);
    expect(readSecret(A, c.id)).toBe(secret);
  });
});

describe("the platform layer", () => {
  it("has, finds, adds and removes with and without the lock held", () => {
    giveKey("k");
    const s = otherPlatform("linux").secrets;
    s.add("svc", "one", "placeholder-one");
    expect(s.has("svc", "one")).toBe(true);
    expect(s.find("svc", "one")).toBe("placeholder-one");
    withAuthLock(() => {
      s.add("svc", "two", "placeholder-two");
      expect(s.remove("svc", "one")).toBe(true);
    });
    expect(s.find("svc", "two")).toBe("placeholder-two");
    expect(s.remove("svc", "one")).toBe(false);
    expect(s.remove("svc", "two")).toBe(true);
  });
});

describe("redaction", () => {
  it("hides the master key on the very first call of a fresh module state", async () => {
    const key = giveKey("k");
    add("one");
    vi.resetModules();
    const { secretRedactor } = await import("../src/credentials/redact.js");
    expect(secretRedactor().redact(`before ${key} after`)).not.toContain(key);
  });

  it("hides a replaced key without a restart, and keeps hiding the old one", async () => {
    const first = giveKey("k1");
    vi.resetModules();
    const { secretRedactor } = await import("../src/credentials/redact.js");
    expect(secretRedactor().redact(`x ${first} x`)).not.toContain(first);
    const second = randomBytes(32).toString("hex");
    writeFileSync(join(dir, "k1"), second + "\n", { mode: 0o600 });
    expect(secretRedactor().redact(`x ${second} x`)).not.toContain(second);
    expect(secretRedactor().redact(`x ${first} x`)).not.toContain(first);
  });

  it("fails closed when the stored credentials need a key that was replaced", async () => {
    giveKey("k1");
    add("one");
    vi.resetModules();
    const { secretRedactor } = await import("../src/credentials/redact.js");
    expect(() => secretRedactor()).not.toThrow();
    writeFileSync(join(dir, "k1"), randomBytes(32).toString("hex") + "\n", { mode: 0o600 });
    // a fresh module instance has its own KeyError class, so the message is checked
    expect(() => secretRedactor()).toThrow(/rotate-key/);
  });

  it("hides the master key when there are no stored credentials yet", async () => {
    const key = giveKey("k");
    vi.resetModules();
    const { secretRedactor } = await import("../src/credentials/redact.js");
    expect(secretRedactor().redact(`before ${key} after`)).not.toContain(key);
  });
});

describe("a backup", () => {
  it("holds credentials.json and secrets.json as a matching pair, also when the key changes during it", async () => {
    giveKey("k");
    add("one");
    const to = join(dir, "copy");
    await snapshotData({
      home: process.env.FACTORY_HOME!,
      to,
      selection: DEFAULT_SELECTION,
      secrets: true,
      now: Date.now(),
      afterCopy: (round) => {
        if (round === 0) rotateKey();
      },
    });
    const creds = JSON.parse(readFileSync(join(to, "credentials.json"), "utf8")) as { keyId: string };
    const vault = JSON.parse(readFileSync(join(to, "secrets.json"), "utf8")) as { items: { account: string }[] };
    expect(vault.items.map((i) => i.account)).toContain(creds.keyId);
    expect(readFileSync(join(to, "credentials.json"), "utf8")).toBe(readFileSync(credentialsPath(), "utf8"));
  });
});

function useRealFileBackend(): void {
  registerFileBackend({ has: fileHas, find: (s, a) => fileFind(s, a), add: (s, a, v) => fileAdd(s, a, v), remove: fileRemove, accounts: fileAccounts });
}

/** A backend whose read-back breaks things first, then reads the real file; the file is put back afterwards. */
function breakReadBack(breakIt: () => () => void): void {
  registerFileBackend({
    has: fileHas,
    add: (s, a, v) => fileAdd(s, a, v),
    remove: fileRemove,
    accounts: fileAccounts,
    find: (s, a) => {
      const undo = breakIt();
      try {
        return fileFind(s, a);
      } finally {
        undo();
      }
    },
  });
}
const badJson = () => {
  const before = readFileSync(secretFilePath());
  writeFileSync(secretFilePath(), "{not json");
  return () => writeFileSync(secretFilePath(), before);
};
const noKey = () => {
  const was = process.env.SCF_CREDENTIAL_KEY_FILE;
  delete process.env.SCF_CREDENTIAL_KEY_FILE;
  return () => {
    if (was !== undefined) process.env.SCF_CREDENTIAL_KEY_FILE = was;
  };
};

describe("a read-back that fails after the store", () => {
  const S = "example-service";
  const N = "example-account";
  const attempt = (): unknown => {
    try {
      withAuthLock(() => addItem(S, N, "example-new-value"));
    } catch (e) {
      return e;
    }
    return undefined;
  };

  it.each([
    ["a damaged secret file", badJson],
    ["a missing key", noKey],
  ])("is not confirmed after %s, and the value is there once it is read again", (_name, breakIt) => {
    giveKey("k");
    breakReadBack(breakIt);
    const error = attempt();
    expect(error).toBeInstanceOf(KeyWriteUnconfirmed);
    expect(kc.calls()).toEqual([]);
    useRealFileBackend();
    expect(findItem(S, N)).toBe("example-new-value");
  });

  it("makes setSonarToken throw SonarTokenUnconfirmed and keeps the old time away", () => {
    giveKey("k");
    setSonarToken("example-token-a");
    expect(sonarTokenSetAt()).toBeDefined();
    breakReadBack(badJson);
    expect(() => setSonarToken("example-token-b")).toThrow(SonarTokenUnconfirmed);
    useRealFileBackend();
    expect(sonarTokenSetAt()).toBeUndefined();
    expect(hasSonarToken()).toBe(true);
  });

  it("still gives a plain KeyError when the write itself is refused", () => {
    giveKey("k");
    registerFileBackend({
      has: fileHas,
      find: (s, a) => fileFind(s, a),
      remove: fileRemove,
      accounts: fileAccounts,
      add: () => {
        throw new KeyError("failed", "refused");
      },
    });
    const error = attempt();
    expect(error).toBeInstanceOf(KeyError);
    expect(error).not.toBeInstanceOf(KeyWriteUnconfirmed);
  });
});
