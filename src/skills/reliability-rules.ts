import { confidenceOf } from "./candidate-rules.js";
import { CATALOGUE_SCORING } from "./catalogue-rules.js";
import { SKILL_REQUEST_LIMITS, type SkillRequest } from "./request.js";

// Which work is risky enough for the reliability checklist. Fixed words and folder names, no model.
// Pure. Only fixed labels leave this file, never task text.

export const RELIABILITY_SKILL = "reliability-checklist";
export const RELIABILITY_CAPABILITY = "reliability-review";

export const RISKY_TERMS: readonly { label: string; pattern: RegExp }[] = [
  { label: "timeout", pattern: /\b(?:time[- ]?outs?|timed[- ]out|times out)\b/i },
  { label: "retry", pattern: /\b(?:retry|retries|retried|retrying)\b/i },
  { label: "restart", pattern: /\b(?:restart(?:s|ed|ing)?|resum(?:e|es|ed|ing)|crash(?:es|ed|ing)?)\b/i },
  { label: "idempotency", pattern: /\b(?:idempoten(?:t|ce|cy|tly)|duplicates?|duplicated)\b/i },
  { label: "partial failure", pattern: /\b(?:partial(?:ly)?[- ](?:failure|failed|fails?|writes?|written)|half[- ](?:done|written|a file))\b/i },
  { label: "full disk", pattern: /\b(?:full[- ]disk|disk[- ](?:is[- ])?full|ENOSPC)\b/i },
  { label: "busy machine", pattern: /\b(?:busy[- ](?:machine|host|server)|under (?:heavy )?load|overload(?:ed)?)\b/i },
  { label: "upgrade", pattern: /\b(?:upgrad(?:e|es|ed|ing)|rollbacks?|roll(?:ed)? back|migrat(?:e|es|ed|ing|ion|ions))\b/i },
  { label: "concurrency", pattern: /\b(?:locks?|locked|locking|race conditions?|concurrency|concurrent(?:ly)?)\b/i },
  { label: "health check", pattern: /\b(?:health[- ]?checks?|health[- ]probes?|probes?)\b/i },
];

export const RISKY_SEGMENTS: ReadonlySet<string> = new Set([
  "engine", "runner", "queue", "scheduler", "worker", "workers", "job", "jobs", "state", "store", "storage", "persistence",
  "db", "database", "migration", "migrations", "lock", "locks", "retry", "resume", "restart", "backup", "restore",
  "deploy", "release", "watcher", "watchers", "health", "outbox",
]);

export const RISKY_WEIGHTS = { term: 20, path: 30 } as const;

export interface RiskySignal { name: string; score: number; confidence: string; count: number; path: string }

const PATH_TOKEN = /(?<![A-Za-z0-9_.@-])[A-Za-z0-9_.@-]*(?:\/[A-Za-z0-9_.@-]+)+\/?/g;
const MAX_TOKENS = 200;
const MAX_TOKEN_CHARS = 200;

/** The risky folder or file names in one path: lower-case, without the file extension. */
function riskySegments(path: string): string[] {
  const parts = path.toLowerCase().split("/").filter(Boolean);
  return parts.map((p) => p.replace(/(?<!\.)\.+$/, "").replace(/\.[a-z0-9]+$/, "")).filter((p) => RISKY_SEGMENTS.has(p));
}

/** `[]`, or one signal named by the reliability capability. `modules` are repository folders or files the work touches. */
export function riskySignals(task: string, modules: readonly string[] | undefined): RiskySignal[] {
  const text = task.slice(0, CATALOGUE_SCORING.taskChars);
  const terms = RISKY_TERMS.filter((t) => t.pattern.test(text)).map((t) => t.label);
  // A URL is not a path of the repository.
  const tokens = (text.replace(/\bhttps?:\/\/\S+/gi, " ").match(PATH_TOKEN) ?? []).slice(0, MAX_TOKENS);
  const paths = [...tokens, ...(modules ?? []).slice(0, MAX_TOKENS)].filter((p) => p.length <= MAX_TOKEN_CHARS);
  const segments = [...new Set(paths.flatMap(riskySegments))];
  const count = terms.length + segments.length;
  if (count === 0) return [];
  const score = Math.min(100, RISKY_WEIGHTS.term * terms.length + RISKY_WEIGHTS.path * segments.length);
  const path = terms[0] ?? `path: ${segments[0]}`;
  return [{ name: RELIABILITY_CAPABILITY, score, confidence: confidenceOf(score), count, path }];
}

/** The evidence an automatically added checklist entry carries (no task text). */
export const RELIABILITY_EVIDENCE = `catalogue:${RELIABILITY_CAPABILITY}`;
const RELIABILITY_REASON = "The story touches risky work.";

/** The checklist entry the Foundry adds itself (not one the planner asked for). */
export function isDerivedReliability(s: { id: string; evidence: readonly string[] }): boolean {
  return s.id === RELIABILITY_SKILL && s.evidence.length === 1 && s.evidence[0] === RELIABILITY_EVIDENCE;
}

/** Is the story risky, judged by its text, the plan's "AREAS:" line and the `path:` evidence of the request. */
export function isRiskyStory(story: string, planOutput: string, request: SkillRequest): boolean {
  const areas = /^AREAS:(.*)$/m.exec(planOutput)?.[1] ?? "";
  const paths = [
    ...areas.split(",").map((a) => a.trim()),
    ...request.skills.flatMap((s) => s.evidence.filter((e) => e.startsWith("path:")).map((e) => e.slice("path:".length))),
  ];
  return riskySignals(story, paths).length > 0;
}

/** The request with the checklist entry added; unchanged when it is there already or the request is full. */
export function withReliabilityEntry(request: SkillRequest): SkillRequest {
  if (request.skills.some((s) => s.id === RELIABILITY_SKILL) || request.skills.length >= SKILL_REQUEST_LIMITS.skills) return request;
  return { ...request, skills: [...request.skills, { id: RELIABILITY_SKILL, reason: RELIABILITY_REASON, evidence: [RELIABILITY_EVIDENCE] }] };
}

/** The request with the checklist entry for a risky story whose plan did not ask for it. Undefined: nothing to add. */
export function withReliabilityRequest(request: SkillRequest, story: string, planOutput: string): SkillRequest | undefined {
  if (request.skills.some((s) => s.id === RELIABILITY_SKILL)) return undefined;
  return isRiskyStory(story, planOutput, request) ? withReliabilityEntry(request) : undefined;
}
