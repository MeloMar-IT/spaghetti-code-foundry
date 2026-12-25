import { join } from "node:path";
import { z } from "zod";
import { githubNameOf, RepoError } from "../auth/repo-url.js";
import { isLocalRepoName, localRepoName } from "../auth/local-name.js";
import { dataHome, readJsonFile, withAuthLock, writeJsonFile } from "../auth/store.js";

/**
 * Standing decisions for style findings (#1758): per repository, the style rules whose static-check findings the owner accepts
 * without a fix, each for a limited time. The rules come only from the fixed catalogue below (pure layout rules), so a security,
 * failing-test or data finding can never be put on the list. tools/standing-decisions.mjs reads the list from
 * $FACTORY_STANDING_DECISIONS (see `standingDecisionsEnv`); nothing else reads the file.
 */
export const DEFAULT_DAYS = 14;
export const MAX_DAYS = 30;
export const MAX_DECISIONS = 50;
const DAY_MS = 86_400_000;

const ESLINT_LAYOUT = [
  "array-bracket-newline", "array-bracket-spacing", "array-element-newline", "arrow-parens", "arrow-spacing", "block-spacing", "brace-style",
  "comma-dangle", "comma-spacing", "comma-style", "computed-property-spacing", "dot-location", "eol-last", "func-call-spacing",
  "function-call-argument-newline", "function-paren-newline", "generator-star-spacing", "implicit-arrow-linebreak", "indent", "jsx-quotes",
  "key-spacing", "keyword-spacing", "linebreak-style", "lines-around-comment", "lines-between-class-members", "max-len",
  "max-statements-per-line", "multiline-ternary", "new-parens", "newline-per-chained-call", "no-extra-semi", "no-floating-decimal",
  "no-mixed-spaces-and-tabs", "no-multi-spaces", "no-multiple-empty-lines", "no-tabs", "no-trailing-spaces", "no-whitespace-before-property",
  "nonblock-statement-body-position", "object-curly-newline", "object-curly-spacing", "object-property-newline", "one-var-declaration-per-line",
  "operator-linebreak", "padded-blocks", "padding-line-between-statements", "quote-props", "quotes", "rest-spread-spacing", "semi",
  "semi-spacing", "semi-style", "space-before-blocks", "space-before-function-paren", "space-in-parens", "space-infix-ops", "space-unary-ops",
  "spaced-comment", "switch-colon-spacing", "template-curly-spacing", "template-tag-spacing", "wrap-iife", "wrap-regex", "yield-star-spacing",
] as const;

const range = (letter: string, from: number, to: number): string[] => Array.from({ length: to - from + 1 }, (_, i) => `${letter}${from + i}`);
const PYTHON_FORMAT = [
  "E101", ...range("E", 111, 117), ...range("E", 121, 129), "E131", "E133", "E201", "E202", "E203", "E211", ...range("E", 221, 228), "E231",
  "E241", "E242", "E251", "E252", "E261", "E262", "E265", "E266", ...range("E", 271, 275), ...range("E", 301, 306), "E501", "W191", "W291",
  "W292", "W293", "W391", "I001", "Q000", "Q001", "Q002", "Q003", "COM812",
];

/** The rules that may be accepted: `eslint:<name>`, `eslint:@stylistic/<name>`, `eslint:prettier/prettier` and `python:<code>`. */
export const STYLE_RULES: ReadonlySet<string> = new Set([
  ...ESLINT_LAYOUT.flatMap((n) => [`eslint:${n}`, `eslint:@stylistic/${n}`]),
  "eslint:prettier/prettier",
  ...PYTHON_FORMAT.map((c) => `python:${c}`),
]);

export interface StandingDecision {
  rule: string;
  /** ISO time the decision ends. */
  until: string;
  /** ISO time the decision was made; the identity of the decision (a renewal keeps it). */
  at: string;
}

export type RefusedKind = "a failing test" | "a security finding" | "a data finding";

// `chain` as a word only: `newline-per-chained-call` is a layout rule
const TEST_RE = /test|coverage|(?:^|[^a-z])chain(?:[^a-z]|$)/;
const SECURITY_RE = /secur|secret|vuln|cve|crypt|auth|xss|inject|eval|deps|licen/;
const DATA_RE = /data|migrat|schema|privacy|pii|sql/;

/** What kind of finding an id names when it is one that can never be accepted. */
export function refusedKind(rule: string): RefusedKind | undefined {
  const id = rule.toLowerCase();
  if (/^python:s\d/.test(id) || SECURITY_RE.test(id)) return "a security finding";
  if (TEST_RE.test(id)) return "a failing test";
  if (DATA_RE.test(id)) return "a data finding";
  return undefined;
}

/** The form the catalogue uses: ESLint ids in lower case, Python codes in upper case. */
function normalRule(rule: string): string {
  const id = rule.trim();
  if (id.toLowerCase().startsWith("python:")) return `python:${id.slice(7).toUpperCase()}`;
  return id.toLowerCase();
}

const bad = (message: string): RepoError => new RepoError("bad-settings", message);

