import { MONITOR_ACTOR, appendAuditLocked, snapshotAudit, tailAuditLocked, writeAudit, type ActionAuditEvent, type AuditRecord, type AuditSnapshot } from "../auth/audit.js";
import { withAuthLock } from "../auth/store.js";
import { firstAdmin, getUser, type User } from "../auth/users.js";
import type { Target } from "../agents/targets.js";
import type { Config } from "../config.js";
import type { RunBrief, RunSummary } from "../engine/state.js";
import { guardedLine, type GuardOptions } from "../help/guard.js";
import { investigate } from "../help/investigate.js";
import { cleanAnswer, healPrompt, healQuestion, type CleanAnswer, type HealRuleNote } from "../help/self-heal-answer.js";
import { ALONE_FLOWS, healActOn, healFingerprint, healTarget, previousStoryRun, selfHealOn, shouldLookInto, type HealFailure, type RuleFailure } from "../help/self-heal-runs.js";
import { markLogged, owedRepairs, readActs, recoverActs } from "../help/self-heal-acts.js";
import { HEAL_WORDS, claimHeal, finishHeal, healAttemptId, healKey, healSpentToday, isKnown, markAuditedLocked, noteHealSpend, readStore, setSince, settleRunning, type DayCost, type HealEntry, type HealOutcome } from "../help/self-heal.js";
import { dayOf, spentToday } from "../help/store.js";
import type { ToolResult, ToolRunner } from "../help/tools.js";
import { FLOOR_USD, SPEND_NOT_STORED, callCap, classifyFailure, helpModelCall, jsonOf, prepareTurn, questionCostInFlight, retryQuestionUsage, type Asker } from "../help/turn.js";
import { recordRepair, repairRecorded, type RepairInput } from "../monitor/repair-log.js";
import type { ClaudeRunOptions, ClaudeRunResult } from "../steps/claude.js";
import { ownAccessScope } from "./access-scope.js";
import { stepsBefore } from "./help-actions.js";
import { actOnHeal, type HealActDeps, type HealActed } from "./help-self-heal-act.js";
import { helpTools } from "./help-tools.js";
import type { ApiContext } from "./server.js";
import { hidePaths } from "./user-view.js";

/**
 * Looks into failed story runs that no rule explains, by itself (`help.self_heal`): once per failure, within limits of
 * one run and of one day, with Ask Foundry's read-only loop and an administrator's permission checks, fenced to the run
 * and its story. It asks the owner a question (the status comment and the run's record), or, with acting alone on,
 * carries out one safe repair (`help-self-heal-act.ts`).
 */

/** How often the server looks for a failure to investigate, in ms. */
export const HEAL_EVERY_MS = 60_000;
/** The most runs read in full in one look. */
const LOADS_PER_TICK = 20;
const NOT_HERE = "This look-up is not available here.";

// the pure checks moved to help/self-heal-runs.ts (the record builder needs them); the old names stay
export { selfHealOn, shouldLookInto };

const RUN_LOOKUPS: readonly string[] = ["show_run", "step_log", "failing_tests", "workspace_status", "workspace_diff", "workspace_log", "read_file"];

/**
 * The look-ups of an investigation reach only the failed run and its own story: the question may be written on a public
 * issue, so no other run's or issue's text may be read into it.
 */
export function scopedTools(run: Pick<RunSummary, "runId" | "vars">, tools: ToolRunner): ToolRunner {
  const { github_repo: repo, issue } = run.vars ?? {};
  const storyOf = (args: { repo?: unknown; number?: unknown; issue?: unknown }): boolean => !!repo && !!issue && args.repo === repo && (args.number ?? args.issue) === Number(issue);
  return async (asker, call) => {
    const args = call.args as { id?: unknown; repo?: unknown; number?: unknown; issue?: unknown; branch?: unknown };
    let own = false;
    if (RUN_LOOKUPS.includes(call.tool)) own = args.id === run.runId;
    // `issue` names its number as "number"; `issue_pulls` only by "issue" (never a branch: another branch is another work)
    else if (call.tool === "issue") own = storyOf({ repo: args.repo, number: args.number });
    else if (call.tool === "issue_pulls") own = args.branch === undefined && storyOf({ repo: args.repo, issue: args.issue });
    else own = call.tool === "github_status";
    return own ? tools(asker, call) : { note: NOT_HERE, sources: [] };
  };
}

