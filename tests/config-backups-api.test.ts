// test-budget: one real test server (the routes are the thing under test), shared by all cases; most of the time is module transform.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONFIG_PATH } from "../src/config.js";
import { configBackupsPath } from "../src/settings/config-backups.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs, type TestSession } from "./helpers/session.js";

const UNKNOWN = "00000000-0000-4000-8000-000000000000";
let tmp: string;
let base: string;
let close: () => void;
const ENV = ["FACTORY_HOME", "FACTORY_CODEX_BIN", "FAKE_CLAUDE_AUTH_FILE", "FAKE_CODEX_AUTH_FILE"];
const saved: Record<string, string | undefined> = {};
let admin: TestSession;

beforeAll(async () => {
  for (const k of ENV) saved[k] = process.env[k];
  tmp = mkdtempSync(join(tmpdir(), "config-backups-api-"));
  process.env.FACTORY_HOME = join(tmp, "home");
  // both agents are fakes and signed in, so a role can be saved
  process.env.FACTORY_CODEX_BIN = resolve("tests/fixtures/fake-codex.mjs");
  process.env.FAKE_CLAUDE_AUTH_FILE = join(tmp, "claude-auth");
  process.env.FAKE_CODEX_AUTH_FILE = join(tmp, "codex-auth");
  writeFileSync(process.env.FAKE_CLAUDE_AUTH_FILE, "signed in\n");
  writeFileSync(process.env.FAKE_CODEX_AUTH_FILE, "signed in\n");
  mkdirSync(process.env.FACTORY_HOME, { recursive: true });
  // the network guard reads the server settings at start, so the second host name is there from the beginning
  writeFileSync(CONFIG_PATH(), "server:\n  allowed_hosts: [mymac.invalid]\n");
  const started = await startTestServer({ repo: tmp, runsDir: join(tmp, "runs"), claudeBin: resolve("tests/fixtures/fake-claude.mjs"), watchers: false, log: () => {} });
  ({ close, base } = started);
  admin = await signInAs(base);
});
afterAll(() => {
  close();
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(tmp, { recursive: true, force: true });
});

async function call(method: string, path: string, body?: unknown) {
  const r = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...admin.headers(method) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, version: r.headers.get("x-config-version"), json: () => JSON.parse(text), error: () => JSON.parse(text).error as string };
}
type Entry = { id: string; reason?: string; by: { name: string }; source: string; action: string; changes: { path: string; old?: string; new?: string }[]; canUndo: boolean; cannotUndo?: string; withheld?: boolean };
const list = async () => (await call("GET", "/api/settings/backups")).json() as Entry[];
const config = async () => (await call("GET", "/api/config")).json();
const save = async (over: object, query = "") => call("PUT", `/api/config${query}`, { ...(await config()), ...over });
const undo = (id: string, query = "") => call("POST", `/api/settings/backups/${id}/undo${query}`);
const yaml = () => readFileSync(CONFIG_PATH(), "utf8");

