import { z } from "zod";
import { isLocalRepoName, localRepoName } from "../auth/local-name.js";
import { githubNameOf, validGithubName } from "../auth/repo-url.js";
import type { NextStep } from "../next-step.js";
import { validWorkspaceId, WORKSPACE_ID_RE } from "../workspaces/list.js";

/**
 * A campaign (#1761, part 1 of #1640): one change written once, with the repositories it applies to. This file holds the
 * record, the limits and the pure checks. It reads no file: repository lookups are passed in.
 */

export const CAMPAIGN_LIMITS = { title: 200, text: 20_000, repos: 200, search: 100, name: 200 } as const;
export const CAMPAIGN_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A lowercase word (`draft`, `dry_run`). Later parts add states. */
export const STATE_RE = /^[a-z][a-z_-]{0,39}$/;
export const DRAFT = "draft";
export const DRY_RUN = "dry_run";
/** The number of repositories a dry run files stories in (#1762). */
export const DRY_RUN_LIMITS = { min: 1, max: 5, default: 2 } as const;
export const AWAITING_APPROVAL = "awaiting_approval";
export const RUNNING = "running";
export const CAP_REACHED = "cap_reached";
export const FINISHED = "finished";
/** The states of the owner's control (#1766). An older build keeps them (a free word) and its sweep ignores them. */
export const PAUSED = "paused";
export const STOPPED = "stopped";
export const TAKEN_BACK = "taken_back";
/** What an approval may set (#1763): stories open at once, and the spending cap in USD. */
export const APPROVE_LIMITS = { parallel: { min: 1, max: 20, default: 3 }, capMaxUsd: 1_000_000 } as const;
/** The create calls one repository gets before a lookup that proves no story exists saves `failed`. */
export const MAX_TRIES = 3;
/** How the filing of one repository ended; `pending` is an attempt whose result is not known yet (#1763). */
export const FILINGS = ["filed", "not_watched", "failed", "pending"] as const;
export type Filing = (typeof FILINGS)[number];

const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

/** What one repository learned (#1765): code points per note, notes per story, and code points of the whole section. */
export const NOTE_LIMITS = { note: 1500, notes: 5, total: 6000 } as const;
/** The text is limited in UTF-16 units: twice the code points covers surrogate pairs. */
export const CampaignNoteSchema = z.object({ text: z.string().min(1).max(NOTE_LIMITS.note * 2), at: z.iso.datetime() }).strict();
export type CampaignNote = z.infer<typeof CampaignNoteSchema>;

// The fields after `repoId` are written by a start (#1762); a file saved before it has none of them.
export const CampaignRepoSchema = z
  .object({
    name: z.string().min(1).max(CAMPAIGN_LIMITS.name),
    repoId: z.string().min(1).max(100),
    issue: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
    url: z.string().min(1).max(500).optional(),
    filing: z.enum(FILINGS).optional(),
    reason: z.string().min(1).max(300).optional(),
    // written by the sweep (#1763)
    outcome: z.enum(["done", "failed"]).optional(),
    tries: z.number().int().min(1).max(MAX_TRIES).optional(),
    attemptAt: z.iso.datetime().optional(),
    /** A `failed` filing that a marker lookup found no story for (or that failed before any call): its verdict is final. Without it a failure may hide a story whose answer was lost. */
    checked: z.literal(true).optional(),
    // written by the sweep (#1765)
    note: CampaignNoteSchema.optional(),
  })
  .strict();
export const CampaignSchema = z
  .object({
    version: z.literal(1),
    id: z.string().regex(CAMPAIGN_ID_RE),
    title: z.string().min(1).max(1000),
    text: z.string().min(1).max(100_000),
    owner: z.string().min(1).max(200),
    workspace: z.string().regex(WORKSPACE_ID_RE),
    created: z.iso.datetime(),
    state: z.string().regex(STATE_RE),
    repos: z.array(CampaignRepoSchema).max(CAMPAIGN_LIMITS.repos),
    dryRun: z.number().int().min(DRY_RUN_LIMITS.min).max(DRY_RUN_LIMITS.max).optional(),
    started: z.iso.datetime().optional(),
    // written by an approval and the sweep (#1763)
    parallel: z.number().int().min(APPROVE_LIMITS.parallel.min).max(APPROVE_LIMITS.parallel.max).optional(),
    capUsd: z.number().positive().max(APPROVE_LIMITS.capMaxUsd).optional(),
    approvedBy: z.string().min(1).max(200).optional(),
    approvedAt: z.iso.datetime().optional(),
    stateSince: z.iso.datetime().optional(),
    /** The lease of the sweep that files for this campaign: never shown. */
    sweep: z.object({ by: z.string().min(1).max(100), until: z.iso.datetime() }).strict().optional(),
  })
  .strict();

