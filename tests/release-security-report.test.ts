import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { readEvidenceChain } from "../src/evidence/chain.js";
import type { ArtifactRef } from "../src/evidence/identity.js";
import {
  assembleSecurityReport, fitSecurityReport, gateResultFromLog, MAX_RELEASE_STORIES, parseAcceptanceRecord, parseReleaseStories, runIdOfBody, SecurityReportSchema,
  storiesFromLog, storyReport, STORY_FINDINGS_MAX, STORY_LOG_LINES, type ReleaseStory, type StoryEvidence,
} from "../src/release/security-report.js";
import { fixtureChain } from "./fixtures/evidence-runs.js";

const sha = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
const C1 = "a".repeat(40);
const C2 = "b".repeat(40);
const B = "d".repeat(40);
const RUN = "20260101-101010-abcd";
const FP = "f".repeat(64);
const USER = "12345678-1234-4234-8234-123456789abc";
const AT = "2026-01-02T03:04:05.000Z";

const record = (id: string, subject: string, body = ""): string => `${id}\t${subject}\x1f${body}\x1e\n`;
const resolveBody = (run: string): string => `Written by Claude, reviewed by Codex, tests passing. Spaghetti Code Foundry run ${run}`;

describe("storiesFromLog", () => {
  it("one story per issue: the Merge commit gives commit and title, the Resolve commit the run id", () => {
    const text = record(C1, "Merge #7: Seven") + record(C2, "Resolve #7: Seven (resolve)", resolveBody(RUN)) + record("c".repeat(40), "Resolve #3: Three", resolveBody("20260102-101010-beef")) + record("d".repeat(40), "Fix typo");
    const s = storiesFromLog(text, { previousTag: "v1", limitHit: false });
    expect(s).toEqual({
      known: true, previousTag: "v1", cut: false,
      stories: [
        { issue: 3, commit: "c".repeat(40), title: "Three", resolveCommit: "c".repeat(40), runId: "20260102-101010-beef" },
        { issue: 7, commit: C1, title: "Seven", resolveCommit: C2, runId: RUN },
      ],
    });
  });

  it("keeps the merged head and the other commits, and takes the run id from the newest Resolve commit that names one", () => {
    const P1 = "1".repeat(40);
    const P2 = "2".repeat(40);
    const text = `${C1} ${P1} ${P2}\tMerge #7: Seven\x1f\x1e\n` + record(C2, "Resolve #7: remaining changes") + record("c".repeat(40), "Resolve #7: Seven", resolveBody(RUN));
    expect(storiesFromLog(text, { previousTag: "", limitHit: false }).stories).toEqual([
      { issue: 7, commit: C1, title: "Seven", resolveCommit: C2, mergedHead: P2, otherCommits: ["c".repeat(40)], runId: RUN },
    ]);
  });

  it("a story whose Resolve commit names no run has no run id", () => {
    const s = storiesFromLog(record(C1, "Resolve #4: Four", "Written by Claude"), { previousTag: "", limitHit: false });
    expect(s.stories[0]).toEqual({ issue: 4, commit: C1, title: "Four", resolveCommit: C1 });
  });

  it("cleans titles, and cuts the list at 500 stories", () => {
    const one = storiesFromLog(record(C1, "Resolve #1: bad \u202e title\u0007 end"), { previousTag: "", limitHit: false });
    expect(one.stories[0]?.title).not.toMatch(/[\u202e\u0007]/);
    expect(one.stories[0]?.title).toContain("bad");
    const many = Array.from({ length: MAX_RELEASE_STORIES + 1 }, (_v, i) => record(C1, `Resolve #${i + 1}: t`)).join("");
    const cut = storiesFromLog(many, { previousTag: "", limitHit: false });
    expect(cut.stories).toHaveLength(MAX_RELEASE_STORIES);
    expect(cut.cut).toBe(true);
    expect(storiesFromLog("", { previousTag: "", limitHit: true }).cut).toBe(true);
  });

  it("reads a run id only from a well-formed line", () => {
    expect(runIdOfBody(`x\n${resolveBody(RUN)}\n`)).toBe(RUN);
    expect(runIdOfBody("Spaghetti Code Foundry run ../../etc")).toBeUndefined();
    expect(runIdOfBody("nothing")).toBeUndefined();
  });
});

