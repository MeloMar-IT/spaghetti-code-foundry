import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NOT_SONAR } from "../src/sonar-check.js";
import { createSonarProject, findSonarProject } from "../src/sonar-create.js";
import { type FakeSonar, startFakeSonar } from "./helpers/fake-sonar.js";

// Built at run time, so this file holds no token-shaped string.
const token = "not-a-real-sonar-token-placeholder";
const spec = { key: "scf-repo-11111111-2222-4333-8444-555555555555", name: "acme/widgets" };
const CREATE = "/api/projects/create";
const SHOW = `/api/components/show?component=${encodeURIComponent(spec.key)}`;

let fake: FakeSonar;
beforeAll(async () => {
  fake = await startFakeSonar();
});
afterAll(async () => {
  await fake.close();
});
beforeEach(() => fake.reset());

const run = (t: string | undefined = token, timeoutMs?: number) => createSonarProject(fake.base, t, spec, timeoutMs ? { timeoutMs } : {});
const noLeak = (r: { ok: boolean; message?: string }) => {
  expect(r.message ?? "").not.toContain(token);
  expect(r.message ?? "").not.toContain(fake.base);
};

describe("createSonarProject", () => {
  it("makes a private project with the key, the name and the token", async () => {
    const r = await run();
    expect(r).toEqual({ ok: true, existed: false });
    const req = fake.requests.find((x) => x.path === CREATE);
    expect(req?.method).toBe("POST");
    const body = new URLSearchParams(req?.body);
    expect(body.get("project")).toBe(spec.key);
    expect(body.get("name")).toBe(spec.name);
    expect(body.get("visibility")).toBe("private");
    expect(fake.headers[CREATE]?.authorization).toBe(`Basic ${Buffer.from(`${token}:`).toString("base64")}`);
  });

  it("counts a key that exists already as success", async () => {
    await run();
    expect(await run()).toEqual({ ok: true, existed: true });
  });

  it("fails when 400 is not a known key", async () => {
    fake.set(CREATE, { status: 400, body: '{"errors":[{"msg":"secret server words"}]}' });
    const r = await run();
    expect(r).toEqual({ ok: false, message: "the server refused to make the project (HTTP 400)" });
    noLeak(r);
    expect(JSON.stringify(r)).not.toContain("secret server words");
  });

  it("fails when the component of 400 has another key", async () => {
    fake.set(CREATE, { status: 400, body: "{}" });
    fake.set(SHOW, { body: '{"component":{"key":"other"}}' });
    expect(await run()).toMatchObject({ ok: false });
  });

  it("gives fixed words for 401, 403 and 500", async () => {
    fake.set(CREATE, { status: 401 });
    expect(await run()).toEqual({ ok: false, message: "the server does not accept the token" });
    fake.set(CREATE, { status: 403 });
    expect(await run()).toEqual({ ok: false, message: "the token's user may not create projects: give it Create Projects" });
    fake.set(CREATE, { status: 500, body: "boom" });
    expect(await run()).toEqual({ ok: false, message: "the server answered HTTP 500" });
  });

  it("does not follow a redirect", async () => {
    fake.set(CREATE, { status: 302, location: `${fake.base}/elsewhere` });
    const r = await run();
    expect(r.ok).toBe(false);
    expect(fake.requests.some((x) => x.path === "/elsewhere")).toBe(false);
  });

  it("times out and says could not connect for a closed port", async () => {
    fake.set(CREATE, { hang: true });
    const slow = await run(token, 200);
    expect(slow).toEqual({ ok: false, message: "the server did not answer within 1 seconds" });
    const closed = await createSonarProject("http://127.0.0.1:1", token, spec, { timeoutMs: 2000 });
    expect(closed).toEqual({ ok: false, message: "could not connect to the server" });
  });

  it("does not count a made project whose key is missing or another", async () => {
    fake.set(CREATE, { body: "{}" });
    expect(await run()).toEqual({ ok: false, message: NOT_SONAR });
    fake.set(CREATE, { body: '{"project":{}}' });
    expect(await run()).toEqual({ ok: false, message: NOT_SONAR });
    fake.set(CREATE, { body: '{"project":{"key":"scf-repo-other"}}' });
    expect(await run()).toEqual({ ok: false, message: NOT_SONAR });
  });

  it("does not trust an answer that is not SonarQube's", async () => {
    fake.set(CREATE, { body: "<html>" });
    expect(await run()).toEqual({ ok: false, message: NOT_SONAR });
    fake.set(CREATE, { body: '{"nope":1}' });
    expect(await run()).toEqual({ ok: false, message: NOT_SONAR });
    fake.set(CREATE, { chunks: { count: 20, size: 100_000 } });
    expect(await run()).toEqual({ ok: false, message: NOT_SONAR });
  });

  it("makes no request without a token or with a bad address", async () => {
    const none = await createSonarProject(fake.base, undefined, spec);
    expect(none).toEqual({ ok: false, message: "no SonarQube token is stored" });
    const bad = await createSonarProject("ftp://example.invalid", token, spec);
    expect(bad).toEqual({ ok: false, message: "the SonarQube server address is not valid" });
    expect(fake.requests.length).toBe(0);
  });
});

describe("findSonarProject", () => {
  const find = (t: string | null = token, base = fake.base, timeoutMs?: number) => findSonarProject(base, t ?? undefined, spec.key, timeoutMs ? { timeoutMs } : {});

  it("answers found, missing and unknown", async () => {
    expect(await find()).toBe("missing");
    fake.projects.add(spec.key);
    expect(await find()).toBe("found");
    fake.set("/api/components/show", { status: 500 });
    expect(await find()).toBe("unknown");
  });

  it("answers token-refused for HTTP 401 and 403", async () => {
    fake.set("/api/components/show", { status: 401 });
    expect(await find()).toBe("token-refused");
    fake.set("/api/components/show", { status: 403 });
    expect(await find()).toBe("token-refused");
  });

  it("answers timeout when the server hangs", async () => {
    fake.set("/api/components/show", { hang: true });
    expect(await find(token, fake.base, 200)).toBe("timeout");
  });

  it("answers no-answer when the server is closed", async () => {
    const gone = await startFakeSonar();
    const base = gone.base;
    await gone.close();
    expect(await find(token, base)).toBe("no-answer");
  });

  it("answers no-token without a token, and makes no request", async () => {
    expect(await find(null)).toBe("no-token");
    expect(fake.requests.length).toBe(0);
  });

  it("answers unknown for a bad address, even without a token", async () => {
    expect(await findSonarProject("ftp://example.invalid", undefined, spec.key)).toBe("unknown");
  });
});
