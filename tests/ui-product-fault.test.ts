import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FakeElement, installFakeDom } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
let restore: () => void;
let pf: any;
let dom: any;
beforeAll(async () => {
  restore = installFakeDom();
  dom = await import("../ui/dom.js" as string);
  pf = await import("../ui/product-fault.js" as string);
});
afterAll(() => restore());

const box = () => dom.h("div", {}) as FakeElement;
const ID = "a".repeat(64);
const status = (s: number) => Object.assign(new Error("x"), { status: s });
const item = (over: any = {}) => ({ id: ID, repo: "acme/shop", title: "TypeError: x", count: 2, firstSeen: "2026-03-01T00:00:00.000Z", lastSeen: "2026-03-02T00:00:00.000Z", state: "open", ...over });

describe("verdictText", () => {
  it("says For a person first, then Bug and One-off, and Not looked at yet without a verdict", () => {
    expect(pf.verdictText({ verdict: "person", forPerson: true })).toBe("For a person");
    expect(pf.verdictText({ verdict: "bug" })).toBe("Bug");
    expect(pf.verdictText({ verdict: "one-off" })).toBe("One-off");
    expect(pf.verdictText({})).toBe("Not looked at yet");
  });
});

describe("renderProductFaultList", () => {
  it("lists the faults with a link to each page, the verdict, the change made or the reason there is none", async () => {
    const b = box();
    const a = { productFaults: vi.fn(async () => ({ repo: "acme/shop", faults: [
      item({ verdict: "bug", story: { issue: 12, url: "https://github.com/acme/shop/issues/12" } }),
      item({ id: "b".repeat(64), title: "Other", verdict: "person", forPerson: true }),
      item({ id: "c".repeat(64), title: "Held", verdict: "bug", problem: "Bug stories wait: bug stories are switched off." }),
    ] })) };
    await pf.renderProductFaultList(b, { repo: "acme/shop", a });
    expect(a.productFaults).toHaveBeenCalledWith("acme/shop");
    const rows = b.all("tbody")[0]!.all("tr");
    expect(rows).toHaveLength(3);
    expect(rows[0]!.all("a")[0]!.getAttribute("href")).toBe(`#/product-faults/${ID}`);
    expect(rows[0]!.textContent).toContain("Change #12");
    expect(rows[0]!.all("a")[1]!.getAttribute("href")).toBe("https://github.com/acme/shop/issues/12");
    expect(rows[1]!.textContent).toContain("For a person");
    expect(rows[1]!.textContent).toContain("a person has to fix it");
    expect(rows[2]!.textContent).toContain("switched off");
  });

  it("asks for a repository, with a labelled input, when the address has none", async () => {
    const b = box();
    const a = { productFaults: vi.fn() };
    await pf.renderProductFaultList(b, { repo: "", a });
    expect(a.productFaults).not.toHaveBeenCalled();
    const input = b.all("input")[0]!;
    expect(b.all("label").some((l) => l.getAttribute("for") === input.getAttribute("id"))).toBe(true);
  });

  it("shows a permission note for a 404 and an error with retry for another failure, and says when there are no faults", async () => {
    const gone = box();
    await pf.renderProductFaultList(gone, { repo: "acme/shop", a: { productFaults: vi.fn(async () => { throw status(404); }) } });
    expect(gone.textContent).toContain("You cannot see the faults of this repository.");
    const failed = box();
    await pf.renderProductFaultList(failed, { repo: "acme/shop", a: { productFaults: vi.fn(async () => { throw status(500); }) } });
    expect(failed.textContent).toContain("Retry");
    const none = box();
    await pf.renderProductFaultList(none, { repo: "acme/shop", a: { productFaults: vi.fn(async () => ({ repo: "acme/shop", faults: [] })) } });
    expect(none.textContent).toContain("This product has reported no faults.");
  });
});

