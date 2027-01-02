import { createHash } from "node:crypto";
import { z } from "zod";
import { writeAudit, type ActionAuditEvent } from "../auth/audit.js";
import type { User } from "../auth/users.js";
import type { RunSummary } from "../engine/state.js";
import { isRefinementRun } from "../auth/run-owner.js";
import { ACTIONS, LIST_MAX, sameAbout, type ActionDef, type About, type RunAbout } from "../help/contract.js";
import { ActionGrants, grantsOf, sameBinding, textDigest,type Grant, type GrantBinding } from "../help/grants.js";
import { OutcomeSchema, type Outcome, type OutcomeResult, type Seen, SEEN } from "../help/outcome.js";
import type { Impact } from "../help/plan.js";
import { HelpError, addOutcome, getConversation, isFiled, releaseFiling, reserveFiling, type Conversation } from "../help/store.js";
import { REFUSAL_WORDS, type Asker, type RefusalCode } from "../help/turn.js";
import type { Scheduler } from "../queue/scheduler.js";
import { gateRun } from "../run-gate.js";
import { cancelRun, checkResume, readRun, startResume } from "./api-runs.js";
import type { HealedBy } from "../monitor/healing.js";
import { currentAccount } from "./help-context.js";
import { HttpError } from "./http.js";
import { authorize, findRule } from "./permissions.js";
import type { ApiContext } from "./server.js";
import type { FixPreview } from "./help-workspace-fix.js";
import type { ChangeView } from "./repo-change.js";

/** How long the server waits for a run to show the result of an action, in ms. */
export const READ_BACK_MS = 5000;

export type ActionRefusalCode = "off" | "paused" | "actions-off" | "not-allowed" | "limit" | "bad-request" | "not-found" | "deleted" | "bad-state" | "token" | "stale" | "not-owner" | "not-applies" | "bad-step" | "gate" | "error";

/** A confirmation or preview that was refused. The message is safe to show; nothing was changed. */
export class ActionRefused extends Error {
  constructor(
    public code: ActionRefusalCode,
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = "ActionRefused";
  }
}

/**
 * Where a proposed action comes from and where its outcome goes: the conversations of Ask Foundry, or the one proposal
 * of self-healing, which has no conversation (`help-self-heal-act.ts`).
 */
export interface ProposalSource {
  action(owner: string, conversation: string, message: string, index: number): ProposedAction;
  /** The stored draft a filing is built from; nothing when there is none. */
  draft(owner: string, conversation: string, message: string, draft: number): unknown;
  addOutcome(owner: string, conversation: string, message: string, outcome: Outcome): void;
  isFiled(owner: string, conversation: string, message: string, draft: number): boolean;
  reserveFiling(owner: string, conversation: string, message: string, draft: number): boolean;
  releaseFiling(owner: string, conversation: string, message: string, draft: number): void;
  /** The last line of a filed story, instead of Ask Foundry's own. */
  footer?: string;
}
export type ProposedAction = NonNullable<Conversation["messages"][number]["reply"]>["actions"][number];

/** The stored conversations. The store is only called inside the functions: the imports are a cycle. */
const CONVERSATIONS: ProposalSource = {
  action: (owner, conversation, message, index) => replyAction(owner, conversation, message, index),
  draft: (owner, conversation, message, draft) => getConversation(owner, conversation).messages.find((m) => m.id === message)?.reply?.drafts[draft],
  addOutcome: (owner, conversation, message, outcome) => void addOutcome(owner, conversation, message, outcome),
  isFiled: (owner, conversation, message, draft) => isFiled(owner, conversation, message, draft),
  reserveFiling: (owner, conversation, message, draft) => reserveFiling(owner, conversation, message, draft),
  releaseFiling: (owner, conversation, message, draft) => releaseFiling(owner, conversation, message, draft),
};
export const proposalsOf = (deps: ActionDeps): ProposalSource => deps.proposals ?? CONVERSATIONS;

