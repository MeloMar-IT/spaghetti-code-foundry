import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { readAutonomy } from "../src/governance/autonomy-store.js";
import { addRepo } from "../src/auth/repos.js";
import { localRepoName } from "../src/auth/local-name.js";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { PUBLIC_KEY_RE } from "../src/credentials/ssh-keygen.js";
import { fakeGithub } from "./helpers/fake-github.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs, type TestSession } from "./helpers/session.js";
import { fakeKeygen, type FakeKeygen } from "./helpers/ssh-keygen.js";

let base: string;
const PLATFORM_CA = "/etc/ssl/platform-ca-private.pem";
const TOKEN = ["github", "pat", ""].join("_") + "Zx9".repeat(12);
const TOKEN2 = ["github", "pat", ""].join("_") + "Qq7".repeat(12);
let tmp: string;
let close: () => void;
let kc: FakeKeychain;
let kg: FakeKeygen;
let saved: string | undefined;
let admin: TestSession;
let ann: TestSession;
let bob: TestSession;
const logs: string[] = [];
const seen: string[] = [];

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  tmp = mkdtempSync(join(tmpdir(), "repos-api-"));
  process.env.FACTORY_HOME = join(tmp, "home");
  mkdirSync(join(tmp, "home"), { recursive: true });
  writeFileSync(join(tmp, "home", "config.yaml"), `code_platform_hosts:\n  - platform: gitlab\n    host: gitlab.example.com\n    ca_file: ${PLATFORM_CA}\n`);
  kc = fakeKeychain();
  kg = fakeKeygen();
  ({ close, base } = await startTestServer({ repo: tmp, runsDir: join(tmp, "runs"), claudeBin: resolve("tests/fixtures/fake-claude.mjs"), watchers: false, log: (m) => void logs.push(m) }));
  admin = await signInAs(base);
  ann = await signInAs(base, { name: "Ann", email: "ann@example.com", role: "user" });
  bob = await signInAs(base, { name: "Bob", email: "bob@example.com", role: "user" });
});
afterAll(() => {
  close();
  kg.remove();
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});

/** Calls the API and keeps everything that came back, to check later that no secret leaked. */
async function call(who: TestSession, method: string, path: string, body?: unknown) {
  const r = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...who.headers(method) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  seen.push(text);
  return { status: r.status, text, json: () => JSON.parse(text), error: () => JSON.parse(text).error as string };
}
const list = async (who: TestSession) => (await call(who, "GET", "/api/repos")).json() as { id: string; url: string; method: string; credentialId?: string; username?: string }[];
const creds = async (who: TestSession) => (await call(who, "GET", "/api/credentials")).json() as { id: string; name: string }[];

let rec: { id: string; credentialId: string };

