// Postmortems: the due rules, the text, the cleaning of values and the written files. No GitHub (monitor-postmortem-gh.test.ts).
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BLOCKED, makeRedactor } from "../src/credentials/redact.js";
import type { RunSummary } from "../src/engine/state.js";
import { cleanValues, NO_NAMES, type Names } from "../src/monitor/clean.js";
import type { IncidentSources } from "../src/monitor/incident-check.js";
import { incidentLines, MAX_INCIDENTS, MAX_PENDING_POSTMORTEMS, mergeIncidents, readIncidents, saveIncidents, type Incident } from "../src/monitor/incidents.js";
import { checkPostmortems } from "../src/monitor/postmortem-check.js";
import { buildPostmortem, FRAME_LINE, isPostmortemFileName, MAX_TIMELINE, postmortemDue, postmortemFileName, timelineOf, withoutFrame, type PostmortemFacts } from "../src/monitor/postmortem.js";
import { recordRepair } from "../src/monitor/repair-log.js";

const NOW = new Date("2026-06-10T12:00:00.000Z");
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();
const incident = (over: Partial<Incident> = {}): Incident => ({
  id: "0123456789ab", kind: "failed-runs", repo: "acme/app", subject: "acme/app", key: "k", start: ago(90), seenAt: ago(90),
  summary: "3 runs of acme/app failed in a row.", evidence: {}, ...over,
});
const facts = (over: Partial<PostmortemFacts> = {}): PostmortemFacts => ({ steps: [], runs: [], findings: [], repairs: [], ...over });
const names: Names = { ...NO_NAMES, users: ["Jane Doe"], emails: ["jane@example.org"], repos: ["acme/app"] };
const scan = async (t: string) => t.replace(/ghp_\w+/g, "[removed]");
const SECRET = "fake-test-value";
const clean = { scan, redactor: () => makeRedactor([SECRET]) };

const run = (error: string, minutes: number, step = "build"): RunSummary =>
  ({ vars: { github_repo: "acme/app" }, startedAt: ago(minutes), finishedAt: ago(minutes), history: [{ id: step, status: "failed", error }] }) as unknown as RunSummary;

function setup(incidents: Incident[], over: Partial<IncidentSources> = {}, runs: Record<string, RunSummary> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pm-"));
  const file = join(dir, "monitor-incidents.json");
  const out = join(dir, "postmortems");
  saveIncidents({ version: 1, incidents }, file);
  const logs: string[] = [];
  const sources: IncidentSources = { file, postmortemsDir: out, repairsFile: join(dir, "monitor-repairs.jsonl"), names: () => names, clean, ...over };
  const check = (now = NOW) => checkPostmortems({ now, load: (d) => runs[d], findings: [], sources, log: (l) => logs.push(l), act: () => {} });
  const stored = () => readIncidents(file).file.incidents;
  const files = () => (existsSync(out) ? readdirSync(out) : []);
  const text = (name = files()[0]!) => readFileSync(join(out, name), "utf8");
  return { dir, file, out, logs, sources, check, stored, files, text };
}