/** What the rule said and what was already tried, as guarded lines for the prompt (the previous run is only named). */
function ruleNote(f: RuleFailure, guard: GuardOptions): HealRuleNote {
  const { what, why, todo } = f.rule;
  const tried = f.tried.where === "run" ? "The same step failed with the same error earlier in this run, and the run was gone on with." : `The same step failed with the same error in the story's previous run ${f.tried.run}.`;
  return { rule: guardedLine(`${what}, because ${why}. The rule's repair: ${todo}`, guard, 300), tried: guardedLine(tried, guard, 200) };
}

/** The promise, or a rejection as soon as the signal is aborted. */
function raced<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let stop = () => {};
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(new Error("the time of the investigation is used up"));
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
  return Promise.race([work, aborted]).finally(() => signal.removeEventListener("abort", stop));
}

export interface SelfHealDeps {
  now?: () => Date;
  claudeBin?: string;
  /** The model call; tests replace it. */
  run?: (o: ClaudeRunOptions) => Promise<ClaudeRunResult>;
  tools?: ToolRunner;
  /** Which runs are story work; tests replace it. */
  flows?: (run: RunSummary) => boolean;
  audit?: typeof writeAudit;
  /** Writes the audit line of an investigation, inside the lock; tests replace it. */
  auditLocked?: typeof appendAuditLocked;
  /** Parts of the action checks tests replace. */
  actions?: HealActDeps["actions"];
}

/** The account whose permission checks the look-ups use: the run's owner when an active administrator, else the first one. */
function adminFor(ctx: ApiContext, runId: string): Asker | undefined {
  const active = (u: User | undefined) => (u && u.role === "admin" && u.status === "active" ? u : undefined);
  const owner = ctx.scheduler.ownerOf(runId);
  const user = active(owner ? getUser(owner) : undefined) ?? active(firstAdmin());
  return user ? { id: user.id, role: "admin" } : undefined;
}

type FinishedEntry = HealEntry & { result: Exclude<HealEntry["result"], "running"> };

const owedEntries = (): FinishedEntry[] => readStore().entries.filter((e): e is FinishedEntry => e.result !== "running" && !e.audited);

/** The audit line of a finished entry, without its attempt id. */
function auditEvent(e: FinishedEntry, acts: ReturnType<typeof readActs>): ActionAuditEvent & { detail: string } {
  const result = e.result === "failed" || e.result === "daily-limit" ? "failed" : "ok";
  const act = acts.find((a) => a.key === e.key && a.result !== "started");
  const acted = act ? `; acted alone; ${act.name} ${act.result}` : "";
  return { action: "help-ask", result, target: `run ${e.run}`, detail: `self-heal; ${HEAL_WORDS[e.result]}${acted}; cost $${e.costUsd.toFixed(3)}` };
}

const withAttempt = (e: FinishedEntry, detail: string): string => `${detail}; attempt ${healAttemptId(e)}`;

/**
 * The keys of the entries whose line is already in audit.jsonl. A line without an attempt id (written by an older
 * version) counts when it says the same and is not older than the entry; one line counts for one entry.
 */
function linesWritten(owed: readonly FinishedEntry[], acts: ReturnType<typeof readActs>, lines: readonly AuditRecord[]): string[] {
  const records: (AuditRecord | undefined)[] = [...lines];
  return owed
    .filter((e) => {
      const event = auditEvent(e, acts);
      const full = withAttempt(e, event.detail);
      const at = records.findIndex((r) => r !== undefined && r.target === event.target && (r.detail === full || (r.detail === event.detail && r.time >= e.at)));
      if (at < 0) return false;
      records[at] = undefined;
      return true;
    })
    .map((e) => e.key);
}