describe("repositories API", () => {
  it("gives a local record its local name (the name of its runs), and GitHub rows none", async () => {
    const dir = mkdtempSync(join(tmp, "local-"));
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    const made = addRepo(ann.user.id, { url: dir, method: "local" }, { ownerOk: () => true });
    try {
      const gh = await call(ann, "POST", "/api/repos", { url: "https://github.com/Acme/Named", method: "github-token", token: TOKEN });
      const rows = await list(ann);
      const mine = rows.find((r) => r.id === made.id) as { localName?: string };
      expect(mine.localName).toBe(localRepoName({ id: made.id, url: made.url }));
      expect(rows.find((r) => r.id === gh.json().id)).not.toHaveProperty("localName");
      const all = (await (await call(admin, "GET", "/api/admin/repos")).json()) as { id: string; localName?: string }[];
      expect(all.find((r) => r.id === made.id)?.localName).toBe(mine.localName);
      await call(ann, "DELETE", `/api/repos/${gh.json().id}`);
    } finally {
      await call(ann, "DELETE", `/api/repos/${made.id}`);
    }
  });

  it("adds a repository with a token and shows only public fields", async () => {
    const r = await call(ann, "POST", "/api/repos", { url: "https://github.com/Acme/App", method: "github-token", token: TOKEN });
    expect(r.status).toBe(201);
    rec = r.json();
    expect(Object.keys(rec).sort()).toEqual(["added", "credentialId", "github", "id", "method", "owner", "url"]);
    expect((rec as { github?: string }).github).toBe("acme/app");
    // the list also has the autonomy level; the answer to the add does not
    expect(await list(ann)).toEqual([{ ...rec, autonomy: expect.any(String) }]);
    expect((await creds(ann)).map((c) => [c.id, c.name])).toEqual([[rec.credentialId, `repo:${rec.id}`]]);
  });

  it("adds github for GitHub records only: ssh without .git, none on another host, and on the auth answer", async () => {
    const ssh = await call(ann, "POST", "/api/repos", { url: "git@github.com:Acme/Tool.git" });
    expect(ssh.json().github).toBe("acme/tool");
    const other = await call(ann, "POST", "/api/repos", { url: "https://gitlab.com/acme/app" });
    expect(other.status).toBe(201);
    expect("github" in other.json()).toBe(false);
    const mine = await list(ann);
    expect(mine.find((r) => r.id === other.json().id)).not.toHaveProperty("github");
    expect(mine.find((r) => r.id === ssh.json().id)).toHaveProperty("github", "acme/tool");
    const rows = (await call(admin, "GET", "/api/admin/repos")).json() as object[];
    // the admin list carries github for GitHub records too (#443), and not for the others
    expect(rows.find((r: any) => r.id === ssh.json().id)).toHaveProperty("github", "acme/tool");
    expect(rows.find((r: any) => r.id === other.json().id)).not.toHaveProperty("github");
    // leave the list as it was for the tests that follow
    for (const r of [ssh, other]) expect((await call(ann, "DELETE", `/api/repos/${r.json().id}`)).status).toBe(200);
  });

  it("keeps the old {name} call and the {url} short form, with method none", async () => {
    for (const body of [{ name: "acme/web" }, { url: "acme/web2" }]) {
      const r = await call(ann, "POST", "/api/repos", body);
      expect([r.status, r.json().method]).toEqual([201, "none"]);
    }
  });

  it("allows an explicit none for an admin only", async () => {
    expect((await call(ann, "POST", "/api/repos", { url: "acme/nope", method: "none" })).status).toBe(403);
    expect((await call(admin, "POST", "/api/repos", { url: "acme/own", method: "none" })).status).toBe(201);
  });

  it("answers 409 for the same repository in other forms and for another account", async () => {
    expect((await call(ann, "POST", "/api/repos", { url: "git@github.com:ACME/App.git" })).status).toBe(409);
    expect((await call(bob, "POST", "/api/repos", { url: "acme/app" })).status).toBe(409);
    expect(await list(bob)).toEqual([]);
  });

  it("answers 400 for forms that are not allowed", async () => {
    for (const body of [
      { url: "file:///x" }, { url: "/tmp/x" }, { url: "ext::x" }, { url: "https://u:p@github.com/a/b" }, { url: "https://host/a\u0001b" },
      { url: "https://gitlab.com/a/b", method: "github-token", token: TOKEN }, { url: "https://gitlab.com/a/b", method: "https-token", token: TOKEN },
    ]) {
      expect((await call(bob, "POST", "/api/repos", body)).status, JSON.stringify(body)).toBe(400);
    }
  });

  it("changes the token, the user name and the method", async () => {
    const t = await call(ann, "PUT", `/api/repos/${rec.id}/auth`, { token: TOKEN2 });
    expect(t.status).toBe(200);
    expect(t.json()).toMatchObject({ id: rec.id, method: "github-token", github: "acme/app" });
    expect(t.json().credentialId).not.toBe(rec.credentialId);
    expect((await creds(ann)).map((c) => c.id)).toEqual([t.json().credentialId]);

    const h = await call(ann, "POST", "/api/repos", { url: "https://git.example.com/a/b", method: "https-token", username: "ann", token: TOKEN });
    const same = await call(ann, "PUT", `/api/repos/${h.json().id}/auth`, { username: "ann2" });
    expect(same.json()).toMatchObject({ username: "ann2", credentialId: h.json().credentialId });
    const moved = await call(ann, "PUT", `/api/repos/${h.json().id}/auth`, { method: "https-token", username: "ann3", token: TOKEN2 });
    expect(moved.json().username).toBe("ann3");
    expect((await call(ann, "DELETE", `/api/repos/${h.json().id}`)).status).toBe(200);
  });

  it("answers 400, 403 and 404 for bad changes", async () => {
    const none = (await list(ann)).find((r) => r.method === "none")!;
    expect((await call(ann, "PUT", `/api/repos/${rec.id}/auth`, {})).status).toBe(400);
    expect((await call(ann, "PUT", `/api/repos/${none.id}/auth`, { method: "github-token" })).status).toBe(400);
    const other = await call(bob, "PUT", `/api/repos/${rec.id}/auth`, { token: TOKEN });
    expect([other.status, other.error()]).toEqual([404, "no such repository"]);
    expect((await call(ann, "PUT", `/api/repos/${rec.id}/auth`, { method: "none" })).status).toBe(403);
  });

  it("lets an admin set none and wipes the token", async () => {
    const r = await call(admin, "POST", "/api/repos", { url: "acme/adm", method: "github-token", token: TOKEN });
    expect((await call(admin, "PUT", `/api/repos/${r.json().id}/auth`, { method: "none" })).status).toBe(200);
    expect(await creds(admin)).toEqual([]);
  });

  it("changes the address to another form of the same repository only", async () => {
    const none = (await list(ann)).find((r) => r.method === "none")!;
    const ssh = await call(ann, "PUT", `/api/repos/${none.id}/auth`, { url: `git@github.com:${none.url.slice("https://github.com/".length)}.git` });
    expect([ssh.status, ssh.json().url]).toEqual([200, `git@github.com:${none.url.slice("https://github.com/".length)}.git`]);
    expect((await call(ann, "PUT", `/api/repos/${none.id}/auth`, { url: "acme/else" })).status).toBe(400);
  });

  it("removes a repository and its token; not another account's", async () => {
    expect((await call(bob, "DELETE", `/api/repos/${rec.id}`)).status).toBe(404);
    expect((await call(ann, "DELETE", `/api/repos/${rec.id}`)).status).toBe(200);
    expect(await creds(ann)).toEqual([]);
    expect((await call(ann, "DELETE", "/api/repos/acme/web")).status).toBe(200);
    expect((await call(ann, "DELETE", "/api/repos/acme/web")).status).toBe(404);
  });

  it("keeps repo: for the Foundry and never removes a credential the user stored", async () => {
    expect((await call(ann, "POST", "/api/credentials", { type: "token", name: "repo:x", secret: TOKEN })).status).toBe(400);
    const mine = await call(ann, "POST", "/api/credentials", { type: "token", name: "mine", secret: TOKEN2 });
    const r = await call(ann, "POST", "/api/repos", { url: "acme/keep" });
    await call(ann, "DELETE", `/api/repos/${r.json().id}`);
    expect((await creds(ann)).map((c) => c.id)).toEqual([mine.json().id]);
  });

  it("answers an old key that stays in the Keychain with a 500 after the record is gone", async () => {
    const a = await call(bob, "POST", "/api/repos", { url: "acme/kc1", method: "github-token", token: TOKEN });
    await call(bob, "POST", "/api/repos", { url: "acme/kc2", method: "github-token", token: TOKEN2 });
    logs.length = 0;
    kc.fail("delete");
    const r = await call(bob, "DELETE", `/api/repos/${a.json().id}`);
    kc.fail();
    expect(r.status).toBe(500);
    expect(r.error()).toContain("old key is still in the Keychain");
    expect(logs.some((l) => l.startsWith("repos: 1 old key(s)"))).toBe(true);
    expect((await list(bob)).map((x) => x.url)).toEqual(["https://github.com/acme/kc2"]);
  });

  it("answers a Keychain failure with plain text and adds no record", async () => {
    logs.length = 0;
    kc.fail("find");
    const r = await call(bob, "POST", "/api/repos", { url: "acme/kc3", method: "github-token", token: TOKEN });
    kc.fail();
    expect([r.status, r.error()]).toEqual([500, "the repository list is not working; see the server log"]);
    expect(logs).toContain("repos: keychain failed");
    expect((await list(bob)).map((x) => x.url)).not.toContain("https://github.com/acme/kc3");
  });

  it("never shows a token", () => {
    const all = seen.join("\n") + logs.join("\n");
    for (const t of [TOKEN, TOKEN2]) {
      expect(all).not.toContain(t);
      expect(all).not.toContain(Buffer.from(t).toString("base64"));
    }
  });
});

