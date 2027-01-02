import { existsSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  codePlatformProblem,
  disposeCodePlatforms,
  readCodePlatform,
  supplyCodePlatform,
  suppliedCodePlatform,
  type CodePlatform,
  type CodePlatformHandle,
} from "../src/code-platforms/contract.js";
import { codePlatformContract } from "../src/code-platforms/contract-suite.js";
import { RELEASE_FUNCTIONS, type CodePlatformReleases } from "../src/code-platforms/releases.js";
import { ContractFailure } from "../src/work-sources/contract-suite.js";
import { fakeCodePlatform, fakeHeadSha } from "./fixtures/fake-code-platform.js";

type Rel = NonNullable<CodePlatformHandle["releases"]>;
const MARKER = "SECRET-MARKER";
const COMMIT = "a".repeat(40);
/** A value the guard must refuse: the one place a deliberately wrong value is passed on purpose. */
const wrong = <T>(v: unknown): T => v as T;

afterEach(() => {
  vi.useRealTimers();
  disposeCodePlatforms("test");
});

/** A valid release answer. */
const rel = (over: Record<string, unknown> = {}) => ({ id: "r1", tag: "v1", draft: true, prerelease: false, body: "", assets: [], ...over });

/** Checks and supplies `platform` the way the loader does; answers the handle's releases and the reports. */
function supply(platform: CodePlatform) {
  disposeCodePlatforms("test"); // a name is taken once: each supply starts clean
  const reports: string[] = [];
  const read = readCodePlatform(platform);
  if ("problem" in read) throw new Error(read.problem);
  supplyCodePlatform({ owner: "test", plugin: "p1", platform: read.platform, report: (x) => void reports.push(x) });
  const handle = suppliedCodePlatform(platform.name)!;
  return { handle, releases: handle.releases as Rel, reports };
}
/** A fake platform whose release function `fn` answers `value` (or runs `value` when it is a function). */
function patched(fn: string, value: unknown) {
  const f = fakeCodePlatform({ releases: true });
  const answer = typeof value === "function" ? value : () => value;
  const releases = { ...f.platform.releases, [fn]: answer } as unknown as CodePlatformReleases;
  return { f, ...supply({ ...f.platform, releases }) };
}
const rejection = async (p: Promise<unknown>): Promise<Error> => {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a rejection");
};

describe("releasesProblem through codePlatformProblem and readCodePlatform", () => {
  const f = fakeCodePlatform({ releases: true });
  const full = f.platform;
  it("accepts a full group and no group", () => {
    expect(codePlatformProblem(full)).toBeUndefined();
    expect(codePlatformProblem(fakeCodePlatform().platform)).toBeUndefined();
    expect(readCodePlatform(full)).toHaveProperty("platform");
  });
  it("refuses a group that is not an object, is empty or lacks a function, with fixed texts", () => {
    const group = full.releases as unknown as Record<string, unknown>;
    const { publish: _publish, ...withoutPublish } = group;
    expect(codePlatformProblem({ ...full, releases: 5 })).toBe("releases must be an object");
    expect(codePlatformProblem({ ...full, releases: {} })).toBe("releases.list() is missing");
    expect(codePlatformProblem({ ...full, releases: withoutPublish })).toBe("releases.publish() is missing");
    expect(codePlatformProblem({ ...full, releases: { ...group, list: "x" } })).toBe("releases.list must be a function");
    for (const releases of [5, {}, withoutPublish, { ...group, list: "x" }]) {
      const read = readCodePlatform({ ...full, releases });
      expect(read).toEqual({ problem: codePlatformProblem({ ...full, releases }) });
    }
  });
  it("says a group that cannot be read could not be read, in fixed words", () => {
    const releases = new Proxy({}, { get: () => { throw new Error(MARKER); } });
    const read = readCodePlatform({ ...full, releases });
    expect(read).toEqual({ problem: "the releases group could not be read" });
    expect(codePlatformProblem({ ...full, releases })).toBe("the releases group could not be read");
  });
  it("reads each function once: a getter that changes later has no effect", async () => {
    let reads = 0;
    const group = full.releases as unknown as Record<string, unknown>;
    const releases = { ...group, get list() { reads++; return reads === 1 ? group.list : () => { throw new Error("changed"); }; } };
    const { releases: handle } = supply({ ...full, releases: releases as unknown as CodePlatformReleases });
    expect(await handle.list("o/r")).toEqual([]);
    expect(await handle.list("o/r")).toEqual([]);
    expect(reads).toBe(1);
  });
  it("calls a class-based group with this set to the group", async () => {
    class Group {
      readonly seen: string[] = [];
      list() { this.seen.push("list"); return []; }
      get() { return null; }
      latest() { return null; }
      createDraft() { return rel(); }
      updateNotes() { return undefined; }
      publish() { return rel({ draft: false }); }
      remove() { return undefined; }
      uploadAsset() { return { id: "a1", name: "x.txt" }; }
      removeAsset() { return undefined; }
      tagRef() { return null; }
      createTag() { return { name: "v1", commit: COMMIT }; }
    }
    const group = new Group();
    const { releases } = supply({ ...full, releases: group as unknown as CodePlatformReleases });
    await releases.list("o/r");
    expect(group.seen).toEqual(["list"]);
  });
});

