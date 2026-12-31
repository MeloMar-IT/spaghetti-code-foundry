// Which kinds of pr-review line comments people act on (#1737). Pure: tools/pr-review (in the run's sandbox) and the server both use it.
// A line comment ends with a hidden marker that names its kind; a later review run reads the thread of that comment and decides whether
// people accepted it or rejected it. Text from GitHub (replies) and from the agents is untrusted: it is only lowercased, cut and matched
// against fixed phrases, never stored, and never put in a command.

export const REVIEW_KINDS = ["security", "correctness", "error-handling", "data-loss", "tests", "performance", "rules", "style", "other"] as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];
/** The kinds that may stop being posted. The others are never dropped, whatever their rate. */
export const DROPPABLE_KINDS: ReadonlySet<ReviewKind> = new Set<ReviewKind>(["style", "rules", "tests", "performance", "other"]);
export const PROTECTED_KINDS: readonly ReviewKind[] = REVIEW_KINDS.filter((k) => !DROPPABLE_KINDS.has(k));
export type Outcome = "accepted" | "rejected";

export const isKind = (v: unknown): v is ReviewKind => typeof v === "string" && (REVIEW_KINDS as readonly string[]).includes(v);

// Words (the parts of a normalised category) that name a kind; a word matches when it starts with a hint. Checked in this order.
const HINTS: readonly (readonly [ReviewKind, readonly string[]])[] = [
  ["security", ["secur", "secret", "auth", "inject", "xss", "ssrf", "csrf", "crypt", "vuln", "permission", "access", "privacy", "sanitiz", "escap", "depend", "cve"]],
  ["tests", ["test", "coverage"]],
  ["error-handling", ["error", "exception", "handling", "catch"]],
  ["data-loss", ["dataloss", "loss", "lost", "corrupt"]],
  ["performance", ["perf", "slow", "latency", "memory", "speed"]],
  ["rules", ["rule", "convention", "guideline"]],
  ["style", ["style", "nit", "naming", "format"]],
  ["correctness", ["bug", "correct", "logic"]],
];

/** The kind of an agent's free-text category. Anything that is not known is `other`. */
export function kindOf(category: string): ReviewKind {
  const c = String(category ?? "").toLowerCase().trim().replace(/[\s_]+/g, "-").slice(0, 80);
  if (isKind(c)) return c;
  const words = c.split("-").filter((w) => w !== "");
  for (const [kind, hints] of HINTS) {
    if (words.some((w) => hints.some((h) => w.startsWith(h)))) return kind;
  }
  return "other";
}

const MARKER_END = /<!-- claude-factory pr-review kind=([a-z-]{1,20}) -->\s*$/;
export const kindMarker = (k: ReviewKind): string => `<!-- claude-factory pr-review kind=${k} -->`;

/** The kind a comment body ends with; undefined when it has no valid marker. */
export function kindFromBody(body: string): ReviewKind | undefined {
  const m = MARKER_END.exec(String(body ?? "").slice(-200));
  return m && isKind(m[1]) ? m[1] : undefined;
}

/** The body without its kind marker (what the agents may read). */
export function stripKindMarker(body: string): string {
  const text = String(body ?? "");
  const m = MARKER_END.exec(text.slice(-200));
  return m ? text.slice(0, text.length - m[0].length).trimEnd() : text;
}

// ---- reading a thread ----

export interface ThreadReply { author: string; body: string }
/** What a review thread shows of the feedback on a comment of the Foundry. `up` and `down` are the logins of people (not bots) who reacted. */
export interface ThreadSignals {
  isResolved: boolean;
  isOutdated: boolean;
  resolvedBy?: string;
  minimized?: boolean;
  up?: readonly string[];
  down?: readonly string[];
  replies?: readonly ThreadReply[];
}

const NEGATIVE = ["won't fix", "wont fix", "wontfix", "not a bug", "not an issue", "not a problem", "false positive", "by design", "intentional", "disagree", "not relevant"];
const POSITIVE = ["thanks", "thank you", "good catch", "nice catch", "will fix", "agreed", "good point", "you're right", "you are right"];
const WORD = /[a-z0-9]/;

function isNegation(word: string): boolean {
  return word === "not" || word === "never" || word === "no" || word.endsWith("n't");
}

/** Does the text hold one of the phrases as whole words, not negated earlier in the same clause? Quoted lines are not read. */
function hasPhrase(body: string, phrases: readonly string[]): boolean {
  const text = String(body ?? "")
    .slice(0, 1000)
    .toLowerCase()
    .replaceAll("\u2019", "'")
    .split("\n")
    .filter((l) => !l.trimStart().startsWith(">"))
    .join("\n");
  for (const p of phrases) {
    for (let at = text.indexOf(p); at >= 0; at = text.indexOf(p, at + 1)) {
      const before = at === 0 ? "" : text[at - 1]!;
      const after = text[at + p.length] ?? "";
      if ((before !== "" && WORD.test(before)) || (after !== "" && WORD.test(after))) continue;
      const clause = text.slice(0, at).split(/[.,;:!?\n]/).pop() ?? "";
      if (clause.split(/\s+/).some(isNegation)) continue;
      return true;
    }
  }
  return false;
}

