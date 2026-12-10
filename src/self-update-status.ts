import { commitDate, git, type FailStage, type UpdateState } from "./self-update-state.js";
import type { UpdateReason } from "./self-update.js";

/**
 * What self-update knows and does, in fields, for `selfUpdate` of GET /api/health. It carries only commits, times, counts,
 * run ids and fixed words: never test names, output, folders or the repository.
 */

/** How main stands to the running commit. "unknown": the commits are not here, or git could not tell. */
export type MainStatus = {
  commit: string;
  relation: "same" | "newer" | "behind" | "diverged" | "unknown";
  date?: string;
  /** The checkout is already at this commit, but the running server is not. */
  checkedOut?: true;
};

type BlockedReason = Exclude<UpdateReason, "building" | "runs" | "retry_wait">;

/** Why self-update is off, when it is not the setting. "container": updates come from the image (#1369). */
export type OffReason = "container";

export type UpdateStage =
  | { kind: "building"; commit: string; since: string; tests?: { done: number; total?: number } }
  /** `runs` is filled by health(). */
  | { kind: "tested"; commit: string; since: string; runs?: string[] }
  | { kind: "retry"; commit: string; tries: number; of: number; nextAt: string }
  | { kind: "restarting"; since: string; commit?: string }
  | { kind: "blocked"; reason: BlockedReason; commit?: string; nextAt?: string; failed?: { commit: string; stage: FailStage; tries?: number; back?: string } }
  | { kind: "off"; reason?: OffReason };

/** A stage without the time the tracker adds; a known `since` may be given. */
export type StageInput =
  | { kind: "building"; commit: string; since?: string }
  | { kind: "tested"; commit: string; since?: string }
  | { kind: "restarting"; since?: string; commit?: string }
  | Extract<UpdateStage, { kind: "retry" | "blocked" | "off" }>;

export interface UpdateStatus {
  /** When main was last looked at; absent before the first check. */
  checkedAt?: string;
  main?: MainStatus;
  stage?: UpdateStage;
  last?: { from: string; to: string; at: string };
}

/** Compares `main` with the running commit, with local read-only git calls only. Never throws; on doubt "unknown". */
export async function compareMain(dir: string, running: string, main: string, head?: string): Promise<MainStatus> {
  const out: MainStatus = { commit: main, relation: "unknown", ...(main === head && main !== running ? { checkedOut: true as const } : {}) };
  try {
    const has = async (c: string) => (await git(dir, ["cat-file", "-e", `${c}^{commit}`])).ok;
    const ancestor = async (a: string, b: string) => (await git(dir, ["merge-base", "--is-ancestor", a, b])).ok;
    const date = await commitDate(dir, main);
    if (date) out.date = date;
    if (main === running) out.relation = "same";
    else if (!(await has(running)) || !(await has(main))) out.relation = "unknown";
    else if (await ancestor(running, main)) out.relation = "newer";
    else if (await ancestor(main, running)) out.relation = "behind";
    else out.relation = "diverged";
  } catch {
    out.relation = "unknown";
  }
  return out;
}

const commitOf = (s: StageInput | UpdateStage): string | undefined => ("commit" in s ? s.commit : undefined);

/** Keeps the status of the updater. Nothing here throws. */
export class UpdateStatusTracker {
  private checkedAt?: string;
  private compared?: MainStatus;
  private current?: UpdateStage;

  constructor(private now: () => number) {}

  private time(): string {
    return new Date(this.now()).toISOString();
  }

  /** The result of a check; undefined when main was not seen. */
  main(m: MainStatus | undefined): void {
    this.checkedAt = this.time();
    this.compared = m;
  }

  /** A new stage. The same kind and commit keep their `since` (and the test count). */
  stage(s: StageInput | undefined): void {
    if (!s || s.kind === "retry" || s.kind === "blocked" || s.kind === "off") {
      this.current = s;
      return;
    }
    const same = this.current?.kind === s.kind && commitOf(this.current) === commitOf(s) ? this.current : undefined;
    const since = s.since ?? (same && "since" in same ? same.since : this.time());
    this.current = { ...(same?.kind === "building" ? same : {}), ...s, since };
  }

  /** The test count of the build that runs; ignored in every other stage. */
  tests(t: { done: number; total?: number } | undefined): void {
    if (this.current?.kind !== "building") return;
    const { commit, since } = this.current;
    this.current = { kind: "building", commit, since, ...(t ? { tests: t } : {}) };
  }

  /** Self-update is switched off: nothing is compared. */
  off(reason?: OffReason): void {
    this.checkedAt = undefined;
    this.compared = undefined;
    this.current = reason ? { kind: "off", reason } : { kind: "off" };
  }

  view(last?: UpdateState["updated"]): UpdateStatus {
    return {
      ...(this.checkedAt ? { checkedAt: this.checkedAt } : {}),
      ...(this.compared ? { main: this.compared } : {}),
      ...(this.current ? { stage: this.current } : {}),
      ...(last ? { last: { from: last.from, to: last.to, at: last.at } } : {}),
    };
  }
}
