import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auditPath } from "../src/auth/audit.js";
import { userCommand, type UserIo } from "../src/auth/cli.js";
import { type GroupRole } from "../src/auth/group-roles.js";
import { disposeIdentity, supplyIdentity, type IdentityAnswer } from "../src/auth/identity.js";
import { providerEmail, startProviderSession } from "../src/auth/provider-users.js";
import { clearScimToken, readScimFile, scimGroupsOf, scimPath, scimTokenFits, setScimToken } from "../src/auth/scim-store.js";
import { createRole } from "../src/auth/roles.js";
import { readSessions, sessionId } from "../src/auth/sessions.js";
import { deleteUser, setStatus, writeUsersFileLocked, readUsersFile, getUser, type User } from "../src/auth/users.js";
import { withAuthLock } from "../src/auth/store.js";
import { accountActive } from "../src/server/account-work.js";
import { accountName, applyGroupPatch, listResponse, parseScimFilter, readUserBody, scimRoute, userPatch } from "../src/server/api-scim.js";
import { providerSignIn } from "../src/server/identity-session.js";
import type { ApiContext } from "../src/server/server.js";
import { disposeWorkspaces, supplyWorkspaces } from "../src/workspaces/list.js";

// SCIM (#1709), called directly: the route gets a fake request and response, no server. Names here are made up.
// failAudit: the log cannot be opened. failWrite: the log opens, but its next write fails (after the state was persisted).
const inject = vi.hoisted(() => ({ failUsersWrite: false, failAudit: false, failWrite: false, failSessions: false }));
vi.mock("../src/auth/sessions.js", async (orig) => {
  const m = await orig<typeof import("../src/auth/sessions.js")>();
  const { StoreError } = await import("../src/auth/store.js");
  return {
    ...m,
    removeSessionsLocked: (match: Parameters<typeof m.removeSessionsLocked>[0]) => {
      if (inject.failSessions) throw new StoreError("cannot-write", m.sessionsPath(), "cannot be written");
      return m.removeSessionsLocked(match);
    },
  };
});
vi.mock("../src/auth/audit.js", async (orig) => {
  const m = await orig<typeof import("../src/auth/audit.js")>();
  const { StoreError } = await import("../src/auth/store.js");
  const failing = <L extends { write(): void }>(log: L): L => ({
    ...log,
    write: () => {
      if (!inject.failWrite) return log.write();
      inject.failWrite = false;
      throw new StoreError("cannot-write", m.auditPath(), "cannot be written");
    },
  });
  return {
    ...m,
    prepareAuditLocked: (...a: Parameters<typeof m.prepareAuditLocked>) => failing(m.prepareAuditLocked(...a)),
    prepareAuditBatchLocked: (...a: Parameters<typeof m.prepareAuditBatchLocked>) => {
      if (inject.failAudit) throw new StoreError("cannot-write", m.auditPath(), "cannot be written");
      return failing(m.prepareAuditBatchLocked(...a));
    },
  };
});
vi.mock("../src/auth/users.js", async (orig) => {
  const m = await orig<typeof import("../src/auth/users.js")>();
  return {
    ...m,
    writeUsersFileLocked: (f: Parameters<typeof m.writeUsersFileLocked>[0]) => {
      if (inject.failUsersWrite) {
        inject.failUsersWrite = false;
        throw new Error("injected");
      }
      m.writeUsersFileLocked(f);
    },
  };
});

const PIA = randomUUID();
const BOB = randomUUID();
const ADMIN = randomUUID();
const PORT = 4000;
const USER_PATCH = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
let home: string;
let saved: string | undefined;
let ctx: ApiContext;
let cancel: ReturnType<typeof vi.fn>;
let sync: ReturnType<typeof vi.fn>;
let token: string;

interface Out { status: number; headers: Record<string, string>; body: any }

function fakeCtx(allowInsecure = false): ApiContext {
  cancel = vi.fn(() => ({ queued: 0, running: 0, waiting: 0 }));
  sync = vi.fn();
  return {
    config: () => ({ server: { allowed_hosts: ["foundry.example.invalid"], allow_insecure_http: allowInsecure } }),
    opts: { port: PORT },
    scheduler: { cancelAccount: cancel },
    watchers: { sync },
    diagLog: vi.fn(),
  } as unknown as ApiContext;
}

async function call(method: string, path: string, body?: unknown, o: { auth?: string | null; headers?: Record<string, string>; peer?: string; raw?: Readable; type?: string } = {}): Promise<Out> {
  const text = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
  const headers: Record<string, string> = { host: `127.0.0.1:${PORT}`, ...(o.auth === null ? {} : { authorization: `Bearer ${o.auth ?? token}` }), ...(text !== undefined || o.raw ? { "content-type": o.type ?? "application/scim+json" } : {}), ...o.headers };
  const req = Object.assign(o.raw ?? Readable.from(text === undefined ? [] : [Buffer.from(text)]), { method, url: `/api/${path}`, headers, socket: { remoteAddress: o.peer ?? "127.0.0.1" } }) as unknown as IncomingMessage;
  const out: Out = { status: 0, headers: {}, body: undefined };
  const res = {
    writeHead: (s: number, h: Record<string, string>) => {
      out.status = s;
      out.headers = h;
    },
    end: (b?: string) => {
      out.body = b ? JSON.parse(b) : undefined;
    },
  } as unknown as ServerResponse;
  expect(await scimRoute(ctx, req, res, path.split("?")[0]!.split("/"), method)).toBe(true);
  return out;
}

