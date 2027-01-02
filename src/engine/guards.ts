import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isLocalRepoName } from "../auth/local-name.js";
import { isRefinementRun } from "../auth/run-owner.js";
import { appJwt, installationToken } from "../github-app.js";
import type { Config } from "../config.js";
import { factoryHome, flowDir, parseFlow } from "../flow/load.js";
import type { Flow, Step } from "../flow/schema.js";
import { autonomyRefusal } from "../governance/autonomy-rules.js";
import type { AutonomyLevel } from "../governance/autonomy.js";

const ZERO = "0000000000000000000000000000000000000000";

const PRE_PUSH = `#!/bin/sh
# Installed by Spaghetti Code Foundry: refuse pushes to protected branches, and pushes that add secrets.
url=$2
# Policy (observe mode): can git find a committer identity (env, EMAIL, committer.*/user.* config, auto-detection)? Never fails the push.
if git var GIT_COMMITTER_IDENT >/dev/null 2>&1 </dev/null; then ident=1; else ident=0; fi
# one line per pushed ref for the engine: branch, remote url, secrets found (empty: not known), identity. Never fails the push.
note() { [ -z "$FACTORY_PUSH_LOG" ] || printf '%s\\t%s\\t%s\\t%s\\n' "$branch" "$url" "$1" "$ident" >> "$FACTORY_PUSH_LOG" 2>/dev/null || true; }
while read local_ref local_sha remote_ref remote_sha; do
  branch=\${remote_ref#refs/heads/}
  # Autonomy: the run's level does not allow pushes (FACTORY_NO_PUSH holds the level). First, so no exception and no delete passes. The fifth field tells the engine.
  if [ -n "$FACTORY_NO_PUSH" ]; then
    echo "Spaghetti Code Foundry: ${autonomyRefusal("$FACTORY_NO_PUSH", "push")}" >&2
    [ -z "$FACTORY_PUSH_LOG" ] || printf '%s\\t%s\\t\\t%s\\tpush\\n' "$branch" "$url" "$ident" >> "$FACTORY_PUSH_LOG" 2>/dev/null || true
    exit 1
  fi
  found=
  rc=0
  set -f
  # The one exception: the hotfix merge step may push (not delete) the branch it was granted. FACTORY_PUSH_ALLOW
  # is "<branch>:<token>"; it counts only when the engine wrote that token (a file next to this hook) for the
  # running step, so a step that just sets the variable itself gets nothing.
  allowed=0
  if [ -n "$FACTORY_PUSH_ALLOW" ] && [ "$local_sha" != "${ZERO}" ]; then
    allow_branch=\${FACTORY_PUSH_ALLOW%%:*}; allow_token=\${FACTORY_PUSH_ALLOW#*:}
    case "$allow_token" in ""|*[!0-9a-f]*) ;; *)
      [ "$allow_branch" = "$branch" ] && [ "$(cat "$(dirname "$0")/allow/$allow_token" 2>/dev/null)" = "$branch" ] && allowed=1 ;;
    esac
  fi
  if [ "$allowed" != 1 ]; then
    for pattern in $FACTORY_PROTECTED_BRANCHES; do
      case "$branch" in
        $pattern) echo "Spaghetti Code Foundry: pushing to protected branch '$branch' is blocked" >&2; note ""; exit 1 ;;
      esac
    done
  fi
  set +f
  if [ -n "$FACTORY_SECRET_SCAN" ]; then
    if [ "$local_sha" = "${ZERO}" ]; then
      found=0
    else
      if [ "$remote_sha" = "${ZERO}" ]; then
        scan=$("$FACTORY_SECRET_SCAN" "$local_sha" --not --remotes 2>&1); rc=$?
      else
        scan=$("$FACTORY_SECRET_SCAN" "$remote_sha..$local_sha" 2>&1); rc=$?
      fi
      [ -z "$scan" ] || printf '%s\\n' "$scan" >&2
      case "$rc" in
        0) found=0 ;;
        1) found=$(printf '%s\\n' "$scan" | sed -n 's/^secret-scan: \\([0-9][0-9]*\\) possible secret.*/\\1/p' | head -n 1); [ -n "$found" ] || found=1 ;;
      esac
    fi
  fi
  note "$found"
  [ "$rc" = 0 ] || exit 1
done
exit 0
`;

/** The engine's own hooks folder (core.hooksPath of every run, and where grantPush writes its tokens). */
export function engineHooksDir(): string {
  return join(process.env.FACTORY_HOME ?? factoryHome(), "hooks");
}

