import { aiAccountSignIn, CLAUDE_LOGIN_VARS, CODEX_LOGIN_VARS } from "../agents/ai-account-env.js";
import { fallbackTargets, LOCAL_KINDS, resolveTarget, routerRisks, stepElse, type Agent, type RoleSpecs, type Target } from "../agents/targets.js";
import { codexModelStop, knownWrongCodexModel } from "../agents/codex-model.js";
import { readAiToken } from "../auth/ai-token.js";
import type { RunAiAccounts } from "../auth/ai-accounts.js";
import { validGithubName } from "../auth/repo-url.js";
import { repoAccess } from "../auth/repos.js";
import type { Config } from "../config.js";
import { targetVisibility, type TargetDeps, type VisibilityConfig } from "../engine/reference-repos.js";
import { onPlatformHost } from "../code-platforms/project.js";
import type { ContainerRepoToken } from "../engine/repo-broker.js";
import type { RunSummary } from "../engine/state.js";
import { loadFlow } from "../flow/load.js";
import type { Flow } from "../flow/schema.js";
import { gh } from "../github.js";
import { inheritedEnv } from "../steps/process.js";
import { CREDENTIAL_VALUE, MAX_CREDENTIALS, RUN_TOOLS, type RunCredential, type RunTool } from "./requests.js";
import { githubStepsStop, type RecordLookup } from "./github-steps.js";
import { holdRunCredentials } from "./run-steps.js";

export { releaseRunCredentials } from "./run-steps.js";

/**
 * The credentials a run container gets (#1452): the agent sign-in of every agent and provider the flow uses, and a read-only
 * GitHub token for the run's own repository. The server chooses them here, from the same sources a step uses today, and hands
 * them to the container service in the `start` request. The lines for the run log name the kinds only, never a value.
 */

export interface CredentialDeps {
  runId: string;
  config: Config;
  flow: Flow;
  /** The repository of the run, to find sub-flows. */
  repo: string;
  /** The run's variables: `github_repo` is the repository of the GitHub token. */
  vars: Record<string, string>;
  /** The AI accounts of the run's owner (#1378), as recorded in the run. */
  accounts?: RunAiAccounts;
  roles?: RoleSpecs;
  /** The server's environment (default: the one a step inherits). */
  env?: NodeJS.ProcessEnv;
  /** The stored Claude token (`scf auth set-token`); default: the Keychain. */
  readToken?: () => string | undefined;
  readAccount?: Parameters<typeof aiAccountSignIn>[2];
  load?: typeof loadFlow;
  /** The read-only GitHub token of the run's repository (see `containerRepoToken`). Not called for a run without a repository. */
  repoToken: () => Promise<ContainerRepoToken>;
  /**
   * Whether the run's repository is known to be private (see `containerRepoVisibility`). Given only for a run that has not
   * started work; asked only when the token is missing because of how the repository signs in (#1508).
   */
  visibility?: () => Promise<"private" | "unknown">;
  /** #1511: stop a run whose Codex step has no API key (a ChatGPT login is not given to a container); #1516: stop a run whose Codex step would use a model OpenAI refuses. Given only for a fresh run. */
  codexCheck?: boolean;
  /** #2078: stop a run whose repo_access step would get no sign-in in the GitHub container. Given only for a fresh run. */
  githubSteps?: { owner: string | undefined; source: string | undefined; find?: RecordLookup };
}

/** Why a run with a Codex step and no API key must not start in a run container. */
export const CODEX_CONTAINER_SIGN_IN_STOP =
  "a Codex step needs an API key in a run container: set OPENAI_API_KEY or CODEX_API_KEY for the server, or assign an AI account to the run's owner (a ChatGPT login with codex login is not given to a run container); or switch run containers off (Settings, Run containers)";

export interface ChosenCredentials {
  credentials: RunCredential[];
  /** One line for each kind of credential (or why there is none). No value is in any line. */
  lines: string[];
  /** Why the run must not start: its repository is private and the container gets no token for it, or a sign-in step cannot sign in (#2078). */
  stop?: string;
}

const privateRepoStop = (reason: string): string =>
  `the repository is private and a run container gets no GitHub token for it (${reason}); connect the repository with the GitHub App on its page, or switch run containers off (Settings, Run containers)`;

