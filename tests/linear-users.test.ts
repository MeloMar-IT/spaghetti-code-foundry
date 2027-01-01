// Linear user mapping (#2100): the store functions and the two routes, called as functions. One test starts a real server for the start-up replay.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auditPath } from "../src/auth/audit.js";
import { createServiceAccount } from "../src/auth/service-accounts.js";
import {
  UserError, createUserWithLink, getUser, listLinearUsers, listUsers, replayJiraAccountAudit, setJiraAccount, setLinearUser, setStatus, updateUser, userByLinearUser, usersPath, type User,
} from "../src/auth/users.js";
import { StoreError } from "../src/auth/store.js";
import { NEWER_ACCOUNT_FIELDS, prepareDowngrade, undoDowngrade } from "../src/auth/users-downgrade.js";
import { OldUsersFileSchema } from "./fixtures/users-schema-2026-12-21.js";
import { userRoutes } from "../src/server/api-users.js";
import type { Route } from "../src/server/server.js";
import { startTestServer } from "./helpers/port.js";

// Only the writes can be made to fail: files, lock and replay are the real code on a real folder.
const flags = vi.hoisted(() => ({ failOpen: false, failAppend: false, failUsersWrite: 0 }));
vi.mock("../src/auth/store.js", async (orig) => {
  const real = await orig<typeof import("../src/auth/store.js")>();
  return {
    ...real,
    /** `failUsersWrite` n: the n-th write of users.json from now fails. */
    writeJsonFile: (...args: Parameters<typeof real.writeJsonFile>) => {
      if (args[0].endsWith("users.json") && flags.failUsersWrite > 0 && --flags.failUsersWrite === 0) throw new Error("the disk is full");
      real.writeJsonFile(...args);
    },
  };
});
vi.mock("../src/auth/audit.js", async (orig) => {
  const real = await orig<typeof import("../src/auth/audit.js")>();
  return {
    ...real,
    prepareAuditBatchLocked: (...args: Parameters<typeof real.prepareAuditBatchLocked>) => {
      if (flags.failOpen) throw new Error("the log cannot be opened");
      const log = real.prepareAuditBatchLocked(...args);
      return {
        write: () => {
          if (flags.failAppend) throw new Error("the disk is full");
          log.write();
        },
        close: () => log.close(),
      };
    },
  };
});

type Req = Parameters<Route>[1];
type Res = Parameters<Route>[2];

const ADMIN = "6f1f2f4e-3c1a-4c53-9a53-0a4b8d0a1111";
const LINEAR = "2b5c0e1a-7f3d-4c2a-9b1e-0d4f6a8c9e21";
const OTHER = "9d8c7b6a-1111-4222-8333-444455556666";
let home: string;
let saved: string | undefined;

beforeEach(() => {
  flags.failOpen = false;
  flags.failAppend = false;
  flags.failUsersWrite = 0;
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "linear-usr-"));
  process.env.FACTORY_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

