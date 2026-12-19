// The shared AI accounts (#1376): the store functions on the real files, with a fake Keychain or the encrypted secret file.
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AI_ACCOUNTS_MAX, AI_ACCOUNTS_OWNER, AiAccountError, addAiAccount, aiAccountFor, aiAccountIdsOf, aiAccountsPath, readAiAccount, listAiAccounts, removeAiAccount, setAiAccountOf,
} from "../src/auth/ai-accounts.js";
import { auditPath } from "../src/auth/audit.js";
import { userCommand, type UserIo } from "../src/auth/cli.js";
import { AI_ASSIGNMENT_NOT_AUDITED, createUser, deleteUser, listUsers, usersPath } from "../src/auth/users.js";
import { redactText } from "../src/credentials/redact.js";
import { credentialsPath, listCredentials, oldKeysLeft, removeCredential } from "../src/credentials/store.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { TEST_PASSWORD } from "./helpers/session.js";

/** A printable placeholder that is not shaped like any real token. */
const fakeToken = (tag = "Zx9") => `placeholder-${tag}-not-a-real-value`;

/** `on`: every prepared line fails; `action`: the lines of that action fail, prepared or appended. */
const failWrite = vi.hoisted(() => ({ on: false, action: undefined as string | undefined }));
const failing = (action: string) => failWrite.on || failWrite.action === action;
vi.mock("../src/auth/audit.js", async (original) => {
  const real = await original<typeof import("../src/auth/audit.js")>();
  return {
    ...real,
    prepareAuditLocked: (by: string, event: Parameters<typeof real.prepareAuditLocked>[1]) => {
      const log = real.prepareAuditLocked(by, event);
      return failing(event.action) ? { write: () => { throw new Error("no space"); }, close: () => log.close() } : log;
    },
    // the failing lines are left out of the real batch; the batch then reports the miss, as a real one would
    prepareAuditBatchLocked: (by: string, events: Parameters<typeof real.prepareAuditBatchLocked>[1], time?: string) => {
      const kept = events.filter((e) => !failing(e.action));
      const log = real.prepareAuditBatchLocked(by, kept, time);
      return kept.length === events.length ? log : { write: () => { log.write(); throw new Error("no space"); }, close: () => log.close() };
    },
    appendAuditLocked: (by: string, event: Parameters<typeof real.appendAuditLocked>[1]) => {
      if (failWrite.action === event.action) throw new Error("no space");
      real.appendAuditLocked(by, event);
    },
  };
});

let dir: string;
let kc: FakeKeychain;
let saved: string | undefined;
let usersFile: string;
let ann: string;
let bob: string;

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  dir = mkdtempSync(join(tmpdir(), "ai-accounts-"));
  process.env.FACTORY_HOME = join(dir, "seed");
  ann = (await createUser({ name: "Ann", email: "ann@example.com", role: "admin", password: TEST_PASSWORD })).id;
  bob = (await createUser({ name: "Bob", email: "bob@example.com", role: "user", password: TEST_PASSWORD })).id;
  usersFile = readFileSync(usersPath(), "utf8");
});
beforeEach(() => {
  process.env.FACTORY_HOME = join(dir, randomUUID());
  mkdirSync(process.env.FACTORY_HOME);
  writeFileSync(usersPath(), usersFile, { mode: 0o600 });
  kc = fakeKeychain();
});
afterEach(() => {
  failWrite.on = false;
  failWrite.action = undefined;
  kc.remove();
});
afterAll(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(dir, { recursive: true, force: true });
});

const claude = (name = "Team Claude", secret = fakeToken()) => addAiAccount({ name, kind: "claude-oauth-token", secret });
const openai = (name = "Team Codex", secret = fakeToken("Qr5")) => addAiAccount({ name, kind: "openai-api-key", secret });
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof AiAccountError ? e.code : `other:${(e as Error).name}`;
  }
  return "none";
};
const thrown = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return undefined;
};
const text = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
const audit = () =>
  text(auditPath()).split("\n").filter(Boolean).map((l) => JSON.parse(l) as { action: string; result: string; target?: string; detail?: string; userId?: string });
