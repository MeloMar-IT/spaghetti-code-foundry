import type { IncomingMessage, ServerResponse } from "node:http";
import { basename } from "node:path";
import { auditAction, auditActions } from "../auth/audit.js";
import { changeDetail, watcherChanges } from "../auth/audit-changes.js";
import { spentTodayByProject, type ProjectRef } from "../engine/state.js";
import { REPO_METHODS, type RepoRecord, RepoError, addRepo, allowRemotePush, checkNewRepo, checkRepoAuth, checkRepoBudget, getRepo, projectDailyBudget, setRepoBudget, setRepoWorkspace, listAllRepos, listRepos, ownsRepo, readRepoSecret, removeGithubRepo, removeRepo, setRepoAuth, setRepoReady, setRepoConnection, setRepoSettings, transferRepo, watchersRemovedDetail } from "../auth/repos.js";
import { checkRepoSettings } from "../auth/repo-settings.js";
import { checkReviewRulesBody, readReviewRules, setRepoReviewRules } from "../auth/review-rules.js";
import { checkStandingInput, readStandingDecisions, standingAuditDetail, standingKeyOf, standingView, writeStandingDecisions } from "../repos/standing-decisions.js";
import { acceptanceAuditDetail, acceptanceView, checkAcceptanceSettings, readAcceptance, settingsOf, writeAcceptanceSettings } from "../repos/review-acceptance.js";
import { localHasRemote, localRepoName } from "../auth/local-repo.js";
import { RecipeError, parseRecipe } from "../release/recipe.js";
import { readyView } from "../refinement/ready-list.js";
import { enterpriseHostOf, githubKey, githubNameOf, platformRepoAddress, platformRepoOf, tryParseRepoUrl } from "../auth/repo-url.js";
import type { Config } from "../config.js";
import { platformHostByName, platformHostForUrl } from "../code-platforms/project.js";
import { type InstallProblem, type RepoApp, installUrl, repoApp, repoInstallation } from "../github-app.js";
import { type Code, type ConnectOpts, ConnectError, TEST_TIMEOUT_MS, blockedResult, testConnection } from "../repos/connect.js";
import { StoreError } from "../auth/store.js";
import { readControllerOff, setRepoController } from "../repos/controller-limits.js";
import { idsOfRecord, readRunDockerAllowed, recordRunDockerOn, setRepoRunDocker } from "../containers/run-docker.js";
import { checkRunImageInput, repoRunImageOf, runImageView, setRepoRunImage } from "../containers/repo-run-image.js";
import { releaseVersion } from "../containers/run-image.js";
import { sonarOn, sonarProjectView, readSonarProjects, startSonarProject } from "../sonar-project.js";
import { ProjectMoveError, moveProjectToGithub, parseMoveBody } from "../repos/move-to-github.js";
import { type PublishBinding, PUBLISH_WORDS, fingerprint, publishGrantsOf, refusalText } from "../repos/publish-grants.js";
import { ownerPushTarget } from "../repos/local-branch.js";
import { MoveError } from "../stories/move-to-github.js";
import { allAppRepos, appRepoAllowed, getAppRepos, onAppList } from "../auth/app-repos.js";
import { type User, getUser, listUsers } from "../auth/users.js";
import { KeyError } from "../credentials/keychain.js";
import { NO_KEY_ANSWER } from "./api-credentials.js";
import { KeygenError } from "../credentials/ssh-keygen.js";
import { AutonomyError, connectLevel, levelIn, readAutonomy } from "../governance/autonomy-store.js";
import { AutonomyLevelSchema, type AutonomyLevel } from "../governance/autonomy.js";
import { AutonomyRefused, checkReason, initialLevelNeedsAdmin, setInitialLevelLocked } from "../governance/autonomy-change.js";
import { type FlowVarsOf, loadSettingsRules } from "../repos/settings-rules.js";
import { effectiveVars } from "../engine/runner.js";
import { type DescribeVars, RepoWatcherError, addRepoWatcher, listRepoWatchers, previewRepoWatcher, removeRepoWatcher, updateRepoWatcher, watcherRepoProblem, type WatcherChangeRequest } from "../repos/watchers.js";
import { redactedJson } from "../credentials/redact.js";
import { reviewWatcher } from "../setup-agent/review.js";
import { watcherAuditPrefix } from "../repos/watcher-preview.js";
import type { BackupMeta } from "../repos/setting-backups.js";
import type { ControllerChecks } from "../repos/watcher-controller.js";
import { reasonOf } from "./change-reason.js";
import { readFileSync } from "node:fs";
import { parseFlow, resolveFlowPath } from "../flow/load.js";
import { DEFAULT_FLOWS } from "../queue/watcher.js";
import { watcherState } from "../words.js";
import { knownWorkspace } from "../workspaces/index.js";
import { watchersWithNext } from "./next.js";
import { HttpError, readJson, send } from "./http.js";
import { scopedRepos } from "./workspace-scope.js";
import { previewRoutes } from "./api-preview.js";
import { checkRepoMethod } from "./permissions.js";
import type { ApiContext, Route } from "./server.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INTERNAL = "the repository list is not working; see the server log";
const STATUS = { "bad-name": 400, "bad-url": 400, "bad-auth": 400, duplicate: 409, taken: 409, limit: 400, "not-found": 404, "no-owner": 404, "bad-settings": 400, "bad-owner": 400, blocked: 409, "no-credential": 409, "bad-ready": 400, "needs-publish": 409, unfinished: 409 } as const;

/**
 * Runs repository-list code. Input errors become 4xx; everything else is logged (the file name and the kind, never
 * a path or a value) and answered with a plain 500.
 */
export function guardedRepos<T>(ctx: ApiContext, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof RepoError) throw new HttpError(STATUS[e.code], e.message);
    if (e instanceof HttpError) throw e;
    const log = ctx.diagLog;
    if (e instanceof KeygenError) {
      log?.(`repos: ssh-keygen ${e.code}`);
      throw new HttpError(500, "the SSH key could not be made; see the server log");
    }
    if (e instanceof StoreError) log?.(`repos: ${basename(e.file)} ${e.kind}`);
    else if (e instanceof KeyError) {
      if (e.code === "no-key") {
        log?.("repos: no credential key");
        throw new HttpError(503, NO_KEY_ANSWER);
      }
      log?.(`repos: keychain ${e.code === "wrong-key" ? "wrong-key" : "failed"}`);
    } else log?.(`repos: unexpected ${e instanceof Error ? e.name : "error"}`);
    throw new HttpError(500, INTERNAL);
  }
}

const WATCHER_STATUS = { "bad-watcher": 400, duplicate: 409, "not-found": 404, stale: 409 } as const;

