import { githubNameOf, validGithubName } from "../auth/repo-url.js";
import type { RepoRecord } from "../auth/repos.js";
import type { Config } from "../config.js";
import { ghReadOnly } from "../gh-retry.js";
import { gh, withGhEnv, type GhSession } from "../github.js";
import { repoGhIdentity } from "../queue/gh-identity.js";
import type { Environment, RepoEnvironments } from "./config.js";

/**
 * What is deployed in each environment of a repository (#1813, part 2 of 4 of #1788). It is read from GitHub's deployments with
 * the repository's own sign-in, never the server's login. Only read calls are made. A reason is always a fixed sentence: text from
 * `gh` is never passed on. "none" is said only when the whole history was read; running out of pages or time is "unknown".
 */

export const CALL_MS = 10_000;
export const REPO_MS = 30_000;
export const PER_PAGE = 20;
export const MAX_PAGES = 5;
export const GOOD_MS = 300_000;
export const FAILED_MS = 60_000;
export const MAX_CACHED = 200;
const MAX_URL = 500;

export const NOT_GITHUB = "this repository is not on GitHub, so it has no deployments";
export const HOST_LOGIN = "this repository uses the server's own GitHub login, which is not used here; set a GitHub token or the GitHub App for it under My repositories";
export const SIGN_IN = "the GitHub sign-in of this repository does not work; check it under My repositories";
export const CALL_FAILED = "the deployments could not be read from GitHub";
export const STATUS_FAILED = "a deployment status could not be read from GitHub";
export const NO_ANSWER = "GitHub did not answer within 10 seconds";
export const BAD_ANSWER = "GitHub's answer could not be read";
export const BAD_SHA = "the deployed commit is not a 40-character commit id";
export const PAGE_LIMIT = "no successful deployment among the newest 100 deployments";
export const TIME_LIMIT = "the read of this repository took longer than 30 seconds";

export type Deployed = { state: "deployed"; sha: string; at?: string; url?: string } | { state: "none" } | { state: "unknown"; reason: string };

export interface EnvironmentState {
  name: string;
  github_environment: string;
  production: boolean;
  deployed: Deployed;
}

export interface EnvironmentsAnswer {
  environments: EnvironmentState[];
  list: Environment[];
  readAt?: string;
  error?: string;
}

export interface DeploymentReader {
  deployments(repo: string, environment: string, page: number, timeoutMs: number): Promise<unknown>;
  statuses(repo: string, deploymentId: number, timeoutMs: number): Promise<unknown>;
}

/** The reader over `gh`: checks its arguments, and only read calls are made. */
export function ghDeploymentReader(): DeploymentReader {
  const run = async (args: string[], timeoutMs: number): Promise<unknown> => {
    if (!ghReadOnly(args)) throw new Error("not a read call");
    return JSON.parse(await gh(args, undefined, timeoutMs)) as unknown;
  };
  return {
    deployments: (repo, environment, page, timeoutMs) => {
      if (!validGithubName(repo)) throw new Error("not a GitHub repository name");
      if (!Number.isSafeInteger(page) || page < 1) throw new Error("not a page number");
      return run(["api", `repos/${repo}/deployments?environment=${encodeURIComponent(environment)}&per_page=${PER_PAGE}&page=${page}`, "--method", "GET"], timeoutMs);
    },
    statuses: (repo, id, timeoutMs) => {
      if (!validGithubName(repo)) throw new Error("not a GitHub repository name");
      if (!Number.isSafeInteger(id) || id < 1) throw new Error("not a deployment id");
      return run(["api", `repos/${repo}/deployments/${id}/statuses?per_page=1`, "--method", "GET"], timeoutMs);
    },
  };
}

class TimedOut extends Error {}

async function bounded<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimedOut("timed out")), Math.max(1, ms));
  });
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