export type ContainerVisibilityDeps = TargetDeps & { gh?: typeof gh };

/**
 * Whether the run's GitHub repository is private, on an authenticated `private: true` only: asked with the repository's own
 * sign-in, and with the server's `gh` login when the run uses the server's access. Nothing reaches the run. Never throws.
 */
export async function containerRepoVisibility(summary: Pick<RunSummary, "vars" | "owner">, config: VisibilityConfig, deps?: ContainerVisibilityDeps): Promise<"private" | "unknown"> {
  try {
    const repo = summary.vars?.github_repo?.trim() ?? "";
    if (!validGithubName(repo)) return "unknown"; // also a local project: it has no GitHub repository
    if (onPlatformHost(config, repo)) return "unknown"; // a code platform host: no GitHub lookup, no namesake (#2007)
    const opts: ContainerVisibilityDeps = deps ?? {};
    if ((await targetVisibility({ vars: { github_repo: repo }, owner: summary.owner }, config, opts)) === "private") return "private";
    const access = (opts.access ?? ((o, n) => repoAccess(o, n, { unlisted: "admin-server" })))(summary.owner, repo);
    if (access.kind !== "server") return "unknown";
    const out = await (opts.gh ?? gh)(["api", `repos/${repo}`, "--jq", ".private"], undefined, 10_000);
    return out.trim() === "true" ? "private" : "unknown";
  } catch {
    return "unknown";
  }
}

/** How deep sub-flows are looked into (the engine's own limit). */
export const SUB_FLOW_DEPTH = 5;

/** Every target an agent step of this flow, or of a sub-flow, can run on: for each visit and plan risk the router tells apart, and the fallbacks. */
export function flowAgentTargets(flow: Flow, config: Config, repo: string, load: typeof loadFlow, roles?: RoleSpecs, seen: ReadonlySet<string> = new Set(), depth = 0): Target[] {
  const visits = [...new Set([1, ...config.router.rules.map((r) => r.min_visit ?? 1)])];
  const out: Target[] = [];
  let agentStep = false;
  for (const step of flow.steps) {
    try {
      if (step.type === "claude") {
        agentStep = true;
        for (const visit of visits) {
          for (const risk of routerRisks(config)) {
            try {
              out.push(resolveTarget(step, flow, config, visit, roles, risk));
            } catch {
              // a target that cannot be worked out reports its own error when the step runs
            }
            try {
              // the step may switch to the rule's `else` model (#1583): the container needs its tool, sign-in and host
              const other = stepElse(step, flow, config, visit, roles, risk);
              if (other) out.push(other);
            } catch {
              // a bad `else` is logged when the step runs
            }
          }
        }
      } else if (step.type === "flow" && depth < SUB_FLOW_DEPTH) {
        const child = load(step.flow, repo);
        if (seen.has(child.path)) continue;
        out.push(...flowAgentTargets(child.flow, config, repo, load, roles, new Set([...seen, child.path]), depth + 1));
      }
    } catch {
      // a sub-flow that cannot be loaded reports its own error when it runs
    }
  }
  if (agentStep) out.push(...fallbackTargets(config));
  return out;
}

/**
 * The targets of the Codex steps that need an API key in a run container (#1511): every router visit and plan risk (as flowAgentTargets walks them)
 * of each step of the flow and of its sub-flows. A step with `skip_if_signed_out`, a fallback target and a local provider do not
 * count. Never throws.
 */
export function codexStepTargets(flow: Flow, config: Config, repo: string, load: typeof loadFlow, roles?: RoleSpecs, seen: ReadonlySet<string> = new Set(), depth = 0): Target[] {
  return walkCodexTargets(flow, config, repo, load, roles, false, seen, depth);
}

/** The same walk as codexStepTargets, but a step with `skip_if_signed_out` counts too: a wrong model is a setting error, not a sign-in (#1516). */
export function codexModelTargets(flow: Flow, config: Config, repo: string, load: typeof loadFlow, roles?: RoleSpecs): Target[] {
  return walkCodexTargets(flow, config, repo, load, roles, true, new Set(), 0);
}