const state = () => [text(aiAccountsPath()), text(credentialsPath()), JSON.stringify(kc.items())];

describe("adding", () => {
  it("gives public fields only and stores the secret encrypted under the fixed owner", () => {
    const secret = fakeToken();
    const a = claude("Team Claude", secret);
    expect(a).toEqual({ id: a.id, name: "Team Claude", kind: "claude-oauth-token", created: a.created, fingerprint: a.fingerprint, ready: true, assigned: [] });
    const record = JSON.parse(text(credentialsPath())).credentials[0];
    expect([record.userId, record.name]).toEqual([AI_ACCOUNTS_OWNER, `ai-account:${a.id}`]);
    expect(text(credentialsPath()) + text(aiAccountsPath())).not.toContain(secret);
    setAiAccountOf(bob, { claude: a.id });
    expect(aiAccountFor(bob, "claude")).toEqual({ id: a.id, name: "Team Claude", kind: "claude-oauth-token", secret });
    expect(redactText(`x ${secret} y`)).toBe("x [redacted] y");
    expect(listAiAccounts()[0]!.assigned).toEqual([{ userId: bob, agent: "claude" }]);
  });

  it("refuses a bad name, kind, secret or a name in use, and changes nothing", () => {
    claude();
    const before = state();
    const add = (name: unknown, kind: unknown, secret: unknown) => code(() => addAiAccount({ name, kind, secret }));
    const ok = fakeToken();
    for (const name of ["", " ", "x".repeat(101), "a\u0007b", 4]) expect(add(name, "openai-api-key", ok)).toBe("bad-name");
    expect(add("New", "other-kind", ok)).toBe("bad-kind");
    for (const secret of ["short", `${ok} ${ok}`, ` ${ok}`, `${ok}é`, 12345678, undefined, "x".repeat(4097)]) expect(add("New", "openai-api-key", secret)).toBe("bad-secret");
    expect(add("TEAM claude", "openai-api-key", ok)).toBe("duplicate");
    expect(state()).toEqual(before);
  });

  it("holds at most 100 accounts", () => {
    const one = { id: "", name: "", kind: "openai-api-key", created: new Date().toISOString(), fingerprint: "0".repeat(16) };
    const accounts = Array.from({ length: AI_ACCOUNTS_MAX }, (_, i) => ({ ...one, id: randomUUID(), name: `n${i}` }));
    writeFileSync(aiAccountsPath(), JSON.stringify({ version: 1, accounts, assignments: {} }));
    const before = state();
    expect(code(() => claude())).toBe("too-many");
    expect(state()).toEqual(before);
  });

  it("takes the record back when the secret cannot be written", () => {
    mkdirSync(`${credentialsPath()}.tmp`);
    expect(code(() => claude())).toBe("other:StoreError");
    expect(listAiAccounts()).toEqual([]);
    expect(audit().map((l) => [l.action, l.result])).toEqual([["ai-account-add", "failed"]]);
  });

  it("lists an account without its secret as not ready; it cannot be assigned and can be removed", () => {
    const id = randomUUID();
    const account = { id, name: "Half", kind: "openai-api-key", created: new Date().toISOString(), fingerprint: "0".repeat(16) };
    writeFileSync(aiAccountsPath(), JSON.stringify({ version: 1, accounts: [account], assignments: {} }));
    expect(listAiAccounts()).toEqual([{ ...account, ready: false, assigned: [] }]);
    expect(code(() => setAiAccountOf(bob, { codex: id }))).toBe("incomplete");
    expect(removeAiAccount(id)).toEqual({ oldKeysLeft: 0 });
    expect(listAiAccounts()).toEqual([]);
  });
});

