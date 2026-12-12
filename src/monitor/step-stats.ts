import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ProcessMeter } from "../steps/process.js";
import type { RunSummary, StepRecord } from "../engine/state.js";
import { factoryHome } from "../flow/load.js";
import { appendCapped } from "./guard.js";
import { median } from "./test-times.js";

/**
 * One short line for every finished step, in step-stats.jsonl (and step-stats.1.jsonl when that is full): its time, memory,
 * failure kind, waits and time lost to the network. Only ids, names and numbers: never output, error text, prompts or paths.
 * Reading needs no run folder. Writing is best effort and never throws: a step never fails because of its line.
 *
 * Limits (soft): a file moves to `.1` once a line would take it over STEP_STATS_MAX_BYTES. While another process rotates,
 * lines still go in up to twice that size, then a line is dropped. A step that was saved just before a crash may have no line.
 */
export const STEP_STATS_MAX_BYTES = 2 * 1024 * 1024;
/** A line is never longer than this (names are cut); the reader skips anything longer. */
const MAX_LINE = 1024;
const MAX_NAME = 120;

export const stepStatsFile = (): string => join(process.env.FACTORY_HOME ?? factoryHome(), "step-stats.jsonl");
export const olderStepStatsFile = (file = stepStatsFile()): string => join(dirname(file), "step-stats.1.jsonl");

export type StepFailure = "held" | "network" | "limit" | "access" | "environment" | "timeout" | "error";
const FAILURES: readonly StepFailure[] = ["held", "network", "limit", "access", "environment", "timeout", "error"];

export interface StepStat {
  v: 1;
  /** When the step ended (ISO). */
  at: string;
  runId: string;
  flow: string;
  repo?: string;
  step: string;
  visit: number;
  type: StepRecord["type"];
  ok: boolean;
  failure?: StepFailure;
  ms: number;
  slotWaitMs?: number;
  pausedMs?: number;
  retries?: number;
  netLostMs?: number;
  peakRssMb?: number;
}

/** The kind of a failed step, by a fixed order: held, network, limit, access, environment, timeout, error. Undefined for a step that worked. */
export function failureOf(rec: Pick<StepRecord, "ok" | "held" | "unreachable" | "limited" | "accessFailed" | "envFailed" | "error">): StepFailure | undefined {
  if (rec.ok) return undefined;
  if (rec.held?.length) return "held";
  if (rec.unreachable) return "network";
  if (rec.limited) return "limit";
  if (rec.accessFailed) return "access";
  if (rec.envFailed) return "environment";
  if (/^timed out/.test(rec.error ?? "")) return "timeout";
  return "error";
}

/** The repository name as a step line holds it: lower case, cut to MAX_NAME. Comparisons use this too, so a long name still matches. */
export const statRepoName = (name: string): string => name.trim().toLowerCase().slice(0, MAX_NAME);

const num = (n: number | undefined): number | undefined => (typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(n) : undefined);

/** The line of a step record. Never throws; undefined when the record cannot be turned into one. */
export function stepStatOf(run: Pick<RunSummary, "runId" | "flow" | "vars">, rec: StepRecord, meter?: Pick<ProcessMeter, "peakRssKb">): StepStat | undefined {
  try {
    const ended = Date.parse(rec.startedAt) + (Number.isFinite(rec.durationMs) ? rec.durationMs : 0);
    if (!Number.isFinite(ended)) return undefined;
    const gh = run.vars?.github_repo?.trim().toLowerCase();
    const local = run.vars?.repo_id?.trim().toLowerCase();
    const repo = gh ? gh : local ? `local:${local}` : undefined;
    const failure = failureOf(rec);
    const retries = num((rec.retried?.blips ?? 0) + (rec.retried?.models ?? 0));
    const slot = num(rec.slotWaitMs);
    const paused = num(rec.pausedMs);
    const net = num(rec.netLostMs);
    const mb = meter?.peakRssKb !== undefined && meter.peakRssKb > 0 ? Math.round(meter.peakRssKb / 1024) : undefined;
    return {
      v: 1,
      at: new Date(ended).toISOString(),
      runId: String(run.runId).slice(0, MAX_NAME),
      flow: String(run.flow).slice(0, MAX_NAME),
      ...(repo ? { repo: repo.slice(0, MAX_NAME) } : {}),
      step: String(rec.id).slice(0, MAX_NAME),
      visit: rec.visit,
      type: rec.type,
      ok: rec.ok,
      ...(failure ? { failure } : {}),
      ms: Math.max(0, Math.round(rec.durationMs)),
      ...(slot ? { slotWaitMs: slot } : {}),
      ...(paused ? { pausedMs: paused } : {}),
      ...(retries ? { retries } : {}),
      ...(net ? { netLostMs: net } : {}),
      ...(mb ? { peakRssMb: mb } : {}),
    };
  } catch {
    return undefined;
  }
}

