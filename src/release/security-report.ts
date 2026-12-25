/**
 * The security report of a release (#1725): which stories are in it, and for each story what the run evidence says about its security
 * gates, the findings the gates printed and the findings a person accepted. Pure: the callers hand it the texts. Evidence that is
 * missing or cannot be proved is listed as missing; it is never shown as passed.
 */
import { z } from "zod";
import { compareCodeUnits } from "../code-unit-order.js";
import { CommitSchema, RepositorySchema, Sha256Schema, type ArtifactRef } from "../evidence/identity.js";
import type { EvidenceEvent } from "../evidence/schema.js";
import type { VerifyStatus } from "../evidence/verify.js";
import { hideTokens } from "../fast-scan.js";
import { ACCEPTANCE_RECORD_RE, ACCEPTED_MAX, ACCEPT_RECORD_DIR, GATE_DIR } from "../gate-files.js";
import { acceptanceReason, isCommit, isFingerprint } from "../merge-scan-gate.js";
import { safeText } from "../sonar-scan.js";
import { PROVENANCE_FILE, SECURITY_REPORT_FILE } from "./upload.js";

export { SECURITY_REPORT_FILE };
export const SECURITY_REPORT_VERSION = 1;
export const MAX_RELEASE_STORIES = 500;
export const MAX_OTHER_COMMITS = 40;
/** The most checks (visits of a gate or the review) one story lists. */
export const MAX_STORY_CHECKS = 40;
export const STORY_LOG_LINES = 5000;
export const STORY_FINDINGS_MAX = 200;
export const MAX_SECURITY_REPORT_BYTES = 4 * 1024 * 1024;
/** The ids of the steps that run the security gate before a merge (#1720). */
export const SECURITY_CHECK_RE = /(?:^|_)scan_gate$/;
export const SECURITY_REVIEW_STEP = "security_review";
export const NOT_INCLUDED = "Fast scans inside the test steps are not part of this report: only the merge security gates and the security review are.";
export const OUTSIDE_APPROVALS_NOTE = "not recorded by this Foundry";

const clean = (s: string, n: number): string => safeText(hideTokens(s).slice(0, 2000), undefined, n);

// ---- the stories of a release ----

const RunIdSchema = z.string().regex(/^\d{8}-\d{6}-[0-9a-f]{4,12}$/);
const StorySchema = z.strictObject({
  issue: z.number().int().min(1).max(999_999_999),
  commit: CommitSchema,
  title: z.string().max(200),
  resolveCommit: CommitSchema.optional(),
  /** The head of the story's branch as the `Merge #n` commit took it in (its second parent). */
  mergedHead: CommitSchema.optional(),
  /** The other commits the release has of this story. */
  otherCommits: z.array(CommitSchema).max(MAX_OTHER_COMMITS).optional(),
  runId: RunIdSchema.optional(),
});
export type ReleaseStory = z.output<typeof StorySchema>;

const StoriesInputSchema = z.strictObject({ previousTag: z.string().max(256), storiesCut: z.boolean(), stories: z.array(StorySchema).max(MAX_RELEASE_STORIES) });

export type ReleaseStories = { known: true; previousTag: string; cut: boolean; stories: ReleaseStory[] } | { known: false };

const SUBJECT_RE = /^([0-9a-f]{40,64})((?: [0-9a-f]{40,64})*)\t(Merge|Resolve) #([1-9]\d{0,8}): (.*)$/;
const RUN_LINE = "Spaghetti Code Foundry run ";

/** The run id the `resolve` step wrote into a commit message ("… Spaghetti Code Foundry run <id>"), or undefined. */
export function runIdOfBody(body: string): string | undefined {
  for (const raw of body.split("\n")) {
    const at = raw.indexOf(RUN_LINE);
    if (at < 0) continue;
    const id = raw.slice(at + RUN_LINE.length).trim();
    if (RunIdSchema.safeParse(id).success) return id;
  }
  return undefined;
}

/**
 * The stories of `git log --format=%H %P%x09%s%x1f%b%x1e` text, newest first. One entry per issue; the newest `Merge #n` commit gives
 * the commit, the title and (its second parent) the merged head, the newest `Resolve #n` commit that names a run gives the run id, and
 * every other commit of the issue is kept too. Sorted by issue, at most MAX_RELEASE_STORIES.
 */