export class SelfHeal {
  private timer?: NodeJS.Timeout;
  private busy = false;
  private stopped = false;
  private abort?: AbortController;
  /** Runs that need no other look (`runId|finishedAt`). In memory: after a restart the stored keys say the same. */
  private readonly seen = new Set<string>();
  /** Runs that could not be taken now: they go last, so they never keep the others waiting. */
  private readonly later = new Set<string>();
  /** The problems already logged: a problem that stays is logged once. */
  private readonly told = new Set<string>();
  private problem = false;
  /** Finished investigations whose result is not stored yet, by key: written again at every look until it works. */
  private readonly unsaved = new Map<string, HealOutcome>();
  /** What came of actions and is not stored yet. */
  private readonly unsettled = new Set<HealActed>();
  /** The server start, or the last look that saw the switch off: where the first `since` begins. */
  private watchFrom?: Date;
  /** audit.jsonl as read before the lock, to be reconciled under it before the first append (and after a failed one). */
  private scan?: AuditSnapshot;
  /** Whether the lines of owed entries must be looked for before anything is appended. */
  private scanOwed = true;
  /** Entries whose audit line is written and that are not yet marked. */
  private readonly written = new Set<string>();

  constructor(
    private readonly ctx: ApiContext,
    private readonly deps: SelfHealDeps = {},
  ) {}

  start(everyMs = HEAL_EVERY_MS, off: () => boolean = () => false): void {
    if (this.timer) return;
    this.stopped = false;
    this.watchFrom ??= this.now;
    this.timer = setInterval(() => {
      if (!off()) void this.check();
    }, everyMs);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.abort?.abort();
  }

  private get now(): Date {
    return (this.deps.now ?? (() => new Date()))();
  }

  private log(words: string): void {
    this.problem = true;
    if (this.told.has(words)) return;
    this.told.add(words);
    this.ctx.diagLog?.(`help: ${words}`);
  }

  /** One look, with at most one investigation. Never throws. */
  async check(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.problem = false;
    try {
      // the checks of one look use their own answers of the access decider (#1710)
      await ownAccessScope(() => this.tick());
      if (!this.problem) this.told.clear();
    } catch {
      this.log("self-healing could not look at the failed runs");
    } finally {
      this.busy = false;
    }
  }

  /** Stores the finished results. Throws when the file cannot be written; what is left is tried again later. */
  private save(): void {
    for (const acted of this.unsettled) {
      acted.settle();
      this.unsettled.delete(acted);
    }
    for (const [key, outcome] of this.unsaved) {
      finishHeal(key, outcome);
      this.unsaved.delete(key);
    }
  }