describe("settings backups over the API", () => {
  it("lists a change with who and why, undoes it once, and returns the new version", async () => {
    writeFileSync(CONFIG_PATH(), "concurrency: 1\n");
    expect((await save({ concurrency: 2 }, "?reason=slower")).status).toBe(200);
    const [entry] = await list();
    expect(entry).toMatchObject({ reason: "slower", source: "settings", action: "change", canUndo: true, changes: [{ path: "concurrency", old: "1", new: "2" }] });
    expect(entry!.by.name).not.toBe("");

    const done = await undo(entry!.id, "?reason=back");
    expect(done.status).toBe(200);
    expect(done.version).toBe((await call("GET", "/api/config")).version);
    expect((await config()).concurrency).toBe(1);
    expect((await list())[0]).toMatchObject({ action: "undo", reason: "back" });

    const again = await undo(entry!.id);
    expect([again.status, again.error()]).toEqual([409, "this change was undone already"]);
  });

  it("keeps the stored connectors on undo, and writes none when there are none (#1738)", async () => {
    writeFileSync(CONFIG_PATH(), "concurrency: 1\n");
    expect((await save({ concurrency: 2 })).status).toBe(200);
    expect(yaml()).not.toContain("connectors");
    expect((await undo((await list())[0]!.id)).status).toBe(200);
    expect(yaml()).not.toContain("connectors");

    const block = "connectors:\n  - id: jira\n    title: Jira\n    transport: { type: stdio, command: jira-mcp }\n    hosts: []\n    tools: [{ name: jira/a, access: read }]\n";
    writeFileSync(CONFIG_PATH(), `concurrency: 1\n${block}`);
    expect((await save({ concurrency: 2 })).status).toBe(200);
    expect(yaml()).toContain("id: jira");
    expect((await undo((await list())[0]!.id)).status).toBe(200);
    expect(yaml()).toContain("id: jira");
    expect((await config())).not.toHaveProperty("connectors");
  });

  it("refuses a stale undo and an unknown id", async () => {
    await save({ concurrency: 3 });
    const first = (await list())[0]!;
    await save({ concurrency: 4 });
    const stale = await undo(first.id);
    expect([stale.status, stale.error()]).toEqual([409, "the settings changed after this change; undo the newer change first"]);
    expect((await undo(UNKNOWN)).status).toBe(404);
  });

  it("keeps a reset as its own action, and nothing for a save without a change", async () => {
    const before = (await list()).length;
    await save({});
    expect((await list()).length).toBe(before);
    expect((await call("POST", "/api/settings/reset?reason=default", { key: "concurrency" })).status).toBe(200);
    expect((await list())[0]).toMatchObject({ action: "reset", reason: "default" });
  });

  it("keeps a reset of a stored default, and its undo puts the line back once", async () => {
    writeFileSync(CONFIG_PATH(), "concurrency: 2\n");
    expect((await call("POST", "/api/settings/reset", { key: "concurrency" })).status).toBe(200);
    expect(yaml()).not.toContain("concurrency");
    const [entry] = await list();
    expect(entry).toMatchObject({ action: "reset", canUndo: true, changes: [{ path: "concurrency", old: "2", new: "(not set)" }] });
    expect((await undo(entry!.id)).status).toBe(200);
    expect(yaml()).toContain("concurrency: 2");
    const again = await undo(entry!.id);
    expect([again.status, again.error()]).toEqual([409, "this change was undone already"]);
  });

  it("removes an added price entry as a whole on undo", async () => {
    const c = await config();
    const price = { input_per_mtok: 1, cached_input_per_mtok: 1, output_per_mtok: 2 };
    expect((await save({ usage: { ...c.usage, prices: { ...c.usage.prices, "fake-model": price } } })).status).toBe(200);
    expect(yaml()).toContain("fake-model");
    expect((await undo((await list())[0]!.id)).status).toBe(200);
    expect(yaml()).not.toContain("fake-model");
  });

  it("backs up a change of the agent roles, and undoes it", async () => {
    const r = await call("PUT", "/api/agent-roles?reason=cheaper", { coder: "sonnet" });
    expect([r.status, r.status === 200 ? "" : r.error()]).toEqual([200, ""]);
    const [entry] = await list();
    expect(entry).toMatchObject({ source: "agent-roles", reason: "cheaper", canUndo: true });
    expect((await undo(entry!.id)).status).toBe(200);
    expect((await config()).roles.coder).toBeUndefined();
  });

  it("keeps no webhook and offers no undo for it", async () => {
    const c = await config();
    await save({ notify: { ...c.notify, slack_webhook: "https://example.invalid/hook-for-tests" } });
    expect(readFileSync(configBackupsPath(), "utf8")).not.toContain("hook-for-tests");
    const [entry] = await list();
    expect(entry).toMatchObject({ withheld: true, canUndo: false, changes: [{ path: "notify.slack_webhook" }] });
    expect((await undo(entry!.id)).status).toBe(409);
  });

  it("refuses an undo that would shut out the host name in use, as PUT does", async () => {
    const c = await config();
    expect((await save({ server: { ...c.server, allowed_hosts: [] } })).status).toBe(200);
    expect((await save({ server: { ...c.server, allowed_hosts: ["mymac.invalid"] } })).status).toBe(200);
    const [entry] = await list();
    const text = yaml();
    // the undo is sent through the name that the change added
    const port = new URL(base).port;
    const host = `mymac.invalid:${port}`;
    // another host name needs HTTPS up to the proxy
    const headers = { ...admin.headers("POST"), host, "x-forwarded-proto": "https" };
    const r = await new Promise<{ status: number; body: string }>((done, fail) => {
      const req = request({ host: "127.0.0.1", port, method: "POST", path: `/api/settings/backups/${entry!.id}/undo`, headers }, (res) => {
        let body = "";
        res.on("data", (d) => (body += String(d)));
        res.on("end", () => done({ status: res.statusCode ?? 0, body }));
      });
      req.on("error", fail);
      req.end();
    });
    expect(r.status).toBe(400);
    expect(r.body).toContain("allowed_hosts must keep");
    expect(yaml()).toBe(text);
  });

  it("checks the reason and the limit", async () => {
    expect((await save({}, `?reason=${"x".repeat(201)}`)).status).toBe(400);
    expect((await call("GET", "/api/settings/backups?limit=0")).status).toBe(400);
    expect((await call("GET", "/api/settings/backups?limit=1")).json()).toHaveLength(1);
    expect((await call("GET", "/api/settings/backups?other=1")).status).toBe(400);
  });

  it("saves nothing when the backup file cannot be read", async () => {
    const good = readFileSync(configBackupsPath(), "utf8");
    const current = await config();
    writeFileSync(configBackupsPath(), "{");
    const text = yaml();
    const r = await call("PUT", "/api/config", { ...current, concurrency: 7 });
    expect([r.status, r.error()]).toEqual([500, "the settings were not saved: the backup of the change cannot be written; see the server log"]);
    expect(yaml()).toBe(text);
    expect((await call("GET", "/api/settings/backups")).status).toBe(500);
    writeFileSync(configBackupsPath(), good);
  });
});
