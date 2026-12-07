import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { githubKey } from "../auth/repo-url.js";
import { FACTORY_HOME } from "../flow/load.js";
import { validCommit } from "./build-claims.js";
import { validReleaseTagName } from "./tag-name.js";

/**
 * What the release tags remember per repository, in <data folder>/release-tags/<hash>/:
 *   state.json          the first tag still to make, the tag being made now, and the notes not yet posted on a pull request
 *   commits/<ab>/<sha>  one file per commit that is handled for good: "tagged <name>" or "refused <name>"
 *   objects/<ab>/<sha>  the commit an annotated tag object points at (never changes, so it is asked once)
 *   releases/<ab>/<sha> one file per commit whose GitHub release was tried for good (#1121): "made <name>", "left <name>" or "failed <name>"
 */
export interface TagWork {
  sha: string;
  name: string;
  /** The release pull request that merged the commit, if there is one. */
  pr?: number;
}
export interface ReleaseTagState {
  version: 1;
  repo: string;
  firstAt: string;
  /** The head of main that still needs the first tag. */
  initial?: string;
  /** Written before anything is created on GitHub. */
  pending?: TagWork & { day: string };
  /** Refused tags whose note is not on the pull request yet. */
  notices: (TagWork & { pr: number; reason: string })[];
}

export const releaseTagsDir = (): string => join(process.env.FACTORY_HOME ?? FACTORY_HOME, "release-tags");
const dirOf = (repo: string) => join(releaseTagsDir(), createHash("sha256").update(githubKey(repo)).digest("hex"));
const shaFile = (repo: string, kind: "commits" | "objects" | "releases", sha: string) => {
  if (!validCommit(sha)) throw new Error("not a commit id");
  return join(dirOf(repo), kind, sha.slice(0, 2), sha);
};

const isPr = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n > 0;
const isWork = (w: unknown): w is TagWork => {
  if (!w || typeof w !== "object") return false;
  const x: Partial<Record<keyof TagWork, unknown>> = w;
  return validCommit(x.sha) && typeof x.name === "string" && validReleaseTagName(x.name) && (x.pr === undefined || isPr(x.pr));
};

/** The stored state; undefined when there is none or the file is broken. */
export function readTagState(repo: string): ReleaseTagState | undefined {
  try {
    const j = JSON.parse(readFileSync(join(dirOf(repo), "state.json"), "utf8")) as Partial<ReleaseTagState> | null;
    if (!j || typeof j !== "object" || j.version !== 1 || j.repo !== githubKey(repo) || typeof j.firstAt !== "string") return undefined;
    if (j.initial !== undefined && !validCommit(j.initial)) return undefined;
    if (j.pending !== undefined && (!isWork(j.pending) || typeof j.pending.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(j.pending.day))) return undefined;
    if (!Array.isArray(j.notices) || !j.notices.every((n) => isWork(n) && isPr(n.pr) && typeof n.reason === "string")) return undefined;
    return j as ReleaseTagState; // every field was checked above
  } catch {
    return undefined;
  }
}

/** Written to a temporary file and renamed, so a reader never sees half a file. */
function writeAtomic(file: string, text: string): void {
  mkdirSync(join(file, ".."), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text);
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

export function writeTagState(repo: string, s: Omit<ReleaseTagState, "version" | "repo">): ReleaseTagState {
  const state: ReleaseTagState = { ...s, version: 1, repo: githubKey(repo) };
  writeAtomic(join(dirOf(repo), "state.json"), JSON.stringify(state, null, 2));
  return state;
}

export const isTagHandled = (repo: string, sha: string): boolean => existsSync(shaFile(repo, "commits", sha));

export function tagMark(repo: string, sha: string): string | undefined {
  try {
    return readFileSync(shaFile(repo, "commits", sha), "utf8");
  } catch {
    return undefined;
  }
}

/** Remembers a commit as handled. True when it was new. */
export function markTagCommit(repo: string, sha: string, text: string): boolean {
  const file = shaFile(repo, "commits", sha);
  mkdirSync(join(file, ".."), { recursive: true });
  try {
    writeFileSync(file, text, { flag: "wx" });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
}

export function readTagObject(repo: string, tagSha: string): string | undefined {
  try {
    const commit = readFileSync(shaFile(repo, "objects", tagSha), "utf8");
    return validCommit(commit) ? commit : undefined;
  } catch {
    return undefined;
  }
}

export const writeTagObject = (repo: string, tagSha: string, commit: string): void => writeAtomic(shaFile(repo, "objects", tagSha), commit);

/** What is known about the GitHub release of a commit's new tag (#1121). "wait": still to be tried. The rest are final. */
export interface TagReleaseRecord {
  state: "wait" | "made" | "left" | "failed";
  name: string;
  pr?: number;
  /** When the tagged change reached main (ISO). */
  at: string;
  /** The release pull request's body, while it is waiting. */
  body?: string;
  /** The first tag of the repository. */
  first?: boolean;
}

const validRecord = (r: unknown): r is TagReleaseRecord => {
  const x = r as Partial<TagReleaseRecord> | null;
  return !!x && typeof x === "object" && ["wait", "made", "left", "failed"].includes(x.state as string) && typeof x.name === "string" && validReleaseTagName(x.name)
    && typeof x.at === "string" && !Number.isNaN(Date.parse(x.at)) && (x.pr === undefined || isPr(x.pr)) && (x.body === undefined || typeof x.body === "string");
};

export function readTagRelease(repo: string, sha: string): TagReleaseRecord | undefined {
  try {
    const j: unknown = JSON.parse(readFileSync(shaFile(repo, "releases", sha), "utf8"));
    return validRecord(j) ? j : undefined;
  } catch {
    return undefined;
  }
}

export const writeTagRelease = (repo: string, sha: string, rec: TagReleaseRecord): void => writeAtomic(shaFile(repo, "releases", sha), JSON.stringify(rec));

/** The commits whose release is still to be tried (a passing error or a stop kept them). */
export function waitingReleases(repo: string): { sha: string; rec: TagReleaseRecord }[] {
  const root = join(dirOf(repo), "releases");
  const out: { sha: string; rec: TagReleaseRecord }[] = [];
  try {
    for (const d of readdirSync(root)) {
      for (const sha of readdirSync(join(root, d))) {
        if (!validCommit(sha)) continue;
        const rec = readTagRelease(repo, sha);
        if (rec?.state === "wait") out.push({ sha, rec });
      }
    }
  } catch {
    /* none yet */
  }
  return out.sort((a, b) => a.rec.at.localeCompare(b.rec.at));
}
