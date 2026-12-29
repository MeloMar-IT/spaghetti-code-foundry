// One story for each gap of a written and filed postmortem, filed once. An open story that covers a gap is linked instead.
// The file and the issue of the postmortem then list every gap with its story number.
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { autonomyRefuses } from "../governance/autonomy-rules.js";
import type { AutonomyLevel } from "../governance/autonomy.js";
import type { RestIssue } from "../github.js";
import { storeFor } from "../stories/store.js";
import { ownMarked, requiredLogin } from "./own-issues.js";
import { gapHash, gapLines, gapsOf, gapStory, NO_COMMON_CAUSE_INTRO, NO_COMMON_CAUSE_LINE, withGaps, type GapEvidence, type GapFailure } from "./gaps.js";
import type { GapRef, GapScan, Incident, PostmortemRef } from "./incidents.js";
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
  /** What the runs of the incident say. Throws when that cannot be told now: the gaps stay pending. */
  evidence?: (i: Incident) => Promise<GapEvidence>;
}

/** Open stories with the gap label are read up to this many pages (100 each); more is too many to be sure. A product fault's first search reads this many pages too. */
const MAX_PAGES = 5;

/** A product fault's gap stories are searched among all issues: each later check reads this many pages from where the last one stopped (#2003). */
const SCAN_PAGES = 10;

/** A search that reaches issues this much older than the postmortem file cannot miss a story of it (#1807). */
const SEARCH_MARGIN_MS = 600_000;

type Listed = { issues: RestIssue[]; cut: boolean };
const same = (a: { number: number; created_at: string }, b: { number: number; created_at: string }): boolean => a.number === b.number && Date.parse(a.created_at) === Date.parse(b.created_at);

/**
 * The stories of a product fault's gaps (#1807), open or closed, by marker. The marker has the incident id, so a story found by it is
 * ours, with or without the label. `complete`: a gap that no story has been found for may be made. The list is newest first and a
 * story is made after the postmortem file, so a listing that reaches an issue older than that file cannot miss one.
 *
 * The search goes on between checks (#2003): `ref.gapScan` is the last page read and its last issue. A check reads the newest page
 * (what is new since) and then 10 pages from the saved one. It goes on only when the newest page reaches back past the newest issue
 * seen before and the saved last issue is in the batch; otherwise it starts again from page 1. Every batch read is searched for
 * stories, also one that is not used. `scan` is where the next check goes on (none when complete).
 */
async function productGapStories(c: GapContext, ref: PostmortemRef, hashes: ReadonlySet<string>, accepted: ReadonlyMap<string, string>): Promise<{ found: Map<string, RestIssue>; complete: boolean; scan?: GapScan }> {
  const read = (fromPage: number, pages: number): Promise<Listed> => storeFor(c.target).listAll({ fromPage, pages, pulls: true, timeoutMs: c.timeoutMs });
  const prev = ref.gapScan?.repo === c.target ? ref.gapScan : undefined;
  const seen: RestIssue[] = [];
  let headPage: RestIssue[] = [];
  let batch: Listed | undefined;
  let from = 1;
  let pages = MAX_PAGES;
  if (prev) {
    const head = await read(1, 1);
    headPage = head.issues;
    seen.push(...head.issues);
    const top = Date.parse(prev.top);
    // Ties in time: the page also reaches back when it holds the last issue of the newest page of the earlier check.
    const reaches = !head.cut || head.issues.some((x) => Date.parse(x.created_at) < top || (prev.head !== undefined && same(x, prev.head)));
    if (reaches) {
      const next = await read(prev.next, SCAN_PAGES);
      seen.push(...next.issues);
      if (next.issues.some((x) => same(x, prev.boundary))) {
        batch = next;
        from = prev.next;
        pages = SCAN_PAGES;
      }
    }
  }
  if (!batch) {
    batch = await read(1, MAX_PAGES);
    seen.push(...batch.issues);
    headPage = batch.issues.slice(0, 100);
  }
  const before = Date.parse(ref.at) - SEARCH_MARGIN_MS;
  const complete = !batch.cut || batch.issues.some((x) => Date.parse(x.created_at) < before);
  const last = batch.issues.at(-1);
  const headLast = headPage.at(-1);
  const scan: GapScan | undefined = !complete && last
    ? {
        repo: c.target,
        top: new Date(seen.reduce((m, x) => Math.max(m, Date.parse(x.created_at)), 0)).toISOString(),
        next: from + pages - 1,
        boundary: { number: last.number, created_at: last.created_at },
        ...(headLast ? { head: { number: headLast.number, created_at: headLast.created_at } } : {}),
      }
    : undefined;
  const byNumber = new Map(seen.filter((x) => !x.pull_request).map((x) => [x.number, x]));
  // Only a story the account of the sign-in wrote (or the account saved with that marker) is taken up: a copied marker of someone else counts for nothing.
  const own = await ownMarked(c.target, [...byNumber.values()], hashes, c.timeoutMs, accepted);
  return { found: storiesByMarker(own), complete, ...(scan ? { scan } : {}) };
}

/** The open stories for gaps, by marker hash. Throws when not all of them could be read. */
async function openGapStories(c: GapContext): Promise<Map<string, RestIssue>> {
  const r = await storeFor(c.target).listOpenByLabelPages(GAP_LABEL.name, { fromPage: 1, pages: MAX_PAGES, timeoutMs: c.timeoutMs });
  if (r.next !== 1) throw new Error("there are too many open gap stories to search; no story is made");
  return storiesByMarker([...r.pages.values()].flat());
}

