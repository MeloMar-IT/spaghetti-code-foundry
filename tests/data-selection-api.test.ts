// GET and PUT /api/admin/data/selection (#1040). One server for all cases.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_SELECTION, readSelection } from "../src/data/selection.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs } from "./helpers/session.js";

let root: string;
let home: string;
let base: string;
let close: () => void;
let admin: Awaited<ReturnType<typeof signInAs>>;
let user: Awaited<ReturnType<typeof signInAs>>;
const savedHome = process.env.FACTORY_HOME;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "data-selection-api-"));
  home = join(root, "home");
  process.env.FACTORY_HOME = home;
  mkdirSync(join(root, "repo"));
  ({ close, base } = await startTestServer({ repo: join(root, "repo"), runsDir: join(home, "runs"), watchers: false, log: () => {} }));
  admin = await signInAs(base);
  user = await signInAs(base, { email: "user@example.com", role: "user" });
});
afterAll(() => {
  close();
  process.env.FACTORY_HOME = savedHome;
  rmSync(root, { recursive: true, force: true });
});

async function call(who: typeof admin, method: "GET" | "PUT", body?: unknown) {
  const res = await fetch(`${base}/api/admin/data/selection`, {
    method,
    headers: { ...who.headers(method),...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) };
}

describe("/api/admin/data/selection", () => {
  it("gives an admin the defaults and the choices, without a path, then saves a choice", async () => {
    const first = await call(admin, "GET");
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ selection: DEFAULT_SELECTION, saved: false });
    expect(first.body.choices.essentials.count).toBeGreaterThan(0);
    expect(first.body.choices.history).toHaveLength(6);
    expect(first.text).not.toContain(root);

    const selection = { ...DEFAULT_SELECTION, history: { ...DEFAULT_SELECTION.history, telemetry: "7d" } };
    expect(await call(admin, "PUT", { selection })).toMatchObject({ status: 200, body: { selection, saved: true } });
    expect(readSelection(join(home, "data-selection.json"))).toEqual(selection);
    expect((await call(admin, "GET")).body).toMatchObject({ selection, saved: true });
  });

  it("refuses an unknown key and keeps the saved file", async () => {
    const before = readSelection(join(home, "data-selection.json"));
    expect(await call(admin, "PUT", { selection: { version: 1, machine: true } })).toMatchObject({ status: 400, body: { error: expect.stringContaining('unknown key "machine"') } });
    expect((await call(admin, "PUT", {})).status).toBe(400);
    expect(readSelection(join(home, "data-selection.json"))).toEqual(before);
  });

  it("gives the defaults and the problem for a saved file that cannot be used", async () => {
    writeFileSync(join(home, "data-selection.json"), "{");
    const r = await call(admin, "GET");
    expect(r.body).toMatchObject({ selection: DEFAULT_SELECTION, saved: false, problem: "the saved choice cannot be used: the file is not valid JSON" });
    expect(r.text).not.toContain(root);
  });

  it("is closed to a user", async () => {
    expect((await call(user, "GET")).status).toBe(403);
    expect((await call(user, "PUT", { selection: DEFAULT_SELECTION })).status).toBe(403);
  });
});
