import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collectStoryEvidence, makeSecurityReport, readStoriesSnapshot, REPORT_EXISTS, writeServerReport, writeStoriesSnapshot } from "../src/engine/release-security-report.js";
import { securityReportView } from "../src/server/api-security-gate.js";
import { readEvidenceChain } from "../src/evidence/chain.js";
import { buildRunEvidence, flowDefinitionHash } from "../src/evidence/finalize.js";
import type { ReleaseSource } from "../src/release/provenance.js";
import { SecurityReportSchema, type ReleaseStory } from "../src/release/security-report.js";
import { fixtureChain } from "./fixtures/evidence-runs.js";

const sha = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
const AT = "2026-01-31T12:00:00.000Z";
const COMMIT = "a".repeat(40);
const RESOLVE = "b".repeat(40);
const FLOW = { name: "story", workspace: "inplace", steps: [{ id: "merge_scan_gate", type: "shell", run: "true" }] };
const PASSED = `security gate: scanned head ${"a".repeat(40)} (base ${"d".repeat(40)})\nsecurity gate: $ semgrep (head)\nsecurity gate: passed — the change adds no finding at level error or above (0 new below it, 0 already on the base)\nMERGE_GATE: passed\n`;
const BLOCKED = "security gate: blocked — the change adds 1 finding(s) at level error or above (base 1234567, head bbbbbbb):\n1. error | semgrep | rule.x | a.ts:1 | m\nMERGE_GATE: blocked\n";
const USER = "12345678-1234-4234-8234-123456789abc";
const FP = "f".repeat(64);
const ENTRY = `${JSON.stringify({ version: 1, fingerprint: FP, commit: RESOLVE, by: USER, at: AT, reason: "false positive" })}\n`;
const ACC = "logs/acceptance-0123456789abcdef.json";

let tmp: string;
let runsDir: string;
let outDir: string;
let releaseRun: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "scf-sec-report-"));
  runsDir = join(tmp, "runs");
  outDir = join(tmp, "out");
  releaseRun = join(runsDir, "20260301-000000-0000");
  mkdirSync(join(releaseRun, "provenance"), { recursive: true });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "sbom.cdx.json"), "{}");
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

interface Made {
  id: string;
  issue?: number;
  repo?: string;
  gate?: string;
  status?: string;
  localTest?: boolean;
  acceptance?: boolean;
  /** The content of the acceptance record the evidence names (default: a valid entry). */
  acceptanceText?: string;
}

