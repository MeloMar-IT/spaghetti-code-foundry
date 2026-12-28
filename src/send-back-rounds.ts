import type { RunSummary } from "./engine/state.js";
import type { EvidenceEvent } from "./evidence/schema.js";
import { approvalSteps } from "./monitor/measures.js";

// Send-back rounds of a story run and its waits for a person (#1753). Pure: reads no files, never throws.

export const ROUND_CAUSES = ["review", "tests", "replan", "baseline", "other"] as const;
export type RoundCause = (typeof ROUND_CAUSES)[number];
export const ROUND_CAUSE_LABELS: Readonly<Record<RoundCause, string>> = {
  review: "Review findings", tests: "Failing tests", replan: "Replan", baseline: "Baseline red", other: "Other",
};
export type RoundCounts = Record<RoundCause, number>;
export interface PersonWaits { approval: boolean; answer: boolean; handResume: boolean; unknown: boolean }

const zero = (): RoundCounts => ({ review: 0, tests: 0, replan: 0, baseline: 0, other: 0 });
const nameOf = (id: unknown): string => String(id ?? "").split("/").at(-1) ?? "";
const objects = (list: unknown): EvidenceEvent[] => (Array.isArray(list) ? list.filter((e): e is EvidenceEvent => !!e && typeof e === "object") : []);
const FIX_TESTS = /^fix_tests(?:_\d+)?$/;
const ADDRESS_REVIEW = /^address_review(?:_\d+)?$/;
/** Steps that repair failed checks or tests after the build (assumed: the cause is "tests"). */
const TEST_REPAIRS = new Set(["fix_fixed_tests", "fix_chain", "fix_develop", "fix_develop_extra", "fix_back"]);

function causeOfStep(name: string): RoundCause | undefined {
  if (FIX_TESTS.test(name) || TEST_REPAIRS.has(name)) return "tests";
  if (ADDRESS_REVIEW.test(name) || name === "address_reliability") return "review";
  if (name === "plan") return "replan";
  if (name === "fix_guard") return "other";
  return undefined;
}

const historyNames = (run: RunSummary): string[] => (Array.isArray(run?.history) ? run.history.map((h) => nameOf(h?.id)) : []);

/**
 * The cause of the one fix step of issue-gitflow (#1755): the newest `ROUND_CAUSE:` line of `rule_fix` (#1757) or `findings_list`
 * before it (`rule_fix` recomputes it after its fixes). Default: review.
 */
function findingsCause(run: RunSummary, index: number): RoundCause {
  const history = Array.isArray(run?.history) ? run.history : [];
  for (let i = index - 1; i >= 0; i--) {
    const name = nameOf(history[i]?.id);
    if (name !== "findings_list" && name !== "rule_fix") continue;
    const output = history[i]?.output;
    const m = typeof output === "string" ? /^ROUND_CAUSE: (tests|review)\s*$/m.exec(output) : null;
    if (m) return m[1] === "tests" ? "tests" : "review";
    if (name === "findings_list") return "review";
  }
  return "review";
}

/**
 * Pairs each end event (completed or failed) with the history record of the same step, in order. A record with no end event (saved,
 * then killed before the end was written) is skipped. Returns evidence index → history index.
 */
function alignEnds(names: readonly string[], evs: readonly EvidenceEvent[]): Map<number, number> {
  const pairs = new Map<number, number>();
  let h = 0;
  evs.forEach((e, k) => {
    if (e.type !== "step.completed" && e.type !== "step.failed") return;
    const s = stepRef(e);
    if (!s) return;
    const j = names.indexOf(nameOf(s.id), h);
    if (j < 0) return;
    pairs.set(k, j);
    h = j + 1;
  });
  return pairs;
}

/** The history length before the step started at evidence index `k`: the first record that ended after `k` bounds it. */
function historyBefore(pairs: ReadonlyMap<number, number>, k: number, length: number): number {
  let bound = length;
  for (const [e, h] of pairs) if (e > k && h < bound) bound = h;
  return bound;
}

