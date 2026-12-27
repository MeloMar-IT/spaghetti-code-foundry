import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { sessionRunner } from "../src/github.js";
import { expandTag } from "../src/release/recipe.js";
import { LocalStore, NO_PLATFORM } from "../src/stories/local-store.js";
import { storeFor, type PlatformRunner, type ReleaseCalls } from "../src/stories/store.js";
import { fakeGithub, fakeRelease } from "./helpers/fake-github.js";

const REPO = "acme/app";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const LIST_JQ = ".[] | {id, tag_name, draft, prerelease, created_at, html_url, upload_url, body, assets: [.assets[] | {id, name, size}]} | tojson";

/** A runner that records every call and answers `answer`. */
function recorder(answer = "ok") {
  const calls: { args: string[]; input: string | undefined }[] = [];
  const run: PlatformRunner = async (args, input) => {
    calls.push({ args, input });
    return answer;
  };
  return { calls, run };
}

describe("GitHubStore releases on a recording runner", () => {
  const rec = recorder();
  const rel = (): ReleaseCalls => storeFor(REPO).releases(rec.run);
  const last = () => rec.calls.at(-1)!;

  it("lists, reads and deletes with the exact arguments, and reads send no input", async () => {
    await rel().list();
    expect(last()).toEqual({ args: ["api", "--paginate", `repos/${REPO}/releases?per_page=100`, "--jq", LIST_JQ], input: undefined });
    await rel().get(12);
    expect(last()).toEqual({ args: ["api", `repos/${REPO}/releases/12`], input: undefined });
    await rel().remove(12);
    expect(last().args).toEqual(["api", "-X", "DELETE", `repos/${REPO}/releases/12`]);
    await rel().removeAsset(5);
    expect(last().args).toEqual(["api", "-X", "DELETE", `repos/${REPO}/releases/assets/5`]);
    await rel().renameAsset(5, "x.tgz");
    expect(last().args).toEqual(["api", "-X", "PATCH", `repos/${REPO}/releases/assets/5`, "-f", "name=x.tgz", "-f", "label="]);
    await rel().upload("https://uploads.example.invalid/a", "x.tgz.part-0123abcd", "/tmp/f", "foundry-part");
    expect(last().args[3]).toBe("https://uploads.example.invalid/a?name=x.tgz.part-0123abcd&label=foundry-part");
    await rel().tagObject(SHA);
    expect(last()).toEqual({ args: ["api", `repos/${REPO}/git/tags/${SHA}`], input: undefined });
    await rel().tagRef("v1");
    expect(last()).toEqual({ args: ["api", `repos/${REPO}/git/ref/tags/v1`], input: undefined });
  });

  it("makes a draft with a commit like the upload does", async () => {
    await rel().create({ tag: "v1", commit: SHA, body: "notes", prerelease: true });
    expect(last().args).toEqual([
      "api", "-X", "POST", `repos/${REPO}/releases`,
      "-f", "tag_name=v1", "-f", `target_commitish=${SHA}`, "-f", "name=v1", "-f", "body=notes", "-F", "draft=true", "-F", "prerelease=true",
    ]);
    expect(last().input).toBeUndefined();
  });

  it("makes a draft with make_latest like the tag release does", async () => {
    await rel().create({ tag: "v1", body: "b", prerelease: false, latest: "false" });
    expect(last().args).toEqual([
      "api", "-X", "POST", `repos/${REPO}/releases`,
      "-f", "tag_name=v1", "-f", "name=v1", "-f", "body=b", "-F", "draft=true", "-F", "prerelease=false", "-f", "make_latest=false",
    ]);
    await rel().create({ tag: "v1", body: "b", prerelease: false, latest: "legacy" });
    expect(last().args.at(-1)).toBe("make_latest=legacy");
  });

  it("uploads with an encoded name", async () => {
    await rel().upload("https://uploads.example.invalid/r/1/assets", "a b.zip", "/tmp/a b.zip");
    expect(last().args).toEqual([
      "api", "-X", "POST", "https://uploads.example.invalid/r/1/assets?name=a%20b.zip", "-H", "Content-Type: application/octet-stream", "--input", "/tmp/a b.zip",
    ]);
  });

  it("encodes the parts of a tag prefix", async () => {
    await rel().tagRefs("release/2026 x".replace(" ", "%"));
    expect(last()).toEqual({
      args: ["api", "--paginate", `repos/${REPO}/git/matching-refs/tags/release/2026%25x`, "--jq", '.[] | "\\(.ref) \\(.object.type) \\(.object.sha)"'],
      input: undefined,
    });
    await rel().tagRefs("");
    expect(last().args[2]).toBe(`repos/${REPO}/git/matching-refs/tags/`);
  });

  it("creates a tag object and a tag ref with the JSON on stdin", async () => {
    await rel().createTagObject({ tag: "v1", message: "m", commit: SHA });
    expect(last().args).toEqual(["api", `repos/${REPO}/git/tags`, "-X", "POST", "--input", "-"]);
    expect(last().input).toBe(JSON.stringify({ tag: "v1", message: "m", object: SHA, type: "commit" }));
    await rel().createTagRef("v1", SHA);
    expect(last().args).toEqual(["api", `repos/${REPO}/git/refs`, "-X", "POST", "--input", "-"]);
    expect(last().input).toBe(JSON.stringify({ ref: "refs/tags/v1", sha: SHA }));
  });

  it("accepts every tag a release recipe allows, including one that its {version} expands beyond 128 characters", async () => {
    await rel().create({ tag: "rel+1/x", body: "", prerelease: false });
    await rel().createTagRef("rel+1/x", SHA);
    expect(last().input).toBe(JSON.stringify({ ref: "refs/tags/rel+1/x", sha: SHA }));
    // A recipe template of 126 characters (14 × "{version}") is valid; the expanded tag is longer than 128.
    const expanded = expandTag({ version: "{commit_datetime}", tag: "{version}".repeat(14) }, { sha: SHA, committerTime: 1_800_000_000 });
    expect(expanded.length).toBeGreaterThan(128);
    await rel().create({ tag: expanded, body: "", prerelease: false });
    expect(last().args).toContain(`tag_name=${expanded}`);
    await rel().createTagRef(expanded, SHA);
    expect(last().input).toBe(JSON.stringify({ ref: `refs/tags/${expanded}`, sha: SHA }));
  });

  it("reads the latest release on the caller's runner", async () => {
    await rel().latest();
    expect(last()).toEqual({ args: ["api", `repos/${REPO}/releases/latest`], input: undefined });
  });

  it("passes the error of the runner on as the same object", async () => {
    const err = Object.assign(new Error("failed"), { stderr: "HTTP 422 already exists" });
    const calls = storeFor(REPO).releases(async () => { throw err; });
    await expect(calls.create({ tag: "v1", body: "", prerelease: false })).rejects.toBe(err);
    await expect(calls.remove(1)).rejects.toBe(err);
  });

  it("refuses bad values without calling the runner", async () => {
    const before = rec.calls.length;
    const bad: Promise<unknown>[] = [
      rel().get(0), rel().get(1.5), rel().remove(-1), rel().removeAsset(Number.NaN), rel().renameAsset(0, "x"), rel().renameAsset(5, "-x"), rel().renameAsset(5, "a b"),
      rel().tagObject("xyz"), rel().tagRef("a b"), rel().tagRef("-x"), rel().tagRef("a..b"), rel().tagRef(""),
      rel().tagRefs("-x"), rel().createTagRef("v1", "nope"),
      rel().upload("http://x.example.invalid/a", "n", "/f"), rel().upload("https://x.example.invalid?y", "n", "/f"), rel().upload("https://x.example.invalid/a", "n", ""),
      rel().create({ tag: "v1", body: "", prerelease: false, latest: "true" as "false" }),
    ];
    for (const p of bad) await expect(p).rejects.toThrow(/^not /);
    expect(rec.calls).toHaveLength(before);
  });
});

