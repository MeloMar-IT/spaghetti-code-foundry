import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { FakeElement, installFakeDom } from "./helpers/fake-dom.js";
import { answerDialog } from "./helpers/confirm-dialog.js";

// The control buttons of the campaign page (pause, resume, stop, take back) in a fake DOM with a fake `a` and a fake `ask`.
// Each step waits for the call or the text it expects, never for a fixed time.

type AsyncFn = (...args: unknown[]) => Promise<unknown>;
interface AskOptions { title: string; text?: string; body?: FakeElement; confirm: string; cancel: string }
type Ask = (o: AskOptions) => Promise<boolean>;
interface PageApi {
  campaign: AsyncFn;
  pauseCampaign: AsyncFn;
  resumeCampaign: AsyncFn;
  stopCampaign: AsyncFn;
  takeBackPreview: AsyncFn;
  takeBackCampaign: AsyncFn;
}
interface PagesModule {
  renderCampaign(box: FakeElement, opts: { id: string; readOnly?: boolean; a?: Partial<PageApi>; ask?: Ask }): Promise<() => void>;
}
interface DomModule {
  h(tag: string, props?: Record<string, unknown>, ...children: unknown[]): FakeElement;
}
interface ApiModule {
  api: Record<string, (...args: unknown[]) => Promise<unknown>>;
  CAMPAIGN_WRITE_MS: number;
  CAMPAIGN_PREVIEW_MS: number;
  CAMPAIGN_END_MS: number;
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
const view = (state: string) => ({ id: "c1", title: "Bump Node", state, repos: [{ name: "acme/app", repoId: "r1", state: "done" }] });
const fn = (impl: AsyncFn = async () => ({})) => vi.fn(impl);
const api = (state: string, over?: Partial<PageApi>): Partial<PageApi> => ({ campaign: fn(async () => view(state)), ...over });
const button = (b: FakeElement, text: string) => b.all("button").find((x) => x.textContent === text);
const controls = (b: FakeElement) => ["Pause", "Resume", "Stop", "Take back"].filter((t) => button(b, t));
const alerts = (b: FakeElement) => b.all("div").filter((d) => d.getAttribute("role") === "alert").map((d) => d.textContent);
const hasAlert = (b: FakeElement, text: string) => alerts(b).some((t) => t?.includes(text));
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}
const preview = (over?: object) => ({
  stories: [{ name: "acme/app", issue: 4, url: "https://github.com/acme/app/issues/4", pullRequests: [{ number: 9, url: "https://github.com/acme/app/pull/9" }], cancel: ["r1"], running: [] }],
  unknown: [], notFiled: [], notReverted: "Merged pull requests are listed, not reverted.", confirm: { token: "tok-fake", expiresAt: 1 },
  ...over,
});

describe("which buttons show", () => {
  const table: [string, string[]][] = [
    ["draft", []], ["dry_run", ["Stop", "Take back"]], ["awaiting_approval", ["Stop", "Take back"]],
    ["running", ["Pause", "Stop", "Take back"]], ["cap_reached", ["Pause", "Stop", "Take back"]],
    ["paused", ["Resume", "Stop", "Take back"]], ["stopped", ["Take back"]], ["finished", ["Take back"]],
    ["taken_back", []], ["odd_state", []],
  ];
  it.each(table)("in the state %s", async (state, shown) => {
    const b = box();
    await cp.renderCampaign(b, { id: "c1", a: api(state) });
    expect(controls(b)).toEqual(shown);
  });
  it("shows none in a read-only preview", async () => {
    const b = box();
    await cp.renderCampaign(b, { id: "c1", a: api("running"), readOnly: true });
    expect(controls(b)).toEqual([]);
  });
});

describe("pause and resume", () => {
  it("sends one pause, even when clicked twice, then reads the campaign again", async () => {
    const b = box();
    const call = deferred<object>();
    const pauseCampaign = vi.fn(() => call.promise);
    const a = api("running", { pauseCampaign });
    await cp.renderCampaign(b, { id: "c1", a });
    button(b, "Pause")?.click();
    button(b, "Pause")?.click();
    expect(pauseCampaign).toHaveBeenCalledTimes(1);
    expect(pauseCampaign).toHaveBeenCalledWith("c1");
    expect(button(b, "Take back")?.getAttribute("disabled")).not.toBeNull();
    call.resolve({});
    await vi.waitFor(() => expect(a.campaign).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(b.textContent).toContain("The campaign is paused"));
    await vi.waitFor(() => expect(button(b, "Take back")?.getAttribute("disabled")).toBeNull());
  });
  it("sends a resume", async () => {
    const b = box();
    const resumeCampaign = fn();
    const a = api("paused", { resumeCampaign });
    await cp.renderCampaign(b, { id: "c1", a });
    button(b, "Resume")?.click();
    await vi.waitFor(() => expect(a.campaign).toHaveBeenCalledTimes(2));
    expect(resumeCampaign).toHaveBeenCalledExactlyOnceWith("c1");
  });
});

