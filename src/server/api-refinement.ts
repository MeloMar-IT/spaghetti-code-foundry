import { basename } from "node:path";
import { loadFlow } from "../flow/load.js";
import { buildLimitsOf, type BuildLimits, type LoadFlowVars } from "../refinement/build-limits.js";
import { findOwnedProject, getRepo, listRepos, ownsProject } from "../auth/repos.js";
import { localRepoName } from "../auth/local-name.js";
import { githubNameOf } from "../auth/repo-url.js";
import { StoreError } from "../auth/store.js";
import { getUser, type User } from "../auth/users.js";
import { auditAction } from "../auth/audit.js";
import { removeRunPictureCopies } from "../engine/workspace.js";
import { architectView, askArchitect, pictureWorkdirs, settleSession, stopArchitect, type ArchitectDeps, type ArchitectRequest } from "../refinement/architect.js";
import { draftRemarks } from "../refinement/draft-check.js";
import { replaceState } from "../refinement/replace-journal.js";
import { impactView } from "../refinement/draft-impact.js";
import { partWarnings } from "../refinement/draft-parts.js";
import { SPLIT_READ_ONLY, splitView } from "../refinement/draft-split.js";
import { otherDrafts } from "../refinement/known-areas.js";
import { acceptedLines, acceptedView, isReady, readinessView, unsureByCode } from "../refinement/draft-ready.js";
import { reviewView } from "../refinement/draft-review.js";
import { readyListOf, type ReadyItem } from "../refinement/ready-list.js";
import { isDraftKind, preview, type Draft } from "../refinement/draft.js";
import { emptyTalk, isTalkKind } from "../refinement/talk.js";
import {
  DROP_KEEP_MS,
  RefinementError,
  type RefinementErrorCode,
  type Session,
  acceptProposal,
  acceptAnywayOf,
  acceptSuggestionOf,
  addDraft,
  checkReadyOf,
  confirmSplitOf,
  moveCriterionOf,
  mergeDraftsOf,
  correctReadyState,
  removeAcceptedOf,
  answerQuestion,
  moveToNotesOf,
  setReviewLabelOf,
  rejectSuggestionOf,
  removeDraft,
  saveDraft,
  setEpic,
  changeEntry,
  rejectProposal,
  removeEntry,
  createSession,
  dropSession,
  getSession,
  isPublishing,
  listSessions,
  purgeDropped,
  markOf,
  renameSession,
  restoreSession,
} from "../refinement/store.js";
import { getConversation } from "../help/store.js";
import { HttpError, readJson, readOptionalJson, send } from "./http.js";
import { asParam } from "./view-as.js";
import { importIssue, removeBuildLabel } from "./api-refinement-import.js";
import { callerWorkspaces, findScopedProject, inWorkspaces, repoReachable, sessionInScope, sessionPlatformRefusal } from "./workspace-scope.js";
import { platformAllows } from "./platform-access.js";
import { readProgress } from "../onboarding/progress-store.js";
import { askWhileOpen } from "./access-check.js";
import { placeOfRecord, placesOfName, seesRecord } from "./access-scope.js";
import { guideSession } from "./api-starters.js";
import type { ApiContext, Route } from "./server.js";

const INTERNAL = "the refinement sessions are not working; see the server log";
const NOT_FOUND = "no such refinement session";
const STATUS: Record<RefinementErrorCode, number> = {
  "bad-idea": 400,
  "bad-title": 400,
  "bad-repo": 400,
  "bad-answer": 400,
  "bad-text": 400,
  "bad-round": 400,
  "bad-draft": 400,
  "bad-epic": 400,
  "no-owner": 404,
  "not-yours": 403,
  limit: 400,
  "not-found": 404,
  "not-owner": 403,
  "bad-state": 409,
  busy: 409,
  "no-repo": 409,
  "bad-issue": 400,
  "no-issue": 404,
  "issue-closed": 409,
  building: 409,
  duplicate: 409,
};

