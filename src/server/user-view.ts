import { checkMarksOf, checksRevision, publicChecks } from "../engine/plan-checks.js";
import { isRefinementRun, REFINEMENT_SOURCE } from "../auth/run-owner.js";
import type { WatcherConfig } from "../config.js";
import { explainError } from "../errors.js";
import { retriesOf, type RunRetries } from "../engine/auto-retry.js";
import { PLAN_POINT_LIMITS, type PlanPoint } from "../engine/plan-points.js";
import { TASK_LINE_MAX, ticketTitleOf, type RunStatus, type RunSummary } from "../engine/state.js";
import { isExplanationLine, LOG_NOTES } from "../policy/explain.js";
import { REASON_CODES } from "../policy/reasons.js";
import { BOUNDARIES } from "../policy/schema.js";
import { usesTask } from "../flow/publish.js";
import { REFINE_ROUND_FLOW } from "../flow/usage.js";
import { beforeDecided, trackingWatcher, type NextStep } from "../next-step.js";
import { runOrigin } from "../your-turn.js";
import type { RunSkillView } from "./skill-view.js";
import { WORKSPACE_REMOVED_NOTE } from "../engine/workspace-cleanup.js";

/**
 * What a user may see of a run. Everything is built from a list of fields (never "all fields except"), so a field added
 * to the run later stays hidden until it is added here: no costs, no tokens, no agent or model, no step output, no
 * transcripts, no settings, no folders. The log is rebuilt line by line from known shapes.
 */
export interface UserStep { id: string; type: string; visit: number; ok: boolean; error?: string; startedAt: string; durationMs: number; slotWaitMs?: number; parent?: string;
  /** True when this step is a push to main that worked (its output said PUSHED:); the output itself is never sent. */
  pushed?: true }

/** One line of an issue's acceptance criteria. */
export interface Criterion { text: string; done: boolean }
export const CRITERIA_MAX = 30;
export const CRITERION_CHARS = 300;

/** How many full test suites a run ran, and how long its steps waited for test slots in all. */
export interface RunTestCounts { fullSuites: number; slotWaitMs: number }

/**
 * Pure. Undefined (not known, never 0) for a run that was not recorded from its start (older runs, also when resumed) and
 * for a run with a step whose test runs could not be recorded.
 */
export function testCountsOf(s: Pick<RunSummary, "testRecording" | "testCountsUnknown" | "history">): RunTestCounts | undefined {
  if (s.testRecording !== 1 || s.testCountsUnknown || (s.history ?? []).some((h) => h?.testRunsMissing)) return undefined;
  let fullSuites = 0;
  let slotWaitMs = 0;
  for (const h of s.history ?? []) {
    const full: unknown = h?.testRuns?.full;
    if (Number.isSafeInteger(full) && (full as number) > 0) fullSuites += full as number;
    const wait: unknown = h?.slotWaitMs;
    if (typeof wait === "number" && Number.isFinite(wait) && wait > 0) slotWaitMs += wait;
  }
  return { fullSuites, slotWaitMs };
}