const isRoundStep = (name: string): boolean => name === "fix_findings" || causeOfStep(name) !== undefined;
/** Steps whose records give the cause of a `fix_findings`; they are matched to their starts but not counted (#1956). */
const CAUSE_STEPS = new Set(["findings_list", "rule_fix"]);
const isTracked = (name: string): boolean => isRoundStep(name) || CAUSE_STEPS.has(name);

interface StepRef { id: string; parent: string; visit: unknown }
const stepRef = (e: EvidenceEvent | undefined): StepRef | undefined => {
  const s = (e as { step?: { id?: unknown; parent?: unknown; visit?: unknown } } | undefined)?.step;
  return s && typeof s === "object" ? { id: String(s.id ?? ""), parent: typeof s.parent === "string" ? s.parent : "", visit: s.visit } : undefined;
};
const sameStep = (a: StepRef, b: StepRef): boolean => a.id === b.id && a.parent === b.parent;
const topOf = (s: StepRef): string => (s.parent || s.id).split("/")[0] ?? "";

/**
 * What became of the step start at `evs[k]`: "finished" (an end event of the same visit follows), "continued" (killed, and the next
 * resume ran the same step again: that run has its own start and record) or "orphan" (killed and not run again).
 */
type Attempt = "finished" | "continued" | "orphan";
function attemptOf(evs: readonly EvidenceEvent[], k: number): Attempt {
  const me = stepRef(evs[k]);
  if (!me) return "orphan";
  let resume = -1;
  for (let j = k + 1; j < evs.length; j++) {
    const e = evs[j]!;
    if (e.type === "run.resumed") {
      resume = j;
      break;
    }
    const s = stepRef(e);
    if (!s || !sameStep(s, me)) continue;
    if (e.type === "step.completed" || e.type === "step.failed") {
      if (s.visit === me.visit) return "finished";
    } else if (e.type === "step.started") {
      return "orphan"; // started again with no resume between: this attempt had no end
    }
  }
  if (resume < 0 || String((evs[resume] as { from?: unknown }).from ?? "").split("/")[0] !== topOf(me)) return "orphan";
  for (let j = resume + 1; j < evs.length && evs[j]!.type !== "run.resumed"; j++) {
    const s = stepRef(evs[j]);
    if (evs[j]!.type === "step.started" && s && sameStep(s, me)) return "continued";
  }
  return "orphan";
}

/** A round-step start seen in the evidence: evidence index, full step id, visit, time (NaN when unusable), whether it ended. */
interface Try { k: number; full: string; visit: unknown; time: number; finished: boolean }

/** Margin for rounding and small clock steps when a start is not inside its record's own interval. */
const SKEW_MS = 1000;
const timeOf = (x: unknown): number => (typeof x === "string" ? Date.parse(x) : Number.NaN);
const fullIdOf = (s: StepRef): string => (s.parent ? `${s.parent}/${s.id}` : s.id);

/** The old count rule: records are assumed to belong to the first finished attempts, then to the first orphans. */
function unrecordedByCount(list: readonly Try[], records: number): Try[] {
  const done = list.filter((a) => a.finished);
  const orphans = list.filter((a) => !a.finished);
  // every finished attempt has a record; a record left over belongs to an orphan that was saved before the process died,
  // so the first such orphans have a record and the rest are the ones the history does not show. Finished attempts beyond
  // the records (a lost record) are counted as well.
  const withRecord = Math.min(orphans.length, Math.max(0, records - done.length));
  return [...done.slice(0, Math.max(0, done.length - records)), ...orphans.slice(withRecord)];
}

/**
 * Matches history records after index `from` to the attempts they belong to. A record owns the attempt of the same full step id whose
 * start lies in [startedAt, startedAt + durationMs]. A first pass uses exactly that interval, a second one adds `SKEW_MS`, so a
 * skew match never takes an attempt away from a record that fits exactly. Among candidates the same visit wins, then the start
 * nearest to `startedAt`, then the earlier one. Returns evidence index → history index of each match, and the step names with
 * data without usable times (these use the count rule).
 */