describe("assigning", () => {
  it("sets and clears each agent on its own", () => {
    const c = claude();
    const o = openai();
    expect(setAiAccountOf(bob, { claude: c.id }).codex).toBeNull();
    expect(setAiAccountOf(bob, { codex: o.id }).claude?.id).toBe(c.id);
    expect(setAiAccountOf(bob, { claude: null }).codex?.id).toBe(o.id);
    expect(setAiAccountOf(bob, { codex: "" })).toEqual({ userId: bob, claude: null, codex: null });
    expect(JSON.parse(text(aiAccountsPath())).assignments).toEqual({});
  });

  it("refuses what does not fit, and writes nothing for an unchanged call", () => {
    const c = claude();
    const o = openai();
    setAiAccountOf(bob, { claude: c.id });
    const lines = audit().length;
    const before = state();
    expect(code(() => setAiAccountOf(bob, { claude: o.id }))).toBe("bad-kind");
    expect(code(() => setAiAccountOf(bob, { codex: c.id }))).toBe("bad-kind");
    expect(code(() => setAiAccountOf(bob, { claude: randomUUID() }))).toBe("not-found");
    expect(code(() => setAiAccountOf(randomUUID(), { claude: c.id }))).toBe("no-user");
    expect(code(() => setAiAccountOf(bob, {}))).toBe("bad-agent");
    expect(code(() => setAiAccountOf(bob, { claude: 5 }))).toBe("bad-agent");
    setAiAccountOf(bob, { claude: c.id });
    expect(state()).toEqual(before);
    expect(audit()).toHaveLength(lines);
  });

  it("gives nothing without an assignment and says when the secret is gone", () => {
    expect(aiAccountFor(bob, "codex")).toBeUndefined();
    const o = openai();
    setAiAccountOf(bob, { codex: o.id });
    removeCredential(AI_ACCOUNTS_OWNER, o.id);
    expect(code(() => aiAccountFor(bob, "codex"))).toBe("unreadable");
  });
});

