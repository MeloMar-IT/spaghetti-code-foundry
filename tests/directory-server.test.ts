import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { disposeDirectory, supplyDirectory, type DirectoryAnswer } from "../src/auth/directory.js";
import { disposeIdentity, supplyIdentity } from "../src/auth/identity.js";
import { forgetDirectoryChecks } from "../src/server/identity-session.js";
import { startTestServer } from "./helpers/port.js";
import { TEST_PASSWORD, signInAs } from "./helpers/session.js";

// The directory through a real server (#1708). The directory is an in-memory fake with case-sensitive user names.

const STAFF = "CN=Staff,OU=A,DC=example,DC=invalid";
const PASSWORD = "fake-test-value";
const ADMINS = "CN=Admins,OU=A,DC=example,DC=invalid";
const CONFIG = `identity:\n  group_roles:\n    - group: "${STAFF}"\n      role: user\n      workspace: default\n    - group: "${ADMINS}"\n      role: admin\n`;

let tmp: string;
let srv: Awaited<ReturnType<typeof startTestServer>>;
let logs: string[];
let people: Map<string, { password: string; answer: DirectoryAnswer }>;
let calls: { signIn: number; lookup: number };
let lookupMode: "ok" | "gone" | "throw";
let throttleNow = Date.now();

const PIA: DirectoryAnswer = { id: randomUUID(), name: "Pia", groups: [STAFF] };

/** The server starts once for the file; each test gets a fresh fake directory. */
async function bootServer() {
  tmp = mkdtempSync(join(tmpdir(), "factory-directory-"));
  const home = join(tmp, "home");
  mkdirSync(home, { recursive: true });
  process.env.FACTORY_HOME = home;
  writeFileSync(join(home, "config.yaml"), CONFIG);
  logs = [];
  srv = await startTestServer({ repo: tmp, runsDir: join(tmp, "runs"), watchers: false, sessionRecheckMs: 50, signInClock: () => throttleNow, claudeBin: resolve("tests/fixtures/fake-claude.mjs"), log: (m) => logs.push(m) });
}
function supplyFake() {
  throttleNow += 3_600_000; // the sign-in limit of the earlier tests has run out; the server is shared
  logs.length = 0;
  calls = { signIn: 0, lookup: 0 };
  lookupMode = "ok";
  people = new Map([["Pia", { password: PASSWORD, answer: PIA }]]);
  const r = supplyDirectory({
    owner: "test",
    plugin: "test",
    report: (reason) => logs.push(`problem: ${reason}`),
    directory: {
      signIn: (c) => {
        calls.signIn++;
        if (c.username === "boom") throw new Error("SECRET-TEXT");
        const p = people.get(c.username);
        return p && p.password === c.password ? p.answer : null;
      },
      lookup: (id) => {
        calls.lookup++;
        if (lookupMode === "throw") throw new Error("SECRET-TEXT");
        return lookupMode === "gone" ? null : ([...people.values()].find((p) => p.answer.id === id)?.answer ?? null);
      },
    },
  });
  expect(r).toBe("ok");
}
beforeAll(bootServer);
beforeEach(supplyFake);
afterEach(() => {
  disposeDirectory("test");
  disposeIdentity("test");
  forgetDirectoryChecks();
});
afterAll(() => {
  srv?.close();
  rmSync(tmp, { recursive: true, force: true });
});