export interface ActionDeps {
  /** Without it: the stored conversations. */
  proposals?: ProposalSource;
  /** The name a hint is signed with, instead of the account's. */
  signer?: string;
  /** Who makes a resume this confirms, when it is not the account's person: self-healing passes "rule" (#2173). Set by server code only, never from a request. */
  healer?: HealedBy;
  /** Asked right before each write of a hint to the story; it throws an `ActionRefused` to write nothing more. */
  beforeWrite?: () => void;
  /** Whether the account may use Ask Foundry now (`helpAllowed`); passed in, so this file does not import the routes. */
  allow: (a: Asker) => RefusalCode | undefined;
  grants?: ActionGrants;
  gate?: typeof gateRun;
  readBackMs?: number;
  audit?: (by: string, e: ActionAuditEvent) => void;
  now?: () => Date;
  /** How long a call to GitHub of a filing may take; tests shorten it. */
  ghTimeoutMs?: number;
}

const sha = (v: unknown): string => createHash("sha256").update(JSON.stringify(v)).digest("hex");

/**
 * A hash of what an action depends on: the run, the queue, and the identity of the job that waits for the run. A job
 * that was taken out and queued again changes it, also when every other field is the same.
 */
export function stateVersion(scheduler: Scheduler, runId: string): string {
  const run = readRun(scheduler, runId);
  const last = run?.history?.[run.history.length - 1];
  const lastAnswer = run?.answers?.[run.answers.length - 1];
  const q = scheduler.queuedJob(runId);
  return sha({
    status: run?.status ?? null,
    history: run ? run.history.length : null,
    last: last ? { id: last.id, ok: last.ok, visit: last.visit } : null,
    answers: run?.answers?.length ?? 0,
    lastAnswer: lastAnswer?.at ?? null,
    next: run?.state?.next ?? null,
    waiting: run?.waiting?.stepId ?? null,
    resumes: run?.resumes ?? 0,
    finishedAt: run?.finishedAt ?? null,
    queued: scheduler.isQueued(runId),
    active: scheduler.isActive(runId),
    job: q
      ? { enqueuedAt: q.enqueuedAt, kind: q.job.kind, from: q.job.kind === "resume" ? (q.job.from ?? null) : null, decision: q.job.kind === "resume" ? (q.job.decision ?? null) : null, source: q.source ?? null, priority: !!q.priority, queuedBy: q.queuedBy ?? null }
      : null,
  });
}

const STEP_ID = /^[\w.-]{1,64}$/;

/** The steps a run can go on from again: those in its history that its flow still has, once each, first one first. */
export function stepsOf(run: RunSummary): string[] {
  const inFlow = new Set((run.flowDef?.steps ?? []).map((s) => s.id));
  return [...new Set((run.history ?? []).map((h) => h.id))].filter((id) => STEP_ID.test(id) && inFlow.has(id));
}

/** The steps of `stepsOf(run)` that come before the failed step; none when the failed step is not among them. */
export function stepsBefore(run: RunSummary, failed: string): string[] {
  const all = stepsOf(run);
  const i = all.indexOf(failed);
  return i < 0 ? [] : all.slice(0, i);
}

/** Whether the action would still make sense for the run now. */
export function applies(action: string, run: RunSummary | undefined, scheduler: Scheduler): boolean {
  if (!run) return false;
  const queued = scheduler.isQueued(run.runId);
  const active = scheduler.isActive(run.runId);
  if (action === "resume-run") {
    // A run without its flow is allowed: the runner refuses it while it runs, and that result is read back as start-failed.
    return !isRefinementRun(run.source) && !active && !queued && ["failed", "stopped", "cancelled"].includes(run.status) && !!run.state?.next;
  }
  if (action === "resume-from-step") {
    // not a waiting run: going to another step would skip the approval of a person
    return !isRefinementRun(run.source) && !active && !queued && ["failed", "stopped", "cancelled", "succeeded"].includes(run.status) && stepsOf(run).length > 0;
  }
  if (action === "cancel-run") return queued || active || run.status === "waiting" || run.status === "stopped";
  return false;
}

const STATUS_WORDS: Record<string, string> = {
  running: "is running",
  waiting: "waits for approval",
  stopped: "stopped and waits for you",
  failed: "failed",
  cancelled: "was cancelled",
  succeeded: "succeeded",
};

