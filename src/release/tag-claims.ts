import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { githubKey } from "../auth/repo-url.js";
import { factoryHome } from "../flow/load.js";
import { validCommit } from "./build-claims.js";
import { validReleaseTagName } from "./tag-name.js";

/**
 * What the release tags remember per repository, in <data folder>/release-tags/<hash>/:
 *   state.json          the first tag still to make, the tag being made now, and the notes not yet posted on a pull request
 *   commits/<ab>/<sha>  one file per commit that is handled for good: "tagged <name>" or "refused <name>"
 *   objects/<ab>/<sha>  the commit an annotated tag object points at (never changes, so it is asked once)
 *   releases/<ab>/<sha> one file per commit whose GitHub release was tried for good (#1121): "made <name>", "left <name>" or "failed <name>"
 *   links/<ab>/<sha>    the issues a release closes or checks (at most 100 per list), and refs/<ab>/<sha> the full lists when there are more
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
  pending?: TagWork & {
    day: string;
    /** What the release record needs, kept here so a stop between the tag and the record loses nothing (#1806). */
    rec?: { at: string; madeAt: string; closes?: number[]; checks?: number[]; body?: string; first?: boolean };
  };
  /** Refused tags whose note is not on the pull request yet. */
  notices: (TagWork & { pr: number; reason: string })[];
}

export const releaseTagsDir = (): string => join(process.env.FACTORY_HOME ?? factoryHome(), "release-tags");
const dirOf = (repo: string) => join(releaseTagsDir(), createHash("sha256").update(githubKey(repo)).digest("hex"));
const shaFile = (repo: string, kind: "commits" | "objects" | "releases" | "links" | "refs", sha: string) => {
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
  /** The issues the release pull request closes (`Closes #N` lines), saved before the tag is made so a stop cannot lose them (#1806). */
  closes?: number[];
  /** Bug stories of product faults that this release is checked against (`Fault check #N` lines; GitHub does not close them) (#1806). */
  checks?: number[];
  /** When the Foundry made the tag (ISO): the start of the quiet window of a product fault's check (#1806). */
  madeAt?: string;
  /** `at` is not the merge time (a record rebuilt without one): the release never takes the "latest" flag (#1777). */
  unknownAt?: boolean;
}

/** The most issues a record or its links keep per list: an older Foundry reads no more (its validators refuse a longer list). */
export const MAX_CLOSES = 100;
const CLOSES_LINE = /^\s*closes\s+#(\d{1,15})\s*$/i;
const CHECK_LINE = /^\s*fault check\s+#(\d{1,15})\s*$/i;

/** The most references kept of a release: a pull request body holds at most 65,536 characters and a line needs at least 9. */
export const MAX_REFS = 10_000;

/** The numbers a body names on whole lines that match `re`: no duplicates, ascending, at most MAX_REFS. */
function numbersOnLines(body: string, re: RegExp): number[] {
  const found = new Set<number>();
  for (const line of body.split("\n")) {
    const m = re.exec(line.replace(/\r$/, ""));
    const n = m?.[1] ? Number.parseInt(m[1], 10) : 0;
    if (n > 0 && Number.isSafeInteger(n)) found.add(n);
  }
  return [...found].sort((a, b) => a - b).slice(0, MAX_REFS);
}

/** The issue numbers a release pull request body closes: whole `Closes #N` lines, no duplicates, ascending, at most MAX_REFS. */
export function closedIssues(body: string): number[] {
  return numbersOnLines(body, CLOSES_LINE);
}

/** The bug stories of product faults a release pull request body names with `Fault check #N` (no closing keyword). */
export function faultCheckIssues(body: string): number[] {
  return numbersOnLines(body, CHECK_LINE);
}

