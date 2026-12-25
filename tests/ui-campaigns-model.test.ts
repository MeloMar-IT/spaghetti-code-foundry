import { beforeAll, describe, expect, it } from "vitest";

// The pure functions of the Campaigns pages. The module is plain JavaScript, so it is typed here by the interface below.

interface Word { word: string; semantic: string }
interface StateRow extends Word { id: string; count?: number }
interface Link { text: string; href: string }
interface FormResult { body?: Record<string, unknown>; errors?: Record<string, string> }
interface RepoOut { name: string; state: StateRow; story: Link | null; pullRequest: Link | null; reason: string }
interface ListOut { id: string; href: string; title: string; state: Word; repos: number; hidden: number; created: string }
interface Model {
  CAMPAIGN_STATES: string[];
  campaignStateView(state: string | undefined): Word;
  repoStateView(row: object): StateRow;
  stateCounts(repos: object[]): StateRow[];
  countsText(repos: object[], hidden?: number): string;
  usd(n: number): string;
  spendText(view: object): string;
  storyLink(row: object): Link | null;
  pullRequestLink(row: object): Link | null;
  failureReason(row: object): string;
  repoRows(view: object): RepoOut[];
  approveFormShown(state: string): boolean;
  startShown(state: string): boolean;
  parseApproveForm(input: object): FormResult;
  parseStartForm(input: object): FormResult;
  parseCreateForm(input: object): FormResult;
  campaignHref(id: string): string;
  listRows(list: object): ListOut[];
}

let m: Model;
beforeAll(async () => {
  // A dynamic import needs a string path, so the module is cast once to the interface above (a test-only boundary).
  m = (await import("../ui/campaigns-model.js" as string)) as Model;
});

const errorsOf = (r: FormResult): Record<string, string> => r.errors ?? {};

describe("states", () => {
  it("words every known campaign state and shows an unknown one as it is", () => {
    expect(m.CAMPAIGN_STATES.map((s) => m.campaignStateView(s).word)).toEqual(["Draft", "Dry run", "Waits for approval", "Running", "Cap reached", "Finished"]);
    expect(m.campaignStateView("odd_state")).toEqual({ word: "odd_state", semantic: "neutral" });
  });
  it("words the state of a row", () => {
    expect(m.repoStateView({}).word).toBe("Not filed yet");
    expect(m.repoStateView({ state: "pending" }).word).toBe("Filing");
    expect(m.repoStateView({ state: "weird" })).toEqual({ id: "weird", word: "weird", semantic: "neutral" });
  });
  it("counts the non-zero states in order, unknown ones last", () => {
    const repos = [{ state: "done" }, {}, {}, { state: "zzz" }, { state: "failed" }];
    expect(m.stateCounts(repos).map((c) => [c.id, c.count])).toEqual([["done", 1], ["failed", 1], ["not_filed", 2], ["zzz", 1]]);
  });
  it("says the counts, and how many rows are not shown", () => {
    expect(m.countsText([])).toBe("No repositories");
    expect(m.countsText([{ state: "done" }, {}, {}])).toBe("3 repositories: 1 Done, 2 Not filed yet");
    expect(m.countsText([{ state: "done" }], 1)).toBe("1 repository: 1 Done. 1 more is outside your workspaces and not shown.");
    expect(m.countsText([], 2)).toBe("No repositories. 2 more are outside your workspaces and not shown.");
  });
});

describe("spend", () => {
  it("formats dollars", () => {
    expect(m.usd(3.2)).toBe("$3.20");
    expect(m.usd(Number.NaN)).toBe("");
  });
  it("says the spend against the cap", () => {
    expect(m.spendText({})).toBe("");
    expect(m.spendText({ capUsd: 50, spentUsd: 3.2 })).toBe("$3.20 of $50.00 spent");
    expect(m.spendText({ capUsd: 50 })).toBe("Cap $50.00; the spend cannot be read right now");
  });
});

describe("links", () => {
  it("links a GitHub story and shows a local or unsafe one as text", () => {
    expect(m.storyLink({ issue: 12, url: "https://github.com/acme/app/issues/12" })).toEqual({ text: "#12", href: "https://github.com/acme/app/issues/12" });
    expect(m.storyLink({ issue: 3, url: ".scf/stories/3.md" })?.href).toBe("");
    expect(m.storyLink({ issue: 3, url: "javascript:alert(1)" })?.href).toBe("");
    expect(m.storyLink({})).toBeNull();
  });
  it("links a pull request only for a checked GitHub address", () => {
    expect(m.pullRequestLink({ pullRequest: "https://github.com/acme/app/pull/34" })).toEqual({ text: "#34", href: "https://github.com/acme/app/pull/34" });
    expect(m.pullRequestLink({ pullRequest: "https://example.invalid/acme/app/pull/34" })).toBeNull();
    expect(m.pullRequestLink({ pullRequest: "https://github.com/acme/app/pull/x" })).toBeNull();
    expect(m.pullRequestLink({})).toBeNull();
  });
});