export interface ReadClock {
  deadline: number;
  now: () => number;
  callMs: number;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const unknown = (reason: string): Deployed => ({ state: "unknown", reason });
const SHA_RE = /^[0-9a-f]{40}$/i;

class Stop extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

function timedOut(e: unknown): boolean {
  return e instanceof TimedOut || (isObject(e) && e.killed === true);
}

function validTime(v: unknown): string | undefined {
  return typeof v === "string" && !Number.isNaN(Date.parse(v)) ? v : undefined;
}

function validUrl(v: unknown): string | undefined {
  if (typeof v !== "string" || v.length === 0 || v.length > MAX_URL) return undefined;
  try {
    const u = new URL(v);
    return u.protocol === "https:" || u.protocol === "http:" ? v : undefined;
  } catch {
    return undefined;
  }
}

/** The newest deployment of an environment whose newest status is "success". Never throws. */
export async function readDeployed(repo: string, environment: string, reader: DeploymentReader, o: ReadClock): Promise<Deployed> {
  /** A call with its own limit: the call limit, or what is left of the repository's time. */
  const call = async <T>(make: (ms: number) => Promise<T>, failed: string): Promise<T> => {
    const left = o.deadline - o.now();
    if (left <= 0) throw new Stop(TIME_LIMIT);
    const ms = Math.min(o.callMs, left);
    try {
      return await bounded(Promise.resolve().then(() => make(ms)), ms);
    } catch (e) {
      throw new Stop(timedOut(e) ? (o.deadline - o.now() <= 0 ? TIME_LIMIT : NO_ANSWER) : failed);
    }
  };
  try {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const list = await call((ms) => reader.deployments(repo, environment, page, ms), CALL_FAILED);
      if (!Array.isArray(list)) return unknown(BAD_ANSWER);
      for (const d of list as unknown[]) {
        if (!isObject(d) || typeof d.id !== "number" || !Number.isSafeInteger(d.id) || d.id < 1) return unknown(BAD_ANSWER);
        const id = d.id;
        const statuses = await call((ms) => reader.statuses(repo, id, ms), STATUS_FAILED);
        if (!Array.isArray(statuses)) return unknown(BAD_ANSWER);
        const newest: unknown = statuses[0];
        if (newest === undefined) continue;
        if (!isObject(newest)) return unknown(BAD_ANSWER);
        if (newest.state !== "success") continue;
        if (typeof d.sha !== "string" || !SHA_RE.test(d.sha)) return unknown(BAD_SHA);
        const found: Deployed = { state: "deployed", sha: d.sha.toLowerCase() };
        const at = validTime(newest.created_at) ?? validTime(d.created_at);
        if (at) found.at = at;
        const url = validUrl(newest.environment_url);
        if (url) found.url = url;
        return found;
      }
      if (list.length < PER_PAGE) return { state: "none" };
    }
    return unknown(PAGE_LIMIT);
  } catch (e) {
    return unknown(e instanceof Stop ? e.reason : CALL_FAILED);
  }
}

// ---- the cache -------------------------------------------------------------------------------------------------

export interface Read {
  environments: EnvironmentState[];
  readAt: string;
  failed: boolean;
}

/**
 * Reads kept for a while, by record id. A read that was started before `clear()` never stores its result: the generation it
 * started with is no longer current. Reads of one key that overlap share one pending read. The oldest key goes first past `max`.
 */
export class EnvironmentCache {
  private readonly kept = new Map<string, { at: number; ttl: number; value: Read }>();
  private readonly pending = new Map<string, { generation: number; promise: Promise<Read> }>();
  private generation = 0;

  constructor(private readonly max: number = MAX_CACHED) {}

  get size(): number {
    return this.kept.size;
  }

  clear(): void {
    this.generation++;
    this.kept.clear();
    this.pending.clear();
  }

  async read(key: string, now: () => number, make: () => Promise<Read>): Promise<Read> {
    const hit = this.kept.get(key);
    if (hit && now() - hit.at < hit.ttl) return hit.value;
    if (hit) this.kept.delete(key);
    const running = this.pending.get(key);
    if (running && running.generation === this.generation) return running.promise;
    const generation = this.generation;
    const promise = make().then((value) => {
      if (generation === this.generation) {
        this.kept.delete(key);
        this.kept.set(key, { at: now(), ttl: value.failed ? FAILED_MS : GOOD_MS, value });
        while (this.kept.size > this.max) {
          const oldest = this.kept.keys().next();
          if (oldest.done) break;
          this.kept.delete(oldest.value);
        }
      }
      return value;
    });
    this.pending.set(key, { generation, promise });
    try {
      return await promise;
    } finally {
      if (this.pending.get(key)?.promise === promise) this.pending.delete(key);
    }
  }
}

