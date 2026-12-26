// The signed alert webhook and the fault list over a real server (#1799). One server for all cases; the details are in product-faults.test.ts.
// test-budget: about 25 s alone, mostly the one-time transform of the server code it starts; the cases themselves take a few seconds.
import { createHmac } from "node:crypto";
import { request } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REDACTED } from "../src/credentials/redact.js";
import { addCredential } from "../src/credentials/store.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs, type TestSession } from "./helpers/session.js";
import { madeByTest } from "./setup-data-catalogue.js";

let tmp: string;
let home: string;
let saved: string | undefined;
let kc: FakeKeychain;
let base: string;
let close: () => void;
let admin: TestSession;
let ann: TestSession;
let clock = Date.parse("2026-03-01T10:00:00.000Z");
const logs: string[] = [];
const TOKEN = "placeholder-alert-token-not-real-0001";
const MARKER = "ALERT-TEXT-MARKER-77";
const file = () => join(home, "product-faults.json");

const sign = (body: string, key = TOKEN) => "sha256=" + createHmac("sha256", key).update(body).digest("hex");
/** A new minute for the limiter and the secret cache. */
const tick = () => void (clock += 120_000);

interface Answer { status: number; text: string; headers: Headers }
async function post(path: string, body: string, headers: Record<string, string> = {}): Promise<Answer> {
  const r = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
  return { status: r.status, text: await r.text(), headers: r.headers };
}
const signed = (body: string, path = "/api/product-signals/acme/shop") => post(path, body, { "x-signature": sign(body) });
const alertBody = (over: Record<string, unknown> = {}) => JSON.stringify({ title: "TypeError: x", stack: "TypeError: x\n  at f (app.js:1:2)", ...over });

/** A chunked upload without Content-Length. The answer may come before the last chunk is sent. */
function chunked(path: string, chunks: Buffer[], signature: string): Promise<{ status: number }> {
  return new Promise((ok, fail) => {
    let status = 0;
    const url = new URL(base + path);
    const req = request(
      { host: url.hostname, port: url.port, path: url.pathname, method: "POST", headers: { "content-type": "application/json", "x-signature": signature, "transfer-encoding": "chunked" } },
      (res) => {
        status = res.statusCode ?? 0;
        res.resume();
        res.on("end", () => ok({ status }));
      },
    );
    req.on("error", (e) => (status === 0 ? fail(e) : ok({ status })));
    for (const c of chunks) req.write(c);
    req.end();
  });
}

const get = async (who: TestSession, path: string) => {
  const r = await fetch(base + path, { headers: who.headers("GET") });
  return { status: r.status, text: await r.text() };
};

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  tmp = mkdtempSync(join(tmpdir(), "product-signals-"));
  home = join(tmp, "home");
  mkdirSync(home, { recursive: true });
  process.env.FACTORY_HOME = home;
  writeFileSync(join(home, "config.yaml"), "product_signals:\n  repositories:\n    acme/shop:\n      webhook:\n        secret: shop-alerts\n");
  kc = fakeKeychain();
  ({ close, base } = await startTestServer({
    repo: tmp,
    runsDir: join(tmp, "runs"),
    claudeBin: resolve("tests/fixtures/fake-claude.mjs"),
    watchers: false,
    signInClock: () => clock,
    log: (m) => void logs.push(m),
  }));
  admin = await signInAs(base);
  ann = await signInAs(base, { name: "Ann", email: "ann@example.com", role: "user" });
  addCredential({ userId: admin.user.id, type: "token", name: "shop-alerts", secret: TOKEN });
});
afterAll(() => {
  close();
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});