/** Like guardedRepos, for the watcher store: its input errors become 4xx; a broken store gives the fixed 500. */
export function guardedWatchers<T>(ctx: ApiContext, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof RepoWatcherError) throw new HttpError(WATCHER_STATUS[e.code], e.message, undefined, e.problems ? { issues: e.problems } : undefined);
    return guardedRepos(ctx, () => {
      throw e;
    });
  }
}

/** GET /api/watchers: the watchers that run or are listed from config.yaml, and the stored ones that cannot run (with their `problem`, in the disabled, paused or error state, without a status). */
export function watcherRows(ctx: ApiContext) {
  const blocked = ctx.blockedWatchers().map((b) => ({ ...b, state: watcherState(!b.enabled ? "disabled" : b.paused ? "paused" : "error") }));
  return [...watchersWithNext(ctx), ...blocked];
}

/**
 * Removes a repository through `remove` (which also removes its watchers), writes the audit lines and always brings the
 * running watchers in line, also when the removal failed half way.
 */
function removeAndTell(ctx: ApiContext, by: string, remove: () => ReturnType<typeof removeRepo>): void {
  try {
    const r = guardedRepos(ctx, remove);
    if (r.removed) {
      auditAction(ctx.diagLog, by, "repo-remove", r.removed.id, r.removed.url);
      if (r.watchers?.length) auditAction(ctx.diagLog, by, "repo-change", r.removed.id, watchersRemovedDetail(r.watchers));
    }
    oldKeys(ctx, r.oldKeysLeft, "the repository was removed");
  } finally {
    ctx.watchers.sync();
  }
}

/**
 * A repository that a role is granted for cannot be removed (#1702): its grants name the record, so without it they would stop
 * applying and the restriction would end. The grant is taken away first. It runs inside the lock of the removal, which setGrants
 * also holds, so a grant cannot be saved between the check and the removal. A read that fails is left to the guard (a sanitized 500).
 */
export function refuseWhileGranted(rec: Pick<RepoRecord, "id">): void {
  if (listUsers().some((u) => u.grants?.some((g) => "repo" in g && g.repo === rec.id))) {
    throw new HttpError(409, "a role is granted for this repository; take the grant away first");
  }
}

/**
 * The CA options of a connection test for an address: the GitHub Enterprise Server host wins; else the plugin platform host
 * when it has a CA file (#2006); else none.
 */
export function connectHosts(config: Pick<Config, "github_enterprise" | "code_platform_hosts">, url: string): Pick<ConnectOpts, "enterprise" | "platformCa"> {
  const listed = enterpriseHostOf(url, config.github_enterprise ?? []);
  if (listed) return { enterprise: { host: listed.host, ...(listed.ca_file ? { caFile: listed.ca_file } : {}) } };
  const platform = platformHostForUrl(config, url);
  return platform?.ca_file ? { platformCa: { host: platform.host, caFile: platform.ca_file } } : {};
}

const PLATFORM_METHODS = "a plugin platform uses \"https-token\", \"ssh-deploy-key\" or \"none\"; the GitHub methods work only on GitHub";

/** The address of POST /api/repos { platform, name, method }, or a 400. The messages never quote the input. */
function platformUrlOf(config: Pick<Config, "code_platform_hosts">, body: Record<string, unknown>): string {
  if (given(body, "url") !== undefined) throw new HttpError(400, 'give either "url", or "platform" with "name"');
  const method = body.method;
  if (method !== "https-token" && method !== "ssh-deploy-key" && method !== "none") throw new HttpError(400, PLATFORM_METHODS);
  const host = platformHostByName(config, body.platform);
  if (!host) throw new HttpError(400, "no host is listed for this code platform (code_platform_hosts in config.yaml); ask an admin to add it");
  const name = platformRepoOf(body.name);
  if (!name) throw new HttpError(400, 'the name must be a repository path such as "group/app": at least two parts, without empty parts, ".", "..", "%", "?", "#" or control characters');
  return platformRepoAddress(host.host, name, method);
}

/** A value of the body: missing or null is "not given"; anything else goes to the store, which checks it. */
const given = (body: Record<string, unknown>, key: string): unknown => (body[key] === null ? undefined : body[key]);

/**
 * The starting level of POST /api/repos: undefined when `autonomy` is not given (the repository then starts at the default
 * level). Answers 400 for a bad level or reason and 403 for a non-admin who asks for a level above the default.
 * The messages never quote the input.
 */
function startLevelOf(user: User, body: Record<string, unknown>): { level: AutonomyLevel; reason?: string } | undefined {
  const raw = given(body, "autonomy");
  const reasonRaw = given(body, "autonomyReason");
  if (raw === undefined) {
    if (reasonRaw !== undefined) throw new HttpError(400, "autonomyReason needs autonomy");
    return undefined;
  }
  const parsed = AutonomyLevelSchema.safeParse(raw);
  if (!parsed.success) throw new HttpError(400, "the level is not valid");
  let reason: string | undefined;
  if (reasonRaw !== undefined) {
    try {
      reason = checkReason(reasonRaw);
    } catch (e) {
      if (e instanceof AutonomyError) throw new HttpError(400, e.message);
      throw e;
    }
  }
  if (user.role !== "admin" && initialLevelNeedsAdmin(parsed.data)) throw new HttpError(403, "only an admin can start a repository at delivery-handoff");
  return { level: parsed.data, reason };
}

/** `addRepo`'s `beforeSave` for a chosen starting level: sets it and writes its audit line, under the lock. */
const startLevel = (start: { level: AutonomyLevel; reason?: string }, by: string) => (id: string): void => {
  try {
    setInitialLevelLocked({ id, level: start.level, reason: start.reason, by });
  } catch (e) {
    if (e instanceof AutonomyError) throw new HttpError(400, e.message);
    if (e instanceof AutonomyRefused) throw new HttpError(e.status, e.message);
    throw e;
  }
};

/** After a wipe: an old key that is still in the Keychain is reported, like the credentials API does. */
function oldKeys(ctx: ApiContext, left: number, done: string): void {
  if (!left) return;
  ctx.diagLog?.(`repos: ${left} old key(s) still in the Keychain; run scf credential rotate-key`);
  throw new HttpError(500, `${done}, but an old key is still in the Keychain, so older copies of the data could be read; try again, or run scf credential rotate-key`);
}

const APP_NOT_ALLOWED = "the administrator has not allowed your account to connect this repository through the GitHub App; ask the administrator, or choose another method";

/** 403 when a user's list does not hold the repository. An admin is not limited. GitHub is not asked before this. */
function needOnAppList(ctx: ApiContext, user: User, github: string | undefined): void {
  if (user.role === "admin" || github === undefined) return;
  if (!guardedRepos(ctx, () => appRepoAllowed(user.id, github))) throw new HttpError(403, APP_NOT_ALLOWED);
}