describe("starting autonomy level (#904)", () => {
  const initial = (id: string) =>
    readFileSync(join(tmp, "home", "audit.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { action: string; result: string; target?: string; detail?: string })
      .filter((e) => e.action === "autonomy-set-initial" && e.target === `repos:${id}`);
  let n = 0;
  const url = () => `https://gitlab.com/acme/level-${++n}`;
  const add = (who: TestSession, extra: Record<string, unknown>) => call(who, "POST", "/api/repos", { url: url(), ...extra });
  const drop = async (who: TestSession, id: string) => void (await call(who, "DELETE", `/api/repos/${id}`));

  it("lets an admin start at delivery-handoff, with one audit line that holds the level and the reason", async () => {
    const r = await add(admin, { autonomy: "delivery-handoff", autonomyReason: "audited by hand" });
    expect(r.status).toBe(201);
    const id = r.json().id as string;
    expect(readAutonomy().repos[id]).toMatchObject({ level: "delivery-handoff", by: admin.user.id });
    const lines = initial(id);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ result: "ok", detail: "delivery-handoff reason: audited by hand" });
    await drop(admin, id);
  });

  it("answers 403 to a non-admin who asks for delivery-handoff, and stores nothing", async () => {
    const before = (await list(ann)).map((x) => x.id);
    const levels = Object.keys(readAutonomy().repos);
    const r = await add(ann, { autonomy: "delivery-handoff" });
    expect(r.status).toBe(403);
    expect(r.error()).not.toMatch(/method|authentication|may choose/i);
    expect((await list(ann)).map((x) => x.id)).toEqual(before);
    expect(Object.keys(readAutonomy().repos)).toEqual(levels);
  });

  it("lets a non-admin choose each lower level, with the caller as the one who set it", async () => {
    for (const level of ["observe", "plan-only", "guarded-write"]) {
      const r = await add(ann, { autonomy: level });
      expect(r.status).toBe(201);
      const id = r.json().id as string;
      expect(readAutonomy().repos[id]).toMatchObject({ level, by: ann.user.id, reason: "chosen when the repository was connected" });
      const lines = initial(id);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ result: "ok", detail: `${level} reason: chosen when the repository was connected` });
      await drop(ann, id);
    }
  });

  it("starts at guarded-write by the system, with no audit line, when no level is given or the fields are null", async () => {
    for (const extra of [{}, { autonomy: null }, { autonomy: null, autonomyReason: null }]) {
      const r = await add(ann, extra);
      expect(r.status).toBe(201);
      const id = r.json().id as string;
      expect(readAutonomy().repos[id]).toMatchObject({ level: "guarded-write", by: "system:connect" });
      expect(initial(id)).toEqual([]);
      await drop(ann, id);
    }
    const r = await add(ann, { autonomy: "plan-only", autonomyReason: null });
    expect(r.status).toBe(201);
    expect(readAutonomy().repos[r.json().id]?.reason).toBe("chosen when the repository was connected");
    await drop(ann, r.json().id);
  });

  it("answers 400 for a bad level or reason, and for a reason without a level, and stores nothing", async () => {
    const before = (await list(ann)).map((x) => x.id);
    const levels = Object.keys(readAutonomy().repos);
    const bad = [
      { autonomy: "top" },
      { autonomy: 3 },
      { autonomyReason: "why not" },
      { autonomy: null, autonomyReason: "why not" },
      { autonomy: "plan-only", autonomyReason: "two\nlines" },
      { autonomy: "plan-only", autonomyReason: "x".repeat(201) },
      { autonomy: "plan-only", autonomyReason: ["ghp", "a".repeat(36)].join("_") },
      { autonomy: "plan-only", autonomyReason: 5 },
    ];
    for (const extra of bad) {
      const r = await add(ann, extra);
      expect([JSON.stringify(extra).slice(0, 40), r.status]).toEqual([JSON.stringify(extra).slice(0, 40), 400]);
      expect(r.text).not.toContain("two\\nlines");
    }
    expect((await list(ann)).map((x) => x.id)).toEqual(before);
    expect(Object.keys(readAutonomy().repos)).toEqual(levels);
  });
});