describe("POST /api/product-signals/:owner/:name", () => {
  it("answers 401 with one text for a missing, malformed or wrong signature and for an unknown repository", async () => {
    tick();
    const body = alertBody();
    const answers = [
      await post("/api/product-signals/acme/shop", body),
      await post("/api/product-signals/acme/shop", body, { "x-signature": "SHA256=" + sign(body).slice(7) }),
      await post("/api/product-signals/acme/shop", body, { "x-signature": sign(body, "another-key-entirely") }),
      await post("/api/product-signals/acme/other", body, { "x-signature": sign(body) }),
    ];
    for (const a of answers) expect(a.status).toBe(401);
    expect(new Set(answers.map((a) => a.text)).size).toBe(1);
  });

  it("answers 413 for a body over 65,536 bytes, with or without Content-Length", async () => {
    tick();
    const big = alertBody({ text: "x".repeat(70_000) });
    expect((await signed(big)).status).toBe(413);
    const half = Buffer.from("x".repeat(40_000));
    expect((await chunked("/api/product-signals/acme/shop", [half, half], sign(big))).status).toBe(413);
  });

  it("records a valid alert, counts the same one again, and keeps the text redacted", async () => {
    tick();
    const body = alertBody({ text: `${MARKER} with the token ${TOKEN} inside` });
    const first = await signed(body);
    expect(first.status).toBe(200);
    const one = JSON.parse(first.text) as { ok: boolean; id: string; count: number; created: boolean };
    expect(one).toMatchObject({ ok: true, count: 1, created: true });
    expect(one.id).toMatch(/^[0-9a-f]{64}$/);
    const second = JSON.parse((await signed(body)).text) as typeof one;
    expect(second).toMatchObject({ count: 2, created: false, id: one.id });
    const stored = readFileSync(file(), "utf8");
    expect(stored).toContain(MARKER);
    expect(stored).toContain(REDACTED);
    expect(stored).not.toContain(TOKEN);
  });

  it("notes a failed health result with a count and adds no fault; a good one stores nothing (#1806)", async () => {
    tick();
    const verify = () => join(home, "product-faults.verify.json");
    const before = (JSON.parse(readFileSync(file(), "utf8")) as { faults: unknown[] }).faults.length;
    const ok = await signed(JSON.stringify({ kind: "health", ok: true, name: "db" }));
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.text)).toEqual({ ok: true, health: "ok" });
    expect(existsSync(verify())).toBe(false);
    const failed = await signed(JSON.stringify({ kind: "health", ok: false }));
    expect(JSON.parse(failed.text)).toEqual({ ok: true, health: "failed", count: 1 });
    expect(JSON.parse((await signed(JSON.stringify({ kind: "health", ok: false }))).text)).toMatchObject({ count: 2 });
    expect(JSON.parse(readFileSync(verify(), "utf8")).health["acme/shop"]).toMatchObject({ count: 2 });
    expect((JSON.parse(readFileSync(file(), "utf8")) as { faults: unknown[] }).faults).toHaveLength(before);
    const bad = await signed(JSON.stringify({ kind: "health", ok: "LEAK-ME" }));
    expect(bad.status).toBe(400);
    expect(bad.text).not.toContain("LEAK-ME");
    expect((await post("/api/product-signals/acme/shop", JSON.stringify({ kind: "health", ok: false }))).status).toBe(401);
    const other = await signed(alertBody({ kind: "error", title: "Other kind" }));
    expect(JSON.parse(other.text)).toMatchObject({ ok: true, created: true });
  });

  it("answers 400 with fixed text for a body that is not an alert, without repeating it", async () => {
    tick();
    for (const body of ["{ not json LEAK-ME", '["LEAK-ME"]', JSON.stringify({ text: "LEAK-ME" }), JSON.stringify({ title: "" })]) {
      const a = await signed(body);
      expect(a.status).toBe(400);
      expect(a.text).not.toContain("LEAK-ME");
    }
  });

  it("answers 415 for a signed body that is not sent as JSON", async () => {
    tick();
    const body = alertBody();
    const a = await post("/api/product-signals/acme/shop", body, { "x-signature": sign(body), "content-type": "text/plain" });
    expect(a.status).toBe(415);
  });

  it("answers 429 with retry-after after 60 calls in a minute from one client", async () => {
    // The limit is counted before the signature is checked, and an unsigned call writes nothing: the window fills cheaply.
    tick();
    const body = alertBody({ title: "Many" });
    const before = existsSync(file()) ? readFileSync(file(), "utf8") : "";
    let last: Answer = { status: 0, text: "", headers: new Headers() };
    for (let i = 0; i < 60; i++) {
      last = await post("/api/product-signals/acme/shop", body);
      expect(last.status).toBe(401);
    }
    last = await post("/api/product-signals/acme/shop", body);
    expect(last.status).toBe(429);
    expect(Number(last.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(existsSync(file()) ? readFileSync(file(), "utf8") : "").toBe(before);
  });

  it("answers 503 with fixed text when the credential store fails, and records nothing", async () => {
    tick();
    const before = readFileSync(file(), "utf8");
    kc.fail("find");
    try {
      const a = await signed(alertBody({ title: "While the store is down" }));
      expect(a.status).toBe(503);
      expect(a.text).not.toContain(home);
      expect(a.text).not.toContain(TOKEN);
    } finally {
      kc.fail();
    }
    expect(readFileSync(file(), "utf8")).toBe(before);
  });

  it("writes nothing when the alert cannot be redacted, with the secret still in the cache", async () => {
    tick();
    const body = alertBody({ title: "Warm cache", text: "first text" });
    expect((await signed(body)).status).toBe(200); // reads the token once and keeps it for 30 seconds
    const before = readFileSync(file(), "utf8");
    // a change of the credential store makes the redactor read the Keychain again, and that now fails; the token is still cached
    addCredential({ userId: admin.user.id, type: "token", name: "another-token", secret: "placeholder-other-token-not-real-0002" });
    kc.fail("find");
    try {
      const a = await signed(alertBody({ title: "Warm cache", text: "second text" }));
      expect([500, 503]).toContain(a.status); // the answer itself is held back too while the store cannot be read
      expect(a.text).not.toContain("second text");
    } finally {
      kc.fail();
    }
    expect(readFileSync(file(), "utf8")).toBe(before); // the log line is hidden too while the store cannot be read
  });

  it("answers 500 with fixed text that names no path when the file cannot be written", async () => {
    tick();
    const keep = readFileSync(file(), "utf8");
    rmSync(file());
    madeByTest("product-faults.json"); // a folder where the file belongs: the failure of this case
    mkdirSync(file());
    try {
      const a = await signed(alertBody({ title: "No place to write" }));
      expect(a.status).toBe(500);
      expect(a.text).not.toContain(home);
      expect(a.text).not.toContain("product-faults");
    } finally {
      rmSync(file(), { recursive: true });
      writeFileSync(file(), keep);
    }
  });
});