/** How often the server removes dropped sessions that are past their 30 days, in ms. */
export const REFINEMENT_SWEEP_MS = 10 * 60 * 1000;

/** Runs refinement code. Input errors become 4xx; everything else is logged (file name and kind only) and answered with a plain 500. */
function guarded<T>(ctx: ApiContext, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    throw mapped(ctx, e);
  }
}

/** The same for code that waits for something (a call to GitHub, say): everything that goes wrong is mapped the same way. */
export async function guardedAsync<T>(ctx: ApiContext, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw mapped(ctx, e);
  }
}

function mapped(ctx: ApiContext, e: unknown): HttpError {
  if (e instanceof RefinementError) return new HttpError(STATUS[e.code], e.message);
  if (e instanceof HttpError) return e;
  const log = ctx.diagLog;
  if (e instanceof StoreError) log?.(`refinement: ${basename(e.file)} ${e.kind}`);
  else log?.(`refinement: unexpected ${e instanceof Error ? e.name : "error"}`);
  return new HttpError(500, INTERNAL);
}

const deps = (ctx: ApiContext): ArchitectDeps => ({ scheduler: ctx.scheduler, repo: ctx.opts.repo, log: ctx.diagLog });
export { deps as architectDeps };

/** The GitHub repositories of an account, as the names a new session takes. */
export function githubNames(userId: string, ws?: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const r of listRepos(userId)) {
    if (!inWorkspaces(ws, r.workspace)) continue;
    const name = githubNameOf(r.url);
    if (name !== undefined) out.push(name);
  }
  return out;
}

/** The names a new idea session takes: the GitHub repositories and the local projects of an account, in the order they were added. */
export function sessionRepoNames(userId: string, ws?: ReadonlySet<string>, keep: (r: { id: string; workspace?: string }) => boolean = () => true): string[] {
  const out: string[] = [];
  for (const r of listRepos(userId)) {
    if (!inWorkspaces(ws, r.workspace) || !keep(r)) continue;
    const name = r.method === "local" ? localRepoName(r) : githubNameOf(r.url);
    if (name !== undefined) out.push(name);
  }
  return out;
}

const UUID =/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `fromHelp` of a new session: kept only for one of the caller's own Ask Foundry conversations that is not deleted; otherwise left out. */
function helpOrigin(owner: string, v: unknown): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !UUID.test(v)) throw new HttpError(400, "fromHelp must be the id of one of your Ask Foundry conversations");
  try {
    return getConversation(owner, v).state !== "deleted" ? v : undefined;
  } catch {
    return undefined;
  }
}

/** The vars of a flow, read fresh each time so a changed limit shows at once; undefined when the flow cannot be loaded. */
const flowVarsOf =
  (repo: string): LoadFlowVars =>
  (name) => {
    try {
      return loadFlow(name, repo).flow.vars;
    } catch {
      return undefined;
    }
  };

/** The build limits of the session's repository; never fails a read. */
export function limitsOf(ctx: ApiContext, s: Session): BuildLimits {
  try {
    return buildLimitsOf(s.repo, ctx.config().watchers, flowVarsOf(ctx.opts.repo), s.owner);
  } catch {
    return {};
  }
}

/** A draft as the caller sees it: with its preview, the remarks of the code checks (computed now) and the review (without the texts it kept). */
const draftView = (s: Session, limits: BuildLimits, list: readonly ReadyItem[]) => (d: Draft) => {
  const { review: _stored, impact: _impact, split: _split, readiness: _readiness, acceptedAnyway: _accepted, ...rest } = d;
  const review = reviewView(d);
  // Drafts of the owner's other sessions are looked up only for an overlap with a draft that is not in this session.
  const outside = d.impact?.overlaps.some((o) => o.draft !== undefined && !s.drafts.some((x) => x.id === o.draft));
  const impact = impactView(d, s.drafts, outside ? otherDrafts(s) : [], limits);
  const split = splitView(d);
  const readiness = readinessView(d, list);
  const accepted = acceptedView(d, list);
  const warnings = partWarnings(d, s.drafts);
  return {
    ...rest,
    state: d.splitInto ? "split" : isReady(d, list) ? "ready" : "drafting",
    preview: preview(d, s, acceptedLines(d, list)),
    remarks: draftRemarks(d),
    ...(review ? { review } : {}),
    ...(impact ? { impact } : {}),
    ...(split ? { split } : {}),
    ...(warnings.length ? { partWarnings: warnings } : {}),
    ...(readiness ? { readiness } : {}),
    ...(accepted.length ? { acceptedAnyway: accepted } : {}),
  };
};

