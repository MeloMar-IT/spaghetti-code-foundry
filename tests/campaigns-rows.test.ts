import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addRepo, removeRepo, setRepoWorkspace } from "../src/auth/repos.js";
import { campaignsDir, readCampaign } from "../src/campaigns/store.js";
import { approveFor, createFor, editFor, getFor, listFor, rowsFor, spendFor, startFor } from "../src/server/api-campaigns.js";
import { disposeWorkspaces, supplyWorkspaces } from "../src/workspaces/list.js";

// The rows of a campaign answer are filtered on the server (#1764): a user gets only repositories that are theirs and in their workspaces.

const ANN = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const ann = { id: ANN, role: "user" as const };
const admin = { id: "99999999-9999-4999-8999-999999999999", role: "admin" as const };
const OK = { ownerOk: () => true };
const known = () => true;

let home: string;
let saved: string | undefined;
let ids: Record<string, string>;
beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "campaigns-rows-"));
  process.env.FACTORY_HOME = home;
  supplyWorkspaces({
    owner: "test",
    plugin: "test",
    store: { list: () => [{ id: "team-a", name: "A", members: [ANN] }, { id: "team-b", name: "B", members: [BOB] }] },
    report: () => {},
  });
  ids = {};
  for (const name of ["acme/app", "acme/site"]) {
    ids[name] = addRepo(ANN, name, OK).id;
    setRepoWorkspace(ids[name]!, { workspace: "team-a" }, known);
  }
});
afterEach(() => {
  disposeWorkspaces("test");
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

const make = (repos = ["acme/app", "acme/site"]) => createFor(ann, { title: "Bump Node", text: "Use Node 22", repos }).id;
const move = (name: string) => setRepoWorkspace(ids[name]!, { workspace: "team-b" }, known);
const names = (c: { repos: { name: string }[] }) => c.repos.map((r) => r.name);

describe("rowsFor", () => {
  it("returns every row for no filter", () => {
    const repos = [{ repoId: "a" }, { repoId: "b" }];
    expect(rowsFor(undefined, repos)).toEqual({ rows: repos, hidden: 0 });
  });
  it("drops rows outside the set and counts them", () => {
    expect(rowsFor(new Set(["a"]), [{ repoId: "a" }, { repoId: "b" }, { repoId: "c" }])).toEqual({ rows: [{ repoId: "a" }], hidden: 2 });
  });
});

describe("the rows of the answers", () => {
  it("shows a user only the repositories in their workspaces, with a count of the others; an admin sees all", () => {
    const id = make();
    move("acme/site");
    const got = getFor(ann, id);
    expect(names(got)).toEqual(["acme/app"]);
    expect(got.hiddenRepos).toBe(1);
    const item = listFor(ann).campaigns[0]!;
    expect(item.repos.map((r) => r.name)).toEqual(["acme/app"]);
    expect(item.hiddenRepos).toBe(1);
    const all = getFor(admin, id);
    expect(names(all)).toEqual(["acme/app", "acme/site"]);
    expect("hiddenRepos" in all).toBe(false);
    expect(readCampaign(id)?.repos).toHaveLength(2);
  });
  it("adds no hiddenRepos when nothing is hidden", () => {
    const id = make();
    expect("hiddenRepos" in getFor(ann, id)).toBe(false);
    expect("hiddenRepos" in listFor(ann).campaigns[0]!).toBe(false);
  });
  it("hides a row whose repository record is gone", () => {
    const id = make();
    removeRepo(ANN, ids["acme/site"]!);
    const got = getFor(ann, id);
    expect(names(got)).toEqual(["acme/app"]);
    expect(got.hiddenRepos).toBe(1);
  });
  it("filters the answers of edit, start and approve too", async () => {
    const id = make();
    expect(editFor(ann, id, { title: "New" }).title).toBe("New");
    move("acme/site");
    expect(names(editFor(ann, id, { title: "Newer" }))).toEqual(["acme/app"]);
    const started = await startFor(ann, id, {}, { watchers: [], asOwner: (_o, _n, fn) => fn(), stillOwned: () => true, timeoutMs: 1000 });
    expect(names(started)).toEqual(["acme/app"]);
    expect(started.hiddenRepos).toBe(1);
    writeFileSync(join(campaignsDir(), `${id}.json`), JSON.stringify({ ...readCampaign(id)!, state: "awaiting_approval", stateSince: "2026-03-01T12:00:00.000Z" }));
    const approved = approveFor(ann, id, { capUsd: 5 });
    expect(names(approved)).toEqual(["acme/app"]);
    expect(approved.hiddenRepos).toBe(1);
  });
  it("shows the answer of a create", () => {
    const made = createFor(ann, { title: "T", text: "X", repos: ["acme/app"] });
    expect(names(made)).toEqual(["acme/app"]);
  });
});

describe("spentUsd", () => {
  it("is added from the injected spend, and left out when it is undefined", () => {
    const id = make();
    expect(getFor(ann, id, undefined, undefined, () => 12.5).spentUsd).toBe(12.5);
    expect("spentUsd" in getFor(ann, id, undefined, undefined, () => undefined)).toBe(false);
  });

  describe("spendFor", () => {
    let runs: string;
    beforeEach(() => {
      runs = mkdtempSync(join(tmpdir(), "campaigns-runs-"));
    });
    afterEach(() => rmSync(runs, { recursive: true, force: true }));
    const withCap = (id: string, repos: Record<string, unknown>[]) => {
      writeFileSync(join(campaignsDir(), `${id}.json`), JSON.stringify({ ...readCampaign(id)!, state: "running", capUsd: 50, repos }));
      return readCampaign(id)!;
    };
    const runOf = (runId: string, repo: string, issue: number, cost: number) => {
      mkdirSync(join(runs, runId), { recursive: true });
      writeFileSync(join(runs, runId, "run.json"), JSON.stringify({ runId, startedAt: "2026-03-01T08:00:00.000Z", status: "succeeded", totalCostUsd: cost, owner: ANN, vars: { github_repo: repo, issue: String(issue) } }));
    };

    it("is undefined without a cap", () => {
      const c = readCampaign(make())!;
      expect(spendFor(runs, c, 1000)).toBeUndefined();
    });
    it("is 0 for a cap and an empty runs folder", () => {
      const c = withCap(make(), []);
      expect(spendFor(runs, c, 1000)).toBe(0);
    });
    it("is undefined, and does not throw, when the runs folder cannot be read", () => {
      const file = join(runs, "a-file");
      writeFileSync(file, "x");
      const c = withCap(make(), []);
      expect(spendFor(file, c, 1000)).toBeUndefined();
    });
    it("sums the stories of the campaign, hidden repositories included, rounded to cents, and keeps the scan for a minute", () => {
      const id = make();
      move("acme/site");
      const c = withCap(id, [
        { name: "acme/app", repoId: ids["acme/app"], filing: "filed", issue: 1 },
        { name: "acme/site", repoId: ids["acme/site"], filing: "filed", issue: 2 },
      ]);
      runOf("20260301-080000-a", "acme/app", 1, 1.234);
      runOf("20260301-080001-b", "acme/site", 2, 2.001);
      runOf("20260301-080002-c", "acme/other", 3, 100); // another campaign's story
      expect(spendFor(runs, c, 1000)).toBe(3.24);
      expect(getFor(ann, id, undefined, undefined, (x) => spendFor(runs, x, 1000)).spentUsd).toBe(3.24);
      // a run written within the minute is not seen yet; a minute later it is
      runOf("20260301-080003-d", "acme/app", 1, 10);
      expect(spendFor(runs, c, 30_000)).toBe(3.24);
      expect(spendFor(runs, c, 61_000)).toBe(13.24);
    });
  });
});