export interface Preview {
  action: string;
  title: string;
  about: About;
  now: string;
  changes: string;
  impact: string;
  impactLevel: Impact;
  undo: string;
  undoable: boolean;
  who: string;
  /** The steps the asker can pick; only in a preview that waits for the pick (no token). */
  steps?: string[];
  /** The step the asker picked. */
  step?: string;
  /** The asker has to type a text first; only in a preview without a token. */
  needsText?: boolean;
  /** The text the asker typed. */
  text?: string;
  /** The story a filing would create: exactly what is sent. */
  filed?: { repo: string; title: string; body: string };
  /** The comment an answer would post, and where: exactly what is sent. */
  posted?: { repo: string; issue: number; body: string };
  /** The commands of a workspace fix and what its dry check found. */
  fix?: FixPreview;
  /** The one-off repository change of a story, as it would run. */
  change?: Omit<ChangeView, "shown">;
}

export const WHO = "Only the owner of the run. An administrator too can do this only for their own runs.";

/** What the action would do, in the server's own words. Only the status, a step id and the run id are put in. */
export function previewOf(def: ActionDef, run: RunSummary, scheduler: Scheduler, step?: string): Preview {
  const queued = scheduler.isQueued(run.runId);
  const active = scheduler.isActive(run.runId);
  const resume = def.id === "resume-run";
  const next = run.state?.next;
  const now = [
    `The run ${run.runId} ${STATUS_WORDS[run.status] ?? "is in a state Ask Foundry does not know"}.`,
    queued ? "It is in the queue." : active ? "It is working now." : "",
    resume && typeof next === "string" && STEP_ID.test(next) ? `It would go on at step "${next}".` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const fromStep = def.id === "resume-from-step";
  const changes = fromStep
    ? step === undefined
      ? "Pick the step the run goes on from. Nothing changes until you confirm."
      : `The run is put in the queue and goes on from step "${step}" when a slot is free. That step and the ones after it run again.`
    : resume
      ? `The run is put in the queue and goes on from step "${typeof next === "string" && STEP_ID.test(next) ? next : "where it stopped"}" when a slot is free.`
      : queued
        ? "The job that waits in the queue is taken out."
        : active
          ? "The run is stopped and marked as cancelled."
          : "The run is marked as cancelled.";
  const undo = fromStep
    ? "You can cancel the run on its page. What the steps did again is not taken back."
    : resume
      ? "You can cancel the run on its page."
      : "Ask Foundry cannot undo this. A cancelled run can be resumed on its page later.";
  return { action: def.id, title: def.title, about: { kind: "run", id: run.runId }, now, changes, impact: def.effect, impactLevel: def.impact, undo, undoable: def.undoable, who: WHO, ...(step === undefined ? {} : { step }) };
}

export type Was = "pending" | "active" | "other";
export interface Words {
  /** `detail` is the story and the changed labels of a story action, in the server's own words. */
  words: (seen: Seen, was?: Was, step?: string, detail?: StoryDetail) => string;
  recovery: string;
}
export interface StoryDetail {
  story: string;
  changed: string;
  left: string;
}

const STORY_RECOVERY = "Open the story and check its labels.";
function storyWords(done: (d: StoryDetail) => string, recovery: string): Partial<Record<OutcomeResult, Words>> {
  const w = (words: (d: StoryDetail) => string, next: string): Words => ({ words: (_seen, _was, _step, d) => words(d!), recovery: next });
  return {
    done: w(done, recovery),
    partly: w((d) => `Only part of the change was made to ${d.story}. Changed: ${d.changed}. Still to change: ${d.left}.`, STORY_RECOVERY),
    "not-done": w((d) => `Nothing was changed on ${d.story}. Still to change: ${d.left}.`, STORY_RECOVERY),
    missing: w((d) => `Ask Foundry did not find ${d.story} any more. It cannot confirm what the action did.`, "Check the stories of the repository."),
    unconfirmed: w((d) => `Ask Foundry could not confirm what happened to ${d.story}.`, "Open the story and check its labels before you try again."),
  };
}

const MISSING: Words = { words: () => "The run is gone. Ask Foundry cannot confirm what the action did.", recovery: "Open Runs to see your runs." };
const UNCONFIRMED: Words = { words: () => "Ask Foundry could not confirm what happened to the run.", recovery: "Open the run and check its state before you try again." };
const SEE_STATE = "Open the run to see its state.";
const RESUME_LATER = "Open the run. You can resume it there if you still want the work.";

/** What a person reads for every outcome, in the server's fixed words. */
export const OUTCOME_WORDS: Record<"resume-run" | "cancel-run" | "resume-from-step" | "restart-story" | "go-story",Partial<Record<OutcomeResult, Words>>> = {
  "resume-run": {
    done: { words: () => "The run was resumed. The server read it back: it goes on from where it stopped.", recovery: "Open the run to follow it. You can cancel it there." },
    queued: { words: () => "The resume waits in the queue. The run starts when a slot is free.", recovery: "Open the run to follow it. You can cancel the waiting job there." },
    "start-failed": { words: () => "The run could not be started again. It is still as it was.", recovery: "Open the run: its log says why." },
    missing: MISSING,
    unconfirmed: UNCONFIRMED,
  },
  "cancel-run": {
    dequeued: { words: (seen) => `The job that waited in the queue was taken out. The run is now ${seen}.`, recovery: SEE_STATE },
    stopped: { words: () => "The run was stopped and is marked as cancelled.", recovery: RESUME_LATER },
    stopping: { words: () => "The run is being stopped. It had not ended yet when Ask Foundry looked.", recovery: "Open the run to see when it ends." },
    "not-done": { words: (seen, was) => (was === "active" ? `The run ended on its own as ${seen} before the stop took effect.` : `The run was not cancelled. It is ${seen}.`), recovery: SEE_STATE },
    done: { words: () => "The run is marked as cancelled. The server read it back.", recovery: RESUME_LATER },
    missing: MISSING,
    unconfirmed: UNCONFIRMED,
  },
  "restart-story": storyWords((d) => `Removed from ${d.story}: ${d.changed}. The server read it back.`, "The watcher starts it again when a slot is free. The labels can be added again on the story."),
  "go-story": storyWords((d) => `Added to ${d.story}: ${d.changed}. The server read it back.`, "The watcher builds it when a slot is free. You can remove the label; work that has started is not taken back."),
  "resume-from-step": {
    done: { words: (_seen, _was, step) => `The run was resumed. The server read it back: it goes on from step "${step}".`, recovery: "Open the run to follow it. You can cancel it there." },
    queued: { words: (_seen, _was, step) => `The resume from step "${step}" waits in the queue. The run starts when a slot is free.`, recovery: "Open the run to follow it. You can cancel the waiting job there." },
    "start-failed": { words: (_seen, _was, step) => `The run did not start again from step "${step}". It is still as it was.`, recovery: "Open the run: its log says why." },
    missing: MISSING,
    unconfirmed: UNCONFIRMED,
  },
};

// ---- the checks ------------------------------------------------------------------------------------

const ID_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;
const targetOf = (id: string | undefined) => (id !== undefined && ID_SHAPE.test(id) ? `conversation ${id}` : "conversation");

export const asAsker = (user: User): Asker => ({ id: user.id, role: user.role === "admin" ? "admin" : "user" });

/** The settings and the account, checked now. Returns the account as it is now. */
export function checkSwitches(ctx: ApiContext, asker: Asker, deps: ActionDeps): User {
  const help = ctx.config().help;
  if (!help.enabled) throw new ActionRefused("off", 503, REFUSAL_WORDS.off);
  if (help.paused === true) throw new ActionRefused("paused", 503, REFUSAL_WORDS.paused);
  if (!help.actions) throw new ActionRefused("actions-off", 503, "Ask Foundry may not carry out actions on this Foundry. An administrator can switch this on.");
  const now = currentAccount(asker);
  if (!now) throw new ActionRefused("not-allowed", 403, REFUSAL_WORDS["not-allowed"]);
  let no: RefusalCode | undefined;
  try {
    no = deps.allow(asker);
  } catch {
    no = "not-allowed";
  }
  if (no === "limit") throw new ActionRefused("limit", 429, REFUSAL_WORDS.limit);
  if (no) throw new ActionRefused("not-allowed", 403, REFUSAL_WORDS["not-allowed"]);
  return now;
}

/** A store error as a refusal with a fixed code. */
export function refusalOf(e: HelpError): ActionRefused {
  if (e.code === "not-found") return new ActionRefused("not-found", 404, e.message);
  if (e.code === "deleted") return new ActionRefused("deleted", 410, e.message);
  return new ActionRefused("bad-state", 409, e.message);
}

/** The proposed action at `index` of a finished reply of the owner. A deleted conversation is refused (the store gives its empty record). */
export function replyAction(owner: string, conversation: string, message: string, index: number) {
  let c;
  try {
    c = getConversation(owner, conversation);
  } catch (e) {
    if (e instanceof HelpError) throw refusalOf(e);
    throw e;
  }
  if (c.state === "deleted") throw new ActionRefused("deleted", 410, "this conversation was deleted");
  const m = c.messages.find((x) => x.id === message && x.role === "assistant" && x.status === "done");
  const action = m?.reply?.actions[index];
  if (!action) throw new ActionRefused("not-found", 404, "no such action in this answer");
  return action;
}

/** The permission of the same button on the run's page, and that the run is the account's own (an admin too). */
export function mayAct(ctx: ApiContext, fresh: User, verb: "resume" | "cancel", runId: string): void {
  const seg = ["runs", runId, verb];
  const rule = findRule("POST", seg);
  try {
    if (!rule) throw new Error("no rule");
    authorize(ctx, fresh, rule, seg);
  } catch {
    throw new ActionRefused("not-owner", 404, "run not found");
  }
  if (ctx.scheduler.ownerOf(runId) !== fresh.id) throw new ActionRefused("not-owner", 404, "run not found");
}

export const verbOf = (action: string): "resume" | "cancel" => (action === "cancel-run" ? "cancel" : "resume");
export const defOf = (id: string): ActionDef => {
  const def = ACTIONS.find((a) => a.id === id);
  if (!def) throw new ActionRefused("not-found", 404, "no such action in this answer");
  return def;
};

const INDEX = z.number().int().min(0).max(LIST_MAX.actions - 1);
const STEP = z.string().regex(STEP_ID).optional();
/** A text the asker typed; the action that takes it checks it. */
const TEXT = z.string().optional();
/** `shown` is for `workspace-fix` only: it stands for the commands the person saw before its dry check. */
export const PrepareBody = z.object({ message: z.uuid(), index: INDEX, step: STEP, text: TEXT, shown: z.string().regex(/^[0-9a-f]{64}$/).optional() }).strict();
export const ConfirmBody = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/), message: z.uuid(), index: INDEX, step: STEP, text: TEXT }).strict();
const CancelBody = z.object({ token: z.string().min(1).max(200) });
export const bad = () => new ActionRefused("bad-request", 400, "send the answer, the number of the action and its token");

