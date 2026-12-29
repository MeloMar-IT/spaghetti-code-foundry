import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isLocalRepoName } from "../auth/local-name.js";
import { GITHUB_HOST, githubNameOf, validGithubName } from "../auth/repo-url.js";
import { NO_RUN_OWNER, type RepoAccess, TOKEN_UNREADABLE, findLocalRepo, listAllRepos, listRepos, ownerEnterpriseRecord, ownsProject, ownsRepo, repoAccess } from "../auth/repos.js";
import { isRefinementRun } from "../auth/run-owner.js";
import { platformHostOf } from "../code-platforms/project.js";
import type { Config } from "../config.js";
import type { Step } from "../flow/schema.js";
import { type AppPermissions, GithubAppError, installationTokenInfo, repoApp } from "../github-app.js";
import { releaseTagProblem } from "../release/tag-name.js";
import { sshKeyEnv } from "../repos/connect.js";
import { APP_BROKEN_RUN, APP_FAILED_RUN, APP_NOT_INSTALLED_RUN, APP_NOT_SET_UP_RUN, APP_RATE_LIMIT_RUN, APP_REFUSED_RUN, APP_UNREACHABLE_RUN, DEPLOY_KEY_NO_GH, isRepoReadStep } from "./guards.js";
import type { RunSummary } from "./state.js";

/** The helper git calls for a password: it answers only the "get" call, from the step's environment. */
export const HELPER = '!f() { test "$1" = get && printf "username=%s\\npassword=%s\\n" "$SCF_GIT_USERNAME" "$SCF_GIT_PASSWORD"; }; f';

type StepFlags = Pick<Step, "id"> & { type?: string; repo_access?: boolean };

/** Does this step sign in with the stored token of its repository? The flag, or (for runs saved before it) the grant by name. */
export function wantsRepoAccess(step: StepFlags, depth: number, flowName: string, source: string | undefined): boolean {
  return (step.type === "shell" && step.repo_access === true) || isRepoReadStep(step, depth, flowName, source);
}

/** Why a run on a GitHub Enterprise Server host does not start (#1729). */
export const ENTERPRISE_RUNS_LATER = "This repository is on a GitHub Enterprise Server host. Runs there are not supported yet: you can connect and test it under My repositories.";

export const PLATFORM_HOST_MISMATCH = "the variable github_host names another host than the code platform host of this repository; leave it empty or set it to that host";
export const PLATFORM_HOST_NO_CONTAINER = "a step cannot sign in on a code platform host in a run container yet; turn off containers.runs for runs on this repository";
export const PLATFORM_HOST_NO_SIGNING = "a step cannot sign commits on a code platform host yet; remove sign from this step or run the repository on GitHub";
export const PLATFORM_CA_IN_IMAGE = "a Docker-image step cannot use the CA file of the code platform host yet; run the step without a Docker image";

/**
 * Refuses a run that would work on a GitHub Enterprise Server host (#1729), before any step: the variable `github_host` names
 * a host other than github.com, or the owner has "owner/name" only on an Enterprise host. It reads the stored records, not
 * the configured hosts, so removing a host from config.yaml does not lift the refusal for records that still exist. When the
 * records cannot be read, the run is refused too, whatever the config says (fail closed). A refinement run is the exception to
 * that last rule only: it signs in solely through `stepRepoAccess`, which refuses an unreadable list at the step, where the
 * autonomy check and the log name the cause. Undefined: the run may go on.
 */
export function githubHostRefused(
  vars: Readonly<Record<string, string | undefined>> | undefined,
  owner: string | undefined,
  find: (userId: string, name: string) => boolean = ownerEnterpriseRecord,
  source?: string,
  platformHost?: string,
): string | undefined {
  const given = (vars?.github_host ?? "").trim().toLowerCase();
  // a repository on a code platform host (#2007): only that host (or none) may be named, and no GitHub record is looked at
  if (platformHost !== undefined) return given === "" || given === platformHost.toLowerCase() ? undefined : PLATFORM_HOST_MISMATCH;
  if (given !== "" && given !== GITHUB_HOST) return ENTERPRISE_RUNS_LATER;
  const name = vars?.github_repo ?? "";
  if (!owner || !validGithubName(name)) return undefined;
  try {
    if (ownsRepo(owner, name)) return undefined;
    return find(owner, name) ? ENTERPRISE_RUNS_LATER : undefined;
  } catch {
    return isRefinementRun(source) ? undefined : TOKEN_UNREADABLE;
  }
}