export interface UserRun {
  /** Absent when not known (see testCountsOf). */
  tests?: RunTestCounts;
  /** The title of the issue the run works on, and its acceptance criteria (plain issue text, capped). */
  issueTitle?: string; criteria?: Criterion[];
  /** Checks a person can try, their marks and the revision of the check set (sent back with a mark); no account ids. */
  checks?: { id: string; try: string; expect: string; source: "plan" | "person"; worked?: string }[]; checksRev?: string; checkMarks?: Record<string, { mark: "works" | "not-quite"; at: string }>;
  runId: string; flow: string; task: string; status: RunStatus; startedAt: string; finishedAt?: string;
  branch?: string; resumes?: number; envRestarts?: number; owner?: string; superseded?: boolean;
  /** When the run was archived; absent when it is not. */
  archivedAt?: string;
  /** When the clean-up removed the run's workspace folder, and what that means (a resume clones again). Absent: not removed. */
  workspaceRemovedAt?: string; workspaceNote?: string;
  /** The id of the refinement session the run reads for (an architect run). */
  refinement?: string;
  /** Automatic retries after a time limit, worked out on the server (numbers, a flag and a fixed word: no reason, no output). */
  retries?: RunRetries;
  vars: Record<string, string>;
  flowDef: { name: string; steps: { id: string; type: string; description?: string }[]; publish?: { enabled: boolean; version: number } };
  history: UserStep[]; state: { next: string | null };
  waiting?: { stepId: string; message: string; since: string }; next?: NextStep;
  /** What the plan took from the request (`asked`) and what it assumed (`assumed`): only the kind and the text. Absent when there are none. */
  planPoints?: PlanPoint[];
  /** What a step handed on in outputs.json (release-build: release_url, release_tag, release_files). Already limited and redacted. */
  outputs?: Record<string, string>;
  /** The questions of a run that stopped to ask them: the output of that one step, nothing else. */
  questions?: string;
  /** What was answered on the run page, oldest first. */
  answers?: { at: string; text: string }[];
  /** Present (true) only when an answer sent now would be accepted. */
  canAnswer?: true;
  /** Present only while the run is running and its test runs are paused by the load governor: since when (ISO time). */
  paused?: { since: string };
  /** Present only while a step waits for a place on a local model (#1584): since when (ISO time). No model or provider. */
  modelWait?: { since: string };
  /** What was decided about the skills of the plan, when some could not be used: the sentences the run itself wrote, no paths. */
  /** The skills of the run for its page: built by `runSkillView` with `admin: false`. */
  skillView?: RunSkillView;
  skills?: { action: "warn" | "stop"; reason?: string; warnings: string[]; unresolved: { id: string; code: string; message: string }[] };
}

/** The skill decision of a run for a user; undefined when every skill resolved or none was asked for. */
export function userSkills(s: Pick<RunSummary, "skillPlan">): UserRun["skills"] {
  const p = s.skillPlan;
  if (!p || (p.action !== "warn" && p.action !== "stop")) return undefined;
  return {
    action: p.action,
    ...(typeof p.reason === "string" ? { reason: p.reason } : {}),
    warnings: (Array.isArray(p.warnings) ? p.warnings : []).filter((w) => typeof w === "string"),
    unresolved: (Array.isArray(p.unresolved) ? p.unresolved : []).map((u) => ({ id: u.id, code: u.code, message: u.message })),
  };
}

/** The plan points of a run for a user: well-formed entries only, `kind` and `text` copied, at most the limit; undefined when none are left. */
export function userPlanPoints(s: { planPoints?: unknown }): PlanPoint[] | undefined {
  if (!Array.isArray(s.planPoints)) return undefined;
  const out: PlanPoint[] = [];
  for (const p of s.planPoints as unknown[]) {
    const q = p as { kind?: unknown; text?: unknown } | null;
    if (!q || typeof q !== "object") continue;
    if ((q.kind !== "asked" && q.kind !== "assumed") || typeof q.text !== "string" || q.text.trim() === "") continue;
    out.push({ kind: q.kind, text: q.text });
    if (out.length >= PLAN_POINT_LIMITS.points) break;
  }
  return out.length ? out : undefined;
}

const QUESTION_STEPS = ["send_back", "ask_for_info"];
const MAX_QUESTIONS = 4000;

/** The text of the questions a run stopped with, taken from the step that asks them. */
export function questionsOf(s: RunSummary): string | undefined {
  if (s.status !== "stopped") return undefined;
  const m = /stopped at step "(?:[\w-]+\/)*([\w-]+)"/.exec(s.reason ?? "");
  if (!m || !QUESTION_STEPS.includes(m[1]!)) return undefined;
  const step = [...(s.history ?? [])].reverse().find((h) => h.id.split("/").at(-1) === m[1]);
  const text = beforeDecided(step?.output ?? "").trim();
  return text ? text.slice(0, MAX_QUESTIONS) : undefined;
}

