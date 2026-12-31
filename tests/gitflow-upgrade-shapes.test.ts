import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { SHIPPED_SHAPES, type ShapeSet } from "../src/engine/gitflow-shapes.js";
import {
  BATCH_ROLLBACK_GITFLOW_DIGEST, DEVELOP_WAIT_GITFLOW_DIGEST, gitflowRefusal, HISTORICAL_GITFLOW_DIGEST, HOTFIX_WAIT_GITFLOW_DIGEST,
  INDEX_CHECK_GITFLOW_DIGEST, MERGE_MARKERS_GITFLOW_DIGEST, PREVIOUS_GITFLOW_DIGEST, shapeOf, SIGNING_GITFLOW_DIGEST, SIGNING_MAIN_GITFLOW_DIGEST,
  UPGRADE_DIGESTS, UPGRADE_STEPS, upgradeGitflowSteps,
} from "../src/engine/gitflow-upgrade.js";
import { parseFlow } from "../src/flow/load.js";
import type { Flow } from "../src/flow/schema.js";
import { entryFor, shippedEntries, withShippedSet } from "./helpers/gitflow-shapes.js";

// A saved issue-gitflow is upgraded on resume only when its step scripts AND its other fields (routes, pass_if, on_success, …)
// are a shipped version. The shipped fields come from tests/fixtures/gitflow-shipped-shapes.json (mined from the git history once).
const current = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
const fixture = (name: string): Record<string, string[]> | string[] => JSON.parse(readFileSync(resolve("tests/fixtures", `gitflow-before-${name}.json`), "utf8"));
const arr = (name: string): string[] => fixture(name) as string[];
const obj = (name: string): Record<string, string[]> => fixture(name) as Record<string, string[]>;

/** The scripts of the shipped steps for each upgraded digest. */
const SCRIPTS: Record<string, string[]> = {
  [HISTORICAL_GITFLOW_DIGEST]: arr("tested-commit"),
  [PREVIOUS_GITFLOW_DIGEST]: arr("quiet-wait"),
  [DEVELOP_WAIT_GITFLOW_DIGEST]: arr("develop-wait").slice(0, 3),
  [HOTFIX_WAIT_GITFLOW_DIGEST]: arr("develop-wait").slice(3),
  [SIGNING_GITFLOW_DIGEST]: obj("signing").develop!,
  [SIGNING_MAIN_GITFLOW_DIGEST]: obj("signing").main!,
  [BATCH_ROLLBACK_GITFLOW_DIGEST]: obj("batch-rollback").develop!,
  [MERGE_MARKERS_GITFLOW_DIGEST]: obj("merge-markers").steps!,
  [INDEX_CHECK_GITFLOW_DIGEST]: obj("index-check").steps!,
};
const SETS = Object.keys(UPGRADE_STEPS) as ShapeSet[];

const step = (f: Flow, id: string) => {
  const s = f.steps.find((x) => x.id === id);
  if (!s || s.type !== "shell") throw new Error(`no shell step ${id}`);
  return s;
};
const stepsOf = (f: Flow, set: ShapeSet) => UPGRADE_STEPS[set].map((id) => f.steps.find((s) => s.id === id));
const saved = (set: ShapeSet, digest: string): Flow => withShippedSet(current, set, entryFor(set, digest), SCRIPTS[digest]!);