describe("GitHubStore direct reads", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let tmp = "";
  beforeAll(() => {
    gh = fakeGithub();
    tmp = mkdtempSync(join(tmpdir(), "platform-store-"));
  });
  afterEach(() => {
    for (const k of Object.keys(process.env)) if (/^FAKE_GH_(RECIPE|ACTION_|JOB_LOG|WORKFLOW_RUNS|PERMISSION|FAIL_API|REF_FROM_REMOTE|COMPARE)/.test(k)) delete process.env[k];
  });
  afterAll(() => {
    gh.restore();
    rmSync(tmp, { recursive: true, force: true });
  });
  const store = () => storeFor(REPO);
  const logged = (text: string) => expect(gh.ghLog()).toContain(text);

  it("reads the head of a branch, and passes a 404 on", async () => {
    process.env.FAKE_GH_REF_FROM_REMOTE = "1";
    const head = gh.remoteGit("rev-parse", "main").trim();
    const out = JSON.parse(await store().branchHead("main", 20_000)) as { object: { sha: string } };
    expect(out.object.sha).toBe(head);
    logged(`api repos/${REPO}/git/ref/heads/main`);
    await expect(store().branchHead("nope")).rejects.toMatchObject({ stderr: expect.stringContaining("HTTP 404") as unknown });
    await expect(store().branchHead("")).rejects.toThrow("not a branch");
  });

  it("reads a file at a commit", async () => {
    process.env.FAKE_GH_RECIPE = "1";
    const out = JSON.parse(await store().fileAt(".factory/release-build.yaml", SHA)) as { type: string };
    expect(out.type).toBe("file");
    logged(`api repos/${REPO}/contents/.factory/release-build.yaml?ref=${SHA}`);
    await expect(store().fileAt("../x", SHA)).rejects.toThrow("not a file path");
    await expect(store().fileAt("a/../b", SHA)).rejects.toThrow("not a file path");
    await expect(store().fileAt("a", "zz")).rejects.toThrow("not a commit");
  });

  it("compares two commits", async () => {
    process.env.FAKE_GH_COMPARE = JSON.stringify({ commits: [], total_commits: 3 });
    const out = JSON.parse(await store().compareCommits(SHA, SHA.replace(/^0/, "1"))) as { total_commits: number };
    expect(out.total_commits).toBe(3);
    logged(`api repos/${REPO}/compare/${SHA}...1${SHA.slice(1)}`);
    await expect(store().compareCommits("-x", SHA)).rejects.toThrow("not a commit");
  });

  it("reads CI runs, jobs, logs and workflow runs", async () => {
    process.env.FAKE_GH_ACTION_RUNS = JSON.stringify({ develop: [{ id: 9 }] });
    expect(JSON.parse(await store().ciRuns("develop")) as { total_count: number }).toMatchObject({ total_count: 1 });
    logged(`api repos/${REPO}/actions/runs?branch=develop&status=completed&per_page=30`);
    process.env.FAKE_GH_ACTION_JOBS = JSON.stringify({ jobs: [{ id: 7 }] });
    expect(JSON.parse(await store().ciJobs(5)) as { jobs: unknown[] }).toEqual({ jobs: [{ id: 7 }] });
    logged(`api repos/${REPO}/actions/runs/5/jobs?filter=latest`);
    await expect(store().ciJobLog(7)).rejects.toMatchObject({ stderr: expect.stringContaining("HTTP 404") as unknown });
    process.env.FAKE_GH_JOB_LOG = "line one";
    expect((await store().ciJobLog(7)).trim()).toBe("line one");
    logged(`api repos/${REPO}/actions/jobs/7/logs`);
    process.env.FAKE_GH_WORKFLOW_RUNS = JSON.stringify({ "publish.yml": [{ id: 1 }, { id: 2 }] });
    const page = JSON.parse(await store().ciWorkflowRuns("publish.yml", { page: 1, perPage: 30 })) as { total_count: number };
    expect(page.total_count).toBe(2);
    logged(`api repos/${REPO}/actions/workflows/publish.yml/runs?status=completed&per_page=30&page=1`);
    await expect(store().ciJobs(Number.NaN)).rejects.toThrow("not a run number");
    await expect(store().ciWorkflowRuns("-x", { page: 1, perPage: 30 })).rejects.toThrow("not a workflow");
    await expect(store().ciWorkflowRuns("a.yml", { page: 1, perPage: 101 })).rejects.toThrow("not a list size");
  });

  it("refuses a bad run number for the live CI calls, and stops a held call at its time limit", async () => {
    await expect(store().stepCiRun!(0)).rejects.toThrow("not a run number");
    await expect(store().stepCiFailedLog!(Number.NaN)).rejects.toThrow("not a run number");
    const hold = join(mkdtempSync(join(tmpdir(), "ci-hold-")), "hold");
    writeFileSync(hold, "");
    process.env.FAKE_GH_HOLD = hold;
    process.env.FAKE_GH_HOLD_ON = "run view";
    try {
      expect(await store().stepCiRun!(31, 50)).toBe(137);
      expect(await store().stepCiFailedLog!(31, 50)).toBe(137);
    } finally {
      rmSync(hold, { force: true });
      delete process.env.FAKE_GH_HOLD;
      delete process.env.FAKE_GH_HOLD_ON;
    }
  });

  it("reads one run, its log and the latest failed run of a branch", async () => {
    expect(JSON.parse(await store().ciRun(31)) as { id: number }).toEqual({ id: 31, conclusion: "failure" });
    logged(`api repos/${REPO}/actions/runs/31`);
    await expect(store().ciRunLog(31)).rejects.toMatchObject({ stderr: expect.stringContaining("HTTP 404") as unknown });
    const line = "build\tRun tests\t2026-12-26T10:00:00.0000000Z FAIL a.test.js";
    process.env.FAKE_GH_RUN_LOG = line;
    expect(await store().ciRunLog(31)).toBe(`${line}\n`);
    logged(`run view 31 --repo ${REPO} --log`);
    expect(gh.ghLog()).not.toContain(`actions/runs/31/logs`);
    await expect(store().ciRunLog(0)).rejects.toThrow("not a run number");
    process.env.FAKE_GH_ACTION_RUNS = JSON.stringify({ main: [{ id: 31, conclusion: "failure" }] });
    expect(JSON.parse(await store().ciLatestFailed("main")) as { total_count: number }).toMatchObject({ total_count: 1 });
    logged(`api repos/${REPO}/actions/runs?branch=main&status=failure&per_page=1`);
    await expect(store().ciRun(0)).rejects.toThrow("not a run number");
    await expect(store().ciLatestFailed("-x")).rejects.toThrow("not a branch");
  });

  it("reads the latest release through the fake gh", async () => {
    process.env.FAKE_GH_LATEST_RELEASES = JSON.stringify({ [REPO]: "v4.2.0" });
    const rel = storeFor(REPO).releases(sessionRunner());
    expect((JSON.parse(await rel.latest()) as { tag_name: string }).tag_name).toBe("v4.2.0");
    logged(`api repos/${REPO}/releases/latest`);
    delete process.env.FAKE_GH_LATEST_RELEASES;
  });

  it("reads a permission, and passes a failure on", async () => {
    expect(typeof (await store().permission("someone"))).toBe("string");
    process.env.FAKE_GH_PERMISSION = "fail";
    await expect(store().permission("someone")).rejects.toMatchObject({ stderr: expect.stringContaining("502") as unknown });
  });

  describe("releases on the session runner", () => {
    const rel = () => storeFor(REPO).releases(sessionRunner());

    it("lists, reads, makes and deletes releases", async () => {
      gh.setReleases([fakeRelease(11, "v1"), fakeRelease(12, "v2", { draft: false })]);
      const lines = (await rel().list()).split("\n").filter(Boolean).map((l) => JSON.parse(l) as { id: number });
      expect(lines.map((l) => l.id).sort((a, b) => a - b)).toEqual([11, 12]);
      logged(`api --paginate repos/${REPO}/releases?per_page=100`);
      expect((JSON.parse(await rel().get(11)) as { tag_name: string }).tag_name).toBe("v1");
      const made = JSON.parse(await rel().create({ tag: "v3", commit: SHA, body: "n", prerelease: false })) as { id: number; draft: boolean };
      expect(made.draft).toBe(true);
      expect(gh.releases().some((r) => r.tag_name === "v3" && r.draft)).toBe(true);
      await rel().remove(made.id);
      expect(gh.releases().some((r) => r.tag_name === "v3")).toBe(false);
      await expect(rel().get(999)).rejects.toMatchObject({ stderr: expect.stringContaining("404") as unknown });
    });

    it("uploads and removes an asset, and passes a failing upload and delete on", async () => {
      const file = join(tmp, "app.zip");
      writeFileSync(file, "zip");
      gh.setReleases([fakeRelease(21, "v1")]);
      const url = "https://uploads.github.com/repos/acme/app/releases/21/assets";
      const up = JSON.parse(await rel().upload(url, "app.zip", file)) as { name: string; id: number };
      expect(up.name).toBe("app.zip");
      expect(gh.releases()[0]!.assets.map((a) => a.name)).toEqual(["app.zip"]);
      await rel().renameAsset(up.id, "app2.zip");
      expect(gh.releases()[0]!.assets.map((a) => a.name)).toEqual(["app2.zip"]);
      process.env.FAKE_GH_FAIL_API = "release-rename";
      await expect(rel().renameAsset(up.id, "app3.zip")).rejects.toBeDefined();
      delete process.env.FAKE_GH_FAIL_API;
      await rel().removeAsset(up.id);
      expect(gh.releases()[0]!.assets).toEqual([]);
      process.env.FAKE_GH_FAIL_API = "release-upload";
      process.env.FAKE_GH_FAIL_TEXT = "upload refused";
      await expect(rel().upload(url, "again.zip", file)).rejects.toMatchObject({ stderr: expect.stringContaining("upload refused") as unknown });
      process.env.FAKE_GH_FAIL_API = "release-delete";
      process.env.FAKE_GH_FAIL_TEXT = "delete refused";
      await expect(rel().remove(21)).rejects.toMatchObject({ stderr: expect.stringContaining("delete refused") as unknown });
      delete process.env.FAKE_GH_FAIL_TEXT;
    });

    it("makes tag objects and refs, and reads them back", async () => {
      const made = JSON.parse(await rel().createTagObject({ tag: "t1", message: "m", commit: SHA })) as { sha: string };
      expect(gh.ghLog()).toContain("--- tag object ");
      await rel().createTagRef("t1", made.sha);
      expect(gh.ghLog()).toContain(`--- tag t1 ${made.sha}`);
      expect(JSON.parse(await rel().tagRef("t1"))).toMatchObject({ object: { sha: made.sha, type: "tag" } });
      expect(JSON.parse(await rel().tagObject(made.sha))).toMatchObject({ tag: "t1", object: { sha: SHA, type: "commit" } });
      expect(await rel().tagRefs("t")).toContain(`refs/tags/t1 tag ${made.sha}`);
      await expect(rel().createTagRef("t1", made.sha)).rejects.toMatchObject({ stderr: expect.stringContaining("already exists") as unknown });
    });
  });
});

