// Jira account mapping (#1947): the store functions and the two routes, called as functions. One case starts a real server (the restart).
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auditPath } from "../src/auth/audit.js";
import { createServiceAccount } from "../src/auth/service-accounts.js";
import {
  UserError, createUserWithLink, getUser, listJiraAccounts, listUsers, replayJiraAccountAudit, setJiraAccount, setStatus, updateUser, userByJiraAccount, usersPath, type User,
} from "../src/auth/users.js";
import { StoreError } from "../src/auth/store.js";
import { prepareDowngrade, undoDowngrade } from "../src/auth/users-downgrade.js";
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
const JIRA = "557058:abc-1";
let home: string;
let saved: string | undefined;

beforeEach(() => {
  flags.failOpen = false;
  flags.failAppend = false;
  flags.failUsersWrite = 0;
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "jira-acc-"));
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

describe("setJiraAccount", () => {
  it("maps, repeats without a change, removes and moves", async () => {
    const ann = await person("Ann");
    expect(setJiraAccount(ann, JIRA, { by: ADMIN })).toMatchObject({ changed: true });
    expect(getUser(ann)?.jiraAccountId).toBe(JIRA);
    expect(audit()).toHaveLength(1);
    expect(audit()[0]).toMatchObject({ action: "edit", userId: ann });
    expect(JSON.stringify(audit())).not.toContain(JIRA);

    expect(setJiraAccount(ann, JIRA, { by: ADMIN }).changed).toBe(false);
    expect(audit()).toHaveLength(1);

    expect(setJiraAccount(ann, "other-id", { by: ADMIN }).changed).toBe(true);
    expect(setJiraAccount(ann, null, { by: ADMIN }).changed).toBe(true);
    expect(rawUsers().users[0]).not.toHaveProperty("jiraAccountId");
    expect(audit()).toHaveLength(3);
    expect(setJiraAccount(ann, null, { by: ADMIN }).changed).toBe(false);
    expect(audit()).toHaveLength(3);
  });

  it("refuses a bad id and leaves the file unchanged", async () => {
    const ann = await person("Ann");
    const before = readFileSync(usersPath(), "utf8");
    for (const bad of ["", "a b", "a/b", "x".repeat(129), "\u0000", 5, {}] as unknown[]) {
      expect(() => setJiraAccount(ann, bad as string)).toThrow(expect.objectContaining({ code: "bad-jira-account" }));
    }
    expect(readFileSync(usersPath(), "utf8")).toBe(before);
  });

  it("refuses an id of another account, a service account and an unknown account", async () => {
    const ann = await person("Ann");
    const bob = await person("Bob");
    setJiraAccount(bob, JIRA);
    expect(() => setJiraAccount(ann, JIRA)).toThrow(expect.objectContaining({ code: "jira-account-taken" }));
    expect(getUser(ann)?.jiraAccountId).toBeUndefined();
    const svc = createServiceAccount({ name: "Robot", scope: [] }).account.id;
    expect(() => setJiraAccount(svc, "x1")).toThrow(expect.objectContaining({ code: "service-account" }));
    expect(() => setJiraAccount("7d0b4b3e-0000-4000-8000-000000000000", "x1")).toThrow(expect.objectContaining({ code: "not-found" }));
    expect(() => setJiraAccount(ann, "a b")).toThrow(UserError);
  });

  it("keeps the mapping through other changes", async () => {
    const ann = await person("Ann");
    setJiraAccount(ann, JIRA);
    await updateUser(ann, { name: "Ann B" });
    await setStatus(ann, "blocked");
    expect(getUser(ann)).toMatchObject({ name: "Ann B", status: "blocked", jiraAccountId: JIRA });
  });
});