describe("due and text", () => {
  it("is due an hour after the start or ten minutes after the end, with no age limit", () => {
    expect(postmortemDue(incident({ start: ago(59) }), NOW)).toBe(false);
    expect(postmortemDue(incident({ start: ago(60) }), NOW)).toBe(true);
    expect(postmortemDue(incident({ start: ago(30), end: ago(9) }), NOW)).toBe(false);
    expect(postmortemDue(incident({ start: ago(30), end: ago(10) }), NOW)).toBe(true);
    expect(postmortemDue(incident({ start: ago(8 * 24 * 60) }), NOW)).toBe(true);
    expect(postmortemDue(incident({ postmortem: { file: "f", at: ago(1) } }), NOW)).toBe(false);
  });

  it("sorts the timeline by time and caps it", () => {
    const f = facts({
      runs: [{ at: ago(40), id: "second" }, { at: ago(80), id: "first" }],
      repairs: [{ at: ago(60), what: "repair", done: true }],
    });
    const lines = timelineOf(incident({ end: ago(20) }), f);
    expect(lines.map((l) => l.slice(2, 18))).toEqual([...lines.map((l) => l.slice(2, 18))].sort());
    expect(lines.join("\n")).toMatch(/started[\s\S]*`first`[\s\S]*`repair`[\s\S]*`second`[\s\S]*ended/);
    const many = facts({ runs: Array.from({ length: 50 }, (_, n) => ({ at: ago(50 - n), id: `r${n}` })) });
    expect(timelineOf(incident(), many)).toHaveLength(MAX_TIMELINE + 1);
  });

  it("has the four sections for every kind, and says when it is still open", () => {
    for (const kind of ["failed-runs", "red-branch", "release", "self-update", "watchdog-restart"] as const) {
      const doc = buildPostmortem(incident({ kind }), facts())!;
      for (const h of ["Timeline", "Impact", "Why it was not found sooner", "What helped"]) expect(doc.body).toContain(`## ${h}\n`);
      expect(doc.body).toContain("Still open");
      expect(doc.body).toContain("- Record: (left out)");
      expect(doc.fileName).toBe(`2026-06-10-${kind}-0123456789ab.md`);
    }
  });
});

describe("cleaned values", () => {
  it("keeps the index, removes repository names, paths and tokens, and cuts nothing", async () => {
    const long = `${"x ".repeat(95)}${SECRET}`;
    const out = (await cleanValues(["exit code 1", "failed in acme/app", "/Users/jane/x broke", `token ghp_${"a".repeat(36)}`, long, "y".repeat(201), "Jane said no"], names, clean))!;
    expect(out).toHaveLength(7);
    expect(out[0]).toBe("exit code 1");
    expect(out[1]).toBe("failed in another repository");
    expect(out[2]).toBe("<path> broke");
    expect(out[3]).toBe("token <token>");
    expect(JSON.stringify(out)).not.toContain("s3cr");
    expect(out[5]).toBeUndefined();
    expect(out[6]).not.toContain("Jane");
  });

  it("says nothing without certainty", async () => {
    expect(await cleanValues(["a"], { ...names, complete: false }, clean)).toBeUndefined();
    expect(await cleanValues(["a"], names, { scan, redactor: () => BLOCKED })).toBeUndefined();
    expect(await cleanValues(["a"], names, { ...clean, scan: async () => { throw new Error("no"); } })).toBeUndefined();
  });
});

