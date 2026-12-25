// test-budget: alone it takes 30-35 s here, 93% of it transforming the imported GitHub and story modules; the cases themselves take milliseconds.
import { describe, expect, it, vi } from "vitest";
import type { RestIssue } from "../src/github.js";
import { markerHash } from "../src/monitor/story.js";
import { checkStoryState, fileCheckStory, type CheckStoryContext, type StorySearch } from "../src/monitor/send-back-story.js";
import { attemptMarker, causeMarker, type Proposal } from "../src/send-back-proposals.js";

const p: Proposal = { id: "tests-2026-12-15", cause: "tests", kind: "check", at: "2026-12-15T06:30:00.000Z", before: { from: "2026-12-01T00:00:00.000Z", to: "2026-12-15T00:00:00.000Z", counted: 10, rounds: 5, perStory: 0.5 } };
const issue = (number: number, body: string, state = "open"): RestIssue => ({ number, state, title: "t", body, html_url: `https://example.invalid/${number}`, created_at: "2026-12-15T00:00:00Z", labels: [] });
const noSearch: StorySearch = async () => [];

function ctx(o: { search?: StorySearch; open?: RestIssue[]; next?: number; allowed?: boolean }) {
  const create = vi.fn(async () => issue(9, "made"));
  const createLabelIfMissing = vi.fn(async () => undefined);
  const search = vi.fn(o.search ?? noSearch);
  const c: CheckStoryContext = {
    store: {
      listOpenByLabelPages: async () => ({ pages: new Map([[1, o.open ?? []]]), next: o.next ?? 1 }),
      createLabelIfMissing, create,
    },
    target: "acme/app", policy: { buildLabel: "build", allowed: o.allowed ?? true }, timeoutMs: 1000, search,
  };
  return { c, create, createLabelIfMissing, search };
}

describe("fileCheckStory", () => {
  it("searches the attempt marker by its hash, and links a closed story that carries the whole marker", async () => {
    const a = ctx({ search: async () => [issue(5, `text\n${attemptMarker(p)}`, "closed")] });
    expect(await fileCheckStory(a.c, p)).toEqual({ repo: "acme/app", issue: 5, url: "https://example.invalid/5" });
    expect(a.search).toHaveBeenCalledWith("acme/app", markerHash("send-back-attempt|tests-2026-12-15"), 1000);
    expect(a.create).not.toHaveBeenCalled();
  });

  it("ignores a search hit whose text lacks the whole marker, and a pull request", async () => {
    const hit = [issue(5, "only the hash " + markerHash("send-back-attempt|tests-2026-12-15")), { ...issue(6, attemptMarker(p)), pull_request: {} }];
    const a = ctx({ search: async () => hit });
    await fileCheckStory(a.c, p);
    expect(a.create).toHaveBeenCalledTimes(1);
  });

  it("links an open story with the cause marker", async () => {
    const a = ctx({ open: [issue(6, causeMarker("tests"))] });
    expect((await fileCheckStory(a.c, p)).issue).toBe(6);
    expect(a.create).not.toHaveBeenCalled();
  });

  it("makes the labels and one story when none is found, with the build label only when allowed", async () => {
    const a = ctx({});
    expect((await fileCheckStory(a.c, p)).issue).toBe(9);
    expect(a.create).toHaveBeenCalledTimes(1);
    expect(a.create.mock.calls[0]![0].labels).toEqual(["enhancement", "send-back-check", "build"]);
    expect(a.createLabelIfMissing).toHaveBeenCalledTimes(3);
    const b = ctx({ allowed: false });
    await fileCheckStory(b.c, p);
    expect(b.create.mock.calls[0]![0].labels).toEqual(["enhancement", "send-back-check"]);
  });

  it("creates nothing when the attempt search fails or the open list is not complete", async () => {
    const failing = ctx({ search: async () => { throw new Error("search down"); } });
    await expect(fileCheckStory(failing.c, p)).rejects.toThrow("search down");
    const more = ctx({ next: 2 });
    await expect(fileCheckStory(more.c, p)).rejects.toThrow(/too many/);
    expect(failing.create).not.toHaveBeenCalled();
    expect(more.create).not.toHaveBeenCalled();
  });
});

describe("fileCheckStory guard", () => {
  it("writes nothing when the install is retired during the search", async () => {
    let off = false;
    const a = ctx({ search: async () => { off = true; return []; } });
    a.c.guard = () => { if (off) throw new Error("retired"); };
    await expect(fileCheckStory(a.c, p)).rejects.toThrow("retired");
    expect(a.createLabelIfMissing).not.toHaveBeenCalled();
    expect(a.create).not.toHaveBeenCalled();
  });

  it("makes no story when the install is retired during a label call", async () => {
    let off = false;
    const a = ctx({});
    a.createLabelIfMissing.mockImplementation(async () => { off = true; });
    a.c.guard = () => { if (off) throw new Error("retired"); };
    await expect(fileCheckStory(a.c, p)).rejects.toThrow("retired");
    expect(a.createLabelIfMissing).toHaveBeenCalledTimes(1);
    expect(a.create).not.toHaveBeenCalled();
  });
});

describe("checkStoryState", () => {
  const store = (i: RestIssue | undefined) => ({ get: async () => i });
  it("maps open, completed, not planned and a missing story", async () => {
    expect(await checkStoryState(store(issue(1, "")), 1, 1)).toEqual({ state: "open" });
    expect(await checkStoryState(store({ ...issue(1, "", "closed"), state_reason: "completed", closed_at: "2026-12-20T00:00:00Z" }), 1, 1)).toEqual({ state: "completed", closedAt: "2026-12-20T00:00:00Z" });
    expect(await checkStoryState(store({ ...issue(1, "", "closed"), state_reason: "not_planned" }), 1, 1)).toEqual({ state: "not_planned" });
    expect(await checkStoryState(store(undefined), 1, 1)).toEqual({ state: "unknown" });
  });
});
