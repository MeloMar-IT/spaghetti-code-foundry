import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ciReds, ciWatchFile, planCi, writeCi, type CiRun } from "../src/ci-watch.js";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import type { RunBrief } from "../src/engine/state.js";
import type { Finding } from "../src/monitor/findings.js";
import { checkIncidents, incidentsCommand, redBranchSources, releaseDue, type IncidentCheck, type ReleaseReader } from "../src/monitor/incident-check.js";
import { detectIncidents, faultIncidentsFile, loadIncidents, MAX_INCIDENTS, mergeIncidents, productFaultIncidents, readIncidents, saveIncidents, type Incident, type IncidentInput } from "../src/monitor/incidents.js";
import { Monitor } from "../src/monitor/monitor.js";
import { recordRepair, wedgedServerRestart, type RepairEntry } from "../src/monitor/repair-log.js";
import { liveReds, redFile, writeRed } from "../src/red-base.js";

const NOW = new Date("2026-06-10T12:00:00.000Z");
const MIN = 60_000;
const ago = (min: number) => new Date(NOW.getTime() - min * MIN).toISOString();
const SHA = "a".repeat(40);
const tmp = (name = "monitor-incidents.json") => join(mkdtempSync(join(tmpdir(), "inc-")), name);

const run = (name: string, status: "failed" | "succeeded" | "cancelled" | "stopped", minutes: number, over: Partial<RunBrief> = {}): RunBrief =>
  ({ runId: name, dirName: name, flow: "f", status, startedAt: ago(minutes), finishedAt: ago(minutes), runDir: `/x/${name}`, updatedAt: ago(minutes), githubRepo: "acme/app", ...over });
const failed = (...names: [string, number][]) => names.map(([n, m]) => run(n, "failed", m));
const input = (over: Partial<IncidentInput> = {}): IncidentInput => ({ now: NOW, briefs: [], findings: [], baseReds: [], ciReds: [], repairs: [], ...over });
const step = (cur: Incident[], over: Partial<IncidentInput> = {}) => mergeIncidents(cur, detectIncidents(input(over)), over.now ?? NOW);
const one = (over: Partial<IncidentInput>) => step([], over).incidents;

const update = (state: object) => ({ broken: false, state }) as IncidentInput["update"];
const rolledBack = update({ failed: { commit: SHA, stage: "start", back: "b".repeat(40), at: ago(5) } });
const red = (minutes: number) => [{ repo: "acme/app", branch: "develop", commit: SHA, since: ago(minutes) }];
const ciRun = (id: number, conclusion: string, minutes: number): CiRun => ({ id, workflow: 7, name: "Publish", path: "", event: "push", conclusion, at: ago(minutes) });
const release = (runs: CiRun[]): IncidentInput["release"] =>
  ({ repo: "acme/foundry", workflows: [{ file: "publish.yml", runs, ok: runs.filter((r) => r.conclusion === "success").map((r) => ({ id: r.id, at: r.at })) }] });
const watchdog = (minutes: number, result: "done" | "failed" = "done"): RepairEntry =>
  ({ at: ago(minutes), repair: "restart-wedged-server", class: "auto", what: "w", where: "this server", result, key: "k" });
const finding = (over: Partial<Finding>): Finding => ({ detector: "develop-red", fingerprint: "develop-red|acme/app", repo: "acme/app", gone: false, firstSeen: ago(120), ...over }) as Finding;

const FID = "f".repeat(64);
const pf = (over: Partial<NonNullable<IncidentInput["productFaults"]>[number]> = {}): NonNullable<IncidentInput["productFaults"]>[number] =>
  ({ id: FID, repo: "acme/shop", start: ago(300), story: 7, serious: "urgent", lastSeen: ago(300), ...over });

