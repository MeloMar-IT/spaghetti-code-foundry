import { isLocalRepoName } from "../auth/local-name.js";
import { githubKey } from "../auth/repo-url.js";
import type { WatcherConfig } from "../config.js";
import { buildLabelOf } from "../refinement/build-limits.js";
import { issueUrl } from "../refinement/publish.js";
import { RefinementError } from "../refinement/store.js";
import { redactTokens } from "../review/stories.js";
import { HttpError } from "../server/http.js";
import { GO_LABEL } from "../stories/local-map.js";
import { storeFor, type StoryStore } from "../stories/store.js";
import type { Campaign, CampaignRepo } from "./model.js";
import type { FilingRecord } from "./store.js";

/**
 * Filing the stories of a dry run (#1762). One story per repository, in the repository of the owner, with the owner's sign-in. A story
 * carries a hidden marker with the campaign's id, so a second call (or a call after a crash) takes the story over instead of making
 * another. A failure of one repository is that repository's record; it never stops the others. No file path and no token is kept.
 */

export const LIST_PAGES = 3;
export const REASON_MAX = 200;

export const campaignMarker = (id: string): string => `<!-- claude-factory campaign=${id} -->`;

/** The text of the story: the campaign's text, then (when given) the section of what earlier repositories learned (#1765), then the marker on the last line. */
export const bodyOf = (c: Pick<Campaign, "id" | "text">, learned = ""): string =>
  learned ? `${c.text}\n\n${learned}\n\n${campaignMarker(c.id)}` : `${c.text}\n\n${campaignMarker(c.id)}`;

/** The issue whose last non-empty line is the marker (not a pull request); the lowest number when there are several. */
export function issueWithCampaignMarker<T extends { number: number; body?: string | null; pull_request?: unknown }>(issues: readonly T[], id: string): T | undefined {
  const mark = campaignMarker(id);
  let best: T | undefined;
  for (const i of issues) {
    if (i.pull_request || !Number.isSafeInteger(i.number) || i.number < 1 || typeof i.body !== "string") continue;
    const last = i.body.split("\n").map((l) => l.trim()).filter((l) => l !== "").pop();
    if (last === mark && (!best || i.number < best.number)) best = i;
  }
  return best;
}

export interface FilingDeps {
  watchers: readonly WatcherConfig[];
  /** Runs `fn` with the GitHub sign-in the owner stored for the repository. */
  asOwner: <T>(owner: string, name: string, fn: () => Promise<T>) => Promise<T>;
  /** Is the repository still the owner's, and in the campaign's place? */
  stillOwned: (owner: string, r: CampaignRepo) => boolean;
  /** A local project only: runs under the story lock before a write and throws to stop it. */
  guardFor?: (owner: string, name: string) => (() => void) | undefined;
  /** The limit of each call to GitHub. */
  timeoutMs: number;
  /** Saves the result of one repository. An error is not caught. */
  record: (repoId: string, rec: FilingRecord) => void;
  store?: (name: string) => Pick<StoryStore, "listAll" | "create" | "commitCreated">;
  /** Asked before each target of `fileDryRun`: false stops the loop (a stop or pause came in, #1766). */
  stillFiling?: () => boolean;
}

/** The label that starts a build in a repository: its enabled `issues` watcher's (`go` for a local project); undefined when none follows it. */
export function triggerLabelOf(name: string, watchers: readonly WatcherConfig[], ownerId: string): string | undefined {
  if (isLocalRepoName(name)) return GO_LABEL;
  const key = githubKey(name);
  if (!watchers.some((w) => w.enabled && w.source === "issues" && githubKey(w.github_repo) === key)) return undefined;
  return buildLabelOf(name, [...watchers], ownerId);
}

