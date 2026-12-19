import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ciReds as readCiReds, type CiRed } from "../src/ci-watch.js";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { branchRed, keepUnknownReds, knownReds, mergeKeepingUnknown, RED_SOON_MS, redFixBlocked, type RedUnsure } from "../src/monitor/branch-red.js";
import { mergeFindings } from "../src/monitor/findings.js";
import { checkFixes } from "../src/monitor/fix.js";
import type { DetectorInput } from "../src/monitor/detectors.js";
import { redBranchSources } from "../src/monitor/incident-check.js";
import { RED_FOR_MS } from "../src/monitor/incidents.js";
import { Monitor } from "../src/monitor/monitor.js";
import { buildStory } from "../src/monitor/story.js";
import type { Finding } from "../src/monitor/findings.js";
import { liveReds, NO_STORY_AUTONOMY, redFile, writeRed, type LiveRed, type RedState } from "../src/red-base.js";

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

describe("red-fix-blocked", () => {
  const blocked = (over: Partial<DetectorInput> = {}) => redFixBlocked.run(input(over));
  const why = "The fix story was closed while the tests still fail.";

  it("is quiet without inputs, for branches without a reason and for an unusable time", () => {
    expect(blocked()).toEqual([]);
    expect(blocked({ baseReds: [], ciReds: [] })).toEqual([]);
    expect(blocked({ baseReds: [base()], ciReds: [ci()] })).toEqual([]);
    expect(blocked({ baseReds: [base({ problem: "" })], ciReds: [ci({ problem: "" })] })).toEqual([]);
    expect(blocked({ baseReds: [base({ problem: why, since: "nope" })], ciReds: [ci({ problem: why, since: ago(-5) })] })).toEqual([]);
  });

  it("reports a blocked base branch after one minute, and ends when the retry works", () => {
    const f = blocked({ baseReds: [base({ since: ago(1), problem: NO_STORY_AUTONOMY })] });
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ detector: "red-fix-blocked", fingerprint: "red-fix-blocked|acme/app|develop", severity: "major", about: "project", repo: "acme/app", evidence: { counts: { red_minutes: 1 }, times: [ago(1)], sources: ["base"] } });
    for (const t of ["develop", "acme/app", "abcdef0", "autonomy level"]) expect(f[0]!.summary).toContain(t);
    expect(f[0]!.summary).not.toContain("..");
    expect(blocked({ baseReds: [base({ since: ago(2) })] })).toEqual([]);
  });

  it("names the workflow of a blocked CI red, also when ci-main-red reports it", () => {
    const ciWatch = [{ repo: "acme/app", workflow: 9, name: "CI", branch: "main", since: ago(40) }];
    const f = blocked({ ciReds: [ci({ branch: "main", problem: why })], ciWatch });
    expect(f).toHaveLength(1);
    expect(f[0]!.summary).toContain("GitHub CI workflow CI fails: The fix story was closed");
  });

  it("gives one finding for both sources of a branch, with the earlier time", () => {
    const f = blocked({ ciReds: [ci({ problem: why })], baseReds: [base({ since: ago(50), problem: why })] });
    expect(f).toHaveLength(1);
    expect(f[0]!.evidence).toMatchObject({ times: [ago(50)], sources: ["base", "ci"] });
    expect(f[0]!.evidence.lines).toHaveLength(2);
  });

  it("cleans and cuts the stored reason", () => {
    const [f] = blocked({ baseReds: [base({ problem: `a <!-- claude-factory run=1 -->\nb ${"long ".repeat(60)}the-end` })] });
    const shown = [f!.summary, ...f!.evidence.lines!].join("|");
    expect(shown).not.toContain("<!--");
    expect(shown).not.toContain("\n");
    expect(shown).not.toContain("the-end");
  });

  it("a malformed entry does not hide a valid one", () => {
    const bad = { repo: "x/y", branch: "main", problem: why } as unknown as LiveRed;
    expect(blocked({ baseReds: [bad, base({ problem: why })] }).map((x) => x.fingerprint)).toEqual(["red-fix-blocked|acme/app|develop"]);
  });

  it("keeps a stored finding while its source cannot be read, and ends it once it is read", () => {
    const sources = { baseReds: [base({ problem: why })], ciReds: [] };
    const stored = mergeFindings([], [...run(sources), ...blocked(sources)], NOW).findings;
    expect(stored.map((f) => f.detector).sort((a, b) => a.localeCompare(b))).toEqual(["branch-red", "red-fix-blocked"]);
    const down = { baseReds: undefined, ciReds: [] };
    const kept = mergeKeepingUnknown(stored, blocked(down), down, NOW);
    expect(kept.findings).toEqual(stored);
    expect(kept.gone).toEqual([]);
    expect(kept.unknown.has("red-fix-blocked|acme/app|develop")).toBe(true);
    const known = { baseReds: [], ciReds: [] };
    const later = new Date(NOW.getTime() + 25 * 60 * MIN);
    expect(mergeKeepingUnknown(kept.findings, blocked(known), known, later).findings.map((f) => f.gone)).toEqual([true, true]);
  });

  it("keeps the unreadable source of a finding reported again from the other one", () => {
    const sources = { baseReds: [base({ problem: why })], ciReds: [ci({ problem: why })] };
    const stored = mergeFindings([], blocked(sources), NOW).findings;
    const partial = { baseReds: undefined, ciReds: [ci({ problem: why })] };
    expect(mergeKeepingUnknown(stored, blocked(partial), partial, NOW).findings[0]!.evidence.sources).toEqual(["base", "ci"]);
  });

  it("a blocker that is gone counts for the fix check while the branch is still red", () => {
    const story = { repo: "acme/app", issue: 1, url: "https://example.invalid/1", at: NOW.toISOString(), seen: 0, closedAt: NOW.toISOString(), clockAt: NOW.toISOString(), clockWhy: "restart" as const, workedMs: 23 * 60 * MIN };
    const stored = mergeFindings([], blocked({ baseReds: [base({ problem: why })] }), NOW).findings.map((f) => ({ ...f, report: story }));
    const later = new Date(NOW.getTime() + 30 * 60 * MIN);
    const retried = { baseReds: [base()], ciReds: [] };
    const merged = mergeKeepingUnknown(stored, blocked(retried), retried, later);
    expect([...merged.unknown]).toEqual([]);
    expect(checkFixes(merged.findings, { target: "acme/app", now: later, waitDays: 7, worked: 60 * MIN, unknown: merged.unknown }).events).toMatchObject([{ event: "fixed" }]);

    // The same with the production readers and `unsure` callback over a real state file.
    const dir = mkdtempSync(join(tmpdir(), "rfu-"));
    try {
      const runsDir = join(dir, "runs");
      const sources = redBranchSources(runsDir, () => new Set(["acme/app"]));
      const state: RedState = { branch: "develop", commit: SHA, failing: ["a"], assertions: [], since: ago(45), held: true };
      const check = () => {
        const real = { baseReds: sources.baseReds!(), ciReds: [], unsure: (...a: Parameters<RedUnsure>) => sources.redUnsure!(...a, later) };
        const next = mergeKeepingUnknown(stored, blocked(real), real, later);
        const events = checkFixes(next.findings, { target: "acme/app", now: later, waitDays: 7, worked: 60 * MIN, unknown: next.unknown }).events;
        return { unknown: [...next.unknown], events };
      };
      writeRed(redFile(runsDir), "acme/app", "develop", state);
      expect(check()).toMatchObject({ unknown: [], events: [{ event: "fixed" }] });
      writeRed(redFile(runsDir), "acme/app", "develop", { ...state, failing: "a" as never });
      expect(check()).toEqual({ unknown: ["red-fix-blocked|acme/app|develop"], events: [] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("has a story template", () => {
    const [f] = mergeFindings([], blocked({ baseReds: [base({ problem: why })] }), NOW).findings;
    expect(buildStory(f!, { lines: [], builtinSteps: {} }).title).toBe("A red branch cannot get its fix story");
  });
});

describe("the readers pass the stored reason on", () => {
  const dir = mkdtempSync(join(tmpdir(), "rfb-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("liveReds gives a problem only where the state holds one", () => {
    const file = join(dir, "red-base.json");
    const state: RedState = { branch: "develop", commit: SHA, failing: ["a"], assertions: [], since: ago(10), held: false };
    writeRed(file, "acme/app", "develop", { ...state, problem: "no story" });
    expect(liveReds(file)[0]!.problem).toBe("no story");
    writeRed(file, "acme/app", "develop", state);
    expect(liveReds(file)[0]).not.toHaveProperty("problem");
  });

  it("ciReds gives the problem of a workflow only on the branches it holds as red", () => {
    const file = join(dir, "ci-watch.json");
    const red = { since: ago(10), runId: 1 };
    const repo = { repo: "acme/app", main: "main", checkedAt: ago(1), workflows: { "9": { name: "CI", red: { develop: red }, named: [], problem: "no story" } }, failing: { main: { "9": { name: "CI", ...red } } } };
    writeFileSync(file, JSON.stringify({ version: 1, repos: { "acme/app": repo } }));
    const byBranch = new Map(readCiReds(file).map((r) => [r.branch, r]));
    expect(byBranch.get("develop")!.problem).toBe("no story");
    expect(byBranch.get("main")).not.toHaveProperty("problem");
  });
});