describe("stop", () => {
  it("sends nothing when the dialog is cancelled", async () => {
    const b = box();
    const stopCampaign = fn();
    const ask = vi.fn(async (_o: AskOptions) => false);
    const a = api("running", { stopCampaign });
    await cp.renderCampaign(b, { id: "c1", a, ask });
    button(b, "Stop")?.click();
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(button(b, "Stop")?.getAttribute("disabled")).toBeNull());
    expect(stopCampaign).not.toHaveBeenCalled();
    expect(a.campaign).toHaveBeenCalledTimes(1);
  });
  it("sends one stop after Confirm and reads the campaign again", async () => {
    const b = box();
    const stopCampaign = fn(async () => ({ stories: [{ label: "removed" }, { label: "failed" }], unknown: ["acme/lib"] }));
    const a = api("running", { stopCampaign });
    await cp.renderCampaign(b, { id: "c1", a, ask: async () => true });
    button(b, "Stop")?.click();
    await vi.waitFor(() => expect(a.campaign).toHaveBeenCalledTimes(2));
    expect(stopCampaign).toHaveBeenCalledExactlyOnceWith("c1");
    await vi.waitFor(() => expect(b.textContent).toContain("1 trigger label removed"));
    expect(b.textContent).toContain("1 label could not be changed");
    expect(b.textContent).toContain("1 repository is still checked");
  });
});

describe("take back", () => {
  it("shows the dry-run list and sends the token only after Confirm", async () => {
    const b = box();
    const takeBackPreview = fn(async () => preview());
    const takeBackCampaign = fn(async () => ({ stories: [{ story: "closed", pullRequests: [{ state: "closed" }], cancelled: ["r1"] }], merged: [] }));
    let seen: AskOptions | undefined;
    const ask = async (o: AskOptions) => { seen = o; return true; };
    const a = api("finished", { takeBackPreview, takeBackCampaign });
    await cp.renderCampaign(b, { id: "c1", a, ask });
    button(b, "Take back")?.click();
    await vi.waitFor(() => expect(takeBackCampaign).toHaveBeenCalledTimes(1));
    expect(takeBackPreview).toHaveBeenCalledExactlyOnceWith("c1");
    expect(takeBackCampaign).toHaveBeenCalledWith("c1", "tok-fake");
    expect(seen?.body?.textContent).toContain("acme/app");
    expect(seen?.body?.textContent).toContain("not reverted");
    expect(seen?.body?.all("a").map((x) => x.getAttribute("href"))).toContain("https://github.com/acme/app/pull/9");
    await vi.waitFor(() => expect(b.textContent).toContain("Taken back: 1 change closed, 1 pull request closed, 1 run cancelled."));
  });
  it("sends no confirm when the dialog is cancelled", async () => {
    const b = box();
    const takeBackCampaign = fn();
    const a = api("finished", { takeBackPreview: fn(async () => preview()), takeBackCampaign });
    const ask = vi.fn(async (_o: AskOptions) => false);
    await cp.renderCampaign(b, { id: "c1", a, ask });
    button(b, "Take back")?.click();
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(button(b, "Take back")?.getAttribute("disabled")).toBeNull());
    expect(takeBackCampaign).not.toHaveBeenCalled();
  });
  it("does not say nothing is closed when repositories are not known yet", async () => {
    const b = box();
    let seen: AskOptions | undefined;
    const ask = async (o: AskOptions) => { seen = o; return false; };
    await cp.renderCampaign(b, { id: "c1", a: api("finished", { takeBackPreview: fn(async () => preview({ stories: [], unknown: ["acme/lib"] })) }), ask });
    button(b, "Take back")?.click();
    await vi.waitFor(() => expect(seen).toBeDefined());
    expect(seen?.body?.textContent).toContain("acme/lib");
    expect(seen?.body?.textContent).toContain("not known yet");
    expect(seen?.body?.textContent).not.toMatch(/nothing (is|will be) closed/i);
  });
  it("shows a failed preview as an alert, reads again and opens no dialog", async () => {
    const b = box();
    const ask = vi.fn(async (_o: AskOptions) => true);
    const a = api("finished", { takeBackPreview: fn(async () => { throw status(503, "run information is not complete"); }) });
    await cp.renderCampaign(b, { id: "c1", a, ask });
    button(b, "Take back")?.click();
    await vi.waitFor(() => expect(a.campaign).toHaveBeenCalledTimes(2));
    expect(hasAlert(b, "run information is not complete")).toBe(true);
    expect(ask).not.toHaveBeenCalled();
  });
  it("reports failed and unknown items next to the closed ones", async () => {
    const b = box();
    const takeBackCampaign = fn(async () => ({
      stories: [
        { story: "closed", pullRequests: [{ state: "failed" }], cancelled: [] },
        { story: "unknown", pullRequests: [], cancelled: [] },
      ],
      merged: [],
    }));
    await cp.renderCampaign(b, { id: "c1", a: api("finished", { takeBackPreview: fn(async () => preview()), takeBackCampaign }), ask: async () => true });
    button(b, "Take back")?.click();
    await vi.waitFor(() => expect(b.textContent).toContain("1 change closed"));
    expect(b.textContent).toContain("1 item could not be closed");
    expect(b.textContent).toContain("1 repository is still checked");
  });
});

