import { confidenceOf } from "./candidate-rules.js";
import type { RiskySignal } from "./reliability-rules.js";

export const SECURITY_SKILL = "security";
export const SECURITY_CAPABILITY = "secure-coding";
/** Candidate names (skills of SKILL_RULES) whose code the security skill has a section for. */
export const SECURITY_LANGUAGES: readonly string[] = ["typescript", "nodejs", "java"];
export const SECURITY_SCORE_CAP = 30;

/** `[]`, or one signal named SECURITY_CAPABILITY: score = min(cap, trunc(best / 2)), path = the best language name. */
export function securitySignals(detected: readonly { name: string; score: number }[]): RiskySignal[] {
  const best = new Map<string, number>();
  for (const d of detected) {
    if (!SECURITY_LANGUAGES.includes(d.name)) continue;
    best.set(d.name, Math.max(best.get(d.name) ?? 0, d.score));
  }
  const ranked = [...best.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const top = ranked[0];
  if (!top) return [];
  const score = Math.min(SECURITY_SCORE_CAP, Math.trunc(top[1] / 2));
  if (score < 1) return [];
  return [{ name: SECURITY_CAPABILITY, score, confidence: confidenceOf(score), count: ranked.length, path: top[0] }];
}