describe("connection test API", () => {
  const realEnv = process.env; // fakeGithub().restore() swaps in a copy; os.tmpdir() reads the real one
  const UNKNOWN = "00000000-0000-4000-8000-000000000000";
  let fg: ReturnType<typeof fakeGithub>;
  let snapshot: NodeJS.ProcessEnv;
  let scratch: string;
  let n = 0;
  type Rec = { id: string; credentialId: string; connection?: { ok: boolean; checks: { check: string; ok: boolean; code: string; message: string; skipped?: boolean }[] } };

  beforeAll(() => {
    snapshot = { ...realEnv };
    scratch = mkdtempSync(join(tmpdir(), "connect-api-"));
    fg = fakeGithub();
    Object.assign(process.env, { TMPDIR: scratch, SCF_CONNECT_REMOTE: fg.remote });
  });
  afterAll(async () => {
    // the later tests expect an account without these repositories and tokens
    const mine = [...(await list(ann)), ...(await list(bob)), ...(await list(admin))].filter((x) => /\/(conn|admin-none)/.test(x.url) || x.url.includes("conn-"));
    for (const x of mine) for (const who of [ann, bob, admin]) await call(who, "DELETE", `/api/repos/${x.id}`);
    fg.restore();
    process.env = realEnv;
    for (const k of Object.keys(realEnv)) if (!(k in snapshot)) delete realEnv[k];
    Object.assign(realEnv, snapshot);
    rmSync(scratch, { recursive: true, force: true });
  });
  afterEach(() => {
    for (const k of ["FAKE_GH_SLEEP", "FAKE_GH_FAIL", "FAKE_GH_FAIL_TEXT"]) delete process.env[k];
    process.env.SCF_CONNECT_REMOTE = fg.remote;
  });

  const add = async (who: TestSession, body: object = {}) => {
    const r = await call(who, "POST", "/api/repos", { url: `https://github.com/acme/conn${++n}`, method: "github-token", token: TOKEN, ...body });
    expect(r.status).toBe(201);
    return r.json() as Rec;
  };
  const test = (who: TestSession, id: string) => call(who, "POST", `/api/repos/${id}/test`, {});
  const find = async (who: TestSession, id: string) => (await list(who)).find((x) => x.id === id) as Rec;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** Starts a test that takes a second, runs `change` while it runs, and answers what the test answered. */
  const during = async (who: TestSession, r: Rec, change: () => Promise<unknown>) => {
    process.env.FAKE_GH_SLEEP = "1";
    const p = test(who, r.id);
    await sleep(400);
    await change();
    return p;
  };

  it("lets the owner test, and saves the result as the connection status", async () => {
    const r = await add(ann);
    const t = await test(ann, r.id);
    expect(t.status).toBe(200);
    expect(t.json().ok).toBe(true);
    expect(t.json().checks.map((c: { check: string }) => c.check)).toEqual(["clone", "push", "github-api"]);
    const mine = await find(ann, r.id);
    expect(mine.connection).toEqual({ at: t.json().at, ok: true, checks: t.json().checks });
    const row = ((await call(admin, "GET", "/api/admin/repos")).json() as Rec[]).find((x) => x.id === r.id)!;
    expect(row.connection).toEqual(mine.connection);
  });

  it("answers 404 for another user and an unknown id, and lets an admin test any repository", async () => {
    const r = await add(ann);
    expect((await test(bob, r.id)).status).toBe(404);
    expect((await test(ann, UNKNOWN)).status).toBe(404);
    expect((await test(admin, r.id)).status).toBe(200);
  });

  it("answers 409 for a user's repository without a sign-in, and runs for an admin's", async () => {
    const own = (await call(ann, "POST", "/api/repos", { name: `acme/conn-none${++n}` })).json() as Rec;
    const t = await test(ann, own.id);
    expect(t.status).toBe(409);
    expect(t.error()).toContain("Change authentication");
    // the caller's role decides: an admin may test a user's repository that uses the server's own access
    expect((await test(admin, own.id)).status).toBe(200);
    const mine = (await call(admin, "POST", "/api/repos", { url: `acme/admin-none${++n}`, method: "none" })).json() as Rec;
    expect((await test(admin, mine.id)).status).toBe(200);
  });

  it("clears the status when its token is deleted, and then answers 409", async () => {
    const r = await add(ann);
    expect((await test(ann, r.id)).status).toBe(200);
    expect((await call(ann, "DELETE", `/api/credentials/${r.credentialId}`)).status).toBe(200);
    expect((await find(ann, r.id)).connection).toBeUndefined();
    expect((await test(ann, r.id)).status).toBe(409);
  });

  it("saves a failed check and logs it with fixed words", async () => {
    const r = await add(ann);
    const issues = `api repos/acme/conn${n}/issues?per_page=1`;
    process.env.FAKE_GH_FAIL = issues;
    process.env.FAKE_GH_FAIL_TEXT = "gh: Resource not accessible by personal access token (HTTP 403)";
    const t = await test(ann, r.id);
    expect(t.status).toBe(200);
    expect(t.json().ok).toBe(false);
    const api = t.json().checks.find((c: { check: string }) => c.check === "github-api");
    expect(api).toMatchObject({ ok: false, code: "no-issues" });
    expect((await find(ann, r.id)).connection!.ok).toBe(false);
    expect(logs).toContain("repos: test github-api no-issues");
  });

  it("answers 409 to a second test while one runs, and 200 to a later one", async () => {
    const r = await add(ann);
    process.env.FAKE_GH_SLEEP = "1";
    const both = await Promise.all([test(ann, r.id), test(ann, r.id)]);
    expect(both.map((x) => x.status).sort()).toEqual([200, 409]);
    delete process.env.FAKE_GH_SLEEP;
    expect((await test(ann, r.id)).status).toBe(200);
  });

  it("keeps the guard while the API call runs, also when the clone fails at once", async () => {
    const r = await add(ann);
    process.env.SCF_CONNECT_REMOTE = join(fg.tmp, "nope.git");
    process.env.FAKE_GH_SLEEP = "1";
    const both = await Promise.all([test(ann, r.id), test(ann, r.id)]);
    expect(both.map((x) => x.status).sort()).toEqual([200, 409]);
    expect(both.find((x) => x.status === 200)!.json().checks[0]).toMatchObject({ check: "clone", code: "not-found" });
  });

  it("answers 409 when the token changes during the test, and saves nothing", async () => {
    const r = await add(ann);
    const t = await during(ann, r, () => call(ann, "PUT", `/api/repos/${r.id}/auth`, { token: TOKEN2 }));
    expect(t.status).toBe(409);
    expect(t.error()).toContain("changed");
    expect((await find(ann, r.id)).connection).toBeUndefined();
  });

  it("answers 409 when the repository is transferred during the test", async () => {
    const r = await add(ann);
    const t = await during(ann, r, async () => expect((await call(admin, "POST", `/api/admin/repos/${r.id}/transfer`, { email: "bob@example.com" })).status).toBe(200));
    expect(t.status).toBe(409);
    expect((await find(bob, r.id)).connection).toBeUndefined();
  });

  it("answers 409 when the token is deleted during the test, and saves nothing", async () => {
    const r = await add(ann);
    const t = await during(ann, r, async () => expect((await call(ann, "DELETE", `/api/credentials/${r.credentialId}`)).status).toBe(200));
    expect(t.status).toBe(409);
    expect((await find(ann, r.id)).connection).toBeUndefined();
  });

  it("answers 404 when the repository is removed during the test", async () => {
    const r = await add(ann);
    const t = await during(ann, r, async () => expect((await call(ann, "DELETE", `/api/repos/${r.id}`)).status).toBe(200));
    expect(t.status).toBe(404);
    expect(await find(ann, r.id)).toBeUndefined();
  });

  it("clears the status when the token changes after a test", async () => {
    const r = await add(ann);
    expect((await test(ann, r.id)).status).toBe(200);
    expect((await find(ann, r.id)).connection).toBeDefined();
    expect((await call(ann, "PUT", `/api/repos/${r.id}/auth`, { token: TOKEN2 })).status).toBe(200);
    expect((await find(ann, r.id)).connection).toBeUndefined();
  });

  it("tests a deploy key: the API check is skipped", async () => {
    const r = await add(ann, { url: `git@github.com:acme/conn-key${++n}.git`, method: "ssh-deploy-key", token: undefined });
    const t = await test(ann, r.id);
    expect(t.status).toBe(200);
    expect(t.json().checks.find((c: { check: string }) => c.check === "github-api")).toMatchObject({ ok: true, skipped: true });
  });

  it("never shows a token, and leaves no temporary folder", async () => {
    const all = [...seen, ...logs, fg.ghLog()].join("\n");
    for (const secret of [TOKEN, TOKEN2, Buffer.from(TOKEN).toString("base64"), Buffer.from(`x-access-token:${TOKEN}`).toString("base64")]) expect(all).not.toContain(secret);
    for (const p of kg.pairs()) {
      for (const line of p.privateKey.split("\n").filter((l) => l.length > 20 && !l.includes("-----"))) expect(all).not.toContain(line);
    }
    expect(readdirSync(scratch)).toEqual([]);
  });
});