describe("written files", () => {
  it("holds none of the planted secrets and names", async () => {
    const token = `ghp_${"b".repeat(36)}`;
    const planted = `Jane Doe jane@example.org /Users/jane/app ${token} ${SECRET}`;
    const crossing = `${"w ".repeat(95)}${SECRET}`;
    const s = setup(
      [incident({ summary: planted, evidence: { runs: ["r1", "r2"], steps: [planted] } })],
      {},
      { r1: run(planted, 80, planted), r2: run(crossing, 70) },
    );
    await s.check();
    const text = s.text();
    for (const bad of ["Jane", "Doe", "jane", "/Users/", "ghp_", "s3cr", "acme"]) expect(text).not.toContain(bad);
    expect(text).toContain("(left out)");
    expect(s.stored()[0]!.postmortem?.file).toBe(s.files()[0]);
    expect(incidentLines(s.stored()[0]!).at(-1)).toContain("(issue pending)");
  });

  it("writes none before it is due, and writes once", async () => {
    const early = setup([incident({ start: ago(10) })]);
    await early.check();
    expect(early.files()).toEqual([]);

    const s = setup([incident()]);
    await s.check();
    const path = join(s.out, s.files()[0]!);
    const before = { text: s.text(), mtime: statSync(path).mtimeMs };
    await s.check(new Date(NOW.getTime() + 60_000));
    // The reference is lost: the file is taken up, not written again.
    saveIncidents({ version: 1, incidents: [incident()] }, s.file);
    await s.check(new Date(NOW.getTime() + 120_000));
    expect({ text: s.text(), mtime: statSync(path).mtimeMs }).toEqual(before);
    expect(s.stored()[0]!.postmortem?.file).toBe(s.files()[0]);
  });

  it("does nothing without names, and leaves a reference without a file alone", async () => {
    const none = setup([incident()], { names: undefined });
    await none.check();
    expect(none.files()).toEqual([]);
    const gone = setup([incident({ postmortem: { file: "2026-06-10-failed-runs-0123456789ab.md", at: ago(1) } })]);
    await gone.check();
    expect(gone.files()).toEqual([]);
  });

  it("does not let incidents that cannot be written hold back later ones", async () => {
    const bad = ["a", "b", "c"].map((c, n) => incident({ id: c.repeat(12), start: ago(200 - n), subject: "bad" }));
    const s = setup([...bad, incident()]);
    // A folder where each of the three files would go cannot be read or replaced by a file.
    writeFileSync(s.out, "not a folder");
    await s.check();
    expect(s.stored().filter((i) => i.writeTriedAt)).toHaveLength(4);
    const t = setup([...bad, incident()], { names: () => names });
    saveIncidents({ version: 1, incidents: [...bad.map((i) => ({ ...i, writeTriedAt: ago(1) })), incident()] }, t.file);
    await t.check();
    expect(t.files()).toContain("2026-06-10-failed-runs-0123456789ab.md");
  });

  it("writes nothing for an id or a date that would leave the folder", async () => {
    const s = setup([incident({ id: "../../escape" }), incident({ id: "ffffffffffff", start: "+020000-01-01T00:00:00.000Z" })]);
    await s.check(new Date("+020001-01-01T00:00:00.000Z"));
    expect(s.files()).toEqual([]);
    expect(readdirSync(s.dir).sort()).toEqual(["monitor-incidents.json"]);
  });

  it("shows only its own repairs", async () => {
    const s = setup([incident(), incident({ id: "bbbbbbbbbbbb", repo: "acme/web", subject: "acme/web" })]);
    for (const [where, what] of [["Acme/App", "first repair"], ["acme/web", "second repair"]] as const) {
      recordRepair({ repair: "correct-labels", what, where, result: "done", key: what }, { now: new Date(ago(60)), file: s.sources.repairsFile });
    }
    await s.check();
    const of = (id: string) => s.text(s.files().find((f) => f.includes(id))!);
    expect(of("0123456789ab")).toContain("first repair");
    expect(of("0123456789ab")).not.toContain("second repair");
    expect(of("bbbbbbbbbbbb")).toContain("second repair");
    expect(of("bbbbbbbbbbbb")).not.toContain("first repair");
  });
});

