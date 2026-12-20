// The release pull request sign-in (#1688): with the var release_pr_sign_in set, the step release_pr of the unchanged built-in
// release-daily signs in with a stored token of the run's owner instead of the repository's sign-in. It never falls back.
import { isLocalRepoName } from "../auth/local-name.js";
import { validGithubName } from "../auth/repo-url.js";
import type { RepoAccess } from "../auth/repos.js";
import { KeyError } from "../credentials/key-error.js";
import { type PublicCredential, RESERVED_PREFIX, checkCredentialName, listCredentials, readSecret } from "../credentials/store.js";
import type { Flow, Step } from "../flow/schema.js";
import { RELEASE_DAILY_FLOW, isShippedFlow } from "./guards.js";

export const RELEASE_SIGN_IN_VAR = "release_pr_sign_in";
export const RELEASE_SIGN_IN_STEP = "release_pr";

type StepFlags = Pick<Step, "id"> & { type?: string; repo_access?: boolean };

/** Does this step sign in with the release sign-in? Only release_pr of a release-daily flow, with the var set, on GitHub. */
export function wantsReleaseSignIn(step: StepFlags, depth: number, flowName: string, vars: Record<string, string>): boolean {
  const repo = vars.github_repo ?? "";
  return (
    step.type === "shell" && step.repo_access === true && step.id === RELEASE_SIGN_IN_STEP && depth === 0 && flowName === RELEASE_DAILY_FLOW &&
    (vars[RELEASE_SIGN_IN_VAR] ?? "") !== "" && !isLocalRepoName(repo) && validGithubName(repo)
  );
}

/** Every message starts with "the release sign-in" (or "GitHub refused the release sign-in"): errors.ts and failure.ts match that. */
const HOW = `the setting ${RELEASE_SIGN_IN_VAR} names a GitHub token that the owner of the run stored with POST /api/credentials (see the user guide)`;

export const releaseSignInRefused = (name: string): string =>
  `GitHub refused the release sign-in "${name.trim()}"; check that the token is still valid and has Pull requests and Issues (read and write) and Contents (read) on the repository; ${HOW}`;

export interface ReleaseSignInDeps {
  isShipped?: (flow: Flow) => boolean;
  list?: (userId: string) => Pick<PublicCredential, "id" | "name" | "type">[];
  read?: (userId: string, id: string) => string;
}

/**
 * The sign-in of release_pr: a token access, or a refusal with a plain reason, or undefined when the setting does not apply.
 * Never throws. No message holds the token.
 */
export function releaseSignInAccess(
  step: StepFlags,
  depth: number,
  flow: Flow,
  summary: { owner?: string },
  vars: Record<string, string>,
  deps?: ReleaseSignInDeps,
): Extract<RepoAccess, { kind: "token" | "refused" }> | undefined {
  if (!wantsReleaseSignIn(step, depth, flow.name, vars)) return undefined;
  const refused = (reason: string, detail?: string) => ({ kind: "refused" as const, reason, ...(detail ? { detail } : {}) });
  let name: string;
  try {
    name = checkCredentialName(vars[RELEASE_SIGN_IN_VAR]);
  } catch {
    return refused(`the release sign-in name is not valid (1 to 100 characters, without control characters); ${HOW}`);
  }
  if (name.toLowerCase().startsWith(RESERVED_PREFIX)) return refused(`the release sign-in name must not start with "${RESERVED_PREFIX}"; ${HOW}`);
  const called = `the release sign-in "${name}"`;
  const isShipped = deps?.isShipped ?? isShippedFlow;
  if (!isShipped(flow)) {
    return refused(`${called} works only in the built-in release-daily flow as it is shipped, and this flow was changed; use the built-in flow, or empty ${RELEASE_SIGN_IN_VAR}`);
  }
  if (!summary.owner) return refused(`${called} needs an owner of the run, and this run has none; start the release from a watcher or as a signed-in user; ${HOW}`);
  try {
    const list = deps?.list ?? listCredentials;
    const read = deps?.read ?? readSecret;
    const found = list(summary.owner).find((c) => c.name === name && c.type === "token");
    if (!found) return refused(`${called} is not one of your stored tokens; ${HOW}`);
    const token = read(summary.owner, found.id);
    return { kind: "token", token, url: `https://github.com/${vars.github_repo}`, username: "x-access-token" };
  } catch (e) {
    // The messages of the store and of the Keychain never hold a secret; another error is only named.
    const detail = e instanceof KeyError || (e instanceof Error && e.name === "StoreError") ? e.message : "the credential could not be opened";
    return refused(`${called} cannot be read; ask the administrator to check the stored credentials; ${HOW}`, detail);
  }
}
