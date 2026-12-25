import { markerFor } from "./monitor/story.js";
import { isRefinementRun } from "./auth/run-owner.js";
import type { RunSummary } from "./engine/state.js";
import type { OutcomeFacts } from "./outcome-facts.js";
import { endOfRun, ROUND_CAUSES, type Outcomes } from "./outcomes.js";
import { repoKey } from "./security-learn.js";
import type { RoundCause, RoundCounts } from "./send-back-rounds.js";
import { SUBMITTED_MAX, type InstalledRule, type RuleLine } from "./send-back-rules.js";
import { workKey } from "./stats.js";

// Right first time, part 8 (#1760): the top send-back cause of measure 1 gets one proposal a week, and 14 days after it took effect
// its rounds per story are compared before and after. Pure: reads no files, calls nothing.

export const REVIEW_DAYS = 14;
export const PROPOSALS_FILE = "send-back-proposals.json";
export const PROPOSALS_MAX = 100;
/** A check story that could not be filed, or whose state is unknown, is looked at again after this long. */
export const LOOK_EVERY_MS = 6 * 3_600_000;
export const SEND_BACK_LABEL = { name: "send-back-check", color: "5319e7", description: "A check for the top cause of send-back rounds" };

const DAY_MS = 86_400_000;

export type ProposalCause = RoundCause;
export type ProposalKind = "rule" | "check";
export type ProposalResult = "helped" | "not_helped" | "no_data" | "not_built";

export interface WindowRounds {
  from: string;
  to: string;
  /** Story runs counted by measure 1. */
  counted: number;
  /** Rounds per story run (`rounds_after_first`). */
  perStory: number | null;
  byCause: RoundCounts;
  /** Rework after delivery. */
  rework: number | null;
  /** The history of runs starts after the window starts. */
  partial?: boolean;
  /** Some runs of the window could not be loaded: the numbers may be too low. */
  incomplete?: boolean;
  /** The repositories (as part 4 names them) whose story runs of the window had review rounds, at most 20. */
  reviewRepos?: string[];
}

export interface CauseRounds { from: string; to: string; counted: number; rounds: number; perStory: number | null; /** Not all runs of the window were known. */ incomplete?: boolean }

export interface StoryLink { repo: string; issue: number; url: string }

export interface Proposal {
  id: string;
  cause: ProposalCause;
  kind: ProposalKind;
  at: string;
  before: CauseRounds;
  story?: StoryLink;
  /** A story is being filed: saved before the create call. */
  attempt?: boolean;
  triedAt?: string;
  lookedAt?: string;
  /** The last time the judgement was put off because some runs of the window could not be read or its history is short. */
  deferredAt?: string;
  /** A rule proposal: the repositories where the review rounds were. Only a rule of part 4 in one of them can confirm the proposal. */
  repos?: string[];
  /** A rule proposal: the rule lines part 4 proposed for it. */
  submitted?: RuleLine[];
  /** A rule proposal: the submitted line that reached develop (the day it did is `effectiveAt`). */
  rule?: InstalledRule;
  effectiveAt?: string;
  after?: CauseRounds;
  result?: ProposalResult;
  judgedAt?: string;
}

export type StartRounds = Omit<WindowRounds, "byCause">;

export interface ProposalsFile { version: 1; week?: string; start?: StartRounds; proposals: Proposal[] }

export type ParsedProposals = { status: "missing" } | { status: "ok"; file: ProposalsFile } | { status: "unreadable"; reason: string };

const round2 = (n: number): number => Math.round(n * 100) / 100;
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * The story runs that ended in the window and that measure 1 leaves out because their evidence is missing, not read or not whole.
 * `computeOutcomes()` drops them without a word, so the rounds of the window could be too low (#1760).
 */
export function evidenceGaps(runs: readonly RunSummary[], facts: ReadonlyMap<string, OutcomeFacts>, window: { from: Date; to: Date }): number {
  const f = window.from.getTime();
  const t = window.to.getTime();
  let gaps = 0;
  for (const r of runs) {
    const end = endOfRun(r);
    if (!(end >= f && end < t) || isRefinementRun(r.source) || !workKey(r).includes("#issue:")) continue;
    const x = facts.get(r.runId);
    // every condition measure 1 needs: a stream that was read, whole, with the rounds and the waits made from it. Lines skipped and a stream
    // that ends other than the run did (cut short) leave `rounds` and `person` out without any flag.
    if (!x || !x.evidence.stream || !x.evidence.read || x.evidence.incomplete || x.rounds === undefined || x.person === undefined) gaps++;
  }
  return gaps;
}

export const REPOS_MAX = 20;

/** The repositories (the key part 4 uses) whose story runs that ended in the window had review rounds, sorted, at most 20. */
export function reviewRepos(runs: readonly RunSummary[], facts: ReadonlyMap<string, OutcomeFacts>, window: { from: Date; to: Date }): string[] {
  const f = window.from.getTime();
  const t = window.to.getTime();
  const out = new Set<string>();
  for (const r of runs) {
    const end = endOfRun(r);
    if (!(end >= f && end < t) || isRefinementRun(r.source) || !workKey(r).includes("#issue:")) continue;
    if ((facts.get(r.runId)?.rounds?.review ?? 0) > 0) out.add(repoKey(r.vars?.github_repo));
  }
  return [...out].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, REPOS_MAX);
}

