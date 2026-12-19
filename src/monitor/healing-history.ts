import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { allRunsDirs, listRunBriefs, runFile, runsArchiveDir, runsArchiveIn, WORKSPACES_DIR, type RunSummary } from "../engine/state.js";
import { DEFAULT_WORKSPACE, validWorkspaceId } from "../workspaces/list.js";
import { readHeal } from "../help/self-heal.js";
import { askedRuns, healingFigures, healingOf, healingRunOf, healingRunOfBrief, healingRunOfRecord, healingWellFormed, hasOpenCase, inheritedHealing, settled, storyKeyOf, type HealedBy, type HealingFigures, type HealingRun, type RunHealing } from "./healing.js";

/** The runs the figures and a new run look at (#1568): the listed ones plus the recent ones of runs-archive. */

/** A run.json not written for this long holds nothing that is in a window. */
const RECENT_MS = 35 * 86_400_000;
/** Read again only when the file changed. */
const cache = new Map<string, { stamp: string; run?: HealingRun }>();

/** A filesystem error that means "not there". Every other one means the history could not be read now. */
const isAbsent = (e: unknown): boolean => e instanceof Error && "code" in e && (e.code === "ENOENT" || e.code === "ENOTDIR");

function namesIn(dir: string): string[] | "unreadable" {
  try {
    return readdirSync(dir);
  } catch (e) {
    return isAbsent(e) ? [] : "unreadable";
  }
}

/**
 * How many places `allRunsDirs` and `runsArchiveIn` may have left out because they could not be looked at: both skip
 * them without saying so.
 */
function hiddenFolders(runsDir: string): number {
  let hidden = 0;
  const look = (read: () => unknown): void => {
    try {
      read();
    } catch (e) {
      if (!isAbsent(e)) hidden++;
    }
  };
  const container = join(dirname(runsDir), WORKSPACES_DIR);
  look(() => {
    realpathSync(container);
    for (const d of readdirSync(container, { withFileTypes: true })) {
      if (d.isDirectory() && validWorkspaceId(d.name) && d.name !== DEFAULT_WORKSPACE) look(() => lstatSync(join(container, d.name, "runs")));
    }
  });
  look(() => lstatSync(runsArchiveDir(runsDir)));
  return hidden;
}

/** The run of one folder; "unreadable" for a damaged record or one that cannot be read now; undefined when there is none or it is old. */
function readRecent(dir: string, now: Date): HealingRun | "unreadable" | undefined {
  const file = runFile(dir);
  let stamp: string;
  try {
    const st = statSync(file);
    if (st.mtimeMs < now.getTime() - RECENT_MS) return undefined;
    stamp = `${st.mtimeMs}:${st.size}`;
  } catch (e) {
    return isAbsent(e) ? undefined : "unreadable";
  }
  let hit = cache.get(file);
  if (hit?.stamp !== stamp) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (e) {
      // not cached: the next look tries again
      return isAbsent(e) ? undefined : "unreadable";
    }
    try {
      hit = { stamp, run: healingRunOfRecord(JSON.parse(text)) };
    } catch {
      hit = { stamp };
    }
    cache.set(file, hit);
  }
  return hit.run ?? "unreadable";
}

/**
 * `known` plus every recent run that is not in it (archived ones), and how many recent records cannot be read — a write
 * into a held run.json that stopped halfway leaves such a record. Never throws.
 */
export function healingHistory(runsDir: string, known: readonly HealingRun[], now: Date): { runs: HealingRun[]; unreadable: number } {
  const runs: HealingRun[] = [];
  let unreadable = 0;
  // a listed run whose healing record is malformed is incomplete history, as an unreadable file is
  for (const r of known) {
    if (healingWellFormed(r.healing)) runs.push(r);
    else unreadable++;
  }
  const seen = new Set(known.map((r) => r.runId));
  try {
    unreadable += hiddenFolders(runsDir);
    const archive = runsArchiveIn(runsDir);
    for (const base of [...allRunsDirs(runsDir), ...(archive ? [archive] : [])]) {
      const names = namesIn(base);
      if (names === "unreadable") {
        unreadable++;
        continue;
      }
      for (const id of names) {
        if (seen.has(id)) continue;
        const run = readRecent(join(base, id), now);
        if (run === undefined) continue;
        seen.add(id);
        if (run === "unreadable") unreadable++;
        else runs.push(run);
      }
    }
  } catch {
    unreadable++; // the listed runs are still counted
  }
  return { runs, unreadable };
}

export function healingReport(runsDir: string, known: readonly HealingRun[], now: Date): HealingFigures {
  const history = healingHistory(runsDir, known, now);
  return healingFigures(history.runs, askedRuns(readHeal()), now, history.unreadable);
}

const listed = (runsDir: string, now: Date): ReturnType<typeof healingHistory> => healingHistory(runsDir, listRunBriefs(runsDir).map(healingRunOfBrief), now);

/**
 * The record a new run of a story starts with, when an earlier run of it left a case open. When none is seen but not all of
 * the history can be read, the run keeps its starts as unlinked, for the figures to link later. Never throws.
 */
export function healingForNewRun(runsDir: string, run: { flow: string; githubRepo?: string; issue?: string }, start: { at: string; by: HealedBy }): RunHealing | undefined {
  const story = storyKeyOf(run);
  if (!story) return undefined;
  const unlinked: RunHealing = { cases: [], unlinked: { starts: [start] } };
  try {
    const history = listed(runsDir, new Date(start.at));
    return inheritedHealing(history.runs, story, start) ?? (history.unreadable ? unlinked : undefined);
  } catch {
    return unlinked;
  }
}

/** The record of a run that is resumed: its open case is closed first when a later run of the story closed it. Never throws. */
export function healingBeforeResume(runsDir: string, summary: RunSummary, now: string): RunHealing | undefined {
  const h = healingOf(summary.healing);
  if (!h || !hasOpenCase(h) || !storyKeyOf(healingRunOf(summary))) return h;
  try {
    return settled(h, listed(runsDir, new Date(now)).runs);
  } catch {
    return h;
  }
}
