import type { CiRed } from "../ci-watch.js";
import { compareCodeUnits } from "../code-unit-order.js";
import { redactText } from "../credentials/redact.js";
import { cleanLine } from "../errors.js";
import { safeSentence } from "../failure.js";
import type { LiveRed } from "../red-base.js";
import { iso, uniq, type Detector, type DetectorInput } from "./detectors.js";
import { mergeFindings, type Finding, type FindingInput, type Merged } from "./findings.js";

/** How long a branch is red before the finding: half of RED_FOR_MS (1 hour) in incidents.ts, after which the red-branch incident is made. */
export const RED_SOON_MS = 30 * 60_000;

/** The list a reader gives, or undefined (not known) when there is no reader or it throws. */
export function knownReds<T>(read?: () => T[] | undefined): T[] | undefined {
  try {
    return read?.();
  } catch {
    return undefined;
  }
}

const CI_LINE = "GitHub CI workflow ";
const BASE_LINE = "the Foundry's baseline tests fail";
type Kind = "base" | "ci";
/** Is this source of this branch not recently confirmed (an old or unusable state)? Then its silence says nothing. */
export type RedUnsure = (source: Kind, repo: string, branch: string) => boolean;
type Sources = Pick<DetectorInput, "baseReds" | "ciReds"> & { unsure?: RedUnsure };
const KINDS: readonly Kind[] = ["base", "ci"];

/**
 * The sources a stored finding rests on: `evidence.sources` (kept apart from the display lines, which are cut to 5), or,
 * for a finding stored without it, its evidence lines. A finding that names none rests on both.
 */
function sourcesOf(f: Finding): Set<Kind> {
  // The stored file is only checked for its outer shape: anything that is not a list of text counts as not named, and a
  // finding that names no source rests on both (the safe side).
  const e: { sources?: unknown; lines?: unknown } = f.evidence ?? {};
  const named = Array.isArray(e.sources) ? e.sources.filter((s): s is Kind => s === "base" || s === "ci") : [];
  if (named.length) return new Set(named);
  const lines = Array.isArray(e.lines) ? e.lines.filter((l): l is string => typeof l === "string") : [];
  const byLine = KINDS.filter((k) => lines.some((l) => l.startsWith(k === "ci" ? CI_LINE : BASE_LINE)));
  return new Set(byLine.length ? byLine : KINDS);
}

/** The detectors that read the two red sources: their findings are kept the same way while a source cannot be read. */
const RED_DETECTORS: readonly string[] = ["branch-red", "red-fix-blocked"];

const fingerprintOf = (repo: string, branch: string, detector = "branch-red") => `${detector}|${repo.toLowerCase()}|${branch}`;

/** The sources of a stored finding that cannot vouch for it now: not known (the reader failed), or unsure for its branch. */
function doubted(f: Finding, input: Sources): Kind[] {
  const [, repo = "", ...branch] = f.fingerprint.split("|");
  return [...sourcesOf(f)].filter((k) => (k === "base" ? input.baseReds : input.ciReds) === undefined || input.unsure?.(k, repo, branch.join("|")) === true);
}

/**
 * The branch-red findings of the branches a readable source still lists as red, reported or not (red too short, or left
 * to ci-main-red). Not the red-fix-blocked ones: once their reason is gone, their time counts for the fix check.
 */
const stillRed = (input: Sources): Set<string> =>
  new Set([...(input.baseReds ?? []), ...(input.ciReds ?? [])].flatMap((r) => (r && text(r.repo) && text(r.branch) ? [fingerprintOf(r.repo, r.branch)] : [])));

/**
 * The open findings of the red detectors that cannot be judged now: those that rest on a doubted source.
 * The detector cannot tell a recovered branch from an unreadable or old state, so these are kept as they are.
 * A finding whose sources all vouch for it is not kept, so it ends as usual.
 */
export function keepUnknownReds(stored: readonly Finding[], input: Sources, found: readonly FindingInput[] = []): Finding[] {
  const seen = new Set(found.map((f) => f.fingerprint));
  return stored.filter((f) => RED_DETECTORS.includes(f.detector) && !f.gone && !seen.has(f.fingerprint) && doubted(f, input).length > 0);
}

/**
 * A finding that is reported again from one source keeps the stored sources that are doubted now,
 * so it still cannot end while one of them cannot vouch for it (the new evidence names only what was read).
 */