describe("parseReleaseStories", () => {
  const good = { issue: 1, commit: C1, title: "t" };
  it("accepts a valid list, also an empty one", () => {
    expect(parseReleaseStories({ previousTag: "v1", storiesCut: false, stories: [good] })).toEqual({ known: true, previousTag: "v1", cut: false, stories: [good] });
    expect(parseReleaseStories({ previousTag: "", storiesCut: true, stories: [] })).toEqual({ known: true, previousTag: "", cut: true, stories: [] });
  });
  it("is not known for a missing field, a bad commit or an extra key", () => {
    expect(parseReleaseStories(undefined)).toEqual({ known: false });
    expect(parseReleaseStories({ previousTag: "", storiesCut: false })).toEqual({ known: false });
    expect(parseReleaseStories({ previousTag: "", storiesCut: false, stories: [{ ...good, commit: "nope" }] })).toEqual({ known: false });
    expect(parseReleaseStories({ previousTag: "", storiesCut: false, stories: [{ ...good, extra: 1 }] })).toEqual({ known: false });
  });
});

const scanned = (head: string): string => `security gate: scanned head ${head} (base ${B})\n`;
const finding = (i: number, level = "error"): string => `${i}. ${level} | semgrep | rule.${i} | src/a.ts:${i} | message ${i} | with a bar`;
const blockedLog = (n: number): string => [
  "security gate: $ semgrep --sarif (base)",
  "security gate: $ semgrep --sarif (head)",
  `security gate: blocked — the change adds ${n} finding(s) at level error or above (base 1234567, head ${C1.slice(0, 7)}):`,
  "WARNING: data",
  "```text",
  ...Array.from({ length: n }, (_v, i) => finding(i + 1)),
  "```",
  "MERGE_GATE: blocked",
].join("\n");

