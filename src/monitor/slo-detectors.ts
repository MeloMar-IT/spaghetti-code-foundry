import { cleanLine } from "../errors.js";
import { HOUR, latest, nthOldest, plural, reportable, type Detector, type DetectorInput, type ErrorBudgetReading } from "./detectors.js";
import { BUDGET_DAYS, BURN_MIN_BAD, BURN_SHARE, burnPercent, burnText, daysLeft, edgeText, LOW_SHARE, lowText, pendingText, SHRINK_DAYS, shrinkText, usedPercent } from "../reliability/budget.js";
import type { Finding, FindingInput } from "./findings.js";
import { SETTLE_MS, type StepVisit } from "./slo-input.js";
import { compareCodeUnits } from "../code-unit-order.js";

// Detectors of the service levels: each says who owns the finding, the limit, the window and the next step.
// Plain data in (from run.json and the evidence files, built in slo-input.ts), findings out. They never read telemetry.
// Each observation is judged by its own time (a decision, the end of a step visit); only evidence-finalization judges ended runs.

const MIN = 60_000;

/** Nearest-rank 95th percentile. */
export function p95(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(0.95 * sorted.length) - 1)]!;
}

/** The middle value; the mean of the two middle values for an even count. */
export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  return n % 2 ? sorted[(n - 1) / 2]! : (sorted[n / 2 - 1]! + sorted[n / 2]!) / 2;
}

const inWindow = (at: number, now: Date, hours: number) => Number.isFinite(at) && at >= now.getTime() - hours * HOUR && at <= now.getTime();
const hours = (n: number) => `last ${plural(n, "hour")}`;
const minutesOf = (ms: number) => Math.round((ms / MIN) * 10) / 10;

const policyServiceFailure: Detector = {
  name: "policy-service-failure",
  repair: "auto",
  description: "Policy decisions said the policy was unavailable or invalid. Runs go on without the checks that policy should make.",
  slo: {
    owner: "admin",
    threshold: (c) => `at least ${plural(c.policy_service_failure.decisions, "decision")} with policy.unavailable or policy.invalid`,
    window: (c) => hours(c.policy_service_failure.within_hours),
    action: "Repair the policy packs in policy.packs so each one can be read and is valid, then check that new policy decisions no longer report policy.unavailable or policy.invalid.",
  },
  run({ now, config, measures }) {
    const { decisions, within_hours } = config.policy_service_failure;
    const hits = (measures ?? []).map((m) => ({ m, times: m.policyFailures.filter((t) => inWindow(t, now, within_hours)) })).filter((x) => x.times.length);
    const total = hits.reduce((n, x) => n + x.times.length, 0);
    if (total < decisions) return [];
    const flows = [...new Set(hits.map((x) => x.m.flow))].sort(compareCodeUnits);
    const repos = [...new Set(hits.flatMap((x) => (x.m.repo ? [x.m.repo] : [])))].sort(compareCodeUnits);
    return [{
      detector: "policy-service-failure",
      fingerprint: "policy-service-failure",
      severity: "major",
      summary: `${plural(total, "policy decision")} in ${plural(hits.length, "run")} said the policy was unavailable or invalid in the last ${plural(within_hours, "hour")}.`,
      evidence: { counts: { decisions: total, runs: hits.length }, times: latest(hits.flatMap((x) => x.times)), flows, ...(repos.length ? { repos } : {}) },
      about: "foundry",
      // The fault exists at the decision that reached the count, from all decisions in the window (#1989).
      ...reportable([nthOldest(hits.flatMap((x) => x.times), decisions)]),
    }];
  },
};