export function storiesFromLog(text: string, o: { previousTag: string; limitHit: boolean }): Extract<ReleaseStories, { known: true }> {
  interface Found {
    merge?: { commit: string; title: string; mergedHead: string | undefined };
    resolve?: { commit: string; title: string };
    runId?: string;
    commits: string[];
  }
  const byIssue = new Map<number, Found>();
  for (const rec of text.split("\x1e")) {
    const [head = "", body = ""] = rec.replace(/^\n+/, "").split("\x1f", 2);
    const m = SUBJECT_RE.exec(head);
    if (!m) continue;
    const [, commit = "", parents = "", kind = "", num = "", title = ""] = m;
    const issue = Number.parseInt(num, 10);
    const e: Found = byIssue.get(issue) ?? { commits: [] };
    e.commits.push(commit);
    if (kind === "Merge" && !e.merge) e.merge = { commit, title, mergedHead: parents.trim().split(" ")[1] };
    if (kind === "Resolve") {
      e.resolve ??= { commit, title };
      e.runId ??= runIdOfBody(body);
    }
    byIssue.set(issue, e);
  }
  let cut = o.limitHit || byIssue.size > MAX_RELEASE_STORIES;
  const all = [...byIssue.entries()].sort((a, b) => a[0] - b[0]).map(([issue, e]): ReleaseStory => {
    const main = e.merge ?? e.resolve;
    const named = new Set([main?.commit, e.merge?.mergedHead, e.resolve?.commit]);
    const others = e.commits.filter((c) => !named.has(c));
    if (others.length > MAX_OTHER_COMMITS) cut = true;
    return {
      issue,
      commit: main?.commit ?? "",
      title: clean(main?.title ?? "", 200),
      ...(e.resolve ? { resolveCommit: e.resolve.commit } : {}),
      ...(e.merge?.mergedHead ? { mergedHead: e.merge.mergedHead } : {}),
      ...(others.length ? { otherCommits: others.slice(0, MAX_OTHER_COMMITS) } : {}),
      ...(e.runId ? { runId: e.runId } : {}),
    };
  });
  return { known: true, previousTag: clean(o.previousTag, 256), cut, stories: all.slice(0, MAX_RELEASE_STORIES) };
}

/** The checked list of the plan's fields; anything invalid is `known: false`. */
export function parseReleaseStories(raw: unknown): ReleaseStories {
  const r = StoriesInputSchema.safeParse(raw);
  if (!r.success) return { known: false };
  return { known: true, previousTag: r.data.previousTag, cut: r.data.storiesCut, stories: r.data.stories };
}

// ---- the printed result of a gate ----

export const CHECK_RESULTS = ["passed", "blocked", "off", "failed", "unknown", "ran"] as const;
const LEVELS = ["error", "warning", "note"] as const;
const isLevel = (s: string): s is (typeof LEVELS)[number] => (LEVELS as readonly string[]).includes(s);

const FindingLineSchema = z.strictObject({ level: z.enum(LEVELS), tool: z.string().max(300), rule: z.string().max(300), file: z.string().max(400), line: z.number().int().min(0), message: z.string().max(600) });
export type FindingLine = z.output<typeof FindingLineSchema>;

const int = z.number().int().min(0);
const CheckSchema = z.strictObject({
  step: z.string().max(130),
  kind: z.enum(["gate", "review"]),
  result: z.enum(CHECK_RESULTS),
  level: z.enum(LEVELS).optional(),
  newAtLevel: int.optional(),
  newBelow: int.optional(),
  onBase: int.optional(),
  accepted: int.optional(),
  /** The commit the gate scanned, as the gate printed it into its verified log. */
  head: z.string().max(64).optional(),
  /** Set when that commit is a commit of the story. */
  bound: z.literal("head").optional(),
  scanners: z.array(z.string().max(400)).max(10),
  findings: z.array(FindingLineSchema).max(STORY_FINDINGS_MAX),
  truncated: z.boolean(),
  findingsDropped: int.optional(),
});
export type CheckReport = z.output<typeof CheckSchema>;