describe("product-fault incidents (#1807)", () => {
  it("an old file with the seven old kinds reads back unchanged and whole", () => {
    const file = tmp();
    const old: Incident[] = ["self-update", "red-branch", "release", "failed-runs", "watchdog-restart", "budget", "restore-drill"].map((kind, n) => ({
      id: `${n}`.repeat(12), kind: kind as Incident["kind"], subject: `s${n}`, key: `k${n}`, start: ago(100), seenAt: ago(90), summary: "x", evidence: { times: [ago(100)] },
      postmortem: { file: `2026-06-10-${kind}-${`${n}`.repeat(12)}.md`, at: ago(10), repo: "acme/alpha", issue: 5, gaps: [{ kind: (["detector", "chain-test", "retry"] as const)[n % 3]!, repo: "acme/alpha", issue: 6 }], gapsListed: true },
    }));
    saveIncidents({ version: 1, incidents: old }, file);
    const r = readIncidents(file);
    expect(r.partial).toBeUndefined();
    expect(r.file.incidents).toEqual(old);
  });

  it("a record keeps fault, story and serious; bad values are dropped", () => {
    const file = tmp();
    const good: Incident = { id: "1".repeat(12), kind: "product-fault", subject: "s", key: "k", start: ago(100), seenAt: ago(90), summary: "x", evidence: { fault: FID, story: 7, serious: "back" } };
    const bad = { ...good, id: "2".repeat(12), key: "k2", evidence: { fault: "xyz", story: 0, serious: "x" } };
    writeFileSync(file, JSON.stringify({ version: 1, incidents: [good, bad] }));
    const r = readIncidents(file).file.incidents;
    expect(r[0]).toEqual(good);
    expect(r[1]!.evidence).toEqual({});
  });

  it("a serious fault gives a signal without an end; gone gives the end; a fault that is not serious only keeps", () => {
    const urgent = productFaultIncidents([pf()])!.signals[0]!;
    expect(urgent).toMatchObject({ kind: "product-fault", subject: `acme/shop|${FID}`, repo: "acme/shop", summary: "A product fault was marked urgent.", evidence: { fault: FID, story: 7, serious: "urgent" } });
    expect(urgent.end).toBeUndefined();
    expect(urgent.onlyKeep).toBeUndefined();
    expect(productFaultIncidents([pf({ serious: "back" })])!.signals[0]!.summary).toBe("A product fault came back after its fix was released.");
    expect(productFaultIncidents([pf({ end: ago(5) })])!.signals[0]!.end).toBe(ago(5));
    expect(productFaultIncidents([pf({ serious: undefined })])!.signals[0]!.onlyKeep).toBe(true);
    expect(productFaultIncidents(undefined)).toBeUndefined();
    expect(productFaultIncidents([pf({ id: "short" }), pf({ start: "never" })])!.signals).toEqual([]);
  });

  it("merging: one record over two checks; a not serious fault ends a record but makes none; an ended record does not change", () => {
    const first = mergeIncidents([], [productFaultIncidents([pf()])!], NOW);
    expect(first.fresh).toHaveLength(1);
    const again = mergeIncidents(first.incidents, [productFaultIncidents([pf()])!], NOW);
    expect(again.incidents).toHaveLength(1);
    expect(again.fresh).toEqual([]);
    const ended = mergeIncidents(again.incidents, [productFaultIncidents([pf({ serious: undefined, end: ago(5) })])!], NOW);
    expect(ended.incidents[0]!.end).toBe(ago(5));
    expect(ended.ended).toHaveLength(1);
    // The same ended episode seen again (the check still says gone): nothing changes.
    const same = mergeIncidents(ended.incidents, [productFaultIncidents([pf({ end: ago(5) })])!], NOW);
    expect(same.incidents).toEqual(ended.incidents);
    expect(same.fresh).toEqual([]);
    // Not serious and no record: none is made.
    expect(mergeIncidents([], [productFaultIncidents([pf({ serious: undefined })])!], NOW).incidents).toEqual([]);
  });

  it("merging: recovery, recurrence and recovery again are three episodes; the ended ones stay as they were", () => {
    const sig = (over: Partial<NonNullable<IncidentInput["productFaults"]>[number]>) => [productFaultIncidents([pf(over)])!];
    const one = mergeIncidents([], sig({ end: ago(100) }), NOW);
    const first = one.incidents[0]!;
    expect(first.end).toBe(ago(100));
    // It comes back: a new open episode, with the first one untouched.
    const back = mergeIncidents(one.incidents, sig({ serious: "back", lastSeen: ago(50) }), NOW);
    expect(back.fresh).toHaveLength(1);
    expect(back.incidents).toHaveLength(2);
    expect(back.incidents[0]).toEqual(first);
    const second = back.incidents[1]!;
    expect(second).toMatchObject({ kind: "product-fault", start: ago(50), evidence: { serious: "back" } });
    expect(second.end).toBeUndefined();
    expect(second.id).not.toBe(first.id);
    // Seen again while open: still one record for the episode.
    expect(mergeIncidents(back.incidents, sig({ serious: "back", lastSeen: ago(50) }), NOW).incidents).toHaveLength(2);
    // It recovers again: the second episode ends; the first is still as it was.
    const again = mergeIncidents(back.incidents, sig({ serious: undefined, end: ago(1), lastSeen: ago(50) }), NOW);
    expect(again.incidents).toHaveLength(2);
    expect(again.incidents[1]!.end).toBe(ago(1));
    expect(again.incidents[0]).toEqual(first);
    expect(again.ended.map((i) => i.id)).toEqual([second.id]);
    // And a third time.
    const third = mergeIncidents(again.incidents, sig({ serious: "back", lastSeen: NOW.toISOString() }), NOW);
    expect(third.incidents).toHaveLength(3);
    expect(new Set(third.incidents.map((i) => i.id)).size).toBe(3);
  });

  it("merging: gone, then a newer release is verified, then gone again, with no new alert, is not a new episode", () => {
    const sig = (over: Partial<NonNullable<IncidentInput["productFaults"]>[number]>) => [productFaultIncidents([pf(over)])!];
    const one = mergeIncidents([], sig({ end: ago(100) }), NOW);
    // The check is made again (no end; the urgent mark stays) and then decided again later: the last alert is still the old one.
    const verifying = mergeIncidents(one.incidents, sig({}), NOW);
    expect(verifying.incidents).toEqual(one.incidents);
    expect(verifying.fresh).toEqual([]);
    const gone = mergeIncidents(verifying.incidents, sig({ end: ago(5) }), NOW);
    expect(gone.incidents).toEqual(one.incidents);
    expect(gone.fresh).toEqual([]);
    expect(gone.ended).toEqual([]);
  });

  it("an older version that drops kinds it does not know, writes the file, and the new version still has the records", () => {
    const file = tmp();
    const fault = mergeIncidents([], [productFaultIncidents([pf({ end: ago(5) })])!], NOW).incidents;
    const other: Incident = { id: "9".repeat(12), kind: "release", subject: "r", key: "r", start: ago(50), seenAt: ago(50), summary: "x", evidence: {} };
    saveIncidents({ version: 1, incidents: [other, ...fault] }, file);
    // The main file holds only kinds an older version knows.
    const main = JSON.parse(readFileSync(file, "utf8")) as { incidents: { kind: string }[] };
    expect(main.incidents.map((i) => i.kind)).toEqual(["release"]);
    // The old version reads the main file, drops what it does not know (nothing is there), and saves it back as it always did.
    writeFileSync(file, JSON.stringify({ version: 1, incidents: main.incidents.map((i) => ({ ...i, touchedByOldVersion: true })) }));
    const back = readIncidents(file);
    expect(back.partial).toBeUndefined();
    expect(back.file.incidents.map((i) => i.kind).sort((a, b) => a.localeCompare(b))).toEqual(["product-fault", "release"]);
    expect(back.file.incidents.find((i) => i.kind === "product-fault")).toEqual(fault[0]);
    // A damaged file of faults is kept apart and does not take the main file with it.
    writeFileSync(faultIncidentsFile(file), "{not json");
    const broken = loadIncidents(file);
    expect(broken.broken).toBe(true);
    expect(existsSync(`${faultIncidentsFile(file)}.broken`)).toBe(true);
    expect(readIncidents(file).file.incidents.map((i) => i.kind)).toEqual(["release"]);
  });
});

