import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { installFakeDom } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
let restore: () => void;
let mod: any;
beforeAll(async () => {
  restore = installFakeDom();
  mod = await import("../ui/run-test-times.js" as string);
});
afterAll(() => restore());

const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
const entry = (file: string, time = 1, result = "passed", tests = 2) => ({ file, tests, time, result });
const view = (slowest: any[] = [entry("a.test.ts", 65, "failed"), entry("b.test.ts", 12.34), entry("c.test.ts", 0.42, "skipped")], over: any = {}): any => ({
  runId: "r1", state: "available", at: "2026-01-31T12:00:00.000Z", total: { files: slowest.length, tests: 412, time: 92, result: "failed" }, slowest, ...over,
});

describe("testTimesModel", () => {
  it("gives the rows, the total and the time of the report", () => {
    const m = mod.testTimesModel(view());
    expect(m.show).toBe(true);
    expect(m.rows).toEqual([
      { file: "a.test.ts", time: "1 min 5 s", tests: "2", result: "Failed", tone: "fail" },
      { file: "b.test.ts", time: "12.3 s", tests: "2", result: "Passed", tone: "ok" },
      { file: "c.test.ts", time: "0.42 s", tests: "2", result: "Skipped", tone: "sem-neutral" },
    ]);
    expect(m.total).toBe("Total: 412 tests in 3 files, 1 min 32 s — Failed");
    expect(m.more).toBe("");
    expect(m.at).toMatch(/^Recorded /);
  });

  it("says how many files there are above 10, and shows no more than 10", () => {
    const m = mod.testTimesModel(view(Array.from({ length: 12 }, (_, i) => entry(`f${i}`)), { total: { files: 87, tests: 1, time: 1, result: "passed" } }));
    expect(m.rows).toHaveLength(10);
    expect(m.more).toBe("The 10 slowest of 87 files.");
    expect(m.total).toContain("1 test in 87 files");
  });

  it.each([
    ["nothing", undefined],
    ["no file", { state: "absent", slowest: [] }],
    ["an empty list", view([])],
    ["no list", view(undefined, { slowest: "x" })],
    ["only bad rows", view([null, { file: 1 }, entry("a", Number.NaN), entry("b", 1, "constructor")])],
  ])("shows nothing for %s", (_name, v) => {
    expect(mod.testTimesModel(v)).toEqual({ show: false });
  });

  const sizes = { small: { files: 1, tests: 3, time: 0.42 }, medium: { files: 2, tests: 4, time: 65 }, large: { files: 0, tests: 0, time: 0 } };
  it("makes three size rows, and none for bad input", () => {
    expect(mod.sizeRows(sizes)).toEqual([
      { size: "Small", files: "1", tests: "3", time: "0.42 s" },
      { size: "Medium", files: "2", tests: "4", time: "1 min 5 s" },
      { size: "Large", files: "0", tests: "0", time: "0.00 s" },
    ]);
    for (const bad of [undefined, null, "x", { ...sizes, large: undefined }, { ...sizes, small: { files: 1, tests: 1, time: Number.NaN } }, { ...sizes, small: { files: -1, tests: 1, time: 1 } }]) {
      expect(mod.sizeRows(bad)).toEqual([]);
    }
  });

  it("puts the size rows in the model only when there are sizes", () => {
    expect(mod.testTimesModel(view(undefined, { sizes })).sizes).toHaveLength(3);
    expect(mod.testTimesModel(view()).sizes).toEqual([]);
  });

  it("words times on both sides of the limits", () => {
    expect([0, 9.999, 59.4, 59.97, 125].map(mod.secondsText)).toEqual(["0.00 s", "10.0 s", "59.4 s", "1 min 0 s", "2 min 5 s"]);
  });
});

describe("testTimesSection", () => {
  const built = async (load: () => Promise<unknown>) => {
    const section = mod.testTimesSection({ load });
    const node = section.build();
    await flush();
    return { section, node };
  };

  it("stays hidden before the load, without the file and when loading fails", async () => {
    expect(mod.testTimesSection({ load: () => new Promise(() => {}) }).build().hidden).toBe(true);
    expect((await built(async () => ({ state: "absent", slowest: [] }))).node.hidden).toBe(true);
    expect((await built(async () => { throw new Error("no"); })).node.hidden).toBe(true);
  });

  it("shows a table with the title and the total", async () => {
    const { node } = await built(async () => view());
    expect(node.hidden).toBe(false);
    expect(node.all("h3")[0].textContent).toBe("Slowest test files");
    expect(node.all("tr")).toHaveLength(4);
    expect(node.all("th").map((n: any) => n.textContent)).toEqual(["File", "Time", "Tests", "Result"]);
    expect(node.textContent).toContain("Total: 412 tests");
  });

  it("draws a second table with a visible heading when the view has sizes, and none otherwise", async () => {
    const withSizes = await built(async () => view(undefined, { sizes: { small: { files: 1, tests: 3, time: 1 }, medium: { files: 2, tests: 4, time: 2 }, large: { files: 0, tests: 0, time: 0 } } }));
    expect(withSizes.node.all("table")).toHaveLength(2);
    expect(withSizes.node.all("h4").map((n: any) => n.textContent)).toEqual(["Time per test size"]);
    expect(withSizes.node.all("th").map((n: any) => n.textContent).slice(4)).toEqual(["Size", "Files", "Tests", "Time"]);
    expect((await built(async () => view())).node.all("table")).toHaveLength(1);
  });

  it("shows only the reason for a file that cannot be read", async () => {
    const { node } = await built(async () => ({ state: "unreadable", problem: { reason: "Cannot be read." }, slowest: [] }));
    expect(node.hidden).toBe(false);
    expect(node.textContent).toBe("Slowest test filesCannot be read.");
    expect(node.all("table")).toHaveLength(0);
  });

  it("puts a file name in as text, never as HTML", async () => {
    const name = "<img src=x onerror=alert(1)>.test.ts";
    const { node } = await built(async () => view([entry(name)]));
    expect(node.textContent).toContain(name);
    expect(node.all("img")).toHaveLength(0);
  });

  it("loads again when the run finishes or gets a step, not otherwise", async () => {
    const load = vi.fn(async () => view());
    const { section } = await built(load);
    const s = { history: [{}] };
    section.update(s, undefined);
    section.update({ history: [{}] }, s);
    expect(load).toHaveBeenCalledTimes(1);
    section.update({ history: [{}, {}] }, s);
    section.update({ ...s, finishedAt: "2026-01-31T12:00:00.000Z" }, s);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("hides again when a later test step left no times", async () => {
    const load = vi.fn(async (): Promise<unknown> => view());
    const { section, node } = await built(load);
    load.mockResolvedValue({ state: "absent", slowest: [] });
    section.update({ history: [{}] }, { history: [] });
    await flush();
    expect(node.hidden).toBe(true);
    expect(node.all("table")).toHaveLength(0);
  });

  it("ignores an older answer that arrives late", async () => {
    const waiting: ((v: unknown) => void)[] = [];
    const { section, node } = await built(() => new Promise((r) => waiting.push(r)));
    section.update({ history: [{}] }, { history: [] });
    waiting[1]!(view([entry("new.test.ts")]));
    await flush();
    waiting[0]!(view([entry("old.test.ts")]));
    await flush();
    expect(node.textContent).toContain("new.test.ts");
    expect(node.textContent).not.toContain("old.test.ts");
  });
});
