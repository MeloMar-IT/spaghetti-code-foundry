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
    names.forEach((name, i) => {
      if (name === "baseline_failed") out.baseline++;
      else if (first >= 0 && i > first) {
        const cause = name === "fix_findings" ? findingsCause(run, i) : causeOfStep(name);
        if (cause) out[cause]++;
      }
    });
    const evs = objects(events);
    const approvals = approvalSteps(run);
    const built = evs.findIndex((e) => e.type === "step.started" && !e.step?.parent && e.step?.id === "implement");
    if (built >= 0) {
      evs.forEach((e, i) => {
        if (i <= built || e.type !== "run.resumed") return;
        if (endsApprovalWait(evs, i, approvals)) return;
        const from = nameOf((e as { from?: unknown }).from);
        if (from === "plan" || from === "pull_ticket") {
          const next = evs.findIndex((x, k) => k > i && x.type === "run.resumed");
          const replanned = evs.some((x, k) => k > i && (next < 0 || k < next) && x.type === "step.started" && !x.step?.parent && x.step?.id === "plan");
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
