import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { repoAccess } from "../auth/repos.js";
import { mirrorDir, mirrorIdentity } from "../engine/repo-mirror.js";
import type { StepRecord } from "../engine/state.js";
import { fixCommitOf } from "../monitor/fix.js";
import type { EnvironmentsAnswer } from "./read.js";
import type { SmokeView } from "./smoke-store.js";

/**
 * Is the change of a run in an environment (#1814)? It joins three answers it already has: the run's commit, the commit
 * each environment runs (`repoEnvironments`, #1813) and `git merge-base --is-ancestor` in the run owner's local mirror.
 * A reason is always a fixed sentence, never text from git or GitHub.
 */

export const ANCESTRY_LIMIT = 4;
export const ANCESTRY_MS = 10_000;
export const ANCESTRY_WAIT_MS = 10_000;
export const ANCESTRY_QUEUE = 50;
export const MAX_KNOWN = 1000;

export const DEPLOYED = "the deployed commit contains this run's change";
export const NOT_YET = "the deployed commit does not contain this run's change yet";
export const NOTHING_DEPLOYED = "nothing is deployed in this environment yet";
export const NO_COMMIT = "this run pushed no commit to develop or main";
export const NO_MIRROR = "there is no local copy of this repository to compare with yet; the next run of this repository makes it";
export const NOT_TOLD = "the local copy of this repository could not tell; it may not have one of the two commits yet, or the check took longer than 10 seconds";

export const OUT_OF_TIME = "the checks of this page took longer than 20 seconds; read again to finish them";

const SHA = /^[0-9a-f]{40}$/;

/** The commit a run pushed: `COMMIT:` of push_develop or `MAIN:` of hotfix_done (the rules of the monitor's fix check). */
export function developCommitOf(run: { history: Pick<StepRecord, "id" | "ok" | "output">[] }): string | undefined {
  return fixCommitOf(run);
}

/** The bare mirror of the run owner's credential for a repository, or undefined (no owner, no stored sign-in). It may not exist yet. */
export function mirrorGitDir(owner: string | undefined, githubRepo: string): string | undefined {
  if (!owner) return undefined;
  const a = repoAccess(owner, githubRepo, { unlisted: "refuse" });
  if (a.kind !== "token" && a.kind !== "app" && a.kind !== "key") return undefined;
  const dir = mirrorDir(githubRepo, mirrorIdentity(owner, a));
  return dir ? join(dir, "repo.git") : undefined;
}

export type AncestryRunner = (gitDir: string, ancestor: string, descendant: string, timeoutMs: number) => Promise<boolean | null>;

/** Runs `git merge-base --is-ancestor`: exit 0 true, exit 1 false, anything else (an error, a timeout) null. Never rejects. */
export const gitIsAncestor: AncestryRunner = (gitDir, ancestor, descendant, timeoutMs) =>
  new Promise((resolve) => {
    execFile(
      "git",
      ["--git-dir", gitDir, "merge-base", "--is-ancestor", ancestor, descendant],
      {
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        windowsHide: true,
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
      },
      (err) => {
        if (!err) return resolve(true);
        const code = (err as { code?: unknown }).code;
        resolve(code === 1 && !(err as { killed?: boolean }).killed ? false : null);
      },
    );
  });

interface Waiter {
  start: () => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Ancestry checks with a shared limit of running git processes, a bounded wait for a slot, one pending check per pair and
 * a memo of true and false answers (never of null: a later fetch may bring the commit). The runner is injected.
 */
export class AncestryChecks {
  private running = 0;
  private readonly waiting: Waiter[] = [];
  private readonly pending = new Map<string, Promise<boolean | null>>();
  private readonly known = new Map<string, boolean>();

  constructor(
    private readonly run: AncestryRunner = gitIsAncestor,
    private readonly limit = ANCESTRY_LIMIT,
    private readonly max = MAX_KNOWN,
    private readonly waitMs = ANCESTRY_WAIT_MS,
    private readonly queueMax = ANCESTRY_QUEUE,
  ) {}

  check(gitDir: string, ancestor: string, descendant: string): Promise<boolean | null> {
    if (!gitDir || !SHA.test(ancestor) || !SHA.test(descendant)) return Promise.resolve(null);
    const key = `${gitDir}\0${ancestor}\0${descendant}`;
    const memo = this.known.get(key);
    if (memo !== undefined) return Promise.resolve(memo);
    const pending = this.pending.get(key);
    if (pending) return pending;
    const p = this.slot().then((got) => (got ? this.runOne(key, gitDir, ancestor, descendant) : null));
    this.pending.set(key, p);
    const done = () => {
      if (this.pending.get(key) === p) this.pending.delete(key);
    };
    p.then(done, done);
    return p;
  }

  clear(): void {
    this.known.clear();
    this.pending.clear();
  }

