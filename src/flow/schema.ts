import { z } from "zod";
import { FLOW_SKILL_MODES, SkillIdSchema, STEP_SKILL_MODES, STEP_SKILL_ROLES } from "../skills/schema.js";
import { RESOLVE_RANGE } from "../skills/resolve-rules.js";
import { placeholders, varEnvName } from "../engine/template.js";
import { REPO_OPERATIONS, type RepoOperation } from "../engine/repo-request.js";
import { ConnectorIdListSchema } from "../workspaces/list.js";
import { FLOW_PLUGIN_NAME } from "../plugins/rules.js";
import { GATE_VAR_RE, OUTSIDE_GATE_NAME_RE, OUTSIDE_WAITS } from "../plugins/outside-gates.js";

/** Reserved transition targets. Anything else must be a step id. */
/** next: following step · end: succeed · fail: fail · stop: halt as "stopped" (needs a human). */
export const RESERVED_TARGETS = ["next", "end", "fail", "stop"] as const;

export const PERMISSION_MODES = [
  "acceptEdits",
  "auto",
  "bypassPermissions",
  "default",
  "dontAsk",
  "plan",
] as const;

/** Coding agent CLI that runs a claude-type step. */
export const AGENTS = ["claude", "codex", "copilot"] as const;

/** How hard the agent thinks; more effort = better answers, more tokens. */
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

const stepId = z
  .string()
  .regex(/^[a-zA-Z][\w-]*$/, "step id must start with a letter and contain only letters, digits, _ or -");

const varValue = z.union([z.string(), z.number(), z.boolean()]).transform(String);
const varsRecord = z.record(z.string(), varValue);

/** Names a user may fill in: the same pattern the API accepts for run variables. */
export const VAR_NAME_RE = /^[\w-]+$/;
export const isVarName = (k: string): boolean => VAR_NAME_RE.test(k) && k !== "__proto__";

const shown = { label: z.string().trim().min(1).max(80).optional(), help: z.string().max(300).optional() };

/** How one variable shows to users: hidden (admin default), fixed (shown, read-only) or input (user fills in). */
export const PublishVarSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("hidden") }).strict(),
  z.object({ mode: z.literal("fixed"), ...shown }).strict(),
  z.object({ mode: z.literal("input"), ...shown, default: varValue.optional(), required: z.boolean().optional() }).strict(),
]);

/** What users may run and fill in. `version` is raised by the server on save. */
export const PublishSchema = z
  .object({
    enabled: z.boolean().default(false),
    version: z.number().int().positive().default(1),
    name: z.string().trim().min(1).max(80).optional(),
    description: z.string().max(500).optional(),
    vars: z.record(z.string(), PublishVarSchema).default({}),
  })
  .strict();
export type Publish = z.infer<typeof PublishSchema>;
export type PublishVar = z.infer<typeof PublishVarSchema>;

export const VAR_KINDS = ["number", "yes_no", "text", "list", "choice"] as const;
export const LIST_SEPARATORS = ["comma", "space", "line"] as const;

/** How one variable shows in a form. Runs are not checked against it. */
export const VarInfoSchema = z
  .object({
    ...shown,
    kind: z.enum(VAR_KINDS).default("text"),
    min: z.number().optional(),
    max: z.number().optional(),
    choices: z.array(varValue).min(1).max(50).optional(),
    separator: z.enum(LIST_SEPARATORS).optional(),
    /** The run sets this variable itself (github_repo, issue): no form shows it. */
    set_by_run: z.boolean().optional(),
  })
  .strict();
export type VarInfo = z.infer<typeof VarInfoSchema>;

