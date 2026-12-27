import { z } from "zod";
import type { StepRecord } from "./engine/state.js";

/** An eval case limit on the output tokens of one step: every visit of the step stays at or below `max_tokens`. */
export const OutputLimitSchema = z
  .object({
    step: z.string().regex(/^[\w-]+$/).max(100),
    /** Default: the monitor's `abnormal_output.min_tokens`, the level below which the monitor never reports abnormal output. */
    max_tokens: z.number().int().positive().optional(),
  })
  .strict();

export type OutputLimit = z.infer<typeof OutputLimitSchema>;

export interface OutputLimitResult {
  ok: boolean;
  step: string;
  maxTokens: number;
  visits: number;
  largestTokens?: number;
  message: string;
}

/** Judges the visits of one step against the limit. It fails closed: a step that did not run, or a visit with no output count, is not ok. */
export function checkOutputLimit(history: readonly Pick<StepRecord, "id" | "visit" | "tokens">[], limit: OutputLimit, monitorMinTokens: number): OutputLimitResult {
  const maxTokens = limit.max_tokens ?? monitorMinTokens;
  const visits = history.filter((h) => h.id === limit.step);
  const base = { step: limit.step, maxTokens, visits: visits.length };
  if (!visits.length) return { ...base, ok: false, message: `step ${limit.step} did not run` };
  let largest = 0;
  let largestVisit = 0;
  for (const v of visits) {
    const out = v.tokens?.output;
    if (v.tokens?.outputMissing || typeof out !== "number" || !Number.isFinite(out) || out < 0) {
      return { ...base, ok: false, message: `step ${limit.step} visit ${v.visit} has no output tokens recorded` };
    }
    if (out >= largest) {
      largest = out;
      largestVisit = v.visit;
    }
  }
  if (largest > maxTokens) {
    return { ...base, ok: false, largestTokens: largest, message: `step ${limit.step} wrote ${largest} output tokens in visit ${largestVisit}, over the limit of ${maxTokens}` };
  }
  return { ...base, ok: true, largestTokens: largest, message: `step ${limit.step}: at most ${largest} output tokens (limit ${maxTokens})` };
}
