import { askAccessDecider, hasAccessDecider, type AccessVerdict } from "../auth/access-decider.js";
import { getRepo, listAllRepos } from "../auth/repos.js";
import type { GrantTarget, Permission } from "../auth/roles.js";
import type { User } from "../auth/users.js";
import { listCampaigns } from "../campaigns/store.js";
import { readProductFault } from "../product-faults/story-files.js";
import { getSession, listSessions } from "../refinement/store.js";
import { currentWorkspaces, DEFAULT_WORKSPACE } from "../workspaces/index.js";
import type { ServerResponse } from "node:http";
import { allowedAt, askPlaces, hasAccessScope, keepVerdict, placeOfRecord, placesOfName, placesOfRun, questionOf, settleAccess, verdictAt } from "./access-scope.js";
import { HttpError } from "./http.js";
import type { Rule } from "./permissions.js";
import type { ApiContext } from "./server.js";
import { placesOfRunId } from "./workspace-scope.js";

/**
 * The access decider step of `authorize()` (#1710). It runs after the own checks and can only refuse. This file imports only
 * types from permissions.ts, so the two do not form a cycle at run time.
 */

export const ACCESS_DENIED = "your company's access system does not allow this here";
export const ACCESS_UNANSWERED = "your company's access system could not be asked; try again later";

/** True when a decider is set: an answer is then needed for every call. */
export const needsAccessAnswer = (): boolean => hasAccessDecider();

/**
 * `POST runs` is asked by its handler (`askPermissionsAt`), at the repository the run works on, not at the route's default
 * workspace: the route rule alone cannot name that place.
 */
export const asksInHandler = (rule: Pick<Rule, "method" | "path">): boolean => rule.method === "POST" && rule.path === "runs";

const WORKSPACE_LEVEL: readonly GrantTarget[] = [{ workspace: DEFAULT_WORKSPACE }];

/** The place of a repository record by its id; the workspace level when there is none (the handler answers 404). */
function placeOfId(id: string | undefined): readonly GrantTarget[] {
  const rec = id === undefined ? undefined : getRepo(id);
  return rec ? [placeOfRecord(rec)] : WORKSPACE_LEVEL;
}

/** The place of a watcher's repository, or the places of its name when it belongs to no stored repository. */
export const placesOfWatcher = (w: { repoId?: string; github_repo?: string; ownerId?: string } | undefined): readonly GrantTarget[] => {
  const rec = w?.repoId === undefined ? undefined : getRepo(w.repoId);
  return rec ? [placeOfRecord(rec)] : placesOfName(w?.github_repo, w?.ownerId);
};

/** The workspace of a campaign and every repository it names: a call about the campaign is a call about each of them. */
export function placesOfCampaign(c: { workspace?: string; owner: string; repos: readonly { repoId: string; name: string }[] }): GrantTarget[] {
  return [
    ...placesOfName(undefined, undefined, c.workspace),
    ...c.repos.flatMap((r) => {
      const rec = getRepo(r.repoId);
      return rec ? [placeOfRecord(rec)] : placesOfName(r.name, c.owner, c.workspace);
    }),
  ];
}

/** True when the account may see work in the workspace of the campaign and in at least one of its repositories; its rows are filtered one by one. */
export function seesCampaign(user: Pick<User, "id" | "role">, c: Parameters<typeof placesOfCampaign>[0]): boolean {
  const at = (places: () => readonly GrantTarget[]): boolean => allowedAt(user, "see-work", places);
  // every repository is looked up, so that a missing answer is asked in one round
  const rows = c.repos.map((r) => at(() => placesOfCampaign({ ...c, repos: [r] })));
  return at(() => placesOfCampaign({ ...c, repos: [] })) && (rows.length === 0 || rows.includes(true));
}

/**
 * The places a call is about, for the access decider; every one must be allowed. Unlike the role check (which keeps a place the
 * caller does not own at workspace level), the decider gets the real repository or run whoever owns it, so a repository denial
 * applies. A name that several accounts connected gives each of their records. A failed read throws.
 */
