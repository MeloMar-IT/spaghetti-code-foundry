import { findPersonId } from "../auth/lookup.js";
import { isLocalRepoName } from "../auth/local-name.js";
import { GITHUB_LOGIN_RE } from "../auth/identity.js";
import { listPlatformLogins, platformLoginOf, PlatformLoginError, setPlatformLogin } from "../auth/platform-logins.js";
import { githubNameOf, validGithubName } from "../auth/repo-url.js";
import { getRepo, listAllRepos, type RepoRecord } from "../auth/repos.js";
import { getUser, listUsers, type User } from "../auth/users.js";
import type { Config } from "../config.js";
import { warmCredentialKey, withWarmKeyOnly } from "../credentials/store.js";
import { withGhEnv, withGhSignal } from "../github.js";
import { repoGhIdentity } from "../queue/gh-identity.js";
import { storeFor } from "../stories/store.js";
import { failUsers, refuseSlashInPath } from "./api-users.js";
import { HttpError, readJson, send } from "./http.js";
import type { ApiContext, Route } from "./server.js";

/**
 * Platform access (#1711). With `platform_access.enabled` a person who is not an admin gets no more in the Foundry than their GitHub
 * login has on GitHub. `authorize()` is synchronous, so the reads happen before it (`preparePlatformAccess`), and every check is a
 * synchronous look into a cache (`platformRefusal`). A missing, expired or failed answer is no access: the check only narrows and
 * fails closed. Nothing GitHub says (an error text) reaches a log or an answer.
 */

export type Level = "none" | "read" | "write";
export type Need = "read" | "write";
export interface PlatformTarget {
  rec?: RepoRecord;
  /** The GitHub name of a repository that has no record: it gives no access. */
  name?: string;
}
export interface ReadOptions {
  /** Fires at shutdown: the read stops, kills its `gh` process and removes its sign-in folder. */
  signal?: AbortSignal;
  /** The one time limit of the read (warm-up, preparation and the GitHub call). */
  ms?: number;
}
export type PermissionReader = (rec: RepoRecord, repo: string, login: string, o?: ReadOptions) => Promise<string>;
type Who = Pick<User, "id" | "role">;

export const GOOD_MS = 5 * 60_000;
export const FAILED_MS = 60_000;
export const CALL_MS = 10_000;
export const PREPARE_MS = 8_000;
export const QUEUE_MS = 10_000;
export const MAX_AT_ONCE = 4;
/** Time at shutdown, on top of `callMs`, for a stopped read to kill its process and remove its sign-in folder. */
export const CLOSE_GRACE_MS = 1_000;
export const MAX_WAITING = 100;
export const MAX_CACHED = 5_000;
export const NO_ACCESS = "Your GitHub login has no access to this repository.";
export const READ_ONLY = "Your GitHub login may only read this repository.";

export interface Limits {
  goodMs: number;
  failedMs: number;
  callMs: number;
  prepareMs: number;
  queueMs: number;
  maxAtOnce: number;
  maxWaiting: number;
  maxCached: number;
}
const DEFAULT_LIMITS: Limits = { goodMs: GOOD_MS, failedMs: FAILED_MS, callMs: CALL_MS, prepareMs: PREPARE_MS, queueMs: QUEUE_MS, maxAtOnce: MAX_AT_ONCE, maxWaiting: MAX_WAITING, maxCached: MAX_CACHED };

/** GitHub's permission as a level: admin, maintain and write can write; triage and read can read; anything else is none. */
export function levelOf(perm: string): Level {
  if (perm === "admin" || perm === "maintain" || perm === "write") return "write";
  if (perm === "triage" || perm === "read") return "read";
  return "none";
}

