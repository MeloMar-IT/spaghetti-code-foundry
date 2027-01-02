import type { RunBrief, RunSummary } from "../engine/state.js";

/**
 * How failed runs, and runs stopped for a problem, were repaired (#1568). Each run keeps its own cases in run.json
 * (`healing`), written in the same save as its status. A case that a later run of the same story goes on with is copied
 * into that run under the same id, so the starts and the success are recorded where they happen. Pure: no file is read here.
 */

/** Who made a start: a fixed rule of the Foundry, or a person. */
export type HealedBy = "rule" | "owner";

export const HEALING_CAUSES = ["code", "environment", "loop-limit", "interrupted", "other", "refused-command", "time-limit", "skills"] as const;
export type HealingCause = (typeof HEALING_CAUSES)[number];

export const CAUSE_TEXT: Record<HealingCause, string> = {
  code: "A problem in the code",
  environment: "The test environment",
  "loop-limit": "A step ran too often",
  interrupted: "The run was interrupted",
  other: "Failed outside a step",
  "refused-command": "A refused command",
  "time-limit": "Ran out of time",
  skills: "Missing skills",
};

export interface HealingProblem {
  cause: HealingCause;
  step?: string;
}

export interface HealingCase {
  /** `<run that failed first>@<at>`: the same in every run that goes on with this case. */
  id: string;
  /** The first failure. */
  at: string;
  cause: HealingCause;
  step?: string;
  /** The failures of this run in the case (0 in a copy that has not failed). */
  failures: number;
  /** The newest failure. */
  last?: HealingProblem & { at: string };
  /** Starts by a fixed rule, in this run. */
  rules?: number;
  /** The starts by a person, in this run: the first (with the failure it answered) and the last. */
  owner?: HealingProblem & { at: string; last: string };
  endedAt?: string;
}

export interface HealingStart {
  at: string;
  by: HealedBy;
}

export interface RunHealing {
  cases: HealingCase[];
  /**
   * Set on a new run of a story that could not read all of the history, so an earlier open failure may be missing: its
   * starts (the first one is its own) and its success. The figures link them to that failure once it can be read again.
   */
  unlinked?: { starts: HealingStart[]; endedAt?: string };
}

/** A closed case older than this is dropped: the figures look back 30 days. Every newer case is kept. */
const KEEP_MS = 35 * 86_400_000;
const STEP_RE = /^[\w./-]{1,100}$/;

export const cleanStep = (s: unknown): string | undefined => (typeof s === "string" && STEP_RE.test(s) ? s : undefined);
export const causeLine = (cause: HealingCause, step?: string): string => `${CAUSE_TEXT[cause]}${step ? ` (step ${step})` : ""}`;

const isDate = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v));
const isCause = (v: unknown): v is HealingCause => (HEALING_CAUSES as readonly unknown[]).includes(v);
const objectOf = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? { ...v } : undefined);
const problemOf = (cause: HealingCause, step: unknown): HealingProblem => {
  const s = cleanStep(step);
  return { cause, ...(s ? { step: s } : {}) };
};

function caseOf(raw: unknown): HealingCase | undefined {
  const c = objectOf(raw);
  if (!c || typeof c.id !== "string" || !c.id || c.id.length > 200 || !isDate(c.at) || !isCause(c.cause)) return undefined;
  const failures = c.failures;
  if (typeof failures !== "number" || !Number.isInteger(failures) || failures < 0) return undefined;
  const last = objectOf(c.last);
  const owner = objectOf(c.owner);
  return {
    id: c.id,
    at: c.at,
    ...problemOf(c.cause, c.step),
    failures,
    ...(last && isDate(last.at) && isCause(last.cause) ? { last: { at: last.at, ...problemOf(last.cause, last.step) } } : {}),
    ...(typeof c.rules === "number" && Number.isInteger(c.rules) && c.rules > 0 ? { rules: c.rules } : {}),
    ...(owner && isDate(owner.at) && isDate(owner.last) && isCause(owner.cause) ? { owner: { at: owner.at, last: owner.last, ...problemOf(owner.cause, owner.step) } } : {}),
    ...(isDate(c.endedAt) ? { endedAt: c.endedAt } : {}),
  };
}

function startOf(raw: unknown): HealingStart | undefined {
  const s = objectOf(raw);
  return s && isDate(s.at) && (s.by === "rule" || s.by === "owner") ? { at: s.at, by: s.by } : undefined;
}

