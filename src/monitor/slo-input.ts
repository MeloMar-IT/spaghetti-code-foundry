import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { MonitorConfig } from "../config.js";
import type { RunSummary, StepRecord } from "../engine/state.js";
import { parseEvidenceEventLine } from "../evidence/parse.js";
import { TERMINAL_RUN_STATUSES, type EvidenceEvent } from "../evidence/schema.js";
import { EVIDENCE_EVENTS_FILE, EVIDENCE_INCOMPLETE_FILE, EVIDENCE_MANIFEST_FILE } from "../evidence/version.js";
import { perRunWorkMs, workMs } from "../estimate.js";
import { readOnlyStep } from "../flow/schema.js";
import { deliberateRefusal, lookupCommand, refusedCommandName } from "../agents/command-allow.js";
import { DENIED_HINT_CHARS } from "../steps/claude.js";
import { ownerRepo } from "./detectors.js";
import { isTimedOut } from "../errors.js";

// The input of the SLO detectors: plain data from the run.json and the evidence files of the runs, nothing else.
// It reads no telemetry. Files are read asynchronously, in pieces, up to a size limit, and never through a link.

/** A run is judged by evidence-finalization, and cached, only this long after it ended. */
export const SETTLE_MS = 2 * 60_000;
/** An evidence.jsonl above this size is not read; the run is measured from its run.json alone. */
export const MAX_EVIDENCE_BYTES = 16 * 1024 * 1024;
/** A line above this size is skipped. */
const MAX_LINE_BYTES = 1024 * 1024;
const CHUNK = 256 * 1024;
const YIELD_LINES = 200;
const MAX_CACHE = 1000;
const HOUR = 3_600_000;

/** One finished visit of a step. `at` is when it ended (ms). */
const STOPPED_LINE = /^test-(?:silence: (?:stopped\b|no output for [^\n]*run once more)|slot: stopped after \d+ s\b)/m;

/** A test run of the visit was stopped: hung (the silence watchdog, including its rerun), at test-slot's time limit, or at the step's own limit. Such a visit is not divided per run. */
export function stoppedTestRun(rec: { output?: unknown; exitCode?: unknown; error?: unknown; testRuns?: unknown }): boolean {
  if (rec.exitCode === 124) return true;
  // the watchdog's own record (tools/test-silence), kept even when the output lines are cut
  const runs: unknown = rec.testRuns;
  if (isObject(runs) && "stopped" in runs && typeof runs.stopped === "number" && runs.stopped >= 1) return true;
  if (typeof rec.error === "string" && /^timed out\b/.test(rec.error)) return true;
  return typeof rec.output === "string" && STOPPED_LINE.test(rec.output);
}

/** `durationMs` is the working time of the visit per full test run (`perRunWorkMs`; a failed visit whose test run was stopped, such as a hung rerun cut short by its limit, keeps its whole working time: without the wait for a test slot and overload pauses); `at` is the real end. `failed` is set when the visit failed. */
/** `agent` (model target) and `effort` are the values of the visit's try; absent on older runs and when no effort was set. */
export interface StepVisit { failed?: true; /** The visit failed on its step's own time limit. */ timedOut?: true; /** The step's time limit (ms) from the run's saved flow. */ limitMs?: number; flow: string; step: string; type: StepRecord["type"]; repo?: string; at: number; durationMs?: number; tokensOut?: number; /** Model turns of the visit's final try (`agentTime.turns`); only with `tokensOut`; absent on older, failed, retried and non-Claude records. */ turns?: number; agent?: string; effort?: string }
/** The refusals of one tool in one visit of a step (the larger of the run record and the evidence, never their sum). */
export interface ToolDenial {
  tool: string;
  repo?: string;
  count: number;
  at: number;
  /** Of `count`, the refusals the Foundry expects (Bash only): a command it always refuses, any shell command in a visit whose record has ok: true, or a command of a read-only step that only reads or searches. Absent when 0. */
  expected?: number;
  /** Bash only: short names (refusedCommandName) of the refused commands the run record kept that were not expected, in a visit whose record is not ok: true. Absent when none. */
  commands?: string[];
  /** The record id of the visit. */
  step?: string;
}
export interface MeasuredRun {
  runId: string;
  flow: string;
  repo?: string;
  visits: StepVisit[];
  toolDenials: ToolDenial[];
  /** The times (ms) of the policy decisions with policy.unavailable or policy.invalid. */
  policyFailures: number[];
}
/** The evidence files of a run that ended. */
export interface EvidenceState {
  runId: string;
  flow: string;
  repo?: string;
  finishedAt: string;
  stream: boolean;
  manifest: boolean;
  incomplete: boolean;
  /** The run's process was gone before it ended (saved or shown as failed and interrupted): its stream has no end yet, a resume continues it. */
  interrupted?: boolean;
}
export interface SloInput { measures: MeasuredRun[]; evidence: EvidenceState[] }

