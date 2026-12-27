import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DIRECTORY_BAD,
  DIRECTORY_BUSY,
  DIRECTORY_TAKEN,
  DIRECTORY_THREW,
  DIRECTORY_TIMEOUT,
  askDirectory,
  disposeDirectory,
  hasDirectory,
  readDirectoryAnswer,
  supplyDirectory,
  type Directory,
  type DirectoryAnswer,
} from "../src/auth/directory.js";
import type { GroupRole } from "../src/auth/group-roles.js";
import { findSession, sessionId } from "../src/auth/sessions.js";
import { createUser, getUser, setStatus } from "../src/auth/users.js";
import { DIRECTORY_RECHECK_MS, directorySignIn, forgetDirectoryChecks, recheckDirectorySession } from "../src/server/identity-session.js";

// The directory slot, the check of its answers, and the session flow built on it (#1708). The directory is an in-memory fake.

const ADMINS = "CN=Admins,OU=A,DC=example,DC=invalid";
const STAFF = "CN=Staff,OU=A,DC=example,DC=invalid";
const rows = (...r: GroupRole[]) => () => r;
const ADMIN_ROW: GroupRole = { group: ADMINS, role: "admin" };
const STAFF_ROW: GroupRole = { group: STAFF, role: "user", workspace: "default" };

let reports: string[] = [];
const answer = (over: Partial<DirectoryAnswer> = {}): DirectoryAnswer => ({ id: randomUUID(), name: "Pia", groups: [STAFF], ...over });
function supply(impl: Partial<Directory>): void {
  const r = supplyDirectory({
    owner: "test",
    plugin: "test",
    report: (reason) => reports.push(reason),
    directory: { signIn: () => null, lookup: () => null, ...impl },
  });
  expect(r).toBe("ok");
}
afterEach(() => {
  disposeDirectory("test");
  forgetDirectoryChecks();
  reports = [];
});

describe("the slot", () => {
  it("takes one supplier and frees the slot on dispose", () => {
    expect(hasDirectory()).toBe(false);
    supply({});
    expect(hasDirectory()).toBe(true);
    expect(supplyDirectory({ owner: "other", plugin: "other", report: () => {}, directory: { signIn: () => null, lookup: () => null } })).toEqual({ taken: "test" });
    disposeDirectory("other"); // not the owner: nothing changes
    expect(hasDirectory()).toBe(true);
    disposeDirectory("test");
    expect(hasDirectory()).toBe(false);
  });
});

describe("readDirectoryAnswer", () => {
  it("makes a user with role user, a lower-cased id and groups without doubles", () => {
    const id = randomUUID().toUpperCase();
    expect(readDirectoryAnswer({ id, name: " Pia ", groups: [STAFF, STAFF, ADMINS] })).toEqual({ kind: "user", id: id.toLowerCase(), name: "Pia", role: "user", groups: [STAFF, ADMINS] });
    expect(readDirectoryAnswer(null)).toEqual({ kind: "none" });
  });
  it("refuses what is not valid", () => {
    const bad: unknown[] = [
      { ...answer(), id: "not-a-uuid" },
      { ...answer(), extra: 1 },
      { ...answer(), groups: Array.from({ length: 1001 }, (_, i) => `g${i}`) },
      { ...answer(), groups: ["a\u0007b"] },
      { ...answer(), name: "  " },
      "text",
      undefined,
    ];
    for (const b of bad) expect(readDirectoryAnswer(b)).toEqual({ kind: "error" });
  });
});

