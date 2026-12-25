import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isOtherInstallPaused, isRetired } from "../data/install.js";
import { factoryHome } from "../home.js";
import { checkStoryState, fileCheckStory, type CheckStoryState } from "../monitor/send-back-story.js";
import { computeOutcomes, ROUND_CAUSE_LABELS, type OutcomeWindow } from "../outcomes.js";
import { mondayOf, reportDue } from "../reliability/week-report.js";
import {
  causeRounds, DEFER_MAX_DAYS, evidenceGaps, isOpen, judge, lookDue, parseProposals, PROPOSALS_FILE, proposalsContent, REVIEW_DAYS, reviewDue, reviewRepos, RULE_WAIT_DAYS, ruleDue, stateDue, weeklyProposal, windowRounds,
  type ParsedProposals, type Proposal, type ProposalsFile, type StartRounds, type StoryLink, type WindowRounds,
} from "../send-back-proposals.js";
import { lookupRule, parseSeen, parseSubmission, REQUEST_FILE, ruleFileContent, RULES_DIR, SEEN_PREFIX, SUBMITTED_PREFIX, type RuleAsk, type RuleFacts } from "../send-back-rules.js";
import { storeFor } from "../stories/store.js";
import { slimRow } from "./api-runs.js";
import { factsCacheOf, loadWithFacts, narrowBriefs, visibleBriefs } from "./api-outcomes.js";
import { WEEK_CHECK_MS } from "./week-report-service.js";
import type { ApiContext } from "./server.js";

// Right first time, part 8 (#1760): once a week the top send-back cause of measure 1 gets one proposal, and 14 days after it took
// effect its rounds per story are compared before and after. The numbers come from `computeOutcomes()`, nothing else counts rounds.

const DAY_MS = 86_400_000;
const CALL_TIMEOUT_MS = 60_000;
const STOP_WAIT_MS = 20_000;
const dataDir = (): string => process.env.FACTORY_HOME ?? factoryHome();
const proposalsPath = (): string => join(dataDir(), PROPOSALS_FILE);

/** A retired install (#1044) is read-only, and one that another install took over waits: neither files stories or writes the proposals. */
export const installOff = (): boolean => isRetired(dataDir()) || isOtherInstallPaused(dataDir());

export interface SendBackStories {
  file(p: Proposal): Promise<StoryLink>;
  state(story: StoryLink): Promise<CheckStoryState>;
}

export interface SendBackDeps {
  read(): ParsedProposals;
  save(f: ProposalsFile): void;
  rounds(from: Date, to: Date): Promise<WindowRounds>;
  /** Undefined without `monitor.report_to`: no check proposal is made. */
  stories?: SendBackStories;
  /** The handshake with part 4: the rule proposals that wait, and what part 4 submitted and saw. */
  rules?: { ask(waiting: RuleAsk[]): void; facts(): RuleFacts };
  log(line: string): void;
  stopped(): boolean;
  /** False while the start was looked for a short time ago and found no story run. Default: true. */
  startDue?(): boolean;
}

const errorLine = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 200);

/**
 * One look at the proposals. Does nothing (and loads no run) unless something is due. A damaged file is left as it is: no write, no proposal, no story.
 * A rule proposal takes effect on the day the line part 4 submitted for it is on develop (`rules`); a check proposal when its story is completed.
 */
