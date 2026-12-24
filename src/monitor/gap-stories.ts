// One story for each gap of a written and filed postmortem, filed once. An open story that covers a gap is linked instead.
// The file and the issue of the postmortem then list every gap with its story number.
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { autonomyRefuses } from "../governance/autonomy-rules.js";
import type { AutonomyLevel } from "../governance/autonomy.js";
import { storeFor } from "../stories/store.js";
import { gapHash, gapLines, gapsOf, gapStory, withGaps } from "./gaps.js";
import type { Incident, PostmortemRef } from "./incidents.js";
import { isPostmortemFileName } from "./postmortem.js";
import { GAP_LABEL, gapStoryLabels, storiesByMarker } from "./report.js";

/** What the target repository allows for a new gap story. */
export interface GapPolicy {
  /** The label that makes a watcher build a story of the repository. */
  buildLabel?: string;
  /** Does the autonomy level let a story be built? Without it the story gets no build label and no epic line. */
  allowed: boolean;
  /** The hotfix labels of the repository's flow while its hotfix path is on (none otherwise). */
  hotfix?: string[];
  /** The status labels of the repository's issues watcher: one of them on a story means a run started on it (#1805). */
  status?: string[];
}

/** A story is built only where a story may push (`autonomy-rules.ts`): the same rule that holds back the fix story of a red base. */
export const gapPolicyFor = (level: AutonomyLevel, buildLabel: string | undefined): GapPolicy => ({ buildLabel, allowed: !autonomyRefuses(level, "push") });

export interface GapContext {
  now: Date;
  dir: string;
  /** `monitor.report_to`. */
  target: string;
  /** `monitor.gap_epic`. */
  epic?: number;
  policy: (target: string) => GapPolicy;
  timeoutMs: number;
  save: () => void;
  act: (msg: string) => void;
  /** The text of the postmortem issue made again from the file. */
  issueBody: (i: Incident, file: string) => Promise<string>;
}

/** Open stories with the gap label are read up to this many pages (100 each); more is too many to be sure. */
const MAX_PAGES = 5;

/** The open stories for gaps, by marker hash. Throws when not all of them could be read. */
async function openGapStories(c: GapContext) {
  const r = await storeFor(c.target).listOpenByLabelPages(GAP_LABEL.name, { fromPage: 1, pages: MAX_PAGES, timeoutMs: c.timeoutMs });
  if (r.next !== 1) throw new Error("there are too many open gap stories to search; no story is made");
  return storiesByMarker([...r.pages.values()].flat());
}

/** Makes or links the story of every gap that has none. Throws when a gap stays without one. */
async function storiesFor(c: GapContext, i: Incident, ref: PostmortemRef): Promise<void> {
  const gaps = ref.gaps!;
  const todo = gaps.filter((g) => g.issue === undefined);
  if (!todo.length) return;
  const open = await openGapStories(c);
  const policy = c.policy(c.target);
  const store = storeFor(c.target);
  let labelsMade = false;
  for (const g of todo) {
    const found = open.get(gapHash(i.kind, g.kind));
    if (found) {
      g.repo = c.target;
      g.issue = found.number;
      g.url = found.html_url;
      // A story that a lost save left behind is ours, not a cover.
      if (g.attempt) delete g.attempt;
      else g.covered = true;
      c.save();
      c.act(`gap story #${found.number} ${g.covered ? "covers" : "taken up for"} a gap of ${ref.file}`);
      continue;
    }
    const labels = gapStoryLabels(policy.buildLabel, policy.allowed);
    const story = gapStory(i, g.kind, { postmortem: `#${ref.issue}`, ...(policy.allowed && c.epic !== undefined ? { epic: c.epic } : {}) });
    if (!labelsMade) {
      for (const l of labels) await store.createLabelIfMissing(l.name, l.color, l.description, c.timeoutMs);
      labelsMade = true;
    }
    // Saved before the call: a lost answer or save is found by the next search, so nothing is made twice.
    g.attempt = true;
    c.save();
    const made = await store.create({ title: story.title, body: story.body, labels: labels.map((l) => l.name) }, c.timeoutMs);
    g.repo = c.target;
    g.issue = made.number;
    g.url = made.html_url;
    delete g.attempt;
    if (!policy.allowed) g.held = true;
    c.save();
    c.act(`gap story #${made.number} filed (${ref.file})`);
  }
}

/** Writes the Gaps section into the file, once it differs. */
function listInFile(c: GapContext, i: Incident, ref: PostmortemRef): void {
  const path = join(c.dir, ref.file);
  const text = readFileSync(path, "utf8");
  const next = withGaps(text, gapLines(i, ref.gaps!, ref.repo));
  if (next === text) return;
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, next, { mode: 0o600 });
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * The next postmortem with an issue and gaps not yet listed: its gaps get their stories, then the file and the issue list them.
 * Throws when something stays pending (the caller notes the time and tries again at the next check).
 */
export async function fileGaps(c: GapContext, i: Incident): Promise<void> {
  const ref = i.postmortem!;
  if (!isPostmortemFileName(ref.file) || ref.issue === undefined || !ref.repo) return;
  if (!ref.gaps) {
    ref.gaps = gapsOf(i);
    c.save();
  }
  await storiesFor(c, i, ref);
  listInFile(c, i, ref);
  const body = await c.issueBody(i, ref.file);
  await storeFor(ref.repo).edit(ref.issue, { body }, c.timeoutMs);
  ref.gapsListed = true;
  delete ref.gapsTriedAt;
  c.save();
  c.act(`gaps listed in postmortem issue #${ref.issue} (${ref.file})`);
}

/** Held stories: made without the build label, so the owner decides. */
export function heldGaps(incidents: readonly Incident[]): { incident: Incident; gap: NonNullable<PostmortemRef["gaps"]>[number] }[] {
  return incidents.flatMap((incident) => (incident.postmortem?.gaps ?? []).filter((g) => g.held && g.issue !== undefined).map((gap) => ({ incident, gap })));
}