function unlinkedOf(raw: unknown): RunHealing["unlinked"] {
  const u = objectOf(raw);
  if (!u || !Array.isArray(u.starts)) return undefined;
  const starts = u.starts.flatMap((s: unknown) => startOf(s) ?? []);
  return starts.length ? { starts, ...(isDate(u.endedAt) ? { endedAt: u.endedAt } : {}) } : undefined;
}

/** A stored healing record that reads with no case dropped. Absent is well formed. */
export function healingWellFormed(raw: unknown): boolean {
  if (raw === undefined) return true;
  const h = objectOf(raw);
  if (!h || !Array.isArray(h.cases) || !h.cases.every((c: unknown) => caseOf(c) !== undefined)) return false;
  const unlinked = objectOf(h.unlinked);
  return h.unlinked === undefined || (Array.isArray(unlinked?.starts) && unlinked.starts.every((s: unknown) => startOf(s) !== undefined));
}

/**
 * A stored healing record that reads in full (#2174): every case parses, and every `owner`, `rules` and `last` a case
 * carries, and every `unlinked` start, parses too. `healingOf` drops the rest without a word. Absent is read in full. Never throws.
 */
export function healingReadInFull(raw: unknown): boolean {
  try {
    if (raw === undefined) return true;
    if (!healingWellFormed(raw)) return false;
    const h = objectOf(raw);
    const cases: unknown[] = Array.isArray(h?.cases) ? h.cases : [];
    return cases.every((rawCase) => {
      const c = caseOf(rawCase);
      const o = objectOf(rawCase);
      if (!c || !o) return false;
      return (o.owner === undefined || c.owner !== undefined) && (o.rules === undefined || c.rules !== undefined) && (o.last === undefined || c.last !== undefined);
    });
  } catch {
    return false;
  }
}

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v !== "";

/** A run record (run.json) the figures can count: identity and start are there, and its healing record is well formed. Undefined otherwise. */
export function healingRunOfRecord(raw: unknown): HealingRun | undefined {
  const r = objectOf(raw);
  if (!r || !nonEmpty(r.runId) || !nonEmpty(r.flow) || !nonEmpty(r.status) || !isDate(r.startedAt) || !healingWellFormed(r.healing)) return undefined;
  const vars = objectOf(r.vars) ?? {};
  return {
    runId: r.runId,
    flow: r.flow,
    status: r.status,
    startedAt: r.startedAt,
    ...(isDate(r.finishedAt) ? { finishedAt: r.finishedAt } : {}),
    ...(typeof vars.github_repo === "string" ? { githubRepo: vars.github_repo } : {}),
    ...(typeof vars.issue === "string" ? { issue: vars.issue } : {}),
    ...(r.localTest === true ? { localTest: true } : {}),
    ...(r.healing !== undefined ? { healing: r.healing } : {}),
  };
}

/** The stored record of a run, without what cannot be read. Undefined when there is none. */
export function healingOf(raw: unknown): RunHealing | undefined {
  const h = objectOf(raw);
  if (!h || !Array.isArray(h.cases)) return undefined;
  const unlinked = unlinkedOf(h.unlinked);
  return { cases: h.cases.flatMap((c: unknown) => caseOf(c) ?? []), ...(unlinked ? { unlinked } : {}) };
}

export const openCase = (h: RunHealing | undefined): HealingCase | undefined => h?.cases.filter((c) => c.endedAt === undefined).at(-1);
export const hasOpenCase = (h: RunHealing | undefined): boolean => openCase(h) !== undefined;
const replaceCase = (h: RunHealing, old: HealingCase, next: HealingCase): RunHealing => ({ ...h, cases: h.cases.map((c) => (c === old ? next : c)) });

export function noteFailure(h: RunHealing | undefined, f: HealingProblem & { at: string; runId: string }): RunHealing {
  const problem = problemOf(f.cause, f.step);
  const open = openCase(h);
  if (h && open) return replaceCase(h, open, { ...open, failures: open.failures + 1, last: { at: f.at, ...problem } });
  const kept = (h?.cases ?? []).filter((c) => Date.parse(c.at) >= Date.parse(f.at) - KEEP_MS);
  return { ...h, cases: [...kept, { id: `${f.runId}@${f.at}`, at: f.at, ...problem, failures: 1 }] };
}