describe("the handle", () => {
  it("has no releases without the group, and the other functions work", async () => {
    const f = fakeCodePlatform();
    const { handle } = supply(f.platform);
    expect(handle.releases).toBeUndefined();
    expect("releases" in handle).toBe(false);
    const opened = await handle.openChange({ repo: "o/r", head: "feature/x", base: "main", title: "T", body: "B" });
    expect(opened.id).toBe(1);
  });
  it("mixed version: a platform that only has the keys from before #2203 loads and works", async () => {
    const f = fakeCodePlatform();
    const { releases: _none, ...old } = f.platform;
    expect(Object.keys(old)).not.toContain("releases");
    const { handle } = supply(old as CodePlatform);
    expect(await handle.comment("o/r", (await handle.openChange({ repo: "o/r", head: "feature/x", base: "main", title: "T", body: "B" })).id, "hi")).toBe("n1");
    expect(handle.findChange).toBeDefined();
  });
  it("lists the eleven functions", () => {
    expect([...RELEASE_FUNCTIONS]).toHaveLength(11);
    const { releases } = supply(fakeCodePlatform({ releases: true }).platform);
    expect(Object.keys(releases).sort((a, b) => a.localeCompare(b))).toEqual([...RELEASE_FUNCTIONS].sort((a, b) => a.localeCompare(b)));
  });
  it("works through the fake group, a 300-character tag and rel+1/x included", async () => {
    const f = fakeCodePlatform({ releases: true });
    const { releases } = supply(f.platform);
    for (const tag of ["rel+1/x", "t".repeat(300)]) {
      const made = await releases.createDraft("o/r", { tag, body: "notes", prerelease: false, commit: COMMIT });
      expect(made).toMatchObject({ tag, draft: true });
      expect((await releases.publish("o/r", made.id)).draft).toBe(false);
    }
    expect((await releases.latest("o/r"))?.tag).toBe("t".repeat(300));
    expect(await releases.get("o/r", "nope")).toBeNull();
    expect(await releases.tagRef("o/r", "nope")).toBeNull();
  });
});

