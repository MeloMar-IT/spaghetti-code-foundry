import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withAuthLock } from "../src/auth/store.js";
import { KeyError } from "../src/credentials/key-source.js";
import { checkSecretFile, fileAccounts, fileAdd, fileFind, fileHas, fileRemove, rewrapSecretFile, secretFilePath } from "../src/credentials/secret-file.js";

let dir: string;
let saved: string | undefined;
const hex = () => randomBytes(32).toString("hex");
const fakeValue = (n: string) => `placeholder-value-${n}-${randomBytes(4).toString("hex")}`;

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  dir = mkdtempSync(join(tmpdir(), "secret-file-"));
  process.env.FACTORY_HOME = join(dir, "data");
  mkdirSync(process.env.FACTORY_HOME);
  mkdirSync(join(dir, "docker"));
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(dir, { recursive: true, force: true });
});

/** A key file outside the data folder; returns the options that find it. */
function keyOpts(name = "key", old?: string) {
  const file = join(dir, name);
  const text = old ?? hex();
  writeFileSync(file, text + "\n", { mode: 0o600 });
  return { opts: { env: { SCF_CREDENTIAL_KEY_FILE: file } as NodeJS.ProcessEnv, dockerDir: join(dir, "docker") }, text };
}
const withOld = (cur: { env: NodeJS.ProcessEnv; dockerDir: string }, oldFile: string) => ({ ...cur, env: { ...cur.env, SCF_CREDENTIAL_OLD_KEY_FILE: oldFile } });
const noKey = { env: {} as NodeJS.ProcessEnv, dockerDir: join(tmpdir(), "no-such-docker-secrets-folder") };
const raw = () => readFileSync(secretFilePath(), "utf8");
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof KeyError ? e.code : `other:${String(e)}`;
  }
  return "none";
};

describe("the secret file", () => {
  it("adds, finds, replaces and removes items, and never shows the value or the key", () => {
    const { opts, text } = keyOpts();
    const a = fakeValue("a");
    const b = fakeValue("b");
    withAuthLock(() => {
      fileAdd("svc", "one", a, opts);
      fileAdd("svc", "two", b, opts);
      fileAdd("svc", "one", b, opts);
    });
    expect(fileFind("svc", "one", opts)).toBe(b);
    expect(fileFind("svc", "two", opts)).toBe(b);
    expect(fileFind("svc", "none", opts)).toBeUndefined();
    expect(fileHas("svc", "two")).toBe(true);
    expect(fileAccounts("svc").sort((x, y) => x.localeCompare(y))).toEqual(["one", "two"]);
    expect(fileAccounts("other")).toEqual([]);
    for (const secret of [a, b, text]) expect(raw()).not.toContain(secret);
    expect(withAuthLock(() => fileRemove("svc", "one"))).toBe(true);
    expect(withAuthLock(() => fileRemove("svc", "one"))).toBe(false);
    expect(fileFind("svc", "two", opts)).toBe(b);
  });

  it("refuses an empty value or a bad name before writing, and the existing secrets stay readable", () => {
    const { opts } = keyOpts();
    const kept = fakeValue("kept");
    withAuthLock(() => fileAdd("svc", "kept", kept, opts));
    const before = raw();
    const bad: [string, string, string][] = [
      ["svc", "account", ""],
      ["", "account", fakeValue("x")],
      ["svc", "", fakeValue("x")],
      ["svc", "a".repeat(201), fakeValue("x")],
      ["s".repeat(201), "account", fakeValue("x")],
    ];
    for (const [service, account, value] of bad) {
      expect(code(() => withAuthLock(() => fileAdd(service, account, value, opts)))).toBe("failed");
    }
    expect(raw()).toBe(before);
    expect(fileFind("svc", "kept", opts)).toBe(kept);
  });

  it("is only written inside the auth lock", () => {
    const { opts } = keyOpts();
    expect(() => fileAdd("svc", "one", fakeValue("a"), opts)).toThrow(/withAuthLock/);
    expect(() => fileRemove("svc", "one")).toThrow(/withAuthLock/);
    expect(existsSync(secretFilePath())).toBe(false);
  });
});

