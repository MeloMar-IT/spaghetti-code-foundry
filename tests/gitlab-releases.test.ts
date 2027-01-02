import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGitlabClient } from "../plugins/gitlab/gitlab-client.js";
import { createGitlabPlatform } from "../plugins/gitlab/gitlab-platform.js";
import { DRAFT_RELEASED_AT, MAX_UPLOAD_BYTES, createGitlabReleases, packageVersion, readUpload } from "../plugins/gitlab/gitlab-releases.js";
import { disposeCodePlatforms, readCodePlatform, supplyCodePlatform, suppliedCodePlatform, type CodePlatform } from "../src/code-platforms/contract.js";
import { fakeGitlab, sha, type FakeRelease } from "./fixtures/fake-gitlab.js";

const ORIGIN = "https://gitlab.example.invalid";
const TOKEN = "placeholder-credential-0001";
const PROJECT = "group/sub/app";
const ENCODED = "group%2Fsub%2Fapp";
const signal = () => new AbortController().signal;
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  disposeCodePlatforms("test");
});
const tmpFile = (content: string | Buffer, name = "a.txt"): string => {
  const d = mkdtempSync(join(tmpdir(), "scf-gl-rel-"));
  dirs.push(d);
  const f = join(d, name);
  writeFileSync(f, content);
  return f;
};
/** The package file name of an upload, as the plugin makes it: the hash of the asset name, a NUL and the bytes. */
const contentName = (name: string, bytes: Buffer | string) => createHash("sha256").update(name, "utf8").update(Buffer.from([0])).update(bytes).digest("hex").slice(0, 32);

function setup(o: { releases?: FakeRelease[]; loseWriteResponse?: boolean } = {}, fs?: Parameters<typeof createGitlabReleases>[1]) {
  const fake = fakeGitlab({ origin: ORIGIN, token: TOKEN, project: PROJECT, branches: { main: sha(1), "feature/x": sha(2) }, ...o });
  const client = createGitlabClient({ origin: ORIGIN }, { token: () => TOKEN, fetch: fake.fetch });
  return { fake, client, r: createGitlabReleases(client, fs) };
}
const published = (tag: string, at: string): FakeRelease => ({ tag_name: tag, description: "", released_at: at, created_at: at, links: [] });
const reasonOf = async (p: Promise<unknown>): Promise<Error> => {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a failure");
};
const draftOf = (r: ReturnType<typeof setup>["r"], tag = "v1.2.3") => r.createDraft(PROJECT, { tag, body: "notes", prerelease: false, commit: sha(2) }, signal());

describe("createDraft", () => {
  it("sends the far-future released_at and the commit as ref, and answers a draft", async () => {
    const { fake, r } = setup();
    const made = await draftOf(r);
    const post = fake.requests.find((x) => x.method === "POST")!;
    expect(post.pathname).toBe(`/api/v4/projects/${ENCODED}/releases`);
    expect(post.body).toEqual({ tag_name: "v1.2.3", ref: sha(2), description: "notes", released_at: DRAFT_RELEASED_AT });
    expect(made).toMatchObject({ id: "v1.2.3", tag: "v1.2.3", draft: true, prerelease: false, body: "notes", assets: [] });
  });
  it("without a commit tags the default branch of the project", async () => {
    const { fake, r } = setup();
    await r.createDraft(PROJECT, { tag: "v1", body: "", prerelease: false }, signal());
    expect(fake.requests.map((x) => `${x.method} ${x.pathname}`)).toEqual([`GET /api/v4/projects/${ENCODED}`, `POST /api/v4/projects/${ENCODED}/releases`]);
    expect(fake.tags.get("v1")?.commit).toBe(sha(1));
  });
  it("refuses a pre-release before any request", async () => {
    const { fake, r } = setup();
    expect((await reasonOf(r.createDraft(PROJECT, { tag: "v1", body: "", prerelease: true }, signal()))).message).toContain("no pre-releases");
    expect(fake.requests).toEqual([]);
  });
  it("sends a tag of 300 characters in full, and the draft, upload and publish all go through", async () => {
    const { fake, r } = setup();
    const tag = `v${"x".repeat(299)}`;
    const made = await draftOf(r, tag);
    expect(made.id).toHaveLength(300);
    const file = tmpFile("bytes");
    const asset = await r.uploadAsset(PROJECT, made.id, { name: "a.txt", file }, signal());
    expect(asset.name).toBe("a.txt");
    expect((await r.publish(PROJECT, made.id, signal())).draft).toBe(false);
    expect(fake.releases[0]!.tag_name).toBe(tag);
    const put = fake.requests.find((x) => x.method === "PUT" && x.pathname.includes("/packages/"))!;
    expect(put.pathname).toMatch(new RegExp(`/packages/generic/scf-release-files/sha256-[0-9a-f]{32}/${contentName("a.txt", "bytes")}$`));
  });
  it("a malformed answer fails with the fixed text", async () => {
    const { fake, r } = setup();
    fake.override("/releases", { tag_name: 5, note: "SECRET-MARKER" });
    const e = await reasonOf(draftOf(r));
    expect(e.message).toBe("GitLab gave an answer that is not valid");
  });
});

