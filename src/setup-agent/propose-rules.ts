/**
 * The rule-based part of the setup agent's watcher proposal (#1303): a draft made from a repository detection, and the one
 * check every candidate (from the rules or from an AI) passes before it is shown. Nothing here starts a process, reads the
 * network or writes a file. The check names a path and a kind of problem, never the value.
 */
import { GuardError, scrub, type GuardOptions } from "../help/guard.js";
import { settingsRuleProblems, type SettingsRules } from "../repos/settings-rules.js";
import { validateWatcherSettings, type DescribeVars, type WatcherProblem } from "../repos/watcher-settings.js";
import type { RepoDetection } from "./detect.js";

export const PROPOSAL_VARS = ["test_cmd", "quick_test_cmd", "static_check_cmd", "main_branch", "develop_branch", "test_lanes"] as const;
const TOP = ["id", "enabled", "source", "flow", "label", "every", "max_per_tick"] as const;
/** Every option a proposal sets, in the order the reasons come out. */
export const PROPOSAL_OPTIONS: readonly string[] = [...TOP, ...PROPOSAL_VARS.map((v) => `vars.${v}`)];
export const REASON_MAX = 160;
export const PROPOSAL_FLOW = "issue-gitflow";

export interface ProposalCandidate {
  watcher: Record<string, unknown>;
  reasons: Record<string, string>;
}
export interface ProposalReason {
  path: string;
  reason: string;
}
/** The options of a proposal, as the validator accepted them. Defaults the config adds later are not part of it. */
export interface ProposedWatcher {
  id: string;
  enabled: boolean;
  source: "issues";
  flow: string;
  label: string;
  every: string;
  max_per_tick: number;
  vars: Record<string, string>;
}
export interface ProposalContext {
  describe: DescribeVars;
  rules: SettingsRules;
  /** Folders whose name must not appear in any text; one of fewer than 4 characters is ignored. */
  privateRoots: readonly string[];
  guard?: GuardOptions;
  /** Ids that are used already. */
  taken?: readonly string[];
}
export type ProposalCheck = { ok: true; watcher: ProposedWatcher; reasons: ProposalReason[] } | { ok: false; problems: WatcherProblem[] };

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const cut = (s: string) => (s.length > REASON_MAX ? `${s.slice(0, REASON_MAX - 3)}...` : s);

const slug = (name: string | undefined) => (name ?? "").replace(/[^\w-]/g, "-").slice(0, 40).replace(/^-+|(?<!-)-+$/g, "") || "issues";

/** The branch names git knows, with the remote's name taken off the remote ones ("origin/main" → "main"). */
function branchNames(d: RepoDetection): Set<string> {
  const out = new Set<string>([...d.branches.local, ...d.branches.remote.map((r) => r.slice(r.indexOf("/") + 1))]);
  for (const b of [d.branches.default, d.branches.current]) if (b) out.add(b);
  return out;
}

const vitestLike = new Set(["vitest", "jest", "pytest"]);