export async function sendBackTick(d: SendBackDeps, now: Date): Promise<void> {
  const parsed = d.read();
  if (parsed.status === "unreadable") {
    d.log(`send-back proposals: the data file cannot be read (${parsed.reason}); nothing is proposed until it is repaired or removed`);
    return;
  }
  const file: ProposalsFile = parsed.status === "ok" ? parsed.file : { version: 1, proposals: [] };
  const commit = (): boolean => {
    if (d.stopped()) return false;
    d.save(file);
    return true;
  };
  const step = async (what: string, fn: () => Promise<void>): Promise<void> => {
    if (d.stopped()) return;
    try {
      await fn();
    } catch (e) {
      d.log(`send-back proposals: ${what} failed: ${errorLine(e)}`);
    }
  };
  const iso = (ms: number): string => new Date(ms).toISOString();
  const lastTwoWeeks = new Map<number, Promise<WindowRounds>>();
  const recent = (): Promise<WindowRounds> => {
    const key = now.getTime();
    let r = lastTwoWeeks.get(key);
    if (!r) {
      r = d.rounds(new Date(key - REVIEW_DAYS * DAY_MS), now);
      lastTwoWeeks.set(key, r);
    }
    return r;
  };

  // 1. the start: the first full 14 days of run history, saved once. A window that starts before the oldest run is not a baseline:
  // it stays pending until the history covers it.
  if (!file.start && (d.startDue?.() ?? true)) {
    await step("the start", async () => {
      const w = await recent();
      if (w.counted <= 0 || w.partial || w.incomplete) return;
      const start: StartRounds = { from: w.from, to: w.to, counted: w.counted, perStory: w.perStory, rework: w.rework };
      file.start = start;
      commit();
    });
  }

  // 2. the proposal of the week
  if (reportDue(now, file.week)) {
    await step("the weekly proposal", async () => {
      const w = await recent();
      if (d.stopped()) return;
      const p = weeklyProposal(file, w, now, d.stories !== undefined);
      if (p) {
        file.proposals.push(p);
        d.log(`send-back proposals: a ${p.kind} is proposed for ${p.cause}`);
      } else {
        d.log("send-back proposals: nothing is proposed this week");
      }
      file.week = mondayOf(now);
      commit();
    });
  }

  // 3. check stories to file: the proposal is saved with `attempt` before the create call
  for (const p of file.proposals.filter((x) => lookDue(x, now))) {
    const stories = d.stories;
    if (!stories) break;
    await step(`the check story of ${p.id}`, async () => {
      p.attempt = true;
      p.triedAt = now.toISOString();
      if (!commit()) return;
      const story = await stories.file(p);
      p.story = story;
      delete p.attempt;
      commit();
      d.log(`send-back proposals: check story #${story.issue} for ${p.cause}`);
    });
  }

  // 4. what takes effect. A check story closed as completed takes effect at its closing; closed as not planned, it ends the proposal.
  // A rule proposal is handed to part 4, which proposes a line by a pull request that a person merges; it takes effect on the day that
  // very line is on develop. Part 4 decides by itself when it visits, so the wait is long. It ends as not_built only when every
  // repository was looked at whole after the wait and the line is not there, and as no_data when that never becomes known.
  const rules = d.rules;
  if (rules) {
    await step("the request for part 4", async () => {
      rules.ask(file.proposals.filter((p) => p.kind === "rule" && isOpen(p) && p.effectiveAt === undefined && p.repos).map((p) => ({ id: p.id, repos: p.repos! })));
    });
  }
  for (const p of file.proposals) {
    if (rules && ruleDue(p, now)) {
      await step(`the rule of ${p.id}`, async () => {
        const found = lookupRule(p, rules.facts(), RULE_WAIT_DAYS);
        p.lookedAt = now.toISOString();
        if (found.submitted.length) p.submitted = found.submitted;
        if (found.rule) {
          p.rule = found.rule;
          p.effectiveAt = found.rule.at;
        } else if (found.absent) {
          p.result = "not_built";
          p.judgedAt = now.toISOString();
        }
        commit();
      });
    }
    if (p.kind === "rule" && isOpen(p) && p.effectiveAt === undefined && now.getTime() - Date.parse(p.at) >= (RULE_WAIT_DAYS + DEFER_MAX_DAYS) * DAY_MS) {
      p.result = "no_data";
      p.judgedAt = now.toISOString();
      d.log(`send-back proposals: ${p.id} ends without data, it is not known whether its rule was installed`);
      commit();
    }
    const stories = d.stories;
    if (!stories || !p.story || !stateDue(p, now)) continue;
    const story = p.story;
    await step(`the state of the check story of ${p.id}`, async () => {
      const s = await stories.state(story);
      if (d.stopped()) return;
      p.lookedAt = now.toISOString();
      if (s.state === "completed" && s.closedAt) p.effectiveAt = s.closedAt;
      else if (s.state === "not_planned") {
        p.result = "not_built";
        p.judgedAt = now.toISOString();
      }
      commit();
    });
  }

  // 5. the rounds 14 days after a proposal took effect
  for (const p of file.proposals.filter((x) => reviewDue(x, now))) {
    await step(`the review of ${p.id}`, async () => {
      const from = Date.parse(p.effectiveAt!);
      const w = await d.rounds(new Date(from), new Date(from + REVIEW_DAYS * DAY_MS));
      if (d.stopped()) return;
      p.after = causeRounds(w, p.cause);
      // Runs that could not be read, or a history that starts late, can make the rounds too low: no verdict then. It is tried again after
      // 6 hours, and ends as no_data when it stays incomplete for DEFER_MAX_DAYS after it was due.
      if (w.incomplete || w.partial) {
        if (now.getTime() - (from + REVIEW_DAYS * DAY_MS) < DEFER_MAX_DAYS * DAY_MS) {
          delete p.after;
          p.deferredAt = now.toISOString();
          d.log(`send-back proposals: the review of ${p.id} waits, the runs of its window cannot be read whole`);
          commit();
          return;
        }
        p.result = "no_data";
      } else {
        p.result = judge(p.before, p.after);
      }
      p.judgedAt = iso(now.getTime());
      commit();
    });
  }
}

