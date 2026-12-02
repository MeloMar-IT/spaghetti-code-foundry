import { readFileSync } from "node:fs";
import vm from "node:vm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakeElement, installFakeDom } from "./helpers/fake-dom.js";

// The layout preference: it sits beside theme, density and look, and never rewrites them. Unit tests only.

/* eslint-disable @typescript-eslint/no-explicit-any */
let restore: () => void;
let prefs: any;
let home: any;
beforeAll(async () => {
  restore = installFakeDom();
  prefs = await import("../ui/prefs.js" as string);
  home = await import("../ui/simple-home.js" as string);
});
afterAll(() => restore());

const mem = (initial?: unknown) => {
  let data = initial === undefined ? null : JSON.stringify(initial);
  return { getItem: () => data, setItem: (_k: string, v: string) => { data = v; }, read: () => JSON.parse(data as string) };
};
const OLD = { theme: "dark", density: "compact", look: "bento" };
const attrs = (el: any) => ["data-layout", "data-look", "data-theme", "data-density"].map((a) => el.getAttribute(a) ?? null);

describe("layout preference", () => {
  it("adds no key to a record without a layout, or with an unknown one", () => {
    expect(prefs.cleanPrefs(OLD)).toEqual(OLD);
    expect(prefs.cleanPrefs({ ...OLD, layoutLook: "default" })).toEqual(OLD);
    expect(prefs.cleanPrefs({ ...OLD, layout: "Hearth" })).toEqual(OLD);
  });

  it("keeps a chosen Current, so it is not replaced by the default", () => {
    expect(prefs.cleanPrefs({ ...OLD, layout: "current" })).toEqual({ ...OLD, layout: "current" });
    const s = mem({ v: 1, last: OLD, accounts: {} });
    prefs.writePrefs("a", { ...OLD, layout: "current" }, s);
    expect(prefs.readPrefs("a", s).layout).toBe("current");
  });

  it("shows Hearth to a record without a layout, with Hearth as the default", () => {
    expect(prefs.DEFAULT_LAYOUT).toBe("hearth");
    const el: any = new FakeElement("html");
    prefs.applyPrefs(OLD, el);
    expect(attrs(el)).toEqual(["hearth", "layout", "dark", "compact"]);
    prefs.applyPrefs({ ...OLD, layoutLook: "saved" }, el);
    expect(attrs(el)).toEqual(["hearth", "bento", "dark", "compact"]);
  });

  it("keeps each of the ten layouts, beside the saved look", () => {
    expect(prefs.LAYOUTS).toHaveLength(10);
    for (const layout of prefs.LAYOUTS) expect(prefs.cleanPrefs({ ...OLD, layout })).toEqual({ ...OLD, layout });
  });

  it("offers only layouts that exist", () => {
    for (const l of prefs.OFFERED_LAYOUTS) expect(prefs.LAYOUTS).toContain(l);
  });

  it("saves a layout per account without changing the other account or the look", () => {
    const s = mem({ v: 1, last: OLD, accounts: { a: OLD, b: OLD } });
    prefs.writePrefs("a", { ...OLD, layout: "signal" }, s);
    expect(s.read().accounts).toEqual({ a: { ...OLD, layout: "signal" }, b: OLD });
    expect(prefs.readPrefs("a", s).look).toBe("bento");
  });

  it("shows the layout's own appearance unless the saved look is chosen, and clears data-layout again", () => {
    const el: any = new FakeElement("html");
    prefs.applyPrefs({ ...OLD, layout: "hearth" }, el);
    expect(attrs(el)).toEqual(["hearth", "layout", "dark", "compact"]);
    prefs.applyPrefs({ ...OLD, layout: "hearth", layoutLook: "saved" }, el);
    expect(attrs(el)).toEqual(["hearth", "bento", "dark", "compact"]);
    prefs.applyPrefs({ ...OLD, layout: "current" }, el);
    expect(attrs(el)).toEqual([null, "bento", "dark", "compact"]);
  });

  it("does not let a saved look rearrange the Simple home inside a layout", () => {
    const el: any = new FakeElement("html");
    prefs.applyPrefs({ ...OLD, layout: "current" }, el);
    expect(home.currentLook(el)).toBe("bento");
    prefs.applyPrefs({ ...OLD, layout: "atlas", layoutLook: "saved" }, el);
    expect(home.currentLook(el)).toBe("calm");
  });

  it("sets the same attributes before the first paint as after it", () => {
    for (const layout of [undefined, "current", ...prefs.LAYOUTS]) {
      for (const layoutLook of [undefined, "saved"]) {
        const p = prefs.cleanPrefs({ ...OLD, layout, layoutLook });
        const before: any = new FakeElement("html");
        const store = mem({ v: 1, last: p, accounts: {} });
        vm.runInNewContext(readFileSync("ui/prefs-boot.js", "utf8"), { document: { documentElement: before }, localStorage: store });
        const after: any = new FakeElement("html");
        prefs.applyPrefs(p, after);
        expect(attrs(before)).toEqual(attrs(after));
      }
    }
  });
});