/** The longest look-back of the SLO detectors, in hours. */
export function sloLookbackHours(c: MonitorConfig): number {
  return Math.max(c.policy_service_failure.within_hours, c.evidence_finalization.within_hours, c.step_latency_p95.within_hours, c.repeated_tool_denial.within_hours, c.abnormal_output.within_hours);
}

/** Tool name of one StepRecord.denied entry ("Bash: mkdir out" → "Bash"); undefined when empty. */
export function deniedTool(text: string): string | undefined {
  if (typeof text !== "string") return undefined;
  const name = text.split(":")[0]!.trim().slice(0, 100);
  return name || undefined;
}

/** A run whose process was gone before it ended: saved by markRunInterrupted, or shown so by the scheduler. */
export function interruptedBeforeEnd(run: Pick<RunSummary, "status" | "reason">): boolean {
  return run.status === "failed" && typeof run.reason === "string" && /^interrupted\b/.test(run.reason);
}

/** A value of run.json that names a setup: a non-empty string of at most `max` characters, otherwise missing. */
const label = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.length > 0 && v.length <= max ? v : undefined);
const isObject = (v: unknown): v is object => typeof v === "object" && v !== null && !Array.isArray(v);
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/** The tool settings of a step or of the flow's defaults; undefined when they do not have the expected shape. */
function toolSettings(v: unknown): { permission_mode?: string; allowed_tools?: string[] } | undefined {
  if (v === undefined) return {};
  if (!isObject(v)) return undefined;
  const mode = "permission_mode" in v ? v.permission_mode : undefined;
  const tools = "allowed_tools" in v ? v.allowed_tools : undefined;
  if (mode !== undefined && typeof mode !== "string") return undefined;
  if (tools !== undefined && !isStrings(tools)) return undefined;
  return { ...(mode !== undefined ? { permission_mode: mode } : {}), ...(tools !== undefined ? { allowed_tools: tools } : {}) };
}

/**
 * Whether the visit is of a read-only agent step of the run's saved flow that was granted no shell rule.
 * Steps of sub-flows and data of an unexpected shape give false.
 */
export function shellFreeStep(flowDef: unknown, rec: { id: string; parent?: string }): boolean {
  if (rec.parent || rec.id.includes("/")) return false;
  if (!isObject(flowDef) || !("steps" in flowDef) || !Array.isArray(flowDef.steps)) return false;
  const steps: unknown[] = flowDef.steps;
  const found = steps.find((s) => isObject(s) && "id" in s && s.id === rec.id && "type" in s && s.type === "claude");
  if (found === undefined) return false;
  const step = toolSettings(found);
  const defaults = toolSettings("defaults" in flowDef ? flowDef.defaults : undefined);
  if (step === undefined || defaults === undefined || !readOnlyStep(step, defaults)) return false;
  // the same test as the note in run.ts: a granted Bash rule means the step may use a shell, even in plan mode
  const tools = step.allowed_tools ?? defaults.allowed_tools ?? [];
  return !tools.some((t) => /^Bash\b/.test(t));
}