/** The reader that asks GitHub through the story store, with the sign-in of the repository. Checks the login and the name first. */
export function ghPermissionReader(config: () => Config, log: (m: string) => void = () => undefined): PermissionReader {
  return async (rec, repo, login, o?: ReadOptions) => {
    if (!GITHUB_LOGIN_RE.test(login) || !validGithubName(repo)) throw new Error("not a valid login or repository name");
    // One time limit for the warm-up, the preparation and the GitHub call. The real clock: `now` of the state is a test clock.
    const ms = o?.ms ?? CALL_MS;
    const deadline = Date.now() + ms;
    const left = (): number => {
      if (o?.signal?.aborted) throw new Error("stopped");
      const n = deadline - Date.now();
      if (n <= 0) throw new Error("no time left");
      return n;
    };
    left();
    const id = repoGhIdentity(rec.id, { config });
    try {
      // The key is fetched first, without blocking the event loop and within the time left. prepare() then may use only that key:
      // a locked Keychain, a missing key or a key that changed in between fails this read (closed), never a blocking call.
      // prepare() reads the current record, which may have changed since this one was queued: the current method decides the
      // warm-up, and prepare() always runs guarded, so no method change opens a blocking path.
      if ((getRepo(rec.id) ?? rec).method === "github-token") await warmCredentialKey(left());
      left();
      // No await between this check and prepare(): an app token has no time limit, so a record that is now a GitHub App is not read.
      if ((getRepo(rec.id) ?? rec).method === "github-app") throw new Error("not checked");
      const session = await withWarmKeyOnly(() => id.prepare());
      return await withGhSignal(o?.signal, () => withGhEnv(session, () => storeFor(repo).permission(login, left())));
    } finally {
      try {
        id.dispose();
      } catch {
        log("platform access: cleanup incomplete"); // fixed words: no path, no text from the error
      }
    }
  };
}

interface Entry {
  level: Level;
  until: number;
}
interface Waiter {
  resolve: () => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}
interface State {
  config: () => Config;
  reader: PermissionReader;
  now: () => number;
  log: (m: string) => void;
  limits: Limits;
  cache: Map<string, Entry>;
  inflight: Map<string, Promise<void>>;
  reads: Set<Promise<unknown>>;
  waiting: Waiter[];
  active: number;
  generation: number;
  closed: boolean;
  closing?: Promise<void>;
  abort: AbortController;
  logged: Set<string>;
}
let state: State | undefined;

/** Starts platform access for this server (a new cache). A reader, a clock, a log and the limits can be given for tests. */
export function usePlatformAccess(o: { config: () => Config; reader?: PermissionReader; now?: () => number; log?: (m: string) => void; limits?: Partial<Limits> }): void {
  const old = state;
  if (old) void closeState(old);
  const log = o.log ?? (() => undefined);
  state = {
    config: o.config,
    reader: o.reader ?? ghPermissionReader(o.config, log),
    now: o.now ?? Date.now,
    log,
    limits: { ...DEFAULT_LIMITS, ...o.limits },
    cache: new Map(),
    inflight: new Map(),
    reads: new Set(),
    waiting: [],
    active: 0,
    generation: 0,
    closed: false,
    abort: new AbortController(),
    logged: new Set(),
  };
}

/** True when the setting is on. Without usePlatformAccess it is off. */
export function platformAccessOn(): boolean {
  if (!state) return false;
  try {
    return state.config().platform_access.enabled;
  } catch {
    return false;
  }
}

/** Waits for a promise at most `ms`; the timer is always cleared. */
async function within<T>(p: Promise<T>, ms: number): Promise<T | "timeout"> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms);
    timer.unref();
  });
  try {
    return await Promise.race([p, limit]);
  } finally {
    clearTimeout(timer);
  }
}

function closeState(s: State): Promise<void> {
  s.closing ??= doClose(s); // one close per state: a second call waits for the first
  return s.closing;
}

async function doClose(s: State): Promise<void> {
  s.closed = true;
  s.generation++;
  s.abort.abort(); // a read in flight kills its gh process; none that has not started one starts it
  for (const w of s.waiting.splice(0)) {
    clearTimeout(w.timer);
    w.reject(new Error("closed"));
  }
  // reads in flight dispose their own sign-in when they settle; each is bounded by callMs from its start, plus the time to kill
  const r = await within(Promise.allSettled([...s.reads]), s.limits.callMs + CLOSE_GRACE_MS);
  if (r === "timeout") s.log("platform access: cleanup incomplete");
  s.cache.clear();
  s.inflight.clear();
}

/** Clears the cache, rejects the reads that wait, and waits for the reads in flight (each bounded). Used at shutdown. Never rejects. */
export async function disposePlatformAccess(): Promise<void> {
  const s = state;
  if (s) await closeState(s);
}

