export const BUDGET_FILE: string;
export const KEYS: readonly string[];
export interface Measured { image_bytes: number; idle_memory_bytes: number }
export interface Budget { image_bytes?: number; idle_memory_bytes?: number }
export function parseBytes(text: string): number;
export function parseMemUsage(text: string): number;
export function readBudget(text: string | undefined): Budget;
export function compare(measured: Measured, budget: Budget, tolerancePercent?: number): { ok: boolean; lines: string[]; missing: string[] };
export function main(o: {
  env: Record<string, string | undefined>;
  readFile: (path: string) => string | undefined;
  out: (s: string) => void;
  err: (s: string) => void;
  appendSummary?: (s: string) => void;
}): number;