/**
 * What the step may use: undefined when it is not a token step, or when the run has no owner and is no refinement run
 * (as before the owners existed). Looked up now, so a changed token is used by the next step.
 */
export function stepRepoAccess(
  step: StepFlags,
  depth: number,
  flowName: string,
  summary: Pick<RunSummary, "source" | "owner">,
  vars: Record<string, string>,
  config?: Partial<Pick<Config, "code_platform" | "code_platform_hosts">>,
): RepoAccess | undefined {
  if (!wantsRepoAccess(step, depth, flowName, summary.source)) return undefined;
  const ph = config ? platformHostOf(config, vars.github_repo) : undefined;
  const host = (vars.github_host ?? "").trim().toLowerCase();
  if (ph) {
    // a run on a code platform host signs in only with its owner's record on that host (#2007); never the bot, never GitHub
    if (host !== "" && host !== ph.host.toLowerCase()) return { kind: "refused", reason: PLATFORM_HOST_MISMATCH };
    if (!summary.owner) return { kind: "refused", reason: NO_RUN_OWNER };
    return repoAccess(summary.owner, vars.github_repo ?? "", { unlisted: isRefinementRun(summary.source) ? "refuse" : "admin-server", host: ph });
  }
  // a step never signs in against another host than github.com, whatever the stored records say (#1729)
  if (host !== "" && host !== GITHUB_HOST) return { kind: "refused", reason: ENTERPRISE_RUNS_LATER };
  // The open issues are read only for ask=impact: for every other ask the step gets no sign-in (and no app token is made).
  if (flowName === "refine-round" && step.id === "list_issues" && depth === 0 && vars.ask !== "impact") return undefined;
  const refinement = isRefinementRun(summary.source);
  if (!summary.owner && !refinement) return undefined;
  // A local project: a refinement run reads the folder for its owner only; there is no stored credential.
  const name = vars.github_repo ?? "";
  if (refinement && isLocalRepoName(name)) {
    if (!summary.owner) return { kind: "refused", reason: NO_RUN_OWNER };
    try {
      return ownsProject(summary.owner, name) ? { kind: "server" } : { kind: "refused", reason: `"${name}" is not one of your repositories` };
    } catch {
      return { kind: "refused", reason: TOKEN_UNREADABLE };
    }
  }
  return repoAccess(summary.owner, vars.github_repo ?? "", { unlisted: refinement ? "refuse" : "admin-server" });
}

/** A new, empty folder for `gh` (its own settings and saved sign-ins are not used). Remove it when the step ends. */
export const ghConfigDir = (): string => mkdtempSync(join(tmpdir(), "scf-gh-"));

export const removeGhConfigDir = (dir: string): void => rmSync(dir, { recursive: true, force: true });

/** What makes `gh` use only this token: it replaces the host's variables, gh gets an empty settings folder. `undefined` removes a variable. */
export function ghTokenEnv(token: string, ghDir = ""): Record<string, string | undefined> {
  return {
    GH_TOKEN: token,
    GH_ENTERPRISE_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
    GH_HOST: "github.com",
    ...(ghDir ? { GH_CONFIG_DIR: ghDir } : {}),
    GH_PROMPT_DISABLED: "1",
  };
}

/**
 * The env that makes a step use only the stored token: it replaces the bot's GH_TOKEN, gh gets an empty settings folder,
 * and git ignores the server's settings and speaks https only. The credential helper is added after the engine's own
 * GIT_CONFIG entries (core.hooksPath stays). Nothing for the server's own access. `undefined` removes an inherited variable.
 */
