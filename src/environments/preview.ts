import { randomUUID } from "node:crypto";
import { readDeployToken, type DeployTokenRead } from "../auth/deploy-token.js";
import { withAuthLock } from "../auth/store.js";
import { isImportPaused } from "../data/import-pause.js";
import { withGhEnv } from "../github.js";
import { deployEnv, ghDeployGitHub, GitHubFailed, runState, type DeployGitHub, type DeployGitHubFactory } from "./deploy-github.js";
import { DISPATCH_FAILED, DISPATCH_UNKNOWN, INTERRUPTED, NO_TOKEN, TOKEN_UNREADABLE } from "./deploy-text.js";
import {
  allRecords, forgetVerifiedPreviews, isHttpsUrl, isPreviewVerified, previewRecordOf, readPreviews, recordsOf, replayPreviewAudits, replayPreviewEnvironmentPending, saveRecordLocked,
  unverifyPreview, verifyPreview, type PreviewRecord, type PreviewRepos,
} from "./preview-store.js";
import { ghDeploymentReader, readDeployed, type Deployed, type DeploymentReader } from "./read.js";

/**
 * Previews of waiting stories (#1791). A story run that waits for a person, on a branch that is on GitHub, in a repository that names a
 * `preview_environment`, gets that environment's workflow started for the branch (inputs `ref` = the commit, `environment` =
 * `preview-<issue>`). It runs on the server, never as a flow step, so the stored deploy token reaches only one `gh` child. One sweep
 * every 30 s starts and follows. A commit is started once per story; a failed or slow preview never holds the run. Every reason is a
 * fixed sentence: text from `gh` or GitHub is never passed on. The Foundry never deletes a preview environment.
 */

export const TICK_MS = 30_000;
export const PREVIEW_MS = 1_200_000;
export const BRANCH_EVERY_MS = 120_000;
export const MAX_PER_TICK = 10;
export const MAX_CONCURRENT = 3;
export const FOLLOW_PER_TICK = 30;
/** A saved "ready" that is not confirmed yet is asked again after 1 minute, then twice as long each time, at most 1 hour apart. */
export const VERIFY_FIRST_MS = 60_000;
export const VERIFY_MAX_MS = 3_600_000;
const READ_MS = 30_000;
const CALL_MS = 10_000;

export const PREVIEW_FAILED = "the preview workflow failed; check the Actions page of the repository";
export const PREVIEW_SLOW = "the preview was not ready after 20 minutes; check the Actions page of the repository";
export const NO_HTTPS = "the preview deployment has no https:// link, so no link is shown";
export const NOT_PREVIEWABLE = "the preview environment is not in the environments list or has no workflow";
export const BRANCH_FAILED = "GitHub could not be asked about the branch; it is asked again at the next check";

export interface PreviewCandidate {
  runId: string;
  owner?: string;
  githubRepo: string;
  issue: number;
  branch: string;
  /** The name of the preview environment. */
  name: string;
  /** Its entry of the environments list, when it is there. */
  environment?: { name: string; github_environment: string; workflow?: string };
}

export interface PreviewServiceOptions {
  candidates: () => PreviewCandidate[] | Promise<PreviewCandidate[]>;
  home: string;
  github?: DeployGitHubFactory;
  token?: (log?: (m: string) => void) => Promise<DeployTokenRead>;
  reader?: DeploymentReader;
  now?: () => number;
  log?: (m: string) => void;
  /** The server is retiring: nothing is done. */
  off?: () => boolean;
  /** Is a start held (the import pause)? Defaults to the file in `home`. Following open previews goes on. */
  paused?: () => boolean;
  /** `scf watch`: a sweep only checks saved "ready" records against GitHub, in memory; it starts, saves and writes nothing. */
  verifyOnly?: boolean;
}

const isoOf = (ms: number): string => new Date(ms).toISOString();
const byTime = (a: number, b: number): number => a - b;

/** Runs `fn` for the items, at most `limit` at a time; a failure of one does not stop the others. */
export async function pool<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next++] as T;
      try {
        await fn(item);
      } catch {
        // each handler logs its own failure
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
}

