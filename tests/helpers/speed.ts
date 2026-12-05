// The pass/fail rule of the run-index speed test, kept apart so it can be unit-tested without a server.

/** `refMs`: the CPU time of `referenceWork()`, timed just before the call. */
export interface SpeedSample { cpuMs: number; wallMs: number; parses: number; refMs?: number }

export interface SpeedOptions { limitMs: number; maxParses: number; quietRefMs?: number }

/**
 * CPU ms of one `referenceWork()` round on a quiet machine. Measured 2026-11-29 (Apple silicon, macOS): the lowest of
 * 200 rounds after 10 warm-up rounds. The machine was busy then; the lowest round is the one the load slowed least.
 */
export const QUIET_REF_MS = 4.2;

const REF_RECORDS = 10_000;
const DATA = Array.from({ length: REF_RECORDS }, (_, i) => ({
  id: `r${String(i).padStart(5, "0")}`,
  status: i % 50 === 3 ? "failed" : "succeeded",
  cost: (i * 7919) % 1009,
  tags: ["run", "index", "speed"].slice(0, 1 + (i % 3)),
}));

/** A fixed CPU workload, close to what the list endpoints do: a JSON round-trip, a sort and a checksum. */
export function referenceWork(rounds = 1): number {
  let sum = 0;
  for (let n = 0; n < rounds; n++) {
    const rows = JSON.parse(JSON.stringify(DATA)) as typeof DATA;
    rows.sort((a, b) => a.cost - b.cost);
    rows.forEach((r, i) => { sum = (Math.imul(sum, 31) + r.id.length + r.tags.length + r.cost * i) | 0; });
  }
  return sum;
}

let sink: unknown; // keeps the result of timed work, so that the work is not optimised away

/** The CPU time of the whole process while `fn` runs. */
export function cpuMsOf(fn: () => unknown): number {
  const c0 = process.cpuUsage();
  sink = fn();
  const u = process.cpuUsage(c0);
  return (u.user + u.system) / 1000;
}

/** The middle value; the mean of the two middle values for an even count; NaN for none. */
export function median(values: number[]): number {
  if (values.length === 0) return NaN;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** How much the limits grow: median reference / quiet value when that is more than 2, otherwise 1. */
export function loadScale(refMs: number[], quietRefMs: number | undefined): number {
  if (refMs.length === 0 || quietRefMs === undefined || !Number.isFinite(quietRefMs) || quietRefMs <= 0) return 1;
  const ratio = median(refMs) / quietRefMs;
  return ratio > 2 ? ratio : 1;
}

const refsOf = (samples: SpeedSample[]) => samples.flatMap((s) => (s.refMs === undefined ? [] : [s.refMs]));
const whole = (values: number[]) => values.map((v) => Math.round(v)).join(", ");

/** Every number behind a verdict, as one line. */
function details(label: string, samples: SpeedSample[], quietRefMs: number | undefined, scale: number): string {
  const refs = refsOf(samples).map((v) => v.toFixed(1)).join(", ");
  return `${label}: CPU ${whole(samples.map((s) => s.cpuMs))} ms; wall ${whole(samples.map((s) => s.wallMs))} ms; ` +
    `reference ${refs ? `${refs} ms` : "none"}; quiet reference ${quietRefMs === undefined ? "none" : `${quietRefMs.toFixed(1)} ms`}; ` +
    `scale ${scale.toFixed(2)}`;
}

/**
 * The problems of one endpoint, as lines (empty when it is fine); the last line then lists every number. Time is
 * judged by CPU time only, against `limitMs` times `loadScale`: the median must be under that limit, and a single
 * call fails only as an outlier, over 3 × the median and at least 2 × the limit. Wall time is only reported.
 */
export function speedProblems(label: string, samples: SpeedSample[], o: SpeedOptions): string[] {
  if (samples.length === 0) return [`${label}: no calls`];
  const out: string[] = [];
  const med = median(samples.map((s) => s.cpuMs));
  const scale = loadScale(refsOf(samples), o.quietRefMs);
  const limit = o.limitMs * scale;
  if (!(med < limit)) out.push(`${label}: median ${Math.round(med)} ms CPU is not under ${Math.round(limit)} ms`);
  samples.forEach((s, i) => {
    if (s.cpuMs > 3 * med && s.cpuMs >= 2 * limit) {
      out.push(`${label} call ${i + 1}: ${Math.round(s.cpuMs)} ms CPU is over 3 × the median (${Math.round(med)} ms) and not under ${Math.round(2 * limit)} ms`);
    }
    if (s.parses > o.maxParses) out.push(`${label} call ${i + 1}: parsed ${s.parses} run files (at most ${o.maxParses})`);
  });
  if (out.length > 0) out.push(details(label, samples, o.quietRefMs, scale));
  return out;
}

/** A line that says the limits grew because the machine is busy; undefined when they did not. */
export function speedNote(label: string, samples: SpeedSample[], o: SpeedOptions): string | undefined {
  const refs = refsOf(samples);
  const scale = loadScale(refs, o.quietRefMs);
  if (scale <= 1) return undefined;
  const limit = o.limitMs * scale;
  return `${label}: busy machine, reference median ${median(refs).toFixed(1)} ms is ${scale.toFixed(2)} × the quiet ` +
    `${o.quietRefMs!.toFixed(1)} ms; limits ×${scale.toFixed(2)} (median under ${Math.round(limit)} ms, ` +
    `an outlier from ${Math.round(2 * limit)} ms)`;
}
