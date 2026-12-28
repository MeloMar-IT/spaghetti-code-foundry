import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { loadConfig } from "../config.js";
import { DEFAULT_WORKSPACE, suppliedWorkspaces, validWorkspaceId, type Workspace } from "../workspaces/list.js";
import { savedTeamRuleIds } from "../workspaces/downgrade.js";
import { findLocalRepo, getRepo, listAllRepos, type RepoRecord } from "./repos.js";
import { isLocalRepoName } from "./local-name.js";
import { RepoError, githubNameOf } from "./repo-url.js";
import { dataHome, readJsonFile, withAuthLock, writeJsonFile } from "./store.js";

/**
 * Review rules (#1733): the text a repository's admin gives the pr-review agents, besides the team's rules (a workspace's
 * `review_rules`). Stored in `review-rules.json` (not in `repos.json`: its schema is strict, so an older version could not read a
 * new field). The lookups never throw: they say `error: true` when a rule exists but cannot be read, so a run stops instead of
 * running without its rules.
 */

export const MAX_REVIEW_RULES = 8000;

export const reviewRulesPath = (): string => join(dataHome(), "review-rules.json");

const FileSchema = z.object({
  version: z.literal(1),
  repos: z.record(z.string().min(1).max(100), z.string().max(MAX_REVIEW_RULES)),
});

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** Line ends as LF and no space at the end. */
export const cleanRulesText = (t: string): string => t.replaceAll("\r\n", "\n").replaceAll("\r", "\n").trimEnd();

/** Text of at most 8000 characters without control characters (a tab and line ends are fine). */
export function validRulesText(t: unknown): t is string {
  return typeof t === "string" && t.length <= MAX_REVIEW_RULES && !CONTROL.test(t);
}

const BAD_BODY = `reviewRules must be text of at most ${MAX_REVIEW_RULES} characters without control characters, or null`;

/** The text to store from a request body `{ reviewRules: string | null }`; null clears. Throws a `bad-settings` RepoError. */
export function checkReviewRulesBody(body: unknown): string | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new RepoError("bad-settings", BAD_BODY);
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== "reviewRules") throw new RepoError("bad-settings", BAD_BODY);
  const v = (body as { reviewRules: unknown }).reviewRules;
  if (v === null) return null;
  if (typeof v !== "string") throw new RepoError("bad-settings", BAD_BODY);
  const text = cleanRulesText(v);
  if (!validRulesText(text)) throw new RepoError("bad-settings", BAD_BODY);
  return text === "" ? null : text;
}

/** The stored texts by record id. A missing file gives `{}`; a broken one throws. */
export function readReviewRules(): Record<string, string> {
  return { ...readJsonFile(reviewRulesPath(), FileSchema, { version: 1 as const, repos: {} }).repos };
}

/** Sets or clears (null) the rules of a record. `changed` tells whether the stored state differs now. Throws not-found for an unknown id. */
export function setRepoReviewRules(id: string, text: string | null): { reviewRules: string | null; changed: boolean } {
  return withAuthLock(() => {
    if (!getRepo(id)) throw new RepoError("not-found", "no such repository");
    const all = readReviewRules();
    if ((all[id] ?? null) === text) return { reviewRules: text, changed: false };
    const live = new Set(listAllRepos().map((r) => r.id));
    const next: Record<string, string> = {};
    for (const [k, v] of Object.entries(all)) if (k !== id && live.has(k)) next[k] = v;
    if (text) next[id] = text;
    if (Object.keys(next).length === 0 && !existsSync(reviewRulesPath())) return { reviewRules: text, changed: true };
    writeJsonFile(reviewRulesPath(), { version: 1, repos: next });
    return { reviewRules: text, changed: true };
  });
}

export interface RulesLookup {
  text?: string;
  error?: true;
}

interface RepoDeps {
  read: () => Record<string, string>;
  records: () => readonly Pick<RepoRecord, "id" | "url" | "owner">[];
  findLocal: (name: string) => Pick<RepoRecord, "id"> | undefined;
}
const REPO_DEPS: RepoDeps = { read: readReviewRules, records: listAllRepos, findLocal: findLocalRepo };

