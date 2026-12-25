// The text of a blameless postmortem: a fixed template per incident kind, no agent. Pure; the files and GitHub are in
// postmortem-check.ts. Every value from records stands in a code span, and the template uses backticks nowhere else.
import { LEFTOVER } from "./clean.js";
import { INCIDENT_KINDS, type Incident, type IncidentKind } from "./incidents.js";
import { markerFor, markerHash } from "./story.js";

export const WRITE_UP_AFTER_MS = 3_600_000;
export const SETTLE_MS = 600_000;
export const MAX_TIMELINE = 30;
export const POSTMORTEM_LABEL = "postmortem";
export const LEFT_OUT = "(left out)";

export const postmortemMarker = (id: string): string => markerFor(`postmortem|${id}`);
export const postmortemHash = (id: string): string => markerHash(`postmortem|${id}`);

const FILE_NAME = new RegExp(`^\\d{4}-\\d{2}-\\d{2}-(?:${INCIDENT_KINDS.join("|")})-[0-9a-f]{12}\\.md$`);
export const isPostmortemFileName = (name: string): boolean => FILE_NAME.test(name);

const dateOf = (i: Pick<Incident, "start">): string => new Date(Date.parse(i.start)).toISOString().slice(0, 10);

/** `<date of start>-<kind>-<id>.md`; undefined when the record would not give a safe file name. */
export function postmortemFileName(i: Pick<Incident, "id" | "kind" | "start">): string | undefined {
  if (!/^[0-9a-f]{12}$/.test(i.id) || Number.isNaN(Date.parse(i.start))) return undefined;
  const name = `${dateOf(i)}-${i.kind}-${i.id}.md`;
  return isPostmortemFileName(name) ? name : undefined;
}

/** One hour after the start or ten minutes after the end, whichever comes first, and not written yet. */
export function postmortemDue(i: Incident, now: Date): boolean {
  if (i.postmortem) return false;
  const t = now.getTime();
  // A product fault is written up only after its end (the check after the release), so the postmortem can tell the cause, the fix and the check.
  if (i.kind === "product-fault") return !!i.end && t - Date.parse(i.end) >= SETTLE_MS;
  return t - Date.parse(i.start) >= WRITE_UP_AFTER_MS || (!!i.end && t - Date.parse(i.end) >= SETTLE_MS);
}

/** The cleaned values of an incident. Undefined: the value could not be cleaned and is left out. */
export interface PostmortemFacts {
  summary?: string;
  branch?: string;
  workflow?: string;
  commit?: string;
  steps: (string | undefined)[];
  runs: { at: string; id?: string; step?: string; error?: string }[];
  findings: { at: string; detector?: string; summary?: string }[];
  repairs: { at: string; what?: string; done: boolean }[];
  /** A product fault (#1807). `null` for frame or cause: the fault has none, so no line is written. `undefined`: left out. */
  fault?: {
    id?: string; title?: string; frame?: string | null; cause?: string | null; tag?: string; count: number; story?: number;
    events: { at: string; what: "last" | "urgent" | "story" | "release" | "gone" | "back" }[];
  };
}

/** The facts of one product fault as the product-fault store gives them (already guarded). Cut at the end of the incident by the reader. */
export interface ProductFaultFacts {
  id: string; title: string; frame?: string; cause?: string; count: number; firstSeen: string; lastSeen: string;
  story?: { issue: number; at: string };
  urgentAt?: string;
  release?: { tag: string; at: string };
  check?: { state: "gone" | "back"; at?: string };
}

/** The line of the first frame: it is the only line a public repository's issue leaves out. */
export const FRAME_LINE = "- First frame: ";
export const withoutFrame = (text: string): string => text.split("\n").filter((l) => !l.startsWith(FRAME_LINE)).join("\n");

interface Kind {
  title: string;
  impact: string;
  late: string;
  ended: string;
  /** The timeline text of a time in the evidence that no run summary covers. */
  seen: string;
}

