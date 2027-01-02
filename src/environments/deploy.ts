import { randomUUID } from "node:crypto";
import { z } from "zod";
import { appendAuditLocked } from "../auth/audit.js";
import { recordRollbackLocked } from "./delivery-history.js";
import { readDeployToken, type DeployTokenRead } from "../auth/deploy-token.js";
import type { RepoRecord } from "../auth/repos.js";
import { githubNameOf } from "../auth/repo-url.js";
import { join } from "node:path";
import { dataHome, StoreError, withAuthLock } from "../auth/store.js";
import { releaseLock } from "../home-migrate.js";
import { DeployRefused, view, type DeployState, type DeployView } from "./deploy-view.js";
import type { RepoEnvironments } from "./config.js";
import { ghDeployGitHub, GitHubFailed, pickRun, runState, FIND_SKEW_MS, type DeployGitHub, type DeployGitHubFactory } from "./deploy-github.js";
import {
  ASK_FAILED, BAD_REF, DISPATCH_FAILED, DISPATCH_UNKNOWN, INTERRUPTED, NO_ENTRY, NO_RUN, NO_RUN_AT_DEADLINE, NO_TOKEN, NOT_GITHUB, NOT_ON_BRANCH,
  NEWER_DEPLOY, RUN_AMBIGUOUS, STARTED_NO_RUN_FOUND, STORE_FAILED, TOKEN_GONE, TOKEN_UNREADABLE, TOO_LONG,
} from "./deploy-text.js";
import {
  auditDetail, journalOf, readRepos, recordOf, replayPendingLocked, saveRecord, siblingOverlaps, takenRuns, writeDeployLocked,
  type AuditResult, type DeployRecord, type Owed, type Repos,
} from "./deploy-store.js";

export { deploysPath, deploysPendingPath, type DeployRecord } from "./deploy-store.js";
export { BAD_REF, DISPATCH_FAILED, DISPATCH_UNKNOWN, NO_TOKEN, NOT_ON_BRANCH } from "./deploy-text.js";

/**
 * Deploying an environment from the repository page (#1790). It runs on the server, never as a flow step, so the stored deploy token
 * reaches only one `gh` child. The newest deploy of each environment is kept in `deploys.json`, keyed by the GitHub repository and the
 * environment name. Every reason or answer is a fixed sentence (deploy-text.ts): text from `gh` or GitHub is never passed on.
 * Order of a start: the checks; a `starting` record (it reserves the environment); the dispatch; the record as `queued`, `failed` or
 * `unknown` with its one audit line (the journal in deploy-store.ts). A start that was cut off is finished as `unknown` at the next start.
 * The `reason` of a `starting` record is the request's note (a rollback's origin, #1793): it goes into the audit line and is never kept.
 * A dispatch that gave no run id: the follower looks for the run by workflow, branch and time; unclear is `unknown` (deploy-github.ts `pickRun`).
 */

export const EVERY_MS = 15_000, FIND_MS = 300_000, MAX_MS = 7_200_000;

export { DeployRefused, type DeployState, type DeployView };
const OPEN: readonly DeployState[] = ["starting", "queued", "running"];
const FOLLOWED: readonly DeployState[] = ["queued", "running"];

const BodySchema = z.strictObject({ ref: z.string().regex(/^[\x21-\x7e]{1,255}$/), dryRun: z.boolean().optional() });

/** The body of a deploy request: `{ ref, dryRun? }`; anything else is a 400. */
export function deployBody(body: unknown): { ref: string; dryRun: boolean } {
  const r = BodySchema.safeParse(body);
  if (!r.success) throw new DeployRefused(400, 'the body is { "ref": a branch name or a 40-character commit, "dryRun": true or false }');
  return { ref: r.data.ref, dryRun: r.data.dryRun === true };
}

export interface DeployAsk {
  rec: Pick<RepoRecord, "id" | "url" | "method" | "settings">;
  entry: RepoEnvironments | undefined;
  env: string;
  body: unknown;
  by: string;
  /** A short note for the audit line (a rollback says where it comes from). Kept in the `starting` record's `reason` until the audit line is written. */
  note?: string;
  /** The deploy that must still be the environment's latest record when the environment is reserved (a rollback, #1793); otherwise 409. */
  latestId?: string;
  /** A rollback (#1794): the deploy it goes back from. Its link is written to the delivery history with the reservation. */
  rollbackOf?: { deployId: string };
}