describe("list, get and latest", () => {
  it("maps upcoming releases to drafts and a null description to an empty text", async () => {
    const { r } = setup({ releases: [published("v1", "2026-01-01T00:00:00.000Z"), published("v2", DRAFT_RELEASED_AT)] });
    const all = await r.list(PROJECT, signal());
    expect(all.map((x) => [x.id, x.draft, x.body])).toEqual([["v2", true, ""], ["v1", false, ""]]);
  });
  it("refuses 1001 releases", async () => {
    const releases = Array.from({ length: 1001 }, (_, i) => published(`v${i}`, "2026-01-01T00:00:00.000Z"));
    const { r } = setup({ releases });
    expect((await reasonOf(r.list(PROJECT, signal()))).message).toBe("GitLab has too many releases");
  });
  it("latest skips upcoming releases, and answers null when there are none", async () => {
    const { r } = setup({ releases: [published("v1", "2026-01-01T00:00:00.000Z"), published("v2", "2026-02-01T00:00:00.000Z"), published("v3", DRAFT_RELEASED_AT)] });
    expect((await r.latest(PROJECT, signal()))?.id).toBe("v2");
    const none = setup({ releases: [published("v3", DRAFT_RELEASED_AT)] });
    expect(await none.r.latest(PROJECT, signal())).toBeNull();
    expect(await setup().r.latest(PROJECT, signal())).toBeNull();
  });
  it("get answers null on a 404 and throws on a 401", async () => {
    const { fake, r } = setup({ releases: [published("v1", "2026-01-01T00:00:00.000Z")] });
    expect((await r.get(PROJECT, "v1", signal()))?.id).toBe("v1");
    expect(await r.get(PROJECT, "nope", signal())).toBeNull();
    fake.failNext(401);
    expect((await reasonOf(r.get(PROJECT, "v1", signal()))).message).toBe("GitLab answered 401");
  });
  it("encodes a tag with a slash and a plus in the path", async () => {
    const { fake, r } = setup({ releases: [published("rel+1/x", "2026-01-01T00:00:00.000Z")] });
    expect((await r.get(PROJECT, "rel+1/x", signal()))?.tag).toBe("rel+1/x");
    expect(fake.requests[0]!.pathname).toBe(`/api/v4/projects/${ENCODED}/releases/rel%2B1%2Fx`);
  });
});