/** The time limit (ms) of a top-level step of the run's saved flow: its timeout_sec, else the flow's defaults.timeout_sec. Undefined for steps of sub-flows, unknown steps, or data of an unexpected shape. */
export function stepLimitMs(flowDef: unknown, rec: { id: string; parent?: string }): number | undefined {
  if (rec.parent || rec.id.includes("/")) return undefined;
  if (!isObject(flowDef) || !("steps" in flowDef) || !Array.isArray(flowDef.steps)) return undefined;
  const steps: unknown[] = flowDef.steps;
  const found = steps.find((s) => isObject(s) && "id" in s && s.id === rec.id);
  if (!isObject(found)) return undefined;
  let value: unknown = "timeout_sec" in found ? found.timeout_sec : undefined;
  if (value === undefined || value === null) {
    const defaults: unknown = "defaults" in flowDef ? flowDef.defaults : undefined;
    value = isObject(defaults) && "timeout_sec" in defaults ? defaults.timeout_sec : undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.round(value * 1000);
}

type Tools = Map<string, { count: number; at: number }>;
/** What one visit of a step shows in the evidence: its refusals per tool. */
interface Segment { tools: Tools }
interface EventFacts { segments: Map<string, Segment[]>; policyFailures: number[] }

const keyOf = (s: { id: string; visit: number; parent?: string }) => `${s.parent ? `${s.parent}/` : ""}${s.id}#${s.visit}`;
const stamp = (t: string | undefined): number => {
  const n = Date.parse(t ?? "");
  return Number.isFinite(n) ? n : Number.NaN;
};
const nap = () => new Promise<void>((r) => setImmediate(r));

/** Reads the facts of evidence.jsonl without keeping the events. Never throws; an unreadable or too large file gives none. */
async function readFacts(runDir: string, runId: string): Promise<EventFacts | undefined> {
  const facts: EventFacts = { segments: new Map(), policyFailures: [] };
  const status = await readEvidenceEvents(runDir, runId, (e) => {
    if (e.type === "step.started") {
      const k = keyOf(e.step);
      facts.segments.set(k, [...(facts.segments.get(k) ?? []), { tools: new Map() }]);
    } else if (e.type === "step.denied") {
      const tool = e.denial.kind === "tool" ? e.denial.tool.name : e.denial.kind === "policy" ? e.denial.tool?.name : undefined;
      if (!tool || !e.step) return;
      const k = keyOf(e.step);
      const list = facts.segments.get(k) ?? [];
      if (!list.length) list.push({ tools: new Map() });
      facts.segments.set(k, list);
      const seg = list[list.length - 1]!;
      const t = seg.tools.get(tool) ?? { count: 0, at: 0 };
      t.count++;
      t.at = Math.max(t.at, stamp(e.time) || 0);
      seg.tools.set(tool, t);
    } else if (e.type === "policy.decided" && (e.decision.reasonCode === "policy.unavailable" || e.decision.reasonCode === "policy.invalid")) {
      const at = stamp(e.time);
      if (Number.isFinite(at)) facts.policyFailures.push(at);
    }
  });
  return status === "read" ? facts : undefined;
}

export type EvidenceReadStatus = "read" | "missing" | "refused";

/**
 * Reads evidence.jsonl in pieces and hands each event of `runId` to `take` (an error in `take` skips that line).
 * Never throws, never follows a link, never reads past the size checked on the open file.
 * "missing": no file. "refused": a link, a file that is not plain, a file over the limit, or an I/O error.
 * `stats.skipped` counts the lines left out because they could not be read or were too long.
 * `signal`: when it is aborted, the read stops at its next checkpoint, closes the file and gives "refused".
 */
export async function readEvidenceEvents(runDir: string, runId: string, take: (e: EvidenceEvent) => void, maxBytes = MAX_EVIDENCE_BYTES, stats?: { skipped: number }, signal?: AbortSignal): Promise<EvidenceReadStatus> {
  let fh;
  try {
    fh = await open(join(runDir, EVIDENCE_EVENTS_FILE), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    if (signal?.aborted) return "refused";
    const st = await fh.stat();
    if (!st.isFile() || st.size > maxBytes) return "refused";
    const buf = Buffer.alloc(Math.min(CHUNK, Math.max(1, st.size)));
    let pos = 0;
    let rest = "";
    let skipping = false;
    let lines = 0;
    const line = (text: string) => {
      if (!text.trim()) return;
      try {
        const e = parseEvidenceEventLine(text);
        if (e.runId === runId) take(e);
      } catch {
        if (stats) stats.skipped++; // a line that cannot be read is skipped
      }
    };
    while (pos < st.size) {
      if (signal?.aborted) return "refused";
      // never read past the size that was checked: a file that grows later is cut there
      const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, st.size - pos), pos);
      if (bytesRead === 0) break;
      pos += bytesRead;
      const parts = (rest + buf.toString("utf8", 0, bytesRead)).split("\n");
      rest = parts.pop() ?? "";
      for (const p of parts) {
        if (skipping) skipping = false;
        else if (p.length <= MAX_LINE_BYTES) line(p);
        else if (stats) stats.skipped++;
        if (++lines % YIELD_LINES === 0) {
          await nap();
          if (signal?.aborted) return "refused";
        }
      }
      if (rest.length > MAX_LINE_BYTES) {
        rest = "";
        skipping = true;
        if (stats) stats.skipped++;
      }
      await nap();
      if (signal?.aborted) return "refused";
    }
    if (rest && !skipping && rest.length <= MAX_LINE_BYTES) line(rest);
    return "read";
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === "ENOENT" ? "missing" : "refused";
  } finally {
    await fh?.close().catch(() => {});
  }
}

