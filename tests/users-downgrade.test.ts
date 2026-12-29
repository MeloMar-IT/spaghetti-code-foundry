import { chmodSync, createReadStream, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auditPath } from "../src/auth/audit.js";
import { userCommand, type UserIo } from "../src/auth/cli.js";
import { providerEmail, startProviderSession } from "../src/auth/provider-users.js";
import { intentsPath } from "../src/auth/role-pending.js";
import { addSessionLocked, readSessions } from "../src/auth/sessions.js";
import { withAuthLock } from "../src/auth/store.js";
import { setGrants } from "../src/auth/roles.js";
import { createServiceAccount, recordServiceUse } from "../src/auth/service-accounts.js";
import { ACCOUNT_FIELDS, readUsersFile, setJiraAccount, usersPath, writeUsersFileLocked, type User } from "../src/auth/users.js";
import { disposeWorkspaces, supplyWorkspaces } from "../src/workspaces/list.js";
import {
  NEWER_ACCOUNT_FIELDS, discardEntry, downgradeHint, downgradePath, prepareDowngrade, replayDowngradeAuditsLocked, undoDowngrade,
} from "../src/auth/users-downgrade.js";
import { exactItem, matchItem } from "../src/data/catalogue.js";
import { writeBundle } from "../src/data/bundle.js";
import { DEFAULT_SELECTION } from "../src/data/selection.js";
import { readTar } from "../src/data/tar.js";
import { usersDowngradeMarkPath } from "../src/auth/users-downgrade-mark.js";
import { OLD_ACCOUNT_FIELDS, OldUsersFileSchema } from "./fixtures/users-schema-2026-12-21.js";

// A write that fails on purpose: `fail.file` names the file (by its last path part) and `fail.nth` which write of it throws.
// `fail.append` n: the n-th audit line appended since `fail.appended` was reset throws (0 = never).
const fail = vi.hoisted(() => ({ file: "", nth: 0, seen: 0, append: 0, appended: 0 }));
vi.mock("../src/auth/store.js", async (orig) => {
  const real = await orig<typeof import("../src/auth/store.js")>();
  return {
    ...real,
    openAppendLocked: (path: string) => {
      const file = real.openAppendLocked(path);
      return {
        append: (line: string) => {
          if (fail.append && ++fail.appended === fail.append) throw new real.StoreError("cannot-write", path, "cannot be written (ENOSPC)");
          file.append(line);
        },
        close: () => file.close(),
      };
    },
    writeJsonFile: (path: string, data: unknown, before?: (tmp: string) => void) => {
      if (fail.file && path.endsWith(fail.file) && ++fail.seen === fail.nth) throw new real.StoreError("cannot-write", path, "cannot be written (ENOSPC)");
      real.writeJsonFile(path, data, before);
    },
  };
});

const ANN = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const CARL = "33333333-3333-4333-8333-333333333333";
const ADMIN = "99999999-9999-4999-8999-999999999999";
const PIA = "44444444-4444-4444-8444-444444444444";
const HASH = `scrypt$N=32768,r=8,p=3$${Buffer.alloc(16, 1).toString("base64")}$${Buffer.alloc(64, 2).toString("base64")}`;
const GRANT = { role: "user", workspace: "default" };

const person = (id: string, name: string, over: Record<string, unknown> = {}): User =>
  ({ id, name, email: `${name.toLowerCase()}@example.com`, role: "user", status: "active", passwordHash: HASH, created: "2026-01-01T00:00:00.000Z", lastSignIn: null, ...over }) as User;

let home: string;
let saved: string | undefined;

const put = (users: User[]) => withAuthLock(() => writeUsersFileLocked({ version: 1, users }));
const onDisk = (): { version: number; users: User[] } => JSON.parse(readFileSync(usersPath(), "utf8")) as { version: number; users: User[] };
const stored = (id: string) => onDisk().users.find((u) => u.id === id);
const auditLines = (): { action: string; userId?: string; target?: string; detail?: string }[] =>
  existsSync(auditPath()) ? readFileSync(auditPath(), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { action: string }) : [];
const standard = () => [
  person(ADMIN, "Admin", { role: "admin" }),
  person(ANN, "Ann", { grants: [GRANT] }),
  person(BOB, "Bob"),
  person(CARL, "Carl", { status: "blocked", grants: [GRANT] }),
  person(PIA, "Pia", { source: "provider", workspace: "default", passwordHash: undefined, groupAccess: { workspaces: ["default"] }, handGrants: [GRANT], grants: [GRANT] }),
];
/** An audit log that cannot be appended to (read-only), so a line stays pending. */
const lockAuditLog = () => {
  writeFileSync(auditPath(), "", { mode: 0o400 });
  chmodSync(auditPath(), 0o400);
};
/** Writes users.json the way the older version does (no check of the newer fields). */
const olderVersionWrites = (users: User[]) => writeFileSync(usersPath(), JSON.stringify({ version: 1, users }, null, 2));
const IDENTITY = "identity:\n  group_roles: []\n";

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "users-downgrade-"));
  process.env.FACTORY_HOME = home;
  fail.file = "";
  fail.nth = 0;
  fail.seen = 0;
  fail.append = 0;
  fail.appended = 0;
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

