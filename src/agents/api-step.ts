/**
 * An agent step on an `api:` target (#1628): one read-only model call through the provider's API, with the work-tree
 * change as context. No Claude Code, no Codex, no OS sandbox. The engine's loop (agents/run.ts) keeps the gates, the
 * retries, the fallbacks and the costs.
 */
import { appendFileSync } from "node:fs";
import type { Config } from "../config.js";
import type { Engine, Scope, StepResult } from "../engine/execute.js";
import { tokenVarNames } from "../engine/isolation.js";
import { boundUntrusted, classify, envelope, UNTRUSTED_DATA_NOTE, type BoundItem, type BoundPrompt } from "../engine/untrusted.js";
import { readOnlyStep, type ClaudeStep } from "../flow/schema.js";
import { GuardError } from "../help/guard.js";
import { attachSkillPayload, withSkillPayload, type SkillPayload } from "../skills/payload.js";
import type { RunCatalogue } from "../skills/run-catalogue.js";
import { estimateTokens, runApi, tooLargeMessage } from "../steps/api.js";
import { costOf, priceFor } from "../usage/events.js";
import { accountIdFor } from "./ai-account-env.js";
import { reviewContext, type ReviewContext } from "./api-context.js";
import { apiKeyVariable, providers, type Target } from "./targets.js";

/** The most estimated tokens of one conversation, context and files read included. */
export const API_CONTEXT_LIMIT_TOKENS = 150_000;

const SYSTEM_NOTE = "You have no shell and cannot run commands. The change to review is in the data blocks. Read more of the project only with read_file and list_files.";

export function apiLine(t: Pick<Target, "providerName">): string {
  const names: Record<string, string> = { anthropic: "Anthropic", openai: "OpenAI" };
  const name = Object.hasOwn(names, t.providerName) ? names[t.providerName] : t.providerName;
  return `    · API review, no repository search — the diff and the files it asks for go to ${name}`;
}

export const apiKeyMessage = (variable: string): string => `the API key is missing or was refused: set ${variable} in the server's environment and restart the server`;

/** The label of a target as the evidence format reads it (`agent:provider:model`): it does not know `api:`. */
export function evidenceTarget(label: string, config: Config): string {
  const [first, provider, ...model] = label.split(":");
  if (first !== "api" || !provider) return label;
  return [providers(config)[provider]?.kind === "openai" ? "codex" : "claude", provider, ...model].join(":");
}

type StepEngine = Pick<Engine, "config" | "summary" | "container" | "signal" | "log" | "accessFailed" | "classifier">;

/** A step that ends here: nothing was sent. */
export interface ApiRefusal {
  refused: StepResult;
}

export interface ApiPrepared {
  context: ReviewContext;
  /** The prompt with the context added as data blocks, so it goes through the classifier and the hold like the rest. */
  bind(bounded: BoundPrompt): BoundPrompt | ApiRefusal;
}

/** `access`: a denial that ends the run (`on_failure` is not followed), except on a step that may be skipped. */
function refusal(step: ClaudeStep, engine: StepEngine, error: string, access: boolean): ApiRefusal {
  if (access && !step.skip_if_signed_out) engine.accessFailed = true;
  engine.log(`    ! ${error}`);
  return { refused: { ok: false, output: error, error } };
}

/** Why this run or step cannot make an API call, or undefined. */
function cannotCall(target: Target, step: ClaudeStep, scope: Pick<Scope, "flow">, engine: StepEngine): string | undefined {
  const variable = apiKeyVariable(target);
  if (!readOnlyStep(step, scope.flow.defaults)) return "an API model can only run a read-only step: writing code through the API is not supported";
  if (engine.container) return "an API model cannot be used in a run container: choose a Claude Code or Codex model for this step";
  if (accountIdFor(engine.summary.aiAccounts, target) !== undefined) return "an API model cannot be used in a run with an assigned AI account: choose a Claude Code or Codex model for this step";
  if (!engine.summary.workdir) return "an API review needs a workspace";
  if (tokenVarNames(engine.config).includes(variable)) return `${variable} holds a GitHub token and is never sent as an API key: change api_key_env of the provider`;
  return process.env[variable]?.trim() ? undefined : apiKeyMessage(variable);
}

export async function prepareApiStep(o: { target: Target; step: ClaudeStep; scope: Pick<Scope, "flow" | "ctx">; engine: StepEngine; known?: ReviewContext }): Promise<ApiPrepared | ApiRefusal> {
  const { target, step, scope, engine } = o;
  engine.log(`    · agent ${target.label}`);
  engine.log(apiLine(target));
  const why = cannotCall(target, step, scope, engine);
  if (why) return refusal(step, engine, why, true);

  let context = o.known;
  if (!context) {
    const develop = (scope.ctx.vars as Record<string, string | undefined>).develop_branch;
    const made = await reviewContext(engine.summary.workdir!, { developBranch: develop, signal: engine.signal });
    if ("refused" in made) {
      const chars = made.tooLargeChars;
      const error = chars === undefined ? `the change cannot be given to the API review: ${made.refused}` : `${tooLargeMessage(target.model!, estimateTokens(chars), API_CONTEXT_LIMIT_TOKENS)} (${made.refused})`;
      return refusal(step, engine, error, false);
    }
    context = made;
  }

  const { sections } = context;
  return {
    context,
    bind(bounded) {
      let added: BoundItem[];
      try {
        added = sections.map(({ path, text }) => ({ path, ...boundUntrusted(text, { path, kind: "command" }, { patterns: engine.config.help.sensitive_patterns }) }));
      } catch (e) {
        if (!(e instanceof GuardError)) throw e;
        return refusal(step, engine, e.message, true);
      }
      const paths = new Set(added.map((i) => i.path));
      const compose = (list: BoundItem[]): string =>
        bounded.compose(list.filter((i) => !paths.has(i.path))) +
        list
          .filter((i) => paths.has(i.path))
          .map((i) => envelope(i.path, i))
          .join("");
      const items = [...bounded.items, ...added];
      const noted = !added.length || bounded.system?.includes(UNTRUSTED_DATA_NOTE);
      const system = noted ? bounded.system : [UNTRUSTED_DATA_NOTE, bounded.system].filter(Boolean).join("\n\n");
      return { ...bounded, ...(system ? { system } : {}), prompt: compose(items), labels: items.map((i) => i.label), items, compose };
    },
  };
}