/** What is wrong with one entry and the variable's default; [] when it fits. `field` is the key to report on; without it the problem is about the default. */
export function varInfoProblems(info: VarInfo, value: string): { field?: string; message: string }[] {
  const out: { field?: string; message: string }[] = [];
  const kind = info.kind;
  if (kind !== "number") {
    if (info.min !== undefined) out.push({ field: "min", message: `min is only for kind number, not ${kind}` });
    if (info.max !== undefined) out.push({ field: "max", message: `max is only for kind number, not ${kind}` });
  }
  if (kind !== "choice" && info.choices !== undefined) out.push({ field: "choices", message: `choices are only for kind choice, not ${kind}` });
  if (kind !== "list" && info.separator !== undefined) out.push({ field: "separator", message: `separator is only for kind list, not ${kind}` });
  if (kind === "number" && info.min !== undefined && info.max !== undefined && info.min > info.max) out.push({ field: "min", message: "min must not be above max" });
  if (kind === "choice") {
    if (!info.choices?.length) out.push({ field: "choices", message: "kind choice needs choices" });
    else {
      const seen = new Set<string>();
      for (const c of info.choices) {
        if (seen.has(c)) out.push({ field: "choices", message: `duplicate choice "${c}"` });
        seen.add(c);
      }
    }
  }
  const problem = varValueProblem(info, value);
  if (problem) out.push({ message: `the default ${problem}` });
  return out;
}

/** What is wrong with a value for this kind and range; undefined when it fits. text and list take any text. */
export function varValueProblem(info: VarInfo, value: string): string | undefined {
  if (info.kind === "number") {
    // Exponent notation too: YAML 0.0000001 becomes the string "1e-7".
    const n = /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value) ? Number(value) : Number.NaN;
    if (!Number.isFinite(n)) return `"${value}" is not a number`;
    if (info.min !== undefined && n < info.min) return `${value} is below min ${info.min}`;
    if (info.max !== undefined && n > info.max) return `${value} is above max ${info.max}`;
  } else if (info.kind === "yes_no") {
    if (value !== "yes" && value !== "no") return `"${value}" must be yes or no`;
  } else if (info.kind === "choice" && info.choices?.length) {
    if (!info.choices.includes(value)) return `"${value}" is not one of the choices`;
  }
  return undefined;
}

const baseStep = {
  id: stepId,
  description: z.string().optional(),
  /** Regex; step only succeeds if its output matches. */
  pass_if: z.string().optional(),
  /** Regex; step fails if its output matches. */
  fail_if: z.string().optional(),
  /** Skipped in top-to-bottom order; only entered via a jump (e.g. an error handler). */
  jump_only: z.boolean().optional(),
  /** Where to go on success: step id | next | end | fail | stop. Default: next. */
  on_success: z.string().optional(),
  /** Where to go on failure: step id | next | end | fail | stop. Default: fail. */
  on_failure: z.string().optional(),
  /** On success, the first route whose regex matches the output decides where to go (before on_success). */
  routes: z.array(z.object({ if: z.string(), goto: z.string() }).strict()).optional(),
  /** When a run that stopped at this step is resumed, restart at this step instead. */
  resume_from: z.string().optional(),
  /** How often this step may run in one flow run (loop guard). */
  max_visits: z.number().int().positive().optional(),
  timeout_sec: z.number().positive().optional(),
};

const WRITE_TOOL = /^(Edit|Write|MultiEdit|NotebookEdit|Bash)\b/;
/** The only tools a reviewer step may name: they read files and nothing else. Anything else (also MCP or plugin tools) is refused. */
const REVIEW_TOOL = /^(Read|Glob|Grep|LS)(\(.*\))?$/;

/** A step that cannot write: plan mode, or dontAsk without a writing tool. */
export function readOnlyStep(
  step: { permission_mode?: string; allowed_tools?: string[] },
  defaults: { permission_mode?: string; allowed_tools?: string[] },
): boolean {
  const mode = step.permission_mode ?? defaults.permission_mode ?? "acceptEdits";
  const tools = step.allowed_tools ?? defaults.allowed_tools ?? [];
  return mode === "plan" || (mode === "dontAsk" && !tools.some((t) => WRITE_TOOL.test(t)));
}

/** Why a step may not run as a reviewer, or undefined. A reviewer is read-only and names only read tools. */
export function reviewerStepProblem(
  step: { permission_mode?: string; allowed_tools?: string[]; resume?: string },
  defaults: { permission_mode?: string; allowed_tools?: string[] },
): string | undefined {
  if (step.resume) return "a reviewer step must be read-only and cannot resume another step's session (the coder's context must stay out)";
  if (!readOnlyStep(step, defaults)) return "a reviewer step must be read-only (permission_mode plan, or dontAsk without Edit, Write or Bash tools)";
  const tools = step.allowed_tools ?? defaults.allowed_tools ?? [];
  const bad = tools.find((t) => !REVIEW_TOOL.test(t));
  return bad === undefined ? undefined : "a reviewer step may allow only the tools Read, Glob, Grep and LS";
}