/** Checks the PUT body `{ rules: [{ rule, days? }] }` and gives the new list. Throws RepoError("bad-settings", …). */
export function checkStandingInput(body: unknown, current: readonly StandingDecision[], now: Date): StandingDecision[] {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw bad("the body is { rules: [{ rule, days? }] }");
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== "rules") throw bad("the body takes `rules` only");
  const rules = (body as { rules: unknown }).rules;
  if (!Array.isArray(rules)) throw bad("rules is a list");
  if (rules.length > MAX_DECISIONS) throw bad(`at most ${MAX_DECISIONS} rules`);
  const known = new Map(current.map((d) => [d.rule, d]));
  const seen = new Set<string>();
  const out: StandingDecision[] = [];
  for (const entry of rules as unknown[]) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw bad("each rule is { rule, days? }");
    if (Object.keys(entry).some((k) => k !== "rule" && k !== "days")) throw bad("a rule takes `rule` and `days` only");
    const { rule: raw, days } = entry as { rule?: unknown; days?: unknown };
    if (typeof raw !== "string" || !raw.trim() || raw.length > 120) throw bad("rule is a rule id of the catalogue");
    const rule = normalRule(raw);
    if (!STYLE_RULES.has(rule)) {
      const kind = refusedKind(rule);
      throw bad(kind ? `${kind} can never be accepted (${rule})` : `${rule} is not a style rule of the catalogue`);
    }
    if (seen.has(rule)) throw bad(`${rule} is listed twice`);
    seen.add(rule);
    if (days !== undefined && (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > MAX_DAYS)) throw bad(`days is a whole number from 1 to ${MAX_DAYS}`);
    const old = known.get(rule);
    if (old && days === undefined) {
      out.push({ ...old });
      continue;
    }
    out.push({ rule, until: new Date(now.getTime() + (days ?? DEFAULT_DAYS) * DAY_MS).toISOString(), at: old?.at ?? now.toISOString() });
  }
  return out.sort((a, b) => (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0));
}

/** The key of a repository: its lower-case GitHub `owner/name`, or the `local:` name of a local one. */
export function standingKeyOf(rec: { id: string; url: string; method?: string }): string | undefined {
  if (rec.method === "local") return localRepoName(rec);
  return githubNameOf(rec.url)?.toLowerCase();
}

/** The key of the name a run knows (`github_repo`). */
export function standingKeyOfName(name: string | undefined): string | undefined {
  const n = (name ?? "").trim().toLowerCase();
  if (isLocalRepoName(n)) return n;
  return githubNameOf(`https://github.com/${n}`)?.toLowerCase();
}

export const standingDecisionsPath = (): string => join(dataHome(), "standing-decisions.json");

const DecisionSchema = z.object({ rule: z.string().min(1).max(120), until: z.string().min(1).max(40), at: z.string().min(1).max(40) });
// not strict: a field a later version adds must not stop this one
const FileSchema = z.object({ version: z.literal(1), repos: z.record(z.string().max(200), z.array(DecisionSchema).max(MAX_DECISIONS)) });

/** The decisions of one repository. Throws StoreError when the file is broken. */
export function readStandingDecisions(key: string): StandingDecision[] {
  const file = readJsonFile(standingDecisionsPath(), FileSchema, { version: 1 as const, repos: {} });
  return Object.hasOwn(file.repos, key) ? (file.repos[key] ?? []) : [];
}

/** Replaces the list of one repository (an empty list removes the key). Takes the lock itself; throws when the file is broken. */
export function writeStandingDecisions(key: string, list: StandingDecision[]): void {
  withAuthLock(() => {
    const file = readJsonFile(standingDecisionsPath(), FileSchema, { version: 1 as const, repos: {} });
    const repos = { ...file.repos };
    if (list.length) repos[key] = list;
    else delete repos[key];
    writeJsonFile(standingDecisionsPath(), { ...file, version: 1, repos });
  });
}

const dayOf = (iso: string): string => iso.slice(0, 10);

/** The line of the audit log. */
export function standingAuditDetail(list: readonly StandingDecision[]): string {
  return list.length ? `standing decisions: ${list.map((d) => `${d.rule} until ${dayOf(d.until)}`).join(", ")}` : "standing decisions: cleared";
}

const active = (d: StandingDecision, now: Date): boolean => {
  const t = Date.parse(d.until);
  return Number.isFinite(t) && t > now.getTime();
};

/**
 * `FACTORY_STANDING_DECISIONS` of a run: a JSON list of the active and the ended decisions of its repository as `{ rule, until, at, active }`.
 * "" when there are none, the repository is unknown or the file cannot be read (fail closed: nothing is accepted).
 */
export function standingDecisionsEnv(githubRepo: string | undefined, now: Date = new Date(), read: (key: string) => StandingDecision[] = readStandingDecisions): string {
  try {
    const key = standingKeyOfName(githubRepo);
    if (!key) return "";
    const list = read(key);
    if (!list.length) return "";
    // `at` is the identity of the decision (the follow-up story's marker); a renewal keeps it.
    return JSON.stringify(list.map((d) => ({ rule: d.rule, until: d.until, at: d.at, active: active(d, now) })));
  } catch {
    return "";
  }
}

/** The answer of the routes. */
export function standingView(key: string, list: readonly StandingDecision[], now: Date) {
  return {
    repository: key,
    rules: list.map((d) => ({ rule: d.rule, until: d.until, at: d.at, active: active(d, now) })),
    catalogue: [...STYLE_RULES].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    defaultDays: DEFAULT_DAYS,
    maxDays: MAX_DAYS,
  };
}