describe("removing", () => {
  it("is refused while assigned, then removes the secret and the record", () => {
    const c = claude();
    setAiAccountOf(bob, { claude: c.id });
    const before = state();
    expect(() => removeAiAccount(c.id)).toThrow("still used by Bob (claude)");
    expect(state()).toEqual(before);
    setAiAccountOf(bob, { claude: null });
    expect(removeAiAccount(c.id)).toEqual({ oldKeysLeft: 0 });
    expect(listAiAccounts()).toEqual([]);
    expect(listCredentials(AI_ACCOUNTS_OWNER)).toEqual([]);
    expect(code(() => removeAiAccount(c.id))).toBe("not-found");
  });

  it("can be run again when the record could not be written", () => {
    const c = claude();
    mkdirSync(`${aiAccountsPath()}.tmp`);
    expect(code(() => removeAiAccount(c.id))).toBe("other:StoreError");
    expect(listCredentials(AI_ACCOUNTS_OWNER)).toEqual([]);
    expect(listAiAccounts()).toMatchObject([{ id: c.id, ready: false }]);
    rmSync(`${aiAccountsPath()}.tmp`, { recursive: true });
    removeAiAccount(c.id);
    expect(listAiAccounts()).toEqual([]);
  });

  it("reports an old key that cannot be deleted and cleans it up the next time", () => {
    const c = claude();
    kc.fail("delete");
    expect(removeAiAccount(c.id).oldKeysLeft).toBeGreaterThan(0);
    expect(removeAiAccount(c.id).oldKeysLeft).toBeGreaterThan(0);
    kc.fail();
    expect(removeAiAccount(c.id)).toEqual({ oldKeysLeft: 0 });
    expect(kc.items()).toEqual({});
    expect(code(() => removeAiAccount(c.id))).toBe("not-found");
  });

  it("says the clean-up was made but is not in the audit log when its line cannot be written", () => {
    const c = claude();
    kc.fail("delete");
    expect(removeAiAccount(c.id).oldKeysLeft).toBeGreaterThan(0);
    kc.fail();
    failWrite.on = true;
    expect(thrown(() => removeAiAccount(c.id))).toMatchObject({ code: "not-audited", oldKeysLeft: 0 });
    failWrite.on = false;
    // the change itself was made: the old key is gone, and a further call finds nothing to do
    expect(oldKeysLeft()).toBe(0);
    expect(code(() => removeAiAccount(c.id))).toBe("not-found");
    expect(audit().filter((l) => l.action === "ai-account-remove" && l.result === "ok")).toHaveLength(1);
  });

  it("keeps the old keys left when the removal is not in the audit log", () => {
    const c = claude();
    kc.fail("delete");
    failWrite.on = true;
    const error = thrown(() => removeAiAccount(c.id)) as AiAccountError;
    expect(error).toBeInstanceOf(AiAccountError);
    expect(error.code).toBe("not-audited");
    expect(error.oldKeysLeft).toBeGreaterThan(0);
    expect(listAiAccounts()).toEqual([]);
    failWrite.on = false;
    kc.fail();
    expect(removeAiAccount(c.id)).toEqual({ oldKeysLeft: 0 });
    expect(kc.items()).toEqual({});
    expect(code(() => removeAiAccount(c.id))).toBe("not-found");
  });

  it("keeps the old keys left when a retry is not in the audit log", () => {
    const c = claude();
    // the record is gone, its secret is still stored
    writeFileSync(aiAccountsPath(), JSON.stringify({ version: 1, accounts: [], assignments: {} }));
    kc.fail("delete");
    failWrite.on = true;
    const error = thrown(() => removeAiAccount(c.id)) as AiAccountError;
    expect(error.code).toBe("not-audited");
    expect(error.oldKeysLeft).toBeGreaterThan(0);
    expect(listCredentials(AI_ACCOUNTS_OWNER)).toEqual([]);
  });

  it("does not clean an old key when the log cannot be opened", () => {
    const c = claude();
    kc.fail("delete");
    expect(removeAiAccount(c.id).oldKeysLeft).toBeGreaterThan(0);
    kc.fail();
    const before = [text(credentialsPath()), oldKeysLeft()];
    rmSync(auditPath(), { force: true });
    mkdirSync(auditPath());
    expect(code(() => removeAiAccount(c.id))).toBe("other:StoreError");
    expect([text(credentialsPath()), oldKeysLeft()]).toEqual(before);
    rmSync(auditPath(), { recursive: true });
  });
});