describe("publish and updateNotes", () => {
  it("publish sends released_at as the current time", async () => {
    const { fake, r } = setup();
    await draftOf(r);
    const before = Date.now();
    const out = await r.publish(PROJECT, "v1.2.3", signal());
    const put = fake.requests.find((x) => x.method === "PUT")!;
    const at = Date.parse((put.body as { released_at: string }).released_at);
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());
    expect(out.draft).toBe(false);
  });
  it("publish of a published release sends no PUT, and of a missing one fails", async () => {
    const { fake, r } = setup({ releases: [published("v1", "2026-01-01T00:00:00.000Z")] });
    expect((await r.publish(PROJECT, "v1", signal())).draft).toBe(false);
    expect(fake.requests.filter((x) => x.method === "PUT")).toEqual([]);
    expect((await reasonOf(r.publish(PROJECT, "nope", signal()))).message).toBe("GitLab has no such release");
  });
  it("updateNotes sends the description", async () => {
    const { fake, r } = setup({ releases: [published("v1", "2026-01-01T00:00:00.000Z")] });
    await r.updateNotes(PROJECT, "v1", "new", signal());
    expect(fake.releases[0]!.description).toBe("new");
  });
  it("a lost write answer fails with the unknown outcome, and the write was sent once", async () => {
    const { fake, r } = setup({ releases: [published("v1", DRAFT_RELEASED_AT)], loseWriteResponse: true });
    const e = await reasonOf(r.publish(PROJECT, "v1", signal()));
    expect(e.message).toContain("write outcome unknown");
    expect(fake.requests.filter((x) => x.method === "PUT")).toHaveLength(1);
  });
});