const APP_NOT_SET_UP = "the GitHub App is not set up on this server; ask the administrator, or choose another method";

/** The app, or a 400 when the administrator has not set it up. */
function needApp(ctx: ApiContext): RepoApp {
  const app = repoApp(ctx.config());
  if (!app) throw new HttpError(400, APP_NOT_SET_UP);
  return app;
}

/**
 * Finds the installation of the app on a GitHub repository. Answers 409 when the app is not installed there. Nothing of the
 * app (key, tokens, GitHub's text) is logged or answered; the log holds a fixed word.
 */
async function lookupInstallation(ctx: ApiContext, app: RepoApp, github: string | undefined): Promise<string> {
  const found = github ? await repoInstallation(app, github) : ({ ok: false, problem: "failed" } as const);
  if (found.ok) return found.installationId;
  if (found.problem === "not-installed") throw new HttpError(409, "the GitHub App is not installed on this repository; install it with the link on the page, then save again");
  ctx.diagLog?.(`repos: github-app ${found.problem}`);
  if (found.problem === "app-broken") throw new HttpError(500, "the GitHub App of this server is not working; ask the administrator");
  throw new HttpError(502, "GitHub could not be asked about the app; try again later");
}

const BLOCKED: Record<InstallProblem, Code> = { "not-installed": "app-not-installed", "app-broken": "app-broken", "rate-limit": "rate-limit", unreachable: "unreachable", failed: "failed" };

/** A record as its owner sees it: with `github` ("owner/name") when it is a GitHub repository. */
const shown = <T extends { url: string; id?: string; method?: string }>(r: T): T & { github?: string; localName?: string } => {
  const github = githubNameOf(r.url);
  // A local record has no GitHub name; its runs are known by this name (vars.github_repo), so the pages can match them to the project.
  const localName = r.method === "local" && typeof r.id === "string" ? localRepoName({ id: r.id, url: r.url }) : undefined;
  return github === undefined && localName === undefined ? r : { ...r, ...(github !== undefined ? { github } : {}), ...(localName !== undefined ? { localName } : {}) };
};

/** The autonomy level of a repository id. A file that cannot be read gives `observe` for all, as a run start treats it. */
function repoLevels(): (id: string) => AutonomyLevel {
  try {
    const store = readAutonomy();
    return (id) => levelIn(store, "repos", id);
  } catch {
    return () => "observe";
  }
}

/** The public keys of deploy-key records; `send` keeps them readable (a public key is not a secret). */
const publicKeys = (repos: Pick<RepoRecord, "publicKey">[]) => repos.flatMap((r) => (r.publicKey ? [r.publicKey] : []));

/** A record for the admin page: with `github` ("owner/name") when it is a GitHub repository, its settings (`{}` when none) and the owner's name, e-mail, role and status (null when the account is gone). */
function adminRow(rec: RepoRecord, users?: Map<string, User>, lists?: Map<string, string[]>, hasRemote?: boolean) {
  const u = users ? users.get(rec.owner) : getUser(rec.owner);
  const github = rec.method === "github-app" ? tryParseRepoUrl(rec.url)?.github : undefined;
  const offList = github !== undefined && u?.role === "user" && !onAppList(lists ? (lists.get(rec.owner) ?? []) : getAppRepos(rec.owner), github);
  const name = githubNameOf(rec.url);
  const problem = watcherRepoProblem(rec, u ?? undefined);
  const { definitionOfReady, ...rest } = rec;
  return { ...rest, settings: rec.settings ?? {}, ready: readyView(definitionOfReady), account: u ? { name: u.name, email: u.email, role: u.role, status: u.status } : null, ...(name !== undefined ? { github: name } : {}), ...(problem ? { watcherProblem: problem } : {}), ...(offList ? { offAppList: true } : {}), ...(rec.method === "local" ? { hasRemote: hasRemote === true, localName: localRepoName(rec) } : {}) };
}

/** Does the folder of each local record have a git remote? Asynchronous, at most 4 checks at a time (see `localHasRemote`). */
async function remoteFlags(recs: readonly RepoRecord[]): Promise<Map<string, boolean>> {
  const local = recs.filter((r) => r.method === "local");
  const out = new Map<string, boolean>();
  let next = 0;
  const worker = async () => {
    for (let r = local[next++]; r; r = local[next++]) out.set(r.id, await localHasRemote(r.url));
  };
  await Promise.all(Array.from({ length: Math.min(4, local.length) }, worker));
  return out;
}

/** Checks a `releaseRecipe` in the settings body with the recipe schema (here, not in checkRepoSettings: that would be an import cycle). */
function checkReleaseRecipe(body: unknown): void {
  const t = checkRepoSettings(body).releaseRecipe;
  if (t === undefined) return;
  try {
    parseRecipe(t);
  } catch (e) {
    if (!(e instanceof RecipeError)) throw e;
    const lines = e.message.split("\n").map((l) => l.trim().replace(/^- /, "")).filter(Boolean);
    throw new RepoError("bad-settings", `releaseRecipe: ${lines.join("; ")}`);
  }
}

/** The admin calls (the permission table lets only an admin through): all repositories, their settings, and transfer. */
/** The daily cap of a repository for an admin: its own, the Simple default, the cap in effect and today's spend (#792). */
function budgetView(ctx: ApiContext, rec: RepoRecord) {
  const defaultUsd = ctx.config().simple_project_daily_budget_usd || null;
  const github = tryParseRepoUrl(rec.url)?.github;
  const ref: ProjectRef = github ? { githubRepo: github } : { repoId: rec.id };
  const effective = ctx.config().cost_limits ? projectDailyBudget(ref, rec.owner, defaultUsd ?? undefined) : undefined;
  return {
    id: rec.id,
    dailyBudgetUsd: rec.dailyBudgetUsd ?? null,
    defaultUsd,
    effectiveUsd: effective ?? null,
    spentTodayUsd: spentTodayByProject(ctx.opts.runsDir, ref),
    enforced: !!ctx.config().cost_limits,
  };
}

