import { join } from "node:path";
import { z } from "zod";
import { RepoError } from "../auth/repo-url.js";
import { dataHome, readJsonFile, withAuthLock, writeJsonFile } from "../auth/store.js";
import { recordWatchLocked } from "./delivery-history.js";

/**
 * The watch after a deploy (#1793): `deploy-watch.json`, by GitHub repository (lower case) and environment. An entry holds `goods` (the
 * deploys whose check passed: the targets of a rollback, kept when the check records are pruned), `bad` (deploys that got a proposal) and
 * the `watch` of the latest deploy: its settled rounds, the open round, the count of failed rounds in a row and the rollback proposal.
 * An entry this version cannot read is never overwritten: writes stop with an error, and reads say "not known".
 * Only functions marked "Locked" may be called inside withAuthLock; the others read only.
 */

export const watchPath = (): string => join(dataHome(), "deploy-watch.json");

export const ROLLBACK_DETECTOR = "rollback-proposed";
export const MAX_ROUNDS = 60;
export const MAX_GOODS = 20;
/** Bad deploys kept (an id is dropped only once its check is gone; see watch.ts). */
export const MAX_BAD = 200;
/** A claim (a rollback that is being started) older than this is released by the next tick. */
export const CLAIM_MS = 900_000;
const MAX_REPOS = 100_000;
const MAX_ENVS = 10_000;

const SHA = /^[0-9a-f]{40}$/;
const WORKFLOW_STATES = ["starting", "queued", "running", "succeeded", "failed", "unknown"] as const;
const VERDICT_STATES = ["passed", "failed", "unknown"] as const;
const ENDS = ["passed", "newer-deploy", "dismissed", "rolled-back"] as const;

const RoundSchema = z.strictObject({
  id: z.uuid(),
  at: z.iso.datetime(),
  state: z.enum(VERDICT_STATES),
  failing: z.string().max(500).optional(),
  workflow: z.strictObject({ file: z.string().min(1).max(100), state: z.enum(WORKFLOW_STATES), runId: z.number().int().min(1).optional() }).optional(),
});
export type Round = z.infer<typeof RoundSchema>;

const CurrentSchema = z.strictObject({
  id: z.uuid(),
  at: z.iso.datetime(),
  /** When a job of this round last ran (or the round was made): the round serviced longest ago goes first. */
  servicedAt: z.iso.datetime(),
  lease: z.strictObject({ id: z.uuid(), until: z.iso.datetime() }).optional(),
  paths: z.strictObject({ state: z.enum(VERDICT_STATES), failing: z.string().max(500).optional() }).optional(),
  workflow: z
    .strictObject({
      file: z.string().min(1).max(100),
      state: z.enum(WORKFLOW_STATES),
      startedAt: z.iso.datetime(),
      runId: z.number().int().min(1).optional(),
      reason: z.string().max(400).optional(),
    })
    .optional(),
  /** The `smoke-start` line of this round is owed (its operation id is the round id). */
  auditOwed: z.strictObject({ result: z.enum(["ok", "failed"]) }).optional(),
});
export type Current = z.infer<typeof CurrentSchema>;

const DeployRefSchema = z.strictObject({ deployId: z.uuid(), commit: z.string().regex(SHA) });

const ProposalSchema = z.strictObject({
  id: z.uuid(),
  at: z.iso.datetime(),
  failing: z.string().max(500).optional(),
  from: DeployRefSchema,
  to: DeployRefSchema,
  state: z.enum(["open", "ended"]),
  end: z.enum(ENDS).optional(),
  endedAt: z.iso.datetime().optional(),
  by: z.string().min(1).max(100).optional(),
  claim: z.strictObject({ by: z.string().min(1).max(100), at: z.iso.datetime() }).optional(),
});
export type Proposal = z.infer<typeof ProposalSchema>;

const WatchSchema = z.strictObject({
  deployId: z.uuid(),
  environment: z.string().min(1).max(40),
  githubEnvironment: z.string().min(1).max(255),
  commit: z.string().regex(SHA),
  /** The branch the deploy's workflow ran on: each round's dispatch uses it. */
  ref: z.string().min(1).max(255),
  by: z.string().min(1).max(100),
  since: z.iso.datetime(),
  until: z.iso.datetime(),
  address: z.string().min(1).max(500),
  rounds: z.array(RoundSchema).max(MAX_ROUNDS),
  current: CurrentSchema.optional(),
  fails: z.number().int().min(0),
  proposal: ProposalSchema.optional(),
});
export type Watch = z.infer<typeof WatchSchema>;

const GoodSchema = z.strictObject({ deployId: z.uuid(), commit: z.string().regex(SHA), at: z.iso.datetime() });
export type Good = z.infer<typeof GoodSchema>;

const EntrySchema = z.strictObject({ goods: z.array(GoodSchema).max(MAX_GOODS), bad: z.array(z.uuid()).max(MAX_BAD), watch: WatchSchema.optional() });
export type Entry = z.infer<typeof EntrySchema>;