export interface DeployPlan {
  environment: string;
  ref: string;
  commit: string;
  workflow: string;
  workflowRef: string;
}

interface Prepared extends DeployPlan {
  githubRepo: string;
  githubEnvironment: string;
  github: DeployGitHub;
}

export interface DeployServiceOptions {
  github?: DeployGitHubFactory;
  token?: (log?: (m: string) => void) => Promise<DeployTokenRead>;
  log?: (m: string) => void;
  now?: () => number;
  everyMs?: number;
  findMs?: number;
  maxMs?: number;
  off?: () => boolean;
  /** Called after each follow tick of a deploy (a test waits for it). */
  onTick?: (key: string) => void;
  /**
   * Called inside withAuthLock, before the record of a deploy that succeeded is saved (#1933). A throw stops the save: the earlier
   * record stays and the follower tries again. Default none.
   */
  onSucceeded?: (githubRepo: string, rec: DeployRecord) => void;
}

const keyOf = (githubRepo: string, env: string): string => `${githubRepo}\u0000${env}`;

export class DeployService {
  private readonly github: DeployGitHubFactory;
  private readonly token: NonNullable<DeployServiceOptions["token"]>;
  private readonly now: () => number;
  private readonly everyMs: number;
  private readonly findMs: number;
  private readonly maxMs: number;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly busy = new Set<string>();
  /** The writes that did not happen yet, by key: kept until one succeeds, and retried by the follower. */
  private readonly owed = new Map<string, Owed>();
  /** The run ids an environment held before a new deploy overwrote its record (this process only); they are never taken again. */
  private readonly priorRuns = new Map<string, Set<number>>();
  private stopped = false;
  private lockLeft = false; // a lock folder of this process that could not be removed yet (see freeLock)

  constructor(private readonly o: DeployServiceOptions = {}) {
    this.github = o.github ?? ghDeployGitHub;
    this.token = o.token ?? readDeployToken;
    this.now = o.now ?? Date.now;
    this.everyMs = o.everyMs ?? EVERY_MS;
    this.findMs = o.findMs ?? FIND_MS;
    this.maxMs = o.maxMs ?? MAX_MS;
  }

  private log(m: string): void {
    this.o.log?.(m);
  }

  /** The checks of a deploy, in order. Nothing is saved or sent. Throws DeployRefused. */
  private async prepare(a: DeployAsk, ref: string): Promise<Prepared> {
    if (!a.entry || "error" in a.entry) throw new DeployRefused(409, NO_ENTRY);
    const found = a.entry.environments.find((e) => e.name === a.env);
    if (!found) throw new DeployRefused(409, `${a.env} is not an environment of this repository`);
    const workflow = found.workflow;
    if (!workflow) throw new DeployRefused(409, `${a.env} has no workflow setting; an admin sets one in the environments list`);
    const githubRepo = a.rec.method === "local" ? undefined : githubNameOf(a.rec.url);
    if (!githubRepo) throw new DeployRefused(409, NOT_GITHUB);
    const develop = a.rec.settings?.developBranch ?? "develop";
    const main = a.rec.settings?.mainBranch ?? "main";
    const isCommit = /^[0-9a-fA-F]{40}$/.test(ref);
    if (!isCommit && ref !== develop && ref !== main) throw new DeployRefused(409, BAD_REF);
    this.checkFree(githubRepo, a.env);
    const read = await this.token((m) => this.log(m));
    if (read.state === "missing" || read.state === "invalid") throw new DeployRefused(409, NO_TOKEN);
    if (read.state === "unreadable") throw new DeployRefused(503, TOKEN_UNREADABLE);
    const github = this.github(read.value);
    try {
      let commit: string;
      let workflowRef = ref;
      if (isCommit) {
        commit = ref.toLowerCase();
        const onMain = await github.contains(githubRepo, main, commit);
        if (onMain === true) workflowRef = main;
        else if ((await github.contains(githubRepo, develop, commit)) === true) workflowRef = develop;
        else throw new DeployRefused(409, NOT_ON_BRANCH);
      } else {
        const sha = await github.branchCommit(githubRepo, ref);
        if (sha === "gone") throw new DeployRefused(409, `the branch ${ref} does not exist on GitHub`);
        commit = sha;
      }
      return { githubRepo, github, githubEnvironment: found.github_environment, environment: a.env, ref: isCommit ? commit : ref, commit, workflow, workflowRef };
    } catch (e) {
      if (e instanceof DeployRefused) throw e;
      throw new DeployRefused(502, ASK_FAILED);
    }
  }