export interface GateLogResult {
  result: "passed" | "blocked" | "off" | "failed" | "unknown";
  level?: (typeof LEVELS)[number];
  newAtLevel?: number;
  newBelow?: number;
  onBase?: number;
  accepted?: number;
  /** The full commit of the `scanned head` line, or the short one of a blocked line without it. */
  head?: string;
  base?: string;
  scanners: string[];
  findings: FindingLine[];
  truncated: boolean;
}

const MARKER_RE = /^MERGE_GATE: (passed|blocked|off)$/;
const SCANNED_RE = /^security gate: scanned head ([0-9a-f]{40,64}) \(base ([0-9a-f]{40,64})\)$/;
const SCANNER_RE = /^security gate: \$ (.{1,300}) \((?:head|base)\)$/;
const PASSED_RE = /^security gate: passed — the change adds no finding at level (error|warning|note) or above \((\d{1,9}) new below it, (\d{1,9}) already on the base\)$/;
const PASSED_ACCEPTED_RE = /^security gate: passed — every finding at level (error|warning|note) or above that the change adds is accepted \((\d{1,9}) accepted, (\d{1,9}) new below it, (\d{1,9}) already on the base\)$/;
const PASSED_EMPTY = "security gate: passed — the change adds no commit";
const BLOCKED_RE = /^security gate: blocked — the change adds (\d{1,9}) finding\(s\) at level (error|warning|note) or above/;
const HEAD_RE = /\(base ([0-9a-f]{7}), head ([0-9a-f]{7})\)/;
const FINDING_RE = /^\d{1,6}\. (error|warning|note) \| (.*)$/;
const MAX_LINE = 4000;

function findingOf(rest: string, level: string): FindingLine | undefined {
  if (!isLevel(level)) return undefined;
  const parts = rest.split(" | ");
  if (parts.length < 4) return undefined;
  const [tool = "", rule = "", where = ""] = parts;
  const message = parts.slice(3).join(" | ");
  const colon = where.lastIndexOf(":");
  const digits = colon >= 0 ? where.slice(colon + 1) : "";
  const hasLine = digits !== "" && digits.length <= 9 && [...digits].every((c) => c >= "0" && c <= "9");
  const file = where === "(no file)" ? "" : hasLine ? where.slice(0, colon) : where;
  return { level, tool: clean(tool, 100), rule: clean(rule, 100), file: clean(file, 300), line: hasLine ? Number.parseInt(digits, 10) : 0, message: clean(message, 300) };
}

/**
 * What a gate step printed. Anything it cannot read gives `unknown`: never `passed`. Every line that states a result is collected;
 * lines that disagree give `unknown`, whichever came last. A pass needs both the line that says why and the `MERGE_GATE:` marker.
 */