/**
 * Env that makes every git command in the run use our pre-push hook, which refuses
 * pushes to protected branches and (with secretScan) pushes whose new commits contain
 * secrets. GIT_CONFIG_* applies to all git processes, including the ones agents start.
 * Note: this replaces the repo's own git hooks during runs.
 */
export function protectedBranchEnv(patterns: string[], secretScan = false, observe = false, noPush?: AutonomyLevel): Record<string, string> {
  // `observe`: file policy packs are configured, so the hook is there (even with both guards off) to tell the engine about each push (see FACTORY_PUSH_LOG)
  // `noPush`: the run's autonomy level is below delivery-handoff, so the hook refuses every push (FACTORY_NO_PUSH holds the level)
  if (!patterns.length && !secretScan && !observe && !noPush) return {};
  const dir = engineHooksDir();
  mkdirSync(dir, { recursive: true });
  const hook = join(dir, "pre-push");
  writeFileSync(hook, PRE_PUSH);
  chmodSync(hook, 0o755);
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: dir,
    FACTORY_PROTECTED_BRANCHES: patterns.join(" "),
    ...(noPush ? { FACTORY_NO_PUSH: noPush } : {}),
    ...(secretScan ? { FACTORY_SECRET_SCAN: join(TOOLS_DIR, "secret-scan") } : {}),
  };
}

// ── Hotfixes: the one push to a protected branch ──

/** The flow and the step that may push to main: only the merge step of the unchanged built-in issue-gitflow. */
export const HOTFIX_FLOW = "issue-gitflow";
export const HOTFIX_PUSH_STEP = "push_main";

/** Compares flows by everything that runs; var_info only describes variables for forms, so it does not count. */
const canonical = (flow: Flow): string => stringifySorted(Object.fromEntries(Object.entries(flow).filter(([k]) => k !== "var_info")));
const stringifySorted = (v: unknown): string =>
  JSON.stringify(v,(_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as object).sort(([a], [b]) => (a < b ? -1 : 1))) : x));

const shippedCache = new Map<string, string | null>();

/** The SHA-256 (hex) of everything that runs in a flow: what a saved run keeps of its definition. */
export function flowDigest(flow: Flow): string {
  return createHash("sha256").update(canonical(flow)).digest("hex");
}

/**
 * Earlier shipped definitions of a built-in flow that still count as shipped, by the digest of the definition (see flowDigest).
 * A run saved before an upgrade keeps its own copy of the flow; without this list the upgrade would take its grant away. A digest
 * is added when a shipped flow changes, never for a copy a person made.
 */
export const PREVIOUS_SHIPPED_DIGESTS: Readonly<Record<string, readonly string[]>> = {
  // before the runs of one skill library went parallel (skill_turn, skill_base, publish_turn): one_per_repo, a publish without the turn
  "skill-write": ["e468c87495d7338c256e014e2ec46cd5abde1a6135080cb3929beb540821a3f8"],
};

/** Is this flow one of the recorded earlier shipped definitions of its name? Fails closed to false. */
export function isPreviousShippedFlow(flow: Pick<Flow, "name"> | undefined, table: Readonly<Record<string, readonly string[]>> = PREVIOUS_SHIPPED_DIGESTS): boolean {
  try {
    const name = flow?.name;
    if (typeof name !== "string" || !Object.hasOwn(table, name)) return false;
    return (table[name] ?? []).includes(flowDigest(flow as Flow));
  } catch {
    return false;
  }
}

/** Is this flow a built-in flow of that name, exactly as shipped (or exactly as an earlier version shipped it)? Fails closed to false. */
export function isShippedFlow(flow: Pick<Flow, "name"> | undefined): boolean {
  try {
    const name = flow?.name;
    if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return false;
    let want = shippedCache.get(name);
    if (want === undefined) {
      const file = join(flowDir("builtin", ""), `${name}.yaml`);
      want = existsSync(file) ? canonical(parseFlow(readFileSync(file, "utf8"), file)) : null;
      shippedCache.set(name, want);
    }
    if (want === null) return false;
    return canonical(flow as Flow) === want || isPreviousShippedFlow(flow);
  } catch {
    return false;
  }
}

/**
 * Is the hotfix path allowed for this run? "off": the setting is off. "other": the flow is not the
 * built-in issue-gitflow (any changed step, variable default, limit or sandbox counts as changed).
 * "on": the setting is on and the flow is the shipped one. Fails closed.
 */
