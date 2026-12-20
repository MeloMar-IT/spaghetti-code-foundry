// The audit lines of an AI account removal that stops partway (#1614): interrupted, then read again from disk.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { addAiAccount, aiAccountsPath, removeAiAccount, resolvePendingAiAudit, setAiAccountOf } from "../src/auth/ai-accounts.js";
import { aiAccountsPendingPath } from "../src/auth/ai-accounts-pending.js";
import { auditPath, purgeAudit, scanAuditLocked } from "../src/auth/audit.js";
import { StoreError, withAuthLock } from "../src/auth/store.js";
import { createUser, usersPath } from "../src/auth/users.js";
import { credentialsPath } from "../src/credentials/store.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { TEST_PASSWORD } from "./helpers/session.js";

/** `at`: the next batch writes only that many of its lines and then fails, as a process that stops there. */
const stop = vi.hoisted(() => ({ at: undefined as number | undefined }));
vi.mock("../src/auth/audit.js", async (original) => {
  const real = await original<typeof import("../src/auth/audit.js")>();
  return {
    ...real,
    prepareAuditBatchLocked: (by: string, events: Parameters<typeof real.prepareAuditBatchLocked>[1], time?: string) => {
      if (stop.at === undefined) return real.prepareAuditBatchLocked(by, events, time);
      const log = real.prepareAuditBatchLocked(by, events.slice(0, stop.at), time);
      return { write: () => { log.write(); throw new Error("stopped"); }, close: () => log.close() };
    },
  };
});

const OWNER_ONLY = "claude: owner, codex: owner";
const fakeToken = () => "placeholder-Zx9-not-a-real-value";

let dir: string;
/** The data folder of the running test. */
let home: string;
let kc: FakeKeychain;
let saved: string | undefined;
let usersFile: string;
let ann: string;

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  dir = mkdtempSync(join(tmpdir(), "ai-pending-"));
  process.env.FACTORY_HOME = join(dir, "seed");
  ann = (await createUser({ name: "Ann", email: "ann@example.com", role: "admin", password: TEST_PASSWORD })).id;
  usersFile = readFileSync(usersPath(), "utf8");
});
beforeEach(() => {
  home = join(dir, randomUUID());
  process.env.FACTORY_HOME = home;
  mkdirSync(home);
  writeFileSync(usersPath(), usersFile, { mode: 0o600 });
  kc = fakeKeychain();
});
afterEach(() => {
  stop.at = undefined;
  kc.remove();
});
afterAll(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(dir, { recursive: true, force: true });
});

const text = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
interface Line {
  time: string;
  by: string;
  action: string;
  result: string;
  userId?: string;
  target?: string;
  detail?: string;
}
/** The whole lines of the log; a cut-off one is not a line. */
const audit = (): Line[] =>
  text(auditPath())
    .split("\n")
    .filter((l) => l.startsWith("{") && l.endsWith("}"))
    .map((l) => JSON.parse(l) as Line);
const account = () => addAiAccount({ name: "Team Claude", kind: "claude-oauth-token", secret: fakeToken() });
const record = () => JSON.parse(text(aiAccountsPendingPath())) as { time: string; by: string; cleared: string[] };
const removalLines = (id: string) => audit().filter((l) => l.target === id && l.action === "ai-account-remove");
const cleanupLines = () => audit().filter((l) => l.action === "ai-account-assign" && l.detail === OWNER_ONLY);
const sorted = (ids: string[]) => [...ids].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));

/** The records that were set aside, each with its file name. */
const setAsideFiles = () =>
  readdirSync(home)
    .filter((name) => name.startsWith("ai-accounts-pending.set-aside."))
    .map((name) => ({ name, content: text(join(home, name)) }));
const setAside = () => setAsideFiles().map((f) => f.content);

/** An account with two assignments of people who are not in users.json. */
function withGonePeople() {
  const a = account();
  const gone = sorted([randomUUID(), randomUUID()]);
  const file = JSON.parse(text(aiAccountsPath())) as { assignments: Record<string, unknown> };
  for (const id of gone) file.assignments[id] = { claude: a.id };
  writeFileSync(aiAccountsPath(), JSON.stringify(file));
  return { id: a.id, gone };
}

/** Each of the three lines of the removal is in the log once, with one time and actor. */
function onceEach(id: string, gone: string[], time: string) {
  const cleanup = cleanupLines();
  expect(sorted(cleanup.map((l) => l.userId!))).toEqual(gone);
  expect(cleanup.map((l) => [l.time, l.by])).toEqual(gone.map(() => [time, ann]));
  expect(removalLines(id).map((l) => [l.time, l.by, l.detail])).toEqual([[time, ann, "claude-oauth-token"]]);
}

const interrupt = (id: string, at: number) => {
  stop.at = at;
  expect(() => removeAiAccount(id, ann)).toThrow("not in the audit log");
  stop.at = undefined;
};