/** The named command sets a step may ask for with `allow_commands` (see src/agents/command-allow.ts). */
export const ALLOW_COMMAND_SETS = ["images", "project_scripts", "read_only"] as const;
export type AllowCommandSet = (typeof ALLOW_COMMAND_SETS)[number];

/** The roles a step may run as; which agent each one gets is a setting (`roles` in config.yaml). */
export const AGENT_ROLES = ["coder", "reviewer"] as const;

export const ClaudeStepSchema = z
  .object({
    ...baseStep,
    type: z.literal("claude"),
    prompt: z.string().min(1),
    /** Where to go when the agent ends without a result (no result event, or out of time); other failures follow on_failure. */
    on_no_result: z.string().optional(),
    /** Model spec: sonnet · codex · codex:gpt-5 · copilot:gpt-5 · ollama:qwen3-coder · codex:ollama:gpt-oss:20b */
    model: z.string().optional(),
    /** claude (Claude Code, default), codex (OpenAI Codex CLI) or copilot (GitHub Copilot CLI). */
    agent: z.enum(AGENTS).optional(),
    /** Provider name from config (anthropic, openai, ollama, lmstudio, or your own). */
    provider: z.string().optional(),
    /** Which configured agent runs this step (roles.coder / roles.reviewer); a model, agent or provider on the step wins. */
    agent_role: z.enum(AGENT_ROLES).optional(),
    /** An advisory review: when its agent is not signed in, the step fails (follows on_failure) instead of pausing the run. */
    skip_if_signed_out: z.boolean().optional(),
    effort: z.enum(EFFORTS).optional(),
    system_prompt: z.string().optional(),
    permission_mode: z.enum(PERMISSION_MODES).optional(),
    allowed_tools: z.array(z.string()).optional(),
    /** Extra commands the step may run: images (image tools on workspace paths), project_scripts (the repository's build and test scripts) and read_only (read-only git and gh checks). Write steps only. */
    allow_commands: z
      .array(z.enum(ALLOW_COMMAND_SETS))
      .min(1)
      .refine((a) => new Set(a).size === a.length, "must not list a set twice")
      .optional(),
    /** Continue the Claude session of an earlier claude step (by id). */
    resume: z.string().optional(),
    max_budget_usd: z.number().positive().optional(),
    /** Run Claude's bash tool in Claude Code's sandbox (writes limited to the workspace). Default: flow sandbox.claude. */
    sandbox: z.boolean().optional(),
    /** The skill context of this session: coder (default; the full skills) or reviewer (compact REVIEW.md checks; the step must be read-only). */
    skill_role: z.enum(STEP_SKILL_ROLES).optional(),
    /** The skill block of this session: catalog (a planner step; read-only), selected (the locked skills, default) or off (no block; the lock is still verified). */
    skills: z.enum(STEP_SKILL_MODES).optional(),
    /** Repository operations the agent may ask the engine for (carried out after the step by the broker). */
    repo_ops: z
      .array(z.enum(REPO_OPERATIONS))
      .min(1)
      .refine((a) => new Set(a).size === a.length, "must not list an operation twice")
      .optional(),
    /** Only a shell step can sign (#1819): a claude step never gets the signing key. */
    sign: z.never({ error: "sign is only for a shell step; a claude step never gets the signing key" }).optional(),
    /** Approved MCP connectors (#1739) this step may use. Granted only when the workspace or the watcher of the run also allows them. */
    connectors: ConnectorIdListSchema.optional(),
  })
  .strict();

/** The repository operations of a step; never for a reviewer (a stored run may hold an older, unchecked flow). */
export function stepRepoOps(step: Pick<ClaudeStep, "repo_ops" | "skill_role">): readonly RepoOperation[] | undefined {
  return step.skill_role === "reviewer" || !step.repo_ops?.length ? undefined : step.repo_ops;
}