  /** The run ids that no deploy of this environment may take: the other environments' runs and this environment's earlier ones. */
  private takenFor(repos: Repos, githubRepo: string, env: string): Set<number> {
    return takenRuns(repos, githubRepo, env, this.priorRuns.get(keyOf(githubRepo, env)));
  }

  /** Another deploy of the same workflow and branch whose look overlaps this one's. */
  private overlapped(repos: Repos, githubRepo: string, rec: DeployRecord): boolean {
    return siblingOverlaps(repos, githubRepo, rec.environment, rec.workflow, rec.workflowRef, Date.parse(rec.startedAt), { skew: FIND_SKEW_MS, findMs: this.findMs });
  }

  /** 409 while a deploy of this environment is open or being started. */
  private checkFree(githubRepo: string, env: string): void {
    const key = keyOf(githubRepo, env);
    let cur: DeployRecord | undefined;
    try {
      cur = recordOf(readRepos(), githubRepo, env);
    } catch (e) {
      this.logStore(e);
      throw new DeployRefused(503, STORE_FAILED);
    }
    if (this.busy.has(key) || (cur && OPEN.includes(cur.state))) throw new DeployRefused(409, `a deploy of ${env} is still running`);
  }

  private logStore(e: unknown): void {
    this.log(e instanceof StoreError ? `deploy: ${e.file.split("/").pop() ?? "file"} ${e.kind}` : "deploy: the deploy state could not be used");
  }

  /** The dry run: every check, and the commit that would be deployed. Nothing is sent, saved or audited. */
  async check(a: DeployAsk): Promise<DeployPlan> {
    const { ref } = deployBody(a.body);
    const p = await this.prepare(a, ref);
    return { environment: p.environment, ref: p.ref, commit: p.commit, workflow: p.workflow, workflowRef: p.workflowRef };
  }

  async start(a: DeployAsk): Promise<DeployView> {
    const { ref } = deployBody(a.body);
    const target = (a.rec.method === "local" ? undefined : githubNameOf(a.rec.url)) ?? a.rec.id;
    let p: Prepared;
    try {
      p = await this.prepare(a, ref);
    } catch (e) {
      if (e instanceof DeployRefused) this.auditRefusal(a, ref, target, [e.message, a.note].filter(Boolean).join(", "));
      throw e;
    }
    const key = keyOf(p.githubRepo, p.environment);
    const rec: DeployRecord = {
      id: randomUUID(),
      environment: p.environment,
      githubEnvironment: p.githubEnvironment,
      workflow: p.workflow,
      workflowRef: p.workflowRef,
      ref: p.ref,
      commit: p.commit,
      by: a.by,
      startedAt: new Date(this.now()).toISOString(),
      state: "starting",
      // the note of the request lives here until the audit line is written (resume() reads it after a crash)
      ...(a.note ? { reason: a.note.slice(0, 400) } : {}),
    };
    try {
      this.reserve(p.githubRepo, rec, key, a.latestId, a.rollbackOf);
    } catch (e) {
      if (e instanceof DeployRefused) this.auditRefusal(a, ref, target, [e.message, a.note].filter(Boolean).join(", "));
      throw e;
    }
    try {
      return await this.dispatchAndSave(p, rec, key);
    } finally {
      // a write that is still owed keeps the environment reserved until the follower writes it
      if (!this.owed.has(key)) this.busy.delete(key);
    }
  }

  /**
   * The auth lock. A lock that cannot be released after the work was done does not undo the work: the value is kept and the failure is
   * logged, so a saved reservation or deploy is never left without its owner (and nothing is sent twice).
   */
  private locked<T>(fn: () => T): T {
    if (this.lockLeft) this.freeLock();
    return withAuthLock(fn, undefined, (e) => {
      this.logStore(e);
      // The lock folder may still be on disk with this process's pid, which no later write can break: release it again here.
      this.lockLeft = true;
      this.freeLock();
    });
  }

