import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditPath } from "../src/auth/audit.js";
import { addRepo } from "../src/auth/repos.js";
import { autonomyFile, readAutonomy } from "../src/governance/autonomy-store.js";
import { DEFAULT_READY } from "../src/refinement/ready-list.js";
import { setStatus } from "../src/auth/users.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs, type TestSession } from "./helpers/session.js";

let base: string;
const TOKEN = ["github", "pat", ""].join("_") + "Zx9".repeat(12);
const TOKEN2 = ["github", "pat", ""].join("_") + "Qq7".repeat(12);
const UNKNOWN = "00000000-0000-4000-8000-000000000000";
let tmp: string;
let close: () => void;
let kc: FakeKeychain;
let saved: string | undefined;
let admin: TestSession;
let ann: TestSession;
let bob: TestSession;
let cat: TestSession;
const logs: string[] = [];
const seen: string[] = [];

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  tmp = mkdtempSync(join(tmpdir(), "repos-admin-api-"));
  process.env.FACTORY_HOME = join(tmp, "home");
  kc = fakeKeychain();
  ({ close, base } = await startTestServer({ repo: tmp, runsDir: join(tmp, "runs"), claudeBin: resolve("tests/fixtures/fake-claude.mjs"), watchers: false, log: (m) => void logs.push(m) }));
  admin = await signInAs(base);
  ann = await signInAs(base, { name: "Ann", email: "ann@example.com", role: "user" });
  bob = await signInAs(base, { name: "Bob", email: "bob@example.com", role: "user" });
  cat = await signInAs(base, { name: "Cat", email: "cat@example.com", role: "user" });
});
afterAll(() => {
  close();
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});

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
type Row = { id: string; url: string; method: string; owner: string; settings: Record<string, unknown>; account: { name: string; email: string; role: string; status: string } | null; github?: string };
const all = async () => (await call(admin, "GET", "/api/admin/repos")).json() as Row[];
const mine = async (who: TestSession) => (await call(who, "GET", "/api/repos")).json() as Record<string, unknown>[];
const creds = async (who: TestSession) => (await call(who, "GET", "/api/credentials")).json() as unknown[];
const addFor = async (who: TestSession, url: string, token?: string) =>
  (await call(who, "POST", "/api/repos", token ? { url, method: "github-token", token } : { url })).json() as { id: string };

let annRepo: { id: string };
let bobRepo: { id: string };

