import { writeAudit } from "../auth/audit.js";
import { getUser, type User } from "../auth/users.js";
import type { RunSummary } from "../engine/state.js";
import { isRefinementRun } from "../auth/run-owner.js";
import { viewOf } from "../auth/views.js";
import { sameAbout, type RunAbout } from "../help/contract.js";
import { grantsOf, sameBinding, type Grant, type GrantBinding } from "../help/grants.js";
import { OutcomeSchema, SEEN, type Outcome, type Seen } from "../help/outcome.js";
import { HelpError, addOutcome, addWatch, dropWatch, listWatches, reportWatch } from "../help/store.js";
import { REFUSAL_WORDS, TurnRefused, type Asker, type HelpTurns } from "../help/turn.js";
import { WATCH_MS, investigationQuestion, isEndState, isStepId, watchText, type Watch, type Watched } from "../help/watch.js";
import { deliver, hasChannel, inQuietHours, type Notice } from "../notify.js";
import { refOf } from "../notices.js";
import type { Config } from "../config.js";
import { appBase } from "../public-url.js";
import { ActionRefused, ConfirmBody, PrepareBody, asAsker, auditOf, bad, checkRole, checkSwitches, defOf, refusalOf, replyAction, type ActionDeps, type Preview } from "./help-actions.js";
import { currentAccount } from "./help-context.js";
import { HttpError } from "./http.js";
import { authorize, findRule } from "./permissions.js";
import { needsAccessAnswer } from "./access-check.js";
import { ownAccessScope, settleAccess } from "./access-scope.js";
import type { ApiContext } from "./server.js";

/** How often the server looks at the watched runs, in ms. */
export const WATCH_EVERY_MS = 10_000;

const WATCH_WHO = "Only the owner of the run. An administrator too can watch only their own runs.";
const notFound = () => new ActionRefused("not-owner", 404, "run not found");
const ended = () => new ActionRefused("not-applies", 409, "this run has already ended; there is nothing to watch");

/** The rule of reading the run's page, and that the run is the account's own (an admin too, as for every action). */
export function maySee(ctx: ApiContext, user: User, runId: string): boolean {
  const seg = ["runs", runId];
  const rule = findRule("GET", seg);
  if (!rule) return false;
  try {
    authorize(ctx, user, rule, seg);
  } catch {
    return false;
  }
  return ctx.scheduler.ownerOf(runId) === user.id;
}

/** Whether the run still has something to come: it waits in the queue, works, or has a status that is no end. */
const goesOn = (ctx: ApiContext, run: RunSummary): boolean => ctx.scheduler.isQueued(run.runId) || ctx.scheduler.isActive(run.runId) || !isEndState(run.status);

/** The run now, and whether it could be read at all: a file that cannot be read is not a run that is gone. */
function look(ctx: ApiContext, runId: string): { ok: boolean; run?: RunSummary } {
  try {
    return { ok: true, run: ctx.scheduler.get(runId) };
  } catch {
    return { ok: false };
  }
}

function watchable(ctx: ApiContext, user: User, runId: string): RunSummary {
  if (!maySee(ctx, user, runId)) throw notFound();
  const { run } = look(ctx, runId);
  if (!run) throw notFound();
  if (isRefinementRun(run.source) || !goesOn(ctx, run)) throw ended();
  return run;
}

function previewOf(ctx: ApiContext, run: RunSummary): Preview {
  const def = defOf("watch-run");
  const queued = ctx.scheduler.isQueued(run.runId);
  const now = queued ? "waits in the queue" : run.status === "waiting" ? "waits for approval" : "is running";
  return {
    action: def.id,
    title: def.title,
    about: { kind: "run", id: run.runId },
    now: `The run ${run.runId} ${now}.`,
    changes: "Ask Foundry writes in this conversation how the run ends. The run itself is not changed.",
    impact: def.effect,
    impactLevel: def.impact,
    undo: "Delete the conversation to stop watching. The watch also ends by itself after 24 hours.",
    undoable: def.undoable,
    who: WATCH_WHO,
  };
}

