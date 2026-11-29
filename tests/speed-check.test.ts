import { describe, expect, it } from "vitest";
import { cpuMsOf, loadScale, median, referenceWork, speedNote, speedProblems, type SpeedOptions, type SpeedSample } from "./helpers/speed.js";

const O: SpeedOptions = { limitMs: 200, maxParses: 1 };
const cpu = (...v: number[]): SpeedSample[] => v.map((cpuMs) => ({ cpuMs, wallMs: cpuMs, parses: 1 }));
/** The same calls, each with a reference timing of `ref` ms against a quiet value of `quiet` ms. */
const loaded = (ref: number, quiet: number, ...v: number[]) =>
  [cpu(...v).map((s) => ({ ...s, refMs: ref })), { ...O, quietRefMs: quiet }] as const;
const problems = (...a: ReturnType<typeof loaded>) => speedProblems("x", ...a);
const five = (v: number) => [v, v, v, v, v];

describe("median", () => {
  it("takes the middle value, or the mean of the two middle ones", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(median([])).toBeNaN();
  });
});

describe("speedProblems", () => {
  it("passes a median under the limit", () => expect(speedProblems("x", cpu(...five(190)), O)).toEqual([]));

  it("fails a median over the limit, and lists the numbers", () => {
    const p = speedProblems("x", cpu(210, 205, 220, 190, 230), O);
    expect(p).toHaveLength(2);
    expect(p[0]).toContain("median 210");
    expect(p[0]).toContain("not under 200 ms");
    expect(p[1]).toContain("CPU 210, 205, 220, 190, 230 ms");
  });

  it("fails a median of exactly the limit", () => expect(speedProblems("x", cpu(...five(200)), O)[0]).toContain("median 200"));

  it("fails an outlier call, from twice the limit on", () => {
    expect(speedProblems("x", cpu(100, 100, 450, 100, 100), O)[0]).toContain("call 3");
    expect(speedProblems("x", cpu(100, 100, 400, 100, 100), O)[0]).toContain("call 3");
    expect(speedProblems("x", cpu(100, 100, 399, 100, 100), O)).toEqual([]);
  });

  it("passes a high call that is not over 3 × the median", () => {
    expect(speedProblems("x", cpu(150, 150, 420, 150, 150), O)).toEqual([]);
    expect(speedProblems("x", cpu(150, 150, 450, 150, 150), O)).toEqual([]);
  });

  it("passes a tiny endpoint with a spike", () => expect(speedProblems("x", cpu(2, 2, 9, 2, 2), O)).toEqual([]));

  it("raises both limits by 2.5 when the reference is 2.5 × the quiet value", () => {
    expect(problems(...loaded(25, 10, ...five(450)))).toEqual([]);
    expect(problems(...loaded(25, 10, 100, 100, 950, 100, 100))).toEqual([]);
    expect(problems(...loaded(25, 10, 100, 100, 1000, 100, 100))[0]).toContain("call 3");
    expect(speedNote("x", ...loaded(25, 10, ...five(450)))).toContain("limits ×2.50 (median under 500 ms, an outlier from 1000 ms)");
  });

  it("does not scale at 1.9 × or at exactly 2 ×", () => {
    for (const ref of [19, 20]) {
      expect(problems(...loaded(ref, 10, ...five(450)))[0]).toContain("not under 200 ms");
      expect(speedNote("x", ...loaded(ref, 10, ...five(450)))).toBeUndefined();
    }
  });

  it("still fails an endpoint that is 5 × slower under load", () => {
    expect(problems(...loaded(25, 10, ...five(750)))[0]).toContain("not under 500 ms");
  });

  it("lists every CPU, wall and reference time, the quiet value and the scale in a failure", () => {
    const samples = [0, 1, 2, 3, 4].map((i) => ({ cpuMs: 610 + 10 * i, wallMs: 701 + i, parses: 1, refMs: (251 + i) / 10 }));
    const out = speedProblems("x", samples, { ...O, quietRefMs: 10 });
    expect(out.at(-1)).toBe(
      "x: CPU 610, 620, 630, 640, 650 ms; wall 701, 702, 703, 704, 705 ms; " +
      "reference 25.1, 25.2, 25.3, 25.4, 25.5 ms; quiet reference 10.0 ms; scale 2.53",
    );
  });

  it("says when there is no reference and no quiet value", () => {
    const last = speedProblems("x", cpu(...five(300)), O).at(-1);
    expect(last).toContain("reference none; quiet reference none; scale 1.00");
  });

  it("does not scale samples without a reference", () => {
    expect(speedProblems("x", cpu(...five(450)), { ...O, quietRefMs: 10 })[0]).toContain("not under 200 ms");
  });

  it("does not judge wall time", () => expect(speedProblems("x", [{ cpuMs: 50, wallMs: 900, parses: 1 }], O)).toEqual([]));

  it("fails two parses in one call", () => {
    const p = speedProblems("x", [{ cpuMs: 10, wallMs: 10, parses: 2 }], O);
    expect(p).toHaveLength(2);
    expect(p[0]).toContain("parsed 2 run files");
  });

  it("fails an empty list", () => expect(speedProblems("x", [], O)).toEqual(["x: no calls"]));
});

describe("loadScale", () => {
  it("is 1 with no references or no usable quiet value", () => {
    expect(loadScale([], 10)).toBe(1);
    for (const quiet of [undefined, 0, -1, NaN, Infinity]) expect(loadScale([30], quiet)).toBe(1);
  });

  it("is the median reference over the quiet value, when that is more than 2", () => {
    expect(loadScale([25, 25, 25], 10)).toBe(2.5);
    expect(loadScale([10, 50, 50], 10)).toBe(5);
    expect(loadScale([19], 10)).toBe(1);
  });
});

describe("the reference workload", () => {
  it("returns the same checksum every time", () => {
    const sum = referenceWork();
    expect(Number.isInteger(sum)).toBe(true);
    expect(referenceWork()).toBe(sum);
  });

  it("is timed by running it once", () => {
    let runs = 0;
    expect(cpuMsOf(() => ++runs)).toBeGreaterThanOrEqual(0);
    expect(runs).toBe(1);
  });
});