export function hotfixState(flow: Flow, config: Pick<Config, "hotfix_to_main">): "on" | "off" | "other" {
  if (!config.hotfix_to_main) return "off";
  try {
    return flow.name === HOTFIX_FLOW && isShippedFlow(flow) ? "on" : "other";
  } catch {
    return "other";
  }
}

/** Branch names the exception may name: plain names, no glob characters, no spaces or shell syntax. */
const PUSH_ALLOW_OK = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/** The second exception: the publish step of the unchanged shipped skill-write flow pushes main of a repository an admin marked as a skill library. */
export const SKILL_WRITE_FLOW = "skill-write";
export const SKILL_PUBLISH_STEP = "publish";

/** "on" only for the shipped skill-write flow and a skill library; anything else is "other". Fails closed. */
export function skillPublishState(flow: Flow, skillLibrary: boolean): "on" | "other" {
  try {
    return skillLibrary && flow.name === SKILL_WRITE_FLOW && isShippedFlow(flow) ? "on" : "other";
  } catch {
    return "other";
  }
}

/** The third exception: the final_merge step of the unchanged shipped release-daily moves main of a connected local project. */
export const RELEASE_DAILY_FLOW = "release-daily";
export const FINAL_MERGE_STEP = "final_merge";

/** "on" only for the shipped release-daily and a local repository name; anything else is "other". Fails closed. */
export function finalReleaseState(flow: Flow, githubRepo: string | undefined): "on" | "other" {
  try {
    return flow.name === RELEASE_DAILY_FLOW && isShippedFlow(flow) && isLocalRepoName(githubRepo ?? "") ? "on" : "other";
  } catch {
    return "other";
  }
}

/**
 * FACTORY_PUSH_ALLOW for a step: set only for push_main of the unchanged shipped issue-gitflow, or for publish of the
 * unchanged shipped skill-write flow in a skill library (top level both).
 */
export function pushAllowEnv(step: Pick<Step, "id">, depth: number, vars: Record<string, string>, state: "on" | "off" | "other", skillPublish: "on" | "other" = "other", finalRelease: "on" | "other" = "other"): Record<string, string> {
  const branch = vars.main_branch ?? "";
  if (depth !== 0 || !PUSH_ALLOW_OK.test(branch)) return {};
  if (step.id === HOTFIX_PUSH_STEP && state === "on") return { FACTORY_PUSH_ALLOW: branch };
  if (step.id === SKILL_PUBLISH_STEP && skillPublish === "on") return { FACTORY_PUSH_ALLOW: branch };
  if (step.id === FINAL_MERGE_STEP && finalRelease === "on") return { FACTORY_PUSH_ALLOW: branch };
  return {};
}

/**
 * Let one step push `branch` past the hook: writes a one-time token the hook checks and returns the
 * FACTORY_PUSH_ALLOW value for that step. Call revoke() when the step ends.
 */
export function grantPush(branch: string): { env: Record<string, string>; revoke: () => void } {
  const dir = join(engineHooksDir(), "allow");
  mkdirSync(dir, { recursive: true });
  const token = randomBytes(16).toString("hex");
  const file = join(dir, token);
  writeFileSync(file, branch, { mode: 0o600 });
  return { env: { FACTORY_PUSH_ALLOW: `${branch}:${token}` }, revoke: () => rmSync(file, { force: true }) };
}

// ── The architect reads with the repository's own token ──

/** The shell steps that get the stored token, per flow (literals: src/flow/usage.ts would make an import cycle; a test pins them). */
export const REPO_READ_STEPS: ReadonlyMap<string, readonly string[]> = new Map([
  ["refine-brief", ["clone", "list_issues"]],
  ["refine-round", ["clone", "list_issues"]],
]);
export const TOKEN_REFUSED_REASON = "GitHub refused the token of this repository; check its access to Contents and Issues, or set a new token under My repositories";

/** The run fails with this when a token step is refused (not a refinement run). */
export const TOKEN_REFUSED_RUN = "GitHub refused the token of this repository; reconnect the repository under My repositories";

