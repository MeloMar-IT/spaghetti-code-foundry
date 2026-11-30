import { z } from "zod";
import { isLocalRepoName } from "../auth/local-name.js";
import { sinceMs } from "../since-date.js";
import { guardExcerpt, type GuardOptions } from "./guard.js";
import type { Asker, Source } from "./turn.js";
import { isWorkspacePathSyntax } from "./workspace-paths.js";

/**
 * The look-ups Ask Foundry can ask the server for while it answers: a fixed list of read-only tools. Pure: what the
 * tools are, how a request of a model is checked, and the words about them. The server carries a call out
 * (`server/help-tools.ts`). A model call itself never has a tool: a request is only a text it answers with.
 */

export const TOOL_NAMES = ["list_runs", "show_run", "step_log", "failing_tests", "issue", "issue_pulls", "github_status", "workspace_status", "workspace_diff", "workspace_log", "read_file"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

const ListRunsSchema = z
  .object({
    status: z.enum(["running", "succeeded", "failed", "cancelled", "stopped", "waiting"]).optional(),
    repo: z.string().max(200).regex(/^[\w.-]+\/[\w.-]+$/).optional(),
    flow: z.string().regex(/^[\w.-]{1,100}$/).optional(),
    q: z.string().min(1).max(100).optional(),
    since: z.string().max(40).refine((v) => sinceMs(v) !== undefined).optional(),
    archived: z.boolean().optional(),
  })
  .strict();
export type ListRunsArgs = z.infer<typeof ListRunsSchema>;

const ShowRunSchema = z.object({ id: z.string().regex(/^[\w-]{1,100}$/) }).strict();
export type ShowRunArgs = z.infer<typeof ShowRunSchema>;

/** The lines a `step_log` tail gives when no number is asked. */
export const STEP_LOG_TAIL_DEFAULT = 30;

const StepLogSchema = z
  .object({
    id: ShowRunSchema.shape.id,
    step: z.number().int().min(0).max(9999),
    tail: z.number().int().min(1).max(100).optional(),
    search: z.string().min(1).max(100).optional(),
  })
  .strict()
  .refine((a) => a.tail === undefined || a.search === undefined);
export type StepLogArgs = z.infer<typeof StepLogSchema>;

const FailingTestsSchema = z.object({ id: ShowRunSchema.shape.id }).strict();
export type FailingTestsArgs = z.infer<typeof FailingTestsSchema>;

/** A repository as a look-up names it: GitHub's `owner/name` (never a `.` or `..` part) or a local project. */
const RepoName = z
  .string()
  .max(200)
  .refine((v) => isLocalRepoName(v) || (/^[\w.-]+\/[\w.-]+$/.test(v) && !v.split("/").some((p) => p === "." || p === "..")));
/** The number of an issue; digits as text are taken too. */
const IssueNumber = z.union([z.number(), z.string().regex(/^\d{1,9}$/).transform(Number)]).pipe(z.number().int().min(1).max(999_999_999));

/** A branch name that may stand in a command line: it cannot become an option. */
export const BRANCH_PATTERN = /^(?!-)(?!.*\.\.)[\w./-]{1,200}$/;

/** The most comments one look-up of an issue shows, and how many it shows when none is asked for. */
export const COMMENTS_MAX = 6;
export const COMMENTS_DEFAULT = 5;

const IssueSchema = z.object({ repo: RepoName, number: IssueNumber, comments: z.number().int().min(1).max(COMMENTS_MAX).optional() }).strict();
export type IssueArgs = z.infer<typeof IssueSchema>;

const IssuePullsSchema = z
  .object({ repo: RepoName, issue: IssueNumber.optional(), branch: z.string().regex(BRANCH_PATTERN).optional() })
  .strict()
  .refine((a) => (a.issue === undefined) !== (a.branch === undefined));
export type IssuePullsArgs = z.infer<typeof IssuePullsSchema>;

const GithubStatusSchema = z.object({}).strict();

// ---- the look-ups in the workspace of a run (#972), each with its read cap -----------------------------

/** The most entries of a status, commits of a log (and how many when none are asked), lines of a file read, and characters of a text. */
export const STATUS_ENTRIES = 40;
export const LOG_MAX = 20;
export const LOG_DEFAULT = 10;
export const FILE_LINES_MAX = 200;
export const TEXT_CHARS = 1000;

const RunId = z.string().regex(/^[\w-]{1,100}$/);
const RelPath = z.string().refine(isWorkspacePathSyntax);
const Line = z.number().int().min(1).max(1_000_000);

const StatusSchema = z.object({ id: RunId }).strict();
const DiffSchema = z.object({ id: RunId, path: RelPath.optional() }).strict();
export type WorkspaceDiffArgs = z.infer<typeof DiffSchema>;
const LogSchema = z.object({ id: RunId, n: z.number().int().min(1).max(LOG_MAX).optional() }).strict();
export type WorkspaceLogArgs = z.infer<typeof LogSchema>;
const FileSchema = z
  .object({ id: RunId, path: RelPath, from: Line.optional(), to: Line.optional() })
  .strict()
  .refine((a) => a.to === undefined || (a.to >= (a.from ?? 1) && a.to - (a.from ?? 1) < FILE_LINES_MAX));
export type ReadFileArgs = z.infer<typeof FileSchema>;

export type ToolCall =
  | { tool: "list_runs"; args: ListRunsArgs }
  | { tool: "show_run"; args: ShowRunArgs }
  | { tool: "step_log"; args: StepLogArgs }
  | { tool: "failing_tests"; args: FailingTestsArgs }
  | { tool: "issue"; args: IssueArgs }
  | { tool: "issue_pulls"; args: IssuePullsArgs }
  | { tool: "github_status"; args: z.infer<typeof GithubStatusSchema> }
  | { tool: "workspace_status"; args: ShowRunArgs }
  | { tool: "workspace_diff"; args: WorkspaceDiffArgs }
  | { tool: "workspace_log"; args: WorkspaceLogArgs }
  | { tool: "read_file"; args: ReadFileArgs };

export interface ToolDef {
  name: ToolName;
  readOnly: true;
  /** The API call that reads the same thing: its rule decides who may make the look-up. None: it reads a public page. */
  call?: { method: "GET"; path: "runs" | "runs/:id" | "runs/:id/diff" | "runs/:id/transcript/:n" | "your-turn/detail" };
  description: string;
  /** The most one look-up gives: characters of text, and entries or lines where it gives those. */
  cap?: { chars: number; items?: number };
  args: z.ZodType;
}

export const TOOLS: readonly ToolDef[] = [
  {
    name: "list_runs",
    readOnly: true,
    call: { method: "GET", path: "runs" },
    description: 'The newest runs this person may see. `args`, all optional: "status" (running, succeeded, failed, cancelled, stopped or waiting), "repo" ("owner/name"), "flow", "q" (words to search for), "since" (an ISO date), "archived" (true or false).',
    args: ListRunsSchema,
  },
  {
    name: "show_run",
    readOnly: true,
    call: { method: "GET", path: "runs/:id" },
    description: 'The detail of one run: its steps, errors, status and what happens next. `args`: "id" (the id of the run).',
    args: ShowRunSchema,
  },
  {
    name: "step_log",
    readOnly: true,
    call: { method: "GET", path: "runs/:id/transcript/:n" },
    description: 'Lines of the log of one step, only of a run this person started and only when their role may open the transcript of a step. `args`: "id" (the id of the run), "step" (the number show_run names for the step), and at most one of "tail" (the last lines, 1 to 100, default 30) or "search" (plain text of 1 to 100 characters, any case; shows the lines around the matches).',
    args: StepLogSchema,
  },
  {
    name: "failing_tests",
    readOnly: true,
    call: { method: "GET", path: "runs/:id/transcript/:n" },
    description: 'The failing tests of one run, from its test log, with the error text around them and the end of that log. Only of a run this person started and only when their role may open the transcript of a step. `args`: "id" (the id of the run).',
    args: FailingTestsSchema,
  },
  {
    name: "issue",
    readOnly: true,
    call: { method: "GET", path: "your-turn/detail" },
    description: `An issue of a repository of this person: title, state, labels and its newest comments. \`args\`: "repo" ("owner/name", or a local project), "number", and optionally "comments" (1 to ${COMMENTS_MAX}, default ${COMMENTS_DEFAULT}).`,
    args: IssueSchema,
  },
  {
    name: "issue_pulls",
    readOnly: true,
    call: { method: "GET", path: "your-turn/detail" },
    description: 'The pull requests of an issue or of a branch: number, state, title, branch and a summary of the checks. `args`: "repo" ("owner/name") and exactly one of "issue" (its number) or "branch".',
    args: IssuePullsSchema,
  },
  {
    name: "github_status",
    readOnly: true,
    description: "GitHub's public status page: the overall status, open incidents and parts that do not work normally. No `args`.",
    args: GithubStatusSchema,
  },
  {
    name: "workspace_status",
    readOnly: true,
    call: { method: "GET", path: "runs/:id/diff" },
    description: `What is not committed in the workspace of a run: staged, changed and new files, at most ${STATUS_ENTRIES}. \`args\`: "id" (the id of the run).`,
    cap: { chars: TEXT_CHARS, items: STATUS_ENTRIES },
    args: StatusSchema,
  },
  {
    name: "workspace_diff",
    readOnly: true,
    call: { method: "GET", path: "runs/:id/diff" },
    description: `What a run changed, at most ${TEXT_CHARS} characters of the diff. \`args\`: "id" (the id of the run) and, optional, "path" (one file, relative to the workspace).`,
    cap: { chars: TEXT_CHARS },
    args: DiffSchema,
  },
  {
    name: "workspace_log",
    readOnly: true,
    call: { method: "GET", path: "runs/:id/diff" },
    description: `The last commits in the workspace of a run. \`args\`: "id" (the id of the run) and, optional, "n" (1 to ${LOG_MAX}, default ${LOG_DEFAULT}).`,
    cap: { chars: TEXT_CHARS, items: LOG_MAX },
    args: LogSchema,
  },
  {
    name: "read_file",
    readOnly: true,
    call: { method: "GET", path: "runs/:id/diff" },
    description: `Lines of one file in the workspace of a run, at most ${FILE_LINES_MAX} lines and ${TEXT_CHARS} characters. \`args\`: "id" (the id of the run), "path" (relative to the workspace) and, optional, "from" and "to" (line numbers). A file that may hold a secret is not read.`,
    cap: { chars: TEXT_CHARS, items: FILE_LINES_MAX },
    args: FileSchema,
  },
];

/** What a look-up gave: a short note for the log, and the sources a reply may cite. */
export interface ToolResult {
  note: string;
  sources: Source[];
}

/** Carries one checked call out, for the asking account as it is now. */
export type ToolRunner = (asker: Asker, call: ToolCall) => Promise<ToolResult>;

export const REFUSED = ["unknown-tool", "bad-request", "bad-arguments"] as const;
export type Refused = (typeof REFUSED)[number];

/** The only words about a refused request: nothing a model sent is repeated. */
export const REFUSED_WORDS: Record<Refused, string> = {
  "unknown-tool": "Refused: there is no such look-up.",
  "bad-request": 'Refused: a look-up request holds only "tool" and "args".',
  "bad-arguments": "Refused: the arguments of this look-up are not accepted.",
};

/** The longest note of a look-up in the log. */
export const NOTE_MAX = 300;

export type ParsedCall = { kind: "reply" } | { kind: "tool"; call: ToolCall } | { kind: "refused"; code: Refused };

const refused = (code: Refused): ParsedCall => ({ kind: "refused", code });

/**
 * What a model's answer asks for. Anything without its own `tool` key is a reply. A request is checked against the
 * list before any tool runs; a free text of it that the guard would change or hold back is not accepted.
 * Throws `GuardError` when a text cannot be checked.
 */
export function parseToolCall(raw: unknown, guard: GuardOptions = {}): ParsedCall {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw) || !Object.hasOwn(raw, "tool")) return { kind: "reply" };
  const o = raw as Record<string, unknown>;
  if (Object.keys(o).some((k) => k !== "tool" && k !== "args")) return refused("bad-request");
  const def = TOOLS.find((t) => t.name === o.tool);
  if (!def) return refused("unknown-tool");
  const args = def.args.safeParse(o.args === undefined ? {} : o.args);
  if (!args.success) return refused("bad-arguments");
  const values = args.data as Record<string, unknown>;
  for (const key of ["q", "repo", "flow", "search", "branch", "path"]) {
    const v = values[key];
    if (typeof v !== "string") continue;
    const g = guardExcerpt(v, guard);
    if (g.withheld || g.removed.length > 0 || g.text !== v) return refused("bad-arguments");
  }
  return { kind: "tool", call: { tool: def.name, args: values } as ToolCall };
}

/** The part of the prompt that offers the look-ups; `left` is how many can still be made. */
export function toolsPart(left: number): string[] {
  return [
    `TOOLS (read-only look-ups the server can do for this person; at most ${left} more). To make one, answer with only this JSON object instead of a reply: {"tool": the name, "args": {…}}. Make one only when the answer needs it; then you are asked again, with what it gave.`,
    ...TOOLS.map((t) => `- ${t.name}: ${t.description}`),
  ];
}
