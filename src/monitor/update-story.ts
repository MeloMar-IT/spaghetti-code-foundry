import type { UpdateState } from "../self-update-state.js";
import { selfUpdateDetector, type DetectorInput } from "./detectors.js";
import type { Finding } from "./findings.js";
import { bugStoryMade, recordRepair } from "./repair-log.js";
import type { Reporter, StoryNowCode } from "./report.js";

/**
 * The bug story that a self-update files itself, so it needs no monitor. It is the story the monitor would make for the same
 * finding (the same fingerprint, so the same marker): whoever comes second takes it up.
 */

export type UpdateStoryResult =
  /** `made: false`: the story was on GitHub already. */
  | { ok: true; repo: string; issue: number; url: string; made: boolean }
  | { ok: false; code: StoryNowCode | "no_finding" | "failed" };

const PREFIX = "self-update|test|";

/** Files the story of the tests that failed for good in `state`. `reporter` must report to `target`. Never throws. */
export async function fileUpdateStory(state: UpdateState, o: { reporter: Pick<Reporter, "storyNow">; target: string; now?: Date }): Promise<UpdateStoryResult> {
  try {
    const now = o.now ?? new Date();
    const found = selfUpdateDetector.run({ now, update: { state, broken: false } } as DetectorInput).find((f) => f.fingerprint.startsWith(PREFIX));
    if (!found) return { ok: false, code: "no_finding" };
    const stamp = now.toISOString();
    const finding: Finding = { ...found, firstSeen: state.failed?.at ?? stamp, lastSeen: stamp, count: 1, gone: false };
    const r = await o.reporter.storyNow([finding], finding.fingerprint, now, "self-update", () => {});
    if (!r.ok) return r;
    // storyNow writes no repair-log line (it was made for an admin's request); this story is an automatic repair
    if (r.made) recordRepair(bugStoryMade({ detector: finding.detector, repo: o.target, issue: r.issue }));
    return { ok: true, repo: o.target, issue: r.issue, url: r.url, made: r.made };
  } catch {
    return { ok: false, code: "failed" };
  }
}

/**
 * Gives a finding the story the self-update filed for it in `target`, so no second one is made, also when GitHub's list no
 * longer shows it. A finding that had a story before (it has tries) is left alone: a deleted story is not taken up again.
 */
export function adoptUpdateStories(findings: Finding[], state: UpdateState, target: string): Finding[] {
  return findings.map((f) => {
    if (!f.fingerprint.startsWith(PREFIX) || f.report || f.tries) return f;
    const commit = f.fingerprint.slice(PREFIX.length);
    const story = state.reports?.find((r) => r.commit === commit)?.story;
    if (!story || story.repo.toLowerCase() !== target.toLowerCase()) return f;
    return { ...f, report: { repo: story.repo, issue: story.issue, url: story.url, at: story.at, seen: 0, lookedAt: story.at }, tries: 1 };
  });
}