describe("the older reader", () => {
  it("rejects a file with a grant, and accepts it after the downgrade", () => {
    put(standard());
    expect(OldUsersFileSchema.safeParse(onDisk()).success).toBe(false);
    prepareDowngrade();
    expect(OldUsersFileSchema.safeParse(onDisk()).success).toBe(true);
  });

  it("rejects a group-managed account written by a provider sign-in, accepts it after the downgrade, and gets the fields back on undo (#1847)", () => {
    const pia = person(PIA, "Pia", { email: providerEmail(PIA), source: "provider", workspace: "default", passwordHash: undefined, grants: [GRANT] });
    put([pia]);
    const identity = { id: PIA, name: "Pia", role: "user" as const, workspace: "default", groups: { grants: [{ role: "user", workspace: "default" }], workspaces: ["default"] } };
    expect(startProviderSession(identity).kind).toBe("ok");
    expect(stored(PIA)).toMatchObject({ groupAccess: { workspaces: ["default"] }, handGrants: [GRANT] });
    expect(OldUsersFileSchema.safeParse(onDisk()).success).toBe(false);
    prepareDowngrade();
    expect(OldUsersFileSchema.safeParse(onDisk()).success).toBe(true);
    expect(startProviderSession(identity)).toEqual({ kind: "blocked" });
    undoDowngrade();
    expect(stored(PIA)).toMatchObject({ groupAccess: { workspaces: ["default"] }, handGrants: [GRANT] });
  });

  it("knows every account field the current schema has, except the newer fields (guard)", () => {
    const newer = ACCOUNT_FIELDS.filter((k) => !OLD_ACCOUNT_FIELDS.includes(k));
    expect([...newer].sort((a, b) => (a < b ? -1 : 1))).toEqual([...NEWER_ACCOUNT_FIELDS].sort((a, b) => (a < b ? -1 : 1)));
  });
});

describe("prepareDowngrade", () => {
  it("blocks active person accounts with the fields, keeps the rest, and ends their sessions", () => {
    put(standard());
    withAuthLock(() => {
      addSessionLocked(ANN);
      addSessionLocked(BOB);
    });
    const r = prepareDowngrade();
    expect(r.blocked.map((a) => a.email).sort((a, b) => (a < b ? -1 : 1))).toEqual(["ann@example.com", "pia@example.com"]);
    expect(r.stripped).toHaveLength(3);
    expect(stored(ANN)).toMatchObject({ status: "blocked" });
    expect(stored(PIA)).toMatchObject({ status: "blocked" });
    expect(stored(CARL)?.status).toBe("blocked");
    expect(stored(BOB)?.status).toBe("active");
    expect(stored(ADMIN)?.status).toBe("active");
    for (const u of onDisk().users) for (const k of NEWER_ACCOUNT_FIELDS) expect(u).not.toHaveProperty(k);
    expect(readSessions().map((s) => s.userId)).toEqual([BOB]);
  });

  it("takes the SCIM state of a provider account out, blocks it, and gives the state back on undo (#1709)", () => {
    const change = "66666666-6666-4666-8666-666666666666";
    put([person(ADMIN, "Admin", { role: "admin" }), person(PIA, "Pia", { source: "provider", workspace: "default", passwordHash: undefined, scim: { change } })]);
    expect(OldUsersFileSchema.safeParse(onDisk()).success).toBe(false);
    const r = prepareDowngrade();
    expect(r.blocked.map((a) => a.id)).toEqual([PIA]);
    expect(OldUsersFileSchema.safeParse(onDisk()).success).toBe(true);
    expect(stored(PIA)).not.toHaveProperty("scim");
    undoDowngrade();
    expect(stored(PIA)).toMatchObject({ status: "blocked", scim: { change } });
  });

  it("keeps the removed fields in the sidecar and no secret", () => {
    put(standard());
    prepareDowngrade();
    const text = readFileSync(downgradePath(), "utf8");
    expect(text).not.toContain("scrypt$");
    expect(text).not.toContain("passwordHash");
    const side = JSON.parse(text) as { entries: { id: string; grants?: unknown; groupAccess?: unknown; handGrants?: unknown; blocked: boolean }[]; pendingAudit: unknown[] };
    expect(side.entries.find((e) => e.id === ANN)).toEqual({ id: ANN, grants: [GRANT], blocked: true });
    expect(side.entries.find((e) => e.id === CARL)).toEqual({ id: CARL, grants: [GRANT], blocked: false });
    expect(side.entries.find((e) => e.id === PIA)).toEqual({ id: PIA, grants: [GRANT], groupAccess: { workspaces: ["default"] }, handGrants: [GRANT], blocked: true });
    expect(side.pendingAudit).toEqual([]);
    expect(statSync(downgradePath()).mode & 0o777).toBe(0o600);
  });

  it("writes block and grant-change audit lines", () => {
    put(standard());
    prepareDowngrade();
    const lines = auditLines();
    expect(lines.filter((l) => l.action === "block").map((l) => l.userId).sort((a, b) => ((a ?? "") < (b ?? "") ? -1 : 1))).toEqual([ANN, PIA]);
    const changes = lines.filter((l) => l.action === "grant-change");
    expect(changes).toHaveLength(3);
    expect(changes.every((l) => l.detail === "none (prepared for an older version)")).toBe(true);
  });

  it("writes nothing when no account has the fields", () => {
    put([person(ADMIN, "Admin", { role: "admin" }), person(BOB, "Bob")]);
    const before = readFileSync(usersPath(), "utf8");
    expect(prepareDowngrade()).toEqual({ stripped: [], blocked: [] });
    expect(readFileSync(usersPath(), "utf8")).toBe(before);
    expect(existsSync(downgradePath())).toBe(false);
  });

  it("refuses a second run, and changes nothing", () => {
    put(standard());
    prepareDowngrade();
    const before = readFileSync(usersPath(), "utf8");
    expect(() => prepareDowngrade()).toThrow(/downgrade-undo/);
    expect(readFileSync(usersPath(), "utf8")).toBe(before);
  });

  it("refuses while a role or grant audit line is pending", () => {
    put(standard());
    const intent = { id: "55555555-5555-4555-8555-555555555555", by: "cli", time: "2026-01-01T00:00:00.000Z", action: "grant-change", target: ANN, expect: { userId: ANN, grants: [GRANT] }, committed: true };
    writeFileSync(intentsPath(), JSON.stringify({ version: 1, intents: [intent] }));
    lockAuditLog(); // the audit log cannot be written, so the line stays pending
    const before = readFileSync(usersPath(), "utf8");
    expect(() => prepareDowngrade()).toThrow(/audit line/);
    expect(readFileSync(usersPath(), "utf8")).toBe(before);
    expect(existsSync(downgradePath())).toBe(false);
  });

  it("refuses while the config has an identity section", () => {
    put(standard());
    writeFileSync(join(home, "config.yaml"), IDENTITY);
    const before = readFileSync(usersPath(), "utf8");
    expect(() => prepareDowngrade()).toThrow(/identity/);
    expect(readFileSync(usersPath(), "utf8")).toBe(before);
    expect(existsSync(downgradePath())).toBe(false);
  });
});

