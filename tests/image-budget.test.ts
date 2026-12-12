import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { BUDGET_FILE, compare, compareImages, main, parseBytes, parseImageSizes, parseMemUsage, readBudget } from "../scripts/image-budget.mjs";

const read = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const MiB = 1024 ** 2;

describe("parseBytes", () => {
  it("reads numbers with and without a unit", () => {
    expect(parseBytes("85.3MiB")).toBe(Math.round(85.3 * MiB));
    expect(parseBytes("85.3 MiB")).toBe(Math.round(85.3 * MiB));
    expect(parseBytes("1.5GiB")).toBe(1.5 * 1024 ** 3);
    expect(parseBytes("512KiB")).toBe(512 * 1024);
    expect(parseBytes("100B")).toBe(100);
    expect(parseBytes("2GB")).toBe(2e9);
    expect(parseBytes("1.2kB")).toBe(1200);
    expect(parseBytes("123456")).toBe(123456);
    expect(parseBytes(" 42 \n")).toBe(42);
  });

  it("rejects what is not a positive safe integer of bytes", () => {
    for (const bad of ["", "abc", "-5MiB", "0B", "0.2B", "12XB", "1e5", "9".repeat(400), "9".repeat(20), `${"1".repeat(50000)}x`]) {
      expect(() => parseBytes(bad), bad.slice(0, 20)).toThrow(/Cannot read a size/);
    }
  });
});

describe("parseMemUsage", () => {
  it("takes the part before the slash, trimmed", () => {
    expect(parseMemUsage("85.3MiB / 15.61GiB")).toBe(Math.round(85.3 * MiB));
  });
  it("rejects a stopped container and empty values", () => {
    for (const bad of ["0B / 0B", "", "--", " / 1GiB"]) expect(() => parseMemUsage(bad)).toThrow(/Cannot read a size/);
  });
});

describe("readBudget", () => {
  it("accepts none, one or two keys", () => {
    expect(readBudget(undefined)).toEqual({});
    expect(readBudget('{"image_bytes": 5}')).toEqual({ image_bytes: 5 });
    expect(readBudget('{"image_bytes": 5, "idle_memory_bytes": 7}')).toEqual({ image_bytes: 5, idle_memory_bytes: 7 });
  });
  it("rejects a broken file", () => {
    expect(() => readBudget("{")).toThrow(/not valid JSON/);
    expect(() => readBudget("[]")).toThrow(/JSON object/);
    expect(() => readBudget("null")).toThrow(/JSON object/);
    expect(() => readBudget('{"image_byte": 1}')).toThrow(/Unknown key "image_byte"/);
    for (const v of ["-1", "0", "1.5", '"1"']) expect(() => readBudget(`{"image_bytes": ${v}}`)).toThrow(/positive integer/);
  });
});

describe("compare", () => {
  const budget = { image_bytes: 1000, idle_memory_bytes: 1000 };
  it("passes equal, lower and exactly +10%", () => {
    expect(compare({ image_bytes: 1000, idle_memory_bytes: 1000 }, budget).ok).toBe(true);
    expect(compare({ image_bytes: 10, idle_memory_bytes: 10 }, budget).ok).toBe(true);
    expect(compare({ image_bytes: 1100, idle_memory_bytes: 1100 }, budget).ok).toBe(true);
  });
  it("fails more than 10% and names the value, budget and limit", () => {
    const r = compare({ image_bytes: 1101, idle_memory_bytes: 1000 }, budget);
    expect(r.ok).toBe(false);
    const line = r.lines.find((l) => l.startsWith("image_bytes"));
    expect(line).toContain("over budget");
    expect(line).toContain("1101");
    expect(line).toContain("budget 1000");
    expect(line).toContain("limit 1100");
  });
  it("fails when only the memory is over", () => {
    expect(compare({ image_bytes: 900, idle_memory_bytes: 1101 }, budget).ok).toBe(false);
  });
  it("passes and reports a missing budget", () => {
    const m = { image_bytes: 5, idle_memory_bytes: 6 };
    expect(compare(m, {})).toMatchObject({ ok: true, missing: ["image_bytes", "idle_memory_bytes"] });
    expect(compare(m, { image_bytes: 5 })).toMatchObject({ ok: true, missing: ["idle_memory_bytes"] });
  });
});