function matchRecords(history: unknown, from: number, tries: readonly Try[]): { matched: Map<number, number>; untimed: Set<string> } {
  const matched = new Map<number, number>();
  const untimed = new Set<string>();
  for (const t of tries) if (!Number.isFinite(t.time)) untimed.add(nameOf(t.full));
  const recs: { h: number; name: string; id: string; start: number; end: number; visit: unknown; done: boolean }[] = [];
  const list: unknown[] = Array.isArray(history) ? history : [];
  list.forEach((raw, i) => {
    if (i <= from) return;
    const h = raw as { id?: unknown; startedAt?: unknown; durationMs?: unknown; visit?: unknown } | null | undefined;
    const name = nameOf(h?.id);
    if (!isTracked(name)) return;
    const start = timeOf(h?.startedAt);
    const dur = typeof h?.durationMs === "number" ? h.durationMs : Number.NaN;
    if (!Number.isFinite(start) || !Number.isFinite(dur) || dur < 0) {
      untimed.add(name);
      return;
    }
    recs.push({ h: i, name, id: String(h?.id ?? ""), start, end: start + dur, visit: h?.visit, done: false });
  });
  for (const margin of [0, SKEW_MS]) {
    for (const r of recs) {
      if (r.done || untimed.has(r.name)) continue;
      let best: Try | undefined;
      for (const t of tries) {
        if (matched.has(t.k) || t.full !== r.id || !Number.isFinite(t.time)) continue;
        if (t.time < r.start - margin || t.time > r.end + margin) continue;
        if (!best) best = t;
        else {
          const sameT = t.visit === r.visit, sameB = best.visit === r.visit;
          if (sameT !== sameB ? sameT : Math.abs(t.time - r.start) < Math.abs(best.time - r.start)) best = t;
        }
      }
      if (best) {
        matched.set(best.k, r.h);
        r.done = true;
      }
    }
  }
  return { matched, untimed };
}

/**
 * The history length before the start at evidence index `k`: one past the newest matched record whose start came earlier in the
 * evidence. Evidence order, not timestamps, decides, so equal or backwards times cannot move a later record in front of it.
 */
function recordsBefore(matched: ReadonlyMap<number, number>, k: number, floor: number): number {
  let bound = floor;
  for (const [attempt, h] of matched) if (attempt < k && h + 1 > bound) bound = h + 1;
  return bound;
}

/** A resume that ends the wait at an approval step. */
function endsApprovalWait(evs: readonly EvidenceEvent[], index: number, approvals: ReadonlySet<string>): boolean {
  for (let i = index - 1; i >= 0; i--) {
    const e = evs[i]!;
    if (e.type === "run.stopped") {
      const at = (e as { at?: unknown }).at;
      return typeof at === "string" && approvals.has(at);
    }
    if (e.type === "run.resumed") return false;
  }
  const from = (evs[index] as { from?: unknown }).from;
  return typeof from === "string" && approvals.has(from);
}

/**
 * Rounds after the first build, by cause. undefined when the history has no `implement` and no `baseline_failed` record
 * (not a story run). Resumes after the first `implement` start count as "other", except one that ends an approval wait
 * and one from `plan` or `pull_ticket` that is followed by a replan.
 */
