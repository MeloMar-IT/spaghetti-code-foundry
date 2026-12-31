import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ShapeSet } from "../../src/engine/gitflow-shapes.js";
import { shapeOf, UPGRADE_STEPS } from "../../src/engine/gitflow-upgrade.js";
import type { Flow } from "../../src/flow/schema.js";

/** One shipped version of a step set: the steps without their `run`, as the shipped flow had them. */
export interface ShippedEntry {
  set: ShapeSet;
  digests: string[];
  commits: string[];
  steps: Record<string, unknown>[];
}

/** Every distinct (set, shape) of the shipped issue-gitflow, oldest first. The fixture was mined once from the git history. */
export function shippedEntries(): ShippedEntry[] {
  const file: { shapes: ShippedEntry[] } = JSON.parse(readFileSync(resolve("tests/fixtures/gitflow-shipped-shapes.json"), "utf8"));
  return file.shapes;
}

/** The newest shipped version of `set` whose scripts have this digest. */
export function entryFor(set: ShapeSet, digest: string): ShippedEntry {
  const found = shippedEntries().filter((e) => e.set === set && e.digests.includes(digest));
  const last = found[found.length - 1];
  if (!last) throw new Error(`no shipped ${set} shape for ${digest}`);
  return last;
}

/**
 * A clone of `flow` in which each step of `set` is the shipped step of `entry` with the script `runs[i]`: a flow as an old run saved it.
 * Throws when the clone's shape is not the one of the entry.
 */
export function withShippedSet(flow: Flow, set: ShapeSet, entry: ShippedEntry, runs: readonly string[]): Flow {
  const ids = UPGRADE_STEPS[set];
  const f = structuredClone(flow);
  f.steps = f.steps.map((s) => {
    const i = ids.indexOf(s.id);
    if (i < 0) return s;
    return { ...structuredClone(entry.steps[i]), run: runs[i] } as typeof s;
  });
  if (shapeOf(f, ids) !== shapeOf({ steps: entry.steps as unknown as Flow["steps"] }, ids)) throw new Error(`the ${set} steps do not have the shape of the entry`);
  return f;
}
