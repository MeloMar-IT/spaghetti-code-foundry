// The gaps an incident shows, and the story text for each. A fixed list per incident kind, no agent. Pure.
import { GAP_KINDS, type GapKind, type GapRef, type Incident, type IncidentKind } from "./incidents.js";
import { dateOfStart, kindTitle, LEFT_OUT } from "./postmortem.js";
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
  "product-fault": ["cause-test", "early-signal"],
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
  "cause-test": {
    title: "Add a test for the cause",
    gap: "No test caught the cause of this fault before it was released.",
    todo: "Add a test that fails on the cause of this fault, as its bug story and the postmortem describe it, and passes with the fix.",
    accept: "The test fails without the fix and passes with it, and it stays fast.",
  },
  "early-signal": {
    title: "Report this fault sooner",
    gap: "The fault was seen only once the product reported it in use.",
    todo: "Add an alert or a health check to the product that reports this kind of fault when it happens, and send it to the Foundry's signed alert route.",
    accept: "A test shows the alert or health check fires for this fault, and stays quiet in a healthy case.",
  },
};

export const gapTitle = (incident: IncidentKind, gap: GapKind): string => `${TEXT[gap].title} after: ${kindTitle(incident)}`;

/** One story per gap kind of an incident kind that is open: a second incident of the same kind links to it. */
const gapKey = (incident: IncidentKind, gap: GapKind, id?: string): string =>
  incident === "product-fault" ? `postmortem-gap|${incident}|${id ?? ""}|${gap}` : `postmortem-gap|${incident}|${gap}`;
/** A product fault has its own story per fault: its marker has the incident id. The other kinds keep their old marker. */
export const gapMarker = (incident: IncidentKind, gap: GapKind, id?: string): string => markerFor(gapKey(incident, gap, id));
export const gapHash = (incident: IncidentKind, gap: GapKind, id?: string): string => markerHash(gapKey(incident, gap, id));

/** The gaps of an incident, in fixed order, without a story yet. */
export const gapsOf = (i: Pick<Incident, "kind">): GapRef[] => GAPS_OF[i.kind].map((kind) => ({ kind }));

/** A failed run: when it ended, the step that failed and its error. */
export interface RunFailure { at: string; step: string; error: string }
/** A cleaned failure for a gap story; undefined: the value is left out. */
export interface GapFailure { step?: string; error?: string }
/** What the runs of an incident say. `mixed`: they failed for different causes, so no gap story is filed (#1973). */
export interface GapEvidence {
  mixed: boolean;
  /** The cleaned failed steps, read only when a story is made. Throws when they cannot be cleaned now. */
  failures: () => Promise<readonly GapFailure[]>;
}
export const MAX_GAP_FAILURES = 5;

/** One entry per failed step, with the error of its newest run, newest first, at most MAX_GAP_FAILURES. */
export function failuresByStep(runs: readonly RunFailure[]): { step: string; error: string }[] {
  const time = (at: string): number => Date.parse(at) || 0;
  const sorted = runs
    .map((r) => ({ at: r.at, step: r.step.trim(), error: r.error }))
    .filter((r) => r.step !== "")
    .sort((a, b) => time(b.at) - time(a.at) || (a.step < b.step ? -1 : a.step > b.step ? 1 : 0));
  const seen = new Set<string>();
  const out: { step: string; error: string }[] = [];
  for (const r of sorted) {
    if (seen.has(r.step)) continue;
    seen.add(r.step);
    out.push({ step: r.step, error: r.error });
  }
  return out.slice(0, MAX_GAP_FAILURES);
}

const code = (v: string | undefined): string => (v === undefined ? LEFT_OUT : `\`${v.replace(/`/g, "'")}\``);

/** The lines of the "What failed" section. */
export const gapFailureLines = (failures: readonly GapFailure[]): string[] => failures.map((f) => `- Step ${code(f.step)}: ${code(f.error)}`);

export const NO_COMMON_CAUSE_INTRO = "The Foundry files gap stories only for runs that failed for one cause.";
export const NO_COMMON_CAUSE_LINE = "- No new gap story was filed: the runs failed for different reasons, so they have no common cause. The timeline lists the step and the error of each run.";

export interface GapStory { title: string; body: string }

/** The story: a fixed text from the incident kind and the gap kind, with the postmortem issue and, when allowed, the epic. */
export function gapStory(i: Pick<Incident, "kind" | "start"> & Partial<Pick<Incident, "id" | "evidence">>, gap: GapKind, o: { postmortem: string; epic?: number; failures?: readonly GapFailure[] }): GapStory {
  const t = TEXT[gap];
  const bug = i.evidence?.story;
  const failed = (o.failures ?? []).slice(0, MAX_GAP_FAILURES);
  const body = [
    `A postmortem of an incident shows a gap. ${t.gap}`,
    `Incident: ${kindTitle(i.kind)}, ${dateOfStart(i)}. Postmortem: ${o.postmortem}`,
    ...(bug !== undefined ? [`Bug story: #${bug}`] : []),
    ...(o.epic !== undefined ? [`**Epic:** #${o.epic}`] : []),
    ...(failed.length ? [`### What failed\n\nThe step that failed, with a short error line of its newest run:\n\n${gapFailureLines(failed).join("\n")}`] : []),
    `### What to do\n\n${t.todo}`,
    `### Acceptance criteria\n\n- [ ] ${t.accept}\n- [ ] The tests of the project pass.`,
    gapMarker(i.kind, gap, i.id),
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

export const GAPS_INTRO = "Each gap has one story. The Foundry made it, or an open story covers it already.";

/** The text with its Gaps section made (or made again) just before the marker line, or at the end. */
export function withGaps(text: string, lines: readonly string[], intro: string = GAPS_INTRO): string {
  const rows = text.split("\n");
  const start = rows.indexOf(GAPS_HEADING);
  const isEnd = (r: string): boolean => r.startsWith("## ") || r.includes("<!-- claude-factory");
  const next = start < 0 ? -1 : rows.findIndex((r, n) => n > start && isEnd(r));
  const kept = start < 0 ? rows : [...rows.slice(0, start), ...(next < 0 ? [] : rows.slice(next))];
  const at = kept.findIndex((r) => r.includes("<!-- claude-factory"));
  const head = at < 0 ? [...kept] : kept.slice(0, at);
  const tail = at < 0 ? [] : kept.slice(at);
  while (head.length && head[head.length - 1] === "") head.pop();
  const section = [GAPS_HEADING, "", intro, "", ...lines, ""];
  return [...head, "", ...section, ...tail].join("\n");
}