/** Refusals per tool of one visit, from the run record and from the evidence: per tool the larger count. */
function reconcile(record: Tools, events: Tools | undefined, fallbackAt: number): ToolDenial[] {
  const out: ToolDenial[] = [];
  for (const tool of new Set([...record.keys(), ...(events?.keys() ?? [])])) {
    const r = record.get(tool)?.count ?? 0;
    const e = events?.get(tool);
    if (!r && !e) continue;
    const count = Math.max(r, e?.count ?? 0);
    out.push({ tool, count, at: e?.at || fallbackAt });
  }
  return out;
}

function measure(run: RunSummary, facts: EventFacts | undefined): MeasuredRun {
  const repo = ownerRepo(run);
  const out: MeasuredRun = { runId: String(run.runId), flow: String(run.flow), ...(repo ? { repo } : {}), visits: [], toolDenials: [], policyFailures: facts?.policyFailures ?? [] };
  const used = new Map<string, number>();
  const history: unknown[] = Array.isArray(run.history) ? run.history : [];
  const runEnd = stamp(run.finishedAt) || stamp(run.startedAt);
  for (const raw of history) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Partial<StepRecord>;
    if (typeof rec.id !== "string") continue;
    const visit = typeof rec.visit === "number" && rec.visit >= 1 ? Math.round(rec.visit) : 1;
    const dur = typeof rec.durationMs === "number" && Number.isFinite(rec.durationMs) && rec.durationMs >= 0 ? Math.round(rec.durationMs) : undefined;
    // A visit whose test runs were not recorded has an unknown divisor: it gives no time sample (like `slow-step`), unless a test run was stopped: such a failed visit is never divided.
    const stopped = rec.ok === false && stoppedTestRun(rec);
    const unknownRuns = !stopped && rec.testRunsMissing === true;
    const work = dur !== undefined && !unknownRuns ? Math.round(stopped ? workMs({ durationMs: dur, slotWaitMs: rec.slotWaitMs, pausedMs: rec.pausedMs, lockWaitMs: rec.lockWaitMs, githubWaitMs: rec.githubWaitMs }) : perRunWorkMs({ durationMs: dur, slotWaitMs: rec.slotWaitMs, pausedMs: rec.pausedMs, lockWaitMs: rec.lockWaitMs, githubWaitMs: rec.githubWaitMs, testRuns: rec.testRuns, testRunsMissing: rec.testRunsMissing })) : undefined;
    const started = stamp(rec.startedAt);
    const end = Number.isFinite(started) ? started + (dur ?? 0) : Number.NaN;
    const tokensOut = typeof rec.tokens?.output === "number" && Number.isFinite(rec.tokens.output) && rec.tokens.output >= 0 ? Math.round(rec.tokens.output) : undefined;
    // run.json is not trusted: the turn count must be a safe integer of 1 or more.
    const agentTime: unknown = rec.agentTime;
    const rawTurns: unknown = isObject(agentTime) && "turns" in agentTime ? agentTime.turns : undefined;
    const turns = typeof rawTurns === "number" && Number.isSafeInteger(rawTurns) && rawTurns >= 1 ? rawTurns : undefined;
    const agent = label(rec.agent, 200);
    const effort = label(rec.effort, 40);
    // A record's id of a nested step already starts with its parent ("build/test"); evidence names it id "test", parent "build".
    const parent = typeof rec.parent === "string" && rec.parent ? rec.parent : undefined;
    const timedOut = rec.ok === false && isTimedOut(typeof rec.error === "string" ? rec.error : undefined);
    const limitMs = stepLimitMs(run.flowDef, { id: rec.id, parent });
    if (Number.isFinite(end)) out.visits.push({ flow: out.flow, step: rec.id, type: rec.type as StepRecord["type"], ...(repo ? { repo } : {}), at: end, ...(work !== undefined ? { durationMs: work } : {}), ...(rec.ok === false ? { failed: true as const } : {}), ...(timedOut ? { timedOut: true as const } : {}), ...(limitMs !== undefined ? { limitMs } : {}), ...(tokensOut !== undefined ? { tokensOut } : {}), ...(tokensOut !== undefined && turns !== undefined ? { turns } : {}), ...(agent ? { agent } : {}), ...(effort ? { effort } : {}) });
    // the same visit can be run again (a resume): the n-th record is the n-th start in the evidence
    const key = keyOf({ id: parent && rec.id.startsWith(`${parent}/`) ? rec.id.slice(parent.length + 1) : rec.id, visit, parent });
    const n = used.get(key) ?? 0;
    used.set(key, n + 1);
    const fromRecord: Tools = new Map();
    for (const d of Array.isArray(rec.denied) ? rec.denied : []) {
      const tool = deniedTool(d);
      if (tool) fromRecord.set(tool, { count: (fromRecord.get(tool)?.count ?? 0) + 1, at: 0 });
    }
    const at = Number.isFinite(end) ? end : runEnd;
    const id = rec.id;
    const shellFree = shellFreeStep(run.flowDef, { id, parent });
    // refusals meant to happen: always refused, or (read-only step) a whole lookup command that Read, Glob and Grep replace
    const denied = Array.isArray(rec.denied) ? rec.denied : [];
    const hintOf = (d: string) => d.slice(d.indexOf(":") + 2);
    const isMeant = (d: string): boolean => {
      if (deniedTool(d) !== "Bash") return false;
      const hint = hintOf(d);
      return deliberateRefusal(hint.trim()) || (shellFree && hint.length < DENIED_HINT_CHARS && lookupCommand(hint.trim()));
    };
    const meant = denied.filter((d) => isMeant(d)).length;
    // names of the refusals that count (not meant), only where the record says the step did not succeed
    const commands = rec.ok === true ? [] : denied
      .filter((d) => deniedTool(d) === "Bash" && !isMeant(d))
      .map((d) => refusedCommandName(hintOf(d).trim()))
      .filter((c): c is string => !!c);
    out.toolDenials.push(...reconcile(fromRecord, facts?.segments.get(key)?.[n]?.tools, at).map((d) => {
      const exp = d.tool === "Bash" ? (rec.ok === true ? d.count : Math.min(d.count, meant)) : 0;
      return { ...d, step: id, ...(exp > 0 ? { expected: exp } : {}), ...(d.tool === "Bash" && commands.length ? { commands } : {}), ...(repo ? { repo } : {}) };
    }));
  }
  // visits that only the evidence knows (the record was lost or cut)
  for (const [key, segs] of facts?.segments ?? []) {
    segs.forEach((seg, i) => {
      if (i < (used.get(key) ?? 0)) return;
      // the outcome and the commands are unknown here, so every refusal counts
      const id = key.slice(0, key.lastIndexOf("#"));
      out.toolDenials.push(...reconcile(new Map(), seg.tools, runEnd).map((d) => ({ ...d, step: id, ...(repo ? { repo } : {}) })));
    });
  }
  return out;
}