export type Campaign = z.infer<typeof CampaignSchema>;
export type CampaignRepo = z.infer<typeof CampaignRepoSchema>;
export type CampaignSummary = Omit<Campaign, "version" | "text" | "sweep">;
/** A repository of a campaign as the API shows it: a filed one adds where its story stands (`state`, `status`, `pullRequest`). */
export type CampaignRepoView = CampaignRepo & { state?: string; status?: string; pullRequest?: string };
export type CampaignView = Omit<Campaign, "version" | "repos" | "sweep"> & { repos: CampaignRepoView[]; next?: NextStep };

/** A refused input: answered with 400. */
export class CampaignInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CampaignInputError";
  }
}

export type RepoLike = { id: string; url: string; method: string };

const length = (s: string): number => [...s].length;

/**
 * A string of 1..max code points without a control character. The control-character check runs on the value as given,
 * before any trimming, so a line break or tab at either end is refused too.
 */
function checkString(v: unknown, label: string, max: number, trim: boolean): string {
  if (typeof v !== "string") throw new CampaignInputError(`give the ${label} as text`);
  if (CONTROL_RE.test(v)) throw new CampaignInputError(`the ${label} has a control character`);
  const s = trim ? v.trim() : v;
  const n = length(s);
  if (n < 1 || n > max) throw new CampaignInputError(`give the ${label} with 1 to ${max} characters`);
  return s;
}

export const checkTitle = (v: unknown): string => checkString(v, "title", CAMPAIGN_LIMITS.title, true);
export const checkSearch = (v: unknown): string => checkString(v, "search", CAMPAIGN_LIMITS.search, true);

/** The text of the change: its ends are trimmed, and no control character is allowed (not even a line break). */
export function checkText(v: unknown): string {
  return checkString(v, "text", CAMPAIGN_LIMITS.text, true);
}

export function checkRepoName(v: unknown): string {
  const bad = () => new CampaignInputError("not a repository name: give owner/name or local:…");
  if (typeof v !== "string" || v.length > CAMPAIGN_LIMITS.name || CONTROL_RE.test(v)) throw bad();
  if (!validGithubName(v) && !isLocalRepoName(v)) throw bad();
  return v;
}

/** The same text for an unknown repository, another account's and one outside the workspaces. */
export const unknownRepo = (name: string): CampaignInputError => new CampaignInputError(`no such repository: ${name}`);

/** `owner/name` of a GitHub record, `local:…` of a local one; undefined for any other host. */
export function repoNameOf(rec: RepoLike): string | undefined {
  if (rec.method === "local") return localRepoName(rec);
  return githubNameOf(rec.url);
}

function pushUnique(list: CampaignRepo[], seen: Set<string>, rec: RepoLike, name: string): void {
  if (seen.has(rec.id)) return;
  seen.add(rec.id);
  list.push({ name, repoId: rec.id });
}

function checkCount(n: number): void {
  if (n > CAMPAIGN_LIMITS.repos) throw new CampaignInputError(`a campaign names at most ${CAMPAIGN_LIMITS.repos} repositories`);
}

/** The repositories for a list of names. `find` is the scoped lookup of the caller. */
export function selectByNames(given: unknown, find: (name: string) => RepoLike | undefined): CampaignRepo[] {
  if (!Array.isArray(given) || given.length === 0) throw new CampaignInputError("give `repos` as a list of repository names");
  checkCount(given.length);
  const out: CampaignRepo[] = [];
  const seen = new Set<string>();
  for (const v of given as unknown[]) {
    const name = checkRepoName(v);
    const rec = find(name);
    const canonical = rec && repoNameOf(rec);
    if (!rec || canonical === undefined) throw unknownRepo(name);
    pushUnique(out, seen, rec, canonical);
  }
  return out;
}

/** The repositories whose name holds the query, in any case. `mine` is the caller's repositories in their workspaces. */
export function selectBySearch(query: unknown, mine: readonly RepoLike[]): CampaignRepo[] {
  const q = checkSearch(query).toLowerCase();
  const out: CampaignRepo[] = [];
  const seen = new Set<string>();
  for (const rec of mine) {
    const name = repoNameOf(rec);
    if (name !== undefined && name.toLowerCase().includes(q)) pushUnique(out, seen, rec, name);
  }
  if (out.length === 0) throw new CampaignInputError("no repository of yours matches the search");
  checkCount(out.length);
  return out;
}

export type Pick_ = { repos: unknown } | { search: unknown };
export type CampaignInput = { title?: string; text?: string; workspace?: string; pick?: Pick_ };

