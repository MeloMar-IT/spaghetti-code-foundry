// The gaps an incident shows, and the story text for each. A fixed list per incident kind, no agent. Pure.
import { GAP_KINDS, type GapKind, type GapRef, type Incident, type IncidentKind } from "./incidents.js";
import { dateOfStart, kindTitle } from "./postmortem.js";
import { markerFor, markerHash } from "./story.js";

export { GAP_KINDS, type GapKind };

/** Which of the three gap kinds each kind of incident shows. */
export const GAPS_OF: Record<IncidentKind, readonly GapKind[]> = {
  "failed-runs": ["chain-test", "retry"],
  "red-branch": ["detector", "chain-test"],
  release: ["detector", "retry"],
  "self-update": ["chain-test", "retry"],
  "watchdog-restart": ["detector", "chain-test"],
  budget: ["detector", "chain-test"],
  "restore-drill": ["detector", "chain-test"],
};

interface GapText {
  title: string;
  gap: string;
  todo: string;
  accept: string;
}

const TEXT: Record<GapKind, GapText> = {
  detector: {
    title: "Add a detector",
    gap: "No detector found this fault early enough.",
    todo: "Add a detector to the monitor that finds this kind of fault sooner, and says what it saw.",
    accept: "A unit test shows the detector reports this fault, and does not report a healthy case.",
  },
  "chain-test": {
    title: "Add a test of the real chain",
    gap: "No test ran the whole chain, so the unit tests passed while the real chain failed.",
    todo: "Add a test that runs the whole chain with the fakes of tests/fixtures, from the first step to the last.",
    accept: "The test fails when a step of the chain breaks, and it stays fast.",
  },
  retry: {
    title: "Add a retry",
    gap: "A step that failed once was not tried again.",
    todo: "Let the step that failed try again, a few times and not forever, and write each try to the log.",
    accept: "A unit test shows one failure is retried, and that the retries stop after the limit.",
  },
};

export const gapTitle = (incident: IncidentKind, gap: GapKind): string => `${TEXT[gap].title} after: ${kindTitle(incident)}`;

/** One story per gap kind of an incident kind that is open: a second incident of the same kind links to it. */
export const gapMarker = (incident: IncidentKind, gap: GapKind): string => markerFor(`postmortem-gap|${incident}|${gap}`);
export const gapHash = (incident: IncidentKind, gap: GapKind): string => markerHash(`postmortem-gap|${incident}|${gap}`);

/** The gaps of an incident, in fixed order, without a story yet. */
export const gapsOf = (i: Pick<Incident, "kind">): GapRef[] => GAPS_OF[i.kind].map((kind) => ({ kind }));

export interface GapStory { title: string; body: string }

/** The story: a fixed text from the incident kind and the gap kind, with the postmortem issue and, when allowed, the epic. */
export function gapStory(i: Pick<Incident, "kind" | "start">, gap: GapKind, o: { postmortem: string; epic?: number }): GapStory {
  const t = TEXT[gap];
  const body = [
    `A postmortem of an incident shows a gap. ${t.gap}`,
    `Incident: ${kindTitle(i.kind)}, ${dateOfStart(i)}. Postmortem: ${o.postmortem}`,
    ...(o.epic !== undefined ? [`**Epic:** #${o.epic}`] : []),
    `### What to do\n\n${t.todo}`,
    `### Acceptance criteria\n\n- [ ] ${t.accept}\n- [ ] The tests of the project pass.`,
    gapMarker(i.kind, gap),
  ].join("\n\n");
  return { title: gapTitle(i.kind, gap), body };
}

export const GAPS_HEADING = "## Gaps";

/** The lines of the Gaps section of the file and the issue: every gap with its story number. */
export function gapLines(i: Pick<Incident, "kind">, gaps: readonly GapRef[], postmortemRepo: string | undefined): string[] {
  return gaps.map((g) => {
    const same = !g.repo || !postmortemRepo || g.repo.toLowerCase() === postmortemRepo.toLowerCase();
    const story = g.issue === undefined ? "no story yet" : `story #${g.issue}${same ? "" : " (in another repository)"}${g.covered ? ", an open story that was there already" : ""}`;
    return `- ${gapTitle(i.kind, g.kind)}: ${story}`;
  });
}

/** The text with its Gaps section made (or made again) just before the marker line, or at the end. */
export function withGaps(text: string, lines: readonly string[]): string {
  const rows = text.split("\n");
  const start = rows.indexOf(GAPS_HEADING);
  const isEnd = (r: string): boolean => r.startsWith("## ") || r.includes("<!-- claude-factory");
  const next = start < 0 ? -1 : rows.findIndex((r, n) => n > start && isEnd(r));
  const kept = start < 0 ? rows : [...rows.slice(0, start), ...(next < 0 ? [] : rows.slice(next))];
  const at = kept.findIndex((r) => r.includes("<!-- claude-factory"));
  const head = at < 0 ? [...kept] : kept.slice(0, at);
  const tail = at < 0 ? [] : kept.slice(at);
  while (head.length && head[head.length - 1] === "") head.pop();
  const section = [GAPS_HEADING, "", "Each gap has one story. The Foundry made it, or an open story covers it already.", "", ...lines, ""];
  return [...head, "", ...section, ...tail].join("\n");
}