export const ShellStepSchema = z
  .object({
    ...baseStep,
    type: z.literal("shell"),
    run: z.string().min(1),
    /** Run inside a Docker container (flow sandbox.docker_image) — use for steps that execute repo code. */
    sandbox: z.boolean().optional(),
    /** The step talks to the repository's host (gh, git clone/fetch/pull/push/ls-remote). Only these steps will get the repository's credential. */
    repo_access: z.boolean().optional(),
    /** The step's commits and tags are signed with the repository's key when signing is on (#1819). Not with sandbox, not in parallel. */
    sign: z.boolean().optional(),
    /** A test step: before it runs (with "unless_quick": only when no quick test command is set), the engine has the committed code tested by the repository's GitHub Actions (a trusted helper holds the sign-in, not this step) and the step reads the answer. */
    github_tests: z.union([z.boolean(), z.literal("unless_quick")]).optional(),
  })
  .strict();

/** An outside gate (#1772): a gate that a plugin supplies answers instead of a person. Asked at once, then every `every_sec`, for up to `wait_sec`. */
export const OutsideSchema = z
  .object({
    gate: z.string().refine((g) => OUTSIDE_GATE_NAME_RE.test(g) || GATE_VAR_RE.test(g), "must be 1 to 40 lower-case letters, digits or dashes, starting with a letter, or exactly {{vars.<name>}}"),
    wait_for: z.enum(OUTSIDE_WAITS),
    /** A yes counts only when it names the commit of `request.change` (#1722). */
    exact_commit: z.boolean().optional(),
    every_sec: z.number().int().min(5).max(3600).optional(),
    wait_sec: z.number().int().min(10).max(86400).optional(),
  })
  .strict()
  .refine((o) => o.every_sec === undefined || o.wait_sec === undefined || o.every_sec <= o.wait_sec, { message: "every_sec must not be above wait_sec", path: ["every_sec"] });

/** Pauses the run until a human approves (→ on_success) or rejects (→ on_failure). With `outside`, a plugin's gate decides instead. */
export const ApprovalStepSchema = z
  .object({
    ...baseStep,
    type: z.literal("approval"),
    message: z.string().min(1),
    outside: OutsideSchema.optional(),
  })
  .strict();

/** Runs the listed steps concurrently; succeeds when all of them succeed. */
export const ParallelStepSchema = z
  .object({
    ...baseStep,
    type: z.literal("parallel"),
    steps: z.array(stepId).min(2),
  })
  .strict();

/** Runs another flow inline, in the same workspace. */
export const FlowStepSchema = z
  .object({
    ...baseStep,
    type: z.literal("flow"),
    flow: z.string().min(1),
    /** Vars for the sub-flow; values may use {{vars.*}}, {{workdir}}, {{run.*}}. */
    vars: z.record(z.string(), z.string()).optional(),
  })
  .strict();

export const StepSchema = z.discriminatedUnion("type", [
  ClaudeStepSchema,
  ShellStepSchema,
  ApprovalStepSchema,
  ParallelStepSchema,
  FlowStepSchema,
]);

export const DefaultsSchema = z
  .object({
    model: z.string().optional(),
    agent: z.enum(AGENTS).optional(),
    provider: z.string().optional(),
    agent_role: z.enum(AGENT_ROLES).optional(),
    effort: z.enum(EFFORTS).optional(),
    permission_mode: z.enum(PERMISSION_MODES).optional(),
    allowed_tools: z.array(z.string()).optional(),
    max_visits: z.number().int().positive().optional(),
    timeout_sec: z.number().positive().optional(),
    max_budget_usd: z.number().positive().optional(),
  })
  .strict();

export const SandboxSchema = z
  .object({
    /** Default for claude steps: sandbox Claude's bash tool. */
    claude: z.boolean().optional(),
    /** Image for shell steps with `sandbox: true`, e.g. node:22. */
    docker_image: z.string().optional(),
  })
  .strict();

/** How the whole flow gets its skills: planned (the plan gate asks), explicit (the flow names `ids`) or off. */
export const FlowSkillsSchema = z
  .object({
    mode: z.enum(FLOW_SKILL_MODES),
    ids: z.array(SkillIdSchema).min(1).max(RESOLVE_RANGE.include).optional(),
  })
  .strict()
  .superRefine((s, ctx) => {
    if (s.mode === "explicit" && !s.ids) ctx.addIssue({ code: "custom", path: ["ids"], message: "mode explicit needs ids" });
    if (s.mode !== "explicit" && s.ids) ctx.addIssue({ code: "custom", path: ["ids"], message: "ids are only allowed with mode explicit" });
    const seen = new Set<string>();
    s.ids?.forEach((id, i) => {
      if (seen.has(id)) ctx.addIssue({ code: "custom", path: ["ids", i], message: "duplicate skill" });
      seen.add(id);
    });
  });

