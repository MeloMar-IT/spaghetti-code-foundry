import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { authLockHeld } from "../src/auth/store.js";
import { KEYCHAIN_DOCTOR_USAGE, keychainDoctorCommand, surveyKeychain, type KeychainDoctorOptions } from "../src/credentials/doctor.js";
import { KEYCHAIN_SERVICE, KeyError, listKeyItems, parseKeyItems, setKeychainBackendForTests, type SecurityResult } from "../src/credentials/keychain.js";
import { keyIdsInUse } from "../src/credentials/store.js";
import { fakeSecurity } from "./fixtures/fake-keychain-core.mjs";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

let home: string;
let saved: string | undefined;
let savedKeychain: string | undefined;
let kc: FakeKeychain;
let lines: string[];
let errors: string[];
let values: string[];

/** What the wrapper saw of each call, and what it can change about the answers. */
let seen: { op: string; account: string; locked: boolean }[];
let intercept: ((args: string[]) => SecurityResult | undefined) | undefined;
let rewriteDump: ((dump: string) => string) | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "kc-doctor-"));
  saved = process.env.FACTORY_HOME;
  savedKeychain = process.env.SCF_KEYCHAIN;
  delete process.env.SCF_KEYCHAIN;
  process.env.FACTORY_HOME = home;
  kc = fakeKeychain();
  lines = [];
  errors = [];
  values = [];
  seen = [];
  intercept = rewriteDump = undefined;
  setKeychainBackendForTests({
    bin: process.env.SCF_SECURITY_BIN!,
    run: (args, input) => {
      const op = args[0]!;
      seen.push({ op, account: args[args.indexOf("-a") + 1] ?? "", locked: authLockHeld() });
      const injected = intercept?.(args);
      if (injected) return injected;
      const r = fakeSecurity(args, input ?? "");
      return op === "dump-keychain" && rewriteDump ? { ...r, stdout: rewriteDump(r.stdout) } : r;
    },
  });
});
afterEach(() => {
  kc.remove();
  delete process.env.FAKE_KEYCHAIN_FAIL_ONCE;
  if (savedKeychain === undefined) delete process.env.SCF_KEYCHAIN;
  else process.env.SCF_KEYCHAIN = savedKeychain;
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

const entry = (account: string, service = KEYCHAIN_SERVICE) => `${service}\0${account}`;
function put(account: string, service = KEYCHAIN_SERVICE) {
  const value = randomBytes(32).toString("hex");
  values.push(value);
  writeFileSync(kc.file, JSON.stringify({ ...kc.items(), [entry(account, service)]: value }));
}
const seed = (...accounts: string[]) => accounts.forEach((a) => put(a));
const accounts = () => Object.keys(kc.items()).filter((k) => k.startsWith(entry(""))).map((k) => k.split("\0")[1]!);
const uuids = (n: number): string[] => Array.from({ length: n }, () => randomUUID());

const filePath = () => join(home, "credentials.json");
function writeCreds(keyId: string | null, retiredKeyIds: string[] = []) {
  writeFileSync(filePath(), JSON.stringify({ version: 1, keyId, retiredKeyIds, credentials: [] }));
}
const removeCreds = () => rmSync(filePath(), { recursive: true, force: true });
const BROKEN: Record<string, () => void> = {
  unreadable: () => {
    removeCreds();
    mkdirSync(filePath()); // a folder cannot be read as a file, also not by root
  },
  "not JSON": () => writeFileSync(filePath(), "{"),
  "wrong format": () => writeFileSync(filePath(), JSON.stringify({ version: 2 })),
};
const BAD: Record<string, () => void> = { missing: removeCreds, ...BROKEN };

function takeLock() {
  mkdirSync(join(home, "auth.lock"));
  writeFileSync(join(home, "auth.lock", "pid"), String(process.ppid)); // another live process
}

const deletes = () => seen.filter((c) => c.op === "delete-generic-password");

/** Runs the command; `progress` is called at each progress line (after a batch, outside the lock). */
function doctor(o: KeychainDoctorOptions = {}, progress?: (n: number) => void) {
  lines = [];
  errors = [];
  let n = 0;
  const code = keychainDoctorCommand(
    [],
    o,
    (l) => {
      lines.push(l);
      if (/^removed \d+ of \d+$/.test(l)) progress?.(++n);
    },
    (l) => errors.push(l),
  );
  const out = lines.join("\n");
  const err = errors.join("\n");
  for (const v of values) expect(`${out}\n${err}`).not.toContain(v);
  return { code, out, err };
}

describe("parseKeyItems", () => {
  const block = (cls: string, acct: string, svce: string, label = svce) =>
    `keychain: "/k"\nversion: 512\nclass: "${cls}"\nattributes:\n    0x00000007 <blob>="${label}"\n    "acct"<blob>=${acct}\n    "svce"<blob>="${svce}"\n`;

  it("reads the accounts of the credential service only, with duplicates", () => {
    const dump =
      block("genp", '"a"', KEYCHAIN_SERVICE) +
      block("inet", '"b"', KEYCHAIN_SERVICE) +
      block("genp", '"c"', "another-service") +
      block("genp", '"d"', "another-service", KEYCHAIN_SERVICE) +
      block("genp", '"a"', KEYCHAIN_SERVICE);
    expect(parseKeyItems(dump)).toEqual(["a", "a"]);
  });

  it("returns an account in another form as it is printed", () => {
    const hex = '0x610A  "a\\012"';
    expect(parseKeyItems(block("genp", "<NULL>", KEYCHAIN_SERVICE) + block("genp", hex, KEYCHAIN_SERVICE))).toEqual(["<NULL>", hex]);
    expect(parseKeyItems("")).toEqual([]);
  });
});

describe("listKeyItems", () => {
  it("never asks for the values, and dumps the keychain of SCF_KEYCHAIN", () => {
    const id = randomUUID();
    seed(id);
    expect(listKeyItems()).toEqual([id]);
    const file = join(home, "test.keychain");
    process.env.SCF_KEYCHAIN = file;
    listKeyItems();
    expect(kc.calls()).toEqual([["dump-keychain"], ["dump-keychain", file]]);
  });

  it("fails with a KeyError", () => {
    kc.fail("dump");
    expect(() => listKeyItems()).toThrow(KeyError);
    expect(() => listKeyItems()).toThrow(expect.objectContaining({ code: "failed" }));
  });
});

describe("keyIdsInUse", () => {
  it("tells a missing file from a found one", () => {
    expect(keyIdsInUse()).toEqual({ exists: false, keyId: null, retiredKeyIds: [] });
    writeCreds(null);
    expect(keyIdsInUse()).toEqual({ exists: true, keyId: null, retiredKeyIds: [] });
    const [a, b] = uuids(2);
    writeCreds(a!, [b!]);
    expect(keyIdsInUse()).toEqual({ exists: true, keyId: a, retiredKeyIds: [b] });
  });

  it.each(Object.keys(BROKEN))("throws for a file that is %s", (kind) => {
    BROKEN[kind]!();
    expect(() => keyIdsInUse()).toThrow(expect.objectContaining({ name: "StoreError" }));
  });
});

describe("scf doctor keychain", () => {
  it("counts the items, and --delete removes only the unused ones", () => {
    const [live, r1, r2, u1, u2, u3] = uuids(6) as [string, string, string, string, string, string];
    const upper = randomUUID().toUpperCase();
    writeCreds(live, [r1, r2]);
    seed(live, r1, r2, u1, u2, u3, upper, "probe");
    const unrelated = randomUUID();
    put(unrelated, "another-service");
    expect(surveyKeychain()).toMatchObject({ home, items: 8, inUse: 3, other: 1, file: "found", unused: [u1, u2, u3, upper] });

    expect(doctor().code).toBe(0);
    for (const l of [`data folder: ${home}`, "credential key items: 8", "in use: 3", "unused: 4", "other (never removed): 1"]) expect(lines).toContain(l);
    expect(deletes()).toEqual([]);

    const done = doctor({ delete: true });
    expect(done.code).toBe(0);
    expect(done.out).toContain("removing 4 unused item(s)");
    expect(done.out).toContain("removed 4, kept 0 (in use now), failed 0, left 0");
    expect(accounts()).toEqual([live, r1, r2, "probe"]);
    expect(kc.items()).toHaveProperty([entry(unrelated, "another-service")]);

    expect(doctor({ delete: true }).out).toContain("nothing to remove");
  });

  it("keeps live and retired keys whatever their case", () => {
    const [live, retired, mixed] = uuids(3) as [string, string, string];
    writeCreds(live.toUpperCase(), [retired.toUpperCase(), mixed.toUpperCase()]);
    seed(live.toUpperCase(), retired.toUpperCase(), mixed);
    expect(doctor({ delete: true }).code).toBe(0);
    expect(deletes()).toEqual([]);
    expect(accounts()).toHaveLength(3);
  });

  it("deletes only under the lock, 200 items at a time, and lists outside it", () => {
    writeCreds(null);
    seed(...uuids(201));
    const after: [number, boolean][] = [];
    expect(doctor({ delete: true }, () => after.push([deletes().length, authLockHeld()])).code).toBe(0);
    expect(after).toEqual([
      [200, false],
      [201, false],
    ]);
    expect(deletes().every((c) => c.locked)).toBe(true);
    expect(seen.filter((c) => c.op === "dump-keychain").map((c) => c.locked)).toEqual([false, false]);
  });

  it("reads the file again in each batch and keeps a key that came into use", () => {
    const [a, b] = uuids(2) as [string, string];
    writeCreds(null);
    seed(a, b);
    const r = doctor({ delete: true, batch: 1 }, (n) => {
      if (n === 1) writeCreds(null, [b]);
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain("removed 1, kept 1 (in use now), failed 0, left 0");
    expect(accounts()).toEqual([b]);
  });

  it.each(Object.keys(BAD))("stops when the file is %s between two batches", (kind) => {
    const [a, b] = uuids(2) as [string, string];
    writeCreds(null);
    seed(a, b);
    const r = doctor({ delete: true, batch: 1 }, (n) => {
      if (n === 1) BAD[kind]!();
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain("credentials.json");
    expect(r.out).toContain("left 1");
    expect(deletes()).toHaveLength(1);
    expect(accounts()).toEqual([b]);
  });

  it.each(Object.keys(BAD))("refuses --delete when the file is %s", (kind) => {
    seed(...uuids(2));
    BAD[kind]!();
    const r = doctor({ delete: true });
    expect(r.code).toBe(1);
    expect(r.err).toContain("refused");
    expect(deletes()).toEqual([]);
    const shown = doctor();
    expect(shown.code).toBe(kind === "missing" ? 0 : 1);
    expect(shown.out).toContain(kind === "missing" ? "unused: 2" : "unused: unknown");
    if (kind !== "missing") expect(shown.out).toContain("in use: unknown");
  });

  it("removes nothing when the lock cannot be taken", () => {
    writeCreds(null);
    seed(...uuids(2));
    takeLock();
    const r = doctor({ delete: true, lockWaitMs: 0 });
    expect(r.code).toBe(1);
    expect(r.err).toContain("auth.lock");
    expect(r.out).toContain("failed 0, left 2");
    expect(deletes()).toEqual([]);
  });

  it("stops when the lock is taken between two batches", () => {
    writeCreds(null);
    seed(...uuids(3));
    const r = doctor({ delete: true, batch: 1, lockWaitMs: 0 }, (n) => {
      if (n === 1) takeLock();
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain("auth.lock");
    expect(deletes()).toHaveLength(1);
  });

  it("stops after 10 failures in a row, also across batches", () => {
    writeCreds(null);
    seed(...uuids(15));
    kc.fail("delete");
    const r = doctor({ delete: true, batch: 4 });
    expect(r.code).toBe(1);
    expect(r.err).toContain("stopped after 10 failures in a row");
    expect(r.out).toContain("removed 0, kept 0 (in use now), failed 10, left 15");
    expect(deletes()).toHaveLength(10);
    expect(accounts()).toHaveLength(15);
  });

  it("counts the failures again after a success", () => {
    writeCreds(null);
    seed(...uuids(19));
    // only the 10th delete works
    intercept = (args) => (args[0] === "delete-generic-password" && deletes().length !== 10 ? { status: 1, stdout: "" } : undefined);
    const r = doctor({ delete: true, batch: 4 });
    expect(r.code).toBe(1);
    expect(deletes()).toHaveLength(19);
    expect(r.err).not.toContain("stopped after");
    expect(r.out).toContain("removed 1, kept 0 (in use now), failed 18, left 18");
  });

  it("exits 1 when one delete fails", () => {
    writeCreds(null);
    seed(...uuids(15));
    process.env.FAKE_KEYCHAIN_FAIL_ONCE = "delete";
    const r = doctor({ delete: true });
    expect(r.code).toBe(1);
    expect(r.out).toContain("removed 14, kept 0 (in use now), failed 1, left 1");
  });

  it.each([
    { name: "removes both copies of", stuck: false },
    { name: "reports a copy that stays of", stuck: true },
  ])("$name an account listed twice", ({ stuck }) => {
    const id = randomUUID();
    writeCreds(null);
    seed(id);
    let extra = true;
    const copy = `class: "genp"\nattributes:\n    "acct"<blob>="${id}"\n    "svce"<blob>="${KEYCHAIN_SERVICE}"\n`;
    rewriteDump = (dump) => (extra ? dump + copy : dump);
    // the first delete answers for the extra copy and leaves the fake's item
    intercept = (args) => {
      if (args[0] !== "delete-generic-password" || deletes().length !== 1) return undefined;
      if (!stuck) extra = false;
      return { status: 0, stdout: "" };
    };
    const r = doctor({ delete: true });
    expect(r.out).toContain("credential key items: 2");
    expect(r.out).toContain("unused: 2");
    expect(deletes().map((c) => c.account)).toEqual([id, id]);
    expect(accounts()).toEqual([]);
    expect(r.code).toBe(stuck ? 1 : 0);
    expect(r.out).toContain(`left ${stuck ? 1 : 0}`);
  });

  it("removes nothing when the Keychain cannot be listed", () => {
    writeCreds(null);
    seed(randomUUID());
    kc.fail("dump");
    const r = doctor({ delete: true });
    expect(r.code).toBe(1);
    expect(r.err).toContain("could not be listed");
    expect(deletes()).toEqual([]);
  });

  it("says when it cannot check what is left", () => {
    writeCreds(null);
    seed(randomUUID());
    const r = doctor({ delete: true }, () => kc.fail("dump"));
    expect(r.code).toBe(1);
    expect(r.err).toContain("could not check what is left");
    expect(r.out).toContain("removed 1, kept 0 (in use now), failed 0, left unknown");
  });

  it("takes no other argument", () => {
    expect(() => keychainDoctorCommand(["now"], {}, () => {}, () => {})).toThrow(KEYCHAIN_DOCTOR_USAGE);
    expect(seen).toEqual([]);
  });
});