const evidenceFinalization: Detector = {
  name: "evidence-finalization",
  repair: "auto",
  description: "A run ended but its evidence was never finalized, or its evidence stream stopped. The run cannot be verified later.",
  slo: {
    owner: "admin",
    threshold: (c) => `${plural(c.evidence_finalization.runs, "run")} ended over 2 minutes ago without evidence.json, or with an incomplete stream (interrupted runs count only if marked incomplete)`,
    window: (c) => hours(c.evidence_finalization.within_hours),
    action: "Read the run's live log for the line that says why no manifest was written, fix the cause, and check the run with `scf evidence verify <run-id>`.",
  },
  run({ now, config, evidence }) {
    const { runs, within_hours } = config.evidence_finalization;
    const bad = (evidence ?? []).filter((e) => {
      const ended = Date.parse(e.finishedAt);
      if (!inWindow(ended, now, within_hours) || now.getTime() - ended <= SETTLE_MS) return false;
      if (e.interrupted && !e.incomplete) return false; // not ended yet: a resume continues its stream
      return e.incomplete || (e.stream && !e.manifest);
    });
    if (bad.length < runs) return [];
    const incomplete = bad.filter((e) => e.incomplete).length;
    const flows = [...new Set(bad.map((e) => e.flow))].sort(compareCodeUnits);
    return [{
      detector: "evidence-finalization",
      fingerprint: "evidence-finalization",
      severity: "major",
      summary: `${plural(bad.length, "run")} ended without final evidence in the last ${plural(within_hours, "hour")}.`,
      evidence: { counts: { runs: bad.length, incomplete, no_manifest: bad.length - incomplete }, times: latest(bad.map((e) => Date.parse(e.finishedAt))), flows },
      about: "foundry",
      // A run counts from its eligibility time, after the settle time; the fault exists at the N-th oldest of them (#1989).
      ...reportable([nthOldest(bad.map((e) => Date.parse(e.finishedAt) + SETTLE_MS), runs)]),
    }];
  },
};

type Group = { flow: string; step: string; repo: string; visits: StepVisit[] };

/** `bySetup` also splits the groups by model and effort (`""` when a visit has none). */
function groupVisits(input: DetectorInput, hours: number, keep: (v: StepVisit) => boolean, byRepo: boolean, bySetup = false): Map<string, Group> {
  const groups = new Map<string, Group>();
  for (const m of input.measures ?? []) {
    for (const v of m.visits) {
      if (!inWindow(v.at, input.now, hours) || !keep(v)) continue;
      const repo = byRepo ? (v.repo ?? "") : "";
      const setup = bySetup ? `|${v.agent ?? ""}|${v.effort ?? ""}` : "";
      const key = `${repo}|${v.flow}|${v.step}${setup}`;
      const g = groups.get(key) ?? { flow: v.flow, step: v.step, repo, visits: [] };
      g.visits.push(v);
      groups.set(key, g);
    }
  }
  return groups;
}

/** With fewer than 20 visits the nearest-rank p95 is the slowest visit: one slow visit alone is not reported. `min_visits: 1` reports it. */
const MIN_SLOW_VISITS = 2;

/** Room above a step's own time limit for the kill and the save: a visit past it also had other tries. */
export const TIME_LIMIT_MARGIN_MS = 5 * MIN;

/** A visit stopped at its step's own time limit, when that limit is not above the monitor's, and it ran at most the margin past it: it measures the limit, not the step's speed. */
export function stoppedAtOwnLimit(v: StepVisit, limitMinutes: number): boolean {
  return v.timedOut === true && v.limitMs !== undefined && v.limitMs <= limitMinutes * MIN && v.durationMs !== undefined && v.durationMs <= v.limitMs + TIME_LIMIT_MARGIN_MS;
}