export function noteStart(h: RunHealing | undefined, s: { at: string; by: HealedBy }): RunHealing | undefined {
  const open = openCase(h);
  if (!h || !open) return h?.unlinked && !h.unlinked.endedAt ? { ...h, unlinked: { starts: [...h.unlinked.starts, s] } } : h;
  if (s.by === "rule") return replaceCase(h, open, { ...open, rules: (open.rules ?? 0) + 1 });
  const answered = open.last ?? open;
  const owner = open.owner ? { ...open.owner, last: s.at } : { at: s.at, last: s.at, ...problemOf(answered.cause, answered.step) };
  return replaceCase(h, open, { ...open, owner });
}

export function noteSuccess(h: RunHealing | undefined, at: string): RunHealing | undefined {
  const open = openCase(h);
  const next = h && open ? replaceCase(h, open, { ...open, endedAt: at }) : h;
  return next?.unlinked && !next.unlinked.endedAt ? { ...next, unlinked: { ...next.unlinked, endedAt: at } } : next;
}

/** What the end of a run adds to its record. */
export interface HealingEnd {
  outcome: string;
  problem?: HealingProblem;
  failedStep?: { id: string; parent?: string };
  envFailed?: boolean;
}

/** The failure or problem stop an end stands for; undefined for every other end. */
export function failureOf(r: HealingEnd, interrupted: boolean): HealingProblem | undefined {
  if (interrupted && (r.outcome === "failed" || r.outcome === "cancelled")) return { cause: "interrupted" };
  if (r.outcome === "stopped") return r.problem && problemOf(r.problem.cause, r.problem.step);
  if (r.outcome !== "failed") return undefined;
  if (r.problem) return problemOf(r.problem.cause, r.problem.step);
  const step = r.failedStep && (r.failedStep.parent ? `${r.failedStep.parent}/${r.failedStep.id}` : r.failedStep.id);
  if (r.envFailed) return problemOf("environment", step);
  return problemOf(r.failedStep ? "code" : "other", step);
}

export function healingAtEnd(h: RunHealing | undefined, r: HealingEnd, run: { at: string; runId: string; interrupted: boolean }): RunHealing | undefined {
  if (r.outcome === "succeeded") return noteSuccess(h, run.at);
  const failure = failureOf(r, run.interrupted);
  return failure ? noteFailure(h, { ...failure, at: run.at, runId: run.runId }) : h;
}

/** Who made a resume: an approval is a person, then what the job says, then the restart rule, then the actor. */
export function healerOfResume(o: { decision: boolean; healer?: HealedBy; envRestart: boolean; person: boolean }): HealedBy {
  if (o.decision) return "owner";
  if (o.healer) return o.healer;
  if (o.envRestart) return "rule";
  return o.person ? "owner" : "rule";
}

/** Who made the resumes of a run (#2163): counted from this version on. Whole only when rule + owner equals the run's resumes. */
export interface ResumesBy { rule: number; owner: number }

const count = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined);

function readResumesBy(v: unknown): ResumesBy | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  const rule = count(o.rule);
  const owner = count(o.owner);
  return rule === undefined || owner === undefined ? undefined : { rule, owner };
}

/** The record with one more resume by `by`. A missing or malformed record starts from zero, so it stays short of `resumes` and is not trusted. */
export function addResume(prev: unknown, by: HealedBy): ResumesBy {
  const base = readResumesBy(prev) ?? { rule: 0, owner: 0 };
  return by === "owner" ? { rule: base.rule, owner: base.owner + 1 } : { rule: base.rule + 1, owner: base.owner };
}

/** The record of who made the resumes, only when it covers every resume of the run. Otherwise undefined. Never throws. */
export function wholeResumesBy(r: { resumes?: unknown; resumesBy?: unknown }): ResumesBy | undefined {
  const made = readResumesBy(r.resumesBy);
  if (!made) return undefined;
  const resumes = r.resumes === undefined ? 0 : count(r.resumes);
  if (resumes === undefined) return undefined;
  return made.rule + made.owner === resumes ? made : undefined;
}

/** A repository watcher queues with the owner's account, so the actor alone would say "person": its jobs are a rule unless it says otherwise. */
export function healerOfQueued(jobHealer: HealedBy | undefined, watcherSource: boolean): HealedBy | undefined {
  return jobHealer ?? (watcherSource ? "rule" : undefined);
}

/** The few fields of a run that the figures need. */
export interface HealingRun {
  runId: string;
  flow: string;
  status: string;
  startedAt: string;
  finishedAt?: string;
  githubRepo?: string;
  issue?: string;
  localTest?: boolean;
  healing?: unknown;
}