describe("undoDowngrade", () => {
  it("gives back the original file, keeps the accounts blocked and removes the sidecar", () => {
    const original = standard();
    put(original);
    const before = onDisk();
    prepareDowngrade();
    const r = undoDowngrade();
    // the same file, except that the two accounts the downgrade blocked stay blocked (undo never unblocks)
    expect(onDisk()).toEqual({ ...before, users: before.users.map((u) => (u.id === ANN || u.id === PIA ? { ...u, status: "blocked" } : u)) });
    expect(r.restored).toHaveLength(3);
    expect(r.stillBlocked.map((a) => a.id).sort((a, b) => (a < b ? -1 : 1))).toEqual([ANN, PIA]);
    expect(r.skipped).toEqual([]);
    expect(stored(ANN)?.status).toBe("blocked");
    expect(existsSync(downgradePath())).toBe(false);
    const restoredLines = auditLines().filter((l) => l.action === "grant-change" && l.detail !== "none (prepared for an older version)");
    expect(restoredLines.map((l) => l.target).sort((a, b) => ((a ?? "") < (b ?? "") ? -1 : 1))).toEqual([ANN, CARL, PIA]);
    expect(restoredLines.find((l) => l.target === ANN)?.detail).toBe("user@workspace:default");
  });

  it("restores an account that was changed on the older version, and keeps it blocked", () => {
    put(standard());
    prepareDowngrade();
    put(onDisk().users.map((u) => (u.id === ANN ? { ...u, name: "Ann Renamed" } : u)));
    const r = undoDowngrade();
    expect(r.restored.map((a) => a.id)).toContain(ANN);
    expect(stored(ANN)).toMatchObject({ name: "Ann Renamed", status: "blocked", grants: [GRANT] });
  });

  it("skips a deleted account, an account made admin, and an account with fields again, and keeps their entries", () => {
    put(standard());
    prepareDowngrade();
    const NEW_GRANT = { role: "user", workspace: "other" };
    // written as the older version would: the newer writers are refused while the downgrade is prepared
    olderVersionWrites(
      onDisk()
        .users.filter((u) => u.id !== ANN)
        .map((u) => (u.id === BOB ? u : u.id === CARL ? { ...u, role: "admin" as const } : u.id === PIA ? { ...u, source: undefined, workspace: undefined, grants: [NEW_GRANT] } : u)),
    );
    const r = undoDowngrade();
    expect(r.skipped.map((s) => s.id).sort((a, b) => (a < b ? -1 : 1))).toEqual([ANN, CARL, PIA]);
    expect(r.restored).toEqual([]);
    const side = JSON.parse(readFileSync(downgradePath(), "utf8")) as { entries: { id: string }[] };
    expect(side.entries.map((e) => e.id).sort((a, b) => (a < b ? -1 : 1))).toEqual([ANN, CARL, PIA]);
    expect(stored(PIA)?.grants).toEqual([NEW_GRANT]);
  });

  it("discards one entry with an audit line", () => {
    put(standard());
    prepareDowngrade();
    put(onDisk().users.filter((u) => u.id !== ANN));
    undoDowngrade();
    expect(JSON.parse(readFileSync(downgradePath(), "utf8")).entries.map((e: { id: string }) => e.id)).toEqual([ANN]);
    discardEntry(ANN);
    expect(existsSync(downgradePath())).toBe(false); // the last entry is gone, so is the sidecar
    expect(auditLines().some((l) => l.action === "grant-change" && l.target === ANN && l.detail === "discarded (downgrade-undo)")).toBe(true);
    expect(() => discardEntry(ANN)).toThrow(/no downgrade/);
  });

  it("does nothing without a sidecar", () => {
    put(standard());
    const before = readFileSync(usersPath(), "utf8");
    expect(undoDowngrade().none).toBe(true);
    expect(readFileSync(usersPath(), "utf8")).toBe(before);
  });
});