/** A candidate from the detection alone. The reasons name detected files by their relative path, never an absolute one. */
export function draftProposal(d: RepoDetection, o: { repoName?: string; taken?: readonly string[]; rules: SettingsRules }): ProposalCandidate {
  const names = branchNames(d);
  const lint = d.commands.find((c) => c.name === "lint");
  const runner = d.testRunners.find((r) => vitestLike.has(r.name));
  let id = `${slug(o.repoName)}-issues`;
  for (let n = 2; o.taken?.includes(id); n++) id = `${slug(o.repoName)}-issues-${n}`;
  const main = d.branches.default ?? (names.has("main") ? "main" : names.has("master") ? "master" : "main");
  const vars: Record<string, string> = {
    test_cmd: d.test?.command ?? "auto",
    quick_test_cmd: runner ? "auto" : "off",
    static_check_cmd: lint?.command ?? "auto",
    main_branch: main,
    develop_branch: "develop",
    test_lanes: "yes",
  };
  const base = { id, enabled: true, source: "issues", flow: PROPOSAL_FLOW, label: "claude-factory", every: "5m", max_per_tick: 1 };
  // The rule between settings, settled ahead: a test command the Foundry cannot read gets no quick tests and no lanes.
  let unreadable = false;
  if (settingsRuleProblems({ ...base, vars }, o.rules).some((p) => p.path === "vars.test_cmd")) {
    vars.quick_test_cmd = "off";
    vars.test_lanes = "no";
    unreadable = true;
  }
  const reasons: Record<string, string> = {
    id: `Named after the repository; it is unique among the watchers.`,
    enabled: "The watcher starts at once; switch it off to look first.",
    source: "A watcher of issues is the usual start.",
    flow: "The issue-gitflow flow takes an issue to a merged pull request.",
    label: "Issues with this label are picked up.",
    every: "Check for new issues every 5 minutes.",
    max_per_tick: "One issue at a time keeps the cost and the load low.",
    "vars.test_cmd": d.test ? `Found by ${d.test.detector} in ${d.test.path}.` : "No test command was found, so the flow finds it from the project files.",
    "vars.quick_test_cmd": unreadable
      ? "The test command cannot be read, so quick tests are off."
      : runner ? `${runner.name} runs a part of the tests quickly (found in ${runner.path}).` : "No runner for quick tests was found.",
    "vars.static_check_cmd": lint ? `Found by ${lint.detector} in ${lint.path}.` : "No lint command was found, so the flow finds the check itself.",
    "vars.main_branch": d.branches.default ? "This is the default branch of the repository." : names.has(main) ? "This branch exists; no default branch was found." : "No branch was found; main is the usual name.",
    "vars.develop_branch": names.has("develop") ? "This branch exists and takes the feature branches." : "This branch does not exist yet; the flow's default name is kept.",
    "vars.test_lanes": unreadable ? "The test command cannot be read, so tests run as one suite." : "Tests are split into small, medium and large lanes.",
  };
  for (const k of Object.keys(reasons)) reasons[k] = cut(reasons[k]!);
  return { watcher: { ...base, vars }, reasons };
}

// A path starts where no letter, digit, dot, slash, backslash or hyphen comes before it, so a space, a quote, a bracket, a
// colon or a Markdown mark does not hide it. A segment is any run of characters but separators, spaces, quotes, brackets
// and Markdown marks; Unicode letters count. Each pattern is linear: a segment never contains the separator that follows it.
const START = "(?:^|[^\\p{L}\\p{N}./\\\\-])";
const SEG = "[^\\s/\\\\\"'`()\\[\\]{}<>|*]+";
const PATHS: readonly RegExp[] = [
  new RegExp(`${START}/${SEG}/${SEG}`, "u"),
  new RegExp(`${START}~/`, "u"),
  new RegExp(`${START}[A-Za-z]:[\\\\/]`, "u"),
  new RegExp(`${START}\\\\\\\\${SEG}\\\\${SEG}`, "u"),
  /file:\/\//i,
];

/** "secret" when the guard takes something out, "unchecked" when it cannot say (fail closed), "path" for an absolute path. */
export function privateTextProblem(text: string, ctx: Pick<ProposalContext, "privateRoots" | "guard">): "secret" | "path" | "unchecked" | undefined {
  try {
    if (scrub(text, ctx.guard).removed.length > 0) return "secret";
  } catch (e) {
    if (e instanceof GuardError) return "unchecked";
    throw e;
  }
  if (PATHS.some((re) => re.test(text))) return "path";
  if (ctx.privateRoots.some((r) => r.length >= 4 && text.includes(r))) return "path";
  return undefined;
}

const PRIVATE_WORDS = { secret: "the text holds a secret", path: "the text holds an absolute path", unchecked: "the text could not be checked for secrets" } as const;

/** Every text inside a value, with its path. Used on the original values, never on their JSON form (which escapes them). */
export function textsOf(v: unknown, path = "", out: [string, string][] = []): [string, string][] {
  if (typeof v === "string") out.push([path, v]);
  else if (Array.isArray(v)) v.forEach((x, i) => textsOf(x, `${path}.${i}`, out));
  else if (isObject(v)) for (const [k, x] of Object.entries(v)) textsOf(x, path ? `${path}.${k}` : k, out);
  return out;
}