async function present(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ENOENT"; // a file that cannot be looked at counts as there
  }
}

export interface EvidenceFiles { stream: boolean; manifest: boolean; incomplete: boolean }

/** Whether each evidence file is there (lstat; a file that cannot be looked at counts as there). Never throws. */
export async function evidenceFiles(runDir: string): Promise<EvidenceFiles> {
  // One directory read instead of three lstat calls: outcomes and autonomy call this for every run on every request (#934).
  try {
    const names = new Set(await readdir(runDir));
    return { stream: names.has(EVIDENCE_EVENTS_FILE), manifest: names.has(EVIDENCE_MANIFEST_FILE), incomplete: names.has(EVIDENCE_INCOMPLETE_FILE) };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { stream: false, manifest: false, incomplete: false };
    const [stream, manifest, incomplete] = await Promise.all([present(join(runDir, EVIDENCE_EVENTS_FILE)), present(join(runDir, EVIDENCE_MANIFEST_FILE)), present(join(runDir, EVIDENCE_INCOMPLETE_FILE))]);
    return { stream, manifest, incomplete };
  }
}

/** Builds the input once per check. Measures are cached per run folder and `updatedAt`; the file checks are made again every time. */
export class SloInputCache {
  private cache = new Map<string, { updatedAt: string; runId: string; measured: MeasuredRun }>();

