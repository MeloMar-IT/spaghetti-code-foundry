import type { z } from "zod";
import { RepoWatcherSchema, WatcherSchema, type RepoWatcherOptions, type WatcherConfig } from "../config.js";
import { intervalProblem } from "../queue/interval.js";
import { varValueProblem, type VarInfo } from "../flow/schema.js";
import { settingsRuleProblems, type SettingsRules } from "./settings-rules.js";

/**
 * One place that checks the settings of a watcher before they are saved: the Watchers page and the repository-watcher API
 * (kind "repo"), the monitor in config.yaml and `scf watch` (kind "file"). The zod schemas in config.ts stay the definition of
 * type, range and format; this turns every problem into a plain message that says what is wrong and how to fix it.
 * Rules that need several options together are in settings-rules.ts.
 * Loading a stored watcher is not checked here, so a watcher saved earlier with a value that is refused now still loads.
 */

export interface WatcherProblem {
  /** The option ("every", "vars.risk", "reference_repos.0"); empty when the problem is the watcher as a whole. */
  path: string;
  message: string;
}

/** The `var_info` of the flow a watcher runs; undefined when it has none or cannot be found. */
export type DescribeVars = (w: { flow: string; source: string }) => Record<string, VarInfo> | undefined;

export interface WatcherCheckOptions {
  /** The var_info of the watcher's flow; without it, vars are not checked. */
  describe?: DescribeVars;
  /** The rules between settings; without them, none is checked. */
  rules?: SettingsRules;
  /** For an update: the keys it names. `every`, `vars` and the rules between settings are checked only when they (or, for the last two, flow or source) are named. Undefined: all checks. */
  named?: readonly string[];
}

export type WatcherCheck<T> = { ok: true; watcher: T } | { ok: false; problems: WatcherProblem[] };

const TYPE_WORDS: Record<string, string> = { string: "text", number: "a number", boolean: "true or false", array: "a list", object: "an object", record: "an object", int: "a whole number" };

/** What a value of an option looks like, and how to write it. */
const FORMAT: Record<string, string> = {
  id: "must be letters, digits, _ or - (e.g. my-watcher)",
  branch: "must be letters, digits, . / _ or - (e.g. main)",
  at: "must be a time as HH:MM (e.g. 17:00)",
  github_repo: "must be owner/name (e.g. acme/app)",
  reference_repos: "must be owner/name (e.g. acme/lib)",
};
/** A hint added to the message of an option. */
const FIX: Record<string, string> = {
  every: "use e.g. 30s, 5m, 1h or 7d",
  max_per_tick: "use a whole number of 1 or more",
  task: "use at most 5000 characters",
  owner: "use at most 254 characters",
  status_labels: "give each status its own label name",
  timezone: "use a name like Europe/Berlin",
};

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

function valueAt(input: unknown, path: readonly PropertyKey[]): unknown {
  let cur: unknown = input;
  for (const k of path) {
    if (typeof cur !== "object" || cur === null) return undefined;
    cur = (cur as Record<PropertyKey, unknown>)[k];
  }
  return cur;
}

type Issue = z.core.$ZodIssue;

/** One schema issue as a problem. Zod leaves `input` out, so "missing" is read from the original input. */
function issueProblem(issue: Issue, input: unknown): WatcherProblem {
  const path = issue.path.map(String).join(".");
  const top = String(issue.path[0] ?? "");
  const fix = FIX[top];
  const withFix = (m: string) => (fix ? `${m}; ${fix}` : m);
  switch (issue.code) {
    case "unrecognized_keys":
      return { path: "", message: `unknown option: ${issue.keys.join(", ")}` };
    case "invalid_type": {
      if (valueAt(input, issue.path) === undefined) return { path, message: withFix("is missing") };
      return { path, message: withFix(`must be ${TYPE_WORDS[String(issue.expected)] ?? String(issue.expected)}`) };
    }
    case "too_small": {
      const n = Number(issue.minimum);
      if (issue.origin === "string") return { path, message: withFix(`must be at least ${n} characters`) };
      if (issue.origin === "array") return { path, message: withFix(`must have at least ${n} entries`) };
      return { path, message: withFix(issue.inclusive ? `must be at least ${n}` : `must be more than ${n}`) };
    }
    case "too_big": {
      const n = Number(issue.maximum);
      if (issue.origin === "string") return { path, message: withFix(`must be at most ${n} characters`) };
      if (issue.origin === "array") return { path, message: withFix(`must have at most ${n} entries`) };
      return { path, message: withFix(issue.inclusive ? `must be at most ${n}` : `must be less than ${n}`) };
    }
    case "invalid_format":
      return { path, message: FORMAT[top] ?? withFix(issue.message) };
    case "invalid_value":
      return { path, message: withFix(`must be one of: ${issue.values.map(String).join(", ")}`) };
    case "custom":
      if (top === "github_repo" && issue.message === "owner/repo") return { path, message: FORMAT.github_repo! };
      return { path, message: issue.message };
    default:
      return { path, message: withFix(issue.message) };
  }
}

