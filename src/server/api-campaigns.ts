import { RepoError } from "../auth/repo-url.js";
import { listRepos } from "../auth/repos.js";
import { StoreError } from "../auth/store.js";
import type { User } from "../auth/users.js";
import {
  CampaignInputError,
  parseCampaignBody,
  selectByNames,
  selectBySearch,
  summaryOf,
  viewOf,
  type Campaign,
  type CampaignRepo,
  type CampaignSummary,
  type CampaignView,
  type Pick_,
} from "../campaigns/model.js";
import { createCampaign, deleteCampaign, listCampaigns, MAX_CAMPAIGNS_PER_OWNER, readCampaign, updateCampaign } from "../campaigns/store.js";
import { knownWorkspace } from "../workspaces/index.js";
import { HttpError, readJson, send } from "./http.js";
import type { Route } from "./server.js";
import { callerWorkspaces, findScopedProject, inWorkspaces, scopedRepos, userWorkspaces } from "./workspace-scope.js";

/** Campaigns (#1761): GET and POST campaigns, GET, PATCH and DELETE campaigns/:id. The request logic is in the functions below. */

type Who = Pick<User, "id" | "role">;
type Log = ((m: string) => void) | undefined;

/** The same answer for an unknown campaign, another account's and one outside the caller's workspaces. */
export const NO_CAMPAIGN = "no such campaign";

/** An admin sees every campaign; a user the ones they own that are in their workspaces. */
export function canSeeCampaign(user: Who, c: Campaign): boolean {
  return user.role === "admin" || (c.owner === user.id && inWorkspaces(callerWorkspaces(user), c.workspace));
}

/** Makes the repository lookup of a body. The store runs it inside its lock. */
function pickResolver(owner: Who, pick: Pick_): () => CampaignRepo[] {
  if ("repos" in pick) return () => selectByNames(pick.repos, (name) => findScopedProject(owner, name));
  return () => selectBySearch(pick.search, scopedRepos(owner, listRepos(owner.id)));
}

const unlockLogger = (log: Log) => (e: StoreError) => log?.(`campaigns: unlock ${e.kind}`);

function visible(user: Who, id: string): Campaign {
  const c = readCampaign(id);
  if (!c || !canSeeCampaign(user, c)) throw new HttpError(404, NO_CAMPAIGN);
  return c;
}

export function listFor(user: Who): { campaigns: CampaignSummary[] } {
  return { campaigns: listCampaigns().filter((c) => canSeeCampaign(user, c)).map(summaryOf) };
}

export function getFor(user: Who, id: string): CampaignView {
  return viewOf(visible(user, id));
}

function workspaceFor(user: Who, given: string | undefined): string {
  if (user.role === "admin") {
    if (given === undefined) return "default";
    if (!knownWorkspace(given)) throw new CampaignInputError("there is no workspace with that id");
    return given;
  }
  const mine = [...userWorkspaces(user.id)];
  if (given !== undefined) {
    if (!mine.includes(given)) throw new CampaignInputError("that is not one of your workspaces");
    return given;
  }
  const first = mine[0];
  if (first === undefined) throw new HttpError(503, "the workspaces of your account cannot be read; try again later");
  return first;
}

export function createFor(user: Who, body: Record<string, unknown>, log?: Log): CampaignView {
  const input = parseCampaignBody(body, "create");
  const workspace = workspaceFor(user, input.workspace);
  const made = createCampaign({ title: input.title!, text: input.text!, owner: user.id, workspace }, pickResolver(user, input.pick!), { onUnlockFailed: unlockLogger(log) });
  if (!made.ok) throw new HttpError(409, `you have ${MAX_CAMPAIGNS_PER_OWNER} campaigns; delete one first`);
  return viewOf(made.campaign);
}

export function editFor(user: Who, id: string, body: Record<string, unknown>, log?: Log): CampaignView {
  visible(user, id);
  const input = parseCampaignBody(body, "edit");
  const pick = input.pick;
  // The repositories are checked against the owner, so a campaign only ever holds repositories its owner owns.
  const resolve = pick ? (c: Campaign) => pickResolver(c.owner === user.id ? user : { id: c.owner, role: "user" }, pick)() : undefined;
  const change = { ...(input.title !== undefined ? { title: input.title } : {}), ...(input.text !== undefined ? { text: input.text } : {}) };
  const done = updateCampaign(id, change, resolve, (c) => canSeeCampaign(user, c), { onUnlockFailed: unlockLogger(log) });
  if (!done.ok) throw refusal(done.why, "changed");
  return viewOf(done.campaign);
}

export function deleteFor(user: Who, id: string, log?: Log): { deleted: string } {
  visible(user, id);
  const done = deleteCampaign(id, (c) => canSeeCampaign(user, c), { onUnlockFailed: unlockLogger(log) });
  if (!done.ok) throw refusal(done.why, "deleted");
  return { deleted: id };
}

const refusal = (why: "missing" | "not-draft", verb: string): HttpError =>
  why === "missing" ? new HttpError(404, NO_CAMPAIGN) : new HttpError(409, `only a draft campaign can be ${verb}`);

/** Runs `fn` and turns the errors of the campaigns into answers. No file path is ever in an answer. */
export function guardedCampaigns<T>(log: Log, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof HttpError) throw e;
    if (e instanceof CampaignInputError || e instanceof RepoError) throw new HttpError(400, e.message);
    if (e instanceof StoreError) {
      if (e.kind === "locked") throw new HttpError(503, "the data folder is busy; try again");
      log?.(`campaigns: ${e.kind}`);
      throw new HttpError(500, "the campaigns could not be read or saved; see the server log");
    }
    throw e;
  }
}

export const campaignRoutes: Route = async (ctx, req, res, seg, method, user) => {
  if (seg[0] !== "campaigns" || (seg.length !== 1 && seg.length !== 2)) return false;
  const log = ctx.diagLog;
  if (seg.length === 1) {
    if (method === "GET") return send(res, 200, guardedCampaigns(log, () => listFor(user))), true;
    if (method !== "POST") return false;
    const body = await readJson(req);
    return send(res, 201, guardedCampaigns(log, () => createFor(user, body, log))), true;
  }
  const id = seg[1]!;
  if (method === "GET") return send(res, 200, guardedCampaigns(log, () => getFor(user, id))), true;
  if (method === "DELETE") return send(res, 200, guardedCampaigns(log, () => deleteFor(user, id, log))), true;
  if (method !== "PATCH") return false;
  const body = await readJson(req);
  return send(res, 200, guardedCampaigns(log, () => editFor(user, id, body, log))), true;
};