  /** Releases a lock folder this process left behind. releaseLock leaves a lock that another live process holds alone. Retried before each lock call. */
  private freeLock(): void {
    try {
      releaseLock(join(dataHome(), "auth.lock"));
      this.lockLeft = false;
    } catch {
      this.log("deploy: the lock could not be released again; it is tried again before the next write");
    }
  }

  /** Under the lock: the environment is free, and the `starting` record is saved. */
  private reserve(githubRepo: string, rec: DeployRecord, key: string, latestId?: string, rollbackOf?: { deployId: string }): void {
    try {
      this.locked(() => {
        replayPendingLocked();
        const repos = readRepos();
        const cur = recordOf(repos, githubRepo, rec.environment);
        if (this.busy.has(key) || (cur && OPEN.includes(cur.state))) throw new DeployRefused(409, `a deploy of ${rec.environment} is still running`);
        // a rollback only replaces the deploy it was proposed for: a newer deploy in between is refused under this same lock
        if (latestId !== undefined && cur?.id !== latestId) throw new DeployRefused(409, NEWER_DEPLOY);
        if (cur?.runId !== undefined) this.priorRuns.set(key, new Set([...(this.priorRuns.get(key) ?? []), cur.runId]));
        // the rollback link is written with the reservation, before the record (#1794): a failed write refuses the rollback
        if (rollbackOf) recordRollbackLocked(githubRepo, rec.environment, { deployId: rollbackOf.deployId, rollbackDeployId: rec.id, at: rec.startedAt });
        saveRecord(repos, githubRepo, rec);
        this.busy.add(key);
      });
    } catch (e) {
      if (e instanceof DeployRefused) throw e;
      this.logStore(e);
      throw new DeployRefused(503, STORE_FAILED);
    }
  }

  private async dispatchAndSave(p: Prepared, start: DeployRecord, key: string): Promise<DeployView> {
    // the `starting` record's reason is the request's note: it goes to the audit line and is not kept in the saved record
    const { reason: note, ...rec } = start;
    let next: DeployRecord;
    let result: AuditResult;
    let sentence: string | undefined;
    try {
      const r = await p.github.dispatch(p.githubRepo, p.workflow, {
        ref: p.workflowRef,
        // the commit that was resolved and recorded, not the branch name: a branch that moves meanwhile cannot change what is deployed
        inputs: { ref: rec.commit, environment: p.githubEnvironment },
        return_run_details: true,
      });
      result = "ok";
      next = r.runId ? { ...rec, state: "queued", runId: r.runId, ...(r.url ? { url: r.url } : {}) } : { ...rec, state: "queued", reason: NO_RUN };
    } catch (e) {
      const refused = e instanceof GitHubFailed && e.kind === "failed";
      result = refused ? "failed" : "unknown";
      sentence = refused ? DISPATCH_FAILED : DISPATCH_UNKNOWN;
      next = { ...rec, state: refused ? "failed" : "unknown", reason: sentence };
    }
    // owed until it is written. A failed write does not stop the follower: it retries at each tick, so the environment is never held forever.
    const auditReason = [sentence, note].filter(Boolean).join(", ");
    this.owed.set(key, { githubRepo: p.githubRepo, rec: next, audit: { result, ...(auditReason ? { reason: auditReason } : {}), target: p.githubRepo } });
    if (!this.settle(key)) this.log("deploy: the deploy state is kept and written again by the next check");
    // followed on every path, also after a failed or unclear dispatch: a write that is still owed is retried by the tick
    this.follow(key, p.githubRepo, rec.environment);
    if (sentence) throw new DeployRefused(502, sentence);
    return view(next);
  }

  /** Writes what is owed for a key (see writeDeployLocked). Never throws: false when it could not be written yet. */
  private settle(key: string): boolean {
    const o = this.owed.get(key);
    if (!o) return true;
    try {
      this.locked(() => {
        replayPendingLocked();
        writeDeployLocked(journalOf(o.githubRepo, o.rec, o.audit));
      });
    } catch (e) {
      this.logStore(e);
      return false;
    }
    this.owed.delete(key);
    this.busy.delete(key);
    return true;
  }