describe("the shipped shapes", () => {
  it("the fixture and SHIPPED_SHAPES are the same (shape, digest) pairs, for each step set", () => {
    const pairs = (list: { shape: string; digests: readonly string[] }[]) => list.flatMap((p) => p.digests.map((d) => `${p.shape}|${d}`)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const set of SETS) {
      const fromFixture = shippedEntries().filter((e) => e.set === set).map((e) => ({ shape: shapeOf({ steps: e.steps as unknown as Flow["steps"] }, UPGRADE_STEPS[set]), digests: e.digests }));
      expect(pairs(SHIPPED_SHAPES[set])).toEqual(pairs(fromFixture));
    }
  });

  it("a shipped shape is paired only with the digests it shipped with", () => {
    // the index-check scripts shipped only with the newest conflict shape: an older shape with them is not a shipped copy
    const newest = SHIPPED_SHAPES.conflict[SHIPPED_SHAPES.conflict.length - 1]!;
    expect(newest.digests).toContain(INDEX_CHECK_GITFLOW_DIGEST);
    for (const p of SHIPPED_SHAPES.conflict.slice(0, -1)) expect(p.digests).not.toContain(INDEX_CHECK_GITFLOW_DIGEST);
  });

  it("an older shipped shape with the scripts it never shipped with is kept as it is", () => {
    // the oldest conflict shape (before the index check) with the index-check scripts: this pair never shipped, so it is kept
    const older = shippedEntries().filter((e) => e.set === "conflict")[0]!;
    expect(SHIPPED_SHAPES.conflict[0]!.digests).not.toContain(INDEX_CHECK_GITFLOW_DIGEST);
    const f = withShippedSet(current, "conflict", older, SCRIPTS[INDEX_CHECK_GITFLOW_DIGEST]!);
    const before = structuredClone(f);
    expect(shapeOf(f, UPGRADE_STEPS.conflict)).not.toBe(shapeOf(current, UPGRADE_STEPS.conflict));
    expect(upgradeGitflowSteps(f)).toBe(false);
    expect(f.steps).toEqual(before.steps);
  });

  it("every upgraded digest has at least one shipped shape", () => {
    for (const set of SETS) {
      for (const d of UPGRADE_DIGESTS[set]) {
        expect(shippedEntries().some((e) => e.set === set && e.digests.includes(d)), `${set} ${d}`).toBe(true);
        expect(SCRIPTS[d], d).toBeDefined();
      }
    }
  });

  it("shapeOf ignores key order and the script, and changes with a route", () => {
    const a = { steps: [{ id: "x", type: "shell", run: "one", routes: [{ if: "^A", goto: "b" }], on_success: "c" }] } as unknown as Flow;
    const b = { steps: [{ on_success: "c", routes: [{ goto: "b", if: "^A" }], run: "two", type: "shell", id: "x" }] } as unknown as Flow;
    const c = { steps: [{ id: "x", type: "shell", run: "one", routes: [{ if: "^B", goto: "b" }], on_success: "c" }] } as unknown as Flow;
    expect(shapeOf(a, ["x"])).toBe(shapeOf(b, ["x"]));
    expect(shapeOf(a, ["x"])).not.toBe(shapeOf(c, ["x"]));
    expect(shapeOf(a, ["x"])).not.toBe(shapeOf(a, ["x", "missing"]));
  });
});

describe("a saved run with the steps of a shipped version", () => {
  for (const e of shippedEntries()) {
    for (const digest of e.digests) {
      it(`is upgraded: ${e.set} ${digest.slice(0, 8)} (${e.commits[0]})`, () => {
        const f = withShippedSet(current, e.set, e, SCRIPTS[digest]!);
        expect(upgradeGitflowSteps(f)).toBe(true);
        expect(stepsOf(f, e.set)).toEqual(stepsOf(current, e.set));
        expect(() => parseFlow(stringify(f))).not.toThrow();
        expect(upgradeGitflowSteps(f)).toBe(false);
      });
    }
  }

  it("historical scripts with the current fields are upgraded too", () => {
    const f = structuredClone(current);
    ["merge_develop", "test_develop", "push_develop"].forEach((id, i) => {
      step(f, id).run = SCRIPTS[HISTORICAL_GITFLOW_DIGEST]![i]!;
    });
    expect(upgradeGitflowSteps(f)).toBe(true);
    expect(stepsOf(f, "develop")).toEqual(stepsOf(current, "develop"));
  });
});