  private async tick(): Promise<void> {
    // first: a result that could not be stored must not be taken for an entry that was left behind
    this.save();
    retryQuestionUsage();
    // only one investigation runs at a time, so an entry that still says "running" was left behind
    if (readStore().entries.some((e) => e.result === "running")) settleRunning(this.now, this.ctx.config().help.self_heal.max_seconds * 1000);
    // the same for an action that was started: it is not known what came of it, and it is never repeated
    this.deliverRepairs(true);
    await this.deliver();
    const config = this.ctx.config();
    const since = readStore().since;
    if (!config.help.self_heal.enabled) {
      this.watchFrom = this.now;
      if (since !== undefined) setSince(undefined);
      this.seen.clear();
      this.later.clear();
      return;
    }
    // a late first look loses nothing; with neither a start nor an off seen, one look early
    const from = since ?? (this.watchFrom ?? new Date(this.now.getTime() - HEAL_EVERY_MS)).toISOString();
    if (since === undefined) setSince(from);
    if (!selfHealOn(config)) return;
    const found = healTarget(config);
    if ("problem" in found) return this.log("self-healing has no model that can investigate");

    const actOn = healActOn(config);
    // acting alone is part of the key: a run examined with it off is examined again when it is switched on
    const keyOf = (b: RunBrief) => `${b.runId}|${b.finishedAt}|${actOn}`;
    const waiting = this.ctx.scheduler
      .briefs()
      .filter((b) => b.status === "failed" && !b.archived && ALONE_FLOWS.includes(b.flow) && (b.finishedAt ?? "") >= from && !this.seen.has(keyOf(b)))
      .sort((a, b) => Number(this.later.has(keyOf(a))) - Number(this.later.has(keyOf(b))) || ((a.finishedAt ?? "") < (b.finishedAt ?? "") ? -1 : 1));
    for (const brief of waiting.slice(0, LOADS_PER_TICK)) {
      if (this.stopped) return;
      const seen = keyOf(brief);
      let run: RunSummary | undefined;
      try {
        run = this.ctx.scheduler.get(brief.dirName);
      } catch {
        run = undefined;
      }
      // it may still change: looked at again, after the others
      if (!run || run.waiting || run.heldContent || this.ctx.scheduler.isQueued(run.runId) || this.ctx.scheduler.isActive(run.runId)) {
        this.later.add(seen);
        continue;
      }
      const failure = shouldLookInto(run, this.deps.flows, { actOn, previous: actOn ? previousStoryRun(this.ctx.scheduler, run) : undefined });
      if (!failure || isKnown(readStore(), healKey(run.runId, failure.step, failure.kind))) {
        this.seen.add(seen);
        continue;
      }
      const asker = adminFor(this.ctx, run.runId);
      if (!asker) return this.log("self-healing has no active administrator to look things up as");
      const { per_run_usd: perRunUsd, per_day_usd: perDayUsd } = config.help.self_heal;
      const daily = config.cost_limits && !found.target.free ? config.help.daily_budget_usd : undefined;
      // questions that run now leave nothing: the failure waits for a later look
      const held = questionCostInFlight(this.now);
      if (daily !== undefined && held > 0 && daily - spentToday({ now: () => this.now }) - healSpentToday(readStore().entries, this.now) - held < FLOOR_USD) return;
      const claim = claimHeal(
        { run: run.runId, step: failure.step, fingerprint: healFingerprint(run.flow, failure), ...(failure.kind ? { kind: failure.kind } : {}) },
        { perRunUsd, perDayUsd, ...(daily !== undefined ? { helpLeftUsd: daily - spentToday({ now: () => this.now }) } : {}) },
        this.now,
      );
      if (claim === "full") return this.log("the record of self-healing is full: nothing more is looked into");
      this.seen.add(seen);
      if (claim === "go") {
        await this.investigateOne(run, failure, asker, found.target, config);
        return;
      }
      await this.deliver();
    }
  }