function walkCodexTargets(flow: Flow, config: Config, repo: string, load: typeof loadFlow, roles: RoleSpecs | undefined, includeSkippable: boolean, seen: ReadonlySet<string>, depth: number): Target[] {
  const out: Target[] = [];
  const visits = [...new Set([1, ...config.router.rules.map((r) => r.min_visit ?? 1)])];
  for (const step of flow.steps) {
    try {
      if (step.type === "claude") {
        if (step.skip_if_signed_out && !includeSkippable) continue;
        for (const visit of visits) {
          for (const risk of routerRisks(config)) {
            try {
              const t = resolveTarget(step, flow, config, visit, roles, risk);
              if (t.agent === "codex" && !LOCAL_KINDS.includes(t.provider.kind)) out.push(t);
            } catch {
              // a target that cannot be worked out reports its own error when the step runs
            }
          }
        }
      } else if (step.type === "flow" && depth < SUB_FLOW_DEPTH) {
        const child = load(step.flow, repo);
        if (seen.has(child.path)) continue;
        out.push(...walkCodexTargets(child.flow, config, repo, load, roles, includeSkippable, new Set([...seen, child.path]), depth + 1));
      }
    } catch {
      // a step or sub-flow that cannot be worked out reports its own error when it runs
    }
  }
  return out;
}

const kindText = (t: Target): string => `${t.agent} (${t.providerName})`;
const LOGIN_VARS: Record<Agent, readonly string[]> = { claude: CLAUDE_LOGIN_VARS, codex: CODEX_LOGIN_VARS, copilot: [] };

/** The sign-in values of one target: [source text, values]. Never throws; `note` is a line when the sign-in cannot be found. */
function signInOf(t: Target, d: CredentialDeps, env: NodeJS.ProcessEnv): { values: string[]; note?: string } {
  const values: string[] = [];
  const account = aiAccountSignIn(d.accounts, t, d.readAccount);
  if (account) {
    if ("refused" in account) return { values, note: `the AI account for ${t.agent} cannot be read` };
    for (const v of Object.values(account.env)) if (typeof v === "string") values.push(v);
    return { values };
  }
  const own = t.agent === "claude" ? t.provider.kind === "anthropic" : t.provider.kind === "openai";
  if (own) {
    for (const name of LOGIN_VARS[t.agent]) {
      const v = env[name];
      if (v) values.push(v);
    }
    // the stored Claude token, when the step would get no key variable
    if (t.agent === "claude" && values.length === 0) {
      const token = d.readToken ? d.readToken() : readAiToken();
      if (token !== undefined) values.push(token);
    }
  }
  const keyVar = t.provider.api_key_env;
  if (keyVar && !LOCAL_KINDS.includes(t.provider.kind)) {
    const v = (d.env ?? process.env)[keyVar]; // the variable a provider step reads (claudeProviderEnv)
    if (v) values.push(v);
  }
  return { values };
}

/**
 * The tools the run image must have (#1465): `git` and `gh` always, `claude` and `codex` when an agent target of the flow uses them
 * (the same walk as the credentials: sub-flows, every router visit and the fallbacks). Never throws: when the walk fails, only
 * `git` and `gh` are asked for.
 */
export function runTools(d: Pick<CredentialDeps, "flow" | "config" | "repo" | "roles" | "load">): RunTool[] {
  const wanted = new Set<string>(["git", "gh"]);
  try {
    for (const t of flowAgentTargets(d.flow, d.config, d.repo, d.load ?? loadFlow, d.roles)) wanted.add(t.agent);
  } catch {
    // the walk failed: the run still needs git and gh
  }
  return RUN_TOOLS.filter((t) => wanted.has(t));
}

/**
 * Chooses the credentials of a run. Never throws: a source that fails gives a line and no credential. A run with no agent
 * step gets no agent sign-in; a run with no repository gets no GitHub token.
 */
