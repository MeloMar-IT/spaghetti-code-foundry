/**
 * Work of a story that a person merged on GitHub by hand while its issue stays open (#1679). Pure parts: what to read for
 * a run, the capped read round. The record of what was found is kept in <data>/hand-merged.json, so a restart, or a branch
 * deleted after the merge, does not bring the item back.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { validBranchName } from "../auth/repo-settings.js";
import type { RunSummary } from "../engine/state.js";
import { stepIs } from "../next-step.js";
import { writeAtomic } from "../restart-gate.js";
import type { BranchMergeState } from "../stories/store.js";
import { codeMerged } from "./overrule.js";

/** At most this many pull request and branch reads per check. */
export const HAND_MERGE_READS_PER_CHECK = 10;
const MAX_ENTRIES = 5000;

/** A branch source may carry `sha`, the commit the push sent: it is compared only when the branch is gone (#1684, #1698). */
export type HandMergeSource = { kind: "pr"; pr: number } | { kind: "branch"; head: string; base: string; sha?: string };
export type BranchSource = Extract<HandMergeSource, { kind: "branch" }>;

/**
 * Is a branch source merged? The branch name is compared first: a person may rebase or amend the branch and
 * force-push it before the merge, so the pushed commit is never in the base (#1698). Only when the branch is gone
 * (deleted after the merge, #1684) and the push saved a commit, that commit is compared, within the time left.
 * That comparison is one more read of the check's budget: `another()` asks for it, and when it says no the state is unknown (#1752).
 */
export async function branchSourceState(
  s: BranchSource,
  compare: (base: string, head: string, timeoutMs: number) => Promise<BranchMergeState>,
  msLeft: () => number,
  another: () => boolean = () => true,
): Promise<BranchMergeState> {
  const byName = await compare(s.base, s.head, Math.max(1, msLeft()));
  if (byName !== "gone" || !s.sha) return byName;
  const left = msLeft();
  if (left <= 0 || !another()) return "unknown";
  return await compare(s.base, s.sha, left);
}
export type HandMergeState = "merged" | "not_merged" | "unknown";
export interface HandMergeFound { runId: string; rev: string; source: HandMergeSource }

/** Run statuses whose work can still wait for a person. */
const OPEN_STATUSES: readonly string[] = ["failed", "stopped", "waiting", "cancelled"];
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const PUSHED_SHA = /^pushed commit ([0-9a-f]{40}|[0-9a-f]{64})$/;
const PR_URL = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9_.-]{1,100})\/pull\/([1-9][0-9]{0,9})$/;

type RunFacts = Pick<RunSummary, "status" | "outputs" | "history" | "parkedAt" | "vars" | "flowDef" | "state">;

/** The index of the last record of one of these steps that worked; -1 without one. */
const lastOk = (history: RunFacts["history"], ids: readonly string[]): number =>
  history.reduce((at, h, i) => (h.ok && stepIs(h.id, ids) ? i : at), -1);

/**
 * Did the run take up work again after the record at `at` (a resume, a new plan, a repair)? Then what that record
 * delivered is not the run's work any more. A later commit or push counts, a later step that the flow has before the
 * delivery, and a later agent step (a repair), also one the run was about to start and has no record of. Merging the same
 * work (the merge, its conflicts, its tests) does not.
 */
function workSince(run: RunFacts, at: number): boolean {
  const delivered = run.history[at];
  if (!delivered) return false;
  const steps = run.flowDef?.steps ?? [];
  const place = (id: string) => steps.findIndex((s) => s.id === id);
  // A pushed repair (commit_develop_fix) is a delivery too; the steps of the merge are listed between the push and it.
  const from = place(stepIs(delivered.id, ["commit_develop_fix"]) ? "push_feature" : delivered.id);
  const takesUp = (id: string, type: string | undefined) => stepIs(id, ["commit", "push_feature", "push"])
    || (type === "claude" && !stepIs(id, ["resolve_conflicts"]))
    || (place(id) >= 0 && place(id) < from);
  const next = run.state?.next;
  return run.history.slice(at + 1).some((h) => takesUp(h.id, h.type)
    || (!h.ok && stepIs(h.id, ["commit_develop_fix"]))) // a repair committed on the feature branch, not pushed
    || (!!next && steps.some((s) => s.id === next && s.type === "claude" && takesUp(s.id, s.type)));
}