export function repoTokenEnv(access: RepoAccess, env: Record<string, string>, ghDir = ""): Record<string, string | undefined> {
  if (access.kind !== "token") return {};
  const n = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10) || 0;
  if (access.gitOnly) return platformTokenEnv(access, n, ghDir, env);
  let origin = "https://github.com";
  try {
    const u = new URL(access.url);
    if (u.protocol === "https:") origin = u.origin;
  } catch {
    // keep github.com
  }
  return {
    GIT_TRACE: undefined,
    GIT_TRACE_PACKET: undefined,
    GIT_TRACE_CURL: undefined,
    GIT_TRACE_CURL_NO_DATA: undefined,
    GIT_CURL_VERBOSE: undefined,
    GIT_TRACE_REDACT: "1",
    ...ghTokenEnv(access.token, ghDir),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_PARAMETERS: "",
    GIT_ALLOW_PROTOCOL: "https",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    LC_ALL: "C", // a refusal is recognised by its English text
    GCM_INTERACTIVE: "never",
    GIT_CONFIG_COUNT: String(n + 3),
    // an empty value clears every helper read so far (the workspace's .git/config); then ours, for this host only
    [`GIT_CONFIG_KEY_${n}`]: "credential.helper",
    [`GIT_CONFIG_VALUE_${n}`]: "",
    [`GIT_CONFIG_KEY_${n + 1}`]: `credential.${origin}.helper`,
    [`GIT_CONFIG_VALUE_${n + 1}`]: HELPER,
    // no extra header (an Authorization header) from the workspace's .git/config
    [`GIT_CONFIG_KEY_${n + 2}`]: "http.extraHeader",
    [`GIT_CONFIG_VALUE_${n + 2}`]: "",
    SCF_GIT_USERNAME: access.username,
    SCF_GIT_PASSWORD: access.token,
    FACTORY_REPO_URL: access.url,
    SCF_REPO_URL: access.url,
  };
}

/**
 * The env of a token on a code platform host (#2007): git access only. No GitHub token variable, the helper limited to the
 * https origin of the record, the host's CA file for that origin, and no git setting that switches the check off.
 */
function platformTokenEnv(access: Extract<RepoAccess, { kind: "token" }>, n: number, ghDir: string, env: Record<string, string>): Record<string, string | undefined> {
  let origin: string | undefined;
  try {
    const u = new URL(access.url);
    if (u.protocol === "https:" && u.port === "" && u.username === "" && u.password === "") origin = u.origin;
  } catch {
    // no usable origin
  }
  if (origin === undefined) return repoNoCredentialEnv(env, ghDir);
  const ca = access.caFile !== undefined;
  return {
    GIT_TRACE: undefined,
    GIT_TRACE_PACKET: undefined,
    GIT_TRACE_CURL: undefined,
    GIT_TRACE_CURL_NO_DATA: undefined,
    GIT_CURL_VERBOSE: undefined,
    GIT_TRACE_REDACT: "1",
    GH_TOKEN: undefined,
    GH_ENTERPRISE_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
    GIT_SSL_NO_VERIFY: undefined,
    GIT_SSL_CAINFO: undefined,
    GIT_SSL_CAPATH: undefined,
    GH_HOST: "github.com",
    ...(ghDir ? { GH_CONFIG_DIR: ghDir } : {}),
    GH_PROMPT_DISABLED: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_PARAMETERS: "",
    GIT_ALLOW_PROTOCOL: "https",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    LC_ALL: "C",
    GCM_INTERACTIVE: "never",
    GIT_CONFIG_COUNT: String(n + 3 + (ca ? 1 : 0)),
    [`GIT_CONFIG_KEY_${n}`]: "credential.helper",
    [`GIT_CONFIG_VALUE_${n}`]: "",
    [`GIT_CONFIG_KEY_${n + 1}`]: `credential.${origin}.helper`,
    [`GIT_CONFIG_VALUE_${n + 1}`]: HELPER,
    [`GIT_CONFIG_KEY_${n + 2}`]: "http.extraHeader",
    [`GIT_CONFIG_VALUE_${n + 2}`]: "",
    ...(ca ? { [`GIT_CONFIG_KEY_${n + 3}`]: `http.${origin}/.sslCAInfo`, [`GIT_CONFIG_VALUE_${n + 3}`]: access.caFile } : {}),
    SCF_GIT_USERNAME: access.username,
    SCF_GIT_PASSWORD: access.token,
    FACTORY_REPO_URL: access.url,
    SCF_REPO_URL: access.url,
  };
}

/**
 * Like `repoTokenEnv`, for a network operation with no credential: the same settings (https only, no prompts, an empty
 * `gh` folder, no helper, no extra header), no token. The entries come after the engine's own GIT_CONFIG entries.
 */