/** The one check for a candidate. Problems say where and what kind, never the value. */
export function checkProposal(c: unknown, d: RepoDetection, ctx: ProposalContext): ProposalCheck {
  const problems: WatcherProblem[] = [];
  const add = (path: string, message: string) => problems.push({ path, message });
  if (!isObject(c) || !isObject(c.watcher) || !isObject(c.reasons)) return { ok: false, problems: [{ path: "", message: "a proposal needs a watcher and reasons" }] };
  const w = c.watcher;
  const vars = isObject(w.vars) ? w.vars : undefined;
  if (!vars) add("vars", "vars must be an object");
  const value = (path: string): unknown => (path.startsWith("vars.") ? vars?.[path.slice(5)] : w[path]);

  for (const k of Object.keys(w)) if (k !== "vars" && !(TOP as readonly string[]).includes(k)) add(k, "this option is not part of a proposal");
  for (const k of Object.keys(vars ?? {})) if (!(PROPOSAL_VARS as readonly string[]).includes(k)) add(`vars.${k}`, "this option is not part of a proposal");
  for (const p of PROPOSAL_OPTIONS) if (value(p) === undefined) add(p, "this option must be set");
  for (const [p, r] of Object.entries(c.reasons)) {
    if (!PROPOSAL_OPTIONS.includes(p)) add(p, "this reason is for an option that is not part of a proposal");
    else if (typeof r !== "string" || r.trim() !== r || r.length < 1 || r.length > REASON_MAX || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(r)) {
      add(p, `the reason must be one line of 1 to ${REASON_MAX} characters`);
    }
  }
  for (const p of PROPOSAL_OPTIONS) if (!Object.hasOwn(c.reasons, p)) add(p, "this option needs a reason");

  if (w.source !== undefined && w.source !== "issues") add("source", "a proposal is for a watcher of issues");
  if (w.flow !== undefined && w.flow !== PROPOSAL_FLOW) add("flow", `a proposal uses the flow ${PROPOSAL_FLOW}`);
  else if (w.flow === PROPOSAL_FLOW) {
    const info = ctx.describe({ flow: PROPOSAL_FLOW, source: "issues" });
    if (!info) add("flow", "the flow cannot be loaded");
    else for (const k of Object.keys(vars ?? {})) if (!Object.hasOwn(info, k)) add(`vars.${k}`, "the flow has no such variable");
  }

  const str = (p: string) => (typeof value(p) === "string" ? (value(p) as string) : undefined);
  const commands = new Set(["auto", "off", ...d.commands.map((x) => x.command), ...(d.test ? [d.test.command] : [])]);
  const test = str("vars.test_cmd");
  if (test !== undefined && test !== "auto" && test !== d.test?.command) add("vars.test_cmd", "use auto or the test command that was found");
  for (const p of ["vars.quick_test_cmd", "vars.static_check_cmd"]) {
    const v = str(p);
    if (v !== undefined && !commands.has(v)) add(p, "use auto, off or a command that was found");
  }
  const flowVars = ctx.rules.flowVars?.({ flow: PROPOSAL_FLOW, source: "issues" });
  const names = branchNames(d);
  for (const [p, def] of [["vars.main_branch", flowVars?.main_branch ?? "main"], ["vars.develop_branch", flowVars?.develop_branch ?? "develop"]] as const) {
    const v = str(p);
    if (v !== undefined && v !== def && !names.has(v)) add(p, "use a branch that was found or the flow's default");
  }

  const checked = validateWatcherSettings(w, "repo", { describe: ctx.describe, rules: ctx.rules });
  if (!checked.ok) {
    for (const p of checked.problems) {
      // The validator's message may quote the value; a problem names the option and the kind of problem, never the value.
      const v = value(p.path);
      const message = typeof v === "string" && v !== "" ? p.message.split(v).join("the value") : p.message;
      if (!problems.some((x) => x.path === p.path)) add(p.path, message);
    }
  }
  if (typeof w.id === "string" && ctx.taken?.includes(w.id)) add("id", "this id is used already");

  const texts = textsOf(w);
  for (const [p, r] of Object.entries(c.reasons)) textsOf(r, `reason ${p}`, texts);
  for (const [p, t] of texts) {
    const why = privateTextProblem(t, ctx);
    if (why) add(p, PRIVATE_WORDS[why]);
  }
  if (problems.length || !checked.ok) return { ok: false, problems: problems.length ? problems : [{ path: "", message: "the watcher is not accepted" }] };

  const a = checked.watcher;
  const watcher: ProposedWatcher = {
    id: a.id, enabled: a.enabled, source: "issues", flow: a.flow, label: a.label, every: a.every, max_per_tick: a.max_per_tick, vars: { ...a.vars },
  };
  const given: Record<string, unknown> = c.reasons;
  const reasons = PROPOSAL_OPTIONS.map((path) => ({ path, reason: String(given[path]) }));
  return { ok: true, watcher, reasons };
}