/** Why a run cannot take an answer on its page; undefined when it can. Reads the run and the watchers, not the queue. */
export function answerBlock(s: RunSummary, watchers: WatcherConfig[]): string | undefined {
  if (isRefinementRun(s.source)) return "this run belongs to a refinement session; ask the architect again from that session";
  if (!questionsOf(s) || !s.state?.next) return "this run did not stop with questions";
  if (runOrigin(s.source) !== "hand" && trackingWatcher(watchers, s)) return "a watcher follows this run; answer on the issue";
  if (!s.flowDef?.steps || !usesTask(s.flowDef)) return "the flow of this run does not read the task, so it cannot read an answer";
  return undefined;
}

export const USER_ERROR = "something went wrong on the server; ask the administrator";

const PATH_HIDDEN = "(folder)";
const upper = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
/** The type of a step as a user reads it: the agent that runs a step is not named. */
const userType = (t: string) => (t === "claude" ? "agent" : t);

/** One sentence for a raw step or run error: no command, path, setting or money. */
export function userError(raw: string): string {
  const t = raw.trim();
  if (/^cancelled/.test(t)) return "It was cancelled";
  if (/^output (matched fail_if|did not match pass_if)/.test(t)) return "Its output did not pass the check of the step";
  if (/^failed: /.test(t)) return "One of its steps failed";
  if (/^usage limit reached/.test(t)) return "The usage limit was reached";
  if (/^signed out —/.test(t)) return "The Foundry is signed out of its AI account";
  if (/^your daily limit is reached/.test(t)) return "Your limit for today is reached";
  return upper(explainError(t, "run", true).why);
}