describe("interruptions", () => {
  it.each([["users-downgrade.json", 1], ["sessions.json", 1], ["users.json", 1], ["users-downgrade.json", 2]])("a failed write of %s (#%i) in a prepare is finished by undo and a new prepare", (file, nth) => {
    put(standard());
    withAuthLock(() => addSessionLocked(ANN));
    const before = onDisk();
    fail.file = file;
    fail.nth = nth;
    fail.seen = 0;
    expect(() => prepareDowngrade()).toThrow();
    fail.file = "";
    // whatever state was left: undo brings the original grants back, and a new prepare works again
    const stateOk = (): boolean => {
      const u = onDisk().users;
      return u.every((x) => before.users.find((b) => b.id === x.id)?.grants === undefined || x.grants !== undefined || existsSync(downgradePath()));
    };
    expect(stateOk()).toBe(true);
    if (existsSync(downgradePath())) undoDowngrade();
    expect(onDisk().users.map((u) => u.grants)).toEqual(before.users.map((u) => u.grants));
    expect(existsSync(downgradePath())).toBe(false);
    prepareDowngrade();
    expect(OldUsersFileSchema.safeParse(onDisk()).success).toBe(true);
  });

  it("keeps the audit lines of a prepare when the log cannot be written, and writes them at the next start", () => {
    put(standard());
    lockAuditLog(); // appending fails
    expect(() => prepareDowngrade()).toThrow();
    // the downgrade itself was made
    expect(OldUsersFileSchema.safeParse(onDisk()).success).toBe(true);
    const side = JSON.parse(readFileSync(downgradePath(), "utf8")) as { pendingAudit: unknown[] };
    expect(side.pendingAudit).toHaveLength(5);
    expect(withAuthLock(() => replayDowngradeAuditsLocked())).toBe(5);
    chmodSync(auditPath(), 0o600);
    expect(withAuthLock(() => replayDowngradeAuditsLocked())).toBe(0);
    expect(auditLines().filter((l) => l.action === "block")).toHaveLength(2);
    expect(auditLines().filter((l) => l.action === "grant-change")).toHaveLength(3);
  });

  it("drops a pending line whose step never happened", () => {
    put(standard());
    fail.file = "users.json";
    fail.nth = 1;
    expect(() => prepareDowngrade()).toThrow();
    fail.file = "";
    expect(withAuthLock(() => replayDowngradeAuditsLocked())).toBe(0);
    expect(auditLines()).toEqual([]);
    undoDowngrade();
    expect(existsSync(downgradePath())).toBe(false);
  });

  it.each([["users.json", 1], ["users-downgrade.json", 1]])("a failed write of %s (#%i) in an undo loses no grant, and a re-run finishes", (file, nth) => {
    put(standard());
    prepareDowngrade();
    const afterPrepare = onDisk();
    fail.file = file;
    fail.nth = nth;
    fail.seen = 0;
    expect(() => undoDowngrade()).toThrow();
    fail.file = "";
    const r = undoDowngrade();
    expect(r.none).toBe(false);
    expect(r.skipped).toEqual([]);
    expect(onDisk().users.filter((u) => u.grants !== undefined).map((u) => u.id).sort((a, b) => (a < b ? -1 : 1))).toEqual([ANN, CARL, PIA]);
    expect(afterPrepare.users.some((u) => u.grants !== undefined)).toBe(false);
    expect(existsSync(downgradePath())).toBe(false);
  });
});