const validRecord = (r: unknown): r is TagReleaseRecord => {
  const x = r as Partial<TagReleaseRecord> | null;
  return !!x && typeof x === "object" && ["wait", "made", "left", "failed"].includes(x.state as string) && typeof x.name === "string" && validReleaseTagName(x.name)
    && typeof x.at === "string" && !Number.isNaN(Date.parse(x.at)) && (x.pr === undefined || isPr(x.pr)) && (x.body === undefined || typeof x.body === "string")
    && (x.closes === undefined || (Array.isArray(x.closes) && x.closes.length <= MAX_CLOSES && x.closes.every(isPr)))
    && (x.checks === undefined || (Array.isArray(x.checks) && x.checks.length <= MAX_CLOSES && x.checks.every(isPr)))
    && (x.madeAt === undefined || (typeof x.madeAt === "string" && !Number.isNaN(Date.parse(x.madeAt))));
};

export function readTagRelease(repo: string, sha: string): TagReleaseRecord | undefined {
  try {
    const j: unknown = JSON.parse(readFileSync(shaFile(repo, "releases", sha), "utf8"));
    return validRecord(j) ? j : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What a release is checked against (#1806), in `links/<ab>/<sha>` beside the release record. An older Foundry rewrites the record
 * from the fields it knows (it completes a `wait` record), so a field kept only there would be lost; it never reads or writes this file.
 */
export interface TagLinks {
  name: string;
  at: string;
  madeAt: string;
  closes: number[];
  checks: number[];
  /** The full lists are needed: they are in `refs/<ab>/<sha>`, or the record's stored body names more than 100; these hold only the first 100 (#1994, #2002). An older Foundry ignores this field. */
  more?: boolean;
}

const validLinks = (v: unknown): v is TagLinks => {
  const x = v as Partial<TagLinks> | null;
  const list = (l: unknown): boolean => Array.isArray(l) && l.length <= MAX_CLOSES && l.every(isPr);
  return !!x && typeof x === "object" && typeof x.name === "string" && validReleaseTagName(x.name) && typeof x.at === "string" && !Number.isNaN(Date.parse(x.at))
    && typeof x.madeAt === "string" && !Number.isNaN(Date.parse(x.madeAt)) && list(x.closes) && list(x.checks);
};

export function readTagLinks(repo: string, sha: string): TagLinks | undefined {
  try {
    const j: unknown = JSON.parse(readFileSync(shaFile(repo, "links", sha), "utf8"));
    return validLinks(j) ? j : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the full lists of this tag are in the refs file already: the links said so, the refs are good, or a refs file is there but broken. */
function priorMore(repo: string, sha: string, tag: { name: string; madeAt: string }): boolean {
  const links = readTagLinks(repo, sha);
  if (links?.more === true && sameTag(links, tag)) return true;
  const r = readTagRefsChecked(repo, sha);
  return r.kind === "unreadable" || r.kind === "damaged" || (r.kind === "ok" && sameTag(r.refs, tag));
}

/** Writes the record; when it names issues and a tag time, the links go to their own file first (a stop between the two loses neither). */
export function writeTagRelease(repo: string, sha: string, rec: TagReleaseRecord): void {
  // The record and the links hold at most 100 per list, so an older Foundry still reads them; a longer list goes to its own file first.
  const capped: TagReleaseRecord = { ...rec };
  if (rec.closes) capped.closes = rec.closes.slice(0, MAX_CLOSES);
  if (rec.checks) capped.checks = rec.checks.slice(0, MAX_CLOSES);
  const overflow = !!rec.madeAt && ((rec.closes?.length ?? 0) > MAX_CLOSES || (rec.checks?.length ?? 0) > MAX_CLOSES);
  if (rec.madeAt && overflow) {
    writeTagRefs(repo, sha, { name: rec.name, madeAt: rec.madeAt, closes: rec.closes ?? [], checks: rec.checks ?? [] });
  }
  if (capped.madeAt && (capped.closes?.length || capped.checks?.length)) {
    // A stored body that names more than 100 proves the full lists are needed, even when the refs file could not be written (#2002).
    const more = overflow || !!fullFromBody(capped) || priorMore(repo, sha, { name: capped.name, madeAt: capped.madeAt });
    const links: TagLinks = { name: capped.name, at: capped.at, madeAt: capped.madeAt, closes: capped.closes ?? [], checks: capped.checks ?? [], ...(more ? { more: true } : {}) };
    if (validLinks(links)) writeAtomic(shaFile(repo, "links", sha), JSON.stringify(links));
  }
  writeAtomic(shaFile(repo, "releases", sha), JSON.stringify(capped));
}

/**
 * The full lists of a release that names more than 100 issues, in `refs/<ab>/<sha>`. Older Foundries never read or write it;
 * it belongs to the links of the same name and tag time.
 */
export interface TagRefs {
  name: string;
  madeAt: string;
  closes: number[];
  checks: number[];
}

/** Strictly ascending: no duplicate issue numbers (the form `numbersOnLines` writes). */
const ascending = (l: readonly number[]): boolean => l.slice(1).every((n, i) => n > (l[i] ?? 0));

const validRefs = (v: unknown): v is TagRefs => {
  const x = v as Partial<TagRefs> | null;
  const list = (l: unknown): boolean => Array.isArray(l) && l.length <= MAX_REFS && l.every(isPr) && ascending(l);
  return !!x && typeof x === "object" && typeof x.name === "string" && validReleaseTagName(x.name) && typeof x.madeAt === "string"
    && !Number.isNaN(Date.parse(x.madeAt)) && list(x.closes) && list(x.checks);
};

/**
 * Saves the full lists of a release before its tag is made (the pending record keeps only the first 100 of each, so an older
 * Foundry can recover it). Invalid lists are refused before anything is written.
 */
export function writeTagRefs(repo: string, sha: string, refs: TagRefs): void {
  if (!validRefs(refs)) throw new Error("the issue lists of the release are not valid");
  writeAtomic(shaFile(repo, "refs", sha), JSON.stringify(refs));
}

/** What reading the refs file found: no file, a good one, one that cannot be read, or one whose content is not valid (#1994). */
export type RefsRead = { kind: "none" } | { kind: "ok"; refs: TagRefs } | { kind: "unreadable" } | { kind: "damaged" };

/** Like `readTagRefs`, but tells a missing file from a failed read and from damaged content. Never throws. */
export function readTagRefsChecked(repo: string, sha: string): RefsRead {
  let text: string;
  try {
    text = readFileSync(shaFile(repo, "refs", sha), "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "none" } : { kind: "unreadable" };
  }
  try {
    const j: unknown = JSON.parse(text);
    return validRefs(j) ? { kind: "ok", refs: j } : { kind: "damaged" };
  } catch {
    return { kind: "damaged" };
  }
}

/** The full lists of a release, or undefined when there is none or the file is damaged. Never throws. */
export function readTagRefs(repo: string, sha: string): TagRefs | undefined {
  const r = readTagRefsChecked(repo, sha);
  return r.kind === "ok" ? r.refs : undefined;
}

/** Why the full lists of a release cannot be used although they are needed (#1994). */
export type RefsProblem = "missing" | "unreadable" | "damaged" | "other-tag";

const sameTag = (a: { name: string; madeAt: string }, b: { name: string; madeAt: string }): boolean => a.name === b.name && a.madeAt === b.madeAt;
const sameList = (a: readonly number[], b: readonly number[]): boolean => a.length === b.length && a.every((n, i) => n === b[i]);
/** Every number of `small` is in `big` (the refs must hold what the links hold). */
const holds = (big: readonly number[], small: readonly number[]): boolean => {
  const s = new Set(big);
  return small.every((n) => s.has(n));
};

/**
 * Whether the full lists are needed and cannot be used. A file that is there but unreadable or damaged counts as needed
 * (data written before the `more` marker has no other sign), and so does a file that does not hold what the links hold.
 * A missing file or one of another tag counts only with the marker.
 */
export function tagRefsProblem(links: TagLinks, read: RefsRead): RefsProblem | undefined {
  if (read.kind === "unreadable" || read.kind === "damaged") return read.kind;
  if (read.kind === "ok") {
    if (!sameTag(read.refs, links)) return links.more === true ? "other-tag" : undefined;
    return holds(read.refs.closes, links.closes) && holds(read.refs.checks, links.checks) ? undefined : "damaged";
  }
  return links.more === true ? "missing" : undefined;
}

/** The full lists of a record from its stored body, when the body names more than 100 of either kind (a first tag names none). */
function fullFromBody(rec: Pick<TagReleaseRecord, "body" | "first">): { closes: number[]; checks: number[] } | undefined {
  if (!rec.body || rec.first) return undefined;
  const closes = closedIssues(rec.body);
  const checks = faultCheckIssues(rec.body);
  return closes.length > MAX_CLOSES || checks.length > MAX_CLOSES ? { closes, checks } : undefined;
}

/** The full lists the stored body of the record gives, when the record belongs to these links (same name and tag time). */
function bodyFull(rec: TagReleaseRecord | undefined, links: TagLinks): { closes: number[]; checks: number[] } | undefined {
  if (!rec || rec.madeAt === undefined || !sameTag({ name: rec.name, madeAt: rec.madeAt }, links)) return undefined;
  return fullFromBody(rec);
}

/**
 * The body to keep on a finished record (#1994): the full lists are needed but cannot be used, and the body is the only copy.
 * It first repairs the refs file from the body; only when that fails is the body returned. Never throws.
 */
export function keepForRecovery(repo: string, sha: string, rec: TagReleaseRecord): string | undefined {
  try {
    if (!rec.body) return undefined;
    const full = fullFromBody(rec);
    if (!full) return undefined;
    // Without a tag time there is no file the lists could belong to: the body is the only copy.
    if (!rec.madeAt) return rec.body;
    const tag = { name: rec.name, madeAt: rec.madeAt };
    // The refs must hold exactly the lists of the body, whatever the links say (a missing marker is no reason to skip it).
    const exact = (): boolean => {
      const r = readTagRefsChecked(repo, sha);
      return r.kind === "ok" && sameTag(r.refs, tag) && sameList(r.refs.closes, full.closes) && sameList(r.refs.checks, full.checks);
    };
    if (exact()) return undefined;
    writeTagRefs(repo, sha, { ...tag, ...full });
    return exact() ? undefined : rec.body;
  } catch {
    return rec.body;
  }
}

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

/** A record that names issues it closes or checks, with the time the tag was made. */
export type ClosingRelease = { sha: string; rec: TagReleaseRecord & { closes: number[]; checks: number[]; madeAt: string }; /** The full lists are needed but cannot be used: only the first 100 are here (#1994). */ incomplete?: RefsProblem };

/** Every record that names issues it closes or checks, oldest tag first (any state: the quiet window starts at the tag). */
export function releasesClosing(repo: string): ClosingRelease[] {
  const root = join(dirOf(repo), "links");
  const out: ClosingRelease[] = [];
  try {
    for (const d of readdirSync(root)) {
      for (const sha of readdirSync(join(root, d))) {
        if (!validCommit(sha)) continue;
        const links = readTagLinks(repo, sha);
        if (!links || !(links.closes.length || links.checks.length)) continue;
        // The state and the pull request come from the record when it is there; the links never depend on it.
        const rec = readTagRelease(repo, sha);
        // The full lists count only when they belong to the same tag.
        const read = readTagRefsChecked(repo, sha);
        const problem = tagRefsProblem(links, read);
        const refs = read.kind === "ok" && sameTag(read.refs, links) ? read.refs : undefined;
        const usable = problem ? undefined : refs;
        // The stored body of the same tag is the same text the lists came from: its lists win over a refs file that does not match them.
        // Rebuilt in memory only; the repair itself is the tagger's.
        const fromBody = bodyFull(rec, links);
        let lists: { closes: number[]; checks: number[] } = usable ?? links;
        let incomplete: RefsProblem | undefined;
        if (fromBody && !(usable && sameList(usable.closes, fromBody.closes) && sameList(usable.checks, fromBody.checks))) lists = fromBody;
        else if (problem && !fromBody) incomplete = problem;
        out.push({ sha, rec: { state: rec?.state ?? "made", ...(rec?.pr ? { pr: rec.pr } : {}), name: links.name, at: links.at, madeAt: links.madeAt, closes: lists.closes, checks: lists.checks }, ...(incomplete ? { incomplete } : {}) });
      }
    }
  } catch {
    /* none yet */
  }
  return out.sort((a, b) => a.rec.madeAt.localeCompare(b.rec.madeAt));
}