/** The file as it is on disk: undefined when there is none; any other read error makes it unreadable. */
export function readProposalsFile(): ParsedProposals {
  let text: string;
  try {
    text = readFileSync(proposalsPath(), "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? parseProposals(undefined) : { status: "unreadable", reason: errorLine(e) };
  }
  return parseProposals(text);
}

/** Writes to a temporary file and renames it, so a failed write keeps the old file. */
export function saveProposalsFile(f: ProposalsFile): void {
  const file = proposalsPath();
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, proposalsContent(f), { mode: 0o600 });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** Writes the rule proposals that wait for part 4, only when they differ from what is there. */
export function writeRuleRequest(dir: string, waiting: RuleAsk[]): void {
  const file = join(dir, REQUEST_FILE);
  const text = ruleFileContent({ proposals: waiting });
  let old: string | undefined;
  try {
    old = readFileSync(file, "utf8");
  } catch {
    // none yet, or it cannot be read: it is written anew
  }
  if (old === text || (old === undefined && waiting.length === 0)) return;
  mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** What part 4 submitted and saw. A file that cannot be read or is not valid sets `broken`; no folder is no fact. */
export function readRuleFacts(dir: string): RuleFacts {
  const facts: RuleFacts = { submissions: [], seen: [], broken: false };
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") facts.broken = true;
    return facts;
  }
  const take = <T>(name: string, parse: (text: string) => T | undefined, into: T[]): void => {
    let parsed: T | undefined;
    try {
      parsed = parse(readFileSync(join(dir, name), "utf8"));
    } catch {
      parsed = undefined;
    }
    if (parsed === undefined) facts.broken = true;
    else into.push(parsed);
  };
  for (const name of names.filter((n) => n.endsWith(".json"))) {
    if (name.startsWith(SUBMITTED_PREFIX)) take(name, parseSubmission, facts.submissions);
    else if (name.startsWith(SEEN_PREFIX)) take(name, parseSeen, facts.seen);
  }
  return facts;
}

/** Measure 1 and Rework after delivery over `from`..`to`, from the same loader as the outcomes. */
async function roundsOver(ctx: ApiContext, from: Date, to: Date): Promise<WindowRounds> {
  const window: OutcomeWindow = { from, to, previousFrom: from };
  await ctx.scheduler.whenIndexReady();
  const all = await ctx.scheduler.briefsAsync();
  const visible = visibleBriefs(all, {});
  const briefs = narrowBriefs(visible, {}, window);
  const { runs, facts, failed } = await loadWithFacts(briefs, window, { load: async (b) => slimRow(ctx.scheduler, b.dirName, undefined), cache: factsCacheOf(ctx) });
  const w = { ...windowRounds(computeOutcomes(runs, facts, window)), reviewRepos: reviewRepos(runs, facts, window) };
  const oldest = visible.reduce((m, b) => Math.min(m, Date.parse(b.startedAt)), Number.POSITIVE_INFINITY);
  return { ...w, ...(oldest > from.getTime() ? { partial: true } : {}), ...(failed.length > 0 || evidenceGaps(runs, facts, window) > 0 ? { incomplete: true } : {}) };
}

export interface RoundsAnswer {
  at: string;
  status: "ok" | "unavailable";
  start: StartRounds | null;
  now: StartRounds;
  proposals: (Proposal & { label: string })[];
}

/** GET /api/reliability/rounds: the start, the last 14 days and the proposals. */
export async function roundsAnswer(ctx: ApiContext, now: Date): Promise<RoundsAnswer> {
  const parsed = readProposalsFile();
  const w = await roundsOver(ctx, new Date(now.getTime() - REVIEW_DAYS * DAY_MS), now);
  const { byCause: _byCause, ...current } = w;
  const file = parsed.status === "ok" ? parsed.file : undefined;
  return {
    at: now.toISOString(),
    status: parsed.status === "unreadable" ? "unavailable" : "ok",
    start: file?.start ?? null,
    now: current,
    proposals: (file?.proposals ?? []).map((p) => ({ ...p, label: ROUND_CAUSE_LABELS[p.cause] })),
  };
}

/** Looks every 10 minutes whether a proposal is due. `stop()` clears the timer, starts no further step and waits up to 20 s for the running one. */
export function startSendBackProposals(ctx: ApiContext, log: (line: string) => void, everyMs = WEEK_CHECK_MS): { stop(): Promise<void> } {
  let stopped = false;
  let running: Promise<void> | undefined;
  let startTriedAt = 0;
  // beside the runs folder, where tools/review-learn.mjs looks for it
  const rulesDir = join(dirname(ctx.opts.runsDir), RULES_DIR);
  const assertOn = (): void => {
    if (stopped || installOff()) throw new Error("this install is stopped, retired or paused: no GitHub call is made");
  };
  const stories = (): SendBackStories | undefined => {
    if (!ctx.config().monitor.report_to) return undefined;
    const via = async <T>(fn: (target: string, store: ReturnType<typeof storeFor>, policy: Parameters<typeof fileCheckStory>[0]["policy"]) => Promise<T>): Promise<T> => {
      const r = await ctx.watchers.withReportRepo(async (target, policy, signIn) => signIn(async () => {
        // checked again after the sign-in was prepared, right before the GitHub call
        assertOn();
        return fn(target, storeFor(target), policy);
      }));
      if (r === undefined) throw new Error("monitor.report_to is not set");
      return r;
    };
    return {
      file: (p) => via((target, store, policy) => fileCheckStory({ store, target, policy, timeoutMs: CALL_TIMEOUT_MS, guard: assertOn }, p)),
      state: (story) => via(() => checkStoryState(storeFor(story.repo), story.issue, CALL_TIMEOUT_MS)),
    };
  };
  const deps = (): SendBackDeps => {
    const s = stories();
    return {
      read: readProposalsFile,
      save: saveProposalsFile,
      rounds: (from, to) => roundsOver(ctx, from, to),
      ...(s ? { stories: s } : {}),
      rules: {
        ask: (waiting) => {
          assertOn();
          writeRuleRequest(rulesDir, waiting);
        },
        facts: () => readRuleFacts(rulesDir),
      },
      log,
      // asked before every GitHub call and every save, so an install retired meanwhile stops at once
      stopped: () => stopped || installOff(),
      startDue: () => {
        const due = Date.now() - startTriedAt >= 6 * 3_600_000;
        if (due) startTriedAt = Date.now();
        return due;
      },
    };
  };
  const tick = (): void => {
    if (stopped || running || installOff()) return;
    running = sendBackTick(deps(), new Date())
      .catch((e: unknown) => log(`send-back proposals failed: ${errorLine(e)}`))
      .finally(() => {
        running = undefined;
      });
  };
  const timer = setInterval(tick, everyMs);
  timer.unref();
  return {
    async stop(): Promise<void> {
      stopped = true;
      clearInterval(timer);
      const busy = running;
      if (!busy) return;
      let wait: NodeJS.Timeout | undefined;
      try {
        await Promise.race([busy, new Promise<void>((resolve) => { wait = setTimeout(resolve, STOP_WAIT_MS); })]);
      } finally {
        clearTimeout(wait);
      }
    },
  };
}