/** The preview of a watch. The token does not depend on the state of the run: a run that works changes all the time. */
export function prepareWatch(ctx: ApiContext, user: User, conversation: string, body: unknown, deps: ActionDeps): { token?: string; expiresAt?: string; preview: Preview } {
  const fresh = checkSwitches(ctx, asAsker(user), deps);
  const parsed = PrepareBody.safeParse(body);
  if (!parsed.success) throw bad();
  const { message, index, step, text, shown } = parsed.data;
  if (step !== undefined || text !== undefined || shown !== undefined) throw bad();
  const proposed = replyAction(user.id, conversation, message, index);
  if (proposed.id !== "watch-run" || proposed.about.kind !== "run") throw new ActionRefused("not-found", 404, "no such action in this answer");
  checkRole(defOf(proposed.id), fresh);
  const run = watchable(ctx, fresh, proposed.about.id);
  const { token, expiresAt } = (deps.grants ?? grantsOf(ctx)).issue({ owner: user.id, conversation, message, index, action: proposed.id, about: { ...proposed.about }, version: "watch" });
  return { token, expiresAt: new Date(expiresAt).toISOString(), preview: previewOf(ctx, run) };
}

/** Starts the watch. A run that ended since the preview is watched too: its result is told at the next look. */
export async function confirmWatch(ctx: ApiContext, user: User, conversation: string, readBody: () => Promise<unknown>, deps: ActionDeps): Promise<{ outcome: Outcome; stored: boolean }> {
  const grants = deps.grants ?? grantsOf(ctx);
  const auditLine = auditOf(ctx, user, conversation, deps);
  let runId: string | undefined;
  let grant: Grant;
  let run: RunSummary;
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
    if (step !== undefined || text !== undefined) throw bad();
    const bind: GrantBinding = { owner: user.id, conversation, message, index };
    const peeked = grants.peek(token);
    const unusable = () => new ActionRefused("token", 409, "this confirmation does not work: it was used, has expired or was dropped; ask for a new preview");
    if (!peeked) throw unusable();
    if (!sameBinding(peeked, bind) || peeked.about.kind !== "run") {
      grants.take(token, bind); // burns it
      throw new ActionRefused("token", 409, "this confirmation does not fit this action; ask for a new preview");
    }
    runId = peeked.about.id;
    const taken = grants.take(token, bind);
    if (!taken.ok) throw unusable();
    grant = taken.grant;
    const proposed = replyAction(user.id, conversation, message, index);
    if (proposed.id !== grant.action || !sameAbout(proposed.about, grant.about)) throw new ActionRefused("token", 409, "this confirmation does not fit this action; ask for a new preview");
    const fresh = checkSwitches(ctx, asAsker(user), deps);
    checkRole(defOf(grant.action), fresh);
    if (!maySee(ctx, fresh, runId)) throw notFound();
    const found = look(ctx, runId).run;
    if (!found) throw notFound();
    run = found;
    addWatch(user.id, conversation, { run: runId, message }, deps.now ? { now: deps.now } : {});
  } catch (e) {
    const refused = e instanceof ActionRefused ? e : e instanceof HelpError ? (e.code === "limit" ? new ActionRefused("limit", 409, e.message) : refusalOf(e)) : undefined;
    auditLine("failed", `watch-run${runId ? `; run ${runId}` : ""}; refused: ${refused?.code ?? "error"}`);
    throw refused ?? e;
  }
  const id = (grant.about as RunAbout).id;
  const seen: Seen = (SEEN as readonly string[]).includes(run.status) ? (run.status as Seen) : "unknown";
  const outcome: Outcome = OutcomeSchema.parse({
    action: "watch-run",
    about: { ...grant.about },
    result: "done",
    words: `Ask Foundry watches the run ${id}. The result comes in this conversation.`,
    recovery: "The watch ends when the run ends, or after 24 hours.",
    seen,
    at: (deps.now ?? (() => new Date()))().toISOString(),
  });
  let stored = true;
  try {
    addOutcome(user.id, conversation, grant.message, outcome);
  } catch {
    stored = false;
    ctx.diagLog?.("help: an outcome could not be stored");
  }
  if (!auditLine("ok", `watch-run; run ${id}; done`)) stored = false;
  return { outcome, stored };
}

