import { stepAccountSignIn, type AiAccountReader } from "../agents/ai-account-env.js";
import { specOf, toTarget } from "../agents/targets.js";
import { addAiToken } from "../auth/ai-token.js";
import type { Config } from "../config.js";
import type { Flow, Step } from "../flow/schema.js";
import type { RunSummary } from "./state.js";
import { isShippedFlow, SKILL_WRITE_FLOW } from "./guards.js";
import { shortEnvRun } from "./short-env.js";

/**
 * The AI sign-in of the skill measurement (#2137). The shell steps `screen` and `measure` of the unchanged built-in
 * `skill-write` run `scf skills effect`, which starts agents itself. A shell step gets no stored sign-in, so the engine
 * gives it to these two steps only, the way an agent step gets it: the owner's AI account, else the stored token.
 * A run of a user or a team, a run container and every other step or flow get nothing.
 */
const GRANTED: ReadonlySet<string> = new Set(["screen", "measure"]);

export interface SkillMeasureDeps {
  isShipped?: (flow: Flow) => boolean;
  readAccount?: AiAccountReader;
  addToken?: typeof addAiToken;
}

export type SkillMeasureGrant =
  /** `env`: to put on the step's environment (an undefined value removes the name); `secrets`: to mask in the output. */
  | { env: Record<string, string | undefined>; secrets: string[] }
  | { refused: string };

export function skillMeasureSignIn(
  step: Pick<Step, "id" | "type">,
  depth: number,
  flow: Flow,
  summary: Pick<RunSummary, "owner" | "workspace" | "aiAccounts">,
  config: Config,
  contained: boolean,
  log: (message: string) => void,
  deps: SkillMeasureDeps = {},
): SkillMeasureGrant | undefined {
  try {
    if (step.type !== "shell" || !GRANTED.has(step.id) || depth !== 0 || flow?.name !== SKILL_WRITE_FLOW) return undefined;
    if (!(deps.isShipped ?? isShippedFlow)(flow) || contained || shortEnvRun(summary.owner, summary.workspace)) return undefined;
  } catch {
    return undefined;
  }
  let target;
  try {
    target = toTarget(specOf(config.default_model, config), config);
  } catch {
    return undefined; // `scf skills effect` says what is wrong with the model
  }
  if (target.agent !== "claude") return undefined;
  const account = stepAccountSignIn(summary.aiAccounts, target, deps.readAccount);
  if (account && "busy" in account) return { refused: account.busy };
  if (account && "refused" in account) return { refused: account.refused };
  const env: Record<string, string | undefined> = account ? { ...account.env } : {};
  if (!account) (deps.addToken ?? addAiToken)(env, target, false, (m) => log(`    ! ${m}`));
  return { env, secrets: Object.values(env).filter((v): v is string => Boolean(v)) };
}