export class PreviewEnvService {
  private readonly github: DeployGitHubFactory;
  private readonly token: NonNullable<PreviewServiceOptions["token"]>;
  private readonly now: () => number;
  private readonly reader: DeploymentReader;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private stopped = false;
  private replayed = false;
  /** Intents written up to now are leftovers; a later one may belong to a running request. */
  private readonly bornAt = Date.now();
  /** The starts of this process: a `starting` record that is not here was cut off. */
  private readonly mine = new Set<string>();
  /** When a run was last looked at on GitHub, by repository, issue and run. */
  private readonly checked = new Map<string, number>();
  /** When each queued preview was last read, by record id: the one read longest ago goes first. */
  private readonly followed = new Map<string, number>();
  /**
   * The saved "ready" records that need checking (not verified in this process), by record id: when to ask next and how long
   * was waited. A record that is not here is due now. The age of the record does not count.
   */
  private readonly recheck = new Map<string, { due: number; wait: number }>();
  /** The commit each branch was last seen at, by repository, issue and branch (in memory; the next check fills it after a restart). */
  private readonly heads = new Map<string, string>();
  /** Results that could not be saved yet: saved at the next tick. */
  private readonly unsaved = new Map<string, { githubRepo: string; rec: PreviewRecord; audit?: { result: "ok" | "failed" } }>();

  constructor(private readonly o: PreviewServiceOptions) {
    this.github = o.github ?? ghDeployGitHub;
    this.token = o.token ?? readDeployToken;
    this.now = o.now ?? Date.now;
    this.reader = o.reader ?? ghDeploymentReader();
    forgetVerifiedPreviews(); // a new service has seen nothing yet
  }

  private log(m: string): void {
    this.o.log?.(m);
  }

  /** The commit a branch of a story was last seen at, when a check has seen it (the run page shows that commit's preview). */
  headOf(githubRepo: string, issue: number, branch: string): string | undefined {
    return this.heads.get(`${githubRepo.toLowerCase()}\u0000${issue}\u0000${branch}`);
  }

  private off(): boolean {
    return this.stopped || this.o.off?.() === true;
  }

  private paused(): boolean {
    return this.o.paused ? this.o.paused() : isImportPaused(this.o.home);
  }