/** A reply that is the `/fix` command: its first line that is not blank and not a quote starts with `/fix`. */
function isFixReply(body: string): boolean {
  for (const raw of String(body ?? "").slice(0, 1000).split("\n", 50)) {
    const line = raw.trim();
    if (line === "" || line.startsWith(">")) continue;
    return line.slice(0, 4).toLowerCase() === "/fix" && (line.length === 4 || line[4] === " " || line[4] === "\t");
  }
  return false;
}

/**
 * Did people accept or reject the comment of this thread? In order: resolved by the Foundry (a later push fixed it) is accepted;
 * minimized, a 👎 or 😕, or a negative reply is rejected; a 👍 ❤️ 🎉 🚀, a `/fix` or a positive reply is accepted; resolved by a
 * person while the line did not move is rejected. Bots, the Foundry's own reactions and its own replies are ignored. Otherwise undefined.
 */
export function threadOutcome(t: ThreadSignals, login: string, people?: ReadonlySet<string>): Outcome | undefined {
  // `people`: the logins known to have write access. When given, nobody else's feedback counts (an outsider cannot steer what is posted).
  const person = (s: string): boolean => s !== "" && s !== login && !s.endsWith("[bot]") && (people === undefined || people.has(s));
  // with no login (a GitHub App) nobody can say who resolved a thread: the Foundry's own name is unknown, so resolution is not counted
  if (login && t.isResolved && t.resolvedBy === login) return "accepted";
  if (t.minimized === true) return "rejected";
  if ((t.down ?? []).some(person)) return "rejected";
  const replies = (t.replies ?? []).filter((r) => person(r.author));
  if (replies.some((r) => hasPhrase(r.body, NEGATIVE))) return "rejected";
  if ((t.up ?? []).some(person)) return "accepted";
  if (replies.some((r) => isFixReply(r.body) || hasPhrase(r.body, POSITIVE))) return "accepted";
  if (login !== "" && t.isResolved && !t.isOutdated && t.resolvedBy !== undefined && person(t.resolvedBy)) return "rejected";
  return undefined;
}

/** Is this thread's first comment the Foundry's? By login when there is one; otherwise by GitHub's own mark (`mine`, a GitHub App has no login). */
const ours = (t: { author: string; mine?: boolean }, login: string): boolean => (login ? t.author === login : t.mine === true);

/** `at`: when this outcome was observed; a resumed resolution has its own time. */
export interface ObservedOutcome { thread: string; kind: ReviewKind; outcome: Outcome; at?: string }
export interface OutcomeThread extends ThreadSignals { id: string; author: string; body: string; reviewId: number; mine?: boolean }

/** The most people one feedback read looks up; more than this makes the read incomplete (the caller must not mark it final). */
export const MAX_FEEDBACK_PEOPLE = 500;
/** The most outcomes one read keeps; more makes the read incomplete. */
export const MAX_FEEDBACK_OUTCOMES = 1000;

/**
 * The logins (at most `max`) that gave feedback on the Foundry's marked comments in trusted reviews: whose write access has to be checked.
 * `truncated`: there were more than `max`, so some people are not in the list.
 */
export function feedbackLogins(threads: readonly OutcomeThread[], login: string, trusted: ReadonlySet<number>, max = MAX_FEEDBACK_PEOPLE): { logins: string[]; truncated: boolean } {
  const out = new Set<string>();
  for (const t of threads) {
    if (!ours(t, login) || !trusted.has(t.reviewId) || !kindFromBody(t.body)) continue;
    for (const s of [...(t.up ?? []), ...(t.down ?? []), ...(t.replies ?? []).map((r) => r.author), ...(login && t.resolvedBy ? [t.resolvedBy] : [])]) {
      if (s !== "" && s !== login && !s.endsWith("[bot]") && /^[A-Za-z0-9-]{1,39}$/.test(s)) out.add(s);
    }
  }
  const logins = [...out];
  return { logins: logins.slice(0, max), truncated: logins.length > max };
}

/** The decided outcomes of the Foundry's own comments: first comment by `login`, in a trusted review, with a kind marker. */
export function observedOutcomes(threads: readonly OutcomeThread[], login: string, trusted: ReadonlySet<number>, people?: ReadonlySet<string>): ObservedOutcome[] {
  const out: ObservedOutcome[] = [];
  for (const t of threads) {
    if (!ours(t, login) || !trusted.has(t.reviewId)) continue;
    const kind = kindFromBody(t.body);
    if (!kind) continue;
    const outcome = threadOutcome(t, login, people);
    if (outcome) out.push({ thread: t.id, kind, outcome });
  }
  return out;
}

