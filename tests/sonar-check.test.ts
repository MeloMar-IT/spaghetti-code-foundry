import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { checkSonar, cleanStatus, cleanVersion } from "../src/sonar-check.js";
import { type FakeSonar, startFakeSonar } from "./helpers/fake-sonar.js";

// Built at run time, so this file holds no token-shaped string.
const token = "sq-" + "Zx9".repeat(10);
const STATUS = "/api/system/status";
const USERS = "/api/users/current";

let fake: FakeSonar;
beforeAll(async () => {
  fake = await startFakeSonar();
});
afterAll(async () => {
  await fake.close();
});
beforeEach(() => {
  fake.set(STATUS, { body: '{"status":"UP","version":"10.7.0.96327"}' });
  fake.set(USERS, { body: '{"isLoggedIn":true,"permissions":{"global":["scan","provisioning"]}}' });
  for (const k of Object.keys(fake.hits)) delete fake.hits[k];
});

const run = (t: string | undefined = token, timeoutMs?: number) => checkSonar(fake.base, t, timeoutMs ? { timeoutMs } : {});
const runNoToken = () => checkSonar(fake.base, undefined);
const noToken =(r: { message: string }) => expect(r.message).not.toContain(token);

describe("checkSonar", () => {
  it("is reachable and sends the token only to the users call", async () => {
    const r = await run();
    expect(r).toEqual({ state: "reachable", version: "10.7.0.96327", message: expect.stringContaining("10.7.0.96327") });
    expect(fake.headers[STATUS]?.authorization).toBeUndefined();
    expect(fake.headers[USERS]?.authorization).toBe(`Basic ${Buffer.from(`${token}:`).toString("base64")}`);
    noToken(r);
  });

  it("says wrong token when none is stored, without asking the users route", async () => {
    const r = await runNoToken();
    expect(r.state).toBe("wrong-token");
    expect(r.message).toContain("no token is stored");
    expect(fake.hits[USERS] ?? 0).toBe(0);
  });

  it("says wrong token for 401 and for isLoggedIn false", async () => {
    fake.set(USERS, { status: 401, body: "{}" });
    expect((await run()).state).toBe("wrong-token");
    fake.set(USERS, { body: '{"isLoggedIn":false}' });
    expect((await run()).state).toBe("wrong-token");
  });

  it("lists the missing rights in order", async () => {
    fake.set(USERS, { body: '{"isLoggedIn":true,"permissions":{"global":["scan"]}}' });
    expect(await run()).toMatchObject({ state: "missing-rights", missing: ["Create Projects"] });
    fake.set(USERS, { body: '{"isLoggedIn":true,"permissions":{"global":[]}}' });
    expect(await run()).toMatchObject({ state: "missing-rights", missing: ["Execute Analysis", "Create Projects"] });
  });

  it("gives the user token hint for 403", async () => {
    fake.set(USERS, { status: 403, body: "{}" });
    const r = await run();
    expect(r.state).toBe("missing-rights");
    expect(r.message).toContain("user token");
    expect(r.missing).toBeUndefined();
  });

  it.each([
    ["null", "null"],
    ["an array", "[]"],
    ["no isLoggedIn", '{"permissions":{"global":["scan","provisioning"]}}'],
    ["isLoggedIn as text", '{"isLoggedIn":"true","permissions":{"global":["scan","provisioning"]}}'],
    ["global as text", '{"isLoggedIn":true,"permissions":{"global":"scan"}}'],
    ["no global", '{"isLoggedIn":true,"permissions":{}}'],
  ])("is unreachable for a malformed users answer: %s", async (_name, body) => {
    fake.set(USERS, { body });
    const r = await run();
    expect(r.state).toBe("unreachable");
    expect(r.message).toContain("not SonarQube's");
  });

  it("is unreachable for a malformed status answer", async () => {
    fake.set(STATUS, { body: "[1]" });
    expect((await run()).state).toBe("unreachable");
    fake.set(STATUS, { body: "null" });
    expect((await run()).state).toBe("unreachable");
  });

  it("names a status that is not UP, and cleans a strange one", async () => {
    fake.set(STATUS, { body: '{"status":"STARTING"}' });
    const r = await run();
    expect(r.state).toBe("unreachable");
    expect(r.message).toContain("STARTING");
    fake.set(STATUS, { body: '{"status":"<b>up</b>"}' });
    expect((await run()).message).toContain("not known");
  });

  it("leaves out a version that is not plain", async () => {
    fake.set(STATUS, { body: '{"status":"UP","version":"<script>"}' });
    const r = await run();
    expect(r.state).toBe("reachable");
    expect("version" in r).toBe(false);
  });

  it("is unreachable for HTTP 500", async () => {
    fake.set(STATUS, { status: 500, body: "{}" });
    const r = await run();
    expect(r.state).toBe("unreachable");
    expect(r.message).toContain("500");
  });

  it("does not follow a redirect", async () => {
    fake.set(STATUS, { location: "/target" });
    fake.set("/target", { body: '{"status":"UP"}' });
    expect((await run()).state).toBe("unreachable");
    fake.set(STATUS, { body: '{"status":"UP"}' });
    fake.set(USERS, { location: "/target" });
    const r = await run();
    expect(r.state).toBe("unreachable");
    expect(r.message).toContain("redirect");
    expect(fake.hits["/target"] ?? 0).toBe(0);
  });

  it("is unreachable for an answer that is not JSON", async () => {
    fake.set(STATUS, { body: "not json" });
    expect((await run()).state).toBe("unreachable");
  });

  it("is unreachable for an answer over 1 MB, declared or chunked", async () => {
    fake.set(STATUS, { declared: 2_000_000 });
    expect((await run()).state).toBe("unreachable");
    fake.set(STATUS, { chunks: { count: 40, size: 65536 } });
    const r = await run();
    expect(r.state).toBe("unreachable");
    expect(r.message).toContain("not SonarQube's");
  });

  it("stops at the timeout while the body is read", async () => {
    fake.set(STATUS, { partialThenHang: '{"status":' });
    const r = await run(token, 100);
    expect(r.state).toBe("unreachable");
    expect(r.message).toContain("did not answer");
  });

  it("stops at the timeout before any answer", async () => {
    fake.set(STATUS, { hang: true });
    const r = await run(token, 100);
    expect(r.state).toBe("unreachable");
    expect(r.message).toContain("did not answer");
  });

  it("is unreachable for a closed port", async () => {
    const other = await startFakeSonar();
    const base = other.base;
    await other.close();
    const r = await checkSonar(base, token);
    expect(r.state).toBe("unreachable");
    expect(r.message).toContain("could not connect");
    expect(r.message).not.toContain(base);
  });

  it("asks nothing for a bad address", async () => {
    const spy = vi.fn();
    const r = await checkSonar("http://example.org", token, { fetch: spy });
    expect(r.state).toBe("unreachable");
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("the cleaners", () => {
  it("accept plain words only", () => {
    expect(cleanVersion("10.7.0")).toBe("10.7.0");
    expect(cleanVersion("a b")).toBeUndefined();
    expect(cleanVersion(5)).toBeUndefined();
    expect(cleanStatus("UP")).toBe("UP");
    expect(cleanStatus("up")).toBeUndefined();
  });
});
