import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { firstTagNotes, hotfixNotes, makeTagRelease, storyNotes, tagReleaseMarker } from "../src/release/tag-release.js";
import { ghRunner, type GhRunner } from "../src/release/upload.js";
import { fakeGithub } from "./helpers/fake-github.js";

// The GitHub release of a release tag (#1121), with the fake gh on PATH.
const PR_BODY = [
  "Everything merged into `develop` since the last release. Merge this to bring it to `main`.", "", "### Issues",
  "- #5 Add the thing", "- #6 Fix the other thing for @someone", "", "Closes #5", "Closes #6", "", "<!-- claude-factory run=r1 release -->",
].join("\n");
const AT = new Date("2026-12-02T10:00:00Z");

describe("makeTagRelease", () => {
  let gh: ReturnType<typeof fakeGithub>;
  const file = () => `${process.env.FAKE_GH_LOG}.releases.json`;
  const releases = () => JSON.parse(readFileSync(file(), "utf8")) as { id: number; tag_name: string; draft: boolean; prerelease: boolean; body: string }[];
  const seed = (list: unknown[]) => writeFileSync(file(), JSON.stringify(list));
  const rel = (id: number, tag: string, o: Record<string, unknown> = {}) => ({
    id, tag_name: tag, draft: false, prerelease: false, created_at: "2026-11-01T00:00:00Z", body: "", html_url: `https://github.com/acme/app/releases/tag/${tag}`, upload_url: "", assets: [], ...o,
  });
  const posts = () => gh.ghLog().split("\n").filter((l) => /^gh api .* -X POST .*releases /.test(l) || /^gh api -X POST repos\/acme\/app\/releases /.test(l));
  const make = (over: Partial<Parameters<typeof makeTagRelease>[0]> = {}) =>
    makeTagRelease({ gh: ghRunner(), repo: "acme/app", tag: "release-2026-12-02", body: storyNotes(PR_BODY, 9), at: AT, ...over });

  beforeAll(() => { gh = fakeGithub(); });
  afterAll(() => { gh.restore(); });
  beforeEach(() => {
    for (const k of ["FAKE_GH_FAIL_API", "FAKE_GH_FAIL_TEXT"]) delete process.env[k];
    rmSync(file(), { force: true });
    writeFileSync(`${process.env.FAKE_GH_LOG}`, "");
  });

  it("makes a draft release for a new tag with the list of stories of the pull request", async () => {
    const r = await make();
    expect(r).toMatchObject({ kind: "created", latest: true });
    const [made] = releases();
    expect(made).toMatchObject({ tag_name: "release-2026-12-02", draft: true, prerelease: false });
    expect(made!.body).toContain("### Issues");
    expect(made!.body).toContain("- #5 Add the thing");
    expect(made!.body).toContain("pull request #9");
    expect(made!.body).toContain(tagReleaseMarker("release-2026-12-02"));
    expect(made!.body.replace(tagReleaseMarker("release-2026-12-02"), "")).not.toMatch(/Closes #|@|<!--/);
    expect(gh.ghLog()).toContain("make_latest=legacy");
  });

  it("names the hotfix issue for a hotfix, and the head of main for the first tag", async () => {
    await make({ tag: "release-2026-12-03", body: hotfixNotes(42) });
    await make({ tag: "release-2026-12-04", body: firstTagNotes("main") });
    expect(releases().map((x) => x.body)).toEqual([expect.stringContaining("Hotfix for issue #42"), expect.stringContaining("newest commit of main")]);
  });

  it("is marked as not the latest only when a newer release is published", async () => {
    seed([rel(1, "release-2026-12-05", { created_at: "2026-12-05T00:00:00Z" })]);
    expect(await make()).toMatchObject({ kind: "created", latest: false });
    expect(gh.ghLog()).toContain("make_latest=false");
  });

  it("never takes the latest flag when the merge time is unknown, also when no release is newer (#1777)", async () => {
    // an in-process runner: an empty release list, and the answer of the create call
    const seen: string[][] = [];
    const runner: GhRunner = async (args) => {
      seen.push(args);
      return args.includes("--paginate") ? "" : JSON.stringify({ id: 5, html_url: "https://example.invalid/r/5" });
    };
    expect(await make({ gh: runner, unknownAt: true })).toMatchObject({ kind: "created", latest: false });
    const create = seen.find((a) => a.includes("POST"))!;
    expect(create).toContain("make_latest=false");
    expect(create).not.toContain("make_latest=legacy");
    seen.length = 0;
    expect(await make({ gh: runner })).toMatchObject({ kind: "created", latest: true });
    expect(seen.find((a) => a.includes("POST"))).toContain("make_latest=legacy");
  });

  it("does not count drafts, pre-releases or older releases as newer", async () => {
    seed([rel(1, "v9-draft", { draft: true, created_at: "2026-12-05T00:00:00Z" }), rel(2, "v9-pre", { prerelease: true, created_at: "2026-12-05T00:00:00Z" }), rel(3, "old", { created_at: "2026-11-01T00:00:00Z" })]);
    expect(await make()).toMatchObject({ kind: "created", latest: true });
  });

  it("leaves a release-build draft for the tag alone: nothing is written, nothing published", async () => {
    seed([rel(7, "release-2026-12-02", { draft: true, prerelease: true, body: "<!-- release-build -->\nfiles" })]);
    expect(await make()).toMatchObject({ kind: "left", id: 7, draft: true });
    expect(releases()).toEqual([expect.objectContaining({ id: 7, draft: true, body: "<!-- release-build -->\nfiles" })]);
    expect(posts()).toEqual([]);
  });

  it("leaves a published release for the tag alone", async () => {
    seed([rel(7, "release-2026-12-02")]);
    expect(await make()).toMatchObject({ kind: "left", id: 7, draft: false });
    expect(releases()).toHaveLength(1);
  });

  it("reports a failure and never throws; a rate limit may be tried again", async () => {
    process.env.FAKE_GH_FAIL_API = "release-list";
    process.env.FAKE_GH_FAIL_TEXT = "gh: Resource not accessible by integration (HTTP 403)";
    const r = await make();
    expect(r).toMatchObject({ kind: "failed", retry: false });
    expect(r.kind === "failed" && r.reason).toContain("Resource not accessible");
    process.env.FAKE_GH_FAIL_TEXT = "gh: API rate limit exceeded (HTTP 403)";
    expect(await make()).toMatchObject({ kind: "failed", retry: true });
  });
});