  /** Investigates a claimed failure and stores the result. */
  private async investigateOne(run: RunSummary, failure: HealFailure, asker: Asker, target: Target, config: Config): Promise<void> {
    const key = healKey(run.runId, failure.step, failure.kind);
    const steps = stepsBefore(run, failure.step);
    const limits = config.help.self_heal;
    const abort = (this.abort = new AbortController());
    const timer = setTimeout(() => abort.abort(), limits.max_seconds * 1000);
    timer.unref();
    let spent = 0;
    let unknown = false;
    const days = new Map<string, number>();
    const addDay = (day: string, usd: number) => days.set(day, (days.get(day) ?? 0) + usd);
    const list = (): DayCost[] => [...days].map(([day, usd]) => ({ day, usd })).sort((a, b) => (a.day < b.day ? -1 : 1));
    let outcome: Omit<HealOutcome, "costUsd" | "days"> = { result: "failed" };
    let answer: CleanAnswer | undefined;
    try {
      const guard: GuardOptions = { patterns: config.help.sensitive_patterns ?? [] };
      const scoped = scopedTools(run, this.deps.tools ?? helpTools(this.ctx));
      const tools: ToolRunner = (a, call): Promise<ToolResult> => raced(scoped(a, call), abort.signal);
      const first = await tools(asker, { tool: "show_run", args: { id: run.runId } });
      const data = {
        run: run.runId,
        flow: guardedLine(run.flow, guard, 100),
        step: guardedLine(failure.step, guard, 100),
        error: guardedLine(hidePaths(failure.line, run), guard, 200),
        ...(run.vars?.github_repo ? { repository: guardedLine(run.vars.github_repo, guard, 200) } : {}),
        ...(run.vars?.issue ? { issue: guardedLine(run.vars.issue, guard, 20) } : {}),
      };
      const note = failure.kind === "rule" ? ruleNote(failure, guard) : undefined;
      // the loop keeps a third of the time, at most, for its last call
      const perCall = Math.min(config.help.timeout_seconds, Math.floor(limits.max_seconds / 3));
      const loop: Config = {
        ...config,
        help: { ...config.help, timeout_seconds: perCall, investigate: { enabled: true, max_rounds: limits.max_rounds, max_seconds: limits.max_seconds - perCall, max_cost_usd: limits.per_run_usd } },
      };
      const end = await investigate({
        config: loop,
        target,
        asker,
        base: first.sources,
        guard,
        floorUsd: FLOOR_USD,
        prepare: (sources) => prepareTurn({ owner: asker.id, role: "admin", question: "Why did this run fail?", history: [] }, sources, guard, null),
        prompt: (ready, lookups) => healPrompt(data, ready, lookups, healActOn(this.ctx.config()), steps, note),
        call: async (prompt, caps) => {
          // what the call may cost is stored before it is made: questions see it, and no call is made unrecorded
          if (!target.free) {
            try {
              noteHealSpend(key, list(), caps.maxBudgetUsd ?? 0);
            } catch {
              this.log("the spending of an investigation could not be stored");
              return { ok: false, output: "", error: SPEND_NOT_STORED };
            }
          }
          const r = await helpModelCall({ config, target, prompt, caps, signal: abort.signal, claudeBin: this.deps.claudeBin, run: this.deps.run });
          if (!target.free) {
            const ended = dayOf(this.now);
            if (typeof r.costUsd === "number" && Number.isFinite(r.costUsd)) {
              spent += Math.max(0, r.costUsd);
              addDay(ended, Math.max(0, r.costUsd));
            } else if (!unknown) {
              // what is not known may be the rest of the reservation, spent on the day this call ended
              unknown = true;
              addDay(ended, Math.max(0, limits.per_run_usd - spent));
            }
            try {
              noteHealSpend(key, list());
            } catch {
              // what is stored stays the higher amount of before the call
              this.log("the spending of an investigation could not be stored");
            }
          }
          return r;
        },
        cap: () => {
          if (target.free) return undefined;
          // a cost that is not known may be all of it
          if (unknown) return 0;
          const others = healSpentToday(readStore().entries, this.now, key);
          // of the shared day only what was spent on it; the limit of this investigation counts all of it
          const shared = callCap(config, target, { unrecorded: 0, heal: others + (days.get(dayOf(this.now)) ?? 0) }, { now: () => this.now });
          return Math.min(shared ?? Infinity, limits.per_run_usd - spent);
        },
        tools,
        jsonOf,
        classify: classifyFailure,
        now: () => this.now.getTime(),
        stopped: () => abort.signal.aborted,
        paused: () => !selfHealOn(this.ctx.config()),
        log: (m) => this.ctx.diagLog?.(m),
      });
      answer = end.kind === "reply" ? cleanAnswer(end.raw, guard, (t) => hidePaths(t, run), steps) : undefined;
    } catch {
      this.log("an investigation of a failed run could not be done");
    } finally {
      clearTimeout(timer);
      this.abort = undefined;
    }
    const costUsd = target.free ? 0 : unknown || abort.signal.aborted ? Math.max(limits.per_run_usd, spent) : spent;
    // what is charged on top of the calls (the time was used up) counts on the day the investigation ended
    const extra = costUsd - list().reduce((n, d) => n + d.usd, 0);
    if (extra > 1e-9) addDay(dayOf(this.now), extra);
    if (answer) {
      const { now, flows, audit, actions } = this.deps;
      const acted = this.stopped ? undefined : await actOnHeal(this.ctx, { run, key, step: failure.step, kind: failure.kind, answer, account: asker }, { now, flows, audit, actions });
      if (acted) this.unsettled.add(acted);
      // an action that may have changed something is told by its own record; otherwise the owner is asked
      const question = !acted || acted.result === "refused" ? healQuestion(failure.step, answer) : undefined;
      outcome = { result: question ? "asked" : "nothing-found", cause: answer.cause, confirmed: answer.confirmed, ...(question ? { question } : {}) };
    }
    this.unsaved.set(key, { ...outcome, costUsd, ...(days.size ? { days: list() } : {}) });
    this.save();
    this.deliverRepairs();
    await this.deliver();
  }