describe("admin repositories API", () => {
  it("answers 403 to a user on all four routes", async () => {
    for (const [m, p, b] of [["GET", "/api/admin/repos"], ["PUT", `/api/admin/repos/${UNKNOWN}/settings`, {}], ["PUT", `/api/admin/repos/${UNKNOWN}/ready`, { items: null }], ["POST", `/api/admin/repos/${UNKNOWN}/transfer`, { email: "a@b.io" }]] as const) {
      const r = await call(ann, m, p, b);
      expect([r.status, r.error()]).toEqual([403, "not allowed for your role"]);
    }
  });

  it("lists the repositories of all accounts with the owner and empty settings", async () => {
    annRepo = await addFor(ann, "acme/app", TOKEN);
    bobRepo = await addFor(bob, "acme/web");
    const adminRepo = await addFor(admin, "acme/own");
    const rows = await all();
    expect(rows.map((r) => r.id).sort()).toEqual([annRepo.id, bobRepo.id, adminRepo.id].sort());
    const a = rows.find((r) => r.id === annRepo.id)!;
    expect(a.account).toEqual({ name: "Ann", email: "ann@example.com", role: "user", status: "active" });
    expect(a.settings).toEqual({});
    expect(rows.find((r) => r.id === adminRepo.id)!.account?.role).toBe("admin");
    expect(a.github).toBe("acme/app");
  });

  it("puts the autonomy level on both lists, and reads observe when autonomy.json is broken", async () => {
    const rows = await all();
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(typeof (r as unknown as { autonomy: string }).autonomy).toBe("string");
    const level = (await mine(ann))[0]!.autonomy;
    expect(typeof level).toBe("string");
    const file = autonomyFile();
    const had = existsSync(file) ? readFileSync(file, "utf8") : undefined;
    writeFileSync(file, "not json");
    try {
      const list = await call(ann, "GET", "/api/repos");
      expect(list.status).toBe(200);
      expect(list.json().every((r: { autonomy: string }) => r.autonomy === "observe")).toBe(true);
      const adminList = await call(admin, "GET", "/api/admin/repos");
      expect(adminList.status).toBe(200);
      expect(adminList.json().every((r: { autonomy: string }) => r.autonomy === "observe")).toBe(true);
    } finally {
      if (had === undefined) rmSync(file, { force: true });
      else writeFileSync(file, had);
    }
  });

  it("sets settings; a user's list never has them", async () => {
    const S = { testCommand: "make secret-test-command", docs: ["docs/CHANGELOG.md"], protectedBranches: ["release/*"], mainBranch: "main", developBranch: "develop" };
    const r = await call(admin, "PUT", `/api/admin/repos/${annRepo.id}/settings`, S);
    expect(r.status).toBe(200);
    expect(r.json().settings).toEqual(S);
    const text = (await call(ann, "GET", "/api/repos")).text;
    expect(text).not.toContain("settings");
    expect(text).not.toContain("testCommand");
    expect(text).not.toContain("secret-test-command");
    expect((await all()).find((x) => x.id === annRepo.id)!.settings).toEqual(S);
  });

  it("keeps the settings when the user changes the authentication, and does not show them", async () => {
    const r = await call(ann, "PUT", `/api/repos/${annRepo.id}/auth`, { token: TOKEN2 });
    expect(r.status).toBe(200);
    expect(r.json()).not.toHaveProperty("settings");
    expect((await all()).find((x) => x.id === annRepo.id)!.settings).toMatchObject({ mainBranch: "main" });
  });

  it("answers 400 for bad settings, 404 for an unknown id, and clears with {}", async () => {
    for (const body of [{ nope: 1 }, { testCommand: "a\nb" }, { docs: "x" }, { protectedBranches: ["a[b]"] }, { mainBranch: "a b" }]) {
      expect((await call(admin, "PUT", `/api/admin/repos/${bobRepo.id}/settings`, body)).status).toBe(400);
    }
    expect((await call(admin, "PUT", `/api/admin/repos/${UNKNOWN}/settings`, {})).status).toBe(404);
    await call(admin, "PUT", `/api/admin/repos/${bobRepo.id}/settings`, { mainBranch: "trunk" });
    expect((await call(admin, "PUT", `/api/admin/repos/${bobRepo.id}/settings`, {})).json().settings).toEqual({});
    expect((await all()).find((x) => x.id === bobRepo.id)!.settings).toEqual({});
  });

  it("stores a release recipe for an admin, checks it with the recipe schema, audits the key only, and clears it", async () => {
    const url = `/api/admin/repos/${bobRepo.id}/settings`;
    const RECIPE = "builds:\n  - {name: secretname, run: make, artifacts: [out]}\n";
    const ok = await call(admin, "PUT", url, { releaseRecipe: RECIPE });
    expect(ok.status).toBe(200);
    expect((await all()).find((x) => x.id === bobRepo.id)!.settings).toEqual({ releaseRecipe: RECIPE.trimEnd() });
    const audit = readFileSync(auditPath(), "utf8");
    expect(audit).toContain("settings: releaseRecipe");
    expect(audit).not.toContain("secretname");
    for (const bad of ["builds: []", "colour: red\nbuilds:\n  - {name: a, run: x, artifacts: [x]}", "a: [unclosed"]) {
      const r = await call(admin, "PUT", url, { releaseRecipe: bad });
      expect(r.status).toBe(400);
      expect(r.error()).toMatch(/^releaseRecipe: /);
      expect(r.error()).not.toContain("\n");
    }
    expect((await all()).find((x) => x.id === bobRepo.id)!.settings).toEqual({ releaseRecipe: RECIPE.trimEnd() });
    expect((await call(ann, "PUT", url, { releaseRecipe: RECIPE })).status).toBe(403);
    expect((await call(admin, "PUT", url, {})).json().settings).toEqual({});
  });

  it("transfers a token repository by e-mail in upper case: wiped, settings kept, lists updated", async () => {
    const r = await call(admin, "POST", `/api/admin/repos/${annRepo.id}/transfer`, { email: "  BOB@EXAMPLE.COM " });
    expect(r.status).toBe(200);
    expect(r.json()).toMatchObject({ method: "none", account: { email: "bob@example.com" }, settings: { mainBranch: "main" } });
    expect((await mine(bob)).find((x) => x.id === annRepo.id)).toMatchObject({ method: "none" });
    expect((await mine(ann)).some((x) => x.id === annRepo.id)).toBe(false);
    expect(await creds(ann)).toEqual([]);
    expect(await creds(bob)).toEqual([]);
  });

  it("transfers a token repository to the admin: method none, token gone", async () => {
    const repo = await addFor(cat, "acme/cat", TOKEN);
    const r = await call(admin, "POST", `/api/admin/repos/${repo.id}/transfer`, { email: "admin@example.com" });
    expect(r.status).toBe(200);
    expect(r.json()).toMatchObject({ method: "none", account: { role: "admin" } });
    expect(await creds(cat)).toEqual([]);
  });

  it("refuses with a clear message and leaves the list unchanged", async () => {
    const before = JSON.stringify(await all());
    const t = (id: string, body: unknown) => call(admin, "POST", `/api/admin/repos/${id}/transfer`, body);
    const missing = await t(bobRepo.id, {});
    expect([missing.status, missing.error()]).toEqual([400, "give the e-mail of the new owner"]);
    const bad = await t(bobRepo.id, { email: "not-an-email" });
    expect([bad.status, bad.error()]).toEqual([400, "that is not a valid e-mail address"]);
    expect((await t(bobRepo.id, { email: "nobody@example.com" })).status).toBe(404);
    expect((await t(UNKNOWN, { email: "cat@example.com" })).status).toBe(404);
    await setStatus(cat.user.id, "blocked");
    const blocked = await t(bobRepo.id, { email: "cat@example.com" });
    expect([blocked.status, blocked.error()]).toEqual([409, "that account is blocked"]);
    await setStatus(cat.user.id, "active");
    for (let i = 0; i < 50; i++) addRepo(cat.user.id, `acme/full${i}`);
    const full = await t(bobRepo.id, { email: "cat@example.com" });
    expect(full.status).toBe(400);
    expect(full.error()).toContain("50");
    const now = (await all()).filter((r) => !r.url.includes("/full"));
    expect(JSON.stringify(now)).toBe(JSON.stringify(JSON.parse(before).filter((r: Row) => !r.url.includes("/full"))));
  });

  it("reports an old key that stays: the record has moved, and the repeat answers 200", async () => {
    const repo = await addFor(bob, "acme/keyed", TOKEN);
    kc.fail("delete");
    const r = await call(admin, "POST", `/api/admin/repos/${repo.id}/transfer`, { email: "ann@example.com" });
    kc.fail();
    expect(r.status).toBe(500);
    expect(r.error()).toContain("the repository was transferred, but an old key is still in the Keychain");
    expect((await mine(ann)).some((x) => x.id === repo.id)).toBe(true);
    expect((await call(admin, "POST", `/api/admin/repos/${repo.id}/transfer`, { email: "ann@example.com" })).status).toBe(200);
  });

  it("says in watcherProblem why a repository cannot have a watcher", async () => {
    const withProblem = async (id: string) => (await all()).find((r) => r.id === id) as Row & { watcherProblem?: string };
    // a GitHub repository with a token can
    const token = addRepo(ann.user.id, { url: "acme/watched", method: "github-token", token: TOKEN });
    expect((await withProblem(token.id)).watcherProblem).toBeUndefined();
    // a deploy key cannot call the GitHub API
    const key = addRepo(admin.user.id, { url: "git@github.com:acme/deploy-only.git", method: "ssh-deploy-key" });
    expect((await withProblem(key.id)).watcherProblem).toBe("this repository's sign-in cannot call the GitHub API; use a GitHub token, the GitHub App, or the server's own access");
    // not on GitHub
    const other = addRepo(admin.user.id, { url: "https://git.example.com/acme/app.git" });
    expect((await withProblem(other.id)).watcherProblem).toBe("a watcher needs a GitHub repository");
    // github: lower case "owner/name" for GitHub repositories, no key otherwise
    expect((await withProblem(key.id)).github).toBe("acme/deploy-only");
    expect("github" in (await withProblem(other.id))).toBe(false);
    const mixed = addRepo(admin.user.id, { url: "https://github.com/Acme/Mixed.git" });
    expect((await withProblem(mixed.id)).github).toBe("acme/mixed");
    // "none" of a user needs an owner who is an admin
    expect((await withProblem(bobRepo.id)).watcherProblem).toBe('a watcher on a repository with the server\'s own access ("none") needs an owner who is an admin');
    // "none" of an admin can
    const own = addRepo(admin.user.id, { url: "acme/own2" });
    expect((await withProblem(own.id)).watcherProblem).toBeUndefined();
  });

  describe("daily spending cap (#792)", () => {
    const BUDGET = (id: string) => `/api/admin/repos/${id}/budget`;
    const audited = () =>
      (existsSync(auditPath()) ? readFileSync(auditPath(), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, string>) : []).filter(
        (e) => e.action === "repo-change" && (e.detail ?? "").startsWith("daily budget"),
      );
    let repo: { id: string };

    it("is for an admin only: 403, 404 and 400", async () => {
      repo = await addFor(ann, "acme/budget");
      expect((await call(ann, "GET", BUDGET(repo.id))).status).toBe(403);
      expect((await call(ann, "PUT", BUDGET(repo.id), { dailyBudgetUsd: 5 })).status).toBe(403);
      expect((await call(admin, "GET", BUDGET(UNKNOWN))).status).toBe(404);
      expect((await call(admin, "PUT", BUDGET(UNKNOWN), { dailyBudgetUsd: 5 })).status).toBe(404);
      for (const body of [{ dailyBudgetUsd: 0 }, { dailyBudgetUsd: -2 }, { dailyBudgetUsd: "5" }, { other: 1 }]) {
        expect((await call(admin, "PUT", BUDGET(repo.id), body)).status).toBe(400);
      }
    });

    it("reads and sets the cap, audits a change once and a no-op not at all, and hides it from the owner", async () => {
      const before = audited().length;
      const first = await call(admin, "GET", BUDGET(repo.id));
      expect(first.status).toBe(200);
      expect(first.json()).toMatchObject({ id: repo.id, dailyBudgetUsd: null, spentTodayUsd: 0 });
      const set = await call(admin, "PUT", BUDGET(repo.id), { dailyBudgetUsd: 2.5 });
      expect(set.json()).toMatchObject({ dailyBudgetUsd: 2.5 });
      await call(admin, "PUT", BUDGET(repo.id), { dailyBudgetUsd: 2.5 });
      expect((await call(admin, "GET", BUDGET(repo.id))).json().dailyBudgetUsd).toBe(2.5);
      expect(audited().slice(before)).toHaveLength(1);
      expect(audited().at(-1)).toMatchObject({ target: repo.id, detail: "daily budget: $2.5" });
      expect((await call(ann, "GET", "/api/repos")).text).not.toContain("dailyBudgetUsd");
      expect((await call(admin, "PUT", BUDGET(repo.id), { dailyBudgetUsd: null })).json().dailyBudgetUsd).toBeNull();
      expect(audited().at(-1)).toMatchObject({ detail: "daily budget: cleared" });
    });
  });

  describe("review acceptance (#1737)", () => {
    const PATH = (id: string) => `/api/repos/${id}/review-acceptance`;
    const audited = () =>
      (existsSync(auditPath()) ? readFileSync(auditPath(), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, string>) : []).filter(
        (e) => e.action === "repo-change" && (e.detail ?? "").startsWith("review comment kinds"),
      );

    it("shows one row per kind to the owner and an admin, and 404 to anyone else", async () => {
      const repo = await addFor(ann, "acme/acceptance");
      const mine = await call(ann, "GET", PATH(repo.id));
      expect(mine.status).toBe(200);
      const view = mine.json() as { repository: string; settings: unknown; protectedKinds: string[]; kinds: { kind: string; posted: number; rate: number | null; dropped: boolean; protected: boolean }[] };
      expect(view.repository).toBe("acme/acceptance");
      expect(view.settings).toEqual({ drop: true, minRate: 20, minComments: 20 });
      expect(view.protectedKinds).toEqual(["security", "correctness", "error-handling", "data-loss"]);
      expect(view.kinds).toHaveLength(9);
      expect(view.kinds[0]).toMatchObject({ kind: "security", posted: 0, rate: null, dropped: false, protected: true });
      expect((await call(admin, "GET", PATH(repo.id))).json()).toEqual(view);
      const other = await call(bob, "GET", PATH(repo.id));
      expect([other.status, other.error()]).toEqual([404, "no such repository"]);
      expect((await call(bob, "PUT", PATH(repo.id), { drop: false })).status).toBe(404);
      expect((await call(ann, "GET", PATH(UNKNOWN))).status).toBe(404);
    });

    it("turns dropping off for the owner, writes an audit line, and refuses a bad body with 400", async () => {
      const repo = await addFor(ann, "acme/acceptance-put");
      const off = await call(ann, "PUT", PATH(repo.id), { drop: false });
      expect(off.status).toBe(200);
      expect(off.json().settings).toEqual({ drop: false, minRate: 20, minComments: 20 });
      expect(audited().at(-1)).toMatchObject({ target: repo.id, detail: "review comment kinds: dropping off" });
      expect((await call(ann, "GET", PATH(repo.id))).json().settings.drop).toBe(false);
      const on = await call(ann, "PUT", PATH(repo.id), { drop: true, minRate: 10, minComments: 50 });
      expect(on.json().settings).toEqual({ drop: true, minRate: 10, minComments: 50 });
      for (const bad of [{ drop: false, extra: 1 }, { drop: "no" }, { drop: true, minRate: 0 }, { drop: true, minComments: 4 }]) {
        expect((await call(ann, "PUT", PATH(repo.id), bad)).status, JSON.stringify(bad)).toBe(400);
      }
    });
  });

  describe("Definition of Ready", () => {
    const READY = (id: string) => `/api/admin/repos/${id}/ready`;
    const audited = () =>
      (existsSync(auditPath()) ? readFileSync(auditPath(), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, string>) : []).filter(
        (e) => e.action === "repo-change" && (e.detail ?? "").startsWith("definition of ready"),
      );
    const defaults = DEFAULT_READY.map((i) => ({ ...i }));
    let repo: { id: string };

    it("answers 403 to a user, 404 to an unknown repository and 400 with one sentence", async () => {
      repo = await addFor(ann, "acme/ready");
      const r = await call(ann, "PUT", READY(repo.id), { items: null });
      expect([r.status, r.error()]).toEqual([403, "not allowed for your role"]);
      expect((await call(admin, "PUT", READY(UNKNOWN), { items: null })).status).toBe(404);
      const none = await call(admin, "PUT", READY(repo.id), { items: [] });
      expect([none.status, none.error()]).toEqual([400, "the list needs at least 1 item"]);
      const dup = await call(admin, "PUT", READY(repo.id), { items: [{ text: "A" }, { text: "a" }] });
      expect([dup.status, dup.error()]).toEqual([400, "two items have the same text"]);
    });

    it("every admin row has the default list", async () => {
      const row = (await all()).find((r) => r.id === repo.id) as unknown as { ready: unknown };
      expect(row.ready).toEqual({ items: defaults, isDefault: true });
      expect(row).not.toHaveProperty("definitionOfReady");
    });

    it("sets a changed list; the owner and an admin read it, others get 404", async () => {
      const items = [{ id: "no-plan", text: "no plan here" }, { text: "my own item" }, ...defaults.filter((i) => i.id !== "no-plan").map(({ id, text }) => ({ id, text }))];
      const r = await call(admin, "PUT", READY(repo.id), { items });
      expect(r.status).toBe(200);
      expect(r.json().ready.isDefault).toBe(false);
      expect(r.json()).not.toHaveProperty("definitionOfReady");
      const mineRead = await call(ann, "GET", `/api/repos/${repo.id}/ready`);
      expect(mineRead.status).toBe(200);
      const view = mineRead.json() as { items: { id: string; text: string; rule?: string }[]; isDefault: boolean };
      expect(view.isDefault).toBe(false);
      expect(view.items.map((i) => i.text).slice(0, 2)).toEqual(["no plan here", "my own item"]);
      expect(view.items[0]).toEqual({ id: "no-plan", text: "no plan here", rule: "no-plan" });
      expect(view.items[1]).not.toHaveProperty("rule");
      expect((await call(admin, "GET", `/api/repos/${repo.id}/ready`)).json()).toEqual(view);
      const other = await call(bob, "GET", `/api/repos/${repo.id}/ready`);
      expect([other.status, other.error()]).toEqual([404, "no such repository"]);
      expect((await call(ann, "GET", `/api/repos/${UNKNOWN}/ready`)).status).toBe(404);
      expect((await call(ann, "GET", "/api/repos")).text).not.toContain("my own item");
    });

    it("puts a removed default item back by its id", async () => {
      const without = (await call(ann, "GET", `/api/repos/${repo.id}/ready`)).json().items.filter((i: { id: string }) => i.id !== "no-plan");
      await call(admin, "PUT", READY(repo.id), { items: without });
      const back = await call(admin, "PUT", READY(repo.id), { items: [...without, { id: "no-plan", text: "no plan again" }] });
      expect(back.json().ready.items.at(-1)).toEqual({ id: "no-plan", text: "no plan again", rule: "no-plan" });
    });

    it("goes back to the default with null or with the default list", async () => {
      expect((await call(admin, "PUT", READY(repo.id), { items: null })).json().ready).toEqual({ items: defaults, isDefault: true });
      await call(admin, "PUT", READY(repo.id), { items: [{ text: "x" }] });
      expect((await call(admin, "PUT", READY(repo.id), { items: defaults })).json().ready.isDefault).toBe(true);
      expect((await call(ann, "GET", `/api/repos/${repo.id}/ready`)).json()).toEqual({ items: defaults, isDefault: true });
    });

    it("audits a change without the texts, and a no-op writes nothing", async () => {
      const before = audited().length;
      const first = await call(admin, "PUT", READY(repo.id), { items: [{ text: "secret wording" }, { text: "two" }] });
      // the same list sent back with its ids changes nothing
      await call(admin, "PUT", READY(repo.id), { items: first.json().ready.items });
      const lines = audited().slice(before);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ target: repo.id, detail: "definition of ready: 2 items" });
      expect(readFileSync(auditPath(), "utf8")).not.toContain("secret wording");
      await call(admin, "PUT", READY(repo.id), { items: null });
      expect(audited().at(-1)).toMatchObject({ detail: "definition of ready: back to the default" });
      const n = audited().length;
      await call(admin, "PUT", READY(repo.id), { items: null });
      expect(audited()).toHaveLength(n);
    });

    it("stays after a transfer (the new owner reads it, the old one gets 404) and goes with the repository", async () => {
      await call(admin, "PUT", READY(repo.id), { items: [{ text: "kept" }] });
      const before = (await call(ann, "GET", `/api/repos/${repo.id}/ready`)).json();
      expect((await call(admin, "POST", `/api/admin/repos/${repo.id}/transfer`, { email: "bob@example.com" })).status).toBe(200);
      expect((await call(bob, "GET", `/api/repos/${repo.id}/ready`)).json()).toEqual(before);
      expect((await call(ann, "GET", `/api/repos/${repo.id}/ready`)).status).toBe(404);
      expect((await call(bob, "DELETE", `/api/repos/${repo.id}`)).status).toBe(200);
      expect((await all()).some((r) => r.id === repo.id)).toBe(false);
    });
  });

  it("gives a connected repository the guarded-write level, and connects nothing when autonomy.json is broken", async () => {
    const repo = await addFor(ann, "acme/autonomy");
    expect(readAutonomy().repos[repo.id]).toMatchObject({ level: "guarded-write", by: "system:connect" });
    writeFileSync(autonomyFile(), "{");
    try {
      const r = await call(ann, "POST", "/api/repos", { url: "acme/autonomy-two" });
      expect(r.status).toBe(500);
      expect((await all()).some((x) => x.url.endsWith("acme/autonomy-two"))).toBe(false);
      expect(logs).toContain("repos: autonomy.json not-json");
    } finally {
      rmSync(autonomyFile(), { force: true });
    }
  });

  describe("review rules (#1733)", () => {
    const RULES = (id: string) => `/api/admin/repos/${id}/review-rules`;
    const audited = () =>
      (existsSync(auditPath()) ? readFileSync(auditPath(), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, string>) : []).filter(
        (e) => e.action === "repo-change" && (e.detail ?? "").startsWith("review rules"),
      );
    const TEXT = "Every new endpoint checks the user's role";

    it("is for an admin only: 403 for a user, 404 for an unknown id, 400 for a text that is too long or a wrong body", async () => {
      const repo = await addFor(ann, "acme/rules");
      expect((await call(ann, "PUT", RULES(repo.id), { reviewRules: TEXT })).status).toBe(403);
      expect((await call(admin, "PUT", RULES(UNKNOWN), { reviewRules: TEXT })).status).toBe(404);
      expect((await call(admin, "PUT", RULES(repo.id), { reviewRules: "x".repeat(8001) })).status).toBe(400);
      expect((await call(admin, "PUT", RULES(repo.id), { reviewRules: 5 })).status).toBe(400);
      expect((await call(admin, "PUT", RULES(repo.id), { other: "x" })).status).toBe(400);
      expect(audited()).toEqual([]);
    });

    it("sets the text, shows it to an admin only, audits the change without the text, and writes nothing for the same text", async () => {
      const repo = await addFor(ann, "acme/rules-set");
      const r = await call(admin, "PUT", RULES(repo.id), { reviewRules: `${TEXT}\r\n` });
      expect([r.status, r.json()]).toEqual([200, { reviewRules: TEXT }]);
      expect((await all()).find((x) => x.id === repo.id)).toMatchObject({ reviewRules: TEXT });
      expect((await mine(ann)).find((x) => x.id === repo.id)).not.toHaveProperty("reviewRules");
      const lines = audited().filter((e) => e.target === repo.id || e.repo === repo.id || JSON.stringify(e).includes(repo.id));
      expect(lines.map((e) => e.detail)).toEqual([`review rules: set (${TEXT.length} characters)`]);
      expect(readFileSync(auditPath(), "utf8")).not.toContain(TEXT);
      await call(admin, "PUT", RULES(repo.id), { reviewRules: TEXT });
      expect(audited().filter((e) => JSON.stringify(e).includes(repo.id))).toHaveLength(1);
    });

    it("clears with null and says so in the audit line", async () => {
      const repo = await addFor(ann, "acme/rules-clear");
      await call(admin, "PUT", RULES(repo.id), { reviewRules: TEXT });
      const r = await call(admin, "PUT", RULES(repo.id), { reviewRules: null });
      expect([r.status, r.json()]).toEqual([200, { reviewRules: null }]);
      expect((await all()).find((x) => x.id === repo.id)).toMatchObject({ reviewRules: null });
      expect(audited().filter((e) => JSON.stringify(e).includes(repo.id)).map((e) => e.detail).at(-1)).toBe("review rules: cleared");
    });
  });

  it("never holds a token in an answer or in the log", () => {
    for (const t of [...seen, ...logs]) {
      expect(t).not.toContain(TOKEN);
      expect(t).not.toContain(TOKEN2);
    }
  });
});
