// What the merge block needs to know about a pull request, read in one gh call (#1861). No imports: tools/story also runs in
// containers without node_modules, and every value that reaches a shell is checked here against a fixed pattern.

export type MergeDecision = "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | "NONE";

export interface MergeState {
  head: string;
  base: string;
  decision: MergeDecision;
  /** An APPROVED review sits on the head commit itself. */
  approvedOnHead: boolean;
  state: "OPEN" | "MERGED";
}

const HEAD = /^[0-9a-f]{40,64}$/;
const BASE = /^[\w./-]{1,100}$/;
/** The author associations of a review that count as an approval: people who own, belong to or collaborate on the repository. */
const TRUSTED: ReadonlySet<string> = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const STATE_NAME = /^[A-Z_]{1,20}$/;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function decisionOf(v: unknown): MergeDecision {
  return v === "APPROVED" || v === "CHANGES_REQUESTED" || v === "REVIEW_REQUIRED" ? v : "NONE";
}

function approvedOn(reviews: unknown, head: string): boolean {
  if (!Array.isArray(reviews)) return false;
  // Only a reviewer with a standing in the repository counts; a missing field is no standing (fail closed).
  return reviews.some((r: unknown) => isRecord(r) && r.state === "APPROVED" && typeof r.authorAssociation === "string" && TRUSTED.has(r.authorAssociation)
    && isRecord(r.commit) && r.commit.oid === head);
}

/** Checks the answer of `gh pr view --json state,headRefOid,baseRefName,reviewDecision,reviews`. Throws a plain Error for anything unsafe. */
export function mergeState(raw: unknown): MergeState {
  if (!isRecord(raw)) throw new Error("GitHub did not answer with a pull request");
  const state = raw.state;
  if (state !== "OPEN" && state !== "MERGED") {
    const name = typeof state === "string" && STATE_NAME.test(state) ? ` (${state})` : "";
    throw new Error(`the pull request is not open${name}`);
  }
  const head = raw.headRefOid;
  if (typeof head !== "string" || !HEAD.test(head)) throw new Error("the head commit of the pull request is not a commit id");
  const base = raw.baseRefName;
  if (typeof base !== "string" || !BASE.test(base) || base.startsWith("-")) throw new Error("the base branch of the pull request is not a plain branch name");
  return { head, base, decision: decisionOf(raw.reviewDecision), approvedOnHead: approvedOn(raw.reviews, head), state };
}

/** `<head> <base> <decision> <yes|no> <OPEN|MERGED>`: five words that are safe to read in a shell. */
export function mergeStateLine(raw: unknown): string {
  const s = mergeState(raw);
  return `${s.head} ${s.base} ${s.decision} ${s.approvedOnHead ? "yes" : "no"} ${s.state}`;
}