const KINDS: Record<IncidentKind, Kind> = {
  "failed-runs": {
    title: "Runs failed in a row",
    impact: "Runs of one repository failed one after another, so their work did not get done.",
    late: "This is recorded only after 3 runs failed in a row. A single failed run is not an incident.",
    ended: "A later run of the repository succeeded.",
    seen: "A run failed.",
  },
  "red-branch": {
    title: "A branch stayed red",
    impact: "The tests of a shared branch failed, so work that builds on it was held back.",
    late: "This is recorded only after the branch was red for more than an hour.",
    ended: "The branch was not red any more.",
    seen: "The branch was red.",
  },
  release: {
    title: "A release workflow failed",
    impact: "A release step did not finish, so a release could be late or incomplete.",
    late: "The release workflows are read every 15 minutes, so a failure is seen only at the next read.",
    ended: "A later run of the release workflow succeeded.",
    seen: "The release workflow failed.",
  },
  "self-update": {
    title: "A self-update failed",
    impact: "The Foundry stayed on its earlier version.",
    late: "This is recorded only after a rollback, or after 3 failed tries.",
    ended: "The failed self-update was not seen any more.",
    seen: "The self-update failed.",
  },
  budget: {
    title: "An error budget was used up",
    impact: "A reliability target used its error budget, so the Foundry builds reliability work first for this repository.",
    late: "This is recorded when the budget is spent, and read with each monitor check.",
    ended: "The error budget was back within its limit.",
    seen: "The error budget was spent.",
  },
  "restore-drill": {
    title: "A restore drill failed",
    impact: "The newest backup could not be restored, so a broken disk or a bad change could lose data.",
    late: "The restore drill runs once a week, so a bad backup can go unnoticed for up to a week.",
    ended: "A later restore drill passed.",
    seen: "The restore drill failed.",
  },
  "product-fault": {
    title: "A serious product fault",
    impact: "The product reported a fault that was urgent, or that came back after its fix was released, so users met it.",
    late: "The fault was seen only once the product reported it in use: no test or check before the release caught it. The follow-up stories are for that.",
    ended: "The fix was released, and the fault stayed away for the quiet window after the release.",
    seen: "The product reported the fault.",
  },
  "watchdog-restart": {
    title: "The watchdog restarted the server",
    impact: "The server stalled and was restarted. Work that was running could be interrupted.",
    late: "This is recorded only after the watchdog restarted the server.",
    ended: "The watchdog restarted the server.",
    seen: "The watchdog restarted the server.",
  },
};

export const kindTitle = (kind: IncidentKind): string => KINDS[kind].title;
export const dateOfStart = (i: Pick<Incident, "start">): string => dateOf(i);

const stamp = (at: string): string => new Date(Date.parse(at)).toISOString().slice(0, 16).replace("T", " ");
const value = (v: string | undefined): string => (v === undefined ? LEFT_OUT : `\`${v.replace(/`/g, "'")}\``);

export const postmortemTitle = (i: Pick<Incident, "kind" | "start">): string => `Postmortem ${dateOf(i)}: ${KINDS[i.kind].title}`;

/** The timeline lines, oldest first, at most MAX_TIMELINE of them (the first and the last are kept). */
export function timelineOf(i: Incident, f: PostmortemFacts): string[] {
  const events: { at: string; text: string }[] = [{ at: i.start, text: "The incident started." }];
  for (const r of f.runs) events.push({ at: r.at, text: `Run ${value(r.id)} failed at step ${value(r.step)}: ${value(r.error)}` });
  const covered = new Set(f.runs.map((r) => Date.parse(r.at)));
  for (const at of i.evidence.times ?? []) if (!covered.has(Date.parse(at))) events.push({ at, text: KINDS[i.kind].seen });
  for (const x of f.findings) events.push({ at: x.at, text: `The monitor first saw a finding of ${value(x.detector)}: ${value(x.summary)}` });
  for (const r of f.repairs) events.push({ at: r.at, text: `Automatic repair (${r.done ? "done" : "failed"}): ${value(r.what)}` });
  const fault = f.fault;
  if (fault) {
    const texts: Record<"last" | "urgent" | "release" | "gone" | "back", string> = {
      last: "The product reported the fault for the last time.",
      urgent: "The fault was marked urgent.",
      release: `The fix was released in ${value(fault.tag)}.`,
      gone: "The check after the release found the fault gone.",
      back: "The fault came back after the release of its fix.",
    };
    for (const e of fault.events) {
      events.push({ at: e.at, text: e.what === "story" ? `The bug story #${Math.trunc(fault.story ?? 0)} was made.` : texts[e.what] });
    }
  }
  if (i.end) events.push({ at: i.end, text: "The incident ended." });
  const lines = events
    .filter((e) => !Number.isNaN(Date.parse(e.at)))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    .map((e) => `- ${stamp(e.at)} — ${e.text}`);
  if (lines.length <= MAX_TIMELINE) return lines;
  const half = MAX_TIMELINE / 2;
  return [...lines.slice(0, half), `- (${lines.length - MAX_TIMELINE} entries left out)`, ...lines.slice(-half)];
}