export async function runCredentials(d: CredentialDeps): Promise<ChosenCredentials> {
  const credentials: RunCredential[] = [];
  const lines: string[] = [];
  const ids = new Map<string, string>();
  const add = (id: string, value: string): boolean => {
    if (!CREDENTIAL_VALUE.test(value)) return false;
    if (ids.has(value)) return true;
    if (credentials.length >= MAX_CREDENTIALS) return false;
    ids.set(value, id);
    credentials.push({ id, value });
    return true;
  };

  let targets: Target[] = [];
  try {
    targets = flowAgentTargets(d.flow, d.config, d.repo, d.load ?? loadFlow, d.roles);
  } catch {
    lines.push("agent sign-in: the flow's agents could not be worked out, so the steps bring their own sign-in");
  }
  const env = d.env ?? inheritedEnv();
  const done = new Set<string>();
  const signedIn = new Set<string>();
  let providerNo = 0;
  for (const t of targets) {
    const key = `${t.agent}:${t.providerName}`;
    if (done.has(key)) continue;
    done.add(key);
    if (LOCAL_KINDS.includes(t.provider.kind)) continue; // a local provider needs no sign-in
    if (t.agent === "copilot") continue; // a Copilot step is refused in a run container
    let found: ReturnType<typeof signInOf>;
    try {
      found = signInOf(t, d, env);
    } catch {
      found = { values: [], note: `the sign-in for ${t.agent} could not be read` };
    }
    if (found.note) lines.push(`no agent sign-in for ${kindText(t)}: ${found.note}`);
    const base = t.providerName === (t.agent === "codex" ? "openai" : "anthropic") ? t.agent : `provider-${++providerNo}`;
    let n = 0;
    let given = 0;
    let rejected = false;
    for (const value of found.values) {
      const id = n === 0 ? base : `${base}-${n + 1}`.slice(0, 32);
      if (add(id, value)) {
        given++;
        n++;
      } else rejected = true;
    }
    if (given > 0) {
      signedIn.add(key);
      lines.push(`agent sign-in for ${kindText(t)}`);
    } else if (!found.note) lines.push(rejected ? `no agent sign-in for ${kindText(t)}: the value cannot be given to a container` : `no agent sign-in for ${kindText(t)}: none is set`);
  }

  let stop: string | undefined;
  if (d.codexCheck) {
    try {
      const codex = codexStepTargets(d.flow, d.config, d.repo, d.load ?? loadFlow, d.roles);
      if (codex.some((t) => !signedIn.has(`${t.agent}:${t.providerName}`))) stop = CODEX_CONTAINER_SIGN_IN_STOP;
    } catch {
      // the walk failed: the step refuses by itself when it runs
    }
  }
  // #1516: a model OpenAI refuses stops a fresh run before its first step: the steps' targets and, only when the run can use them, the configured Codex fallbacks.
  // `targets` holds the fallbacks exactly when the flow has an agent step (flowAgentTargets), so a shell-only flow gets no fallback check.
  if (d.codexCheck && !stop) {
    try {
      const fallbackUsable = d.config.router.fallback_on.includes("rate_limit") && targets.length > 0;
      const fallbacks = fallbackUsable ? fallbackTargets(d.config, (t) => t.agent === "codex" && t.provider.kind === "openai") : [];
      const all = [...codexModelTargets(d.flow, d.config, d.repo, d.load ?? loadFlow, d.roles), ...fallbacks];
      const wrong = all.find((t) => knownWrongCodexModel(t.model));
      if (wrong?.model) stop = codexModelStop(wrong.model);
    } catch {
      // the walk failed: the step reports its own error when it runs
    }
  }
  if (!d.vars.github_repo?.trim()) {
    lines.push("no GitHub token: the run has no repository");
  } else {
    let token: ContainerRepoToken;
    try {
      token = await d.repoToken();
    } catch {
      token = { none: "the token could not be made" };
    }
    if ("none" in token) {
      lines.push(`no GitHub token: ${token.none}`);
      if (token.signIn && d.visibility && !stop) {
        try {
          if ((await d.visibility()) === "private") stop = privateRepoStop(token.none);
        } catch {
          // not known: the run goes on
        }
      }
    } else if (add("github", token.token)) lines.push("GitHub token (read-only, the run's repository)");
    else lines.push("no GitHub token: the token cannot be given to a container");
  }
  if (d.githubSteps && !stop) stop = githubStepsStop({ flow: d.flow, config: d.config, repo: d.repo, vars: d.vars, load: d.load ?? loadFlow, maxDepth: SUB_FLOW_DEPTH, ...d.githubSteps });
  if (credentials.length === 0) lines.push("the run container got no credentials");
  holdRunCredentials(d.runId, credentials);
  return { credentials, lines, ...(stop ? { stop } : {}) };
}