describe("removing, with assignments left by deleted people", () => {
  const OWNER_ONLY = "claude: owner, codex: owner";
  /** Takes people out of users.json only, as an older version's delete could leave things. */
  const dropUsers = (...ids: string[]) => {
    const file = JSON.parse(text(usersPath())) as { users: { id: string }[] };
    writeFileSync(usersPath(), JSON.stringify({ ...file, users: file.users.filter((u) => !ids.includes(u.id)) }));
  };
  const assignments = () => (JSON.parse(text(aiAccountsPath())) as { assignments: unknown }).assignments;
  /** A third person, copied from Bob: no password hashing needed. */
  const addPerson = () => {
    const file = JSON.parse(text(usersPath())) as { users: { id: string; email: string }[] };
    const id = randomUUID();
    const like = file.users.find((u) => u.id === bob)!;
    writeFileSync(usersPath(), JSON.stringify({ ...file, users: [...file.users, { ...like, id, email: "cat@example.com" }] }));
    return id;
  };

  it("clears them for every account, with a line each, before the removal line", () => {
    const c = claude();
    const d = openai();
    const cat = addPerson();
    setAiAccountOf(bob, { claude: c.id });
    setAiAccountOf(cat, { codex: d.id });
    setAiAccountOf(ann, { codex: d.id });
    dropUsers(bob, cat);
    const before = audit().length;
    expect(removeAiAccount(c.id, ann)).toEqual({ oldKeysLeft: 0 });
    expect(assignments()).toEqual({ [ann]: { codex: d.id } });
    const lines = audit().slice(before).map((l) => [l.action, l.result, l.userId ?? l.target, l.detail]);
    expect(lines).toHaveLength(3);
    expect(lines.slice(0, 2)).toEqual(expect.arrayContaining([
      ["ai-account-assign", "ok", bob, OWNER_ONLY],
      ["ai-account-assign", "ok", cat, OWNER_ONLY],
    ]));
    expect(lines[2]).toEqual(["ai-account-remove", "ok", c.id, "claude-oauth-token"]);
  });

  it("is still refused for a living person and clears nothing", () => {
    const c = claude();
    setAiAccountOf(bob, { claude: c.id });
    setAiAccountOf(ann, { claude: c.id });
    dropUsers(bob);
    const before = [...state(), text(auditPath())];
    expect(code(() => removeAiAccount(c.id, ann))).toBe("in-use");
    expect([...state(), text(auditPath())]).toEqual(before);
  });

  it("changes nothing when users.json is broken, also for an unused account", () => {
    const c = claude();
    const d = openai();
    setAiAccountOf(bob, { codex: d.id });
    writeFileSync(usersPath(), "{");
    const before = [...state(), text(auditPath())];
    expect(() => removeAiAccount(c.id, ann)).toThrow("is not valid JSON");
    expect([...state(), text(auditPath())]).toEqual(before);
  });

  it("uses one open file for any number of cleared people", () => {
    const c = claude();
    const fds = () => readdirSync(process.platform === "linux" ? "/proc/self/fd" : "/dev/fd").length;
    const file = JSON.parse(text(aiAccountsPath())) as { assignments: Record<string, { claude: string }> };
    // more entries than a process may have open files; none of these people is in users.json
    for (let i = 0; i < 400; i++) file.assignments[randomUUID()] = { claude: c.id };
    writeFileSync(aiAccountsPath(), JSON.stringify(file));
    const openBefore = fds();
    expect(removeAiAccount(c.id, ann)).toEqual({ oldKeysLeft: 0 });
    expect(fds()).toBe(openBefore);
    expect(assignments()).toEqual({});
    expect(audit().filter((l) => l.action === "ai-account-assign" && l.detail === OWNER_ONLY)).toHaveLength(400);
    expect(audit().at(-1)).toMatchObject({ action: "ai-account-remove", result: "ok", target: c.id });
  });

  it("says not-audited when a cleanup line cannot be written, and still writes the removal line", () => {
    const c = claude();
    setAiAccountOf(bob, { claude: c.id });
    dropUsers(bob);
    failWrite.action = "ai-account-assign";
    expect(code(() => removeAiAccount(c.id, ann))).toBe("not-audited");
    expect(listAiAccounts()).toEqual([]);
    expect(assignments()).toEqual({});
    expect(audit().at(-1)).toMatchObject({ action: "ai-account-remove", result: "ok", target: c.id });
  });
});

describe("the audit log", () => {
  it("has one line per change, with ids and kinds only", () => {
    const secret = fakeToken();
    const c = claude("Named by the admin", secret);
    setAiAccountOf(bob, { claude: c.id }, ann);
    setAiAccountOf(bob, { claude: null }, ann);
    removeAiAccount(c.id, ann);
    expect(audit().map((l) => [l.action, l.result, l.target ?? l.userId, l.detail])).toEqual([
      ["ai-account-add", "ok", c.id, "claude-oauth-token"],
      ["ai-account-assign", "ok", bob, `claude: ${c.id}, codex: owner`],
      ["ai-account-assign", "ok", bob, "claude: owner, codex: owner"],
      ["ai-account-remove", "ok", c.id, "claude-oauth-token"],
    ]);
    expect(text(auditPath())).not.toContain(secret);
    expect(text(auditPath())).not.toContain("Named by the admin");
  });

  it("stops the change when the log cannot be opened", () => {
    mkdirSync(auditPath());
    expect(code(() => claude())).toBe("other:StoreError");
    expect(state()).toEqual(["", "", "{}"]);
    rmSync(auditPath(), { recursive: true });
  });

  it("says that a change was made when its line cannot be written", () => {
    failWrite.on = true;
    const error = thrown(() => claude()) as AiAccountError;
    expect([error.code, error.oldKeysLeft]).toEqual(["not-audited", undefined]);
    expect(listAiAccounts()).toMatchObject([{ name: "Team Claude", ready: true }]);
  });
});