export function gateResultFromLog(text: string): GateLogResult {
  const out: GateLogResult = { result: "unknown", scanners: [], findings: [], truncated: false };
  const claims = new Set<"passed" | "blocked" | "off" | "failed">();
  const scanned = new Set<string>();
  let marker = false;
  let summary = false;
  let shortAt: { base: string; head: string } | undefined;
  const lines = text.split("\n");
  const cut = lines.length > STORY_LOG_LINES;
  if (cut) out.truncated = true;
  for (const raw of lines.slice(0, STORY_LOG_LINES)) {
    const line = raw.trim();
    if (line.length > MAX_LINE) continue;
    const mk = MARKER_RE.exec(line);
    if (mk) {
      claims.add(mk[1] as "passed" | "blocked" | "off");
      marker = true;
      continue;
    }
    const at = SCANNED_RE.exec(line);
    if (at) {
      scanned.add(`${at[1]} ${at[2]}`);
      continue;
    }
    if (line.startsWith("security gate: off")) {
      claims.add("off");
      continue;
    }
    if (line.startsWith("security gate: the check stopped with an error")) {
      claims.add("failed");
      continue;
    }
    const sc = SCANNER_RE.exec(line);
    if (sc) {
      const cmd = clean(sc[1] ?? "", 300);
      if (out.scanners.length < 10 && !out.scanners.includes(cmd)) out.scanners.push(cmd);
      continue;
    }
    const p = PASSED_RE.exec(line);
    if (p) {
      claims.add("passed");
      summary = true;
      Object.assign(out, { level: p[1], newAtLevel: 0, newBelow: Number.parseInt(p[2] ?? "0", 10), onBase: Number.parseInt(p[3] ?? "0", 10) });
      continue;
    }
    const pa = PASSED_ACCEPTED_RE.exec(line);
    if (pa) {
      claims.add("passed");
      summary = true;
      Object.assign(out, { level: pa[1], accepted: Math.max(out.accepted ?? 0, Number.parseInt(pa[2] ?? "0", 10)), newBelow: Number.parseInt(pa[3] ?? "0", 10), onBase: Number.parseInt(pa[4] ?? "0", 10) });
      continue;
    }
    if (line === PASSED_EMPTY) {
      claims.add("passed");
      summary = true;
      continue;
    }
    if (line.startsWith("security gate: blocked —")) {
      claims.add("blocked");
      const b = BLOCKED_RE.exec(line);
      if (!b) continue;
      out.newAtLevel = Number.parseInt(b[1] ?? "0", 10);
      if (isLevel(b[2] ?? "")) out.level = b[2] as (typeof LEVELS)[number];
      const h = HEAD_RE.exec(line);
      if (h) shortAt = { base: h[1] ?? "", head: h[2] ?? "" };
      continue;
    }
    const f = FINDING_RE.exec(line);
    if (f) {
      const one = findingOf(f[2] ?? "", f[1] ?? "");
      if (!one) continue;
      if (out.findings.length >= STORY_FINDINGS_MAX) out.truncated = true;
      else out.findings.push(one);
    }
    if (/^… and \d{1,9} more$/.test(line)) out.truncated = true;
  }
  // an error ends in a block: the two belong together
  if (claims.has("failed")) claims.delete("blocked");
  const [only] = claims;
  let agreed = !cut && claims.size === 1 && scanned.size <= 1;
  const [head, base] = [...scanned][0]?.split(" ") ?? [];
  if (scanned.size === 1 && head && base) {
    Object.assign(out, { head, base });
    if (shortAt && !(head.startsWith(shortAt.head) && base.startsWith(shortAt.base))) agreed = false;
  } else if (shortAt) out.head = shortAt.head;
  if (only === "passed" && !(marker && summary)) agreed = false;
  if (agreed && only) out.result = only;
  return out;
}

// ---- the acceptances ----

const AcceptanceSchema = z.strictObject({
  fingerprint: Sha256Schema,
  commit: CommitSchema,
  by: z.string().max(64).optional(),
  byYou: z.boolean().optional(),
  at: z.string().max(40),
  reason: z.string().max(2000),
  applied: z.boolean(),
  finding: FindingLineSchema.optional(),
});
export type AcceptanceReport = z.output<typeof AcceptanceSchema>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/;
const EntryRecordSchema = z.strictObject({ version: z.literal(1), fingerprint: z.string(), commit: z.string(), by: z.string(), at: z.string(), reason: z.string() });
const PassFindingSchema = z.strictObject({ fingerprint: z.string(), tool: z.string(), rule: z.string(), file: z.string(), line: int, level: z.enum(LEVELS), message: z.string() });
const PassRecordSchema = z.strictObject({
  version: z.literal(1), base: z.string(), head: z.string(), level: z.enum(LEVELS),
  accepted: z.array(EntryRecordSchema.omit({ version: true }).extend({ finding: PassFindingSchema })).max(ACCEPTED_MAX),
});

type Entry = Omit<AcceptanceReport, "byYou" | "applied"> & { by: string };

function entryOf(e: { fingerprint: string; commit: string; by: string; at: string; reason: string }): Entry | undefined {
  if (!isFingerprint(e.fingerprint) || !isCommit(e.commit) || !UUID.test(e.by) || !ISO_TIME.test(e.at) || Number.isNaN(Date.parse(e.at))) return undefined;
  if (acceptanceReason(e.reason) !== e.reason) return undefined;
  return { fingerprint: e.fingerprint, commit: e.commit, by: e.by, at: e.at, reason: e.reason };
}

