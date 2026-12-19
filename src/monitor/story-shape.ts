import { BLOCKED, liveRedactor } from "../credentials/redact.js";
import { CAUSE_MARKER_LINE } from "./cause.js";
import { EXTRA_PATHS, LEFTOVER, scanText, type CleanDeps, type Names } from "./clean.js";
import { episodeOf, type Finding, type FindingInvestigation } from "./findings.js";
import { fenced, markerFor, plain } from "./story.js";

/**
 * The shape of a bug story written from the investigation of a `bug` verdict (#1359), the gate that keeps a story without
 * that shape from GitHub, and the last check of the whole text before any bug story is made. Everything an agent wrote is
 * data: it is shown, never run.
 */

export type FactKind = "observed" | "inferred" | "unknown";
export interface Fact { kind: FactKind; text: string }

/** What a buildable story is made of; every text was cleaned before. */
export interface BuildableParts {
  title: string;
  cause: string;
  facts: Fact[];
  where: string[];
  outOfScope: string[];
  reproduce: string[];
  criteria: string[];
  verify: string;
  unknowns: string[];
  /** For a story that follows an earlier one (#1360): what the earlier fix tried, and how this one differs. */
  tried?: string;
  different?: string;
}

const MAX_COMMAND = 200;
const PREFIXES = ["npm test -- ", "npx vitest run "];
const TEST_PATH = /^tests(?:\/[\w.-]+)+$/;
const TEST_NAME = /^[\w ,.:()'-]{1,120}$/;
const PRINTABLE = /^[\x20-\x7e]+$/;

/**
 * The one verification command a story may carry: `npm test -- tests/<…>.test.ts` or `npx vitest run tests/<…>.test.ts`,
 * optionally followed by ` -t "<name>"`. The normalised command, or undefined for anything else. Never run by the monitor.
 */
export function verifyCommand(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cmd = raw.trim();
  if (!cmd || cmd.length > MAX_COMMAND || !PRINTABLE.test(cmd)) return undefined;
  const prefix = PREFIXES.find((p) => cmd.startsWith(p));
  if (!prefix) return undefined;
  const rest = cmd.slice(prefix.length);
  const space = rest.indexOf(" ");
  const path = space === -1 ? rest : rest.slice(0, space);
  const tail = space === -1 ? "" : rest.slice(space);
  if (!TEST_PATH.test(path) || !path.endsWith(".test.ts")) return undefined;
  if (path.split("/").some((s) => s === ".." || s === "." || s.startsWith("."))) return undefined;
  if (tail) {
    if (!tail.startsWith(' -t "') || !tail.endsWith('"') || tail.length < 7) return undefined;
    if (!TEST_NAME.test(tail.slice(5, -1))) return undefined;
  }
  return `${prefix}${path}${tail}`;
}

/** The test file a command of `verifyCommand` names (a relative path under `tests/`). */
export const testFileOf = (command: string): string => command.slice(PREFIXES.find((p) => command.startsWith(p))!.length).split(" ")[0]!;

const TITLE_MIN = 10;
const TITLE_MAX = 120;

/**
 * The parts of a buildable story, or undefined: a clear title, a cause, one criterion and an accepted command are needed.
 * For a follow-up (the problem came back after a fix) what the earlier fix tried and how this one differs are needed too.
 */
export function buildableParts(a: Partial<Pick<FindingInvestigation, "title" | "cause" | "facts" | "where" | "outOfScope" | "reproduce" | "criteria" | "verify" | "unknowns" | "tried" | "different">>, followUp = false): BuildableParts | undefined {
  const title = (a.title ?? "").replace(/\s+/g, " ").trim();
  if (title.length < TITLE_MIN || title.length > TITLE_MAX || title.split(" ").length < 3) return undefined;
  const cause = a.cause?.trim();
  const criteria = (a.criteria ?? []).map((c) => c.trim()).filter(Boolean);
  const verify = verifyCommand(a.verify);
  if (!cause || !criteria.length || !verify) return undefined;
  const tried = a.tried?.trim();
  const different = a.different?.trim();
  if (followUp && (!tried || !different)) return undefined;
  return {
    ...(followUp && tried && different ? { tried, different } : {}),
    title,
    cause,
    facts: a.facts ?? [],
    where: a.where ?? [],
    outOfScope: a.outOfScope ?? [],
    reproduce: a.reproduce ?? [],
    criteria,
    verify,
    unknowns: a.unknowns ?? [],
  };
}

const MARK: Record<FactKind, string> = { observed: "Observed", inferred: "Inferred", unknown: "Unknown" };
const bullets = (items: string[]): string => items.map((i) => `- ${i}`).join("\n");

/** What the monitor itself knows, to put beside the agent's findings. */
export interface ShapeContext {
  /** The monitor's own observed facts (fixed text and values it checked). */
  observed: string[];
  evidence: string;
  /** Where the monitor says to look (already plain). */
  scope: string[];
  /** Steps of the template, used when the agent gave none. */
  steps: string[];
  /** The monitor's facts about the earlier stories (one plain line each); set for a story that follows one (#1360). */
  tried?: string[];
}

/** The "Tried before" part: the monitor's facts, then the agent's account of it when there is one. */
export function triedBeforeSection(lines: string[], agent?: { tried?: string; different?: string }): string[] {
  if (!lines.length) return [];
  return [
    "## Tried before",
    bullets([
      ...lines,
      ...(agent?.tried ? [`**Inferred:** ${plain(agent.tried)}`] : []),
      ...(agent?.different ? [`**This story's line:** ${plain(agent.different)}`] : []),
    ]),
  ];
}

/** The text blocks of a buildable story in order, without the hidden marker. */
export function buildableSections(p: BuildableParts, c: ShapeContext): string {
  const facts = [
    ...c.observed.map((t) => `**Observed:** ${t}`),
    `**Inferred:** ${plain(p.cause)}`,
    ...p.facts.map((f) => `**${MARK[f.kind]}:** ${plain(f.text)}`),
  ];
  const scope = [...p.where.map(plain), ...c.scope];
  const steps = p.reproduce.length ? p.reproduce.map(plain) : c.steps;
  const unknowns = [...p.unknowns.map(plain)];
  return [
    "## Context",
    bullets(facts),
    ...triedBeforeSection(c.tried ?? [], p),
    "## Evidence",
    c.evidence,
    "## Scope",
    scope.length ? bullets(scope) : "Not named.",
    "## Out of scope",
    p.outOfScope.length ? bullets(p.outOfScope.map(plain)) : "Anything that is not named under Scope.",
    "## How to see it again",
    steps.map((s, i) => `${i + 1}. ${s}`).join("\n"),
    "## Acceptance criteria",
    [...p.criteria.map(plain), "The verification command below fails before the fix and passes after it."].map((x, i) => `${i + 1}. [ ] ${x}`).join("\n"),
    "## Verification",
    fenced([p.verify]),
    "Run it offline in the repository's root folder. The monitor did not run it: the command is the agent's claim, so check that it fails before the fix.",
    "## Unknowns",
    unknowns.length ? bullets(unknowns) : "None were named.",
    "## About this story",
    "The monitor of the Foundry wrote this story. An agent that could only read looked at the finding first. Facts are marked Observed (the monitor saw them), Inferred (the agent concluded them) or Unknown. The monitor checked the text and left out names of other repositories, people, folders and keys.",
  ].join("\n\n");
}

export type TextCheck = "ok" | "unsafe" | "unavailable";

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The last check of the whole text of a bug story before it goes to GitHub. The only hidden comments allowed are the
 * monitor's own marker (the last line) and, directly before it, one cause marker (#1407). `unavailable` when the check
 * cannot run; never throws.
 */
export async function checkStoryText(story: { title: string; body: string }, fingerprint: string, names: Names, deps: CleanDeps = {}): Promise<TextCheck> {
  try {
    if (!names.complete) return "unavailable";
    const marker = markerFor(fingerprint);
    const lines = story.body.split("\n");
    const dropBlank = () => {
      while (lines.length && !lines[lines.length - 1]!.trim()) lines.pop();
    };
    dropBlank();
    if (lines.pop()?.trim() !== marker) return "unsafe";
    dropBlank();
    if (CAUSE_MARKER_LINE.test(lines[lines.length - 1]?.trim() ?? "")) lines.pop();
    const text = `${story.title}\n${lines.join("\n")}`.trimEnd();
    if (text.includes("<!--")) return "unsafe";
    const redactor = (deps.redactor ?? liveRedactor)();
    if (redactor === BLOCKED) return "unavailable";
    if (redactor.redact(text) !== text) return "unsafe";
    let scanned: string;
    try {
      scanned = await (deps.scan ?? scanText)(text);
    } catch {
      return "unavailable";
    }
    if (scanned.trimEnd() !== text) return "unsafe";
    if (LEFTOVER.some((re) => re.test(text.replace(/<url>/g, ""))) || EXTRA_PATHS.some((re) => re.test(text)) || /npm_[A-Za-z0-9]{8,}/.test(text)) return "unsafe";
    const lower = text.toLowerCase();
    const target = names.target.toLowerCase();
    for (const repo of names.repos) {
      if (!repo || repo.toLowerCase() === target) continue;
      if (new RegExp(`(?<![\\w.-])${esc(repo)}(?![\\w-])`, "i").test(text)) return "unsafe";
    }
    for (const e of names.emails) if (e && lower.includes(e.toLowerCase())) return "unsafe";
    // The whole text is checked for full names. Single words of a name are not: the fixed text has common words (a name such
    // as "Test Admin" would block "test"). Dynamic values are checked word by word where they come in (see `safeTestFile` and `cleanValues`).
    for (const u of names.users.map((x) => x.trim())) {
      if (/\s/.test(u) && lower.includes(u.toLowerCase())) return "unsafe";
    }
    return "ok";
  } catch {
    return "unavailable";
  }
}

export const NOT_BUILDABLE_TODO = "The investigation found a bug but gave no story that can be built (a clear title, a cause, acceptance criteria and a test command). Read the finding and write the story, or press Make a bug story for the standard one.";
export const NOT_DIFFERENT_TODO = "The problem came back after a fix, and the investigation named no different line: it did not say what the earlier fix tried and why it did not work, or how a new fix would differ. Read the earlier story and the finding, then write the story, or press Make a bug story for the standard one.";
export const UNSAFE_TEXT_TODO ="The text of the bug story did not pass the last check before GitHub. Read the finding, or press Make a bug story to try the standard one.";

/** The verdict that hands a finding to a person because no story could be filed. */
export function handedToPerson(f: Finding, at: string, target: string, why: "not_buildable" | "unsafe_text", followUp = false): FindingInvestigation {
  const todo = why === "unsafe_text" ? UNSAFE_TEXT_TODO : followUp ? NOT_DIFFERENT_TODO : NOT_BUILDABLE_TODO;
  return { at, for: target, episode: episodeOf(f), verdict: "person", why, todo };
}