const stepLatencyP95: Detector = {
  name: "step-latency-p95",
  repair: "auto",
  description: "At least 2 visits of a step and its p95 are above the limit, without slot, GitHub-test waits and pauses. A visit stopped at its step's own time limit does not count, unless that limit is above this one or the run went over it by 5 minutes.",
  slo: {
    owner: "admin",
    threshold: (c) => `p95 above ${c.step_latency_p95.minutes} minutes of working time per full test run, from at least ${plural(c.step_latency_p95.min_visits, "visit")}, with at least ${Math.min(MIN_SLOW_VISITS, c.step_latency_p95.min_visits)} above it (a visit stopped at its step's own time limit of at most ${c.step_latency_p95.minutes} minutes does not count)`,
    window: (c) => hours(c.step_latency_p95.within_hours),
    action: "Look at the slowest visits of the step, then speed up its tool, model or machine, or give it a longer timeout.",
  },
  run(input) {
    const { minutes, min_visits, within_hours } = input.config.step_latency_p95;
    // An approval step is a person's wait and a flow step holds other steps: neither measures a step's speed.
    const groups = groupVisits(input, within_hours, (v) => v.type !== "approval" && v.type !== "flow" && v.durationMs !== undefined, true);
    const out: FindingInput[] = [];
    for (const [key, g] of groups) {
      const judged = g.visits.filter((v) => !stoppedAtOwnLimit(v, minutes));
      const cut = g.visits.length - judged.length;
      const times = judged.map((v) => v.durationMs!);
      if (times.length < min_visits) continue;
      const p = p95(times);
      if (p <= minutes * MIN) continue;
      const slow = times.filter((t) => t > minutes * MIN).length;
      if (slow < Math.min(MIN_SLOW_VISITS, min_visits)) continue;
      const failedSlow = judged.filter((v) => v.failed && v.durationMs! > minutes * MIN).length;
      out.push({
        detector: "step-latency-p95",
        fingerprint: `step-latency-p95|${key}`,
        severity: "minor",
        summary: `Step ${g.step} of flow ${g.flow} has a p95 of ${minutesOf(p)} minutes over ${plural(times.length, "visit")}, above ${minutes}; ${plural(slow, "visit")} above the limit.`,
        evidence: { counts: { visits: times.length, slow_visits: slow, p95_minutes: Math.round(p / MIN), slowest_minutes: Math.round(Math.max(...times) / MIN), ...(failedSlow ? { failed_slow_visits: failedSlow } : {}), ...(cut ? { time_limit_visits: cut } : {}) }, times: latest(judged.map((v) => v.at)), steps: [g.step], flows: [g.flow], ...(g.repo ? { repos: [g.repo] } : {}) },
        about: "foundry",
        ...(g.repo ? { repo: g.repo } : {}),
      });
    }
    return out;
  },
};

/** Policy: refusals from one run alone are one agent that keeps trying. `times: 1` reports every refusal. */
const MIN_RUNS = 2;
const MAX_COMMAND_LINES = 4;