describe("askDirectory", () => {
  it("is an error without a supplier", async () => {
    expect(await askDirectory({ kind: "lookup", id: randomUUID() })).toEqual({ kind: "error" });
  });
  it("gives a user for a valid answer and none for null", async () => {
    const a = answer();
    supply({ signIn: () => a, lookup: () => null });
    expect(await askDirectory({ kind: "sign-in", username: "pia", password: "pw-1" })).toMatchObject({ kind: "user", id: a.id, role: "user" });
    expect(await askDirectory({ kind: "lookup", id: a.id })).toEqual({ kind: "none" });
  });
  it("reports a bad answer once, and never its content", async () => {
    supply({ signIn: () => ({ id: "SECRET-TEXT" }) as never });
    for (let i = 0; i < 2; i++) expect(await askDirectory({ kind: "sign-in", username: "pia", password: "pw-1" })).toEqual({ kind: "error" });
    expect(reports).toEqual([DIRECTORY_BAD]);
  });
  it("turns a throw, also a synchronous one, into an error with a fixed reason", async () => {
    supply({
      signIn: () => {
        throw new Error("SECRET-TEXT");
      },
      lookup: () => Promise.reject(new Error("SECRET-TEXT")),
    });
    expect(await askDirectory({ kind: "sign-in", username: "pia", password: "pw-1" })).toEqual({ kind: "error" });
    expect(await askDirectory({ kind: "lookup", id: randomUUID() })).toEqual({ kind: "error" });
    expect(reports).toEqual([DIRECTORY_THREW]);
  });
  it("stops waiting after the limit and aborts the call", async () => {
    let signal: AbortSignal | undefined;
    supply({
      signIn: (_c, s) => {
        signal = s;
        return new Promise(() => {});
      },
    });
    vi.useFakeTimers();
    try {
      const asked = askDirectory({ kind: "sign-in", username: "pia", password: "pw-1" }, { timeoutMs: 20 });
      await vi.advanceTimersByTimeAsync(21);
      expect(await asked).toEqual({ kind: "error" });
    } finally {
      vi.useRealTimers();
    }
    expect(reports).toEqual([DIRECTORY_TIMEOUT]);
    expect(signal?.aborted).toBe(true);
  });
  it("refuses the ninth call while eight are waiting", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    supply({ lookup: async () => (await gate, null) });
    const eight = Array.from({ length: 8 }, () => askDirectory({ kind: "lookup", id: randomUUID() }));
    expect(await askDirectory({ kind: "lookup", id: randomUUID() })).toEqual({ kind: "error" });
    expect(reports).toEqual([DIRECTORY_BUSY]);
    release();
    expect((await Promise.all(eight)).every((r) => r.kind === "none")).toBe(true);
  });
  it("never calls the plugin for an empty password or an over-long user name, and freezes the credentials", async () => {
    const seen: unknown[] = [];
    supply({
      signIn: (c) => {
        seen.push(c);
        return null;
      },
    });
    expect(await askDirectory({ kind: "sign-in", username: "pia", password: "" })).toEqual({ kind: "none" });
    expect(await askDirectory({ kind: "sign-in", username: "p".repeat(257), password: "pw-1" })).toEqual({ kind: "none" });
    expect(await askDirectory({ kind: "sign-in", username: "", password: "pw-1" })).toEqual({ kind: "none" });
    expect(seen).toEqual([]);
    await askDirectory({ kind: "sign-in", username: "pia", password: "pw-1" });
    expect(seen).toHaveLength(1);
    expect(Object.isFrozen(seen[0])).toBe(true);
  });
});

