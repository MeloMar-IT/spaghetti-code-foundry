// The AI account routes (#1376): one server for all cases; no answer, log line or audit line may hold a secret.
// test-budget: about 30 s alone, mostly the one-time transform of the server code it starts; the cases themselves take a few seconds.
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AI_ACCOUNTS_OWNER } from "../src/auth/ai-accounts.js";
import { auditPath } from "../src/auth/audit.js";
import { oldKeysLeft } from "../src/credentials/store.js";
import { neverGranted } from "../src/server/permissions.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs, type TestSession } from "./helpers/session.js";

const failWrite = vi.hoisted(() => ({ on: false }));
vi.mock("../src/auth/audit.js", async (original) => {
  const real = await original<typeof import("../src/auth/audit.js")>();
  return {
    ...real,
    prepareAuditLocked: (by: string, event: Parameters<typeof real.prepareAuditLocked>[1]) => {
      const log = real.prepareAuditLocked(by, event);
      return failWrite.on ? { write: () => { throw new Error("no space"); }, close: () => log.close() } : log;
    },
    prepareAuditBatchLocked: (by: string, events: Parameters<typeof real.prepareAuditBatchLocked>[1], time?: string) => {
      const log = real.prepareAuditBatchLocked(by, events, time);
      return failWrite.on ? { write: () => { throw new Error("no space"); }, close: () => log.close() } : log;
    },
  };
});

let tmp: string;
let saved: string | undefined;
let kc: FakeKeychain;
let base: string;
let close: () => void;
let admin: TestSession;
let ann: TestSession;
let annId: string;
const logs: string[] = [];
const answers: string[] = [];
const secret = "placeholder-Mn4-not-a-real-value";

async function call(who: TestSession, method: string, path: string, body?: unknown) {
  const r = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...who.headers(method) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  answers.push(text);
  return { status: r.status, body: JSON.parse(text) };
}

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  tmp = mkdtempSync(join(tmpdir(), "ai-api-"));
  process.env.FACTORY_HOME = join(tmp, "home");
  kc = fakeKeychain();
  ({ close, base } = await startTestServer({
    repo: tmp,
    runsDir: join(tmp, "runs"),
    claudeBin: resolve("tests/fixtures/fake-claude.mjs"),
    watchers: false,
    log: (m) => void logs.push(m),
  }));
  admin = await signInAs(base);
  ann = await signInAs(base, { name: "Ann", email: "ann@example.com", role: "user" });
  annId = (await call(admin, "GET", "/api/users")).body.find((u: { email: string }) => u.email === "ann@example.com").id;
});
afterAll(() => {
  close();
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});

