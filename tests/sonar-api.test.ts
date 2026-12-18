import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { neverGranted } from "../src/server/permissions.js";
import { fakeKeychain, fakeKeychainTool, type FakeKeychain } from "./helpers/keychain.js";
import { takeToolSpawns } from "./helpers/keychain-spawns.js";
import { startTestServer } from "./helpers/port.js";
import { startFakeSonar } from "./helpers/fake-sonar.js";
import { signInAs, type TestSession } from "./helpers/session.js";

let base: string;
let tmp: string;
let close: () => void;
let kc: FakeKeychain;
let saved: string | undefined;
let ann: TestSession;
let bob: TestSession;
const logs: string[] = [];
const seen: string[] = [];
// Built at run time, so this file holds no token-shaped string.
const token = "sq-" + "Zx9".repeat(10);

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  tmp = mkdtempSync(join(tmpdir(), "sonar-api-"));
  process.env.FACTORY_HOME = join(tmp, "home");
  kc = fakeKeychain();
  ({ close, base } = await startTestServer({
    repo: tmp,
    runsDir: join(tmp, "runs"),
    claudeBin: resolve("tests/fixtures/fake-claude.mjs"),
    watchers: false,
    log: (m) => void logs.push(m),
  }));
  ann = await signInAs(base);
  bob = await signInAs(base, { name: "Bob", email: "bob@example.com", role: "user" });
});
afterAll(() => {
  close();
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});

/** Calls the API and keeps everything that came back, to check later that the token did not leak. */
async function call(who: TestSession, method: string, path: string, body?: unknown) {
  const r = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...who.headers(method) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  seen.push(text, JSON.stringify([...r.headers.entries()]));
  return { status: r.status, text, json: () => JSON.parse(text) as Record<string, unknown> };
}