export function decisionPlacesOf(ctx: ApiContext, rule: Pick<Rule, "path" | "scope">, seg: string[]): readonly GrantTarget[] {
  switch (rule.scope) {
    case "run":
      return placesOfRunId(ctx, seg[1] ?? "");
    case "repo-name":
      return placesOfName(`${seg[1]}/${seg[2]}`);
    case "fault": {
      const found = /^[0-9a-f]{64}$/.test(seg[1] ?? "") ? readProductFault(seg[1] ?? "") : undefined;
      return placesOfName(found?.fault.repo);
    }
    case "session": {
      const s = getSession(seg[1] ?? "");
      return placesOfName(s?.repo, s?.owner);
    }
    default: {
      // by the path, not by the scope: `repos/:id/publish-remote` and `repos/:id/move-to-github` are rules of the scope "admin"
      const parts = rule.path.split("/");
      if (parts[0] === "repos" && parts[1] === ":id") return placeOfId(seg[1]);
      if (parts[0] === "admin" && parts[1] === "repos" && parts[2] === ":id") return placeOfId(seg[2]);
      if (parts[0] === "watchers" && parts[1] === ":id") return placesOfWatcher(ctx.config().watchers.find((x) => x.id === seg[1]));
      if (parts[0] === "runs" && parts[1] === ":id") return decisionPlacesOf(ctx, { path: rule.path, scope: "run" }, seg);
      return WORKSPACE_LEVEL;
    }
  }
}