describe("deleting a person", () => {
  it("removes the assignment", () => {
    const c = claude();
    setAiAccountOf(bob, { claude: c.id });
    expect(deleteUser(bob, { by: ann }).aiAssignmentNotAudited).toBeUndefined();
    expect(listAiAccounts()[0]!.assigned).toEqual([]);
    expect(audit().filter((l) => l.action === "ai-account-assign").at(-1)).toMatchObject({ userId: bob, detail: "claude: owner, codex: owner" });
  });

  it("reports an assignment audit failure when the delete line is written", () => {
    const c = claude();
    setAiAccountOf(bob, { claude: c.id });
    const before = audit().length;
    failWrite.action = "ai-account-assign";
    expect(deleteUser(bob, { by: ann })).toEqual({ email: "bob@example.com", credentials: 0, oldKeysLeft: 0, aiAssignmentNotAudited: true });
    expect(listUsers().some((u) => u.id === bob)).toBe(false);
    expect(listAiAccounts()[0]!.assigned).toEqual([]);
    expect(audit().at(-1)).toMatchObject({ action: "delete", userId: bob });
    expect(audit().slice(before).filter((l) => l.action === "ai-account-assign")).toEqual([]);
  });

  it("makes scf user delete say so and exit 1", async () => {
    const c = claude();
    setAiAccountOf(bob, { claude: c.id });
    failWrite.action = "ai-account-assign";
    const out: string[] = [];
    const io: UserIo = { isTTY: false, ask: async () => "", askHidden: async () => "", readStdinLine: async () => undefined, out: (line) => void out.push(line) };
    await expect(userCommand({ positionals: ["delete", "bob@example.com"], values: {} }, io)).resolves.toBe(1);
    expect(out).toContain(`the account was deleted, but ${AI_ASSIGNMENT_NOT_AUDITED}`);
  });

  it("keeps the assignment when the delete stops before the account is gone, and a second run finishes it", () => {
    const c = claude();
    setAiAccountOf(bob, { claude: c.id });
    mkdirSync(`${usersPath()}.tmp`);
    expect(() => deleteUser(bob, { by: ann })).toThrow("cannot be written");
    // read again from disk, as after a restart: the person is there and still has their own AI account
    expect(listUsers().some((u) => u.id === bob)).toBe(true);
    expect(aiAccountFor(bob, "claude")?.id).toBe(c.id);
    rmSync(`${usersPath()}.tmp`, { recursive: true });
    deleteUser(bob, { by: ann });
    expect(listAiAccounts()[0]!.assigned).toEqual([]);
  });

  it("is done when only the assignment cannot be removed, and the AI account can still be removed", () => {
    const c = claude();
    setAiAccountOf(bob, { claude: c.id });
    mkdirSync(`${aiAccountsPath()}.tmp`);
    expect(deleteUser(bob, { by: ann })).not.toHaveProperty("aiAssignmentNotAudited");
    rmSync(`${aiAccountsPath()}.tmp`, { recursive: true });
    expect(listUsers().some((u) => u.id === bob)).toBe(false);
    expect(listAiAccounts()[0]!.assigned).toEqual([{ userId: bob, agent: "claude" }]);
    expect(audit().at(-1)).toMatchObject({ action: "delete", userId: bob });
    expect(removeAiAccount(c.id, ann)).toEqual({ oldKeysLeft: 0 });
    expect(JSON.parse(text(aiAccountsPath()))).toEqual({ version: 1, accounts: [], assignments: {} });
    expect(audit().slice(-2)).toMatchObject([
      { action: "ai-account-assign", result: "ok", userId: bob, detail: "claude: owner, codex: owner" },
      { action: "ai-account-remove", result: "ok", target: c.id },
    ]);
  });

  it("stops before anything changes when ai-accounts.json is broken", () => {
    writeFileSync(aiAccountsPath(), "{");
    const before = [text(usersPath()), text(aiAccountsPath())];
    expect(() => deleteUser(bob, { by: ann })).toThrow("is not valid JSON");
    expect([text(usersPath()), text(aiAccountsPath())]).toEqual(before);
    expect(listUsers().some((u) => u.id === bob)).toBe(true);
  });
});