/** The action is for the roles of its definition, asked of the account as it is now. */
export function checkRole(def: ActionDef, fresh: User): void {
  if (!def.roles.includes(asAsker(fresh).role)) throw new ActionRefused("not-allowed", 403, REFUSAL_WORDS["not-allowed"]);
}

const badStep = () => new ActionRefused("bad-step", 400, "pick one of the steps this run has done");

// ---- preview and drop ------------------------------------------------------------------------------

/**
 * Describes an action in the server's words and gives a token that works once. Nothing changes except an in-memory
 * grant. An action that takes a step, asked without one, gives the steps to pick from and no token.
 */
export function prepareAction(ctx: ApiContext, user: User, conversation: string, body: unknown, deps: ActionDeps): { token?: string; expiresAt?: string; preview: Preview } {
  const grants = deps.grants ?? grantsOf(ctx);
  const fresh = checkSwitches(ctx, asAsker(user), deps);
  const parsed = PrepareBody.safeParse(body);
  if (!parsed.success) throw bad();
  const { message, index, step } = parsed.data;
  if (parsed.data.text !== undefined || parsed.data.shown !== undefined) throw bad(); // no run action here takes a text or a dry check
  const proposed = proposalsOf(deps).action(user.id, conversation, message, index);
  const def = defOf(proposed.id);
  if (proposed.about.kind !== "run" || def.about !== "run") throw new ActionRefused("not-found", 404, "no such action in this answer");
  const runId = proposed.about.id;
  checkRole(def, fresh);
  const takesStep = def.id === "resume-from-step";
  if (!takesStep && step !== undefined) throw bad();
  mayAct(ctx, fresh, verbOf(def.id), runId);
  const run = readRun(ctx.scheduler, runId);
  if (!run || !applies(def.id, run, ctx.scheduler)) throw new ActionRefused("not-applies", 409, "this action does not fit the run any more; ask again");
  if (takesStep && step === undefined) return { preview: { ...previewOf(def, run, ctx.scheduler), steps: stepsOf(run) } };
  if (step !== undefined && !stepsOf(run).includes(step)) throw badStep();
  const preview = previewOf(def, run, ctx.scheduler, step);
  const version = stateVersion(ctx.scheduler, runId);
  const { token, expiresAt } = grants.issue({ owner: user.id, conversation, message, index, action: def.id, about: { ...proposed.about }, version, ...(step === undefined ? {} : { step }) });
  return { token, expiresAt: new Date(expiresAt).toISOString(), preview };
}

