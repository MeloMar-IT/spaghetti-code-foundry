import { createHash } from "node:crypto";
import type { Finding, FindingInput } from "./findings.js";
import { triesOf } from "./fix.js";

/**
 * Pure. Findings with the same cause (same repository, flow, step and error line) share one bug story (#1357). Each keeps its
 * own copy of the story reference; `report.shares` names the finding whose marker the story carries.
 */

/** The detectors whose findings name a failed step and its error: only these are grouped by cause. */
export const CAUSE_DETECTORS: ReadonlySet<string> = new Set(["unexplained-failure", "same-step-failing"]);

const same = (a: string | undefined, b: string | undefined) => (a ?? "").toLowerCase() === (b ?? "").toLowerCase();

const only = (list: unknown): string | undefined => (Array.isArray(list) && list.length === 1 && typeof list[0] === "string" && list[0] ? list[0] : undefined);

/** The cause a finding shows now: `repo|flow|step|first error line`. Undefined when it names none. */
export function causeOf(f: Pick<FindingInput, "detector" | "evidence" | "repo">): string | undefined {
  if (!CAUSE_DETECTORS.has(f.detector)) return undefined;
  const flow = only(f.evidence?.flows);
  const step = only(f.evidence?.steps);
  const first: unknown = f.evidence?.lines?.[0];
  const line = typeof first === "string" ? first.replace(/\s+/g, " ").trim() : "";
  if (!flow || !step || !line) return undefined;
  return `${(f.repo ?? f.evidence.repos?.[0] ?? "").toLowerCase()}|${flow}|${step}|${line}`;
}

/** The short hash of a cause: the story text is public, so it carries this and never the cause itself (#1407). */
export const causeHash = (cause: string): string => createHash("sha256").update(cause).digest("hex").slice(0, 16);

/** The hidden line of a bug story that keeps its cause, for when the local save of the story is lost (#1407). */
export const causeMarkerFor = (cause: string): string => `<!-- claude-factory monitor-cause=${causeHash(cause)} -->`;

/** A whole line that is a well-formed cause marker (#1407). */
export const CAUSE_MARKER_LINE = /^<!-- claude-factory monitor-cause=[0-9a-f]{16} -->$/;

/** The cause hash a story text carries (#1407). */
export const causeHashIn = (body: string | null | undefined): string | undefined => /<!-- claude-factory monitor-cause=([0-9a-f]{16}) -->/.exec(body ?? "")?.[1];

/**
 * The cause of a story taken up from GitHub, only when it is proven to be the one the story was made for; else unknown
 * (#1407). A story without the hidden line keeps a cause only for `unexplained-failure`, whose line cannot change.
 */
export function recoveredCause(f: Pick<FindingInput, "detector" | "evidence" | "repo">, body: string | null | undefined): string | undefined {
  const now = causeOf(f);
  if (!now) return undefined;
  const kept = causeHashIn(body);
  if (kept) return kept === causeHash(now) ? now : undefined;
  return f.detector === "unexplained-failure" ? now : undefined;
}

/**
 * The cause a finding's story was made for. The error line of a `same-step-failing` finding follows its newest run, so only
 * the stored cause counts; an `unexplained-failure` finding has the line in its fingerprint, so its cause never changes.
 */
function storyCause(f: Finding): string | undefined {
  if (!f.report) return undefined;
  return f.report.cause ?? (f.detector === "unexplained-failure" && !f.report.shares ? causeOf(f) : undefined);
}

/** The fingerprint whose marker the finding's bug story carries. */
export const storyMarkerKey = (f: Pick<Finding, "fingerprint" | "report">): string => f.report?.shares ?? f.fingerprint;

/** The other findings whose story is the same issue as the story of `f`. */
export function storyMates(f: Finding, findings: readonly Finding[]): Finding[] {
  const m = f.report;
  if (!m) return [];
  return findings.filter((x) => x.fingerprint !== f.fingerprint && !!x.report && x.report.issue === m.issue && same(x.report.repo, m.repo));
}

/**
 * The findings with the cause of `f` whose story in `target` is open and that `f` never had; the lowest issue number first.
 * "Open" is the stored state: the caller asks GitHub before it joins one.
 */
export function openSiblings(f: Finding, findings: readonly Finding[], target: string): Finding[] {
  const cause = causeOf(f);
  if (!cause) return [];
  const had = [...(f.report ? [f.report] : []), ...(f.earlier ?? [])];
  return findings
    .filter((x) => {
      const m = x.report;
      if (x.fingerprint === f.fingerprint || !m || !same(m.repo, target) || m.closedAt || m.muted) return false;
      return storyCause(x) === cause && !had.some((e) => e.issue === m.issue && same(e.repo, m.repo));
    })
    .sort((a, b) => a.report!.issue - b.report!.issue);
}

/** Changes `f`: it gets the open story of `lead`, which counts as one of its tries. */
export function joinStory(f: Finding, lead: Finding, stamp: string): void {
  const m = lead.report!;
  const cause = storyCause(lead);
  f.tries = triesOf(f) + 1;
  f.report = { repo: m.repo, issue: m.issue, url: m.url, at: m.at, seen: 0, lookedAt: stamp, shares: storyMarkerKey(lead), ...(cause ? { cause } : {}), ...(m.attempt ? { attempt: m.attempt } : {}) };
  delete f.due;
  delete f.skipped;
  delete f.needsYou;
}

/**
 * The "not seen since the fix" comment of the story of `f`: dropped when a finding of the story came back, kept waiting while
 * one is not fixed yet.
 */
export function fixNoteFor(f: Finding, findings: readonly Finding[]): "post" | "wait" | "drop" {
  const mates = storyMates(f, findings).filter((x) => !x.report!.muted);
  if (f.report?.noNote || mates.some((x) => x.report!.seenAfter)) return "drop";
  return mates.some((x) => !x.report!.fixedAt) ? "wait" : "post";
}