  /** Never throws: a run whose files cannot be read is left out. */
  async build(runs: readonly RunSummary[], updatedAt: ReadonlyMap<string, string>, now: Date, config: MonitorConfig): Promise<SloInput> {
    const t = now.getTime();
    const from = t - sloLookbackHours(config) * HOUR;
    const out: SloInput = { measures: [], evidence: [] };
    const seen = new Set<string>();
    let reads = 0;
    for (const run of runs) {
      try {
        if (!run || typeof run.runDir !== "string") continue;
        const ended = (TERMINAL_RUN_STATUSES as readonly string[]).includes(run.status);
        const finished = stamp(run.finishedAt);
        // runs that ended before the longest window have nothing to say
        if (ended && (!Number.isFinite(finished) || finished < from)) continue;
        const stamped = updatedAt.get(run.runDir);
        const settled = ended && t - finished >= SETTLE_MS && stamped !== undefined;
        const hit = this.cache.get(run.runDir);
        let measured: MeasuredRun;
        if (settled && hit && hit.updatedAt === stamped && hit.runId === run.runId) {
          measured = hit.measured;
        } else {
          if (reads++ > 0 && reads % 10 === 0) await nap();
          measured = measure(run, await readFacts(run.runDir, run.runId));
          if (settled && stamped !== undefined && (this.cache.has(run.runDir) || this.cache.size < MAX_CACHE)) this.cache.set(run.runDir, { updatedAt: stamped, runId: run.runId, measured });
        }
        if (settled || this.cache.has(run.runDir)) seen.add(run.runDir);
        out.measures.push(measured);
        if (ended) {
          out.evidence.push({ runId: run.runId, flow: run.flow, ...(measured.repo ? { repo: measured.repo } : {}), finishedAt: run.finishedAt!, ...(interruptedBeforeEnd(run) ? { interrupted: true } : {}), ...(await evidenceFiles(run.runDir)) });
        }
      } catch {
        // a run that cannot be read is left out
      }
    }
    for (const k of [...this.cache.keys()]) if (!seen.has(k)) this.cache.delete(k);
    return out;
  }
}