describe("without a key", () => {
  it("has works, a missing find is undefined, an existing find and every add need the key", () => {
    const { opts } = keyOpts();
    withAuthLock(() => fileAdd("svc", "one", fakeValue("a"), opts));
    expect(fileHas("svc", "one")).toBe(true);
    expect(fileHas("svc", "x")).toBe(false);
    expect(fileFind("svc", "x", noKey)).toBeUndefined();
    expect(code(() => fileFind("svc", "one", noKey))).toBe("no-key");
    const before = raw();
    expect(code(() => withAuthLock(() => fileAdd("svc", "two", fakeValue("b"), noKey)))).toBe("no-key");
    expect(raw()).toBe(before);
  });

  it("writes no file at all", () => {
    expect(code(() => withAuthLock(() => fileAdd("svc", "one", fakeValue("a"), noKey)))).toBe("no-key");
    expect(existsSync(secretFilePath())).toBe(false);
  });

  it("removes one item and keeps the ciphertext of the others as it is", () => {
    const { opts } = keyOpts();
    withAuthLock(() => {
      fileAdd("svc", "one", fakeValue("a"), opts);
      fileAdd("svc", "two", fakeValue("b"), opts);
    });
    const before = JSON.parse(raw()) as { keyCheck: string; items: { account: string }[] };
    expect(withAuthLock(() => fileRemove("svc", "one"))).toBe(true);
    const after = JSON.parse(raw()) as typeof before;
    expect(after.keyCheck).toBe(before.keyCheck);
    expect(after.items).toEqual(before.items.filter((i) => i.account === "two"));
  });
});

describe("a wrong key or a changed file", () => {
  it("refuses another key, and says to use the old key", () => {
    withAuthLock(() => fileAdd("svc", "one", fakeValue("a"), keyOpts("k1").opts));
    const other = keyOpts("k2").opts;
    expect(code(() => fileFind("svc", "one", other))).toBe("wrong-key");
    try {
      fileFind("svc", "one", other);
    } catch (e) {
      expect((e as Error).message).toContain("rotate-key");
    }
    expect(code(() => withAuthLock(() => fileAdd("svc", "two", fakeValue("b"), other)))).toBe("wrong-key");
  });

  it("detects a changed byte and swapped accounts", () => {
    const { opts } = keyOpts();
    withAuthLock(() => {
      fileAdd("svc", "one", fakeValue("a"), opts);
      fileAdd("svc", "two", fakeValue("b"), opts);
    });
    const good = JSON.parse(raw()) as { items: { account: string; data: string }[] };
    const changed = structuredClone(good);
    const first = changed.items[0]!;
    first.data = Buffer.from([...Buffer.from(first.data, "base64")].map((x, i) => (i === 0 ? x ^ 1 : x))).toString("base64");
    writeFileSync(secretFilePath(), JSON.stringify(changed));
    expect(code(() => fileFind("svc", first.account, opts))).toBe("wrong-key");
    const swapped = structuredClone(good);
    const [x, y] = swapped.items as [{ account: string }, { account: string }];
    [x.account, y.account] = [y.account, x.account];
    writeFileSync(secretFilePath(), JSON.stringify(swapped));
    expect(code(() => fileFind("svc", x.account, opts))).toBe("wrong-key");
  });
});

describe("a key change", () => {
  it("reads with the old key, and seals everything under the current key on a write", () => {
    const oldK = keyOpts("old");
    const value = fakeValue("a");
    withAuthLock(() => fileAdd("svc", "one", value, oldK.opts));
    const cur = keyOpts("cur").opts;
    const both = withOld(cur, join(dir, "old"));
    expect(fileFind("svc", "one", both)).toBe(value);
    expect(code(() => fileFind("svc", "one", cur))).toBe("wrong-key");
    withAuthLock(() => fileAdd("svc", "two", fakeValue("b"), both));
    expect(fileFind("svc", "one", cur)).toBe(value);
  });

  it("rewraps once, and then reports the current key", () => {
    const oldK = keyOpts("old");
    withAuthLock(() => fileAdd("svc", "one", fakeValue("a"), oldK.opts));
    const cur = keyOpts("cur").opts;
    const both = withOld(cur, join(dir, "old"));
    const check = () => withAuthLock(() => checkSecretFile(cur));
    expect(check().ok).toBe(false);
    expect(withAuthLock(() => checkSecretFile(both)).lines.join("\n")).toContain("rotate-key");
    expect(withAuthLock(() => rewrapSecretFile(both))).toEqual({ from: "old", count: 1 });
    expect(withAuthLock(() => rewrapSecretFile(cur))).toEqual({ from: "current", count: 1 });
    expect(check().ok).toBe(true);
  });

  it("checks a good file, an empty store and a missing key", () => {
    const { opts } = keyOpts();
    expect(checkSecretFile(opts).lines.join("\n")).toContain("no items");
    withAuthLock(() => fileAdd("svc", "one", fakeValue("a"), opts));
    const r = checkSecretFile(opts);
    expect(r.ok).toBe(true);
    expect(r.lines.join("\n")).toContain("1 item(s)");
    expect(code(() => checkSecretFile(noKey))).toBe("no-key");
  });
});