describe("on the encrypted secret file", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const VARS = ["SCF_SECURITY_BIN", "SCF_CREDENTIAL_KEY_FILE"];
  const before: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of VARS) before[k] = process.env[k];
    delete process.env.SCF_SECURITY_BIN;
    const keyFile = join(dir, "master-key");
    writeFileSync(keyFile, randomBytes(32).toString("hex") + "\n", { mode: 0o600 });
    process.env.SCF_CREDENTIAL_KEY_FILE = keyFile;
    Object.defineProperty(process, "platform", { value: "linux" });
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", platform);
    for (const k of VARS) {
      if (before[k] === undefined) delete process.env[k];
      else process.env[k] = before[k];
    }
  });

  it("stores and reads the secret without the Keychain", () => {
    kc.clearLog();
    const secret = fakeToken();
    const c = claude("On a file", secret);
    setAiAccountOf(bob, { claude: c.id });
    expect(aiAccountFor(bob, "claude")?.secret).toBe(secret);
    expect(text(credentialsPath())).not.toContain(secret);
    expect(kc.calls()).toEqual([]);
  });
});

describe("the accounts of a run (#1378)", () => {
  it("aiAccountIdsOf gives ids only, and nothing without an owner or an assignment", () => {
    expect(aiAccountIdsOf(undefined)).toBeUndefined();
    expect(aiAccountIdsOf(bob)).toBeUndefined();
    const secret = fakeToken();
    const c = claude("Ids", secret);
    setAiAccountOf(bob, { claude: c.id });
    const ids = aiAccountIdsOf(bob);
    expect(ids).toEqual({ claude: c.id });
    expect(Object.keys(ids!)).toEqual(["claude"]);
    expect(JSON.stringify(ids)).not.toContain(secret);
    expect(aiAccountIdsOf(ann)).toBeUndefined();
  });

  it("aiAccountIdsOf marks a broken file as unreadable", () => {
    writeFileSync(aiAccountsPath(), "{");
    expect(aiAccountIdsOf(bob)).toEqual({ unreadable: true });
  });

  it("readAiAccount gives the secret, and hides it from the redactor", () => {
    const secret = fakeToken("Hd2");
    const c = claude("Read", secret);
    expect(readAiAccount(c.id, "claude")).toEqual({ id: c.id, name: "Read", kind: "claude-oauth-token", secret });
    expect(redactText(secret)).toBe("[redacted]");
  });

  it("readAiAccount refuses an unknown id, a removed secret and a kind that does not fit the agent", () => {
    expect(code(() => readAiAccount(randomUUID(), "claude"))).toBe("unreadable");
    const o = openai("Wrong agent");
    expect(code(() => readAiAccount(o.id, "claude"))).toBe("unreadable");
    removeCredential(AI_ACCOUNTS_OWNER, o.id);
    expect(code(() => readAiAccount(o.id, "codex"))).toBe("unreadable");
  });

  it("readAiAccount says busy, without the secret, while another process holds the auth lock", () => {
    const secret = fakeToken("Lk2");
    const c = claude("Locked", secret);
    const lock = join(dirname(aiAccountsPath()), "auth.lock");
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), "1");
    try {
      expect(() => readAiAccount(c.id, "claude")).toThrow(expect.objectContaining({ code: "busy", message: expect.not.stringContaining(secret) }));
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  });
});