describe("GET /api/product-faults", () => {
  it("lists the faults of a repository for an admin, without their text", async () => {
    const r = await get(admin, "/api/product-faults?repo=acme/shop");
    expect(r.status).toBe(200);
    const body = JSON.parse(r.text) as { repo: string; faults: Record<string, unknown>[] };
    expect(body.repo).toBe("acme/shop");
    const first = body.faults.find((f) => f.title === "TypeError: x");
    expect(first).toMatchObject({ count: 2, state: "open" });
    for (const f of body.faults) expect(f).not.toHaveProperty("text");
    expect(r.text).not.toContain(MARKER);
  });

  it("answers 400 without a valid repo, and 404 for a user who does not own the repository", async () => {
    expect((await get(admin, "/api/product-faults")).status).toBe(400);
    expect((await get(admin, "/api/product-faults?repo=nonsense")).status).toBe(400);
    expect((await get(ann, "/api/product-faults?repo=acme/shop")).status).toBe(404);
  });

  it("lets a user list a repository of their own", async () => {
    const made = await fetch(base + "/api/repos", { method: "POST", headers: { "content-type": "application/json", ...ann.headers("POST") }, body: JSON.stringify({ name: "acme/app" }) });
    expect(made.status).toBe(201);
    const r = await get(ann, "/api/product-faults?repo=acme/app");
    expect(r.status).toBe(200);
    expect(JSON.parse(r.text)).toEqual({ repo: "acme/app", faults: [] });
  });
});