// ---- looking at the watched runs --------------------------------------------------------------------

export interface WatchDeps {
  turns: () => Pick<HelpTurns, "ask">;
  /** The local address, used when server.public_url is not set. */
  baseUrl?: string;
  now?: () => Date;
  /** Sends a push through the channels of the server; tests replace it. */
  send?: (n: Notice, cfg: Config["notify"]) => Promise<boolean | void>;
  /** Whether pushes go out at all. Default: not with FACTORY_NO_NOTIFY=1. */
  push?: boolean;
}

interface Push {
  notice: Notice;
  runId: string;
  ref: string;
}

/**
 * Looks at the watched runs: tells a conversation how its run ended, pushes the same sentence, and starts the
 * investigation of a failed run within the limits of every question. The account is read at every look: a blocked or
 * removed one is told nothing, and a run that is no longer the account's own is dropped without a word.
 */
export class RunWatches {
  private timer?: NodeJS.Timeout;
  /** Pushes held back by the quiet hours. In memory: the conversation has the message either way. */
  private held: Push[] = [];
  private told = false;
  /** True while a look waits for the access decider. */
  private asking = false;

  constructor(
    private readonly ctx: ApiContext,
    private readonly deps: WatchDeps,
  ) {}

  start(everyMs = WATCH_EVERY_MS, off: () => boolean = () => false): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (!off()) void this.checkAsking(off);
    }, everyMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private get now(): Date {
    return (this.deps.now ?? (() => new Date()))();
  }

  /**
   * One look after the access decider (#1710) was asked about every watched run. A run it gave no answer for is left for the next
   * look: a watch is dropped for a deny only, not because the company's system could not be asked. Never throws.
   */
  async checkAsking(off: () => boolean = () => false): Promise<void> {
    if (!needsAccessAnswer()) return this.check();
    if (this.asking) return;
    this.asking = true;
    try {
      await ownAccessScope(async () => {
        const skip = new Set<string>();
        for (const { owner, watch } of listWatches({ now: () => this.now })) {
          const user = this.accountOf(owner);
          if (user && !(await settleAccess(() => maySee(this.ctx, user, watch.run)))) skip.add(`${owner}|${watch.run}`);
        }
        if (!off()) this.check(skip);
      });
    } catch {
      if (!this.told) this.ctx.diagLog?.("help: the watched runs could not be read");
      this.told = true;
    } finally {
      this.asking = false;
    }
  }

  private accountOf(owner: string): User | undefined {
    const stored = getUser(owner);
    return stored ? currentAccount({ id: owner, role: stored.role === "admin" ? "admin" : "user" }) : undefined;
  }

  /** One look. Never throws; a problem that stays is logged once. `skip` holds the watches (`owner|run`) that are not looked at now. */
  check(skip?: ReadonlySet<string>): void {
    try {
      for (const w of listWatches({ now: () => this.now })) {
        if (skip?.has(`${w.owner}|${w.watch.run}`)) continue;
        try {
          this.one(w.owner, w.conversation, w.watch);
        } catch (e) {
          this.ctx.diagLog?.(`help: a watched run could not be looked at (${e instanceof Error ? e.name : "error"})`);
        }
      }
      this.flush();
      this.told = false;
    } catch {
      if (!this.told) this.ctx.diagLog?.("help: the watched runs could not be read");
      this.told = true;
    }
  }

  private one(owner: string, conversation: string, watch: Watch): void {
    const user = this.accountOf(owner);
    const opts = { now: () => this.now };
    if (!user) return dropWatch(conversation, watch, opts);
    const late = this.now.getTime() - Date.parse(watch.since) >= WATCH_MS;
    if (watch.report) {
      if (late || !maySee(this.ctx, user, watch.run)) return dropWatch(conversation, watch, opts);
      return this.investigate(user, conversation, watch);
    }
    const { ok, run } = look(this.ctx, watch.run);
    if (ok && !run) return void this.report(user, conversation, watch, { run: watch.run, result: "missing" }, false);
    if (run && !maySee(this.ctx, user, watch.run)) return dropWatch(conversation, watch, opts);
    if (!run || goesOn(this.ctx, run)) {
      if (late) this.report(user, conversation, watch, { run: watch.run, result: "expired" }, false);
      return;
    }
    const result = run.status as Watched["result"];
    const at = run.state?.next ?? run.history?.[run.history.length - 1]?.id;
    const step = (result === "failed" || result === "stopped") && isStepId(at) ? at : undefined;
    const failed = result === "failed";
    if (this.report(user, conversation, watch, { run: watch.run, result, ...(step ? { step } : {}) }, failed) && failed) this.investigate(user, conversation, { ...watch, report: true });
  }

  /** Writes the result and pushes it. False when it was not written (a reply is being written, or the watch is gone). */
  private report(user: User, conversation: string, watch: Watch, watched: Watched, keep: boolean): boolean {
    const done = reportWatch(conversation, watch, watched, keep, { now: () => this.now });
    if (!done) return false;
    this.push(user, conversation, watch, watched);
    return done.added;
  }

  /** Asks why the run failed, as a question of the account: every switch and limit of a question applies. */
  private investigate(user: User, conversation: string, watch: Watch): void {
    const asker: Asker = { id: user.id, role: user.role === "admin" ? "admin" : "user", ...(viewOf(user) === "simple" ? { simple: true } : {}) };
    const opts = { now: () => this.now };
    let why: string;
    try {
      const turn = this.deps.turns().ask(asker, { conversation, question: investigationQuestion(watch.run), context: { page: `#/runs/${watch.run}`, kind: "run", id: watch.run } });
      dropWatch(conversation, watch, opts);
      try {
        writeAudit(user.id, { action: "help-ask", result: "ok", target: `conversation ${conversation}`, detail: `watch; turn ${turn.reply.id}; try 1` }, 0);
      } catch {
        this.ctx.diagLog?.("help: audit.jsonl not written (help-ask)");
      }
      return;
    } catch (e) {
      // busy: another question is being answered; the next look tries again
      if ((e instanceof TurnRefused && (e.code === "busy" || e.code === "queue-full")) || (e instanceof HelpError && e.code === "busy")) return;
      if (e instanceof TurnRefused) why = REFUSAL_WORDS[e.code];
      else if (e instanceof HelpError) why = `${e.message.charAt(0).toUpperCase()}${e.message.slice(1)}.`;
      else throw e;
    }
    reportWatch(conversation, watch, { run: watch.run, result: "no-investigation", why: why.slice(0, 300) }, false, opts);
  }

  /** The channels of the server (macOS, Slack, the notices for programs) belong to its administrators: only their watches go there. */
  private push(user: User, conversation: string, watch: Watch, watched: Watched): void {
    if (user.role !== "admin" || !(this.deps.push ?? process.env.FACTORY_NO_NOTIFY !== "1")) return;
    const base = appBase(this.ctx.config().server.public_url) ?? this.deps.baseUrl;
    this.held.push({
      runId: watch.run,
      ref: refOf(`watch|${conversation}|${watch.run}|${watch.since}`),
      notice: { title: "Foundry · watched run", message: watchText(watched), ...(base ? { url: `${base}/#/runs/${watch.run}` } : {}) },
    });
  }

  private flush(): void {
    const cfg = this.ctx.config().notify;
    if (!this.held.length || inQuietHours(cfg.quiet_hours, this.now)) return;
    for (const p of this.held.splice(0)) {
      this.ctx.notices?.record([{ kind: "watch", title: p.notice.title, text: p.notice.message, runId: p.runId, ...(p.notice.url ? { link: p.notice.url } : {}), ref: p.ref }]);
      if (hasChannel(cfg) || this.deps.send) void (this.deps.send ?? deliver)(p.notice, cfg);
    }
  }
}