export const healingRunOf = (r: RunSummary): HealingRun => ({
  runId: r.runId, flow: r.flow, status: r.status, startedAt: r.startedAt, finishedAt: r.finishedAt,
  githubRepo: r.vars?.github_repo, issue: r.vars?.issue, localTest: r.localTest, healing: r.healing,
});

export const healingRunOfBrief = (b: RunBrief): HealingRun => ({
  runId: b.runId, flow: b.flow, status: b.status, startedAt: b.startedAt, finishedAt: b.finishedAt,
  githubRepo: b.githubRepo, issue: b.issue, localTest: b.localTest, healing: b.healing,
});

/** A story is a repository, an issue and a flow; undefined for a run that has none. */
export function storyKeyOf(r: { githubRepo?: string; issue?: string; flow: string }): string | undefined {
  return typeof r.githubRepo === "string" && r.githubRepo && typeof r.issue === "string" && /^\d+$/.test(r.issue) ? `${r.githubRepo.toLowerCase()}#${r.issue}|${r.flow}` : undefined;
}

interface MergedCase {
  c: HealingCase;
  runs: Set<string>;
  stories: Set<string>;
  /** Its own id and those of the cases joined into it: a run may still hold one of them. */
  ids: Set<string>;
}

const earliest = (a: string, b: string): string => (Date.parse(a) <= Date.parse(b) ? a : b);
const latest = (a: string, b: string): string => (Date.parse(a) >= Date.parse(b) ? a : b);

function joinCases(a: HealingCase, b: HealingCase): HealingCase {
  const last = a.last && b.last ? (Date.parse(a.last.at) >= Date.parse(b.last.at) ? a.last : b.last) : (a.last ?? b.last);
  const owner = a.owner && b.owner
    ? { ...(Date.parse(a.owner.at) <= Date.parse(b.owner.at) ? a.owner : b.owner), last: latest(a.owner.last, b.owner.last) }
    : (a.owner ?? b.owner);
  const endedAt = a.endedAt && b.endedAt ? earliest(a.endedAt, b.endedAt) : (a.endedAt ?? b.endedAt);
  const rules = (a.rules ?? 0) + (b.rules ?? 0);
  return { ...a, failures: a.failures + b.failures, ...(last ? { last } : {}), ...(rules ? { rules } : {}), ...(owner ? { owner } : {}), ...(endedAt ? { endedAt } : {}) };
}

/**
 * A run that succeeded with a case, or an unlinked part, still open: this version closes them in the same save as the
 * success, so an older version finished the run (#1653). It may have repaired what it left open.
 */
export function finishedByOlderVersion(run: HealingRun): boolean {
  if (run.localTest || run.status !== "succeeded") return false;
  const h = healingOf(run.healing);
  return !!h && (hasOpenCase(h) || (!!h.unlinked && !h.unlinked.endedAt));
}

/** The ids of the cases such runs left open: whether they were repaired is not known. */
function unsureCases(runs: readonly HealingRun[]): Set<string> {
  return new Set(runs.filter(finishedByOlderVersion).flatMap((r) => (healingOf(r.healing)?.cases ?? []).filter((c) => c.endedAt === undefined).map((c) => c.id)));
}

/** Every case once, whatever the number of runs that hold a copy of it. Local tests and unsure cases are left out. */
function mergedCases(runs: readonly HealingRun[]): Map<string, MergedCase> {
  const out = new Map<string, MergedCase>();
  for (const r of runs) {
    if (r.localTest) continue;
    const story = storyKeyOf(r);
    for (const c of healingOf(r.healing)?.cases ?? []) {
      const m = out.get(c.id) ?? { c, runs: new Set<string>(), stories: new Set<string>(), ids: new Set([c.id]) };
      if (m.runs.size) m.c = joinCases(m.c, c);
      m.runs.add(r.runId);
      if (story) m.stories.add(story);
      out.set(c.id, m);
    }
  }
  // also the copies other runs hold: they are not counted as open, and nothing goes on with them
  for (const id of unsureCases(runs)) out.delete(id);
  linkLate(out, runs);
  return out;
}

/** The story's case that was open when an unlinked run started; its own cases are not looked at. */
function openWhenStarted(out: Map<string, MergedCase>, story: string, own: string, at: number): MergedCase | undefined {
  return [...out.values()]
    .filter((m) => !m.c.id.startsWith(own) && m.stories.has(story) && Date.parse(m.c.at) <= at && !(m.c.endedAt && Date.parse(m.c.endedAt) < at))
    .sort((a, b) => Date.parse(a.c.at) - Date.parse(b.c.at))
    .at(-1);
}

