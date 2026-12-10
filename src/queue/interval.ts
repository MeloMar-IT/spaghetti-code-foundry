// Interval text ("5m", "1h") to milliseconds. Its own file so that code that loads early (the monitor detectors) need not load the watcher.
const UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const INTERVAL = /^(\d+(?:\.\d+)?)\s*(s|m|h|d)?$/;

const toMs = (m: RegExpExecArray): number => Number(m[1]) * UNIT_MS[(m[2] ?? "m") as keyof typeof UNIT_MS];

/** Why an interval text is not valid (the one rule of the check and of the save); undefined when it is. */
export function intervalProblem(text: string): string | undefined {
  const m = INTERVAL.exec(text.trim());
  if (!m) return `invalid interval "${text}" (use e.g. 30s, 5m, 1h, 7d)`;
  const n = toMs(m);
  if (n > 2_000_000_000) return "interval must be at most 23 days";
  if (n < 10_000) return "interval must be at least 10s";
  return undefined;
}

/** "5m" | "30s" | "1h" | "7d" | "10" (minutes) → ms. */
export function parseInterval(text: string): number {
  const problem = intervalProblem(text);
  if (problem) throw new Error(problem);
  return toMs(INTERVAL.exec(text.trim())!);
}