/** Checks the body of a create or an edit. Unknown fields are refused. */
export function parseCampaignBody(body: Record<string, unknown>, mode: "create" | "edit"): CampaignInput {
  const allowed = new Set(["title", "text", "repos", "search", ...(mode === "create" ? ["workspace"] : [])]);
  for (const k of Object.keys(body)) if (!allowed.has(k)) throw new CampaignInputError(`unknown field: ${k.length > 40 || CONTROL_RE.test(k) ? "…" : k}`);
  const has = (k: string): boolean => body[k] !== undefined;
  if (has("repos") && has("search")) throw new CampaignInputError("give `repos` or `search`, not both");
  const out: CampaignInput = {};
  if (has("title")) out.title = checkTitle(body.title);
  if (has("text")) out.text = checkText(body.text);
  if (has("repos")) out.pick = { repos: body.repos };
  if (has("search")) out.pick = { search: body.search };
  if (has("workspace")) {
    if (!validWorkspaceId(body.workspace)) throw new CampaignInputError("give a valid workspace id");
    out.workspace = body.workspace;
  }
  if (mode === "create") {
    if (out.title === undefined) throw new CampaignInputError("give the title");
    if (out.text === undefined) throw new CampaignInputError("give the text");
    if (!out.pick) throw new CampaignInputError("give the repositories as `repos` or `search`");
  } else if (out.title === undefined && out.text === undefined && !out.pick) {
    throw new CampaignInputError("give something to change: `title`, `text`, `repos` or `search`");
  }
  return out;
}

/** Checks the body of a start: only `dryRun`, a whole number from 1 to 5. */
export function parseStartBody(body: Record<string, unknown>): { dryRun?: number } {
  for (const k of Object.keys(body)) if (k !== "dryRun") throw new CampaignInputError(`unknown field: ${k.length > 40 || CONTROL_RE.test(k) ? "…" : k}`);
  const v = body.dryRun;
  if (v === undefined) return {};
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < DRY_RUN_LIMITS.min || v > DRY_RUN_LIMITS.max) {
    throw new CampaignInputError(`give dryRun as a whole number from ${DRY_RUN_LIMITS.min} to ${DRY_RUN_LIMITS.max}`);
  }
  return { dryRun: v };
}

/** The repositories a started campaign files in first: the first `dryRun` of them, in the stored order. */
export function dryRunTargets(c: Campaign): CampaignRepo[] {
  return c.repos.slice(0, c.dryRun ?? 0);
}

/** Checks the body of an approval: `parallel` (a whole number 1 to 20, optional) and `capUsd` (above 0, at most 1,000,000, required). */
export function parseApproveBody(body: Record<string, unknown>): { parallel?: number; capUsd: number } {
  for (const k of Object.keys(body)) if (k !== "parallel" && k !== "capUsd") throw new CampaignInputError(`unknown field: ${k.length > 40 || CONTROL_RE.test(k) ? "…" : k}`);
  const { parallel: p, capUsd: cap } = body;
  const lim = APPROVE_LIMITS.parallel;
  if (p !== undefined && (typeof p !== "number" || !Number.isSafeInteger(p) || p < lim.min || p > lim.max)) {
    throw new CampaignInputError(`give parallel as a whole number from ${lim.min} to ${lim.max}`);
  }
  if (typeof cap !== "number" || !Number.isFinite(cap) || cap <= 0 || cap > APPROVE_LIMITS.capMaxUsd) {
    throw new CampaignInputError(`give capUsd as a number above 0 and at most ${APPROVE_LIMITS.capMaxUsd}`);
  }
  return { ...(p !== undefined ? { parallel: p } : {}), capUsd: cap };
}

/** A call that takes no field (pause, resume, stop). */
export function parseNoFields(body: Record<string, unknown>): void {
  if (Object.keys(body).length > 0) throw new CampaignInputError("this call takes no fields");
}

/** The body of a take-back: `{ "dryRun": true }` for the preview, or `{ "confirm": "<token>" }`. Nothing else. */
export function parseTakeBackBody(body: Record<string, unknown>): { dryRun: true } | { confirm: string } {
  const keys = Object.keys(body);
  if (keys.length === 1 && keys[0] === "dryRun" && body.dryRun === true) return { dryRun: true };
  if (keys.length === 1 && keys[0] === "confirm" && typeof body.confirm === "string") return { confirm: body.confirm };
  throw new CampaignInputError('send either { "dryRun": true } or { "confirm": "<token>" }');
}

export function summaryOf(c: Campaign): CampaignSummary {
  const { version: _v, text: _t, sweep: _s, ...rest } = c;
  // the list holds no notes (#1765)
  return { ...rest, repos: rest.repos.map(({ note: _n, ...r }) => r) };
}

export function viewOf(c: Campaign): CampaignView {
  const { version: _v, sweep: _s, ...rest } = c;
  return rest;
}