/** A session as the caller sees it. The log says who by name; to the owner an administrator is "an administrator". */
function view(ctx: ApiContext, s: Session, viewer: User, viewing = false) {
  const repoAvailable = ownsProject(s.owner, s.repo);
  // The talk holds details of the repository, read with the owner's token: it is not shown while the repository is not theirs.
  const talkHidden = !repoAvailable && s.talk !== undefined;
  const draftsHidden = !repoAvailable && s.drafts.length > 0;
  const limits = !draftsHidden && s.drafts.some((d) => d.impact) ? limitsOf(ctx, s) : {};
  const list = readyListOf(findOwnedProject(s.owner, s.repo)?.definitionOfReady);
  const mine = s.owner === viewer.id;
  const admin = viewer.role === "admin";
  const who = (by: string) => {
    if (by === viewer.id) return viewer.name;
    if (!admin) return "an administrator";
    return getUser(by)?.name ?? "a removed account";
  };
  return {
    id: s.id,
    repo: s.repo,
    repoAvailable,
    title: s.title,
    idea: s.idea,
    // The link back to the owner's Ask Foundry conversation: the owner's own read only, never an admin's and never under View as user.
    ...(mine && !viewing && s.fromHelp ? { fromHelp: s.fromHelp } : {}),
    // The draft that stands for the issue is worked out also for older sessions; the old text kept for a retry is not shown, and the journal of a replacement is not shown, only how far it is.
    ...(s.source
      ? { source: (({ pending: _pending, draft: _draft, replacing: _replacing, ...rest }) => ({ ...rest, ...(markOf(s) !== undefined ? { draft: markOf(s) } : {}), ...(replaceState(s) ? { replace: replaceState(s) } : {}) }))(s.source) }
      : {}),
    state: s.state,
    // The Definition of Ready of the repository, only while the repository is there (a removed one has no list of its own).
    ...(repoAvailable ? { readyList: list } : {}),
    // Like the talk, the drafts are not shown while the repository is not theirs.
    ...(draftsHidden ? { draftsHidden: true } : { drafts: s.drafts.map(draftView(s, limits, list)) }),
    ...(s.epic !== undefined ? { epic: s.epic } : {}),
    architect: architectView(deps(ctx), s),
    // The brief holds details of the repository, read with the owner's token: it is not shown while the repository is not theirs.
    ...(s.brief && repoAvailable ? { brief: s.brief } : {}),
    ...(s.brief && !repoAvailable ? { briefHidden: true } : {}),
    ...(talkHidden ? { talkHidden: true } : { talk: s.talk ?? emptyTalk() }),
    log: s.log.map((l) => ({
      at: l.at,
      what: l.what,
      who: who(l.by),
      ...(l.detail !== undefined && !(talkHidden && isTalkKind(l.what)) && !(!repoAvailable && isDraftKind(l.what)) ? { detail: l.detail } : {}),
      ...(l.list !== undefined ? { list: l.list } : {}),
    })),
    created: s.created,
    updated: s.updated,
    ...(s.droppedAt !== undefined ? { droppedAt: s.droppedAt, removedOn: new Date(Date.parse(s.droppedAt) + DROP_KEEP_MS).toISOString() } : {}),
    mine,
    ...(admin ? { owner: s.owner, ownerName: getUser(s.owner)?.name ?? "a removed account" } : {}),
  };
}