const repeatedToolDenial: Detector = {
  name: "repeated-tool-denial",
  repair: "ask",
  ask: "Allow the refused tool in the step (for a shell command, only that command), or change the prompt so the step does not need it.",
  description: "The agent was refused the same tool again and again in one repository (shell commands only in failed or unknown steps, not lookups in read-only ones, never git push). Its steps may lack a tool they need, or ask for one they should not use.",
  slo: {
    owner: "repository owner",
    threshold: (c) => `the same tool refused ${plural(c.repeated_tool_denial.times, "time")} in one repository${Math.min(c.repeated_tool_denial.times, MIN_RUNS) > 1 ? `, in at least ${plural(MIN_RUNS, "run")}` : ""} (a shell command counts only in a step that failed or whose outcome is unknown; in a read-only step such as a reviewer not when it only reads or searches, never git push or Keychain reads and deletes)`,
    window: (c) => hours(c.repeated_tool_denial.within_hours),
    action: "Add the tool to `allowed_tools` of the step or the flow's defaults if the step needs it; for a shell command allow only that command (for example with `allow_commands`), never all of Bash. A read-only step (a reviewer, a planner with a skill catalogue) gets no shell on purpose: there change the prompt. Otherwise change the prompt so the agent does not ask for it. For a shell command the evidence names the refused commands (program and subcommand only), most refused first.",
  },
  run({ now, config, measures }) {
    const { times, within_hours } = config.repeated_tool_denial;
    const groups = new Map<string, { repo: string; tool: string; count: number; runs: Set<string>; at: number[]; steps: Set<string>; flows: Set<string>; commands: Map<string, number> }>();
    const first5 = (s: Set<string>) => [...s].sort(compareCodeUnits).slice(0, 5);
    for (const m of measures ?? []) {
      for (const d of m.toolDenials) {
        if (!inWindow(d.at, now, within_hours)) continue;
        const counted = d.count - (d.expected ?? 0);
        if (counted <= 0) continue;
        const repo = d.repo ?? "";
        const key = `${repo}|${d.tool}`;
        const g = groups.get(key) ?? { repo, tool: d.tool, count: 0, runs: new Set(), at: [], steps: new Set(), flows: new Set(), commands: new Map<string, number>() };
        for (const c of d.commands ?? []) if (typeof c === "string" && c) g.commands.set(c, (g.commands.get(c) ?? 0) + 1);
        g.count += counted;
        g.runs.add(m.runId);
        g.at.push(d.at);
        if (d.step) g.steps.add(d.step);
        g.flows.add(m.flow);
        groups.set(key, g);
      }
    }
    const needRuns = Math.min(times, MIN_RUNS);
    return [...groups].filter(([, g]) => g.count >= times && g.runs.size >= needRuns).map(([key, g]) => {
      const top = [...g.commands].sort((a, b) => b[1] - a[1] || compareCodeUnits(a[0], b[0])).slice(0, MAX_COMMAND_LINES);
      const name = (n: string) => cleanLine(n).slice(0, 100);
      return {
        detector: "repeated-tool-denial",
        fingerprint: `repeated-tool-denial|${key}`,
        severity: "minor" as const,
        summary: `The tool ${cleanLine(g.tool).slice(0, 100)} was refused ${plural(g.count, "time")} in ${plural(g.runs.size, "run")}${g.repo ? ` of ${g.repo}` : ""} in the last ${plural(within_hours, "hour")}${g.tool === "Bash" ? ", in steps that failed or whose outcome is unknown (lookups in read-only steps do not count)" : ""}.${top.length ? ` Most refused: ${top.map(([n, c]) => `${name(n)} (${c})`).join(", ")}.` : ""}`,
        evidence: { counts: { denials: g.count, runs: g.runs.size }, times: latest(g.at), lines: [`tool ${cleanLine(g.tool).slice(0, 100)}`, ...top.map(([n, c]) => `command ${name(n)}: ${plural(c, "refusal")}`)], ...(g.repo ? { repos: [g.repo] } : {}), ...(g.steps.size ? { steps: first5(g.steps) } : {}), ...(g.flows.size ? { flows: first5(g.flows) } : {}) },
        about: "project" as const,
        ...(g.repo ? { repo: g.repo } : {}),
      };
    });
  },
};

/** One visit with far more output is often a large task, not a loop: a step is reported when at least 2 visits in one repository are abnormal. */
const MIN_ABNORMAL_VISITS = 2;