describe("gateResultFromLog", () => {
  it("reads a pass with counts and the scanner", () => {
    const g = gateResultFromLog(`${scanned(C1)}security gate: $ semgrep (head)\nsecurity gate: passed — the change adds no finding at level error or above (2 new below it, 5 already on the base)\nMERGE_GATE: passed\n`);
    expect(g).toMatchObject({ head: C1, base: B, result: "passed", level: "error", newBelow: 2, onBase: 5, scanners: ["semgrep"], findings: [], truncated: false });
  });
  it("reads a pass with acceptances", () => {
    const g = gateResultFromLog("security gate: passed — every finding at level warning or above that the change adds is accepted (3 accepted, 1 new below it, 0 already on the base)\nMERGE_GATE: passed");
    expect(g).toMatchObject({ result: "passed", level: "warning", accepted: 3, newBelow: 1, onBase: 0 });
  });
  it("reads a block with its count, head and finding lines", () => {
    const g = gateResultFromLog(blockedLog(2));
    expect(g.result).toBe("blocked");
    expect(g).toMatchObject({ level: "error", newAtLevel: 2, head: C1.slice(0, 7), scanners: ["semgrep --sarif"] });
    expect(g.findings[1]).toEqual({ level: "error", tool: "semgrep", rule: "rule.2", file: "src/a.ts", line: 2, message: "message 2 | with a bar" });
  });
  it("marks findings beyond the cap as truncated", () => {
    const g = gateResultFromLog(blockedLog(STORY_FINDINGS_MAX + 5));
    expect(g.findings).toHaveLength(STORY_FINDINGS_MAX);
    expect(g.truncated).toBe(true);
    expect(gateResultFromLog("… and 40 more\nMERGE_GATE: blocked").truncated).toBe(true);
  });
  it("reads off, an error and a log with no marker", () => {
    expect(gateResultFromLog("security gate: off — no scanners are set (merge_gate_cmds)\nMERGE_GATE: off").result).toBe("off");
    expect(gateResultFromLog("security gate: off — no scanners are set").result).toBe("off");
    expect(gateResultFromLog("security gate: the check stopped with an error (x) — the merge is blocked").result).toBe("failed");
    expect(gateResultFromLog("nothing useful here").result).toBe("unknown");
    expect(gateResultFromLog("").result).toBe("unknown");
  });
  it("gives unknown for lines that disagree, whichever came last", () => {
    const passed = "security gate: passed — the change adds no finding at level error or above (0 new below it, 0 already on the base)\nMERGE_GATE: passed\n";
    for (const log of [
      `${blockedLog(1)}\nMERGE_GATE: passed`,
      `security gate: blocked — a scanner gave no usable result\n${passed}`,
      `${passed}MERGE_GATE: blocked`,
      `${passed}security gate: off — no scanners are set`,
      `${passed}security gate: the check stopped with an error (x) — the merge is blocked`,
      `${scanned(C1)}${scanned(C2)}${passed}`,
      `${scanned(C2)}${blockedLog(1)}`,
      // a marker alone, or the reason alone, is no pass
      "MERGE_GATE: passed",
      passed.replace("MERGE_GATE: passed\n", ""),
      `${passed}${"x\n".repeat(STORY_LOG_LINES)}`,
    ]) expect(gateResultFromLog(log).result, log.slice(0, 300)).toBe("unknown");
    expect(gateResultFromLog("security gate: passed — the change adds no commit\nMERGE_GATE: passed").result).toBe("passed");
  });
  it("stays fast on a line of a million characters", () => {
    const started = Date.now();
    const g = gateResultFromLog(`security gate: $ ${"a".repeat(1_000_000)}\n1. error | ${"|".repeat(300_000)}\n${" ".repeat(1_000_000)}x`);
    expect(g.result).toBe("unknown");
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

const entry = { version: 1, fingerprint: FP, commit: C1, by: USER, at: AT, reason: "known false positive" };
const pass = { version: 1, base: B, head: C1, level: "error", accepted: [{ fingerprint: FP, commit: C1, by: USER, at: AT, reason: "known false positive", finding: { fingerprint: FP, tool: "semgrep", rule: "r", file: "a.ts", line: 3, level: "error", message: "m" } }] };

describe("parseAcceptanceRecord", () => {
  it("reads an entry record and a pass record", () => {
    expect(parseAcceptanceRecord(JSON.stringify(entry))).toEqual({ entries: [{ fingerprint: FP, commit: C1, by: USER, at: AT, reason: "known false positive", applied: false }] });
    expect(parseAcceptanceRecord(JSON.stringify(pass))?.pass).toEqual({ base: B, head: C1, level: "error", count: 1 });
    expect(parseAcceptanceRecord(JSON.stringify(pass))?.entries[0]).toMatchObject({ applied: true, finding: { rule: "r", file: "a.ts", line: 3, level: "error" } });
  });
  it("rejects an extra key, a bad id, a bad reason, a bad time and malformed JSON", () => {
    for (const bad of [{ ...entry, extra: 1 }, { ...entry, by: "bob" }, { ...entry, reason: "" }, { ...entry, reason: "line\nbreak" }, { ...entry, at: "yesterday" }, { ...entry, fingerprint: "xyz" }]) {
      expect(parseAcceptanceRecord(JSON.stringify(bad)), JSON.stringify(bad)).toBeUndefined();
    }
    expect(parseAcceptanceRecord("{")).toBeUndefined();
    expect(parseAcceptanceRecord("[]")).toBeUndefined();
  });
});

// ---- storyReport, with real events read from a chain ----

const gateStep = { id: "merge_scan_gate", visit: 1, type: "shell" };
const ref = (path: string, text: string, kind = "log"): ArtifactRef => ({ kind, path, sha256: sha(text), bytes: Buffer.byteLength(text), required: true } as ArtifactRef);

function evidence(files: Record<string, string>, steps: { step: typeof gateStep; ok?: boolean; paths: string[] }[], over: Partial<StoryEvidence> = {}, final: string | undefined = C2): StoryEvidence {
  const bodies: Record<string, unknown>[] = [{ type: "run.created", time: AT, flow: { name: "demo" }, by: { kind: "cli" } }];
  for (const s of steps) {
    bodies.push({ type: s.ok === false ? "step.failed" : "step.completed", time: AT, step: s.step, durationMs: 1, artifacts: s.paths.map((p) => ref(p, files[p] ?? "", p.endsWith(".log") ? "log" : "other")) });
  }
  bodies.push({ type: "run.completed", time: AT, ...(final ? { final: { commit: final } } : {}) });
  const chain = readEvidenceChain(fixtureChain(bodies, RUN).lines, RUN);
  if (!chain.ok) throw new Error(chain.message);
  return { runId: RUN, status: "verified", explanation: "Verified.", events: chain.events, read: (r) => (files[r.path] !== undefined && sha(files[r.path] ?? "") === r.sha256 ? files[r.path] : undefined), ...over };
}

const story: ReleaseStory = { issue: 7, commit: C1, title: "Seven", resolveCommit: C2, runId: RUN };
const PASSED = `${scanned(C1)}security gate: $ semgrep (head)\nsecurity gate: passed — the change adds no finding at level error or above (0 new below it, 0 already on the base)\nMERGE_GATE: passed\n`;
const ACC_PATH = "logs/acceptance-0123456789abcdef.json";
const PASS_PATH = "merge-gate/acceptance-fedcba9876543210.json";

describe("storyReport", () => {
  it("a verified run with a passed gate and an acceptance is complete", () => {
    const files = { "logs/001-gate.log": PASSED, [ACC_PATH]: JSON.stringify(entry), [PASS_PATH]: JSON.stringify(pass) };
    const r = storyReport(story, evidence(files, [{ step: gateStep, paths: ["logs/001-gate.log", ACC_PATH, PASS_PATH] }]));
    expect(r.complete).toBe(true);
    expect(r.missing).toEqual([]);
    expect(r.checks).toHaveLength(1);
    expect(r.checks[0]).toMatchObject({ step: "merge_scan_gate", result: "passed", scanners: ["semgrep"] });
    expect(r.acceptances).toEqual([{ fingerprint: FP, commit: C1, by: USER, at: AT, reason: "known false positive", applied: true, finding: { level: "error", tool: "semgrep", rule: "r", file: "a.ts", line: 3, message: "m" } }]);
    expect(r.notIncluded).toMatch(/Fast scans/);
  });

  it("a story with no run is missing, with no check", () => {
    const r = storyReport({ issue: 7, commit: C1, title: "t" }, { missing: "no-run" });
    expect(r).toMatchObject({ complete: false, evidence: "none", checks: [], missing: ["no-run"], runId: null });
    expect(r.problems[0]).toMatch(/no finished run/);
  });

  it("a run that is not verified gives no check and shows its state", () => {
    const r = storyReport(story, evidence({}, [], { status: "failed", explanation: "Not verified: x." }));
    expect(r).toMatchObject({ complete: false, evidence: "failed", checks: [], missing: ["not-verified"] });
  });

  it("a verified run without a gate step is incomplete", () => {
    const r = storyReport(story, evidence({}, []));
    expect(r.missing).toEqual(["no-gate-step"]);
    expect(r.complete).toBe(false);
    expect(r.problems.join(" ")).toMatch(/no security gate ran/);
  });

  it("a log whose bytes do not match is unknown, never passed", () => {
    const files = { "logs/001-gate.log": PASSED };
    const ev = evidence(files, [{ step: gateStep, paths: ["logs/001-gate.log"] }], { read: () => undefined });
    const r = storyReport(story, ev);
    expect(r.checks[0]?.result).toBe("unknown");
    expect(r.missing).toContain("log-unreadable");
    expect(r.complete).toBe(false);
  });

  const oneGate = (log: string, s: ReleaseStory = story, ok = true) => storyReport(s, evidence({ "logs/001-gate.log": log }, [{ step: gateStep, ok, paths: ["logs/001-gate.log"] }]));

  it("a pass of a commit that is not the story's is a problem and not passed", () => {
    const r = oneGate(PASSED.replace(C1, "9".repeat(40)));
    expect(r.checks[0]?.result).toBe("unknown");
    expect(r.problems.join(" ")).toMatch(/not a commit of this story/);
    expect(r.missing).toContain("commit-mismatch");
    expect(r.complete).toBe(false);
  });

  it("a gate that blocked is shown as blocked, and a failed step that says passed is unknown", () => {
    const blocked = storyReport(story, evidence({ "logs/001-gate.log": blockedLog(1) }, [{ step: gateStep, ok: false, paths: ["logs/001-gate.log"] }]));
    expect(blocked.checks[0]).toMatchObject({ result: "blocked", findings: [{ rule: "rule.1" }] });
    const odd = storyReport(story, evidence({ "logs/001-gate.log": PASSED }, [{ step: gateStep, ok: false, paths: ["logs/001-gate.log"] }]));
    expect(odd.checks[0]?.result).toBe("unknown");
  });

  it("a broken acceptance record is a problem and incomplete", () => {
    const files = { "logs/001-gate.log": PASSED, [ACC_PATH]: "{not json" };
    const r = storyReport(story, evidence(files, [{ step: gateStep, paths: ["logs/001-gate.log", ACC_PATH] }]));
    expect(r.missing).toContain("acceptance-unreadable");
    expect(r.acceptances).toEqual([]);
    expect(r.complete).toBe(false);
  });

  it("findings that are truncated make the story incomplete", () => {
    const r = storyReport(story, evidence({ "logs/001-gate.log": blockedLog(STORY_FINDINGS_MAX + 1) }, [{ step: gateStep, ok: false, paths: ["logs/001-gate.log"] }]));
    expect(r.findingsTruncated).toBe(true);
    expect(r.missing).toContain("findings-truncated");
  });

  it("a pass whose log names no scanned commit is unknown, also when the run ended on a commit of the story", () => {
    for (const final of [C1, "e".repeat(40), ""]) {
      const r = storyReport(story, evidence({ "logs/001-gate.log": PASSED.replace(scanned(C1), "") }, [{ step: gateStep, paths: ["logs/001-gate.log"] }], {}, final));
      expect(r.checks[0]?.result).toBe("unknown");
      expect(r.missing).toEqual(expect.arrayContaining(["commit-not-bound", "gate-result-unknown", "story-commit-not-scanned"]));
      expect(r.complete).toBe(false);
    }
  });

  it("a pass only on an earlier commit of the story does not cover the commit in the release", () => {
    const merged = { ...story, mergedHead: "c".repeat(40) };
    const r = oneGate(PASSED.replace(C1, C2), merged);
    expect(r.checks[0]).toMatchObject({ result: "passed", bound: "head", head: C2 });
    expect(r.missing).toEqual(["story-commit-not-scanned"]);
    expect(r.complete).toBe(false);
    expect(oneGate(PASSED.replace(C1, merged.mergedHead), merged).complete).toBe(true);
  });

  it("a gate with no recognised result is missing", () => {
    const odd = oneGate("nothing useful\n");
    expect(odd).toMatchObject({ complete: false, checks: [{ result: "unknown" }] });
    expect(odd.missing).toContain("gate-result-unknown");
  });

  const accepted = (head: string): string => `${scanned(head)}security gate: passed — every finding at level error or above that the change adds is accepted (1 accepted, 0 new below it, 0 already on the base)\nMERGE_GATE: passed\n`;

  it("a gate that reports accepted findings with no acceptance record is missing; with the records it is complete", () => {
    const steps = [{ step: gateStep, paths: ["logs/001-gate.log"] }];
    const without = storyReport(story, evidence({ "logs/001-gate.log": accepted(C1) }, steps));
    expect(without.acceptances).toEqual([]);
    expect(without.missing).toContain("acceptance-missing");
    expect(without.complete).toBe(false);
    const withRecord = storyReport(story, evidence({ "logs/001-gate.log": accepted(C1), [PASS_PATH]: JSON.stringify(pass) }, [{ step: gateStep, paths: ["logs/001-gate.log", PASS_PATH] }]));
    expect(withRecord.missing).toEqual([]);
    expect(withRecord.acceptances).toHaveLength(1);
  });

  it("each pass needs its own record: the record of an earlier pass does not cover a later one", () => {
    const files = { "logs/001-gate.log": accepted(C2), "logs/002-gate.log": accepted(C1), [PASS_PATH]: JSON.stringify({ ...pass, head: C2 }) };
    const r = storyReport(story, evidence(files, [{ step: gateStep, paths: ["logs/001-gate.log", PASS_PATH] }, { step: { ...gateStep, visit: 2 }, paths: ["logs/002-gate.log"] }]));
    expect(r.checks.map((c) => c.result)).toEqual(["passed", "passed"]);
    expect(r.missing).toEqual(["acceptance-missing"]);
    expect(r.complete).toBe(false);
  });

  it("keeps every visit of a gate: blocked first, then passed", () => {
    const blocked = blockedLog(1);
    const files = { "logs/001-gate.log": blocked, "logs/002-gate.log": PASSED };
    const second = { ...gateStep, visit: 2 };
    const r = storyReport(story, evidence(files, [{ step: gateStep, ok: false, paths: ["logs/001-gate.log"] }, { step: second, paths: ["logs/002-gate.log"] }]));
    expect(r.checks.map((c) => c.result)).toEqual(["blocked", "passed"]);
    expect(r.checks[0]?.findings[0]).toMatchObject({ rule: "rule.1" });
    expect(r.complete).toBe(true);
  });

  it("the security review step is listed as ran", () => {
    const review = { id: "security_review", visit: 1, type: "claude" };
    const r = storyReport(story, evidence({ "logs/001-gate.log": PASSED, "logs/002-review.log": "x" }, [{ step: gateStep, paths: ["logs/001-gate.log"] }, { step: review as typeof gateStep, paths: ["logs/002-review.log"] }]));
    expect(r.checks.map((c) => `${c.step}:${c.result}`)).toEqual(["merge_scan_gate:passed", "security_review:ran"]);
  });
});

describe("assembleSecurityReport and fitSecurityReport", () => {
  const release = { repository: "acme/app", tag: "v1", version: "1", commit: C1, previousTag: "v0", runId: "run-1", madeAt: AT, storiesSha256: sha("x") };
  const okStory = storyReport(story, evidence({ "logs/001-gate.log": PASSED }, [{ step: gateStep, paths: ["logs/001-gate.log"] }]));
  const stories = parseReleaseStories({ previousTag: "v0", storiesCut: false, stories: [story] });

  it("is complete only when everything is there, and the output passes the schema", () => {
    const r = assembleSecurityReport({ release, stories, reports: [okStory], sbom: { file: "sbom.cdx.json", sha256: sha("s") }, signed: true });
    expect(r.complete).toBe(true);
    expect(r.outsideApprovals.state).toBe("not-recorded");
    expect(r.sbom).toMatchObject({ file: "sbom.cdx.json", url: "https://github.com/acme/app/releases/download/v1/sbom.cdx.json" });
    expect(SecurityReportSchema.safeParse(JSON.parse(JSON.stringify(r))).success).toBe(true);
  });

  it("unknown stories, a cut list, a missing SBOM and a missing story each make it incomplete", () => {
    const sbom = { file: "sbom.cdx.json" };
    const unknown = assembleSecurityReport({ release, stories: { known: false }, reports: [], sbom: { ...sbom, sha256: sha("s") }, signed: false });
    expect(unknown).toMatchObject({ complete: false, storiesKnown: false });
    expect(unknown.missing.join(" ")).toMatch(/not known/);
    const cut = assembleSecurityReport({ release, stories: { known: true, previousTag: "", cut: true, stories: [] }, reports: [], sbom: { ...sbom, sha256: sha("s") }, signed: false });
    expect(cut.missing.join(" ")).toMatch(/cut/);
    const noSbom = assembleSecurityReport({ release, stories, reports: [okStory], sbom, signed: false });
    expect(noSbom.sbom).toEqual({ file: "sbom.cdx.json", missing: true });
    expect(noSbom.complete).toBe(false);
    const noRun = assembleSecurityReport({ release, stories, reports: [storyReport(story, { missing: "no-run" })], sbom: { ...sbom, sha256: sha("s") }, signed: false });
    expect(noRun.missing).toContain("story #7: no-run");
    expect(noRun.complete).toBe(false);
  });

  const manyAcceptances = (n: number): ReturnType<typeof storyReport> => ({
    ...okStory,
    acceptances: Array.from({ length: n }, (_v, i) => ({ fingerprint: sha(String(i)), commit: C1, by: USER, at: AT, reason: `reason ${i} ${"r".repeat(400)}`, applied: false })),
  });

  it("keeps more than 100 acceptances; a set over the byte budget is dropped, counted and not complete", () => {
    const base = assembleSecurityReport({ release, stories, reports: [manyAcceptances(150)], sbom: { file: "sbom.cdx.json", sha256: sha("s") }, signed: true });
    const text = fitSecurityReport(base);
    expect(JSON.parse(text ?? "").stories[0].acceptances).toHaveLength(150);
    const big = assembleSecurityReport({ release, stories, reports: [manyAcceptances(5000)], sbom: { file: "sbom.cdx.json", sha256: sha("s") }, signed: true });
    const fitted = fitSecurityReport(big, 1024 * 1024);
    const r = JSON.parse(fitted ?? "") as { complete: boolean; missing: string[]; stories: { acceptances: unknown[]; acceptancesDropped: number; complete: boolean }[] };
    expect(Buffer.byteLength(fitted ?? "")).toBeLessThanOrEqual(1024 * 1024);
    expect(r.complete).toBe(false);
    expect(r.stories[0]?.acceptancesDropped).toBe(5000 - (r.stories[0]?.acceptances.length ?? 0));
    expect(r.stories[0]?.acceptancesDropped).toBeGreaterThan(0);
    expect(r.stories[0]?.complete).toBe(false);
    expect(r.missing.join(" ")).toMatch(/acceptances of story #7 were dropped/);
  });

  it("gives up when nothing more can be dropped", () => {
    const r = assembleSecurityReport({ release, stories, reports: [okStory], sbom: { file: "sbom.cdx.json", sha256: sha("s") }, signed: true });
    expect(fitSecurityReport(r, 100)).toBeUndefined();
  });
});