describe("directorySignIn", () => {
  it("signs in with a matching row, as a provider record, and audits target directory", async () => {
    const a = answer({ groups: [STAFF] });
    supply({ signIn: () => a });
    const r = await directorySignIn("pia", "pw-1", undefined, rows(STAFF_ROW));
    expect(r.kind).toBe("ok");
    expect(getUser(a.id)).toMatchObject({ source: "provider", role: "user" });
    const audit = readFileSync(join(process.env.FACTORY_HOME!, "audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { action: string; by: string; target?: string });
    expect(audit.find((l) => l.action === "sign-in" && l.by === a.id)).toMatchObject({ target: "directory" });
  });
  it("gives no access without rows and without a matching row", async () => {
    const a = answer({ groups: [STAFF] });
    supply({ signIn: () => a });
    expect(await directorySignIn("pia", "pw-1", undefined, rows())).toEqual({ kind: "no-access", id: a.id });
    expect(await directorySignIn("pia", "pw-1", undefined, rows({ group: "CN=Other", role: "admin" }))).toEqual({ kind: "no-access", id: a.id });
  });
  it("makes an admin only through a row", async () => {
    const a = answer({ groups: [ADMINS] });
    supply({ signIn: () => a });
    const r = await directorySignIn("pia", "pw-1", undefined, rows(ADMIN_ROW));
    expect(r.kind === "ok" && r.user.role).toBe("admin");
  });
  it("never takes over a local account", async () => {
    const local = await createUser({ name: "Loc", email: "loc@example.invalid", password: "fake-test-value", role: "user" });
    supply({ signIn: () => answer({ id: local.id }) });
    expect(await directorySignIn("loc", "pw-1", undefined, rows(STAFF_ROW))).toEqual({ kind: "error" });
    expect(reports).toEqual([DIRECTORY_TAKEN]);
    expect(getUser(local.id)?.source).not.toBe("provider");
  });
  it("answers blocked for a blocked record", async () => {
    const a = answer();
    supply({ signIn: () => a });
    expect((await directorySignIn("pia", "pw-1", undefined, rows(STAFF_ROW))).kind).toBe("ok");
    await setStatus(a.id, "blocked");
    expect(await directorySignIn("pia", "pw-1", undefined, rows(STAFF_ROW))).toEqual({ kind: "blocked", id: a.id });
  });
  it("passes none and error on", async () => {
    supply({ signIn: () => null });
    expect(await directorySignIn("pia", "pw-1", undefined, rows(STAFF_ROW))).toEqual({ kind: "none" });
    disposeDirectory("test");
    supply({ signIn: () => Promise.reject(new Error("x")) });
    expect(await directorySignIn("pia", "pw-1", undefined, rows(STAFF_ROW))).toEqual({ kind: "error" });
  });
});

describe("recheckDirectorySession", () => {
  async function signedIn(a = answer(), groupRows = rows(STAFF_ROW)) {
    const r = await directorySignIn("pia", "pw-1", undefined, groupRows);
    if (r.kind !== "ok") throw new Error(r.kind);
    return { a, cur: { token: r.token, user: r.user } };
  }

  it("does not ask inside five minutes, and asks after", async () => {
    let lookups = 0;
    const a = answer();
    supply({ signIn: () => a, lookup: () => (lookups++, a) });
    const { cur } = await signedIn(a);
    expect(await recheckDirectorySession(cur, rows(STAFF_ROW), Date.now() + 1000)).toMatchObject({ kind: "ok" });
    expect(lookups).toBe(0);
    const later = Date.now() + DIRECTORY_RECHECK_MS + 1000;
    expect(await recheckDirectorySession(cur, rows(STAFF_ROW), later)).toMatchObject({ kind: "ok" });
    expect(lookups).toBe(1);
    expect(await recheckDirectorySession(cur, rows(STAFF_ROW), later + 1000)).toMatchObject({ kind: "ok" });
    expect(lookups).toBe(1);
  });

  it("refreshes the grants when the groups changed", async () => {
    let groups = [STAFF];
    const a = answer();
    supply({ signIn: () => a, lookup: () => ({ ...a, groups }) });
    const { cur } = await signedIn(a);
    groups = [STAFF, ADMINS];
    const r = await recheckDirectorySession(cur, rows(STAFF_ROW, ADMIN_ROW), Date.now() + DIRECTORY_RECHECK_MS + 1);
    expect(r.kind === "ok" && r.user.role).toBe("admin");
  });

  it("lets ten parallel rechecks share one lookup, and starts no second while one is in flight", async () => {
    let lookups = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const a = answer();
    supply({
      signIn: () => a,
      lookup: async () => {
        lookups++;
        await gate;
        return a;
      },
    });
    const { cur } = await signedIn(a);
    const later = Date.now() + DIRECTORY_RECHECK_MS + 1000;
    const ten = Array.from({ length: 10 }, () => recheckDirectorySession(cur, rows(STAFF_ROW), later));
    await Promise.resolve();
    const late = recheckDirectorySession(cur, rows(STAFF_ROW), later + 5);
    release();
    const all = await Promise.all([...ten, late]);
    expect(lookups).toBe(1);
    expect(all.every((r) => r.kind === "ok")).toBe(true);
  });

  it("revokes for null, another id and the last mapping removed, and keeps the session for an error", async () => {
    const a = answer();
    let next: () => DirectoryAnswer | null | Promise<DirectoryAnswer | null> = () => a;
    supply({ signIn: () => a, lookup: () => next() });
    let { cur } = await signedIn(a);
    const t = () => Date.now() + DIRECTORY_RECHECK_MS + 1000;

    next = () => Promise.reject(new Error("down"));
    expect(await recheckDirectorySession(cur, rows(STAFF_ROW), t())).toEqual({ kind: "error" });
    expect(findSession(cur.token)).toBeDefined();

    next = () => null;
    expect(await recheckDirectorySession(cur, rows(STAFF_ROW), t())).toEqual({ kind: "revoked" });
    expect(findSession(cur.token)).toBeUndefined();

    ({ cur } = await signedIn(a));
    next = () => answer({ id: randomUUID() });
    expect(await recheckDirectorySession(cur, rows(STAFF_ROW), t())).toEqual({ kind: "revoked" });
    expect(findSession(cur.token)).toBeUndefined();

    ({ cur } = await signedIn(a));
    next = () => a;
    expect(await recheckDirectorySession(cur, rows(), t())).toEqual({ kind: "revoked" });
    expect(readFileSync(join(process.env.FACTORY_HOME!, "sessions.json"), "utf8")).not.toContain(sessionId(cur.token));
  });
});
