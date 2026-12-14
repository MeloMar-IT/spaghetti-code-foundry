import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mailDeliverable, mailNotifyOf, mailNotifyPath, mailRecipients, setMailNotify } from "../src/auth/mail-notify.js";
import { createUser, getUser, readUsersFile, UserError, writeUsersFileLocked } from "../src/auth/users.js";
import { withAuthLock } from "../src/auth/store.js";
import { composeMail, doneState, needsState } from "../src/notify.js";

// The e-mail switches on the account (#1375) and the text of the e-mail.

let home: string;
let saved: string | undefined;
let ann: string;
let bob: string;
const T0 = new Date("2026-10-01T10:00:00Z");
// characters that must never reach a subject, built at run time so the file holds no invisible character
const RLO = String.fromCharCode(0x202e);
const LS = String.fromCharCode(0x2028);

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "mail-notify-"));
  process.env.FACTORY_HOME = home;
  ann = (await createUser({ name: "Ann", email: "ann@example.invalid", password: "correct horse battery staple 1", role: "user" })).id;
  bob = (await createUser({ name: "Bob", email: "bob@example.invalid", password: "correct horse battery staple 2", role: "user" })).id;
});
afterAll(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

const stored = (id: string) => (JSON.parse(readFileSync(mailNotifyPath(), "utf8")).users as Record<string, unknown>)[id] as Record<string, unknown> | undefined;

const patchUser = (id: string, over: Record<string, unknown>) =>
  withAuthLock(() => {
    const f = readUsersFile();
    writeUsersFileLocked({ ...f, users: f.users.map((u) => (u.id === id ? ({ ...u, ...over } as typeof u) : u)) });
  });

describe("setMailNotify", () => {
  it("reads an account without the field as both off", () => {
    expect(mailNotifyOf(getUser(ann)!)).toEqual({ needs: false, done: false });
    expect(mailRecipients()).toEqual([]);
  });

  it("sets needs, keeps doneSince while done stays on, and removes the field when both are off", () => {
    setMailNotify(ann, { needs: true });
    expect(mailNotifyOf(getUser(ann)!)).toEqual({ needs: true, done: false });
    setMailNotify(ann, { done: true }, T0);
    expect(stored(ann)).toEqual({ needs: true, done: true, doneSince: T0.toISOString() });
    setMailNotify(ann, { needs: false, done: true }, new Date("2026-10-02T00:00:00Z"));
    expect(stored(ann)?.doneSince).toBe(T0.toISOString());
    expect(mailRecipients()).toEqual([{ id: ann, email: "ann@example.invalid", needs: false, done: true, doneSince: T0.toISOString() }]);
    setMailNotify(ann, { done: false });
    expect(stored(ann)).toBeUndefined();
    expect(readFileSync(join(home, "users.json"), "utf8")).not.toContain("mailNotify");
  });

  it("writes nothing when nothing changes", () => {
    const file = mailNotifyPath();
    setMailNotify(ann, { needs: true });
    const before = readFileSync(file, "utf8");
    setMailNotify(ann, { needs: true });
    setMailNotify(bob, { needs: false });
    expect(readFileSync(file, "utf8")).toBe(before);
    setMailNotify(ann, { needs: false });
  });

  it("refuses an unknown id, a provider account and a service account", () => {
    expect(() => setMailNotify("33333333-3333-4333-8333-333333333333", { needs: true })).toThrow(UserError);
    patchUser(bob, { source: "provider", passwordHash: undefined });
    expect(() => setMailNotify(bob, { needs: true })).toThrow(/no e-mail address/);
    patchUser(bob, { source: undefined });
  });

  it("never writes the field into users.json, which an older version reads with a strict schema", () => {
    setMailNotify(ann, { needs: true, done: true });
    expect(readFileSync(join(home, "users.json"), "utf8")).not.toContain("mailNotify");
    expect(JSON.parse(readFileSync(mailNotifyPath(), "utf8"))).toMatchObject({ version: 1, users: { [ann]: { needs: true, done: true } } });
    setMailNotify(ann, { needs: false, done: false });
  });

  it("reads a service account as both off", () => {
    const service = { ...getUser(bob)!, kind: "service" as const, role: "user" as const, passwordHash: undefined, scope: [], email: `${bob}@service.invalid` };
    expect(mailNotifyOf(service)).toEqual({ needs: false, done: false });
  });
});

describe("mail recipients", () => {
  it("leaves out blocked, provider and switched-off accounts", () => {
    writeFileSync(join(home, "users.json"), JSON.stringify({ version: 1, users: [getUser(ann), getUser(bob)] }));
    setMailNotify(ann, { needs: true });
    setMailNotify(bob, { needs: true });
    expect(mailRecipients().map((r) => r.id).sort((a, b) => a.localeCompare(b))).toEqual([ann, bob].sort((a, b) => a.localeCompare(b)));
    patchUser(bob, { status: "blocked" });
    expect(mailRecipients().map((r) => r.id)).toEqual([ann]);
    patchUser(bob, { status: "active", source: "provider", passwordHash: undefined, email:`${bob}@identity-provider.invalid` });
    expect(mailDeliverable(getUser(bob)!)).toBe(false);
    expect(mailRecipients().map((r) => r.id)).toEqual([ann]);
  });

  it("gives none, and logs only the kind, when users.json is broken", () => {
    writeFileSync(join(home, "users.json"), "{ not json");
    const logs: string[] = [];
    expect(mailRecipients((m) => logs.push(m))).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^mail: [\w-]+$/);
  });
});

