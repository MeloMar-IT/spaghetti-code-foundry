import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { FakeElement, installFakeDom } from "./helpers/fake-dom.js";

// Renders the Campaigns pages into a fake DOM with a fake `a` (the api). Nothing waits for a fixed time: each step waits for the
// call or the text it expects. The last describe uses the real ui/api.js with a fake fetch and a time limit we trigger ourselves.

type AsyncFn = (...args: unknown[]) => Promise<unknown>;
interface PageApi {
  campaigns: AsyncFn;
  campaign: AsyncFn;
  createCampaign: AsyncFn;
  startCampaign: AsyncFn;
  approveCampaign: AsyncFn;
}
interface PagesModule {
  renderCampaigns(box: FakeElement, opts?: { readOnly?: boolean; a?: Partial<PageApi>; nav?: (href: string) => void }): Promise<() => void>;
  renderCampaign(box: FakeElement, opts: { id: string; readOnly?: boolean; a?: Partial<PageApi>; onName?: (n: string) => void }): Promise<() => void>;
}
interface DomModule {
  h(tag: string, props?: Record<string, unknown>, ...children: unknown[]): FakeElement;
}
interface ApiModule {
  api: PageApi;
  CAMPAIGN_READ_MS: number;
  CAMPAIGN_WRITE_MS: number;
  CAMPAIGN_START_MS: number;
}

