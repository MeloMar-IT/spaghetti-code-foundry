import { describe, expect, it } from "vitest";
import config from "../vitest.config.js";
import { capTests, closeness, CappedSequencer, QUICK_CAP, SLOW_TESTS } from "./helpers/quick-cap.js";

const t = (n: string) => `tests/${n}.test.ts`;
const none = () => "";

describe("the cap on the quick tests", () => {
  it("is the sequencer of the test run", () => {
    expect(config.test!.sequence!.sequencer).toBe(CappedSequencer);
    expect(QUICK_CAP).toBe(150);
  });

  it("ranks the changed test, then the name, then the import, then the rest", () => {
    const changed = ["src/queue/watcher.ts", "tools/test-slot", t("mine")];
    expect(closeness(t("mine"), none, changed)).toBe(0);
    expect(closeness(t("watcher-labels"), none, changed)).toBe(1);
    expect(closeness(t("test-slot"), none, changed)).toBe(1);
    expect(closeness(t("a"), () => 'from "../src/queue/watcher.js"', changed)).toBe(2);
    expect(closeness(t("b"), () => 'resolve("tools/test-slot")', changed)).toBe(2);
    expect(closeness(t("c"), () => 'from "../src/queue/scheduler.js"', changed)).toBe(3);
  });

  it("leaves a selection up to the cap as it is", () => {
    expect(capTests([t("b"), t("a")], ["src/x.ts"], none, 2)).toEqual([t("b"), t("a")]);
    expect(capTests([t("b"), t("a")], ["src/x.ts"], none, 0)).toEqual([t("b"), t("a")]);
  });

  it("runs only the close tests above the cap, and never more than the cap", () => {
    const all = [t("other"), t("uses-it"), t("x"), t("x-more")];
    const read = (f: string) => (f === t("uses-it") ? '"../src/x.js"' : "");
    expect(capTests(all, ["src/x.ts"], read, 3)).toEqual([t("x-more"), t("x"), t("uses-it")]);
    expect(capTests(all, ["src/x.ts"], read, 2)).toEqual([t("x-more"), t("x")]);
  });

  it("runs a slow file only when it, or its subject, changed", () => {
    const all = [...SLOW_TESTS, t("other")];
    const read = () => '"tools/story"';
    expect(capTests(all, ["tools/story"], read, 3)).toEqual([t("other")]);
    expect(capTests(all, [t("gitflow")], none, 3)).toEqual([t("gitflow")]);
  });

  it("still runs some tests when nothing is close", () => {
    expect(capTests([t("b"), t("a"), t("watch")], ["package.json"], none, 2)).toEqual([t("a"), t("b")]);
  });
});
