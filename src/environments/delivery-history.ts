import { join } from "node:path";
import { z } from "zod";
import { RepoError } from "../auth/repo-url.js";
import { dataHome, readJsonFile, writeJsonFile } from "../auth/store.js";
import type { DeployRecord } from "./deploy-store.js";
import type { Entry } from "./watch-store.js";

/**
 * The history of final deploys and their verdicts (#1794): `delivery-history.json`, by GitHub repository (lower case) and environment.
 * `deploys.json` keeps only the newest deploy of an environment and `environment-checks.json` 20 checks, so the delivery measures need
 * this record of their own. Each writer runs inside the auth lock of its caller and writes here BEFORE the source record: a failure
 * throws, the source is not written and the earlier record stays. A write is keyed by `kind:id`, so a retry adds nothing twice.
 * A file or an entry this version cannot read is never overwritten. Events of a kind this version does not know are kept on every
 * rewrite and ignored when read (an older or newer version side by side).
 */

export const deliveryHistoryPath = (): string => join(dataHome(), "delivery-history.json");

export const RETENTION_DAYS = 120;
export const MAX_EVENTS = 5000;
const DAY_MS = 86_400_000;
const MAX_REPOS = 100_000;
const MAX_ENVS = 10_000;

const SHA = /^[0-9a-f]{40}$/;

const DeploySchema = z.strictObject({ kind: z.literal("deploy"), id: z.uuid(), at: z.iso.datetime(), commit: z.string().regex(SHA), state: z.enum(["succeeded", "failed", "unknown"]) });
const CheckSchema = z.strictObject({ kind: z.literal("check"), id: z.uuid(), deployId: z.uuid(), at: z.iso.datetime(), state: z.enum(["passed", "failed"]) });
const RollbackSchema = z.strictObject({ kind: z.literal("rollback"), id: z.uuid(), deployId: z.uuid(), rollbackDeployId: z.uuid(), at: z.iso.datetime() });
const EventSchema = z.discriminatedUnion("kind", [DeploySchema, CheckSchema, RollbackSchema]);
export type DeliveryEvent = z.infer<typeof EventSchema>;
export type DeployEvent = z.infer<typeof DeploySchema>;
export type CheckEvent = z.infer<typeof CheckSchema>;
export type RollbackEvent = z.infer<typeof RollbackSchema>;

const EnvSchema = z.strictObject({
  /** The first write: deploys before it are not in the history. */
  startedAt: z.iso.datetime(),
  /** The time of the newest event the cap dropped (events this old or older are missing). */
  cutAt: z.iso.datetime().optional(),
  events: z.array(z.unknown()),
});
type Env = z.infer<typeof EnvSchema>;

const FileSchema = z.object({ version: z.literal(1), repos: z.record(z.string().min(1).max(200), z.record(z.string().min(1).max(40), z.unknown())) });
type Repos = Record<string, Record<string, unknown>>;

const repoKey = (githubRepo: string): string => githubRepo.toLowerCase();
const keyOf = (e: { kind: string; id: string }): string => `${e.kind}:${e.id}`;
const at = (ms: number): string => new Date(ms).toISOString();
const byAt = (a: DeliveryEvent, b: DeliveryEvent): number => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export interface DeliveryHistory {
  startedAt?: string;
  cutAt?: string;
  events: DeliveryEvent[];
}

/** Reads the whole file; a missing file is none. A broken file throws. */
function readRepos(): Repos {
  return readJsonFile(deliveryHistoryPath(), FileSchema, { version: 1 as const, repos: {} }).repos;
}

function envOf(repos: Repos, githubRepo: string, env: string): Env | undefined | "unreadable" {
  const raw = repos[repoKey(githubRepo)]?.[env];
  if (raw === undefined) return undefined;
  const r = EnvSchema.safeParse(raw);
  return r.success ? r.data : "unreadable";
}

/** The readable events of an environment, oldest first. `undefined` when the file or the entry cannot be read. Never throws. */
export function readDeliveryHistory(githubRepo: string, env: string): DeliveryHistory | undefined {
  try {
    const e = envOf(readRepos(), githubRepo, env);
    if (e === "unreadable") return undefined;
    if (!e) return { events: [] };
    const events: DeliveryEvent[] = [];
    for (const raw of e.events) {
      const r = EventSchema.safeParse(raw);
      if (r.success) events.push(r.data);
    }
    return { startedAt: e.startedAt, ...(e.cutAt ? { cutAt: e.cutAt } : {}), events: events.sort(byAt) };
  } catch {
    return undefined;
  }
}

/**
 * Inside withAuthLock: adds the events whose `kind:id` is not stored yet. Old events are dropped (120 days) and the newest 5000 stay.
 * A read or write failure, and an entry this version cannot read, throw; nothing is changed then. Returns the events that were added.
 */
