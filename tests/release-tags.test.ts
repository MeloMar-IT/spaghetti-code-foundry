// test-budget: about 35 cases, each runs the fake gh (a shell and node process per GitHub call) through the real check; the file took about 55 s before #1777 too
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { checkReleaseTags, isRefusal, releaseTagMarker, type ReleaseTagCheck, type ReleaseTagEvent } from "../src/queue/release-tags.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { markTagCommit, readTagRefs, readTagRelease, readTagState, releasesClosing, releaseTagsDir, tagMark, writeTagRelease, writeTagState } from "../src/release/tag-claims.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

const A = "a".repeat(40), B = "b".repeat(40), C = "c".repeat(40), D = "d".repeat(40);
const ENV = [
  "FAKE_GH_MAIN_SHA", "FAKE_GH_MERGED_PRS", "FAKE_GH_TAGS", "FAKE_GH_TAGS_UNLISTED", "FAKE_GH_FAIL_ON", "FAKE_GH_FAIL_API", "FAKE_GH_FAIL_TEXT", "FAKE_GH_FAIL_TIMES",
  "FAKE_GH_COMMENTS_FROM_LOG", "FACTORY_GH_RETRY_MS", "FAKE_GH_HOLD", "FAKE_GH_HOLD_ON", "FAKE_GH_HOLD2", "FAKE_GH_HOLD2_ON",
];

const pr = (number: number, sha: string, over: Record<string, unknown> = {}) => ({
  number, headRefName: "develop", isCrossRepository: false, mergedAt: "2026-12-02T23:30:00Z", mergeCommit: { oid: sha },
  body: "Release\n\n<!-- claude-factory run=r1 release -->", ...over,
});