function carrySources(f: FindingInput, stored: readonly Finding[], input: Sources): FindingInput {
  if (!RED_DETECTORS.includes(f.detector)) return f;
  const have = stored.find((s) => s.fingerprint === f.fingerprint && !s.gone && s.detector === f.detector);
  const kept = have ? doubted(have, input) : [];
  if (!kept.length) return f;
  const sources = new Set<string>([...(f.evidence.sources ?? []), ...kept]);
  return { ...f, evidence: { ...f.evidence, sources: [...sources].sort(compareCodeUnits) } };
}

/**
 * mergeFindings, except that the findings of keepUnknownReds stay out of the merge: they are neither seen again nor
 * missed, so their sighting time and counts stay as they were, and they are not marked gone.
 * `unknown` holds the fingerprints the fix check must not count as time without the problem: every stored finding, gone or
 * not, that was not found and either rests on a doubted source or (branch-red only) belongs to a branch that is still red.
 */
export function mergeKeepingUnknown(stored: Finding[], found: FindingInput[], input: Sources, now: Date, resolved?: ReadonlySet<string>): Merged & { unknown: ReadonlySet<string> } {
  const kept = keepUnknownReds(stored, input, found);
  const merged = mergeFindings(stored.filter((f) => !kept.includes(f)), found.map((f) => carrySources(f, stored, input)), now, resolved);
  const seen = new Set(found.map((f) => f.fingerprint));
  const red = stillRed(input);
  const unknown = stored.filter((f) => RED_DETECTORS.includes(f.detector) && !seen.has(f.fingerprint) && (red.has(f.fingerprint) || doubted(f, input).length > 0));
  return { ...merged, findings: kept.length ? [...merged.findings, ...kept] : merged.findings, unknown: new Set(unknown.map((f) => f.fingerprint)) };
}

/**
 * A reader of one red source for the monitor: like knownReds, and it also says so in the log when the source cannot be
 * read (once when it starts to fail, once when it reads again), so an unreadable state file is not silent.
 * The check itself does not fail: the other source is still used and stored findings are kept (keepUnknownReds).
 */
export function redReader(log: (msg: string) => void): <T>(name: string, read?: () => T[] | undefined) => T[] | undefined {
  const failing = new Set<string>();
  return <T>(name: string, read?: () => T[] | undefined): T[] | undefined => {
    let list: T[] | undefined;
    try {
      list = read?.();
    } catch (e) {
      if (!failing.has(name)) {
        failing.add(name);
        log(`branch-red: the ${name} could not be read (${clean(String((e as Error)?.message ?? e))}); its findings are kept until it can be read again`);
      }
      return undefined;
    }
    if (failing.delete(name)) log(`branch-red: the ${name} can be read again`);
    return list;
  };
}

const clean = (t: string) => cleanLine(safeSentence(redactText(t), 100));
const text = (v: unknown): v is string => typeof v === "string" && v !== "";

interface Branch { repo: string; branch: string; since: number; what: string[]; bases: string[]; kinds: Set<Kind> }

/** A develop or main branch of a watched repository is red in GitHub CI or in the baseline tests for a while (the red-branch incident comes later). */
export const branchRed: Detector = {
  name: "branch-red",
  repair: "ask",
  ask: "Make the red branch green again, through its fix story or by hand.",
  description: "A develop or main branch of a watched repository has been red for 30 minutes, in GitHub CI or in the Foundry's baseline tests. Stories wait or fail while it is red, and after an hour it becomes an incident.",
  run({ now: nowDate, baseReds, ciReds, ciWatch }) {
    const now = nowDate.getTime();
    const map = new Map<string, Branch>();
    const add = (kind: Kind, repo: unknown, branch: unknown, sinceText: unknown, line: string, base?: string): void => {
      if (!text(repo) || !text(branch) || !text(sinceText)) return;
      const since = Date.parse(sinceText);
      if (Number.isNaN(since) || since > now) return;
      const key = `${repo.toLowerCase()}|${branch}`;
      const e = map.get(key) ?? { repo, branch, since, what: [], bases: [], kinds: new Set<Kind>() };
      e.kinds.add(kind);
      e.since = Math.min(e.since, since);
      e.what.push(line);
      if (base) e.bases.push(base);
      map.set(key, e);
    };
    const reported = new Set((ciWatch ?? []).map((w) => `${w.repo.toLowerCase()}|${w.workflow}|${w.branch}`));
    for (const r of ciReds ?? []) {
      if (!r || !text(r.repo) || reported.has(`${r.repo.toLowerCase()}|${r.workflow}|${r.branch}`)) continue;
      const name = text(r.name) ? clean(r.name) : String(r.workflow);
      add("ci", r.repo, r.branch, r.since, `${CI_LINE}${name} fails`);
    }
    for (const r of baseReds ?? []) {
      if (!r) continue;
      const sha = typeof r.commit === "string" && /^[0-9a-f]{40}$/.test(r.commit) ? r.commit : undefined;
      add("base", r.repo, r.branch, r.since, `${BASE_LINE}${sha ? ` on ${sha.slice(0, 7)}` : ""}`, sha);
    }
    const out: FindingInput[] = [];
    for (const e of map.values()) {
      const ms = now - e.since;
      if (ms < RED_SOON_MS) continue;
      const minutes = Math.trunc(ms / 60_000);
      const lines = uniq(e.what);
      const commit = e.bases.length === 1 ? e.bases[0] : undefined;
      out.push({
        detector: "branch-red",
        fingerprint: fingerprintOf(e.repo, e.branch),
        severity: "major",
        summary: `The branch ${clean(e.branch)} of ${clean(e.repo)} has been red for ${minutes} minutes: ${lines.join("; ")}.`,
        evidence: { counts: { red_minutes: minutes, sources: e.what.length }, times: [iso(e.since)], repos: [e.repo], lines: lines.slice(0, 5), sources: [...e.kinds].sort(compareCodeUnits), ...(commit ? { commit } : {}) },
        about: "project",
        repo: e.repo,
      });
    }
    return out.sort((a, b) => compareCodeUnits(a.fingerprint, b.fingerprint));
  },
};