function acquire(s: State): Promise<void> {
  if (s.closed) return Promise.reject(new Error("closed"));
  if (s.active < s.limits.maxAtOnce) {
    s.active++;
    return Promise.resolve();
  }
  if (s.waiting.length >= s.limits.maxWaiting) return Promise.reject(new Error("busy"));
  return new Promise<void>((resolve, reject) => {
    const w: Waiter = {
      resolve,
      reject,
      timer: setTimeout(() => {
        const i = s.waiting.indexOf(w);
        if (i >= 0) s.waiting.splice(i, 1);
        reject(new Error("queue"));
      }, s.limits.queueMs),
    };
    w.timer.unref();
    s.waiting.push(w);
  });
}

function release(s: State): void {
  s.active--;
  const next = s.waiting.shift();
  if (next) {
    clearTimeout(next.timer);
    s.active++;
    next.resolve();
  }
}

const keyOf = (who: string, login: string, rec: RepoRecord): string => [who, login, rec.id, rec.method, rec.credentialId ?? "", rec.installationId ?? ""].join("|");

function store(s: State, key: string, level: Level, ms: number): void {
  s.cache.delete(key);
  s.cache.set(key, { level, until: s.now() + ms });
  while (s.cache.size > s.limits.maxCached) {
    const oldest = s.cache.keys().next();
    if (oldest.done) break;
    s.cache.delete(oldest.value);
  }
}

/** One read of one key; the same key at the same time shares one read. Stores the answer (or a failure) unless the cache was cleared meanwhile. Never rejects. */
function fetchOnce(s: State, who: string, login: string, rec: RepoRecord, repo: string): Promise<void> {
  const key = keyOf(who, login, rec);
  const running = s.inflight.get(key);
  if (running) return running;
  const generation = s.generation;
  const run = async (): Promise<void> => {
    let level: Level = "none";
    let ms = s.limits.failedMs;
    let held = false;
    try {
      await acquire(s);
      held = true;
      let read: Promise<string>;
      try {
        read = s.reader(rec, repo, login, { signal: s.abort.signal, ms: s.limits.callMs });
      } catch (e) {
        read = Promise.reject(e instanceof Error ? e : new Error("failed"));
      }
      s.reads.add(read);
      void read.then(
        () => s.reads.delete(read),
        () => s.reads.delete(read),
      );
      const r = await within(read, s.limits.callMs);
      if (r === "timeout") s.log("platform access: a read timed out");
      else {
        level = levelOf(r);
        ms = s.limits.goodMs;
      }
    } catch {
      // fixed words only: GitHub's text never reaches a log
      if (!s.closed) s.log("platform access: a read failed");
    } finally {
      if (held) release(s);
    }
    if (generation === s.generation && !s.closed) store(s, key, level, ms);
  };
  const p = run().finally(() => {
    if (s.inflight.get(key) === p) s.inflight.delete(key);
  });
  s.inflight.set(key, p);
  return p;
}

/** True when the account is an admin (never checked). An account that cannot be read is not. */
function isAdmin(who: Who): boolean {
  if (who.role === "admin") return true;
  try {
    return getUser(who.id)?.role === "admin";
  } catch {
    return false;
  }
}

/** True for a repository that has a GitHub name: only these are checked. */
const isGithub = (rec: RepoRecord): boolean => !isLocalRepoName(rec.url) && rec.method !== "local" && githubNameOf(rec.url) !== undefined;

/**
 * The refusal sentence for one account and one repository, or undefined when the call may go on. Synchronous: it reads the cache
 * that preparePlatformAccess filled. Off, an admin, a local project and a call with no target are never refused.
 */
export function platformRefusal(who: Who, target: PlatformTarget | undefined, need: Need): string | undefined {
  const s = state;
  if (!s || !platformAccessOn() || !target) return undefined;
  if (isAdmin(who)) return undefined;
  const rec = target.rec;
  if (!rec) return target.name !== undefined && !isLocalRepoName(target.name) ? NO_ACCESS : undefined;
  if (!isGithub(rec)) return undefined;
  const login = platformLoginOf(who.id);
  if (login === undefined) return NO_ACCESS;
  if (rec.method === "github-app") {
    if (!s.logged.has(rec.id) && s.logged.size < 1000) {
      s.logged.add(rec.id);
      s.log("platform access: a repository with the GitHub App sign-in gives no access");
    }
    return NO_ACCESS;
  }
  const entry = s.cache.get(keyOf(who.id, login, rec));
  if (!entry || entry.until <= s.now()) return NO_ACCESS;
  if (entry.level === "none") return NO_ACCESS;
  return need === "write" && entry.level === "read" ? READ_ONLY : undefined;
}

