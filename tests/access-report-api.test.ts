// test-budget: about 25 s alone, of which about 89% is vitest transforming the server's module graph (the five cases take about 4%); a server boot is needed for the HTTP answers, and the unit cases are in access-report.test.ts.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addRepo, transferRepo } from "../src/auth/repos.js";
import { createRole, setGrants } from "../src/auth/roles.js";
import { createServiceAccount } from "../src/auth/service-accounts.js";
import { ACCESS_CSV_HEADER } from "../src/auth/access-report.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs, type TestSession } from "./helpers/session.js";

// The access report over HTTP (#1712): one server for all cases. The builder is tested in access-report.test.ts.

let tmp: string;
let base: string;
let close: () => void;
let kc: FakeKeychain;
let saved: string | undefined;
let admin: TestSession;
let ann: TestSession;

const get = (path: string, who: TestSession) => fetch(base + path, { headers: who.headers() });

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  tmp = mkdtempSync(join(tmpdir(), "access-report-"));
  process.env.FACTORY_HOME = join(tmp, "home");
  kc = fakeKeychain();
  mkdirSync(join(tmp, "repo"));
  const started = await startTestServer({ repo: join(tmp, "repo"), runsDir: join(tmp, "runs"), claudeBin: resolve("tests/fixtures/fake-claude.mjs"), watchers: false, log: () => {} });
  base = started.base;
  close = started.close;
  admin = await signInAs(base);
  ann = await signInAs(base, { name: "Ann", email: "ann@example.com", role: "user" });
  createServiceAccount({ name: "Robot", scope: ["GET runs"], actsFor: ann.user.id });
});
afterAll(() => {
  close();
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});

describe("GET /api/access-report", () => {
  it("lists every account, service accounts too, for an admin", async () => {
    const r = await get("/api/access-report", admin);
    expect(r.status).toBe(200);
    const body = (await r.json()) as { sources: string[]; accounts: { name: string; kind: string; scope?: string[]; assignments: { role: string; source: string }[] }[] };
    expect(body.sources).toContain("scim");
    expect(body.accounts.map((a) => a.name).sort((a, b) => (a < b ? -1 : 1))).toEqual(["Ann", "Robot", "Test Admin"]);
    expect(body.accounts.find((a) => a.name === "Test Admin")?.assignments).toMatchObject([{ role: "admin", source: "local" }]);
    expect(body.accounts.find((a) => a.name === "Robot")).toMatchObject({ kind: "service", scope: ["GET runs"] });
  });

  it("is refused for a user", async () => {
    expect((await get("/api/access-report", ann)).status).toBe(403);
    expect((await get("/api/access-report/export", ann)).status).toBe(403);
  });
});

describe("a repository grant after a transfer (the real stores)", () => {
  type Row = { name: string; assignments: { role: string; place: string; repo?: string; active: boolean; reachable: boolean }[] };
  const annRepoGrant = async () => {
    const body = (await (await get("/api/access-report", admin)).json()) as { accounts: Row[] };
    return body.accounts.find((a) => a.name === "Ann")?.assignments.find((x) => x.place === "repository");
  };

  it("is reachable while Ann owns the record, and stays listed but not reachable once it is transferred", async () => {
    const repo = addRepo(ann.user.id, { url: "acme/app", method: "none" });
    createRole("keeper", ["see-work"]);
    setGrants(ann.user.id, [{ role: "keeper", repo: repo.id }]);
    expect(await annRepoGrant()).toMatchObject({ role: "keeper", repo: "acme/app", active: true, reachable: true });
    transferRepo(repo.id, admin.user.email);
    expect(await annRepoGrant()).toMatchObject({ role: "keeper", repo: "acme/app", active: true, reachable: false });
  });
});

describe("GET /api/access-report/export", () => {
  it("downloads CSV by default and with format=csv", async () => {
    for (const path of ["/api/access-report/export", "/api/access-report/export?format=csv"]) {
      const r = await get(path, admin);
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toContain("text/csv");
      expect(r.headers.get("content-disposition")).toBe('attachment; filename="access-report.csv"');
      expect((await r.text()).split("\r\n")[0]).toBe(ACCESS_CSV_HEADER.join(","));
    }
  });

  it("downloads JSON without a password hash", async () => {
    const r = await get("/api/access-report/export?format=json", admin);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-disposition")).toBe('attachment; filename="access-report.json"');
    const text = await r.text();
    expect(JSON.parse(text).accounts).toHaveLength(3);
    expect(text).not.toContain("scrypt$");
  });

  it("answers 400 for another format, an unknown key and a repeated format", async () => {
    for (const q of ["format=xml", "foo=1", "format=csv&format=json"]) expect((await get(`/api/access-report/export?${q}`, admin)).status).toBe(400);
  });
});
