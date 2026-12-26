import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { dataHome, StoreError, withAuthLock } from "../auth/store.js";
import { writeAtomic } from "../engine/policy-store.js";
import {
  APPROVE_LIMITS,
  AWAITING_APPROVAL,
  CAMPAIGN_ID_RE,
  CAP_REACHED,
  CampaignSchema,
  DRAFT,
  DRY_RUN,
  DRY_RUN_LIMITS,
  MAX_TRIES,
  RUNNING,
  STOPPED,
  TAKEN_BACK,
  type Campaign,
  type CampaignNote,
  type CampaignRepo,
} from "./model.js";

/**
 * The campaign files (#1761): `<data folder>/campaigns/<id>.json`, one each. A read takes no lock (every write is one atomic
 * rename). A write runs under the account lock and does its repository check (`resolve`) inside it, so a transfer or a
 * workspace change cannot slip in between the check and the save. Every file-system failure is a StoreError with the error
 * code only: no path reaches an answer.
 */

export const campaignsDir = (): string => join(dataHome(), "campaigns");
export const MAX_CAMPAIGN_BYTES = 512 * 1024;
export const MAX_CAMPAIGNS_PER_OWNER = 500;

const FOLDER = "campaigns";
const codeOf = (e: unknown): string => (e as NodeJS.ErrnoException | undefined)?.code ?? "error";
const fail = (kind: "cannot-write" | "unreadable", e: unknown): StoreError => new StoreError(kind, FOLDER, `failed (${codeOf(e)})`);
const fileOf = (id: string): string => join(campaignsDir(), `${id}.json`);

/** Makes the folder (mode 0700); it must be a real folder, not a link or a file. */
function ensureDir(): string {
  const dir = campaignsDir();
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (e) {
    throw fail("cannot-write", e);
  }
  let isDir: boolean;
  try {
    isDir = lstatSync(dir).isDirectory();
  } catch (e) {
    throw fail("cannot-write", e);
  }
  if (!isDir) throw new StoreError("cannot-write", FOLDER, "is not a folder");
  return dir;
}

/** The campaign of an id; undefined when it is not there or is not a valid campaign. Other failures are a StoreError. */
export function readCampaign(id: string): Campaign | undefined {
  if (!CAMPAIGN_ID_RE.test(id)) return undefined;
  const file = fileOf(id);
  let text: string;
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.size > MAX_CAMPAIGN_BYTES) {
      if (st.isDirectory()) throw Object.assign(new Error("is a folder"), { code: "EISDIR" });
      return undefined;
    }
    text = readFileSync(file, "utf8");
  } catch (e) {
    const code = codeOf(e);
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw fail("unreadable", e);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  const parsed = CampaignSchema.safeParse(json);
  return parsed.success && parsed.data.id === id ? parsed.data : undefined;
}

const newestFirst = (a: Campaign, b: Campaign): number => (a.created === b.created ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.created < b.created ? 1 : -1);

/** Every valid campaign, newest first. A broken file is skipped. */
export function listCampaigns(): Campaign[] {
  let names: string[];
  try {
    names = readdirSync(campaignsDir());
  } catch (e) {
    if (codeOf(e) === "ENOENT") return [];
    throw fail("unreadable", e);
  }
  const out: Campaign[] = [];
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    const c = readCampaign(n.slice(0, -".json".length));
    if (c) out.push(c);
  }
  return out.sort(newestFirst);
}

/** The repository names in the campaigns of one account (for the service-account guard). */
export function campaignRepoNames(owner: string): string[] {
  const names = new Set<string>();
  for (const c of listCampaigns()) if (c.owner === owner) for (const r of c.repos) names.add(r.name);
  return [...names];
}

type Options = { onUnlockFailed?: (e: StoreError) => void };
export type NewCampaign = Pick<Campaign, "title" | "text" | "owner" | "workspace">;
export type CampaignChange = Partial<Pick<Campaign, "title" | "text">>;
export type Refused = { ok: false; why: "missing" | "not-draft" };

const jsonOf = (c: Campaign): string => JSON.stringify(c, null, 2) + "\n";