export interface AcceptanceRecords {
  entries: (Entry & { applied: boolean })[];
  /** Set for the record of a gate pass: the commits that pass scanned and how many findings it applied. */
  pass?: { base: string; head: string; level: string; count: number };
}

/** The acceptances of one record file (an entry record of the server, or the record of a gate pass); undefined when it is not valid. */
export function parseAcceptanceRecord(text: string): AcceptanceRecords | undefined {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return undefined;
  }
  const entry = EntryRecordSchema.safeParse(doc);
  if (entry.success) {
    const e = entryOf(entry.data);
    return e ? { entries: [{ ...e, applied: false }] } : undefined;
  }
  const pass = PassRecordSchema.safeParse(doc);
  if (!pass.success) return undefined;
  const entries: AcceptanceRecords["entries"] = [];
  for (const a of pass.data.accepted) {
    const e = entryOf(a);
    if (!e || !isFingerprint(a.finding.fingerprint)) return undefined;
    const { tool, rule, file, line, level, message } = a.finding;
    entries.push({ ...e, applied: true, finding: { level, tool: clean(tool, 100), rule: clean(rule, 100), file: clean(file, 300), line, message: clean(message, 300) } });
  }
  const { base, head, level, accepted } = pass.data;
  return { entries, pass: { base, head, level, count: new Set(accepted.map((a) => a.finding.fingerprint)).size } };
}

// ---- one story ----

const StoryEntrySchema = z.strictObject({
  issue: z.number().int(),
  commit: z.string().max(64),
  title: z.string().max(200),
  runId: z.string().max(64).nullable(),
  evidence: z.enum(["verified", "failed", "not-finalized", "absent", "none", "not-checked"]),
  evidenceNote: z.string().max(600),
  checks: z.array(CheckSchema).max(40),
  findingsTruncated: z.boolean(),
  acceptances: z.array(AcceptanceSchema).max(ACCEPTED_MAX),
  acceptancesDropped: int,
  notIncluded: z.string().max(400),
  problems: z.array(z.string().max(300)).max(100),
  missing: z.array(z.string().max(100)).max(40),
  complete: z.boolean(),
});
export type StoryReport = z.output<typeof StoryEntrySchema>;

/** The verified evidence of one story's run, as the collector reads it. */
export interface StoryEvidence {
  runId: string;
  status: VerifyStatus;
  explanation: string;
  events: readonly EvidenceEvent[];
  /** The text of an artifact, only when its bytes are the ones the evidence names; undefined otherwise. */
  read(ref: ArtifactRef): string | undefined;
}
export type StoryMissing = { missing: "no-run" | "not-verified" | "not-checked"; note?: string; status?: VerifyStatus };

const MISSING_NOTES: Record<StoryMissing["missing"], string> = {
  "no-run": "no finished run of this story was found",
  "not-verified": "the evidence of the run could not be verified",
  "not-checked": "the story was not checked in time",
};

const base = (s: ReleaseStory): StoryReport => ({
  issue: s.issue, commit: s.commit, title: s.title, runId: s.runId ?? null, evidence: "none", evidenceNote: "", checks: [], findingsTruncated: false, acceptances: [],
  acceptancesDropped: 0, notIncluded: NOT_INCLUDED, problems: [], missing: [], complete: false,
});

const logOf = (artifacts: readonly ArtifactRef[]): ArtifactRef | undefined => artifacts.find((a) => a.kind === "log" || a.kind === "transcript");

function acceptancePath(p: string): boolean {
  const [dir = "", name = "", extra] = p.split("/");
  return extra === undefined && (dir === GATE_DIR || dir === ACCEPT_RECORD_DIR) && ACCEPTANCE_RECORD_RE.test(name);
}

/** The paths of the artifacts `storyReport` reads: the logs of the gates and the acceptance records. */
export function wantedArtifacts(events: readonly EvidenceEvent[]): Set<string> {
  const out = new Set<string>();
  for (const e of events) {
    if (e.type !== "step.completed" && e.type !== "step.failed") continue;
    for (const a of e.artifacts) if (acceptancePath(a.path)) out.add(a.path);
    const log = e.step.parent === undefined && SECURITY_CHECK_RE.test(e.step.id) ? logOf(e.artifacts) : undefined;
    if (log) out.add(log.path);
  }
  return out;
}

