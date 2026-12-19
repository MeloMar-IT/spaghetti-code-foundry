import { compareCodeUnits } from "../code-unit-order.js";
import type { RunSummary } from "../engine/state.js";
import { isFix } from "./collect.js";

/** `count` of `of` visits for which the value is known; count and share are null when there is none. */
export interface Rate { count: number | null; of: number; share: number | null }

export interface ModelRow {
  flow: string;
  step: string;
  /** The agent label the visit started on (switched.from, else agent); null: not recorded. */
  model: string | null;
  ran: number;
  /** Stopped by a usage limit, an unreachable service, an access rule or the test environment: not in `failed`. */
  stopped: number;
  /** Of the visits with a recorded outcome that were not stopped. */
  failed: Rate;
  /** Of the visits that succeeded. */
  repaired: Rate;
  medianMs: number | null;
  p90Ms: number | null;
  /** Of the visits for which it is known: a recorded switch, or a run that records them. */
  elseTookOver: Rate;
  elseModels: string[];
}

/** Numbers and model names only: never task text, step output or error text. */
export interface ModelComparison { since: string; to: string; runs: number; unreadable: number; rows: ModelRow[] }

export const COMPARE_DAYS = 14;

/** The start of the window: UTC midnight of `YYYY-MM-DD`, or COMPARE_DAYS before now. */
export function parseSince(value: string | undefined, now: Date): string {
  if (value === undefined) return new Date(now.getTime() - COMPARE_DAYS * 86_400_000).toISOString();
  const at = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00.000Z`) : undefined;
  // a day that does not exist (2026-02-30) is read as a later one: it must come back as it went in
  if (!at || Number.isNaN(at.getTime()) || !at.toISOString().startsWith(value)) throw new Error("--since must be a date as YYYY-MM-DD");
  return at.toISOString();
}

/** Nearest rank; null without values. */
export function percentile(sortedAsc: readonly number[], p: number): number | null {
  return sortedAsc[Math.max(0, Math.ceil(p * sortedAsc.length) - 1)] ?? null;
}

/** The middle value, or the mean of the two middle values for an even count; null without values. */
export function median(sortedAsc: readonly number[]): number | null {
  const n = sortedAsc.length;
  if (n === 0) return null;
  const mid = Math.trunc(n / 2);
  return n % 2 === 1 ? (sortedAsc[mid] ?? null) : ((sortedAsc[mid - 1] ?? 0) + (sortedAsc[mid] ?? 0)) / 2;
}

/** One agent record of a run.json, which is read without validation: every field may be missing or wrong. */
interface Visit {
  step?: string;
  agent?: string;
  startedAt?: string;
  durationMs?: number;
  ok?: boolean;
  stopped: boolean;
  /** A switch to the else model; "unknown": there is a value, but it cannot be read. */
  switched?: { from: string; to: string } | "unknown";
  /** Goes on with the try of an earlier record of the step, which a restart stopped. */
  continues: boolean;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

function switchOf(v: unknown): Visit["switched"] {
  if (v === undefined) return undefined;
  const from = isObject(v) ? text(v.from) : undefined;
  const to = isObject(v) ? text(v.to) : undefined;
  return from && to ? { from, to } : "unknown";
}

function visitOf(h: Record<string, unknown>): Visit {
  const ok = typeof h.ok === "boolean" ? h.ok : undefined;
  const ms = h.durationMs;
  return {
    step: text(h.id),
    agent: text(h.agent),
    startedAt: text(h.startedAt),
    durationMs: typeof ms === "number" && Number.isFinite(ms) && ms >= 0 ? ms : undefined,
    ok,
    stopped: ok !== true && [h.limited, h.unreachable, h.accessFailed, h.envFailed].includes(true),
    switched: switchOf(h.switched),
    continues: h.continuesSwitch === true,
  };
}

/**
 * The agent visits of a run, in history order. A visit that a restart cut in two on its else model has two records with the same
 * switch: they become one, with the outcome of the later one and the time of both.
 */
function visitsOf(history: unknown): Visit[] {
  if (!Array.isArray(history)) return [];
  const out: Visit[] = [];
  for (const h of history as unknown[]) {
    if (!isObject(h) || h.type !== "claude" || (Array.isArray(h.held) && h.held.length)) continue;
    const v = visitOf(h);
    const at = v.continues ? out.map((p) => p.step).lastIndexOf(v.step) : -1;
    const earlier = out[at];
    if (!earlier) {
      out.push(v);
      continue;
    }
    const durationMs = earlier.durationMs === undefined || v.durationMs === undefined ? undefined : earlier.durationMs + v.durationMs;
    out[at] = { ...v, startedAt: earlier.startedAt, durationMs };
  }
  return out;
}

interface Tally {
  flow: string;
  step: string;
  model: string | null;
  ran: number;
  stopped: number;
  judged: number;
  failed: number;
  succeeded: number;
  repaired: number;
  times: number[];
  elseKnown: number;
  elseCount: number;
  elseModels: Set<string>;
}

const rate = (count: number, of: number): Rate => ({ count: of ? count : null, of, share: of ? count / of : null });

function add(t: Tally, v: Visit, next: Visit | undefined, marked: boolean): void {
  t.ran++;
  if (v.stopped) t.stopped++;
  else if (v.ok !== undefined) {
    t.judged++;
    if (!v.ok) t.failed++;
  }
  // a next step without a name may or may not have been a repair
  if (v.ok && (!next || next.step !== undefined)) {
    t.succeeded++;
    if (next?.step !== undefined && isFix(next.step)) t.repaired++;
  }
  if (v.durationMs !== undefined) t.times.push(v.durationMs);
  if (typeof v.switched === "object") {
    t.elseKnown++;
    t.elseCount++;
    t.elseModels.add(v.switched.to);
  } else if (!v.switched && marked) t.elseKnown++;
}

function rowOf(t: Tally): ModelRow {
  const times = [...t.times].sort((a, b) => a - b);
  return {
    flow: t.flow, step: t.step, model: t.model, ran: t.ran, stopped: t.stopped,
    failed: rate(t.failed, t.judged),
    repaired: rate(t.repaired, t.succeeded),
    medianMs: median(times),
    p90Ms: percentile(times, 0.9),
    elseTookOver: rate(t.elseCount, t.elseKnown),
    elseModels: [...t.elseModels].sort(compareCodeUnits),
  };
}

/** Per flow, step and model: how the agent steps that started on or after `since` did. */
export function compareModels(runs: readonly RunSummary[], o: { since: string; now: Date; unreadable?: number }): ModelComparison {
  const tallies = new Map<string, Tally>();
  let counted = 0;
  for (const run of runs) {
    const flow = text(run.flow);
    if (!flow) continue;
    const visits = visitsOf(run.history);
    let any = false;
    visits.forEach((v, i) => {
      const { step, startedAt } = v;
      if (step === undefined || startedAt === undefined || startedAt < o.since) return;
      // the model a switch started from is the one to judge
      const model = (typeof v.switched === "object" ? v.switched.from : v.agent) ?? null;
      const key = [flow, step, model ?? ""].join("\u0000");
      let t = tallies.get(key);
      if (!t) {
        t = { flow, step, model, ran: 0, stopped: 0, judged: 0, failed: 0, succeeded: 0, repaired: 0, times: [], elseKnown: 0, elseCount: 0, elseModels: new Set() };
        tallies.set(key, t);
      }
      add(t, v, visits[i + 1], run.elseRecording === 1);
      any = true;
    });
    if (any) counted++;
  }
  const rows = [...tallies.values()]
    .sort((a, b) => compareCodeUnits(a.flow, b.flow) || compareCodeUnits(a.step, b.step) || compareCodeUnits(a.model ?? "", b.model ?? ""))
    .map((t) => rowOf(t));
  return { since: o.since, to: o.now.toISOString(), runs: counted, unreadable: o.unreadable ?? 0, rows };
}

/** A label from a flow file or the config on one line and in one cell. */
const cell = (s: string) => s.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\|/g, "\\|");
const share = (r: Rate) => (r.count === null || r.share === null ? "unknown" : `${r.count} of ${r.of} (${Math.round(100 * r.share)}%)`);
const time = (ms: number | null) => {
  if (ms === null) return "unknown";
  return ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${(ms / 60_000).toFixed(1)} min`;
};

export function comparisonLines(c: ModelComparison): string[] {
  const day = c.since.slice(0, 10);
  const lines = c.rows.length
    ? [
        `Steps per model since ${day}: ${c.runs} runs`,
        "flow / step | model | ran | not ok | repaired | median | p90 | else took over",
        ...c.rows.map((r) => [cell(`${r.flow} / ${r.step}`), cell(r.model ?? "unknown"), r.ran, share(r.failed), share(r.repaired), time(r.medianMs), time(r.p90Ms), share(r.elseTookOver)].join(" | ")),
        "not ok leaves out visits stopped by a usage limit, an unreachable service, an access rule or the test environment. unknown: not recorded, or no visit to take a share of.",
      ]
    : [`no agent steps since ${day}`];
  if (c.unreadable > 0) lines.push(`${c.unreadable} run files could not be read`);
  return lines;
}