describe("a stop between the steps of a change", () => {
  const owed = () => (rawUsers() as { pendingJiraAudit?: unknown }).pendingJiraAudit;

  it("changes nothing when the log cannot be opened", async () => {
    const ann = await person("Ann");
    flags.failOpen = true;
    expect(() => setJiraAccount(ann, JIRA, { by: ADMIN })).toThrow("the log cannot be opened");
    expect(getUser(ann)?.jiraAccountId).toBeUndefined();
    expect(owed()).toBeUndefined();
  });

  it("changes nothing when the mapping cannot be saved", async () => {
    const ann = await person("Ann");
    flags.failUsersWrite = 1;
    expect(() => setJiraAccount(ann, JIRA, { by: ADMIN })).toThrow("the disk is full");
    expect(getUser(ann)?.jiraAccountId).toBeUndefined();
    expect(audit()).toEqual([]);
  });

  it("keeps an owed line when the append fails, and the retry writes it once", async () => {
    const ann = await person("Ann");
    flags.failAppend = true;
    expect(() => setJiraAccount(ann, JIRA, { by: ADMIN })).toThrow("the disk is full");
    expect(getUser(ann)?.jiraAccountId).toBe(JIRA);
    expect(owed()).toMatchObject({ by: ADMIN, userId: ann });
    // still failing: the next change is refused, and the owed line is not lost
    expect(() => setJiraAccount(ann, "other-id", { by: ADMIN })).toThrow("the disk is full");
    expect(getUser(ann)?.jiraAccountId).toBe(JIRA);
    // another account change keeps the owed line too
    await updateUser(ann, { name: "Ann B" });
    expect(owed()).toMatchObject({ userId: ann });
    const { time } = owed() as { time: string };
    flags.failAppend = false;
    expect(setJiraAccount(ann, JIRA, { by: ADMIN }).changed).toBe(false);
    expect(audit()).toEqual([{ time, by: ADMIN, action: "edit", userId: ann }]);
    expect(owed()).toBeUndefined();
  });

  it("writes the line again, never zero times, when only the mark could not be removed", async () => {
    const ann = await person("Ann");
    flags.failUsersWrite = 2;
    expect(setJiraAccount(ann, JIRA, { by: ADMIN }).changed).toBe(true);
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
    expect(() => setJiraAccount(ann, JIRA, { by: ADMIN })).toThrow();
    const logs: string[] = [];
    replayJiraAccountAudit((m) => void logs.push(m));
    expect(logs).toEqual(["jira accounts: a pending audit line cannot be written"]);
    expect(owed()).toBeDefined();
  });

  it("is written by the start of a real server", async () => {
    const ann = await person("Ann");
    flags.failAppend = true;
    expect(() => setJiraAccount(ann, JIRA, { by: ADMIN })).toThrow();
    flags.failAppend = false;
    const { close } = await startTestServer({ repo: home, runsDir: join(home, "runs"), claudeBin: resolve("tests/fixtures/fake-claude.mjs"), watchers: false, log: () => {} });
    try {
      await vi.waitFor(() => expect(owed()).toBeUndefined());
      expect(audit().filter((l) => l.action === "edit" && l.userId === ann)).toHaveLength(1);
      expect(getUser(ann)?.jiraAccountId).toBe(JIRA);
    } finally {
      close();
    }
  });

  it("leaves only the old file format after every mapping is cleared (rollback)", async () => {
    const ann = await person("Ann");
    const before = rawUsers();
    setJiraAccount(ann, JIRA, { by: ADMIN });
    expect(rawUsers()).not.toEqual(before);
    setJiraAccount(ann, null, { by: ADMIN });
    expect(rawUsers()).toEqual(before);
  });
});

describe("going back to the older version (scf user downgrade)", () => {
  const stored = (id: string) => rawUsers().users.find((u) => u.id === id);

  it("takes a mapping out so the older reader accepts the file, blocks nobody for it, and gives it back on undo", async () => {
    const ann = await person("Ann");
    setJiraAccount(ann, JIRA, { by: ADMIN });
    expect(OldUsersFileSchema.safeParse(rawUsers()).success).toBe(false);
    const r = prepareDowngrade();
    expect(r.stripped.map((a) => a.id)).toEqual([ann]);
    expect(r.blocked).toEqual([]); // a Jira id changes no access
    expect(stored(ann)).toMatchObject({ status: "active" });
    expect(stored(ann)).not.toHaveProperty("jiraAccountId");
    expect(OldUsersFileSchema.safeParse(rawUsers()).success).toBe(true);
    // no new mapping while the file is prepared: the older version would reject it again
    expect(() => setJiraAccount(ann, "other-id", { by: ADMIN })).toThrow(expect.objectContaining({ code: "changed" }));
    expect(OldUsersFileSchema.safeParse(rawUsers()).success).toBe(true);
    expect(undoDowngrade().restored.map((a) => a.id)).toEqual([ann]);
    expect(getUser(ann)?.jiraAccountId).toBe(JIRA);
    expect(JSON.stringify(audit())).not.toContain(JIRA);
  });

  it("a mapping works after a partial undo, while an entry is still kept (#1958)", async () => {
    const ann = await person("Ann");
    const bob = await person("Bob");
    setJiraAccount(ann, JIRA, { by: ADMIN });
    setJiraAccount(bob, "557058:abc-9", { by: ADMIN });
    prepareDowngrade();
    const file = rawUsers();
    writeFileSync(usersPath(), JSON.stringify({ ...file, users: file.users.filter((u) => u.id !== bob) }));
    expect(undoDowngrade().skipped.map((s) => s.id)).toEqual([bob]);
    expect(() => setJiraAccount(ann, "557058:abc-2", { by: ADMIN })).not.toThrow();
    expect(getUser(ann)?.jiraAccountId).toBe("557058:abc-2");
  });

  it("settles an owed audit line first, so the file the older version reads has no mark", async () => {
    const ann = await person("Ann");
    flags.failAppend = true;
    expect(() => setJiraAccount(ann, JIRA, { by: ADMIN })).toThrow();
    expect(() => prepareDowngrade()).toThrow(/waiting for its audit line/);
    expect(getUser(ann)?.jiraAccountId).toBe(JIRA); // nothing was taken out
    flags.failAppend = false;
    prepareDowngrade();
    expect(OldUsersFileSchema.safeParse(rawUsers()).success).toBe(true);
    expect(audit().filter((l) => l.action === "edit" && l.userId === ann)).toHaveLength(1);
  });

  it("gives an admin's mapping back too", async () => {
    const ann = await person("Ann");
    setJiraAccount(ann, JIRA);
    const file = rawUsers();
    writeFileSync(usersPath(), JSON.stringify({ ...file, users: file.users.map((u) => ({ ...u, role: "admin" })) }));
    prepareDowngrade();
    expect(undoDowngrade().skipped).toEqual([]);
    expect(getUser(ann)).toMatchObject({ role: "admin", jiraAccountId: JIRA });
  });
});

