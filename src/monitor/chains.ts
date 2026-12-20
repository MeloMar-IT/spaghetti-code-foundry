import type { WatcherConfig } from "../config.js";
import { effectiveVars } from "../engine/runner.js";
import { loadFlow } from "../flow/load.js";
import { readIssueList, type IssueRecord, type RepoIssueList } from "../queue/issue-list.js";
import { DEFAULT_FLOWS, labelNames, parseInterval, type WatcherStatus } from "../queue/watcher.js";
import { storyKey } from "./breaker.js";
import { closedNotPlanned } from "../queue/deps.js";
import type { IssueListInput } from "./detectors.js";
import type { RunState } from "./unlisted.js";
import { compareCodeUnits } from "../code-unit-order.js";

export type DeadReason = "no-label" | "not-planned" | "parked";
/** An issue that will never be built, and the stories that wait for it. Each chain runs from a waiting story to `issue`, both included. */
export interface DeadEnd { issue: number; reason: DeadReason; chains: number[][] }

/** Does the watcher's flow merge into a develop branch (its gitflow)? False when the flow cannot be read. */
export function gitflowOf(cfg: WatcherConfig, repo: string): boolean {
  try {
    const name = cfg.flow === "default" ? DEFAULT_FLOWS[cfg.source as keyof typeof DEFAULT_FLOWS] : cfg.flow;
    if (!name) return false;
    const flow = loadFlow(name, repo).flow;
    return !!(effectiveVars(flow, repo, cfg.vars).develop_branch ?? "").trim();
  } catch {
    return false;
  }
}

/**
 * The saved issue lists of the repositories that eligible issue watchers check, one per repository (names compared without
 * case; `repo` is lower case, so the fingerprints do not depend on the order of the watchers). Missing, stale or cut lists
 * are left out. A dependency counts as done when any of the watchers would count it done (the same rule as `dependencyDone`).
 * Never throws.
 */
