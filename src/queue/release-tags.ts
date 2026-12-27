import { validGithubName, githubKey } from "../auth/repo-url.js";
import { validBranchName } from "../auth/repo-settings.js";
import { getRepo } from "../auth/repos.js";
import type { WatcherConfig } from "../config.js";
import { GITHUB_LIMIT_RE, isTemporaryGitHubError } from "../errors.js";
import { findOwnComment, sessionRunner } from "../github.js";
import { firstTagNotes, makeTagRelease, storyNotes } from "../release/tag-release.js";
import { validCommit } from "../release/build-claims.js";
import { storeFor } from "../stories/store.js";
import {
  closedIssues, faultCheckIssues, isTagHandled, keepForRecovery, markTagCommit, MAX_CLOSES, readTagRelease, waitingReleases, writeTagRefs, writeTagRelease, readTagObject, readTagState, writeTagObject, writeTagState, type ReleaseTagState, type TagWork,
} from "../release/tag-claims.js";
import { dayIn, DEFAULT_RELEASE_TAG, nextTagName, releaseTagMatcher, releaseTagPrefix, releaseTagProblem } from "../release/tag-name.js";
import { firstLine, GH_TIMEOUT_MS, inOrder, readMain } from "./release-trigger.js";

/** The time one check may spend on tags, so the rest of the watcher's check still fits. What is left waits for the next one. */
export const TAG_BUDGET_MS = 2 * 60_000;
/** More release pull requests than any repository has; gh reads them page by page. */
export const MERGED_LIMIT = 5000;
const NAME_TRIES = 5;

export const releaseTagsLock = (repo: string): string => `release-tags:${githubKey(repo)}`;
export const releaseTagMarker = (sha: string): string => `<!-- claude-factory release-tag sha=${sha} -->`;

/** A release pull request body (not the daily check's note, not an ordinary pull request). */
export const isReleasePrBody = (body: string): boolean => /<!--\s*(?:claude-factory|spaghetti-code-foundry)\s+run=\S*\s+release\s*-->/.test(body);

/** The repository's release_tag setting for a repository watcher, else the default. Never throws. */
export function releaseTagOf(cfg: Pick<WatcherConfig, "repoId">): string {
  try {
    const p = cfg.repoId === undefined ? undefined : getRepo(cfg.repoId)?.settings?.release_tag;
    return typeof p === "string" && releaseTagProblem(p) === undefined ? p : DEFAULT_RELEASE_TAG;
  } catch {
    return DEFAULT_RELEASE_TAG;
  }
}

export type ReleaseTagEvent =
  /** "first": the first tag of the repository; "found": made before a stop and only remembered now. */
  | ({ kind: "first" | "tagged" | "found" } & TagWork)
  | ({ kind: "refused"; reason: string } & TagWork)
  /** The GitHub release (a draft) of a new tag: made, or left alone because one exists; a failure is reported once. */
  | ({ kind: "released"; url: string; latest: boolean } & TagWork)
  | ({ kind: "release_left"; draft: boolean } & TagWork)
  | ({ kind: "release_failed"; reason: string } & TagWork)
  | { kind: "noted"; sha: string; pr: number }
  | { kind: "note_failed"; sha: string; pr: number; error: string }
  /** The list is full: older release pull requests were not looked at. */
  | { kind: "window_full"; limit: number };

export interface ReleaseTagCheck {
  repo: string;
  /** The main branch. */
  branch: string;
  /** The branch release pull requests come from. */
  develop: string;
  pattern?: string;
  timeZone?: string;
  /** Throws when the check was given up or the watcher stopped. */
  alive: () => void;
  /** Called as soon as something happened and is stored, so it is not lost when a later step fails. */
  report?: (e: ReleaseTagEvent) => void;
  /** Time limit of one gh call. */
  timeoutMs?: number;
  /** Time limit of the whole check. */
  budgetMs?: number;
  /** How many merged release pull requests are listed, newest first. */
  mergedLimit?: number;
  now?: () => Date;
}

class OutOfTime extends Error {}

interface MergedRelease { sha: string; pr: number; at: Date; body: string }
interface Ref { name: string; type: string; sha: string }