/** Makes or links the story of every gap that has none. Throws when a gap stays without one. */
async function storiesFor(c: GapContext, i: Incident, ref: PostmortemRef, evidence: GapEvidence): Promise<void> {
  const gaps = ref.gaps!;
  const todo = gaps.filter((g) => g.issue === undefined);
  if (!todo.length) return;
  const product = i.kind === "product-fault";
  // Each gap's saved login counts for its own marker only.
  const accepted = new Map(todo.flatMap((g): [string, string][] => (g.attempt && g.by ? [[gapHash(i.kind, g.kind, i.id), g.by]] : [])));
  const open = product
    ? await productGapStories(c, ref, new Set(todo.map((g) => gapHash(i.kind, g.kind, i.id))), accepted)
    : { found: await openGapStories(c), complete: true, scan: undefined };
  const policy = c.policy(c.target);
  const store = storeFor(c.target);
  // First every story that was found is taken up and saved: a gap whose story is still missing does not hold them back.
  const left: GapRef[] = [];
  for (const g of todo) {
    const found = open.found.get(gapHash(i.kind, g.kind, i.id));
    if (!found) {
      left.push(g);
      continue;
    }
    g.repo = c.target;
    g.issue = found.number;
    g.url = found.html_url;
    // A story that a lost save left behind is ours, not a cover.
    // A product fault's marker has its incident id, so a story found by it is always its own.
    if (g.attempt || product) delete g.attempt;
    else g.covered = true;
    delete g.by;
    c.save();
    c.act(`gap story #${found.number} ${g.covered ? "covers" : "taken up for"} a gap of ${ref.file}`);
  }
  if (!left.length) return;
  // Not found in a listing that does not reach back far enough: it may exist, so nothing is made (the gap stays pending).
  if (!open.complete) {
    // Saved after the take-ups and before the throw: a lost save reads the same batch again, and the next check goes on from here.
    if (product) {
      if (open.scan) ref.gapScan = open.scan;
      else delete ref.gapScan;
      c.save();
    }
    throw new Error("not every issue was searched yet; no gap story is made");
  }
  delete ref.gapScan;
  let labelsMade = false;
  let by: string | undefined;
  let failures: readonly GapFailure[] | undefined;
  for (const g of left) {
    // Different causes: no story is made, not even for an attempt saved before a run with another cause came in.
    if (evidence.mixed) continue;
    // Read once, before the attempt is saved: when it throws, no story is made and the gap stays pending.
    failures ??= await evidence.failures();
    const labels = gapStoryLabels(policy.buildLabel, policy.allowed);
    const story = gapStory(i, g.kind, { postmortem: `#${ref.issue}`, failures, ...(policy.allowed && c.epic !== undefined ? { epic: c.epic } : {}) });
    // A product fault: the login is required before the first write call (a label counts). Without a readable one this throws and
    // no story is made; the gaps stay pending (#2004).
    if (product && by === undefined) by = await requiredLogin(c.target, c.timeoutMs);
    if (!labelsMade) {
      for (const l of labels) await store.createLabelIfMissing(l.name, l.color, l.description, c.timeoutMs);
      labelsMade = true;
    }
    // Saved before the call: a lost answer or save is found by the next search, so nothing is made twice.
    g.attempt = true;
    if (product && by) g.by = by;
    else delete g.by;
    c.save();
    const made = await store.create({ title: story.title, body: story.body, labels: labels.map((l) => l.name) }, c.timeoutMs);
    g.repo = c.target;
    g.issue = made.number;
    g.url = made.html_url;
    delete g.attempt;
    delete g.by;
    if (!policy.allowed) g.held = true;
    c.save();
    c.act(`gap story #${made.number} filed (${ref.file})`);
  }
  // The gaps without a story are dropped: their lines say why. Stories found above stay linked.
  if (evidence.mixed) {
    ref.gaps = gaps.filter((g) => g.issue !== undefined);
    c.save();
    c.act(`no gap story for ${ref.file}: the runs had no common cause`);
  }
}

/** Writes the Gaps section into the file, once it differs. */
function listInFile(c: GapContext, i: Incident, ref: PostmortemRef, mixed: boolean): void {
  const path = join(c.dir, ref.file);
  const text = readFileSync(path, "utf8");
  const lines = [...gapLines(i, ref.gaps!, ref.repo), ...(mixed ? [NO_COMMON_CAUSE_LINE] : [])];
  const next = withGaps(text, lines, mixed ? NO_COMMON_CAUSE_INTRO : undefined);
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
  // Decided before the search for stories: also when an open story covers every gap, the postmortem says why none was filed.
  // A decision that is in the file already stays, also when the run records are gone by now.
  const decided = readFileSync(join(c.dir, ref.file), "utf8").split("\n").includes(NO_COMMON_CAUSE_LINE);
  const evidence = (decided ? undefined : await c.evidence?.(i)) ?? { mixed: decided, failures: async () => [] };
  await storiesFor(c, i, ref, evidence);
  listInFile(c, i, ref, evidence.mixed);
  const body = await c.issueBody(i, ref.file);
  await storeFor(ref.repo).edit(ref.issue, { body }, c.timeoutMs);
  ref.gapsListed = true;
  delete ref.gapsTriedAt;
  delete ref.gapScan;
  delete ref.runsMissingSince;
  c.save();
  c.act(`gaps listed in postmortem issue #${ref.issue} (${ref.file})`);
}

/** Held stories: made without the build label, so the owner decides. */
export function heldGaps(incidents: readonly Incident[]): { incident: Incident; gap: NonNullable<PostmortemRef["gaps"]>[number] }[] {
  return incidents.flatMap((incident) => (incident.postmortem?.gaps ?? []).filter((g) => g.held && g.issue !== undefined).map((gap) => ({ incident, gap })));
}