/** The stored reason, safe for a summary, without full stops at its end. "Tries again" text stays. */
const why = (problem: string) => {
  let t = cleanLine(safeSentence(redactText(problem), 200));
  while (t.endsWith(".")) t = t.slice(0, -1);
  return t;
};

/** A develop or main branch is red and the latest attempt to make or start its fix story was blocked: known at once. */
export const redFixBlocked: Detector = {
  name: "red-fix-blocked",
  repair: "ask",
  ask: "Fix the red branch by hand, or remove the reason the finding names so its fix story can be made.",
  description: "A develop or main branch of a watched repository is red, and the latest attempt to make or start the story that fixes it was blocked. This is reported at once, not after 30 minutes.",
  run({ now: nowDate, baseReds, ciReds }) {
    const now = nowDate.getTime();
    const map = new Map<string, Branch>();
    const add = (kind: Kind, r: { repo?: unknown; branch?: unknown; since?: unknown; problem?: unknown }, line: (reason: string) => string): void => {
      const { repo, branch, since: sinceText, problem } = r;
      if (!text(repo) || !text(branch) || !text(sinceText) || !text(problem)) return;
      const since = Date.parse(sinceText);
      if (Number.isNaN(since) || since > now) return;
      const key = `${repo.toLowerCase()}|${branch}`;
      const e = map.get(key) ?? { repo, branch, since, what: [], bases: [], kinds: new Set<Kind>() };
      e.kinds.add(kind);
      e.since = Math.min(e.since, since);
      e.what.push(line(why(problem)));
      map.set(key, e);
    };
    for (const r of ciReds ?? []) {
      if (!r) continue;
      add("ci", r, (reason) => `${CI_LINE}${text(r.name) ? clean(r.name) : String(r.workflow)} fails: ${reason}`);
    }
    for (const r of baseReds ?? []) {
      if (!r) continue;
      const sha = typeof r.commit === "string" && /^[0-9a-f]{40}$/.test(r.commit) ? r.commit.slice(0, 7) : undefined;
      add("base", r, (reason) => `${BASE_LINE}${sha ? ` on ${sha}` : ""}: ${reason}`);
    }
    const out: FindingInput[] = [...map.values()].map((e) => {
      const lines = uniq(e.what);
      return {
        detector: "red-fix-blocked",
        fingerprint: fingerprintOf(e.repo, e.branch, "red-fix-blocked"),
        severity: "major",
        summary: `The branch ${clean(e.branch)} of ${clean(e.repo)} is red and its fix story is blocked: ${lines.join("; ")}.`,
        evidence: { counts: { red_minutes: Math.trunc((now - e.since) / 60_000), sources: e.what.length }, times: [iso(e.since)], repos: [e.repo], lines: lines.slice(0, 5), sources: [...e.kinds].sort(compareCodeUnits) },
        about: "project",
        repo: e.repo,
      };
    });
    return out.sort((a, b) => compareCodeUnits(a.fingerprint, b.fingerprint));
  },
};