const errorText = (e: unknown): string => {
  const err = e as { stderr?: Buffer | string; message?: string };
  return `${err.stderr ?? ""}\n${err.message ?? ""}`;
};
const isNotFound = (e: unknown): boolean => /HTTP 404|Not Found/i.test(errorText(e));
const isTaken = (e: unknown): boolean => /Reference already exists/i.test(errorText(e));

/** GitHub says no and will say no again. A rate limit or a passing error is not a refusal. */
export function isRefusal(e: unknown): boolean {
  const err = e as { killed?: boolean; stderr?: Buffer | string; message?: string };
  if (err.killed) return false;
  const text = String(err.stderr || err.message || "");
  if (GITHUB_LIMIT_RE.test(text) || /rate limit|abuse detection|HTTP 429/i.test(text) || isTemporaryGitHubError(text)) return false;
  return /HTTP (?:401|403|404|422)\b|Resource not accessible|rule violation/i.test(text);
}
const failed = (what: string, e: unknown): Error => new Error(`${what}: ${firstLine(e)}`, { cause: e });

/**
 * One look at the merged release pull requests (develop → main) of a repository: every merge commit without a release tag gets an
 * annotated one. The first time, a repository without any such tag also gets the head of main tagged. Tags are only created.
 * What is about to be created is written down first, so a stop halfway never gives a second tag.
 */