describe("a refusal or no answer", () => {
  it("shows the server's sentence and reads the campaign again", async () => {
    const b = box();
    const a = api("running", { pauseCampaign: fn(async () => { throw status(409, "only a running campaign can be paused"); }) });
    await cp.renderCampaign(b, { id: "c1", a });
    button(b, "Pause")?.click();
    await vi.waitFor(() => expect(a.campaign).toHaveBeenCalledTimes(2));
    expect(hasAlert(b, "only a running campaign can be paused")).toBe(true);
    await vi.waitFor(() => expect(button(b, "Pause")?.getAttribute("disabled")).toBeNull());
  });
  it("draws the alert before a slow reload ends", async () => {
    const b = box();
    const slow = deferred<object>();
    let calls = 0;
    const campaign = vi.fn(() => (++calls === 1 ? Promise.resolve(view("running")) : slow.promise));
    await cp.renderCampaign(b, { id: "c1", a: { campaign, pauseCampaign: fn(async () => { throw status(409, "too late"); }) } });
    button(b, "Pause")?.click();
    await vi.waitFor(() => expect(campaign).toHaveBeenCalledTimes(2));
    expect(hasAlert(b, "too late")).toBe(true);
    slow.resolve(view("finished"));
    await vi.waitFor(() => expect(controls(b)).toEqual(["Take back"]));
    expect(hasAlert(b, "too late")).toBe(true);
  });
  it.each([500, 403, 404])("keeps the alert when the reload fails with %i", async (code) => {
    const b = box();
    let calls = 0;
    const campaign = vi.fn(async () => {
      if (++calls === 1) return view("running");
      throw status(code, "reload failed");
    });
    await cp.renderCampaign(b, { id: "c1", a: { campaign, pauseCampaign: fn(async () => { throw status(409, "not any more"); }) } });
    button(b, "Pause")?.click();
    await vi.waitFor(() => expect(campaign).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(controls(b).includes("Pause")).toBe(code === 500));
    expect(hasAlert(b, "not any more")).toBe(true);
  });
  it("says a timeout in plain words and never sends again", async () => {
    const b = box();
    const pauseCampaign = fn(async () => { throw Object.assign(new Error("signal timed out"), { name: "TimeoutError" }); });
    const a = api("running", { pauseCampaign });
    await cp.renderCampaign(b, { id: "c1", a });
    button(b, "Pause")?.click();
    await vi.waitFor(() => expect(a.campaign).toHaveBeenCalledTimes(2));
    expect(hasAlert(b, "did not answer in time")).toBe(true);
    expect(pauseCampaign).toHaveBeenCalledTimes(1);
  });
});