async function adminRepos(ctx: ApiContext, req: IncomingMessage, res: ServerResponse, seg: string[], method: string, caller: User): Promise<boolean> {
  const by = caller.id;
  if (seg[1] !== "repos") return false;
  if (seg.length === 2 && method === "GET") {
    const all = scopedRepos(caller, guardedRepos(ctx, () => listAllRepos()));
    const remotes = await remoteFlags(all);
    const rows = guardedRepos(ctx, () => {
      const users = new Map(listUsers().map((u) => [u.id, u]));
      const lists = allAppRepos();
      const level = repoLevels();
      const sonar = readSonarProjects(ctx.diagLog);
      const config = ctx.config();
      let off: Set<string> | undefined;
      try {
        off = readControllerOff();
      } catch {
        off = undefined; // unreadable: the field is left out, the page says so
      }
      let dockerAllowed: Set<string> | undefined;
      try {
        dockerAllowed = readRunDockerAllowed();
      } catch {
        dockerAllowed = undefined; // unreadable: the field is left out, the page says so
      }
      let rules: Record<string, string> | undefined;
      try {
        rules = readReviewRules();
      } catch {
        rules = undefined; // unreadable: the field is left out, the page says so
      }
      const dockerOn = (r: RepoRecord): { runDocker: { on: boolean } } | Record<string, never> => {
        if (!dockerAllowed) return {};
        try {
          return { runDocker: { on: recordRunDockerOn(r, dockerAllowed) } };
        } catch {
          return {};
        }
      };
      return all.map((r) => ({ ...adminRow(r, users, lists, remotes.get(r.id)), autonomy: level(r.id), sonar: sonarProjectView(r, config, sonar), ...(off ? { controller: { on: !off.has(r.id), foundryOn: config.controller.enabled } } : {}), ...dockerOn(r), ...(rules ? { reviewRules: rules[r.id] ?? null } : {}) }));
    });
    return send(res, 200, rows, publicKeys(rows)), true;
  }
  if (seg.length === 4 && seg[3] === "settings" && method === "PUT") {
    const body = await readJson(req);
    const r = guardedRepos(ctx, () => {
      checkReleaseRecipe(body);
      return setRepoSettings(seg[2]!, body);
    });
    if (r.changed.length) auditAction(ctx.diagLog, by, "repo-change", r.repo.id, `settings: ${r.changed.join(", ")}`);
    if (r.changed.includes("sonar") && sonarOn(ctx.config(), r.repo.settings)) startSonarProject(ctx.config, r.repo.id, ctx.diagLog);
    const row = adminRow(r.repo, undefined, undefined, r.repo.method === "local" ? await localHasRemote(r.repo.url) : undefined);
    return send(res, 200, row, publicKeys([row])), true;
  }
  if (seg.length === 4 && seg[3] === "controller" && method === "PUT") {
    const body = await readJson(req);
    const on = typeof body === "object" && body !== null ? (body as { on?: unknown }).on : undefined;
    if (typeof on !== "boolean") throw new HttpError(400, 'the body is { "on": true or false }');
    const id = seg[2]!;
    if (!guardedRepos(ctx, () => getRepo(id))) throw new HttpError(404, "no such repository");
    const r = guardedRepos(ctx, () => setRepoController(id, on));
    if (r.changed) auditAction(ctx.diagLog, by, "repo-change", id, on ? "controller: on for this repository" : "controller: off for this repository");
    return send(res, 200, { on: r.on, foundryOn: ctx.config().controller.enabled }), true;
  }
  if (seg.length === 4 && seg[3] === "run-docker" && method === "PUT") {
    const body = await readJson(req);
    const on = typeof body === "object" && body !== null ? (body as { on?: unknown }).on : undefined;
    if (typeof on !== "boolean") throw new HttpError(400, 'the body is { "on": true or false }');
    const id = seg[2]!;
    const rec = guardedRepos(ctx, () => getRepo(id));
    if (!rec) throw new HttpError(404, "no such repository");
    const r = guardedRepos(ctx, () => setRepoRunDocker({ id, all: idsOfRecord(rec) }, on));
    if (r.changed) auditAction(ctx.diagLog, by, "repo-change", id, on ? "run containers: Docker for tests on for this repository" : "run containers: Docker for tests off for this repository");
    return send(res, 200, { on: r.on }), true;
  }
  if (seg.length === 4 && seg[3] === "review-rules" && method === "PUT") {
    const body = await readJson(req);
    const text = guardedRepos(ctx, () => checkReviewRulesBody(body));
    const id = seg[2]!;
    const r = guardedRepos(ctx, () => setRepoReviewRules(id, text));
    // the audit line names the change, never the text
    if (r.changed) auditAction(ctx.diagLog, by, "repo-change", id, text ? `review rules: set (${text.length} characters)` : "review rules: cleared");
    return send(res, 200, { reviewRules: r.reviewRules }), true;
  }
  if (seg.length === 4 && seg[3] === "ready" && method === "PUT") {
    const body = await readJson(req);
    const r = guardedRepos(ctx, () => setRepoReady(seg[2]!, body));
    if (r.changed) {
      const detail = r.repo.definitionOfReady ? `definition of ready: ${r.repo.definitionOfReady.length} items` : "definition of ready: back to the default";
      auditAction(ctx.diagLog, by, "repo-change", r.repo.id, detail);
    }
    const row = adminRow(r.repo, undefined, undefined, r.repo.method === "local" ? await localHasRemote(r.repo.url) : undefined);
    return send(res, 200, row, publicKeys([row])), true;
  }
  if (seg.length === 4 && seg[3] === "budget" && (method === "GET" || method === "PUT")) {
    let rec: RepoRecord | undefined;
    if (method === "GET") {
      rec = guardedRepos(ctx, () => getRepo(seg[2]!));
      if (!rec) throw new HttpError(404, "no such repository");
    } else {
      const body = await readJson(req);
      const r = guardedRepos(ctx, () => setRepoBudget(seg[2]!, checkRepoBudget(body)));
      rec = r.repo;
      if (r.changed) {
        auditAction(ctx.diagLog, by, "repo-change", r.repo.id, r.repo.dailyBudgetUsd === undefined ? "daily budget: cleared" : `daily budget: $${r.repo.dailyBudgetUsd}`);
        ctx.scheduler.recheck();
      }
    }
    return send(res, 200, budgetView(ctx, rec)), true;
  }
  if (seg.length === 4 && seg[3] === "standing-decisions" && (method === "GET" || method === "PUT")) {
    const rec = guardedRepos(ctx, () => getRepo(seg[2]!));
    if (!rec) throw new HttpError(404, "no such repository");
    const key = standingKeyOf(rec);
    if (!key) throw new HttpError(409, "this repository has no name its runs use");
    const now = new Date();
    if (method === "GET") return send(res, 200, standingView(key, guardedRepos(ctx, () => readStandingDecisions(key)), now)), true;
    const body = await readJson(req);
    const list = guardedRepos(ctx, () => {
      const next = checkStandingInput(body, readStandingDecisions(key), now);
      writeStandingDecisions(key, next);
      return next;
    });
    auditAction(ctx.diagLog, by, "repo-change", rec.id, standingAuditDetail(list));
    return send(res, 200, standingView(key, list, now)), true;
  }
  if (seg.length === 4 && seg[3] === "workspace" && method === "PUT") {
    const body = await readJson(req);
    const r = guardedRepos(ctx, () => setRepoWorkspace(seg[2]!, body, knownWorkspace));
    if (r.changed) auditAction(ctx.diagLog, by, "repo-change", r.repo.id, `workspace: ${r.repo.workspace ?? "default"}`);
    const row = adminRow(r.repo, undefined, undefined, r.repo.method === "local" ? await localHasRemote(r.repo.url) : undefined);
    return send(res, 200, row, publicKeys([row])), true;
  }
  if (seg.length === 4 && seg[3] === "transfer" && method === "POST") {
    const body = await readJson(req);
    const r = guardedRepos(ctx, () => transferRepo(seg[2]!, given(body, "email")));
    if (r.moved) {
      auditAction(ctx.diagLog, by, "repo-transfer", r.repo.id, r.repo.owner);
      ctx.watchers.sync(); // the new owner gets the runs
    }
    oldKeys(ctx, r.oldKeysLeft, "the repository was transferred");
    const row = adminRow(r.repo, undefined, undefined, r.repo.method === "local" ? await localHasRemote(r.repo.url) : undefined);
    return send(res, 200, row, publicKeys([row])), true;
  }
  if (seg[3] === "watchers" && seg.length <= 6) return adminWatchers(ctx, req, res, seg, method, by);
  return false;
}