/** The numbers of measure 1 and of Rework after delivery out of one `computeOutcomes` result. */
export function windowRounds(o: Outcomes): WindowRounds {
  const m = o.measures.find((x) => x.id === "rounds_after_first");
  const rework = o.measures.find((x) => x.id === "rework");
  const byCause = ROUND_CAUSES.reduce((a, c) => ({ ...a, [c]: num(m?.detail?.[c]) ?? 0 }), {} as RoundCounts);
  return { from: o.from, to: o.to, counted: m?.counted ?? 0, perStory: num(m?.value), byCause, rework: num(rework?.value) };
}

/** The cause with the most rounds; a tie goes to the order of `ROUND_CAUSES`. Undefined when no cause has a round. */
export function topCause(byCause: Partial<RoundCounts>): ProposalCause | undefined {
  let best: ProposalCause | undefined;
  let most = 0;
  for (const c of ROUND_CAUSES) {
    const n = byCause[c] ?? 0;
    if (n > most) {
      best = c;
      most = n;
    }
  }
  return best;
}

export const proposalKind = (c: ProposalCause): ProposalKind => (c === "review" ? "rule" : "check");

export function causeRounds(w: Pick<WindowRounds, "from" | "to" | "counted" | "byCause" | "partial" | "incomplete">, cause: ProposalCause): CauseRounds {
  const rounds = w.byCause[cause] ?? 0;
  return { from: w.from, to: w.to, counted: w.counted, rounds, perStory: w.counted > 0 ? round2(rounds / w.counted) : null, ...(w.partial || w.incomplete ? { incomplete: true } : {}) };
}

export const isOpen = (p: Proposal): boolean => p.result === undefined;

/** The proposal of this week, or undefined: no top cause, the top cause is `other`, it has an open proposal, or it needs a check story that cannot be filed. */
export function weeklyProposal(file: ProposalsFile, w: WindowRounds, now: Date, canCheck: boolean): Proposal | undefined {
  const cause = topCause(w.byCause);
  if (cause === undefined || cause === "other") return undefined;
  if (file.proposals.some((p) => p.cause === cause && isOpen(p))) return undefined;
  const kind = proposalKind(cause);
  if (kind === "check" && !canCheck) return undefined;
  const at = now.toISOString();
  const repos = kind === "rule" ? (w.reviewRepos ?? []).slice(0, REPOS_MAX) : [];
  return { id: `${cause}-${at.slice(0, 10)}`, cause, kind, at, before: causeRounds(w, cause), ...(repos.length ? { repos } : {}) };
}

/** True once an open proposal has been in effect for 14 days, and a judgement that was put off (incomplete runs) was not tried in the last 6 hours. */
export function reviewDue(p: Proposal, now: Date): boolean {
  if (p.result !== undefined || p.effectiveAt === undefined) return false;
  const eff = Date.parse(p.effectiveAt);
  return Number.isFinite(eff) && now.getTime() - eff >= REVIEW_DAYS * DAY_MS && elapsed(p.deferredAt, now, LOOK_EVERY_MS);
}

/** A judgement that stays put off for this long after it was due ends as `no_data`: the runs of the window cannot be read whole. */
export const DEFER_MAX_DAYS = 14;

export function judge(before: CauseRounds, after: CauseRounds): Exclude<ProposalResult, "not_built"> {
  if (before.incomplete || before.counted === 0 || after.counted === 0 || before.perStory === null || after.perStory === null) return "no_data";
  return after.perStory < before.perStory ? "helped" : "not_helped";
}

const elapsed = (since: string | undefined, now: Date, ms: number): boolean => {
  const t = Date.parse(since ?? "");
  return !Number.isFinite(t) || now.getTime() - t >= ms;
};

