// The incidents section of the weekly reliability report (#1135). Pure: the incident records (and the state of each gap
// story, which the caller reads) go in, a section comes out. The report of Reliability 6 (#1035) shows it; the file of
// incidents is read by the caller. Every value from a record is cleaned before it goes into a line.
import { type GapRef, type Incident, type IncidentKind } from "../monitor/incidents.js";
import { kindTitle } from "../monitor/postmortem.js";

export const WEEK_MS = 7 * 86_400_000;
export const NO_INCIDENTS_LINE = "No incidents this week.";
/** At most this many incidents are listed; the rest are counted in one line. */
export const MAX_LISTED = 20;

/** What the caller knows of a gap story: its GitHub state. Undefined: not known (not read, or GitHub did not answer). */
export type StoryState = "open" | "closed";
export type StoryStateOf = (repo: string, issue: number) => StoryState | undefined;

export interface WeekGap {
  /** The gap kind, in words. */
  gap: string;
  /** "open", "closed", "covered by an open story", "waiting for the owner", "not filed yet" or "state not known". */
  state: string;
  url?: string;
  issue?: number;
}
export interface WeekIncident {
  id: string;
  kind: IncidentKind;
  repo?: string;
  start: string;
  end?: string;
  /** The link to the postmortem: its issue. Not there until the issue is filed. */
  postmortem?: string;
  /** True once the postmortem file is written but its issue is not filed yet. */
  postmortemPending: boolean;
  gaps: WeekGap[];
}
export interface WeekIncidents {
  from: string;
  to: string;
  incidents: WeekIncident[];
  /** Incidents of the week that are not listed because of MAX_LISTED. */
  more: number;
  /** The section as short lines of Markdown. */
  lines: string[];
}

const GAP_WORDS: Record<GapRef["kind"], string> = { detector: "detector", "chain-test": "chain test", retry: "retry", "cause-test": "test for the cause", "early-signal": "earlier signal" };
const t = (v: string): number => Date.parse(v);
const stamp = (at: string): string => new Date(t(at)).toISOString().slice(0, 16).replace("T", " ");
/** A value from a record, as plain text: no markup characters and a limit on the length. */
const plain = (v: string | undefined): string => (v === undefined ? "no repository" : v.replace(/[^\w./-]/g, "").slice(0, 100) || "no repository");
/** Only a link to GitHub is made into a link. */
const safeUrl = (u: string | undefined): string | undefined => (u && /^https:\/\/[^\s()<>]+$/.test(u) ? u : undefined);

function gapOf(g: GapRef, stateOf: StoryStateOf): WeekGap {
  const gap = GAP_WORDS[g.kind] ?? g.kind;
  if (g.issue === undefined || !g.repo) return { gap, state: g.held ? "waiting for the owner" : "not filed yet" };
  const known = stateOf(g.repo, g.issue);
  const url = safeUrl(g.url);
  const state = g.covered ? `covered by ${known === "closed" ? "a closed" : "an open"} story` : (known ?? (g.held ? "waiting for the owner" : "state not known"));
  return { gap, state, issue: g.issue, ...(url ? { url } : {}) };
}

/** The incidents that started in the 7 days before `now`, newest first. Records before the week, in the future or with a bad time are left out. */
export function weekIncidents(incidents: readonly Incident[], now: Date, stateOf: StoryStateOf = () => undefined): WeekIncidents {
  const to = now.getTime();
  const from = to - WEEK_MS;
  const inWeek = incidents.filter((i) => !Number.isNaN(t(i.start)) && t(i.start) > from && t(i.start) <= to).sort((a, b) => t(b.start) - t(a.start));
  const listed = inWeek.slice(0, MAX_LISTED).map((i): WeekIncident => {
    const url = safeUrl(i.postmortem?.url);
    return {
      id: i.id, kind: i.kind, ...(i.repo ? { repo: i.repo } : {}), start: i.start, ...(i.end ? { end: i.end } : {}),
      ...(url ? { postmortem: url } : {}),
      postmortemPending: !!i.postmortem && !url,
      gaps: (i.postmortem?.gaps ?? []).map((g) => gapOf(g, stateOf)),
    };
  });
  const more = inWeek.length - listed.length;
  const lines: string[] = [];
  if (!inWeek.length) lines.push(NO_INCIDENTS_LINE);
  else {
    lines.push(`${inWeek.length} ${inWeek.length === 1 ? "incident" : "incidents"} this week.`);
    for (const i of listed) {
      const pm = i.postmortem ? `[postmortem](${i.postmortem})` : i.postmortemPending ? "postmortem written, issue not filed yet" : "no postmortem yet";
      lines.push(`- ${kindTitle(i.kind)}, ${plain(i.repo)}, ${stamp(i.start)}${i.end ? ` to ${stamp(i.end)}` : ", still open"}. ${pm}.`);
      for (const g of i.gaps) lines.push(`  - Gap, ${g.gap}: ${g.url ? `[#${g.issue}](${g.url})` : "no story"}, ${g.state}.`);
    }
    if (more > 0) lines.push(`- ${more} more ${more === 1 ? "incident" : "incidents"} are not listed.`);
  }
  return { from: new Date(from).toISOString(), to: now.toISOString(), incidents: listed, more: Math.max(0, more), lines };
}