describe("main", () => {
  function run(env: Record<string, string>, file?: string) {
    const out: string[] = [];
    const err: string[] = [];
    const readFile = vi.fn((_p: string) => file);
    const appendSummary = vi.fn((_s: string) => undefined);
    const code = main({ env, readFile, out: (s) => out.push(s), err: (s) => err.push(s), appendSummary });
    return { code, out: out.join(""), err: err.join(""), readFile, appendSummary };
  }
  const env = { IMAGE_SIZE: "1000", IDLE_MEMORY: "2000B / 7GiB" };

  it("passes with no budget file and prints the JSON to commit", () => {
    const r = run(env);
    expect(r.code).toBe(0);
    expect(r.out).toContain("no budget yet");
    const json = r.out.slice(r.out.indexOf("{"));
    expect(JSON.parse(json)).toEqual({ image_bytes: 1000, idle_memory_bytes: 2000 });
    expect(r.readFile).toHaveBeenCalledWith(BUDGET_FILE);
  });
  it("fails over budget and says how to raise it", () => {
    const r = run(env, '{"image_bytes": 500, "idle_memory_bytes": 2000}');
    expect(r.code).toBe(1);
    expect(r.out).toContain("raise the budget on purpose");
    expect(JSON.parse(r.out.slice(r.out.indexOf("{\n")))).toEqual({ image_bytes: 1000, idle_memory_bytes: 2000 });
  });
  it("passes within budget without a JSON block", () => {
    const r = run(env, '{"image_bytes": 1000, "idle_memory_bytes": 2000}');
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("{");
  });
  it("returns 2 for a value it cannot read", () => {
    expect(run({ ...env, IMAGE_SIZE: "big" }).code).toBe(2);
    const r = run({ IMAGE_SIZE: "1000" });
    expect(r.code).toBe(2);
    expect(r.err).toContain("Cannot read a size");
  });
  it("returns 1 for a broken budget file and names it", () => {
    const r = run({ ...env, IMAGE_BUDGET_FILE: "x/budget.json" }, "{");
    expect(r.code).toBe(1);
    expect(r.err).toContain("fix x/budget.json");
    expect(r.readFile).toHaveBeenCalledWith("x/budget.json");
  });
  it("writes the summary only when GITHUB_STEP_SUMMARY is set", () => {
    expect(run(env).appendSummary).not.toHaveBeenCalled();
    const r = run({ ...env, GITHUB_STEP_SUMMARY: "/tmp/summary.md" });
    expect(r.appendSummary).toHaveBeenCalledWith(expect.stringContaining("image_bytes"));
  });
});

describe("readBudget with images", () => {
  it("accepts images alone, with the server keys, and the old file", () => {
    expect(readBudget('{"images":{"base":{"image_bytes":5}}}')).toEqual({ images: { base: { image_bytes: 5 } } });
    const both = '{"image_bytes":5,"idle_memory_bytes":7,"images":{"java":{"image_bytes":9}}}';
    expect(readBudget(both)).toMatchObject({ image_bytes: 5, images: { java: { image_bytes: 9 } } });
    expect(readBudget('{"image_bytes": 5, "idle_memory_bytes": 7}')).toEqual({ image_bytes: 5, idle_memory_bytes: 7 });
  });
  it("rejects a bad images entry", () => {
    const bad = [
      '{"images":[]}', '{"images":null}', '{"images":{"Base":{"image_bytes":1}}}', '{"images":{"../x":{"image_bytes":1}}}',
      '{"images":{"base":5}}', '{"images":{"base":{"idle_memory_bytes":1}}}', '{"images":{"base":{"image_bytes":0}}}',
    ];
    for (const b of bad) expect(() => readBudget(b), b).toThrow();
  });
});

describe("parseImageSizes", () => {
  it("reads pairs separated by spaces, new lines or commas", () => {
    expect(parseImageSizes("base=100 java=2GB")).toEqual({ base: 100, java: 2e9 });
    expect(parseImageSizes(" base=1\njava=2\n")).toEqual({ base: 1, java: 2 });
    expect(parseImageSizes("base=1,java=2")).toEqual({ base: 1, java: 2 });
  });
  it("rejects bad input", () => {
    for (const bad of ["", "base", "Base=1", "base=1 base=2", "base=abc", "base=0"]) {
      expect(() => parseImageSizes(bad), bad).toThrow(/Cannot read a size/);
    }
  });
});

describe("compareImages", () => {
  const budget = { images: { java: { image_bytes: 1000 } } };
  it("passes equal, lower and exactly +10%", () => {
    for (const n of [1000, 10, 1100]) expect(compareImages({ java: n }, budget).ok).toBe(true);
  });
  it("fails above +10% and names the image, value, budget and limit", () => {
    const r = compareImages({ java: 1101 }, budget);
    expect(r.ok).toBe(false);
    const line = r.lines[0] ?? "";
    for (const part of ["image java", "over budget", "1101", "budget 1000", "limit 1100"]) expect(line).toContain(part);
  });
  it("passes an image without a budget and lists it", () => {
    expect(compareImages({ go: 5 }, budget)).toMatchObject({ ok: true, missing: ["go"] });
  });
});

