import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
const shaFile = (repo: string, kind: "commits" | "objects", sha: string) => {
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
