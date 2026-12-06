// The small record of the error budget (#1032), one file in the data folder: for each repository since when its budget is spent,
// the override an admin set, and the times the budget came back (the digest reads those). Reading never throws; a broken file reads as empty.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { backText, budgetOf, MAX_OVERRIDE_HOURS, spentText, type RepoBudget, type SpentTarget } from "./budget.js";

export const BUDGET_FILE = "reliability-budget.json";
const DAY = 86_400_000;
const MAX_ENDED = 100;
const KEEP_ENDED_MS = 35 * DAY;

export interface BudgetEntry {
  repo: string;
  /** When the budget was first seen spent (this time round). */
  since?: string;
  /** The labels of the targets that were spent at the last check. */
  targets: string[];
  /** Each target that was spent in this period, in words with its budget, as it was when it was first seen spent (the incident evidence, #1134). */
  spent?: string[];
  override?: { until: string; by: string; at: string };
}
export interface EndedEntry { repo: string; at: string; targets: string[] }
export interface BudgetFile { version: 1; repos: Record<string, BudgetEntry>; ended: EndedEntry[] }

export const budgetFile = (dir: string): string => join(dir, BUDGET_FILE);
const empty = (): BudgetFile => ({ version: 1, repos: {}, ended: [] });
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isTime = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v));
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, 10) : []);
const key = (repo: string) => repo.toLowerCase();

export function readBudgetFile(file: string): BudgetFile {
  try {
    const j: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!isObject(j) || j.version !== 1) return empty();
    const repos: Record<string, BudgetEntry> = {};
    for (const [k, v] of Object.entries(isObject(j.repos) ? j.repos : {})) {
      if (!isObject(v) || typeof v.repo !== "string") continue;
      const o = v.override;
      const override = isObject(o) && isTime(o.until) && isTime(o.at) && typeof o.by === "string" ? { until: o.until, by: o.by, at: o.at } : undefined;
      repos[k] = { repo: v.repo, ...(isTime(v.since) ? { since: v.since } : {}), targets: strings(v.targets), ...(strings(v.spent).length ? { spent: strings(v.spent) } : {}), ...(override ? { override } : {}) };
    }
    const ended = (Array.isArray(j.ended) ? j.ended : []).flatMap((e): EndedEntry[] =>
      isObject(e) && typeof e.repo === "string" && isTime(e.at) ? [{ repo: e.repo, at: e.at, targets: strings(e.targets) }] : []);
    return { version: 1, repos, ended };
  } catch {
    return empty();
  }
}

function write(file: string, data: BudgetFile): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** What a check found: the state now, and whether the budget was just spent (`on`) or just came back (`off`). */
export interface Settled { budget: RepoBudget; change?: "on" | "off" }

/** Records what a check found for `repo` and returns the state. A file that cannot be written does not change the answer. */
export function settleBudget(file: string, repo: string, spent: SpentTarget[], now: Date): Settled {
  const data = readBudgetFile(file);
  const prev = data.repos[key(repo)];
  const override = prev?.override && Date.parse(prev.override.until) > now.getTime() ? prev.override : undefined;
  let change: Settled["change"];
  let entry: BudgetEntry | undefined;
  if (spent.length) {
    if (!prev?.since) change = "on";
    // The words of a target stay as they were when it was first seen spent: one period, one set of evidence.
    const words = new Map((prev?.since ? prev.spent ?? [] : []).map((w) => [w.split(":")[0]!, w] as const));
    for (const t of spent) if (!words.has(t.label)) words.set(t.label, spentText(t));
    entry = { repo, since: prev?.since ?? now.toISOString(), targets: spent.map((t) => t.label), spent: [...words.values()].slice(0, 10), ...(override ? { override } : {}) };
  } else {
    if (prev?.since) {
      change = "off";
      data.ended.push({ repo, at: now.toISOString(), targets: prev.targets });
    }
    if (override) entry = { repo, targets: [], override };
  }
  if (entry) data.repos[key(repo)] = entry;
  else delete data.repos[key(repo)];
  if (change || JSON.stringify(prev) !== JSON.stringify(entry)) {
    data.ended = data.ended.filter((e) => now.getTime() - Date.parse(e.at) <= KEEP_ENDED_MS).slice(-MAX_ENDED);
    try {
      write(file, data);
    } catch {
      /* the answer below is still right; the next check writes again */
    }
  }
  return { budget: budgetOf(repo, spent, override, now), ...(change ? { change } : {}) };
}

/** Sets the override of `repo` for `hours` (a number above 0 up to a week), or clears it with 0. Returns it, or undefined when cleared. Throws on a bad `hours`. */
export function setOverride(file: string, repo: string, by: string, hours: number, now: Date): BudgetEntry["override"] {
  if (typeof hours !== "number" || !Number.isFinite(hours) || hours < 0 || hours > MAX_OVERRIDE_HOURS) throw new RangeError(`hours must be from 0 to ${MAX_OVERRIDE_HOURS}`);
  const data = readBudgetFile(file);
  const prev = data.repos[key(repo)];
  const override = hours > 0 ? { until: new Date(now.getTime() + hours * 3_600_000).toISOString(), by, at: now.toISOString() } : undefined;
  const entry: BudgetEntry = { repo: prev?.repo ?? repo, ...(prev?.since ? { since: prev.since } : {}), targets: prev?.targets ?? [], ...(prev?.spent ? { spent: prev.spent } : {}), ...(override ? { override } : {}) };
  if (entry.since || override) data.repos[key(repo)] = entry;
  else delete data.repos[key(repo)];
  write(file, data);
  return override;
}

/** The digest lines for the budgets that came back in the last `hours` hours: one line each. */
export function backLines(file: string, now: Date, hours = 24): string[] {
  const from = now.getTime() - hours * 3_600_000;
  return readBudgetFile(file).ended
    .filter((e) => Date.parse(e.at) >= from && Date.parse(e.at) <= now.getTime())
    .map((e) => backText(e.repo, e.targets));
}