/** Messages of gh and git for a token that GitHub did not accept or that cannot reach the repository. */
const TOKEN_REFUSED = new RegExp(
  [
    "HTTP 401",
    "Bad credentials",
    "Could not resolve to a Repository",
    "Resource not accessible by (?:personal access token|integration)",
    "SAML enforcement",
    "SAML SSO",
    "forbids access via a (?:fine-grained )?personal access token",
    "Authentication failed for",
    "Invalid username or (?:password|token)",
    "Repository not found",
    "repository '.*' not found",
    "Write access to repository not granted",
    "Permission to .* denied",
    "The requested URL returned error: 40[13]",
    "terminal prompts disabled",
  ].join("|"),
  "i",
);

// ── A deploy key or the GitHub App in a run: fixed sentences (never text of GitHub, a key path or a token) ──

export const KEY_REFUSED_RUN = "GitHub refused the deploy key of this repository; reconnect the repository under My repositories";
export const APP_REFUSED_RUN = "GitHub refused the app's token for this repository; reconnect the repository under My repositories";
export const DEPLOY_KEY_NO_GH = "a deploy key gives git access only; choose a token or the GitHub App under My repositories";
export const APP_NOT_SET_UP_RUN = "the GitHub App is not set up on this server; ask an admin, or choose a token under My repositories";
export const APP_NOT_INSTALLED_RUN = "the GitHub App is not installed on this repository; install it, then press Test connection under My repositories";
export const APP_BROKEN_RUN = "the GitHub App of this server is not working; ask an admin to check the GitHub App settings";
export const KEY_NOT_READY = "the deploy key could not be made ready for the step; resume the run to try the step again";
export const APP_UNREACHABLE_RUN = "GitHub could not be reached for the app's token; resume the run to try the step again";
export const APP_RATE_LIMIT_RUN = "GitHub's request limit is used up, so no app token could be made; wait a while, then resume the run";
export const APP_FAILED_RUN = "the app's token could not be made; resume the run to try the step again";
export const APP_TOKEN_EXPIRED = "the app's token ran out during the step (a token lives one hour); resume the run to get a new one";
export const NO_COMMIT_IDENTITY = "the account that owns this run could not be found, so its commits have no name; set the bot name and e-mail in Settings, then resume the run";
export const SIGN_IN_NOT_REMOVED = "the sign-in folder of this run could not be removed; ask an admin to delete the folder \"sign-in\" in the run folder, then resume the run";

/** Every sentence above that failure.ts, errors.ts and the architect must recognise as it is. */
export const SIGN_IN_SENTENCES: readonly string[] = [
  KEY_REFUSED_RUN, APP_REFUSED_RUN, DEPLOY_KEY_NO_GH, APP_NOT_SET_UP_RUN, APP_NOT_INSTALLED_RUN, APP_BROKEN_RUN,
  KEY_NOT_READY, APP_UNREACHABLE_RUN, APP_RATE_LIMIT_RUN, APP_FAILED_RUN, APP_TOKEN_EXPIRED, SIGN_IN_NOT_REMOVED, NO_COMMIT_IDENTITY,
];

const RATE_LIMITED = /rate limit|abuse detection/i;

