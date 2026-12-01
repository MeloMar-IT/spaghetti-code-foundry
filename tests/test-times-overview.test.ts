import { describe, expect, it } from "vitest";
import type { RunBrief } from "../src/engine/state.js";
import { aggregateTestTimes, isSlower, median, parseTestTimes, type TestTimeSample } from "../src/monitor/test-times.js";
import { collectTestTimes, visibleTestTimeBriefs } from "../src/server/api-test-times.js";

const NOW = Date.parse("2026-10-10T12:00:00.000Z");
const DAY = 86_400_000;
const iso = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString();
const report = (files: unknown, extra: object = {}) => JSON.stringify({ version: 1, at: iso(1), files, ...extra });
const sample = (daysAgo: number, times: Record<string, number>, repo = "acme/app"): TestTimeSample => ({
  repo, runId: `r${daysAgo}`, at: NOW - daysAgo * DAY, files: Object.entries(times).map(([file, time]) => ({ file, time })),
});

describe("parseTestTimes", () => {
  it("reads a report as tools/test-times.mjs writes it", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const tool: any = await import("../tools/test-times.mjs" as string);
    const text = JSON.stringify(tool.summarize([{ file: "a.test.ts", tests: 2, time: 1.5, result: "passed" }], "json", new Date(NOW)));
    expect(parseTestTimes(text)).toEqual({ at: NOW, files: [{ file: "a.test.ts", time: 1.5 }] });
  });

  it("gives undefined for text that is not a version 1 report", () => {
    for (const text of ["{", "null", "[]", report([], { version: 2 }), report("x")]) expect(parseTestTimes(text)).toBeUndefined();
  });

  it("skips unusable entries and keeps the first of a file", () => {
    const text = report([null, { time: 1 }, { file: "", time: 1 }, { file: 3, time: 1 }, { file: "n", time: -1 }, { file: "s", time: "1" }, { file: "a", time: 1 }, { file: "a", time: 9 }]);
    expect(parseTestTimes(text)!.files).toEqual([{ file: "a", time: 1 }]);
    expect(parseTestTimes('{"version":1,"files":[{"file":"a","time":1e999}]}')).toEqual({ files: [] });
  });

  it("accepts no files and drops a bad time stamp", () => {
    expect(parseTestTimes(report([], { at: "soon" }))).toEqual({ files: [] });
  });

  it("keeps every file of a large report", () => {
    const files = Array.from({ length: 5001 }, (_, i) => ({ file: `f${i}`, time: 5001 - i }));
    expect(parseTestTimes(report(files))!.files).toHaveLength(5001);
  });
});

describe("median and isSlower", () => {
  it("takes the middle, or the mean of the two middles", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([7])).toBe(7);
    expect(median([])).toBeNaN();
  });

  it("is slower only above twice the median with at least 3 samples, however short", () => {
    expect(isSlower({ median: 2, latest: 4.001, samples: 3 })).toBe(true);
    expect(isSlower({ median: 2, latest: 4, samples: 3 })).toBe(false);
    expect(isSlower({ median: 2, latest: 9, samples: 2 })).toBe(false);
    expect(isSlower({ median: 0.2, latest: 0.9, samples: 3 })).toBe(true);
  });
});