describe("the SonarQube token routes", () => {
  it("answers before a token is set", async () => {
    const r = await call(ann, "GET", "/api/admin/sonar");
    expect(r.status).toBe(200);
    expect(r.json()).toEqual({ url: null, scanner: "docker", scannerImage: "sonarsource/sonar-scanner-cli", tokenSet: false });
  });

  it("refuses bad tokens with 400", async () => {
    const put = (t: unknown) => call(ann, "PUT", "/api/admin/sonar/token", { token: t }).then((r) => r.status);
    expect(await put("")).toBe(400);
    expect(await put(42)).toBe(400);
    expect(await put("sq-with space-" + "x".repeat(30))).toBe(400);
  });

  it("stores the token and shows only that it is set", async () => {
    const put = await call(ann, "PUT", "/api/admin/sonar/token", { token });
    expect(put.status).toBe(200);
    expect(put.json().tokenSet).toBe(true);
    const r = await call(ann, "GET", "/api/admin/sonar");
    expect(Object.keys(r.json()).sort()).toEqual(["scanner", "scannerImage", "tokenSet", "tokenSetAt", "url"]);
    expect(r.json().tokenSet).toBe(true);
  });

  it("answers 500 with a fixed message when the Keychain fails", async () => {
    kc.fail("add");
    const r = await call(ann, "PUT", "/api/admin/sonar/token", { token });
    kc.fail();
    expect(r.status).toBe(500);
    expect(r.json().error).toBe("the token was not stored; see the server log");
  });

  it("says that an unconfirmed store may have worked", async () => {
    kc.fail("find");
    const r = await call(ann, "PUT", "/api/admin/sonar/token", { token });
    kc.fail();
    expect(r.status).toBe(500);
    expect(r.json().error).toMatch(/^the Keychain may have stored the token/);
    expect(r.json().stored).toBe("unknown");
    expect(logs).toContain("sonar: keychain write not confirmed");
    const after = await call(ann, "GET", "/api/admin/sonar");
    expect(after.json().tokenSet).toBe(true);
    expect(after.json().tokenSetAt).toBeUndefined();
  });

  it("removes the token, and can be repeated", async () => {
    expect((await call(ann, "DELETE", "/api/admin/sonar/token")).json()).toEqual({ removed: true });
    expect((await call(ann, "DELETE", "/api/admin/sonar/token")).json()).toEqual({ removed: false });
    expect((await call(ann, "GET", "/api/admin/sonar")).json().tokenSet).toBe(false);
  });

  it("checks the connection with the saved address and the stored token", async () => {
    const none = await call(ann, "POST", "/api/admin/sonar/check");
    expect(none.status).toBe(400);
    expect(none.json().error).toBe("set the SonarQube server address in Settings first");
    await call(ann, "PUT", "/api/admin/sonar/token", { token });
    const fake = await startFakeSonar();
    try {
      const cfg = (await call(ann, "GET", "/api/config")).json() as { sonar: Record<string, unknown> };
      const put = await call(ann, "PUT", "/api/config", { ...cfg, sonar: { ...cfg.sonar, url: fake.base } });
      expect(put.status).toBe(200);
      const r = await call(ann, "POST", "/api/admin/sonar/check");
      expect(r.status).toBe(200);
      expect(r.json().state).toBe("reachable");
      expect(fake.headers["/api/users/current"]?.authorization).toBe(`Basic ${Buffer.from(`${token}:`).toString("base64")}`);
    } finally {
      await fake.close();
    }
  });

  it("is for admins only and can never be granted", async () => {
    for (const [method, path, body] of [["GET", "/api/admin/sonar"], ["PUT", "/api/admin/sonar/token", { token }], ["DELETE", "/api/admin/sonar/token"], ["POST", "/api/admin/sonar/check"]] as const) {
      expect((await call(bob, method, path, body)).status).toBe(403);
    }
    expect(neverGranted("admin/sonar")).toBe(true);
    expect(neverGranted("admin/sonar/token")).toBe(true);
    expect(neverGranted("admin/sonar/check")).toBe(true);
  });

  it("stores, replaces and removes through the real tool launcher", async () => {
    kc.remove();
    kc = fakeKeychainTool();
    takeToolSpawns();
    const second = "sq-" + "Qy4".repeat(10);
    const put = (value: string) => call(ann, "PUT", "/api/admin/sonar/token", { token: value });
    const isSet = async () => (await call(ann, "GET", "/api/admin/sonar")).json().tokenSet;
    expect((await put(token)).status).toBe(200);
    expect(await isSet()).toBe(true);
    expect((await put(second)).status).toBe(200);
    expect((await call(ann, "DELETE", "/api/admin/sonar/token")).json()).toEqual({ removed: true });
    expect(await isSet()).toBe(false);
    const calls = kc.calls();
    expect(calls).toContainEqual(["add-generic-password", "-U", "-s", "spaghetti-code-foundry", "-a", "sonar-token", "-w"]);
    expect(calls.flat().filter((a) => a.includes(token) || a.includes(second))).toEqual([]);
    expect(kc.toolRuns()).toEqual({ self: calls.length, children: 0 });
    expect(takeToolSpawns()).toEqual(calls.map(() => join(kc.dir, "security")));
    expect(seen.filter((t) => t.includes(second))).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("says that a removal cut off by a signal may have worked", async () => {
    const remove = () => call(ann, "DELETE", "/api/admin/sonar/token");
    expect((await call(ann, "PUT", "/api/admin/sonar/token", { token })).status).toBe(200);
    kc.fail("delete");
    const refused = await remove();
    kc.fail();
    expect(refused.json()).toEqual({ error: "the token was not removed; see the server log" });
    // the same tool path, now a tool that deletes and is then ended by a signal
    const fake = resolve("tests/fixtures/fake-security.mjs");
    writeFileSync(join(kc.dir, "security"), `#!/bin/sh\n"${process.execPath}" "${fake}" "$@"\ncode=$?\nif [ "$1" = delete-generic-password ] && [ "$code" = 0 ]; then kill -KILL $$; fi\nexit "$code"\n`);
    const r = await remove();
    expect(r.status).toBe(500);
    expect(r.json().error).toMatch(/^the Keychain may have removed the token/);
    expect(r.json().removed).toBe("unknown");
    expect(logs).toContain("sonar: keychain removal not confirmed");
    expect((await call(ann, "GET", "/api/admin/sonar")).json().tokenSet).toBe(false);
    expect((await remove()).json()).toEqual({ removed: false });
    takeToolSpawns();
  });

  it("leaves the token in no answer, file or log", async () => {
    await call(ann, "GET", "/api/config");
    const files = ["audit.jsonl"].map((f) => join(tmp, "home", f)).concat(join(tmp, "home", "config.yaml"));
    const texts = [...seen, ...logs, ...files.filter((f) => existsSync(f)).map((f) => readFileSync(f, "utf8"))];
    expect(texts.length).toBeGreaterThan(5);
    expect(texts.filter((t) => t.includes(token))).toEqual([]);
  });
});