/** What git and ssh say when a host does not accept a deploy key (or the key has no access). Narrower than classifyGit: test output must not match. */
const KEY_REFUSED = /Permission denied \(publickey|ERROR: Permission to .* denied|Repository not found|Write access to repository not granted|key you are authenticating with has been marked as read only/i;

/** Did a command fail because the host refused the deploy key? */
export const keyRefused = (output: string): boolean => KEY_REFUSED.test(output);

/** Did a command fail because GitHub refused the token? A rate limit is not a refusal. */
export const tokenRefused = (output: string): boolean => TOKEN_REFUSED.test(output) && !RATE_LIMITED.test(output);

/** A check of output that comes line by line: the same answer as the check of the whole text (no pattern goes over a line end). */
export interface LineScan {
  line(l: string): void;
  found(): boolean;
}

/** `keyRefused`, line by line. */
export const keyRefusedScan = (): LineScan => {
  let refused = false;
  return {
    line: (l) => void (refused ||= keyRefused(l)),
    found: () => refused,
  };
};

/** `tokenRefused`, line by line. */
export const tokenRefusedScan = (): LineScan => {
  let refused = false;
  let limited = false;
  return {
    line: (l) => {
      refused ||= TOKEN_REFUSED.test(l);
      limited ||= RATE_LIMITED.test(l);
    },
    found: () => refused && !limited,
  };
};

/**
 * Output kept for the last step of the question round (tools/refine-round-check): a full checked `impact` answer is about
 * 60,000 characters, up to twice that escaped. Only that step gets it: no later step copies it into its environment.
 */
export const ROUND_CHECK_MAX_OUTPUT = 150_000;
/** The plan gate of the code flows prints the whole plan, the review notes and the skill request line (up to 8,000 bytes) as the coder's plan: none of it may be cut. */
export const PLAN_GATE_MAX_OUTPUT = 60_000;
/** The Jira ticket step prints the whole ticket text (the watcher cuts it at 90,000 bytes): the beginning must not be dropped (#1745). */
export const TICKET_MAX_OUTPUT = 100_000;
/** The already-fixed gate of issue-gitflow prints the snapshot of the issue for the reviewer: its own cap (OUTPUT_CAP in tools/already-fixed.mjs, 90,000) is below this, so nothing is cut (#1974). */
export const ALREADY_FIXED_MAX_OUTPUT = 100_000;
export const stepMaxOutput = (step: Pick<Step, "id">, depth: number, flowName: string): number | undefined => {
  if (depth !== 0) return undefined;
  if (flowName === "issue-gitflow" && step.id === "already_fixed_gate") return ALREADY_FIXED_MAX_OUTPUT;
  if (flowName === "jira-story" && step.id === "pull_ticket") return TICKET_MAX_OUTPUT;
  if (flowName === "refine-round" && step.id === "check_round") return ROUND_CHECK_MAX_OUTPUT;
  if ((flowName === "issue-deliver" || flowName === "issue-gitflow") && step.id === "risk_gate") return PLAN_GATE_MAX_OUTPUT;
  return undefined;
};

/** The grant: the repository read steps of a refinement flow, at the top level, in a run the server started for a refinement session. */
export function isRepoReadStep(step: Pick<Step, "id">, depth: number, flowName: string, source: string | undefined): boolean {
  return REPO_READ_STEPS.get(flowName)?.includes(step.id) === true && depth === 0 && isRefinementRun(source);
}

// ── The running Foundry's own build ──

const selfCache = new Map<string, { sha: string; repo: string } | undefined>();

/**
 * The commit a checkout was at when first asked (once per process) and its GitHub repository as
 * "owner/name" in lower case. Undefined for a folder that is not a git checkout with a GitHub origin.
 */
export const selfDir = (): string => process.env.FACTORY_SELF_DIR ?? resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export function selfBuild(dir = selfDir()): { sha: string; repo: string } | undefined {
  if (selfCache.has(dir)) return selfCache.get(dir);
  let found: { sha: string; repo: string } | undefined;
  try {
    const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const sha = git("rev-parse", "HEAD");
    const m = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(git("remote", "get-url", "origin"));
    if (/^[0-9a-f]{40}$/.test(sha) && m) found = { sha, repo: `${m[1]}/${m[2]}`.toLowerCase() };
  } catch {
    // not a git checkout, or no origin
  }
  selfCache.set(dir, found);
  return found;
}

const containsYes = new Set<string>();

/**
 * Does the running build (the commit `selfBuild()` read) contain this commit? False for anything but 40 lower-case hex digits,
 * when the build is unknown, and on any error. Only a "yes" is remembered: a "no" is asked again at the next check.
 */
export function selfContains(commit: string, dir = selfDir()): boolean {
  if (!/^[0-9a-f]{40}$/.test(commit)) return false;
  const key = `${dir}\0${commit}`;
  if (containsYes.has(key)) return true;
  const build = selfBuild(dir);
  if (!build) return false;
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", commit, build.sha], { cwd: dir, stdio: "ignore", timeout: 10_000 });
    containsYes.add(key);
    return true;
  } catch {
    return false;
  }
}

/** FACTORY_SELF_SHA and FACTORY_SELF_REPO for steps ("" when unknown). */
export function selfEnv(): Record<string, string> {
  const b = selfBuild();
  return { FACTORY_SELF_SHA: b?.sha ?? "", FACTORY_SELF_REPO: b?.repo ?? "" };
}

// ── GitHub App installation tokens ──

export { appJwt };

/** The bot's commit name and e-mail only (no token); never throws. */
export function botIdentityEnv(config: Pick<Config, "bot">): Record<string, string> {
  const env: Record<string, string> = {};
  const { name, email } = config.bot;
  if (name) env.GIT_AUTHOR_NAME = env.GIT_COMMITTER_NAME = name;
  if (email) env.GIT_AUTHOR_EMAIL = env.GIT_COMMITTER_EMAIL = email;
  return env;
}