describe("incident kinds", () => {
  it("self-update: a rollback or three tries, not two", () => {
    expect(one({ update: rolledBack })).toMatchObject([{ kind: "self-update", evidence: { trigger: "rollback" } }]);
    for (const stage of ["test", "install"]) expect(one({ update: update({ failed: { commit: SHA, stage, tries: 3, at: ago(5) } }) })).toMatchObject([{ evidence: { trigger: "tries" } }]);
    expect(one({ update: update({ retry: { commit: SHA, tries: 2, at: ago(5) } }) })).toEqual([]);
    const first = one({ update: rolledBack });
    expect(step(first, { update: { broken: true, state: {} } }).incidents[0]!.end).toBeUndefined();
    expect(step(first, { update: update({}) }).incidents[0]!.end).toBe(NOW.toISOString());
    const two = step(first, { update: update({ failed: { commit: "c".repeat(40), stage: "test", tries: 3, at: ago(1) } }) }).incidents;
    expect(two).toHaveLength(2);
    expect(two[0]!.end).toBeDefined();
  });

  it("red-branch: more than an hour, from any source, once", () => {
    expect(one({ baseReds: red(61) })).toMatchObject([{ kind: "red-branch", evidence: { commit: SHA } }]);
    expect(one({ baseReds: red(59) })).toEqual([]);
    expect(one({ ciReds: [{ repo: "acme/app", workflow: 7, name: "B", branch: "main", since: ago(120), runId: 9 }] })).toMatchObject([{ evidence: { workflowRuns: [9] } }]);
    const both = one({ baseReds: [{ ...red(70)[0]!, branch: "dev" }], findings: [finding({ repo: "Acme/App" })], developBranch: () => "dev" });
    expect(both).toHaveLength(1);
    expect(both).toMatchObject([{ start: ago(120), evidence: { findings: ["develop-red|acme/app"], commit: SHA } }]);
    const first = one({ baseReds: red(90) });
    // the streak began again 10 minutes ago: the old one is over, and the new one is too short to record
    const kept = step(first, { baseReds: red(10) }).incidents;
    expect(kept).toHaveLength(1);
    expect(kept[0]!.end).toBe(NOW.toISOString());
    expect(step(first, { baseReds: undefined }).incidents[0]!.end).toBeUndefined();
    expect(step(first).incidents[0]!.end).toBeDefined();
  });

  it("red-branch: a recovery between checks ends the first record; a new streak is its own record", () => {
    const branch = { repo: "acme/app", branch: "develop", commit: SHA };
    const first = one({ baseReds: [{ ...branch, since: ago(200) }] });
    // the branch went green and red again: the new streak started 30 minutes ago
    const second = step(first, { baseReds: [{ ...branch, since: ago(30) }] });
    expect(second.incidents).toHaveLength(1);
    expect(second.incidents[0]!.end).toBe(NOW.toISOString());
    // an hour later the new streak is red for more than an hour: a second record
    const later = new Date(NOW.getTime() + 60 * MIN);
    const third = step(second.incidents, { now: later, baseReds: [{ ...branch, since: ago(30) }] });
    expect(third.incidents).toHaveLength(2);
    expect(third.incidents.filter((i) => !i.end)).toMatchObject([{ start: ago(30) }]);
  });

  it("red-branch: when one of two overlapping sources turns green the incident goes on; it ends when the last one does (#1328)", () => {
    const base = { repo: "acme/app", branch: "develop", commit: SHA };
    const ci = { repo: "acme/app", branch: "develop", workflow: 7, name: "Build", runId: 2 };
    const both = one({ ciReds: [{ ...ci, since: ago(90) }], baseReds: [{ ...base, since: ago(80) }] });
    expect(both, "one incident for two sources").toHaveLength(1);
    const baseOnly = step(both, { ciReds: [], baseReds: [{ ...base, since: ago(80) }] });
    expect(baseOnly.incidents, "base red alone keeps the incident").toHaveLength(1);
    expect(baseOnly.incidents[0]!.end).toBeUndefined();
    const ciOnly = step(both, { ciReds: [{ ...ci, since: ago(90) }], baseReds: [] });
    expect(ciOnly.incidents[0]!.end, "CI red alone keeps the incident").toBeUndefined();
    const green = step(baseOnly.incidents, { ciReds: [], baseReds: [] });
    expect(green.incidents[0]!.end, "both green ends it").toBe(NOW.toISOString());
    expect(step(baseOnly.incidents, { ciReds: undefined, baseReds: [] }).incidents[0]!.end, "an unknown source ends nothing").toBeUndefined();
  });

  it("red-branch: overlapping sources, then base only, then base recovers and is red again at the same commit between checks: a new record (#1328)", () => {
    const base = { repo: "acme/app", branch: "develop", commit: SHA };
    const ci = { repo: "acme/app", branch: "develop", workflow: 7, name: "Build", runId: 2 };
    const both = one({ ciReds: [{ ...ci, since: ago(90) }], baseReds: [{ ...base, since: ago(80) }] });
    const baseOnly = step(both, { ciReds: [], baseReds: [{ ...base, since: ago(80) }] });
    expect(baseOnly.incidents, "CI green: the same streak of the base goes on").toHaveLength(1);
    expect(baseOnly.incidents[0]!.end).toBeUndefined();
    // base green and red again at the same commit, all between two checks: only CI is seen red, base starts again
    const again = step(baseOnly.incidents, { ciReds: [], baseReds: [{ ...base, since: ago(70) }] });
    expect(again.incidents, "the old record ends, the new streak is its own record").toHaveLength(2);
    expect(again.incidents[0]!.end, "the old record ends").toBe(NOW.toISOString());
    expect(again.incidents[1]!.start, "the new record starts with the new streak").toBe(ago(70));
    expect(again.incidents[1]!.end, "the new record is open").toBeUndefined();
  });

  it("red-branch: the oldest CI workflow recovers first while a younger one stays red: the incident goes on (#1328)", () => {
    const ci = (workflow: number, runId: number, min: number) => ({ repo: "acme/app", branch: "develop", workflow, name: `W${workflow}`, runId, since: ago(min) });
    const both = one({ ciReds: [ci(1, 10, 90), ci(2, 20, 30)] });
    expect(both, "one incident for two workflows").toHaveLength(1);
    const second = step(both, { ciReds: [ci(2, 20, 30)], baseReds: [] });
    expect(second.incidents, "no second incident").toHaveLength(1);
    expect(second.incidents[0]!.end, "the younger workflow keeps it open").toBeUndefined();
    expect(step(second.incidents, { ciReds: [], baseReds: [] }).incidents[0]!.end, "it ends when the last workflow is green").toBe(NOW.toISOString());
  });

  describe("a red-branch record from before #1328 (#1343)", () => {
    const ci = (workflow: number, runId: number, min: number) => ({ repo: "acme/app", branch: "develop", workflow, name: `W${workflow}`, runId, since: ago(min) });
    const legacy = (over: Partial<Incident> = {}): Incident => ({
      id: "old", kind: "red-branch", subject: "acme/app|develop", key: `acme/app|develop|${ago(90)}`, start: ago(90), seenAt: ago(60), repo: "acme/app",
      summary: "The branch develop of acme/app was red for more than an hour.",
      evidence: { branch: "develop", workflowRuns: [10, 20], times: [ago(90)] }, ...over,
    });

    it("goes on when its oldest source recovers before the first check", () => {
      const first = step([legacy()], { ciReds: [ci(2, 20, 70)], baseReds: [] });
      expect(first.incidents, "no second incident").toHaveLength(1);
      expect(first.fresh).toEqual([]);
      expect(first.incidents[0]!.end).toBeUndefined();
      expect(first.incidents[0]!.streaks).toEqual({ "ci:2": ago(70) });
      const last = step(first.incidents, { ciReds: [], baseReds: [] });
      expect(last.incidents).toHaveLength(1);
      expect(last.incidents[0]!.end).toBe(NOW.toISOString());
    });

    it("goes on with a streak that started after it was seen last (that does not prove a recovery)", () => {
      const r = step([legacy({ start: ago(200), seenAt: ago(120) })], { ciReds: [ci(2, 21, 90)], baseReds: [] });
      expect(r.incidents).toHaveLength(1);
      expect(r.fresh).toEqual([]);
      expect(r.incidents[0]!.end).toBeUndefined();
    });

    it("keeps a legacy record open for a short younger streak", () => {
      const r = step([legacy({ seenAt: ago(40) })], { ciReds: [ci(2, 20, 50)], baseReds: [] });
      expect(r.incidents).toHaveLength(1);
      expect(r.incidents[0]!.end).toBeUndefined();
      expect(r.incidents[0]!.streaks).toEqual({ "ci:2": ago(50) });
    });

    it("does not continue an ended record", () => {
      const r = step([legacy({ end: ago(30) })], { ciReds: [ci(2, 20, 70)], baseReds: [] });
      expect(r.incidents[0]!.end).toBe(ago(30));
      expect(r.fresh).toHaveLength(1);
      expect(r.fresh[0]!.start).toBe(ago(70));
    });

    it("still matches after a check that could not read every source", () => {
      const base = [{ repo: "acme/app", branch: "develop", commit: "a".repeat(40), since: ago(90) }];
      const partial = step([legacy()], { ciReds: undefined, baseReds: base });
      expect(partial.incidents[0]!.streaks, "streaks wait for a check that read every source").toBeUndefined();
      const next = step(partial.incidents, { ciReds: [ci(2, 20, 70)], baseReds: [] });
      expect(next.fresh, "no second incident").toEqual([]);
      expect(next.incidents).toHaveLength(1);
      expect(next.incidents[0]!.streaks).toEqual({ "ci:2": ago(70) });
    });
  });

  it("release: one incident per failed execution, ended by the next success", () => {
    expect(one({ release: release([ciRun(1, "failure", 60)]) })).toMatchObject([{ kind: "release", evidence: { workflowRuns: [1] } }]);
    expect(one({ release: release([ciRun(2, "success", 30), ciRun(1, "failure", 60)]) })).toMatchObject([{ end: ago(30) }]);
    expect(one({ release: release([ciRun(1, "success", 60)]) })).toEqual([]);
    const two = one({ release: release([ciRun(2, "failure", 30), ciRun(1, "failure", 60)]) });
    expect(two).toHaveLength(2);
    expect(step(two, { release: release([ciRun(3, "success", 5)]) }).incidents.map((i) => i.end)).toEqual([ago(5), ago(5)]);
  });

  it("failed-runs: three in a row, reset by a success of the same repository", () => {
    const three = failed(["a", 50], ["b", 40], ["c", 30]);
    expect(one({ briefs: three, stepOf: () => "build" })).toMatchObject([{ kind: "failed-runs", repo: "acme/app", evidence: { runs: ["a", "b", "c"], steps: ["build"] } }]);
    expect(one({ briefs: three.slice(0, 2) })).toEqual([]);
    expect(one({ briefs: [...failed(["a", 50], ["b", 40], ["d", 10]), run("ok", "succeeded", 20)] })).toEqual([]);
    expect(one({ briefs: [...three, run("ok", "succeeded", 20, { source: "monitor story" })] })).toMatchObject([{ end: ago(20) }]);
    expect(one({ briefs: [...three, run("ok", "succeeded", 25), ...failed(["d", 20], ["e", 15], ["f", 10])] })).toHaveLength(2);
    expect(one({ briefs: [...failed(["a", 50], ["b", 40]), run("c", "failed", 30, { githubRepo: "acme/other" }), run("d", "failed", 20, { githubRepo: "acme/other" })] })).toEqual([]);
    expect(one({ briefs: [...three.slice(0, 2), run("x", "cancelled", 35), run("y", "stopped", 33), run("c", "failed", 30)] })).toHaveLength(1);
    expect(one({ briefs: three.map((b) => ({ ...b, githubRepo: "owner/repo" })) })).toEqual([]);
  });

  it("failed-runs: old runs that leave never join two faults", () => {
    const first = one({ briefs: failed(["a", 90], ["b", 80], ["c", 70]) });
    const closed = step(first, { briefs: [run("ok", "succeeded", 60)] }).incidents;
    expect(closed).toMatchObject([{ end: ago(60) }]);
    const next = step(closed, { briefs: failed(["d", 30], ["e", 20], ["f", 10]) }).incidents;
    expect(next).toHaveLength(2);
    expect(next[1]!.end).toBeUndefined();
    // the oldest run of an open streak leaves: still one record
    const four = one({ briefs: failed(["a", 50], ["b", 40], ["c", 30], ["d", 20]) });
    expect(step(four, { briefs: failed(["b", 40], ["c", 30], ["d", 20]) }).incidents).toHaveLength(1);
  });

  it("watchdog-restart: each done restart", () => {
    expect(one({ repairs: [watchdog(5)] })).toMatchObject([{ kind: "watchdog-restart", end: NOW.toISOString(), evidence: { times: [ago(5)] } }]);
    expect(one({ repairs: [watchdog(5, "failed")] })).toEqual([]);
    expect(one({ repairs: [watchdog(3000), watchdog(5)] })).toHaveLength(2);
  });

  it("records the same input once", () => {
    const over = { update: rolledBack, baseReds: red(90), release: release([ciRun(1, "failure", 60)]), briefs: failed(["a", 50], ["b", 40], ["c", 30]), repairs: [watchdog(5)] };
    const first = step([], over);
    expect(first.incidents).toHaveLength(5);
    const second = step(first.incidents, over);
    expect(second.incidents).toEqual(first.incidents);
    expect(second.fresh).toEqual([]);
    expect(second.ended).toEqual([]);
  });

  it("keeps the limit, never drops an open record and never records a dropped one again", () => {
    const over = { repairs: Array.from({ length: MAX_INCIDENTS + 1 }, (_, i) => watchdog(i + 1)), baseReds: red(5000) };
    const r = step([], over);
    expect(r.incidents).toHaveLength(MAX_INCIDENTS);
    expect(r.incidents.some((i) => i.kind === "red-branch")).toBe(true);
    expect(mergeIncidents(r.incidents, detectIncidents(input(over)), NOW, r.droppedBefore).fresh).toEqual([]);
  });
});

