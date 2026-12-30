import { randomUUID } from "node:crypto";
import { readDeployToken, type DeployTokenRead } from "../auth/deploy-token.js";
import { withAuthLock } from "../auth/store.js";
import { isImportPaused } from "../data/import-pause.js";
import { withGhEnv } from "../github.js";
import type { ProbeOnce } from "../product-faults/probe.js";
import { artifactList, deployEnv, ghDeployGitHub, ghRunArtifacts, GitHubFailed, runState, type DeployGitHubFactory } from "./deploy-github.js";
import { DISPATCH_FAILED, DISPATCH_UNKNOWN, NO_TOKEN, TOKEN_UNREADABLE } from "./deploy-text.js";
import { pool } from "./preview.js";
import { ghDeploymentReader, readDeployed, type DeploymentReader } from "./read.js";
import {
  ARTIFACTS_FAILED, checkAddress, INTERRUPTED_CHECK, judge, NO_ADDRESS, NOT_SERVED, PATH_MS, runPathChecks, smokeUrls, SMOKE_NO_RUN, TOO_LONG,
  WORKFLOW_HELD, WORKFLOW_INTERRUPTED, WORKFLOW_NOT_SAVED, type Verdict,
} from "./smoke.js";
import { allChecks, hasSource, readChecks, replaySmokeAudits, saveCheckLocked, WINDOW_MS, type CheckRecord } from "./smoke-store.js";

/**
 * The check of the running app after a deploy or a ready preview (#1933). One sweep every 30 s: it recovers a start that was cut off,
 * follows the smoke workflows that are still open, then checks the new targets (the address and its smoke paths, then the workflow).
 * It runs on the server, never as a flow step, so the deploy token reaches only one `gh` child. Each source is checked once.
 * Every reason is a fixed sentence: text from `gh`, GitHub or the app is never passed on.
 */

export const TICK_MS = 30_000;
export const MAX_PER_TICK = 10;
export const MAX_CONCURRENT = 3;
export const FOLLOW_PER_TICK = 30;
export const RETRY_MS = 300_000;
export const FOLLOW_MAX_MS = 7_200_000;
export const STOP_WAIT_MS = 20_000;
export { WINDOW_MS };
const READ_MS = 30_000;
const CALL_MS = 10_000;

export interface SmokeTarget {
  source: "deploy" | "preview";
  sourceId: string;
  githubRepo: string;
  /** The key of the environment in the store: the environment name, or `preview-<issue>`. */
  env: string;
  /** The Foundry's name of the environment, as shown. */
  environment: string;
  githubEnvironment: string;
  commit: string;
  ref: string;
  by: string;
  /** When the deploy succeeded or the preview was ready (ms). */
  doneAt: number;
  /** A preview's link; a deploy's address is read from GitHub. */
  address?: string;
  issue?: number;
  runId?: string;
  smoke: { paths: string[]; workflow?: string };
}

export interface SmokeServiceOptions {
  targets: (now: number) => SmokeTarget[] | Promise<SmokeTarget[]>;
  home: string;
  github?: DeployGitHubFactory;
  artifacts?: (token: string, repo: string, runId: number) => Promise<unknown>;
  token?: (log?: (m: string) => void) => Promise<DeployTokenRead>;
  reader?: DeploymentReader;
  probe?: ProbeOnce;
  /** The limit of one request (ms). */
  pathMs?: number;
  /** How long `stop()` waits for a check that is running (ms). */
  stopWaitMs?: number;
  now?: () => number;
  log?: (m: string) => void;
  /** The server is retiring: nothing is done. */
  off?: () => boolean;
  /** Is a start held (the import pause)? Defaults to the file in `home`. */
  paused?: () => boolean;
}

type Workflow = NonNullable<CheckRecord["workflow"]>;
type Saved = "saved" | "refused" | "failed";

const isoOf = (ms: number): string => new Date(ms).toISOString();
const byTime = (a: number, b: number): number => a - b;

export class SmokeService {
  private readonly github: DeployGitHubFactory;
  private readonly token: NonNullable<SmokeServiceOptions["token"]>;
  private readonly artifacts: NonNullable<SmokeServiceOptions["artifacts"]>;
  private readonly reader: DeploymentReader;
  private readonly now: () => number;
  private readonly cancel = new AbortController();
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private stopped = false;
  private replayed = false;
  /** The checks of this process: a `starting` record that is not here was cut off by a restart. */
  private readonly mine = new Set<string>();
  /** The sources this process has taken (in memory; the store keeps the rest). */
  private readonly done = new Set<string>();
  /** A deploy whose address could not be read is asked again at this time (ms), by source. */
  private readonly retryAt = new Map<string, number>();
  /** When each open workflow was last read, by record id: the one read longest ago goes first. */
  private readonly followed = new Map<string, number>();
  /** Results that could not be saved yet: saved at the next sweep. */
  private readonly unsaved = new Map<string, { githubRepo: string; env: string; rec: CheckRecord; audit?: { result: "ok" | "failed" } }>();