describe("the AI account routes", () => {
  it("adds, lists, assigns and refuses to remove an account in use", async () => {
    const made = await call(admin, "POST", "/api/admin/ai-accounts", { name: "Team Claude", kind: "claude-oauth-token", secret });
    expect(made.status).toBe(201);
    expect(Object.keys(made.body)).toEqual(["id", "name", "kind", "created", "fingerprint", "ready", "assigned"]);
    const id = made.body.id as string;
    expect((await call(admin, "POST", "/api/admin/ai-accounts", { name: "team claude", kind: "claude-oauth-token", secret })).status).toBe(409);
    expect((await call(admin, "POST", "/api/admin/ai-accounts", { name: "x", kind: "nope", secret })).status).toBe(400);

    const set = await call(admin, "PUT", `/api/users/${annId}/ai-account`, { claude: id });
    expect(set).toMatchObject({ status: 200, body: { userId: annId, claude: { id, name: "Team Claude" }, codex: null } });
    expect((await call(admin, "PUT", `/api/users/${annId}/ai-account`, { codex: id })).status).toBe(400);
    expect((await call(admin, "PUT", `/api/users/${annId}/ai-account`, {})).status).toBe(400);
    const list = await call(admin, "GET", "/api/admin/ai-accounts");
    expect(list.body[0].assigned).toEqual([{ userId: annId, agent: "claude", userName: "Ann" }]);
    expect((await call(admin, "GET", "/api/admin/credentials")).body.filter((c: { owner: string }) => c.owner === AI_ACCOUNTS_OWNER)).toEqual([]);

    expect((await call(admin, "DELETE", `/api/admin/ai-accounts/${id}`)).status).toBe(409);
    for (const [method, path] of [["GET", "/api/admin/ai-accounts"], ["POST", "/api/admin/ai-accounts"], ["DELETE", `/api/admin/ai-accounts/${id}`], ["PUT", `/api/users/${annId}/ai-account`]]) {
      expect(await call(ann, method!, path!, method === "GET" || method === "DELETE" ? undefined : {})).toEqual({ status: 403, body: { error: "not allowed for your role" } });
    }
    await call(admin, "PUT", `/api/users/${annId}/ai-account`, { claude: null });
    expect(await call(admin, "DELETE", `/api/admin/ai-accounts/${id}`)).toEqual({ status: 200, body: { ok: true } });
    expect((await call(admin, "GET", "/api/admin/ai-accounts")).body).toEqual([]);
  });

  it("takes a person's e-mail and an AI account's name instead of ids (#1515)", async () => {
    const id = (await call(admin, "POST", "/api/admin/ai-accounts", { name: "Team X", kind: "claude-oauth-token", secret })).body.id as string;
    const mixed = encodeURIComponent("Ann@Example.COM");
    expect(await call(admin, "PUT", `/api/users/${mixed}/ai-account`, { claude: "Team X" })).toMatchObject({ status: 200, body: { userId: annId, claude: { id } } });
    expect(await call(admin, "PUT", `/api/users/${mixed}/ai-account`, { claude: "team x" })).toEqual({ status: 404, body: { error: 'no AI account with the name "team x"' } });
    expect(await call(admin, "PUT", `/api/users/${mixed}/ai-account`, { claude: "nope" })).toEqual({ status: 404, body: { error: 'no AI account with the name "nope"' } });
    expect(await call(admin, "PUT", "/api/users/nobody%40example.com/ai-account", { claude: "Team X" })).toEqual({ status: 404, body: { error: 'no person with the e-mail "nobody@example.com"' } });
    const forbidden = { status: 403, body: { error: "not allowed for your role" } };
    expect(await call(ann, "PUT", `/api/users/${mixed}/ai-account`, { claude: "Team X" })).toEqual(forbidden);
    expect(await call(ann, "PUT", "/api/users/nobody%40example.com/ai-account", { claude: "Team X" })).toEqual(forbidden);
    expect(await call(admin, "DELETE", "/api/admin/ai-accounts/Team%20X")).toMatchObject({ status: 409 }); // still in use
    await call(admin, "PUT", `/api/users/${annId}/ai-account`, { claude: null });
    expect(await call(admin, "DELETE", "/api/admin/ai-accounts/Team%20X")).toEqual({ status: 200, body: { ok: true } });
    // an unknown UUID is still read as an id, even when an account is named like it
    const gone = (await call(admin, "POST", "/api/admin/ai-accounts", { name: "Gone", kind: "claude-oauth-token", secret })).body.id as string;
    await call(admin, "DELETE", `/api/admin/ai-accounts/${gone}`);
    const other = (await call(admin, "POST", "/api/admin/ai-accounts", { name: gone, kind: "claude-oauth-token", secret })).body.id as string;
    await call(admin, "DELETE", `/api/admin/ai-accounts/${gone}`);
    expect((await call(admin, "GET", "/api/admin/ai-accounts")).body.map((a: { id: string }) => a.id)).toEqual([other]);
    await call(admin, "DELETE", `/api/admin/ai-accounts/${other}`);
    const audit = readFileSync(auditPath(), "utf8");
    expect(audit).not.toContain("Ann@Example.COM");
    expect(audit).toContain(annId);
  });

  it("gives the id and a retry by id when old keys stay after removing by name (#1523)", async () => {
    const id = (await call(admin, "POST", "/api/admin/ai-accounts", { name: "Leftover", kind: "claude-oauth-token", secret })).body.id as string;
    const retry = `scf admin ai-account-remove ${id}`;
    const partial = { status: 500, body: { id, retry, error: expect.stringContaining(retry) } };
    kc.fail("delete");
    try {
      expect(await call(admin, "DELETE", "/api/admin/ai-accounts/Leftover")).toEqual(partial);
      expect(await call(admin, "DELETE", "/api/admin/ai-accounts/Leftover")).toEqual({ status: 404, body: { error: 'no AI account with the name "Leftover"' } });
      expect(await call(admin, "DELETE", `/api/admin/ai-accounts/${id}`)).toEqual(partial);
    } finally {
      kc.fail();
    }
    expect(await call(admin, "DELETE", `/api/admin/ai-accounts/${id}`)).toEqual({ status: 200, body: { ok: true } });
    expect(kc.items()).toEqual({});
    expect((await call(admin, "DELETE", `/api/admin/ai-accounts/${id}`)).status).toBe(404);
  });

  it("names a UUID-shaped account with name: (#1523)", async () => {
    const name = randomUUID();
    const id = (await call(admin, "POST", "/api/admin/ai-accounts", { name, kind: "claude-oauth-token", secret })).body.id as string;
    expect(await call(admin, "PUT", `/api/users/${annId}/ai-account`, { claude: `name:${name}` })).toMatchObject({ status: 200, body: { claude: { id, name } } });
    expect((await call(admin, "PUT", `/api/users/${annId}/ai-account`, { claude: name })).status).toBe(404); // read as an unknown id
    await call(admin, "PUT", `/api/users/${annId}/ai-account`, { claude: null });
    expect(await call(admin, "DELETE", `/api/admin/ai-accounts/${encodeURIComponent(`name:${name}`)}`)).toEqual({ status: 200, body: { ok: true } });
    expect((await call(admin, "GET", "/api/admin/ai-accounts")).body.map((a: { id: string }) => a.id)).not.toContain(id);
  });

  it("never assigns or removes an account literally named name:<uuid> when <uuid> is asked for (#1523)", async () => {
    const uuid = randomUUID();
    const name = `name:${uuid}`;
    const id = (await call(admin, "POST", "/api/admin/ai-accounts", { name, kind: "claude-oauth-token", secret })).body.id as string;
    const keys = kc.items();
    const missing = { status: 404, body: { error: `no AI account with the name "${uuid}"` } };
    expect(await call(admin, "PUT", `/api/users/${annId}/ai-account`, { claude: name })).toEqual(missing);
    expect(await call(admin, "DELETE", `/api/admin/ai-accounts/${encodeURIComponent(name)}`)).toEqual(missing);
    expect((await call(admin, "GET", "/api/admin/ai-accounts")).body).toContainEqual(expect.objectContaining({ id, ready: true, assigned: [] }));
    expect(kc.items()).toEqual(keys);
    expect(await call(admin, "DELETE", `/api/admin/ai-accounts/${encodeURIComponent(`name:${name}`)}`)).toEqual({ status: 200, body: { ok: true } });
  });

  it("refuses a name with a slash in the path, so that Team/ never reads as Team (#1515)", async () => {
    const team = (await call(admin, "POST", "/api/admin/ai-accounts", { name: "Team", kind: "claude-oauth-token", secret })).body.id as string;
    const slashed = await call(admin, "POST", "/api/admin/ai-accounts", { name: "Team/", kind: "claude-oauth-token", secret });
    expect(slashed.status).toBe(201);
    const refusal = { status: 400, body: { error: "a name or e-mail with a slash or a backslash cannot be given in the path; use the id" } };
    expect(await call(admin, "DELETE", "/api/admin/ai-accounts/Team%2F")).toEqual(refusal);
    expect(await call(admin, "DELETE", "/api/admin/ai-accounts/Team/")).toEqual(refusal);
    expect(await call(admin, "PUT", `/api/users/${encodeURIComponent("Ann@Example.com")}%2F/ai-account`, { claude: "Team" })).toEqual(refusal);
    const names = (await call(admin, "GET", "/api/admin/ai-accounts")).body.map((a: { name: string }) => a.name);
    expect(names).toEqual(expect.arrayContaining(["Team", "Team/"]));
    expect(await call(admin, "DELETE", `/api/admin/ai-accounts/${slashed.body.id as string}`)).toEqual({ status: 200, body: { ok: true } });
    expect(await call(admin, "DELETE", `/api/admin/ai-accounts/${team}`)).toEqual({ status: 200, body: { ok: true } });
  });

  it("removes the assignment of a deleted person", async () => {
    const id = (await call(admin, "POST", "/api/admin/ai-accounts", { name: "Codex", kind: "openai-api-key", secret })).body.id as string;
    await call(admin, "PUT", `/api/users/${annId}/ai-account`, { codex: id });
    expect((await call(admin, "DELETE", `/api/users/${annId}`)).status).toBe(200);
    expect((await call(admin, "GET", "/api/admin/ai-accounts")).body[0].assigned).toEqual([]);
  });

  it("says that a change was made when it is not in the audit log", async () => {
    failWrite.on = true;
    try {
      const r = await call(admin, "POST", "/api/admin/ai-accounts", { name: "Unlogged", kind: "anthropic-api-key", secret });
      expect(r).toEqual({ status: 500, body: { error: "the AI account change was made but is not in the audit log" } });
    } finally {
      failWrite.on = false;
    }
  });

  it("keeps the old-key warning and the id when the removal is not in the audit log (#1597)", async () => {
    const id = (await call(admin, "POST", "/api/admin/ai-accounts", { name: "Unlogged Leftover", kind: "claude-oauth-token", secret })).body.id as string;
    const retry = `scf admin ai-account-remove ${id}`;
    const byName = "/api/admin/ai-accounts/Unlogged%20Leftover";
    kc.fail("delete");
    failWrite.on = true;
    try {
      const r = await call(admin, "DELETE", byName);
      expect(r).toEqual({ status: 500, body: { id, retry, error: expect.stringContaining(retry) } });
      expect(r.body.error).toContain("is not in the audit log");
      expect(await call(admin, "DELETE", byName)).toEqual({ status: 404, body: { error: 'no AI account with the name "Unlogged Leftover"' } });
    } finally {
      kc.fail();
      failWrite.on = false;
    }
    expect(await call(admin, "DELETE", `/api/admin/ai-accounts/${id}`)).toEqual({ status: 200, body: { ok: true } });
    // other accounts of this file still exist, so the current key stays; no old key does
    expect(oldKeysLeft()).toBe(0);
    expect(Object.keys(kc.items())).toHaveLength(1);
    const lines = readFileSync(auditPath(), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toContainEqual(expect.objectContaining({ action: "ai-account-remove", result: "ok", target: id }));
  });

  it("gives the id when a removal without leftovers is not in the audit log (#1597)", async () => {
    const id = (await call(admin, "POST", "/api/admin/ai-accounts", { name: "Unlogged Remove", kind: "claude-oauth-token", secret })).body.id as string;
    failWrite.on = true;
    try {
      const r = await call(admin, "DELETE", "/api/admin/ai-accounts/Unlogged%20Remove");
      expect(r).toEqual({ status: 500, body: { error: "the AI account change was made but is not in the audit log", id } });
    } finally {
      failWrite.on = false;
    }
    expect((await call(admin, "GET", "/api/admin/ai-accounts")).body.map((a: { id: string }) => a.id)).not.toContain(id);
  });

  it("is never granted to a service account", () => {
    for (const path of ["admin/ai-accounts", "admin/ai-accounts/:id", "users/:id/ai-account"]) expect(neverGranted(path), path).toBe(true);
  });

  it("never shows the secret", () => {
    for (const text of [...answers, ...logs, readFileSync(auditPath(), "utf8")]) expect(text).not.toContain(secret);
  });
});