export function chainLists(o: {
  watchers: readonly { cfg: WatcherConfig; status: WatcherStatus }[];
  runState: (repo: string, issue: number) => RunState;
  /** Issues of the monitor's own bug stories (storyKey form), current and earlier: never a waiting story. */
  stories?: ReadonlySet<string>;
  read?: (repo: string) => RepoIssueList | undefined;
  /** Does this watcher run a gitflow (default: read its flow). */
  gitflow?: (cfg: WatcherConfig, repo: string) => boolean;
}): IssueListInput[] {
  try {
    const read = o.read ?? readIssueList;
    const groups = new Map<string, { names: Set<string>; cfgs: WatcherConfig[]; statuses: WatcherStatus[] }>();
    for (const { cfg, status } of o.watchers) {
      if (cfg.source !== "issues" || !cfg.enabled || !cfg.github_repo || !status.lastOk || status.lastError) continue;
      const k = cfg.github_repo.toLowerCase();
      const g = groups.get(k) ?? { names: new Set(), cfgs: [], statuses: [] };
      g.names.add(cfg.github_repo);
      g.cfgs.push(cfg);
      g.statuses.push(status);
      groups.set(k, g);
    }
    const out: IssueListInput[] = [];
    for (const [repo, g] of [...groups].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      try {
        const everys = g.cfgs.map((c) => parseInterval(c.every));
        // The newest list that every watcher of the repository's newest good check saved; the spelling decides a tie.
        let list: RepoIssueList | undefined;
        for (const name of [...g.names].sort(compareCodeUnits)) {
          let l: RepoIssueList | undefined;
          try { l = read(name); } catch { l = undefined; }
          if (!l || l.cut) continue;
          if (g.statuses.some((s, i) => Date.parse(s.lastOk!) - Date.parse(l!.readAt) > everys[i]!)) continue;
          if (!list || Date.parse(l.readAt) > Date.parse(list.readAt)) list = l;
        }
        if (!list) continue;
        const labels = [...new Set(g.cfgs.map((c) => c.label))];
        // The completion rules of each watcher: its dependency_done_labels, and (on a gitflow) its done label.
        const done = new Set<string>();
        for (const c of g.cfgs) {
          for (const l of c.dependency_done_labels) done.add(l);
          if ((o.gitflow ?? gitflowOf)(c, list.repo)) done.add(labelNames(c).done);
        }
        const open = list.issues.filter((r) => r.state === "open");
        const wanted = new Set(open.flatMap((r) => (Array.isArray(r.dependsOn) ? r.dependsOn : [])));
        // The parts of a wanted split original are waited for too (also parts that were split themselves).
        const partsOf = splitParts(list.issues);
        const byNumber = new Map(list.issues.map((r) => [r.number, r]));
        const todo = [...wanted];
        for (let i = 0; i < todo.length; i++) {
          const o = byNumber.get(todo[i]!);
          if (!o || o.state !== "closed" || !closedNotPlanned(o.stateReason)) continue;
          for (const p of partsOf.get(o.number) ?? []) {
            if (wanted.has(p)) continue;
            wanted.add(p);
            todo.push(p);
          }
        }
        const parked: number[] = [];
        const unknown: number[] = [];
        for (const r of open) {
          if (!wanted.has(r.number) || !r.labels.some((l) => labels.includes(l))) continue;
          let s: RunState;
          try { s = o.runState(list.repo, r.number); } catch { s = "unknown"; }
          if (s === "parked") parked.push(r.number);
          else if (s === "unknown") unknown.push(r.number);
        }
        const skip = list.issues.filter((r) => o.stories?.has(storyKey(list!.repo, r.number))).map((r) => r.number);
        out.push({
          repo, watchers: g.cfgs.map((c) => c.id).sort(compareCodeUnits), labels, done: [...done].sort(compareCodeUnits), cut: false, issues: list.issues,
          parked: parked.sort((a, b) => a - b), ...(unknown.length ? { unknown: unknown.sort((a, b) => a - b) } : {}), skip: skip.sort((a, b) => a - b),
        });
      } catch {
        continue;
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** original number → its parts (issues that name it in a "Part of #N" line), ascending. */
function splitParts(issues: readonly IssueRecord[]): Map<number, number[]> {
  const out = new Map<number, number[]>();
  for (const r of issues) if (typeof r.partOf === "number") out.set(r.partOf, [...(out.get(r.partOf) ?? []), r.number]);
  for (const parts of out.values()) parts.sort((a, b) => a - b);
  return out;
}

/**
 * The issues at the start of a chain that can never be built, sorted by number; the chains are sorted by story number. Cut lists give [].
 * A split original (closed as not planned, with issues that say "Part i of n of #N") is passed through: the walk goes on in its parts,
 * so a chain reads story → … → original → part. A story never follows an original that it is a part of.
 */
export function deadChains(list: IssueListInput): DeadEnd[] {
  if (list.cut) return [];
  const byNumber = new Map<number, IssueRecord>();
  for (const r of list.issues) byNumber.set(r.number, r);
  const partsOf = splitParts(list.issues);
  const isSplit = (r: IssueRecord) => r.state === "closed" && closedNotPlanned(r.stateReason) && partsOf.has(r.number);
  /** The originals this issue is a part of, directly or through earlier splits. */
  const ancestorsOf = (n: number): Set<number> => {
    const out = new Set<number>();
    for (let o = byNumber.get(n)?.partOf; typeof o === "number" && !out.has(o); o = byNumber.get(o)?.partOf) out.add(o);
    return out;
  };
  /**
   * Is this split original on a loop of split originals that are parts of each other (4 is a part of 5 and 5 of 4)? A part names
   * one original, so a loop is closed: walking up through the originals comes back to it, and every one of them is split.
   */
  const onSplitCycle = (d: number): boolean => {
    const visited = new Set<number>();
    for (let o = byNumber.get(d)?.partOf; typeof o === "number" && !visited.has(o); o = byNumber.get(o)?.partOf) {
      if (o === d) return true;
      const r = byNumber.get(o);
      if (!r || !isSplit(r)) return false;
      visited.add(o);
    }
    return false;
  };
  const parked = new Set(list.parked);
  const skip = new Set(list.skip ?? []);
  const triggered = (r: IssueRecord) => r.labels.some((l) => list.labels.includes(l));
  // An open issue with a completion label is done, like a closed one: the walk does not judge or follow it.
  const finished = (r: IssueRecord) => r.state === "closed" || r.labels.some((l) => (list.done ?? []).includes(l));
  const ends = new Map<number, DeadEnd>();
  for (const root of list.issues) {
    if (root.state !== "open" || !triggered(root) || finished(root) || skip.has(root.number)) continue;
    // A state of the walk has a key: the issue number, or for a split original "story>original": it is expanded for each story
    // that reaches it (its own parts are skipped per story). `seen` and `prev` use the same keys, so a split original reached
    // by a second story does not overwrite the predecessor of the first visit. `prev` is a tree: each state is set once.
    const rootKey = `${root.number}`;
    const seen = new Set<string>([rootKey]);
    const prev = new Map<string, { n: number; from: string | undefined }>([[rootKey, { n: root.number, from: undefined }]]);
    // `story` is the issue whose dependencies are followed; for a split original it is the story that reached it.
    const queue = [{ n: root.number, story: root.number, key: rootKey }];
    /** The issue numbers from the story to a state. The visited set only guards against a loop that `prev` cannot have. */
    const chainTo = (key: string): number[] => {
      const chain: number[] = [];
      const visited = new Set<string>();
      for (let k: string | undefined = key; k !== undefined && !visited.has(k); k = prev.get(k)?.from) {
        visited.add(k);
        const s = prev.get(k);
        if (s) chain.unshift(s.n);
      }
      return chain;
    };
    const addEnd = (d: number, reason: DeadReason, chain: number[]) => {
      const end = ends.get(d) ?? { issue: d, reason, chains: [] };
      end.chains.push(chain);
      ends.set(d, end);
    };
    for (let i = 0; i < queue.length; i++) {
      const { n: from, story, key: fromKey } = queue[i]!;
      const rec = byNumber.get(from);
      const deps = rec && isSplit(rec) ? partsOf.get(from) : rec?.dependsOn;
      for (const d of Array.isArray(deps) ? deps : []) {
        if (d === story) continue;
        const r = byNumber.get(d);
        if (!r) continue; // not in the list: not judged
        if (isSplit(r)) {
          if (ancestorsOf(story).has(d)) continue; // the story's own original: not followed, and not marked as seen for other stories
          const key = `${story}>${d}`;
          if (seen.has(key)) continue;
          seen.add(key);
          prev.set(key, { n: d, from: fromKey });
          // Split originals that are parts of each other: no part can be done, so it holds the story (the same as the queue).
          if (onSplitCycle(d)) {
            addEnd(d, "not-planned", chainTo(key));
            continue;
          }
          queue.push({ n: d, story, key });
          continue;
        }
        const key = `${d}`;
        if (seen.has(key)) continue;
        seen.add(key);
        prev.set(key, { n: d, from: fromKey });
        let reason: DeadReason | undefined;
        if (r.state === "closed") {
          if (!closedNotPlanned(r.stateReason)) continue; // done
          reason = "not-planned";
        } else if (finished(r)) continue; // done by a completion label
        else if (!triggered(r)) reason = "no-label";
        else if (parked.has(d)) reason = "parked";
        if (!reason) {
          queue.push({ n: d, story: d, key });
          continue;
        }
        addEnd(d, reason, chainTo(key));
      }
    }
  }
  return [...ends.values()]
    .map((e) => ({ ...e, chains: e.chains.sort((a, b) => a[0]! - b[0]!) }))
    .sort((a, b) => a.issue - b.issue);
}