/** The flow a watcher runs ("default" is the flow of its source). Undefined when the flow is not found. */
function readFlowOf(ctx: ApiContext) {
  return (w: { flow: string; source: string }) => {
    const name = !w.flow || w.flow === "default" ? DEFAULT_FLOWS[w.source as keyof typeof DEFAULT_FLOWS] : w.flow;
    if (!name) return undefined;
    try {
      // The resolver a run uses, so a flow given as a path to a YAML file is checked too.
      return parseFlow(readFileSync(resolveFlowPath(name, ctx.opts.repo), "utf8"));
    } catch {
      return undefined;
    }
  };
}

/** The `var_info` of the flow a watcher runs; without a flow nothing is checked. */
function describeVars(ctx: ApiContext): DescribeVars {
  const read = readFlowOf(ctx);
  return (w) => read(w)?.var_info;
}

/** The reason a watcher's flow cannot be loaded (missing, unreadable or malformed); undefined when it can. */
function flowErrorOf(ctx: ApiContext) {
  const read = readFlowOf(ctx);
  return (w: { flow: string; source: string }) => (read(w) ? undefined : `the flow "${w.flow}" cannot be loaded: check its name and that its file is valid`);
}

/** The variables a run of the watcher starts with before its own: those of the flow and of the server folder, as a run merges them. */
function flowVarsOf(ctx: ApiContext): FlowVarsOf {
  const read = readFlowOf(ctx);
  return (w) => {
    const flow = read(w);
    return flow && effectiveVars(flow, ctx.opts.repo, {}, ctx.diagLog);
  };
}

/** The reference repositories of a watcher (#878): repositories of the same owner, never the watcher's own one. */
export function referenceProblem(rec: Pick<RepoRecord, "owner" | "url">, names: string[], owns: (owner: string, name: string) => boolean = ownsRepo): string | undefined {
  const own = githubNameOf(rec.url);
  for (const n of names) {
    if (own !== undefined && githubKey(n) === githubKey(own)) return `"${n}" is the watcher's own repository`;
    if (!owns(rec.owner, n)) return `"${n}" is not one of the repositories of this repository's owner; add it first`;
  }
  return undefined;
}

/** The `shown` of a preview that a save sends along; undefined without the header. */
function previewHeader(req: IncomingMessage): string | undefined {
  const value = req.headers["x-watcher-preview"];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) throw new HttpError(400, "x-watcher-preview must be the shown value of a preview");
  return value;
}

/** What a preview and a save of a watcher check with (also used by the suggestions of the controller, #1316). */
export async function watcherChecks(ctx: ApiContext, rec: RepoRecord): Promise<ControllerChecks> {
  return {
    describe: describeVars(ctx), rules: await loadSettingsRules(flowVarsOf(ctx), ctx.diagLog), local: rec.method === "local",
    references: (names: string[]) => referenceProblem(rec, names), flowError: flowErrorOf(ctx),
  };
}

/** The watchers whose review runs now, as `repoId/watcherId`. A second review of the same one answers 409. */
const reviewing = new Set<string>();

