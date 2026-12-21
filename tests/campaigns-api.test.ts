import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addRepo, setRepoSettings, setRepoWorkspace } from "../src/auth/repos.js";
import { authLockHeld, StoreError } from "../src/auth/store.js";
import { CampaignInputError, selectByNames, type Campaign } from "../src/campaigns/model.js";
import { campaignsDir, createCampaign, readCampaign } from "../src/campaigns/store.js";
import { canSeeCampaign, createFor, deleteFor, editFor, getFor, guardedCampaigns, listFor, NO_CAMPAIGN, startFor } from "../src/server/api-campaigns.js";
import { HttpError } from "../src/server/http.js";
import { findRule } from "../src/server/permissions.js";
import { checkServiceRepos, ownedRepoNames } from "../src/server/service-requests.js";
import { findScopedProject } from "../src/server/workspace-scope.js";
import { disposeWorkspaces, supplyWorkspaces } from "../src/workspaces/list.js";

// Campaigns (#1761) as units: the real repos.json, workspaces and campaign files in a temporary data folder.

const ANN = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const SVC = "00000000-0000-4000-8000-0000000000a1";
const ann = { id: ANN, role: "user" as const };
const bob = { id: BOB, role: "user" as const };
const admin = { id: "99999999-9999-4999-8999-999999999999", role: "admin" as const };
const OK = { ownerOk: () => true };
const known = () => true;
const MISSING = "00000000-0000-4000-8000-000000000000";