const PATH_CHAR_RE = /[/\\~]/;
const CONTROL_G_RE = /[\u0000-\u001f\u007f-\u009f]/g;
const firstLine = (t: unknown): string | undefined => (typeof t === "string" ? t.split("\n").map((l) => l.trim()).find((l) => l !== "") : undefined);
const noPath = (t: string | undefined): string | undefined => (t !== undefined && !PATH_CHAR_RE.test(t) ? t : undefined);

/** One short line for a failure. It never copies a text that holds a path; a token is redacted; at most 200 characters. */
export function reasonOf(e: unknown): string {
  const x = e as { killed?: boolean; stderr?: unknown; message?: unknown } | null;
  let text: string;
  if (e instanceof HttpError || e instanceof RefinementError) text = noPath(firstLine(e.message)) ?? "could not file this repository";
  else if (x?.killed === true) text = "GitHub did not answer in time";
  else if (x && typeof x === "object" && "stderr" in x) text = noPath(firstLine(x.stderr)) ?? "GitHub refused the request";
  else text = "could not file this repository";
  const clean = redactTokens(text).replace(CONTROL_G_RE, " ").trim();
  return [...(clean || "could not file this repository")].slice(0, REASON_MAX).join("");
}

/**
 * Looks for the story of a campaign in a repository: the issues (open and closed, newest first, 100 a page, at most 3 pages), whatever their
 * labels are now: a person may have removed the trigger label, and the story must still be found. `complete` is false when the listing
 * stopped before its last page and nothing was found: then nothing may be created.
 */
export async function findMarkedIssue(name: string, id: string, d: FilingDeps): Promise<{ found?: number; url?: string; complete: boolean }> {
  const { issues, cut } = await (d.store ?? storeFor)(name).listAll({ pages: LIST_PAGES, timeoutMs: d.timeoutMs });
  const hit = issueWithCampaignMarker(issues, id);
  if (hit) return { found: hit.number, url: issueUrl(name, hit.number, hit.html_url), complete: true };
  return { complete: !cut };
}

const failed = (reason: string): FilingRecord => ({ filing: "failed", reason });

/** Files the story of one repository. It never throws: a failure is the `failed` record. */
export async function fileOne(c: Campaign, r: CampaignRepo, d: FilingDeps): Promise<FilingRecord> {
  try {
    if (!d.stillOwned(c.owner, r)) return failed("the repository is not the owner's any more");
    const label = triggerLabelOf(r.name, d.watchers, c.owner);
    if (label === undefined) return { filing: "not_watched", reason: "no enabled issues watcher follows this repository, so nothing would build the story" };
    return await d.asOwner(c.owner, r.name, async (): Promise<FilingRecord> => {
      const store = (d.store ?? storeFor)(r.name);
      const guard = d.guardFor?.(c.owner, r.name);
      const seen = await findMarkedIssue(r.name, c.id, d);
      if (seen.found !== undefined) {
        // A story saved by an earlier start whose commit failed is committed now (a local project only).
        await store.commitCreated?.(seen.found, d.timeoutMs, guard);
        return { filing: "filed", issue: seen.found, ...(seen.url !== undefined ? { url: seen.url } : {}) };
      }
      if (!seen.complete) return failed("could not check for an earlier story");
      const made = await store.create({ title: c.title, body: bodyOf(c), labels: [label] }, d.timeoutMs, guard);
      return { filing: "filed", issue: made.number, url: issueUrl(r.name, made.number, made.html_url) };
    });
  } catch (e) {
    return failed(reasonOf(e));
  }
}

/** Files the targets one after another and saves each result as soon as it is known. A failing `record` stops the rest. */
export async function fileDryRun(c: Campaign, targets: readonly CampaignRepo[], d: FilingDeps): Promise<Map<string, FilingRecord>> {
  const out = new Map<string, FilingRecord>();
  for (const r of targets) {
    if (d.stillFiling && !d.stillFiling()) break;
    const rec = await fileOne(c, r, d);
    out.set(r.repoId, rec);
    d.record(r.repoId, rec);
  }
  return out;
}
