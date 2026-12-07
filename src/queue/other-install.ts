/**
 * Does another install work on the same repository (#1044)? Its status comments carry its install id. Only comments
 * of an account that can write to the repository count, so that a stranger cannot stop the watchers with a comment.
 */
import { ghActsAsApp, ghLogin, isStatusComment, recentRepoComments } from "../github.js";
import { ensureInstall, isOtherInstallPaused, noteOtherInstall, type InstallRecord, type OtherInstall } from "../data/install.js";
import { errorLine } from "../errors.js";

/** The line of a status comment that says which install wrote it. */
export const installMarker = (id: string): string => `<!-- claude-factory install=${id} -->`;
const MARKER_RE = /^<!-- claude-factory install=([0-9a-f]{32}) -->$/m;

/** A status comment edited longer ago than this says nothing about now. */
export const RECENT_MS = 24 * 3_600_000;
/** How often one repository is looked at. */
export const LOOK_EVERY_MS = 5 * 60_000;
const TIMEOUT_MS = 15_000;

export interface RepoComment {
  body?: string;
  updated_at?: string;
  issue_url?: string;
  user?: { login?: string; type?: string } | null;
  author_association?: string;
  performed_via_github_app?: unknown;
}

const WRITERS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/** The newest recent status comment of another install, from a writer of the repository. */
export function findOtherInstall(repo: string, comments: RepoComment[], own: InstallRecord, o: { now?: number; login?: string; app?: boolean } = {}): OtherInstall | undefined {
  const now = o.now ?? Date.now();
  let found: (OtherInstall & { time: number }) | undefined;
  for (const c of comments) {
    const body = c.body ?? "";
    if (!isStatusComment({ body })) continue;
    const id = MARKER_RE.exec(body.replace(/\r/g, ""))?.[1];
    if (!id || id === own.id) continue;
    const time = Date.parse(c.updated_at ?? "");
    if (!(time >= now - RECENT_MS) || time <= Date.parse(own.quietBefore ?? "") || time <= Date.parse(own.quiet[id] ?? "")) continue;
    const trusted = WRITERS.has(c.author_association ?? "") || (!!o.login && c.user?.login === o.login) || (!!o.app && c.user?.type === "Bot" && !!c.performed_via_github_app);
    if (!trusted || (found && found.time >= time)) continue;
    found = { time, at: new Date(now).toISOString(), id, repo, issue: Number(/\/issues\/(\d+)$/.exec(c.issue_url ?? "")?.[1] ?? 0) };
  }
  if (!found) return undefined;
  const { time: _, ...seen } = found;
  return seen;
}

async function readComments(repo: string, since: string): Promise<{ comments: RepoComment[]; login?: string; app: boolean }> {
  const comments = (await recentRepoComments(repo, since, TIMEOUT_MS)) as RepoComment[];
  const app = ghActsAsApp();
  return { comments: Array.isArray(comments) ? comments : [], app, login: app ? undefined : await ghLogin(TIMEOUT_MS).catch(() => undefined) };
}

export interface DetectorOptions {
  home: () => string;
  log: (msg: string) => void;
  /** Another install was just seen: the watchers must stop. */
  found: (seen: OtherInstall) => void;
  fetch?: typeof readComments;
  now?: () => number;
}

/**
 * Looked at before a watcher's check. True: do not check, another install was seen. A repository is read at most once
 * in a few minutes; when GitHub cannot be read, nothing is stopped.
 */
export function otherInstallDetector(o: DetectorOptions): (repo: string) => Promise<boolean> {
  const looks = new Map<string, { at: number; done: Promise<void> }>();
  const now = o.now ?? Date.now;
  const look = async (repo: string): Promise<void> => {
    try {
      const home = o.home();
      const own = ensureInstall(home);
      if (!own) return;
      const r = await (o.fetch ?? readComments)(repo, new Date(now() - RECENT_MS).toISOString());
      const seen = findOtherInstall(repo, r.comments, own, { now: now(), login: r.login, app: r.app });
      if (!seen || isOtherInstallPaused(home)) return;
      noteOtherInstall(home, seen);
      o.log(`! another Foundry works on ${repo} (see #${seen.issue}): the watchers are paused`);
      o.found(seen);
    } catch (e) {
      o.log(`! [${repo}] could not look for another install: ${errorLine((e as Error).message)}`);
    }
  };
  return async (repo) => {
    const have = looks.get(repo);
    if (!have || now() - have.at >= LOOK_EVERY_MS) looks.set(repo, { at: now(), done: look(repo) });
    await looks.get(repo)!.done;
    return isOtherInstallPaused(o.home());
  };
}