describe("release tags", () => {
  // One fake repository for the file (building it runs git); every test starts from an empty log, no tags and no watcher folders.
  let gh: ReturnType<typeof fakeGithub>;
  let events: ReleaseTagEvent[];
  let given: boolean;
  const clean = () => { for (const k of ENV) delete process.env[k]; };
  const reset = () => {
    for (const f of readdirSync(gh.tmp)) {
      if (f.startsWith("gh.log") || f === "runs" || f === "hold") rmSync(join(gh.tmp, f), { recursive: true, force: true });
    }
    writeFileSync(join(gh.tmp, "gh.log"), "");
  };

  beforeAll(() => { gh = fakeGithub(); });
  afterAll(() => { gh.restore(); });
  beforeEach(() => {
    clean();
    reset();
    rmSync(releaseTagsDir(), { recursive: true, force: true });
    Object.assign(process.env, { FAKE_GH_MAIN_SHA: A, FAKE_GH_COMMENTS_FROM_LOG: "1", FACTORY_GH_RETRY_MS: "" });
    events = [];
    given = false;
  });
  afterEach(() => { clean(); });

  const check = (over: Partial<ReleaseTagCheck> = {}) =>
    checkReleaseTags({
      repo: "acme/app", branch: "main", develop: "develop", timeZone: "Europe/Berlin", now: () => new Date("2026-12-03T10:00:00Z"),
      alive: () => { if (given) throw new Error("this check was given up"); }, report: (e) => events.push(e), ...over,
    });
  const merged = (...list: unknown[]) => { process.env.FAKE_GH_MERGED_PRS = JSON.stringify(list); };
  const tags = () => [...gh.ghLog().matchAll(/^--- tag (\S+) [0-9a-f]+$/gm)].map((m) => m[1]!);
  const objects = () => [...gh.ghLog().matchAll(/^--- tag object (\{.*)$/gm)].map((m) => JSON.parse(m[1]!) as { tag: string; object: string; type: string });
  const posts = () => gh.ghLog().split("\n").filter((l) => /^gh api .* -X POST/.test(l)).length;
  const failOn = (on: string, text: string, times?: number) => {
    rmSync(`${process.env.FAKE_GH_LOG}.fails`, { force: true });
    Object.assign(process.env, { FAKE_GH_FAIL_ON: on, FAKE_GH_FAIL_TEXT: text });
    if (times) process.env.FAKE_GH_FAIL_TIMES = String(times);
    else delete process.env.FAKE_GH_FAIL_TIMES;
  };
  const works = () => { delete process.env.FAKE_GH_FAIL_ON; delete process.env.FAKE_GH_FAIL_TIMES; };
  /** A repository that was looked at before and has nothing left to do. */
  const started = () => writeTagState("acme/app", { firstAt: "2026-12-01T00:00:00Z", notices: [] });

  it("tags the head of main once in a repository without a release tag", async () => {
    await check();
    await check();
    expect(tags()).toEqual(["release-2026-12-03"]);
    expect(objects()).toEqual([expect.objectContaining({ object: A, type: "commit", tag: "release-2026-12-03" })]);
    expect(posts()).toBe(2);
    expect(events).toEqual([
      { kind: "first", sha: A, name: "release-2026-12-03" },
      expect.objectContaining({ kind: "released", sha: A, name: "release-2026-12-03", latest: true }),
    ]);
  });

  // The GitHub release of a new tag (#1121): a draft with the list of stories, tried once, never undoing the tag.
  const releasesFile = () => `${process.env.FAKE_GH_LOG}.releases.json`;
  const made = () => { try { return JSON.parse(readFileSync(releasesFile(), "utf8")) as { tag_name: string; draft: boolean; body: string }[]; } catch { return []; } };
  it("makes a draft GitHub release with the list of stories of a merged release pull request, once", async () => {
    rmSync(releasesFile(), { force: true });
    started();
    merged(pr(7, B, { body: "### Issues\n- #3 A story\n\nCloses #3\n\n<!-- claude-factory run=r1 release -->" }));
    await check();
    await check();
    expect(made()).toEqual([expect.objectContaining({ tag_name: "release-2026-12-03", draft: true, body: expect.stringContaining("- #3 A story") })]);
    expect(events.filter((e) => e.kind === "released")).toHaveLength(1);
  });

  it("keeps the issues a release pull request closes, and the time of the tag, on the release record (#1806)", async () => {
    started();
    merged(pr(7, B, { body: "Closes #3\n  closes #9  \nCloses #3\nnot Closes #4 here\nFault check #7\n\n<!-- claude-factory run=r1 release -->" }));
    await check();
    const rec = readTagRelease("acme/app", B);
    expect(rec?.closes).toEqual([3, 9]);
    expect(rec?.checks).toEqual([7]); // a fault story is checked, not closed by the merge
    expect(rec?.madeAt).toBe("2026-12-03T10:00:00.000Z");
    expect(releasesClosing("acme/app").map((r) => r.sha)).toEqual([B]);
  });

  it("rebuilds the release record with its issues when a stop came between the tag and the record (#1806)", async () => {
    const body = "Closes #3\n\n<!-- claude-factory run=r1 release -->";
    writeTagState("acme/app", {
      firstAt: "x", notices: [],
      pending: { sha: B, name: "release-2026-12-03", day: "2026-12-03", rec: { at: "2026-12-02T23:30:00.000Z", madeAt: "2026-12-03T09:00:00.000Z", closes: [3], body } },
    });
    process.env.FAKE_GH_TAGS = JSON.stringify({ "release-2026-12-03": B });
    await check();
    expect(events[0]).toEqual({ kind: "found", sha: B, name: "release-2026-12-03" });
    expect(readTagRelease("acme/app", B)).toMatchObject({ closes: [3], madeAt: "2026-12-03T09:00:00.000Z" });
  });

  it("keeps the issues of a release whose pull request is gone from the list when the tag is tried again (#1806)", async () => {
    const body = "Closes #3\nFault check #7\n\n<!-- claude-factory run=r1 release -->";
    writeTagState("acme/app", {
      firstAt: "x", notices: [],
      pending: { sha: B, name: "release-2026-12-03", day: "2026-12-03", rec: { at: "2026-12-02T23:30:00.000Z", madeAt: "2026-12-03T09:00:00.000Z", closes: [3], checks: [7], body } },
    });
    merged(); // the pull request is not in the list any more
    await check();
    expect(tags()).toEqual(["release-2026-12-03"]);
    expect(readTagRelease("acme/app", B)).toMatchObject({ closes: [3], checks: [7] });
    expect(releasesClosing("acme/app")).toEqual([expect.objectContaining({ sha: B, rec: expect.objectContaining({ closes: [3], checks: [7] }) })]);
  });

  // #1994: more than 100 issues, and the full list (refs file) lost or unusable.
  const longBody = `${Array.from({ length: 150 }, (_, i) => `Closes #${i + 1}`).join("\n")}\n\n<!-- claude-factory run=r1 release -->`;
  const refsDir = () => join(releaseTagsDir(), readdirSync(releaseTagsDir()).find((d) => d !== "state.json") ?? "", "refs", B.slice(0, 2));
  const waiting = () => writeTagRelease("acme/app", B, { state: "wait", name: "release-2026-12-03", at: "2026-12-02T23:30:00.000Z", madeAt: "2026-12-03T09:00:00.000Z", pr: 7, body: longBody, closes: Array.from({ length: 150 }, (_, i) => i + 1) });

  it("repairs the full lists of a release from its stored body before finishing it, and keeps the body when it cannot (#1994)", async () => {
    started();
    merged(pr(7, B, { body: longBody }));
    waiting();
    markTagCommit("acme/app", B, "tagged release-2026-12-03");
    rmSync(refsDir(), { recursive: true });
    writeFileSync(refsDir(), "x"); // not a folder: the repair cannot write
    await check();
    // finished, but the body stays: it is the only full copy
    expect(readTagRelease("acme/app", B)).toMatchObject({ state: "made", body: longBody });
    expect(releasesClosing("acme/app")[0]).toMatchObject({ rec: { closes: expect.arrayContaining([150]) } });
    expect(releasesClosing("acme/app")[0]?.incomplete).toBeUndefined();
    // the folder is usable again, and the next waiting record is repaired and finished without the body
    rmSync(refsDir());
    writeTagRelease("acme/app", B, { state: "wait", name: "release-2026-12-03", at: "2026-12-02T23:30:00.000Z", madeAt: "2026-12-03T09:00:00.000Z", pr: 7, body: longBody, closes: Array.from({ length: 100 }, (_, i) => i + 1) });
    await check();
    expect(readTagRelease("acme/app", B)?.body).toBeUndefined();
    expect(readTagRelease("acme/app", B)?.state).not.toBe("wait"); // the draft release exists from the first pass: "left"
    expect(releasesClosing("acme/app")[0]?.rec.closes).toHaveLength(150);
    expect(releasesClosing("acme/app")[0]?.incomplete).toBeUndefined();
  });

  it("rebuilds the full lists from the saved body when a stop came before the record and the refs file is gone (#1994)", async () => {
    writeTagState("acme/app", {
      firstAt: "x", notices: [],
      pending: { sha: B, name: "release-2026-12-03", day: "2026-12-03", pr: 7, rec: { at: "2026-12-02T23:30:00.000Z", madeAt: "2026-12-03T09:00:00.000Z", closes: Array.from({ length: 100 }, (_, i) => i + 1), body: longBody } },
    });
    process.env.FAKE_GH_TAGS = JSON.stringify({ "release-2026-12-03": B });
    await check(); // rebuilds the record (waiting) with the full lists
    expect(readTagRelease("acme/app", B)).toMatchObject({ state: "wait" });
    expect(readTagRefs("acme/app", B)?.closes).toHaveLength(150);
    rmSync(refsDir(), { recursive: true }); // the refs are lost again before the record is finished
    await check();
    expect(readTagRelease("acme/app", B)).toMatchObject({ state: "made" });
    expect(readTagRelease("acme/app", B)?.body).toBeUndefined();
    expect(releasesClosing("acme/app")[0]?.rec.closes).toHaveLength(150);
    expect(releasesClosing("acme/app")[0]?.incomplete).toBeUndefined();
  });

  it("an older Foundry that rewrites the release record without the new fields does not lose the links (#1806)", () => {
    writeTagRelease("acme/app", B, { state: "wait", name: "release-2026-12-03", at: "2026-12-02T23:30:00Z", madeAt: "2026-12-03T09:00:00.000Z", closes: [3], checks: [7] });
    // what an older writer leaves when it completes the record: only the fields it knows
    writeTagRelease("acme/app", B, { state: "made", name: "release-2026-12-03", at: "2026-12-02T23:30:00Z" });
    expect(readTagRelease("acme/app", B)?.closes).toBeUndefined();
    expect(releasesClosing("acme/app")).toEqual([expect.objectContaining({ sha: B, rec: expect.objectContaining({ state: "made", closes: [3], checks: [7], madeAt: "2026-12-03T09:00:00.000Z" }) })]);
  });

  it("a record written before this change (no closes) still reads, and a bad closes list is refused", () => {
    writeTagRelease("acme/app", B, { state: "wait", name: "release-2026-12-03", at: "2026-12-02T23:30:00Z" });
    expect(readTagRelease("acme/app", B)?.closes).toBeUndefined();
    expect(releasesClosing("acme/app")).toEqual([]);
    writeTagRelease("acme/app", C, { state: "wait", name: "release-2026-12-03", at: "2026-12-02T23:30:00Z", closes: [0] });
    expect(readTagRelease("acme/app", C)).toBeUndefined();
  });

  it("a failed GitHub release is reported once and does not undo the tag or stop the next tag", async () => {
    rmSync(releasesFile(), { force: true });
    started();
    merged(pr(7, B), pr(8, C, { mergedAt: "2026-12-02T23:40:00Z" }));
    Object.assign(process.env, { FAKE_GH_FAIL_API: "release-list", FAKE_GH_FAIL_TEXT: "gh: Resource not accessible (HTTP 403)" });
    await check();
    await check();
    delete process.env.FAKE_GH_FAIL_API;
    expect(tags()).toHaveLength(2);
    expect(tagMark("acme/app", B)).toMatch(/^tagged /);
    expect(events.filter((e) => e.kind === "release_failed")).toHaveLength(2); // once per tag, not once per check
    expect(events.filter((e) => e.kind === "release_failed")[0]).toMatchObject({ reason: expect.stringContaining("Resource not accessible") });
    expect(made()).toEqual([]);
  });

  it("a rate limit on the release is tried again at the next check", async () => {
    rmSync(releasesFile(), { force: true });
    started();
    merged(pr(7, B));
    Object.assign(process.env, { FAKE_GH_FAIL_API: "release-list", FAKE_GH_FAIL_TEXT: "gh: API rate limit exceeded (HTTP 403)" });
    await check();
    expect(events.some((e) => e.kind === "release_failed")).toBe(false);
    delete process.env.FAKE_GH_FAIL_API;
    await check();
    expect(made()).toHaveLength(1);
    expect(tags()).toHaveLength(1);
  });

  it("does not tag the head when a release tag exists", async () => {
    process.env.FAKE_GH_TAGS = JSON.stringify({ "release-2026-11-01": B });
    await check();
    await check();
    expect(posts()).toBe(0);
  });

  it("the first check also tags older releases, one tag per commit", async () => {
    merged(pr(1, B, { mergedAt: "2026-11-01T10:00:00Z" }), pr(2, A));
    await check();
    expect(objects().map((o) => [o.object, o.tag])).toEqual([[B, "release-2026-11-01"], [A, "release-2026-12-03"]]);
  });

  it("tags a merged release pull request with the merge day in the watcher's zone, once", async () => {
    started();
    merged(pr(7, B));
    await check();
    await check();
    expect(tags()).toEqual(["release-2026-12-03"]);
    expect(objects()[0]).toMatchObject({ object: B, type: "commit" });
    expect(gh.comments()).toEqual([]);
    expect(tagMark("acme/app", B)).toBe("tagged release-2026-12-03");
  });

  it("tags a missed one later, also after a passing failure", async () => {
    started();
    await check();
    merged(pr(7, B));
    failOn("git/refs -X POST", "gh: Bad Gateway (HTTP 502)", 1);
    await expect(check()).rejects.toThrow("cannot create the tag release-2026-12-03 in acme/app");
    expect(readTagState("acme/app")?.pending).toMatchObject({ sha: B });
    await check();
    await check();
    expect(tags()).toEqual(["release-2026-12-03"]);
  });

  it("a failed first tag stays to be made, also without a pull request", async () => {
    failOn("git/refs -X POST", "gh: Bad Gateway (HTTP 502)", 1);
    await expect(check()).rejects.toThrow("cannot create the tag");
    expect(readTagState("acme/app")).toMatchObject({ initial: A });
    process.env.FAKE_GH_MAIN_SHA = B;
    await check();
    expect(objects().at(-1)).toMatchObject({ object: A });
    expect(tags()).toHaveLength(1);
  });

  it("a stop before the state is written starts over", async () => {
    failOn("git/ref/heads/main", "boom");
    await expect(check()).rejects.toThrow("cannot read the newest commit");
    expect(readTagState("acme/app")).toBeUndefined();
    works();
    await check();
    expect(tags()).toHaveLength(1);
  });

  it("takes only release pull requests from develop", async () => {
    started();
    merged(
      pr(1, B, { body: "<!-- claude-factory run=x -->" }),
      pr(2, B, { body: "<!-- claude-factory run=x daily -->" }),
      pr(3, B, { headRefName: "other" }),
      pr(4, B, { isCrossRepository: true }),
      pr(5, C, { body: "<!-- spaghetti-code-foundry run=x release -->" }),
    );
    await check();
    expect(objects().map((o) => o.object)).toEqual([C]);
  });

  it("finds a release behind more than 50 other pull requests", async () => {
    started();
    merged(...Array.from({ length: 60 }, (_, i) => pr(i + 2, D, { body: "x" })), pr(1, B));
    await check();
    expect(objects().map((o) => o.object)).toEqual([B]);
  });

  it("tags the newest ones of a full list and says that older ones are not looked at", async () => {
    started();
    merged(pr(3, C), pr(2, D), pr(1, B)); // newest first, as gh lists them
    await check({ mergedLimit: 2 });
    expect(events).toContainEqual({ kind: "window_full", limit: 2 });
    expect(objects().map((o) => o.object)).toEqual([C, D]);
    expect(tagMark("acme/app", B)).toBeUndefined();
  });

  it("does not tag a commit that a hotfix run tagged", async () => {
    writeTagState("acme/app", { firstAt: "2026-12-01T00:00:00Z", initial: A, notices: [] });
    process.env.FAKE_GH_TAGS = JSON.stringify({ "release-2026-12-03": A });
    await check();
    expect(posts()).toBe(0);
    expect(tagMark("acme/app", A)).toBe("tagged release-2026-12-03");
    expect(readTagState("acme/app")?.initial).toBeUndefined();
    expect(events.filter((e) => e.kind === "first" || e.kind === "tagged")).toEqual([]);
  });

  it("takes over existing tags, annotated and lightweight", async () => {
    started();
    merged(pr(1, B));
    await check();
    rmSync(releaseTagsDir(), { recursive: true, force: true });
    process.env.FAKE_GH_TAGS = JSON.stringify({ "release-2026-10-01": C });
    merged(pr(1, B), pr(2, C));
    const before = posts();
    await check();
    expect(posts()).toBe(before);
    expect(tagMark("acme/app", B)).toBe("tagged release-2026-12-03");
    expect(tagMark("acme/app", C)).toBe("tagged release-2026-10-01");
  });

  it("uses the next name when one is taken, also meanwhile, and never changes a tag", async () => {
    started();
    process.env.FAKE_GH_TAGS = JSON.stringify({ "release-2026-12-03": D });
    process.env.FAKE_GH_TAGS_UNLISTED = JSON.stringify({ "release-2026-12-03-2": D });
    merged(pr(1, B), pr(2, C));
    await check();
    expect(tags()).toEqual(["release-2026-12-03-3", "release-2026-12-03-4"]);
    expect(gh.ghLog()).not.toMatch(/DELETE|PATCH/);
  });

  it("says a refused tag once on the pull request and does not try again", async () => {
    started();
    merged(pr(7, B));
    failOn("git/refs -X POST", "gh: Resource not accessible by integration (HTTP 403)");
    await check();
    works();
    await check();
    expect(events.map((e) => e.kind)).toEqual(["refused", "noted"]);
    expect(gh.comments()).toHaveLength(1);
    expect(gh.comments()[0]).toMatchObject({ issue: 7 });
    expect(gh.comments()[0]!.body).toContain(releaseTagMarker(B));
    expect(tags()).toEqual([]);
  });

  it("a refused first tag without a pull request is only reported", async () => {
    failOn("git/refs -X POST", "gh: Repository rule violations found (HTTP 422)");
    await check();
    await check();
    expect(events.map((e) => e.kind)).toEqual(["refused"]);
    expect(gh.comments()).toEqual([]);
    expect(posts()).toBe(2);
  });

  it("a note that was interrupted or failed is posted later, and one that is there is not repeated", async () => {
    started();
    merged(pr(7, B));
    failOn("git/refs -X POST", "gh: Not Found (HTTP 404)");
    const release = gh.hold("pr view");
    const stopped = expect(check()).rejects.toThrow("given up");
    await expect.poll(() => gh.ghLog().includes("gh pr view 7"), { timeout: 10_000 }).toBe(true);
    given = true; // stopped between the refusal and the post
    release();
    await stopped;
    expect(readTagState("acme/app")?.notices).toHaveLength(1);
    expect(gh.comments()).toEqual([]);
    given = false;
    failOn("pr comment", "boom");
    await check();
    expect(events.at(-1)).toMatchObject({ kind: "note_failed", pr: 7 });
    works();
    await check();
    expect(gh.comments()).toHaveLength(1);
    // the answer of the post was lost: the note is still listed
    writeTagState("acme/app", { firstAt: "x", notices: [{ sha: B, name: "release-2026-12-03", pr: 7, reason: "r" }] });
    await check();
    expect(gh.comments()).toHaveLength(1);
    expect(readTagState("acme/app")?.notices).toEqual([]);
  });

  it("a refusal is reported even when a later tag fails for a passing reason", async () => {
    started();
    merged(pr(1, B, { mergedAt: "2026-11-01T10:00:00Z" }), pr(2, C));
    failOn("git/refs -X POST", "gh: Forbidden (HTTP 403)", 1);
    const report = (e: ReleaseTagEvent) => {
      events.push(e);
      if (e.kind === "noted") failOn("git/tags -X POST", "gh: Bad Gateway (HTTP 502)");
    };
    await expect(check({ report })).rejects.toThrow("cannot create the tag");
    expect(events.map((e) => e.kind)).toEqual(["refused", "noted"]);
  });

  it("a rate limit is not a refusal", async () => {
    started();
    merged(pr(1, B));
    failOn("git/refs -X POST", "gh: API rate limit exceeded for installation (HTTP 403)", 1);
    await expect(check()).rejects.toThrow("rate limit");
    expect(tagMark("acme/app", B)).toBeUndefined();
    await check();
    expect(tags()).toHaveLength(1);
    expect(isRefusal({ stderr: "You have exceeded a secondary rate limit (HTTP 403)" })).toBe(false);
  });

  it("remembers a tag made before a stop, and makes a new one when the name points elsewhere", async () => {
    writeTagState("acme/app", { firstAt: "x", pending: { sha: B, name: "release-2026-12-03", day: "2026-12-03" }, notices: [] });
    process.env.FAKE_GH_TAGS = JSON.stringify({ "release-2026-12-03": B });
    await check();
    expect(events).toEqual([{ kind: "found", sha: B, name: "release-2026-12-03" }]);
    expect(posts()).toBe(0);
    writeTagState("acme/app", { firstAt: "x", pending: { sha: C, name: "release-2026-12-03", day: "2026-12-03" }, notices: [] });
    await check();
    expect(tags()).toEqual(["release-2026-12-03-2"]);
    expect(readTagState("acme/app")?.pending).toBeUndefined();
  });

  it("a pending tag from an older Foundry (no saved record) still gets its draft release, without the latest flag (#1777)", async () => {
    rmSync(releasesFile(), { force: true });
    writeTagState("acme/app", { firstAt: "x", pending: { sha: B, name: "release-2026-12-03", day: "2026-12-03", pr: 7 }, notices: [] });
    process.env.FAKE_GH_TAGS = JSON.stringify({ "release-2026-12-03": B });
    await check();
    expect(events[0]).toEqual({ kind: "found", sha: B, name: "release-2026-12-03", pr: 7 });
    expect(readTagRelease("acme/app", B)).toMatchObject({ state: "wait", name: "release-2026-12-03", pr: 7, unknownAt: true, madeAt: "2026-12-03T10:00:00.000Z" });
    expect(readTagRelease("acme/app", B)?.first).toBeUndefined();
    await check();
    expect(events).toContainEqual(expect.objectContaining({ kind: "released", sha: B, name: "release-2026-12-03", latest: false }));
    expect(made()).toEqual([expect.objectContaining({ tag_name: "release-2026-12-03", draft: true })]);
  });

  it("the record made for a pending tag without one marks the first tag of the repository, and takes the merge time when it is listed (#1777)", async () => {
    writeTagState("acme/app", { firstAt: "x", initial: B, pending: { sha: B, name: "release-2026-12-03", day: "2026-12-03" }, notices: [] });
    process.env.FAKE_GH_TAGS = JSON.stringify({ "release-2026-12-03": B });
    await check();
    expect(readTagRelease("acme/app", B)).toMatchObject({ state: "wait", first: true, unknownAt: true });
    writeTagState("acme/app", { firstAt: "x", pending: { sha: C, name: "release-2026-12-04", day: "2026-12-04", pr: 8 }, notices: [] });
    process.env.FAKE_GH_TAGS = JSON.stringify({ "release-2026-12-04": C });
    merged(pr(8, C));
    await check();
    const rec = readTagRelease("acme/app", C);
    expect(rec).toMatchObject({ state: "wait", at: "2026-12-02T23:30:00.000Z" });
    expect(rec?.unknownAt).toBeUndefined();
  });

  it("a check given up during a call creates nothing more, and a second watcher waits its turn", async () => {
    started();
    merged(pr(1, B));
    const release = gh.hold("git/tags -X POST");
    let firstGiven = false;
    const stopped = expect(check({ alive: () => { if (firstGiven) throw new Error("this check was given up"); } })).rejects.toThrow("given up");
    await expect.poll(() => gh.ghLog().includes("git/tags -X POST"), { timeout: 10_000 }).toBe(true);
    const second = check();
    firstGiven = true;
    release();
    await stopped;
    await second;
    expect(tags()).toEqual(["release-2026-12-03"]);
    expect(gh.ghLog().match(/git\/refs -X POST/g)).toHaveLength(1);
  });

  it("without time left it does nothing and does not fail", async () => {
    await check({ budgetMs: 0 });
    expect(posts()).toBe(0);
    expect(readTagState("acme/app")).toBeUndefined();
  });

  it("tags more than ten missed releases in one check", async () => {
    started();
    merged(...Array.from({ length: 12 }, (_, i) => pr(i + 1, (i + 1).toString(16).repeat(40))));
    await check();
    expect(tags()).toHaveLength(12);
  });

  it("stops before GitHub on a bad name; the name's case does not matter; a mark is written once", async () => {
    await expect(check({ repo: "x" })).rejects.toThrow("not a GitHub repository name");
    expect(gh.ghLog()).toBe("");
    await check({ repo: "Acme/App" });
    await check();
    expect(tags()).toHaveLength(1);
    expect(markTagCommit("acme/app", A, "again")).toBe(false);
    expect(() => markTagCommit("acme/app", "nope", "")).toThrow("not a commit id");
  });

  describe("the watcher", () => {
    const watcher = () => {
      const config = ConfigSchema.parse({ protected_branches: [], concurrency: 1 });
      const scheduler = new Scheduler({ runsDir: join(gh.tmp, "runs"), config: () => config, claudeBin });
      scheduler.drain();
      return new Watcher(WatcherSchema.parse({ id: "rel", github_repo: "acme/app", source: "schedule", every: "7d", task: "x", flow: "chore" }), {
        scheduler, runsDir: join(gh.tmp, "runs"), repo: gh.tmp, log: () => undefined,
      });
    };

    it("tags on a tick and says so", async () => {
      const w = watcher();
      await w.tick();
      expect(w.status.lastError).toBeUndefined();
      expect(tags()).toHaveLength(1);
      expect(w.status.lastActions.join("\n")).toContain("first release tag release-");
    });

    it("shows a problem once and the check does not fail", async () => {
      delete process.env.FAKE_GH_MAIN_SHA;
      const w = watcher();
      await w.tick();
      await w.tick();
      expect(w.status.lastError).toBeUndefined();
      expect(w.status.lastActions.filter((a) => a.includes("release tags:"))).toHaveLength(1);
    });
  });
});