/** The watchers of one repository (admin only): list, preview, add, change (also enable and disable), delete. */
async function adminWatchers(ctx: ApiContext, req: IncomingMessage, res: ServerResponse, seg: string[], method: string, by: string): Promise<boolean> {
  const repoId = seg[2]!;
  const wid = seg[4];
  const known = () => {
    const rec = guardedRepos(ctx, () => getRepo(repoId));
    if (!rec) throw new HttpError(404, "no such repository");
    return rec;
  };
  const rowOf = (id: string, fallback: object) => watcherRows(ctx).find((w) => w.id === id && w.repoId === repoId) ?? fallback;
  const audit = (detail: string) => auditAction(ctx.diagLog, by, "repo-change", repoId, detail);
  // every save keeps a backup with who and why; the reason is read (and checked) before the body
  const backupOf = (): BackupMeta => ({ by, actor: "person", reason: reasonOf(req) });
  if (seg.length === 4 && method === "GET") {
    known();
    guardedWatchers(ctx, listRepoWatchers); // a store that cannot be read is an error here, not an empty list
    return send(res, 200, watcherRows(ctx).filter((w) => w.repoId === repoId)), true;
  }
  // What the preview and the save check with.
  const checks = async (rec: RepoRecord) => ({ ...(await watcherChecks(ctx, rec)), actor: "person" as const });
  const taken = () => ctx.fileConfig().watchers.map((x) => x.id);
  const addable = (rec: RepoRecord) => {
    const problem = guardedRepos(ctx, () => watcherRepoProblem(rec, getUser(rec.owner)));
    if (problem) throw new HttpError(400, problem);
  };
  const preview = async (rec: RepoRecord, request: WatcherChangeRequest) => {
    const opts = { ...(await checks(rec)), taken: taken() };
    return send(res, 200, guardedWatchers(ctx, () => previewRepoWatcher(repoId, request, opts))), true;
  };
  if (method === "POST" && seg.length === 5 && wid === "preview") {
    const body = await readJson(req);
    const rec = known();
    addable(rec);
    return preview(rec, { kind: "add", input: body });
  }
  if (method === "POST" && seg.length === 6 && seg[5] === "preview") {
    const body = await readJson(req);
    return preview(known(), { kind: "change", id: wid!, patch: body });
  }
  if (method === "POST" && seg.length === 6 && seg[5] === "review") {
    const rec = known();
    const stored = guardedWatchers(ctx, listRepoWatchers).find((w) => w.id === wid && w.repoId === repoId);
    if (!stored) throw new HttpError(404, "no such watcher");
    const { repoId: _id, repoName: _name, ...options } = stored;
    const key = `${repoId}/${wid}`;
    if (reviewing.has(key)) throw new HttpError(409, "a review of this watcher is running already; wait for it to finish");
    reviewing.add(key);
    try {
      const opts = await checks(rec);
      // a fix is offered only when the server's own preview accepts it and the response would not change it (a redacted credential)
      const previewFix = (patch: Record<string, unknown>): boolean => {
        try {
          return previewRepoWatcher(repoId, { kind: "change", id: wid!, patch }, opts).ok && redactedJson(patch) === JSON.stringify(patch);
        } catch {
          return false;
        }
      };
      const result = await reviewWatcher(options, {
        describe: opts.describe, rules: opts.rules, flowError: opts.flowError, previewFix,
        guard: { patterns: ctx.config().help.sensitive_patterns ?? [] },
      }, { config: ctx.config(), claudeBin: ctx.opts.claudeBin });
      return send(res, 200, result), true;
    } finally {
      reviewing.delete(key);
    }
  }
  if (seg.length === 4 && method === "POST") {
    const shown = previewHeader(req);
    const backup = backupOf();
    const body = await readJson(req);
    const rec = known();
    addable(rec);
    const opts = { ...(await checks(rec)), taken: taken(), shown, backup };
    const w = guardedWatchers(ctx, () => addRepoWatcher(repoId, body, opts));
    audit(`watcher ${w.id}: added`);
    ctx.watchers.sync();
    return send(res, 201, rowOf(w.id, w)), true;
  }
  if (seg.length === 5 && method === "PUT") {
    const shown = previewHeader(req);
    const backup = backupOf();
    const body = await readJson(req);
    const rec = known();
    const opts = { ...(await checks(rec)), shown, backup };
    const r = guardedWatchers(ctx, () => updateRepoWatcher(repoId, wid!, body, opts));
    if (r.changed.length) {
      auditActions(ctx.diagLog, by, "repo-change", repoId, watcherChanges(r.before, r.after).map((c) => changeDetail(c, watcherAuditPrefix(wid!, "person"))));
      ctx.watchers.sync();
    }
    return send(res, 200, rowOf(wid!, r.watcher)), true;
  }
  if (seg.length === 5 && method === "DELETE") {
    const backup = backupOf();
    guardedWatchers(ctx, () => removeRepoWatcher(repoId, wid!, backup));
    audit(`watcher ${wid}: removed`);
    ctx.watchers.sync();
    return send(res, 200, { ok: true }), true;
  }
  return false;
}

/** The repositories whose connection test is running now. A second test of the same one answers 409. */
const testing = new Set<string>();

/** `POST /api/repos/<id>/test`: runs the checks, saves the result as the connection status and answers with it. */
export async function testRepo(ctx: ApiContext, user: User, id: string): Promise<{ at: string; ok: boolean; checks: unknown[] }> {
  const rec = guardedRepos(ctx, () => getRepo(id));
  if (!rec || (rec.owner !== user.id && user.role !== "admin")) throw new HttpError(404, "no such repository");
  if (testing.has(rec.id)) throw new HttpError(409, "a test of this repository is running already; wait for it to finish");
  testing.add(rec.id);
  try {
    if (rec.method === "none" && user.role !== "admin") {
      throw new HttpError(409, "this repository has no sign-in yet; choose one with Change authentication");
    }
    if (rec.method === "github-app") needOnAppList(ctx, user, tryParseRepoUrl(rec.url)?.github);
    const started = Date.now();
    const isApp = rec.method === "github-app";
    let secret: string | undefined;
    let installationId: string | undefined;
    let blocked: ReturnType<typeof blockedResult> | undefined;
    if (isApp) {
      // a short-lived token limited to this repository; it goes to git and gh through the environment only
      const app = repoApp(ctx.config());
      const github = tryParseRepoUrl(rec.url)?.github;
      if (!app || !github) blocked = blockedResult("app-not-set-up", rec.method);
      else {
        const found = await repoInstallation(app, github, { token: true, timeoutMs: Math.min(10_000, TEST_TIMEOUT_MS) });
        if (!found.ok) blocked = blockedResult(BLOCKED[found.problem], rec.method);
        else ({ installationId, token: secret } = found);
      }
    } else if (rec.method !== "none" && rec.method !== "local") {
      secret = guardedRepos(ctx, () => readRepoSecret(rec));
    }
    let result;
    try {
      // one limit for the whole test: what the lookup used is not given to the checks again
      // the CA file of an Enterprise host stays on the server: it goes to the test, never into an answer
      // the same for the CA file of a listed plugin platform host (#2006)
      result = blocked ?? (await testConnection({ url: rec.url, method: rec.method, username: rec.username, secret }, { timeoutMs: Math.max(1, started + TEST_TIMEOUT_MS - Date.now()), ...connectHosts(ctx.config(), rec.url) }));
    } catch (e) {
      if (!(e instanceof ConnectError)) throw e;
      ctx.diagLog?.(`repos: test ${e.code}`);
      throw new HttpError(500, "the connection test could not run; see the server log");
    }
    const saved = guardedRepos(ctx, () => setRepoConnection(rec, result, installationId));
    if (saved === "gone") throw new HttpError(404, "no such repository");
    if (saved === "changed") throw new HttpError(409, "the repository was changed while the test ran; test again");
    for (const c of result.checks) if (!c.ok) ctx.diagLog?.(`repos: test ${c.check} ${c.code}`);
    return result;
  } finally {
    testing.delete(rec.id);
  }
}

const MOVE_STATUS = { "bad-input": 400, "not-found": 404 } as const;

/**
 * `POST /api/repos/<id>/move-to-github`: moves the caller's local project to GitHub (see repos/move-to-github.ts).
 * A dry run answers a single-use `confirm` token; a real move needs it (Yes, publish, #796) and is refused with 409 before
 * anything is created or pushed when it does not fit. The token is used up in every case.
 */
