import { isLocalRepoName } from "../auth/local-name.js";
import { validGithubName } from "../auth/repo-url.js";
import { findOwnedRepo, TOKEN_UNREADABLE, type RepoRecord } from "../auth/repos.js";
import { onPlatformHost } from "../code-platforms/project.js";
import type { Config } from "../config.js";
import { wantsReleaseSignIn } from "../engine/release-sign-in.js";
import { wantsRepoAccess } from "../engine/repo-access.js";
import type { loadFlow } from "../flow/load.js";
import type { Flow } from "../flow/schema.js";

/**
 * #2078: a fresh run container whose flow has a shell step that signs in to the repository (`repo_access`) must be able to do
 * that in the GitHub container: with the GitHub App (an installation id) or a stored token. Otherwise the run stops before its
 * first step. The check reads the record's method and installation id only, never a secret.
 */

export type RecordLookup = (userId: string, name: string) => Pick<RepoRecord, "method" | "installationId"> | undefined;

export interface GithubStepsDeps {
  flow: Flow;
  config: Partial<Pick<Config, "code_platform" | "code_platform_hosts">>;
  /** The repository of the run, to load sub-flows. */
  repo: string;
  vars: Record<string, string>;
  owner: string | undefined;
  source: string | undefined;
  load: typeof loadFlow;
  /** How deep sub-flows are looked into (the engine's limit). */
  maxDepth: number;
  /** Default: the stored records of the owner. */
  find?: RecordLookup;
}

/** Why the step cannot sign in (fixed texts, no record content). */
export const GITHUB_STEP_WHY = {
  noOwner: "the run has no owner",
  notConnected: "the repository is not connected for the run's owner",
  noSignIn: "the repository is connected without a sign-in",
  deployKey: "the repository signs in with a deploy key",
  appNotInstalled: "the GitHub App has no installation for the repository",
} as const;

export const githubStepStop = (step: string, why: string): string =>
  `the step ${step} signs in to the repository, and in a run container it can do that only with the GitHub App or a stored token (${why}); connect the repository with the GitHub App on its page, or switch run containers off (Settings, Run containers)`;

/** The first shell step of the flow or a sub-flow (up to maxDepth) that signs in with the repository's sign-in, as "sub/step"; undefined when none. Never throws. */
export function githubSignInStep(
  flow: Flow,
  repo: string,
  load: typeof loadFlow,
  vars: Record<string, string>,
  source: string | undefined,
  maxDepth: number,
  seen: ReadonlySet<string> = new Set(),
  depth = 0,
  prefix = "",
): string | undefined {
  for (const step of flow.steps) {
    try {
      if (step.type === "shell") {
        if (wantsRepoAccess(step, depth, flow.name, source) && !wantsReleaseSignIn(step, depth, flow.name, vars)) return prefix + step.id;
      } else if (step.type === "flow" && depth < maxDepth) {
        const child = load(step.flow, repo);
        if (seen.has(child.path)) continue;
        const found = githubSignInStep(child.flow, repo, load, vars, source, maxDepth, new Set([...seen, child.path]), depth + 1, `${prefix}${step.id}/`);
        if (found) return found;
      }
    } catch {
      // a sub-flow that cannot be loaded reports its own error when it runs
    }
  }
  return undefined;
}

/** #2078: why a fresh container run must stop before its first step, or undefined. Reads no secret. Never throws. */
export function githubStepsStop(d: GithubStepsDeps): string | undefined {
  try {
    const name = d.vars.github_repo?.trim() ?? "";
    if (name === "" || isLocalRepoName(name) || !validGithubName(name) || onPlatformHost(d.config, name)) return undefined;
    const step = githubSignInStep(d.flow, d.repo, d.load, d.vars, d.source, d.maxDepth);
    if (step === undefined) return undefined;
    if (!d.owner) return githubStepStop(step, GITHUB_STEP_WHY.noOwner);
    let rec: ReturnType<RecordLookup>;
    try {
      rec = (d.find ?? findOwnedRepo)(d.owner, name);
    } catch {
      return TOKEN_UNREADABLE;
    }
    if (!rec) return githubStepStop(step, GITHUB_STEP_WHY.notConnected);
    switch (rec.method) {
      case "github-app":
        return rec.installationId ? undefined : githubStepStop(step, GITHUB_STEP_WHY.appNotInstalled);
      case "github-token":
      case "https-token":
        return undefined;
      case "ssh-deploy-key":
        return githubStepStop(step, GITHUB_STEP_WHY.deployKey);
      default:
        return githubStepStop(step, GITHUB_STEP_WHY.noSignIn);
    }
  } catch {
    return undefined;
  }
}
