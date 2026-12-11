import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mailNotifyPath } from "../src/auth/mail-notify.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs, type TestSession } from "./helpers/session.js";

let home: string;
let saved: string | undefined;
let base: string;
let close: () => void;
let admin: TestSession;
let ann: TestSession;

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "mail-notify-api-"));
  process.env.FACTORY_HOME = home;
  ({ base, close } = await startTestServer({ repo: home, runsDir: join(home, "runs"), claudeBin: resolve("tests/fixtures/fake-claude.mjs"), watchers: false }));
  admin = await signInAs(base);
  ann = await signInAs(base, { name: "Ann", email: "ann@example.com", role: "user" });
});
afterAll(() => {
  close();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

const PATH = "/api/account/mail-notifications";
const call = async (who: TestSession, method: string, path: string, body?: unknown, version?: string) => {
  const r = await fetch(base + path, {
    method,
    headers: who.headers(method, { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(version ? { "x-config-version": version } : {}) }),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, json: (await r.json()) as Record<string, unknown>, version: r.headers.get("x-config-version") ?? undefined };
};
const stored = (id: string) => (existsSync(mailNotifyPath()) ? ((JSON.parse(readFileSync(mailNotifyPath(), "utf8")).users as Record<string, unknown>)[id] as Record<string, unknown> | undefined) : undefined);

const setMail = async (mail: Record<string, unknown>) => {
  const cfg = await call(admin, "GET", "/api/config");
  expect((await call(admin, "PUT", "/api/config", { ...cfg.json, mail }, cfg.version)).status).toBe(200);
};

describe("/api/account/mail-notifications", () => {
  it("is not available while e-mail is not set up, and refuses a change with 409", async () => {
    expect((await call(ann, "GET", PATH)).json).toEqual({ available: false, needs: false, done: false });
    expect((await call(ann, "PUT", PATH, { needs: true })).status).toBe(409);
    expect(stored(ann.user.id)).toBeUndefined();
  });

  it("refuses a bad body with 400", async () => {
    for (const body of [{}, { needs: "yes" }, { other: true }, { needs: true, extra: 1 }]) expect((await call(ann, "PUT", PATH, body)).status).toBe(400);
  });

  it("stores the own switches once e-mail is set up", async () => {
    await setMail({ host: "smtp.example.invalid", security: "starttls", from: "foundry@example.invalid" });
    expect((await call(ann, "GET", PATH)).json).toEqual({ available: true, needs: false, done: false });
    expect((await call(ann, "PUT", PATH, { needs: true })).json).toEqual({ available: true, needs: true, done: false });
    expect((await call(ann, "PUT", PATH, { done: true })).json).toEqual({ available: true, needs: true, done: true });
    expect((await call(ann, "GET", PATH)).json).toEqual({ available: true, needs: true, done: true });
    expect(stored(ann.user.id)).toMatchObject({ needs: true, done: true });
    expect((await call(ann, "PUT", PATH, { needs: false, done: false })).json).toEqual({ available: true, needs: false, done: false });
    expect(stored(ann.user.id)).toBeUndefined();
  });

  it("refuses a call with as= for both methods", async () => {
    expect((await call(admin, "GET", `${PATH}?as=${ann.user.id}`)).status).toBe(403);
    expect((await call(admin, "PUT", `${PATH}?as=${ann.user.id}`, { needs: true })).status).toBe(403);
  });
});
