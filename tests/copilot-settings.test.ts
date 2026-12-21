// The Copilot token routes (#1694), called as functions: no server. The secret store is the fake Keychain.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COPILOT_TOKEN_ACCOUNT, COPILOT_TOKEN_SERVICE } from "../src/auth/copilot-token.js";
import * as copilot from "../src/auth/copilot-token.js";
import { StoreError } from "../src/auth/store.js";
import type { User } from "../src/auth/users.js";
import { KeyError, KeyRemoveUnconfirmed, setKeychainBackendForTests } from "../src/credentials/keychain.js";
import { copilotTokenRoutes } from "../src/server/api-copilot-token.js";
import type { Route } from "../src/server/server.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

// Lets a test make the call fail after the real change was made (a lock that does not release).
vi.mock("../src/auth/copilot-token.js", async (orig) => {
  const m = await orig<typeof import("../src/auth/copilot-token.js")>();
  return { ...m, setCopilotToken: vi.fn(m.setCopilotToken), clearCopilotToken: vi.fn(m.clearCopilotToken) };
});

// Built at run time, so this file holds no token-shaped string.
const TOKEN = "fake-" + "Cq5".repeat(10);
const VARS = ["FACTORY_HOME", "COPILOT_GITHUB_TOKEN", "SCF_SECURITY_BIN", "SCF_CREDENTIAL_KEY_FILE", "SCF_CREDENTIAL_OLD_KEY_FILE"];
const ADMIN_ID = "6f1f2f4e-3c1a-4c53-9a53-0a4b8d0a1111";
type Ctx = Parameters<Route>[0];
type Req = Parameters<Route>[1];
type Res = Parameters<Route>[2];

/** The test doubles of the route: it reads only `diagLog` of the context, the body and headers of the request, and `writeHead`/`end` of the answer. */
const doubles = (logs: string[], body?: unknown) => ({
  ctx: { diagLog: (m: string) => void logs.push(m) } as unknown as Ctx,
  req: Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { headers: { "content-type": "application/json" } }) as unknown as Req,
});
const admin = { id: ADMIN_ID, role: "admin" } as unknown as User;

let dir: string;
let home: string;
let kc: FakeKeychain;
let logs: string[];
let seen: string[];
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of VARS) saved[k] = process.env[k];
  delete process.env.COPILOT_GITHUB_TOKEN;
  delete process.env.SCF_CREDENTIAL_KEY_FILE;
  delete process.env.SCF_CREDENTIAL_OLD_KEY_FILE;
  dir = mkdtempSync(join(tmpdir(), "copilot-settings-"));
  home = join(dir, "data");
  mkdirSync(home);
  process.env.FACTORY_HOME = home;
  kc = fakeKeychain();
  logs = [];
  seen = [];
});
afterEach(() => {
  kc.remove();
  for (const k of VARS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(dir, { recursive: true, force: true });
});

const auditText = () => (existsSync(join(home, "audit.jsonl")) ? readFileSync(join(home, "audit.jsonl"), "utf8") : "");
const auditLines = () => auditText().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
const stored = () => kc.items()[`${COPILOT_TOKEN_SERVICE}\0${COPILOT_TOKEN_ACCOUNT}`];

/** Calls the route. An HttpError becomes `{ status, body: message }`; `handled: false` when the route let the request pass. */
async function call(method: string, seg: string[], body?: unknown): Promise<{ status?: number; body?: unknown; handled: boolean }> {
  const { ctx, req } = doubles(logs, body);
  const out: { status?: number; body?: string } = {};
  const res = { writeHead: (s: number) => void (out.status = s), end: (b: string) => void (out.body = b) } as unknown as Res;
  try {
    const handled = await copilotTokenRoutes(ctx, req, res, seg, method, admin);
    if (out.body !== undefined) seen.push(out.body);
    return { status: out.status, body: out.body === undefined ? undefined : JSON.parse(out.body), handled };
  } catch (e) {
    const status = typeof e === "object" && e !== null && "status" in e && typeof e.status === "number" ? e.status : 500;
    const message = e instanceof Error ? e.message : "";
    seen.push(message);
    return { status, body: message, handled: true };
  }
}
const put = (token: unknown) => call("PUT", ["admin", "copilot", "token"], { token });
const get = () => call("GET", ["admin", "copilot"]);
const del = () => call("DELETE", ["admin", "copilot", "token"]);

/** Every answer, every diagnostic line and the audit log of this test: none holds the token. */
const expectNoLeak = () => {
  expect(seen.join("\n")).not.toContain(TOKEN);
  expect(logs.join("\n")).not.toContain(TOKEN);
  expect(auditText()).not.toContain(TOKEN);
};

describe("GET /api/admin/copilot", () => {
  it("says that no token is stored, and nothing else", async () => {
    const r = await get();
    expect(r).toMatchObject({ status: 200, body: { tokenSet: false } });
    expect(Object.keys(r.body as object)).toEqual(["tokenSet"]);
  });

  it("says no token when the system has no secret store, and logs nothing", async () => {
    setKeychainBackendForTests({
      bin: process.env.SCF_SECURITY_BIN ?? "",
      run: () => {
        throw new KeyError("unsupported", "no secret store");
      },
    });
    try {
      expect(await get()).toMatchObject({ status: 200, body: { tokenSet: false } });
      expect(logs).toEqual([]);
    } finally {
      setKeychainBackendForTests(undefined);
    }
  });

  it("answers 500 in fixed words when the store cannot be read", async () => {
    kc.fail("find");
    const r = await get();
    expect(r.status).toBe(500);
    expect(r.body).toBe("the secret store could not be read; see the server log");
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^copilot token: /);
  });
});