/** Drops the oldest notes (the first stored on equal times) until the file fits `MAX_CAMPAIGN_BYTES`, or none is left (#1765). */
function fitNotes(c: Campaign): Campaign {
  let cur = c;
  while (Buffer.byteLength(jsonOf(cur)) > MAX_CAMPAIGN_BYTES) {
    let oldest = -1;
    cur.repos.forEach((r, i) => {
      if (r.note !== undefined && (oldest < 0 || r.note.at < (cur.repos[oldest]?.note?.at ?? ""))) oldest = i;
    });
    if (oldest < 0) break;
    const drop = oldest;
    cur = { ...cur, repos: cur.repos.map((r, i) => (i === drop ? (({ note: _n, ...rest }) => rest)(r) : r)) };
  }
  return cur;
}

/** Every write goes here: a file that would pass `MAX_CAMPAIGN_BYTES` (and then `readCampaign` would drop it) loses notes, else it is not written. */
function write(c: Campaign): void {
  const fitted = fitNotes(c);
  const text = jsonOf(fitted);
  if (Buffer.byteLength(text) > MAX_CAMPAIGN_BYTES) throw new StoreError("cannot-write", FOLDER, "failed (too large)");
  try {
    writeAtomic(fileOf(c.id), text);
  } catch (e) {
    throw fail("cannot-write", e);
  }
}

/** Makes a draft. `resolve` runs under the lock, before the save; it may throw to refuse. */
export function createCampaign(
  input: NewCampaign,
  resolve: () => CampaignRepo[],
  o: Options & { now?: Date; limit?: number } = {},
): { ok: true; campaign: Campaign } | { ok: false; why: "limit" } {
  return withAuthLock(
    () => {
      ensureDir();
      if (listCampaigns().filter((c) => c.owner === input.owner).length >= (o.limit ?? MAX_CAMPAIGNS_PER_OWNER)) return { ok: false as const, why: "limit" as const };
      const repos = resolve();
      const campaign: Campaign = { version: 1, id: randomUUID(), ...input, created: (o.now ?? new Date()).toISOString(), state: DRAFT, repos };
      write(campaign);
      return { ok: true as const, campaign };
    },
    undefined,
    o.onUnlockFailed,
  );
}

/** Changes a draft. `may` says whether the caller sees it; `resolve` (when given) makes the new repositories, under the lock. */
export function updateCampaign(
  id: string,
  change: CampaignChange,
  resolve: ((c: Campaign) => CampaignRepo[]) | undefined,
  may: (c: Campaign) => boolean,
  o: Options = {},
): { ok: true; campaign: Campaign } | Refused {
  return withAuthLock(
    () => {
      const c = readCampaign(id);
      if (!c || !may(c)) return { ok: false as const, why: "missing" as const };
      if (c.state !== DRAFT) return { ok: false as const, why: "not-draft" as const };
      const repos = resolve ? resolve(c) : c.repos;
      const next: Campaign = { ...c, ...change, repos };
      ensureDir();
      write(next);
      return { ok: true as const, campaign: next };
    },
    undefined,
    o.onUnlockFailed,
  );
}

export type StartClaim = { ok: true; campaign: Campaign } | Refused;

/**
 * The claim of a start (#1762): a draft becomes `dry_run`, with `dryRun` and `started` saved, under the account lock. It is the only guard
 * against two starts, also across processes: after it the state is no longer `draft`, so a second start is refused.
 */
export function beginDryRun(id: string, dryRun: number | undefined, may: (c: Campaign) => boolean, o: Options & { now?: Date } = {}): StartClaim {
  return withAuthLock(
    () => {
      const c = readCampaign(id);
      if (!c || !may(c)) return { ok: false as const, why: "missing" as const };
      if (c.state !== DRAFT) return { ok: false as const, why: "not-draft" as const };
      const next: Campaign = { ...c, state: DRY_RUN, dryRun: dryRun ?? DRY_RUN_LIMITS.default, started: (o.now ?? new Date()).toISOString() };
      ensureDir();
      write(next);
      return { ok: true as const, campaign: next };
    },
    undefined,
    o.onUnlockFailed,
  );
}

/** How the filing of one repository ended: the story's number (and link), or why there is none. */
export type FilingRecord = { filing: "filed"; issue: number; url?: string } | { filing: "not_watched" | "failed"; reason: string };

/**
 * Saves the filing of one repository, under the lock, from a fresh read. undefined when the campaign or the repository is gone, or
 * when a `filed` repository would get a `failed` or `not_watched` record (a known story is never downgraded). A `filed` record is
 * always saved, also after a lost lease (#1763).
 */