describe("lookups", () => {
  it("finds an account by its Jira id and lists only mapped accounts", async () => {
    const ann = await person("Ann");
    await person("Bob");
    setJiraAccount(ann, JIRA);
    expect(userByJiraAccount(JIRA)?.id).toBe(ann);
    expect(userByJiraAccount("unknown")).toBeUndefined();
    expect(userByJiraAccount("a b")).toBeUndefined();
    expect(userByJiraAccount(5 as unknown as string)).toBeUndefined();
    expect(listJiraAccounts()).toEqual([{ id: ann, name: "Ann", accountId: JIRA }]);
  });
});

describe("the users file", () => {
  it("loads without the field, and refuses a duplicate or a service account with one", async () => {
    const ann = await person("Ann");
    const bob = await person("Bob");
    expect(listUsers()).toHaveLength(2);
    const good = rawUsers();
    const withIds = (a: string, b: string) => ({ ...good, users: good.users.map((u) => ({ ...u, jiraAccountId: u.id === ann ? a : b })) });
    writeFileSync(usersPath(), JSON.stringify(withIds("same", "same")));
    expect(() => listUsers()).toThrow(StoreError);
    writeFileSync(usersPath(), JSON.stringify(withIds("one", "two")));
    expect(listUsers().map((u: User) => u.jiraAccountId)).toEqual(["one", "two"]);
    expect(bob).not.toBe(ann);

    const svc = createServiceAccount({ name: "Robot", scope: [] }).account.id;
    const file = rawUsers();
    writeFileSync(usersPath(), JSON.stringify({ ...file, users: file.users.map((u) => (u.id === svc ? { ...u, jiraAccountId: "x1" } : u)) }));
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
    expect(await call("PUT", ["users", ann, "jira-account"], { accountId: JIRA })).toEqual({ status: 200, body: { changed: true } });
    expect(await call("PUT", ["users", ann, "jira-account"], { accountId: JIRA })).toEqual({ status: 200, body: { changed: false } });
    expect(await call("PUT", ["users", "ann@example.com", "jira-account"], { accountId: null })).toEqual({ status: 200, body: { changed: true } });
  });

  it("answers 400 for a bad body, 404, and 409", async () => {
    const ann = await person("Ann");
    const bob = await person("Bob");
    for (const body of [{}, { accountId: 1 }, { accountId: "x", other: 1 }, { login: "x" }, { accountId: "a b" }, { accountId: "" }]) {
      expect((await call("PUT", ["users", ann, "jira-account"], body)).status).toBe(400);
    }
    expect((await call("PUT", ["users", "7d0b4b3e-0000-4000-8000-000000000000", "jira-account"], { accountId: "x1" })).status).toBe(404);
    const svc = createServiceAccount({ name: "Robot", scope: [] }).account.id;
    expect((await call("PUT", ["users", svc, "jira-account"], { accountId: "x1" })).status).toBe(409);
    await call("PUT", ["users", bob, "jira-account"], { accountId: JIRA });
    expect((await call("PUT", ["users", ann, "jira-account"], { accountId: JIRA })).status).toBe(409);
  });

  it("lists the mappings", async () => {
    const ann = await person("Ann");
    await call("PUT", ["users", ann, "jira-account"], { accountId: JIRA });
    expect(await call("GET", ["users", "jira-accounts"])).toEqual({ status: 200, body: { accounts: [{ id: ann, name: "Ann", accountId: JIRA }] } });
  });
});
