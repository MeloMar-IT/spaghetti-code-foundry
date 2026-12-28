import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeStore } from "./fixtures/fake-store.js";
import { describeStoreContract } from "./store-contract.js";

// The in-memory store is the reference adapter of the store contract; the cases below are what only it offers (its seeding calls
// and the platform reads), which the contract does not compare between stores.
describeStoreContract("FakeStore", () => {
  const s = new FakeStore();
  return { store: s, login: "fake-user", branches: s };
});

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const NOW = () => new Date("2026-01-01T00:00:00.000Z");
const fresh = () => new FakeStore("fake/repo", { now: NOW });
const run = async (): Promise<string> => { throw new Error("the runner must not be called"); };
const noGh = (): string => { throw new Error("gh must not be called"); };

describe("FakeStore listAll from a page", () => {
  it("reads the pages from fromPage on and says whether there is more", async () => {
    const s = fresh();
    for (let n = 1; n <= 250; n++) await s.create({ title: `Story ${n}`, body: "", labels: [] });
    const two = await s.listAll({ fromPage: 2, pages: 1 });
    expect(two.issues.map((i) => i.number)).toEqual(Array.from({ length: 100 }, (_, k) => 150 - k));
    expect(two.cut).toBe(true);
    const three = await s.listAll({ fromPage: 3, pages: 1 });
    expect(three.issues.map((i) => i.number)).toEqual(Array.from({ length: 50 }, (_, k) => 50 - k));
    expect(three.cut).toBe(false);
    await expect(s.listAll({ fromPage: 0, pages: 1 })).rejects.toThrow(/fromPage/);
  });
});

describe("FakeStore checks, commits and files", () => {
  it("gives the seeded checks and none for an unknown commit", async () => {
    const s = fresh();
    s.setChecks("abc1234", [{ name: "build", status: "completed", conclusion: "success" }]);
    expect(await s.checks("abc1234")).toEqual([{ name: "build", status: "completed", conclusion: "success" }]);
    expect(await s.checks("def5678")).toEqual([]);
  });

  it("follows branch and fastForward in branchHead and compareCommits, and rejects an unknown branch", async () => {
    const s = fresh();
    const main = s.branch("main");
    const feat = s.branch("feat", "main");
    expect(JSON.parse(await s.branchHead("feat")).object.sha).toBe(feat);
    expect(JSON.parse(await s.compareCommits("main", "feat"))).toMatchObject({ status: "ahead", total_commits: 1 });
    expect(JSON.parse(await s.compareCommits("feat", "main")).status).toBe("behind");
    s.fastForward("main", "feat");
    expect(JSON.parse(await s.branchHead("main")).object.sha).toBe(feat);
    expect(JSON.parse(await s.compareCommits(main, "feat")).status).toBe("ahead");
    await expect(s.branchHead("nope")).rejects.toMatchObject({ stderr: expect.stringContaining("HTTP 404") });
  });

  it("answers a file at a commit, and a missing file with a 404", async () => {
    const s = fresh();
    s.setFile("a.txt", "abc1234", "hello");
    const got = JSON.parse(await s.fileAt("a.txt", "abc1234"));
    expect(Buffer.from(got.content, "base64").toString()).toBe("hello");
    await expect(s.fileAt("b.txt", "abc1234")).rejects.toMatchObject({ stderr: expect.stringContaining("HTTP 404") });
  });
});