export function repoNoCredentialEnv(env: Record<string, string>, ghDir = ""): Record<string, string | undefined> {
  const n = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10) || 0;
  return {
    GIT_TRACE: undefined,
    GIT_TRACE_PACKET: undefined,
    GIT_TRACE_CURL: undefined,
    GIT_TRACE_CURL_NO_DATA: undefined,
    GIT_CURL_VERBOSE: undefined,
    GIT_TRACE_REDACT: "1",
    GH_TOKEN: undefined,
    GH_ENTERPRISE_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
    GH_HOST: "github.com",
    ...(ghDir ? { GH_CONFIG_DIR: ghDir } : {}),
    GH_PROMPT_DISABLED: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_PARAMETERS: "",
    GIT_ALLOW_PROTOCOL: "https",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    LC_ALL: "C",
    GCM_INTERACTIVE: "never",
    GIT_CONFIG_COUNT: String(n + 2),
    [`GIT_CONFIG_KEY_${n}`]: "credential.helper",
    [`GIT_CONFIG_VALUE_${n}`]: "",
    [`GIT_CONFIG_KEY_${n + 1}`]: "http.extraHeader",
    [`GIT_CONFIG_VALUE_${n + 1}`]: "",
  };
}

// ── The GitHub App: a new token for one step ──

export type AppTokenResult = { ok: true; token: string; expires: number } | { ok: false; reason: string };

/**
 * A new installation token limited to the repository, for one step. Never cached, never stored. A failure is a fixed sentence:
 * no text of GitHub, no request, no key path.
 */
export async function appTokenAccess(access: Extract<RepoAccess, { kind: "app" }>, config: Pick<Config, "github_app">, timeoutMs = 20_000, permissions?: AppPermissions): Promise<AppTokenResult> {
  const app = repoApp(config);
  if (!app) return { ok: false, reason: APP_NOT_SET_UP_RUN };
  try {
    const t = await installationTokenInfo(app, access.installationId, { repository: access.github.split("/")[1], fresh: true, timeoutMs, ...(permissions ? { permissions } : {}) });
    return { ok: true, ...t };
  } catch (e) {
    if (!(e instanceof GithubAppError)) return { ok: false, reason: APP_FAILED_RUN };
    if (e.code === "key") return { ok: false, reason: APP_BROKEN_RUN };
    if (e.code === "unreachable") return { ok: false, reason: APP_UNREACHABLE_RUN };
    if (e.code === "answer") return { ok: false, reason: APP_FAILED_RUN };
    if (e.rateLimited) return { ok: false, reason: APP_RATE_LIMIT_RUN };
    if (e.status === 401) return { ok: false, reason: APP_BROKEN_RUN };
    if (e.status === 404 || e.status === 422) return { ok: false, reason: APP_NOT_INSTALLED_RUN };
    if (e.status === 403) return { ok: false, reason: APP_REFUSED_RUN };
    return { ok: false, reason: APP_FAILED_RUN };
  }
}

// ── The deploy key: a folder in the run folder, only while the step runs ──

export const signInDir = (runDir: string): string => join(runDir, "sign-in");

/** The folder of the signing key of a step that signs (#1819), inside the sign-in folder. */
export const signDir = (runDir: string): string => join(signInDir(runDir), "sign");

/** The holder note: which process made the sign-in folder, so the start-up sweep leaves a folder of a live server alone. */
export function writeHolderNote(dir: string): void {
  writeFileSync(join(dir, "holder"), `${process.pid}\n${processStart(process.pid)}\n`, { mode: 0o600 });
}

/** When a process started, as `ps` prints it ("" when that cannot be told). */
export function processStart(pid: number): string {
  try {
    return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim();
  } catch {
    return "";
  }
}

const rmTree = (path: string): void => rmSync(path, { recursive: true, force: true });

/**
 * Removes `sign-in/sign/key` (#1819) first. A `sign` link is only unlinked: what it points to stays. Call it only when `sign-in`
 * itself is a real folder (a path through a link would reach outside the run folder). Never throws.
 */
export function removeSignKey(runDir: string, rm: (path: string) => void = rmTree): void {
  const sign = signDir(runDir);
  try {
    const st = lstatSync(sign);
    if (st.isSymbolicLink()) unlinkSync(sign);
    else if (st.isDirectory()) rm(join(sign, "key"));
  } catch {
    // nothing there, or it cannot be removed now: the folder removal that follows decides
  }
}