const abnormalOutput: Detector = {
  name: "abnormal-output",
  repair: "auto",
  description: "At least 2 visits of a step in one repository wrote far more output than is usual for that step on the same model and effort. It may loop or have a task that is too wide.",
  slo: {
    owner: "repository owner",
    threshold: (c) => `output above ${c.abnormal_output.factor} × the median of the step on the same model and effort and above ${c.abnormal_output.min_tokens} tokens (median of at least ${plural(c.abnormal_output.min_samples, "visit")}), in at least ${MIN_ABNORMAL_VISITS} visits in one repository`,
    window: (c) => hours(c.abnormal_output.within_hours),
    action: "Read the step's transcript for a loop or a task that is too wide, then narrow the prompt or route the step to another model.",
  },
  run(input) {
    const { factor, min_tokens, min_samples, within_hours } = input.config.abnormal_output;
    // The median is per flow + step + model + effort across all repositories; the findings are per repository + flow + step.
    const all = groupVisits(input, within_hours, (v) => v.tokensOut !== undefined, false, true);
    const out: FindingInput[] = [];
    // `largest` is the biggest abnormal visit, `median` the one of its setup.
    const found = new Map<string, { flow: string; step: string; repo: string; visits: StepVisit[]; largest: number; median: number; perTurn?: { turns: number; largest: number; median?: number } }>();
    for (const g of all.values()) {
      if (g.visits.length < min_samples) continue;
      const mid = median(g.visits.map((v) => v.tokensOut!));
      // #1693: the output per model turn is evidence only; it never decides whether a visit is abnormal (owner decision).
      const rated = g.visits.flatMap((v) => (v.turns === undefined ? [] : [v.tokensOut! / v.turns]));
      const turnMid = rated.length >= min_samples ? median(rated) : undefined;
      for (const v of g.visits) {
        if (v.tokensOut! <= factor * mid || v.tokensOut! <= min_tokens) continue;
        const key = `${v.repo ?? ""}|${g.flow}|${g.step}`;
        const f = found.get(key) ?? { flow: g.flow, step: g.step, repo: v.repo ?? "", visits: [], largest: 0, median: mid };
        f.visits.push(v);
        if (v.tokensOut! > f.largest) {
          f.largest = v.tokensOut!;
          f.median = mid;
          f.perTurn = v.turns === undefined ? undefined : { turns: v.turns, largest: v.tokensOut! / v.turns, ...(turnMid === undefined ? {} : { median: turnMid }) };
        }
        found.set(key, f);
      }
    }
    for (const [key, f] of found) {
      if (f.visits.length < MIN_ABNORMAL_VISITS) continue;
      const p = f.perTurn;
      const perTurnText = p ? ` The largest wrote ${Math.round(p.largest)} tokens per model turn over ${plural(p.turns, "turn")}${p.median === undefined ? "" : `; usual ${Math.round(p.median)} per turn`}.` : "";
      out.push({
        detector: "abnormal-output",
        fingerprint: `abnormal-output|${key}`,
        severity: "minor",
        summary: `Step ${f.step} of flow ${f.flow} had ${plural(f.visits.length, "visit")} with more than ${factor} times its usual output on the same model and effort${f.repo ? ` in ${f.repo}` : ""}.${perTurnText}`,
        evidence: { counts: { visits: f.visits.length, largest_tokens: f.largest, median_tokens: Math.round(f.median), ...(p ? { largest_turns: p.turns, largest_tokens_per_turn: Math.round(p.largest) } : {}), ...(p?.median === undefined ? {} : { median_tokens_per_turn: Math.round(p.median) }) }, times: latest(f.visits.map((v) => v.at)), steps: [f.step], flows: [f.flow], ...(f.repo ? { repos: [f.repo] } : {}) },
        about: "project",
        ...(f.repo ? { repo: f.repo } : {}),
      });
    }
    return out;
  },
};

/** A budget answer older than this is not judged: the repository's watcher has not asked for a while. */
export const BUDGET_READING_MS = 6 * HOUR;

const round1 = (n: number) => Math.round(n * 10) / 10;

const budgetFingerprint = (repo: string, id: string) => `error-budget-low|${repo.toLowerCase()}|${id}`;
const burnFingerprint = (repo: string, id: string) => `error-budget-burn|${repo.toLowerCase()}|${id}`;
const edgeFingerprint = (repo: string, id: string) => `error-budget-edge|${repo.toLowerCase()}|${id}`;
const shrinkFingerprint = (repo: string, id: string) => `error-budget-shrink|${repo.toLowerCase()}|${id}`;
const pendingFingerprint = (repo: string, id: string) => `error-budget-pending|${repo.toLowerCase()}|${id}`;
const freshReading =(b: { at: string }, now: Date) => {
  const t0 = Date.parse(b.at);
  return Number.isFinite(t0) && now.getTime() - t0 <= BUDGET_READING_MS;
};

/**
 * Leaves out a minor finding of a target whose records are not complete while a major one is stored: the stored one stays,
 * so lost records never make a finding look better.
 */
export function keptSeverity(found: FindingInput[], stored: readonly Finding[], readings: readonly ErrorBudgetReading[] | undefined): FindingInput[] {
  const major = new Set(stored.filter((f) => f.detector === "error-budget-low" && !f.gone && f.severity === "major").map((f) => f.fingerprint));
  const uncertain = new Set((readings ?? []).flatMap((r) => (r.unknown ?? []).map((id) => budgetFingerprint(r.repo, id))));
  return found.filter((f) => f.severity === "major" || !major.has(f.fingerprint) || !uncertain.has(f.fingerprint));
}