/**
 * Where a hand merge of this run would show, the recorded pull request first. Empty when there is nothing to read.
 * Only what was delivered after the run last took up work counts: a resume keeps the earlier pull request and push.
 * The base branches are the ones the run was started with; `develop` and `main` are for runs that did not save them.
 */
export function handMergeSources(run: RunFacts, o: { repo: string; develop?: string; main: string }): HandMergeSource[] {
  if (!OPEN_STATUSES.includes(run.status) || run.parkedAt || codeMerged(run)) return [];
  const out: HandMergeSource[] = [];
  const history = Array.isArray(run.history) ? run.history : [];
  const facts = { ...run, history };
  const url = PR_URL.exec(String(run.outputs?.pull_request ?? "").trim());
  const opened = lastOk(history, ["open_pr"]);
  const prAt = opened >= 0 ? opened : lastOk(history, ["push_feature", "push"]);
  if (url && url[1]!.toLowerCase() === o.repo.toLowerCase() && !workSince(facts, prAt)) out.push({ kind: "pr", pr: Number.parseInt(url[2]!, 10) });
  const linesOf = (at: number) => (history[at]?.output ?? "").split("\n").map((l) => l.trim());
  const pushedAt = lastOk(history, ["push_feature", "commit_develop_fix"]);
  const head = workSince(facts, pushedAt) ? undefined : linesOf(pushedAt).map((l) => /^pushed (\S+)$/.exec(l)?.[1]).filter(Boolean).at(-1);
  const hotfix = linesOf(lastOk(history, ["push_feature"])).includes("HOTFIX: yes");
  const base = hotfix ? (run.vars?.main_branch ?? o.main) : (run.vars?.develop_branch ?? o.develop);
  const [h, b] = [head ?? "", (base ?? "").trim()];
  const sha = head ? linesOf(pushedAt).map((l) => PUSHED_SHA.exec(l)?.[1]).filter(Boolean).at(-1) : undefined;
  if (validBranchName(h) && validBranchName(b) && h !== b) out.push({ kind: "branch", head: h, base: b, ...(sha ? { sha } : {}) });
  return out;
}

/** Changes when the run is resumed, ends again, or has another pull request or branch: a finding holds for one revision only. */
export function handMergeRevision(run: RunFacts & Pick<RunSummary, "finishedAt">): string {
  const push = (Array.isArray(run.history) ? run.history : []).filter((h) => stepIs(h.id, ["push_feature"])).at(-1);
  const facts = [run.status, run.finishedAt ?? "", Array.isArray(run.history) ? run.history.length : 0, run.outputs?.pull_request ?? "", push?.output ?? ""];
  return createHash("sha256").update(JSON.stringify(facts)).digest("hex");
}

export function sourceText(s: HandMergeSource): string {
  return s.kind === "pr" ? `pull request #${s.pr}` : `branch ${s.head} into ${s.base}`;
}

export interface HandMergeCandidate { runId: string; sources: HandMergeSource[] }

/** The order of the reads over checks: runs never read first, then the one read longest ago. Negative answers are not kept. */
export class HandMergeReads {
  private lastRead = new Map<string, number>();
  private round = 0;

  /**
   * Reads until `max` reads are made or `stop()` says the round is over (a deadline). Only a run that was tried is marked as
   * read: a run the round did not reach keeps its place for the next check. Returns the merged ones.
   */
  async next<T extends HandMergeCandidate>(candidates: T[], read: (s: HandMergeSource, c: T, more: () => boolean) => Promise<HandMergeState>, max = HAND_MERGE_READS_PER_CHECK, stop: () => boolean = () => false): Promise<{ candidate: T; source: HandMergeSource }[]> {
    const ids = new Set(candidates.map((c) => c.runId));
    for (const id of [...this.lastRead.keys()]) if (!ids.has(id)) this.lastRead.delete(id);
    const ordered = [...candidates].sort((a, b) => (this.lastRead.get(a.runId) ?? 0) - (this.lastRead.get(b.runId) ?? 0));
    const found: { candidate: T; source: HandMergeSource }[] = [];
    this.round++;
    let reads = 0;
    for (const candidate of ordered) {
      // A run is read whole or waits for the next check, where it is among the first.
      if (reads + candidate.sources.length > max) break;
      let tried = false;
      let cut = false;
      // One more read for the same source (the pushed commit of a deleted branch, #1752): charged when it is made.
      const more = (): boolean => {
        if (reads >= max) {
          cut = true;
          return false;
        }
        reads++;
        return true;
      };
      for (const source of candidate.sources) {
        if (stop()) return found;
        if (!more()) break;
        tried = true;
        if ((await read(source, candidate, more)) === "merged") {
          found.push({ candidate, source });
          break;
        }
        if (cut) break;
      }
      // A run cut short by the budget keeps its place and is read first at the next check.
      if (cut) return found;
      if (tried) this.lastRead.set(candidate.runId, this.round);
    }
    return found;
  }
}