function faultLines(f: NonNullable<PostmortemFacts["fault"]>): string[] {
  return [
    `- Fault: ${value(f.id)}`,
    `- Title: ${value(f.title)}`,
    ...(f.cause === null ? [] : [`- Cause found by the investigation: ${value(f.cause)}`]),
    ...(f.frame === null ? [] : [`${FRAME_LINE}${value(f.frame)}`]),
    ...(f.story !== undefined ? [`- Bug story: #${Math.trunc(f.story)}`] : []),
    `- Seen ${Math.trunc(f.count)} times.`,
  ];
}

/** The whole document. Undefined when the record gives no safe file name. */
export function buildPostmortem(i: Incident, f: PostmortemFacts): { fileName: string; title: string; body: string } | undefined {
  const fileName = postmortemFileName(i);
  if (!fileName) return undefined;
  const k = KINDS[i.kind];
  const title = postmortemTitle(i);
  const minutes = i.end ? Math.max(0, Math.round((Date.parse(i.end) - Date.parse(i.start)) / 60_000)) : undefined;
  const body = [
    `# ${title}`,
    "",
    "This looks at what happened, not at who did it. It is made from a fixed template and the Foundry's records.",
    `A value marked ${LEFT_OUT} could not be cleaned with certainty.`,
    "",
    "## Timeline",
    "",
    "Times are in UTC.",
    "",
    ...timelineOf(i, f),
    "",
    "## Impact",
    "",
    k.impact,
    "",
    `- Record: ${value(f.summary)}`,
    minutes === undefined ? "- Still open when this was written." : `- It lasted ${minutes} minutes.`,
    ...(i.evidence.branch !== undefined ? [`- Branch: ${value(f.branch)}`] : []),
    ...(i.evidence.workflow !== undefined ? [`- Workflow: ${value(f.workflow)}`] : []),
    ...(i.evidence.commit !== undefined ? [`- Commit: ${value(f.commit)}`] : []),
    ...(f.steps.length ? [`- Failed steps: ${f.steps.map(value).join(", ")}`] : []),
    ...(f.fault ? faultLines(f.fault) : []),
    "",
    "## Why it was not found sooner",
    "",
    k.late,
    "",
    "## What helped",
    "",
    i.end ? k.ended : "Still open when this was written: nothing has ended it yet.",
    f.repairs.length ? "The automatic repairs that belong to it are in the timeline." : "No automatic repair is recorded for it.",
    "",
    postmortemMarker(i.id),
    "",
  ].join("\n");
  return { fileName, title, body };
}

/** The last guard before a text is written or published. The marker line is not part of the text given here. */
export function safePostmortem(text: string, redact: (t: string) => string): boolean {
  if (redact(text) !== text) return false;
  // The leftover patterns of the cleaner (email, home path, token, key, link, long hex), and a token of npm.
  return !LEFTOVER.some((re) => re.test(text.replace(/<url>/g, ""))) && !/npm_[A-Za-z0-9]{8,}|[A-Za-z]:\\Users\\/.test(text);
}

export const withoutMarkers = (text: string): string => text.split("\n").filter((l) => !l.includes("<!-- claude-factory")).join("\n").trimEnd();

const SPAN = /`([^`\n]*)`/g;
export const spansOf = (text: string): string[] => [...text.matchAll(SPAN)].map((m) => m[1]!);

/** Keeps each code span whose value is unchanged in `values` (same order as spansOf); the others say they are left out. */
export function replaceSpans(text: string, values: readonly (string | undefined)[]): string {
  let n = 0;
  return text.replace(SPAN, (m, v: string) => (values[n++] === v ? m : LEFT_OUT));
}
