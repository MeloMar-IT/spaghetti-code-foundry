// test-budget: 46 s alone under a load average of 43; the file starts one real test server (the API is the thing under test) and most of the time is module transform. Not split: the server is shared by all its cases.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";import { randomUUID } from "node:crypto";
import { addRepo, removeRepo, reposPath } from "../src/auth/repos.js";
import { saveConfig } from "../src/config.js";
import { parseFlow } from "../src/flow/load.js";
import { OWNER_BLOCKED, STALE_WATCHER, addRepoWatcher,listRepoWatchers, repoWatchersPath } from "../src/repos/watchers.js";
import { fakeGithub } from "./helpers/fake-github.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs, type TestSession } from "./helpers/session.js";
import { fakeKeygen, type FakeKeygen } from "./helpers/ssh-keygen.js";

let base: string;
// a clearly fake stored credential (the prefix only is the real one the store checks): the redactor must still hide it
const TOKEN = "github_pat_FAKE_CREDENTIAL_FOR_TESTS_ONLY";
const UNKNOWN = "00000000-0000-4000-8000-000000000000";
const INTERNAL = "the repository list is not working; see the server log";
let tmp: string;
let close: () => void;
let ctx: Awaited<ReturnType<typeof startTestServer>>["ctx"];
let kc: FakeKeychain;
let kg: FakeKeygen;
let gh: ReturnType<typeof fakeGithub>;
let saved: string | undefined;
let admin: TestSession;
let ann: TestSession;
const logs: string[] = [];
const seen: string[] = [];

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  gh = fakeGithub();
  tmp = mkdtempSync(join(tmpdir(), "repo-watchers-api-"));
  process.env.FACTORY_HOME = join(tmp, "home");
  mkdirSync(process.env.FACTORY_HOME, { recursive: true });
  kc = fakeKeychain();
  kg = fakeKeygen();
  const started = await startTestServer({ repo: tmp, runsDir: join(tmp, "runs"), claudeBin: resolve("tests/fixtures/fake-claude.mjs"), watchers: false, log: (m) => void logs.push(m) });
  ({ close, ctx, base } = started);
  ctx.scheduler.drain(); // runs stay queued
  admin = await signInAs(base);
  ann = await signInAs(base, { name: "Ann", email: "ann@example.com", role: "user" });
});
afterAll(async () => {
  close();
  await new Promise((r) => setTimeout(r, 500)); // a fake gh call may still be writing
  kc.remove();
  kg.remove();
  gh.restore();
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
type Row = { id: string; repoId?: string; github_repo: string; owner?: string; enabled: boolean; problem?: string; state: { name: string }; status?: unknown };
const rows = async () => (await call(admin, "GET", "/api/watchers")).json() as Row[];
const add = async (who: TestSession, body: unknown) => (await call(who, "POST", "/api/repos", body)).json() as { id: string };
const audit = async () => JSON.stringify((await call(admin, "GET", "/api/audit")).json());
type AuditView = { actor: { type: string; id?: string }; action: string; target: { type: string; id?: string; text?: string } | null; detail?: string };
/** The audit lines about one repository or account, oldest first. */
const auditFor = async (id: string) =>
  ((await call(admin, "GET", "/api/audit")).json().entries as AuditView[]).reverse().filter((e) => e.target?.text === id || e.target?.id === id);
const stored = () => readFileSync(repoWatchersPath(), "utf8");
const path = (id: string, wid?: string) => `/api/admin/repos/${id}/watchers${wid ? `/${wid}` : ""}`;

let annRepo: string;
let adminRepo: string;

describe("watchers of a repository: the routes", () => {
  it("answers 403 to a user and 404 to an unknown repository or watcher", async () => {
    for (const [m, p, b] of [["GET", path(UNKNOWN)], ["POST", path(UNKNOWN), {}], ["PUT", path(UNKNOWN, "x"), {}], ["DELETE", path(UNKNOWN, "x")]] as const) {
      expect((await call(ann, m, p, b)).status).toBe(403);
      expect((await call(admin, m, p, b)).status).toBe(404);
    }
    annRepo = (await add(ann, { url: "acme/app", method: "github-token", token: TOKEN })).id;
    adminRepo = (await add(admin, { url: "acme/web" })).id;
    expect((await call(admin, "PUT", path(annRepo, "x"), {})).status).toBe(404);
    expect((await call(admin, "DELETE", path(annRepo, "x"))).status).toBe(404);
  });

  it("refuses a repository whose sign-in cannot call the GitHub API, with a sentence", async () => {
    const key = await add(ann, { url: "git@github.com:acme/key.git", method: "ssh-deploy-key" });
    const r = await call(admin, "POST", path(key.id), { id: "k" });
    expect([r.status, r.error()]).toEqual([400, expect.stringMatching(/cannot call the GitHub API/)]);
    const other = addRepo(ann.user.id, { url: "https://github.com/acme/https", method: "https-token", username: "ann", token: TOKEN });
    expect((await call(admin, "POST", path(other.id), { id: "h" })).status).toBe(400);
    const gitlab = addRepo(ann.user.id, { url: "https://gitlab.com/acme/lab", method: "https-token", username: "ann", token: TOKEN });
    expect((await call(admin, "POST", path(gitlab.id), { id: "g" })).error()).toMatch(/GitHub repository/);
    const none = addRepo(ann.user.id, { url: "acme/none" }, {});
    expect((await call(admin, "POST", path(none.id), { id: "n" })).error()).toMatch(/admin/);
  });

  it("adds, lists, changes and deletes watchers, and writes the audit log", async () => {
    const a = await call(admin, "POST", path(annRepo), { id: "ann-w", every: "5m" });
    expect(a.status).toBe(201);
    expect(a.json()).toMatchObject({ id: "ann-w", repoId: annRepo, github_repo: "acme/app", owner: "ann@example.com", enabled: true });
    expect((await call(admin, "POST", path(adminRepo), { id: "admin-w" })).status).toBe(201);
    expect(ctx.watchers.tracked().map((t) => t.watcher.id).sort()).toEqual(["admin-w", "ann-w"]);
    expect(ctx.watchers.tracked().find((t) => t.watcher.id === "ann-w")!.watcher.ownerId).toBe(ann.user.id);
    expect(((await call(admin, "GET", path(annRepo))).json() as Row[]).map((w) => w.id)).toEqual(["ann-w"]);
    const all = await rows();
    expect(all.find((w) => w.id === "ann-w")!.repoId).toBe(annRepo);
    expect(all.find((w) => w.id === "admin-w")!.repoId).toBe(adminRepo);

    const before = ctx.watchers.tracked().find((t) => t.watcher.id === "ann-w")!.status.startedAt;
    await new Promise((r) => setTimeout(r, 20));
    expect((await call(admin, "PUT", path(annRepo, "ann-w"), { every: "10m" })).json()).toMatchObject({ every: "10m" });
    expect(ctx.watchers.tracked().find((t) => t.watcher.id === "ann-w")!.status.startedAt).not.toBe(before);
    expect((await call(admin, "PUT", path(annRepo, "ann-w"), { enabled: false })).json()).toMatchObject({ enabled: false });
    expect(ctx.watchers.tracked().map((t) => t.watcher.id)).toEqual(["admin-w"]);
    expect((await call(admin, "PUT", path(annRepo, "ann-w"), { enabled: false })).status).toBe(200); // no change, no audit line
    await call(admin, "PUT", path(annRepo, "ann-w"), { enabled: true });
    expect(ctx.watchers.tracked()).toHaveLength(2);
    expect((await call(admin, "DELETE", path(annRepo, "ann-w"))).json()).toEqual({ ok: true });
    expect(ctx.watchers.tracked().map((t) => t.watcher.id)).toEqual(["admin-w"]);

    const log = await audit();
    for (const line of ["watcher ann-w: added", "watcher ann-w: enabled: true -> false", "watcher ann-w: enabled: false -> true", "watcher ann-w: removed"]) expect(log).toContain(line);
    expect(log.split("watcher ann-w: enabled: true -> false").length).toBe(2);
    expect(log).toContain(annRepo);
  });

  it("stores the options of the form, removes cleared ones, and names a refused one", async () => {
    const opts = {
      auto_defaults: true, precheck_flow: "epic-questions", priority_labels: ["urgent"], status_labels: { working: "W" }, wait_for_dependencies: false,
      dependency_done_labels: ["released"], remove_on_done: ["go"], comment_on_failure: false, status_comment: false, one_at_a_time: true, pause_while_pr_open: "factory/daily-",
    };
    expect((await call(admin, "POST", path(annRepo), { id: "opt-w", every: "5m", ...opts })).status).toBe(201);
    expect(((await rows()).find((w) => w.id === "opt-w")) as unknown).toMatchObject(opts);
    const cleared = await call(admin, "PUT", path(annRepo, "opt-w"), { pause_while_pr_open: null, precheck_flow: null, status_labels: {} });
    expect(cleared.status).toBe(200);
    const row = (await rows()).find((w) => w.id === "opt-w") as unknown as Record<string, unknown>;
    expect(row.pause_while_pr_open).toBeUndefined();
    expect(row.precheck_flow).toBeUndefined();
    const bad = await call(admin, "PUT", path(annRepo, "opt-w"), { pause_while_pr_open: 5 });
    expect(bad.status).toBe(400);
    expect(String((bad.json() as { error: string }).error)).toMatch(/^pause_while_pr_open:/);
    const bad2 = await call(admin, "PUT", path(annRepo, "opt-w"), { status_labels: { working: 5 } });
    expect(String((bad2.json() as { error: string }).error)).toMatch(/^status_labels\.working:/);
    await call(admin, "DELETE", path(annRepo, "opt-w"));
  });

  it("takes only repositories of the owner as reference repositories, never its own one (#878)", async () => {
    const lib = await add(ann, { url: "acme/lib", method: "github-token", token: TOKEN });
    const ok = await call(admin, "POST", path(annRepo), { id: "ref-w", source: "schedule", task: "tidy", reference_repos: ["Acme/Lib"], reference_private_ok: true });
    expect(ok.status).toBe(201);
    expect(ok.json()).toMatchObject({ reference_repos: ["Acme/Lib"], reference_private_ok: true });
    const notAdded = await call(admin, "POST", path(annRepo), { id: "ref-x", reference_repos: ["acme/web"] }); // the admin's, not Ann's
    expect([notAdded.status, notAdded.error()]).toEqual([400, expect.stringMatching(/^reference_repos: "acme\/web" is not one of the repositories/)]);
    const own = await call(admin, "PUT", path(annRepo, "ref-w"), { reference_repos: ["acme/app"] });
    expect([own.status, own.error()]).toEqual([400, expect.stringMatching(/^reference_repos: "acme\/app" is the watcher's own repository/)]);
    const many = await call(admin, "PUT", path(annRepo, "ref-w"), { reference_repos: Array.from({ length: 11 }, (_, i) => `acme/r${i}`) });
    expect([many.status, many.error()]).toEqual([400, expect.stringMatching(/^reference_repos/)]);
    expect(listRepoWatchers().find((w) => w.id === "ref-w")!.reference_repos).toEqual(["Acme/Lib"]);
    const cleared = await call(admin, "PUT", path(annRepo, "ref-w"), { reference_repos: null, reference_private_ok: null });
    expect(cleared.status).toBe(200);
    const w = listRepoWatchers().find((x) => x.id === "ref-w")!;
    expect("reference_repos" in w || "reference_private_ok" in w).toBe(false);
    await call(admin, "DELETE", path(annRepo, "ref-w"));
    removeRepo(ann.user.id, lib.id);
  });

  it("keeps ids unique on the install, in the store and in config.yaml", async () => {
    expect((await call(admin, "POST", path(adminRepo), { id: "admin-w" })).status).toBe(409);
    expect((await call(admin, "POST", path(annRepo), { id: "admin-w" })).error()).toMatch(/exists already/);
    const config = (await call(admin, "GET", "/api/config")).json();
    const { slack_webhook_set: _m, ...fileNotify } = config.notify;
    const put = (watchers: unknown[]) => call(admin, "PUT", "/api/config", { ...config, watchers });
    const w = { id: "file-w", github_repo: "acme/file", enabled: false };
    saveConfig({ ...config, notify: fileNotify, watchers: [w] }); // a file watcher: the API no longer saves a new one
    ctx.reloadConfig();
    ctx.watchers.sync();
    expect((await call(admin, "POST", path(annRepo), { id: "file-w" })).status).toBe(409);
    expect((await put([w, { ...w, id: "admin-w" }])).error()).toMatch(/invalid config: .*admin-w.*Watchers page/);
    expect((await put([w, { ...w, id: "new" }, { ...w, id: "new" }])).error()).toMatch(/Watchers page/);
  });

  it("keeps stored watchers out of GET and PUT /api/config", async () => {
    const config = (await call(admin, "GET", "/api/config")).json() as { watchers: { id: string }[] };
    expect(config.watchers.map((w) => w.id)).toEqual(["file-w"]);
    const before = stored();
    expect((await call(admin, "PUT", "/api/config", config)).status).toBe(200);
    expect(stored()).toBe(before);
    expect(readFileSync(join(process.env.FACTORY_HOME!, "config.yaml"), "utf8")).not.toContain("admin-w");
  });

  it("lists a watcher that cannot run with its problem, and runs it again when it can", async () => {
    await call(admin, "POST", path(annRepo), { id: "ann-w" });
    expect((await call(ann, "PUT", `/api/repos/${annRepo}/auth`, { method: "https-token", username: "ann", token: TOKEN })).status).toBe(200);
    const w = (await rows()).find((x) => x.id === "ann-w")!;
    expect(w).toMatchObject({ repoId: annRepo, state: { name: "error" } });
    expect(w.problem).toMatch(/cannot call the GitHub API/);
    expect(w).not.toHaveProperty("status");
    expect(ctx.watchers.tracked().map((t) => t.watcher.id)).not.toContain("ann-w");
    expect(((await call(admin, "GET", path(annRepo))).json() as Row[]).map((x) => x.id)).toEqual(["ann-w"]);
    expect((await call(admin, "PUT", path(annRepo, "ann-w"), { enabled: false })).status).toBe(200);
    expect((await rows()).find((x) => x.id === "ann-w")!.state.name).toBe("disabled");
    await call(admin, "PUT", path(annRepo, "ann-w"), { enabled: true });
    expect((await call(ann, "PUT", `/api/repos/${annRepo}/auth`, { method: "github-token", token: TOKEN })).status).toBe(200);
    expect(ctx.watchers.tracked().map((t) => t.watcher.id)).toContain("ann-w");
  });

  it("lists a watcher of a removed repository, and lets the admin delete it", async () => {
    const rec = addRepo(admin.user.id, { url: "acme/gone" });
    addRepoWatcher(randomUUID(), { id: "gone-w" }); // removing a repository removes its watchers, so make the leftover by hand
    ctx.watchers.sync();
    expect((await rows()).find((w) => w.id === "gone-w")!.problem).toMatch(/not connected any more/);
    removeRepo(admin.user.id, rec.id);
    expect((await call(admin, "DELETE", path(rec.id, "gone-w"))).status).toBe(404); // another repository's id
    const orphan = listRepoWatchers().find((w) => w.id === "gone-w")!;
    expect((await call(admin, "DELETE", path(orphan.repoId, "gone-w"))).status).toBe(200);
    expect((await call(admin, "POST", path(adminRepo), { id: "gone-w" })).status).toBe(201);
    await call(admin, "DELETE", path(adminRepo, "gone-w"));
  });

  it("removes the watchers with their repository", async () => {
    const rec = await add(ann, { url: "acme/cascade", method: "github-token", token: TOKEN });
    await call(admin, "POST", path(rec.id), { id: "cascade-w" });
    expect(ctx.watchers.tracked().map((t) => t.watcher.id)).toContain("cascade-w");
    expect((await call(ann, "DELETE", `/api/repos/${rec.id}`)).status).toBe(200);
    expect(ctx.watchers.tracked().map((t) => t.watcher.id)).not.toContain("cascade-w");
    expect(stored()).not.toContain("cascade-w");
    const log = await audit();
    expect(log).toContain("watchers removed: cascade-w");
    const lines = (await auditFor(rec.id)).filter((l) => l.action === "repo-remove" || l.detail?.startsWith("watchers removed"));
    expect(lines.map((l) => [l.action, l.detail ?? ""])).toEqual([["repo-remove", expect.any(String)], ["repo-change", "watchers removed: cascade-w"]]);
  });

  it("pauses the watchers of a blocked owner and starts them again on unblock", async () => {
    const cat = await signInAs(base, { name: "Cat", email: "cat@example.com", role: "user" });
    const rec = await add(cat, { url: "acme/cat", method: "github-token", token: TOKEN });
    await call(admin, "POST", path(rec.id), { id: "cat-w" });
    const tracked = (id: string) => ctx.watchers.tracked().find((t) => t.watcher.id === id);
    const before = tracked("admin-w")!.status;
    expect(tracked("cat-w")).toBeDefined();
    expect((await call(admin, "POST", `/api/users/${cat.user.id}/block`, {})).status).toBe(200);
    expect(tracked("cat-w")).toBeUndefined();
    const row = (await rows()).find((w) => w.id === "cat-w")!;
    expect(row.state).toMatchObject({ name: "paused", status: OWNER_BLOCKED });
    expect(row.problem).toBe(OWNER_BLOCKED);
    expect(row).not.toHaveProperty("status");
    expect(tracked("admin-w")!.status).toBe(before); // the others did not restart
    expect((await call(admin, "PUT", path(rec.id, "cat-w"), { enabled: false })).json()).toMatchObject({ state: { name: "disabled" } });
    await call(admin, "PUT", path(rec.id, "cat-w"), { enabled: true });
    expect((await call(admin, "POST", `/api/users/${cat.user.id}/unblock`, {})).status).toBe(200);
    expect(tracked("cat-w")).toBeDefined();
    expect(tracked("admin-w")!.status).toBe(before);
    await call(admin, "DELETE", path(rec.id, "cat-w"));
    await call(admin, "DELETE", `/api/users/${cat.user.id}`);
  });

  it("removes the watchers when the repository is deleted by name", async () => {
    const rec = await add(ann, { url: "acme/byname", method: "github-token", token: TOKEN });
    await call(admin, "POST", path(rec.id), { id: "name-w" });
    expect((await call(ann, "DELETE", "/api/repos/acme/byname")).status).toBe(200);
    expect(stored()).not.toContain("name-w");
    expect(ctx.watchers.tracked().map((t) => t.watcher.id)).not.toContain("name-w");
    const lines = (await auditFor(rec.id)).filter((l) => l.action === "repo-remove" || l.detail?.startsWith("watchers removed"));
    expect(lines.map((l) => [l.action, l.detail ?? ""])).toEqual([["repo-remove", expect.any(String)], ["repo-change", "watchers removed: name-w"]]);
  });

  it("keeps the watchers when the repository delete fails, and removes them on the retry", async () => {
    const rec = await add(ann, { url: "acme/fails", method: "github-token", token: TOKEN });
    await call(admin, "POST", path(rec.id), { id: "fail-w" });
    mkdirSync(reposPath() + ".tmp");
    expect((await call(ann, "DELETE", `/api/repos/${rec.id}`)).status).toBe(500);
    expect(stored()).toContain("fail-w");
    expect(ctx.watchers.tracked().map((t) => t.watcher.id)).toContain("fail-w");
    expect(await audit()).not.toContain("watchers removed: fail-w");
    rmSync(reposPath() + ".tmp", { recursive: true });
    expect((await call(ann, "DELETE", `/api/repos/${rec.id}`)).status).toBe(200);
    expect(stored()).not.toContain("fail-w");
    expect(await audit()).toContain("watchers removed: fail-w");
  });

  it("removes the watchers of a deleted account, with the audit lines in order", async () => {
    const dan = await signInAs(base, { name: "Dan", email: "dan@example.com", role: "user" });
    const rec = await add(dan, { url: "acme/dan", method: "github-token", token: TOKEN });
    await call(admin, "POST", path(rec.id), { id: "dan-w" });
    expect((await call(admin, "DELETE", `/api/users/${dan.user.id}`)).status).toBe(200);
    expect(stored()).not.toContain("dan-w");
    expect(ctx.watchers.tracked().map((t) => t.watcher.id)).not.toContain("dan-w");
    const change = (await auditFor(rec.id)).find((l) => l.detail === "watchers removed: dan-w");
    expect(change).toMatchObject({ action: "repo-change", actor: { id: admin.user.id } });
    const all = ((await call(admin, "GET", "/api/audit")).json().entries as AuditView[]).reverse();
    const del = all.findIndex((l) => l.action === "delete" && l.target?.id === dan.user.id);
    expect(del).toBeGreaterThan(all.indexOf(all.find((l) => l.detail === "watchers removed: dan-w")!));
  });

  it("stops the watchers of an account whose delete failed half way", async () => {
    const eve = await signInAs(base, { name: "Eve", email: "eve@example.com", role: "user" });
    const rec = await add(eve, { url: "acme/eve", method: "github-token", token: TOKEN });
    await call(admin, "POST", path(rec.id), { id: "eve-w" });
    expect(ctx.watchers.tracked().map((t) => t.watcher.id)).toContain("eve-w");
    kc.fail("find");
    expect((await call(admin, "DELETE", `/api/users/${eve.user.id}`)).status).toBe(500);
    kc.fail();
    expect(ctx.watchers.tracked().map((t) => t.watcher.id)).not.toContain("eve-w");
    expect((await call(admin, "DELETE", `/api/users/${eve.user.id}`)).status).toBe(200);
  });

  it("pauses and resumes a watcher through the API, leaving queued runs alone", async () => {
    const rec = await add(admin, { url: "acme/pause" });
    expect((await call(admin, "POST", path(rec.id), { id: "pause-w" })).status).toBe(201);
    const flow = parseFlow("name: plain\nworkspace: empty\nsteps:\n  - {id: a, type: shell, run: \"true\"}\n");
    const runId = ctx.scheduler.submit({ kind: "run", flow, task: "t", repo: tmp, vars: {} }, { source: "test" });
    expect(ctx.scheduler.isQueued(runId)).toBe(true);
    const ids = () => ctx.watchers.tracked().map((t) => t.watcher.id);
    const post = (who: TestSession, id: string, what: string) => call(who, "POST", `/api/watchers/${id}/${what}`, {});

    const p = await post(admin, "pause-w", "pause");
    expect(p.status).toBe(200);
    expect(p.json()).toMatchObject({ id: "pause-w", repoId: rec.id, enabled: false, state: { name: "disabled" } });
    expect(p.json()).not.toHaveProperty("vars");
    expect(p.json()).not.toHaveProperty("agent_env");
    expect(ids()).not.toContain("pause-w");
    expect(listRepoWatchers().find((w) => w.id === "pause-w")!.enabled).toBe(false);
    expect(ctx.scheduler.isQueued(runId)).toBe(true); // the pause leaves the run alone

    expect((await post(admin, "pause-w", "pause")).json()).toMatchObject({ enabled: false, state: { name: "disabled" } }); // no change, no audit line
    const r = await post(admin, "pause-w", "resume");
    expect(r.json()).toMatchObject({ enabled: true });
    expect(ids()).toContain("pause-w");
    expect((await auditFor(rec.id)).map((l) => l.detail).filter((d) => d?.startsWith("watcher pause-w"))).toEqual(["watcher pause-w: added", "watcher pause-w: paused", "watcher pause-w: resumed"]);

    for (const what of ["pause", "resume"]) {
      expect((await post(admin, "nope", what)).status).toBe(404);
      expect((await post(ann, "pause-w", what)).status).toBe(403);
    }
    expect(listRepoWatchers().find((w) => w.id === "pause-w")!.enabled).toBe(true);
    await call(admin, "DELETE", path(rec.id, "pause-w"));
  });

  it("answers 409 for a watcher of config.yaml and for one whose repository is gone", async () => {
    const before = readFileSync(join(process.env.FACTORY_HOME!, "config.yaml"), "utf8");
    const file = await call(admin, "POST", "/api/watchers/file-w/pause", {});
    expect([file.status, file.error()]).toEqual([409, expect.stringMatching(/config\.yaml/)]);
    expect(readFileSync(join(process.env.FACTORY_HOME!, "config.yaml"), "utf8")).toBe(before);
    addRepoWatcher(randomUUID(), { id: "orphan-pw" });
    const orphan = await call(admin, "POST", "/api/watchers/orphan-pw/pause", {});
    expect([orphan.status, orphan.error()]).toEqual([409, expect.stringMatching(/not connected any more/)]);
    const o = listRepoWatchers().find((w) => w.id === "orphan-pw")!;
    expect(o.enabled).toBe(true);
    await call(admin, "DELETE", path(o.repoId, "orphan-pw"));
  });

  describe("described variables", () => {
    const flowFile = (name: string) => join(tmp, ".claude-factory", "flows", `${name}.yaml`);
    const described = `name: described\nvars:\n  risk_threshold: "75"\n  note: x\n  run_id: ""\nvar_info:\n  risk_threshold: {kind: number, min: 0, max: 100}\n  note: {kind: text}\n  run_id: {set_by_run: true}\nsteps:\n  - {id: a, type: shell, run: echo}\n`;
    const post = (body: object) => call(admin, "POST", path(annRepo), body);
    beforeAll(() => {
      mkdirSync(join(tmp, ".claude-factory", "flows"), { recursive: true });
      for (const n of ["described", "issue-gitflow", "release-daily"]) writeFileSync(flowFile(n), described.replace("name: described", `name: ${n}`));
    });
    afterAll(() => {
      for (const n of ["described", "issue-gitflow", "release-daily"]) rmSync(flowFile(n), { force: true });
    });
    const clean = async (id: string) => void (await call(admin, "DELETE", path(annRepo, id)));

    it("refuses a value that does not fit, with the variable named; accepts the rest", async () => {
      const r = await post({ id: "dv1", flow: "described", vars: { risk_threshold: "150" } });
      expect([r.status, r.error()]).toEqual([400, "vars.risk_threshold: 150 is above max 100; use a number from 0 to 100"]);
      expect((await post({ id: "dv1", flow: "described", vars: { risk_threshold: "abc" } })).error()).toMatch(/^vars\.risk_threshold: "abc" is not a number; use a number/);
      expect((await post({ id: "dv1", flow: "described", vars: { other: "anything", run_id: "x", note: "" } })).status).toBe(201);
      expect((await post({ id: "dv2", flow: "nope", vars: { risk_threshold: "abc" } })).status).toBe(201);
      expect((await post({ id: "dv3", flow: "../x.yaml", vars: { risk_threshold: "abc" } })).status).toBe(201);
      for (const id of ["dv1", "dv2", "dv3"]) await clean(id);
    });

    it("checks a flow given as the path of an existing YAML file, as a run resolves it", async () => {
      const r = await post({ id: "dv6", flow: flowFile("described"), vars: { risk_threshold: "abc" } });
      expect(r.status).toBe(400);
      expect(r.error()).toMatch(/^vars\.risk_threshold: "abc" is not a number; use a number/);
      expect((await post({ id: "dv6", flow: flowFile("described"), vars: { risk_threshold: "9" } })).status).toBe(201);
      await clean("dv6");
    });

    it("resolves the flow `default` from the source", async () => {
      expect((await post({ id: "dv4", flow: "default", source: "issues", vars: { risk_threshold: "abc" } })).status).toBe(400);
      expect((await post({ id: "dv4", flow: "default", source: "schedule", task: "t", every: "1d", vars: { risk_threshold: "abc" } })).status).toBe(400);
      expect((await post({ id: "dv4", flow: "default", source: "issues", vars: { risk_threshold: "5" } })).status).toBe(201);
      await clean("dv4");
    });

    it("lets a stored bad value run and be enabled or disabled, and refuses it when saved again", async () => {
      const bad = { id: "dv5", flow: "described", vars: { risk_threshold: "500" } };
      addRepoWatcher(annRepo, bad); // stored without the check, as an old watcher is
      expect((await call(admin, "PUT", path(annRepo, "dv5"), { enabled: false })).status).toBe(200);
      expect((await call(admin, "PUT", path(annRepo, "dv5"), { enabled: true })).status).toBe(200);
      expect((await call(admin, "PUT", path(annRepo, "dv5"), { vars: { risk_threshold: "500" } })).error()).toMatch(/^vars\.risk_threshold: 500 is above max 100/);
      expect((await call(admin, "PUT", path(annRepo, "dv5"), { vars: { risk_threshold: "50" } })).status).toBe(200);
      await clean("dv5");
    });

    it("refuses a test command that cannot be read when a setting needs it, with the folder's own variables over the flow's", async () => {
      writeFileSync(flowFile("quick"), `name: quick\nvars:\n  test_cmd: auto\n  quick_test_cmd: auto\n  test_lanes: "no"\nsteps:\n  - {id: a, type: shell, run: echo}\n`);
      const repoConfig = join(tmp, ".claude-factory", "config.yaml");
      const unreadable = { test_cmd: "npx vitest --watch" };
      try {
        const r = await post({ id: "dv7", flow: "quick", vars: unreadable });
        expect([r.status, (r.json() as { issues: { path: string }[] }).issues[0]!.path]).toEqual([400, "vars.test_cmd"]);
        expect((await post({ id: "dv7", flow: "quick", vars: { ...unreadable, quick_test_cmd: "off" } })).status).toBe(201);
        expect((await call(admin, "PUT", path(annRepo, "dv7"), { vars: unreadable })).status).toBe(400);
        await clean("dv7");
        writeFileSync(repoConfig, "vars:\n  quick_test_cmd: off\n");
        expect((await post({ id: "dv7", flow: "quick", vars: unreadable })).status).toBe(201);
        await clean("dv7");
        // the flow "described" has no quick tests, and its lanes default to yes; the folder switches quick tests on
        writeFileSync(repoConfig, "vars:\n  quick_test_cmd: auto\n");
        expect((await post({ id: "dv7", flow: "described", vars: unreadable })).status).toBe(400);
      } finally {
        rmSync(repoConfig, { force: true });
        rmSync(flowFile("quick"), { force: true });
        await clean("dv7");
      }
    });

    it("answers GET /api/flows/<name> with the variables and their descriptions", async () => {
      const r = (await call(admin, "GET", "/api/flows/described")).json() as { vars: object; var_info: Record<string, unknown> };
      expect(r.vars).toEqual({ risk_threshold: "75", note: "x", run_id: "" });
      expect(Object.keys(r.var_info)).toEqual(["risk_threshold", "note", "run_id"]);
    });

    it("PUT /api/config saves an unchanged file watcher with an old value and refuses a changed one", async () => {
      const config = (await call(admin, "GET", "/api/config")).json();
      const w = { id: "file-w", github_repo: "acme/file", enabled: false, flow: "described", vars: { risk_threshold: "500" } };
      const { slack_webhook_set: _m, ...fileNotify } = config.notify; // the file format has no marker
      saveConfig({ ...config, notify: fileNotify, watchers: [w] });
      ctx.reloadConfig();
      expect((await call(admin, "PUT", "/api/config", { ...config, watchers: [w] })).status).toBe(200);
      const changed = await call(admin, "PUT", "/api/config", { ...config, watchers: [{ ...w, vars: { risk_threshold: "501" } }] });
      expect([changed.status, changed.error()]).toEqual([400, expect.stringMatching(/Watchers page/)]);
      saveConfig({ ...config, notify: fileNotify, watchers: [{ id: "file-w", github_repo: "acme/file", enabled: false }] });
      ctx.reloadConfig();
    });
  });

  it("answers a broken store with a fixed sentence and no path", async () => {
    const good = stored();
    writeFileSync(repoWatchersPath(), "not json");
    for (const [m, p, b] of [["GET", path(annRepo)], ["POST", path(annRepo), { id: "z" }], ["PUT", path(annRepo, "ann-w"), {}], ["DELETE", path(annRepo, "ann-w")]] as const) {
      const r = await call(admin, m, p, b);
      expect([r.status, r.error()]).toEqual([500, INTERNAL]);
    }
    expect(readFileSync(repoWatchersPath(), "utf8")).toBe("not json");
    expect(logs).toContain("repos: repo-watchers.json not-json");
    writeFileSync(repoWatchersPath(), good);
  });

  it("refuses the options that need GitHub on a local repository, with a sentence", async () => {
    const dir = join(tmp, "local-app");
    mkdirSync(dir, { recursive: true });
    for (const a of [["init", "-q", "-b", "main"], ["config", "user.email", "t@example.com"], ["config", "user.name", "T"], ["commit", "-q", "--allow-empty", "-m", "first"]]) execFileSync("git", a, { cwd: dir, stdio: "ignore" });
    const local = await add(admin, { url: dir, method: "local" });
    const bad: [Record<string, unknown>, RegExp][] = [
      [{ id: "l1", source: "pr-feedback" }, /^source: .*review comments/],
      [{ id: "l2", source: "ci-failures" }, /^source: .*no GitHub CI/],
      [{ id: "l3", source: "schedule", task: "t", release_build: true }, /^release_build: /],
      [{ id: "l4", pause_while_pr_open: "factory/" }, /^pause_while_pr_open: /],
    ];
    for (const [body, sentence] of bad) {
      const r = await call(admin, "POST", path(local.id), body);
      expect([r.status, r.error()]).toEqual([400, expect.stringMatching(sentence)]);
    }
    const ok = await call(admin, "POST", path(local.id), { id: "l-issues" });
    expect(ok.status).toBe(201);
    expect(ok.json()).toMatchObject({ github_repo: expect.stringMatching(/^local:/), label: "go" });
    const put = await call(admin, "PUT", path(local.id, "l-issues"), { source: "ci-failures" });
    expect([put.status, put.error()]).toEqual([400, expect.stringMatching(/^source: /)]);
    await call(admin, "DELETE", path(local.id, "l-issues"));
  });

  it("previews a change without saving it, and refuses a stale or bad preview value (#1309)", async () => {
    const send = async (method: string, url: string, body: unknown, shown?: string) => {
      const r = await fetch(base + url, { method, headers: { "content-type": "application/json", ...admin.headers(method), ...(shown ? { "x-watcher-preview": shown } : {}) }, body: JSON.stringify(body) });
      return { status: r.status, body: (await r.json()) as any };
    };
    const url = path(adminRepo);
    const adding = await send("POST", `${url}/preview`, { id: "pre-w" });
    expect([adding.status, adding.body.ok, adding.body.actor]).toEqual([200, true, "person"]);
    expect(listRepoWatchers().some((w) => w.id === "pre-w")).toBe(false);
    expect((await send("POST", url, { id: "pre-w" }, adding.body.shown)).status).toBe(201);

    const first = await send("POST", `${url}/pre-w/preview`, { every: "10m" });
    expect(first.body.diff).toEqual([{ path: "every", old: '"5m"', new: '"10m"' }]);
    expect((await send("PUT", `${url}/pre-w`, { every: "7m" })).status).toBe(200); // without the header, as before
    const stale = await send("PUT", `${url}/pre-w`, { every: "10m" }, first.body.shown);
    expect([stale.status, stale.body.error]).toEqual([409, STALE_WATCHER]);
    expect((await send("PUT", `${url}/pre-w`, { every: "10m" }, "abc")).status).toBe(400);
    const bad = await send("PUT", `${url}/pre-w`, { every: "5x" });
    expect([bad.status, bad.body.issues[0].path]).toEqual([400, "every"]);
    expect(listRepoWatchers().find((w) => w.id === "pre-w")!.every).toBe("7m");

    const problems = await send("POST", `${url}/pre-w/preview`, { every: "5x" });
    expect([problems.status, problems.body.ok]).toEqual([200, false]);
    expect((await send("POST", `${url}/nope/preview`, {})).status).toBe(404);
    expect((await call(ann, "POST", `${url}/pre-w/preview`, {})).status).toBe(403);
    await call(admin, "DELETE", `${url}/pre-w`);
  });

  it("a flow that cannot be loaded gives a preview with no shown value, and a broken watcher can still be disabled (#1309)", async () => {
    const url = path(adminRepo);
    const p = await call(admin, "POST", `${url}/preview`, { id: "noflow-w", flow: "no-such-flow-1309" });
    expect(p.status).toBe(200);
    expect(p.json().problems.map((x: { path: string }) => x.path)).toEqual(["flow"]);
    expect(p.json().shown).toBeUndefined();
    addRepoWatcher(adminRepo, { id: "broken-w", flow: "no-such-flow-1309" }); // stored before the check, as an older install has it
    expect((await call(admin, "PUT", `${url}/broken-w`, { enabled: false })).json()).toMatchObject({ enabled: false });
    const enabling = await call(admin, "POST", `${url}/broken-w/preview`, { enabled: true });
    expect(enabling.json()).toMatchObject({ ok: false, problems: [{ path: "flow" }] });
    expect(enabling.json().shown).toBeUndefined();
    expect((await call(admin, "POST", `${url}/broken-w/preview`, { flow: "issue-gitflow" })).json().ok).toBe(true);
    expect((await call(admin, "DELETE", `${url}/broken-w`)).status).toBe(200);
  });

  it("keeps a backup of a change with its reason, lists it without raw values, and undoes it once (#1310)", async () => {
    const url = path(adminRepo);
    const backups = "/api/admin/setting-backups";
    expect((await call(admin, "POST", url, { id: "bk-w", every: "5m", task: "private task text" })).status).toBe(201);
    expect((await call(admin, "PUT", `${url}/bk-w?reason=${encodeURIComponent("testing\u0007 it")}`, { every: "10m", task: "other private text" })).status).toBe(200);
    const list = await call(admin, "GET", `${backups}?repo=${adminRepo}&watcher=bk-w`);
    expect(list.status).toBe(200);
    const [change, added] = list.json() as { id: string; by: { name: string }; reason?: string; action: string; changes: { path: string; old?: string }[]; canUndo: boolean }[];
    expect(added).toMatchObject({ action: "add", canUndo: false });
    expect(change).toMatchObject({ action: "change", by: { name: expect.any(String) }, reason: "testing  it", canUndo: true });
    expect(change!.changes).toEqual(expect.arrayContaining([{ path: "every", old: '"5m"', new: '"10m"' }, { path: "task" }]));
    expect(list.text).not.toContain("private task text");
    expect(list.text).not.toContain("other private text");
    expect(list.text).not.toMatch(/"(before|after)"/);
    expect((await call(ann, "GET", backups)).status).toBe(403);
    expect((await call(ann, "POST", `${backups}/${change!.id}/undo`)).status).toBe(403);

    const undone = await call(admin, "POST", `${backups}/${change!.id}/undo?reason=back`);
    expect(undone.status).toBe(200);
    expect(undone.json().undo).toMatchObject({ action: "undo", reason: "back", undoOf: change!.id });
    expect(((await call(admin, "GET", url)).json() as Row[]).find((w) => w.id === "bk-w")).toMatchObject({ every: "5m", task: "private task text" });
    expect((await call(admin, "POST", `${backups}/${change!.id}/undo`)).status).toBe(409);
    expect((await call(admin, "POST", `${backups}/${UNKNOWN}/undo`)).status).toBe(404);
    expect(await audit()).toContain("watcher bk-w (undo): every: ");
    expect((await call(admin, "DELETE", `${url}/bk-w`)).status).toBe(200);
  });

  it("answers 400 for a reason over 200 characters and saves nothing (#1310)", async () => {
    const url = path(adminRepo);
    expect((await call(admin, "POST", url, { id: "bk-long" })).status).toBe(201);
    const text = stored();
    const r = await call(admin, "PUT", `${url}/bk-long?reason=${"x".repeat(201)}`, { every: "9m" });
    expect(r.status).toBe(400);
    expect(stored()).toBe(text);
    expect((await call(admin, "GET", "/api/admin/setting-backups?limit=0")).status).toBe(400);
    expect((await call(admin, "GET", "/api/admin/setting-backups?repo=nope")).status).toBe(400);
    expect((await call(admin, "DELETE", `${url}/bk-long`)).status).toBe(200);
  });

  it("Check my setup finds a test command the Foundry cannot read; its fix goes through the preview, the save and Undo (#1306)", async () => {
    const url = path(adminRepo);
    const review = `${url}/rv-w/review`;
    const vars = { test_cmd: "npx vitest --watch", quick_test_cmd: "auto", other: "keep" };
    addRepoWatcher(adminRepo, { id: "rv-w", vars });
    const before = stored();
    expect((await call(ann, "POST", review, {})).status).toBe(403);
    expect((await call(admin, "POST", `${url}/nope-rv/review`, {})).status).toBe(404);
    const r = await call(admin, "POST", review, {});
    expect(r.status).toBe(200);
    const finding = r.json().findings.find((f: { path: string }) => f.path === "vars.test_cmd");
    expect(finding).toMatchObject({ level: "wrong", by: "rules" });
    expect(finding.fix.patch).toEqual({ vars: { ...vars, quick_test_cmd: "off", test_lanes: "no" } });
    expect(stored()).toBe(before); // the review saves nothing

    const put = (shown: string, body: unknown) =>
      fetch(base + `${url}/rv-w?reason=${encodeURIComponent("Fix from Check my setup")}`, {
        method: "PUT",
        headers: { "content-type": "application/json", ...admin.headers("PUT"), "x-watcher-preview": shown },
        body: JSON.stringify(body),
      });
    const backups = async () => (await call(admin, "GET", `/api/admin/setting-backups?repo=${adminRepo}&watcher=rv-w`)).json() as { id: string; action: string }[];
    const shownOf = async (patch: unknown) => (await call(admin, "POST", `${url}/rv-w/preview`, patch)).json().shown as string;
    const shown = await shownOf(finding.fix.patch);
    expect(shown).toMatch(/^[0-9a-f]{64}$/);
    const saved = await put(shown, finding.fix.patch);
    expect(saved.status).toBe(200);
    expect(listRepoWatchers().find((w) => w.id === "rv-w")!.vars).toEqual({ ...vars, quick_test_cmd: "off", test_lanes: "no" });
    const kept = await backups();
    expect(kept.filter((b) => b.action === "change")).toHaveLength(1);
    const reviewed = await call(admin, "POST", review, {});
    expect(reviewed.json().findings.some((f: { path: string }) => f.path === "vars.test_cmd")).toBe(false);

    // a second save with the old preview is stale: nothing is written, no backup is made
    const after = stored();
    expect((await put(shown, finding.fix.patch)).status).toBe(409);
    expect(stored()).toBe(after);
    expect(await backups()).toHaveLength(kept.length);

    const change = kept.find((b) => b.action === "change")!;
    expect((await call(admin, "POST", `/api/admin/setting-backups/${change.id}/undo`)).status).toBe(200);
    expect(listRepoWatchers().find((w) => w.id === "rv-w")!.vars).toEqual(vars);
    expect((await call(admin, "DELETE", `${url}/rv-w`)).status).toBe(200);
  });

  it("Check my setup offers no fix for a watcher that holds a stored credential, and does not show it (#1306)", async () => {
    const url = path(adminRepo);
    addRepoWatcher(adminRepo, { id: "rv-c", vars: { test_cmd: "npx vitest --watch", quick_test_cmd: "auto", other: TOKEN } });
    const r = await call(admin, "POST", `${url}/rv-c/review`, {});
    expect(r.status).toBe(200);
    expect(r.text).not.toContain(TOKEN);
    const finding = r.json().findings.find((f: { path: string }) => f.path === "vars.test_cmd");
    expect(finding).toBeDefined();
    expect(finding.fix).toBeUndefined();
    expect(r.json().fallback).toBe("private-input");
    expect((await call(admin, "DELETE", `${url}/rv-c`)).status).toBe(200);
  });

  it("never shows the token", () => {
    expect(seen.join("\n")).not.toContain(TOKEN);
  });
});