/** The report of one story. Checks and acceptances come only from verified evidence. */
export function storyReport(story: ReleaseStory, ev: StoryEvidence | StoryMissing): StoryReport {
  const r = base(story);
  if ("missing" in ev) {
    r.evidence = ev.missing === "not-verified" ? (ev.status ?? "failed") : ev.missing === "no-run" ? "none" : ev.missing;
    r.evidenceNote = ev.note ?? MISSING_NOTES[ev.missing];
    r.missing.push(ev.missing);
    r.problems.push(`missing: ${r.evidenceNote}`);
    return r;
  }
  r.evidence = ev.status;
  r.evidenceNote = ev.explanation.slice(0, 600);
  if (ev.status !== "verified") {
    r.missing.push("not-verified");
    r.problems.push(`missing: ${MISSING_NOTES["not-verified"]}`);
    return r;
  }
  const visits: { id: string; ok: boolean; artifacts: readonly ArtifactRef[] }[] = [];
  const records = new Map<string, ArtifactRef>();
  for (const e of ev.events) {
    if (e.type !== "step.completed" && e.type !== "step.failed") continue;
    for (const a of e.artifacts) if (acceptancePath(a.path)) records.set(a.path, a);
    if (e.step.parent === undefined) visits.push({ id: e.step.id, ok: e.type === "step.completed", artifacts: e.artifacts });
  }
  const miss = (code: string, problem?: string): void => {
    if (!r.missing.includes(code)) r.missing.push(code);
    if (problem && r.problems.length < 100) r.problems.push(problem);
  };
  const present = (c: string | undefined): c is string => typeof c === "string" && c !== "";
  const commits = [story.commit, story.mergedHead, story.resolveCommit, ...(story.otherCommits ?? [])].filter(present);
  /** What entered the release: the story's commit, or the head of its branch that the merge took in. */
  const entered = [story.commit, story.mergedHead].filter(present);
  let finalScanned = false;
  let scanning = false;
  /** The visits that applied acceptances; each must have its own record. */
  const claims: { step: string; count: number; head: string | undefined; base: string | undefined; level: string | undefined }[] = [];
  // every visit is kept: a gate that blocked and then passed shows both
  for (const v of visits) {
    if (v.id === SECURITY_REVIEW_STEP) {
      r.checks.push({ step: v.id, kind: "review", result: v.ok ? "ran" : "failed", scanners: [], findings: [], truncated: false });
      continue;
    }
    if (!SECURITY_CHECK_RE.test(v.id)) continue;
    const ref = logOf(v.artifacts);
    const text = ref ? ev.read(ref) : undefined;
    if (text === undefined) {
      r.checks.push({ step: v.id, kind: "gate", result: "unknown", scanners: [], findings: [], truncated: false });
      miss("log-unreadable", `the log of ${v.id} cannot be read`);
      continue;
    }
    const g = gateResultFromLog(text);
    let result = g.result;
    // a step that failed cannot have passed, and a step that succeeded cannot have blocked
    if ((v.ok && (result === "blocked" || result === "failed")) || (!v.ok && (result === "passed" || result === "off"))) result = "unknown";
    let bound: "head" | undefined;
    if (g.head !== undefined) {
      // a pass needs the full commit; the short one of a blocked line is enough to place a block
      const full = g.base !== undefined;
      if (commits.some((c) => (full ? c === g.head : c.startsWith(g.head ?? "-")))) bound = "head";
      else {
        miss("commit-mismatch", `the gate ${v.id} judged commit ${g.head.slice(0, 12)}, which is not a commit of this story`);
        if (result === "passed") result = "unknown";
      }
    }
    if (result === "passed" && (bound === undefined || g.base === undefined)) {
      // nothing in the verified evidence ties this pass to a commit of the story: it is not shown as passed
      miss("commit-not-bound", `the gate ${v.id} passed, but the evidence does not tie the pass to a commit of this story`);
      result = "unknown";
    }
    if (result !== "off") scanning = true;
    if (result === "passed" && g.head !== undefined && entered.includes(g.head)) finalScanned = true;
    if ((g.accepted ?? 0) > 0) claims.push({ step: v.id, count: g.accepted ?? 0, head: g.head, base: g.base, level: g.level });
    if (result === "unknown") miss("gate-result-unknown", `the result of ${v.id} cannot be told from its log`);
    if (g.truncated) {
      r.findingsTruncated = true;
      miss("findings-truncated");
    }
    const { result: _r, base: _b, ...rest } = g;
    r.checks.push({ step: v.id, kind: "gate", result, ...(bound ? { bound } : {}), ...rest });
  }
  if (r.checks.length > MAX_STORY_CHECKS) {
    r.checks.splice(0, r.checks.length - MAX_STORY_CHECKS);
    miss("checks-truncated", `only the last ${MAX_STORY_CHECKS} checks are listed`);
  }
  if (!visits.some((v) => SECURITY_CHECK_RE.test(v.id))) miss("no-gate-step", "no security gate ran in this story's run");
  else if (scanning && !finalScanned) miss("story-commit-not-scanned", "no gate is shown to have passed on the commit of this story that is in the release");
  const byPrint = new Map<string, AcceptanceReport>();
  const passes: NonNullable<AcceptanceRecords["pass"]>[] = [];
  for (const path of [...records.keys()].sort(compareCodeUnits)) {
    const ref = records.get(path);
    const text = ref ? ev.read(ref) : undefined;
    const list = text === undefined ? undefined : parseAcceptanceRecord(text);
    if (!list) {
      miss("acceptance-unreadable", `the acceptance record ${path} cannot be read or is not valid`);
      continue;
    }
    if (list.pass) passes.push(list.pass);
    for (const a of list.entries) {
      const old = byPrint.get(a.fingerprint);
      const finding = a.finding ?? old?.finding;
      byPrint.set(a.fingerprint, { ...(old ?? {}), ...a, applied: a.applied || (old?.applied ?? false), ...(finding ? { finding } : {}) });
    }
  }
  r.acceptances = [...byPrint.values()].sort((a, b) => compareCodeUnits(a.at, b.at) || compareCodeUnits(a.fingerprint, b.fingerprint));
  // a pass that says it applied N acceptances must have its own verified record of those N, for the commits it scanned
  for (const c of claims) {
    if (passes.some((p) => p.head === c.head && p.base === c.base && p.level === c.level && p.count === c.count)) continue;
    miss("acceptance-missing", `the gate ${c.step} reports ${c.count} accepted findings, but no verified record of that pass accounts for them`);
  }
  r.complete = r.missing.length === 0;
  return r;
}