export async function checkReleaseTags(o: ReleaseTagCheck): Promise<void> {
  const { repo, branch, develop, alive } = o;
  if (!validGithubName(repo)) throw new Error(`"${repo}" is not a GitHub repository name`);
  for (const b of [branch, develop]) if (!validBranchName(b)) throw new Error(`"${b}" is not a usable branch name`);
  const pattern = o.pattern ?? DEFAULT_RELEASE_TAG;
  const matcher = releaseTagMatcher(pattern);
  const timeoutMs = o.timeoutMs ?? GH_TIMEOUT_MS;
  const deadline = Date.now() + (o.budgetMs ?? TAG_BUDGET_MS);
  const report = o.report ?? (() => undefined);
  const now = o.now ?? (() => new Date());

  /** The time the next call may take. Also the check that this work is still wanted. */
  const left = (): number => {
    alive();
    const ms = deadline - Date.now();
    if (ms <= 0) throw new OutOfTime();
    return Math.min(ms, timeoutMs);
  };
  const runGh = sessionRunner(left);
  const tags = storeFor(repo).releases(async (args, input) => {
    const out = await runGh(args, input);
    alive();
    return out;
  });
  /** A read whose failure is reported as `what`. */
  const read = async <T>(what: string, fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof OutOfTime) throw e;
      alive();
      throw failed(what, e);
    }
  };

  /** The commit a tag ref points at, through the tag object when it is annotated. Undefined for a tag of something else. */
  const commitOf = async (type: string, sha: string): Promise<string | undefined> => {
    if (type === "commit") return validCommit(sha) ? sha : undefined;
    if (type !== "tag" || !validCommit(sha)) return undefined;
    const known = readTagObject(repo, sha);
    if (known) return known;
    const object = (JSON.parse(await tags.tagObject(sha)) as { object?: { sha?: unknown; type?: unknown } }).object;
    if (object?.type !== "commit" || !validCommit(object.sha)) return undefined;
    writeTagObject(repo, sha, object.sha);
    return object.sha;
  };

  const listReleases = async (): Promise<MergedRelease[]> => {
    const limit = o.mergedLimit ?? MERGED_LIMIT;
    const list = await read(`cannot list the merged pull requests of ${repo}`, async () => {
      const got = await storeFor(repo).mergedBetween({ base: branch, head: develop, limit }, left());
      alive();
      return got;
    });
    // A full list may hide older release pull requests: they are not looked at (the owner is told, see the watcher).
    if (Array.isArray(list) && list.length >= limit) report({ kind: "window_full", limit });
    const out: MergedRelease[] = [];
    for (const p of Array.isArray(list) ? (list as Record<string, unknown>[]) : []) {
      const sha = (p.mergeCommit as { oid?: unknown } | null | undefined)?.oid;
      const at = new Date(typeof p.mergedAt === "string" ? p.mergedAt : Number.NaN);
      // a fork's branch with the same name is not our develop branch
      if (p.headRefName !== develop || p.isCrossRepository === true || typeof p.body !== "string" || !isReleasePrBody(p.body)) continue;
      if (!validCommit(sha) || Number.isNaN(at.getTime()) || typeof p.number !== "number" || !Number.isInteger(p.number)) continue;
      out.push({ sha, pr: p.number, at, body: p.body });
    }
    return out.sort((a, b) => a.at.getTime() - b.at.getTime());
  };

  const listRefs = async (): Promise<Ref[]> => {
    const text = await read(`cannot list the tags of ${repo}`, () => tags.tagRefs(releaseTagPrefix(pattern)));
    return text.split("\n").flatMap((line) => {
      const [ref, type, sha] = line.trim().split(" ");
      return ref?.startsWith("refs/tags/") && type && sha ? [{ name: ref.slice("refs/tags/".length), type, sha }] : [];
    });
  };

  const run = async (): Promise<void> => {
    alive();
    let state = readTagState(repo);
    const save = (change: (s: ReleaseTagState) => void): void => {
      alive();
      if (!state) throw new Error("no release tag state");
      const next = { ...state };
      change(next);
      state = writeTagState(repo, next);
    };
    /** The commit is handled for good. */
    const settle = (sha: string, text: string): void => {
      alive();
      markTagCommit(repo, sha, text);
      save((s) => {
        if (s.initial === sha) delete s.initial;
        if (s.pending?.sha === sha) delete s.pending;
      });
    };

    /** Posts the notes that are not on their pull request yet. One that fails stays for the next check. */
    const postNotes = async (): Promise<void> => {
      for (const n of [...(state?.notices ?? [])]) {
        const marker = releaseTagMarker(n.sha);
        try {
          // a post that was interrupted, or lost its answer, may be there already
          const comments = await storeFor(repo).changeComments(n.pr, left());
          if (!(await findOwnComment(comments, (c) => c.body.includes(marker), left()))) {
            const reason = n.reason.replace(/[<>@`]/g, "");
            const body =
              `The Foundry could not add the release tag \`${n.name}\` to commit ${n.sha.slice(0, 7)}, the merge of this pull request: ${reason}. ` +
              `Add the tag by hand, or let the Foundry's GitHub sign-in create tags (a ruleset may block it).\n\n${marker}`;
            await storeFor(repo).commentOnChange(n.pr, body, left());
            report({ kind: "noted", sha: n.sha, pr: n.pr });
          }
          save((s) => { s.notices = s.notices.filter((x) => x.sha !== n.sha); });
        } catch (e) {
          if (e instanceof OutOfTime) throw e;
          alive();
          report({ kind: "note_failed", sha: n.sha, pr: n.pr, error: firstLine(e) });
        }
      }
    };

    /**
     * The draft GitHub release of a tag made here, tried until it is answered for good: a passing error or a stop leaves it waiting
     * for the next check. It never undoes the tag and never throws (but for the time and a stop).
     */
    const release = async (sha: string): Promise<void> => {
      const rec = readTagRelease(repo, sha);
      if (!rec || rec.state !== "wait") return;
      const body = rec.first ? firstTagNotes(branch) : rec.pr ? storyNotes(rec.body ?? "", rec.pr) : "Tagged by the Spaghetti Code Foundry.";
      const res = await makeTagRelease({ gh: sessionRunner(left), repo, tag: rec.name, body, at: new Date(rec.at), ...(rec.unknownAt ? { unknownAt: true } : {}) });
      alive();
      if (res.kind === "failed") left(); // a call that failed because the time ran out or the check was given up is not a failure of GitHub
      if (res.kind === "failed" && res.retry) return; // a passing error: the next check tries again
      const done = res.kind === "created" ? "made" : res.kind === "left" ? "left" : "failed";
      // The stored body is the only full copy of a long issue list: repaired into the refs file here, or kept on the record (#1994).
      const keep = keepForRecovery(repo, sha, rec);
      writeTagRelease(repo, sha, { state: done, name: rec.name, at: rec.at, ...(rec.pr ? { pr: rec.pr } : {}), ...(keep ? { body: keep } : {}), ...(rec.closes ? { closes: rec.closes } : {}), ...(rec.checks ? { checks: rec.checks } : {}), ...(rec.madeAt ? { madeAt: rec.madeAt } : {}) });
      const work = { sha, name: rec.name, ...(rec.pr ? { pr: rec.pr } : {}) };
      if (res.kind === "created") report({ kind: "released", ...work, url: res.url, latest: res.latest });
      else if (res.kind === "left") report({ kind: "release_left", ...work, draft: res.draft });
      else report({ kind: "release_failed", ...work, reason: res.reason });
    };

    await postNotes();
    for (const w of waitingReleases(repo)) await release(w.sha);
    const releases = await listReleases();

    let refs: Ref[] | undefined;
    if (!state) {
      refs = await listRefs();
      const initial = refs.some((r) => matcher.test(r.name))
        ? undefined
        : await readMain(repo, branch, left());
      alive();
      // one write: a stop before it starts over, a stop after it keeps the first tag to make
      state = writeTagState(repo, { firstAt: now().toISOString(), ...(initial ? { initial } : {}), notices: [] });
    }

    const pending = state.pending;
    if (pending) {
      const there = await read(`cannot look for the tag ${pending.name} in ${repo}`, async () => {
        try {
          const ref = (JSON.parse(await tags.tagRef(pending.name)) as { object?: { sha?: string; type?: string } }).object;
          return await commitOf(ref?.type ?? "", ref?.sha ?? "");
        } catch (e) {
          if (isNotFound(e)) return undefined;
          throw e;
        }
      });
      if (there === pending.sha) {
        // A stop between the tag and its release record: the record is rebuilt from what was written before the tag calls.
        if (!readTagRelease(repo, pending.sha)) {
          const r = pending.rec;
          if (r) {
            // The saved lists hold 100 each: when the saved body names more, the full lists are rebuilt from it (the refs file may be gone) (#1994).
            const fullCloses = r.body && !r.first ? closedIssues(r.body) : [];
            const fullChecks = r.body && !r.first ? faultCheckIssues(r.body) : [];
            const long = fullCloses.length > MAX_CLOSES || fullChecks.length > MAX_CLOSES;
            const closes = long ? fullCloses : r.closes;
            const checks = long ? fullChecks : r.checks;
            writeTagRelease(repo, pending.sha, { state: "wait", name: pending.name, at: r.at, madeAt: r.madeAt, ...(pending.pr ? { pr: pending.pr } : {}), ...(r.body ? { body: r.body } : {}), ...(r.first ? { first: true } : {}), ...(closes?.length ? { closes } : {}), ...(checks?.length ? { checks } : {}) });
          } else {
            // A pending tag from before #1806 has no saved record: a minimal one, so its draft release is still made (#1777).
            const at = now().toISOString();
            const merged = releases.find((c) => c.sha === pending.sha)?.at;
            writeTagRelease(repo, pending.sha, { state: "wait", name: pending.name, madeAt: at, at: merged ? merged.toISOString() : at, ...(merged ? {} : { unknownAt: true }), ...(pending.pr ? { pr: pending.pr } : {}), ...(state.initial === pending.sha ? { first: true } : {}) });
          }
        }
        settle(pending.sha, `tagged ${pending.name}`);
        report({ kind: "found", sha: pending.sha, name: pending.name, ...(pending.pr ? { pr: pending.pr } : {}) });
      }
    }

    // What still needs a tag, oldest first; one entry per commit.
    const work = new Map<string, { sha: string; pr?: number; day: string; at: Date; body?: string }>();
    for (const r of releases) {
      if (!isTagHandled(repo, r.sha)) work.set(r.sha, { sha: r.sha, pr: r.pr, day: dayIn(o.timeZone, r.at), at: r.at, body: r.body });
    }
    // still to do, also when the list does not show it
    const open = state.pending;
    // The pull request may be gone from the list: what was saved before the tag calls (its body, so its issues, and its time) is kept (#1806).
    if (open && !work.has(open.sha) && !isTagHandled(repo, open.sha)) {
      work.set(open.sha, { sha: open.sha, day: open.day, at: open.rec ? new Date(open.rec.at) : now(), ...(open.pr ? { pr: open.pr } : {}), ...(open.rec?.body ? { body: open.rec.body } : {}) });
    }
    const initial = state.initial;
    if (initial && isTagHandled(repo, initial)) save((s) => { delete s.initial; });
    else if (initial && !work.has(initial)) work.set(initial, { sha: initial, day: dayIn(o.timeZone, now()), at: now() });

    if (work.size) {
      // Commits that have a release tag already (made by hand, by another install, or before the state was lost).
      refs ??= await listRefs();
      for (const r of refs) {
        if (!work.size) break;
        if (!matcher.test(r.name)) continue;
        const commit = await read(`cannot read the tag ${r.name} in ${repo}`, () => commitOf(r.type, r.sha));
        if (commit && work.delete(commit)) settle(commit, `tagged ${r.name}`); // made by someone else: no release is made for it
      }
    }

    const taken = new Set((refs ?? []).map((r) => r.name));
    for (const item of work.values()) {
      const first = state.initial === item.sha;
      const pr = item.pr ? { pr: item.pr } : {};
      for (let attempt = 1; ; attempt++) {
        const name = nextTagName({ pattern, day: item.day, existing: taken });
        left(); // do not write down a tag there is no time left to make
        const madeAt = now().toISOString();
        const closes = first || !item.body ? [] : closedIssues(item.body);
        const checks = first || !item.body ? [] : faultCheckIssues(item.body);
        // A longer list is saved whole before the tag (#1908); the pending record keeps 100 of each, which an older Foundry can recover.
        if (closes.length > MAX_CLOSES || checks.length > MAX_CLOSES) writeTagRefs(repo, item.sha, { name, madeAt, closes, checks });
        const rec = { at: item.at.toISOString(), madeAt, ...(closes.length ? { closes: closes.slice(0, MAX_CLOSES) } : {}), ...(checks.length ? { checks: checks.slice(0, MAX_CLOSES) } : {}), ...(item.body ? { body: item.body } : {}), ...(first ? { first: true } : {}) };
        save((s) => { s.pending = { sha: item.sha, name, day: item.day, ...pr, rec }; });
        try {
          const message = first
            ? `Release ${name}\n\nThe first release tag of this repository: the newest commit of ${branch} when the Foundry started tagging.`
            : `Release ${name}\n\n${item.pr ? `Merge of pull request #${item.pr}, tagged` : "Tagged"} by the Spaghetti Code Foundry.`;
          const made = JSON.parse(await tags.createTagObject({ tag: name, message, commit: item.sha })) as { sha?: unknown };
          if (!validCommit(made.sha)) throw new Error("GitHub gave no tag id");
          await tags.createTagRef(name, made.sha);
          writeTagObject(repo, made.sha, item.sha);
          // The record (with the issues it closes) is written before the commit is settled: a stop after the settle must not lose it.
          writeTagRelease(repo, item.sha, { state: "wait", name, at: item.at.toISOString(), madeAt, ...(item.pr ? { pr: item.pr } : {}), ...(item.body ? { body: item.body } : {}), ...(first ? { first } : {}), ...(closes.length ? { closes } : {}), ...(checks.length ? { checks } : {}) });
          settle(item.sha, `tagged ${name}`);
          taken.add(name);
          report({ kind: first ? "first" : "tagged", sha: item.sha, name, ...pr });
          await release(item.sha);
        } catch (e) {
          if (e instanceof OutOfTime) throw e;
          alive();
          if (isTaken(e)) {
            taken.add(name);
            if (attempt < NAME_TRIES) continue;
            throw failed(`cannot create a tag in ${repo} (${NAME_TRIES} names were taken, the last was ${name})`, e);
          }
          if (!isRefusal(e)) throw failed(`cannot create the tag ${name} in ${repo}`, e);
          const reason = firstLine(e).slice(0, 200);
          const number = item.pr;
          // the note is written down before the commit is closed, so it cannot get lost
          if (number) save((s) => { s.notices = [...s.notices.filter((n) => n.sha !== item.sha), { sha: item.sha, name, pr: number, reason }]; });
          settle(item.sha, `refused ${name}`);
          report({ kind: "refused", sha: item.sha, name, reason, ...pr });
          await postNotes();
        }
        break;
      }
    }
    if (state.pending) save((s) => { delete s.pending; });
  };

  await inOrder(releaseTagsLock(repo), async () => {
    try {
      await run();
    } catch (e) {
      if (!(e instanceof OutOfTime)) throw e; // out of time: the next check does the rest
    }
  });
}