const person = async (name: string) => (await createUserWithLink({ name, email: `${name.toLowerCase()}@example.com` })).user.id;
const audit = () => {
  try {
    return readFileSync(auditPath(), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
  } catch {
    return [];
  }
};
const rawUsers = () => JSON.parse(readFileSync(usersPath(), "utf8")) as { users: Record<string, unknown>[] };

describe("setLinearUser", () => {
  it("maps, repeats without a change, removes and moves", async () => {
    const ann = await person("Ann");
    expect(setLinearUser(ann, LINEAR, { by: ADMIN })).toMatchObject({ changed: true });
    expect(getUser(ann)?.linearUserId).toBe(LINEAR);
    expect(audit()).toHaveLength(1);
    expect(audit()[0]).toMatchObject({ action: "edit", userId: ann });
    expect(JSON.stringify(audit())).not.toContain(LINEAR);

    expect(setLinearUser(ann, LINEAR, { by: ADMIN }).changed).toBe(false);
    expect(audit()).toHaveLength(1);

    expect(setLinearUser(ann, OTHER, { by: ADMIN }).changed).toBe(true);
    expect(setLinearUser(ann, null, { by: ADMIN }).changed).toBe(true);
    expect(rawUsers().users[0]).not.toHaveProperty("linearUserId");
    expect(audit()).toHaveLength(3);
    expect(JSON.stringify(audit())).not.toContain(OTHER);
    expect(setLinearUser(ann, null, { by: ADMIN }).changed).toBe(false);
    expect(audit()).toHaveLength(3);
  });

  it("refuses a bad id and leaves the file unchanged", async () => {
    const ann = await person("Ann");
    const before = readFileSync(usersPath(), "utf8");
    for (const bad of ["", "a b", "a/b", "x".repeat(129), "\u0000", 5, {}] as unknown[]) {
      expect(() => setLinearUser(ann, bad as string)).toThrow(expect.objectContaining({ code: "bad-linear-user" }));
    }
    expect(readFileSync(usersPath(), "utf8")).toBe(before);
  });

  it("refuses an id of another account, a service account and an unknown account", async () => {
    const ann = await person("Ann");
    const bob = await person("Bob");
    setLinearUser(bob, LINEAR);
    expect(() => setLinearUser(ann, LINEAR)).toThrow(expect.objectContaining({ code: "linear-user-taken" }));
    expect(getUser(ann)?.linearUserId).toBeUndefined();
    const svc = createServiceAccount({ name: "Robot", scope: [] }).account.id;
    expect(() => setLinearUser(svc, "x1")).toThrow(expect.objectContaining({ code: "service-account" }));
    expect(() => setLinearUser("7d0b4b3e-0000-4000-8000-000000000000", "x1")).toThrow(expect.objectContaining({ code: "not-found" }));
    expect(() => setLinearUser(ann, "a b")).toThrow(UserError);
  });

  it("keeps the mapping through other changes, next to a Jira id", async () => {
    const ann = await person("Ann");
    setLinearUser(ann, LINEAR);
    setJiraAccount(ann, "557058:abc-1");
    await updateUser(ann, { name: "Ann B" });
    await setStatus(ann, "blocked");
    expect(getUser(ann)).toMatchObject({ name: "Ann B", status: "blocked", linearUserId: LINEAR, jiraAccountId: "557058:abc-1" });
    setJiraAccount(ann, null);
    setLinearUser(ann, OTHER);
    expect(getUser(ann)).toMatchObject({ linearUserId: OTHER });
    expect(getUser(ann)?.jiraAccountId).toBeUndefined();
  });
});

describe("a stop between the steps of a change", () => {
  const owed = () => (rawUsers() as { pendingJiraAudit?: unknown }).pendingJiraAudit;

  it("changes nothing when the log cannot be opened", async () => {
    const ann = await person("Ann");
    flags.failOpen = true;
    expect(() => setLinearUser(ann, LINEAR, { by: ADMIN })).toThrow("the log cannot be opened");
    expect(getUser(ann)?.linearUserId).toBeUndefined();
    expect(owed()).toBeUndefined();
  });

  it("changes nothing when the mapping cannot be saved", async () => {
    const ann = await person("Ann");
    flags.failUsersWrite = 1;
    expect(() => setLinearUser(ann, LINEAR, { by: ADMIN })).toThrow("the disk is full");
    expect(getUser(ann)?.linearUserId).toBeUndefined();
    expect(audit()).toEqual([]);
  });

  it("keeps an owed line when the append fails, and the retry writes it once", async () => {
    const ann = await person("Ann");
    flags.failAppend = true;
    expect(() => setLinearUser(ann, LINEAR, { by: ADMIN })).toThrow("the disk is full");
    expect(getUser(ann)?.linearUserId).toBe(LINEAR);
    expect(owed()).toMatchObject({ by: ADMIN, userId: ann });
    const { time } = owed() as { time: string };
    flags.failAppend = false;
    expect(setLinearUser(ann, LINEAR, { by: ADMIN }).changed).toBe(false);
    expect(audit()).toEqual([{ time, by: ADMIN, action: "edit", userId: ann }]);
    expect(owed()).toBeUndefined();
  });

  it("writes the line again, never zero times, when only the mark could not be removed", async () => {
    const ann = await person("Ann");
    flags.failUsersWrite = 2;
    expect(setLinearUser(ann, LINEAR, { by: ADMIN }).changed).toBe(true);
    expect(audit()).toHaveLength(1);
    expect(owed()).toBeDefined();
    replayJiraAccountAudit();
    expect(audit()).toHaveLength(2);
    expect(audit()[1]).toEqual(audit()[0]);
    expect(owed()).toBeUndefined();
  });

  it("reports a replay that cannot write, in fixed words, and keeps the line", async () => {
    const ann = await person("Ann");
    flags.failAppend = true;
    expect(() => setLinearUser(ann, LINEAR, { by: ADMIN })).toThrow();
    const logs: string[] = [];
    replayJiraAccountAudit((m) => void logs.push(m));
    expect(logs).toEqual(["jira accounts: a pending audit line cannot be written"]);
    expect(logs.join("")).not.toContain(LINEAR);
    expect(owed()).toBeDefined();
  });

  it("is written by the start of a real server", async () => {
    const ann = await person("Ann");
    flags.failAppend = true;
    expect(() => setLinearUser(ann, LINEAR, { by: ADMIN })).toThrow();
    flags.failAppend = false;
    const { close } = await startTestServer({ repo: home, runsDir: join(home, "runs"), claudeBin: resolve("tests/fixtures/fake-claude.mjs"), watchers: false, log: () => {} });
    try {
      await vi.waitFor(() => expect(owed()).toBeUndefined());
      expect(audit().filter((l) => l.action === "edit" && l.userId === ann)).toHaveLength(1);
      expect(JSON.stringify(audit())).not.toContain(LINEAR);
      expect(getUser(ann)?.linearUserId).toBe(LINEAR);
    } finally {
      await close();
    }
  });

  it("settles a line owed by a Jira change before a Linear change", async () => {
    const ann = await person("Ann");
    flags.failAppend = true;
    expect(() => setJiraAccount(ann, "557058:abc-1", { by: ADMIN })).toThrow();
    flags.failAppend = false;
    setLinearUser(ann, LINEAR, { by: ADMIN });
    expect(audit().filter((l) => l.action === "edit" && l.userId === ann)).toHaveLength(2);
    expect(owed()).toBeUndefined();
  });

  it("leaves only the old file format after the mapping is cleared (rollback)", async () => {
    const ann = await person("Ann");
    const before = rawUsers();
    setLinearUser(ann, LINEAR, { by: ADMIN });
    expect(rawUsers()).not.toEqual(before);
    setLinearUser(ann, null, { by: ADMIN });
    expect(rawUsers()).toEqual(before);
  });
});

describe("going back to the older version (scf user downgrade)", () => {
  const stored = (id: string) => rawUsers().users.find((u) => u.id === id);

  it("lists the field as a newer one", () => {
    expect(NEWER_ACCOUNT_FIELDS).toContain("linearUserId");
  });

  it("takes a mapping out so the older reader accepts the file, blocks nobody, and gives it back on undo", async () => {
    const ann = await person("Ann");
    setLinearUser(ann, LINEAR, { by: ADMIN });
    expect(OldUsersFileSchema.safeParse(rawUsers()).success).toBe(false);
    const r = prepareDowngrade();
    expect(r.stripped.map((a) => a.id)).toEqual([ann]);
    expect(r.blocked).toEqual([]);
    expect(stored(ann)).toMatchObject({ status: "active" });
    expect(stored(ann)).not.toHaveProperty("linearUserId");
    expect(OldUsersFileSchema.safeParse(rawUsers()).success).toBe(true);
    expect(() => setLinearUser(ann, OTHER, { by: ADMIN })).toThrow(expect.objectContaining({ code: "changed" }));
    expect(OldUsersFileSchema.safeParse(rawUsers()).success).toBe(true);
    expect(undoDowngrade().restored.map((a) => a.id)).toEqual([ann]);
    expect(getUser(ann)?.linearUserId).toBe(LINEAR);
    expect(JSON.stringify(audit())).not.toContain(LINEAR);
  });

  it("settles an owed audit line first, so the file the older version reads has no mark", async () => {
    const ann = await person("Ann");
    flags.failAppend = true;
    expect(() => setLinearUser(ann, LINEAR, { by: ADMIN })).toThrow();
    expect(() => prepareDowngrade()).toThrow(/waiting for its audit line/);
    expect(getUser(ann)?.linearUserId).toBe(LINEAR);
    flags.failAppend = false;
    prepareDowngrade();
    expect(OldUsersFileSchema.safeParse(rawUsers()).success).toBe(true);
    expect(audit().filter((l) => l.action === "edit" && l.userId === ann)).toHaveLength(1);
  });

  it("gives an admin's mapping back too", async () => {
    const ann = await person("Ann");
    setLinearUser(ann, LINEAR);
    const file = rawUsers();
    writeFileSync(usersPath(), JSON.stringify({ ...file, users: file.users.map((u) => ({ ...u, role: "admin" })) }));
    prepareDowngrade();
    expect(undoDowngrade().skipped).toEqual([]);
    expect(getUser(ann)).toMatchObject({ role: "admin", linearUserId: LINEAR });
  });
});

describe("lookups", () => {
  it("finds an account by its Linear id and lists only mapped accounts", async () => {
    const ann = await person("Ann");
    await person("Bob");
    setLinearUser(ann, LINEAR);
    expect(userByLinearUser(LINEAR)?.id).toBe(ann);
    expect(userByLinearUser("unknown")).toBeUndefined();
    expect(userByLinearUser("a b")).toBeUndefined();
    expect(userByLinearUser(5 as unknown as string)).toBeUndefined();
    expect(listLinearUsers()).toEqual([{ id: ann, name: "Ann", linearUserId: LINEAR }]);
  });
});

describe("the users file", () => {
  it("loads without the field, and refuses a duplicate or a service account with one", async () => {
    const ann = await person("Ann");
    await person("Bob");
    expect(listUsers()).toHaveLength(2);
    const good = rawUsers();
    const withIds = (a: string, b: string) => ({ ...good, users: good.users.map((u) => ({ ...u, linearUserId: u.id === ann ? a : b })) });
    writeFileSync(usersPath(), JSON.stringify(withIds("same", "same")));
    expect(() => listUsers()).toThrow(StoreError);
    writeFileSync(usersPath(), JSON.stringify(withIds("one", "two")));
    expect(listUsers().map((u: User) => u.linearUserId)).toEqual(["one", "two"]);

    const svc = createServiceAccount({ name: "Robot", scope: [] }).account.id;
    const file = rawUsers();
    writeFileSync(usersPath(), JSON.stringify({ ...file, users: file.users.map((u) => (u.id === svc ? { ...u, linearUserId: "x1" } : u)) }));
    expect(() => listUsers()).toThrow(StoreError);
  });
});

describe("routes", () => {
  async function call(method: string, seg: string[], body?: unknown): Promise<{ status: number; body: unknown }> {
    const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
      headers: { "content-type": "application/json" },
      url: `/api/${seg.map(encodeURIComponent).join("/")}`,
    }) as unknown as Req;
    const out: { status?: number; body?: string } = {};
    const res = { writeHead: (s: number) => void (out.status = s), end: (b: string) => void (out.body = b) } as unknown as Res;
    try {
      const ctx = { diagLog: () => undefined } as unknown as Parameters<Route>[0];
      await userRoutes(ctx, req, res, seg, method, { id: ADMIN, role: "admin" } as unknown as User);
      return { status: out.status ?? 0, body: out.body === undefined ? undefined : JSON.parse(out.body) };
    } catch (e) {
      const status = typeof e === "object" && e !== null && "status" in e && typeof e.status === "number" ? e.status : 500;
      return { status, body: e instanceof Error ? e.message : "" };
    }
  }

  it("maps, repeats, and names the person by e-mail", async () => {
    const ann = await person("Ann");
    expect(await call("PUT", ["users", ann, "linear-user"], { linearUserId: LINEAR })).toEqual({ status: 200, body: { changed: true } });
    expect(await call("PUT", ["users", ann, "linear-user"], { linearUserId: LINEAR })).toEqual({ status: 200, body: { changed: false } });
    expect(await call("PUT", ["users", "ann@example.com", "linear-user"], { linearUserId: null })).toEqual({ status: 200, body: { changed: true } });
  });

  it("answers 400 for a bad body, 404, and 409", async () => {
    const ann = await person("Ann");
    const bob = await person("Bob");
    for (const body of [{}, { linearUserId: 1 }, { linearUserId: "x", other: 1 }, { accountId: "x" }, { linearUserId: "a b" }, { linearUserId: "" }]) {
      expect((await call("PUT", ["users", ann, "linear-user"], body)).status).toBe(400);
    }
    expect((await call("PUT", ["users", "7d0b4b3e-0000-4000-8000-000000000000", "linear-user"], { linearUserId: "x1" })).status).toBe(404);
    const svc = createServiceAccount({ name: "Robot", scope: [] }).account.id;
    expect((await call("PUT", ["users", svc, "linear-user"], { linearUserId: "x1" })).status).toBe(409);
    await call("PUT", ["users", bob, "linear-user"], { linearUserId: LINEAR });
    expect((await call("PUT", ["users", ann, "linear-user"], { linearUserId: LINEAR })).status).toBe(409);
  });

  it("lists the mappings", async () => {
    const ann = await person("Ann");
    await call("PUT", ["users", ann, "linear-user"], { linearUserId: LINEAR });
    expect(await call("GET", ["users", "linear-users"])).toEqual({ status: 200, body: { users: [{ id: ann, name: "Ann", linearUserId: LINEAR }] } });
  });
});
