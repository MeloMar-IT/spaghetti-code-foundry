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