const FileSchema = z.object({ version: z.literal(1), repos: z.record(z.string().min(1).max(200), z.record(z.string().min(1).max(255), z.unknown())) });
export type WatchRepos = Record<string, Record<string, unknown>>;

const repoKey = (githubRepo: string): string => githubRepo.toLowerCase();

/** The stored watches. A missing file is none; a broken one throws. */
export function readWatches(): WatchRepos {
  return readJsonFile(watchPath(), FileSchema, { version: 1 as const, repos: {} }).repos;
}

/** The entry of an environment: `undefined` when there is none, "unreadable" when it is there and this version cannot read it. */
export function entryOf(repos: WatchRepos, githubRepo: string, env: string): Entry | undefined | "unreadable" {
  const raw = repos[repoKey(githubRepo)]?.[env];
  if (raw === undefined) return undefined;
  const r = EntrySchema.safeParse(raw);
  return r.success ? r.data : "unreadable";
}

/** Every entry: where it is and the entry ("unreadable" for one this version cannot read). */
export function allEntries(repos: WatchRepos): { githubRepo: string; env: string; e: Entry | "unreadable" }[] {
  const out: { githubRepo: string; env: string; e: Entry | "unreadable" }[] = [];
  for (const [githubRepo, envs] of Object.entries(repos)) {
    for (const env of Object.keys(envs)) {
      const e = entryOf(repos, githubRepo, env);
      if (e !== undefined) out.push({ githubRepo, env, e });
    }
  }
  return out;
}

/**
 * Inside withAuthLock: reads the file again and applies `fn` to the entry. `fn` answers the new entry, `undefined` (remove it) or
 * "skip" (nothing is written; the answer is false). An entry this version cannot read, and a file that cannot be read, throw
 * and are never replaced.
 */
export function updateEntryLocked(githubRepo: string, env: string, fn: (e: Entry | undefined) => Entry | undefined | "skip"): boolean {
  const repos = readWatches();
  const key = repoKey(githubRepo);
  const cur = entryOf(repos, githubRepo, env);
  if (cur === "unreadable") throw new RepoError("bad-settings", "deploy-watch.json holds an entry this version cannot read; the file is not changed");
  const next = fn(cur);
  if (next === "skip") return false;
  const envs: Record<string, unknown> = { ...(repos[key] ?? {}) };
  if (next === undefined) delete envs[env];
  else {
    if (!Object.hasOwn(envs, env) && Object.keys(envs).length >= MAX_ENVS) throw new RepoError("limit", "too many environments have a watch");
    if (!repos[key] && Object.keys(repos).length >= MAX_REPOS) throw new RepoError("limit", "too many repositories have a watch");
    const parsed = EntrySchema.parse(next);
    // the delivery history first (#1794): a failed write throws here, so the rounds are not saved without it
    recordWatchLocked(githubRepo, env, cur, parsed, new Date().toISOString());
    envs[env] = parsed;
  }
  const all: WatchRepos = { ...repos, [key]: envs };
  if (Object.keys(envs).length === 0) delete all[key];
  writeJsonFile(watchPath(), { version: 1, repos: all });
  return true;
}

/** Takes the auth lock and applies `updateEntryLocked`. */
export const updateEntry = (githubRepo: string, env: string, fn: (e: Entry | undefined) => Entry | undefined | "skip"): boolean =>
  withAuthLock(() => updateEntryLocked(githubRepo, env, fn));

export const openProposal = (w: Watch | undefined): Proposal | undefined => (w?.proposal?.state === "open" ? w.proposal : undefined);

/** The proposal ended for `end`. */
export const ended = (p: Proposal, end: (typeof ENDS)[number], at: string, by?: string): Proposal => {
  const { claim: _claim, ...rest } = p;
  return { ...rest, state: "ended", end, endedAt: at, ...(by ? { by } : {}) };
};

/** What the monitor gets for an open proposal. */
export interface RollbackInput {
  repo: string;
  environment: string;
  id: string;
  at: string;
  failing?: string;
  from: { deployId: string; commit: string };
  to: { deployId: string; commit: string };
}

/** What the API shows of an open proposal: no person, no claim. */
export interface RollbackView {
  id: string;
  environment: string;
  /** The id of the earlier deploy the proposal goes back to (the body of the rollback call). */
  deploymentId: string;
  from: string;
  to: string;
  failing?: string;
  at: string;
}

const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The open proposals of a GitHub repository, sorted by environment; `undefined` when they cannot be read. Never throws. */
export function rollbackViews(githubRepo: string): RollbackView[] | undefined {
  try {
    const repos = readWatches();
    const out: RollbackView[] = [];
    for (const env of Object.keys(repos[repoKey(githubRepo)] ?? {})) {
      const e = entryOf(repos, githubRepo, env);
      if (e === "unreadable") return undefined;
      const p = openProposal(e?.watch);
      if (!e?.watch || !p) continue;
      out.push({ id: p.id, environment: e.watch.environment, deploymentId: p.to.deployId, from: p.from.commit, to: p.to.commit, ...(p.failing ? { failing: p.failing } : {}), at: p.at });
    }
    return out.sort((a, b) => byName(a.environment, b.environment));
  } catch {
    return undefined;
  }
}