let restore: () => void;
let cp: PagesModule;
let dom: DomModule;
beforeAll(async () => {
  restore = installFakeDom();
  // A dynamic import needs a string path; the module is typed by the interfaces above (a test-only boundary).
  dom = (await import("../ui/dom.js" as string)) as DomModule;
  cp = (await import("../ui/campaigns.js" as string)) as PagesModule;
});
afterAll(() => restore());
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const box = (): FakeElement => dom.h("div", {});
const status = (code: number, message = "boom") => Object.assign(new Error(message), { status: code });
const lost = () => new TypeError("fetch failed");
interface RepoFixture { name: string; repoId: string; state?: string; issue?: number; url?: string; pullRequest?: string }
interface ViewFixture { id: string; title: string; state: string; capUsd?: number; spentUsd?: number; parallel?: number; hiddenRepos?: number; repos: RepoFixture[] }
const view = (over?: Partial<ViewFixture>): ViewFixture => ({
  id: "c1", title: "Bump Node", state: "running", capUsd: 10, spentUsd: 3.2, parallel: 3,
  repos: [
    { name: "acme/app", repoId: "r1", state: "done", issue: 4, url: "https://github.com/acme/app/issues/4", pullRequest: "https://github.com/acme/app/pull/9" },
    { name: "acme/site", repoId: "r2", state: "failed" },
  ],
  ...over,
});
const fn = (impl: AsyncFn = async () => ({})) => vi.fn(impl);
const api = (over?: Partial<PageApi>): Partial<PageApi> => ({ campaigns: fn(async () => ({ campaigns: [] })), campaign: fn(async () => view()), ...over });
const labels = (b: FakeElement) => b.all("label").map((l) => l.textContent.replace(/\s*\*$/, ""));
const button = (b: FakeElement, text: string) => b.all("button").find((x) => x.textContent === text);
const alerts = (b: FakeElement) => b.all("div").filter((d) => d.getAttribute("role") === "alert").map((d) => d.textContent);
/** Types into the control of the field whose label starts with `label`. */
const type = (b: FakeElement, label: string, value: string) => {
  const l = b.all("label").find((x) => x.textContent.startsWith(label));
  if (!l) throw new Error(`no field ${label}`);
  const input = b.all("input").concat(b.all("textarea")).find((i) => i.getAttribute("id") === l.getAttribute("for"));
  if (!input) throw new Error(`no control for ${label}`);
  Object.assign(input, { value });
  input.fire("input", { target: input });
};
const submit = (b: FakeElement) => b.all("form")[0]!.fire("submit", { preventDefault() {} });
/** A promise we resolve by hand, with a record of each call. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}
const fillCreate = (b: FakeElement, repos = "acme/app") => {
  type(b, "Title", "T");
  type(b, "The change", "Do it");
  type(b, "Repositories", repos);
};

describe("the list", () => {
  it("links each campaign and labels every input of the create form", async () => {
    const b = box();
    const a = api({ campaigns: fn(async () => ({ campaigns: [{ id: "c1", title: "Bump Node", state: "draft", repos: [{}], created: "2026-03-01T10:00:00.000Z", hiddenRepos: 1 }] })) });
    await cp.renderCampaigns(b, { a });
    expect(b.all("a").find((x) => x.textContent === "Bump Node")?.getAttribute("href")).toBe("#/campaigns/c1");
    expect(b.textContent).toContain("1 (1 not shown)");
    expect(labels(b)).toEqual(["Title", "The change", "Repositories", "Or a search"]);
  });
  it("draws no form in a read-only preview", async () => {
    const b = box();
    await cp.renderCampaigns(b, { a: api(), readOnly: true });
    expect(b.all("form")).toHaveLength(0);
  });
  it("sends a valid create once and opens the new campaign", async () => {
    const b = box();
    const nav = vi.fn();
    const call = deferred<{ id: string }>();
    const createCampaign = vi.fn(() => call.promise);
    await cp.renderCampaigns(b, { a: api({ createCampaign }), nav });
    fillCreate(b, "acme/app\nacme/site");
    submit(b);
    submit(b); // while busy: no second request
    expect(createCampaign).toHaveBeenCalledTimes(1);
    expect(createCampaign).toHaveBeenCalledWith({ title: "T", text: "Do it", repos: ["acme/app", "acme/site"] }, expect.stringMatching(/^[0-9a-f]{32}$/));
    call.resolve({ id: "new-1" });
    await call.promise;
    await vi.waitFor(() => expect(nav).toHaveBeenCalledWith("#/campaigns/new-1"));
  });
  it("shows a field error and sends nothing for a bad form", async () => {
    const b = box();
    const createCampaign = fn();
    await cp.renderCampaigns(b, { a: api({ createCampaign }) });
    submit(b);
    expect(createCampaign).not.toHaveBeenCalled();
    expect(alerts(b).some((t) => t?.includes("title"))).toBe(true);
  });
  it("shows a server 400 as an alert above the form", async () => {
    const b = box();
    const createCampaign = fn(async () => { throw status(400, "no such repository: x/y"); });
    await cp.renderCampaigns(b, { a: api({ createCampaign }), nav: vi.fn() });
    fillCreate(b, "x/y");
    submit(b);
    await vi.waitFor(() => expect(alerts(b).some((t) => t?.includes("no such repository"))).toBe(true));
  });
  it("does not send again after a lost answer, and loads the list", async () => {
    const b = box();
    const createCampaign = fn(async () => { throw lost(); });
    const a = api({ createCampaign });
    await cp.renderCampaigns(b, { a, nav: vi.fn() });
    fillCreate(b);
    submit(b);
    await vi.waitFor(() => expect(a.campaigns).toHaveBeenCalledTimes(2));
    expect(createCampaign).toHaveBeenCalledTimes(1);
    expect(b.textContent).toContain("may have been created");
  });
  it("keeps the form and the key after a lost answer; the same request sends the same key, a changed one a new key", async () => {
    const b = box();
    const createCampaign = vi.fn(async () => { throw lost(); });
    await cp.renderCampaigns(b, { a: api({ createCampaign }), nav: vi.fn() });
    fillCreate(b);
    submit(b);
    await vi.waitFor(() => expect(b.textContent).toContain("may have been created"));
    submit(b);
    await vi.waitFor(() => expect(createCampaign).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(b.textContent).toContain("may have been created"));
    const keys = (createCampaign.mock.calls as unknown as unknown[][]).map((c) => c[1]);
    expect(keys[0]).toMatch(/^[0-9a-f]{32}$/);
    expect(keys[1]).toBe(keys[0]);
    type(b, "Title", "Another");
    submit(b);
    await vi.waitFor(() => expect(createCampaign).toHaveBeenCalledTimes(3));
    expect((createCampaign.mock.calls as unknown as unknown[][])[2]![1]).not.toBe(keys[0]);
  });
  it("tells an admin that campaign files are damaged", async () => {
    const b = box();
    await cp.renderCampaigns(b, { a: api({ campaigns: fn(async () => ({ campaigns: [], damaged: 2 })) }) });
    expect(b.textContent).toContain("2 campaign files are damaged");
  });
});

describe("one campaign", () => {
  it("shows the state, counts, spend and one row per repository with links and reasons", async () => {
    const b = box();
    await cp.renderCampaign(b, { id: "c1", a: api() });
    const text = b.textContent;
    expect(text).toContain("Running");
    expect(text).toContain("2 repositories: 1 Done, 1 Failed");
    expect(text).toContain("$3.20 of $10.00 spent");
    expect(text).toContain("No reason recorded");
    const hrefs = b.all("a").map((x) => x.getAttribute("href"));
    expect(hrefs).toContain("https://github.com/acme/app/issues/4");
    expect(hrefs).toContain("https://github.com/acme/app/pull/9");
    expect(b.all("form")).toHaveLength(0);
  });
  it("says how many rows are not shown", async () => {
    const b = box();
    await cp.renderCampaign(b, { id: "c1", a: api({ campaign: fn(async () => view({ hiddenRepos: 1 })) }) });
    expect(b.textContent).toContain("1 more is outside your workspaces and not shown.");
  });
  it("draws the approve form only for awaiting_approval and cap_reached", async () => {
    const cases: [string, number][] = [["draft", 1], ["dry_run", 0], ["awaiting_approval", 1], ["running", 0], ["cap_reached", 1], ["finished", 0]];
    for (const [state, forms] of cases) {
      const b = box();
      await cp.renderCampaign(b, { id: "c1", a: api({ campaign: fn(async () => view({ state })) }) });
      const approve = button(b, "Approve") !== undefined;
      expect(approve, state).toBe(state === "awaiting_approval" || state === "cap_reached");
      expect(b.all("form").length, state).toBe(forms);
    }
  });
  it("draws no form in a read-only preview", async () => {
    const b = box();
    await cp.renderCampaign(b, { id: "c1", readOnly: true, a: api({ campaign: fn(async () => view({ state: "awaiting_approval" })) }) });
    expect(b.all("form")).toHaveLength(0);
  });
  it("labels the approve inputs, rejects an empty cap, then approves and loads again", async () => {
    const b = box();
    const approveCampaign = fn();
    const a = api({ approveCampaign, campaign: fn(async () => view({ state: "awaiting_approval" })) });
    await cp.renderCampaign(b, { id: "c1", a });
    expect(labels(b)).toEqual(["Changes at once", "Spending cap in dollars"]);
    submit(b);
    expect(approveCampaign).not.toHaveBeenCalled();
    type(b, "Spending cap", "10");
    submit(b);
    await vi.waitFor(() => expect(a.campaign).toHaveBeenCalledTimes(2));
    expect(approveCampaign).toHaveBeenCalledWith("c1", { capUsd: 10 });
  });
  it("shows a 409 from approve as an alert above the form, and enables the button again", async () => {
    const b = box();
    const approveCampaign = fn(async () => { throw status(409, "only a campaign that waits"); });
    await cp.renderCampaign(b, { id: "c1", a: api({ approveCampaign, campaign: fn(async () => view({ state: "awaiting_approval" })) }) });
    type(b, "Spending cap", "10");
    submit(b);
    await vi.waitFor(() => expect(alerts(b).some((t) => t?.includes("only a campaign that waits"))).toBe(true));
    expect(button(b, "Approve")?.getAttribute("disabled")).toBeNull();
  });
  it("reads the state again after a start with no answer", async () => {
    const b = box();
    const startCampaign = fn(async () => { throw lost(); });
    const a = api({ startCampaign, campaign: fn(async () => view({ state: "draft" })) });
    await cp.renderCampaign(b, { id: "c1", a });
    submit(b);
    await vi.waitFor(() => expect(a.campaign).toHaveBeenCalledTimes(2));
    expect(startCampaign).toHaveBeenCalledTimes(1);
    expect(startCampaign).toHaveBeenCalledWith("c1", {});
  });
  it("shows a note instead of the form during the dry run", async () => {
    const b = box();
    await cp.renderCampaign(b, { id: "c1", a: api({ campaign: fn(async () => view({ state: "dry_run" })) }) });
    expect(b.textContent).toContain("The approve form appears when the dry run is done.");
  });
  it("says it is not there for a 404", async () => {
    const b = box();
    await cp.renderCampaign(b, { id: "c1", a: api({ campaign: fn(async () => { throw status(404); }) }) });
    expect(b.textContent).toContain("not there, or you cannot see it");
  });
  it("keeps the newer answer when an older one comes late", async () => {
    const b = box();
    const answers: { promise: Promise<unknown>; resolve: (v: unknown) => void }[] = [];
    const campaign = vi.fn(() => {
      const d = deferred<unknown>();
      answers.push(d);
      return d.promise;
    });
    const run = cp.renderCampaign(b, { id: "c1", a: api({ campaign }) });
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    button(b, "↻ Refresh")?.click();
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[1]!.resolve(view({ title: "Newer" }));
    await answers[1]!.promise;
    await vi.waitFor(() => expect(b.textContent).toContain("Newer"));
    // The older answer arrives last. Its handler was registered first, so it has run once this await returns.
    answers[0]!.resolve(view({ title: "Older" }));
    await answers[0]!.promise;
    await run;
    expect(b.textContent).toContain("Newer");
    expect(b.textContent).not.toContain("Older");
  });
});

describe("time limits of the campaign calls (real ui/api.js, fake fetch)", () => {
  const load = async (): Promise<ApiModule> => (await import("../ui/api.js" as string)) as ApiModule;

  it("bounds every call; a start gets the long limit, the others the short ones", async () => {
    const { api: real, CAMPAIGN_READ_MS, CAMPAIGN_WRITE_MS, CAMPAIGN_START_MS } = await load();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => new AbortController().signal);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } })));
    await real.campaigns();
    await real.createCampaign({ title: "T" });
    await real.startCampaign("c1", {});
    await real.approveCampaign("c1", { capUsd: 5 });
    expect(timeout.mock.calls.map((c) => c[0])).toEqual([CAMPAIGN_READ_MS, CAMPAIGN_WRITE_MS, CAMPAIGN_START_MS, CAMPAIGN_WRITE_MS]);
    expect(CAMPAIGN_START_MS).toBeGreaterThan(CAMPAIGN_WRITE_MS);
  });

  it("sends the Idempotency-Key header of a create", async () => {
    const { api: real } = await load();
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => new AbortController().signal);
    const fetchMock = vi.fn(async (_url: string, _init: { headers: Record<string, string> }) => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    await real.createCampaign({ title: "T" }, "0123456789abcdef0123456789abcdef");
    expect(fetchMock.mock.calls[0]![1].headers["idempotency-key"]).toBe("0123456789abcdef0123456789abcdef");
  });

  it("a create that hits its limit reloads the list and is not sent again", async () => {
    const { api: real, CAMPAIGN_WRITE_MS } = await load();
    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => limit.signal);
    const fetchMock = vi.fn((_url: string, init: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    }));
    vi.stubGlobal("fetch", fetchMock);
    const b = box();
    const a = { ...real, campaigns: fn(async () => ({ campaigns: [] })) };
    await cp.renderCampaigns(b, { a, nav: vi.fn() });
    fillCreate(b);
    submit(b);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    // the limit passes: the signal aborts with no answer
    limit.abort();
    await vi.waitFor(() => expect(a.campaigns).toHaveBeenCalledTimes(2));
    expect(timeout).toHaveBeenCalledWith(CAMPAIGN_WRITE_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(b.textContent).toContain("may have been created");
  });
});