describe("red sources", () => {
  it("tracks one failed run of a branch from its time, and keeps it", () => {
    const plan = (cur: Parameters<typeof planCi>[0], runs: CiRun[]) => planCi(cur, { repo: "acme/app", main: "main", reads: new Map([["main", runs]]), now: NOW.toISOString() }).next;
    const first = plan(undefined, [ciRun(1, "failure", 90)]);
    const file = tmp("ci-watch.json");
    writeCi(file, "acme/app", first);
    expect(ciReds(file)).toMatchObject([{ branch: "main", since: ago(90), runId: 1 }]);
    const second = plan(first, [ciRun(2, "failure", 10), ciRun(1, "failure", 90)]);
    writeCi(file, "acme/app", second);
    expect(ciReds(file)).toMatchObject([{ since: ago(90), runId: 2 }]);
    expect(plan(second, [ciRun(3, "success", 1)]).failing).toBeUndefined();
  });

  it("an unreadable state is not an empty one", () => {
    const file = tmp("state.json");
    writeFileSync(file, "{broken");
    expect(() => liveReds(file)).toThrow();
    expect(() => ciReds(file)).toThrow();
  });
});

const check = (file: string, over: Partial<IncidentCheck> = {}, sources: IncidentCheck["sources"] = {}): IncidentCheck =>
  ({ now: NOW, briefs: [], load: () => undefined, findings: [], sources: { file, repairsFile: `${file}.repairs`, ...sources }, log: () => {}, act: () => {}, ...over });