/** A session as the list shows it: no idea, drafts or log, so a long list stays small. */
function summary(s: Session, viewer: User, ownerName: (id: string) => string) {
  return {
    id: s.id,
    repo: s.repo,
    title: s.title,
    state: s.state,
    created: s.created,
    updated: s.updated,
    ...(s.droppedAt !== undefined ? { droppedAt: s.droppedAt, removedOn: new Date(Date.parse(s.droppedAt) + DROP_KEEP_MS).toISOString() } : {}),
    mine: s.owner === viewer.id,
    ...(viewer.role === "admin" ? { owner: s.owner, ownerName: ownerName(s.owner) } : {}),
  };
}

/** The sweep for the timer: removes expired dropped sessions. It never throws; a problem that stays is logged once. */
export function refinementSweeper(log: (msg: string) => void): () => void {
  let told = false;
  return () => {
    try {
      purgeDropped();
      told = false;
    } catch (e) {
      if (told) return;
      told = true;
      log(`! refinement: ${e instanceof StoreError ? `${basename(e.file)} ${e.kind}` : e instanceof Error ? e.name : "error"}`);
    }
  };
}

/** Refinement sessions: a person sees and changes their own; an admin sees all and may also drop. */
/** The session when the account may see it: its owner, or an admin. Undefined for another account's session and for one that does not exist. */
export function sessionFor(user: Pick<User, "id" | "role">, id: string): Session | undefined {
  const s = getSession(id);
  return s && (s.owner === user.id || user.role === "admin") && sessionInScope(user, s) ? s : undefined;
}