/** Drops the token of a preview. Needs no switch and no store read. */
export function cancelAction(ctx: ApiContext, user: User, conversation: string, body: unknown, deps: ActionDeps): { cancelled: boolean } {
  const parsed = CancelBody.safeParse(body);
  if (!parsed.success) throw new ActionRefused("bad-request", 400, "send the token");
  return { cancelled: (deps.grants ?? grantsOf(ctx)).cancel(parsed.data.token, user.id, conversation) };
}

// ---- the read-back ---------------------------------------------------------------------------------

/**
 * Watches a run for the read-back. The subscription and the timer are released by `close`, which the caller calls in
 * a `finally`. Events that `subscribe` replays are ignored (`armed` is set after it returns).
 */
export function watchRun(s: Scheduler, runId: string, ms: number, ready: (r: RunSummary) => boolean) {
  let armed = false;
  let wake: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const unsubscribe = s.subscribe(runId, (e) => {
    if (armed && e.type === "update" && ready(e.summary)) wake?.();
  });
  armed = true;
  return {
    /** Resolves when the run shows what was waited for, `wait` resolves, or the time is over. A rejection of `wait` is thrown. */
    until(withWait: boolean): Promise<{ waited: boolean }> {
      return new Promise((resolve, reject) => {
        let done = false;
        const end = (waited: boolean) => {
          if (!done) {
            done = true;
            resolve({ waited });
          }
        };
        wake = () => end(false);
        timer = setTimeout(() => end(false), ms);
        timer.unref();
        if (withWait) {
          s.wait(runId).then(
            () => end(true),
            (e) => {
              if (!done) {
                done = true;
                reject(e);
              }
            },
          );
        }
      });
    },
    close(): void {
      if (closed) return;
      closed = true;
      unsubscribe();
      if (timer) clearTimeout(timer);
    },
  };
}