describe("uploadAsset", () => {
  it("packageVersion keeps a package-safe tag and hashes any other", () => {
    expect(packageVersion("v1.2.3")).toBe("v1.2.3");
    expect(packageVersion("rel+1/x")).toMatch(/^sha256-[0-9a-f]{32}$/);
    expect(packageVersion("a".repeat(256))).toMatch(/^sha256-[0-9a-f]{32}$/);
    expect(packageVersion("a".repeat(255))).toBe("a".repeat(255));
    expect(packageVersion("v1..2")).toMatch(/^sha256-/);
  });
  it("puts the bytes at a content-addressed path, then links that path", async () => {
    const { fake, r } = setup();
    await draftOf(r);
    const file = tmpFile("hello");
    const asset = await r.uploadAsset(PROJECT, "v1.2.3", { name: "hello.txt", file }, signal());
    const path = `/api/v4/projects/${ENCODED}/packages/generic/scf-release-files/v1.2.3/${contentName("hello.txt", "hello")}`;
    const put = fake.requests.find((x) => x.method === "PUT")!;
    expect(put.pathname).toBe(path);
    expect(put.headers["content-type"]).toBe("application/octet-stream");
    expect(Buffer.from(put.bytes!).toString()).toBe("hello");
    const link = fake.requests.filter((x) => x.method === "POST").at(-1)!;
    expect(link.pathname).toBe(`/api/v4/projects/${ENCODED}/releases/v1.2.3/assets/links`);
    expect(link.body).toEqual({ name: "hello.txt", url: `${ORIGIN}${path}`, link_type: "package" });
    expect(asset).toEqual({ id: "1", name: "hello.txt", url: `${ORIGIN}${path}`, size: 5 });
    expect(JSON.stringify(fake.requests.map((x) => x.body))).not.toContain(TOKEN);
  });
  it("two uploads of one name with different bytes go to different paths, and each link serves its own bytes", async () => {
    const { fake, r } = setup();
    await draftOf(r);
    const one = await r.uploadAsset(PROJECT, "v1.2.3", { name: "a.txt", file: tmpFile("one") }, signal());
    await r.removeAsset(PROJECT, "v1.2.3", one.id, signal());
    const two = await r.uploadAsset(PROJECT, "v1.2.3", { name: "a.txt", file: tmpFile("two") }, signal());
    expect(one.url).not.toBe(two.url);
    expect(Buffer.from(fake.bytesAt(one.url!)!).toString()).toBe("one");
    expect(Buffer.from(fake.bytesAt(two.url!)!).toString()).toBe("two");
  });
  it("a rerun after a failed link request writes the same bytes to the same path and links them", async () => {
    const { fake, r } = setup();
    await draftOf(r);
    const file = tmpFile("again");
    fake.failOnce("POST", "/assets/links", 500);
    expect((await reasonOf(r.uploadAsset(PROJECT, "v1.2.3", { name: "a.txt", file }, signal()))).message).toBe("GitLab answered 500");
    expect(fake.releases[0]!.links).toEqual([]);
    const asset = await r.uploadAsset(PROJECT, "v1.2.3", { name: "a.txt", file }, signal());
    const puts = fake.requests.filter((x) => x.method === "PUT" && x.pathname.includes("/packages/"));
    expect(puts).toHaveLength(2);
    expect(puts[0]!.pathname).toBe(puts[1]!.pathname);
    expect(Buffer.from(puts[0]!.bytes!)).toEqual(Buffer.from(puts[1]!.bytes!));
    expect(fake.releases[0]!.links).toHaveLength(1);
    expect(Buffer.from(fake.bytesAt(asset.url!)!).toString()).toBe("again");
  });
  it("identical bytes under two names get two link URLs, both unique and both linked (C1)", async () => {
    const { fake, r } = setup();
    await draftOf(r);
    const a = await r.uploadAsset(PROJECT, "v1.2.3", { name: "a.txt", file: tmpFile("same") }, signal());
    const b = await r.uploadAsset(PROJECT, "v1.2.3", { name: "b.txt", file: tmpFile("same") }, signal());
    expect(a.url).not.toBe(b.url);
    expect(fake.releases[0]!.links.map((l) => l.name)).toEqual(["a.txt", "b.txt"]);
    expect(Buffer.from(fake.bytesAt(a.url!)!).toString()).toBe("same");
    expect(Buffer.from(fake.bytesAt(b.url!)!).toString()).toBe("same");
  });
  it("the fake refuses a second link with the same URL in one release", async () => {
    const { fake, r } = setup();
    await draftOf(r);
    const file = tmpFile("x");
    const a = await r.uploadAsset(PROJECT, "v1.2.3", { name: "a.txt", file }, signal());
    const res = await fake.fetch(`${ORIGIN}/api/v4/projects/${ENCODED}/releases/v1.2.3/assets/links`, { method: "POST", headers: { "private-token": TOKEN }, body: JSON.stringify({ name: "other.txt", url: a.url, link_type: "package" }) });
    expect(res.status).toBe(409);
    expect(fake.releases[0]!.links).toHaveLength(1);
  });
  it("refuses a release id or an asset id that is a dot or a dot-dot, with no request (S1)", async () => {
    const { fake, r } = setup({ releases: [published("v1", DRAFT_RELEASED_AT)] });
    for (const id of [".", ".."]) {
      expect((await reasonOf(r.remove(PROJECT, id, signal()))).message).toBe("the release id is not valid");
      expect((await reasonOf(r.get(PROJECT, id, signal()))).message).toBe("the release id is not valid");
      expect((await reasonOf(r.tagRef(PROJECT, id, signal()))).message).toBe("the tag is not valid");
    }
    expect(fake.requests).toEqual([]);
    expect(fake.releases).toHaveLength(1);
  });
  it("refuses a link name the release has already, before the upload", async () => {
    const { fake, r } = setup();
    await draftOf(r);
    await r.uploadAsset(PROJECT, "v1.2.3", { name: "a.txt", file: tmpFile("one") }, signal());
    const e = await reasonOf(r.uploadAsset(PROJECT, "v1.2.3", { name: "a.txt", file: tmpFile("two") }, signal()));
    expect(e.message).toBe("the release has a file of that name already");
    expect(fake.requests.filter((x) => x.method === "PUT" && x.pathname.includes("/packages/"))).toHaveLength(1);
  });
  it("fails for a release that is not there, after the file is read and before any write", async () => {
    const { fake, r } = setup();
    expect((await reasonOf(r.uploadAsset(PROJECT, "nope", { name: "a.txt", file: tmpFile("x") }, signal()))).message).toBe("GitLab has no such release");
    expect(fake.requests.filter((x) => x.method !== "GET")).toEqual([]);
  });
  it("a file that cannot be read is refused with no request", async () => {
    const { fake, r } = setup();
    const e = await reasonOf(r.uploadAsset(PROJECT, "v1", { name: "a.txt", file: "/no/such/scf-file" }, signal()));
    expect(e.message).toBe("the file cannot be read or is larger than 100 MiB");
    expect(e.message).not.toContain("scf-file");
    expect(fake.requests).toEqual([]);
  });
});