describe("FakeStore CI runs", () => {
  const seeded = (): FakeStore => {
    const s = fresh();
    s.addCiRun({ id: 1, branch: "dev", workflow: "ci.yml", status: "completed", conclusion: "success", jobs: [{ id: 11, name: "test", conclusion: "success", log: "ok" }] });
    s.addCiRun({ id: 2, branch: "dev", workflow: "ci.yml", status: "completed", conclusion: "failure", log: "run log" });
    s.addCiRun({ id: 3, branch: "dev", workflow: "ci.yml", status: "in_progress", conclusion: null });
    s.addCiRun({ id: 4, branch: "other", workflow: "ci.yml", status: "completed", conclusion: "success" });
    return s;
  };

  it("lists the completed runs of a branch, newest first", async () => {
    expect(JSON.parse(await seeded().ciRuns("dev")).workflow_runs.map((r: { id: number }) => r.id)).toEqual([2, 1]);
  });

  it("gives the jobs, a job log, a run and its log", async () => {
    const s = seeded();
    expect(JSON.parse(await s.ciJobs(1)).jobs).toEqual([{ id: 11, name: "test", status: "completed", conclusion: "success" }]);
    expect(await s.ciJobLog(11)).toBe("ok");
    expect(JSON.parse(await s.ciRun(2)).conclusion).toBe("failure");
    expect(await s.ciRunLog(2)).toBe("run log");
  });

  it("rejects a missing run, job or log with a 404", async () => {
    const s = seeded();
    for (const call of [() => s.ciJobs(99), () => s.ciJobLog(99), () => s.ciRun(99), () => s.ciRunLog(1)]) {
      await expect(call()).rejects.toMatchObject({ stderr: expect.stringContaining("HTTP 404") });
    }
  });

  it("gives the newest failure and the requested page of a workflow", async () => {
    const s = seeded();
    expect(JSON.parse(await s.ciLatestFailed("dev")).workflow_runs.map((r: { id: number }) => r.id)).toEqual([2]);
    const page = JSON.parse(await s.ciWorkflowRuns("ci.yml", { page: 2, perPage: 2 }));
    expect([page.total_count, page.workflow_runs.map((r: { id: number }) => r.id)]).toEqual([3, [1]]);
  });
});

describe("FakeStore releases and tags", () => {
  it("makes a draft, lists one JSON line each, and picks the latest published release", async () => {
    const s = fresh();
    const rel = s.releases(run);
    const draft = JSON.parse(await rel.create({ tag: "v1", body: "one", prerelease: false }));
    expect(draft.draft).toBe(true);
    await rel.create({ tag: "v2", body: "two", prerelease: true });
    const lines = (await rel.list()).trimEnd().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((l) => l.tag_name)).toEqual(["v2", "v1"]);
    await expect(rel.latest()).rejects.toMatchObject({ stderr: expect.stringContaining("HTTP 404") });
    s.releaseList[0]!.draft = false;
    s.releaseList[0]!.prerelease = false;
    expect(JSON.parse(await rel.latest()).tag_name).toBe("v1");
  });

  it("adds an asset of the size of the file, and removes it", async () => {
    const d = mkdtempSync(join(tmpdir(), "scf-fake-store-"));
    dirs.push(d);
    const file = join(d, "a.bin");
    writeFileSync(file, "12345");
    const rel = fresh().releases(run);
    const made = JSON.parse(await rel.create({ tag: "v1", body: "", prerelease: false }));
    const asset = JSON.parse(await rel.upload(made.upload_url, "a.bin", file));
    expect(asset).toMatchObject({ name: "a.bin", size: 5 });
    expect(JSON.parse(await rel.get(made.id)).assets).toEqual([asset]);
    expect(JSON.parse(await rel.renameAsset(asset.id, "b.bin"))).toMatchObject({ id: asset.id, name: "b.bin" });
    expect(JSON.parse(await rel.get(made.id)).assets[0].name).toBe("b.bin");
    await expect(rel.renameAsset(999999, "c.bin")).rejects.toMatchObject({ stderr: expect.stringContaining("HTTP 404") });
    await rel.removeAsset(asset.id);
    expect(JSON.parse(await rel.get(made.id)).assets).toEqual([]);
  });

  it("gives a new release an id no other release has, also after a delete", async () => {
    const rel = fresh().releases(run);
    const a = JSON.parse(await rel.create({ tag: "v1", body: "", prerelease: false })).id;
    const b = JSON.parse(await rel.create({ tag: "v2", body: "", prerelease: false })).id;
    await rel.remove(a);
    const c = JSON.parse(await rel.create({ tag: "v3", body: "", prerelease: false })).id;
    expect(new Set([a, b, c]).size).toBe(3);
    expect(JSON.parse(await rel.get(c)).tag_name).toBe("v3");
    expect(JSON.parse(await rel.get(b)).tag_name).toBe("v2");
  });

  it("refuses a second tag reference of the same name", async () => {
    const rel = fresh().releases(run);
    const obj = JSON.parse(await rel.createTagObject({ tag: "v1", message: "m", commit: "abc1234" }));
    await rel.createTagRef("v1", obj.sha);
    expect(await rel.tagRefs("v")).toBe(`refs/tags/v1 tag ${obj.sha}\n`);
    await expect(rel.createTagRef("v1", obj.sha)).rejects.toMatchObject({ stderr: expect.stringContaining("already exists") });
  });
});