export function sendBackRounds(run: RunSummary, events: readonly EvidenceEvent[]): RoundCounts | undefined {
  try {
    const names = historyNames(run);
    if (!names.includes("implement") && !names.includes("baseline_failed")) return undefined;
    const out = zero();
    const first = names.indexOf("implement");
    const counted = new Map<string, number>();
    names.forEach((name, i) => {
      if (name === "baseline_failed") out.baseline++;
      else if (first >= 0 && i > first) {
        const cause = name === "fix_findings" ? findingsCause(run, i) : causeOfStep(name);
        if (cause) {
          out[cause]++;
          counted.set(name, (counted.get(name) ?? 0) + 1);
        }
      }
    });
    const evs = objects(events);
    const approvals = approvalSteps(run);
    const built = evs.findIndex((e) => e.type === "step.started" && !e.step?.parent && e.step?.id === "implement");
    if (built >= 0) {
      // Round steps the evidence saw start but the history has no record of (the process was killed): per step name the
      // larger count wins, so a record saved without its end event is not counted twice. A start that a resume ran again is left out.
      // Records are matched to their own start by step id, start time and visit (#1956); names with data lacking times use counts.
      const attempts = new Map<string, Try[]>();
      const tries: Try[] = [];
      evs.forEach((e, k) => {
        if (k <= built || e.type !== "step.started") return;
        const s = stepRef(e);
        if (!s) return;
        const name = nameOf(s.id);
        if (!isTracked(name)) return;
        const a = attemptOf(evs, k);
        if (a === "continued") return;
        const t: Try = { k, full: fullIdOf(s), visit: s.visit, time: timeOf((e as { time?: unknown }).time), finished: a === "finished" };
        tries.push(t);
        if (isRoundStep(name)) attempts.set(name, [...(attempts.get(name) ?? []), t]);
      });
      const pairs = alignEnds(names, evs);
      const { matched, untimed } = matchRecords(run.history, first, tries);
      const causesTimed = !untimed.has("findings_list") && !untimed.has("rule_fix");
      for (const [name, list] of attempts) {
        const unrecorded = untimed.has(name) ? unrecordedByCount(list, counted.get(name) ?? 0) : list.filter((a) => !matched.has(a.k));
        for (const t of unrecorded) {
          let cause: RoundCause | undefined;
          if (name !== "fix_findings") cause = causeOfStep(name);
          else if (causesTimed) cause = findingsCause(run, recordsBefore(matched, t.k, Math.max(0, first + 1)));
          else cause = findingsCause(run, historyBefore(pairs, t.k, names.length));
          if (cause) out[cause]++;
        }
      }
      evs.forEach((e, i) => {
        if (i <= built || e.type !== "run.resumed") return;
        if (endsApprovalWait(evs, i, approvals)) return;
        const from = nameOf((e as { from?: unknown }).from);
        if (from === "plan" || from === "pull_ticket") {
          const next = evs.findIndex((x, k) => k > i && x.type === "run.resumed");
          const replanned = evs.some((x, k) => k > i && (next < 0 || k < next) && x.type === "step.started" && !x.step?.parent && x.step?.id === "plan" && attemptOf(evs, k) !== "continued");
          if (replanned) return;
        }
        out.other++;
      });
    }
    return out;
  } catch {
    return undefined;
  }
}

/**
 * Whether the run waited for an approval, for an answer, or was resumed by hand. All false on bad input.
 * `unknown` is set when a resume has no `healer` (evidence of an older version) and nothing else shows a wait: who made
 * that resume cannot be told, so the run must not count as finished without a person.
 */
export function personWaits(run: RunSummary, events: readonly EvidenceEvent[]): PersonWaits {
  const out: PersonWaits = { approval: false, answer: false, handResume: false, unknown: false };
  try {
    const evs = objects(events);
    if (Array.isArray(run?.answers) && run.answers.length > 0) out.answer = true;
    let lastEnd: string | undefined;
    let unsure = false;
    for (const e of evs) {
      if (e.type === "step.approved" || (e.type === "step.denied" && e.denial?.kind === "approval")) out.approval = true;
      else if ((e.type === "step.completed" || e.type === "step.failed") && !e.step?.parent) lastEnd = e.step?.id;
      else if (e.type === "run.stopped" && (lastEnd === "send_back" || lastEnd === "ask_for_info")) out.answer = true;
      else if (e.type === "run.resumed") {
        if (e.healer === "owner") out.handResume = true;
        else if (e.healer !== "rule") unsure = true; // older evidence: the actor does not tell a person from a rule
      }
    }
    out.unknown = unsure && !out.approval && !out.answer && !out.handResume;
  } catch {
    // what was found so far stays
  }
  return out;
}