describe("audit lines that cannot be written yet", () => {
  const PREPARED = "none (prepared for an older version)";
  const auditEntries = () =>
    readFileSync(auditPath(), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { time: string; by: string; action: string; userId?: string; target?: string; detail?: string });

  it("undo is refused while a line of the prepare is owed, and then writes every line once", () => {
    put(standard());
    lockAuditLog();
    expect(() => prepareDowngrade()).toThrow();
    expect(stored(ANN)?.grants).toBeUndefined(); // the prepare itself happened
    expect(() => undoDowngrade()).toThrow(/still pending/);
    expect(stored(ANN)?.grants).toBeUndefined(); // undo restored nothing
    expect(existsSync(downgradePath())).toBe(true);
    chmodSync(auditPath(), 0o600);
    const r = undoDowngrade();
    expect(r.restored).toHaveLength(3);
    const lines = auditEntries();
    expect(lines.filter((l) => l.action === "block").map((l) => l.userId).sort((a, b) => ((a ?? "") < (b ?? "") ? -1 : 1))).toEqual([ANN, PIA].sort());
    expect(lines.filter((l) => l.detail === PREPARED)).toHaveLength(3);
    expect(lines.filter((l) => l.action === "grant-change" && l.detail !== PREPARED)).toHaveLength(3);
  });

  it("a committed line is written even after the account changed (an unblock while the log was down)", () => {
    put(standard());
    lockAuditLog();
    expect(() => prepareDowngrade()).toThrow();
    put(onDisk().users.map((u) => (u.id === ANN ? { ...u, status: "active" as const } : u)));
    chmodSync(auditPath(), 0o600);
    undoDowngrade();
    expect(auditEntries().filter((l) => l.action === "block" && l.userId === ANN)).toHaveLength(1);
  });

  it("a line already in the audit log is not written again when the sidecar still lists it", () => {
    put(standard());
    prepareDowngrade();
    const before = readFileSync(auditPath(), "utf8");
    // the state of a stop after the lines were written and before the sidecar was cleared
    const pending = auditEntries()
      .filter((e) => e.action === "block" || e.detail === PREPARED)
      .map((e) =>
        e.action === "block"
          ? { by: e.by, time: e.time, expect: "blocked", event: { action: "block", userId: e.userId } }
          : { by: e.by, time: e.time, expect: "stripped", event: { action: "grant-change", result: "ok", target: e.target, detail: e.detail } },
      );
    expect(pending).toHaveLength(5);
    writeFileSync(downgradePath(), JSON.stringify({ version: 1, prepared: new Date(0).toISOString(), committed: true, entries: [], pendingAudit: pending }));
    expect(withAuthLock(() => replayDowngradeAuditsLocked())).toBe(0);
    expect(existsSync(downgradePath())).toBe(false);
    expect(readFileSync(auditPath(), "utf8")).toBe(before);
  });

  it("a newer grant write is refused while the downgrade is prepared, and the older version can still read users.json", () => {
    supplyWorkspaces({ owner: "test", plugin: "test", store: { list: () => [{ id: "default", name: "Default", members: [] }] }, report: () => {} });
    try {
      put(standard());
      prepareDowngrade();
      expect(() => setGrants(BOB, [GRANT], { by: "cli" })).toThrow(/downgrade-undo/);
      expect(stored(BOB)?.grants).toBeUndefined();
      expect(OldUsersFileSchema.safeParse(onDisk()).success).toBe(true);
    } finally {
      disposeWorkspaces("test");
    }
  });
});