let home: string;
let saved: string | undefined;
let ids: Record<string, string>;
beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "campaigns-api-"));
  process.env.FACTORY_HOME = home;
  supplyWorkspaces({
    owner: "test",
    plugin: "test",
    store: { list: () => [{ id: "team-a", name: "A", members: [ANN] }, { id: "team-b", name: "B", members: [BOB] }] },
    report: () => {},
  });
  ids = {};
  for (const [owner, name] of [[ANN, "acme/app"], [ANN, "acme/site"], [ANN, "acme/far"], [BOB, "bob/app"]] as const) ids[name] = addRepo(owner, name, OK).id;
  for (const n of ["acme/app", "acme/site"]) setRepoWorkspace(ids[n]!, { workspace: "team-a" }, known);
  setRepoWorkspace(ids["acme/far"]!, { workspace: "team-b" }, known);
  setRepoWorkspace(ids["bob/app"]!, { workspace: "team-b" }, known);
});
afterEach(() => {
  disposeWorkspaces("test");
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

const body = (more: Record<string, unknown> = {}) => ({ title: "Bump Node", text: "Use Node 22", repos: ["acme/app"], ...more });
const fails = (fn: () => unknown): HttpError | CampaignInputError => {
  try {
    fn();
  } catch (e) {
    if (e instanceof HttpError || e instanceof CampaignInputError) return e;
    throw e;
  }
  throw new Error("did not fail");
};

describe("createFor", () => {
  it("stores the canonical name, the id and the workspace of the caller", () => {
    const c = createFor(ann, body({ repos: ["ACME/App"] }));
    expect(c).toMatchObject({ state: "draft", owner: ANN, workspace: "team-a", repos: [{ name: "acme/app", repoId: ids["acme/app"] }] });
    expect(readCampaign(c.id)?.title).toBe("Bump Node");
  });
  it("takes a search over the caller's repositories in their workspaces only", () => {
    const c = createFor(ann, { title: "T", text: "X", search: "APP" });
    expect(c.repos.map((r) => r.name)).toEqual(["acme/app"]);
    expect(fails(() => createFor(ann, { title: "T", text: "X", search: "far" })).message).toMatch(/no repository of yours matches/);
  });
  it("answers another account's, another workspace's and an unknown repository alike", () => {
    for (const name of ["bob/app", "acme/far", "nobody/none"]) {
      expect(fails(() => createFor(ann, body({ repos: [name] }))).message).toBe(`no such repository: ${name}`);
    }
  });
  it("looks the repositories up while the account lock is held, so a transfer or workspace change waits", () => {
    let held = false;
    let moved: unknown;
    createCampaign({ title: "T", text: "X", owner: ANN, workspace: "team-a" }, () => {
      held = authLockHeld();
      try {
        setRepoWorkspace(ids["acme/app"]!, { workspace: "team-b" }, known); // the same lock: it cannot run now
      } catch (e) {
        moved = e;
      }
      return selectByNames(["acme/app"], (n) => findScopedProject(ann, n));
    });
    expect(held).toBe(true);
    expect(moved).toBeInstanceOf(Error);
    expect(findScopedProject(ann, "acme/app")?.workspace).toBe("team-a");
  });
  it("refuses a repository that moved out of the caller's workspaces, and writes nothing", () => {
    setRepoWorkspace(ids["acme/app"]!, { workspace: "team-b" }, known);
    expect(fails(() => createFor(ann, body())).message).toBe("no such repository: acme/app");
    expect(listFor(admin).campaigns).toEqual([]);
  });
  it("only takes a workspace of the caller", () => {
    expect(fails(() => createFor(ann, body({ workspace: "team-b" }))).message).toMatch(/not one of your workspaces/);
    expect(createFor(ann, body({ workspace: "team-a" })).workspace).toBe("team-a");
  });
  it("refuses bad input with a 400-class error", () => {
    expect(fails(() => createFor(ann, {}))).toBeInstanceOf(CampaignInputError);
    expect(fails(() => createFor(ann, body({ text: "a\nb" })))).toBeInstanceOf(CampaignInputError);
  });
});

describe("reading", () => {
  let c: Campaign;
  beforeEach(() => {
    c = { ...createFor(ann, body()), version: 1 };
  });
  it("answers 404 with one text for someone else's, unknown and malformed ids", () => {
    for (const id of [c.id, MISSING, "not-an-id"]) {
      const e = fails(() => getFor(bob, id)) as HttpError;
      expect([e.status, e.message]).toEqual([404, NO_CAMPAIGN]);
    }
    expect((fails(() => getFor(ann, MISSING)) as HttpError).message).toBe(NO_CAMPAIGN);
  });
  it("lets the owner and an admin read it", () => {
    expect(getFor(ann, c.id).text).toBe("Use Node 22");
    expect(getFor(admin, c.id).id).toBe(c.id);
  });
  it("hides it when the owner leaves the workspace", () => {
    disposeWorkspaces("test");
    supplyWorkspaces({ owner: "test", plugin: "test", store: { list: () => [{ id: "team-a", name: "A", members: [] }] }, report: () => {} });
    expect((fails(() => getFor(ann, c.id)) as HttpError).status).toBe(404);
    expect(canSeeCampaign(admin, c)).toBe(true);
  });
  it("lists a user's own campaigns without text, and an admin all", () => {
    createCampaign({ title: "B", text: "X", owner: BOB, workspace: "team-b" }, () => []);
    const mine = listFor(ann).campaigns;
    expect(mine.map((x) => x.id)).toEqual([c.id]);
    expect("text" in mine[0]!).toBe(false);
    expect(listFor(admin).campaigns).toHaveLength(2);
  });
});

describe("editFor and deleteFor", () => {
  let id: string;
  beforeEach(() => {
    id = createFor(ann, body()).id;
  });
  it("changes the title and the repositories", () => {
    const c = editFor(ann, id, { title: "New", repos: ["acme/site"] });
    expect(c).toMatchObject({ title: "New", repos: [{ name: "acme/site", repoId: ids["acme/site"] }] });
  });
  it("answers 404 for someone else's campaign", () => {
    expect((fails(() => editFor(bob, id, { title: "x" })) as HttpError).status).toBe(404);
    expect((fails(() => deleteFor(bob, id)) as HttpError).status).toBe(404);
  });
  it("checks an admin's repositories against the owner", () => {
    expect(fails(() => editFor(admin, id, { repos: ["bob/app"] })).message).toBe("no such repository: bob/app");
    expect(editFor(admin, id, { title: "By admin" }).title).toBe("By admin");
  });
  it("answers 409 when it is not a draft", () => {
    const c = readCampaign(id)!;
    writeFileSync(join(campaignsDir(), `${id}.json`), JSON.stringify({ ...c, state: "started" }));
    expect((fails(() => editFor(ann, id, { title: "x" })) as HttpError).status).toBe(409);
    expect((fails(() => deleteFor(ann, id)) as HttpError).status).toBe(409);
  });
  it("deletes a draft once", () => {
    expect(deleteFor(ann, id)).toEqual({ deleted: id });
    expect((fails(() => deleteFor(ann, id)) as HttpError).status).toBe(404);
    expect(listFor(ann).campaigns).toEqual([]);
  });
});

describe("startFor", () => {
  // No watcher: every repository is not_watched, so no call to GitHub is made.
  const deps = { watchers: [], asOwner: <T>(_o: string, _n: string, fn: () => Promise<T>) => fn(), stillOwned: () => true, timeoutMs: 1000 };
  const failsAsync = async (p: Promise<unknown>): Promise<HttpError> => {
    try {
      await p;
    } catch (e) {
      if (e instanceof HttpError || e instanceof CampaignInputError) return e as HttpError;
      throw e;
    }
    throw new Error("did not fail");
  };
  let id: string;
  beforeEach(() => {
    id = createFor(ann, body({ repos: ["acme/app", "acme/site"] })).id;
  });
  it("starts a draft as the owner: dry_run, dryRun 2 by default, every repository saved with its filing", async () => {
    const c = await startFor(ann, id, {}, deps);
    expect(c).toMatchObject({ state: "dry_run", dryRun: 2 });
    expect(c.repos.map((r) => [r.filing, r.state])).toEqual([["not_watched", "not_watched"], ["not_watched", "not_watched"]]);
    expect(c.repos[0]?.reason).toMatch(/no enabled issues watcher/);
    expect(readCampaign(id)?.started).toMatch(/^\d{4}-/);
  });
  it("files only the first dryRun repositories", async () => {
    const c = await startFor(ann, id, { dryRun: 1 }, deps);
    expect(c.repos[0]?.filing).toBe("not_watched");
    expect(c.repos[1]?.filing).toBeUndefined();
  });
  it("answers 404 for another account, and lets an admin start any campaign", async () => {
    expect((await failsAsync(startFor(bob, id, {}, deps))).status).toBe(404);
    expect((await startFor(admin, id, {}, deps)).state).toBe("dry_run");
  });
  it("answers 409 on a second start, and for edit and delete after it", async () => {
    await startFor(ann, id, {}, deps);
    const again = await failsAsync(startFor(ann, id, {}, deps));
    expect([again.status, again.message]).toEqual([409, "this campaign was started already"]);
    expect((fails(() => editFor(ann, id, { title: "x" })) as HttpError).status).toBe(409);
    expect((fails(() => deleteFor(ann, id)) as HttpError).status).toBe(409);
  });
  it("answers 400 for a bad body, and leaves the draft alone", async () => {
    for (const b of [{ dryRun: 0 }, { dryRun: 6 }, { dryRun: 1.5 }, { dryRun: "2" }, { other: 1 }]) {
      await expect(startFor(ann, id, b, deps)).rejects.toBeInstanceOf(CampaignInputError);
    }
    expect(readCampaign(id)?.state).toBe("draft");
  });
  it("answers 400 when the text holds a Foundry marker", async () => {
    const marked = createFor(ann, body({ text: "x <!-- claude-factory run=1 -->" })).id;
    expect((await failsAsync(startFor(ann, marked, {}, deps))).status).toBe(400);
    expect(readCampaign(marked)?.state).toBe("draft");
  });
  it("answers 404 for an unknown campaign", async () => {
    expect((await failsAsync(startFor(ann, MISSING, {}, deps))).status).toBe(404);
  });
});

describe("service accounts", () => {
  it("count the repositories of their campaigns for the closed-repository check", () => {
    const rec = addRepo(BOB, "acme/shared", OK);
    createCampaign({ title: "T", text: "X", owner: SVC, workspace: "default" }, () => [{ name: "acme/shared", repoId: rec.id }]);
    const ctx = { diagLog: () => {}, scheduler: { briefs: () => [], queuedRepos: () => [] } } as never;
    const svc = { id: SVC, role: "user", kind: "service", scope: [] } as never;
    const rule = findRule("GET", ["campaigns"])!;
    expect(ownedRepoNames(ctx, svc)).toEqual(["acme/shared"]);
    expect(() => checkServiceRepos(ctx, svc, rule, ["campaigns"], new URLSearchParams())).not.toThrow();
    setRepoSettings(rec.id, { services: "none" });
    expect(() => checkServiceRepos(ctx, svc, rule, ["campaigns"], new URLSearchParams())).toThrow(/closed to service accounts/);
  });
});

describe("guardedCampaigns", () => {
  const run = (e: unknown, log: string[] = []): HttpError => {
    try {
      guardedCampaigns((m) => log.push(m), () => {
        throw e;
      });
    } catch (x) {
      return x as HttpError;
    }
    throw new Error("did not throw");
  };
  it("maps the errors to answers", () => {
    expect(run(new StoreError("locked", "/secret/path", "busy")).status).toBe(503);
    expect(run(new CampaignInputError("bad")).status).toBe(400);
    const log: string[] = [];
    const e = run(new StoreError("unreadable", "/secret/path", "x"), log);
    expect([e.status, e.message.includes("/"), log]).toEqual([500, false, ["campaigns: unreadable"]]);
  });
  it("answers a real store failure with 500 and no path", () => {
    rmSync(campaignsDir(), { recursive: true, force: true });
    writeFileSync(campaignsDir(), "x");
    const log: string[] = [];
    let e: unknown;
    try {
      guardedCampaigns((m) => log.push(m), () => createFor(ann, body()));
    } catch (x) {
      e = x;
    }
    expect((e as HttpError).status).toBe(500);
    expect((e as HttpError).message.includes("/")).toBe(false);
    expect(log.join("").includes("/")).toBe(false);
  });
});
