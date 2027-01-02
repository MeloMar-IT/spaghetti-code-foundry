import { auditAction, type EventAction } from "../auth/audit.js";
import type { User } from "../auth/users.js";
import type { WatcherConfig } from "../config.js";
import { canWrite, commentsAfter, ghActsAsApp, ghLogin, isBot, mayWrite, repoPermission, withGhEnv, type Comment } from "../github.js";
import { createHash } from "node:crypto";
import type { Campaign } from "../campaigns/model.js";
import { readCampaign } from "../campaigns/store.js";
import { canSeeCampaign } from "./api-campaigns.js";
import { isLocalRepoName, isStoryRepoName, storeFor } from "../stories/store.js";
import { StoryCommitError } from "../stories/local-store.js";
import { countQuestions, type NextStep } from "../next-step.js";
import { filesToCheck, idleAnswers, ownerActions, questionKinds, takesRecommendationOnly } from "../queue/owner-action.js";
import { proposedChange } from "../queue/owner-change.js";
import { labelNames } from "../queue/watcher.js";
import { CLOSED_MESSAGE, gateRun } from "../run-gate.js";
import { commentDigest, composeComment, findComment, parseProposal, parseQuestions, visibleText, type ComposeAction, type Proposal, type Question } from "../turn-actions.js";
import type { TurnAct, TurnItem } from "../your-turn.js";
import { approvalRefusal, itemStarter, refuseOwnApproval } from "./four-eyes.js";
import { checkResume, startResume } from "./api-runs.js";
import { HttpError, readJson, send, str } from "./http.js";
import { requireAtRun } from "./role-check.js";
import { getRepo } from "../auth/repos.js";
import { NO_ACCESS, platformRefusal, type Need } from "./platform-access.js";
import { mayPush } from "./repo-change.js";
import { ACCESS_DENIED, seesCampaign, settleOrRefuse } from "./access-check.js";
import { mayAtWork } from "./workspace-scope.js";
import type { ApiContext, Route } from "./server.js";
import { MAX_TEXT, RetryPostError, badText, claimRetry, hintOnStory, retryWrites, signerOf, type RetryResult } from "./story-retry.js";
import { markActed, turnFor, wasActed, yourTurn } from "./your-turn.js";

/** Every call to GitHub from these routes gives up after this long. */
const GH_TIMEOUT_MS = 15_000;
/** The watcher checks this soon after an action. */
const KICK_MS = 1000;
const ACTIONS: readonly TurnAct[] = ["defaults", "answer", "approve", "reject", "retry", "retry_hint", "resume"];
const AUDIT_ACTION: Record<TurnAct, EventAction> = {
  defaults: "turn-answer",
  answer: "turn-answer",
  approve: "turn-approve",
  reject: "turn-reject",
  retry: "turn-retry",
  retry_hint: "turn-retry",
  resume: "turn-retry",
};

export interface TurnDetail {
  /** Send this back with the action: the action is refused when the item changed meanwhile. */
  stamp: string;
  /** Identifies the comment shown; send it back with the action. */
  digest?: string;
  acts: TurnAct[];
  kind: string;
  /** The comment as text (always set; for questions it is the fallback when none could be parsed). */
  text: string;
  questions?: (Question & { ownerAction?: boolean })[];
  proposal?: Proposal;
  /** The repository change an owner_action question names (#952). `mine`: this account may run it. */
  change?: { repo: string; branch?: string; commands: string[]; refused?: string; mine: boolean };
  /** Four-eyes (#1703): why this account may not approve this item (display only; the route refuses too). */
  approveRefused?: string;
}

export interface ActRequest {
  key: string;
  action: TurnAct;
  stamp?: string;
  digest?: string;
  text: string;
  answers: { n?: number; text: string }[];
}

/** Per server: keys being acted on right now, and hints already posted (for the stamp), so a retry never posts twice. */
interface Guards { busy: Set<string>; hinted: Map<string, { since: string; at: string }> }
const guards = new WeakMap<ApiContext, Guards>();
const guardsOf = (ctx: ApiContext) => guards.get(ctx) ?? guards.set(ctx, { busy: new Set(), hinted: new Map() }).get(ctx)!;

/** One entry of `GET your-turn/mine`: no repository name, no comment text. */
export interface MineItem { key: string; kind: NextStep["kind"]; runId?: string; campaign?: string; acts: TurnAct[] }