export const platformAllows = (who: Who, target: PlatformTarget | undefined, need: Need): boolean => platformRefusal(who, target, need) === undefined;

/** The checked GitHub repositories the account owns whose cached answer is missing or stale, with their login. */
function staleRecords(s: State, who: Who, login: string): { rec: RepoRecord; repo: string }[] {
  const out: { rec: RepoRecord; repo: string }[] = [];
  for (const rec of listAllRepos()) {
    if (rec.owner !== who.id || !isGithub(rec) || rec.method === "github-app") continue;
    const repo = githubNameOf(rec.url);
    if (repo === undefined) continue;
    const entry = s.cache.get(keyOf(who.id, login, rec));
    if (!entry || entry.until <= s.now()) out.push({ rec, repo });
  }
  return out;
}

/**
 * Reads the stale answers for the GitHub repositories the account owns, waiting at most `prepareMs`. A read that is not ready
 * counts as no access for this request; its answer is stored later. Never rejects.
 */
export async function preparePlatformAccess(who: Who): Promise<void> {
  const s = state;
  if (!s || !platformAccessOn()) return;
  try {
    if (isAdmin(who)) return;
    const login = platformLoginOf(who.id);
    if (login === undefined) return;
    const todo = staleRecords(s, who, login);
    if (!todo.length) return;
    await within(Promise.allSettled(todo.map((t) => fetchOnce(s, who.id, login, t.rec, t.repo))), s.limits.prepareMs);
  } catch {
    // a failed preparation leaves the cache as it is: the checks then fail closed
  }
}

/**
 * For an open stream: reads the one target again when its answer is stale (bounded by `callMs`), then says whether access is still
 * there. False once the login is removed or the access is gone. Never rejects.
 */
export async function refreshStream(who: Who, target: PlatformTarget | undefined, need: Need): Promise<boolean> {
  const s = state;
  if (!s || !platformAccessOn()) return true;
  try {
    const rec = target?.rec;
    if (rec && !isAdmin(who) && isGithub(rec) && rec.method !== "github-app") {
      const login = platformLoginOf(who.id);
      const repo = githubNameOf(rec.url);
      const entry = login === undefined ? undefined : s.cache.get(keyOf(who.id, login, rec));
      if (login !== undefined && repo !== undefined && (!entry || entry.until <= s.now())) {
        await within(fetchOnce(s, who.id, login, rec, repo), s.limits.callMs);
      }
    }
    return platformRefusal(who, target, need) === undefined;
  } catch {
    return false;
  }
}

/** The admin routes for the links: GET users/platform-logins and PUT users/:id/platform-login. The login is never echoed. */
export const platformRoutes: Route = async (ctx: ApiContext, req, res, seg, method, caller) => {
  if (seg[0] !== "users") return false;

  if (seg.length === 2 && seg[1] === "platform-logins" && method === "GET") {
    try {
      return send(res, 200, { logins: listPlatformLogins() }), true;
    } catch (e) {
      return failUsers(ctx, e);
    }
  }

  if (seg.length === 3 && seg[2] === "platform-login" && method === "PUT") {
    refuseSlashInPath(req);
    const body = await readJson(req);
    const keys = Object.keys(body);
    const login = body.login;
    if (keys.length !== 1 || keys[0] !== "login" || (login !== null && typeof login !== "string")) throw new HttpError(400, "the body must be {\"login\": \"<GitHub login>\"} or {\"login\": null}");
    try {
      const id = findPersonId(seg[1] ?? "", listUsers());
      const result = setPlatformLogin(id, login, { by: caller.id });
      return send(res, 200, { changed: result === "changed" }), true;
    } catch (e) {
      if (e instanceof PlatformLoginError) {
        const status = { unknown: 404, provider: 409, pending: 409, "bad-login": 400, unwritten: 500 }[e.code];
        throw new HttpError(status, e.message);
      }
      return failUsers(ctx, e);
    }
  }

  return false;
};