export function recordFiling(id: string, repoId: string, rec: FilingRecord, o: Options = {}): Campaign | undefined {
  return mutate(id, o, (c) => {
    const have = c.repos.find((r) => r.repoId === repoId);
    if (!have || (have.filing === "filed" && rec.filing !== "filed")) return undefined;
    return setRepo(c, repoId, (r) => {
      const { reason: _reason, issue: _issue, url: _url, attemptAt: _at, tries: _tries, checked: _checked, ...rest } = r;
      if (rec.filing === "filed") return { ...rest, filing: "filed", issue: rec.issue, ...(rec.url !== undefined ? { url: rec.url } : {}) };
      return { ...rest, filing: rec.filing, reason: rec.reason };
    });
  });
}

// ---- The sweep of an approved campaign (#1763) ----------------------------------------------------------------------------------

/** How long a sweep's lease lasts; every attempt write renews it. After a restart a new process waits for it to run out. */
export const CAMPAIGN_LEASE_MS = 5 * 60_000;

type Clock = { now?: Date };
const stamp = (d: Date): string => d.toISOString();

/** Runs `fn` on a fresh read under the lock; the campaign it returns is saved and returned. undefined: the campaign is gone or `fn` refused. */
function mutate(id: string, o: Options, fn: (c: Campaign) => Campaign | undefined): Campaign | undefined {
  return withAuthLock(
    () => {
      const c = readCampaign(id);
      const next = c && fn(c);
      if (!next) return undefined;
      ensureDir();
      write(next);
      return next;
    },
    undefined,
    o.onUnlockFailed,
  );
}

function setRepo(c: Campaign, repoId: string, fn: (r: CampaignRepo) => CampaignRepo): Campaign {
  return { ...c, repos: c.repos.map((r) => (r.repoId === repoId ? fn(r) : r)) };
}

const leased = (c: Campaign, token: string, now: Date): boolean => c.sweep?.by === token && Date.parse(c.sweep.until) > now.getTime();
const renewed = (c: Campaign, token: string, now: Date): Campaign => ({ ...c, sweep: { by: token, until: stamp(new Date(now.getTime() + CAMPAIGN_LEASE_MS)) } });
const sweepable = (c: Campaign): boolean => c.state === RUNNING || c.state === CAP_REACHED;

/**
 * Approves a campaign (#1763): it becomes `running` with `parallel` (kept from before when not given, else 3), `capUsd`, and who and when.
 * Allowed from `awaiting_approval`, `running` and `cap_reached`; `may` says whether the caller sees it.
 */
export function approveCampaign(
  id: string,
  input: { parallel?: number; capUsd: number },
  by: string,
  may: (c: Campaign) => boolean,
  o: Options & Clock = {},
): { ok: true; campaign: Campaign } | { ok: false; why: "missing" | "not-waiting" } {
  let why: "missing" | "not-waiting" = "missing";
  const done = mutate(id, o, (c) => {
    if (!may(c)) return undefined;
    if (c.state !== AWAITING_APPROVAL && c.state !== RUNNING && c.state !== CAP_REACHED) {
      why = "not-waiting";
      return undefined;
    }
    const at = stamp(o.now ?? new Date());
    const changed = c.state !== RUNNING;
    return { ...c, state: RUNNING, parallel: input.parallel ?? c.parallel ?? APPROVE_LIMITS.parallel.default, capUsd: input.capUsd, approvedBy: by, approvedAt: at, ...(changed || c.stateSince === undefined ? { stateSince: at } : {}) };
  });
  return done ? { ok: true, campaign: done } : { ok: false, why };
}

/** Moves a campaign from one state to another, only when it is in `from` now. undefined when it is not. */
export function moveCampaign(id: string, from: string, to: string, o: Options & Clock = {}): Campaign | undefined {
  return mutate(id, o, (c) => (c.state === from ? { ...c, state: to, stateSince: stamp(o.now ?? new Date()) } : undefined));
}

/**
 * Moves a campaign to `to` (#1766), under the lock, from a fresh read. A state in `from` moves; a state in `already` (default: `to`) is
 * kept and nothing is written. `may` says whether the caller sees it.
 */