type AnyStep = z.infer<typeof StepSchema>;

/** Why a template may not use this placeholder, or undefined. `{{context.index}}` is for the prompt of a claude step only. */
export function contextPlaceholderProblem(text: string, allowIndex: boolean): string | undefined {
  for (const p of placeholders(text)) {
    if (p.split(".")[0] !== "context") continue;
    if (p !== "context.index") return `{{${p}}} is not a context value; the only one is {{context.index}}`;
    if (!allowIndex) return "{{context.index}} can only be used in the prompt of a claude step";
  }
  return undefined;
}

/**
 * Check that jumps, routes, resume and parallel references point at known steps.
 * `known` is the set of ids a reference may point at.
 */
export function checkStepRefs(steps: AnyStep[], known: Set<string>, addIssue: (path: (string | number)[], msg: string) => void) {
  const reserved = RESERVED_TARGETS as readonly string[];
  const byId = new Map(steps.map((s) => [s.id, s]));
  steps.forEach((s, i) => {
    const texts: [string[], string | undefined, boolean][] =
      s.type === "claude" ? [[["prompt"], s.prompt, true], [["system_prompt"], s.system_prompt, false]] : s.type === "shell" ? [[["run"], s.run, false]] : s.type === "approval" ? [[["message"], s.message, false]] : [];
    if (s.type === "flow") for (const [k, v] of Object.entries(s.vars ?? {})) texts.push([["vars", k], v, false]);
    for (const [field, text, allowIndex] of texts) {
      const problem = text === undefined ? undefined : contextPlaceholderProblem(text, allowIndex);
      if (problem) addIssue(["steps", i, ...field], problem);
    }
    const target = (t: string | undefined, path: (string | number)[]) => {
      if (t && !reserved.includes(t) && !known.has(t)) addIssue(["steps", i, ...path], `unknown step "${t}"`);
    };
    target(s.on_success, ["on_success"]);
    target(s.on_failure, ["on_failure"]);
    if (s.type === "claude") target(s.on_no_result, ["on_no_result"]);
    s.routes?.forEach((r, j) => {
      target(r.goto, ["routes", j, "goto"]);
      try {
        new RegExp(r.if);
      } catch {
        addIssue(["steps", i, "routes", j, "if"], `invalid regex: ${r.if}`);
      }
    });
    if (s.resume_from && !known.has(s.resume_from)) addIssue(["steps", i, "resume_from"], `unknown step "${s.resume_from}"`);
    for (const key of ["pass_if", "fail_if"] as const) {
      const re = s[key];
      if (!re) continue;
      try {
        new RegExp(re);
      } catch {
        addIssue(["steps", i, key], `invalid regex: ${re}`);
      }
    }
    if (s.type === "shell" && s.repo_access && s.sandbox) {
      addIssue(["steps", i, "repo_access"], "a step with repo_access cannot also have sandbox: true");
    }
    if (s.type === "shell" && s.sign && s.sandbox) {
      addIssue(["steps", i, "sign"], "a step with sign cannot also have sandbox: true; the signing key never goes into a Docker container");
    }
    if (s.type === "claude" && s.repo_ops && s.skill_role === "reviewer") addIssue(["steps", i, "repo_ops"], "a reviewer step cannot have repo_ops");
    if (s.type === "claude" && s.resume) {
      const t = byId.get(s.resume);
      if (!t || t.type !== "claude") addIssue(["steps", i, "resume"], `resume must reference a claude step, got "${s.resume}"`);
    }
    if (s.type === "parallel") {
      s.steps.forEach((ref, j) => {
        const t = byId.get(ref);
        if (!t) addIssue(["steps", i, "steps", j], `unknown step "${ref}"`);
        else if (t.type !== "claude" && t.type !== "shell") addIssue(["steps", i, "steps", j], `parallel can only run claude or shell steps`);
        else if (ref === s.id) addIssue(["steps", i, "steps", j], `a parallel step cannot run itself`);
        else if (t.type === "claude" && t.repo_ops) addIssue(["steps", i, "steps", j], `"${ref}" has repo_ops, so it cannot be listed in a parallel step`);
        else if (t.type === "shell" && t.repo_access) addIssue(["steps", i, "steps", j], `"${ref}" has repo_access, so it cannot be listed in a parallel step`);
        else if (t.type === "shell" && t.sign) addIssue(["steps", i, "steps", j], `"${ref}" has sign, so it cannot be listed in a parallel step`);
      });
    }
  });
}