/**
 * The open `error-budget-low`, `error-budget-burn`, `error-budget-edge` and `error-budget-pending` findings that are over: a
 * fresh reading of their repository no longer shows the target (a burn finding stays open while its target is burning or low,
 * an edge finding while it is edge, burning or low, a pending finding while it is pending or spent), or the repository is not watched any more. A missing or stale reading, or a target whose
 * records are not complete, is no recovery, so the finding stays open (see mergeFindings).
 */
export function errorBudgetResolved(stored: readonly Finding[], readings: readonly ErrorBudgetReading[] | undefined, watched: ReadonlySet<string>, now: Date): string[] {
  const out: string[] = [];
  for (const f of stored) {
    const burn = f.detector === "error-budget-burn";
    const edge = f.detector === "error-budget-edge";
    const pending = f.detector === "error-budget-pending";
    const shrink = f.detector === "error-budget-shrink";
    if (!burn && !edge && !pending && !shrink && f.detector !== "error-budget-low") continue;
    if (f.gone || !f.repo) continue;
    const repo = f.repo.toLowerCase();
    if (!watched.has(repo)) { out.push(f.fingerprint); continue; }
    const reading = (readings ?? []).find((r) => r.repo.toLowerCase() === repo);
    if (!reading || !freshReading(reading, now)) continue;
    // A burn or edge finding stays open while its target is in a stronger list: the fault got worse, so that is no recovery.
    const burnOrLow = [...(reading.burning ?? []), ...reading.low];
    let shown: { id: string }[] = reading.low;
    let fingerprintOf = budgetFingerprint;
    if (burn) { shown = burnOrLow; fingerprintOf = burnFingerprint; }
    if (edge) { shown = [...(reading.edge ?? []), ...burnOrLow]; fingerprintOf = edgeFingerprint; }
    // A shrink finding stays open while its target is shrinking or low (a used-up budget is the same fault, only worse).
    if (shrink) { shown = [...(reading.shrink ?? []), ...reading.low]; fingerprintOf = shrinkFingerprint; }
    // A pending finding stays open while its target is pending, or spent (the stories ended as bad: the fault got worse).
    if (pending) {
      // Unsure pending stories: no judgement either way, so the finding stays open.
      if (reading.pendingUnsure) continue;
      shown = [...(reading.pending ?? []), ...reading.low.filter((t) => t.spent)]; fingerprintOf = pendingFingerprint;
    }
    const still = [...shown.map((t) => t.id), ...(reading.unknown ?? [])];
    if (!still.some((id) => fingerprintOf(reading.repo, id) === f.fingerprint)) out.push(f.fingerprint);
  }
  return out;
}

const errorBudgetLow: Detector = {
  name: "error-budget-low",
  repair: "auto",
  description: "A reliability target of a repository has used most of its error budget for the last 7 days. When it is used up, reliability work goes first and feature stories wait.",
  slo: {
    owner: "admin",
    threshold: () => `at least ${Math.round(LOW_SHARE * 100)}% of the error budget of a reliability target used`,
    window: () => `last ${BUDGET_DAYS} days`,
    action: "Open the Reliability card, look at the bad events of the target named in the finding, and fix their cause before the budget is used up.",
  },
  run({ now, errorBudgets }) {
    const out: FindingInput[] = [];
    for (const b of errorBudgets ?? []) {
      if (!freshReading(b, now)) continue;
      for (const t of b.low) {
        out.push({
          detector: "error-budget-low",
          fingerprint: budgetFingerprint(b.repo, t.id),
          severity: t.spent ? "major" : "minor",
          summary: t.spent
            ? `${t.label} of ${b.repo} has used up its error budget for the last ${BUDGET_DAYS} days.`
            : `${t.label} of ${b.repo} has used ${usedPercent(t)}% of its error budget in the last ${BUDGET_DAYS} days.`,
          evidence: { counts: { bad: round1(t.used), allowed: round1(t.allowed), used_percent: usedPercent(t) }, times: [b.at], repos: [b.repo], lines: [lowText(t)] },
          about: "foundry",
          repo: b.repo,
        });
      }
    }
    return out;
  },
};

