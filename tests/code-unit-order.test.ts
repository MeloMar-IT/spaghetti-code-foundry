import { describe, expect, it } from "vitest";
import { compareCodeUnits } from "../src/code-unit-order.js";

describe("compareCodeUnits", () => {
  // Stored and hashed lists were sorted with a bare sort(): the order must stay exactly that.
  it("orders like sort() without a compare function", () => {
    const names = ["b", "a10", "a2", "A", "_x", "é", "e", "z", "", "a", "a", "a\0b", "\u{1F600}", "�", "10", "9"];
    expect([...names].sort(compareCodeUnits)).toEqual([...names].sort());
    expect([...names].reverse().sort(compareCodeUnits)).toEqual([...names].sort());
  });

  it("is zero only for the same string", () => {
    expect(compareCodeUnits("a", "a")).toBe(0);
    expect(compareCodeUnits("A", "a")).toBe(-1);
    expect(compareCodeUnits("a", "A")).toBe(1);
  });
});