const rawRun = (id: number, conclusion = "success") => ({ id, workflow_id: 7, name: "P", event: "push", conclusion, created_at: new Date(Date.UTC(2026, 0, 1, 0, id)).toISOString() });
const releaseRepo = () => "acme/foundry";

describe("incident file and check", () => {
  it("a stored legacy red-branch record goes on after an upgrade and gets its streaks (#1343)", () => {
    const file = tmp();
    const old = {
      id: "old", kind: "red-branch", subject: "acme/app|develop", key: `acme/app|develop|${ago(90)}`, start: ago(90), seenAt: ago(60), repo: "acme/app",
      summary: "The branch develop of acme/app was red for more than an hour.",
      evidence: { branch: "develop", workflowRuns: [10, 20], times: [ago(90)] },
    };
    writeFileSync(file, JSON.stringify({ version: 1, incidents: [old] }));
    const read = readIncidents(file);
    expect(read.partial).toBeUndefined();
    expect(read.file.incidents[0]!.streaks).toBeUndefined();
    const ci = { repo: "acme/app", branch: "develop", workflow: 2, name: "W2", runId: 20, since: ago(70) };
    const merged = mergeIncidents(read.file.incidents, detectIncidents(input({ ciReds: [ci], baseReds: [] })), NOW);
    expect(merged.fresh).toEqual([]);
    saveIncidents({ version: 1, incidents: merged.incidents }, file);
    const after = readIncidents(file).file.incidents;
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: "old", streaks: { "ci:2": ago(70) } });
    expect(after[0]!.end).toBeUndefined();
  });

  it("reads a missing or damaged file as empty and keeps the damaged one", () => {
    const file = tmp();
    expect(loadIncidents(file)).toMatchObject({ broken: false, file: { incidents: [] } });
    writeFileSync(file, "{broken");
    expect(loadIncidents(file)).toMatchObject({ broken: true, file: { incidents: [] } });
    expect(existsSync(`${file}.broken`)).toBe(true);
    const good = one({ repairs: [watchdog(5)] });
    saveIncidents({ version: 1, incidents: [...good, { id: 1 } as unknown as Incident] }, file);
    expect(readIncidents(file).file.incidents).toEqual(good);
    expect(Object.values(JSON.parse(readFileSync(file, "utf8")) as object).find(Array.isArray)).toHaveLength(2);
  });

  it("reads the release workflows when due, each on its own, and catches up across checks", async () => {
    const file = tmp();
    const calls: string[] = [];
    let list = [rawRun(1)];
    let broken = false;
    const reader: ReleaseReader = {
      runs: async (_repo, workflow, page) => {
        calls.push(`${workflow}:${page}`);
        if (workflow === "release-note.yml" && broken) throw new Error("boom");
        const source = workflow === "publish.yml" ? list : [];
        return { workflow_runs: source.slice((page - 1) * 30, page * 30) };
      },
    };
    const lines: string[] = [];
    const at = (min: number) => checkIncidents(check(file, { now: new Date(NOW.getTime() + min * MIN), log: (l) => lines.push(l) }, { reader, releaseRepo }));
    expect(await at(0)).toBe(2);
    expect(await at(5)).toBe(0);
    broken = true;
    expect(await at(15)).toBe(2);
    expect(lines.filter((l) => l.includes("boom"))).toHaveLength(1);
    broken = false;
    // a backlog of 330 runs after downtime (11 pages); the oldest run failed
    list = Array.from({ length: 330 }, (_, i) => rawRun(331 - i, i === 329 ? "failure" : "success"));
    let checks = 0;
    for (; checks < 15; checks++) {
      // each check reads one page of the backlog, so it makes at most two calls
      expect(await at(30 + checks)).toBeLessThanOrEqual(2);
      if (!readIncidents(file).file.release?.workflows["publish.yml"]?.page) break;
    }
    expect(checks).toBeLessThan(14);
    expect(readIncidents(file).file.incidents).toMatchObject([{ kind: "release", evidence: { workflowRuns: [2] } }]);
    expect(calls.filter((c) => c.startsWith("publish.yml")).length).toBeGreaterThan(11);
  });

  it("decides when a release read is due", () => {
    expect(releaseDue({ readAt: ago(5) }, NOW)).toBe(false);
    expect(releaseDue({ readAt: ago(20) }, NOW)).toBe(true);
    expect(releaseDue({ readAt: ago(5), page: 2 }, NOW)).toBe(true);
  });

  it("gives up a read that never answers; no repository, no read", async () => {
    const file = tmp();
    const lines: string[] = [];
    let called = 0;
    const reader: ReleaseReader = { runs: () => (called++, new Promise(() => {})) };
    await checkIncidents(check(file, {}, { reader }));
    expect(called).toBe(0);
    await checkIncidents(check(file, { log: (l) => lines.push(l) }, { reader, releaseRepo, limitMs: 5 }));
    expect(lines.filter((l) => l.includes("timed out"))).toHaveLength(2);
    expect(readIncidents(file).file.release!.workflows["publish.yml"]!.readAt).toBe(NOW.toISOString());
  });

  it("overlapping checks do not erase each other's records", async () => {
    const file = tmp();
    let answer!: () => void;
    const wait = new Promise<void>((r) => (answer = r));
    const reader: ReleaseReader = { runs: async () => (await wait, { workflow_runs: [] }) };
    const first = checkIncidents(check(file, { briefs: failed(["a", 50], ["b", 40], ["c", 30]) }, { reader, releaseRepo }));
    const second = checkIncidents(check(file, { update: rolledBack }));
    answer();
    await Promise.all([first, second]);
    expect(readIncidents(file).file.incidents.map((i) => i.kind).sort()).toEqual(["failed-runs", "self-update"]);
  });

  it("lists the incidents, newest first", () => {
    const file = tmp();
    const out: string[] = [];
    const cmd = (args: string[], json?: boolean) => incidentsCommand(args, { file, json }, (l) => out.push(l));
    expect(cmd(["list"])).toBe(0);
    expect(out).toEqual(["no incidents recorded"]);
    saveIncidents({ version: 1, incidents: one({ repairs: [watchdog(500)], briefs: failed(["a", 50], ["b", 40], ["c", 30]) }) }, file);
    out.length = 0;
    cmd(["list"]);
    expect(out[0]).toMatch(/failed-runs {2}acme\/app .* open$/);
    expect(out.join("\n")).toContain("watchdog-restart  the Foundry");
    out.length = 0;
    cmd(["list"], true);
    expect(JSON.parse(out[0]!)).toMatchObject({ version: 1, incidents: [{ kind: "failed-runs" }, { kind: "watchdog-restart" }] });
    expect(() => cmd(["nope"])).toThrow("usage");
    writeFileSync(file, "{broken");
    expect(cmd(["list"])).toBe(1);
  });

  it("a monitor check with a damaged incident file ends without an error", async () => {
    const file = tmp();
    writeFileSync(file, "{broken");
    const scheduler = { briefs: () => [], get: () => undefined, queue: () => ({ active: [], pending: [] }) } as unknown as ConstructorParameters<typeof Monitor>[1]["scheduler"];
    const m = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      scheduler, watchers: () => [], thresholds: () => ConfigSchema.parse({}).monitor, log: () => {}, file: join(file, "..", "findings.json"), detectors: [], incidents: { file },
    });
    await m.tick(true);
    expect(m.status.lastError).toBeUndefined();
    expect(existsSync(`${file}.broken`)).toBe(true);
  });

  it("a structurally damaged file keeps the good parts; the monitor check and the list still work", async () => {
    const file = tmp();
    const repairs = tmp("monitor-repairs.jsonl");
    recordRepair(wedgedServerRestart({ at: ago(5) }, "done"), { now: new Date(NOW.getTime() - 5 * MIN), file: repairs });
    const damaged = {
      version: 1,
      incidents: [
        { id: "abc", kind: "release", subject: "acme/foundry|publish.yml", key: "k", summary: "failed", start: ago(60), seenAt: ago(60), evidence: { runs: "nope", workflowRuns: [1.5, 2], times: [ago(60), "bad"] } },
        { id: "bad", kind: "red-branch", subject: "s" },
      ],
      release: { repo: "acme/foundry", workflows: { "publish.yml": { readAt: ago(1), ok: {}, page: "x" } } },
    };
    writeFileSync(file, JSON.stringify(damaged));
    const scheduler = { briefs: () => [], get: () => undefined, queue: () => ({ active: [], pending: [] }) } as unknown as ConstructorParameters<typeof Monitor>[1]["scheduler"];
    const lines: string[] = [];
    const m = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "5m" }), {
      scheduler, watchers: () => [], thresholds: () => ConfigSchema.parse({}).monitor, log: (l) => lines.push(l), file: join(file, "..", "findings.json"), detectors: [],
      // the reader answers without GitHub: the release workflow read is faked
      incidents: { file, repairsFile: repairs, releaseRepo: () => "acme/foundry", reader: { runs: async () => ({ workflow_runs: [] }) } },
    });
    await m.tick(true);
    expect(m.status.lastError).toBeUndefined();
    expect(lines.filter((l) => l.includes("! incidents"))).toEqual([]);
    const stored = readIncidents(file);
    expect(stored.broken).toBe(false);
    expect(stored.file.incidents.map((i) => i.kind).sort()).toEqual(["release", "watchdog-restart"]);
    expect(stored.file.incidents.find((i) => i.kind === "release")!.evidence).toEqual({ workflowRuns: [2], times: [ago(60)] });
    const out: string[] = [];
    expect(incidentsCommand(["list"], { file }, (l) => out.push(l))).toBe(0);
    expect(out.join("\n")).toContain("watchdog-restart");
  });

  it("redBranchSources reads both state files, only for watched repositories", () => {
    const runsDir = join(mkdtempSync(join(tmpdir(), "inc-src-")), "runs");
    mkdirSync(runsDir);
    const failing = { name: "Build", runId: 2, since: ago(90) };
    for (const repo of ["acme/app", "other/x"]) {
      writeCi(ciWatchFile(runsDir), repo, { repo, main: "main", develop: "dev", checkedAt: ago(1), workflows: {}, failing: { dev: { 7: failing } } });
      writeRed(redFile(runsDir), repo, "develop", { branch: "develop", commit: SHA, failing: ["a.B.c"], assertions: [], since: ago(80), held: true });
    }
    const src = redBranchSources(runsDir, () => new Set(["acme/app"]));
    expect(src.ciReds?.()?.map((r) => r.repo), "ciReds: only the watched repository").toEqual(["acme/app"]);
    expect(src.baseReds?.()?.map((r) => r.repo), "baseReds: only the watched repository").toEqual(["acme/app"]);
    expect(src.developBranch?.("acme/app"), "ci-watch names the develop branch first").toBe("dev");
    rmSync(ciWatchFile(runsDir));
    expect(src.developBranch?.("acme/app"), "red-base is the fallback").toBe("develop");
    writeFileSync(ciWatchFile(runsDir), "{not json");
    expect(() => src.ciReds?.(), "a broken file is not known").toThrow();
  });
});