export function setCampaignState(
  id: string,
  o: { from: readonly string[]; to: string; already?: readonly string[] },
  may: (c: Campaign) => boolean,
  opts: Options & Clock = {},
): { ok: true; campaign: Campaign; changed: boolean } | { ok: false; why: "missing" | "wrong-state" } {
  return withAuthLock(
    () => {
      const c = readCampaign(id);
      if (!c || !may(c)) return { ok: false as const, why: "missing" as const };
      if ((o.already ?? [o.to]).includes(c.state)) return { ok: true as const, campaign: c, changed: false };
      if (!o.from.includes(c.state)) return { ok: false as const, why: "wrong-state" as const };
      // The marks of a stop (its stories were taken off the build label) say nothing about a take-back: they are cleared in the same
      // write, so a take-back that fails or is cut halfway leaves every story to the sweep.
      const repos = o.to === TAKEN_BACK ? c.repos.map((r) => (r.filing === "filed" && r.checked === true ? (({ checked: _k, ...rest }) => rest)(r) : r)) : c.repos;
      const next: Campaign = { ...c, repos, state: o.to, stateSince: stamp(opts.now ?? new Date()) };
      ensureDir();
      write(next);
      return { ok: true as const, campaign: next, changed: true };
    },
    undefined,
    opts.onUnlockFailed,
  );
}

/** Saves how a filed story ended, once: a saved outcome is never changed. A `note` (#1765) and a `reason` (#1848) are saved in the same write. */
export function recordOutcome(id: string, repoId: string, outcome: "done" | "failed", o: Options & { note?: CampaignNote; reason?: string } = {}): void {
  mutate(id, o, (c) => {
    const have = c.repos.find((r) => r.repoId === repoId);
    return have && have.filing === "filed" && have.outcome === undefined
      ? setRepo(c, repoId, (r) => ({ ...r, outcome, ...(o.note ? { note: o.note } : {}), ...(o.reason !== undefined ? { reason: o.reason } : {}) }))
      : undefined;
  });
}

/** Takes or renews the lease of the sweep (a campaign that is `running` or `cap_reached` only). false: another sweep holds it. */
export function claimLease(id: string, token: string, now: Date, o: Options = {}): boolean {
  return (
    mutate(id, o, (c) => {
      if (!sweepable(c)) return undefined;
      if (c.sweep && c.sweep.by !== token && Date.parse(c.sweep.until) > now.getTime()) return undefined;
      return renewed(c, token, now);
    }) !== undefined
  );
}

/** Saves an attempt before any call to GitHub: an unfiled repository becomes `pending`. The lease must be held and the state `running`. */
export function beginAttempt(id: string, repoId: string, token: string, now: Date, o: Options = {}): boolean {
  return (
    mutate(id, o, (c) => {
      const have = c.repos.find((r) => r.repoId === repoId);
      if (!have || have.filing !== undefined || c.state !== RUNNING || !leased(c, token, now)) return undefined;
      const { reason: _reason, ...rest } = have;
      return renewed(setRepo(c, repoId, () => ({ ...rest, filing: "pending", attemptAt: stamp(now) })), token, now);
    }) !== undefined
  );
}

/** The lease check right before a create call: counts the try and returns its number. undefined: no create may follow. */
export function markCreating(id: string, repoId: string, token: string, now: Date, o: Options = {}): number | undefined {
  let n: number | undefined;
  mutate(id, o, (c) => {
    const have = c.repos.find((r) => r.repoId === repoId);
    if (!have || have.filing !== "pending" || c.state !== RUNNING || !leased(c, token, now) || (have.tries ?? 0) >= MAX_TRIES) return undefined;
    const tries = (have.tries ?? 0) + 1;
    n = tries;
    return renewed(setRepo(c, repoId, (r) => ({ ...r, tries })), token, now);
  });
  return n;
}

/** Keeps a `pending` attempt and saves the last reason only. It never changes `filing`. */
export function keepAttempt(id: string, repoId: string, reason: string, o: Options = {}): void {
  mutate(id, o, (c) => {
    const have = c.repos.find((r) => r.repoId === repoId);
    return have && have.filing === "pending" ? setRepo(c, repoId, (r) => ({ ...r, reason })) : undefined;
  });
}

/** A lookup proved there is no story: a `pending` repository is unfiled again (its tries are kept). Lease and `pending` are checked. */
export function releaseAttempt(id: string, repoId: string, token: string, now: Date, o: Options = {}): boolean {
  return (
    mutate(id, o, (c) => {
      const have = c.repos.find((r) => r.repoId === repoId);
      if (!have || have.filing !== "pending" || !leased(c, token, now)) return undefined;
      const { filing: _f, reason: _r, attemptAt: _a, ...rest } = have;
      return renewed(setRepo(c, repoId, () => rest), token, now);
    }) !== undefined
  );
}