const newUser = (id = PIA, userName = "pia@example.invalid", extra: object = {}) => ({ schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], externalId: id, userName, displayName: "Pia", ...extra });
const patch = (...ops: object[]) => ({ schemas: [USER_PATCH], Operations: ops });
const auditLines = () => (existsSync(auditPath()) ? readFileSync(auditPath(), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>) : []);
const local = (id: string): User => ({ id, name: "Local", email: `${id}@example.invalid`, role: "admin", status: "active", created: new Date().toISOString(), lastSignIn: null });

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "scim-"));
  process.env.FACTORY_HOME = home;
  ctx = fakeCtx();
  token = setScimToken("cli");
});
afterEach(() => {
  inject.failUsersWrite = false;
  inject.failAudit = false;
  inject.failWrite = false;
  inject.failSessions = false;
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

describe("transport and token", () => {
  it("refuses a remote plain-HTTP call with 403, also with allow_insecure_http", async () => {
    for (const insecure of [false, true]) {
      ctx = fakeCtx(insecure);
      const r = await call("GET", "scim/v2/Users", undefined, { peer: "203.0.113.7", headers: { host: "foundry.example.invalid" } });
      expect(r.status).toBe(403);
      expect(r.body.schemas).toEqual(["urn:ietf:params:scim:api:messages:2.0:Error"]);
    }
  });

  it("accepts HTTPS through a proxy on this computer", async () => {
    const r = await call("GET", "scim/v2/Users", undefined, { headers: { host: "foundry.example.invalid", "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.7" } });
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toBe("application/scim+json");
  });

  it("keeps only the SHA-256 of the token and audits its change by cli", () => {
    const file = readFileSync(scimPath(), "utf8");
    expect(file).not.toContain(token);
    expect(file).toContain(sessionId(token));
    expect(token).toMatch(/^scf_scim_[A-Za-z0-9_-]{43}$/);
    expect(scimTokenFits(token)).toBe(true);
    expect(scimTokenFits(`${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`)).toBe(false);
    expect(scimTokenFits("scf_scim_short")).toBe(false);
    expect(clearScimToken("cli")).toBe(true);
    expect(clearScimToken("cli")).toBe(false);
    expect(scimTokenFits(token)).toBe(false);
    expect(auditLines().map((l) => [l.action, l.by])).toEqual([["scim-token-set", "cli"], ["scim-token-clear", "cli"]]);
    expect(readFileSync(auditPath(), "utf8")).not.toContain(token);
  });

  it("answers one 401 for no token, a wrong token, a malformed header and a token that was removed", async () => {
    const answers = [
      await call("GET", "scim/v2/Users", undefined, { auth: null }),
      await call("GET", "scim/v2/Users", undefined, { auth: `scf_scim_${"A".repeat(43)}` }),
      await call("GET", "scim/v2/Users", undefined, { auth: "nope" }),
    ];
    clearScimToken("cli");
    answers.push(await call("GET", "scim/v2/Users"));
    for (const a of answers) {
      expect(a.status).toBe(401);
      expect(a.body).toEqual(answers[0]!.body);
      expect(a.headers["www-authenticate"]).toBe("Bearer");
    }
    expect(scimGroupsOf(PIA)).toBeUndefined();
  });

  it("is not a SCIM path for anything else", async () => {
    expect(await scimRoute(ctx, { url: "/api/runs" } as IncomingMessage, {} as ServerResponse, ["runs"], "GET")).toBe(false);
  });
});

describe("Users", () => {
  it("creates a provider account that the identity provider's sign-in then uses", async () => {
    const r = await call("POST", "scim/v2/Users", newUser(PIA.toUpperCase()));
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ id: PIA, userName: "pia@example.invalid", active: true });
    expect(getUser(PIA)).toMatchObject({ source: "provider", email: providerEmail(PIA), status: "active", role: "user", name: "Pia", workspace: "default", lastSignIn: null });
    expect(auditLines().filter((l) => l.by === "scim").map((l) => [l.action, l.userId])).toEqual([["create", PIA]]);
    const started = startProviderSession({ id: PIA, name: "Pia P", role: "user", workspace: "default" });
    expect(started.kind).toBe("ok");
  });

  it("creates a blocked account for active: false and ignores unknown attributes", async () => {
    const r = await call("POST", "scim/v2/Users", newUser(PIA, "pia@example.invalid", { active: "False", emails: [{ value: "x@example.invalid" }], "urn:other:2.0:User": { manager: "m" } }));
    expect(r.status).toBe(201);
    expect(r.body.active).toBe(false);
    expect(getUser(PIA)?.status).toBe("blocked");
    expect(auditLines().filter((l) => l.by === "scim").map((l) => l.action)).toEqual(["create", "block"]);
    expect(accountActive(PIA)).toBe(false);
  });

  it("refuses bad bodies and clashes with nothing written", async () => {
    withAuthLock(() => writeUsersFileLocked({ version: 1, users: [local(ADMIN), { ...local(randomUUID()), email: providerEmail(PIA) }] }));
    expect((await call("POST", "scim/v2/Users", { userName: "a@example.invalid" })).body.scimType).toBe("invalidValue");
    expect((await call("POST", "scim/v2/Users", newUser("not-a-uuid"))).status).toBe(400);
    expect((await call("POST", "scim/v2/Users", newUser(ADMIN))).status).toBe(409);
    expect((await call("POST", "scim/v2/Users", newUser(PIA))).status).toBe(409); // the e-mail of the new record is used
    expect(getUser(PIA)).toBeUndefined();
    expect(readScimFile().users).toEqual([]);
    expect(getUser(ADMIN)).toMatchObject({ role: "admin", name: "Local" });
  });

  it("refuses a second user with the same user name in another case", async () => {
    await call("POST", "scim/v2/Users", newUser());
    const r = await call("POST", "scim/v2/Users", newUser(BOB, "PIA@example.invalid"));
    expect(r.status).toBe(409);
    expect(getUser(BOB)).toBeUndefined();
  });

  it("links an existing provider record without a link", async () => {
    startProviderSession({ id: PIA, name: "Pia", role: "user", workspace: "default" });
    const r = await call("POST", "scim/v2/Users", newUser());
    expect(r.status).toBe(201);
    expect(auditLines().find((l) => l.action === "scim-user-change")).toMatchObject({ by: "scim", detail: "linked" });
  });

  it("finishes a create after a failure between the two writes, with no duplicate", async () => {
    inject.failUsersWrite = true;
    expect((await call("POST", "scim/v2/Users", newUser())).status).toBe(500);
    expect(readScimFile().users).toHaveLength(1);
    expect(getUser(PIA)).toBeUndefined();
    expect((await call("POST", "scim/v2/Users", newUser())).status).toBe(201);
    expect(readScimFile().users).toHaveLength(1);
    expect(readUsersFile().users.filter((u) => u.id === PIA)).toHaveLength(1);
  });

  it("stops a create whose audit log cannot be written, before anything changes, and the retry makes it once", async () => {
    inject.failAudit = true;
    expect((await call("POST", "scim/v2/Users", newUser())).status).toBe(503);
    expect(readScimFile().users).toEqual([]);
    expect(getUser(PIA)).toBeUndefined();
    inject.failAudit = false;
    expect((await call("POST", "scim/v2/Users", newUser())).status).toBe(201);
    expect(readUsersFile().users.filter((u) => u.id === PIA)).toHaveLength(1);
  });

  it("lists, filters and pages", async () => {
    await call("POST", "scim/v2/Users", newUser());
    await call("POST", "scim/v2/Users", newUser(BOB, "bob@example.invalid", { displayName: "Bob" }));
    const found = await call("GET", `scim/v2/Users?filter=${encodeURIComponent('userName eq "PIA@example.invalid"')}`);
    expect(found.body.totalResults).toBe(1);
    expect(found.body.Resources[0].id).toBe(PIA);
    expect((await call("GET", `scim/v2/Users?filter=${encodeURIComponent(`externalId eq "${BOB}"`)}`)).body.Resources[0].id).toBe(BOB);
    const page = await call("GET", "scim/v2/Users?startIndex=2&count=1");
    expect(page.body).toMatchObject({ totalResults: 2, startIndex: 2, itemsPerPage: 1 });
    expect((await call("GET", `scim/v2/Users?filter=${encodeURIComponent('name co "x"')}`)).body.scimType).toBe("invalidFilter");
    expect((await call("GET", `scim/v2/Users?filter=${"a".repeat(5000)}`)).status).toBe(400);
  });

  it("deactivates through the Entra form: blocked, signed out, work stopped, one audit line by scim", async () => {
    await call("POST", "scim/v2/Users", newUser());
    startProviderSession({ id: PIA, name: "Pia", role: "user", workspace: "default" });
    expect(readSessions().some((s) => s.userId === PIA)).toBe(true);
    const r = await call("PATCH", `scim/v2/Users/${PIA}`, patch({ op: "Replace", path: "active", value: "False" }));
    expect(r.status).toBe(200);
    expect(r.body.active).toBe(false);
    expect(getUser(PIA)?.status).toBe("blocked");
    expect(readSessions().some((s) => s.userId === PIA)).toBe(false);
    expect(cancel).toHaveBeenCalledWith(PIA, { stopWork: true });
    expect(sync).toHaveBeenCalled();
    expect(accountActive(PIA)).toBe(false);
    expect(getUser(PIA)?.scim?.blocked).toBe(true);
    expect(auditLines().filter((l) => l.action === "block")).toEqual([expect.objectContaining({ by: "scim", userId: PIA, stopWork: true })]);
  });

  it("reactivates only a block the directory made, also after an admin block, unblock and block again", async () => {
    await call("POST", "scim/v2/Users", newUser());
    await call("PATCH", `scim/v2/Users/${PIA}`, patch({ op: "replace", path: "active", value: false }));
    expect((await call("PATCH", `scim/v2/Users/${PIA}`, patch({ op: "replace", path: "active", value: true }))).body.active).toBe(true);
    expect(auditLines().at(-1)).toMatchObject({ action: "unblock", by: "scim" });
    await call("PATCH", `scim/v2/Users/${PIA}`, patch({ op: "replace", path: "active", value: false }));
    await setStatus(PIA, "active", { by: "cli" });
    await setStatus(PIA, "blocked", { by: "cli" });
    const r = await call("PATCH", `scim/v2/Users/${PIA}`, patch({ op: "replace", value: { active: true } }));
    expect(r.body.active).toBe(false);
    expect(getUser(PIA)?.status).toBe("blocked");
  });

  it("does not take the block of an admin over, and does not unblock it", async () => {
    await call("POST", "scim/v2/Users", newUser());
    await setStatus(PIA, "blocked", { by: "cli" });
    await call("PATCH", `scim/v2/Users/${PIA}`, patch({ op: "replace", path: "active", value: false }));
    expect(auditLines().filter((l) => l.by === "scim" && l.action === "block")).toHaveLength(0);
    expect((await call("PATCH", `scim/v2/Users/${PIA}`, patch({ op: "replace", path: "active", value: true }))).body.active).toBe(false);
    expect(cancel).toHaveBeenCalledWith(PIA, { stopWork: true }); // the work still stops
  });

  it("leaves an active account when the block is cut off before users.json, and the retry blocks it", async () => {
    await call("POST", "scim/v2/Users", newUser());
    const off = patch({ op: "replace", path: "active", value: false });
    inject.failUsersWrite = true;
    expect((await call("PATCH", `scim/v2/Users/${PIA}`, off)).status).toBe(500);
    expect(getUser(PIA)?.status).toBe("active");
    expect((await call("PATCH", `scim/v2/Users/${PIA}`, off)).body.active).toBe(false);
    expect(auditLines().filter((l) => l.action === "block")).toHaveLength(1);
  });

  it("deletes by blocking, unlinking and keeping the record", async () => {
    await call("POST", "scim/v2/Users", newUser());
    const g = await call("POST", "scim/v2/Groups", { displayName: "devs", members: [{ value: PIA }] });
    expect(g.status).toBe(201);
    const r = await call("DELETE", `scim/v2/Users/${PIA}`);
    expect(r.status).toBe(204);
    expect(getUser(PIA)?.status).toBe("blocked");
    expect(cancel).toHaveBeenCalledWith(PIA, { stopWork: true });
    expect((await call("GET", `scim/v2/Users/${PIA}`)).status).toBe(404);
    expect((await call("DELETE", `scim/v2/Users/${PIA}`)).status).toBe(404);
    expect(readScimFile().groups[0]?.members).toEqual([]);
    expect(auditLines().map((l) => l.detail).filter(Boolean)).toContain("unlinked");
  });

  it("never touches a local account", async () => {
    withAuthLock(() => writeUsersFileLocked({ version: 1, users: [local(ADMIN)] }));
    for (const m of ["PATCH", "DELETE", "PUT", "GET"]) {
      expect((await call(m, `scim/v2/Users/${ADMIN}`, m === "GET" || m === "DELETE" ? undefined : patch({ op: "replace", path: "active", value: false }))).status).toBe(404);
    }
    expect(getUser(ADMIN)?.status).toBe("active");
    expect(cancel).not.toHaveBeenCalled();
  });

  it("replaces the user name and name, keeps a missing active, and refuses a new externalId", async () => {
    await call("POST", "scim/v2/Users", newUser());
    const r = await call("PUT", `scim/v2/Users/${PIA}`, newUser(PIA, "pia.new@example.invalid", { displayName: "Pia New" }));
    expect(r.body).toMatchObject({ userName: "pia.new@example.invalid", displayName: "Pia New", active: true });
    expect(auditLines().map((l) => l.action)).toContain("edit");
    expect((await call("PUT", `scim/v2/Users/${PIA}`, newUser(BOB))).body.scimType).toBe("mutability");
    expect((await call("PATCH", `scim/v2/Users/${PIA}`, patch({ op: "replace", path: "externalId", value: BOB }))).status).toBe(400);
    expect((await call("PATCH", `scim/v2/Users/${PIA}`, patch({ op: "bogus" }))).body.scimType).toBe("invalidSyntax");
  });
});