describe("sessionRunner", () => {
  it("rejects, and does not throw at once, when the time limit throws", async () => {
    const run = sessionRunner(() => { throw new Error("out of time"); });
    let pending: Promise<string> | undefined;
    expect(() => { pending = run(["--version"]); }).not.toThrow();
    await expect(pending).rejects.toThrow("out of time");
  });
});

describe("LocalStore", () => {
  let dir = "";
  let store: LocalStore;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "platform-local-"));
    store = new LocalStore(dir, "local/x", { commit: false });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("refuses every platform call with one error and answers admin for a permission", async () => {
    const refused: Promise<unknown>[] = [
      store.branchHead("main"), store.fileAt("a", SHA), store.compareCommits(SHA, SHA), store.ciRuns("main"),
      store.ciJobs(1), store.ciJobLog(1), store.ciWorkflowRuns("a.yml", { page: 1, perPage: 30 }),
      store.ciRun(1), store.ciRunLog(1), store.ciLatestFailed("main"),
    ];
    for (const p of refused) await expect(p).rejects.toThrow(NO_PLATFORM);
    expect(await store.permission("anyone")).toBe("admin");
    expect(Reflect.get(store, "stepCiRun")).toBeUndefined();
    expect(Reflect.get(store, "stepCiFailedLog")).toBeUndefined();
  });

  it("refuses every release call and never uses the runner", async () => {
    const rec = recorder();
    const r = store.releases(rec.run);
    const refused: Promise<unknown>[] = [
      r.list(), r.get(1), r.latest(), r.create({ tag: "v1", body: "", prerelease: false }), r.remove(1), r.removeAsset(1), r.renameAsset(1, "a"), r.updateNotes(1, ""), r.upload("https://x.example.invalid", "n", "f"),
      r.tagObject(SHA), r.tagRefs("v"), r.tagRef("v1"), r.createTagObject({ tag: "v1", message: "m", commit: SHA }), r.createTagRef("v1", SHA),
    ];
    for (const p of refused) await expect(p).rejects.toThrow(NO_PLATFORM);
    expect(rec.calls).toHaveLength(0);
  });
});
