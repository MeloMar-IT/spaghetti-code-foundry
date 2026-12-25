// Product faults as incidents (#1807): which faults are serious, and the facts of a postmortem. Reads the files of the fault record;
// the monitor (src/monitor/) only gets plain values. Imports go one way: this module imports the monitor's types, never the reverse.
import type { ProductFaultFacts } from "../monitor/postmortem.js";
import type { ProductFaultInput } from "../monitor/incidents.js";
import type { ProductFault } from "./model.js";
import type { FaultStory } from "./story-files.js";
import { readFaultStories } from "./story-files.js";
import { productFaultsFile, readFaultVerify, readProductFaults, type FaultCheck } from "./store.js";

/**
 * One input per fault of the given repositories (lower case) that has a bug story. A fault is serious when its check after the release
 * said `back`, or it was marked urgent. The end is the time the check said `gone`. Pure.
 */
export function faultIncidentInputs(
  faults: readonly ProductFault[],
  stories: ReadonlyMap<string, FaultStory>,
  checks: ReadonlyMap<string, FaultCheck>,
  repos: ReadonlySet<string>,
): ProductFaultInput[] {
  const out: ProductFaultInput[] = [];
  for (const f of faults) {
    const story = stories.get(f.id);
    if (!repos.has(f.repo.toLowerCase()) || story?.issue === undefined) continue;
    const check = checks.get(f.id);
    const back = check?.state === "back" ? check.decidedAt : check?.cameBack;
    const serious = check?.state === "back" || back !== undefined ? ("back" as const) : story.urgent ? ("urgent" as const) : undefined;
    const end = check?.state === "gone" ? (check.decidedAt ?? check.until) : undefined;
    out.push({ id: f.id, repo: f.repo, start: f.firstSeen, story: story.issue, ...(serious ? { serious } : {}), ...(end ? { end } : {}), lastSeen: f.lastSeen, ...(back ? { back } : {}) });
  }
  return out;
}

/** The inputs from the files. Undefined when a file cannot be read, so no record ends by accident. */
export function readFaultIncidentInputs(repos: ReadonlySet<string>, file: string = productFaultsFile()): ProductFaultInput[] | undefined {
  const faults = readProductFaults(file);
  const stories = readFaultStories(file);
  const verify = readFaultVerify(file);
  if (faults.broken || stories.broken || verify.broken) return undefined;
  return faultIncidentInputs(faults.file.faults, stories.map, verify.data.checks, repos);
}

const upTo = (at: string | undefined, until: string | undefined): at is string =>
  at !== undefined && !Number.isNaN(Date.parse(at)) && (until === undefined || Date.parse(at) <= Date.parse(until));

/**
 * The facts of one fault for its postmortem. Every text goes through `guard` (stored credentials, patterns, redaction) first.
 * With `until` (the end of the incident) nothing later is reported: a recovery that came back afterwards is not part of it.
 * Undefined when the fault is missing, or a file or the guard fails.
 */
export function faultPostmortemFacts(id: string, guard: (text: string) => string, file: string = productFaultsFile(), until?: string): ProductFaultFacts | undefined {
  try {
    const faults = readProductFaults(file);
    const stories = readFaultStories(file);
    const verify = readFaultVerify(file);
    // A damaged file leaves the postmortem pending, and the caller tries again: a release or a story missing for good would be written otherwise.
    if (faults.broken || stories.broken || verify.broken) return undefined;
    const f = faults.file.faults.find((x) => x.id === id);
    if (!f) return undefined;
    const story = stories.map.get(id);
    const check = verify.data.checks.get(id);
    const cause = f.investigation?.cause;
    const released = check && upTo(check.madeAt, until) ? { tag: guard(check.tag), at: check.madeAt } : undefined;
    // The incident ends when the check says `gone`: with `until`, that moment is the check of the postmortem, whatever the check says now.
    const decided = until !== undefined ? until : check?.state !== "verifying" ? check?.decidedAt : undefined;
    const state = until !== undefined ? ("gone" as const) : check?.state === "gone" || check?.state === "back" ? check.state : undefined;
    // After the end the count may have grown: the count the `gone` decision saw is the count of the incident.
    const count = until !== undefined && check?.baseline ? Math.min(f.count, check.baseline.count) : f.count;
    return {
      id: f.id,
      title: guard(f.title),
      ...(f.frame ? { frame: guard(f.frame) } : {}),
      ...(cause ? { cause: guard(cause) } : {}),
      count, firstSeen: f.firstSeen, lastSeen: f.lastSeen,
      ...(story?.issue !== undefined && upTo(story.at, until) ? { story: { issue: story.issue, at: story.at } } : {}),
      ...(story?.urgent && upTo(story.urgent.at, until) ? { urgentAt: story.urgent.at } : {}),
      ...(released ? { release: released } : {}),
      ...(state ? { check: { state, ...(upTo(decided, until) ? { at: decided } : {}) } } : {}),
    };
  } catch {
    return undefined;
  }
}