describe("a customized copy", () => {
  it("a shipped-script copy with its own pass_if keeps its steps", () => {
    const f = saved("conflict", INDEX_CHECK_GITFLOW_DIGEST);
    step(f, "finish_merge").pass_if = "^CUSTOM";
    const before = structuredClone(f);
    expect(upgradeGitflowSteps(f)).toBe(false);
    expect(f.steps).toEqual(before.steps);
  });

  it("a shipped-script copy with its own route keeps its steps", () => {
    const f = saved("back", HOTFIX_WAIT_GITFLOW_DIGEST);
    const mb = step(f, "merge_back");
    mb.routes = [...(mb.routes ?? []), { if: "^MINE", goto: "fail" }];
    const before = structuredClone(f);
    expect(upgradeGitflowSteps(f)).toBe(false);
    expect(f.steps).toEqual(before.steps);
  });

  it("a changed on_success on any step of the set keeps the steps", () => {
    for (const id of UPGRADE_STEPS.conflict) {
      const f = saved("conflict", MERGE_MARKERS_GITFLOW_DIGEST);
      step(f, id).on_success = "my_step";
      const before = structuredClone(f);
      expect(upgradeGitflowSteps(f), id).toBe(false);
      expect(f.steps).toEqual(before.steps);
    }
  });

  it("a customized pre-signing develop copy is not changed, and is refused", () => {
    const f = saved("develop", SIGNING_GITFLOW_DIGEST);
    step(f, "push_develop").pass_if = "^CUSTOM";
    const before = structuredClone(f);
    expect(upgradeGitflowSteps(f)).toBe(false);
    expect(f.steps).toEqual(before.steps);
    expect(gitflowRefusal(f)).toContain("before commits were signed");
  });

  it("a customized pre-signing main copy is not changed, and is refused", () => {
    const f = saved("main", SIGNING_MAIN_GITFLOW_DIGEST);
    const mm = step(f, "merge_main");
    mm.routes = [...(mm.routes ?? []), { if: "^MINE", goto: "fail" }];
    const before = structuredClone(f);
    expect(upgradeGitflowSteps(f)).toBe(false);
    expect(f.steps).toEqual(before.steps);
    expect(gitflowRefusal(f)).toContain("before commits were signed");
  });

  it("an unchecked push with its own on_success is not changed, and is refused for the push", () => {
    const f = saved("develop", HISTORICAL_GITFLOW_DIGEST);
    step(f, "test_develop").on_success = "my_step";
    const before = structuredClone(f);
    expect(upgradeGitflowSteps(f)).toBe(false);
    expect(f.steps).toEqual(before.steps);
    expect(gitflowRefusal(f)).toContain("without checking the tested commit");
  });

  it("a customized batch-rollback copy (already signed) is kept and not refused", () => {
    const f = saved("develop", BATCH_ROLLBACK_GITFLOW_DIGEST);
    step(f, "push_develop").pass_if = "^CUSTOM";
    expect(upgradeGitflowSteps(f)).toBe(false);
    expect(gitflowRefusal(f)).toBeUndefined();
  });

  it("a shipped pre-signing copy is upgraded, so it is not refused afterwards", () => {
    const f = saved("develop", SIGNING_GITFLOW_DIGEST);
    expect(upgradeGitflowSteps(f)).toBe(true);
    expect(gitflowRefusal(f)).toBeUndefined();
  });

  it("only the set that is shipped is replaced when the others are customized", () => {
    const f = withShippedSet(saved("develop", BATCH_ROLLBACK_GITFLOW_DIGEST), "conflict", entryFor("conflict", MERGE_MARKERS_GITFLOW_DIGEST), SCRIPTS[MERGE_MARKERS_GITFLOW_DIGEST]!);
    step(f, "push_develop").pass_if = "^CUSTOM";
    const develop = structuredClone(stepsOf(f, "develop"));
    expect(upgradeGitflowSteps(f)).toBe(true);
    expect(stepsOf(f, "develop")).toEqual(develop);
    expect(stepsOf(f, "conflict")).toEqual(stepsOf(current, "conflict"));
  });
});