const shared = new EnvironmentCache();

/** Empties the shared cache (a save of the environments). */
export function clearEnvironmentReads(): void {
  shared.clear();
}

export function environmentReadsCached(): number {
  return shared.size;
}

// ---- one repository --------------------------------------------------------------------------------------------

export type SignIn = <T>(fn: () => Promise<T>, budgetMs: number) => Promise<{ ok: true; value: T } | { ok: false; reason: string }>;

export interface EnvironmentReadOptions {
  config?: () => Config;
  reader?: DeploymentReader;
  signIn?: SignIn;
  cache?: EnvironmentCache;
  now?: () => number;
  callMs?: number;
  repoMs?: number;
}

/** The sign-in of the record, as `asRecord` of help-github.ts does it, but the server's own login is never allowed. */
function ownSignIn(rec: Pick<RepoRecord, "id">, config: () => Config): SignIn {
  return async (fn, budgetMs) => {
    const id = repoGhIdentity(rec.id, { config });
    // A preparation that outlives its budget keeps running (it cannot be cancelled): its settings folder is removed only once it has settled.
    let settled = false;
    let prepared: Promise<GhSession> | undefined;
    try {
      if (id.usesHostLogin()) return { ok: false, reason: HOST_LOGIN };
      prepared = id.prepare();
      prepared.then(() => { settled = true; }, () => { settled = true; });
      let session: GhSession;
      try {
        session = await bounded(prepared, budgetMs);
      } catch {
        return { ok: false, reason: SIGN_IN };
      }
      if (!session.env) return { ok: false, reason: HOST_LOGIN };
      return { ok: true, value: await withGhEnv(session, fn) };
    } finally {
      if (prepared && !settled) prepared.then(() => id.dispose(), () => id.dispose());
      else id.dispose();
    }
  };
}

const all = (list: readonly Environment[], deployed: Deployed): EnvironmentState[] =>
  list.map((e) => ({ name: e.name, github_environment: e.github_environment, production: e.production === true, deployed }));

/** The state of every environment of a record. Never throws. */
export async function repoEnvironments(
  rec: Pick<RepoRecord, "id" | "url" | "method">,
  entry: RepoEnvironments | undefined,
  o?: EnvironmentReadOptions,
): Promise<EnvironmentsAnswer> {
  const opts = o ?? {};
  if (!entry) return { environments: [], list: [] };
  if ("error" in entry) return { environments: [], list: [], error: entry.error };
  const list = entry.environments;
  if (list.length === 0) return { environments: [], list: [] };
  const name = rec.method === "local" ? undefined : githubNameOf(rec.url);
  if (!name) return { environments: all(list, unknown(NOT_GITHUB)), list };
  if (rec.method === "none") return { environments: all(list, unknown(HOST_LOGIN)), list };
  const now = opts.now ?? Date.now;
  const reader = opts.reader ?? ghDeploymentReader();
  const config = opts.config;
  const signIn = opts.signIn ?? (config ? ownSignIn(rec, config) : undefined);
  const callMs = opts.callMs ?? CALL_MS;
  const repoMs = opts.repoMs ?? REPO_MS;
  const make = async (): Promise<Read> => {
    const deadline = now() + repoMs;
    const clock: ReadClock = { deadline, now, callMs };
    const readAll = async (): Promise<EnvironmentState[]> => {
      const out: EnvironmentState[] = [];
      for (const e of list) {
        const deployed = await readDeployed(name, e.github_environment, reader, clock);
        out.push({ name: e.name, github_environment: e.github_environment, production: e.production === true, deployed });
      }
      return out;
    };
    let environments: EnvironmentState[];
    try {
      if (!signIn) environments = all(list, unknown(SIGN_IN));
      else {
        const res = await signIn(readAll, Math.max(1, Math.min(callMs, deadline - now())));
        environments = res.ok ? res.value : all(list, unknown(res.reason));
      }
    } catch {
      environments = all(list, unknown(CALL_FAILED));
    }
    return { environments, readAt: new Date(now()).toISOString(), failed: environments.some((e) => e.deployed.state === "unknown") };
  };
  const read = await (opts.cache ?? shared).read(rec.id, now, make);
  return { environments: read.environments, list, readAt: read.readAt };
}
