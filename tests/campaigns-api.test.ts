import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { ConfigSchema } from "../src/config.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decideCampaign } from "../src/campaigns/sweep.js";
import { addRepo, setRepoSettings, setRepoWorkspace } from "../src/auth/repos.js";
import { authLockHeld, StoreError } from "../src/auth/store.js";
import { CampaignInputError, selectByNames, type Campaign } from "../src/campaigns/model.js";
import { campaignsDir, createCampaign, readCampaign } from "../src/campaigns/store.js";
import { progressOf } from "../src/campaigns/progress.js";
import { approveFor, campaignStoryProgress, canSeeCampaign, createFor, DAMAGED_CAMPAIGN, deleteFor, editFor, getFor, guardedCampaigns, idempotencyKeyOf, listFor, NO_CAMPAIGN, startFor } from "../src/server/api-campaigns.js";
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

describe("the Idempotency-Key header and a damaged file (#1781)", () => {
  const KEY = "0123456789abcdef";
  const damage = (): string => {
    const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    writeFileSync(join(campaignsDir(), `${id}.json`), "{broken");
    return id;
  };
  it("idempotencyKeyOf takes a visible ASCII key of 8 to 200 characters, sent once", () => {
    expect(idempotencyKeyOf(undefined)).toBeUndefined();
    expect(idempotencyKeyOf(KEY)).toBe(KEY);
    for (const bad of [["a1b2c3d4e5", "a1b2c3d4e5"], "short", "x".repeat(201), "has space in it", "tab\tinside-key", "caf\u00e9-key-123"]) {
      expect(fails(() => idempotencyKeyOf(bad))).toMatchObject({ status: 400 });
    }
  });
  it("a repeat with the same key and body answers with the same campaign; another body answers 422", () => {
    const first = createFor(ann, body(), undefined, KEY);
    expect(createFor(ann, body(), undefined, KEY).id).toBe(first.id);
    expect(listFor(ann).campaigns).toHaveLength(1);
    expect(fails(() => createFor(ann, body({ title: "Other" }), undefined, KEY))).toMatchObject({ status: 422 });
    expect(createFor(ann, body(), undefined, "another-key-1").id).not.toBe(first.id);
  });
  it("an admin sees the number of damaged files and the log names each once; a user sees neither", () => {
    createFor(ann, body());
    const id = damage();
    const lines: string[] = [];
    const log = (m: string) => void lines.push(m);
    expect(listFor(admin, log).damaged).toBe(1);
    expect(listFor(admin, log).damaged).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(id);
    expect(lines[0]).not.toContain("/");
    expect(listFor(ann, log)).not.toHaveProperty("damaged");
    expect(listFor(ann).campaigns).toHaveLength(1);
  });
  it("a user's list logs a damaged file it cannot see by id only, and shows no count", () => {
    const other = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    mkdirSync(campaignsDir(), { recursive: true });
    writeFileSync(join(campaignsDir(), `${other}.json`), "{broken");
    const lines: string[] = [];
    expect(listFor(ann, (m) => void lines.push(m))).not.toHaveProperty("damaged");
    expect(lines.some((l) => l.includes(other))).toBe(true);
    expect(lines.join("\n")).not.toContain("/");
  });
  it("a damaged campaign answers an admin 500 without a path and a user 404", () => {
    createFor(ann, body());
    const id = damage();
    const e = fails(() => getFor(admin, id));
    expect(e).toMatchObject({ status: 500, message: DAMAGED_CAMPAIGN });
    expect(e.message).not.toContain("/");
    expect(fails(() => getFor(ann, id))).toMatchObject({ status: 404, message: NO_CAMPAIGN });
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

describe("approveFor (#1763)", () => {
  let id: string;
  const setState = (state: string, more: Record<string, unknown> = {}) => {
    writeFileSync(join(campaignsDir(), `${id}.json`), JSON.stringify({ ...readCampaign(id)!, state, ...more }));
  };
  const status = (fn: () => unknown): number => {
    try {
      guardedCampaigns(undefined, fn);
    } catch (e) {
      return (e as HttpError).status;
    }
    return 200;
  };
  beforeEach(() => {
    id = createFor(ann, body({ repos: ["acme/app", "acme/site"] })).id;
    setState("awaiting_approval", { stateSince: "2026-03-01T12:00:00.000Z" });
  });
  it("makes the campaign running with parallel 3 by default, who approved and when; the answer has no sweep", () => {
    const c = approveFor(ann, id, { capUsd: 5 });
    expect(c).toMatchObject({ state: "running", parallel: 3, capUsd: 5, approvedBy: ANN });
    expect(c.approvedAt).toMatch(/^\d{4}-/);
    expect(c.next).toBeUndefined();
    expect("sweep" in c).toBe(false);
    expect(readCampaign(id)).toMatchObject({ state: "running", parallel: 3, approvedBy: ANN });
  });
  it("keeps the saved parallel on a second approval, and raises the cap of a campaign that reached it", () => {
    approveFor(ann, id, { capUsd: 5, parallel: 6 });
    setState("cap_reached", { sweep: { by: "tok", until: "2099-01-01T00:00:00.000Z" } });
    const c = approveFor(ann, id, { capUsd: 50 });
    expect(c).toMatchObject({ state: "running", parallel: 6, capUsd: 50 });
    expect("sweep" in c).toBe(false);
  });
  it("answers 400 for a bad body and leaves the campaign waiting", () => {
    const bad: Record<string, unknown>[] = [
      {}, { capUsd: 0 }, { capUsd: -1 }, { capUsd: "5" }, { capUsd: Infinity }, { capUsd: Number.NaN }, { capUsd: 1_000_001 },
      { capUsd: 5, parallel: 0 }, { capUsd: 5, parallel: 21 }, { capUsd: 5, parallel: 1.5 }, { capUsd: 5, parallel: "3" }, { capUsd: 5, extra: 1 },
    ];
    for (const b of bad) expect(status(() => approveFor(ann, id, b)), JSON.stringify(b)).toBe(400);
    expect(approveFor(ann, id, { capUsd: 1_000_000, parallel: 20 })).toMatchObject({ parallel: 20 });
    expect(readCampaign(id)!.state).toBe("running");
  });
  it("answers 409 for a draft, a dry run and a finished campaign", () => {
    for (const state of ["draft", "dry_run", "finished"]) {
      setState(state);
      expect(status(() => approveFor(ann, id, { capUsd: 5 })), state).toBe(409);
      expect(readCampaign(id)!.state).toBe(state);
    }
  });
  it("answers 404 for another account and an unknown campaign, and lets an admin approve", () => {
    expect(status(() => approveFor(bob, id, { capUsd: 5 }))).toBe(404);
    expect(status(() => approveFor(ann, MISSING, { capUsd: 5 }))).toBe(404);
    expect(approveFor(admin, id, { capUsd: 5 })).toMatchObject({ state: "running", approvedBy: admin.id });
  });
  it("getFor carries the Your turn record only while the campaign waits, and viewWith shows a pending repository and a saved outcome", () => {
    expect(getFor(ann, id).next).toMatchObject({ kind: "campaign", who: "You" });
    setState("running", {
      sweep: { by: "tok", until: "2099-01-01T00:00:00.000Z" },
      repos: readCampaign(id)!.repos.map((r, i) => (i === 0 ? { ...r, filing: "filed", issue: 4, outcome: "done" } : { ...r, filing: "pending", tries: 1 })),
    });
    const v = getFor(ann, id);
    expect(v.next).toBeUndefined();
    expect("sweep" in v).toBe(false);
    expect(JSON.stringify(listFor(ann))).not.toContain("tok");
    expect(v.repos.map((r) => r.state)).toEqual(["done", "pending"]);
  });
  it("has a permission rule", () => {
    expect(findRule("POST", ["campaigns", id, "approve"])?.path).toBe("campaigns/:id/approve");
  });
  it("GET shows a saved end over the board's queued default, as the production progress provider does for a story it no longer shows", () => {
    setState("running", {
      repos: readCampaign(id)!.repos.map((r, i) => (i === 0 ? { ...r, filing: "filed", issue: 4, outcome: "failed" } : r)),
    });
    // progressFor answers progressOf(undefined) ("queued") for a filed story it finds no record of
    const boardDefault = (c: Campaign) => new Map(c.repos.filter((r) => r.filing === "filed").map((r) => [r.repoId, progressOf(undefined)] as const));
    const v = getFor(ann, id, boardDefault);
    expect(v.repos[0]).toMatchObject({ state: "failed" });
    expect(getFor(ann, id).repos[0]).toMatchObject({ state: "failed" });
  });
});

describe("campaignStoryProgress: a failed run the watcher restarts by itself is not over (#1763)", () => {
  const END = "2030-01-01T00:00:00.000Z";
  const endMs = Date.parse(END);
  const wd = (...over: Record<string, unknown>[]) => ConfigSchema.parse({ watchers: [{ id: "w", github_repo: "acme/app", every: "24h", ...Object.assign({}, ...over) }] }).watchers;
  let base: string;
  let runs: string;
  const put = (id: string, over: Record<string, unknown> = {}) => {
    mkdirSync(join(runs, id), { recursive: true });
    writeFileSync(join(runs, id, "run.json"), JSON.stringify({
      runId: id, startedAt: "2030-01-01T00:00:00.000Z", finishedAt: END, status: "failed", reason: 'step "work" failed: exit 1', totalCostUsd: 1, owner: ANN,
      history: [{ id: "work", type: "shell", visit: 1, ok: false, error: "exit 1", output: "", startedAt: END, durationMs: 1, costUsd: 0 }],
      failureNote: { kind: "environment", why: "the network was cut", by: "m" }, workdir: base, vars: { github_repo: "acme/app", issue: "7" }, ...over,
    }));
  };
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "campaigns-progress-"));
    runs = join(base, "runs");
    mkdirSync(runs);
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));
  const state = (watchers = wd(), now = endMs + 60_000) => campaignStoryProgress(runs, watchers, now).get("acme/app#7")?.state;

  it("keeps a network failure open while it waits for its restart and while the restart is due", () => {
    put("20300101-000000-0001");
    expect(state(wd(), endMs + 60_000)).toBe("open");
    expect(state(wd(), endMs + 60 * 60_000)).toBe("open");
  });
  it("keeps a failure before the work (setup) open even when its workspace is gone", () => {
    put("20300101-000000-0001", { failureNote: undefined, workspaceFailed: true, history: [], workdir: join(base, "gone") });
    expect(state()).toBe("open");
  });
  it("is failed once the restarts are used up, for a failure of the code, without a workspace, and without a restarting watcher", () => {
    put("20300101-000000-0001", { envRestarts: 3 });
    expect(state()).toBe("failed");
    put("20300101-000000-0001", { failureNote: undefined });
    expect(state()).toBe("failed");
    put("20300101-000000-0001", { workdir: join(base, "gone") });
    expect(state()).toBe("failed");
    put("20300101-000000-0001");
    expect(state(wd({ restart_on_environment_failure: false }))).toBe("failed");
    expect(state([])).toBe("failed");
  });
  it("is failed for an environment failure when the flow of the run is retired: the watcher refuses that restart (#1848)", () => {
    put("20300101-000000-0001", { flow: "retired-flow-1848", repo: base });
    expect(state()).toBe("failed");
    put("20300101-000000-0001", { flow: "issue-gitflow", repo: base });
    expect(state()).toBe("open");
    const down = { reason: 'step "work" failed: the run container service did not answer', failureNote: undefined, state: { next: "work" } };
    put("20300101-000000-0001", { ...down, flow: "retired-flow-1848", repo: base });
    expect(state()).toBe("open");
  });
  it("follows the run that restarted: a running or succeeded newer run replaces the failure", () => {
    put("20300101-000000-0001");
    put("20300101-010000-0002", { status: "running", startedAt: "2030-01-01T01:00:00.000Z", finishedAt: undefined, failureNote: undefined, reason: undefined });
    expect(state()).toBe("open");
    put("20300101-010000-0002", { status: "succeeded", startedAt: "2030-01-01T01:00:00.000Z", failureNote: undefined, reason: undefined });
    expect(state()).toBe("done");
  });

  describe("the container service did not answer (#1600): one retry by the watcher", () => {
    const down = { reason: 'step "work" failed: the run container service did not answer', failureNote: undefined, state: { next: "work" } };
    it("stays open while the retry is due, in any watcher flag, and is failed once the retry was made", () => {
      put("20300101-000000-0001", down);
      expect(state()).toBe("open");
      expect(state(wd({ restart_on_environment_failure: false }))).toBe("open");
      put("20300101-000000-0001", { ...down, dependencyRetriedAt: END });
      expect(state()).toBe("failed");
    });
    it("is failed without a watcher on issues, when parked or archived, or with no step to resume at", () => {
      put("20300101-000000-0001", down);
      expect(state([])).toBe("failed");
      expect(state(wd({ enabled: false }))).toBe("failed");
      put("20300101-000000-0001", { ...down, parkedAt: END });
      expect(state()).toBe("failed");
      put("20300101-000000-0001", { ...down, archivedAt: END });
      expect(state()).toBe("failed");
      put("20300101-000000-0001", { ...down, state: undefined });
      expect(state()).toBe("failed");
    });
    it("follows the resumed run after the outage: running is open, succeeded is done", () => {
      put("20300101-000000-0001", { ...down, dependencyRetriedAt: END });
      put("20300101-010000-0002", { status: "running", startedAt: "2030-01-01T01:00:00.000Z", finishedAt: undefined, failureNote: undefined, reason: undefined });
      expect(state()).toBe("open");
      put("20300101-010000-0002", { status: "succeeded", startedAt: "2030-01-01T01:00:00.000Z", failureNote: undefined, reason: undefined });
      expect(state()).toBe("done");
    });
    it("holds the parallel limit: the story counts as open for the campaign decision", () => {
      put("20300101-000000-0001", down);
      const progress = new Map([["r1", campaignStoryProgress(runs, wd(), endMs + 60_000).get("acme/app#7")!]]);
      const c = { state: "running", parallel: 1, capUsd: 100, repos: [
        { repoId: "r1", name: "acme/app", filing: "filed", issue: 7 },
        { repoId: "r2", name: "acme/b" },
      ] } as never;
      expect(decideCampaign(c, progress, 1)).toMatchObject({ open: 1, file: [] });
      expect(decideCampaign(c, new Map([["r1", { state: "failed" as const }]]), 1).file).toHaveLength(1);
    });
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