  /** The sweep every `everyMs`. It does not keep the process alive. */
  start(everyMs: number = TICK_MS): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => void this.tick(), everyMs);
    this.timer.unref();
  }

  /** No new start; resolves when the sweep in progress has ended. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.running;
  }

  /** One sweep. Never throws; a sweep that is still running is not started twice. */
  tick(): Promise<void> {
    if (this.running) return this.running;
    const run = this.sweep().catch((e: unknown) => {
      this.log(`preview: a check failed (${e instanceof Error ? e.name : "error"})`);
    });
    this.running = run.finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private save(githubRepo: string, rec: PreviewRecord, audit?: { result: "ok" | "failed" }): boolean {
    try {
      withAuthLock(() => saveRecordLocked(githubRepo, rec, audit));
      this.unsaved.delete(rec.id);
      return true;
    } catch {
      this.unsaved.set(rec.id, { githubRepo, rec, ...(audit ? { audit } : {}) });
      this.log("preview: a record could not be saved; it is saved at the next check");
      return false;
    }
  }

  private async sweep(): Promise<void> {
    if (this.off()) return;
    if (!this.replayed && !this.o.verifyOnly) {
      this.replayed = true;
      replayPreviewEnvironmentPending(this.bornAt);
      replayPreviewAudits();
    }
    for (const u of [...this.unsaved.values()]) {
      if (this.off()) return;
      this.save(u.githubRepo, u.rec, u.audit);
    }
    let repos: PreviewRepos;
    try {
      repos = readPreviews();
    } catch {
      this.log("preview: the stored previews could not be read; see the server log");
      return;
    }
    const all = allRecords(repos);
    if (this.o.verifyOnly) return void (await this.verifyReady(all)); // only checks saved "ready" records, writes nothing
    const now = this.now();
    // cut-off starts first: no GitHub call, so nothing can delay them
    for (const { githubRepo, rec } of all) {
      if (rec.state === "starting" && !this.mine.has(rec.id)) {
        this.save(githubRepo, { ...rec, state: "failed", reason: INTERRUPTED, checkedAt: isoOf(now) }, { result: "failed" });
      }
    }
    const queued = all.filter((x) => x.rec.state === "queued");
    const late = queued.filter((x) => now - Date.parse(x.rec.startedAt) >= PREVIEW_MS);
    // a preview past its 20 minutes gets one last look at its deployment before it is called slow
    if (late.length > 0 && !this.off()) await this.followAll(late.slice(0, FOLLOW_PER_TICK), true);
    const open = queued.filter((x) => now - Date.parse(x.rec.startedAt) < PREVIEW_MS);
    // fair polling: the records looked at longest ago go first, so a crowd of unresolved ones cannot hide the others
    const ids = new Set(queued.map((x) => x.rec.id));
    for (const id of this.followed.keys()) if (!ids.has(id)) this.followed.delete(id);
    const turn = [...open].sort((a, b) => byTime(this.followed.get(a.rec.id) ?? 0, this.followed.get(b.rec.id) ?? 0)).slice(0, FOLLOW_PER_TICK);
    for (const x of turn) this.followed.set(x.rec.id, now);
    if (turn.length > 0 && !this.off()) await this.followAll(turn, false);
    if (!this.off()) await this.verifyReady(all);
    if (this.off() || this.paused()) return;
    let list: PreviewCandidate[];
    try {
      list = await this.o.candidates();
    } catch {
      this.log("preview: the waiting runs could not be listed");
      return;
    }
    const due = list
      .filter((c) => now - (this.checked.get(this.keyOf(c)) ?? 0) >= BRANCH_EVERY_MS)
      .sort((a, b) => byTime(this.checked.get(this.keyOf(a)) ?? 0, this.checked.get(this.keyOf(b)) ?? 0))
      .slice(0, MAX_PER_TICK);
    await pool(due, MAX_CONCURRENT, async (c) => {
      if (this.off()) return;
      try {
        await this.startOne(c);
      } catch {
        this.log(`preview: the start for issue ${c.issue} failed`);
      }
    });
    this.forgetOld(now);
  }

  /**
   * A saved "ready" record is either verified (this process has seen its environment serve its commit and link) or needs checking
   * (after a restart: every one). One that needs checking is asked again, with a growing wait, until it is verified or the record
   * is replaced, dropped or no longer "ready". An in-progress deployment, another commit or a failed read all just mean: later.
   */
  private async verifyReady(all: { githubRepo: string; rec: PreviewRecord }[]): Promise<void> {
    const open = all.filter((x) => x.rec.state === "ready" && !isPreviewVerified(x.rec.id));
    const ids = new Set(open.map((x) => x.rec.id));
    for (const id of this.recheck.keys()) if (!ids.has(id)) this.recheck.delete(id);
    const now = this.now();
    const dueAt = (id: string): number => this.recheck.get(id)?.due ?? 0;
    // one read per environment
    const envs = new Map<string, { githubRepo: string; environment: string; recs: PreviewRecord[] }>();
    for (const { githubRepo, rec } of open.filter((x) => dueAt(x.rec.id) <= now).sort((a, b) => byTime(dueAt(a.rec.id), dueAt(b.rec.id)))) {
      const key = `${githubRepo}\u0000${rec.githubEnvironment}`;
      const env = envs.get(key) ?? { githubRepo, environment: rec.githubEnvironment, recs: [] };
      env.recs.push(rec);
      envs.set(key, env);
    }
    if (envs.size === 0) return;
    const t = await this.tokenValue();
    if (!("value" in t)) return;
    await pool([...envs.values()].slice(0, FOLLOW_PER_TICK), MAX_CONCURRENT, async (env) => {
      if (this.off()) return;
      // the next turn is set first: a read that fails is just tried later
      for (const rec of env.recs) {
        const before = this.recheck.get(rec.id)?.wait;
        const wait = before === undefined ? VERIFY_FIRST_MS : Math.min(before * 2, VERIFY_MAX_MS);
        this.recheck.set(rec.id, { due: this.now() + wait, wait });
      }
      const { deployed } = await this.readEnvironment(env.githubRepo, env.environment, t.value);
      for (const rec of env.recs) this.confirm(env.githubRepo, rec, deployed);
    });
  }

  /**
   * Marks a saved "ready" record as verified when the environment serves its commit with an https:// link. A new link is saved
   * first; when that write fails the record stays unverified, so the old link is not shown.
   */
  private confirm(githubRepo: string, rec: PreviewRecord, deployed: Deployed): void {
    if (deployed.state !== "deployed" || deployed.sha !== rec.commit || !isHttpsUrl(deployed.url)) return;
    if (deployed.url !== rec.url && this.o.verifyOnly) return; // writes nothing: the server saves the new link
    if (deployed.url !== rec.url && !this.save(githubRepo, { ...rec, url: deployed.url, checkedAt: isoOf(this.now()) })) {
      this.unsaved.delete(rec.id); // the next check reads it again
      return;
    }
    verifyPreview(rec.id);
    this.recheck.delete(rec.id);
  }

  /** The saved link is hidden at once, without a write, and checked again from the next sweep on. */
  private doubt(rec: PreviewRecord): void {
    unverifyPreview(rec.id);
    this.recheck.delete(rec.id);
  }

  private keyOf(c: Pick<PreviewCandidate, "githubRepo" | "issue" | "runId">): string {
    return `${c.githubRepo.toLowerCase()}\u0000${c.issue}\u0000${c.runId}`;
  }

  private forgetOld(now: number): void {
    if (this.checked.size < 1000) return;
    for (const [k, t] of this.checked) if (now - t > BRANCH_EVERY_MS) this.checked.delete(k);
  }

  /** The token, or the fixed reason why there is none. */
  private async tokenValue(): Promise<{ value: string } | { reason: string }> {
    const read = await this.token((m) => this.log(m));
    if (read.state === "stored") return { value: read.value };
    if (read.state === "unreadable") return { reason: TOKEN_UNREADABLE };
    return { reason: NO_TOKEN };
  }

  private record(c: PreviewCandidate, o: Partial<PreviewRecord> & Pick<PreviewRecord, "state">): PreviewRecord {
    const at = isoOf(this.now());
    return {
      id: randomUUID(),
      issue: c.issue,
      runId: c.runId,
      environment: c.environment?.name ?? c.name,
      githubEnvironment: `preview-${c.issue}`,
      workflow: c.environment?.workflow ?? "unknown.yml",
      branch: c.branch,
      by: c.owner ?? "cli",
      startedAt: at,
      checkedAt: at,
      ...o,
    };
  }

  /** A start that failed before the commit was known: one record per run and reason, with its one audit line. */
  private failedBefore(c: PreviewCandidate, reason: string): void {
    const have = recordsOf(readPreviews(), c.githubRepo, c.issue).find((r) => r.runId === c.runId && r.commit === undefined);
    if (have?.reason === reason) return;
    this.save(c.githubRepo, this.record(c, { state: "failed", reason }), { result: "failed" });
  }

  private async startOne(c: PreviewCandidate): Promise<void> {
    this.checked.set(this.keyOf(c), this.now());
    const workflow = c.environment?.workflow;
    if (!c.environment || !workflow) {
      this.failedBefore(c, NOT_PREVIEWABLE);
      return;
    }
    const t = await this.tokenValue();
    if (!("value" in t)) {
      this.failedBefore(c, t.reason);
      return;
    }
    const github: DeployGitHub = this.github(t.value);
    let sha: string | "gone";
    try {
      sha = await github.branchCommit(c.githubRepo, c.branch);
    } catch {
      // one failed record per run and reason; the branch is asked again at the next check, and a commit later supersedes it
      this.failedBefore(c, BRANCH_FAILED);
      return;
    }
    if (sha === "gone") return;
    this.heads.set(`${c.githubRepo.toLowerCase()}\u0000${c.issue}\u0000${c.branch}`, sha);
    const prior = previewRecordOf(readPreviews(), c.githubRepo, c.issue, sha);
    if (prior && !(await this.movedOn(c, prior, t.value))) return;
    // the pause is looked at again right before the dispatch
    if (this.off() || this.paused()) return;
    const rec = this.record(c, { state: "starting", commit: sha });
    if (!this.save(c.githubRepo, rec)) {
      this.unsaved.delete(rec.id); // nothing was sent: there is nothing to record
      return;
    }
    this.mine.add(rec.id);
    let result: { rec: PreviewRecord; ok: boolean };
    try {
      const answer = await github.dispatch(c.githubRepo, workflow, {
        ref: c.branch,
        inputs: { ref: sha, environment: `preview-${c.issue}` },
        return_run_details: true,
      });
      result = { ok: true, rec: { ...rec, state: "queued", checkedAt: isoOf(this.now()), ...(answer.runId ? { ghRunId: answer.runId } : {}) } };
    } catch (e) {
      const refused = e instanceof GitHubFailed && e.kind === "failed";
      result = { ok: false, rec: { ...rec, state: "failed", checkedAt: isoOf(this.now()), reason: refused ? DISPATCH_FAILED : DISPATCH_UNKNOWN } };
    }
    this.save(c.githubRepo, result.rec, { result: result.ok ? "ok" : "failed" });
  }

  /**
   * Reads the queued previews. With `final` they are past their 20 minutes: one last look, and whatever it does not settle
   * (ready, failed) is called slow, also when there is no token or the read fails.
   */
  private async followAll(open: { githubRepo: string; rec: PreviewRecord }[], final: boolean): Promise<void> {
    const slow = (x: { githubRepo: string; rec: PreviewRecord }): void => {
      this.save(x.githubRepo, { ...x.rec, state: "slow", reason: PREVIEW_SLOW, checkedAt: isoOf(this.now()) });
    };
    let t: Awaited<ReturnType<PreviewEnvService["tokenValue"]>> | undefined;
    try {
      t = await this.tokenValue();
    } catch {
      t = undefined;
    }
    if (!t || !("value" in t)) {
      if (final) for (const x of open) slow(x);
      return;
    }
    const { value } = t;
    await pool(open, MAX_CONCURRENT, async (x) => {
      if (this.off()) return;
      let settled = false;
      try {
        settled = await this.follow(x.githubRepo, x.rec, value);
      } catch {
        // read again at the next check
      }
      if (final && !settled) slow(x);
    });
  }

  /** The deployments of a story's environment as GitHub says them now, and the raw link of the success status that was read. */
  private async readEnvironment(githubRepo: string, environment: string, token: string): Promise<{ deployed: Deployed; rawUrl: unknown }> {
    // the newest successful status of the deployment in `readDeployed` is the last one read that said "success": its raw link is kept
    let rawUrl: unknown;
    const reader: DeploymentReader = {
      deployments: (repo, env, page, ms) => this.reader.deployments(repo, env, page, ms),
      statuses: async (repo, id, ms) => {
        const out = await this.reader.statuses(repo, id, ms);
        const newest: unknown = Array.isArray(out) ? out[0] : undefined;
        if (typeof newest === "object" && newest !== null && (newest as { state?: unknown }).state === "success") rawUrl = (newest as { environment_url?: unknown }).environment_url;
        return out;
      },
    };
    const deployed = await withGhEnv({ env: deployEnv(token), stamp: "preview" }, () =>
      readDeployed(githubRepo, environment, reader, { deadline: this.now() + READ_MS, now: this.now, callMs: CALL_MS }),
    );
    return { deployed, rawUrl };
  }

  /** The environment serves the record's commit: ready with its https:// link (an earlier reason is dropped), or failed for another kind of link. False when it has no link yet. */
  private settle(githubRepo: string, rec: PreviewRecord, deployed: Deployed, rawUrl: unknown): boolean {
    const now = this.now();
    const { reason: _earlier, ...rest } = rec;
    if (typeof rawUrl === "string" && rawUrl !== "" && !/^https:\/\//.test(rawUrl)) {
      this.save(githubRepo, { ...rec, state: "failed", reason: NO_HTTPS, checkedAt: isoOf(now) });
      return true;
    }
    if (deployed.state === "deployed" && isHttpsUrl(deployed.url)) {
      verifyPreview(rec.id);
      this.save(githubRepo, { ...rest, state: "ready", url: deployed.url, checkedAt: isoOf(now) });
      return true;
    }
    return false;
  }

  /** Reads one queued preview. True when it was settled (ready or failed) and saved. */
  private async follow(githubRepo: string, rec: PreviewRecord, token: string): Promise<boolean> {
    const now = this.now();
    // a read that fails still lets the run be looked at (#1914)
    const read = await this.readEnvironment(githubRepo, rec.githubEnvironment, token).catch(() => undefined);
    if (read?.deployed.state === "deployed" && read.deployed.sha === rec.commit) return this.settle(githubRepo, rec, read.deployed, read.rawUrl);
    if (rec.ghRunId === undefined) return false;
    const run = runState(await this.github(token).run(githubRepo, rec.ghRunId), { repo: githubRepo, runId: rec.ghRunId });
    if (run?.state !== "failed") return false;
    this.save(githubRepo, { ...rec, state: "failed", reason: PREVIEW_FAILED, checkedAt: isoOf(now) });
    return true;
  }

  /**
   * A commit that has a record is sent again only when another commit was started after it and the environment no longer serves it
   * (the branch went back to an older commit): the saved link would show the other commit. A read that fails changes nothing.
   */
  private async movedOn(c: PreviewCandidate, prior: PreviewRecord, token: string): Promise<boolean> {
    if (prior.state === "starting") return false;
    const newest = recordsOf(readPreviews(), c.githubRepo, c.issue)
      .filter((r) => r.commit !== undefined)
      .sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0))[0];
    if (!newest || newest.id === prior.id) return false;
    let deployed: Deployed | undefined;
    let rawUrl: unknown;
    try {
      ({ deployed, rawUrl } = await this.readEnvironment(c.githubRepo, prior.githubEnvironment, token));
    } catch {
      deployed = undefined;
    }
    if (!deployed || deployed.state === "unknown") {
      // the saved link may show another commit, so it is withheld until a read says what the environment serves
      this.doubt(prior);
      return false;
    }
    if (deployed.state === "deployed" && deployed.sha === prior.commit) {
      // it serves this commit. A record that was called failed or slow can be ready again
      if (prior.state === "ready") this.confirm(c.githubRepo, prior, deployed);
      else this.settle(c.githubRepo, prior, deployed, rawUrl);
      return false;
    }
    this.doubt(prior); // it serves another commit: hidden even when the replacement cannot be saved
    return true;
  }
}