async function moveLocalProject(ctx: ApiContext, req: IncomingMessage, user: User, id: string) {
  const rec = guardedRepos(ctx, () => getRepo(id));
  if (!rec || rec.owner !== user.id || rec.method !== "local") throw new HttpError(404, "no such local project");
  const body = await readJson(req);
  const grants = publishGrantsOf(ctx);
  try {
    const parsed = parseMoveBody(body);
    const bind: PublishBinding = { owner: user.id, repoId: rec.id, kind: "move", request: JSON.stringify({ target: parsed.target, includeClosed: parsed.includeClosed }) };
    let expectWhat: string | undefined;
    if (!parsed.dryRun) {
      const t = grants.take(parsed.confirm, bind);
      if (!t.ok) throw new HttpError(409, refusalText(t.reason));
      expectWhat = t.grant.what;
    }
    const { what, ...r } = await moveProjectToGithub({
      ...parsed, localId: rec.id, owner: user.id, config: ctx.config, beforeSave: connectLevel, expectWhat,
      onAdded: (added) => auditAction(ctx.diagLog, user.id, "repo-add", added.id, added.url),
    });
    if (r.switched && r.repoId) {
      auditAction(ctx.diagLog, user.id, "repo-change", r.repoId, `moved from local project ${basename(rec.url)}`);
      auditAction(ctx.diagLog, user.id, "repo-remove", rec.id, rec.url);
      // after the settings are merged; startSonarProject asks again for the switch
      startSonarProject(ctx.config, r.repoId, ctx.diagLog);
    }
    // a check whose stories cannot all go along gets no token: there is nothing to confirm
    const blocked = r.stories.plan.some((p) => p.status === "unreadable" || p.status === "too-large");
    if (r.dryRun && what && !blocked) return { ...r, confirm: grants.issue(bind, what) };
    return r;
  } catch (e) {
    if (e instanceof ProjectMoveError) throw new HttpError(e.code in MOVE_STATUS ? MOVE_STATUS[e.code as keyof typeof MOVE_STATUS] : 409, e.message);
    if (e instanceof MoveError) throw new HttpError(409, e.message);
    return guardedRepos(ctx, () => {
      throw e;
    });
  } finally {
    ctx.watchers.sync();
  }
}

type PushTarget = NonNullable<ReturnType<typeof ownerPushTarget>>;

/**
 * `POST /api/repos/<id>/publish-remote`: Yes, publish for the plain push to the folder's remote (#796). The owner only.
 * `{ dryRun: true, settings? }` shows where the develop and the main branch would go and answers a single-use token (none when the
 * push is on already); `{ confirm, settings? }` checks the token, that the remotes and the proposed branch names are still the
 * ones shown, then saves the settings and turns the push on in one step. The addresses are shown without sign-in and never logged.
 */
async function publishRemote(ctx: ApiContext, req: IncomingMessage, user: User, id: string) {
  const rec = guardedRepos(ctx, () => getRepo(id));
  if (!rec || rec.owner !== user.id || rec.method !== "local") throw new HttpError(404, "no such local project");
  const body = await readJson(req);
  const keys = Object.keys(body);
  if (keys.some((k) => !["dryRun", "confirm", "settings"].includes(k))) throw new HttpError(400, "the body takes dryRun, confirm and settings only");
  const dry = body.dryRun === true;
  if (dry === (body.confirm !== undefined) || (body.dryRun !== undefined && typeof body.dryRun !== "boolean")) throw new HttpError(400, "send either { dryRun: true } or { confirm }");
  const proposed = body.settings === undefined || body.settings === null ? undefined : guardedRepos(ctx, () => {
    checkReleaseRecipe(body.settings);
    return checkRepoSettings(body.settings);
  });
  const settings = proposed ?? rec.settings ?? {};
  const branches = { develop: settings.developBranch ?? "develop", main: settings.mainBranch ?? "main" };
  const target = (b: string): PushTarget | undefined => ownerPushTarget(rec.url, b);
  const targets = { develop: target(branches.develop), main: target(branches.main) };
  if (!targets.develop && !targets.main) throw new HttpError(409, PUBLISH_WORDS.noRemote);
  const bind: PublishBinding = { owner: user.id, repoId: rec.id, kind: "push-remote", request: fingerprint(branches) };
  // every push address of each remote is part of what is approved: a second destination added later changes the fingerprint
  const what = fingerprint({ branches, develop: targets.develop ? [targets.develop.remote, targets.develop.urls] : null, main: targets.main ? [targets.main.remote, targets.main.urls] : null });
  const grants = publishGrantsOf(ctx);
  const on = rec.settings?.pushRemote === true;
  if (dry) {
    const view = (b: string, t: PushTarget | undefined) => (t ? { branch: b, remote: t.remote, addresses: t.shown } : null);
    const out = { develop: view(branches.develop, targets.develop), main: view(branches.main, targets.main), tags: true, on };
    return on ? out : { ...out, confirm: grants.issue(bind, what) };
  }
  if (typeof body.confirm !== "string") throw new HttpError(409, PUBLISH_WORDS.needed);
  const t = grants.take(body.confirm, bind);
  if (!t.ok) throw new HttpError(409, refusalText(t.reason));
  if (t.grant.what !== what) throw new HttpError(409, PUBLISH_WORDS.changed);
  const r = guardedRepos(ctx, () => allowRemotePush(rec.id, user.id, proposed));
  auditAction(ctx.diagLog, user.id, "repo-change", r.repo.id, `Yes, publish: push to remote${r.changed.length ? ` (settings: ${r.changed.join(", ")})` : ""}`);
  if (r.changed.includes("sonar") && sonarOn(ctx.config(), r.repo.settings)) startSonarProject(ctx.config, r.repo.id, ctx.diagLog);
  const row = adminRow(r.repo, undefined, undefined, await localHasRemote(r.repo.url));
  return { ...row, on: true };
}