export const FlowSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    /**
     * worktree: isolated git worktree + branch of the local repo per run.
     * inplace: work directly in the repo. empty: fresh empty dir (e.g. clone from GitHub in a step).
     */
    workspace: z.enum(["worktree", "inplace", "empty"]).default("worktree"),
    /**
     * Only one run of flows with this set may be active per repository (GitHub repo, or the
     * local repo path). For flows that change code; others (e.g. planning) run in parallel.
     */
    one_per_repo: z.boolean().optional(),
    defaults: DefaultsSchema.default({}),
    limits: z.object({ max_cost_usd: z.number().positive().optional() }).strict().default({}),
    sandbox: SandboxSchema.default({}),
    /** How the flow gets its skills. Absent: planned. */
    skills: FlowSkillsSchema.optional(),
    /**
     * Plugins this flow needs, by the name `scf plugins` shows. A run container's proxy lets through the hosts those loaded plugins
     * declared in `needs.hosts`, and no others. Sub-flows are not read. Absent: no plugin host is added.
     */
    plugins: z.array(z.string().regex(FLOW_PLUGIN_NAME, "a plugin name as scf plugins shows it")).max(20).optional(),
    vars: varsRecord.default({}),
    /** Optional description of the variables for forms; runs are not checked against it. */
    var_info: z.record(z.string(), VarInfoSchema).optional(),
    publish: PublishSchema.optional(),
    steps: z.array(StepSchema).min(1),
  })
  .strict()
  .superRefine((flow, ctx) => {
    const ids = new Set<string>();
    flow.steps.forEach((s, i) => {
      if (ids.has(s.id)) ctx.addIssue({ code: "custom", path: ["steps", i, "id"], message: `duplicate step id "${s.id}"` });
      if ((RESERVED_TARGETS as readonly string[]).includes(s.id)) {
        ctx.addIssue({ code: "custom", path: ["steps", i, "id"], message: `"${s.id}" is a reserved word` });
      }
      ids.add(s.id);
      if (s.type === "claude" && s.skill_role === "reviewer") {
        const problem = reviewerStepProblem(s, flow.defaults);
        if (problem) ctx.addIssue({ code: "custom", path: ["steps", i, "skill_role"], message: problem });
      }
      if (s.type === "claude" && s.allow_commands && (s.skill_role === "reviewer" || readOnlyStep(s, flow.defaults))) {
        ctx.addIssue({ code: "custom", path: ["steps", i, "allow_commands"], message: "allow_commands needs a step that can write (not a reviewer or read-only step)" });
      }
      if (s.type === "claude" && s.skills !== undefined) {
        const path = ["steps", i, "skills"];
        if (s.skill_role === "reviewer") {
          ctx.addIssue({ code: "custom", path, message: "skills cannot be set on a reviewer step (skill_role: reviewer)" });
        } else if (s.skills === "catalog" && !readOnlyStep(s, flow.defaults)) {
          ctx.addIssue({ code: "custom", path, message: "a step with skills: catalog must be read-only (permission_mode plan, or dontAsk without Edit, Write or Bash tools)" });
        }
      }
    });
    checkStepRefs(flow.steps, ids, (path, message) => ctx.addIssue({ code: "custom", path, message }));
    for (const [key, value] of Object.entries(flow.vars)) {
      const problem = typeof value === "string" ? contextPlaceholderProblem(value, false) : undefined;
      if (problem) ctx.addIssue({ code: "custom", path: ["vars", key], message: problem });
    }
    for (const [key, info] of Object.entries(flow.var_info ?? {})) {
      if (!Object.hasOwn(flow.vars, key)) {
        ctx.addIssue({ code: "custom", path: ["var_info", key], message: `unknown variable "${key}"` });
        continue;
      }
      for (const p of varInfoProblems(info, flow.vars[key]!)) {
        ctx.addIssue({ code: "custom", path: p.field ? ["var_info", key, p.field] : ["vars", key], message: p.message });
      }
    }
    for (const [key, spec] of Object.entries(flow.publish?.vars ?? {})) {
      const path = ["publish", "vars", key];
      if (!Object.hasOwn(flow.vars, key)) ctx.addIssue({ code: "custom", path, message: `unknown variable "${key}"` });
      if (spec.mode === "input" && key === "agent_env") {
        ctx.addIssue({ code: "custom", path, message: "agent_env sets the environment of agent steps and cannot be filled in by users; use fixed or hidden" });
      }
      if (spec.mode === "input" && !isVarName(key)) {
        ctx.addIssue({ code: "custom", path, message: "a variable users fill in needs a name of letters, digits, _ or -" });
      }
    }
    const inputs = Object.entries(flow.publish?.vars ?? {}).filter(([, spec]) => spec.mode === "input").map(([key]) => key);
    for (const key of inputs) {
      // A shell step sees variables as FACTORY_VAR_<NAME>; two names with the same result would overwrite each other.
      const clash = Object.keys(flow.vars).find((other) => other !== key && varEnvName(other) === varEnvName(key));
      if (clash !== undefined) {
        ctx.addIssue({ code: "custom", path: ["publish", "vars", key], message: `"${key}" and "${clash}" give the same environment variable ${varEnvName(key)}` });
      }
    }
    if (inputs.length) {
      // A value a user fills in must not be pasted into a shell command.
      flow.steps.forEach((s, i) => {
        if (s.type !== "shell") return;
        if (/\{\{\s*vars\s*\}\}/.test(s.run)) {
          ctx.addIssue({ code: "custom", path: ["steps", i, "run"], message: "{{vars}} holds the values users fill in; in a shell step read $FACTORY_VAR_<NAME> instead" });
        }
        for (const m of s.run.matchAll(/\{\{\s*vars\.([\w-]+)\s*\}\}/g)) {
          if (inputs.includes(m[1]!)) {
            ctx.addIssue({ code: "custom", path: ["steps", i, "run"], message: `"${m[1]}" is filled in by users; in a shell step use $${varEnvName(m[1]!)} instead of {{vars.${m[1]}}}` });
          }
        }
      });
    }
    if (flow.publish?.enabled) {
      // The message of an approval is shown to users: it may only name variables they see.
      const seen = (key: string) => key === "github_repo" || key === "issue" || ["fixed", "input"].includes(flow.publish?.vars[key]?.mode ?? "");
      flow.steps.forEach((s, i) => {
        if (s.type !== "approval") return;
        for (const m of s.message.matchAll(/\{\{\s*([\w.-]+)\s*\}\}/g)) {
          const path = m[1]!;
          const root = path.split(".")[0]!;
          if (!["task", "vars", "steps"].includes(root) || (root === "steps" && !/^steps\.[\w-]+\.output$/.test(path))) {
            ctx.addIssue({ code: "custom", path: ["steps", i, "message"], message: `the approval message is shown to users; {{${path}}} can hold paths or setup, so use only {{task}}, {{vars.<name>}} or {{steps.<id>.output}}` });
          } else if (path === "vars") {
            ctx.addIssue({ code: "custom", path: ["steps", i, "message"], message: "the approval message is shown to users; {{vars}} holds every variable, so name only the variables users see" });
          } else if (path.startsWith("vars.") && !seen(path.slice(5))) {
            ctx.addIssue({ code: "custom", path: ["steps", i, "message"], message: `the approval message is shown to users; "${path.slice(5)}" is hidden from them or not listed in publish.vars, so use only variables users see` });
          }
        }
      });
      flow.steps.forEach((s, i) => {
        if (s.type === "flow") {
          ctx.addIssue({ code: "custom", path: ["steps", i, "type"], message: "a flow published to users cannot have sub-flow steps; copy the steps in" });
        }
      });
    }
  });

export type Flow = z.infer<typeof FlowSchema>;
export type Step = z.infer<typeof StepSchema>;
export type ClaudeStep = z.infer<typeof ClaudeStepSchema>;
export type ShellStep = z.infer<typeof ShellStepSchema>;
export type ApprovalStep = z.infer<typeof ApprovalStepSchema>;
export type ParallelStep = z.infer<typeof ParallelStepSchema>;
export type FlowStep = z.infer<typeof FlowStepSchema>;