  /**
   * Writes the repair lines that are still owed, after closing actions a stopped server left open (`recover`). A problem
   * here is logged and never keeps failures from being looked into: without the record of actions nothing is done.
   */
  private deliverRepairs(recover = false): void {
    try {
      if (recover) recoverActs();
      for (const act of owedRepairs()) {
        const line: RepairInput = {
          repair: "self-heal-action",
          what: act.repair.what,
          where: act.repair.where,
          result: act.result === "done" || act.result === "queued" ? "done" : "failed",
          key: `self-heal|${act.key}`,
          subject: act.repair.subject,
        };
        const now = this.now;
        recordRepair(line, { now });
        if (!repairRecorded(line)) return this.log("monitor-repairs.jsonl not written (self-heal-action)");
        markLogged(act.key);
      }
    } catch {
      this.log("the record of actions of self-healing cannot be read or written");
    }
  }

  /**
   * Writes the audit lines that are still owed, each once: the line and its mark are written under one lock, and a line
   * that is already there is only marked. One that cannot be written is tried again at a later look.
   */
  private async deliver(): Promise<void> {
    if (!owedEntries().length) return;
    // the log is read before the lock is taken: a large file must not hold the lock or the event loop
    if (this.scanOwed && !this.scan) {
      try {
        this.scan = await snapshotAudit((r) => r.by === MONITOR_ACTOR && r.action === "help-ask");
      } catch {
        return this.log("audit.jsonl not written (help-ask)");
      }
    }
    let appendFailed = false;
    let markFailed = false;
    try {
      withAuthLock(() => {
        const owed = owedEntries();
        if (!owed.length) return;
        const acts = readActs();
        if (this.scanOwed) {
          // the lines written since the snapshot are read under the lock; a log that changed meanwhile is read again later
          const snap = this.scan;
          this.scan = undefined;
          const tail = snap && tailAuditLocked(snap, (r) => r.by === MONITOR_ACTOR && r.action === "help-ask");
          if (!snap || !tail) return;
          for (const key of linesWritten(owed, acts, [...snap.records, ...tail])) this.written.add(key);
          this.scanOwed = false;
        }
        for (const e of owed) {
          if (this.written.has(e.key)) continue;
          const event = auditEvent(e, acts);
          try {
            (this.deps.auditLocked ?? appendAuditLocked)(MONITOR_ACTOR, { ...event, detail: withAttempt(e, event.detail) });
          } catch {
            // the line may be in the file all the same: it is looked for again, before the next append
            this.scanOwed = true;
            appendFailed = true;
            break;
          }
          this.written.add(e.key);
        }
        const marked = owed.map((e) => e.key).filter((k) => this.written.has(k));
        try {
          markAuditedLocked(marked);
          for (const key of marked) this.written.delete(key);
        } catch {
          markFailed = true;
        }
      }, 0);
    } catch {
      appendFailed = true;
    }
    if (appendFailed) this.log("audit.jsonl not written (help-ask)");
    if (markFailed) this.log("the record of self-healing cannot be written");
  }
}