/** A key that hides the repository name (the raw key holds it). Not a secret: every use is authorized. */
export const opaqueKey = (key: string) => "m-" + createHash("sha256").update(key).digest("hex").slice(0, 24);

/**
 * May this person read and act on the item? An admin: always. A user: only on an item of a stored watcher they own;
 * on GitHub not when the watcher uses the server's own login.
 */
export function mayActOn(ctx: ApiContext, item: Pick<TurnItem, "watcher">, user: Pick<User, "id">, admin: boolean): boolean {
  if (admin) return true;
  return ownsWatcherRaw(ctx, ctx.watchers.tracked().find((t) => t.watcher.id === item.watcher)?.watcher, user, false);
}

/**
 * The refusal sentence of platform access (#1711) for a watcher's repository, or undefined: the GitHub login of a user needs `need`
 * on it. Admins, and a watcher of a repository that is not a stored GitHub repository, pass.
 */
function watcherPlatformRefusal(cfg: WatcherConfig | undefined, user: Pick<User, "id">, admin: boolean, need: Need): string | undefined {
  if (admin || !cfg || cfg.repoId === undefined) return undefined;
  try {
    const rec = getRepo(cfg.repoId);
    return platformRefusal({ id: user.id, role: "user" }, rec ? { rec } : { name: cfg.github_repo }, need);
  } catch {
    return NO_ACCESS;
  }
}

/** The same rule for a watcher's settings (also for one that does not run now); with platform access on, the GitHub login needs write access. */
export function ownsWatcher(ctx: ApiContext, cfg: WatcherConfig | undefined, user: Pick<User, "id">, admin: boolean): boolean {
  return ownsWatcherRaw(ctx, cfg, user, admin) && watcherPlatformRefusal(cfg, user, admin, "write") === undefined;
}

function ownsWatcherRaw(ctx: ApiContext, cfg: WatcherConfig | undefined, user: Pick<User, "id">, admin: boolean): boolean {
  if (admin) return true;
  if (!cfg || cfg.repoId === undefined || !cfg.ownerId || cfg.ownerId !== user.id) return false;
  if (isLocalRepoName(cfg.github_repo)) return true;
  try {
    const id = ctx.watchers.identityOf(cfg);
    return !!id && !id.usesHostLogin();
  } catch {
    return false;
  }
}

/**
 * The item of a key the person may act on: 404 for an unknown one or one that is not theirs. Then, with platform access on (#1711),
 * 403 when their GitHub login may not `need` the repository (details need read; actions and changes need write).
 */
export function findItem(ctx: ApiContext, key: string, user: Pick<User, "id">, admin: boolean, now: Date, need: Need = "write") {
  const item = turnFor(ctx, now).all.find((i) => i.key === key || opaqueKey(i.key) === key);
  if (!item || !mayActOn(ctx, item, user, admin)) throw new HttpError(404, "no such item");
  const refusal = watcherPlatformRefusal(ctx.watchers.tracked().find((t) => t.watcher.id === item.watcher)?.watcher, user, admin, need);
  if (refusal !== undefined) throw new HttpError(403, refusal);
  // the access decider (#1710), where the item's work is: an answer that was not asked (settleItem) is a refusal
  if (!mayAtWork(ctx, whoOf(user, admin), need === "read" ? "see-work" : "approve", item.next)) throw new HttpError(403, ACCESS_DENIED);
  return item;
}

const whoOf = (user: Pick<User, "id"> & { kind?: User["kind"] }, admin: boolean): Pick<User, "id" | "role"> & { kind?: User["kind"] } => ({ id: user.id, role: admin ? "admin" : "user", ...(user.kind ? { kind: user.kind } : {}) });

/** Asks the access decider for start-work where the item's run works, before a resume is checked (#1710); 403 when it does not allow it. */
export const settleResume = (ctx: ApiContext, key: string, user: Pick<User, "id" | "role"> & { kind?: User["kind"] }): Promise<void> =>
  settleOrRefuse(() => {
    const admin = user.role === "admin";
    const item = findItem(ctx, key, user, admin, new Date());
    const runId = item.next.runId;
    if (!runId || !mayAtWork(ctx, whoOf(user, admin), "start-work", { repo: item.next.repo, runId })) throw new HttpError(403, ACCESS_DENIED);
  });