// ---- the report ----

const SbomSchema = z.union([z.strictObject({ file: z.string(), sha256: Sha256Schema, url: z.string().max(1000).optional() }), z.strictObject({ file: z.string(), missing: z.literal(true) })]);

export const SecurityReportSchema = z.strictObject({
  version: z.literal(SECURITY_REPORT_VERSION),
  kind: z.literal("scf-security-report"),
  release: z.strictObject({
    repository: z.string().max(200), tag: z.string().max(256), version: z.string().max(256), commit: CommitSchema, previousTag: z.string().max(256).nullable(),
    runId: z.string().max(128), madeAt: z.string().max(40), storiesSha256: Sha256Schema,
  }),
  storiesKnown: z.boolean(),
  storiesCut: z.boolean(),
  complete: z.boolean(),
  missing: z.array(z.string().max(200)).max(5000),
  stories: z.array(StoryEntrySchema).max(MAX_RELEASE_STORIES),
  outsideApprovals: z.strictObject({ state: z.literal("not-recorded"), note: z.string().max(200) }),
  sbom: SbomSchema,
  provenance: z.strictObject({ file: z.string(), signed: z.boolean(), url: z.string().max(1000).optional() }),
});
export type SecurityReport = z.output<typeof SecurityReportSchema>;

export interface ReportInput {
  release: SecurityReport["release"];
  stories: ReleaseStories;
  reports: StoryReport[];
  sbom: { file: string; sha256?: string };
  signed: boolean;
  /** A file changed while it was collected, or another failure of the whole collection. */
  extraMissing?: string[];
}

function downloadUrl(repository: string, tag: string, file: string): string | undefined {
  if (!RepositorySchema.safeParse(repository).success || tag === "") return undefined;
  return `https://github.com/${repository}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(file)}`;
}