export function recordDeliveryLocked(githubRepo: string, env: string, add: readonly DeliveryEvent[], now: number = Date.now()): DeliveryEvent[] {
  // the file format allows environment names of up to 40 characters, the length of a deploy's environment
  if (add.length === 0 || env.length === 0 || env.length > 40) return [];
  const repos = readRepos();
  const key = repoKey(githubRepo);
  const cur = envOf(repos, githubRepo, env);
  if (cur === "unreadable") throw new RepoError("bad-settings", "delivery-history.json holds an entry this version cannot read; the file is not changed");
  const raws: unknown[] = cur?.events ?? [];
  const known = new Map<string, DeliveryEvent>();
  const foreign: unknown[] = [];
  for (const raw of raws) {
    const r = EventSchema.safeParse(raw);
    if (r.success) known.set(keyOf(r.data), r.data);
    else foreign.push(raw);
  }
  const added: DeliveryEvent[] = [];
  for (const e of add) {
    const ev = EventSchema.parse(e);
    if (known.has(keyOf(ev))) continue;
    known.set(keyOf(ev), ev);
    added.push(ev);
  }
  if (added.length === 0) return [];
  const oldest = new Date(now - RETENTION_DAYS * DAY_MS).toISOString();
  let kept = [...known.values()].filter((e) => e.at >= oldest).sort(byAt);
  let cutAt = cur?.cutAt;
  if (kept.length > MAX_EVENTS) {
    const dropped = kept.slice(0, kept.length - MAX_EVENTS);
    cutAt = dropped[dropped.length - 1]?.at ?? cutAt;
    kept = kept.slice(-MAX_EVENTS);
  }
  const next: Env = { startedAt: cur?.startedAt ?? new Date(now).toISOString(), ...(cutAt ? { cutAt } : {}), events: [...foreign, ...kept] };
  const envs: Record<string, unknown> = { ...(repos[key] ?? {}) };
  if (!Object.hasOwn(envs, env) && Object.keys(envs).length >= MAX_ENVS) throw new RepoError("limit", "too many environments have a delivery history");
  if (!repos[key] && Object.keys(repos).length >= MAX_REPOS) throw new RepoError("limit", "too many repositories have a delivery history");
  envs[env] = next;
  writeJsonFile(deliveryHistoryPath(), { version: 1, repos: { ...repos, [key]: envs } });
  return added;
}

/**
 * Inside withAuthLock: a deploy that reached a final state. The event time is when the final state was recorded (the completion as the
 * Foundry saw it), not the dispatch time, so a slow workflow counts its real duration. Other states add nothing.
 */
export function recordDeployLocked(githubRepo: string, rec: DeployRecord, now: number = Date.now()): void {
  if (rec.state !== "succeeded" && rec.state !== "failed" && rec.state !== "unknown") return;
  recordDeliveryLocked(githubRepo, rec.environment, [{ kind: "deploy", id: rec.id, at: at(now), commit: rec.commit, state: rec.state }], now);
}

/**
 * Inside withAuthLock: a verdict of a check or a watch round. A verdict is skipped only when the last recorded verdict of the SAME
 * deploy has the same state (a repeated pass, or a repeated failure of one outage). Every transition is kept: fail, pass, fail again
 * is three events, so a second outage of a deploy is never lost.
 */
export function recordVerdictLocked(githubRepo: string, env: string, v: { id: string; deployId: string; at: string; state: string }, now: number = Date.now()): void {
  if (v.state !== "passed" && v.state !== "failed") return;
  const h = readDeliveryHistory(githubRepo, env);
  if (!h) throw new RepoError("bad-settings", "delivery-history.json cannot be read; nothing is written");
  const last = h.events
    .filter((e): e is CheckEvent => e.kind === "check" && e.deployId === v.deployId && e.at <= v.at)
    .at(-1);
  if (last?.state === v.state) return;
  recordDeliveryLocked(githubRepo, env, [{ kind: "check", id: v.id, deployId: v.deployId, at: v.at, state: v.state }], now);
}

/** Inside withAuthLock: the verdicts of the watch rounds that are new in `after` (`before` is the entry as it was). */
export function recordWatchLocked(githubRepo: string, env: string, before: Entry | undefined, after: Entry, verdictAt: string): void {
  const w = after.watch;
  if (!w) return;
  const had = new Set(before?.watch?.deployId === w.deployId ? before.watch.rounds.map((r) => r.id) : []);
  for (const r of w.rounds) {
    if (!had.has(r.id)) recordVerdictLocked(githubRepo, env, { id: r.id, deployId: w.deployId, at: verdictAt, state: r.state });
  }
}

/**
 * Inside withAuthLock: a rollback was started as the deploy `rollbackDeployId`. The event is keyed by that deploy id, not by the
 * proposal: a reservation that failed after this write leaves an event for a deploy that was never saved, and the retry (a new deploy
 * id) must still be recorded. Events whose deploy is not saved are dropped when the measures are read (see deliveryEventsOf).
 */
export function recordRollbackLocked(githubRepo: string, env: string, e: { deployId: string; rollbackDeployId: string; at: string }): void {
  recordDeliveryLocked(githubRepo, env, [{ kind: "rollback", id: e.rollbackDeployId, deployId: e.deployId, rollbackDeployId: e.rollbackDeployId, at: e.at }]);
}