describe("readUpload", () => {
  const handleFs = (over: Record<string, unknown> = {}) => {
    const close = vi.fn(async () => undefined);
    const open = vi.fn(async (_p: string) => ({}));
    const fs = { open, fstat: async () => ({ isFile: () => true, size: 3 }), read: async (_h: unknown, buf: Buffer) => (buf.fill(1, 0, 3), { bytesRead: 0 }), close, ...over };
    return { fs: fs as unknown as Parameters<typeof readUpload>[1], close, open };
  };
  it("reads the bytes and closes the handle", async () => {
    let calls = 0;
    const { fs, close } = handleFs({ read: async (_h: unknown, buf: Buffer) => (calls++ === 0 ? (buf.write("abc"), { bytesRead: 3 }) : { bytesRead: 0 }) });
    const got = await readUpload("/x/secret-path", fs);
    expect(got.toString()).toBe("abc");
    expect(close).toHaveBeenCalledOnce();
  });
  it("refuses a file that is not a regular file (a FIFO), without reading, and closes the handle", async () => {
    const read = vi.fn();
    const { fs, close, open } = handleFs({ fstat: async () => ({ isFile: () => false, size: 0 }), read });
    const e = await reasonOf(readUpload("/x/secret-path", fs));
    expect(e.message).toBe("the file cannot be read or is larger than 100 MiB");
    expect(read).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledWith("/x/secret-path");
    expect(close).toHaveBeenCalledOnce();
  });
  it("refuses a file that grows past 100 MiB during the read", async () => {
    let total = 0;
    const { fs, close } = handleFs({
      fstat: async () => ({ isFile: () => true, size: 10 }),
      read: async (_h: unknown, _b: Buffer, _o: number, len: number) => ((total += len), { bytesRead: len }),
    });
    expect((await reasonOf(readUpload("/x/p", fs))).message).toContain("100 MiB");
    expect(total).toBe(MAX_UPLOAD_BYTES + 1);
    expect(close).toHaveBeenCalledOnce();
  });
  it("refuses a size over the cap at fstat", async () => {
    const { fs } = handleFs({ fstat: async () => ({ isFile: () => true, size: MAX_UPLOAD_BYTES + 1 }) });
    expect((await reasonOf(readUpload("/x/p", fs))).message).toContain("100 MiB");
  });
  it("aborts during the read and closes the handle", async () => {
    const c = new AbortController();
    const { fs, close } = handleFs({ read: async () => (c.abort(), { bytesRead: 1 }) });
    const e = await reasonOf(readUpload("/x/p", fs, c.signal));
    expect(e.name).toBe("AbortError");
    expect(close).toHaveBeenCalledOnce();
  });
  it("a read error gives a message without the path, and closes the handle", async () => {
    const { fs, close } = handleFs({ read: async () => { throw new Error("EIO /x/secret-path"); } });
    const e = await reasonOf(readUpload("/x/secret-path", fs));
    expect(e.message).not.toContain("secret-path");
    expect(close).toHaveBeenCalledOnce();
  });
  it("a close that fails changes nothing", async () => {
    let calls = 0;
    const { fs } = handleFs({ read: async (_h: unknown, buf: Buffer) => (calls++ === 0 ? (buf.write("a"), { bytesRead: 1 }) : { bytesRead: 0 }), close: async () => { throw new Error("EBADF"); } });
    expect((await readUpload("/x/p", fs)).toString()).toBe("a");
  });
  it("on the real file system refuses a directory and a symbolic link", async () => {
    const file = tmpFile("real");
    const link = join(file, "..", "link.txt");
    symlinkSync(file, link);
    expect((await readUpload(file)).toString()).toBe("real");
    expect((await reasonOf(readUpload(join(file, "..")))).message).toContain("100 MiB");
    expect((await reasonOf(readUpload(link))).message).toContain("100 MiB");
  });
});

