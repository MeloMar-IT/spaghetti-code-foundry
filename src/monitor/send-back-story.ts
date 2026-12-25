// The check story of a send-back proposal (#1760), filed in two steps like a gap story: the proposal is saved with `attempt` before
// the create call. A retry looks for the story by its attempt marker (a GitHub text search over all states, so the size of the
// repository does not matter) and then by its cause marker (open stories with the check label).
import type { RestIssue } from "../github.js";
import { searchIssuesWithText } from "../github.js";
import type { StoryStore } from "../stories/store.js";
import { attemptMarker, causeMarker, checkStory, checkStoryLabels, SEND_BACK_LABEL, type Proposal, type StoryLink } from "../send-back-proposals.js";
import { markerHash } from "./story.js";
import type { GapPolicy } from "./gap-stories.js";

/** Open stories with the check label are read up to this many pages (100 each); more is too many to be sure. */
const MAX_PAGES = 5;

/** Text search over the stories of a repository, all states. Default: GitHub's search (one call, at most 100 answers). */
export type StorySearch = (repo: string, needle: string, timeoutMs?: number) => Promise<RestIssue[]>;

export interface CheckStoryContext {
  store: Pick<StoryStore, "listOpenByLabelPages" | "createLabelIfMissing" | "create">;
  target: string;
  policy: GapPolicy;
  timeoutMs: number;
  search?: StorySearch;
  /** Throws when the install was stopped, retired or paused meanwhile. Called before every write (each label, the story), after each awaited call. */
  guard?: () => void;
}

export type CheckStoryState = { state: "open" | "completed" | "not_planned" | "unknown"; closedAt?: string };

/**
 * Links or files the story of `p`. The attempt marker is searched by its hash (the search text of a marker), and the hit must carry
 * the whole marker. Throws when a search fails or the open list is not complete (nothing is created then).
 */
export async function fileCheckStory(c: CheckStoryContext, p: Proposal): Promise<StoryLink> {
  const link = (i: { number: number; html_url: string }): StoryLink => ({ repo: c.target, issue: i.number, url: i.html_url });
  const own = attemptMarker(p);
  const hits = await (c.search ?? searchIssuesWithText)(c.target, markerHash(`send-back-attempt|${p.id}`), c.timeoutMs);
  const made = hits.find((i) => !i.pull_request && (i.body ?? "").includes(own));
  if (made) return link(made);
  const open = await c.store.listOpenByLabelPages(SEND_BACK_LABEL.name, { fromPage: 1, pages: MAX_PAGES, timeoutMs: c.timeoutMs });
  if (open.next !== 1) throw new Error("there are too many open check stories to search; no story is made");
  const cause = causeMarker(p.cause);
  const found = [...open.pages.values()].flat().filter((i) => i.state === "open" && (i.body ?? "").includes(cause)).sort((a, b) => a.number - b.number)[0];
  if (found) return link(found);
  const story = checkStory(p);
  const labels = checkStoryLabels(c.policy.buildLabel, c.policy.allowed);
  for (const l of labels) {
    c.guard?.();
    await c.store.createLabelIfMissing(l.name, l.color, l.description, c.timeoutMs);
  }
  c.guard?.();
  return link(await c.store.create({ title: story.title, body: story.body, labels: labels.map((l) => l.name) }, c.timeoutMs));
}

/** How a filed check story stands: open, closed as completed (with the time) or as not planned. */
export async function checkStoryState(store: Pick<StoryStore, "get">, issue: number, timeoutMs: number): Promise<CheckStoryState> {
  const i = await store.get(issue, timeoutMs);
  if (!i) return { state: "unknown" };
  if (i.state !== "closed") return { state: "open" };
  if (i.state_reason === "not_planned" || i.state_reason === "duplicate") return { state: "not_planned" };
  if (i.state_reason !== "completed") return { state: "unknown" };
  return { state: "completed", ...(i.closed_at ? { closedAt: i.closed_at } : {}) };
}