describe("the record", () => {
  it("evicts the oldest ended incidents at the limit, but keeps a postmortem that waits for its issue", () => {
    const all = Array.from({ length: MAX_INCIDENTS + 50 }, (_, n) => incident({ id: `i${n}`, key: `k${n}`, start: ago(10_000 - n), end: ago(10) }));
    all[0]!.postmortem = { file: "f", at: ago(1) }; // the oldest, still waiting: kept
    all[1]!.postmortem = { file: "f", at: ago(1), repo: "acme/alpha", issue: 4 }; // filed: evicted in time order like the rest
    const r = mergeIncidents(all, [], NOW);
    const kept = new Set(r.incidents.map((i) => i.id));
    expect(r.incidents).toHaveLength(MAX_INCIDENTS);
    expect([kept.has("i0"), kept.has("i1"), kept.has("i50"), kept.has("i51")]).toEqual([true, false, false, true]);
    expect(r.droppedBefore).toBe(all[50]!.last ?? all[50]!.start);
  });

  it("evicts waiting postmortems too once there are more than the cap (no target for a long time)", () => {
    const n = MAX_PENDING_POSTMORTEMS + 20;
    const all = Array.from({ length: MAX_INCIDENTS + 20 }, (_, k) => incident({ id: `i${k}`, key: `k${k}`, start: ago(10_000 - k), end: ago(10) }));
    for (let k = 0; k < n; k++) all[k]!.postmortem = { file: "f", at: ago(1) };
    const kept = new Set(mergeIncidents(all, [], NOW).incidents.map((i) => i.id));
    expect(kept.size).toBe(MAX_INCIDENTS);
    expect(kept.has("i0")).toBe(false);
    expect(kept.has("i19")).toBe(false);
    expect(kept.has(`i${MAX_INCIDENTS + 19}`)).toBe(true);
  });

  it("a product fault: due only ten minutes after its end, with its own file name", () => {
    const i = incident({ kind: "product-fault", id: "0123456789ab", start: "2026-06-10T08:00:00.000Z" });
    expect(postmortemDue(i, NOW)).toBe(false);
    expect(postmortemDue({ ...i, end: ago(9) }, NOW)).toBe(false);
    expect(postmortemDue({ ...i, end: ago(10) }, NOW)).toBe(true);
    expect(postmortemFileName(i)).toBe("2026-06-10-product-fault-0123456789ab.md");
    expect(isPostmortemFileName("2026-06-10-product-fault-0123456789ab.md")).toBe(true);
  });

  const fault = (over: Partial<NonNullable<PostmortemFacts["fault"]>> = {}): PostmortemFacts => facts({
    summary: "A product fault was marked urgent.",
    fault: {
      id: "aaaaaaaaaaaa", title: "TypeError: x", frame: "at f (app.js:1:2)", cause: "The parser drops `the` last line.", tag: "release-2026-06-10", count: 3, story: 7,
      events: [
        { at: "2026-06-10T11:20:00.000Z", what: "gone" }, { at: "2026-06-10T09:00:00.000Z", what: "urgent" },
        { at: "2026-06-10T10:00:00.000Z", what: "story" }, { at: "2026-06-10T11:00:00.000Z", what: "release" },
      ],
      ...over,
    },
  });
  const pfIncident = incident({ kind: "product-fault", start: "2026-06-10T08:00:00.000Z", end: "2026-06-10T11:20:00.000Z", evidence: { fault: "a".repeat(64), story: 7 } });

  it("a product fault postmortem: every value in a code span, a backtick becomes a quote, the timeline in time order", () => {
    const doc = buildPostmortem(pfIncident, fault())!;
    expect(doc.body).toContain("- Fault: `aaaaaaaaaaaa`");
    expect(doc.body).toContain("- Title: `TypeError: x`");
    expect(doc.body).toContain("- Cause found by the investigation: `The parser drops 'the' last line.`");
    expect(doc.body).toContain(`${FRAME_LINE}\`at f (app.js:1:2)\``);
    expect(doc.body).toContain("- Bug story: #7");
    expect(doc.body).toContain("- Seen 3 times.");
    const order = ["incident started", "marked urgent", "bug story #7 was made", "released in `release-2026-06-10`", "found the fault gone", "incident ended"].map((t) => doc.body.indexOf(t));
    expect(order.every((n) => n > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("a value that could not be cleaned shows as left out; no cause or frame writes no line", () => {
    const doc = buildPostmortem(pfIncident, fault({ title: undefined, frame: null, cause: null }))!;
    expect(doc.body).toContain("- Title: (left out)");
    expect(doc.body).not.toContain("First frame");
    expect(doc.body).not.toContain("Cause found");
  });

  it("withoutFrame removes only the frame line", () => {
    const text = buildPostmortem(pfIncident, fault())!.body;
    const cut = withoutFrame(text);
    expect(cut).not.toContain(FRAME_LINE);
    expect(cut.split("\n")).toHaveLength(text.split("\n").length - 1);
    expect(cut).toContain("- Title: `TypeError: x`");
  });

  it("drops invalid new fields and keeps the record", () => {
    const s = setup([]);
    writeFileSync(s.file, JSON.stringify({ version: 1, incidents: [{ ...incident(), postmortem: { file: 3 }, writeTriedAt: "soon" }] }));
    expect(s.stored()).toEqual([incident()]);
    writeFileSync(s.file, JSON.stringify({ version: 1, incidents: [{ ...incident(), postmortem: { file: "f", at: ago(1), issue: "4", attempt: { repo: "a/b" } } }] }));
    expect(s.stored()[0]!.postmortem).toEqual({ file: "f", at: ago(1) });
  });
});