describe("an interrupted removal", () => {
  it("gets all its lines at the replay, once, with the time and actor of the removal", () => {
    const { id, gone } = withGonePeople();
    interrupt(id, 0);
    const { time, by, cleared } = record();
    expect([by, cleared]).toEqual([ann, gone]);
    expect(removalLines(id)).toEqual([]);
    const log: string[] = [];
    resolvePendingAiAudit((m) => log.push(m));
    onceEach(id, gone, time);
    expect(existsSync(aiAccountsPendingPath())).toBe(false);
    expect(log).toEqual(["audit: the missing lines of an AI account removal were written"]);
    const after = text(auditPath());
    resolvePendingAiAudit();
    expect(text(auditPath())).toBe(after);
  });

  it.each([1, 3])("has each line once when it stopped after %i", (at) => {
    const { id, gone } = withGonePeople();
    interrupt(id, at);
    const { time } = record();
    resolvePendingAiAudit();
    onceEach(id, gone, time);
    expect(existsSync(aiAccountsPendingPath())).toBe(false);
  });

  it.each(["add", "remove", "assign"])("is replayed by the next change (%s) before its own lines", (next) => {
    const other = addAiAccount({ name: "Other", kind: "openai-api-key", secret: fakeToken() });
    const { id } = withGonePeople();
    interrupt(id, 0);
    const before = audit().length;
    if (next === "add") addAiAccount({ name: "Third", kind: "openai-api-key", secret: fakeToken() });
    else if (next === "remove") removeAiAccount(other.id, ann);
    else setAiAccountOf(ann, { codex: other.id });
    const lines = audit().slice(before);
    expect(lines).toHaveLength(4);
    expect(lines[2]).toMatchObject({ action: "ai-account-remove", target: id });
    expect(existsSync(aiAccountsPendingPath())).toBe(false);
  });
});

describe("a record found on disk", () => {
  const time = "2026-05-01T10:00:00.000Z";
  const later = "2026-05-02T10:00:00.000Z";
  const A = "11111111-1111-4111-8111-111111111111";
  const first = "22222222-2222-4222-8222-222222222222";
  const second = "33333333-3333-4333-8333-333333333333";
  const gone = [first, second];
  const pending = () => ({ version: 1, by: ann, time, account: A, kind: "claude-oauth-token", cleared: gone });
  const plant = () => writeFileSync(aiAccountsPendingPath(), JSON.stringify(pending()));
  const assignLine = (userId: string) => JSON.stringify({ time, by: ann, action: "ai-account-assign", result: "ok", userId, detail: OWNER_ONLY });
  const removeLine = (at: string) => JSON.stringify({ time: at, by: ann, action: "ai-account-remove", result: "ok", target: A, detail: "claude-oauth-token" });

  it("is replayed after a crash that left a cut-off line and the lock of a dead process", () => {
    writeFileSync(aiAccountsPath(), JSON.stringify({ version: 1, accounts: [], assignments: {} }));
    plant();
    writeFileSync(auditPath(), `${assignLine(first)}\n${assignLine(second).slice(0, 40)}`);
    const lock = join(process.env.FACTORY_HOME!, "auth.lock");
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), String(2 ** 22 - 1));
    resolvePendingAiAudit();
    onceEach(A, gone, time);
    expect(existsSync(aiAccountsPendingPath())).toBe(false);
  });

  it("is dropped without a line when the account is still listed", () => {
    const still = { id: A, name: "Still", kind: "claude-oauth-token", created: time, fingerprint: "0".repeat(16) };
    writeFileSync(aiAccountsPath(), JSON.stringify({ version: 1, accounts: [still], assignments: {} }));
    plant();
    resolvePendingAiAudit();
    expect(text(auditPath())).toBe("");
    expect(existsSync(aiAccountsPendingPath())).toBe(false);
  });

  it("is set aside when the log shows another removal of the account", () => {
    plant();
    writeFileSync(auditPath(), `${removeLine(later)}\n`);
    const before = [text(auditPath()), text(aiAccountsPendingPath())];
    const log: string[] = [];
    resolvePendingAiAudit((m) => log.push(m));
    expect([text(auditPath()), ...setAside()]).toEqual(before);
    expect(existsSync(aiAccountsPendingPath())).toBe(false);
    expect(log).toEqual([expect.stringContaining("ai-accounts-pending.set-aside.*.json")]);
  });

  it("keeps every record that was set aside", () => {
    writeFileSync(auditPath(), `${removeLine(later)}\n`);
    const one = JSON.stringify(pending());
    const two = JSON.stringify({ ...pending(), cleared: [first] });
    const replay = (content: string) => {
      writeFileSync(aiAccountsPendingPath(), content);
      resolvePendingAiAudit();
      return setAsideFiles();
    };
    const afterFirst = replay(one);
    const afterSecond = replay(two);
    expect(afterSecond).toHaveLength(2);
    expect(afterSecond).toEqual(expect.arrayContaining(afterFirst));
    expect(new Set(afterSecond.map((f) => f.name)).size).toBe(2);
    expect(sorted(setAside())).toEqual(sorted([one, two]));
    expect(existsSync(aiAccountsPendingPath())).toBe(false);
  });

  it("is only removed when all its lines are there, also with another removal line", () => {
    plant();
    writeFileSync(auditPath(), [...gone.map(assignLine), removeLine(time), removeLine(later), ""].join("\n"));
    const before = text(auditPath());
    resolvePendingAiAudit();
    expect(text(auditPath())).toBe(before);
    expect([existsSync(aiAccountsPendingPath()), setAside()]).toEqual([false, []]);
  });

  it("has each line once after a clean-up, and the next clean-up removes them", () => {
    plant();
    writeFileSync(auditPath(), `${assignLine(first)}\n`);
    purgeAudit(1);
    resolvePendingAiAudit();
    onceEach(A, gone, time);
    expect(purgeAudit(1)).toBe(3);
    expect(audit()).toEqual([]);
  });

  const good = { version: 1, by: "cli", time, account: A, kind: "openai-api-key", cleared: [] };
  it.each([
    ["not JSON", "{"],
    ["null", "null"],
    ["a bad kind", JSON.stringify({ ...good, kind: "other" })],
    ["no account", JSON.stringify({ ...good, account: undefined })],
    ["an extra field", JSON.stringify({ ...good, extra: 1 })],
  ])("is kept and reported when it is broken (%s)", (_what, content) => {
    const c = account();
    writeFileSync(aiAccountsPendingPath(), content);
    const state = () => [text(aiAccountsPath()), text(credentialsPath()), text(auditPath()), text(aiAccountsPendingPath())];
    const before = state();
    const log: string[] = [];
    resolvePendingAiAudit((m) => log.push(m));
    expect(log).toEqual([expect.stringMatching(/could not be written \(ai-accounts-pending\.json (not-json|wrong-format)\)/)]);
    expect(() => removeAiAccount(c.id)).toThrow(StoreError);
    expect(() => removeAiAccount(c.id)).toThrow("ai-accounts-pending.json");
    expect(state()).toEqual(before);
  });

  it("stays when its lines cannot be written", () => {
    plant();
    stop.at = 0; // no line gets through, as on a full disk
    const log: string[] = [];
    resolvePendingAiAudit((m) => log.push(m));
    expect(log).toEqual([expect.stringContaining("could not be written (audit.jsonl cannot-write)")]);
    expect(JSON.parse(text(aiAccountsPendingPath()))).toEqual(pending());
  });
});