/** Env for acting as the bot: git author/committer and the token gh (and git via gh) uses. */
export async function identityEnv(config: Config): Promise<Record<string, string>> {
  const env: Record<string, string> = { ...botIdentityEnv(config) };
  const { gh_token_env } = config.bot;
  if (config.github_app?.installation_id) env.GH_TOKEN = await installationToken(config.github_app, config.github_app.installation_id);
  else if (gh_token_env) {
    const t = process.env[gh_token_env];
    if (!t) throw new Error(`bot.gh_token_env is "${gh_token_env}" but that env var is not set`);
    env.GH_TOKEN = t;
  }
  return env;
}

// ── Docker sandbox for shell steps ──

/** Wrap a shell command so it runs in a container with only the workspace mounted. */
export const TOOLS_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../tools");

/**
 * The installed folders of the runtime dependencies that the compiled code of the tools loads (tools/flow-check).
 * Resolved as node does it, so a hoisted install works; one that is not found is left out.
 */
export function toolDependencyDirs(): { name: string; dir: string }[] {
  const require = createRequire(import.meta.url);
  return ["yaml", "zod"].flatMap((name) => {
    try {
      return [{ name, dir: dirname(require.resolve(`${name}/package.json`)) }];
    } catch {
      return [];
    }
  });
}

/**
 * The compiled code the tools load (tools/story imports ../dist/…, and node reads ../package.json for the module type).
 * In the container the tools sit at /factory-tools, so the same relative layout is /dist, /package.json and
 * /node_modules/<name>.
 * A file that is not there is not mounted: Docker would create an empty folder on the host in its place.
 */
export function toolsMounts(): string[] {
  const root = join(TOOLS_DIR, "..");
  const pairs: [string, string][] = [
    [TOOLS_DIR, "/factory-tools"],
    [join(root, "dist"), "/dist"],
    [join(root, "package.json"), "/package.json"],
    ...toolDependencyDirs().map(({ name, dir }): [string, string] => [dir, `/node_modules/${name}`]),
  ];
  return pairs.filter(([host], i) => i === 0 || existsSync(host)).flatMap(([host, target]) => ["-v", `${host}:${target}:ro`]);
}

/** A folder that is mounted into a container at the same path as on the host (so values that name it stay valid). */
export interface ExtraMount {
  path: string;
  writable: boolean;
}

/**
 * The folders a container step needs for the pre-push hook: the hook folder (`core.hooksPath`, read-only) and the folder of the
 * push log (writable, so a refusal can be recorded). Only what is set in `env`; a path that is not there is left out by dockerCommand.
 */
export function hookMounts(env: NodeJS.ProcessEnv): ExtraMount[] {
  const out: ExtraMount[] = [];
  if (!env.FACTORY_NO_PUSH) return out;
  const hooks = env.GIT_CONFIG_COUNT && /^\d+$/.test(env.GIT_CONFIG_COUNT) ? gitConfigValue(env, "core.hooksPath") : undefined;
  if (hooks && isAbsolute(hooks)) out.push({ path: hooks, writable: false });
  const log = env.FACTORY_PUSH_LOG;
  if (log && isAbsolute(log)) out.push({ path: dirname(log), writable: true });
  return out;
}

function gitConfigValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const count = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10) || 0;
  for (let i = count - 1; i >= 0; i--) if (env[`GIT_CONFIG_KEY_${i}`] === key) return env[`GIT_CONFIG_VALUE_${i}`];
  return undefined;
}

export function dockerCommand(image: string, workdir: string, command: string, envNames: string[], extraMounts: ExtraMount[] = []): { cmd: string; args: string[] } {
  const uid = process.getuid?.() ?? 1000;
  const gid = process.getgid?.() ?? 1000;
  const args = [
    "run", "--rm", "-i",
    "--user", `${uid}:${gid}`,
    "-v", `${workdir}:/work`,
    ...toolsMounts(),
    ...extraMounts.filter((m) => existsSync(m.path)).flatMap((m) => ["-v", `${m.path}:${m.path}:${m.writable ? "rw" : "ro"}`]),
    "-w", "/work",
    "-e", "HOME=/tmp",
    "-e", "FACTORY_TOOLS=/factory-tools",
    "-e", "SCF_TOOLS=/factory-tools",
    ...envNames.filter((n) => n !== "FACTORY_TOOLS" && n !== "SCF_TOOLS").flatMap((n) => ["-e", n]), // values come from our env, not the command line
    image, "sh", "-c", command,
  ];
  return { cmd: "docker", args };
}