describe("SSH deploy key API", () => {
  type Rec = { id: string; url: string; method: string; credentialId?: string; publicKey?: string };
  const SSH = "git@github.com:Acme/Key.git";
  const repoCreds = async (who: TestSession) => ((await call(who, "GET", "/api/credentials")).json() as { id: string; name: string; type: string }[]).filter((c) => c.name.startsWith("repo:"));
  const put = (who: TestSession, id: string, body: unknown) => call(who, "PUT", `/api/repos/${id}/auth`, body);
  let key: Rec;

  it("adds one: the public key is shown, in the list too, and no private key", async () => {
    const r = await call(ann, "POST", "/api/repos", { url: SSH, method: "ssh-deploy-key" });
    expect(r.status).toBe(201);
    key = r.json();
    expect(key.publicKey).toMatch(PUBLIC_KEY_RE);
    expect(key.publicKey).toBe(kg.pairs().at(-1)!.publicKey);
    const mine = (await list(ann)).find((x) => x.id === key.id) as Rec;
    expect(mine.publicKey).toBe(key.publicKey);
    expect(seen.slice(-2).join("")).not.toContain("[redacted]");
    expect((await repoCreds(ann)).map((c) => [c.id, c.type])).toEqual([[key.credentialId, "ssh-key"]]);
    expect((await list(bob)).find((x) => x.id === key.id)).toBeUndefined();
  });

  it("refuses an https address with a plain message", async () => {
    const add = await call(bob, "POST", "/api/repos", { url: "https://github.com/acme/https-key", method: "ssh-deploy-key" });
    expect([add.status, add.error()]).toEqual([400, expect.stringContaining("SSH address")]);
    const change = await put(ann, key.id, { method: "ssh-deploy-key", url: "https://github.com/Acme/Key" });
    expect([change.status, change.error()]).toEqual([400, expect.stringContaining("SSH address")]);
  });

  it("makes a new key on request, for the owner only", async () => {
    expect((await put(bob, key.id, { newKey: true })).status).toBe(404);
    const r = await put(ann, key.id, { newKey: true });
    expect(r.status).toBe(200);
    expect(r.json().publicKey).toMatch(PUBLIC_KEY_RE);
    expect(r.json().publicKey).not.toBe(key.publicKey);
    expect((await repoCreds(ann)).map((c) => c.id)).toEqual([r.json().credentialId]);
    key = r.json();
  });

  it("changes to a token and back, and removes the key with the repository", async () => {
    const t = await put(ann, key.id, { method: "github-token", url: "https://github.com/Acme/Key", token: TOKEN });
    expect(t.status).toBe(200);
    expect(t.json().publicKey).toBeUndefined();
    expect((await repoCreds(ann)).map((c) => c.type)).toEqual(["token"]);
    const back = await put(ann, key.id, { method: "ssh-deploy-key", url: SSH });
    expect(back.json().publicKey).toMatch(PUBLIC_KEY_RE);
    key = back.json();
    expect((await call(ann, "DELETE", `/api/repos/${key.id}`)).status).toBe(200);
    expect(await repoCreds(ann)).toEqual([]);
  });

  it("answers a failed ssh-keygen with a plain message and no record", async () => {
    const before = await list(bob);
    for (const mode of ["exit", "no-public"] as const) {
      logs.length = 0;
      kg.fail(mode);
      const r = await call(bob, "POST", "/api/repos", { url: "git@github.com:acme/broken.git", method: "ssh-deploy-key" });
      kg.fail();
      expect([r.status, r.error()]).toEqual([500, "the SSH key could not be made; see the server log"]);
      expect(logs).toContain("repos: ssh-keygen failed");
      expect(logs.some((l) => l.startsWith("repos: unexpected"))).toBe(false);
      expect(await list(bob)).toEqual(before);
    }
  });

  describe("when a stored secret is part of a public key", () => {
    const ids: [TestSession, string][] = [];
    const store = async (who: TestSession, name: string, secret: string) => {
      const r = await call(who, "POST", "/api/credentials", { type: "token", name, secret });
      expect(r.status).toBe(201);
      ids.push([who, r.json().id]);
    };

    it("still shows the key whole", async () => {
      const own = (await call(ann, "POST", "/api/repos", { url: "git@github.com:acme/plain-kit.git", method: "ssh-deploy-key" })).json() as Rec;
      await store(bob, "p1", "ssh-ed25519");
      await store(bob, "p2", "AAAAC3NzaC1lZDI1NTE5AAAAI");
      await store(ann, "p3", own.publicKey!.slice(40, 52));
      expect(((await list(ann)).find((x) => x.id === own.id) as Rec).publicKey).toBe(own.publicKey);
      expect(own.publicKey).toMatch(PUBLIC_KEY_RE);

      const added = await call(ann, "POST", "/api/repos", { url: "git@github.com:acme/ssh-ed25519-kit.git", method: "ssh-deploy-key" });
      expect(added.status).toBe(201);
      expect(added.json().publicKey).toMatch(PUBLIC_KEY_RE);
      expect(added.json().url).toContain("[redacted]");

      const changed = await put(ann, own.id, { newKey: true });
      expect(changed.status).toBe(200);
      expect(changed.json().publicKey).toMatch(PUBLIC_KEY_RE);
      expect(changed.json().publicKey).not.toBe(own.publicKey);
    });

    it("cleans up", async () => {
      for (const [who, id] of ids) expect((await call(who, "DELETE", `/api/credentials/${id}`)).status).toBe(200);
    });
  });

  it("never shows a private key", () => {
    const pairs = kg.pairs();
    expect(pairs.length).toBeGreaterThan(3);
    const all = seen.join("\n") + logs.join("\n");
    expect(all).not.toContain("PRIVATE KEY");
    for (const p of pairs) {
      for (const line of p.privateKey.split("\n").filter((l) => l.length > 20 && !l.includes("-----"))) expect(all).not.toContain(line);
    }
  });
});