/** The run as it is now: `ok` is false when it cannot be read, `run` is undefined when it is gone. */
function readNow(s: Scheduler, runId: string): { ok: boolean; run?: RunSummary } {
  try {
    return { ok: true, run: s.get(runId) };
  } catch {
    return { ok: false };
  }
}

const seenOf = (r: { ok: boolean; run?: RunSummary }): Seen => (!r.ok ? "unknown" : !r.run ? "missing" : (SEEN as readonly string[]).includes(r.run.status) ? (r.run.status as Seen) : "unknown");

// ---- confirm ---------------------------------------------------------------------------------------

/** Writes the one audit line of a confirmation; false when it could not be written. */
export function auditOf(ctx: ApiContext, user: User, conversation: string, deps: ActionDeps): (result: "ok" | "failed", detail: string) => boolean {
  return (result, detail) => {
    const e: ActionAuditEvent = { action: "help-action", result, target: targetOf(conversation), detail };
    try {
      (deps.audit ?? ((by, ev) => writeAudit(by, ev, 0)))(user.id, e);
      return true;
    } catch {
      ctx.diagLog?.("help: audit.jsonl not written (help-action)");
      return false;
    }
  };
}

/**
 * Carries out a previewed action. Everything up to the gate may be refused (and is audited once); from `take` to the
 * executor there is no `await`, so two confirms cannot both pass. After the executor, nothing is refused: the
 * answer is the outcome, read back from the run.
 */