/**
 * Removes the sign-in folder of a run. A link is removed as a link (what it points to stays). The key goes first; when the
 * folder cannot be emptied, its mode is set back once and it is tried again. Returns false (never throws) when something is left.
 */
export function removeSignInDir(runDir: string, rm: (path: string) => void = rmTree): boolean {
  const dir = signInDir(runDir);
  try {
    try {
      if (lstatSync(dir).isSymbolicLink()) {
        unlinkSync(dir);
        return true;
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw e;
    }
    const attempt = () => {
      removeSignKey(runDir, rm);
      try {
        rm(join(dir, "key"));
      } catch {
        // the folder is removed next; that decides
      }
      rm(dir);
    };
    try {
      attempt();
    } catch {
      chmodSync(dir, 0o700);
      attempt();
    }
    return !existsSync(dir);
  } catch {
    return false;
  }
}

const standIn = (marker: string) =>
  `#!/bin/sh\n# Stand-in for gh in a step that signs in with a deploy key: it gives git access only.\n: > ${JSON.stringify(marker)}\nprintf '%s\\n' '${DEPLOY_KEY_NO_GH}' >&2\nexit 1\n`;

/**
 * Makes the sign-in folder (0700) with the key (0600), the holder note and the `gh` stand-in, and returns the step's env and the
 * stand-in's marker. Throws when something cannot be written; the caller then removes the folder.
 */
export function prepareKeyStep(access: Extract<RepoAccess, { kind: "key" }>, runDir: string, env: Record<string, string>, ghDir = ""): { env: Record<string, string | undefined>; marker: string } {
  const dir = signInDir(runDir);
  if (!removeSignInDir(runDir)) throw new Error("a sign-in folder is left");
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o700);
  const ssh = sshKeyEnv(dir, access.key);
  writeHolderNote(dir);
  const bin = join(dir, "bin");
  mkdirSync(bin, { mode: 0o700 });
  const marker = join(dir, "gh-called");
  writeFileSync(join(bin, "gh"), standIn(marker), { mode: 0o700 });
  chmodSync(join(bin, "gh"), 0o700);
  return { env: repoKeyEnv(access, env, ssh, `${bin}:${env.PATH ?? process.env.PATH ?? ""}`, marker, ghDir), marker };
}

/**
 * The env that makes a step use only the deploy key: git ignores the agent, the account's ssh files and the server's settings
 * and speaks ssh only; there is no GH_TOKEN (the `gh` stand-in answers instead). `undefined` removes an inherited variable.
 */
export function repoKeyEnv(
  access: Extract<RepoAccess, { kind: "key" }>,
  env: Record<string, string>,
  ssh: { SCF_SSH_KEY: string; SCF_KNOWN_HOSTS: string; GIT_SSH_COMMAND: string },
  path: string,
  marker: string,
  ghDir = "",
): Record<string, string | undefined> {
  const n = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10) || 0;
  return {
    ...ssh,
    SSH_AUTH_SOCK: undefined,
    GIT_SSH: undefined,
    GIT_TRACE: undefined,
    GIT_TRACE_PACKET: undefined,
    GIT_TRACE_CURL: undefined,
    GIT_CURL_VERBOSE: undefined,
    GH_TOKEN: undefined,
    GH_ENTERPRISE_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
    GH_HOST: "github.com",
    ...(ghDir ? { GH_CONFIG_DIR: ghDir } : {}),
    GH_PROMPT_DISABLED: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_PARAMETERS: "",
    GIT_ALLOW_PROTOCOL: "ssh",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    LC_ALL: "C",
    GIT_CONFIG_COUNT: String(n + 1),
    [`GIT_CONFIG_KEY_${n}`]: "credential.helper", // no helper from the workspace's .git/config
    [`GIT_CONFIG_VALUE_${n}`]: "",
    PATH: path,
    SCF_NO_GH_MARKER: marker,
    FACTORY_REPO_URL: access.url,
    SCF_REPO_URL: access.url,
  };
}

/** Did a step call the `gh` stand-in? Read it before the folder is removed. */
export const ghStandInCalled = (marker: string): boolean => existsSync(marker);