/** Replaces the folders of a run (workspace, run folder, repository) in every string of a value. The longest path goes first; a path of one character or less (like "/") is ignored. */
export function hidePaths<T>(value: T, s: { workdir?: string; runDir?: string; movedFrom?: string; repo?: string } = {}): T {
  const paths = [...new Set([s.workdir, s.runDir, s.movedFrom, s.repo].filter((p): p is string => typeof p === "string" && p.length > 1))].sort((a, b) => b.length - a.length);
  if (!paths.length) return value;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return paths.reduce((t, p) => t.split(p).join(PATH_HIDDEN), v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}

/** A record for a user: the repository only when it is `owner/name`, never a folder of the server. */
export function userRecord(n: NextStep): NextStep {
  // The kind is a code the page reads; a user gets the generic limit kind, never the one named after money.
  const out = n.kind === "daily_budget" ? { ...n, kind: "usage_limit" as const } : n;
  return /^[\w.-]+\/[\w.-]+$/.test(out.repo) ? out : { ...out, repo: "" };
}

/** The run as an administrator gets it: everything, plus what the page needs worked out. */
export function adminRun<T extends RunSummary>(r: T) {
  const refinement = refinementSessionOf(r.source);
  const retries = retriesOf(r);
  // The revision the page sends back with a mark (see userRun): a stale administrator page is refused too.
  const rev = Array.isArray(r.checks) && r.checks.length ? { checksRev: checksRevision(r.checks) } : {};
  const tests = testCountsOf(r);
  return { ...r, ...(typeof r.workspaceRemovedAt === "string" ? { workspaceNote: WORKSPACE_REMOVED_NOTE } : {}), ...(refinement ? { refinement } : {}), ...(retries ? { retries } : {}), ...(tests ? { tests } : {}), ...rev };
}

/**
 * The acceptance criteria of a ticket text: the bullets under a heading "Acceptance criteria", before the first comment.
 * Pure. A heading or an unindented paragraph ends the list; blank and indented lines are skipped.
 */
export function criteriaOf(text: unknown): Criterion[] {
  if (typeof text !== "string") return [];
  const lines = text.split(/\r?\n/);
  const cut = lines.findIndex((l) => /^--- comment by /.test(l));
  const body = cut < 0 ? lines : lines.slice(0, cut);
  const start = body.findIndex((l) => /^#{1,6}\s+acceptance criteria\s*(?::\s*)?$/i.test(l));
  if (start < 0) return [];
  const out: Criterion[] = [];
  for (const line of body.slice(start + 1)) {
    if (/^#{1,6}\s/.test(line)) break;
    if (line.trim() === "" || /^(\s{4,}|\t)/.test(line)) continue;
    const m = /^ {0,3}[-*]\s+(?!\s)(?:\[([ xX])\]\s+(?!\s))?(.*\S)\s*$/.exec(line);
    if (!m) break;
    out.push({ text: [...m[2]!].slice(0, CRITERION_CHARS).join(""), done: /x/i.test(m[1] ?? "") });
    if (out.length >= CRITERIA_MAX) break;
  }
  return out;
}

/** The issue title and the acceptance criteria of a run, for its page. Each is left out when there is none. */
export function storyOf(s: RunSummary): { issueTitle?: string; criteria?: Criterion[] } {
  const ticket = s.state?.steps?.pull_ticket?.output;
  const title = [...ticketTitleOf(ticket)].slice(0, TASK_LINE_MAX).join("");
  let criteria = criteriaOf(ticket);
  if (criteria.length === 0 && !refinementSessionOf(s.source)) criteria = criteriaOf(s.task);
  return { ...(title !== "" ? { issueTitle: title } : {}), ...(criteria.length ? { criteria } : {}) };
}

/** The session id in "refinement <uuid>", else undefined. */
export function refinementSessionOf(source?: string): string | undefined {
  if (typeof source !== "string" || !source.startsWith(REFINEMENT_SOURCE)) return undefined;
  const id = source.slice(REFINEMENT_SOURCE.length);
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? id : undefined;
}

/**
 * The task a user sees. A round or question of the architect has the whole talk as its task (the idea, the brief, the
 * answers); a user sees its first line only.
 */
export const userTask = (flow: string | undefined, source: string | undefined, task: string): string =>
  flow === REFINE_ROUND_FLOW && refinementSessionOf(source) ? (task.split("\n", 1)[0] ?? "") : task;

/** The user's view of a run (see the note at the top). Tolerates runs of older versions. */
export function userRun(s: RunSummary & { next?: NextStep; superseded?: boolean; canAnswer?: boolean; skillView?: RunSkillView; paused?: { since: string }; issueTitle?: string; criteria?: Criterion[] }): UserRun {
  const shown = new Set(["github_repo", "issue"]);
  for (const [k, spec] of Object.entries(s.flowDef?.publish?.vars ?? {})) if (spec.mode === "fixed" || spec.mode === "input") shown.add(k);
  const vars = Object.fromEntries(Object.entries(s.vars ?? {}).filter(([k]) => shown.has(k)));
  const publish = s.flowDef?.publish;
  const tests = testCountsOf(s);
  const out: UserRun = {
    runId: s.runId, flow: s.flow, task: userTask(s.flow, s.source, s.task), status: s.status, startedAt: s.startedAt,
    ...(s.finishedAt !== undefined ? { finishedAt: s.finishedAt } : {}),
    ...(s.branch !== undefined ? { branch: s.branch } : {}),
    ...(s.resumes !== undefined ? { resumes: s.resumes } : {}),
    ...(s.envRestarts ? { envRestarts: s.envRestarts } : {}),
    ...(retriesOf(s) ? { retries: retriesOf(s) } : {}),
    ...(s.owner !== undefined ? { owner: s.owner } : {}),
    ...(tests ? { tests } : {}),
    ...(s.superseded ? { superseded: true } : {}),
    ...(typeof s.archivedAt === "string" ? { archivedAt: s.archivedAt } : {}),
    ...(typeof s.workspaceRemovedAt === "string" ? { workspaceRemovedAt: s.workspaceRemovedAt, workspaceNote: WORKSPACE_REMOVED_NOTE } : {}),
    ...(refinementSessionOf(s.source) ? { refinement: refinementSessionOf(s.source) } : {}),
    vars,
    flowDef: {
      name: s.flowDef?.name ?? s.flow,
      steps: (s.flowDef?.steps ?? []).map((st) => ({ id: st.id, type: userType(st.type), ...(st.description !== undefined ? { description: st.description } : {}) })),
      ...(publish ? { publish: { enabled: publish.enabled, version: publish.version } } : {}),
    },
    history: (s.history ?? []).map((h) => ({
      id: h.id, type: userType(h.type), visit: h.visit, ok: h.ok,
      ...(h.error ? { error: userError(h.error) } : {}),
      startedAt: h.startedAt, durationMs: h.durationMs,
      ...(h.slotWaitMs ? { slotWaitMs: h.slotWaitMs } : {}),
      ...(h.parent !== undefined ? { parent: h.parent } : {}),
      ...(h.ok && String(h.id ?? "").split("/").at(-1) === "push_main" && /^PUSHED:/m.test(h.output ?? "") ? { pushed: true as const } : {}),
    })),
    state: { next: s.state?.next ?? null },
    ...(s.waiting ? { waiting: { stepId: s.waiting.stepId, message: s.waiting.message, since: s.waiting.since } } : {}),
    ...(s.next ? { next: userRecord(s.next) } : {}),
    ...(questionsOf(s) ? { questions: questionsOf(s) } : {}),
    ...(Array.isArray(s.answers) && s.answers.length ? { answers: s.answers.map((a) => ({ at: a.at, text: a.text })) } : {}),
    ...(s.outputs && Object.keys(s.outputs).length ? { outputs: s.outputs } : {}),
    ...(s.canAnswer ? { canAnswer: true as const } : {}),
    ...(typeof s.paused?.since === "string" ? { paused: { since: s.paused.since } } : {}),
    ...(typeof s.modelWait?.since === "string" ? { modelWait: { since: s.modelWait.since } } : {}),
    ...(userSkills(s) ? { skills: userSkills(s) } : {}),
    ...(s.skillView ? { skillView: s.skillView } : {}),
    ...(userPlanPoints(s) ? { planPoints: userPlanPoints(s) } : {}),
    ...(Array.isArray(s.checks) && s.checks.length ? { checks: publicChecks(s.checks), checksRev: checksRevision(s.checks) } : {}),
    ...(Object.keys(checkMarksOf(s)).length ? { checkMarks: checkMarksOf(s) } : {}),
    ...(s.issueTitle ? { issueTitle: s.issueTitle } : {}),
    ...(s.criteria?.length ? { criteria: s.criteria.map((c) => ({ text: c.text, done: c.done })) } : {}),
  };
  return hidePaths(out, s);
}

/** A tool as a user reads it: its name when it is a plain one (Write, Bash), else just "tool". Never its arguments. */
const toolName = (raw: string) => (/^[A-Z][A-Za-z]*$/.test(raw) ? raw : "tool");

/** The sentences `resumeRun` answers with when a run cannot start; they hold no folder or setting. */
const START_FAILURES: RegExp[] = [
  /^run [\w-]+ not found$/,
  /^run [\w-]+ is not waiting for approval$/,
  /^run is waiting for approval: approve or reject it$/,
  /^run already succeeded \(pass a step to re-run from\)$/,
  /^the run's workspace no longer exists$/,
  /^nothing to resume$/,
  /^RUN_IN_ARCHIVE: this run was moved to runs-archive; it can be read but not resumed or changed$/,
  /^unknown step "[\w./-]+"$/,
  /^this run was created by an older version of Spaghetti Code Foundry and can't be resumed$/,
];

const escapeRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const POLICY_LINE = new RegExp(
  `^· policy ([a-z0-9][a-z0-9._-]{0,99}) ([A-Za-z0-9][A-Za-z0-9._+-]{0,63}) \\[(?:mandatory|repository|optional)\\] · ([a-z.]+)(?: ([\\w./-]+))?: (allow|warn|require_approval|deny) \\(([a-z0-9.-]+)(?:, rule [a-z0-9._-]+)?\\)(?: · wins)? — (${LOG_NOTES.map(escapeRe).join("|")})((?: · seen \\d+ times, first at \\S+, now \\S+)?)$`,
);

/** One anchored pattern and one rebuild function per known shape of a log line; the first match wins. A rebuild returns the line without what a user may not see. */
const LOG_SHAPES: [RegExp, (m: RegExpExecArray) => string | undefined][] = [
  // A policy decision: outcome, code, policy id and version. Layer, rule and "wins" are for admins and are left out.
  [POLICY_LINE, (m) => {
    if (!(BOUNDARIES as readonly string[]).includes(m[3]!) || !(REASON_CODES as readonly string[]).includes(m[6]!)) return undefined;
    return `· policy ${m[1]} ${m[2]} · ${m[3]}${m[4] ? ` ${m[4]}` : ""}: ${m[5]} (${m[6]}) — ${m[7]}${m[8] ?? ""}`;
  }],
  [/^  Why: /, (m) => (isExplanationLine(m.input) ? m.input : undefined)],
  [/^run ([\w-]+) · flow (\S+) · (.*?)(?: \(branch (\S+)\))?$/, (m) => `run ${m[1]} · flow ${m[2]}${m[4] ? ` (branch ${m[4]})` : ""}`],
  [/^↻ resuming run ([\w-]+) at "([\w./-]+)"(?: \((approved|rejected)\))?$/, (m) => `↻ resuming run ${m[1]} at "${m[2]}"${m[3] ? ` (${m[3]})` : ""}`],
  [/^▶ ([\w./-]+) \((claude|shell|approval|parallel|flow)(?:, visit (\d+))?\)$/, (m) => `▶ ${m[1]} (${userType(m[2]!)}${m[3] ? `, visit ${m[3]}` : ""})`],
  [/^([✔✘]) ([\w./-]+) \((\d+(?:\.\d+)?)s(?:, \$\d+(?:\.\d+)?)?(?:, \d+k tok)?\)(?: — (.*))?$/, (m) => `${m[1]} ${m[2]} (${m[3]}s)${m[4] ? ` — ${userError(m[4])}` : ""}`],
  [/^  ⇉ running ([\w./, -]+) in parallel$/, (m) => `  ⇉ running ${m[1]} in parallel`],
  [/^⏸ waiting for approval: (.*)$/, (m) => `⏸ waiting for approval: ${m[1]}`],
  [/^✘ could not start: (.*)$/, (m) => `✘ could not start: ${START_FAILURES.some((re) => re.test(m[1]!)) ? m[1] : USER_ERROR}`],
  // Which agent and model works, and why it does not resume, are the setup.
  // The skill decision of the run: ids and codes are validated and the sentences are the run's own.
  [/^⚠ (skill [a-z0-9-]+ \[[a-z-]+\]: .*)$/, (m) => `⚠ ${m[1]}`],
  [/^■ (skills not resolved: .*)$/, (m) => `■ ${m[1]}`],
  [/^    · agent /, () => undefined],
  [/^    · not resuming /, () => undefined],
  [/^    · ([^\s:]+)(?::.*)?$/, (m) => `    · ${toolName(m[1]!)}`],
  [/^    ⚠ blocked: ([^\s:]+)(?::.*)?$/, (m) => `    ⚠ blocked: ${toolName(m[1]!)}`],
];

/** A log line for a user, or `undefined` to leave it out (a line of no known shape, or one about budgets and models). Only the first line of an event is read. */
export function userLogLine(line: string): string | undefined {
  const first = line.split("\n")[0]!;
  for (const [re, make] of LOG_SHAPES) {
    const m = re.exec(first);
    if (m) return make(m);
  }
  return undefined;
}

/** The answer to a changing call while the server moves to a new data folder. The folder is for the administrator only. */
export function movedText(moved: string, admin: boolean): string {
  return admin ? `the data folder moved to ${moved}; the server restarts onto it — try again in a minute` : "the server restarts — try again in a minute";
}
