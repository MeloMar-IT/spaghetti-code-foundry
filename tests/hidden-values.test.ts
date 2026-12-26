import { describe, expect, it } from "vitest";
import { createHiddenValues } from "../src/connectors/hidden-values.js";

const all = (h: { values(): Generator<string> }): string[] => [...h.values()];

describe("createHiddenValues", () => {
  it("keeps every active value, however many, and never evicts one", () => {
    const h = createHiddenValues(2);
    for (let i = 0; i < 10; i++) h.hide(`active-${i}`);
    expect(all(h)).toHaveLength(10);
    expect(all(h)).toContain("active-0");
  });

  it("keeps only the newest retired values, and evicts the oldest first", () => {
    const h = createHiddenValues(2);
    for (const v of ["a", "b", "c"]) {
      h.hide(v);
      h.retire(v);
    }
    expect(all(h).sort()).toEqual(["b", "c"]);
  });

  it("keeps an open value hidden while retired values are evicted around it", () => {
    const h = createHiddenValues(2);
    h.hide("open");
    for (const v of ["a", "b", "c", "d"]) {
      h.hide(v);
      h.retire(v);
    }
    expect(all(h)).toContain("open");
    expect(all(h).sort()).toEqual(["c", "d", "open"]);
  });

  it("retires each value once: a repeated retire changes nothing and does not make it active again", () => {
    const h = createHiddenValues(5);
    h.hide("x");
    h.retire("x");
    h.retire("x");
    expect(all(h)).toEqual(["x"]);
    h.hide("x");
    h.retire("x");
    expect(all(h)).toEqual(["x"]);
  });

  it("retiring a value that was never hidden does nothing", () => {
    const h = createHiddenValues(5);
    h.retire("never");
    expect(all(h)).toEqual([]);
  });

  it("a value hidden again after it was retired is active and not counted as retired", () => {
    const h = createHiddenValues(1);
    h.hide("y");
    h.retire("y");
    h.hide("y");
    h.hide("z");
    h.retire("z");
    expect(all(h).sort()).toEqual(["y", "z"]);
    expect(all(h)).toHaveLength(2);
  });
});