const signIn = (email: string, password: string) =>
  fetch(`${srv.base}/api/session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) });
const get = (path: string, cookie: string) => fetch(srv.base + path, { headers: { cookie } });
async function enter(email = "Pia", password = PASSWORD) {
  const res = await signIn(email, password);
  const text = await res.text();
  expect(res.status, text).toBe(200);
  return { cookie: res.headers.getSetCookie()[0]!.split(";")[0]!, body: JSON.parse(text) as { user: { provider?: boolean; role: string; id: string } } };
}
const auditLines = () => readFileSync(join(process.env.FACTORY_HOME!, "audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { action: string; result: string; target?: string });

describe("directory sign-in through POST /api/session", () => {
  it("signs in with the typed user name and the role of the row", async () => {
    const s = await enter();
    expect(s.body.user).toMatchObject({ provider: true, role: "user", id: PIA.id });
    expect(auditLines().find((l) => l.action === "sign-in" && l.result === "ok")).toMatchObject({ target: "directory" });
    const session = await (await get("/api/session", s.cookie)).json();
    expect(session).toMatchObject({ user: { id: PIA.id }, directory: true });
    expect((await get("/api/runs", s.cookie)).status).toBe(200);
  });

  it("gives the directory the name with its case: a case-sensitive directory knows only the exact name", async () => {
    expect((await signIn("pia", PASSWORD)).status).toBe(401);
    expect((await signIn("Pia", PASSWORD)).status).toBe(200);
  });

  it("answers 401 for a wrong password, an unknown user and an empty password, and audits the failure", async () => {
    for (const [name, pw] of [["Pia", `${PASSWORD}-other`], ["Nobody", PASSWORD], ["Pia", ""]] as const) {
      const res = await signIn(name, pw);
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ error: "wrong e-mail or password" });
    }
    expect(auditLines().filter((l) => l.action === "sign-in" && l.result === "failed").length).toBeGreaterThan(0);
    expect(calls.signIn).toBe(2); // the empty password never reached the directory
  });

  it("answers 403 when no row matches", async () => {
    people.set("Out", { password: PASSWORD, answer: { id: randomUUID(), name: "Out", groups: ["CN=Other"] } });
    const res = await signIn("Out", PASSWORD);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "your directory groups give no access here; ask an admin" });
  });

  it("answers 503 when the directory fails, without its text, and a local account still signs in", async () => {
    const res = await signIn("boom", PASSWORD);
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(text).toContain("the directory is not answering");
    expect(text + logs.join("\n")).not.toContain("SECRET-TEXT");
    const local = await signInAs(srv.base, { email: "root@example.com", password: TEST_PASSWORD });
    expect((await get("/api/session", local.cookie)).status).toBe(200);
  });

  it("never asks the directory when a local password is right", async () => {
    await signInAs(srv.base, { email: "root@example.com", password: TEST_PASSWORD });
    expect(calls.signIn).toBe(0);
  });

  it("keeps the password out of responses and logs", async () => {
    const ok = await signIn("Pia", PASSWORD);
    const bad = await signIn("Pia", `${PASSWORD}-x`);
    const text = (await ok.text()) + (await bad.text()) + logs.join("\n");
    expect(text).not.toContain(PASSWORD);
  });
});

describe("rechecks of a directory session", () => {
  it.each(["gone", "throw"] as const)("ends an open stream when the directory says %s, with platform access off", async (mode) => {
    people.set("Ada", { password: PASSWORD, answer: { id: randomUUID(), name: "Ada", groups: [ADMINS] } });
    const s = await enter("Ada");
    // the log stream of a run that does not exist sends nothing until an event: it is open once the scheduler has a subscriber
    let subscribed = 0;
    const original = srv.ctx.scheduler.subscribe.bind(srv.ctx.scheduler);
    const spy = vi.spyOn(srv.ctx.scheduler, "subscribe").mockImplementation((id, fn) => (subscribed++, original(id, fn)));
    const abort = new AbortController();
    const ended = fetch(`${srv.base}/api/runs/none/events`, { headers: { cookie: s.cookie }, signal: abort.signal }).then(
      async (r) => {
        const reader = r.body!.getReader();
        try {
          for (;;) if ((await reader.read()).done) return true;
        } catch {
          return true; // the connection was cut
        }
      },
      () => true, // no response had arrived yet and the server cut the connection
    );
    try {
      await vi.waitFor(() => expect(subscribed).toBe(1));
      forgetDirectoryChecks();
      lookupMode = mode;
      expect(await ended).toBe(true);
      expect(calls.lookup).toBeGreaterThanOrEqual(1);
    } finally {
      abort.abort();
      spy.mockRestore();
    }
  });

  it("asks again when the check is old: a removed person has no session on GET /api/session and other routes", async () => {
    const s = await enter();
    expect(calls.lookup).toBe(0);
    forgetDirectoryChecks();
    lookupMode = "gone";
    const view = await get("/api/session", s.cookie);
    expect(await view.json()).toMatchObject({ user: null });
    expect((await get("/api/runs", s.cookie)).status).toBe(401);
  });

  it("keeps the session when the directory fails: GET /api/session shows nobody and the error, other routes answer 503", async () => {
    const s = await enter();
    forgetDirectoryChecks();
    lookupMode = "throw";
    const view = await get("/api/session", s.cookie);
    const text = await view.text();
    expect(view.status).toBe(200);
    expect(JSON.parse(text)).toMatchObject({ user: null, directoryError: true, directory: true, setupNeeded: false });
    expect(text).not.toContain("SECRET-TEXT");
    expect((await get("/api/runs", s.cookie)).status).toBe(503);
    lookupMode = "ok";
    expect((await get("/api/runs", s.cookie)).status).toBe(200);
  });

  it("makes one lookup for requests that meet an expired check together", async () => {
    const s = await enter();
    forgetDirectoryChecks();
    const all = await Promise.all(Array.from({ length: 10 }, () => get("/api/runs", s.cookie)));
    expect(all.every((r) => r.status === 200)).toBe(true);
    expect(calls.lookup).toBeGreaterThanOrEqual(1);
    expect(calls.lookup).toBeLessThan(10);
  });

  it("does not count a directory session without a supplied directory, and local sessions still work", async () => {
    const s = await enter();
    const local = await signInAs(srv.base, { email: "root@example.com", password: TEST_PASSWORD });
    disposeDirectory("test");
    expect((await get("/api/runs", s.cookie)).status).toBe(401);
    expect((await get("/api/runs", local.cookie)).status).toBe(200);
  });

  it("is not used while an identity provider is active", async () => {
    const r = supplyIdentity({ owner: "test", plugin: "test", report: () => {}, provider: { resolve: () => null } });
    expect(r).toBe("ok");
    expect((await signIn("Pia", PASSWORD)).status).toBe(401);
    expect(calls.signIn).toBe(0);
  });
});