const errorBudgetBurn: Detector = {
  name: "error-budget-burn",
  repair: "auto",
  description: "A reliability target of a repository used at least a quarter of its 7-day error budget within one day. At that pace the budget is used up within days, long before the 75% warning.",
  slo: {
    owner: "admin",
    threshold: () => `at least ${Math.round(BURN_SHARE * 100)}% of the ${BUDGET_DAYS}-day error budget of a reliability target used within the last 24 hours (at least ${BURN_MIN_BAD} bad events or minutes), while less than ${Math.round(LOW_SHARE * 100)}% of it is used`,
    window: () => "last 24 hours",
    action: "Read the 24-hour counts and the line in the finding, find the bad events of the target in that day (for a red branch, the red-branch incidents on the Problems page), and fix their cause before the budget is used up.",
  },
  run({ now, errorBudgets }) {
    const out: FindingInput[] = [];
    for (const b of errorBudgets ?? []) {
      if (!freshReading(b, now)) continue;
      const low = new Set(b.low.map((t) => t.id));
      for (const t of b.burning ?? []) {
        if (low.has(t.id)) continue;
        out.push({
          detector: "error-budget-burn",
          fingerprint: burnFingerprint(b.repo, t.id),
          severity: "minor",
          summary: `${t.label} of ${b.repo} used ${burnPercent(t)}% of its error budget for ${BUDGET_DAYS} days in the last 24 hours; at this pace the rest is used up in about ${daysLeft(t)} days.`,
          evidence: { counts: { bad_last_day: round1(t.usedDay), bad_7_days: round1(t.used), allowed: round1(t.allowed), day_percent: burnPercent(t), days_left: daysLeft(t) }, times: [b.at], repos: [b.repo], lines: [burnText(t)] },
          about: "foundry",
          repo: b.repo,
        });
      }
    }
    return out;
  },
};

const errorBudgetEdge: Detector = {
  name: "error-budget-edge",
  repair: "auto",
  description: "One more bad story, release or fault would use up a reliability target's error budget for the last 7 days, while less than 75% of it is used. The 75% warning does not show this.",
  slo: {
    owner: "admin",
    threshold: () => `at least 1 bad event, and one more would use up the ${BUDGET_DAYS}-day error budget of a reliability target counted in stories, releases or faults, while less than ${Math.round(LOW_SHARE * 100)}% of it is used`,
    window: () => `last ${BUDGET_DAYS} days`,
    action: "Open the Reliability card, look at the bad events of the target named in the finding, and fix their cause: one more uses up the budget.",
  },
  run({ now, errorBudgets }) {
    const out: FindingInput[] = [];
    for (const b of errorBudgets ?? []) {
      if (!freshReading(b, now)) continue;
      // A target that is also low or burning is left to those detectors. With records missing, the few bad events of a target
      // may only look like the edge: it is not judged, and an open finding stays (see errorBudgetResolved).
      const other = new Set([...[...b.low, ...(b.burning ?? [])].map((t) => t.id), ...(b.unknown ?? [])]);
      for (const t of b.edge ?? []) {
        if (other.has(t.id)) continue;
        out.push({
          detector: "error-budget-edge",
          fingerprint: edgeFingerprint(b.repo, t.id),
          severity: "minor",
          summary: `${t.label} of ${b.repo} has ${round1(t.left)} of ${round1(t.allowed)} allowed bad events left for the last ${BUDGET_DAYS} days; one more bad one uses up its error budget.`,
          evidence: { counts: { bad: round1(t.used), allowed: round1(t.allowed), left: round1(t.left), used_percent: usedPercent(t) }, times: [b.at], repos: [b.repo], lines: [edgeText(t)] },
          about: "foundry",
          repo: b.repo,
        });
      }
    }
    return out;
  },
};