describe("compatibility mode and replay (#1958)", () => {
  const PREPARED = "none (prepared for an older version)";
  const sidecarIds = (): string[] => (JSON.parse(readFileSync(downgradePath(), "utf8")) as { entries: { id: string }[] }).entries.map((e) => e.id);
  const withWorkspaces = (run: () => void) => {
    supplyWorkspaces({ owner: "test", plugin: "test", store: { list: () => [{ id: "default", name: "Default", members: [] }] }, report: () => {} });
    try {
      run();
    } finally {
      disposeWorkspaces("test");
    }
  };
  /** The lines an undo wrote for one account (not the prepare line, and not the "none" of a hand change). */
  const restoredLines = (id: string) => auditLines().filter((l) => l.action === "grant-change" && l.target === id && l.detail !== PREPARED && l.detail !== "none");

  it("a partial undo ends the compatibility mode: a service request writes its time of use", () => {
    put(standard());
    const svc = createServiceAccount({ name: "Robot", scope: ["GET runs"] }).account.id;
    prepareDowngrade();
    olderVersionWrites(onDisk().users.filter((u) => u.id !== ANN));
    expect(undoDowngrade().skipped.map((s) => s.id)).toEqual([ANN]);
    expect(recordServiceUse(svc, { result: "ok", target: "GET runs" }, { touch: true })).toBe(true);
    expect((stored(svc) as unknown as { token: { used?: string } }).token.used).toBeDefined();
    expect(sidecarIds()).toEqual([ANN]);
  });

  it("after a partial undo, setGrants on another account and a Jira mapping work", () => {
    withWorkspaces(() => {
      put(standard());
      prepareDowngrade();
      olderVersionWrites(onDisk().users.filter((u) => u.id !== ANN));
      undoDowngrade();
      setGrants(BOB, [GRANT], { by: "cli" });
      expect(stored(BOB)?.grants).toEqual([GRANT]);
      setJiraAccount(BOB, "557058:abc-1", { by: ADMIN });
      expect(stored(BOB)?.jiraAccountId).toBe("557058:abc-1");
      expect(sidecarIds()).toEqual([ANN]);
    });
  });

  it("an undo that restored nothing keeps the compatibility mode until the entries are discarded", () => {
    withWorkspaces(() => {
      put(standard());
      prepareDowngrade();
      olderVersionWrites(onDisk().users.filter((u) => ![ANN, CARL, PIA].includes(u.id)));
      expect(undoDowngrade().skipped).toHaveLength(3);
      expect(() => setGrants(BOB, [GRANT], { by: "cli" })).toThrow(/downgrade-undo/);
      expect(() => setJiraAccount(BOB, "557058:abc-1", { by: ADMIN })).toThrow(expect.objectContaining({ code: "changed" }));
      expect(OldUsersFileSchema.safeParse(onDisk()).success).toBe(true);
      for (const id of [ANN, CARL, PIA]) discardEntry(id);
      setGrants(BOB, [GRANT], { by: "cli" });
      expect(stored(BOB)?.grants).toEqual([GRANT]);
    });
  });

  it("right after prepare, a write that adds a grant or a pending Jira mark is refused", () => {
    put(standard());
    prepareDowngrade();
    const users = onDisk().users;
    expect(() => withAuthLock(() => writeUsersFileLocked({ version: 1, users: users.map((u) => (u.id === BOB ? { ...u, grants: [GRANT] } : u)) }))).toThrow(/downgrade-undo/);
    expect(() => withAuthLock(() => writeUsersFileLocked({ version: 1, users, pendingJiraAudit: { by: "cli", time: new Date().toISOString(), userId: BOB } }))).toThrow(/downgrade-undo/);
    expect(OldUsersFileSchema.safeParse(onDisk()).success).toBe(true);
  });

  it("a failed 3rd append of a prepare: the replay leaves every line in the log once", () => {
    put(standard());
    fail.append = 3;
    expect(() => prepareDowngrade()).toThrow();
    fail.append = 0;
    expect(withAuthLock(() => replayDowngradeAuditsLocked())).toBe(0);
    expect(auditLines().filter((l) => l.action === "block")).toHaveLength(2);
    expect(auditLines().filter((l) => l.action === "grant-change" && l.detail === PREPARED)).toHaveLength(3);
    expect(sidecarIds()).toHaveLength(3);
  });

  it("a stop after the lines and before the sidecar is settled writes nothing twice", () => {
    put(standard());
    fail.file = "users-downgrade.json";
    fail.nth = 3;
    expect(() => prepareDowngrade()).toThrow();
    fail.file = "";
    withAuthLock(() => replayDowngradeAuditsLocked());
    undoDowngrade();
    expect(auditLines().filter((l) => l.action === "block")).toHaveLength(2);
    expect(auditLines().filter((l) => l.detail === PREPARED)).toHaveLength(3);
    for (const id of [ANN, CARL, PIA]) expect(restoredLines(id)).toHaveLength(1);
    expect(existsSync(downgradePath())).toBe(false);
  });

  it("a failed append of an undo line: service writes work at once, and a second undo writes each line once", () => {
    put(standard());
    const svc = createServiceAccount({ name: "Robot", scope: ["GET runs"] }).account.id;
    prepareDowngrade();
    fail.append = 2;
    fail.appended = 0;
    expect(() => undoDowngrade()).toThrow();
    fail.append = 0;
    expect(recordServiceUse(svc, { result: "ok", target: "GET runs" }, { touch: true })).toBe(true);
    expect(onDisk().users.filter((u) => u.grants !== undefined)).toHaveLength(3);
    undoDowngrade();
    for (const id of [ANN, CARL, PIA]) expect(restoredLines(id)).toHaveLength(1);
    expect(existsSync(downgradePath())).toBe(false);
  });

  it("a failed committed save of the sidecar: account writes are refused, and a retried undo does not restore a removed grant", () => {
    withWorkspaces(() => {
      put(standard());
      prepareDowngrade();
      // the 2nd sidecar write of an undo is the committed save (the 1st is the uncommitted one)
      fail.file = "users-downgrade.json";
      fail.nth = 2;
      fail.seen = 0;
      expect(() => undoDowngrade()).toThrow();
      fail.file = "";
      expect(stored(ANN)?.grants).toEqual([GRANT]); // users.json was written
      expect(() => setGrants(ANN, [], { by: "cli" })).toThrow(/downgrade-undo/);
      expect(stored(ANN)?.grants).toEqual([GRANT]);
      undoDowngrade();
      expect(stored(ANN)?.grants).toEqual([GRANT]);
      expect(restoredLines(ANN)).toHaveLength(1);
      expect(existsSync(downgradePath())).toBe(false);
    });
  });

  it("after a failed committed save, discarding another entry does not lift the guard: a removed grant is not restored", () => {
    withWorkspaces(() => {
      put(standard());
      prepareDowngrade();
      olderVersionWrites(onDisk().users.filter((u) => u.id !== CARL)); // CARL is deleted: its entry is skipped
      fail.file = "users-downgrade.json";
      fail.nth = 2;
      fail.seen = 0;
      expect(() => undoDowngrade()).toThrow();
      fail.file = "";
      expect(() => discardEntry(CARL)).toThrow(/downgrade-undo/);
      expect(() => setGrants(ANN, [], { by: "cli" })).toThrow(/downgrade-undo/);
      expect(stored(ANN)?.grants).toEqual([GRANT]);
      undoDowngrade();
      expect(stored(ANN)?.grants).toEqual([GRANT]);
      expect(restoredLines(ANN)).toHaveLength(1);
      expect(sidecarIds()).toEqual([CARL]);
      discardEntry(CARL); // once undo has committed, the discard works
      expect(existsSync(downgradePath())).toBe(false);
    });
  });

  it("a restored grant removed after a failed undo stays removed", () => {
    withWorkspaces(() => {
      put(standard());
      prepareDowngrade();
      fail.append = 2;
      fail.appended = 0;
      expect(() => undoDowngrade()).toThrow();
      fail.append = 0;
      setGrants(ANN, [], { by: "cli" });
      expect(stored(ANN)?.grants ?? []).toEqual([]);
      undoDowngrade();
      expect(stored(ANN)?.grants ?? []).toEqual([]);
      expect(restoredLines(ANN)).toHaveLength(1);
      expect(existsSync(downgradePath())).toBe(false);
    });
  });

  it("the hint names the kept entries and --discard after a partial undo", () => {
    put(standard());
    prepareDowngrade();
    olderVersionWrites(onDisk().users.filter((u) => u.id !== ANN));
    undoDowngrade();
    const hint = downgradeHint() ?? "";
    expect(hint).toContain("--discard");
    expect(hint).toContain("1 entry");
    expect(hint).not.toContain("prepared for an older version");
  });
});