export const refinementRoutes: Route = async (ctx, req, res, seg, method, user) => {
  if (seg[0] !== "refinement") return false;
  const actor = { id: user.id, admin: user.role === "admin" };
  const admin = actor.admin;
  /** The session when the caller may see it. */
  const find = (id: string) => {
    const s = sessionFor(user, id);
    if (!s) throw new HttpError(404, NOT_FOUND);
    return s;
  };
  if (seg.length === 1 && method === "GET") {
    const body = guarded(ctx, () => {
      const names = new Map<string, string>();
      const ownerName = (id: string) => {
        if (!names.has(id)) names.set(id, getUser(id)?.name ?? "a removed account");
        return names.get(id)!;
      };
      // platform access (#1711): sessions of a repository the GitHub login may not read are left out; a new idea needs write access
      return {
        sessions: listSessions(admin ? undefined : user.id).filter((s) => sessionInScope(user, s) && sessionPlatformRefusal(user, s) === undefined).map((s) => summary(s, user, ownerName)),
        repos: sessionRepoNames(user.id, callerWorkspaces(user), (r) => {
          const rec = getRepo(r.id);
          return rec !== undefined && repoReachable(user, r) && seesRecord(user, rec) && platformAllows(user, { rec }, "write");
        }),
      };
    });
    return send(res, 200, body), true;
  }
  if (seg.length === 1 && method === "POST") {
    const body = await readJson(req);
    if (body.guide !== undefined) {
      // The guide's own session (Get started, step 6): the server builds the idea from the saved answers; nothing else may be sent.
      if (body.guide !== true) throw new HttpError(400, "guide must be true");
      for (const k of ["repo", "idea", "title", "issue", "fromHelp"]) if (body[k] !== undefined) throw new HttpError(400, `guide cannot be combined with ${k}`);
      const project = readProgress(user.id)?.answers.repoId;
      const rec = typeof project === "string" ? getRepo(project) : undefined;
      if (rec && !(await askWhileOpen(res, user, ["start-work"], placeOfRecord(rec)))) return true;
      const made = await guardedAsync(ctx, () => guideSession(ctx, user));
      return send(res, made.existing ? 200 : 201, guarded(ctx, () => view(ctx, made.session, user))), true;
    }
    // the repository is in the body, so the access decider (#1710) is asked here
    if (typeof body.repo === "string" && !(await askWhileOpen(res, user, ["start-work"], placesOfName(body.repo, user.id)))) return true;
    if (body.issue !== undefined) {
      let made: Session;
      try {
        made = await importIssue(ctx, req, body);
      } catch (e) {
        if (e instanceof RefinementError && e.code === "duplicate" && e.session) return send(res, 409, { error: e.message, session: e.session }), true;
        throw mapped(ctx, e);
      }
      return send(res, 201, guarded(ctx, () => view(ctx, made, user))), true;
    }
    const fromHelp = helpOrigin(user.id, body.fromHelp);
    // A repository of the account that is outside its workspaces is refused like one that is not theirs (#817).
    if (!admin && typeof body.repo === "string") {
      guarded(ctx, () => {
        let outside = false;
        try {
          outside = !!findOwnedProject(user.id, body.repo as string) && !findScopedProject(user, body.repo as string);
        } catch {
          return; // a bad name or an unreadable store: createSession answers it
        }
        if (outside) throw new RefinementError("not-yours", "that is not one of your GitHub repositories");
      });
    }
    const s = guarded(ctx, () => view(ctx, createSession(user.id, { repo: body.repo, idea: body.idea, title: body.title, ...(fromHelp ? { fromHelp } : {}) }), user));
    return send(res, 201, s), true;
  }
  /** The session when the caller may see it, after the end of its architect run was taken in. */
  const settled = (id: string) => {
    find(id);
    const s = settleSession(deps(ctx), id) ?? find(id);
    // An admin may have changed the Definition of Ready: the stored drafting/ready state is made right on a read.
    return correctReadyState(id) ?? s;
  };
  if (seg.length === 2 && method === "GET") return send(res, 200, guarded(ctx, () => view(ctx, settled(seg[1]!), user, asParam(req) !== undefined))), true;
  if (seg.length === 2 && method === "PUT") {
    const body = await readJson(req);
    return send(res, 200, guarded(ctx, () => view(ctx, settled(renameSession(actor, seg[1]!, body.title).id), user))), true;
  }
  if (seg.length === 3 && seg[2] === "drop" && method === "POST") {
    return send(res, 200, guarded(ctx, () => {
      // Cancel first: if the process stops after this, a retry of the drop still works and the read is already gone.
      const id = find(seg[1]!).id;
      // A session that is being published is not dropped: refused before the run is cancelled, so a paused run stays paused.
      if (isPublishing(id)) throw new RefinementError("busy", "this session is being published; try again in a moment");
      const before = getSession(id);
      const runId = before?.architect?.runId;
      if (stopArchitect(deps(ctx), id) && runId) auditAction(ctx.diagLog, user.id, "run-cancel", runId);
      dropSession(actor, id);
      // After the drop is saved: a run that ends from now on sees the session without pictures and removes its own copy.
      if (before?.pictures) removeRunPictureCopies(pictureWorkdirs(deps(ctx), [before])); // best effort
      return view(ctx, settled(id), user);
    })), true;
  }
  if (seg.length === 3 && seg[2] === "restore" && method === "POST") {
    return send(res, 200, guarded(ctx, () => view(ctx, settled(restoreSession(actor, seg[1]!).id), user))), true;
  }
  if (seg.length === 4 && seg[2] === "source" && seg[3] === "remove-build-label" && method === "POST") {
    const s = await guardedAsync(ctx, () => removeBuildLabel(ctx, req, seg[1]!));
    return send(res, 200, guarded(ctx, () => view(ctx, settled(s.id), user))), true;
  }
  /** Starts (or resumes) a run of the architect for the session and answers 202 with the session. */
  const startRun = (ask: ArchitectRequest) => {
    const body = guarded(ctx, () => {
      const r = askArchitect(deps(ctx), actor, seg[1]!, ask);
      auditAction(ctx.diagLog, user.id, r.resumed ? "run-resume" : "run-start", r.runId);
      return view(ctx, settled(seg[1]!), user);
    });
    return send(res, 202, body), true;
  };
  if (seg.length === 3 && seg[2] === "architect" && method === "POST") return startRun({ kind: "brief" });
  if (seg.length === 3 && (seg[2] === "round" || seg[2] === "understand") && method === "POST") {
    // The body is optional: `{ "words": "simple" }` asks for plain words. A body that is there must be JSON.
    const body = await readOptionalJson(req);
    return startRun({ kind: seg[2], words: body.words });
  }
  if (seg.length === 3 && seg[2] === "ask" && method === "POST") {
    const body = await readJson(req);
    return startRun({ kind: "question", question: body.question });
  }
  if (seg.length === 5 && seg[2] === "questions" && seg[4] === "answer" && method === "POST") {
    const body = await readJson(req);
    return send(res, 200, guarded(ctx, () => view(ctx, settled(answerQuestion(actor, seg[1]!, seg[3]!, body).id), user))), true;
  }
  if (seg.length === 5 && seg[2] === "proposals" && (seg[4] === "accept" || seg[4] === "reject") && method === "POST") {
    const decide = seg[4] === "accept" ? acceptProposal : rejectProposal;
    return send(res, 200, guarded(ctx, () => view(ctx, settled(decide(actor, seg[1]!, seg[3]!).id), user))), true;
  }
  if (seg.length === 4 && seg[2] === "map" && method === "PUT") {
    const body = await readJson(req);
    return send(res, 200, guarded(ctx, () => view(ctx, settled(changeEntry(actor, seg[1]!, seg[3]!, body.text).id), user))), true;
  }
  if (seg.length === 4 && seg[2] === "map" && method === "DELETE") {
    return send(res, 200, guarded(ctx, () => view(ctx, settled(removeEntry(actor, seg[1]!, seg[3]!).id), user))), true;
  }
  if (seg.length === 3 && seg[2] === "drafts" && method === "POST") {
    return send(res, 201, guarded(ctx, () => view(ctx, settled(addDraft(actor, seg[1]!).id), user))), true;
  }
  if (seg.length === 4 && seg[2] === "drafts" && method === "PUT") {
    const body = await readJson(req);
    return send(res, 200, guarded(ctx, () => view(ctx, settled(saveDraft(actor, seg[1]!, seg[3]!, body).id), user))), true;
  }
  if (seg.length === 4 && seg[2] === "drafts" && method === "DELETE") {
    return send(res, 200, guarded(ctx, () => view(ctx, settled(removeDraft(actor, seg[1]!, seg[3]!).id), user))), true;
  }
  if (seg.length === 5 && seg[2] === "drafts" && seg[4] === "suggest" && method === "POST") {
    const body = await readJson(req);
    return startRun({ kind: "suggest", draft: seg[3]!, field: body.field });
  }
  if (seg.length === 5 && seg[2] === "drafts" && seg[4] === "review" && method === "POST") return startRun({ kind: "review", draft: seg[3]! });
  if (seg.length === 5 && seg[2] === "drafts" && seg[4] === "impact" && method === "POST") return startRun({ kind: "impact", draft: seg[3]! });
  if (seg.length === 6 && seg[2] === "drafts" && seg[4] === "split" && seg[5] === "confirm" && method === "POST") {
    const body = await readJson(req);
    return send(res, 201, guarded(ctx, () => view(ctx, settled(confirmSplitOf(actor, seg[1]!, seg[3]!, body).id), user))), true;
  }
  if (seg.length === 7 && seg[2] === "drafts" && seg[4] === "criteria" && seg[6] === "move" && method === "POST") {
    const body = await readJson(req);
    return send(res, 200, guarded(ctx, () => view(ctx, settled(moveCriterionOf(actor, seg[1]!, seg[3]!, seg[5]!, body).id), user))), true;
  }
  if (seg.length === 5 && seg[2] === "drafts" && seg[4] === "merge" && method === "POST") {
    const body = await readJson(req);
    return send(res, 200, guarded(ctx, () => view(ctx, settled(mergeDraftsOf(actor, seg[1]!, seg[3]!, body).id), user))), true;
  }
  if (seg.length === 5 && seg[2] === "drafts" && seg[4] === "split" && method === "POST") {
    // The body is optional: without one there is no own way. A body that is there must be JSON.
    const body = await readOptionalJson(req);
    return startRun({ kind: "split", draft: seg[3]!, own: body.own });
  }
  if (seg.length === 5 && seg[2] === "drafts" && seg[4] === "review-label" && method === "PUT") {
    const body = await readJson(req);
    return send(res, 200, guarded(ctx, () => view(ctx, settled(setReviewLabelOf(actor, seg[1]!, seg[3]!, body).id), user))), true;
  }
  if (seg.length === 5 && seg[2] === "drafts" && seg[4] === "move-to-notes" && method === "POST") {
    const body = await readJson(req);
    return send(res, 200, guarded(ctx, () => view(ctx, settled(moveToNotesOf(actor, seg[1]!, seg[3]!, body).id), user))), true;
  }
  if (seg.length === 5 && seg[2] === "drafts" && seg[4] === "ready-check" && method === "POST") {
    const did = seg[3]!;
    // The code checks come first and are stored; the architect judges only what they left unsure.
    const checked = guarded(ctx, () => {
      try {
        return checkReadyOf(actor, seg[1]!, did);
      } catch (e) {
        // A split original is not checked. A check of it that was paused before the split is ended by the architect code, which refuses with the same sentence.
        const a = e instanceof RefinementError && e.message === SPLIT_READ_ONLY ? getSession(seg[1]!)?.architect : undefined;
        if (a?.kind === "ready" && a.draft === did && a.failed === undefined && architectView(deps(ctx), { architect: a }).state === "paused") {
          askArchitect(deps(ctx), actor, seg[1]!, { kind: "ready", draft: did });
        }
        throw e;
      }
    });
    const draft = checked.drafts.find((d) => d.id === did);
    if (draft && unsureByCode(draft).length) return startRun({ kind: "ready", draft: did });
    // Code decided everything: a run for this draft that is still there (paused, say) is not needed any more.
    const body = guarded(ctx, () => {
      const a = getSession(checked.id)?.architect;
      if (a?.kind === "ready" && a.draft === did && a.failed === undefined && stopArchitect(deps(ctx), checked.id)) auditAction(ctx.diagLog, user.id, "run-cancel", a.runId);
      return view(ctx, settled(checked.id), user);
    });
    return send(res, 200, body), true;
  }
  if (seg.length === 7 && seg[2] === "drafts" && seg[4] === "ready" && seg[6] === "accept" && method === "POST") {
    const body = await readJson(req);
    return send(res, 200, guarded(ctx, () => view(ctx, settled(acceptAnywayOf(actor, seg[1]!, seg[3]!, seg[5]!, body).id), user))), true;
  }
  if (seg.length === 7 && seg[2] === "drafts" && seg[4] === "ready" && seg[6] === "accept" && method === "DELETE") {
    return send(res, 200, guarded(ctx, () => view(ctx, settled(removeAcceptedOf(actor, seg[1]!, seg[3]!, seg[5]!).id), user))), true;
  }
  if (seg.length === 7 && seg[2] === "drafts" && seg[4] === "suggestions" && (seg[6] === "accept" || seg[6] === "reject") && method === "POST") {
    const body = await readJson(req);
    const decide = seg[6] === "accept" ? acceptSuggestionOf : rejectSuggestionOf;
    return send(res, 200, guarded(ctx, () => view(ctx, settled(decide(actor, seg[1]!, seg[3]!, seg[5]!, body).id), user))), true;
  }
  if (seg.length === 3 && seg[2] === "epic" && method === "PUT") {
    const body = await readJson(req);
    return send(res, 200, guarded(ctx, () => view(ctx, settled(setEpic(actor, seg[1]!, body).id), user))), true;
  }
  return false;
};