/** The caller's own repositories: list, add, change how to reach one, remove. A token is only ever accepted, a private key never leaves the server. */
export const repoRoutes: Route = async (ctx, req, res, seg, method, caller) => {
  if (seg[0] === "admin") return adminRepos(ctx, req, res, seg, method, caller);
  if (seg[0] !== "repos") return false;
  const user = caller;
  if (seg.length === 1 && method === "GET") {
    const level = repoLevels();
    const repos = scopedRepos(user, guardedRepos(ctx, () => listRepos(user.id))).map((r) => ({ ...shown(r), autonomy: level(r.id) }));
    return send(res, 200, repos, publicKeys(repos)), true;
  }
  if (seg.length === 2 && seg[1] === "methods" && method === "GET") {
    const app = repoApp(ctx.config());
    const methods = REPO_METHODS.filter((m) => ((m !== "none" && m !== "local") || user.role === "admin") && (m !== "github-app" || app));
    return send(res, 200, { methods, githubApp: app ? { available: true, installUrl: installUrl(app.slug) } : { available: false } }), true;
  }
  if (seg.length === 1 && method === "POST") {
    const body = await readJson(req);
    checkRepoMethod(user, body.method);
    const start = startLevelOf(user, body);
    // a "platform" key (even null) is always handled here: given() would read null as "not given" and fall through to the url path
    const platformUrl = Object.hasOwn(body, "platform") ? platformUrlOf(ctx.config(), body) : undefined;
    const input = { url: platformUrl ?? given(body, "url") ?? given(body, "name"), method: given(body, "method"), username: given(body, "username"), token: given(body, "token") };
    const enterpriseHosts = (ctx.config().github_enterprise ?? []).map((e) => e.host);
    let installationId: string | undefined;
    let authorize: (() => void) | undefined;
    if (input.method === "github-app") {
      const github = tryParseRepoUrl(String(input.url))?.github;
      needOnAppList(ctx, user, github); // before the app is looked at: an unlisted user gets 403 whether or not the app is set up
      const app = needApp(ctx);
      authorize = () => needOnAppList(ctx, user, github);
      // every error of the request itself is answered before GitHub is asked
      guardedRepos(ctx, () => checkNewRepo(user.id, input, { enterpriseHosts }));
      installationId = await lookupInstallation(ctx, app, github);
    }
    const repo = guardedRepos(ctx, () => addRepo(user.id, input, { installationId, authorize, enterpriseHosts, beforeSave: start ? startLevel(start, user.id) : connectLevel }));
    if (ctx.opts.watchers !== false) ctx.watchers.sync(); // it may be where the built-in monitor writes its bug stories
    auditAction(ctx.diagLog, user.id, "repo-add", repo.id, repo.url);
    startSonarProject(ctx.config, repo.id, ctx.diagLog);
    const out = shown(repo);
    return send(res, 201, out, publicKeys([out])), true;
  }
  if (seg.length === 3 && seg[2] === "auth" && method === "PUT") {
    const body = await readJson(req);
    checkRepoMethod(user, body.method);
    const change = { method: given(body, "method"), username: given(body, "username"), token: given(body, "token"), url: given(body, "url"), newKey: given(body, "newKey") };
    const enterpriseHosts = (ctx.config().github_enterprise ?? []).map((e) => e.host);
    let installationId: string | undefined;
    let authorize: (() => void) | undefined;
    if (change.method === "github-app") {
      guardedRepos(ctx, () => checkRepoAuth(user.id, seg[1]!, change, { enterpriseHosts }));
      const rec = guardedRepos(ctx, () => getRepo(seg[1]!));
      const github = rec ? tryParseRepoUrl(rec.url)?.github : undefined;
      needOnAppList(ctx, user, github);
      const app = needApp(ctx);
      authorize = () => needOnAppList(ctx, user, github);
      installationId = await lookupInstallation(ctx, app, github);
    }
    const r = guardedRepos(ctx, () => setRepoAuth(user.id, seg[1]!, change, { installationId, authorize, enterpriseHosts }));
    if (r.changed) {
      auditAction(ctx.diagLog, user.id, "repo-change", r.repo.id, r.repo.url);
      ctx.watchers.sync(); // the method decides whether a watcher of this repository may run
    }
    oldKeys(ctx, r.oldKeysLeft, "the repository was changed");
    const out = shown(r.repo);
    return send(res, 200, out, publicKeys([out])), true;
  }
  if (seg.length === 3 && seg[2] === "test" && method === "POST") {
    return send(res, 200, await testRepo(ctx, user, seg[1]!)), true;
  }
  if (seg.length === 3 && seg[2] === "move-to-github" && method === "POST") {
    return send(res, 200, await moveLocalProject(ctx, req, user, seg[1]!)), true;
  }
  if (seg.length === 3 && seg[2] === "publish-remote" && method === "POST") {
    const out = await publishRemote(ctx, req, user, seg[1]!);
    return send(res, 200, out, publicKeys([out as { publicKey?: string }])), true;
  }
  if (seg.length === 3 && seg[2] === "ready" && method === "GET") {
    const rec = guardedRepos(ctx, () => getRepo(seg[1]!));
    if (!rec || (rec.owner !== user.id && user.role !== "admin")) throw new HttpError(404, "no such repository");
    return send(res, 200, readyView(rec.definitionOfReady)), true;
  }
  if (seg.length === 3 && seg[2] === "review-acceptance" && (method === "GET" || method === "PUT")) {
    const rec = guardedRepos(ctx, () => getRepo(seg[1]!));
    if (!rec || (rec.owner !== user.id && user.role !== "admin")) throw new HttpError(404, "no such repository");
    const key = standingKeyOf(rec);
    if (!key) throw new HttpError(409, "this repository has no name its runs use");
    if (method === "GET") return send(res, 200, acceptanceView(key, guardedRepos(ctx, () => readAcceptance(key)))), true;
    const body: unknown = await readJson(req);
    const settings = guardedRepos(ctx, () => {
      const next = checkAcceptanceSettings(body, settingsOf(readAcceptance(key)));
      writeAcceptanceSettings(key, next);
      return next;
    });
    auditAction(ctx.diagLog, user.id, "repo-change", rec.id, acceptanceAuditDetail(settings));
    return send(res, 200, acceptanceView(key, guardedRepos(ctx, () => readAcceptance(key)))), true;
  }
  if (seg.length === 3 && seg[2] === "run-image" && (method === "GET" || method === "PUT")) {
    const rec = guardedRepos(ctx, () => getRepo(seg[1]!));
    if (!rec || (rec.owner !== user.id && user.role !== "admin")) throw new HttpError(404, "no such repository");
    if (method === "PUT") {
      const body: unknown = await readJson(req);
      const image = guardedRepos(ctx, () => checkRunImageInput(body));
      const r = guardedRepos(ctx, () => setRepoRunImage({ id: rec.id, all: idsOfRecord(rec) }, image));
      if (r.changed) auditAction(ctx.diagLog, user.id, "repo-change", rec.id, image === null ? "run image: the Foundry's image" : `run image: ${image}`);
    }
    const view = guardedRepos(ctx, () => runImageView(repoRunImageOf(rec), ctx.config().containers, releaseVersion()));
    return send(res, 200, view), true;
  }
  if (seg.length === 3 && seg[2] === "preview" && UUID_RE.test(seg[1]!)) return previewRoutes(ctx, req, res, seg[1]!, method, user);
  if (seg.length === 2 && method === "DELETE") {
    removeAndTell(ctx, user.id, () => removeRepo(user.id, seg[1]!, refuseWhileGranted));
    return send(res, 200, { ok: true }), true;
  }
  if (seg.length === 3 && method === "DELETE") {
    removeAndTell(ctx, user.id, () => removeGithubRepo(user.id, `${seg[1]}/${seg[2]}`, refuseWhileGranted));
    return send(res, 200, { ok: true }), true;
  }
  return false;
};
