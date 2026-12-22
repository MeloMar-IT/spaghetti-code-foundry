import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { parseWorkComment, parseWorkItem } from "../src/work-sources/contract.js";
import { githubWorkSource } from "../src/work-sources/github.js";
import { fakeGithub } from "./helpers/fake-github.js";

// The GitHub source against the fake gh: each function makes the expected gh call, and its answers pass the contract's checks.
const R = "acme/app";
const SWITCHES = ["FAKE_GH_ISSUES", "FAKE_GH_COMMENTS", "FAKE_GH_COMMENTS_FROM_LOG", "FAKE_GH_ISSUE_STATE", "FAKE_GH_STORIES", "FAKE_GH_CONTRACT"];
let fake: ReturnType<typeof fakeGithub>;
const sig = () => new AbortController().signal;
const calls = () => fake.ghLog().split("\n").filter((l) => l.startsWith("gh "));
const issue = { number: 1, title: "Do it", state: "OPEN", body: "text", labels: [{ name: "ready" }], createdAt: "2026-01-01T00:00:00Z" };

beforeAll(() => {
  fake = fakeGithub();
  process.env.FACTORY_GH_BIN = resolve("tests/fixtures/fake-gh.sh");
});
afterAll(() => fake.restore());
afterEach(() => {
  for (const k of SWITCHES) delete process.env[k];
});

describe("githubWorkSource", () => {
  it("lists open items with a label", async () => {
    process.env.FAKE_GH_ISSUES = JSON.stringify([issue]);
    const items = await githubWorkSource(R).listOpen("ready", 10, sig());
    expect(calls().at(-1)).toContain("issue list --repo acme/app --label ready");
    expect(items).toHaveLength(1);
    expect(parseWorkItem(items[0])).toEqual({ id: 1, title: "Do it", body: "text", statuses: ["ready"], state: "open", createdAt: "2026-01-01T00:00:00Z" });
  });
  it("reads an item and its comments", async () => {
    process.env.FAKE_GH_ISSUES = JSON.stringify([issue]);
    process.env.FAKE_GH_COMMENTS = JSON.stringify({
      comments: [
        { author: { login: "bob" }, body: "hi", createdAt: "2026-01-02T00:00:00Z", url: "https://github.com/acme/app/issues/1#issuecomment-77", viewerDidAuthor: false },
        { author: { login: "bob" }, body: "no link", createdAt: "2026-01-02T00:00:00Z" },
      ],
    });
    const got = (await githubWorkSource(R).read(1, sig()))!;
    const log = calls().join("\n");
    expect(log).toContain("issue view 1 --repo acme/app --json number,title,state,body,labels");
    expect(log).toContain("issue view 1 --repo acme/app --json comments,labels");
    expect(got.item.state).toBe("open");
    expect(got.comments).toEqual([{ id: "77", author: "bob", body: "hi", createdAt: "2026-01-02T00:00:00Z", mine: false }]);
    expect(parseWorkComment(got.comments[0])).toBeDefined();
  });
  it("answers null for an item that is not there", async () => {
    process.env.FAKE_GH_ISSUES = JSON.stringify([issue]);
    expect(await githubWorkSource(R).read(99, sig())).toBeNull();
  });
  it("refuses a state it does not know", async () => {
    process.env.FAKE_GH_ISSUES = JSON.stringify([{ ...issue, state: "WEIRD" }]);
    await expect(githubWorkSource(R).read(1, sig())).rejects.toThrow("state that is not valid");
    process.env.FAKE_GH_ISSUES = JSON.stringify([{ ...issue, title: "" }]);
    await expect(githubWorkSource(R).read(1, sig())).rejects.toThrow("not valid");
  });
  it("posts a comment and edits it with the returned id", async () => {
    const src = githubWorkSource(R);
    const posted = await src.postComment(1, "first", sig());
    expect(calls().at(-1)).toContain("issue comment 1 --repo acme/app");
    expect(posted.id).toMatch(/^\d+$/);
    await src.editComment(1, posted.id, "second", sig());
    expect(calls().at(-1)).toBe(`gh api repos/acme/app/issues/comments/${posted.id} -X PATCH --input -`);
    expect(fake.ghLog()).toContain(`--- comment edit ${posted.id}:\nsecond`);
  });
  it("refuses a comment id that is not digits, with no gh call", async () => {
    const before = calls().length;
    await expect(githubWorkSource(R).editComment(1, "12;x", "b", sig())).rejects.toThrow("not a GitHub comment id");
    expect(calls()).toHaveLength(before);
  });
  it("adds and removes a status", async () => {
    const src = githubWorkSource(R);
    await src.addStatus(1, "done", sig());
    expect(calls().at(-1)).toContain("issue edit 1 --repo acme/app --add-label done");
    await src.removeStatus(1, "ready", sig());
    expect(calls().at(-1)).toContain("issue edit 1 --repo acme/app --remove-label ready");
  });
  it("tells whether an item is closed", async () => {
    const src = githubWorkSource(R);
    expect(await src.isClosed(1, sig())).toBe(false);
    expect(calls().at(-1)).toContain("issue view 1 --repo acme/app --json state");
    process.env.FAKE_GH_ISSUE_STATE = "CLOSED";
    expect(await src.isClosed(1, sig())).toBe(true);
    process.env.FAKE_GH_ISSUE_STATE = "garbage";
    await expect(src.isClosed(1, sig())).rejects.toThrow("not valid");
  });
  it("makes no gh call when the signal is aborted", async () => {
    const before = calls().length;
    const c = new AbortController();
    c.abort();
    await expect(githubWorkSource(R).isClosed(1, c.signal)).rejects.toThrow();
    expect(calls()).toHaveLength(before);
  });
  it("refuses a repository that is not a GitHub repository", () => {
    expect(() => githubWorkSource("local:x-12345678")).toThrow(TypeError);
    expect(() => githubWorkSource("bad")).toThrow(TypeError);
  });
});