describe("the page, the dialog and the api together (real ui/dom.js dialog and ui/api.js, fake fetch)", () => {
  // The chain without injected pieces: the page's default api and default confirmDialog. Only fetch is fake.
  const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } });
  const modalRoot = () => (document as unknown as { getElementById(id: string): FakeElement }).getElementById("modal-root");
  /** Routes the fake fetch: the campaign is `state`; a take-back preview has a token; a take-back with a confirm moves it to taken back. */
  function routeFetch() {
    const calls: string[] = [];
    let state = "finished";
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      const path = new URL(url, "https://example.invalid").pathname;
      const method = init?.method ?? "GET";
      calls.push(`${method} ${path}${init?.body ? ` ${init.body}` : ""}`);
      if (method === "GET") return json(view(state));
      if (init?.body === "{\"dryRun\":true}") return json(preview());
      state = "taken_back";
      return json({ stories: [{ story: "closed", pullRequests: [{ state: "closed" }], cancelled: ["r1"] }], merged: [] });
    }));
    return calls;
  }

  it("shows the preview in the dialog, sends the token only after Confirm, then reads the campaign again", async () => {
    const calls = routeFetch();
    const b = box();
    await cp.renderCampaign(b, { id: "c1" });
    button(b, "Take back")?.click();
    await vi.waitFor(() => expect(modalRoot().textContent).toContain("Take back this campaign?"));
    expect(modalRoot().textContent).toContain("acme/app");
    expect(modalRoot().textContent).toContain("not reverted");
    expect(modalRoot().all("a").map((x) => x.getAttribute("href"))).toContain("https://github.com/acme/app/pull/9");
    expect(calls).toEqual(["GET /api/campaigns/c1", "POST /api/campaigns/c1/take-back {\"dryRun\":true}"]);
    await answerDialog(true);
    await vi.waitFor(() => expect(b.textContent).toContain("Taken back: 1 change closed, 1 pull request closed, 1 run cancelled."));
    expect(modalRoot().children).toHaveLength(0);
    expect(calls).toEqual([
      "GET /api/campaigns/c1",
      "POST /api/campaigns/c1/take-back {\"dryRun\":true}",
      "POST /api/campaigns/c1/take-back {\"confirm\":\"tok-fake\"}",
      "GET /api/campaigns/c1",
    ]);
    await vi.waitFor(() => expect(b.textContent).toContain("Taken back"));
  });

  it("sends no confirm when the dialog is cancelled, and reads nothing again", async () => {
    const calls = routeFetch();
    const b = box();
    await cp.renderCampaign(b, { id: "c1" });
    button(b, "Take back")?.click();
    await vi.waitFor(() => expect(modalRoot().textContent).toContain("Take back this campaign?"));
    await answerDialog(false);
    await vi.waitFor(() => expect(button(b, "Take back")?.getAttribute("disabled")).toBeNull());
    expect(calls).toEqual(["GET /api/campaigns/c1", "POST /api/campaigns/c1/take-back {\"dryRun\":true}"]);
  });
});

describe("time limits and bodies (real ui/api.js, fake fetch)", () => {
  it("uses the write, preview and end limits and sends the right bodies", async () => {
    const real = (await import("../ui/api.js" as string)) as ApiModule;
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => new AbortController().signal);
    const fetchMock = vi.fn(async (_url: string, _init: { body?: string }) => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    await real.api.pauseCampaign!("c1");
    await real.api.resumeCampaign!("c1");
    await real.api.stopCampaign!("c1");
    await real.api.takeBackPreview!("c1");
    await real.api.takeBackCampaign!("c1", "tok-fake");
    expect(timeout.mock.calls.map((c) => c[0])).toEqual([real.CAMPAIGN_WRITE_MS, real.CAMPAIGN_WRITE_MS, real.CAMPAIGN_END_MS, real.CAMPAIGN_PREVIEW_MS, real.CAMPAIGN_END_MS]);
    expect(fetchMock.mock.calls.map((c) => c[1].body)).toEqual(["{}", "{}", "{}", "{\"dryRun\":true}", "{\"confirm\":\"tok-fake\"}"]);
    expect(fetchMock.mock.calls.map((c) => c[0].split("/").pop())).toEqual(["pause", "resume", "stop", "take-back", "take-back"]);
    expect(real.CAMPAIGN_END_MS).toBeGreaterThan(real.CAMPAIGN_PREVIEW_MS);
    expect(real.CAMPAIGN_PREVIEW_MS).toBeGreaterThan(real.CAMPAIGN_WRITE_MS);
  });
});