/** Does this holder note name a process that still runs as the one that wrote it? An unknown start time counts as alive. */
function holderAlive(dir: string): boolean {
  let text: string;
  try {
    text = readFileSync(join(dir, "holder"), "utf8");
  } catch {
    return false;
  }
  const [pidText = "", start = ""] = text.split("\n");
  const pid = Number(pidText);
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  const now = processStart(pid);
  return !start || !now || start === now;
}

/**
 * At server start: removes the sign-in folder of every run whose holder does not run any more (or has no holder note).
 * A pid that was reused by another process has another start time. Counts what was removed and what could not be.
 */
export function sweepSignInDirs(runsDir: string): { removed: number; failed: number } {
  const out = { removed: 0, failed: 0 };
  let names: string[];
  try {
    names = readdirSync(runsDir);
  } catch {
    return out;
  }
  for (const name of names) {
    const runDir = join(runsDir, name);
    const dir = signInDir(runDir);
    let link: boolean;
    try {
      link = lstatSync(dir).isSymbolicLink();
    } catch {
      continue;
    }
    if (!link && holderAlive(dir)) continue;
    if (removeSignInDir(runDir)) out.removed++;
    else out.failed++;
  }
  return out;
}

/** The folder of a connected local repository for the tools of a step (`FACTORY_LOCAL_REPO_DIR`); nothing for any other repository. */
export function localRepoEnv(githubRepo: string | undefined, find: (name: string) => { url: string; settings?: { pushRemote?: boolean; release_tag?: string } } | undefined = findLocalRepo): Record<string, string> {
  if (!githubRepo || !isLocalRepoName(githubRepo)) return {};
  try {
    const rec = find(githubRepo);
    if (!rec) return {};
    const { pushRemote, release_tag } = rec.settings ?? {};
    return { FACTORY_LOCAL_REPO_DIR: rec.url, ...(pushRemote === true ? { FACTORY_LOCAL_PUSH: "yes" } : {}), ...(release_tag ? { FACTORY_RELEASE_TAG: release_tag } : {}) };
  } catch {
    return {};
  }
}

/**
 * The repository's `release_tag` pattern for the tools of a step (`FACTORY_RELEASE_TAG`), for a GitHub repository: the run owner's
 * record first, else the first record with a valid pattern. Nothing for a local name, no setting, a bad pattern or any error.
 */
export function githubReleaseTagEnv(
  githubRepo: string | undefined,
  owner: string | undefined,
  records: () => readonly { url: string; owner?: string; settings?: { release_tag?: string } }[] = listAllRepos,
): Record<string, string> {
  if (!githubRepo || isLocalRepoName(githubRepo)) return {};
  try {
    const want = githubNameOf(`https://github.com/${githubRepo}`)?.toLowerCase();
    if (!want) return {};
    const mine: string[] = [];
    const others: string[] = [];
    for (const r of records()) {
      if (typeof r?.url !== "string" || githubNameOf(r.url)?.toLowerCase() !== want) continue;
      const p = r.settings?.release_tag;
      if (typeof p !== "string" || releaseTagProblem(p) !== undefined) continue;
      (owner && r.owner === owner ? mine : others).push(p);
    }
    const p = mine[0] ?? others[0];
    return p ? { FACTORY_RELEASE_TAG: p } : {};
  } catch {
    return {};
  }
}

/**
 * The GitHub names of the run owner's repositories, comma-separated, for the tools of a step (`FACTORY_OWNER_REPOS`): the
 * repositories a wait may name as "owner/name#N". Names only, no credential. Always set: empty with no owner or when the list
 * cannot be read, so an inherited value never counts.
 */
export function ownerReposEnv(owner: string | undefined, list: (userId: string) => readonly { url: string }[] = listRepos): { FACTORY_OWNER_REPOS: string } {
  if (!owner) return { FACTORY_OWNER_REPOS: "" };
  try {
    const names = new Map<string, string>();
    for (const r of list(owner)) {
      const name = typeof r?.url === "string" ? githubNameOf(r.url) : undefined;
      if (name && validGithubName(name) && !names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
    }
    return { FACTORY_OWNER_REPOS: [...names.values()].join(",") };
  } catch {
    return { FACTORY_OWNER_REPOS: "" };
  }
}