/**
 * Links a run that could not read the history when it started to the failure it could not see: its starts, its own cases
 * and its success go to that case. Nothing changes while the failure still cannot be read, or when there was none.
 */
function linkLate(out: Map<string, MergedCase>, runs: readonly HealingRun[]): void {
  const late = runs
    .flatMap((r) => {
      const story = storyKeyOf(r);
      const unlinked = r.localTest ? undefined : healingOf(r.healing)?.unlinked;
      const first = unlinked?.starts[0];
      return story && unlinked && first ? [{ runId: r.runId, story, unlinked, at: Date.parse(first.at), older: finishedByOlderVersion(r) }] : [];
    })
    .sort((a, b) => a.at - b.at);
  for (const { runId, story, unlinked, at, older } of late) {
    const own = `${runId}@`;
    const target = openWhenStarted(out, story, own, at);
    if (!target) continue;
    // an older version may have repaired it with this run: whether it is still open is not known (#1653)
    if (older && !unlinked.endedAt) {
      if (!target.c.endedAt) out.delete(target.c.id);
      continue;
    }
    const { endedAt: closed, ...open } = target.c;
    let c: HealingCase = open;
    for (const s of unlinked.starts) c = noteStart({ cases: [c] }, s)?.cases[0] ?? c;
    const endedAt = closed && unlinked.endedAt ? earliest(closed, unlinked.endedAt) : (closed ?? unlinked.endedAt);
    target.c = { ...c, ...(endedAt ? { endedAt } : {}) };
    target.runs.add(runId);
    for (const [id, m] of out) {
      // a failure after its success is a new one: it stays on its own
      if (!id.startsWith(own) || (unlinked.endedAt && Date.parse(m.c.at) > Date.parse(unlinked.endedAt))) continue;
      target.c = joinCases(target.c, m.c);
      for (const run of m.runs) target.runs.add(run);
      for (const merged of m.ids) target.ids.add(merged);
      out.delete(id);
    }
  }
}

/**
 * The story's case with this id, as the figures link it: its starts by rules and persons, the late links of runs that could
 * not read the history (#2174), and the ids and runs that hold a copy of it. Undefined when the figures cannot give it.
 */
export function linkedCaseOf(runs: readonly HealingRun[], caseId: string): { c: HealingCase; runs: ReadonlySet<string>; ids: ReadonlySet<string> } | undefined {
  return [...mergedCases(runs).values()].find((m) => m.ids.has(caseId));
}

/** The record a new run of a story starts with: a copy of the story's open case, with this start. Undefined when none is open. */
export function inheritedHealing(runs: readonly HealingRun[], story: string, start: { at: string; by: HealedBy }): RunHealing | undefined {
  const open = [...mergedCases(runs).values()]
    .filter((m) => m.c.endedAt === undefined && m.stories.has(story))
    .sort((a, b) => Date.parse(a.c.at) - Date.parse(b.c.at))
    .at(-1)?.c;
  if (!open) return undefined;
  const { id, at, cause, step, last } = open;
  return noteStart({ cases: [{ id, at, ...problemOf(cause, step), failures: 0, ...(last ? { last } : {}) }] }, start);
}

/** Closes the run's open case when another run of its story closed it already, so a later failure opens a new one. */
export function settled(h: RunHealing, runs: readonly HealingRun[]): RunHealing {
  const open = openCase(h);
  const endedAt = open && [...mergedCases(runs).values()].find((m) => m.ids.has(open.id))?.c.endedAt;
  return endedAt ? (noteSuccess(h, endedAt) ?? h) : h;
}

/** When the investigator asked the owner a question, by run id. */
export function askedRuns(entries: readonly { run: string; result: string; at: string }[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const e of entries) if (e.result === "asked") out.set(e.run, [...(out.get(e.run) ?? []), e.at]);
  return out;
}

export interface HealingWindow {
  days: 7 | 30;
  failed: number;
  rule: number;
  /** Always 0: the investigator only asks questions, it starts no run. */
  investigator: 0;
  owner: number;
  open: number;
  withoutOwnerPercent?: number;
  /** The repairs of a person that came after a question from the investigator. */
  afterQuestion: number;
}