  /** Saves the state of an open deploy that the follower read. Only a deploy that is still the open one changes. */
  private commit(githubRepo: string, rec: DeployRecord): void {
    this.locked(() => {
      replayPendingLocked();
      const repos = readRepos();
      const cur = recordOf(repos, githubRepo, rec.environment);
      if (!cur || cur.id !== rec.id || !FOLLOWED.includes(cur.state)) return;
      // a run id is set once, and never one that another environment or an earlier deploy holds
      if (rec.runId !== cur.runId && (cur.runId !== undefined || (rec.runId !== undefined && this.takenFor(repos, githubRepo, rec.environment).has(rec.runId)))) return;
      // a run is claimed only while no other deploy of this workflow and branch overlaps it: one may have started during the listing
      if (rec.runId !== undefined && cur.runId === undefined && this.overlapped(repos, githubRepo, rec)) {
        const next: DeployRecord = { ...rec, state: "unknown", reason: RUN_AMBIGUOUS };
        delete next.runId;
        delete next.url;
        delete next.checkedAt;
        saveRecord(repos, githubRepo, next);
        return;
      }
      if (rec.state === "succeeded" && this.o.onSucceeded) {
        // queued before the success is saved: a later deploy of this environment cannot drop this one from its check
        try {
          this.o.onSucceeded(githubRepo, rec);
        } catch (e) {
          this.log("deploy: the check after the deploy could not be queued; the success was not saved");
          throw e;
        }
      }
      saveRecord(repos, githubRepo, rec);
    });
  }

  /** One audit line for a request that was refused. Never throws. */
  private auditRefusal(a: DeployAsk, ref: string, target: string, reason: string): void {
    try {
      this.locked(() => {
        replayPendingLocked();
        appendAuditLocked(a.by, { action: "deploy-start", result: "failed", target, detail: auditDetail({ environment: a.env, ref }, "failed", reason) });
      });
    } catch (e) {
      this.logStore(e);
    }
  }

  /** The newest deploy of each environment of a GitHub repository, as stored. Makes no GitHub call. Throws DeployRefused(503) when the file cannot be read. */
  list(githubRepo: string): DeployView[] {
    let repos: Repos;
    try {
      repos = readRepos();
    } catch (e) {
      this.logStore(e);
      throw new DeployRefused(503, STORE_FAILED);
    }
    const out: DeployView[] = [];
    for (const env of Object.keys(repos[githubRepo] ?? {})) {
      const r = recordOf(repos, githubRepo, env);
      if (r) out.push(view(r));
    }
    return out.sort((x, y) => (x.environment < y.environment ? -1 : x.environment > y.environment ? 1 : 0));
  }

  /** One look at the run of an open deploy. Never throws. The deadlines are checked first, so they hold when every call fails. */
  async refresh(githubRepo: string, env: string): Promise<void> {
    try {
      await this.refreshOnce(githubRepo, env);
    } catch (e) {
      this.logStore(e);
    }
  }

  private async refreshOnce(githubRepo: string, env: string): Promise<void> {
    const repos = readRepos();
    const rec = recordOf(repos, githubRepo, env);
    if (!rec || !FOLLOWED.includes(rec.state)) return;
    const age = this.now() - Date.parse(rec.startedAt);
    const give = (reason: string) => this.commit(githubRepo, { ...rec, state: "unknown", reason });
    if (age >= this.maxMs) return give(TOO_LONG);
    if ((rec.runId === undefined || rec.checkedAt === undefined) && age >= this.findMs) return give(rec.runId === undefined ? NO_RUN_AT_DEADLINE : STARTED_NO_RUN_FOUND);
    const read = await this.token((m) => this.log(m));
    if (read.state === "unreadable") return;
    if (read.state !== "stored") return give(TOKEN_GONE);
    const runId = rec.runId;
    const from = Date.parse(rec.startedAt) - FIND_SKEW_MS, to = Date.parse(rec.startedAt) + this.findMs;
    // no run id: the run is looked for by workflow, branch and time; an overlapping deploy of the same workflow and branch makes it unclear
    if (runId === undefined && this.overlapped(repos, githubRepo, rec)) return give(RUN_AMBIGUOUS);
    const github = this.github(read.value);
    let json: unknown;
    try {
      json = runId === undefined ? await github.listRuns(githubRepo, rec.workflow, rec.workflowRef) : await github.run(githubRepo, runId);
    } catch {
      this.log("deploy: the run could not be read from GitHub; it is tried again");
      return;
    }
    const s =
      runId === undefined
        ? pickRun(json, { repo: githubRepo, branch: rec.workflowRef, from, to, taken: this.takenFor(repos, githubRepo, env), head: rec.ref === rec.workflowRef ? rec.commit : undefined })
        : runState(json, { repo: githubRepo, runId });
    if (s === "many") return give(RUN_AMBIGUOUS);
    if (!s) return;
    const next: DeployRecord = { ...rec, state: s.state, runId: s.runId, url: s.url, checkedAt: new Date(this.now()).toISOString() };
    delete next.reason;
    this.commit(githubRepo, next);
  }