describe("main with IMAGE_SIZES", () => {
  function run(env: Record<string, string>, file?: string) {
    const out: string[] = [];
    const err: string[] = [];
    const code = main({ env, readFile: () => file, out: (s) => out.push(s), err: (s) => err.push(s) });
    return { code, out: out.join(""), err: err.join("") };
  }
  const json = (out: string): unknown => JSON.parse(out.slice(out.indexOf("{\n")));

  it("passes with no budget file and prints the whole file to commit", () => {
    const r = run({ IMAGE_SIZES: "base=100 java=200" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("no budget yet");
    const printed = json(r.out);
    expect(printed).toEqual({ images: { base: { image_bytes: 100 }, java: { image_bytes: 200 } } });
    expect(readBudget(JSON.stringify(printed))).toEqual(printed);
  });
  it("fails over budget and keeps the other entries in the printed file", () => {
    const file = '{"image_bytes":5,"idle_memory_bytes":7,"images":{"base":{"image_bytes":100},"go":{"image_bytes":50}}}';
    const r = run({ IMAGE_SIZES: "base=111 java=200" }, file);
    expect(r.code).toBe(1);
    expect(r.out).toContain("image base: over budget");
    const printed = json(r.out);
    expect(printed).toEqual({
      image_bytes: 5, idle_memory_bytes: 7,
      images: { base: { image_bytes: 111 }, go: { image_bytes: 50 }, java: { image_bytes: 200 } },
    });
    expect(readBudget(JSON.stringify(printed))).toEqual(printed);
  });
  it("passes within budget without a JSON block", () => {
    const r = run({ IMAGE_SIZES: "base=110" }, '{"images":{"base":{"image_bytes":100}}}');
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("{");
  });
  it("returns 2 for a size it cannot read", () => {
    const r = run({ IMAGE_SIZES: "base=big" });
    expect(r.code).toBe(2);
    expect(r.err).toContain("Cannot read a size");
  });
  it("keeps the images entries in server mode output", () => {
    const r = run({ IMAGE_SIZE: "1000", IDLE_MEMORY: "2000B / 7GiB" }, '{"images":{"base":{"image_bytes":100}}}');
    expect(r.code).toBe(0);
    expect(json(r.out)).toEqual({ images: { base: { image_bytes: 100 } }, image_bytes: 1000, idle_memory_bytes: 2000 });
  });
});

describe("the committed budget file", () => {
  it("is valid when present", () => {
    const text = existsSync(new URL(`../${BUDGET_FILE}`, import.meta.url)) ? read(BUDGET_FILE) : undefined;
    expect(typeof readBudget(text)).toBe("object");
  });
});

interface Step { name?: string; uses?: string; with?: Record<string, unknown>; env?: Record<string, string>; run?: string }
interface Workflow {
  on: { pull_request: unknown; workflow_dispatch: unknown };
  permissions: Record<string, string>;
  jobs: Record<string, { permissions?: unknown; env: Record<string, string>; steps: Step[] }>;
}

describe("image-budget workflow", () => {
  const text = read(".github/workflows/image-budget.yml");
  const wf = parse(text) as Workflow;
  const jobs = Object.values(wf.jobs);
  const steps = jobs.flatMap((j) => j.steps);
  const runs = steps.map((s) => s.run ?? "");

  it("runs for every pull request and is read-only", () => {
    expect(Object.keys(wf.on)).toContain("pull_request");
    expect(wf.on.pull_request === null || !("branches" in (wf.on.pull_request as object))).toBe(true);
    expect(wf.permissions).toEqual({ contents: "read" });
    for (const j of jobs) expect(j.permissions).toBeUndefined();
  });
  it("has no secrets, login, push or expression in a script", () => {
    for (const bad of ["secrets.", "docker push", "docker login", "packages:"]) expect(text).not.toContain(bad);
    for (const r of runs) expect(r).not.toContain("${{");
    const checkout = steps.find((s) => s.uses?.startsWith("actions/checkout"));
    expect(checkout?.with?.["persist-credentials"]).toBe(false);
  });
  it("builds, measures, waits and compares", () => {
    const measure = steps.find((s) => s.name === "Measure")?.run ?? "";
    expect(runs.some((r) => r.includes("docker build"))).toBe(true);
    expect(measure).toContain("docker image inspect");
    expect(measure).toContain("healthy");
    expect(measure).toContain('sleep "$IDLE_SECONDS"');
    expect(measure).toContain("docker stats --no-stream");
    expect(Number.parseInt(jobs[0]?.env.IDLE_SECONDS ?? "", 10)).toBeGreaterThan(0);
    const compareStep = wf.jobs.budget?.steps.find((s) => s.run === "node scripts/image-budget.mjs");
    expect(Object.keys(compareStep?.env ?? {}).sort((a, b) => (a < b ? -1 : 1))).toEqual(["IDLE_MEMORY", "IMAGE_SIZE"]);
  });
  it("compares the run images with IMAGE_SIZES only", () => {
    const compareStep = wf.jobs["run-images"]?.steps.find((s) => s.run === "node scripts/image-budget.mjs");
    expect(Object.keys(compareStep?.env ?? {})).toEqual(["IMAGE_SIZES"]);
    expect(Object.keys(wf.jobs)[0]).toBe("budget");
  });
  it("uses the documented budget file", () => {
    expect(BUDGET_FILE).toBe(".github/image-budget.json");
  });
});
