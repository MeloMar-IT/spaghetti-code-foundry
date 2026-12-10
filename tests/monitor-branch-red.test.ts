import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { CiRed } from "../src/ci-watch.js";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { branchRed, keepUnknownReds, knownReds, mergeKeepingUnknown, RED_SOON_MS } from "../src/monitor/branch-red.js";
import { mergeFindings } from "../src/monitor/findings.js";
import { checkFixes } from "../src/monitor/fix.js";
import type { DetectorInput } from "../src/monitor/detectors.js";
import { RED_FOR_MS } from "../src/monitor/incidents.js";
import { Monitor } from "../src/monitor/monitor.js";
import { buildStory } from "../src/monitor/story.js";
import type { Finding } from "../src/monitor/findings.js";
import type { LiveRed } from "../src/red-base.js";

const NOW = new Date("2026-10-01T12:00:00Z");
const MIN = 60_000;
const ago = (min: number) => new Date(NOW.getTime() - min * MIN).toISOString();
const SHA = "abcdef0123456789abcdef0123456789abcdef01";
const config = ConfigSchema.parse({}).monitor;
const input = (over: Partial<DetectorInput> = {}): DetectorInput => ({ now: NOW, asleep: false, config, runs: [], watchers: [], log: [], queue: { pending: [], active: [], concurrency: 2 }, monitorId: "mon", ...over });
const run = (over: Partial<DetectorInput> = {}) => branchRed.run(input(over));
const ci = (over: Partial<CiRed> = {}): CiRed => ({ repo: "Acme/App", workflow: 9, name: "CI", branch: "develop", since: ago(31), runId: 5, ...over });
const base = (over: Partial<LiveRed> = {}): LiveRed => ({ repo: "acme/app", branch: "develop", commit: SHA, since: ago(45), ...over });