describe("connecting a repository by platform name (#2006)", () => {
  type Rec = { id: string; url: string; github?: string; publicKey?: string };
  const fields = { platform: "gitlab", method: "https-token", username: "me", token: TOKEN };

  it("adds a repository on the listed host, over https and with a deploy key", async () => {
    const https = await call(ann, "POST", "/api/repos", { ...fields, name: "group/sub/app" });
    expect(https.status).toBe(201);
    expect((https.json() as Rec).url).toBe("https://gitlab.example.com/group/sub/app");
    expect(https.json()).not.toHaveProperty("github");
    expect(https.text).not.toContain(PLATFORM_CA);
    const keyed = await call(ann, "POST", "/api/repos", { platform: "gitlab", name: "group/keyed", method: "ssh-deploy-key" });
    expect(keyed.status).toBe(201);
    expect((keyed.json() as Rec).url).toBe("git@gitlab.example.com:group/keyed");
    expect((keyed.json() as Rec).publicKey).toMatch(PUBLIC_KEY_RE);
    expect(keyed.text).not.toContain(PLATFORM_CA);
    for (const r of [https, keyed]) expect((await call(ann, "DELETE", `/api/repos/${(r.json() as Rec).id}`)).status).toBe(200);
  });

  it("refuses what is not allowed with a 400 and adds nothing", async () => {
    const before = await list(bob);
    const bad: Record<string, unknown>[] = [
      { ...fields, platform: "jira", name: "group/app" },
      { ...fields, platform: "github", name: "group/app" },
      { ...fields, platform: null, name: "group/app" },
      { ...fields, platform: 7, name: "group/app" },
      { ...fields, name: "group/app", url: "https://gitlab.example.com/group/app" },
      { ...fields, name: "group/app", method: "github-token" },
      { ...fields, name: "group/app", method: "github-app" },
      ...["app", "a//b", "/a/b", "a/../b", "a/%2e/b", "a/b\u0001", 7].map((name) => ({ ...fields, name })),
    ];
    for (const body of bad) {
      const r = await call(bob, "POST", "/api/repos", body);
      expect([r.status, JSON.stringify(body)]).toEqual([400, JSON.stringify(body)]);
    }
    const unknown = await call(bob, "POST", "/api/repos", { ...fields, platform: "jira", name: "group/app" });
    expect(unknown.error()).not.toContain("jira");
    expect(await list(bob)).toEqual(before);
  });
});