const errorBudgetPending: Detector = {
  name: "error-budget-pending",
  repair: "auto",
  description: "Stories that already needed help are still running. If they end as bad, they use up a repository's 7-day error budget for stories done without help, before any other budget warning shows it.",
  slo: {
    owner: "admin",
    threshold: () => `at least 1 story that already needed help (a failed or cancelled run, a resume by a person, or a decided approval) is still running, and counting it as bad would use up the ${BUDGET_DAYS}-day error budget of Stories done without help, which is not used up yet`,
    window: () => `last ${BUDGET_DAYS} days`,
    action: "Open the stories named in the finding, find why their runs failed or needed help, and fix that cause before they end.",
  },
  run({ now, errorBudgets }) {
    const out: FindingInput[] = [];
    for (const b of errorBudgets ?? []) {
      if (!freshReading(b, now) || b.pendingUnsure) continue;
      // A target with records missing may only look pending: it is not judged, and an open finding stays (see errorBudgetResolved).
      const skip = new Set([...(b.unknown ?? []), ...b.low.filter((t) => t.spent).map((t) => t.id)]);
      for (const t of b.pending ?? []) {
        if (skip.has(t.id)) continue;
        out.push({
          detector: "error-budget-pending",
          fingerprint: pendingFingerprint(b.repo, t.id),
          severity: "minor",
          summary: `${t.label} of ${b.repo} has ${round1(t.used)} bad stories in the last ${BUDGET_DAYS} days and ${t.pending} more ${t.pending === 1 ? "story" : "stories"} that already needed help and are still running; if they end as bad, its error budget is used up.`,
          evidence: { counts: { bad: round1(t.used), allowed: round1(t.allowed), left: round1(t.left), pending: t.pending }, times: [b.at], repos: [b.repo], lines: [pendingText(t)] },
          about: "foundry",
          repo: b.repo,
        });
      }
    }
    return out;
  },
};

const errorBudgetShrink: Detector = {
  name: "error-budget-shrink",
  repair: "auto",
  description: "Good events older than 6 days leave a reliability target's 7-day window while its bad events stay, so its error budget is used up within 24 hours without a new bad one. The low, burn and edge warnings do not show this.",
  slo: {
    owner: "admin",
    threshold: () => `at least 1 bad story or fault in the last ${BUDGET_DAYS} days and less than ${Math.round(LOW_SHARE * 100)}% of the error budget used, while the events of the last ${SHRINK_DAYS} days alone use it up`,
    window: () => `last ${BUDGET_DAYS} days`,
    action: "Open the Reliability card, look at the bad events of the target named in the finding, and fix their cause: when the older good events leave the window, the budget is used up.",
  },
  run({ now, errorBudgets }) {
    const out: FindingInput[] = [];
    for (const b of errorBudgets ?? []) {
      if (!freshReading(b, now)) continue;
      // A target that is low is left to error-budget-low. With records missing, the bad events may only look like too many: it is
      // not judged, and an open finding stays (see errorBudgetResolved).
      const skip = new Set([...b.low.map((t) => t.id), ...(b.unknown ?? [])]);
      for (const t of b.shrink ?? []) {
        if (skip.has(t.id)) continue;
        out.push({
          detector: "error-budget-shrink",
          fingerprint: shrinkFingerprint(b.repo, t.id),
          severity: "minor",
          summary: `${t.label} of ${b.repo} has used ${usedPercent(t)}% of its error budget for the last ${BUDGET_DAYS} days; when ${plural(t.leaving, "event")} older than ${SHRINK_DAYS} days leave the window, it is used up within 24 hours unless new ones are counted.`,
          evidence: { counts: { bad: round1(t.used), allowed: round1(t.allowed), used_percent: usedPercent(t), bad_next: round1(t.usedNext), allowed_next: round1(t.allowedNext), leaving: t.leaving }, times: [b.at], repos: [b.repo], lines: [shrinkText(t)] },
          about: "foundry",
          repo: b.repo,
        });
      }
    }
    return out;
  },
};

export const SLO_DETECTORS: Detector[] = [policyServiceFailure, evidenceFinalization, stepLatencyP95, repeatedToolDenial, abnormalOutput, errorBudgetLow, errorBudgetBurn, errorBudgetEdge, errorBudgetPending, errorBudgetShrink];