export interface RecordOptions {
  file?: string;
  maxBytes?: number;
  onError?: (msg: string) => void;
}

/** Appends one line. Never throws; true when written. */
export function recordStepStat(s: StepStat | undefined, o: RecordOptions = {}): boolean {
  try {
    if (!s) return false;
    const json = JSON.stringify(s);
    if (Buffer.byteLength(json) > MAX_LINE) return false;
    // The line starts with a line end, in the same single append: a partial line left by a crash (or a full disk) is ended
    // there, so it cannot swallow this line. The reader skips the fragment and the empty lines. Concurrent writers need no lock for it.
    const line = "\n" + json + "\n";
    const file = o.file ?? stepStatsFile();
    return appendCapped(file, line, {
      older: olderStepStatsFile(file),
      lock: join(dirname(file), "step-stats.lock"),
      maxBytes: o.maxBytes ?? STEP_STATS_MAX_BYTES,
      label: "the step measures",
      onError: o.onError,
    });
  } catch {
    try {
      o.onError?.("the step measures could not be written (error)");
    } catch {
      // the step goes on
    }
    return false;
  }
}

/** One line → a stat; undefined for a broken line, another version or a wrong shape. */
export function parseStepStat(line: string): StepStat | undefined {
  if (line.length > MAX_LINE) return undefined;
  try {
    const s = JSON.parse(line) as unknown;
    if (typeof s !== "object" || s === null) return undefined;
    const r = s as Record<string, unknown>;
    const numOk = (k: string) => r[k] === undefined || (typeof r[k] === "number" && Number.isFinite(r[k]));
    const ok =
      r.v === 1 && typeof r.at === "string" && Number.isFinite(Date.parse(r.at)) && typeof r.runId === "string" && typeof r.flow === "string" &&
      typeof r.step === "string" && typeof r.ok === "boolean" && typeof r.ms === "number" && Number.isFinite(r.ms) && typeof r.visit === "number" &&
      (r.failure === undefined || FAILURES.includes(r.failure as StepFailure)) &&
      ["slotWaitMs", "pausedMs", "retries", "netLostMs", "peakRssMb"].every(numOk);
    return ok ? (r as unknown as StepStat) : undefined;
  } catch {
    return undefined;
  }
}

export interface ReadOptions {
  file?: string;
  /** Only lines that ended at or after this time (ms). */
  since?: number;
}

/** What a read of the step lines found, and what it could not use. */
export interface StepStatsRead {
  stats: StepStat[];
  /** Files that exist but were not read (an error, or past the size bound). A missing file is not counted. */
  unreadable: number;
  /** Lines that were not a line of this version (a fragment of a crash is one of them) whose time could be read from them, in ms; those before `since` are left out. */
  lostAt: number[];
  /** Such lines whose time could not be read: what they held, and when, is not known. */
  lostUnknown: number;
}

/** The time of a line that does not parse (it is the second member of a line, so a cut line often still has it). Bounded, no nested quantifiers. */
const LOST_AT = /"at":"(\d{4}-\d{2}-\d{2}T[\d:.]{8,12}Z)"/;