/** Asks what `findItem` needs from the access decider (#1710) before a route reads or acts on the item of `key`. */
export const settleItem = (ctx: ApiContext, key: string, user: User, need: Need = "write"): Promise<void> =>
  settleOrRefuse(() => findItem(ctx, key, user, user.role === "admin", new Date(), need));

/** The items this person may act on, with opaque keys. */
export function turnMine(ctx: ApiContext, user: Pick<User, "id">, admin: boolean, now = new Date()): { items: MineItem[] } {
  const all = turnFor(ctx, now, whoOf(user, admin)).all;
  const items = all
    .filter((i) => i.acts.length > 0 && !wasActed(ctx, i.key, i.stamp, now) && mayActOn(ctx, i, user, admin) && watcherPlatformRefusal(ctx.watchers.tracked().find((t) => t.watcher.id === i.watcher)?.watcher, user, admin, "write") === undefined)
    .map((i): MineItem => ({ key: opaqueKey(i.key), kind: i.next.kind, ...(i.next.runId ? { runId: i.next.runId } : {}), acts: i.acts }));
  // A campaign that waits for its owner (#1763): no act here, the answer is POST campaigns/:id/approve.
  const seen = new Set<string>();
  for (const i of all) {
    const id = i.next.kind === "campaign" ? i.key.split("|")[1] : undefined;
    if (id === undefined || seen.has(id)) continue;
    const c = readCampaignSafely(id);
    if (!c || !canSeeCampaign({ id: user.id, role: admin ? "admin" : "user" }, c) || !seesCampaign(whoOf(user, admin), c)) continue;
    seen.add(id);
    items.push({ key: opaqueKey(i.key), kind: "campaign", campaign: id, acts: [] });
  }
  return { items };
}

function readCampaignSafely(id: string): Campaign | undefined {
  try {
    return readCampaign(id);
  } catch {
    return undefined;
  }
}

function target(item: { next: { repo: string; issue?: number } }) {
  const { repo, issue } = item.next;
  if (issue === undefined || !isStoryRepoName(repo)) throw new HttpError(409, "this item has no issue to act on");
  return { repo, issue };
}

const unreachable = (what: string, e: unknown) => new HttpError(502, `${what}: ${(e as Error).message.split("\n")[0]}`);

/**
 * Runs `fn` with the GitHub sign-in of the item's watcher (its repository's token or app; the host login for a watcher of
 * config.yaml). Without the watcher there is no sign-in to use, and the host login is never a fallback.
 */
async function asRepo<T>(ctx: ApiContext, watcherId: string | undefined, fn: () => Promise<T>): Promise<T> {
  const cfg = ctx.watchers.tracked().find((t) => t.watcher.id === watcherId)?.watcher;
  if (!cfg) throw new HttpError(409, "the watcher no longer waits for this — look again in a moment");
  if (isLocalRepoName(cfg.github_repo)) return fn();
  let session;
  try {
    session = await ctx.watchers.identityOf(cfg)?.prepare();
  } catch (e) {
    throw new HttpError(409, (e as Error).message);
  }
  return withGhEnv(session, fn);
}

/** The comments that answer the question comment `c`. Answers that cannot help an owner_action (idleAnswers) do not count: the watcher does not count them either. */
export function answersSince(kind: string, c: Comment, list: Comment[]): Comment[] {
  const idle = kind === "owner_action" ? idleAnswers(list) : [];
  return commentsAfter(list, (x) => x === c).filter((x) => !idle.includes(x));
}