export const handMergedFile = (runsDir: string): string => join(dirname(runsDir), "hand-merged.json");

type Entry = { rev: string; source: HandMergeSource };
const RECORD_VERSION = 1;

/** A source as the record holds it: a pull request number, or two valid branch names. Anything else is not evidence. */
function isSource(s: unknown): s is HandMergeSource {
  if (!s || typeof s !== "object") return false;
  const x = s as { kind?: unknown; pr?: unknown; head?: unknown; base?: unknown; sha?: unknown };
  if (x.kind === "pr") return Number.isSafeInteger(x.pr) && (x.pr as number) >= 1;
  if (x.kind === "branch") return validBranchName(x.head) && validBranchName(x.base) && (x.sha === undefined || (typeof x.sha === "string" && SHA.test(x.sha)));
  return false;
}

function isEntry(e: unknown): e is Entry {
  return !!e && typeof e === "object" && typeof (e as Entry).rev === "string" && isSource((e as Entry).source);
}

/** The found hand merges, one per repository and run. Shared by the watchers: read and written whole, at once. */
export class HandMergeRecord {
  /** What a failed write could not keep; written again by the next check (flush) or the next finding. */
  private unsaved = new Map<string, Entry>();

  constructor(private file: string, private log: (m: string) => void) {}

  /** The entries of the file. A file of another version, or a malformed entry, is no evidence: its runs are read again. */
  private load(): Map<string, Entry> {
    let text: string;
    try {
      text = readFileSync(this.file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return new Map();
      throw e;
    }
    let j: { version?: unknown; runs?: unknown };
    try {
      j = JSON.parse(text) as typeof j;
    } catch {
      return new Map(); // damaged: the merges are read again
    }
    if (!j || typeof j !== "object" || j.version !== RECORD_VERSION || !j.runs || typeof j.runs !== "object") return new Map();
    return new Map(Object.entries(j.runs).filter((kv): kv is [string, Entry] => isEntry(kv[1])));
  }

  /** What was found for this revision of the run. */
  get(repo: string, runId: string, rev: string): HandMergeSource | undefined {
    const key = `${repo}#${runId}`;
    let entry = this.unsaved.get(key);
    if (!entry) {
      try {
        entry = this.load().get(key);
      } catch (e) {
        this.log(`hand merge record not read: ${(e as Error).message}`);
      }
    }
    return entry?.rev === rev ? entry.source : undefined;
  }

  set(repo: string, found: HandMergeFound): void {
    const key = `${repo}#${found.runId}`;
    this.unsaved.delete(key);
    this.unsaved.set(key, { rev: found.rev, source: found.source });
    this.save();
  }

  /** Writes what a failed write kept, if anything; called at every check, so a recovered disk gets the record without a new finding. */
  flush(): void {
    if (this.unsaved.size) this.save();
  }

  private save(): void {
    try {
      const all = this.load(); // a file that cannot be read throws here: it is not written over
      for (const [k, v] of this.unsaved) {
        all.delete(k);
        all.set(k, v);
      }
      const kept = [...all].slice(-MAX_ENTRIES);
      writeAtomic(this.file, JSON.stringify({ version: RECORD_VERSION, runs: Object.fromEntries(kept) }));
      this.unsaved.clear();
    } catch (e) {
      this.log(`hand merge record not saved: ${(e as Error).message}`);
      while (this.unsaved.size > MAX_ENTRIES) this.unsaved.delete(this.unsaved.keys().next().value!);
    }
  }
}