describe("aggregateTestTimes", () => {
  const run = (samples: TestTimeSample[]) => aggregateTestTimes(samples, { now: NOW });

  it("uses only samples from the last 7 days up to now, edges included", () => {
    const [r] = run([sample(7.001, { a: 100 }), sample(7, { a: 1 }), sample(2, { a: 2 }), sample(0, { a: 3 }), sample(-0.001, { a: 100 })]);
    expect(r).toEqual({ repo: "acme/app", reports: 3, files: [{ file: "a", median: 2, latest: 3, samples: 3, slower: false }] });
  });

  it("marks a file under one second that got slower", () => {
    const [r] = run([sample(3, { a: 0.2 }), sample(2, { a: 0.2 }), sample(1, { a: 0.9 })]);
    expect(r!.files[0]).toEqual({ file: "a", median: 0.2, latest: 0.9, samples: 3, slower: true });
  });

  it("groups repositories without regard to case and sorts them", () => {
    const out = run([sample(1, { a: 1 }, "z/z"), sample(1, { a: 1 }, "Acme/App"), sample(2, { a: 3 })]);
    expect(out.map((r) => [r.repo, r.reports])).toEqual([["acme/app", 2], ["z/z", 1]]);
  });

  it("lists the 10 slowest, and every other file that got slower", () => {
    const names = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(2, "0")}`);
    const steady = Object.fromEntries(names("steady", 12).map((n, i) => [n, 100 - i]));
    const quick = (time: number) => Object.fromEntries(names("quick", 11).map((n) => [n, time]));
    const [r] = run([sample(3, { ...steady, ...quick(1) }), sample(2, { ...steady, ...quick(1) }), sample(1, { ...steady, ...quick(3) })]);
    expect(r!.files.map((f) => f.file)).toEqual([...names("steady", 10), ...names("quick", 11)]);
    expect(r!.files.slice(10).every((f) => f.slower)).toBe(true);
  });

  it("keeps a file's own latest time when newer reports lack it", () => {
    const [r] = run([sample(3, { a: 1, b: 1 }), sample(2, { a: 1, b: 1 }), sample(1.5, { a: 1, b: 1 }), sample(1, { b: 1 })]);
    expect(r!.files.find((f) => f.file === "a")).toEqual({ file: "a", median: 1, latest: 1, samples: 3, slower: false });
  });

  it("takes the larger run id on the same time", () => {
    const at = (runId: string, time: number): TestTimeSample => ({ repo: "a/b", runId, at: NOW, files: [{ file: "f", time }] });
    expect(run([at("b", 2), at("a", 1)])[0]!.files[0]!.latest).toBe(2);
  });

  it("is empty without samples or files", () => {
    expect(run([])).toEqual([]);
    expect(run([sample(1, {})])).toEqual([]);
  });
});

describe("collectTestTimes", () => {
  const brief = (runId: string, o: Partial<RunBrief> = {}): RunBrief => ({
    runId, flow: "build", status: "succeeded", startedAt: iso(1), runDir: runId, dirName: runId, updatedAt: iso(1), githubRepo: "Acme/App", ...o,
  });
  const collect = (briefs: RunBrief[], read: (b: RunBrief) => Promise<string | undefined>) => collectTestTimes(briefs, new Date(NOW), { read });

  it("reads only runs with a repository that changed in the window", async () => {
    const seen: string[] = [];
    const briefs = [
      brief("old", { updatedAt: iso(8) }), brief("future", { updatedAt: iso(-1) }), brief("norepo", { githubRepo: undefined }),
      brief("bad", { updatedAt: "x" }), brief("edge", { updatedAt: iso(7) }), brief("now", { updatedAt: iso(0) }),
    ];
    await collect(briefs, async (b) => {
      seen.push(b.runId);
      return undefined;
    });
    expect(seen).toEqual(["edge", "now"]);
  });

  it("skips a missing report and counts the ones that cannot be read", async () => {
    const r = await collect([brief("none"), brief("throws"), brief("broken"), brief("good")], async (b) => {
      if (b.runId === "throws") throw new Error("EACCES");
      return b.runId === "none" ? undefined : b.runId === "broken" ? "{" : report([{ file: "a", time: 1 }]);
    });
    expect(r).toEqual({ reports: 1, unreadable: 2, samples: [{ repo: "acme/app", runId: "good", at: NOW - DAY, files: [{ file: "a", time: 1 }] }] });
  });

  it("falls back to the run's update time", async () => {
    const r = await collect([brief("a", { updatedAt: iso(2) })], async () => report([], { at: undefined }));
    expect(r.samples[0]!.at).toBe(NOW - 2 * DAY);
  });

  it("reads every run of the window, so a busy repository hides no other", async () => {
    const busy = Array.from({ length: 1100 }, (_, i) => brief(`busy${i}`, { githubRepo: "a/busy", updatedAt: iso(0.001) }));
    const r = await collect([...busy, brief("quiet", { githubRepo: "b/quiet", updatedAt: iso(6) })], async () => report([{ file: "a", time: 1 }]));
    expect(r.reports).toBe(1101);
    expect(aggregateTestTimes(r.samples, { now: NOW }).map((x) => [x.repo, x.reports])).toEqual([["a/busy", 1100], ["b/quiet", 1]]);
  });

  it("reads the runs of a local project by its repo id", async () => {
    const local = (runId: string, repoId: string): RunBrief => brief(runId, { githubRepo: undefined, repoId });
    const r = await collect([local("l1", "AAAA-1111"), brief("g1")], async () => report([{ file: "a", time: 1 }]));
    expect(r.samples.map((s) => [s.runId, s.repo])).toEqual([["l1", "local:aaaa-1111"], ["g1", "acme/app"]]);
  });
});

describe("visibleTestTimeBriefs", () => {
  const brief = (runId: string, o: Partial<RunBrief>): RunBrief => ({
    runId, flow: "build", status: "succeeded", startedAt: iso(1), runDir: runId, dirName: runId, updatedAt: iso(1), workspace: "team-a", ...o,
  });
  const scope = { names: new Set(["acme/app"]), ids: new Set(["mine-local"]), workspaces: undefined };
  const briefs = [
    brief("gh-own", { owner: "ann", githubRepo: "acme/app" }),
    brief("gh-other-owner", { owner: "bob", githubRepo: "acme/app" }),
    brief("gh-out-of-scope", { owner: "ann", githubRepo: "bob/tool" }),
    brief("local-own", { owner: "ann", repoId: "mine-local" }),
    brief("local-other-owner", { owner: "bob", repoId: "mine-local" }),
    brief("local-out-of-scope", { owner: "ann", repoId: "not-mine" }),
    brief("local-other-workspace", { owner: "ann", repoId: "mine-local", workspace: "team-b" }),
  ];

  it("shows a user their own runs on their own GitHub and local projects, and nothing else", () => {
    const ws = new Set(["team-a"]);
    const seen = visibleTestTimeBriefs(briefs, "ann", { ...scope, workspaces: ws }).map((b) => b.runId);
    expect(seen).toEqual(["gh-own", "local-own"]);
  });
});