describe("argument refusals: the plugin is not called", () => {
  const cases: [string, (r: Rel) => Promise<unknown>][] = [
    ["a repository", (r) => r.list("nope")],
    ["a tag starting with a dash", (r) => r.createDraft("o/r", { tag: "-x", body: "", prerelease: false })],
    ["a tag with two dots", (r) => r.createDraft("o/r", { tag: "a..b", body: "", prerelease: false })],
    ["a tag with a space", (r) => r.createDraft("o/r", { tag: "a b", body: "", prerelease: false })],
    ["a tag that is empty", (r) => r.tagRef("o/r", "")],
    ["a prerelease that is not a boolean", (r) => r.createDraft("o/r", wrong({ tag: "v1", body: "", prerelease: "yes" }))],
    ["a release that is not an object", (r) => r.createDraft("o/r", wrong(null))],
    ["a commit that is not hex", (r) => r.createDraft("o/r", { tag: "v1", body: "", prerelease: false, commit: "XYZ" })],
    ["an empty release id", (r) => r.get("o/r", "")],
    ["an empty release id to publish", (r) => r.publish("o/r", "")],
    ["notes that are not text", (r) => r.updateNotes("o/r", "r1", wrong(5))],
    ["an asset name starting with a dot", (r) => r.uploadAsset("o/r", "r1", { name: ".x", file: "/tmp/x" })],
    ["an asset name with a space", (r) => r.uploadAsset("o/r", "r1", { name: "a b", file: "/tmp/x" })],
    ["a relative file", (r) => r.uploadAsset("o/r", "r1", { name: "x.txt", file: "rel/x" })],
    ["a file with a NUL", (r) => r.uploadAsset("o/r", "r1", { name: "x.txt", file: "/tmp/a\u0000b" })],
    ["a file path of 4097 characters", (r) => r.uploadAsset("o/r", "r1", { name: "x.txt", file: `/${"a".repeat(4096)}` })],
    ["an empty asset id", (r) => r.removeAsset("o/r", "r1", "")],
    ["a tag with a bad commit", (r) => r.createTag("o/r", { name: "v1", commit: "XYZ", message: "m" })],
    ["an empty tag message", (r) => r.createTag("o/r", { name: "v1", commit: COMMIT, message: "" })],
    ["a tag that is not an object", (r) => r.createTag("o/r", wrong(5))],
  ];
  for (const [name, call] of cases) {
    it(`refuses ${name}`, async () => {
      const f = fakeCodePlatform({ releases: true });
      const { releases } = supply(f.platform);
      const e = await rejection(call(releases));
      expect(e.message).toMatch(/^code platform "fake": releases\.\w+\(\) got .* that is not valid$/);
      expect(f.calls).toEqual([]);
    });
  }
  it("a getter that throws is a bad argument", async () => {
    const f = fakeCodePlatform({ releases: true });
    const { releases } = supply(f.platform);
    const file = { name: "x.txt", get file(): string { throw new Error(MARKER); } };
    const e = await rejection(releases.uploadAsset("o/r", "r1", file));
    expect(e.message).not.toContain(MARKER);
    expect(f.calls).toEqual([]);
  });
});