  /** Looks at the run again after `everyMs`, unless the service is stopped. */
  private follow(key: string, githubRepo: string, env: string): void {
    if (this.stopped || this.timers.has(key)) return;
    const timer = setTimeout(() => {
      this.timers.delete(key);
      void this.tick(key, githubRepo, env);
    }, this.everyMs);
    timer.unref();
    this.timers.set(key, timer);
  }

  private async tick(key: string, githubRepo: string, env: string): Promise<void> {
    if (!this.o.off?.()) {
      this.settle(key);
      await this.refresh(githubRepo, env);
    }
    let open = this.owed.has(key);
    if (!open) {
      try {
        const cur = recordOf(readRepos(), githubRepo, env);
        open = cur !== undefined && FOLLOWED.includes(cur.state);
      } catch (e) {
        this.logStore(e);
        open = true;
      }
    }
    this.o.onTick?.(key);
    if (open) this.follow(key, githubRepo, env);
  }

  /** At server start: a leftover pending audit line is written, a `starting` record becomes `unknown`, open runs are followed. */
  resume(): void {
    if (this.stopped) return;
    let again = false;
    const open: Array<{ githubRepo: string; env: string }> = [];
    try {
      this.locked(() => {
        // each step stands alone: one that fails is tried again later, and does not stop the others
        try {
          replayPendingLocked();
        } catch (e) {
          this.logStore(e);
          again = true;
        }
        const repos = readRepos();
        for (const githubRepo of Object.keys(repos)) {
          for (const env of Object.keys(repos[githubRepo] ?? {})) {
            const rec = recordOf(repos, githubRepo, env);
            if (!rec) continue;
            const key = keyOf(githubRepo, env);
            // after a failure no more journals are written: the single journal still holds the one that failed, and the retry finishes it first
            if (rec.state === "starting" && !again && !this.busy.has(key) && !this.owed.has(key)) {
              try {
                const next: DeployRecord = { ...rec, state: "unknown", reason: INTERRUPTED };
                // the request's note (a rollback's origin) was kept in the record's reason: it goes into the audit line
                writeDeployLocked(journalOf(githubRepo, next, { result: "unknown", reason: [INTERRUPTED, rec.reason].filter(Boolean).join(", "), target: githubRepo }));
              } catch (e) {
                this.logStore(e);
                again = true;
              }
            } else if (rec.state === "starting" && again) {
              continue; // deferred to the retry
            } else if (FOLLOWED.includes(rec.state)) open.push({ githubRepo, env });
          }
        }
      });
    } catch (e) {
      // a lock that is busy, or a file that cannot be read now: nothing is given up, the start-up check is repeated
      this.logStore(e);
      again = true;
    }
    for (const o of open) this.follow(keyOf(o.githubRepo, o.env), o.githubRepo, o.env);
    if (again) this.retryResume();
  }

  private retryResume(): void {
    const key = "\u0000resume";
    if (this.stopped || this.timers.has(key)) return;
    const timer = setTimeout(() => {
      this.timers.delete(key);
      this.resume();
    }, this.everyMs);
    timer.unref();
    this.timers.set(key, timer);
  }

  /** No new follower is scheduled after this; a start that is under way still saves its result. */
  stop(): void {
    this.stopped = true;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }
}