describe("renderProductFault", () => {
  const fault = (over: any = {}) => ({
    ...item(), frame: "at f (app.js:1:2)", text: "boom <img src=x onerror=alert(1)>\nsecond line", verdict: "bug", story: { issue: 12, url: "https://github.com/acme/shop/issues/12" },
    investigation: { at: "2026-03-01T01:00:00.000Z", verdict: "bug", cause: "The parser drops the last line.", evidence: [{ kind: "observed", text: "The fault names the parser." }], files: ["src/app.js"] }, ...over,
  });

  it("draws the fault, its investigation and the text as plain text, and names the page", async () => {
    const b = box();
    const onName = vi.fn();
    const a = { productFault: vi.fn(async () => ({ fault: fault() })) };
    await pf.renderProductFault(b, { id: ID, onName, a });
    expect(a.productFault).toHaveBeenCalledWith(ID);
    expect(onName).toHaveBeenCalledWith("TypeError: x");
    const t = b.textContent;
    expect(t).toContain("acme/shop");
    expect(t).toContain("Bug");
    expect(t).toContain("Change #12");
    expect(t).toContain("The parser drops the last line.");
    expect(t).toContain("observed: The fault names the parser.");
    expect(t).toContain("src/app.js");
    const pre = b.all("pre")[0]!;
    expect(pre.textContent).toBe("boom <img src=x onerror=alert(1)>\nsecond line");
    expect(b.all("img")).toHaveLength(0); // the text is never taken as HTML
  });

  it("says For a person with the todo", async () => {
    const b = box();
    const person = fault({ verdict: "person", forPerson: true, story: undefined, investigation: { at: "2026-03-01T01:00:00.000Z", verdict: "person", todo: "Renew the sign-in." } });
    await pf.renderProductFault(b, { id: ID, a: { productFault: vi.fn(async () => ({ fault: person })) } });
    const t = b.textContent;
    expect(t).toContain("For a person");
    expect(t).toContain("Renew the sign-in.");
    expect(t).toContain("None: a person has to fix it");
  });

  describe("the urgent part (#1805)", () => {
    const labels = (b: FakeElement) => b.all("button").map((x) => x.textContent);
    const press = (b: FakeElement, text: string) => b.all("button").find((x) => x.textContent === text)!;
    const draw = async (over: any = {}, a: any = {}) => {
      const b = box();
      const api = { productFault: vi.fn(async () => ({ fault: fault(over) })), productFaultHotfix: vi.fn(async () => ({})), ...a };
      await pf.renderProductFault(b, { id: ID, a: api });
      return { b, api };
    };

    it("offers Mark urgent only while there is no story, and no urgent button for a story that is made", async () => {
      expect(labels((await draw({ story: undefined })).b)).toEqual(["Mark urgent"]);
      expect(labels((await draw()).b)).toEqual([]);
      expect(labels((await draw({ story: undefined, urgent: { by: "person" }, hotfix: "waiting" })).b)).toEqual(["Approve hotfix", "Build as a normal bug"]);
    });

    it("offers Approve hotfix and Build as a normal bug for a waiting bug, and nothing once decided or when it is not a bug", async () => {
      const waiting = { urgent: { by: "alert" }, hotfix: "waiting" };
      expect(labels((await draw(waiting)).b)).toEqual(["Approve hotfix", "Build as a normal bug"]);
      expect((await draw(waiting)).b.textContent).toContain("Urgent: the change waits for a decision");
      expect(labels((await draw({ ...waiting, hotfix: "approved", hotfixNote: "The labels are added at the next check of the monitor." })).b)).toEqual([]);
      expect((await draw({ ...waiting, hotfix: "approved", hotfixNote: "The labels are added at the next check of the monitor." })).b.textContent).toContain("The labels are added at the next check");
      expect(labels((await draw({ ...waiting, verdict: "person", forPerson: true })).b)).toEqual([]);
    });

    it("shows why only Build as a normal bug is left, and disables Approve when this account may not approve", async () => {
      const waiting = { urgent: { by: "alert" }, hotfix: "waiting" };
      const off = await draw({ ...waiting, hotfixOff: "Hotfixes to main are switched off." });
      expect(labels(off.b)).toEqual(["Build as a normal bug"]);
      expect(off.b.textContent).toContain("Hotfixes to main are switched off.");
      const refused = await draw({ ...waiting, approveRefused: "You started this change, and here a second person must approve it." });
      expect(press(refused.b, "Approve hotfix").disabled).toBe(true);
      expect(press(refused.b, "Build as a normal bug").disabled).toBe(false);
      expect(refused.b.textContent).toContain("a second person must approve it");
    });

    it("calls the server with the action and draws the page again", async () => {
      const { b, api } = await draw({ urgent: { by: "alert" }, hotfix: "waiting" });
      press(b, "Approve hotfix").click();
      await vi.waitFor(() => expect(api.productFault).toHaveBeenCalledTimes(2));
      expect(api.productFaultHotfix).toHaveBeenCalledWith(ID, "approve");
      const { b: c, api: apiC } = await draw({ story: undefined });
      press(c, "Mark urgent").click();
      await vi.waitFor(() => expect(apiC.productFault).toHaveBeenCalledTimes(2));
      expect(apiC.productFaultHotfix).toHaveBeenCalledWith(ID, "urgent");
    });

    it("enables the button again and shows the error when the call fails", async () => {
      const { b, api } = await draw({ urgent: { by: "alert" }, hotfix: "waiting" }, { productFaultHotfix: vi.fn(async () => { throw status(409); }) });
      const decline = press(b, "Build as a normal bug");
      decline.click();
      await vi.waitFor(() => expect(api.productFaultHotfix).toHaveBeenCalledWith(ID, "decline"));
      await vi.waitFor(() => expect(decline.disabled).toBe(false));
      expect(api.productFault).toHaveBeenCalledTimes(1); // no redraw after a failure
    });
  });

  it("shows one note for a fault that is not there or not yours, and an error with retry otherwise", async () => {
    for (const s of [404, 403]) {
      const b = box();
      await pf.renderProductFault(b, { id: ID, a: { productFault: vi.fn(async () => { throw status(s); }) } });
      expect(b.textContent).toContain("This fault is not there, or you cannot see it.");
    }
    const b = box();
    await pf.renderProductFault(b, { id: ID, a: { productFault: vi.fn(async () => { throw status(500); }) } });
    expect(b.textContent).toContain("Retry");
  });
});