describe("answer refusals: a fixed text, and the content never shows", () => {
  const sameList = Array.from({ length: 1001 }, (_, i) => rel({ id: `r${i}` }));
  const table: [string, (r: Rel) => Promise<unknown>, [string, unknown][]][] = [
    ["list", (r) => r.list("o/r"), [["a wrong shape", { id: 5, m: MARKER }], ["a bad entry", [{ m: MARKER }]], ["duplicate ids", [rel(), rel()]], ["1001 releases", sameList], ["a hole", [, rel()]]]],
    ["get", (r) => r.get("o/r", "r1"), [["a wrong shape", { m: MARKER }], ["another id", rel({ id: "r2", body: MARKER })]]],
    ["latest", (r) => r.latest("o/r"), [["text", MARKER], ["a bad asset", rel({ assets: [{ id: "a", name: ".x", m: MARKER }] })], ["duplicate assets", rel({ assets: [{ id: "a", name: "x" }, { id: "a", name: "y" }] })]]],
    ["createDraft", (r) => r.createDraft("o/r", { tag: "v1", body: "", prerelease: false }), [["draft false", rel({ draft: false, body: MARKER })], ["another tag", rel({ tag: "v2", body: MARKER })], ["a wrong shape", { m: MARKER }]]],
    ["updateNotes", (r) => r.updateNotes("o/r", "r1", "n"), [["a value", MARKER], ["an object", { m: MARKER }]]],
    ["publish", (r) => r.publish("o/r", "r1"), [["another id", rel({ id: "r2", draft: false, body: MARKER })], ["a draft", rel({ draft: true, body: MARKER })], ["a wrong shape", { m: MARKER }]]],
    ["remove", (r) => r.remove("o/r", "r1"), [["a value", MARKER], ["null", null]]],
    ["uploadAsset", (r) => r.uploadAsset("o/r", "r1", { name: "x.txt", file: "/tmp/x" }), [["another name", { id: "a1", name: "y.txt", m: MARKER }], ["a wrong shape", { m: MARKER }]]],
    ["removeAsset", (r) => r.removeAsset("o/r", "r1", "a1"), [["a value", { m: MARKER }]]],
    ["tagRef", (r) => r.tagRef("o/r", "v1"), [["a bad commit", { name: "v1", commit: "XYZ", m: MARKER }], ["another name", { name: "v2", commit: COMMIT }]]],
    ["createTag", (r) => r.createTag("o/r", { name: "v1", commit: COMMIT, message: "m" }), [["another commit", { name: "v1", commit: "b".repeat(40), m: MARKER }], ["another name", { name: "v2", commit: COMMIT }]]],
  ];
  for (const [fn, call, answers] of table) {
    for (const [label, value] of answers) {
      it(`${fn}() with ${label} fails with the fixed text`, async () => {
        const { releases, reports } = patched(fn, value);
        const e = await rejection(call(releases));
        const fixed = `code platform "fake": releases.${fn}() gave an answer that is not valid`;
        expect(e.message).toBe(fixed);
        expect(reports).toEqual([fixed]);
        expect(JSON.stringify([e.message, reports, String(e.stack ?? "").split("\n")[0]])).not.toContain(MARKER);
      });
    }
  }
  it("latest() answering a draft fails with the fixed text (C2)", async () => {
    const { releases, reports } = patched("latest", rel({ body: MARKER }));
    const e = await rejection(releases.latest("o/r"));
    expect(e.message).toBe('code platform "fake": releases.latest() gave an answer that is not valid');
    expect(reports).toEqual([e.message]);
    expect(e.message).not.toContain(MARKER);
  });
  it("the contract case for latest fails when latest answers a draft (C2)", async () => {
    const f = fakeCodePlatform({ releases: true });
    const base = f.platform.releases!;
    // latest answers the draft itself: the guard refuses it, so the case fails at the call, and the release check is the second line of defence
    const releases: CodePlatformReleases = { ...base, latest: async (repo, sig) => ({ ...(await base.latest(repo, sig))!, draft: true }) };
    const subject = () => ({ platform: { ...f.platform, releases }, repo: "o/r", head: "feature/x", base: "main", missing: 99, headCommit: fakeHeadSha(1), releaseTag: "v1.0.0" });
    f.branch("o/r", "main", "c".repeat(40));
    f.branch("o/r", "feature/x", fakeHeadSha(1));
    const c = codePlatformContract(subject).find((x) => x.name === "publishes a draft, and latest answers it")!;
    const e = await rejection(c.run());
    expect(e).toBeInstanceOf(ContractFailure);
    expect(e.message).toMatch(/releases\.latest\(|releases\.publish\(/);
  });
  it("accepts null from get, latest and tagRef", async () => {
    expect(await patched("get", null).releases.get("o/r", "r1")).toBeNull();
    expect(await patched("latest", null).releases.latest("o/r")).toBeNull();
    expect(await patched("tagRef", null).releases.tagRef("o/r", "v1")).toBeNull();
  });
  it("accepts nothing from updateNotes, remove and removeAsset", async () => {
    await expect(patched("updateNotes", undefined).releases.updateNotes("o/r", "r1", "n")).resolves.toBeUndefined();
    await expect(patched("remove", undefined).releases.remove("o/r", "r1")).resolves.toBeUndefined();
    await expect(patched("removeAsset", undefined).releases.removeAsset("o/r", "r1", "a1")).resolves.toBeUndefined();
  });
  it("accepts a commit that is an abbreviation of the asked one", async () => {
    const { releases } = patched("createTag", { name: "v1", commit: COMMIT.slice(0, 12) });
    expect((await releases.createTag("o/r", { name: "v1", commit: COMMIT, message: "m" })).commit).toBe(COMMIT.slice(0, 12));
  });
  it("refuses a list of 1001 without reading any entry", async () => {
    let reads = 0;
    const list = Array.from({ length: 1001 }, () => rel());
    Object.defineProperty(list, 0, { get: () => (reads++, rel()) });
    const { releases } = patched("list", list);
    await rejection(releases.list("o/r"));
    expect(reads).toBe(0);
  });
});

describe("failures, deadlines and cancel", () => {
  it("reports a throw as 'failed', without the text", async () => {
    const { releases, reports } = patched("list", () => {
      throw new Error(MARKER);
    });
    const e = await rejection(releases.list("o/r"));
    expect(e.message).toBe('code platform "fake": releases.list() failed');
    expect(JSON.stringify([e.message, reports])).not.toContain(MARKER);
  });
  it("uploadAsset waits 10 minutes; get times out at 30 seconds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const never = () => new Promise<never>(() => undefined);
    const up = patched("uploadAsset", never).releases;
    let settled = false;
    const p = rejection(up.uploadAsset("o/r", "r1", { name: "x.txt", file: "/tmp/x" })).finally(() => void (settled = true));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(570_000);
    expect((await p).message).toContain("releases.uploadAsset() did not answer within");
    disposeCodePlatforms("test");
    const get = patched("get", never).releases;
    const g = rejection(get.get("o/r", "r1"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await g).message).toContain("releases.get() did not answer within");
  });
  it("a caller's shorter deadline applies to uploadAsset too", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const up = patched("uploadAsset", () => new Promise<never>(() => undefined)).releases;
    const p = rejection(up.uploadAsset("o/r", "r1", { name: "x.txt", file: "/tmp/x" }, { timeoutMs: 1000 }));
    await vi.advanceTimersByTimeAsync(1000);
    expect((await p).message).toContain("did not answer within");
  });
  it("a disposed handle refuses every call", async () => {
    const f = fakeCodePlatform({ releases: true });
    const { releases } = supply(f.platform);
    disposeCodePlatforms("test");
    const calls: ((r: Rel) => Promise<unknown>)[] = [
      (r) => r.list("o/r"),
      (r) => r.get("o/r", "r1"),
      (r) => r.latest("o/r"),
      (r) => r.createDraft("o/r", { tag: "v1", body: "", prerelease: false }),
      (r) => r.updateNotes("o/r", "r1", "n"),
      (r) => r.publish("o/r", "r1"),
      (r) => r.remove("o/r", "r1"),
      (r) => r.uploadAsset("o/r", "r1", { name: "x.txt", file: "/tmp/x" }),
      (r) => r.removeAsset("o/r", "r1", "a1"),
      (r) => r.tagRef("o/r", "v1"),
      (r) => r.createTag("o/r", { name: "v1", commit: COMMIT, message: "m" }),
    ];
    expect(calls).toHaveLength(RELEASE_FUNCTIONS.length);
    for (const call of calls) expect((await rejection(call(releases))).message).toContain("is no longer supplied");
    expect(f.calls).toEqual([]);
  });
  it("a cancelled signal cancels the call, before and during", async () => {
    const before = new AbortController();
    before.abort();
    const f = fakeCodePlatform({ releases: true });
    const { releases } = supply(f.platform);
    expect((await rejection(releases.list("o/r", { signal: before.signal }))).message).toContain("was not called because the run was cancelled");
    expect(f.calls).toEqual([]);
    disposeCodePlatforms("test");
    const during = new AbortController();
    const slow = patched("get", () => new Promise<never>(() => undefined)).releases;
    const p = rejection(slow.get("o/r", "r1", { signal: during.signal }));
    during.abort();
    expect((await p).message).toContain("releases.get() was cancelled");
  });
});