describe("the undo mark (#2060)", () => {
  const sidecarIds = (): string[] => (JSON.parse(readFileSync(downgradePath(), "utf8")) as { entries: { id: string }[] }).entries.map((e) => e.id);
  const withWorkspaces = (run: () => void) => {
    supplyWorkspaces({ owner: "test", plugin: "test", store: { list: () => [{ id: "default", name: "Default", members: [] }] }, report: () => {} });
    try {
      run();
    } finally {
      disposeWorkspaces("test");
    }
  };
  const two = () => [person(ADMIN, "Admin", { role: "admin" }), person(ANN, "Ann", { grants: [GRANT] }), person(BOB, "Bob", { grants: [GRANT] })];
  /** Prepare, delete Ann the way the older version would, undo: Bob is restored and Ann's entry is kept. */
  const partialUndo = () => {
    put(two());
    prepareDowngrade();
    olderVersionWrites(onDisk().users.filter((u) => u.id !== ANN));
    const r = undoDowngrade();
    expect(r.restored.map((x) => x.id)).toEqual([BOB]);
    expect(r.skipped.map((x) => x.id)).toEqual([ANN]);
  };

  it("removing the last newer field after a partial undo keeps the mode off, and the sidecar keeps its format", () => {
    withWorkspaces(() => {
      partialUndo();
      expect(Object.keys(JSON.parse(readFileSync(downgradePath(), "utf8")) as object).sort()).toEqual(["committed", "entries", "pendingAudit", "prepared", "version"]);
      expect(existsSync(usersDowngradeMarkPath())).toBe(true);
      setGrants(BOB, [], { by: "cli" });
      expect(stored(BOB)?.grants).toBeUndefined();
      setGrants(BOB, [GRANT], { by: "cli" });
      expect(stored(BOB)?.grants).toEqual([GRANT]);
      setGrants(BOB, [], { by: "cli" });
      setJiraAccount(BOB, "557058:abc-1", { by: ADMIN });
      expect(stored(BOB)?.jiraAccountId).toBe("557058:abc-1");
      expect(sidecarIds()).toEqual([ANN]);
      setJiraAccount(BOB, null, { by: ADMIN });
      const hint = downgradeHint() ?? "";
      expect(hint).toContain("--discard");
      expect(hint).toContain("1 entry");
      expect(hint).not.toContain("prepared for an older version");
    });
  });

  it("a failed mark write stops the undo: account writes stay refused until a second undo", () => {
    withWorkspaces(() => {
      put(two());
      prepareDowngrade();
      olderVersionWrites(onDisk().users.filter((u) => u.id !== ANN));
      fail.file = "users-downgrade-undone.json";
      fail.nth = 1;
      fail.seen = 0;
      expect(() => undoDowngrade()).toThrow();
      fail.file = "";
      expect(stored(BOB)?.grants).toEqual([GRANT]);
      expect(existsSync(usersDowngradeMarkPath())).toBe(false);
      expect(() => setGrants(BOB, [], { by: "cli" })).toThrow(/downgrade-undo/);
      undoDowngrade();
      expect(existsSync(usersDowngradeMarkPath())).toBe(true);
      setGrants(BOB, [], { by: "cli" });
      setGrants(BOB, [GRANT], { by: "cli" });
      expect(stored(BOB)?.grants).toEqual([GRANT]);
    });
  });

  it("a sidecar from before the mark gets it at the write that removes the last newer field; a failed mark write keeps the field", () => {
    withWorkspaces(() => {
      partialUndo();
      rmSync(usersDowngradeMarkPath());
      fail.file = "users-downgrade-undone.json";
      fail.nth = 1;
      fail.seen = 0;
      expect(() => setGrants(BOB, [], { by: "cli" })).toThrow();
      fail.file = "";
      expect(stored(BOB)?.grants).toEqual([GRANT]);
      setGrants(BOB, [], { by: "cli" });
      expect(existsSync(usersDowngradeMarkPath())).toBe(true);
      setGrants(BOB, [GRANT], { by: "cli" });
      expect(stored(BOB)?.grants).toEqual([GRANT]);
    });
  });

  it("a stale or damaged mark does not end the mode after a prepare", () => {
    withWorkspaces(() => {
      for (const text of [JSON.stringify({ version: 1, prepared: "2000-01-01T00:00:00.000Z" }), "not json"]) {
        put(two());
        prepareDowngrade();
        writeFileSync(usersDowngradeMarkPath(), text);
        expect(() => setGrants(BOB, [GRANT], { by: "cli" })).toThrow(/downgrade-undo/);
        expect(OldUsersFileSchema.safeParse(onDisk()).success).toBe(true);
        undoDowngrade();
        for (const id of [ANN, BOB]) setGrants(id, [], { by: "cli" });
        rmSync(usersDowngradeMarkPath(), { force: true });
      }
    });
  });

  it("discarding the last entry removes the sidecar and the mark; the next prepare starts without a mark", () => {
    withWorkspaces(() => {
      partialUndo();
      discardEntry(ANN);
      expect(existsSync(downgradePath())).toBe(false);
      expect(existsSync(usersDowngradeMarkPath())).toBe(false);
      setGrants(BOB, [GRANT], { by: "cli" });
      prepareDowngrade();
      expect(existsSync(usersDowngradeMarkPath())).toBe(false);
      expect(() => setGrants(BOB, [GRANT], { by: "cli" })).toThrow(/downgrade-undo/);
    });
  });

  it("an undo that restored nothing writes no mark", () => {
    put(two());
    prepareDowngrade();
    olderVersionWrites(onDisk().users.filter((u) => u.role === "admin"));
    expect(undoDowngrade().skipped).toHaveLength(2);
    expect(existsSync(usersDowngradeMarkPath())).toBe(false);
  });

  it("the catalogue lists the mark as essential, and a bundle without state includes it", async () => {
    expect(exactItem("users-downgrade-undone.json", "file")?.kind).toBe("essential");
    withWorkspaces(() => partialUndo());
    const outDir = mkdtempSync(join(tmpdir(), "users-downgrade-mark-out-"));
    const paths: string[] = [];
    try {
      const out = join(outDir, "bundle.tar");
      await writeBundle({ home, out, selection: { ...DEFAULT_SELECTION, state: false }, stateIncluded: false, now: Date.now(), foundry: { version: "1", commit: null }, host: "box" });
      for await (const m of readTar(createReadStream(out), { keep: () => true })) paths.push(m.path);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
    expect(paths).toContain("data/users-downgrade-undone.json");
  });
});

describe("downgradeHint", () => {
  it("is undefined without a sidecar and names the command with one", () => {
    put(standard());
    expect(downgradeHint()).toBeUndefined();
    prepareDowngrade();
    expect(downgradeHint()).toContain("scf user downgrade-undo");
    writeFileSync(downgradePath(), "not json");
    expect(downgradeHint()).toContain("scf user downgrade-undo");
  });
});

describe("the data catalogue", () => {
  it("lists the sidecar as essential, and a bundle without state still includes it", async () => {
    expect(exactItem("users-downgrade.json", "file")?.kind).toBe("essential");
    expect(matchItem("users-downgrade.json", "file")?.kind).toBe("essential");
    put(standard());
    prepareDowngrade();
    const outDir = mkdtempSync(join(tmpdir(), "users-downgrade-out-"));
    const out = join(outDir, "bundle.tar");
    await writeBundle({ home, out, selection: { ...DEFAULT_SELECTION, state: false }, stateIncluded: false, now: Date.now(), foundry: { version: "1", commit: null }, host: "box" });
    const paths: string[] = [];
    for await (const m of readTar(createReadStream(out), { keep: () => true })) paths.push(m.path);
    rmSync(outDir, { recursive: true, force: true });
    expect(paths).toContain("data/users-downgrade.json");
  });
});

describe("scf user downgrade and downgrade-undo", () => {
  const io = (): { io: UserIo; lines: string[] } => {
    const lines: string[] = [];
    return { lines, io: { isTTY: false, ask: () => Promise.reject(new Error("no")), askHidden: () => Promise.reject(new Error("no")), readStdinLine: () => Promise.resolve(undefined), out: (l) => void lines.push(l) } };
  };

  it("prints the blocked e-mail addresses and the warning, then the restored and still blocked ones", async () => {
    put(standard());
    const a = io();
    expect(await userCommand({ positionals: ["downgrade"], values: {} }, a.io)).toBe(0);
    expect(a.lines).toContain("blocked ann@example.com");
    expect(a.lines.join("\n")).toContain("Do not unblock");
    const b = io();
    expect(await userCommand({ positionals: ["downgrade-undo"], values: {} }, b.io)).toBe(1);
    expect(b.lines).toContain("restored the grants of ann@example.com");
    expect(b.lines).toContain("  scf user unblock ann@example.com");
    const c = io();
    expect(await userCommand({ positionals: ["downgrade-undo"], values: {} }, c.io)).toBe(0);
    expect(c.lines.join("\n")).toContain("nothing to undo");
  });

  it("refuses operands and options that are not defined", async () => {
    await expect(userCommand({ positionals: ["downgrade", "x"], values: {} }, io().io)).rejects.toThrow(/takes no operands/);
    await expect(userCommand({ positionals: ["downgrade"], values: { discard: "x" } }, io().io)).rejects.toThrow(/unexpected option --discard/);
    await expect(userCommand({ positionals: ["downgrade-undo"], values: { name: "x" } }, io().io)).rejects.toThrow(/unexpected option --name/);
  });

  it("discards an entry with --discard", async () => {
    put(standard());
    prepareDowngrade();
    put(onDisk().users.filter((u) => u.id !== ANN));
    const a = io();
    expect(await userCommand({ positionals: ["downgrade-undo"], values: { discard: ANN } }, a.io)).toBe(0);
    expect(a.lines.join("\n")).toContain(ANN);
    expect(auditLines().some((l) => l.detail === "discarded (downgrade-undo)")).toBe(true);
  });
});

it("reads the file back through the store", () => {
  put(standard());
  expect(readUsersFile().users).toHaveLength(5);
});