/**
 * A verdict of the sweep: `from` says what the repository is now (`pending` for an attempt, `unfiled` before any attempt). The lease and
 * that state are checked in the same write, so a stale holder cannot write it and a `filed` repository is never replaced.
 */
export function endFiling(
  id: string,
  repoId: string,
  token: string,
  now: Date,
  from: "pending" | "unfiled",
  rec: { filing: "failed" | "not_watched"; reason: string },
  o: Options = {},
): boolean {
  return (
    mutate(id, o, (c) => {
      const have = c.repos.find((r) => r.repoId === repoId);
      if (!have || !leased(c, token, now) || (from === "pending" ? have.filing !== "pending" : have.filing !== undefined)) return undefined;
      const { attemptAt: _a, tries: _t, ...rest } = have;
      // a verdict the sweep reached itself (before any call, or by proof) is final
      return setRepo(c, repoId, () => ({ ...rest, filing: rec.filing, reason: rec.reason, ...(rec.filing === "failed" ? { checked: true as const } : {}) }));
    }) !== undefined
  );
}

/** A marker lookup found no story for a `failed` filing: its verdict is final. Never changes a repository that is not `failed`. */
export function markChecked(id: string, repoId: string, o: Options = {}): void {
  mutate(id, o, (c) => {
    const have = c.repos.find((r) => r.repoId === repoId);
    return have && have.filing === "failed" && have.checked !== true ? setRepo(c, repoId, (r) => ({ ...r, checked: true as const })) : undefined;
  });
}

/**
 * An ended campaign (`stopped` or `taken_back`, #1766): a `pending` attempt, or a `failed` filing that no lookup has checked, that no
 * create can be running for any more is over. It becomes a checked `failed` filing. The caller proves that no story exists and that the
 * lease has run out. false: nothing changed.
 */
export function abandonAttempt(id: string, repoId: string, o: Options = {}): boolean {
  return (
    mutate(id, o, (c) => {
      const have = c.repos.find((r) => r.repoId === repoId);
      const open = have?.filing === "pending" || (have?.filing === "failed" && have.checked !== true);
      if (!have || !open || (c.state !== STOPPED && c.state !== TAKEN_BACK)) return undefined;
      const { attemptAt: _a, tries: _t, ...rest } = have;
      return setRepo(c, repoId, () => ({ ...rest, filing: "failed", reason: "no story was made before the campaign ended", checked: true as const }));
    }) !== undefined
  );
}

/**
 * The cleanup of a filed story of an ended campaign (`stopped` or `taken_back`, #1766) went through: `checked` is saved on it, and the
 * sweep stops looking at it. `checked` is an existing field (an older build reads it and ignores it on a `filed` repository). A story is
 * never marked while its cleanup failed, so the sweep retries it. false: nothing changed.
 */
export function markCleaned(id: string, repoId: string, done: { state: typeof STOPPED | typeof TAKEN_BACK; issue: number }, o: Options = {}): boolean {
  return (
    mutate(id, o, (c) => {
      const have = c.repos.find((r) => r.repoId === repoId);
      // `done` is what the cleanup did: a stop's cleanup never marks a campaign that was taken back meanwhile (its own cleanup is still due),
      // and a mark is for the story that was cleaned up, not for another one saved in its place
      if (!have || have.filing !== "filed" || have.checked === true || c.state !== done.state || have.issue !== done.issue) return undefined;
      return setRepo(c, repoId, (r) => ({ ...r, checked: true as const }));
    }) !== undefined
  );
}

/** Deletes a draft. */
export function deleteCampaign(id: string, may: (c: Campaign) => boolean, o: Options = {}): { ok: true } | Refused {
  return withAuthLock(
    () => {
      const c = readCampaign(id);
      if (!c || !may(c)) return { ok: false as const, why: "missing" as const };
      if (c.state !== DRAFT) return { ok: false as const, why: "not-draft" as const };
      try {
        rmSync(fileOf(id));
      } catch (e) {
        if (codeOf(e) === "ENOENT") return { ok: false as const, why: "missing" as const };
        throw fail("cannot-write", e);
      }
      return { ok: true as const };
    },
    undefined,
    o.onUnlockFailed,
  );
}