/**
 * The repository's rules for a run. A local name uses its record; a GitHub name matches every record of it: the run owner's record
 * first, then the first other record that has rules. Never throws: an unreadable store gives `{ error: true }`.
 */
export function repoReviewRulesFor(githubRepo: string | undefined, owner: string | undefined, deps: RepoDeps = REPO_DEPS): RulesLookup {
  try {
    const name = githubRepo?.trim();
    if (!name) return {};
    const stored = deps.read();
    const pick = (t: string | undefined): RulesLookup => (t ? { text: t } : {});
    if (isLocalRepoName(name)) {
      const rec = deps.findLocal(name);
      return rec ? pick(stored[rec.id]) : {};
    }
    const want = githubNameOf(`https://github.com/${name}`)?.toLowerCase();
    if (!want) return {};
    const mine: string[] = [];
    const others: string[] = [];
    for (const r of deps.records()) {
      if (typeof r?.url !== "string" || githubNameOf(r.url)?.toLowerCase() !== want) continue;
      const t = stored[r.id];
      if (!t) continue;
      (owner && r.owner === owner ? mine : others).push(t);
    }
    return pick(mine[0] ?? others[0]);
  } catch {
    return { error: true };
  }
}

interface TeamDeps {
  supplied: typeof suppliedWorkspaces;
  load: () => { workspaces: readonly Workspace[] };
  /** The workspaces whose rules `scf workspaces downgrade` saved aside (#2011). Default: the side file. */
  saved?: () => ReadonlySet<string>;
}
const TEAM_DEPS: TeamDeps = { supplied: suppliedWorkspaces, load: loadConfig, saved: savedTeamRuleIds };

/**
 * The team's rules: the `review_rules` of the run's workspace. "default" and an unknown id have none. Not `currentWorkspaces()`:
 * that reads a failed load as an empty list, which would hide a broken config as "no rules". While the rules of a workspace are
 * saved aside (`scf workspaces downgrade`) and config.yaml has none, the answer is `error` (the run stops), and so it is when the
 * side file cannot be read. A plugin's list does not use the side file. Never throws.
 */
export function teamReviewRules(workspace: string | undefined, deps: TeamDeps = TEAM_DEPS): RulesLookup {
  if (!validWorkspaceId(workspace) || workspace === DEFAULT_WORKSPACE) return {};
  try {
    const supplied = deps.supplied();
    let list: readonly Workspace[];
    if (supplied) {
      if (!supplied.ok) return { error: true };
      list = supplied.list;
    } else {
      list = deps.load().workspaces;
    }
    const text = list.find((w) => w.id === workspace)?.review_rules;
    if (text) return { text };
    if (!supplied && (deps.saved ?? savedTeamRuleIds)().has(workspace)) return { error: true };
    return {};
  } catch {
    return { error: true };
  }
}

/**
 * The variables of a run's steps: `FACTORY_REVIEW_RULES_TEAM` and `FACTORY_REVIEW_RULES_REPO` when there is text, and
 * `FACTORY_REVIEW_RULES_ERROR=1` when a rule could not be read (no rule variable is set for that source). Never throws.
 */
export function reviewRulesEnv(
  i: { githubRepo?: string; owner?: string; workspace?: string },
  deps?: { repo?: (githubRepo: string | undefined, owner: string | undefined) => RulesLookup; team?: (workspace: string | undefined) => RulesLookup },
): Record<string, string> {
  const lookup = (f: () => RulesLookup): RulesLookup => {
    try {
      return f();
    } catch {
      return { error: true };
    }
  };
  const team = lookup(() => (deps?.team ?? teamReviewRules)(i.workspace));
  const repo = lookup(() => (deps?.repo ?? repoReviewRulesFor)(i.githubRepo, i.owner));
  return {
    ...(team.text ? { FACTORY_REVIEW_RULES_TEAM: team.text } : {}),
    ...(repo.text ? { FACTORY_REVIEW_RULES_REPO: repo.text } : {}),
    ...(team.error || repo.error ? { FACTORY_REVIEW_RULES_ERROR: "1" } : {}),
  };
}