export function assembleSecurityReport(i: ReportInput): SecurityReport {
  const missing: string[] = [...(i.extraMissing ?? [])];
  if (!i.stories.known) missing.push("release: the stories of this release are not known");
  else if (i.stories.cut) missing.push("release: the list of stories was cut; some stories are not listed");
  const sbomUrl = i.sbom.sha256 ? downloadUrl(i.release.repository, i.release.tag, i.sbom.file) : undefined;
  const provUrl = downloadUrl(i.release.repository, i.release.tag, PROVENANCE_FILE);
  if (!i.sbom.sha256) missing.push("release: the SBOM is missing");
  for (const s of i.reports) for (const m of s.missing) missing.push(`story #${s.issue}: ${m}`);
  return {
    version: SECURITY_REPORT_VERSION,
    kind: "scf-security-report",
    release: i.release,
    storiesKnown: i.stories.known,
    storiesCut: i.stories.known ? i.stories.cut : false,
    complete: missing.length === 0,
    missing,
    stories: i.reports,
    outsideApprovals: { state: "not-recorded", note: OUTSIDE_APPROVALS_NOTE },
    sbom: i.sbom.sha256 ? { file: i.sbom.file, sha256: i.sbom.sha256, ...(sbomUrl ? { url: sbomUrl } : {}) } : { file: i.sbom.file, missing: true },
    provenance: { file: PROVENANCE_FILE, signed: i.signed, ...(provUrl ? { url: provUrl } : {}) },
  };
}

export const securityReportText = (r: SecurityReport): string => `${JSON.stringify(r, null, 2)}\n`;

/**
 * The text of the report within `max` bytes. When it is too large, acceptances and then printed findings are dropped (the largest list
 * first); every drop is counted in the story and listed in `missing`, and the report is not complete. Undefined when nothing helps.
 */
export function fitSecurityReport(report: SecurityReport, max = MAX_SECURITY_REPORT_BYTES): string | undefined {
  let text = securityReportText(report);
  const dropped = new Map<number, { acc: number; find: number }>();
  for (let guard = 0; guard < 400 && Buffer.byteLength(text) > max; guard++) {
    let pick: { s: StoryReport; what: "acc" | "find"; n: number } | undefined;
    for (const s of report.stories) {
      const n = s.acceptances.length;
      if (n > 0 && (!pick || pick.what !== "acc" || n > pick.n)) pick = { s, what: "acc", n };
    }
    if (!pick) {
      for (const s of report.stories) {
        const n = s.checks.reduce((t, c) => t + c.findings.length, 0);
        if (n > 0 && (!pick || n > pick.n)) pick = { s, what: "find", n };
      }
    }
    if (!pick) return undefined;
    const cut = Math.max(1, Math.ceil(pick.n / 2));
    const d = dropped.get(pick.s.issue) ?? { acc: 0, find: 0 };
    if (pick.what === "acc") {
      pick.s.acceptances.splice(pick.n - cut, cut);
      pick.s.acceptancesDropped += cut;
      d.acc += cut;
    } else {
      let left = cut;
      for (const c of [...pick.s.checks].reverse()) {
        const k = Math.min(left, c.findings.length);
        c.findings.splice(c.findings.length - k, k);
        c.findingsDropped = (c.findingsDropped ?? 0) + k;
        left -= k;
      }
      pick.s.findingsTruncated = true;
      d.find += cut;
    }
    dropped.set(pick.s.issue, d);
    const code = pick.what === "acc" ? "acceptances-dropped" : "findings-truncated";
    if (!pick.s.missing.includes(code)) pick.s.missing.push(code);
    pick.s.complete = false;
    report.complete = false;
    report.missing = report.missing.filter((m) => !m.startsWith("report: "));
    for (const [issue, v] of dropped) {
      if (v.acc) report.missing.push(`report: ${v.acc} acceptances of story #${issue} were dropped to fit ${max} bytes`);
      if (v.find) report.missing.push(`report: ${v.find} printed findings of story #${issue} were dropped to fit ${max} bytes`);
    }
    text = securityReportText(report);
  }
  return Buffer.byteLength(text) > max ? undefined : text;
}
