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
const TEST_REPAIRS = new Set(["fix_fixed_tests", "fix_chain", "fix_develop", "fix_back"]);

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
      const attempts = new Map<string, { k: number; finished: boolean }[]>();
      evs.forEach((e, k) => {
        if (k <= built || e.type !== "step.started") return;
        const s = stepRef(e);
        if (!s) return;
        const name = nameOf(s.id);
        if (!isRoundStep(name)) return;
        const a = attemptOf(evs, k);
        if (a === "continued") return;
        attempts.set(name, [...(attempts.get(name) ?? []), { k, finished: a === "finished" }]);
      });
      const pairs = alignEnds(names, evs);
      for (const [name, list] of attempts) {
        const records = counted.get(name) ?? 0;
        const done = list.filter((a) => a.finished).map((a) => a.k);
        const orphans = list.filter((a) => !a.finished).map((a) => a.k);
        // every finished attempt has a record; a record left over belongs to an orphan that was saved before the process died,
        // so the first such orphans have a record and the rest are the ones the history does not show. Finished attempts beyond
        // the records (a lost record) are counted as well.
        const withRecord = Math.min(orphans.length, Math.max(0, records - done.length));
        const unrecorded = [...done.slice(0, Math.max(0, done.length - records)), ...orphans.slice(withRecord)];
        for (const k of unrecorded) {
          const cause = name === "fix_findings" ? findingsCause(run, historyBefore(pairs, k, names.length)) : causeOfStep(name);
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