/** A check proposal whose story is not filed (or is half filed) and was not tried in the last 6 hours. */
export function lookDue(p: Proposal, now: Date): boolean {
  return p.kind === "check" && isOpen(p) && (p.attempt === true || p.story === undefined) && elapsed(p.triedAt, now, LOOK_EVERY_MS);
}

/** A check proposal with a story that is not in effect yet and whose story state was not read in the last 6 hours. */
export function stateDue(p: Proposal, now: Date): boolean {
  return p.kind === "check" && isOpen(p) && p.story !== undefined && p.attempt !== true && p.effectiveAt === undefined && elapsed(p.lookedAt, now, LOOK_EVERY_MS);
}

/**
 * A rule proposal waits this long for part 4 to put a rule on develop. Part 4 decides by itself (enough stories, then a pull request that
 * a person merges), so this is long. A rule that is still not there ends as `not_built`.
 */
export const RULE_WAIT_DAYS = 60;

/** A rule proposal that is not in effect yet and was not looked at in the last 6 hours. */
export function ruleDue(p: Proposal, now: Date): boolean {
  return p.kind === "rule" && isOpen(p) && p.effectiveAt === undefined && elapsed(p.lookedAt, now, LOOK_EVERY_MS);
}

export const attemptMarker = (p: Pick<Proposal, "id">): string => markerFor(`send-back-attempt|${p.id}`);
export const causeMarker = (cause: ProposalCause): string => markerFor(`send-back-check|${cause}`);

const CHECK_TEXT: Record<Exclude<ProposalCause, "review" | "other">, { title: string; what: string; steps: string[] }> = {
  tests: {
    title: "Right first time: a check for failing tests",
    what: "Most send-back rounds of story runs came from failing tests after the build.",
    steps: ["Find which tests fail most after a first build, and why the build step does not run them before it ends.", "Add a check (a step, a gate or a rule in the flow) that catches this before the first review round."],
  },
  replan: {
    title: "Right first time: a check for replans",
    what: "Most send-back rounds of story runs came from a plan that had to be made again.",
    steps: ["Find why plans are made again: what the first plan lacks.", "Add a check on the plan (a step, a gate or a rule in the flow) that catches this before the build starts."],
  },
  baseline: {
    title: "Right first time: a check for a red baseline",
    what: "Most send-back rounds of story runs came from a baseline that was already red.",
    steps: ["Find how a red baseline gets into a story run.", "Add a check (a step, a gate or a rule in the flow) that stops it before the build starts."],
  },
};

/** The story for a check proposal: fixed text, numbers, dates and the cause id. Nothing from issues, steps or findings. The cause marker is the last line. */
export function checkStory(p: Proposal): { title: string; body: string; hash: string } {
  const t = p.cause === "tests" || p.cause === "replan" || p.cause === "baseline" ? CHECK_TEXT[p.cause] : undefined;
  if (!t) throw new Error(`no check story for the cause ${p.cause}`);
  const b = p.before;
  const per = b.perStory === null ? "no value" : String(b.perStory);
  const body = [
    "### What happened",
    "",
    `${t.what} It had the most rounds in the 14 days from ${b.from.slice(0, 10)} to ${b.to.slice(0, 10)}: ${b.rounds} rounds in ${b.counted} story runs (${per} rounds per story run).`,
    "",
    "### What to do",
    "",
    ...t.steps.map((s, i) => `${i + 1}. ${s}`),
    "",
    "### Acceptance criteria",
    "",
    "- The check is in place and has a test.",
    "- The Foundry compares the rounds per story of this cause 14 days after this story is closed; the number should go down.",
    "",
    attemptMarker(p),
    causeMarker(p.cause),
  ].join("\n");
  return { title: t.title, body, hash: causeMarker(p.cause) };
}

/** The labels of a check story: the build label only when the autonomy level lets a story be built. */
export function checkStoryLabels(buildLabel: string | undefined, allowed: boolean): { name: string; color: string; description: string }[] {
  return [
    { name: "enhancement", color: "a2eeef", description: "New feature or request" },
    SEND_BACK_LABEL,
    ...(allowed && buildLabel ? [{ name: buildLabel, color: "c2410c", description: "A story with this label is built by the Foundry" }] : []),
  ];
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isIso = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v));
const RESULTS: readonly string[] = ["helped", "not_helped", "no_data", "not_built"];

function causeRoundsOf(v: unknown): CauseRounds | undefined {
  if (!isObject(v) || !isIso(v.from) || !isIso(v.to)) return undefined;
  const counted = num(v.counted);
  const rounds = num(v.rounds);
  if (counted === null || rounds === null) return undefined;
  return { from: v.from, to: v.to, counted, rounds, perStory: num(v.perStory), ...(v.incomplete === true ? { incomplete: true } : {}) };
}