describe("stateText of a recovered fault", () => {
  it("says Recovered, with the time when there is one, and not Open", () => {
    expect(pf.stateText({ state: "recovered", recoveredAt: "2026-03-02T00:00:00.000Z" })).toMatch(/^Recovered \S/);
    expect(pf.stateText({ state: "recovered" })).toBe("Recovered");
    expect(pf.stateText({ state: "open" })).toBe("Open");
  });
});

describe("productFaultsPart", () => {
  const mk = (faults: any[], extra: any = {}) => ({ productFaults: vi.fn(async () => ({ repo: "acme/shop", faults, ...extra })), productFault: vi.fn() });
  const settled = (el: FakeElement, text: string) => vi.waitFor(() => expect(el.textContent).toContain(text));

  it("lists open, checking and recovered faults, not gone ones, and never asks for the text", async () => {
    const a = mk([
      item({ verdict: "bug", story: { issue: 12, url: "https://github.com/acme/shop/issues/12" }, text: "SECRET-TEXT" }),
      item({ id: "b".repeat(64), title: "Checking", state: "verifying", check: { until: "2026-03-05T00:00:00.000Z" } }),
      item({ id: "c".repeat(64), title: "Back to normal", state: "recovered", recoveredAt: "2026-03-03T00:00:00.000Z" }),
      item({ id: "d".repeat(64), title: "Quiet now", state: "gone" }),
    ]);
    const { el } = pf.productFaultsPart("acme/shop", { a });
    await settled(el, "Back to normal");
    const rows = el.all("tbody")[0]!.all("tr");
    expect(rows).toHaveLength(3);
    expect(rows[0]!.all("a")[0]!.getAttribute("href")).toBe(`#/product-faults/${ID}`);
    expect(rows[0]!.textContent).toContain("Change #12");
    expect(rows[0]!.textContent).toContain("Bug");
    expect(rows[1]!.textContent).toContain("Checking until");
    expect(rows[2]!.textContent).toContain("Recovered");
    expect(el.textContent).toContain("1 open, 1 checking after a fix, 1 recovered");
    expect(el.textContent).not.toContain("Quiet now");
    expect(el.textContent).not.toContain("SECRET-TEXT");
    expect(a.productFault).not.toHaveBeenCalled();
    expect(el.all("a").some((x) => x.getAttribute("href") === "#/product-faults?repo=acme%2Fshop")).toBe(true);
  });

  it("says there are no open faults, and when some records could not be read", async () => {
    const { el } = pf.productFaultsPart("acme/shop", { a: mk([item({ state: "gone" })], { partial: true }) });
    await settled(el, "No open faults.");
    expect(el.textContent).toContain("Some records could not be read.");
  });

  it("names the damage when the record was lost lately, instead of the plain note", async () => {
    const { el } = pf.productFaultsPart("acme/shop", { a: mk([item({ state: "gone" })], { partial: true, lostAt: "2026-03-01T10:00:00.000Z" }) });
    await settled(el, "No open faults.");
    expect(el.textContent).toContain("Damage to the fault record was found on");
    expect(el.textContent).not.toContain("Some records could not be read.");
  });

  it("says a 404 or 403 is not allowed, and shows another failure with Retry, or through the given note", async () => {
    for (const code of [404, 403]) {
      const { el } = pf.productFaultsPart("acme/shop", { a: { productFaults: vi.fn(async () => { throw status(code); }) } });
      await settled(el, "You cannot see the faults of this repository.");
    }
    const bad = { productFaults: vi.fn(async () => { throw status(500); }) };
    const { el } = pf.productFaultsPart("acme/shop", { a: bad });
    await settled(el, "Could not load the product faults.");
    expect(el.textContent).toContain("Retry");
    expect(el.textContent).toContain("The rest of the page is shown.");
    const note = vi.fn((what: string) => dom.h("p", {}, `NOTE ${what}`));
    const given = pf.productFaultsPart("acme/shop", { a: bad, note });
    await settled(given.el, "NOTE the product faults");
    expect(note).toHaveBeenCalledTimes(1);
  });

  it("shows the error with Retry when the answer cannot be drawn, not a section stuck on Loading", async () => {
    const { el } = pf.productFaultsPart("acme/shop", { a: mk([null]) });
    await settled(el, "Could not load the product faults.");
    expect(el.textContent).toContain("Retry");
    expect(el.textContent).not.toContain("Loading the product faults");
  });

  it("reads again on the Read again button", async () => {
    const a = mk([item()]);
    const { el } = pf.productFaultsPart("acme/shop", { a });
    await settled(el, "Read again");
    el.all("button").find((b) => b.textContent === "Read again")!.click();
    await vi.waitFor(() => expect(a.productFaults).toHaveBeenCalledTimes(2));
    await settled(el, "TypeError: x");
  });
});
