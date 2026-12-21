import { z } from "zod";
import { isLocalRepoName, localRepoName } from "../auth/local-name.js";
import { githubNameOf, validGithubName } from "../auth/repo-url.js";
import { validWorkspaceId, WORKSPACE_ID_RE } from "../workspaces/list.js";

/**
 * A campaign (#1761, part 1 of #1640): one change written once, with the repositories it applies to. This file holds the
 * record, the limits and the pure checks. It reads no file: repository lookups are passed in.
 */

export const CAMPAIGN_LIMITS = { title: 200, text: 20_000, repos: 200, search: 100, name: 200 } as const;
export const CAMPAIGN_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A lowercase word. Later parts add states; this part only writes `draft`. */
export const STATE_RE = /^[a-z][a-z-]{0,39}$/;
export const DRAFT = "draft";

const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

export const CampaignRepoSchema = z.object({ name: z.string().min(1).max(CAMPAIGN_LIMITS.name), repoId: z.string().min(1).max(100) }).strict();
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
  })
  .strict();

export type Campaign = z.infer<typeof CampaignSchema>;
export type CampaignRepo = z.infer<typeof CampaignRepoSchema>;
export type CampaignSummary = Omit<Campaign, "version" | "text">;
export type CampaignView = Omit<Campaign, "version">;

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

export function summaryOf(c: Campaign): CampaignSummary {
  const { version: _v, text: _t, ...rest } = c;
  return rest;
}

export function viewOf(c: Campaign): CampaignView {
  const { version: _v, ...rest } = c;
  return rest;
}