describe("failures and rows", () => {
  it("gives the reason of a row", () => {
    expect(m.failureReason({ state: "failed", reason: "no access" })).toBe("no access");
    expect(m.failureReason({ state: "failed", status: "failed" })).toBe("failed");
    expect(m.failureReason({ state: "not_watched", reason: "no watcher" })).toBe("no watcher");
    expect(m.failureReason({ state: "done", reason: "x" })).toBe("");
  });
  it("maps a view to rows, with 'No reason recorded' for a bare failure", () => {
    const rows = m.repoRows({ repos: [
      { name: "a/one", state: "failed" },
      { name: "a/two", state: "done", issue: 5, url: "https://github.com/a/two/issues/5", pullRequest: "https://github.com/a/two/pull/6" },
      { name: "a/three" },
    ] });
    expect(rows.map((r) => r.reason)).toEqual(["No reason recorded", "", ""]);
    expect(rows[1]?.story?.href).toBe("https://github.com/a/two/issues/5");
    expect(rows[1]?.pullRequest?.text).toBe("#6");
    expect(rows[2]?.state.word).toBe("Not filed yet");
  });
});

describe("forms", () => {
  it("shows the approve form only where the server accepts it", () => {
    const shown = ["draft", "dry_run", "awaiting_approval", "running", "cap_reached", "finished"].filter((s) => m.approveFormShown(s));
    expect(shown).toEqual(["awaiting_approval", "cap_reached"]);
    expect(m.startShown("draft")).toBe(true);
    expect(m.startShown("running")).toBe(false);
  });
  it("checks the approve form", () => {
    expect(errorsOf(m.parseApproveForm({ parallel: "", cap: "" })).cap).toBeTruthy();
    expect(errorsOf(m.parseApproveForm({ cap: "0" })).cap).toBeTruthy();
    expect(errorsOf(m.parseApproveForm({ cap: "1000001" })).cap).toBeTruthy();
    expect(errorsOf(m.parseApproveForm({ parallel: "2.5", cap: "5" })).parallel).toBeTruthy();
    expect(errorsOf(m.parseApproveForm({ parallel: "21", cap: "5" })).parallel).toBeTruthy();
    expect(m.parseApproveForm({ parallel: "", cap: "5" })).toEqual({ body: { capUsd: 5 } });
    expect(m.parseApproveForm({ parallel: "3", cap: "10" })).toEqual({ body: { parallel: 3, capUsd: 10 } });
  });
  it("checks the start control", () => {
    expect(m.parseStartForm({ dryRun: "" })).toEqual({ body: {} });
    expect(m.parseStartForm({})).toEqual({ body: {} });
    expect(errorsOf(m.parseStartForm({ dryRun: "6" })).dryRun).toBeTruthy();
    expect(m.parseStartForm({ dryRun: "2" })).toEqual({ body: { dryRun: 2 } });
  });
  it("checks the create form", () => {
    const ok = { title: "T", text: "Change it", repos: "a/one\n b/two, ,c/three", search: "" };
    expect(errorsOf(m.parseCreateForm({ ...ok, title: " " })).title).toBeTruthy();
    expect(errorsOf(m.parseCreateForm({ ...ok, text: "" })).text).toBeTruthy();
    expect(errorsOf(m.parseCreateForm({ ...ok, text: "one\ntwo" })).text).toMatch(/line breaks/);
    expect(errorsOf(m.parseCreateForm({ ...ok, search: "x" })).repos).toMatch(/not both/);
    expect(errorsOf(m.parseCreateForm({ ...ok, repos: "" })).repos).toBeTruthy();
    expect(errorsOf(m.parseCreateForm({ ...ok, repos: Array.from({ length: 201 }, (_, i) => `a/r${i}`).join("\n") })).repos).toBeTruthy();
    expect(m.parseCreateForm(ok)).toEqual({ body: { title: "T", text: "Change it", repos: ["a/one", "b/two", "c/three"] } });
    expect(m.parseCreateForm({ ...ok, repos: "", search: " app " })).toEqual({ body: { title: "T", text: "Change it", search: "app" } });
  });
});

describe("list", () => {
  it("encodes the id and keeps the server order", () => {
    expect(m.campaignHref("a b")).toBe("#/campaigns/a%20b");
    const rows = m.listRows({ campaigns: [
      { id: "2", title: "Second", state: "draft", repos: [{}], created: "2026-03-02T10:00:00.000Z", hiddenRepos: 1 },
      { id: "1", title: "First", state: "running", repos: [], created: "2026-03-01T10:00:00.000Z" },
    ] });
    expect(rows.map((r) => r.title)).toEqual(["Second", "First"]);
    expect(rows[0]).toMatchObject({ href: "#/campaigns/2", repos: 1, hidden: 1, created: "2026-03-02" });
  });
});