describe("GET /api/product-faults/:id", () => {
  const idOf = (title: string): string => {
    const f = (JSON.parse(readFileSync(file(), "utf8")) as { faults: { id: string; title: string }[] }).faults.find((x) => x.title === title);
    return f!.id;
  };
  /** Adds a fault record by hand, as the file holds it. */
  const plant = (fault: Record<string, unknown>) => {
    const j = JSON.parse(readFileSync(file(), "utf8")) as { version: number; faults: unknown[] };
    j.faults.push({ count: 1, firstSeen: "2026-03-01T00:00:00.000Z", lastSeen: "2026-03-01T00:00:00.000Z", state: "open", ...fault });
    writeFileSync(file(), JSON.stringify(j));
  };
  const hex = (c: string) => c.repeat(64);

  it("gives an admin the cleaned text and the fault, without the token", async () => {
    const id = idOf("TypeError: x");
    const r = await get(admin, `/api/product-faults/${id}`);
    expect(r.status).toBe(200);
    const body = JSON.parse(r.text) as { fault: Record<string, unknown> };
    expect(body.fault).toMatchObject({ id, repo: "acme/shop", title: "TypeError: x", count: 2, state: "open" });
    expect(String(body.fault.text)).toContain(MARKER);
    expect(r.text).not.toContain(TOKEN);
  });

  it("answers 404 with one text for a user who does not own the repository, an unknown id and a malformed id", async () => {
    const answers = [
      await get(ann, `/api/product-faults/${idOf("TypeError: x")}`),
      await get(admin, `/api/product-faults/${hex("0")}`),
      await get(admin, "/api/product-faults/not-an-id"),
      await get(ann, "/api/product-faults/not-an-id"),
      await get(admin, `/api/product-faults/${"A".repeat(64)}`),
    ];
    for (const a of answers) expect(a.status).toBe(404);
    expect(new Set(answers.map((a) => a.text)).size).toBe(1);
  });

  it("gives a user a fault of a repository of their own, with the investigation, the story and `forPerson`", async () => {
    const id = hex("1");
    plant({
      id, repo: "acme/app", title: "Crash in the parser", frame: "at f (app.js:1:2)", text: "boom in the parser\nsecond line",
      investigation: { at: "2026-03-01T01:00:00.000Z", verdict: "person", todo: "Renew the sign-in." },
    });
    writeFileSync(file().replace(/\.json$/, ".stories.json"), JSON.stringify({ version: 1, stories: { [id]: { at: "2026-03-01T02:00:00.000Z", problem: "Bug stories wait: bug stories are switched off." } } }));
    const r = await get(ann, `/api/product-faults/${id}`);
    expect(r.status).toBe(200);
    const f = (JSON.parse(r.text) as { fault: Record<string, any> }).fault;
    expect(f).toMatchObject({ verdict: "person", forPerson: true, text: "boom in the parser\nsecond line", investigation: { todo: "Renew the sign-in." } });
    expect(f.problem).toContain("switched off");
    const list = JSON.parse((await get(ann, "/api/product-faults?repo=acme/app")).text) as { faults: Record<string, unknown>[] };
    expect(list.faults[0]).toMatchObject({ id, forPerson: true, verdict: "person" });
    expect(list.faults[0]).not.toHaveProperty("text");
  });

  it("answers 500 with fixed text, and sends nothing of the text, when the text cannot be cleaned", async () => {
    const id = hex("2");
    plant({ id, repo: "acme/app", title: "Huge", text: "LEAK-ME-TOO " + "x".repeat(400_000) });
    const r = await get(ann, `/api/product-faults/${id}`);
    expect(r.status).toBe(500);
    expect(r.text).not.toContain("LEAK-ME-TOO");
  });
});

describe("what is shown and logged", () => {
  it("shows the secret name but not the token in the settings, and no log line holds the token or the alert text", async () => {
    const cfg = await get(admin, "/api/config");
    expect(cfg.status).toBe(200);
    expect(cfg.text).toContain("shop-alerts");
    expect(cfg.text).not.toContain(TOKEN);
    const log = logs.join("\n");
    expect(log).toContain("product-signals: fault ");
    expect(log).not.toContain(TOKEN);
    expect(log).not.toContain(MARKER);
    expect(log).not.toContain("LEAK-ME");
  });
});

// last on purpose: it resets the record
describe("a fault record that cannot be read", () => {
  it("is reset with a mark: the answer and the list say so", async () => {
    const saved = existsSync(file()) ? readFileSync(file(), "utf8") : undefined;
    try {
      writeFileSync(file(), "not json");
      tick();
      const r = await signed(alertBody({ title: "After the reset" }));
      expect(r.status).toBe(200);
      expect(JSON.parse(r.text)).toMatchObject({ ok: true, partial: true, reset: true });
      expect(logs.join("\n")).toContain("damaged");
      const list = JSON.parse((await get(admin, "/api/product-faults?repo=acme/shop")).text) as { partial?: boolean; lostAt?: string };
      expect(list.partial).toBe(true);
      expect(typeof list.lostAt).toBe("string");
    } finally {
      if (saved !== undefined) writeFileSync(file(), saved);
      rmSync(file() + ".lost", { force: true });
    }
  });
});