export interface HealingFigures {
  windows: HealingWindow[];
  causes: { cause: string; count: number }[];
  /** Failed runs of the last 30 days with no record (older versions). */
  unrecorded: number;
  /** Run records of the last 30 days that cannot be read: with any, the figures are incomplete. */
  unreadable: number;
  /** Runs of the last 30 days that an older version finished with a case still open: with any, the figures are incomplete. */
  incompatible: number;
  /** The history was not read to its end in time: the figures are incomplete. */
  stillReading?: true;
}

const outcomeOf = (c: HealingCase): "rule" | "owner" | "open" => {
  if (!c.endedAt) return "open";
  return !c.owner && c.rules ? "rule" : "owner";
};

function askedBefore(m: MergedCase, asked: ReadonlyMap<string, readonly string[]>): boolean {
  const answered = m.c.owner?.last;
  if (!answered) return false;
  return [...m.runs].some((run) => (asked.get(run) ?? []).some((at) => Date.parse(at) >= Date.parse(m.c.at) && Date.parse(at) <= Date.parse(answered)));
}

export function healingFigures(runs: readonly HealingRun[], asked: ReadonlyMap<string, readonly string[]>, now: Date, unreadable = 0, stillReading = false): HealingFigures {
  const all = [...mergedCases(runs).values()];
  const since = (days: number): number => now.getTime() - days * 86_400_000;
  const inWindow = (days: number): MergedCase[] => all.filter((m) => Date.parse(m.c.at) >= since(days));
  const windows = ([7, 30] as const).map((days): HealingWindow => {
    const cases = inWindow(days);
    const count = (o: "rule" | "owner" | "open") => cases.filter((m) => outcomeOf(m.c) === o).length;
    const rule = count("rule");
    const owner = count("owner");
    return {
      days, failed: cases.length, rule, investigator: 0, owner, open: count("open"),
      ...(rule + owner > 0 ? { withoutOwnerPercent: Math.round((100 * rule) / (rule + owner)) } : {}),
      afterQuestion: cases.filter((m) => outcomeOf(m.c) === "owner" && askedBefore(m, asked)).length,
    };
  });
  const causes = new Map<string, number>();
  for (const { c } of inWindow(30)) {
    if (outcomeOf(c) !== "owner") continue;
    const answered = c.owner ?? c.last ?? c;
    const line = causeLine(answered.cause, answered.step);
    causes.set(line, (causes.get(line) ?? 0) + 1);
  }
  return {
    windows,
    causes: [...causes].map(([cause, count]) => ({ cause, count })).sort((a, b) => b.count - a.count || a.cause.localeCompare(b.cause)),
    unrecorded: runs.filter((r) => !r.localTest && r.status === "failed" && Date.parse(r.finishedAt ?? "") >= since(30) && !healingOf(r.healing)).length,
    unreadable,
    incompatible: runs.filter((r) => finishedByOlderVersion(r) && Date.parse(r.finishedAt ?? r.startedAt) >= since(30)).length,
    ...(stillReading ? { stillReading: true as const } : {}),
  };
}

const CAUSE_LINES = 5;

/** The digest part; empty when nothing failed in 30 days and the history is complete. */
export function healingDigestLines(f: HealingFigures): string[] {
  const month = f.windows.find((w) => w.days === 30);
  if (!month?.failed && !f.unreadable && !f.unrecorded && !f.incompatible && !f.stillReading) return [];
  return [
    ...f.windows.map((w) => `last ${w.days} days: ${w.failed} failed or stopped — ${w.rule} by a fixed rule, ${w.investigator} by the investigator, ${w.owner} by you, ${w.open} still open${w.withoutOwnerPercent === undefined ? "" : `; ${w.withoutOwnerPercent}% without you`}`),
    "the investigator only asks you questions so far: it repairs nothing by itself yet",
    ...(month?.afterQuestion ? [`after a question from the investigator: ${month.afterQuestion} of your repairs`] : []),
    ...f.causes.slice(0, CAUSE_LINES).map((c) => `needed you: ${c.cause} (${c.count})`),
    ...(f.causes.length > CAUSE_LINES ? [`and ${f.causes.length - CAUSE_LINES} more causes`] : []),
    ...(f.unrecorded ? [`${f.unrecorded} failed runs from older versions have no record and are not counted`] : []),
    ...(f.unreadable ? [`${f.unreadable} run records cannot be read: the figures are incomplete`] : []),
    ...(f.incompatible ? [`${f.incompatible} ${f.incompatible === 1 ? "run was" : "runs were"} finished by an older version: the figures are incomplete`] : []),
    ...(f.stillReading ? ["the run history is still being read: the figures are incomplete"] : []),
  ];
}