/** Why an answer cannot do an owner_action: it only takes the recommendation while files are needed. */
export function recommendationRefusal(kind: string, question: string, answer: string): string | undefined {
  if (kind !== "owner_action" || !takesRecommendationOnly(answer)) return undefined;
  const files = filesToCheck({ actions: ownerActions(question), questions: countQuestions(question) });
  if (!files.length) return undefined;
  return `going with the recommendation cannot do this: put ${files.map((f) => `\`${f}\``).join(", ")} on the branch (commit it), and it goes on by itself`;
}

/** Reads the issue and finds the Foundry's comment. Only comments by the account the Foundry posts as count: the marker alone can be copied by anyone. */
export async function foundryComment(repo: string, issue: number, kind: string, runId?: string) {
  let comments;
  if (isLocalRepoName(repo)) {
    let list;
    try {
      list = await storeFor(repo).comments(issue, GH_TIMEOUT_MS);
    } catch (e) {
      throw unreachable("could not read the story", e);
    }
    const c = findComment(list.filter((x) => x.viewerDidAuthor === true), kind, runId, undefined);
    if (!c) throw new HttpError(409, "the Foundry's comment was not found on the story");
    return { c, list };
  }
  try {
    if (ghActsAsApp()) {
      // An app has no user to ask for: gh says which comments the app wrote itself.
      const list = await storeFor(repo).comments(issue, GH_TIMEOUT_MS);
      comments = { login: undefined, list, own: list.filter((c) => c.viewerDidAuthor === true) };
    } else {
      const login = await ghLogin(GH_TIMEOUT_MS);
      const list = await storeFor(repo).comments(issue, GH_TIMEOUT_MS);
      comments = { login, list, own: list };
    }
  } catch (e) {
    throw unreachable("could not read the issue on GitHub", e);
  }
  const c = findComment(comments.own, kind, runId, comments.login);
  if (!c) throw new HttpError(409, "the Foundry's comment was not found on the issue; use the link to GitHub");
  return { c, list: comments.list };
}

/** The questions, plan or split of an item, read from its comment on the issue. */
export async function turnDetail(ctx: ApiContext, user: Pick<User, "id" | "kind">, admin: boolean, key: string, now = new Date()): Promise<TurnDetail> {
  const item = findItem(ctx, key, user, admin, now, "read");
  if (!item.acts.length) throw new HttpError(409, "there is nothing to show for this item here");
  const base = { stamp: item.stamp, acts: item.acts, kind: item.next.kind };
  const refused = (on: boolean): { approveRefused?: string } => {
    const why = on ? approvalRefusal(ctx.config(), user, itemStarter(ctx, item)) : undefined;
    return why === undefined ? {} : { approveRefused: why };
  };
  if (item.next.kind === "failed" || item.next.kind === "stopped") return { ...base, text: item.next.text };
  const { repo, issue } = target(item);
  const { c } = await asRepo(ctx, item.watcher, () => foundryComment(repo, issue, item.next.kind, item.next.runId));
  if (item.next.kind === "questions" || item.next.kind === "planner_questions" || item.next.kind === "owner_action") {
    // An owner_action question is marked: taking its recommendation cannot do it, so the panel offers no "Use recommendation".
    const owner = new Set(questionKinds(c.body).filter((q) => q.kind === "owner_action").map((q) => q.n));
    const questions = parseQuestions(c.body).map((q) => (owner.has(q.n) ? { ...q, ownerAction: true } : q));
    const change = isLocalRepoName(repo) ? undefined : proposedChange(c.body);
    const cfg = ctx.watchers.tracked().find((t) => t.watcher.id === item.watcher)?.watcher;
    return {
      ...base, digest: commentDigest(c), text: visibleText(c.body), questions, ...refused(!!change && !!cfg),
      ...(change && cfg ? { change: { repo, ...(change.branch ? { branch: change.branch } : {}), commands: change.lines, ...(change.refused ? { refused: change.refused } : {}), mine: mayPush(cfg, { id: user.id, role: admin ? "admin" : "user" }) } } : {}),
    };
  }
  return { ...base, digest: commentDigest(c), text: visibleText(c.body), proposal: parseProposal(c.body), ...refused(item.acts.includes("approve")) };
}

/** Checks the body of POST your-turn/act. */
export function readAct(body: Record<string, unknown>): ActRequest {
  const key = str(body, "key");
  const action = str(body, "action") as TurnAct;
  if (!ACTIONS.includes(action)) throw new HttpError(400, `"action" must be one of ${ACTIONS.join(", ")}`);
  if (body.stamp !== undefined && typeof body.stamp !== "string") throw new HttpError(400, `"stamp" must be a string`);
  const stamp = body.stamp as string | undefined;
  if (stamp === undefined && action !== "retry" && action !== "resume") throw new HttpError(400, `"stamp" is required: ask for the item first`);
  const text = str(body, "text", false);
  let answers: ActRequest["answers"] = [];
  if (body.answers !== undefined) {
    if (!Array.isArray(body.answers) || body.answers.length > 100) throw new HttpError(400, `"answers" must be a list`);
    answers = body.answers.map((a: unknown) => {
      const x = a as { n?: unknown; text?: unknown } | null;
      if (!x || typeof x.text !== "string" || !x.text.trim() || (x.n !== undefined && !Number.isInteger(x.n))) throw new HttpError(400, "each answer needs a text");
      return { ...(x.n === undefined ? {} : { n: x.n as number }), text: x.text };
    });
  }
  const all = [text, ...answers.map((a) => a.text)];
  if (all.some(badText)) throw new HttpError(400, `the text is too long or holds a Foundry marker`);
  if ((action === "reject" || action === "retry_hint") && !text.trim()) throw new HttpError(400, action === "reject" ? "say what to change" : "write the hint");
  if (action === "answer" && !answers.length) throw new HttpError(400, "write at least one answer");
  if (body.digest !== undefined && typeof body.digest !== "string") throw new HttpError(400, `"digest" must be a string`);
  const digest = body.digest as string | undefined;
  if (digest === undefined && action !== "retry" && action !== "retry_hint" && action !== "resume") throw new HttpError(400, `"digest" is required: ask for the item first`);
  return { key, action, stamp, digest, text, answers };
}

/**
 * "Retry from the failing step" of a run a refused command stopped: what the run page's Resume does, with its checks and its
 * source. The run route's permission (start-work) applies too. Nothing is posted on the issue.
 */
async function resumeAct(ctx: ApiContext, user: Pick<User, "id" | "kind"> & Partial<Pick<User, "grants">>, admin: boolean, item: TurnItem, at: { repo: string; issue: number; local: boolean }, gate?: typeof gateRun): Promise<void> {
  const runId = item.next.runId;
  if (item.next.kind !== "stopped" || !item.next.refusedStep || !runId) throw new HttpError(409, "that is not possible for this item");
  const actor = { id: user.id, role: admin ? "admin" : "user", ...(user.kind ? { kind: user.kind } : {}), ...(user.grants ? { grants: user.grants } : {}) } as const;
  requireAtRun(ctx, actor, ["start-work"], runId);
  // The access decider (#1710) answers for start-work as well, where the run works: as the run route's resume does.
  if (!mayAtWork(ctx, whoOf(actor, admin), "start-work", { repo: at.repo, runId })) throw new HttpError(403, ACCESS_DENIED);
  const found = ctx.scheduler.get(runId);
  if (!found) throw new HttpError(404, "run not found");
  if (!admin && (found.owner ?? ctx.scheduler.ownerOf(runId)) !== user.id) throw new HttpError(404, "no such item");
  if (at.local) {
    let st;
    try {
      st = await storeFor(at.repo).state(at.issue, { timeoutMs: GH_TIMEOUT_MS });
    } catch (e) {
      throw unreachable("could not read the story", e);
    }
    if (st === "closed") throw new HttpError(409, CLOSED_MESSAGE);
  }
  const { run } = await checkResume(ctx, actor, runId, "resume", {}, gate);
  startResume(ctx, actor, runId, run, "resume");
}

/** Posts what the user decided as a normal comment on the issue (or removes the failed label); returns nothing: the page reloads. */
export async function turnAct(ctx: ApiContext, user: Pick<User, "id" | "name" | "kind"> & Partial<Pick<User, "grants">>, admin: boolean, req: ActRequest, now = new Date(), deps?: { gate?: typeof gateRun }): Promise<void> {
  const item = findItem(ctx, req.key, user, admin, now);
  if (!item.acts.includes(req.action)) throw new HttpError(409, "that is not possible for this item");
  // Four-eyes (#1703): before anything is read from GitHub or posted.
  if (req.action === "approve") refuseOwnApproval(ctx.config(), user, itemStarter(ctx, item));
  if (wasActed(ctx, item.key, item.stamp, now)) throw new HttpError(409, "this is done already — it is continuing");
  if (req.stamp !== undefined && req.stamp !== item.stamp) throw new HttpError(409, "this item changed meanwhile — look at it again");
  const name = signerOf(user.name);
  if (isBot({ body: name })) throw new HttpError(400, "the account name holds a Foundry marker");
  const { repo, issue } = target(item);
  const local = isLocalRepoName(repo);
  const tracked = ctx.watchers.tracked().find((t) => t.watcher.id === item.watcher);
  const hold = tracked?.status.holds?.find((h) => h.issue === issue && h.next.kind === item.next.kind && (h.next.runId ?? "") === (item.next.runId ?? ""));
  if (!tracked || !hold) throw new HttpError(409, "the watcher no longer waits for this — look again in a moment");

  // The whole comment must fit GitHub's limit (65 536); checked before anything is sent.
  const body = req.action === "retry" || req.action === "resume" ? "" : composeComment(req.action as ComposeAction, { name, text: req.text, answers: req.answers });
  if (body.length > MAX_TEXT) throw new HttpError(400, "the text is too long for one comment");

  const g = guardsOf(ctx);
  if (g.busy.has(item.key)) throw new HttpError(409, "this is already being done — look again in a moment");
  // A retry_hint or an answer holds the story for Ask Foundry too: one of these per story at a time, whichever entry point it comes from.
  const claims = req.action === "retry_hint" || req.action === "answer" || req.action === "defaults";
  const releaseStory = claims ? claimRetry(ctx, repo, issue) : undefined;
  if (claims && !releaseStory) throw new HttpError(409, "this is already being done — look again in a moment");
  g.busy.add(item.key);
  /** The action is applied: "Done — continuing", the log and audit lines, and the watcher's check. */
  const finish = () => {
    markActed(ctx, item.key, item.stamp, now);
    g.hinted.delete(item.key);
    ctx.opts.log?.(`your turn: ${req.action} ${repo}#${issue} by account ${user.id}`);
    auditAction(ctx.diagLog, user.id, AUDIT_ACTION[req.action], `${repo}#${issue}`);
    ctx.watchers.kickRepo(repo, KICK_MS);
  };
  try {
    // A closed issue is not retried: nothing is posted or labelled (see run-gate.ts).
    if (req.action === "retry" || req.action === "retry_hint") {
      const runId = item.next.runId ?? tracked.issues.find((i) => i.issue === issue)?.runId;
      const found = runId ? ctx.scheduler.get(runId) : undefined;
      const vars = { ...found?.vars, github_repo: repo, issue: String(issue) };
      const run = { flow: "", source: undefined, owner: undefined, ...found, vars };
      if (local) {
        let st;
        try {
          st = await storeFor(repo).state(issue, { timeoutMs: GH_TIMEOUT_MS });
        } catch (e) {
          throw unreachable("could not read the story", e);
        }
        if (st === "closed") throw new HttpError(409, CLOSED_MESSAGE);
      }
      const gate = await gateRun(run, ctx.config(), { timeoutMs: GH_TIMEOUT_MS });
      if (!gate.ok) throw new HttpError(409, gate.message);
    }
    if (req.action === "resume") {
      await resumeAct(ctx, user, admin, item, { repo, issue, local }, deps?.gate);
      finish();
      return;
    }
    // Everything that talks to GitHub runs as the watcher's repository (its token or app), like the watcher's own check.
    await asRepo(ctx, item.watcher, async () => {
      const app = !local && ghActsAsApp();
      // Someone may have answered or decided on GitHub since the watcher's last check: then the watcher takes that, not this.
      if (req.action !== "retry" && req.action !== "retry_hint") {
        const { c, list } = await foundryComment(repo, issue, item.next.kind, item.next.runId);
        const approval = item.next.kind === "approve_plan" || item.next.kind === "approve_split" || item.next.kind === "approval";
        if (req.digest !== commentDigest(c)) throw new HttpError(409, "the comment on the issue changed since you opened it — look at it again");
        let later = answersSince(item.next.kind, c, list);
        const idleOnly = req.action === "answer" ? recommendationRefusal(item.next.kind, c.body, body) : undefined;
        if (idleOnly) throw new HttpError(409, idleOnly);
        if (approval && !local) {
          // Like the watcher: a /approve or /reject only counts from someone with write access (the app's own comment: gh says it is its own).
          later = later.filter((x) => /^[^\S\r\n\u2028\u2029]*\/(approve|reject)\b/im.test(x.body));
          const ok: typeof later = [];
          for (const x of later) if ((app && x.viewerDidAuthor === true) || (await canWrite(repo, x.author.login))) ok.push(x);
          later = ok;
        } else if (approval) {
          // On this machine its owner has write access: every later /approve or /reject counts.
          later = later.filter((x) => /^[^\S\r\n\u2028\u2029]*\/(approve|reject)\b/im.test(x.body));
        }
        if (later.length) throw new HttpError(409, `${approval ? "this was decided" : "this was answered"} ${local ? "on the story" : "on GitHub"} already — look again in a moment`);
      }
      if ((req.action === "approve" || req.action === "reject") && !app && !local) {
        let login: string;
        try {
          login = await ghLogin(GH_TIMEOUT_MS);
        } catch (e) {
          throw unreachable("could not find out which GitHub account the Foundry uses", e);
        }
        try {
          if (!mayWrite(await repoPermission(repo, login, GH_TIMEOUT_MS))) throw new Error("no write access");
        } catch (e) {
          const msg = (e as Error).message;
          if (msg === "no write access" || /\(HTTP 40[34]\)/.test(msg)) {
            throw new HttpError(409, `the GitHub account "${login}" the Foundry uses has no write access to ${repo}, so its /approve or /reject would be ignored`);
          }
          throw unreachable("could not check the write access on GitHub", e);
        }
      }
      const unposted = (e: unknown) => unreachable(local ? "could not post on the story" : "could not post on the issue", e);
      if (req.action === "retry" || req.action === "retry_hint") {
        // a retry has no comment (`body` is empty); only a retry_hint is remembered, so it is not posted twice
        const mark = () => {
          if (req.action === "retry_hint") g.hinted.set(item.key, { since: item.stamp, at: now.toISOString() });
        };
        // The story's own comments decide too, so a hint posted through Ask Foundry is not posted again here (and the reverse).
        let posted = g.hinted.get(item.key)?.since === item.stamp;
        if (req.action === "retry_hint" && !posted) {
          try {
            posted = await hintOnStory(repo, issue, body);
          } catch {
            throw new HttpError(502, "could not read the comments of the story");
          }
        }
        let done: RetryResult;
        try {
          done = await retryWrites({ repo, issue, failed: labelNames(tracked.watcher).failed, body, posted, onPosted: mark, timeoutMs: GH_TIMEOUT_MS });
        } catch (e) {
          throw e instanceof RetryPostError ? unposted(e.cause) : e;
        }
        // The hint is saved on the story but not committed: it is remembered and the failed label is still to be removed.
        if (done.uncommitted) throw new HttpError(502, "saved on the story, but the change could not be committed — press Retry again; the hint is not posted twice");
        if (done.labelError) {
          const first = done.labelError.message.split("\n")[0];
          throw g.hinted.get(item.key)?.since === item.stamp
            ? new HttpError(502, `the hint was posted, but the label could not be removed: ${first} — press Retry again; the hint is not posted twice`)
            : unreachable("could not remove the failed label", done.labelError);
        }
      } else if (body) {
        try {
          await storeFor(repo).comment(issue, body, GH_TIMEOUT_MS);
        } catch (e) {
          if (local && e instanceof StoryCommitError) {
            // The comment is saved on the story (the watcher reads the file), so the action counts as done: the audit line,
            // "Done — continuing" and the kick are recorded, and a repeat is refused as done.
            finish();
            throw new HttpError(502, "saved on the story, but the change could not be committed; the watcher takes it from the story");
          }
          throw unposted(e);
        }
      }
    });
    finish();
  } finally {
    g.busy.delete(item.key);
    releaseStory?.();
  }
}

export const turnActionRoutes: Route = async (ctx, req, res, seg, method, user) => {
  if (seg[0] !== "your-turn") return false;
  const admin = user.role === "admin";
  if (seg[1] === "detail" && !seg[2] && method === "GET") {
    const key = new URL(req.url ?? "/", "http://x").searchParams.get("key");
    if (!key) throw new HttpError(400, `"key" is required`);
    await settleItem(ctx, key, user, "read");
    return send(res, 200, await turnDetail(ctx, user, admin, key)), true;
  }
  if (seg[1] === "act" && !seg[2] && method === "POST") {
    const act = readAct(await readJson(req));
    if (act.action === "resume") await settleResume(ctx, act.key, user);
    else await settleItem(ctx, act.key, user);
    await turnAct(ctx, user, admin, act);
    return send(res, 200, admin ? yourTurn(ctx, user) : turnMine(ctx, user, false)), true;
  }
  if (seg[1] === "mine" && !seg[2] && method === "GET") return send(res, 200, turnMine(ctx, user, admin)), true;
  return false;
};