export async function confirmAction(ctx: ApiContext, user: User, conversation: string, readBody: () => Promise<unknown>, deps: ActionDeps): Promise<{ outcome: Outcome; stored: boolean }> {
  const grants = deps.grants ?? grantsOf(ctx);
  const auditLine = auditOf(ctx, user, conversation, deps);
  let known: { action: string; runId: string } | undefined;
  let fresh: User;
  let grant: Grant;
  try {
    checkSwitches(ctx, asAsker(user), deps);
    let raw: unknown;
    try {
      raw = await readBody();
    } catch (e) {
      if (e instanceof HttpError) throw new ActionRefused("bad-request", e.status, e.message);
      throw e;
    }
    const parsed = ConfirmBody.safeParse(raw);
    if (!parsed.success) throw bad();
    const { token, message, index, step, text } = parsed.data;
    // a run action takes no text: one makes the token not fit
    const bind: GrantBinding = { owner: user.id, conversation, message, index, ...(step === undefined ? {} : { step }), ...(text === undefined ? {} : { textDigest: textDigest(text) }) };
    const peeked = grants.peek(token);
    if (!peeked) throw new ActionRefused("token", 409, "this confirmation does not work: it was used, has expired or was dropped; ask for a new preview");
    if (!sameBinding(peeked, bind)) {
      grants.take(token, bind); // burns it
      throw new ActionRefused("token", 409, "this confirmation does not fit this action; ask for a new preview");
    }
    if (peeked.about.kind !== "run") throw new ActionRefused("token", 409, "this confirmation does not fit this action; ask for a new preview");
    known = { action: peeked.action, runId: peeked.about.id };
    const runId = peeked.about.id;
    if (verbOf(peeked.action) === "resume") {
      try {
        await checkResume(ctx, user, runId, "resume", peeked.step === undefined ? {} : { from: peeked.step }, deps.gate ?? gateRun);
      } catch (e) {
        if (e instanceof HttpError) throw new ActionRefused(e.status === 404 ? "not-found" : e.status === 403 ? "not-allowed" : "gate", e.status, e.message);
        throw e;
      }
    }
    // ---- from here to the executor there is no await ----
    const taken = grants.take(token, bind);
    if (!taken.ok) throw new ActionRefused("token", 409, "this confirmation does not work: it was used, has expired or was dropped; ask for a new preview");
    grant = taken.grant;
    const proposed = proposalsOf(deps).action(user.id, conversation, message, index);
    if (proposed.id !== grant.action || !sameAbout(proposed.about, grant.about)) throw new ActionRefused("token", 409, "this confirmation does not fit this action; ask for a new preview");
    if (stateVersion(ctx.scheduler, runId) !== grant.version) throw new ActionRefused("stale", 409, "The run changed since the preview. Ask for a new preview.");
    fresh = checkSwitches(ctx, asAsker(user), deps);
    checkRole(defOf(grant.action), fresh);
    mayAct(ctx, fresh, verbOf(grant.action), runId);
    const current = readRun(ctx.scheduler, runId);
    if (!current || !applies(grant.action, current, ctx.scheduler)) throw new ActionRefused("not-applies", 409, "this action does not fit the run any more; ask again");
    // the state version does not hash the flow: the step is looked up again
    if (grant.action === "resume-from-step" && (grant.step === undefined || !stepsOf(current).includes(grant.step))) throw badStep();
  } catch (e) {
    const refused = e instanceof ActionRefused ? e : e instanceof HelpError ? refusalOf(e) : undefined;
    auditLine("failed", `${known ? `${known.action}; run ${known.runId}; ` : ""}refused: ${refused?.code ?? "error"}`);
    throw refused ?? e;
  }

  const def = defOf(grant.action);
  const runId = (grant.about as RunAbout).id;
  const s = ctx.scheduler;
  const ms = deps.readBackMs ?? READ_BACK_MS;
  const facts: { waited: boolean; returned?: boolean; was: Was; before: number } = {
    waited: false,
    was: s.isQueued(runId) ? "pending" : s.isActive(runId) ? "active" : "other",
    before: readRun(s, runId)?.resumes ?? 0,
  };
  // One error boundary: whatever the executor and the read-back throw, the token is used up and the result follows the state.
  try {
    if (verbOf(def.id) === "resume") {
      const w = watchRun(s, runId, ms, (r) => (r.resumes ?? 0) > facts.before);
      try {
        const run = s.get(runId)!;
        startResume(ctx, fresh, runId, run, "resume", { from: grant.step, source: "ui help resume", ...(deps.healer ? { healer: deps.healer } : {}) });
        if (!s.isQueued(runId) && (readRun(s, runId)?.resumes ?? 0) <= facts.before) facts.waited = (await w.until(true)).waited;
      } finally {
        w.close();
      }
    } else {
      const w = watchRun(s, runId, ms, () => false);
      try {
        facts.returned = cancelRun(ctx, fresh, runId);
        if (facts.was === "active") facts.waited = (await w.until(true)).waited;
      } finally {
        w.close();
      }
    }
  } catch {
    ctx.diagLog?.(`help: action ${def.id} did not end cleanly`);
  }

  const now = readNow(s, runId);
  const result = decide(def.id, facts, now, s, runId, grant.step);
  const seen = seenOf(now);
  const table = OUTCOME_WORDS[def.id as keyof typeof OUTCOME_WORDS];
  const w = table[result] ?? UNCONFIRMED;
  const outcome: Outcome = OutcomeSchema.parse({ action: def.id, about: { ...grant.about }, result, words: w.words(seen, facts.was, grant.step), recovery: w.recovery, seen, at: (deps.now ?? (() => new Date()))().toISOString() });
  let stored = true;
  try {
    proposalsOf(deps).addOutcome(user.id, conversation, grant.message, outcome);
  } catch {
    stored = false;
    ctx.diagLog?.("help: an outcome could not be stored");
  }
  if (!auditLine("ok", `${def.id}; run ${runId}; ${result}`)) stored = false;
  return { outcome, stored };
}

/** The result, decided from the fresh state only. */
function decide(action: string, f: { waited: boolean; returned?: boolean; was: Was; before: number }, now: { ok: boolean; run?: RunSummary }, s: Scheduler, runId: string, step?: string): OutcomeResult {
  if (!now.ok) return "unconfirmed";
  if (verbOf(action) === "resume") {
    if (!now.run) return "missing";
    // a resume from a step is done only when the newest resume went on from that step
    if ((now.run.resumes ?? 0) > f.before) return step === undefined || now.run.resumeLog?.at(-1)?.from === step ? "done" : "unconfirmed";
    if (s.isQueued(runId)) return "queued";
    return f.waited ? "start-failed" : "unconfirmed";
  }
  if (f.was === "pending") {
    if (f.returned === true && !s.isQueued(runId)) return "dequeued";
    return s.isQueued(runId) ? "not-done" : "unconfirmed";
  }
  if (!now.run) return "missing";
  if (f.was === "active") {
    // cancelled comes first: a stopped run that is still finishing is saved as cancelled while it is active
    if (now.run.status === "cancelled") return "stopped";
    return s.isActive(runId) ? "stopping" : "not-done";
  }
  return now.run.status === "cancelled" ? "done" : "not-done";
}