  private async runOne(key: string, gitDir: string, ancestor: string, descendant: string): Promise<boolean | null> {
    let answer: boolean | null = null;
    try {
      answer = await this.run(gitDir, ancestor, descendant, ANCESTRY_MS);
    } catch {
      answer = null; // the runner must not throw; a failure is "could not tell"
    }
    this.release();
    if (answer !== null) {
      this.known.set(key, answer);
      if (this.known.size > this.max) {
        const oldest = this.known.keys().next();
        if (!oldest.done) this.known.delete(oldest.value);
      }
    }
    return answer;
  }

  /** True when a slot is taken for the caller; false when the queue is full or the wait ran out. */
  private slot(): Promise<boolean> {
    if (this.running < this.limit) {
      this.running++;
      return Promise.resolve(true);
    }
    if (this.waiting.length >= this.queueMax) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const w: Waiter = {
        start: () => {
          clearTimeout(w.timer);
          resolve(true);
        },
        timer: setTimeout(() => {
          const i = this.waiting.indexOf(w);
          if (i >= 0) this.waiting.splice(i, 1);
          resolve(false);
        }, this.waitMs),
      };
      w.timer.unref();
      this.waiting.push(w);
    });
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) next.start(); // the slot passes on to the next waiter
    else this.running--;
  }
}

const shared = new AncestryChecks();

/** Is `ancestor` part of the history of `descendant` in the bare repository `gitDir`? null when git cannot tell. */
export function isAncestor(gitDir: string, ancestor: string, descendant: string): Promise<boolean | null> {
  return shared.check(gitDir, ancestor, descendant);
}

/** The checker the routes share (4 running, 50 waiting, one memo). */
export function sharedAncestryChecks(): AncestryChecks {
  return shared;
}

/** One time limit for a whole request (#1815): `late` settles when it runs out; `stop` clears the timer. */
export interface CheckBudget {
  late: Promise<void>;
  passed(): boolean;
  stop(): void;
}

export function checkBudget(ms: number): CheckBudget {
  let over = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      over = true;
      resolve();
    }, Math.max(0, ms));
    timer.unref();
  });
  return { late, passed: () => over, stop: () => clearTimeout(timer) };
}

const LATE = Symbol("late");

export function clearAncestryChecks(): void {
  shared.clear();
}

export interface DeployedWhere {
  name: string;
  github_environment: string;
  production: boolean;
  deployed: boolean | null;
  reason: string;
  sha?: string;
  /** The check of the running app after the deploy (#1933), joined by the routes (#1934). */
  check?: SmokeView;
}

export interface RunEnvironmentsAnswer {
  commit: string | null;
  environments: DeployedWhere[];
  readAt?: string;
  error?: string;
}

/** The answer for one run. `gitDir` is asked at most once, and only when a deployed commit differs from the run's. */
export async function whereDeployed(
  commit: string | undefined,
  answer: EnvironmentsAnswer,
  gitDir: () => string | undefined,
  checker: Pick<AncestryChecks, "check"> = shared,
  budget?: CheckBudget,
): Promise<RunEnvironmentsAnswer> {
  let dir: string | undefined;
  let asked = false;
  const mirror = () => {
    if (!asked) {
      asked = true;
      const d = gitDir();
      dir = d && existsSync(d) ? d : undefined;
    }
    return dir;
  };
  const environments = await Promise.all(
    answer.environments.map(async (e): Promise<DeployedWhere> => {
      const base = { name: e.name, github_environment: e.github_environment, production: e.production };
      const d = e.deployed;
      if (d.state === "unknown") return { ...base, deployed: null, reason: d.reason };
      if (d.state === "none") return { ...base, deployed: false, reason: NOTHING_DEPLOYED };
      if (!commit) return { ...base, deployed: null, reason: NO_COMMIT, sha: d.sha };
      if (d.sha === commit) return { ...base, deployed: true, reason: DEPLOYED, sha: d.sha };
      const m = mirror();
      if (!m) return { ...base, deployed: null, reason: NO_MIRROR, sha: d.sha };
      if (budget?.passed()) return { ...base, deployed: null, reason: OUT_OF_TIME, sha: d.sha };
      // a check that loses the race keeps running in the shared checker, so its answer is remembered for the next read
      const r = budget ? await Promise.race([checker.check(m, commit, d.sha), budget.late.then(() => LATE)]) : await checker.check(m, commit, d.sha);
      if (r === LATE) return { ...base, deployed: null, reason: OUT_OF_TIME, sha: d.sha };
      if (r === true) return { ...base, deployed: true, reason: DEPLOYED, sha: d.sha };
      if (r === false) return { ...base, deployed: false, reason: NOT_YET, sha: d.sha };
      return { ...base, deployed: null, reason: NOT_TOLD, sha: d.sha };
    }),
  );
  const out: RunEnvironmentsAnswer = { commit: commit ?? null, environments };
  if (answer.readAt) out.readAt = answer.readAt;
  if (answer.error) out.error = answer.error;
  return out;
}