/** A finished run folder with a real chain, a manifest made by the real code, and the files the evidence names. */
function makeRun(m: Made): string {
  const dir = join(runsDir, m.id);
  mkdirSync(join(dir, "logs"), { recursive: true });
  const files: Record<string, string> = { "logs/001-merge_scan_gate.log": m.gate ?? PASSED };
  if (m.acceptance) files[ACC] = m.acceptanceText ?? ENTRY;
  const ref = (path: string, kind: string) => ({ kind, path, sha256: sha(files[path] ?? ""), bytes: Buffer.byteLength(files[path] ?? ""), required: true });
  const step = { id: "merge_scan_gate", visit: 1, type: "shell" };
  const bodies: Record<string, unknown>[] = [
    { type: "run.created", time: AT, flow: { name: "story" }, by: { kind: "cli" } },
    { type: "run.started", time: AT, base: { commit: COMMIT } },
    { type: "step.started", time: AT, step },
    { type: "step.completed", time: AT, step, exitCode: 0, durationMs: 1, artifacts: [ref("logs/001-merge_scan_gate.log", "log"), ...(m.acceptance ? [ref(ACC, "other")] : [])] },
    { type: "run.completed", time: AT, final: { commit: RESOLVE } },
  ];
  const { lines, terminalHash } = fixtureChain(bodies, m.id);
  const chain = readEvidenceChain(lines, m.id);
  if (!chain.ok) throw new Error(chain.message);
  const manifest = buildRunEvidence(chain.events, { terminalHash, flowSha256: flowDefinitionHash(FLOW), finalizedAt: AT });
  for (const [p, text] of Object.entries(files)) writeFileSync(join(dir, p), text);
  writeFileSync(join(dir, "evidence.jsonl"), lines.map((l) => `${l}\n`).join(""));
  writeFileSync(join(dir, "evidence.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(
    join(dir, "run.json"),
    JSON.stringify({ runId: m.id, flow: "story", flowDef: FLOW, task: "t", vars: { github_repo: m.repo ?? "acme/app", issue: String(m.issue ?? 7) }, status: m.status ?? "succeeded", runDir: dir, startedAt: AT, finishedAt: AT, totalCostUsd: 0, history: [], state: { next: null, steps: {}, visits: {} }, ...(m.localTest ? { localTest: true } : {}) }),
  );
  return dir;
}

const ID = "20260201-000000-aaaa";
const runOf = (id: string) => ({ runDir: join(runsDir, id), dirName: id });
const source: ReleaseSource = { repository: "acme/app", ref: "main", sha: "c".repeat(40), tag: "v1", version: "1", recipeSource: "file", recordedAt: AT };
const story = (over: Partial<ReleaseStory> = {}): ReleaseStory => ({ issue: 7, commit: COMMIT, title: "Seven", resolveCommit: RESOLVE, runId: "20260201-000000-aaaa", ...over });
const snapshot = (stories: ReleaseStory[]): void => writeStoriesSnapshot(releaseRun, JSON.stringify({ stories, previousTag: "v0", storiesCut: false }));
const report = async (over: Partial<Parameters<typeof makeSecurityReport>[0]> = {}) => {
  const r = await makeSecurityReport({ dir: outDir, runDir: releaseRun, runId: "20260301-000000-0000", runsDir, source, signed: true, now: new Date(AT), ...over });
  if ("failure" in r) throw new Error(r.failure);
  return SecurityReportSchema.parse(JSON.parse(r.text));
};

describe("the story list", () => {
  it("is recorded as given and read back with the text it was read from", () => {
    snapshot([story()]);
    const s = readStoriesSnapshot(releaseRun);
    expect(s.stories).toMatchObject({ known: true, previousTag: "v0", stories: [{ issue: 7 }] });
    expect(s.text).toBe(readFileSync(join(releaseRun, "provenance", "stories.json"), "utf8"));
  });
  it("is not known for no file, a plan without stories and an invalid list", () => {
    expect(readStoriesSnapshot(releaseRun).stories).toEqual({ known: false });
    writeStoriesSnapshot(releaseRun, "{}");
    expect(readStoriesSnapshot(releaseRun).stories).toEqual({ known: false });
    writeStoriesSnapshot(releaseRun, JSON.stringify({ stories: [{ issue: "x" }], previousTag: "", storiesCut: false }));
    expect(readStoriesSnapshot(releaseRun).stories).toEqual({ known: false });
  });
});

const logRef = (ev: Awaited<ReturnType<typeof collectStoryEvidence>>) => {
  if (!("events" in ev)) throw new Error("not collected");
  const done = ev.events.find((e) => e.type === "step.completed");
  const ref = done && "artifacts" in done ? done.artifacts[0] : undefined;
  if (!ref) throw new Error("no log");
  return { ev, ref };
};

describe("collectStoryEvidence", () => {
  it("verifies a run, reads its files once and gives the log only when its bytes match", async () => {
    const dir = makeRun({ id: ID });
    const budget = { readBytes: 0 };
    const { ev, ref } = logRef(await collectStoryEvidence(runOf(ID), budget));
    expect(ev.status).toBe("verified");
    expect(budget.readBytes).toBeGreaterThan(Buffer.byteLength(PASSED));
    // a later change of the file changes nothing: the text is the one that was verified
    writeFileSync(join(dir, "logs", "001-merge_scan_gate.log"), "other");
    expect(ev.read(ref)).toBe(PASSED);
    expect(ev.read({ ...ref, sha256: "0".repeat(64) })).toBeUndefined();
    expect(ev.read({ ...ref, bytes: 1 })).toBeUndefined();
  });

  it("a run whose evidence does not verify is not verified", async () => {
    const dir = makeRun({ id: ID });
    rmSync(join(dir, "logs", "001-merge_scan_gate.log"));
    expect(await collectStoryEvidence(runOf(ID))).toMatchObject({ missing: "not-verified", status: "failed" });
  });

  it("a log changed after the evidence was written gives a run that is not verified", async () => {
    const dir = makeRun({ id: ID });
    writeFileSync(join(dir, "logs", "001-merge_scan_gate.log"), PASSED.replace("passed", "pass3d"));
    expect(await collectStoryEvidence(runOf(ID))).toMatchObject({ missing: "not-verified" });
  });

  it("a log that grew is not read past the size the evidence names", async () => {
    const dir = makeRun({ id: ID });
    truncateSync(join(dir, "logs", "001-merge_scan_gate.log"), 512 * 1024 * 1024);
    const budget = { readBytes: 0 };
    expect(await collectStoryEvidence(runOf(ID), budget)).toMatchObject({ missing: "not-verified" });
    expect(budget.readBytes).toBeLessThan(64 * 1024);
  });

  it("a pipe where a file should be is refused without waiting for a writer", async () => {
    for (const name of ["logs/001-merge_scan_gate.log", "evidence.jsonl", "evidence.json"]) {
      const dir = makeRun({ id: ID });
      rmSync(join(dir, name));
      execFileSync("mkfifo", [join(dir, name)]);
      expect(await collectStoryEvidence(runOf(ID)), name).toMatchObject({ missing: "not-verified" });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an event file over the size cap is refused", async () => {
    const dir = makeRun({ id: ID });
    truncateSync(join(dir, "evidence.jsonl"), 33 * 1024 * 1024);
    expect(await collectStoryEvidence(runOf(ID))).toMatchObject({ missing: "not-verified", status: "absent" });
  });

  it("a run whose files are too large to verify within the limits is not verified", async () => {
    const dir = makeRun({ id: ID });
    const manifest = JSON.parse(readFileSync(join(dir, "evidence.json"), "utf8")) as { artifacts: { bytes: number }[] };
    manifest.artifacts[0]!.bytes = 200 * 1024 * 1024;
    writeFileSync(join(dir, "evidence.json"), JSON.stringify(manifest));
    expect(await collectStoryEvidence(runOf(ID))).toMatchObject({ missing: "not-verified", status: "failed", note: expect.stringMatching(/too large/) });
  });

  it("stops with not checked when the byte budget or the time is used up, and throws when cancelled", async () => {
    makeRun({ id: ID });
    expect(await collectStoryEvidence(runOf(ID), { readBytes: 256 * 1024 * 1024 - 10 })).toMatchObject({ missing: "not-checked", note: expect.stringMatching(/budget/) });
    expect(await collectStoryEvidence(runOf(ID), undefined, { late: () => true })).toEqual({ missing: "not-checked" });
    expect(await collectStoryEvidence(runOf(ID), undefined, { signal: AbortSignal.abort() })).toEqual({ missing: "not-checked" });
    await expect(collectStoryEvidence(runOf(ID), undefined, { cancelled: () => true })).rejects.toThrow("cancelled");
  });

  it("lets timers run while it reads", async () => {
    makeRun({ id: ID });
    let ran = false;
    setImmediate(() => { ran = true; });
    await collectStoryEvidence(runOf(ID));
    expect(ran).toBe(true);
  });
});

describe("securityReportView", () => {
  const admin = { id: "admin-1", role: "admin" as const };
  const user = { id: USER, role: "user" as const };
  const other = { id: "other-user", role: "user" as const };
  const withReport = async (): Promise<void> => {
    makeRun({ id: "20260201-000000-aaaa", acceptance: true });
    snapshot([story()]);
    writeServerReport(releaseRun, (await makeSecurityReport({ dir: outDir, runDir: releaseRun, runId: "r", runsDir, source, signed: true, now: new Date(AT) }) as { text: string }).text);
  };

  it("shows `none` for a run with no report or no folder, and `unreadable` for a corrupt one", () => {
    expect(securityReportView("r", releaseRun, admin)).toEqual({ runId: "r", state: "none" });
    expect(securityReportView("r", undefined, admin)).toEqual({ runId: "r", state: "none" });
    writeFileSync(join(releaseRun, "provenance", "security-report.json"), "{broken");
    expect(securityReportView("r", releaseRun, admin).state).toBe("unreadable");
    writeFileSync(join(releaseRun, "provenance", "security-report.json"), JSON.stringify({ version: 1 }));
    expect(securityReportView("r", releaseRun, admin).state).toBe("unreadable");
  });

  it("gives an admin the account id (`by`), and a person `byYou` only", async () => {
    await withReport();
    const a = securityReportView("r", releaseRun, admin).report?.stories[0]?.acceptances[0];
    expect(a).toMatchObject({ by: USER, byYou: false });
    const mine = securityReportView("r", releaseRun, user);
    expect(mine.state).toBe("ready");
    expect(mine.report?.stories[0]?.acceptances[0]).toMatchObject({ byYou: true });
    expect(JSON.stringify(mine)).not.toContain(USER);
    expect(securityReportView("r", releaseRun, other).report?.stories[0]?.acceptances[0]).toMatchObject({ byYou: false });
    expect(JSON.stringify(securityReportView("r", releaseRun, other))).not.toContain(USER);
  });
});

describe("makeSecurityReport", () => {
  it("lists a story with the run its own commit names, with the gate result and the acceptance", async () => {
    makeRun({ id: "20260201-000000-aaaa", acceptance: true });
    snapshot([story()]);
    const r = await report();
    expect(r.complete).toBe(true);
    expect(r.release).toMatchObject({ repository: "acme/app", tag: "v1", commit: source.sha, previousTag: "v0" });
    expect(r.release.storiesSha256).toBe(sha(readFileSync(join(releaseRun, "provenance", "stories.json"), "utf8")));
    const s = r.stories[0];
    expect(s).toMatchObject({ issue: 7, runId: "20260201-000000-aaaa", evidence: "verified", complete: true });
    expect(s?.checks[0]).toMatchObject({ step: "merge_scan_gate", result: "passed" });
    expect(s?.acceptances).toEqual([{ fingerprint: FP, commit: RESOLVE, by: USER, at: AT, reason: "false positive", applied: false }]);
    expect(r.sbom).toMatchObject({ file: "sbom.cdx.json", sha256: sha("{}") });
    expect(readFileSync(join(outDir, "security-report.json"), "utf8")).toContain('"kind": "scf-security-report"');
  });

  it("uses only the run its own Resolve commit names when two succeeded runs of the issue exist", async () => {
    makeRun({ id: "20260201-000000-aaaa" });
    makeRun({ id: "20260202-000000-bbbb", gate: BLOCKED });
    snapshot([story({ runId: "20260201-000000-aaaa" })]);
    const r = await report();
    expect(r.stories[0]?.runId).toBe("20260201-000000-aaaa");
    expect(r.stories[0]?.checks.map((c) => c.result)).toEqual(["passed"]);
  });

  it("a story with no run id, an unknown run, a run of another issue or repository, or a local test run is missing, with no check", async () => {
    makeRun({ id: "20260201-000000-aaaa", issue: 8 });
    makeRun({ id: "20260202-000000-bbbb", repo: "other/app" });
    makeRun({ id: "20260203-000000-cccc", localTest: true });
    makeRun({ id: "20260204-000000-dddd", status: "failed" });
    snapshot([
      story({ issue: 1, runId: undefined }),
      story({ issue: 2, runId: "20260209-000000-eeee" }),
      story({ issue: 8, runId: "20260201-000000-aaaa" }),
      story({ issue: 7, runId: "20260202-000000-bbbb" }),
      story({ issue: 7, runId: "20260203-000000-cccc" }),
      story({ issue: 7, runId: "20260204-000000-dddd" }),
    ]);
    const r = await report();
    expect(r.complete).toBe(false);
    expect(r.stories.map((s) => s.missing)).toEqual([["no-run"], ["no-run"], [], ["no-run"], ["no-run"], ["no-run"]]);
    expect(r.stories.filter((s) => s.missing.length).every((s) => s.checks.length === 0 && !s.complete)).toBe(true);
    expect(r.missing).toContain("story #1: no-run");
  });

  it("a run whose evidence fails to verify gives its state and no check", async () => {
    const dir = makeRun({ id: "20260201-000000-aaaa" });
    rmSync(join(dir, "logs", "001-merge_scan_gate.log"));
    snapshot([story()]);
    const s = (await report()).stories[0];
    expect(s).toMatchObject({ evidence: "failed", checks: [], complete: false, missing: ["not-verified"] });
  });

  it("a broken acceptance record makes the story incomplete", async () => {
    // the evidence names the file and its bytes are right, but the record is not valid
    makeRun({ id: "20260201-000000-aaaa", acceptance: true, acceptanceText: '{"version":1,"fingerprint":"nope"}' });
    snapshot([story()]);
    const r = await report();
    expect(r.stories[0]).toMatchObject({ acceptances: [], missing: ["acceptance-unreadable"], complete: false });
    expect(r.stories[0]?.problems.join(" ")).toMatch(/acceptance record/);
    expect(r.complete).toBe(false);
  });

  it("stories not checked in time are missing", async () => {
    makeRun({ id: "20260201-000000-aaaa" });
    snapshot([story()]);
    const r = await report({ limitMs: -1, clock: () => 0 });
    expect(r.stories[0]).toMatchObject({ evidence: "not-checked", missing: ["not-checked"], checks: [] });
    expect(r.complete).toBe(false);
  });

  it("no snapshot means the stories are not known, and the report is incomplete", async () => {
    const r = await report();
    expect(r).toMatchObject({ storiesKnown: false, complete: false, stories: [] });
    expect(r.missing.join(" ")).toMatch(/not known/);
  });

  it("a pipe as the SBOM is a missing SBOM, without waiting for a writer", async () => {
    rmSync(join(outDir, "sbom.cdx.json"));
    execFileSync("mkfifo", [join(outDir, "sbom.cdx.json")]);
    snapshot([]);
    const r = await report();
    expect(r.sbom).toEqual({ file: "sbom.cdx.json", missing: true });
    expect(r.complete).toBe(false);
  });

  it("refuses a build output that already has a security report, and writes nothing", async () => {
    writeFileSync(join(outDir, "security-report.json"), "planted");
    const r = await makeSecurityReport({ dir: outDir, runDir: releaseRun, runId: "x", source, signed: false, now: new Date(AT) });
    expect(r).toEqual({ failure: REPORT_EXISTS });
    expect(readFileSync(join(outDir, "security-report.json"), "utf8")).toBe("planted");
  });

  it("stops when the run is lost or cancelled", async () => {
    snapshot([story()]);
    const r = await makeSecurityReport({ dir: outDir, runDir: releaseRun, runId: "x", runsDir, source, signed: false, now: new Date(AT), lost: () => true });
    expect(r).toMatchObject({ failure: expect.stringMatching(/cancelled/) });
    expect(() => readFileSync(join(outDir, "security-report.json"))).toThrow();
  });
});