/** Asks the decider about one call, at each of its places. A rule without a permission is a deny, without asking. Never throws. */
export async function askAccess(ctx: ApiContext, user: User, rule: Rule, seg: string[], options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<AccessVerdict> {
  if (rule.permission === undefined) return "deny";
  let places: readonly GrantTarget[];
  try {
    places = decisionPlacesOf(ctx, rule, seg);
  } catch {
    ctx.diagLog?.("access decider: the place of a call could not be read");
    return "error";
  }
  for (const place of places) {
    const verdict = await askAndKeep(user, rule.permission, place, options);
    if (verdict !== "allow") return verdict;
  }
  return "allow";
}

async function askAndKeep(user: User, permission: Permission, place: GrantTarget, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<AccessVerdict> {
  const question = questionOf(user, permission, place);
  const verdict = await askAccessDecider(question, options);
  keepVerdict(question, verdict);
  return verdict;
}

/** The answer that is kept for a call (access-scope.ts), without asking; undefined when one of its answers is not there. */
export function keptAccess(ctx: ApiContext, user: User, rule: Rule, seg: string[], at?: () => readonly GrantTarget[]): AccessVerdict | undefined {
  const { permission } = rule;
  if (permission === undefined) return "deny";
  try {
    const verdicts = (at ? at() : decisionPlacesOf(ctx, rule, seg)).map((p) => verdictAt(user, permission, p));
    if (verdicts.includes("deny")) return "deny";
    if (verdicts.includes("error")) return "error";
    return verdicts.includes(undefined) ? undefined : "allow";
  } catch {
    return "error";
  }
}

/**
 * For a handler that knows the places of the call after it read the request (`POST runs`: the repository and the flow; a campaign:
 * all its repositories): asks the decider for each permission in `needed` at every place. Returns when no decider is set or every
 * answer is "allow"; else 403. The need for an answer is fixed before the first await. A request that disconnects (`signal`)
 * stops the asking.
 */
export async function askPermissionsAt(user: User, needed: readonly Permission[], at: GrantTarget | readonly GrantTarget[], signal?: AbortSignal): Promise<void> {
  const required = needsAccessAnswer();
  if (!required) return;
  const places: readonly GrantTarget[] = "workspace" in at ? [at] : at;
  for (const permission of needed) {
    if (places.length > 1 && hasAccessScope()) {
      // a campaign can name hundreds of repositories: a few questions at a time
      await askPlaces(user, permission, places, signal);
      const verdicts = places.map((p) => verdictAt(user, permission, p));
      checkAccessVerdict(required, verdicts.includes("deny") ? "deny" : verdicts.every((v) => v === "allow") ? "allow" : "error");
      continue;
    }
    for (const place of places) checkAccessVerdict(required, await askAndKeep(user, permission, place, signal ? { signal } : undefined));
  }
}

/**
 * `askPermissionsAt` for a route handler: a request that disconnects while the decider is asked stops the asking. False when it
 * did disconnect: the handler must then change nothing.
 */
export async function askWhileOpen(res: ServerResponse, user: User, needed: readonly Permission[], at: GrantTarget | readonly GrantTarget[]): Promise<boolean> {
  if (!needsAccessAnswer()) return true;
  const gone = new AbortController();
  const onClose = (): void => gone.abort();
  res.on("close", onClose);
  try {
    await askPermissionsAt(user, needed, at, gone.signal);
  } finally {
    res.off("close", onClose);
  }
  return !gone.signal.aborted;
}

/** Asks for the answers that a synchronous check of the handler needs (access-scope.ts); 403 when the decider does not answer. */
export async function settleOrRefuse(check: () => unknown): Promise<void> {
  if (!(await settleAccess(check))) throw new HttpError(403, ACCESS_UNANSWERED);
}

/** Turns a verdict into an error: nothing when no answer is required or it is "allow"; 403 for "deny" and for no answer. */
export function checkAccessVerdict(required: boolean, verdict: AccessVerdict | undefined): void {
  if (!required || verdict === "allow") return;
  if (verdict === "deny") throw new HttpError(403, ACCESS_DENIED);
  throw new HttpError(403, ACCESS_UNANSWERED);
}

/** The first part of the calls that answer with, or act on, a choice of runs, repositories, sessions, campaigns or items. */
const LISTS: ReadonlySet<string> = new Set([
  "runs", "queue", "run-owners", "run-filters", "outcomes", "delivery-measures", "test-times", "search", "repos", "refinement", "changes", "campaigns", "next", "board", "since", "feed", "notices", "clarity",
  "your-turn", "watchers", "admin/repos", "starters",
]);

/** The places of everything the account could be shown: its own (for an admin all) repositories, runs, queued jobs and campaigns. */
function placesToSee(ctx: ApiContext, user: User): GrantTarget[] {
  const mine = (owner: string | undefined): boolean => user.role === "admin" || owner === user.id;
  const places = new Map<string, GrantTarget>();
  const add = (list: readonly GrantTarget[]): void => {
    for (const p of list) places.set(JSON.stringify([p.workspace, p.repo ?? null]), p);
  };
  add(WORKSPACE_LEVEL);
  add(currentWorkspaces().map((w) => ({ workspace: w.id })));
  add(listAllRepos().filter((r) => mine(r.owner)).map(placeOfRecord));
  for (const b of ctx.scheduler.briefs()) if (mine(b.owner)) add(placesOfRun(b));
  for (const p of ctx.scheduler.queue().pending) {
    const owner = ctx.scheduler.ownerOf(p.runId);
    if (mine(owner)) add(placesOfRun({ githubRepo: p.githubRepo, owner, workspace: ctx.scheduler.workspaceOf(p.runId) }));
  }
  for (const s of listSessions(user.role === "admin" ? undefined : user.id)) add(placesOfName(s.repo, s.owner));
  for (const c of listCampaigns()) if (mine(c.owner)) add(placesOfCampaign(c));
  for (const w of ctx.config().watchers) if (mine(w.ownerId)) add([...placesOfWatcher(w), ...placesOfName(w.github_repo)]);
  return [...places.values()];
}

/**
 * Asks, before the handler runs, whether the account may see work at every place the answer of a list call could name, so that the
 * filters of the lists (access-scope.ts) can stay synchronous. A call about one object only asks about the place of that object.
 * When the decider does not answer, the call is refused: a list that is cut short would look like a complete one.
 */
export async function prepareSight(ctx: ApiContext, user: User, rule: Rule, seg: string[], signal?: AbortSignal): Promise<void> {
  if (!needsAccessAnswer()) return;
  let places: readonly GrantTarget[];
  try {
    const parts = rule.path.split("/");
    if (!LISTS.has(parts[0]!) && !LISTS.has(parts.slice(0, 2).join("/"))) return;
    if ((parts.includes(":id") || parts.includes(":owner")) && parts[0] !== "campaigns") {
      if (rule.permission === "see-work") return; // authorizeAsking has just asked it
      places = decisionPlacesOf(ctx, rule, seg);
    } else {
      await ctx.scheduler.whenIndexReady();
      places = placesToSee(ctx, user);
    }
  } catch {
    ctx.diagLog?.("access decider: the places of a list could not be read");
    throw new HttpError(403, ACCESS_UNANSWERED);
  }
  if (!(await askPlaces(user, "see-work", places, signal))) throw new HttpError(403, ACCESS_UNANSWERED);
}