describe("the scan of the log", () => {
  it("visits only the AI account lines of a large log, read in small chunks", () => {
    const time = "2026-05-01T10:00:00.000Z";
    const other = (i: number) => JSON.stringify({ time, by: "cli", action: "run-start", result: "ok", target: `run-${i}` });
    const mine = JSON.stringify({ time, by: "cli", action: "ai-account-remove", result: "ok", target: "x", detail: "openai-api-key" });
    const body = [...Array.from({ length: 3000 }, (_, i) => other(i)), mine, ...Array.from({ length: 3000 }, (_, i) => other(i + 3000))];
    writeFileSync(auditPath(), body.join("\n") + "\n");
    const seen: string[] = [];
    withAuthLock(() => scanAuditLocked((r) => seen.push(r.action), 97));
    expect(seen).toEqual(["ai-account-remove"]);
  });
});

describe("the record of a removal", () => {
  it("stops the removal before anything changes when it cannot be saved", () => {
    const { id } = withGonePeople();
    mkdirSync(`${aiAccountsPendingPath()}.tmp`);
    const state = () => [text(aiAccountsPath()), text(credentialsPath()), text(auditPath()), JSON.stringify(kc.items())];
    const before = state();
    expect(() => removeAiAccount(id, ann)).toThrow(StoreError);
    expect(state()).toEqual(before);
    rmSync(`${aiAccountsPendingPath()}.tmp`, { recursive: true });
  });

  it("is gone after a change that failed, which has its failed line", () => {
    const c = account();
    mkdirSync(`${aiAccountsPath()}.tmp`);
    expect(() => removeAiAccount(c.id, ann)).toThrow(StoreError);
    rmSync(`${aiAccountsPath()}.tmp`, { recursive: true });
    expect(removalLines(c.id).map((l) => l.result)).toEqual(["failed"]);
    expect(existsSync(aiAccountsPendingPath())).toBe(false);
  });

  it("is gone after a normal removal, with the cleanup lines first", () => {
    const { id } = withGonePeople();
    removeAiAccount(id, ann);
    expect(audit().slice(-3).map((l) => l.action)).toEqual(["ai-account-assign", "ai-account-assign", "ai-account-remove"]);
    expect(existsSync(aiAccountsPendingPath())).toBe(false);
  });
});