describe("removals and tags", () => {
  it("remove sends DELETE and resolves on a 404", async () => {
    const { fake, r } = setup({ releases: [published("v1", DRAFT_RELEASED_AT)] });
    await r.remove(PROJECT, "v1", signal());
    expect(fake.releases).toEqual([]);
    await expect(r.remove(PROJECT, "v1", signal())).resolves.toBeUndefined();
    expect(fake.requests.filter((x) => x.method === "DELETE")).toHaveLength(2);
  });
  it("remove fails on any other status", async () => {
    const { fake, r } = setup({ releases: [published("v1", DRAFT_RELEASED_AT)] });
    fake.failNext(403);
    expect((await reasonOf(r.remove(PROJECT, "v1", signal()))).message).toBe("GitLab answered 403");
  });
  it("removeAsset sends DELETE, resolves on a 404 and refuses a non-numeric id with no request", async () => {
    const { fake, r } = setup();
    await draftOf(r);
    const asset = await r.uploadAsset(PROJECT, "v1.2.3", { name: "a.txt", file: tmpFile("x") }, signal());
    await r.removeAsset(PROJECT, "v1.2.3", asset.id, signal());
    expect(fake.releases[0]!.links).toEqual([]);
    await expect(r.removeAsset(PROJECT, "v1.2.3", asset.id, signal())).resolves.toBeUndefined();
    const count = fake.requests.length;
    for (const bad of ["abc", "", "1/2", "0", "-1"]) expect((await reasonOf(r.removeAsset(PROJECT, "v1.2.3", bad, signal()))).message).toBe("the asset id is not valid");
    expect(fake.requests).toHaveLength(count);
  });
  it("tagRef answers null on a 404; createTag sends tag_name, ref and message", async () => {
    const { fake, r } = setup();
    expect(await r.tagRef(PROJECT, "v9", signal())).toBeNull();
    const made = await r.createTag(PROJECT, { name: "v9", commit: sha(2), message: "msg" }, signal());
    expect(made).toEqual({ name: "v9", commit: sha(2) });
    expect(fake.requests.at(-1)!.body).toEqual({ tag_name: "v9", ref: sha(2), message: "msg" });
    expect(await r.tagRef(PROJECT, "v9", signal())).toEqual({ name: "v9", commit: sha(2) });
    expect((await reasonOf(r.createTag(PROJECT, { name: "v9", commit: sha(2), message: "msg" }, signal()))).message).toBe("GitLab answered 400");
  });
  it("a malformed tag answer fails with the fixed text", async () => {
    const { fake, r } = setup();
    fake.override("/repository/tags/v9", { name: "v9", commit: { id: "XYZ" }, note: "SECRET-MARKER" });
    expect((await reasonOf(r.tagRef(PROJECT, "v9", signal()))).message).toBe("GitLab gave an answer that is not valid");
  });
});

describe("mixed versions", () => {
  it("a platform copy without the group still loads and offers every other function", () => {
    const { client } = setup();
    const platform = { ...createGitlabPlatform(client), releases: undefined } as unknown as CodePlatform;
    const read = readCodePlatform(platform);
    if ("problem" in read) throw new Error(read.problem);
    supplyCodePlatform({ owner: "test", plugin: "gitlab", platform: read.platform, report: () => undefined });
    const handle = suppliedCodePlatform("gitlab")!;
    expect(handle.releases).toBeUndefined();
    expect(handle.findChange).toBeDefined();
    expect(handle.openChange).toBeDefined();
  });
  it("the GitLab platform gives the group, and it is read as a whole", () => {
    const { client } = setup();
    const read = readCodePlatform(createGitlabPlatform(client));
    if ("problem" in read) throw new Error(read.problem);
    expect(read.platform.releases).toBeDefined();
    expect(Object.keys(read.platform.releases!)).toHaveLength(11);
  });
});
