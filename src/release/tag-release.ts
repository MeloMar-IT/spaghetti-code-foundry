import { isTemporaryGitHubError, GITHUB_LIMIT_RE } from "../errors.js";
import { storeFor } from "../stories/store.js";
import { listReleases, type GhRunner } from "./upload.js";

/**
 * The GitHub release the Foundry makes for a release tag (#1121). It is a DRAFT: a published release fires `release` events that
 * many repositories use to publish packages, and a Foundry tag must never do that (#1118). The owner publishes it by hand.
 * Nothing here moves or deletes a tag, and nothing publishes or changes a release that exists already.
 */
export interface TagReleaseInput {
  gh: GhRunner;
  /** owner/name */
  repo: string;
  /** The tag that was just made (it exists on GitHub). */
  tag: string;
  /** The notes: the list of stories (see `storyNotes` and `hotfixNotes`). */
  body: string;
  /** When the tagged change reached main: a published release that is newer than this keeps the "latest" mark. */
  at: Date;
  /** `at` is only a guess: the release never takes the "latest" flag. */
  unknownAt?: boolean;
}

export type TagReleaseResult =
  | { kind: "created"; id: number; url: string; latest: boolean }
  /** A release for the tag exists already (a release-build draft or a published one): it was not touched. */
  | { kind: "left"; id: number; draft: boolean; url: string }
  /** `retry`: a passing error (a rate limit, a timeout), so the next check may try again. */
  | { kind: "failed"; reason: string; retry: boolean };

/** The marker that tells a release made here from one made by hand or by release-build. */
export const tagReleaseMarker = (tag: string): string => `<!-- claude-factory release-tag=${tag} -->`;

const clean = (s: string): string => s.replace(/<!--[\s\S]*?-->/g, "").replace(/[@`]/g, "").replace(/\n{3,}/g, "\n\n").trim();

/** The notes of a release made from a release pull request: its list of stories, without the lines that close issues. */
export function storyNotes(prBody: string, pr: number): string {
  const list = clean(prBody.split("\n").filter((l) => !/^\s*closes\s+#\d+\s*$/i.test(l)).join("\n"));
  return `${list || "Everything merged into the release pull request."}\n\nMade from pull request #${pr}.`;
}

/** The notes of a release made for a hotfix: it names the hotfix issue. */
export const hotfixNotes = (issue: number): string => `Hotfix for issue #${issue}, merged into the main branch.`;

/** The notes of the first tag of a repository. */
export const firstTagNotes = (branch: string): string =>
  `The first release tag of this repository: the newest commit of ${branch} when the Foundry started tagging.`;

const firstLine = (e: unknown): string => {
  const err = e as { stderr?: unknown; message?: unknown } | null;
  const text = String(err?.stderr ?? "").trim() || String(err?.message ?? e);
  return text.split("\n").find((l) => l.trim()) ?? "unknown error";
};

/**
 * Makes the draft release for `tag`. Never throws, so a failure cannot undo the tag or fail the release: it comes back as `failed`.
 * `latest` is false only when the repository already has a published release (not a draft, not a pre-release) newer than `at`.
 */
export async function makeTagRelease(i: TagReleaseInput): Promise<TagReleaseResult> {
  try {
    const all = await listReleases(i.gh, i.repo);
    const same = all.filter((r) => r.tag === i.tag);
    // A release-build draft (or any release) for the tag stays as it is: never published over, never rewritten.
    const there = same.find((r) => r.draft) ?? same[0];
    if (there) return { kind: "left", id: there.id, draft: there.draft, url: there.url };
    const newer = i.unknownAt === true || all.some((r) => !r.draft && !r.prerelease && Date.parse(r.createdAt) > i.at.getTime());
    const answer = await storeFor(i.repo).releases(i.gh).create({
      tag: i.tag, body: `${i.body}\n\n${tagReleaseMarker(i.tag)}`, prerelease: false, latest: newer ? "false" : "legacy",
    });
    const made = JSON.parse(answer) as { id?: unknown; html_url?: unknown };
    if (typeof made.id !== "number") throw new Error("GitHub gave no release id");
    return { kind: "created", id: made.id, url: typeof made.html_url === "string" ? made.html_url : "", latest: !newer };
  } catch (e) {
    const text = String((e as { stderr?: unknown })?.stderr ?? "") + String((e as Error)?.message ?? e);
    const retry = GITHUB_LIMIT_RE.test(text) || /rate limit|HTTP 429/i.test(text) || isTemporaryGitHubError(text);
    return { kind: "failed", reason: firstLine(e).replace(/[<>@`]/g, "").slice(0, 200), retry };
  }
}