describe("recovery and races", () => {
  it("replays an audit line that was not written, with the next change, and a retry that changes nothing", async () => {
    const made = await call("POST", "scim/v2/Groups", { displayName: "devs" });
    const gid = made.body.id as string;
    await call("POST", "scim/v2/Users", newUser());
    // a change whose audit line was cut off: it is in scim.json as pending
    const file = readScimFile();
    writeFileSync(scimPath(), JSON.stringify({ ...file, pending: [{ time: new Date().toISOString(), events: [{ action: "scim-group-change", result: "ok", target: gid, detail: "members +1 -0" }] }] }));
    expect(auditLines().filter((l) => l.detail === "members +1 -0")).toHaveLength(0);
    const same = await call("PUT", `scim/v2/Groups/${gid}`, { displayName: "devs", members: [] }); // changes nothing
    expect(same.status).toBe(200);
    expect(auditLines().filter((l) => l.detail === "members +1 -0")).toHaveLength(1);
    expect(readScimFile().pending).toBeUndefined();
  });

  it("keeps a group change whose audit append fails after it is saved, and writes its line with the next operation", async () => {
    await call("POST", "scim/v2/Users", newUser());
    const made = await call("POST", "scim/v2/Groups", { displayName: "devs" });
    const gid = made.body.id as string;
    const before = auditLines().length;
    inject.failWrite = true; // the state is saved, then the append fails
    expect((await call("PATCH", `scim/v2/Groups/${gid}`, patch({ op: "add", path: "members", value: [{ value: PIA }] }))).status).toBe(503);
    expect(readScimFile().groups[0]?.members).toEqual([PIA]); // the change is saved; only its line failed
    // the saved change keeps its line; an operation that changes nothing still writes the line
    const same = await call("PUT", `scim/v2/Groups/${gid}`, { displayName: "devs", members: [{ value: PIA }] });
    expect(same.status).toBe(200);
    expect(auditLines().slice(before).map((l) => l.detail)).toEqual(["members +1 -0"]);
    expect(readScimFile().pending).toBeUndefined();
  });

  it("writes the line of an account change only when that change reached users.json", async () => {
    inject.failUsersWrite = true;
    expect((await call("POST", "scim/v2/Users", newUser())).status).toBe(500);
    // the record is missing: the pending create line is dropped by the next operation, not logged
    expect((await call("POST", "scim/v2/Users", newUser())).status).toBe(201);
    expect(auditLines().filter((l) => l.action === "create" && l.by === "scim")).toHaveLength(1);
  });

  it("refuses an externalId that the stores would not keep, with nothing written (S1)", async () => {
    const r = await call("POST", "scim/v2/Users", newUser("11111111-1111-1111-1111-111111111111"));
    expect(r.status).toBe(400);
    expect(readScimFile().users).toEqual([]);
    expect(getUser("11111111-1111-1111-1111-111111111111")).toBeUndefined();
  });

  it("keeps a block whose audit line failed, also after an admin's unblock, and the directory can undo it (C2)", async () => {
    await call("POST", "scim/v2/Users", newUser());
    await setStatus(PIA, "blocked", { by: "cli" });
    await setStatus(PIA, "active", { by: "cli" }); // the latest line is the admin's
    inject.failWrite = true;
    expect((await call("PATCH", `scim/v2/Users/${PIA}`, patch({ op: "replace", path: "active", value: false }))).status).toBe(503);
    expect(getUser(PIA)?.status).toBe("blocked"); // the status change itself is kept
    expect(auditLines().filter((l) => l.action === "block" && l.by === "scim")).toHaveLength(0);
    // the retry changes nothing, but the saved line of the block is written, once
    expect((await call("PATCH", `scim/v2/Users/${PIA}`, patch({ op: "replace", path: "active", value: false }))).body.active).toBe(false);
    expect(auditLines().filter((l) => l.action === "block" && l.by === "scim")).toHaveLength(1);
    expect((await call("PATCH", `scim/v2/Users/${PIA}`, patch({ op: "replace", path: "active", value: true }))).body.active).toBe(true);
  });

  it.each([["the same time", 0], ["a later time (the clock went back)", 3_600_000]])("does not undo an admin's block when the directory's own block line is written late with %s (C1, F8)", async (_name, ahead) => {
    await call("POST", "scim/v2/Users", newUser());
    inject.failWrite = true; // the directory's block is saved, its line stays pending
    expect((await call("PATCH", `scim/v2/Users/${PIA}`, patch({ op: "replace", path: "active", value: false }))).status).toBe(503);
    await setStatus(PIA, "active", { by: "cli" });
    await setStatus(PIA, "blocked", { by: "cli" });
    const adminTime = auditLines().at(-1)?.time as string;
    const stored = readScimFile();
    const time = new Date(Date.parse(adminTime) + ahead).toISOString();
    writeFileSync(scimPath(), JSON.stringify({ ...stored, pending: stored.pending?.map((b) => ({ ...b, time })) }));
    const r = await call("PATCH", `scim/v2/Users/${PIA}`, patch({ op: "replace", path: "active", value: true }));
    expect(r.body.active).toBe(false);
    expect(getUser(PIA)?.status).toBe("blocked");
    expect(auditLines().at(-1)).toMatchObject({ action: "block", by: "scim", time }); // replayed last, and it changes no owner
  });

  it("takes the whole change back when the account part fails, and the retry makes and logs all of it (F6, C3, C4)", async () => {
    await call("POST", "scim/v2/Users", newUser());
    const before = auditLines().length;
    const all = patch({ op: "replace", value: { userName: "new@example.invalid", displayName: "Pia New", active: false } });
    const old = { userName: "pia@example.invalid", displayName: "Pia", active: true };
    inject.failUsersWrite = true;
    expect((await call("PATCH", `scim/v2/Users/${PIA}`, all)).status).toBe(500);
    expect((await call("GET", `scim/v2/Users/${PIA}`)).body).toMatchObject(old);
    // the session file fails: between the two writes
    inject.failSessions = true;
    expect((await call("PATCH", `scim/v2/Users/${PIA}`, all)).status).toBe(503);
    expect((await call("GET", `scim/v2/Users/${PIA}`)).body).toMatchObject(old);
    inject.failSessions = false;
    // another change settles the file: the old user name is free of the failed change, and no line tells of it
    expect((await call("POST", "scim/v2/Users", newUser(BOB, "new@example.invalid"))).status).toBe(201);
    expect(auditLines().slice(before).filter((l) => l.userId === PIA || l.target === PIA)).toEqual([]);
    expect(readScimFile().users.find((l) => l.id === PIA)?.userName).toBe("pia@example.invalid");
    await call("DELETE", `scim/v2/Users/${BOB}`);
    expect((await call("PATCH", `scim/v2/Users/${PIA}`, all)).body).toMatchObject({ userName: "new@example.invalid", displayName: "Pia New", active: false });
    expect(auditLines().filter((l) => l.userId === PIA || l.target === PIA).slice(-3).map((l) => l.action)).toEqual(["scim-user-change", "edit", "block"]);
  });

  it("writes the line of a token change that failed, with the next change", () => {
    inject.failWrite = true;
    expect(() => clearScimToken("cli")).toThrow();
    expect(clearScimToken("cli")).toBe(false); // it was off already; its line comes now
    expect(auditLines().filter((l) => l.action === "scim-token-clear" && l.by === "cli")).toHaveLength(1);
  });

  it("applies a group patch to the group as it is now", async () => {
    await call("POST", "scim/v2/Users", newUser());
    await call("POST", "scim/v2/Users", newUser(BOB, "bob@example.invalid"));
    const made = await call("POST", "scim/v2/Groups", { displayName: "devs", members: [{ value: PIA }] });
    // the two patches are read, then applied one after the other: the second keeps the first one's change
    const [a, b] = await Promise.all([
      call("PATCH", `scim/v2/Groups/${made.body.id}`, patch({ op: "add", path: "members", value: [{ value: BOB }] })),
      call("PATCH", `scim/v2/Groups/${made.body.id}`, patch({ op: "remove", path: `members[value eq "${PIA}"]` })),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(readScimFile().groups[0]?.members).toEqual([BOB]);
  });

  it("finishes on the retry an inactive create for an active account that was cut off after the link (F2)", async () => {
    startProviderSession({ id: PIA, name: "Pia", role: "user", workspace: "default" });
    inject.failUsersWrite = true;
    expect((await call("POST", "scim/v2/Users", newUser(PIA, "pia@example.invalid", { active: false }))).status).toBe(500);
    expect(readScimFile().users).toHaveLength(1); // the cut-off state: linked, the account still active
    expect(getUser(PIA)?.status).toBe("active");
    const retry = await call("POST", "scim/v2/Users", newUser(PIA, "pia@example.invalid", { active: false }));
    expect(retry.status).toBe(201);
    expect(retry.body.active).toBe(false);
    expect(getUser(PIA)?.status).toBe("blocked");
    expect(readSessions().some((s) => s.userId === PIA)).toBe(false);
    expect(readScimFile().users).toHaveLength(1);
  });

  it("lets a user the directory deleted come back, and unblocks it, but not after an admin block", async () => {
    await call("POST", "scim/v2/Users", newUser());
    await call("DELETE", `scim/v2/Users/${PIA}`);
    const again = await call("POST", "scim/v2/Users", newUser());
    expect(again.status).toBe(201);
    expect(again.body.active).toBe(true);
    expect(getUser(PIA)?.status).toBe("active");
    // an admin's block is not undone by a new link
    await call("DELETE", `scim/v2/Users/${PIA}`);
    await setStatus(PIA, "active", { by: "cli" });
    await setStatus(PIA, "blocked", { by: "cli" });
    expect((await call("POST", "scim/v2/Users", newUser())).body.active).toBe(false);
  });

  it("does not undo an admin's block that comes while the unblock request is still arriving (F4)", async () => {
    await call("POST", "scim/v2/Users", newUser());
    await call("PATCH", `scim/v2/Users/${PIA}`, patch({ op: "replace", path: "active", value: false }));
    const slow = new Readable({ read() {} });
    const unblock = call("PATCH", `scim/v2/Users/${PIA}`, undefined, { raw: slow });
    await setStatus(PIA, "active", { by: "cli" });
    await setStatus(PIA, "blocked", { by: "cli" });
    slow.push(JSON.stringify(patch({ op: "replace", path: "active", value: true })));
    slow.push(null);
    expect((await unblock).body.active).toBe(false);
    expect(getUser(PIA)?.status).toBe("blocked");
  });

  it.each([[false], [true]])("gives the block to an admin who blocks a user the directory blocked (stopWork: %s)", async (stopWork) => {
    await call("POST", "scim/v2/Users", newUser(PIA, "pia@example.invalid", { active: false }));
    await setStatus(PIA, "blocked", { by: "cli", stopWork });
    expect(auditLines().at(-1)).toMatchObject({ action: "block", by: "cli", userId: PIA, stopWork });
    expect((await call("PATCH", `scim/v2/Users/${PIA}`, patch({ op: "replace", path: "active", value: true }))).body.active).toBe(false);
    const lines = auditLines().length;
    await setStatus(PIA, "blocked", { by: "cli" }); // the admin's own block again changes nothing
    expect(auditLines()).toHaveLength(lines);
  });

  it("writes the owed lines of a change before an admin deletes the account, and keeps the account while it cannot (F10)", async () => {
    await call("POST", "scim/v2/Users", newUser());
    inject.failWrite = true;
    expect((await call("PATCH", `scim/v2/Users/${PIA}`, patch({ op: "replace", path: "active", value: false }))).status).toBe(503);
    inject.failWrite = true; // the log fails again: the delete stops before anything changes
    expect(() => deleteUser(PIA, { by: "cli" })).toThrow();
    expect(getUser(PIA)?.status).toBe("blocked");
    expect(readScimFile().pending).toHaveLength(1);
    deleteUser(PIA, { by: "cli" });
    expect(getUser(PIA)).toBeUndefined();
    expect(auditLines().filter((l) => l.userId === PIA).map((l) => [l.action, l.by])).toEqual([["create", "scim"], ["block", "scim"], ["delete", "cli"]]);
    expect(readScimFile().pending).toBeUndefined();
  });
});

describe("Groups", () => {
  beforeEach(async () => {
    await call("POST", "scim/v2/Users", newUser());
    await call("POST", "scim/v2/Users", newUser(BOB, "bob@example.invalid", { displayName: "Bob" }));
  });

  it("creates, patches, replaces, hides members and deletes", async () => {
    const made = await call("POST", "scim/v2/Groups", { displayName: "devs", members: [{ value: PIA }] });
    expect(made.status).toBe(201);
    const id = made.body.id as string;
    expect(scimGroupsOf(PIA)).toEqual(["devs"]);
    await call("PATCH", `scim/v2/Groups/${id}`, patch({ op: "add", path: "members", value: [{ value: BOB }] }));
    expect((await call("GET", `scim/v2/Groups/${id}`)).body.members).toHaveLength(2);
    await call("PATCH", `scim/v2/Groups/${id}`, patch({ op: "remove", path: `members[value eq "${PIA}"]` }));
    expect((await call("GET", `scim/v2/Groups/${id}`)).body.members).toEqual([{ value: BOB, type: "User" }]);
    await call("PATCH", `scim/v2/Groups/${id}`, patch({ op: "remove", path: "members", value: [{ value: BOB }] }));
    await call("PATCH", `scim/v2/Groups/${id}`, patch({ op: "replace", path: "displayName", value: "ops" }));
    expect((await call("GET", `scim/v2/Groups/${id}?excludedAttributes=members`)).body).toMatchObject({ displayName: "ops" });
    expect((await call("GET", `scim/v2/Groups/${id}?excludedAttributes=members`)).body.members).toBeUndefined();
    expect((await call("PUT", `scim/v2/Groups/${id}`, { displayName: "ops", members: [{ value: BOB }] })).body.members).toHaveLength(1);
    expect((await call("GET", `scim/v2/Groups?filter=${encodeURIComponent('displayName eq "OPS"')}`)).body.totalResults).toBe(1);
    expect((await call("DELETE", `scim/v2/Groups/${id}`)).status).toBe(204);
    expect((await call("GET", `scim/v2/Groups/${id}`)).status).toBe(404);
    expect(scimGroupsOf(PIA)).toEqual([]);
  });

  it("refuses an unknown member and a duplicate name", async () => {
    expect((await call("POST", "scim/v2/Groups", { displayName: "devs", members: [{ value: randomUUID() }] })).status).toBe(400);
    expect((await call("POST", "scim/v2/Groups", { displayName: "devs" })).status).toBe(201);
    expect((await call("POST", "scim/v2/Groups", { displayName: "DEVS" })).status).toBe(409);
    expect((await call("POST", "scim/v2/Groups", {})).status).toBe(400);
  });

  it("refuses a write over 50,000 members in total with `full`, and the file stays as it was", async () => {
    const file = readScimFile();
    const ids = Array.from({ length: 9_000 }, () => randomUUID());
    const t = new Date().toISOString();
    // five groups of 9,000 and one of 4,999 members: 49,999 in all. The file is written directly: a sync of that size would take long.
    const groups = [0, 1, 2, 3, 4].map((n) => ({ id: randomUUID(), displayName: `g${n}`, members: ids, created: t, changed: t }));
    groups.push({ id: randomUUID(), displayName: "rest", members: ids.slice(0, 4_999), created: t, changed: t });
    const links = ids.map((id, i) => ({ id, userName: `u${i}`, created: t, changed: t }));
    const accounts = ids.map((id): User => ({ id, name: "X", email: providerEmail(id), role: "user", status: "active", source: "provider", workspace: "default", created: t, lastSignIn: null }));
    withAuthLock(() => writeUsersFileLocked({ ...readUsersFile(), users: [...readUsersFile().users, ...accounts] }));
    writeFileSync(scimPath(), JSON.stringify({ ...file, users: [...file.users, ...links], groups }));
    expect((await call("POST", "scim/v2/Groups", { displayName: "one", members: [{ value: PIA }] })).status).toBe(201); // exactly 50,000
    const before = readFileSync(scimPath(), "utf8");
    const r = await call("POST", "scim/v2/Groups", { displayName: "extra", members: [{ value: BOB }] });
    expect(r.status).toBe(400);
    expect(r.body.scimType).toBe("full");
    expect(readFileSync(scimPath(), "utf8")).toBe(before);
  }, 20_000);

  it("writes audit lines with the group id and never a name", async () => {
    const made = await call("POST", "scim/v2/Groups", { displayName: "secret-team", members: [{ value: PIA }] });
    await call("PATCH", `scim/v2/Groups/${made.body.id}`, patch({ op: "replace", path: "displayName", value: "renamed-team" }));
    const lines = auditLines().filter((l) => l.action === "scim-group-change");
    expect(lines.map((l) => [l.target, l.detail, l.by])).toEqual([[made.body.id, "created", "scim"], [made.body.id, "renamed", "scim"]]);
    const all = readFileSync(auditPath(), "utf8");
    for (const secret of ["secret-team", "renamed-team", "pia@example.invalid", "bob@example.invalid"]) expect(all).not.toContain(secret);
  });
});

describe("bodies", () => {
  it("refuses a wrong content type, a body over 1 MB, a cut-off body and a JSON array", async () => {
    expect((await call("POST", "scim/v2/Users", "x", { type: "text/plain" })).status).toBe(415);
    const big = await call("POST", "scim/v2/Users", `{"userName":"${"a".repeat(1_100_000)}"}`);
    expect(big.status).toBe(413);
    expect(big.headers.connection).toBe("close");
    const cut = new Readable({ read() { this.destroy(new Error("gone")); } });
    expect((await call("POST", "scim/v2/Users", undefined, { raw: cut })).status).toBe(400);
    expect((await call("POST", "scim/v2/Users", "[]")).status).toBe(400);
    expect((await call("POST", "scim/v2/Users", "{nope")).body.scimType).toBe("invalidSyntax");
  });

  it("limits a client to 300 calls a minute", async () => {
    let last = 0;
    for (let i = 0; i < 301; i++) last = (await call("GET", "scim/v2/Users")).status;
    expect(last).toBe(429);
  });
});

describe("pure helpers", () => {
  it("parses an equality filter only", () => {
    expect(parseScimFilter('userName eq "a b"', ["userName"])).toEqual({ attr: "userName", value: "a b" });
    expect(() => parseScimFilter('username ne "a"', ["userName"])).toThrow();
    expect(() => parseScimFilter('displayName eq "a"', ["userName"])).toThrow();
  });

  it("reads the Entra forms of a patch and builds the name", () => {
    expect(userPatch(patch({ op: "Replace", path: "active", value: "False" }, { op: "add", value: { "name.givenName": "A", userName: "u@example.invalid" } }, { op: "replace", path: "emails[type eq \"work\"].value", value: "x" }))).toEqual({ active: false, given: "A", userName: "u@example.invalid" });
    expect(() => userPatch({ Operations: "no" })).toThrow();
    expect(accountName(readUserBody({ name: { givenName: "Ann", familyName: "Lee" }, userName: "al" }), true)).toBe("Ann Lee");
    expect(accountName({ userName: "al\u0007" }, true)).toBe("al");
    expect(accountName({}, false)).toBeUndefined();
    expect(accountName({ displayName: "x".repeat(300) }, false)).toHaveLength(100);
  });

  it("patches a group in each form", () => {
    const cur = { displayName: "a", members: [PIA] };
    expect(applyGroupPatch(cur, patch({ op: "replace", value: { displayName: "b", members: [{ value: BOB }] } }))).toEqual({ displayName: "b", members: [BOB] });
    expect(applyGroupPatch(cur, patch({ op: "remove", path: "members" })).members).toEqual([]);
    expect(applyGroupPatch(cur, patch({ op: "add", path: "members", value: [{ value: PIA }] })).members).toEqual([PIA]);
  });

  it("pages a list", () => {
    expect(listResponse([1, 2, 3], "x", "y")).toMatchObject({ totalResults: 3, startIndex: 1, itemsPerPage: 3 });
    expect(listResponse([1, 2, 3], "3", "0").Resources).toEqual([]);
    expect(listResponse(Array.from({ length: 300 }, (_, i) => i), null, "999").itemsPerPage).toBe(200);
  });
});

describe("groups of the directory in the identity provider mapping", () => {
  const COOKIE = "scf_session_test";
  const req = { method: "GET", url: "/api/session", headers: {}, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage;
  let rows: GroupRole[];
  let answer: IdentityAnswer | null;

  beforeEach(() => {
    rows = [{ group: "devs", role: "user", workspace: "team-a" }];
    answer = { id: PIA, name: "Pia", roles: ["user"] };
    createRole("reader", ["see-work"]);
    supplyWorkspaces({ owner: "test", plugin: "test", store: { list: () => [{ id: "team-a", name: "A", members: [] }] }, report: () => {} });
    supplyIdentity({ owner: "test", plugin: "test", report: () => {}, provider: { resolve: () => answer } });
  });
  afterEach(() => {
    disposeIdentity("test");
    disposeWorkspaces("test");
  });
  const signIn = () => providerSignIn(req, COOKIE, undefined, () => rows);

  it("gives the grants of a row to a linked person in the SCIM group, with no provider groups", async () => {
    await call("POST", "scim/v2/Users", newUser());
    await call("POST", "scim/v2/Groups", { displayName: "devs", members: [{ value: PIA }] });
    const r = await signIn();
    expect(r.kind).toBe("ok");
    expect(getUser(PIA)).toMatchObject({ grants: [{ role: "user", workspace: "team-a" }], groupAccess: { workspaces: ["team-a"] } });
  });

  it("gives no access to a linked person in no matching group", async () => {
    await call("POST", "scim/v2/Users", newUser());
    expect(await signIn()).toEqual({ kind: "no-access", id: PIA });
  });

  it("keeps the provider's own role when there is no token", async () => {
    await call("POST", "scim/v2/Users", newUser());
    await call("POST", "scim/v2/Groups", { displayName: "devs", members: [{ value: PIA }] });
    clearScimToken("cli");
    const r = await signIn();
    expect(r.kind).toBe("ok");
    expect(getUser(PIA)?.groupAccess).toBeUndefined();
  });

  it("refuses a person the directory blocked", async () => {
    await call("POST", "scim/v2/Users", newUser());
    await call("POST", "scim/v2/Groups", { displayName: "devs", members: [{ value: PIA }] });
    await call("PATCH", `scim/v2/Users/${PIA}`, patch({ op: "replace", path: "active", value: false }));
    expect(await signIn()).toEqual({ kind: "blocked", id: PIA });
  });
});

describe("scf user scim", () => {
  const io = (out: string[]): UserIo => ({ isTTY: false, ask: async () => "", askHidden: async () => "", readStdinLine: async () => undefined, out: (l) => void out.push(l) });

  it("makes and removes the token", async () => {
    const out: string[] = [];
    expect(await userCommand({ positionals: ["scim", "token"], values: {} }, io(out))).toBe(0);
    const printed = /scf_scim_[A-Za-z0-9_-]{43}/.exec(out.join("\n"))?.[0] ?? "";
    expect(scimTokenFits(printed)).toBe(true);
    expect(scimTokenFits(token)).toBe(false); // a new token replaces the old one
    const off: string[] = [];
    await userCommand({ positionals: ["scim", "off"], values: {} }, io(off));
    await userCommand({ positionals: ["scim", "off"], values: {} }, io(off));
    expect(off).toEqual(["SCIM is off", "SCIM was not set up"]);
  });

  it("checks its syntax", async () => {
    for (const positionals of [["scim"], ["scim", "nope"], ["scim", "token", "x"]]) await expect(userCommand({ positionals, values: {} }, io([]))).rejects.toThrow(/scf user scim/);
  });
});
