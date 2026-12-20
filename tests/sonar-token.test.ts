import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KeyError, setKeychainBackendForTests } from "../src/credentials/keychain.js";
import { redactText, resetRedactCache } from "../src/credentials/redact.js";
import { TOKEN_MIN } from "../src/credentials/store.js";
import {
  SONAR_TOKEN_ACCOUNT,
  SONAR_TOKEN_SERVICE,
  checkSonarToken,
  clearSonarToken,
  hasSonarToken,
  readSonarToken,
  SonarTokenRemovalUnconfirmed,
  SonarTokenUnconfirmed,
  setSonarToken,
  sonarTokenPath,
  sonarTokenSetAt,
} from "../src/sonar.js";
import { fakeSecurity } from "./fixtures/fake-keychain-core.mjs";
import { fakeKeychain, fakeKeychainTool, type FakeKeychain } from "./helpers/keychain.js";

const ANN = "5b1f0e9a-3c2d-4e6f-8a7b-9c0d1e2f3a4b";
// Built at run time, so this file holds no token-shaped string.
const A = "sq-" + "Aq7".repeat(10);
const B = "sq-" + "Bw8".repeat(10);

let kc: FakeKeychain;
let home: string;
let savedHome: string | undefined;

beforeEach(() => {
  savedHome = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "sonar-token-"));
  process.env.FACTORY_HOME = home;
  kc = fakeKeychain();
});
afterEach(() => {
  kc.remove();
  if (savedHome === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

const stored = () => kc.items()[`${SONAR_TOKEN_SERVICE}\0${SONAR_TOKEN_ACCOUNT}`];
const auditText = () => (existsSync(join(home, "audit.jsonl")) ? readFileSync(join(home, "audit.jsonl"), "utf8") : "");
const auditLines = () => auditText().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
/** The fake Keychain with a hook that runs around each store. */
const onAdd = (hook: (run: () => ReturnType<typeof fakeSecurity>) => ReturnType<typeof fakeSecurity>) =>
  setKeychainBackendForTests({
    bin: process.env.SCF_SECURITY_BIN as string,
    run: (args, input) => {
      const run = () => fakeSecurity(args, input ?? "");
      return args[0] === "add-generic-password" ? hook(run) : run();
    },
  });
/** The same store, but the answer of the first delete is lost after it has run. */
const loseDelete = (lost: () => ReturnType<typeof fakeSecurity>) => {
  let first = true;
  setKeychainBackendForTests({
    bin: process.env.SCF_SECURITY_BIN as string,
    run: (args, input) => {
      const result = fakeSecurity(args, input ?? "");
      if (args[0] !== "delete-generic-password" || !first) return result;
      first = false;
      return lost();
    },
  });
};
/** Runs `fn`, which may leave the data folder read-only so `auth.lock` cannot be released, and cleans up. */
const withStuckLock = <T>(fn: () => T): T => {
  try {
    return fn();
  } finally {
    chmodSync(home, 0o700);
    rmSync(join(home, "auth.lock"), { recursive: true, force: true });
  }
};
const thrown = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return undefined;
};
/** A folder in place of the time file: it can be neither written nor removed. */
const blockTimeFile = () => {
  rmSync(sonarTokenPath(), { force: true });
  mkdirSync(sonarTokenPath());
};
const message = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("expected an error");
};

describe("checkSonarToken", () => {
  it("refuses what cannot be a token, without echoing it", () => {
    const bad: unknown[] = [undefined, 42, "a".repeat(TOKEN_MIN - 1), "a".repeat(4097), "ab cd" + "e".repeat(30), "ab\ncd" + "e".repeat(30)];
    for (const value of bad) {
      const text = message(() => checkSonarToken(value));
      expect(text.length).toBeGreaterThan(0);
      if (typeof value === "string") expect(text).not.toContain(value);
    }
    expect(() => checkSonarToken(A)).not.toThrow();
  });
});

describe("the SonarQube token", () => {
  it("stores, reads, reports the time and clears", async () => {
    expect(hasSonarToken()).toBe(false);
    expect(await readSonarToken()).toBeUndefined();
    setSonarToken(A, ANN);
    expect(stored()).toBe(A);
    expect(await readSonarToken()).toBe(A);
    expect(hasSonarToken()).toBe(true);
    expect(sonarTokenSetAt()).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/);
    const file = JSON.parse(readFileSync(sonarTokenPath(), "utf8")) as Record<string, unknown>;
    expect(Object.keys(file).sort()).toEqual(["setAt", "version"]);
    expect(clearSonarToken(ANN)).toBe(true);
    expect(clearSonarToken(ANN)).toBe(false);
    expect(existsSync(sonarTokenPath())).toBe(false);
    expect(await readSonarToken()).toBeUndefined();
    expect(hasSonarToken()).toBe(false);
  });

  it("replaces a token and hides both values", async () => {
    setSonarToken(A);
    setSonarToken(B);
    expect(await readSonarToken()).toBe(B);
    const text = redactText(`x ${A} y ${B} z`);
    expect(text).not.toContain(A);
    expect(text).not.toContain(B);
  });

  it("hides a value that was read after the redactor was reset", async () => {
    setSonarToken(A);
    resetRedactCache();
    expect(await readSonarToken()).toBe(A);
    expect(redactText(`x ${A} y`)).not.toContain(A);
  });

  it("audits the change with the target and never the token", () => {
    setSonarToken(A, ANN);
    clearSonarToken(ANN);
    const lines = auditLines().filter((l) => String(l.action).startsWith("sonar-token"));
    expect(lines.map((l) => [l.action, l.target, l.by, l.result])).toEqual([
      ["sonar-token-set", "sonar-token", ANN, "ok"],
      ["sonar-token-clear", "sonar-token", ANN, "ok"],
    ]);
    expect(auditText()).not.toContain(A);
  });

  it("writes nothing when the Keychain refuses, and the error does not hold the token", () => {
    kc.fail("add");
    const text = message(() => setSonarToken(A));
    expect(text).not.toContain(A);
    expect(existsSync(sonarTokenPath())).toBe(false);
    expect(auditText()).not.toContain("sonar-token-set");
  });

  it("keeps the token hidden when the read-back fails", () => {
    kc.fail("find");
    const logs: string[] = [];
    const text = message(() => setSonarToken(A, ANN, (m) => logs.push(m)));
    expect(text).not.toContain(A);
    expect(logs.join("\n")).not.toContain(A);
    expect(redactText(`x ${A} y`)).not.toContain(A);
  });

  it("removes the old time before the Keychain write", () => {
    setSonarToken(A);
    const atWrite: boolean[] = [];
    onAdd((run) => {
      atWrite.push(existsSync(sonarTokenPath()));
      return run();
    });
    setSonarToken(B);
    expect(atWrite).toEqual([false]);
    expect(sonarTokenSetAt()).toBeDefined();
  });

  it("reports a store as unconfirmed when the read-back fails", () => {
    setSonarToken(B);
    kc.fail("find");
    const logs: string[] = [];
    const error = thrown(() => setSonarToken(A, ANN, (m) => logs.push(m)));
    kc.fail();
    expect(error).toBeInstanceOf(SonarTokenUnconfirmed);
    expect((error as Error).message).not.toContain(A);
    expect(stored()).toBe(A);
    expect(existsSync(sonarTokenPath())).toBe(false);
    expect(auditLines().filter((l) => l.action === "sonar-token-set").at(-1)).toMatchObject({ by: ANN, detail: "unconfirmed" });
    expect(auditText() + logs.join("\n")).not.toContain(A);
  });

  it("reports a store as unconfirmed when the tool does not finish, and drops the old time", () => {
    setSonarToken(A);
    onAdd((run) => {
      run();
      throw new KeyError("failed", "the Keychain tool could not run (ETIMEDOUT)");
    });
    expect(thrown(() => setSonarToken(B))).toBeInstanceOf(SonarTokenUnconfirmed);
    expect(stored()).toBe(B);
    expect(sonarTokenSetAt()).toBeUndefined();
  });

  it("keeps the old time when the Keychain refuses a replace", () => {
    setSonarToken(A);
    const at = sonarTokenSetAt();
    kc.fail("add");
    const error = thrown(() => setSonarToken(B));
    expect(error).toBeInstanceOf(KeyError);
    expect(stored()).toBe(A);
    expect(at).toBeDefined();
    expect(sonarTokenSetAt()).toBe(at);
    expect(auditLines().filter((l) => l.action === "sonar-token-set")).toHaveLength(1);
  });

  // a read-only folder does not stop root
  it.skipIf(process.getuid?.() === 0)("stores nothing when the old time cannot be removed", () => {
    setSonarToken(A);
    const at = sonarTokenSetAt();
    kc.clearLog();
    chmodSync(home, 0o500);
    let error: unknown;
    try {
      error = thrown(() => setSonarToken(B));
    } finally {
      chmodSync(home, 0o700);
    }
    expect(error).toBeInstanceOf(Error);
    expect(kc.calls().filter((c) => c[0] === "add-generic-password")).toEqual([]);
    expect(stored()).toBe(A);
    expect(sonarTokenSetAt()).toBe(at);
  });

  it("succeeds when the time cannot be saved, and does not show an old time", () => {
    setSonarToken(A);
    blockTimeFile();
    const logs: string[] = [];
    setSonarToken(B, "cli", (m) => logs.push(m));
    expect(stored()).toBe(B);
    expect(logs.join("\n")).toContain("sonar: time file not saved");
    expect(sonarTokenSetAt()).toBeUndefined();
  });

  const brokenLog = () => {
    throw new Error("log broke");
  };

  it("does not let a throwing logger undo a store", () => {
    setSonarToken(A);
    blockTimeFile();
    expect(() => setSonarToken(B, ANN, brokenLog)).not.toThrow();
    expect(stored()).toBe(B);
    const last = auditLines().filter((l) => l.action === "sonar-token-set").at(-1);
    expect(last).toMatchObject({ by: ANN });
    expect(last?.detail).toBeUndefined();
    expect(sonarTokenSetAt()).toBeUndefined();
  });

  it("does not let a throwing logger undo a removal", () => {
    setSonarToken(A);
    blockTimeFile();
    expect(clearSonarToken(ANN, brokenLog)).toBe(true);
    expect(stored()).toBeUndefined();
    expect(auditLines().some((l) => l.action === "sonar-token-clear")).toBe(true);
  });

  it("audits a removal whose clean-up failed, and a retry finishes it", () => {
    setSonarToken(A);
    blockTimeFile();
    const logs: string[] = [];
    expect(clearSonarToken(ANN, (m) => logs.push(m))).toBe(true);
    expect(logs).toEqual(["sonar: time file not removed"]);
    expect(auditLines().some((l) => l.action === "sonar-token-clear")).toBe(true);
    expect(existsSync(sonarTokenPath())).toBe(true);
    rmSync(sonarTokenPath(), { recursive: true }); // unblocked
    writeFileSync(sonarTokenPath(), "{}"); // what the first call left behind
    expect(clearSonarToken(ANN)).toBe(false);
    expect(existsSync(sonarTokenPath())).toBe(false);
  });

  it("throws when the Keychain cannot delete", () => {
    setSonarToken(A);
    kc.fail("delete");
    expect(() => clearSonarToken()).toThrow();
  });

  it.each([
    ["ends without an exit code", () => ({ status: null, stdout: "", stderr: "" }) as unknown as ReturnType<typeof fakeSecurity>],
    [
      "times out",
      (): ReturnType<typeof fakeSecurity> => {
        throw new KeyError("failed", "the Keychain tool could not run (ETIMEDOUT)");
      },
    ],
  ])("reports a removal as unconfirmed when the tool %s", (_name, lost) => {
    setSonarToken(A);
    loseDelete(lost);
    const error = thrown(() => clearSonarToken(ANN));
    expect(error).toBeInstanceOf(SonarTokenRemovalUnconfirmed);
    expect((error as Error).message).not.toContain(A);
    expect(stored()).toBeUndefined();
    expect(auditLines().filter((l) => l.action === "sonar-token-clear").at(-1)).toMatchObject({ by: ANN, detail: "unconfirmed" });
    expect(existsSync(sonarTokenPath())).toBe(true);
    expect(clearSonarToken(ANN)).toBe(false);
    expect(existsSync(sonarTokenPath())).toBe(false);
  });

  // a read-only folder does not stop root
  describe.skipIf(process.getuid?.() === 0)("when the lock cannot be released", () => {
    const logs: string[] = [];
    const log = (m: string) => void logs.push(m);
    beforeEach(() => void (logs.length = 0));

    it("keeps a confirmed store", () => {
      onAdd((run) => {
        const result = run();
        chmodSync(home, 0o500);
        return result;
      });
      withStuckLock(() => setSonarToken(B, ANN, log));
      expect(stored()).toBe(B);
      expect(logs).toContain("sonar: auth.lock not released");
    });

    it("keeps an unconfirmed store", () => {
      onAdd((run) => {
        run();
        chmodSync(home, 0o500);
        throw new KeyError("failed", "the Keychain tool could not run (ETIMEDOUT)");
      });
      const error = withStuckLock(() => thrown(() => setSonarToken(B, ANN, log)));
      expect(error).toBeInstanceOf(SonarTokenUnconfirmed);
      expect(logs).toContain("sonar: auth.lock not released");
    });

    it("keeps a removal", () => {
      setSonarToken(A);
      setKeychainBackendForTests({
        bin: process.env.SCF_SECURITY_BIN as string,
        run: (args, input) => {
          const result = fakeSecurity(args, input ?? "");
          if (args[0] === "delete-generic-password") chmodSync(home, 0o500);
          return result;
        },
      });
      expect(withStuckLock(() => clearSonarToken(ANN, log))).toBe(true);
      expect(stored()).toBeUndefined();
      expect(logs).toContain("sonar: auth.lock not released");
    });
  });

  it("works without a Keychain: no token, and a fixed-word error on set", async () => {
    setKeychainBackendForTests({
      bin: process.env.SCF_SECURITY_BIN as string,
      run: () => {
        throw new KeyError("unsupported", "no Keychain on this system");
      },
    });
    expect(await readSonarToken()).toBeUndefined();
    expect(hasSonarToken()).toBe(false);
    expect(clearSonarToken()).toBe(false);
    expect(message(() => setSonarToken(A))).not.toContain(A);
  });

  const backend = (runAsync: () => Promise<{ status: number; stdout: string }>) =>
    setKeychainBackendForTests({
      bin: process.env.SCF_SECURITY_BIN as string,
      run: () => {
        throw new Error("the blocking call must not be used");
      },
      runAsync,
    });

  it("is read with the asynchronous call only", async () => {
    backend(async () => ({ status: 0, stdout: `${A}\n` }));
    expect(await readSonarToken()).toBe(A);
  });

  it("gives no token, and one fixed line, when the Keychain does not answer", async () => {
    backend(() => new Promise(() => {}));
    const logs: string[] = [];
    expect(await readSonarToken((m) => logs.push(m), { timeoutMs: 20 })).toBeUndefined();
    expect(logs).toEqual(["sonar: keychain failed"]);
  });

  it("says nothing without a Keychain", async () => {
    backend(() => Promise.reject(new KeyError("unsupported", "no Keychain on this system")));
    const logs: string[] = [];
    expect(await readSonarToken((m) => logs.push(m))).toBeUndefined();
    expect(logs).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("is read from the spawned tool", async () => {
    kc.remove();
    kc = fakeKeychainTool();
    setSonarToken(A);
    expect(await readSonarToken()).toBe(A);
  });

  it("is read by no other file of src/", () => {
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, e.name);
        if (e.isDirectory()) walk(path);
        else if (e.name.endsWith(".ts") && readFileSync(path, "utf8").includes("readSonarToken(")) hits.push(path);
      }
    };
    walk(join(process.cwd(), "src"));
    expect(hits.map((p) => p.slice(process.cwd().length + 1))).toEqual(["src/sonar.ts"]);
  });
});