describe("composeMail and the phrases", () => {
  it("has one phrase for each needs kind and none for a failed run or another kind", () => {
    expect(needsState("approval")).toBe("waits for your approval");
    expect(needsState("questions")).toBe("has questions for you");
    expect(needsState("owner_action")).toBe("waits for you to do something");
    expect(needsState("failed")).toBeUndefined();
    expect(needsState("dependency")).toBeUndefined();
    expect(needsState("constructor")).toBeUndefined();
  });

  it("has a phrase for a succeeded or failed run and none for the others", () => {
    expect(doneState("succeeded")).toBe("succeeded");
    expect(doneState("failed")).toBe("failed");
    expect(doneState("stopped")).toBeUndefined();
    expect(doneState("cancelled")).toBeUndefined();
  });

  it("writes one item with its title in the subject, and several as a count", () => {
    const one = composeMail([{ title: "acme/app#7 Fix", state: "failed", url: "https://x.example.invalid/#/runs/r1" }])!;
    expect(one.subject).toBe("Foundry · acme/app#7 Fix failed");
    expect(one.text).toContain("acme/app#7 Fix — failed\nhttps://x.example.invalid/#/runs/r1\n");
    const two = composeMail([
      { title: "A", state: "failed", url: "https://x.example.invalid/#/runs/a" },
      { title: "B", state: "succeeded", url: "https://x.example.invalid/#/runs/b" },
    ])!;
    expect(two.subject).toBe("Foundry · 2 updates on your runs");
    expect(two.text).toContain("/#/runs/a");
    expect(two.text).toContain("/#/runs/b");
    expect(composeMail([])).toBeUndefined();
  });

  it("makes the title one line without control or direction characters, and cuts it", () => {
    const bad = `Line one\r\nBcc: x@example.invalid${RLO}${LS}end`;
    const m = composeMail([{ title: bad, state: "failed", url: "https://x.example.invalid/#/runs/r1" }])!;
    const hasBad = (s: string) => [...s].some((c) => c === "\r" || c === "\n" || c === RLO || c === LS);
    expect(hasBad(m.subject)).toBe(false);
    expect(hasBad(m.text.split("\n")[0]!)).toBe(false);
    const long = composeMail([{ title: "x".repeat(500), state: "failed", url: "https://x.example.invalid/#/runs/r1" }])!;
    expect(long.subject.length).toBeLessThan(200);
  });
});