describe("FakeStore change requests", () => {
  it("records a change only after the runner answered, and leaves nothing when it rejects", async () => {
    const s = fresh();
    const o = { head: "feat", base: "main", title: "T", body: "B" };
    await expect(s.openChangeWith(o, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(await s.findChange("feat")).toBeUndefined();
    const seen: string[] = [];
    expect(await s.openChangeWith(o, async (args, stdin) => { seen.push(...args, stdin); return "ok"; })).toBe("ok");
    expect(seen.at(-1)).toBe("B");
    expect((await s.findChange("feat"))?.number).toBe(1);
  });

  it("keeps the merge commit of a merged change when its base moves on", async () => {
    const s = fresh();
    s.branch("main");
    const feat = s.branch("feat", "main");
    await s.openChange({ head: "feat", base: "main", title: "T", body: "B" });
    await s.mergeChange(1);
    const before = (await s.mergedBetween({ base: "main", head: "feat", limit: 5 })) as { mergeCommit: { oid: string } }[];
    expect(before[0]?.mergeCommit.oid).toBe(feat);
    s.branch("later", "main");
    s.fastForward("main", "later");
    expect(await s.mergedBetween({ base: "main", head: "feat", limit: 5 })).toEqual(before);
  });

  it("calls the runner for both paths of probeAccess and keeps one failure beside the other", async () => {
    const out = await fresh().probeAccess(async (args) => { if (args[0] === "changes") throw new Error("no changes"); return "ok"; });
    expect(out.stories).toEqual({ status: "fulfilled", value: "ok" });
    expect(out.changes.status).toBe("rejected");
  });

  it("finds a change by number or by address, and merges by commit", async () => {
    const s = fresh();
    s.branch("main");
    const feat = s.branch("feat", "main");
    const url = await s.openChange({ head: "feat", base: "main", title: "T", body: "B" });
    await s.updateChange(url, { title: "New", body: "B2" });
    expect(await s.stepChangeText(1)).toBe("# PR #1 New\nB2\n");
    expect(await s.stepMerge("feat")).toBe(0);
    expect(await s.stepMerge("feat")).toBe(1);
    expect(await s.branchMerged("main", feat)).toBe("merged");
    expect((await s.mergedChanges(5)).map((c) => c.number)).toEqual([1]);
  });
});

describe("FakeStore sync", () => {
  it("acts on the same stories as the async API and never calls the runner", async () => {
    const s = fresh();
    const sync = s.sync(noGh);
    const n = (await s.create({ title: "T", body: "b", labels: ["a"] })).number;
    sync.setBody(n, "new");
    sync.setLabels(n, "b", ["a"]);
    expect(sync.get(n)).toEqual({ number: n, title: "T", state: "OPEN", body: "new" });
    expect((await s.get(n))?.labels).toEqual([{ name: "b" }]);
    sync.comment(n, "hi");
    expect((await s.comments(n)).map((c) => c.body)).toEqual(["hi"]);
    sync.close(n, "completed");
    expect(await s.state(n)).toBe("closed");
    expect(sync.get(999)).toBeUndefined();
    expect(() => sync.view(n, "bad")).toThrow("Unknown JSON field");
  });

  it("lists and views pull requests with their own fields, and refuses an unknown field", async () => {
    const s = fresh();
    s.branch("main");
    s.branch("feat", "main");
    const sync = s.sync(noGh);
    const url = sync.openChange({ head: "feat", base: "main", title: "T", body: "B" }).trim();
    sync.requestReview(1, "alice");
    const listed = JSON.parse(sync.listChanges({ state: "open", limit: 10, fields: "number,headRefName,reviewRequests", head: "feat" }));
    expect(listed).toEqual([{ headRefName: "feat", number: 1, reviewRequests: [{ __typename: "User", login: "alice" }] }]);
    expect(JSON.parse(sync.viewChange(url, "state,url"))).toEqual({ state: "OPEN", url });
    expect(JSON.parse(sync.viewChange(1, "headRefOid")).headRefOid).toMatch(/^[0-9a-f]{40}$/);
    expect(() => sync.viewChange(1, "nope")).toThrow("Unknown JSON field");
    expect(() => sync.listChanges({ state: "open", limit: 10, fields: "nope" })).toThrow("Unknown JSON field");
  });
});