/** The lines of both files, the older file first, and what was left out. Never throws; a missing file gives nothing. */
export function inspectStepStats(o: ReadOptions = {}): StepStatsRead {
  const file = o.file ?? stepStatsFile();
  const read: StepStatsRead = { stats: [], unreadable: 0, lostAt: [], lostUnknown: 0 };
  for (const f of [olderStepStatsFile(file), file]) {
    let text: string;
    try {
      // bounded: a file past twice its limit is not read
      if (statSync(f).size > 4 * STEP_STATS_MAX_BYTES) {
        read.unreadable++;
        continue;
      }
      text = readFileSync(f, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") read.unreadable++;
      continue;
    }
    for (const line of text.split("\n")) {
      if (!line) continue;
      const s = parseStepStat(line);
      if (s) {
        if (o.since === undefined || Date.parse(s.at) >= o.since) read.stats.push(s);
        continue;
      }
      const m = LOST_AT.exec(line.slice(0, 200));
      const at = Date.parse(m?.[1] ?? "");
      if (!Number.isFinite(at)) read.lostUnknown++;
      else if (o.since === undefined || at >= o.since) read.lostAt.push(at);
    }
  }
  return read;
}

/** The lines of both files, the older file first. Broken lines are skipped. Never throws; a missing file gives nothing. */
export function readStepStats(o: ReadOptions = {}): StepStat[] {
  return inspectStepStats(o).stats;
}

export interface StepSummary {
  flow: string;
  step: string;
  count: number;
  failed: number;
  failures: Partial<Record<StepFailure, number>>;
  medianMs: number;
  maxMs: number;
  slotWaitMs: number;
  pausedMs: number;
  netLostMs: number;
  retries: number;
  peakRssMb?: number;
}

/** One summary per flow and step, sorted by flow, then step. */
export function summarizeStepStats(stats: readonly StepStat[]): StepSummary[] {
  const groups = new Map<string, { flow: string; step: string; list: StepStat[] }>();
  for (const s of stats) {
    const key = `${s.flow}\u0000${s.step}`;
    const g = groups.get(key);
    if (g) g.list.push(s);
    else groups.set(key, { flow: s.flow, step: s.step, list: [s] });
  }
  const out: StepSummary[] = [];
  for (const g of groups.values()) {
    const failures: Partial<Record<StepFailure, number>> = {};
    let peak = 0;
    for (const s of g.list) {
      if (s.failure) failures[s.failure] = (failures[s.failure] ?? 0) + 1;
      peak = Math.max(peak, s.peakRssMb ?? 0);
    }
    const sum = (f: (s: StepStat) => number | undefined) => g.list.reduce((t, s) => t + (f(s) ?? 0), 0);
    out.push({
      flow: g.flow,
      step: g.step,
      count: g.list.length,
      failed: g.list.filter((s) => !s.ok).length,
      failures,
      medianMs: Math.round(median(g.list.map((s) => s.ms))),
      maxMs: g.list.reduce((m, s) => Math.max(m, s.ms), 0),
      slotWaitMs: sum((s) => s.slotWaitMs),
      pausedMs: sum((s) => s.pausedMs),
      netLostMs: sum((s) => s.netLostMs),
      retries: sum((s) => s.retries),
      ...(peak > 0 ? { peakRssMb: peak } : {}),
    });
  }
  return out.sort((a, b) => (a.flow < b.flow ? -1 : a.flow > b.flow ? 1 : a.step < b.step ? -1 : a.step > b.step ? 1 : 0));
}

const secs = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

/** "flow/step: 5 runs, 1 failed (timeout 1), median 2.0s, longest 9.0s, slot wait 1.0s, network 0.5s, memory 120 MB". */
export function stepSummaryLine(s: StepSummary): string {
  const kinds = FAILURES.filter((k) => s.failures[k]).map((k) => `${k} ${s.failures[k]}`);
  const parts = [
    `${s.count} ${s.count === 1 ? "run" : "runs"}`,
    ...(s.failed ? [`${s.failed} failed (${kinds.join(", ")})`] : []),
    `median ${secs(s.medianMs)}`,
    `longest ${secs(s.maxMs)}`,
    ...(s.slotWaitMs ? [`slot wait ${secs(s.slotWaitMs)}`] : []),
    ...(s.pausedMs ? [`paused ${secs(s.pausedMs)}`] : []),
    ...(s.netLostMs ? [`network ${secs(s.netLostMs)}`] : []),
    ...(s.retries ? [`${s.retries} retries`] : []),
    ...(s.peakRssMb ? [`memory ${s.peakRssMb} MB`] : []),
  ];
  return `${s.flow}/${s.step}: ${parts.join(", ")}`;
}
