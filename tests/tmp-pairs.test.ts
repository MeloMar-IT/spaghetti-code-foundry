// SCRATCH FILE: left from generating the shape pairs; it could not be deleted with the tools available. Delete it before commit.
import { expect, it } from "vitest";
import { SHIPPED_SHAPES, type ShapeSet } from "../src/engine/gitflow-shapes.js";
import { shippedEntries } from "./helpers/gitflow-shapes.js";

it("the number of shipped shapes per set equals the fixture", () => {
  for (const set of ["develop", "back", "main", "conflict"] as ShapeSet[]) {
    expect(SHIPPED_SHAPES[set].length).toBe(shippedEntries().filter((e) => e.set === set).length);
  }
});