/** The hint how to fix a variable of this kind. */
function varFix(info: VarInfo): string {
  if (info.kind === "number") {
    if (info.min !== undefined && info.max !== undefined) return `use a number from ${info.min} to ${info.max}`;
    if (info.min !== undefined) return `use a number of at least ${info.min}`;
    if (info.max !== undefined) return `use a number of at most ${info.max}`;
    return "use a number";
  }
  if (info.kind === "yes_no") return "use yes or no";
  if (info.kind === "choice" && info.choices?.length) return `use one of: ${info.choices.join(", ")}`;
  return "";
}

/** The problems of the described variables in `vars`. Undescribed and `set_by_run` variables are skipped. */
function varProblems(input: Record<string, unknown>, describe: DescribeVars): WatcherProblem[] {
  const vars = input.vars;
  if (!isObject(vars)) return [];
  const flow = typeof input.flow === "string" ? input.flow : "default";
  const source = typeof input.source === "string" ? input.source : "issues";
  const info = describe({ flow, source });
  if (!info) return [];
  const out: WatcherProblem[] = [];
  for (const [name, value] of Object.entries(vars)) {
    if (typeof value !== "string" || !Object.hasOwn(info, name) || info[name]!.set_by_run) continue;
    const problem = varValueProblem(info[name]!, value);
    if (problem) {
      const fix = varFix(info[name]!);
      out.push({ path: `vars.${name}`, message: fix ? `${problem}; ${fix}` : problem });
    }
  }
  return out;
}

const NOT_REPO: Record<string, string> = {
  github_repo: "a watcher of a repository does not set github_repo; it is the repository",
  owner: "a watcher of a repository does not set owner; it is the owner of the repository",
};

/** Checks the settings of a watcher of a repository (stored in repo-watchers.json). */
export function validateWatcherSettings(input: unknown, kind: "repo", opts?: WatcherCheckOptions): WatcherCheck<RepoWatcherOptions>;
/** Checks the settings of a watcher of config.yaml or of `scf watch`. */
export function validateWatcherSettings(input: unknown, kind: "file", opts?: WatcherCheckOptions): WatcherCheck<z.infer<typeof WatcherSchema>>;
export function validateWatcherSettings(input: unknown, kind: "repo" | "file", opts: WatcherCheckOptions = {}): WatcherCheck<RepoWatcherOptions> | WatcherCheck<z.infer<typeof WatcherSchema>> {
  if (!isObject(input)) return { ok: false, problems: [{ path: "", message: "the watcher must be an object" }] };
  const problems: WatcherProblem[] = [];
  let subject: Record<string, unknown> = input;
  if (kind === "repo") {
    const { github_repo: _repo, owner: _owner, ...rest } = input;
    if ("github_repo" in input) problems.push({ path: "github_repo", message: NOT_REPO.github_repo! });
    if ("owner" in input) problems.push({ path: "owner", message: NOT_REPO.owner! });
    subject = rest;
  }
  const parsed = (kind === "repo" ? RepoWatcherSchema : WatcherSchema).safeParse(subject);
  if (!parsed.success) for (const i of parsed.error.issues) problems.push(issueProblem(i, subject));
  const named = (...keys: string[]) => !opts.named || keys.some((k) => opts.named!.includes(k));
  // These checks need only their own input to have the right type, so one wrong option does not hide the others.
  if (named("every") && typeof subject.every === "string") {
    const p = intervalProblem(subject.every);
    if (p) problems.push({ path: "every", message: p });
  }
  if (opts.describe && named("vars", "flow", "source")) problems.push(...varProblems(subject, opts.describe));
  if (opts.rules && named("vars", "flow", "source")) problems.push(...settingsRuleProblems(subject, opts.rules));
  if (problems.length || !parsed.success) return { ok: false, problems };
  return { ok: true, watcher: parsed.data } as WatcherCheck<RepoWatcherOptions> | WatcherCheck<z.infer<typeof WatcherSchema>>;
}

/** "path: message" ("message" alone for an empty path). */
export const problemText = (p: WatcherProblem): string => (p.path ? `${p.path}: ${p.message}` : p.message);

/** The first problem as a sentence, plus " (and N more)". */
export function problemsSummary(ps: readonly WatcherProblem[]): string {
  if (!ps.length) return "the watcher is not valid";
  return problemText(ps[0]!) + (ps.length > 1 ? ` (and ${ps.length - 1} more)` : "");
}

/**
 * The problems of the monitor in a config.yaml save: a watcher that is new is checked fully, one that exists is checked only for the
 * options that changed, so a monitor stored with an interval that is refused now can still be switched off.
 * `next` is the raw body; `current` the watchers of the file now. Only the first watcher with a problem is reported.
 */
export function changedWatcherProblems(next: unknown, current: readonly WatcherConfig[]): { id: string; problems: WatcherProblem[] } | undefined {
  if (!Array.isArray(next)) return undefined;
  for (const w of next as unknown[]) {
    if (!isObject(w) || w.source !== "monitor") continue;
    const old = typeof w.id === "string" ? current.find((c) => c.id === w.id) : undefined;
    const oldRecord: Record<string, unknown> | undefined = old ? { ...old } : undefined;
    const named = oldRecord ? Object.keys(w).filter((k) => JSON.stringify(w[k]) !== JSON.stringify(oldRecord[k])) : undefined;
    if (named && !named.length) continue;
    const r = validateWatcherSettings(w, "file", { named });
    if (!r.ok) return { id: typeof w.id === "string" ? w.id : "", problems: r.problems };
  }
  return undefined;
}