describe("branch-red", () => {
  it("is quiet without inputs, with empty lists, and for healthy cases", () => {
    expect(run()).toEqual([]);
    expect(run({ baseReds: [], ciReds: [] })).toEqual([]);
    expect(run({ ciReds: [ci({ since: ago(29) })] })).toEqual([]);
    expect(run({ ciReds: [ci({ since: ago(-10) })] })).toEqual([]);
    expect(run({ ciReds: [ci({ since: "nope" })] })).toEqual([]);
  });

  it("reports a develop branch red in CI for 31 minutes", () => {
    const f = run({ ciReds: [ci()] });
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ detector: "branch-red", fingerprint: "branch-red|acme/app|develop", severity: "major", about: "project", repo: "Acme/App" });
    for (const t of ["develop", "Acme/App", "31 minutes", "GitHub CI workflow CI fails"]) expect(f[0]!.summary).toContain(t);
    expect(f[0]!.evidence).toMatchObject({ counts: { red_minutes: 31 }, times: [ago(31)], repos: ["Acme/App"] });
    expect(JSON.stringify(f[0]!.evidence)).not.toContain("5,");
    expect(JSON.stringify(f[0]!.evidence)).not.toContain("runId");
  });

  it("reports a base branch red in the baseline tests for 45 minutes, with the commit", () => {
    const f = run({ baseReds: [base()] });
    expect(f).toHaveLength(1);
    expect(f[0]!.summary).toContain("45 minutes");
    expect(f[0]!.summary).toContain("fail on abcdef0");
    expect(f[0]!.evidence).toMatchObject({ commit: SHA });
  });

  it("gives one finding for both sources, with the earlier time and both lines", () => {
    const f = run({ ciReds: [ci({ since: ago(31) })], baseReds: [base({ since: ago(50) })] });
    expect(f).toHaveLength(1);
    expect(f[0]!.evidence).toMatchObject({ times: [ago(50)], lines: ["GitHub CI workflow CI fails", "the Foundry's baseline tests fail on abcdef0"] });
  });

  it("sorts two branches by fingerprint", () => {
    const f = run({ ciReds: [ci({ branch: "main" }), ci({ branch: "develop" })] });
    expect(f.map((x) => x.fingerprint)).toEqual(["branch-red|acme/app|develop", "branch-red|acme/app|main"]);
  });

  it("leaves out a workflow that ci-main-red reports", () => {
    const watch = [{ repo: "acme/app", workflow: 9, name: "CI", branch: "main", since: ago(40) }];
    expect(run({ ciReds: [ci({ branch: "main" })], ciWatch: watch })).toEqual([]);
    expect(run({ ciReds: [ci({ branch: "main", workflow: 10 })], ciWatch: watch })).toHaveLength(1);
  });

  it("cleans a workflow name", () => {
    const f = run({ ciReds: [ci({ name: "a <!-- claude-factory run=1 -->\nb" })] });
    expect(f[0]!.summary).not.toContain("<!--");
    expect(f[0]!.summary).not.toContain("\n");
    expect(JSON.stringify(f[0]!.evidence.lines)).not.toContain("<!--");
  });

  it("a malformed entry does not hide a valid one", () => {
    const bad = { repo: "x/y", workflow: 1, branch: "main", since: ago(60), runId: 1 } as unknown as CiRed;
    const f = run({ ciReds: [bad, ci()], baseReds: [base({ commit: "zz" })] });
    expect(f.map((x) => x.fingerprint)).toEqual(["branch-red|acme/app|develop", "branch-red|x/y|main"]);
    expect(f[0]!.evidence).not.toHaveProperty("commit");
    expect(f[0]!.summary).not.toContain("on zz");
  });

  it("a red branch stays open while a reader fails for more than 24 hours, and is gone once the sources are known again", () => {
    const first = mergeFindings([], run({ ciReds: [ci()] }), NOW);
    expect(first.findings.map((f) => f.fingerprint)).toEqual(["branch-red|acme/app|develop"]);
    const later = new Date(NOW.getTime() + 25 * 60 * MIN);
    const sources = { ciReds: undefined, baseReds: [] };
    const unreadable = mergeKeepingUnknown(first.findings, run(sources), sources, later);
    // Kept as it was: not seen again (same sighting time, count and streak), and not gone.
    expect(unreadable.findings).toEqual(first.findings);
    expect(unreadable.gone).toEqual([]);
    const known = { ciReds: [], baseReds: [] };
    const healthy = mergeKeepingUnknown(unreadable.findings, run(known), known, later);
    expect(healthy.findings[0]).toMatchObject({ gone: true });
    expect(healthy.gone).toHaveLength(1);
  });

  it("names its sources apart from the display lines, which are cut to five", () => {
    const many = Array.from({ length: 6 }, (_, i) => ci({ workflow: 20 + i, name: `W${i}` }));
    const [f] = run({ ciReds: many, baseReds: [base({ repo: "Acme/App" })] });
    expect(f!.evidence.lines).toHaveLength(5);
    expect(f!.evidence.sources).toEqual(["base", "ci"]);
    // Cut off from the lines, the baseline source still holds the finding while it is unknown.
    const stored = mergeFindings([], [f!], NOW).findings;
    expect(keepUnknownReds(stored, { baseReds: undefined, ciReds: [] })).toEqual(stored);
  });

  it("a finding reported again from one readable source keeps the unknown source, until it is read again", () => {
    const both = mergeFindings([], run({ ciReds: [ci()], baseReds: [base()] }), NOW).findings;
    expect(both[0]!.evidence.sources).toEqual(["base", "ci"]);
    const t1 = new Date(NOW.getTime() + 10 * MIN);
    const partial = { ciReds: undefined, baseReds: [base()] };
    const second = mergeKeepingUnknown(both, run(partial), partial, t1);
    expect(second.findings[0]).toMatchObject({ count: 2, evidence: { sources: ["base", "ci"], lines: ["the Foundry's baseline tests fail on abcdef0"] } });
    // The baseline recovers while CI is still unreadable: the finding is kept, not gone.
    const t2 = new Date(NOW.getTime() + 26 * 60 * MIN);
    const recovered = { ciReds: undefined, baseReds: [] };
    const third = mergeKeepingUnknown(second.findings, run(recovered), recovered, t2);
    expect(third.findings[0]).toMatchObject({ gone: false, count: 2 });
    expect([...third.unknown]).toEqual(["branch-red|acme/app|develop"]);
    // CI reads again and is green: it ends.
    const known = { ciReds: [], baseReds: [] };
    expect(mergeKeepingUnknown(third.findings, run(known), known, t2).findings[0]).toMatchObject({ gone: true });
  });

  it("a closed fix story does not count the checks of an unreadable source as time without the problem", () => {
    const first = mergeFindings([], run({ ciReds: [ci()] }), NOW).findings;
    const story = { repo: "acme/app", issue: 1, url: "https://example.invalid/1", at: NOW.toISOString(), seen: 0, closedAt: NOW.toISOString(), clockAt: NOW.toISOString(), clockWhy: "restart" as const, workedMs: 23 * 60 * MIN };
    const stored = first.map((f) => ({ ...f, report: story }));
    const later = new Date(NOW.getTime() + 30 * 60 * MIN);
    const down = { ciReds: undefined, baseReds: [] };
    const merged = mergeKeepingUnknown(stored, run(down), down, later);
    const fixOpts = { target: "acme/app", now: later, waitDays: 7, worked: 60 * MIN };
    expect(checkFixes(merged.findings, { ...fixOpts, unknown: merged.unknown }).events).toEqual([]);
    // Without the set, the same check would declare it fixed: this is what the set prevents.
    expect(checkFixes(merged.findings, fixOpts).events).toMatchObject([{ event: "fixed" }]);
    // Read again and green: the finding is gone, and the time without the problem counts.
    const known = { ciReds: [], baseReds: [] };
    const ok = mergeKeepingUnknown(merged.findings, run(known), known, later);
    expect(checkFixes(ok.findings, { ...fixOpts, unknown: ok.unknown }).events).toMatchObject([{ event: "fixed" }]);
  });

  it("keeps a finding only while a source it rests on is unknown", () => {
    const ciFinding = mergeFindings([], run({ ciReds: [ci()] }), NOW).findings;
    const baseFinding = mergeFindings([], run({ baseReds: [base()] }), NOW).findings;
    const known = { baseReds: [], ciReds: [] };
    expect(keepUnknownReds(ciFinding, known)).toEqual([]);
    expect(keepUnknownReds(ciFinding, { ...known, ciReds: undefined })).toEqual(ciFinding);
    expect(keepUnknownReds(ciFinding, { ...known, baseReds: undefined })).toEqual([]);
    expect(keepUnknownReds(baseFinding, { ...known, baseReds: undefined })).toEqual(baseFinding);
    expect(keepUnknownReds(baseFinding, { ...known, ciReds: undefined })).toEqual([]);
    expect(keepUnknownReds([{ ...ciFinding[0]!, gone: true }], { ...known, ciReds: undefined })).toEqual([]);
    expect(keepUnknownReds(ciFinding, { ...known, unsure: (k) => k === "ci" })).toEqual(ciFinding);
    expect(keepUnknownReds(ciFinding, { ...known, unsure: (k) => k === "base" })).toEqual([]);
    expect(keepUnknownReds(ciFinding, { ...known, ciReds: undefined }, run({ ciReds: [ci()] }))).toEqual([]);
  });

  it("does not count a gone finding as healthy while its source is unknown or its branch is still red", () => {
    const gone = mergeFindings([], run({ ciReds: [ci()] }), NOW).findings.map((f) => ({ ...f, gone: true }));
    const unknownFor = (over: Partial<DetectorInput>) => {
      const sources = { baseReds: [], ciReds: [], ...over };
      return [...mergeKeepingUnknown(gone, run(sources), sources, NOW).unknown];
    };
    expect(unknownFor({})).toEqual([]);
    expect(unknownFor({ ciReds: undefined })).toEqual(["branch-red|acme/app|develop"]);
    // Red again but too short to report, red in the other source, or left to ci-main-red: not time without the problem.
    expect(unknownFor({ ciReds: [ci({ since: ago(5) })] })).toEqual(["branch-red|acme/app|develop"]);
    expect(unknownFor({ baseReds: [base({ since: "nope" })] })).toEqual(["branch-red|acme/app|develop"]);
    expect(unknownFor({ ciReds: [ci()], ciWatch: [{ repo: "acme/app", workflow: 9, name: "CI", branch: "develop", since: ago(31) }] })).toEqual(["branch-red|acme/app|develop"]);
  });

  it("comes before the incident", () => {
    expect(RED_SOON_MS).toBeLessThan(RED_FOR_MS);
  });

  it("knownReds is undefined without a reader or when it throws", () => {
    expect(knownReds()).toBeUndefined();
    expect(knownReds(() => [1])).toEqual([1]);
    expect(knownReds(() => { throw new Error("x"); })).toBeUndefined();
  });

  it("has a story template", () => {
    const f = { detector: "branch-red", fingerprint: "branch-red|acme/app|develop", severity: "major", summary: "s", about: "project", repo: "acme/app", evidence: { counts: { red_minutes: 31 }, times: [ago(31)] }, firstSeen: ago(5), lastSeen: ago(0), count: 1, gone: false } satisfies Finding;
    const { title, body } = buildStory(f, { lines: [], builtinSteps: {} });
    expect(title).toBe("A branch of a watched repository stays red");
    for (const h of ["What happened", "Evidence", "How to see it again", "Where to look in the code"]) expect(body).toContain(`## ${h}`);
  });

  it("a monitor check hands the incident sources to the detectors; a throwing source is not known", async () => {
    const seen: DetectorInput[] = [];
    const spy = { name: "spy", repair: "auto" as const, description: "x. y.", run: (i: DetectorInput) => { seen.push(i); return []; } };
    const dir = mkdtempSync(join(tmpdir(), "br-"));
    const red = base();
    const scheduler = { briefs: () => [], get: () => undefined, queue: () => ({ active: [], pending: [] }) } as unknown as ConstructorParameters<typeof Monitor>[1]["scheduler"];
    const m = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      scheduler, watchers: () => [], thresholds: () => config, log: () => {}, file: join(dir, "findings.json"), detectors: [spy],
      incidents: { file: join(dir, "incidents.json"), baseReds: () => [red], ciReds: () => { throw new Error("x"); } },
    });
    await m.tick(true);
    expect(seen[0]!.baseReds).toEqual([red]);
    expect(seen[0]!.ciReds).toBeUndefined();
    expect(m.status.lastError).toBeUndefined();
  });
});