/**
 * The one rule for counting feedback, shared by the review tool and the watcher's sweep: only people with write, maintain or admin
 * access count (`permissionOf` gives the level), and only the Foundry's marked first comments in trusted reviews. Each login is looked up
 * once. A lookup that fails, or that is asked after `alive()` turned false, counts that person as nobody and makes the result
 * incomplete: the caller must not treat an incomplete result as final. At most 1000 outcomes.
 */
export async function outcomesOfPeople(
  threads: readonly OutcomeThread[], login: string, trusted: ReadonlySet<number>,
  permissionOf: (login: string) => Promise<string>, alive: () => boolean,
): Promise<{ outcomes: ObservedOutcome[]; complete: boolean }> {
  const people = new Set<string>();
  const found = feedbackLogins(threads, login, trusted);
  // a list cut short leaves people out: their later reactions could change an outcome, so the read is not complete
  let complete = !found.truncated;
  for (const who of found.logins) {
    if (!alive()) {
      complete = false;
      break;
    }
    try {
      const level = await permissionOf(who);
      if (!alive()) {
        complete = false;
        break;
      }
      if (["write", "maintain", "admin"].includes(level)) people.add(who);
    } catch {
      complete = false; // unknown: not counted, and not a final answer
    }
  }
  const outcomes = observedOutcomes(threads, login, trusted, people);
  if (outcomes.length > MAX_FEEDBACK_OUTCOMES) complete = false;
  return { outcomes: outcomes.slice(0, MAX_FEEDBACK_OUTCOMES), complete };
}

// ---- dropping ----

/** `FACTORY_REVIEW_DROP_KINDS`: a JSON list. Only droppable kinds count; anything else is an empty set (nothing is left out). */
export function parseDropKinds(v: string | undefined): ReadonlySet<ReviewKind> {
  const out = new Set<ReviewKind>();
  try {
    const list: unknown = JSON.parse(String(v ?? "") || "[]");
    if (!Array.isArray(list) || list.length > 20) return out;
    for (const k of list as unknown[]) if (isKind(k) && DROPPABLE_KINDS.has(k)) out.add(k);
  } catch {
    // not a list: nothing is dropped
  }
  return out;
}

export interface LeftOut { count: number; kinds: ReviewKind[] }

/** The answer without the confirmed findings of a dropped kind (a kind that is never droppable stays), and what was left out. */
export function withoutDropped<A extends { confirmed: { finding: string; reason: string }[] }>(
  findings: readonly { id: string; category: string }[],
  answer: A,
  drop: ReadonlySet<ReviewKind>,
): { answer: A; leftOut: LeftOut } {
  const kinds = new Set<ReviewKind>();
  let count = 0;
  const confirmed = answer.confirmed.filter((c) => {
    const f = findings.find((x) => x.id === c.finding);
    const kind = f ? kindOf(f.category) : undefined;
    if (!kind || !DROPPABLE_KINDS.has(kind) || !drop.has(kind)) return true;
    kinds.add(kind);
    count++;
    return false;
  });
  return { answer: { ...answer, confirmed }, leftOut: { count, kinds: REVIEW_KINDS.filter((k) => kinds.has(k)) } };
}

// ---- rates ----

export interface AcceptanceSettings { drop: boolean; minRate: number; minComments: number }
export const DEFAULT_ACCEPTANCE: AcceptanceSettings = { drop: true, minRate: 20, minComments: 20 };
export interface KindCounts { posted: number; accepted: number; rejected: number }
export interface KindRow extends KindCounts { kind: ReviewKind; rate: number | null; protected: boolean; dropped: boolean }

/** One row per kind. rate = accepted ÷ (accepted + rejected) in percent. A droppable kind is dropped below `minRate` once `minComments` are decided. */
export function kindRates(counts: Partial<Record<ReviewKind, KindCounts>>, s: AcceptanceSettings): KindRow[] {
  return REVIEW_KINDS.map((kind) => {
    const c = counts[kind] ?? { posted: 0, accepted: 0, rejected: 0 };
    const decided = c.accepted + c.rejected;
    const droppable = DROPPABLE_KINDS.has(kind);
    return {
      kind,
      posted: c.posted,
      accepted: c.accepted,
      rejected: c.rejected,
      rate: decided > 0 ? Math.round((100 * c.accepted) / decided) : null,
      protected: !droppable,
      dropped: s.drop && droppable && decided >= s.minComments && 100 * c.accepted < s.minRate * decided,
    };
  });
}

// ---- the run file ----

/** Written by tools/pr-review into the run folder (the sandbox does not reach the data folder); the server folds it into the data file. */
export const RUN_FILE = "acceptance.json";
export interface AcceptanceRunFile {
  version: 1;
  pr: number;
  head: string;
  startedAt: string;
  posted: Partial<Record<ReviewKind, number>>;
  outcomes: ObservedOutcome[];
  folded: boolean;
}