/** A review must never approve a change it could not see: a quarantined part of the context stops the step. */
export function quarantinedContext(classified: Pick<BoundPrompt, "items">): string | undefined {
  const hit = classified.items.find((i) => i.path.startsWith("review.") && i.label.quarantined);
  return hit ? `the change was quarantined (${hit.path}): it was not sent, and it was not reviewed` : undefined;
}

/**
 * A file the model reads (read_file): bounded like the context (secrets out, tags neutral), classified, and wrapped as a data
 * block. Throws when it is quarantined or needs a person's approval, which stops the call before the file is sent on.
 */
export async function reviewRead(engine: Pick<Engine, "config" | "summary" | "classifier">, text: string): Promise<string> {
  const path = "review.read_file";
  const bounded = boundUntrusted(text, { path, kind: "command" }, { patterns: engine.config.help.sensitive_patterns });
  const label = engine.classifier ? await classify(engine.classifier, { label: bounded.label, text: bounded.text, consumer: "prompt" }) : bounded.label;
  if (label.quarantined) throw new Error("a file the review read was quarantined: it was not sent, and the review stops");
  if (label.approval === "required" && !(engine.summary.approvedContent ?? []).includes(label.sha256)) {
    throw new Error("a file the review read needs a person's approval before it is sent: the review stops");
  }
  return envelope(path, { text: bounded.text, label });
}

export interface ApiStepInput {
  target: Target;
  step: ClaudeStep;
  engine: StepEngine;
  context: ReviewContext;
  bounded: Pick<BoundPrompt, "prompt" | "system">;
  logFile: string;
  timeoutMs?: number;
  skills?: SkillPayload;
  catalogue?: RunCatalogue;
  effort?: string;
}

/** The record of the skill block of one call, as the CLI agents write it. */
function skillsRecord(s: SkillPayload | undefined, attach: ReturnType<typeof attachSkillPayload>): Pick<StepResult, "skills"> {
  if (!s) return {};
  const sent = attach ? { state: attach.state, digest: attach.digest, attachedBytes: attach.attachedBytes, attachedEstimatedTokens: attach.attachedEstimatedTokens } : {};
  return { skills: { loaded: s.loaded, ...(s.omitted.length ? { omitted: s.omitted } : {}), bytes: s.bytes, estimatedTokens: s.estimatedTokens, ...(s.role ? { role: s.role } : {}), ...sent } };
}

export async function runApiStep(o: ApiStepInput): Promise<StepResult & { final?: boolean }> {
  const { target, step, engine, skills } = o;
  // there is no session to continue: the whole block goes with every call
  const attach = skills ? attachSkillPayload(skills, { continues: false, again: false }) : undefined;
  if (skills && attach) engine.log(`    · skill context: ${attach.state} ${skills.loaded.join(", ")} (${attach.attachedBytes} bytes, about ${attach.attachedEstimatedTokens} tokens)`);
  const variable = apiKeyVariable(target);
  const r = await runApi({
    kind: target.provider.kind === "openai" ? "openai" : "anthropic",
    apiKey: process.env[variable] ?? "",
    keyVariable: variable,
    model: target.model!,
    baseUrl: target.provider.base_url,
    prompt: withSkillPayload(withSkillPayload(o.bounded.prompt, attach?.text ?? ""), o.catalogue?.text ?? ""),
    systemPrompt: [o.bounded.system, SYSTEM_NOTE].filter(Boolean).join("\n\n"),
    cwd: engine.summary.workdir!,
    files: o.context.files,
    contextLimitTokens: API_CONTEXT_LIMIT_TOKENS,
    timeoutMs: o.timeoutMs,
    signal: engine.signal,
    onProgress: (m) => engine.log(`    · ${m}`),
    review: (text) => reviewRead(engine, text),
  });
  try {
    appendFileSync(o.logFile, `${target.label}\nfiles read: ${r.filesRead.join(", ") || "none"}\n${r.ok ? r.output : `error: ${r.error}`}\n`);
  } catch (e) {
    engine.log(`    ! the log of this step could not be written: ${e instanceof Error ? e.message : String(e)}`);
  }
  // what was used counts, also when the call failed later
  const cached = r.cachedInputTokens;
  const costUsd = costOf({ input: r.inputTokens, cached, output: r.outputTokens }, priceFor(target.model, engine.config, target.provider));
  const record: StepResult = {
    ok: r.ok,
    output: r.output,
    error: r.error,
    agent: target.label,
    tokens: { input: r.inputTokens, output: r.outputTokens, cached },
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(o.effort ? { effort: o.effort } : {}),
    ...skillsRecord(skills, attach),
    ...(o.catalogue?.record ? { skillCatalogue: o.catalogue.record } : {}),
  };
  // no sign-in to wait for and no other model to try: the key in the server's environment has to be fixed
  if (!r.ok && r.error?.startsWith("invalid api key")) {
    if (!step.skip_if_signed_out) engine.accessFailed = true;
    const message = apiKeyMessage(variable);
    engine.log(`    ! ${message}`);
    return { ...record, output: message, error: message, final: true };
  }
  return record;
}