  constructor(private readonly o: SmokeServiceOptions) {
    this.github = o.github ?? ghDeployGitHub;
    this.token = o.token ?? readDeployToken;
    this.artifacts = o.artifacts ?? ghRunArtifacts;
    this.reader = o.reader ?? ghDeploymentReader();
    this.now = o.now ?? Date.now;
  }

  private log(m: string): void {
    this.o.log?.(m);
  }

  private off(): boolean {
    return this.stopped || this.o.off?.() === true;
  }

  private paused(): boolean {
    return this.o.paused ? this.o.paused() : isImportPaused(this.o.home);
  }

  /** Nothing new is started: the service is off, stopped or the import is paused. Looked at again after every wait. */
  private halted(): boolean {
    return this.off() || this.paused();
  }

  /** The sweep every `everyMs`. It does not keep the process alive. */
  start(everyMs: number = TICK_MS): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => void this.tick(), everyMs);
    this.timer.unref();
  }

  /** No new work; waits at most `stopWaitMs` for the sweep in progress, then cuts its requests off. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    const running = this.running;
    if (running) {
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.o.stopWaitMs ?? STOP_WAIT_MS);
        timer.unref();
      });
      try {
        await Promise.race([running, late]);
      } finally {
        clearTimeout(timer);
      }
    }
    this.cancel.abort();
  }

  /** One sweep. Never throws; a sweep that is still running is not started twice. */
  tick(): Promise<void> {
    if (this.running) return this.running;
    const run = this.sweep().catch((e: unknown) => {
      this.log(`smoke: a sweep failed (${e instanceof Error ? e.name : "error"})`);
    });
    this.running = run.finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private save(githubRepo: string, env: string, rec: CheckRecord, audit?: { result: "ok" | "failed" }): Saved {
    try {
      const ok = withAuthLock(() => saveCheckLocked(githubRepo, env, rec, audit, (m) => this.log(m)));
      this.unsaved.delete(rec.id);
      return ok ? "saved" : "refused";
    } catch {
      this.unsaved.set(rec.id, { githubRepo, env, rec, ...(audit ? { audit } : {}) });
      this.log("smoke: a record could not be saved; it is saved at the next sweep");
      return "failed";
    }
  }

  private async tokenValue(): Promise<{ value: string } | { reason: string }> {
    try {
      const read = await this.token((m) => this.log(m));
      if (read.state === "stored") return { value: read.value };
      if (read.state === "unreadable") return { reason: TOKEN_UNREADABLE };
    } catch {
      return { reason: TOKEN_UNREADABLE };
    }
    return { reason: NO_TOKEN };
  }

  private async sweep(): Promise<void> {
    if (this.halted()) return;
    // an owed audit line is written before anything else, and tried again at every sweep until it is written
    if (!this.replayed) this.replayed = replaySmokeAudits();
    for (const u of [...this.unsaved.values()]) {
      if (this.halted()) return;
      const r = this.save(u.githubRepo, u.env, u.rec, u.audit);
      if (r === "refused") this.unsaved.delete(u.rec.id);
    }
    let checks: ReturnType<typeof allChecks>;
    try {
      checks = allChecks(readChecks());
    } catch {
      this.log("smoke: the stored checks could not be read; see the server log");
      return;
    }
    const now = this.now();
    for (const x of checks) {
      if (x.rec.state === "starting" && !this.mine.has(x.rec.id)) this.recover(x);
    }
    const open = allChecks(readChecks())
      .filter((x) => x.rec.workflow?.state === "queued" || x.rec.workflow?.state === "running")
      .sort((a, b) => byTime(this.followed.get(a.rec.id) ?? 0, this.followed.get(b.rec.id) ?? 0))
      .slice(0, FOLLOW_PER_TICK);
    for (const x of open) this.followed.set(x.rec.id, now);
    await pool(open, MAX_CONCURRENT, async (x) => {
      if (this.halted()) return;
      try {
        await this.follow(x);
      } catch {
        this.log("smoke: a smoke workflow could not be followed; it is asked again at the next sweep");
      }
    });
    if (this.halted()) return;
    let repos: ReturnType<typeof readChecks>;
    try {
      repos = readChecks();
    } catch {
      this.log("smoke: the stored checks could not be read; see the server log");
      return;
    }
    let list: SmokeTarget[];
    try {
      list = await this.o.targets(now);
    } catch {
      this.log("smoke: the targets could not be listed");
      return;
    }
    const due = list
      .filter((t) => !hasSource(repos, t.githubRepo, t.sourceId) && !this.done.has(t.sourceId) && now - t.doneAt < WINDOW_MS && (this.retryAt.get(t.sourceId) ?? 0) <= now)
      .sort((a, b) => byTime(a.doneAt, b.doneAt))
      .slice(0, MAX_PER_TICK);
    await pool(due, MAX_CONCURRENT, async (t) => {
      if (this.halted()) return;
      try {
        await this.checkOne(t);
      } catch {
        this.log("smoke: a check failed");
      }
    });
  }

  /** A `starting` record that this process did not make: it is unknown, and nothing is sent again. */
  private recover(x: { githubRepo: string; env: string; rec: CheckRecord }): void {
    const { rec } = x;
    const at = isoOf(this.now());
    if (rec.workflow?.state === "starting") {
      const workflow: Workflow = { ...rec.workflow, state: "unknown", reason: WORKFLOW_INTERRUPTED };
      this.save(x.githubRepo, x.env, { ...this.withVerdict(rec, { state: "unknown", reason: WORKFLOW_INTERRUPTED }, at), workflow }, { result: "failed" });
      return;
    }
    this.save(x.githubRepo, x.env, this.withVerdict(rec, { state: "unknown", reason: INTERRUPTED_CHECK }, at));
  }

  private withVerdict(rec: CheckRecord, v: Verdict, at: string): CheckRecord {
    const { failing: _f, reason: _r, ...rest } = rec;
    return { ...rest, state: v.state, checkedAt: at, ...(v.failing ? { failing: v.failing } : {}), ...(v.reason ? { reason: v.reason } : {}) };
  }

  /** Reads the run of an open smoke workflow once; a run that is not settled is asked again at the next sweep. */
  private async follow(x: { githubRepo: string; env: string; rec: CheckRecord }): Promise<void> {
    const { rec } = x;
    const w = rec.workflow;
    if (!w) return;
    const now = this.now();
    const finish = (workflow: Workflow): void => {
      const v = judge(rec.paths, { file: workflow.file, state: workflow.state, ...(workflow.reason ? { reason: workflow.reason } : {}) });
      this.save(x.githubRepo, x.env, { ...this.withVerdict(rec, v, isoOf(now)), workflow });
    };
    if (now - Date.parse(w.startedAt) >= FOLLOW_MAX_MS) return finish({ ...w, state: "unknown", reason: TOO_LONG });
    if (w.runId === undefined) return finish({ ...w, state: "unknown", reason: SMOKE_NO_RUN });
    const t = await this.tokenValue();
    if (!("value" in t) || this.halted()) return;
    let json: unknown;
    try {
      json = await this.github(t.value).run(x.githubRepo, w.runId);
    } catch {
      return;
    }
    if (this.halted()) return;
    const s = runState(json, { repo: x.githubRepo, runId: w.runId });
    if (!s) return;
    if (s.state === "queued" || s.state === "running") {
      if (s.state !== w.state) finish({ ...w, state: s.state });
      return;
    }
    let extra: Partial<Workflow> = {};
    try {
      const list = artifactList(await this.artifacts(t.value, x.githubRepo, w.runId), { repo: x.githubRepo, runId: w.runId });
      extra = list ? { artifacts: list.artifacts, ...(list.left > 0 ? { artifactsLeft: list.left } : {}) } : { artifactsError: ARTIFACTS_FAILED };
    } catch {
      extra = { artifactsError: ARTIFACTS_FAILED };
    }
    if (this.off()) return;
    finish({ ...w, state: s.state, url: s.url, ...extra });
  }

  /** The address of a target: a preview's link, or what GitHub says the environment serves at this commit. */
  private async addressOf(t: SmokeTarget): Promise<{ address: string } | { reason: string } | "later" | "halted"> {
    if (t.source === "preview") return t.address ? { address: t.address } : { reason: NO_ADDRESS };
    const tok = await this.tokenValue();
    if (this.halted()) return "halted";
    if (!("value" in tok)) return "later";
    const token = tok.value;
    const deployed = await withGhEnv({ env: deployEnv(token), stamp: "smoke" }, () =>
      readDeployed(t.githubRepo, t.githubEnvironment, this.reader, { deadline: this.now() + READ_MS, now: this.now, callMs: CALL_MS }),
    );
    if (this.halted()) return "halted";
    if (deployed.state === "unknown") return "later";
    if (deployed.state === "deployed" && deployed.sha === t.commit) return deployed.url ? { address: deployed.url } : { reason: NO_ADDRESS };
    return { reason: NOT_SERVED };
  }

  private async checkOne(t: SmokeTarget): Promise<void> {
    const found = await this.addressOf(t);
    if (found === "halted") return;
    if (found === "later") {
      this.retryAt.set(t.sourceId, this.now() + RETRY_MS);
      return;
    }
    const at = isoOf(this.now());
    const base: CheckRecord = {
      id: randomUUID(), source: t.source, sourceId: t.sourceId, environment: t.environment, githubEnvironment: t.githubEnvironment, commit: t.commit, by: t.by,
      ...(t.issue !== undefined ? { issue: t.issue } : {}), ...(t.runId ? { runId: t.runId } : {}),
      createdAt: at, checkedAt: at, state: "starting", paths: [], skipped: 0,
    };
    const checked = "address" in found ? checkAddress(found.address) : { ok: false as const, reason: found.reason };
    if (!checked.ok) {
      // no request, and the address is not stored: it may hold a sign-in
      if (this.halted()) return;
      this.done.add(t.sourceId);
      this.save(t.githubRepo, t.env, this.withVerdict(base, { state: "unknown", reason: checked.reason }, at));
      return;
    }
    const start: CheckRecord = { ...base, address: checked.url.href };
    if (this.save(t.githubRepo, t.env, start) !== "saved") {
      this.unsaved.delete(start.id); // nothing was sent: there is nothing to record
      return;
    }
    this.mine.add(start.id);
    this.done.add(t.sourceId);
    const { urls, skipped } = smokeUrls(checked.url, t.smoke.paths);
    const paths = await runPathChecks(urls, { timeoutMs: this.o.pathMs ?? PATH_MS, ...(this.o.probe ? { probe: this.o.probe } : {}), signal: this.cancel.signal });
    if (this.cancel.signal.aborted) return; // cut off by the stop: the next start records it as unknown
    const cur: CheckRecord = { ...start, paths, skipped };
    const file = t.smoke.workflow;
    if (!file) return this.finalSave(t, cur, judge(paths));
    if (this.halted()) return this.finalSave(t, cur, judge(paths, undefined, WORKFLOW_HELD));
    const token = await this.tokenValue();
    if (!("value" in token)) return this.finalSave(t, cur, judge(paths, undefined, token.reason));
    const workflow: Workflow = { file, state: "starting", startedAt: isoOf(this.now()) };
    if (this.save(t.githubRepo, t.env, { ...cur, workflow }) !== "saved") return this.finalSave(t, cur, judge(paths, undefined, WORKFLOW_NOT_SAVED));
    // the pause and the stop are looked at again right before the dispatch
    if (this.halted()) return this.finalSave(t, cur, judge(paths, undefined, WORKFLOW_HELD));
    let next: Workflow;
    let result: "ok" | "failed" = "ok";
    try {
      const answer = await this.github(token.value).dispatch(t.githubRepo, file, { ref: t.ref, inputs: { ref: t.commit, environment: t.githubEnvironment }, return_run_details: true });
      next = answer.runId ? { ...workflow, state: "queued", runId: answer.runId, ...(answer.url ? { url: answer.url } : {}) } : { ...workflow, state: "unknown", reason: SMOKE_NO_RUN };
    } catch (e) {
      result = "failed";
      next = { ...workflow, state: "unknown", reason: e instanceof GitHubFailed && e.kind === "failed" ? DISPATCH_FAILED : DISPATCH_UNKNOWN };
    }
    const final: CheckRecord = { ...cur, workflow: next };
    this.finalSave(t, final, judge(paths, { file, state: next.state, ...(next.reason ? { reason: next.reason } : {}) }), { result });
  }

  private finalSave(t: SmokeTarget, rec: CheckRecord, v: Verdict, audit?: { result: "ok" | "failed" }): void {
    const saved = this.save(t.githubRepo, t.env, this.withVerdict(rec, v, isoOf(this.now())), audit);
    if (saved !== "failed") this.mine.delete(rec.id);
  }
}