function storyOf(v: unknown): StoryLink | undefined {
  if (!isObject(v) || typeof v.repo !== "string" || typeof v.url !== "string") return undefined;
  const issue = num(v.issue);
  return issue === null ? undefined : { repo: v.repo, issue, url: v.url };
}

function proposalOf(v: unknown): Proposal | undefined {
  if (!isObject(v) || typeof v.id !== "string" || !isIso(v.at)) return undefined;
  const cause = ROUND_CAUSES.find((c) => c === v.cause);
  const before = causeRoundsOf(v.before);
  if (cause === undefined || before === undefined || (v.kind !== "rule" && v.kind !== "check")) return undefined;
  const story = storyOf(v.story);
  const after = causeRoundsOf(v.after);
  const repos = Array.isArray(v.repos) && v.repos.length <= REPOS_MAX && v.repos.every((r) => typeof r === "string" && r.length > 0 && r.length <= 200) ? (v.repos as string[]) : undefined;
  const lineOf = (x: unknown): RuleLine | undefined => (isObject(x) && typeof x.repo === "string" && typeof x.kind === "string" && typeof x.ref === "string" ? { repo: x.repo, kind: x.kind, ref: x.ref } : undefined);
  const submitted = Array.isArray(v.submitted) ? v.submitted.slice(-SUBMITTED_MAX).flatMap((x) => lineOf(x) ?? []) : [];
  const line = lineOf(v.rule);
  const rule: InstalledRule | undefined = line && isObject(v.rule) && isIso(v.rule.at) ? { ...line, at: v.rule.at } : undefined;
  const result = RESULTS.find((r) => r === v.result) as ProposalResult | undefined;
  return {
    id: v.id, cause, kind: v.kind, at: v.at, before,
    ...(story ? { story } : {}), ...(v.attempt === true ? { attempt: true } : {}),
    ...(isIso(v.triedAt) ? { triedAt: v.triedAt } : {}), ...(isIso(v.lookedAt) ? { lookedAt: v.lookedAt } : {}), ...(isIso(v.deferredAt) ? { deferredAt: v.deferredAt } : {}),
    ...(repos ? { repos } : {}), ...(submitted.length ? { submitted } : {}), ...(rule ? { rule } : {}),
    ...(isIso(v.effectiveAt) ? { effectiveAt: v.effectiveAt } : {}), ...(after ? { after } : {}),
    ...(result ? { result } : {}), ...(isIso(v.judgedAt) ? { judgedAt: v.judgedAt } : {}),
  };
}

function startOf(v: unknown): StartRounds | undefined {
  if (!isObject(v) || !isIso(v.from) || !isIso(v.to)) return undefined;
  const counted = num(v.counted);
  if (counted === null) return undefined;
  return { from: v.from, to: v.to, counted, perStory: num(v.perStory), rework: num(v.rework), ...(v.partial === true ? { partial: true } : {}) };
}

/** `missing` for no file (the caller passes `undefined`), `unreadable` for bad JSON or a version this code does not know. Bad entries are dropped from a valid file. */
export function parseProposals(text: string | undefined): ParsedProposals {
  if (text === undefined) return { status: "missing" };
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch (e) {
    return { status: "unreadable", reason: `not valid JSON (${(e as Error).message})` };
  }
  if (!isObject(j)) return { status: "unreadable", reason: "not an object" };
  if (j.version !== 1) return { status: "unreadable", reason: `unknown version ${JSON.stringify(j.version) ?? "none"}` };
  const start = startOf(j.start);
  const list = Array.isArray(j.proposals) ? j.proposals : [];
  const proposals = list.flatMap((p) => proposalOf(p) ?? []);
  return { status: "ok", file: { version: 1, ...(typeof j.week === "string" ? { week: j.week } : {}), ...(start ? { start } : {}), proposals } };
}

/** The file text: at most 100 proposals, the oldest judged ones dropped first. */
export function proposalsContent(f: ProposalsFile): string {
  let list = [...f.proposals];
  const byAge = (a: Proposal, b: Proposal): number => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0);
  while (list.length > PROPOSALS_MAX) {
    const oldest = list.filter((p) => !isOpen(p)).sort(byAge)[0] ?? [...list].sort(byAge)[0]!;
    list = list.filter((p) => p !== oldest);
  }
  return `${JSON.stringify({ ...f, proposals: list }, null, 1)}\n`;
}