describe("the contract suite and the releases group", () => {
  const subject = (f: ReturnType<typeof fakeCodePlatform>, over: Record<string, unknown> = {}, platform: CodePlatform = f.platform) => {
    f.setChecks("o/r", "feature/x", [{ name: "build", state: "success" }]);
    f.branch("o/r", "main", "c".repeat(40));
    f.branch("o/r", "feature/x", fakeHeadSha(1));
    return { platform, repo: "o/r", head: "feature/x", base: "main", missing: 99, headCommit: fakeHeadSha(1), releaseTag: "v1.0.0", ...over };
  };
  it("has 21 cases, and all pass against a fake with the group", async () => {
    const cases = codePlatformContract(() => subject(fakeCodePlatform({ releases: true })));
    expect(cases).toHaveLength(21);
    for (const c of cases) await expect(c.run()).resolves.toBeUndefined();
  });
  it("passes the six release cases without any releases call when the platform has no group", async () => {
    const f = fakeCodePlatform();
    const cases = codePlatformContract(() => subject(f)).slice(15);
    expect(cases).toHaveLength(6);
    for (const c of cases) await expect(c.run()).resolves.toBeUndefined();
    expect(f.calls.filter((c) => c.startsWith("releases."))).toEqual([]);
    expect(f.calls).toEqual([]);
  });
  it("fails a publish that leaves a draft, naming releases.publish(", async () => {
    const f = fakeCodePlatform({ releases: true });
    const base = f.platform.releases!;
    const releases: CodePlatformReleases = { ...base, publish: async (repo, id, sig) => ({ ...(await base.publish(repo, id, sig)), draft: true }) };
    const c = codePlatformContract(() => subject(f, {}, { ...f.platform, releases })).find((x) => x.name === "publishes a draft, and latest answers it")!;
    const e = await rejection(c.run());
    expect(e).toBeInstanceOf(ContractFailure);
    expect(e.message).toMatch(/releases\.publish\(/);
  });
  it("fails a malformed group with its fixed text", async () => {
    const f = fakeCodePlatform({ releases: true });
    const { publish: _publish, ...rest } = f.platform.releases!;
    const c = codePlatformContract(() => subject(f, {}, { ...f.platform, releases: rest as unknown as CodePlatformReleases }))[15]!;
    expect((await rejection(c.run())).message).toContain("releases.publish() is missing");
  });
  it("fails a subject with a group but no valid releaseTag or no headCommit", async () => {
    const run = (over: Record<string, unknown>) => rejection(codePlatformContract(() => subject(fakeCodePlatform({ releases: true }), over))[1]!.run());
    expect((await run({ releaseTag: undefined })).message).toContain("the subject is not valid: releaseTag");
    expect((await run({ releaseTag: "a b" })).message).toContain("the subject is not valid: releaseTag");
    expect((await run({ headCommit: undefined })).message).toContain("the subject is not valid: headCommit");
  });
  it("removes the temporary upload file after the upload case, also when it fails", async () => {
    const f = fakeCodePlatform({ releases: true });
    const name = "uploads a file to a draft and removes it";
    await codePlatformContract(() => subject(f)).find((x) => x.name === name)!.run();
    expect(f.uploads).toHaveLength(1);
    expect(existsSync(f.uploads[0]!)).toBe(false);
    const g = fakeCodePlatform({ releases: true });
    const base = g.platform.releases!;
    const releases: CodePlatformReleases = { ...base, removeAsset: () => { throw new Error("nope"); } };
    await rejection(codePlatformContract(() => subject(g, {}, { ...g.platform, releases })).find((x) => x.name === name)!.run());
    expect(g.uploads).toHaveLength(1);
    expect(existsSync(g.uploads[0]!)).toBe(false);
  });
});
