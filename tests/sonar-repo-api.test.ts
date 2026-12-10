import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sonarProjectKey, sonarProjectsPath, sonarProjectsSettled } from "../src/sonar-project.js";
import { startFakeSonar, type FakeSonar } from "./helpers/fake-sonar.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs, type TestSession } from "./helpers/session.js";

let base: string;
let tmp: string;
let close: () => void;
let kc: FakeKeychain;
let saved: string | undefined;
let ann: TestSession;
let fake: FakeSonar;
let count = 0;
const logs: string[] = [];
const seen: string[] = [];
// Built at run time, so this file holds no token-shaped string.
const token = "not-a-real-sonar-token-placeholder";

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  tmp = mkdtempSync(join(tmpdir(), "sonar-repo-api-"));
  process.env.FACTORY_HOME = join(tmp, "home");
  kc = fakeKeychain();
  fake = await startFakeSonar();
  ({ close, base } = await startTestServer({
    repo: tmp,
    runsDir: join(tmp, "runs"),
    claudeBin: resolve("tests/fixtures/fake-claude.mjs"),
    watchers: false,
    log: (m) => void logs.push(m),
  }));
  ann = await signInAs(base);
});
afterAll(async () => {
  close();
  await fake.close();
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => fake.reset());

async function call(method: string, path: string, body?: unknown) {
  const r = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...ann.headers(method) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  seen.push(text);
  return { status: r.status, json: () => JSON.parse(text) as Record<string, unknown> & { id: string } };
}
const setAddress = async (url: string) => {
  const cfg = (await call("GET", "/api/config")).json() as { sonar: Record<string, unknown> };
  expect((await call("PUT", "/api/config", { ...cfg, sonar: { ...cfg.sonar, url } })).status).toBe(200);
};
const addRepo = async () => {
  const r = await call("POST", "/api/repos", { url: `https://github.com/acme/app${++count}` });
  expect(r.status).toBe(201);
  return r.json().id;
};
const rowOf = async (id: string) => {
  const rows = (await call("GET", "/api/admin/repos")).json() as unknown as { id: string; sonar: { state: string; message?: string } }[];
  return rows.find((x) => x.id === id)?.sonar;
};
const creates = () => fake.requests.filter((r) => r.path === "/api/projects/create");

describe("SonarQube projects through the repository routes (#1223)", () => {
  it("sends no request and shows no-server while no address is set", async () => {
    const id = await addRepo();
    await sonarProjectsSettled();
    expect(fake.requests.length).toBe(0);
    expect(await rowOf(id)).toEqual({ state: "no-server" });
  });

  it("makes the project after the repository is added", async () => {
    await call("PUT", "/api/admin/sonar/token", { token });
    await setAddress(fake.base);
    const id = await addRepo();
    await sonarProjectsSettled();
    expect(creates().length).toBe(1);
    const body = new URLSearchParams(creates()[0]?.body);
    expect(body.get("project")).toBe(sonarProjectKey(id));
    expect(body.get("visibility")).toBe("private");
    expect(body.get("name")).toMatch(/^acme\/app\d+$/);
    expect(await rowOf(id)).toMatchObject({ state: "created", key: sonarProjectKey(id) });
  });

  it("answers 201 and shows failed when the server says 500", async () => {
    fake.set("/api/projects/create", { status: 500, body: "server words" });
    const id = await addRepo();
    await sonarProjectsSettled();
    expect(await rowOf(id)).toEqual({ state: "failed", key: sonarProjectKey(id), at: expect.any(String), message: "the server answered HTTP 500" });
  });

  it("answers 201 and shows failed when the server cannot be reached", async () => {
    const dead = await startFakeSonar();
    const address = dead.base;
    await dead.close();
    await setAddress(address);
    const id = await addRepo();
    await sonarProjectsSettled();
    expect(await rowOf(id)).toMatchObject({ state: "failed", message: "could not connect to the server" });
    await setAddress(fake.base);
  });

  it("makes no project when switched off, and makes it when switched on again", async () => {
    const id = await addRepo();
    await sonarProjectsSettled();
    fake.reset();
    expect((await call("PUT", `/api/admin/repos/${id}/settings`, { sonar: "off" })).status).toBe(200);
    await sonarProjectsSettled();
    expect(fake.requests.length).toBe(0);
    expect(await rowOf(id)).toEqual({ state: "off" });
    expect((await call("PUT", `/api/admin/repos/${id}/settings`, {})).status).toBe(200);
    await sonarProjectsSettled();
    expect(await rowOf(id)).toMatchObject({ state: "created" });
  });

  it("sends nothing to the server when a repository is removed", async () => {
    const id = await addRepo();
    await sonarProjectsSettled();
    fake.reset();
    expect((await call("DELETE", `/api/repos/${id}`)).status).toBe(200);
    expect(fake.requests.length).toBe(0);
  });

  it("leaves the token in no answer, file or log", async () => {
    const texts = [...seen, ...logs, ...(existsSync(sonarProjectsPath()) ? [readFileSync(sonarProjectsPath(), "utf8")] : [])];
    expect(texts.length).toBeGreaterThan(5);
    expect(texts.filter((t) => t.includes(token))).toEqual([]);
  });
});
