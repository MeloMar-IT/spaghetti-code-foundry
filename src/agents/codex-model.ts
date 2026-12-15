import { formatSpec, type Target } from "./targets.js";

/** The model a Codex step gets in a run container when nothing names one (#1516). A code constant, not a setting. */
export const CODEX_CONTAINER_DEFAULT_MODEL = "gpt-6.3-astra";

/** Models OpenAI does not offer to a Codex step any more (what the old Codex of the run image asked for by itself). */
export const CODEX_REFUSED_MODELS: readonly string[] = ["gpt-5-codex", "gpt-5"];

/** The run-log line for a step that got the default. */
export const CODEX_DEFAULT_MODEL_LINE = `model ${CODEX_CONTAINER_DEFAULT_MODEL}: the Foundry's default for a Codex step in a run container (no model is set for this step; set one on the step, in the role setting or in a routing rule)`;

/**
 * The target a Codex step really runs on. In a run container a Codex step on an OpenAI provider with no model gets the
 * Foundry's default; every other target is returned as it is.
 */
export function containerCodexTarget(t: Target, inContainer: boolean): { target: Target; defaulted: boolean } {
  if (!inContainer || t.agent !== "codex" || t.provider.kind !== "openai" || t.model) return { target: t, defaulted: false };
  const model = CODEX_CONTAINER_DEFAULT_MODEL;
  return { target: { ...t, model, label: formatSpec({ agent: t.agent, provider: t.providerName, model }) }, defaulted: true };
}

const CLAUDE_NAME = /^(?:claude-|(?:sonnet|opus|haiku)$)/i;

/** Is this model one the Foundry knows OpenAI refuses for Codex: a refused model, or a Claude model name? */
export function knownWrongCodexModel(model: string | undefined): boolean {
  if (!model) return false;
  const m = model.trim().toLowerCase();
  return CODEX_REFUSED_MODELS.includes(m) || CLAUDE_NAME.test(m);
}

const NOT_FOUND = /model_not_found|does not exist or you do not have access|\bmodel\b[^\n]{0,80}\b(?:not found|deprecated|not supported)\b/i;

/** Is this step error OpenAI's "model not found"? */
export function isCodexModelNotFound(error: string | undefined): error is string {
  return typeof error === "string" && NOT_FOUND.test(error);
}

/** The plain error for a Codex model OpenAI does not offer. Names the settings to change; keeps a short excerpt of OpenAI's text. */
export function codexModelNotFoundError(o: { model?: string; defaulted: boolean; role?: string; raw: string }): string {
  const named = o.model ?? "Codex's own default";
  const why = o.defaulted ? " (it is the Foundry's default for a run container)" : "";
  const role = o.role ? `\`roles.${o.role}\` (Settings, Models), ` : "";
  const raw = o.raw.replace(/\s+/g, " ").trim().slice(0, 200);
  return `the Codex model ${named} is not available to this OpenAI account${why}: set a model the account can use with \`model:\` on the step, ${role}a routing rule, or \`providers.openai.default_model\`. OpenAI said: ${raw}`;
}

/** Why a run must not start: a Codex step would use a model OpenAI refuses. */
export function codexModelStop(model: string): string {
  return `a Codex step would use the model ${model}, which OpenAI does not offer to a Codex step: set a current model (the default is ${CODEX_CONTAINER_DEFAULT_MODEL}) with \`model:\` on the step, the role setting (\`roles.reviewer\` / \`roles.coder\`), a routing rule or \`providers.openai.default_model\``;
}