describe("PUT /api/admin/copilot/token", () => {
  it("stores the token, GET says so, and one audit line is written", async () => {
    expect(await put(TOKEN)).toMatchObject({ status: 200, body: { tokenSet: true } });
    expect(stored()).toBe(TOKEN);
    expect(await get()).toMatchObject({ status: 200, body: { tokenSet: true } });
    const lines = auditLines().filter((l) => l.action === "copilot-token-set");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ result: "ok", by: ADMIN_ID });
    expectNoLeak();
  });

  it("refuses bad values with 400, without storing or auditing", async () => {
    expect(await put(42)).toMatchObject({ status: 400, body: "the token must be text" });
    for (const bad of ["short77", "has a space in it-xxxxxxxx", "x".repeat(4097)]) {
      const r = await put(bad);
      expect(r.status).toBe(400);
      expect(String(r.body)).toContain("the token must");
    }
    expect(stored()).toBeUndefined();
    expect(auditLines()).toEqual([]);
  });

  it("answers 500 in fixed words when the store refuses", async () => {
    kc.fail("add");
    const r = await put(TOKEN);
    expect(r).toMatchObject({ status: 500, body: "the token was not stored; see the server log" });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^copilot token: keychain /);
    expectNoLeak();
  });

  it("does not claim 'not stored' when the write was made but could not be read back (real chain)", async () => {
    kc.fail("find"); // the add works, the read back fails: the real code throws KeyWriteUnconfirmed
    const r = await put(TOKEN);
    expect(r.status).toBe(500);
    expect(r.body).toBe("the token may have been stored, but the change could not be confirmed; see the server log");
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^copilot token: keychain /);
    expect(stored()).toBe(TOKEN);
    expectNoLeak();
  });

  it("does not claim 'not stored' when the lock could not be released after the change", async () => {
    const real = vi.mocked(copilot.setCopilotToken).getMockImplementation();
    vi.mocked(copilot.setCopilotToken).mockImplementationOnce((...a) => {
      real?.(...a);
      throw new StoreError("cannot-write", join(home, "auth.lock"), "cannot be unlocked (EACCES)");
    });
    const r = await put(TOKEN);
    expect(r.status).toBe(500);
    expect(r.body).toBe("the token may have been stored, but the change could not be confirmed; see the server log");
    expect(logs).toEqual(["copilot token: auth.lock cannot-write"]);
    expect(stored()).toBe(TOKEN);
    expectNoLeak();
  });
});

describe("DELETE /api/admin/copilot/token", () => {
  it("removes the token, can be repeated, and audits each call", async () => {
    await put(TOKEN);
    expect(await del()).toMatchObject({ status: 200, body: { removed: true } });
    expect(await del()).toMatchObject({ status: 200, body: { removed: false } });
    expect(stored()).toBeUndefined();
    expect(auditLines().filter((l) => l.action === "copilot-token-clear")).toHaveLength(2);
    expectNoLeak();
  });

  it("answers 500 in fixed words when the store refuses", async () => {
    await put(TOKEN);
    kc.fail("delete");
    const r = await del();
    expect(r).toMatchObject({ status: 500, body: "the token was not removed; see the server log" });
    expect(logs).toHaveLength(1);
    expectNoLeak();
  });

  it("does not claim 'not removed' when the removal was not confirmed by the secret store", async () => {
    await put(TOKEN);
    const real = vi.mocked(copilot.clearCopilotToken).getMockImplementation();
    vi.mocked(copilot.clearCopilotToken).mockImplementationOnce((...a) => {
      real?.(...a);
      throw new KeyRemoveUnconfirmed("the Keychain did not confirm the removal");
    });
    const r = await del();
    expect(r.status).toBe(500);
    expect(r.body).toBe("the token may have been removed, but the change could not be confirmed; see the server log");
    expect(logs).toEqual(["copilot token: keychain failed"]);
    expectNoLeak();
  });

  it("does not claim 'not removed' when the lock could not be released after the change", async () => {
    await put(TOKEN);
    const real = vi.mocked(copilot.clearCopilotToken).getMockImplementation();
    vi.mocked(copilot.clearCopilotToken).mockImplementationOnce((...a) => {
      real?.(...a);
      throw new StoreError("cannot-write", join(home, "auth.lock"), "cannot be unlocked (EACCES)");
    });
    const r = await del();
    expect(r.status).toBe(500);
    expect(r.body).toBe("the token may have been removed, but the change could not be confirmed; see the server log");
    expectNoLeak();
  });
});

describe("other requests", () => {
  it("are not handled", async () => {
    expect((await call("POST", ["admin", "copilot", "token"])).handled).toBe(false);
    expect((await call("GET", ["admin", "copilot", "x"])).handled).toBe(false);
    expect((await call("GET", ["admin", "mail"])).handled).toBe(false);
  });
});
