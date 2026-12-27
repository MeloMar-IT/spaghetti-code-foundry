import { createHash } from "node:crypto";

// The handshake of a rule proposal between the server and part 4, the learned review rules (#1760). Three kinds of files in
// <data folder>/send-back-rules:
//   request.json                  written by the server: the rule proposals that wait, with their repositories
//   submitted-<id>-<run>.json     written by tools/review-learn.mjs: the rule line it proposed for one of them
//   seen-<repository>.json        written by tools/review-learn.mjs at each visit: the requests it saw and the rules that reached develop
// Only kinds, ids, times and a hash of a line: never the text of a rule or a finding. Pure: the tool and the server read and write.
// A rule counts as installed only when the very line that was submitted is on develop. That it is not installed is concluded only from
// a whole look at every repository, after the wait, that saw the request: anything missing or unreadable is no answer. A look reads
// the history of develop back to the oldest request, so a line whose record could not be written earlier is found later.

export const RULES_DIR = "send-back-rules";
export const REQUEST_FILE = "request.json";
export const SUBMITTED_PREFIX = "submitted-";
export const SEEN_PREFIX = "seen-";
export const RULES_FILE_MAX = 200_000;
/** The most rules one look keeps, and the most submitted lines one proposal keeps (the newest). */
export const SEEN_RULES_MAX = 200;
export const SUBMITTED_MAX = 20;

export interface RuleAsk { id: string; repos: string[] }
/** One rule line: `ref` is a hash of its text. */
export interface RuleLine { repo: string; kind: string; ref: string }
export interface Submission extends RuleLine { id: string }
export interface InstalledRule extends RuleLine { at: string }
export interface Seen {
  repo: string;
  at: string;
  /** The requests that this visit read and that name this repository. */
  asked: string[];
  /** The history since the requests was read, and the day every rule of the section reached develop is known. */
  whole: boolean;
  /** The rules seen on develop: now, in its history since the requests, or at an earlier visit. */
  rules: { kind: string; ref: string; at: string }[];
}
export interface RuleFacts {
  submissions: Submission[];
  seen: Seen[];
  /** A file of the folder cannot be read or is not valid. */
  broken: boolean;
}

export const ruleRef = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);
export const seenFile = (repo: string): string => `${SEEN_PREFIX}${ruleRef(repo)}.json`;
/** The progress of the scan of a repository's proposal branches (#1901, `ScanState` in src/review-learn.ts). The server does not read it. */
export const scanFile = (repo: string): string => `scan-${ruleRef(repo)}.json`;
export const submittedFile = (id: string, runId: string): string => `${SUBMITTED_PREFIX}${id}-${runId}.json`;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 200;
const isTime = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v));
const listOf = <T>(v: unknown, max: number, one: (x: unknown) => T | undefined): T[] | undefined => {
  if (!Array.isArray(v) || v.length > max) return undefined;
  const out = v.map(one);
  return out.every((x) => x !== undefined) ? (out as T[]) : undefined;
};
const textOf = (v: unknown): string | undefined => (isText(v) ? v : undefined);

/** The JSON of one file of the folder; undefined when it is too big, not JSON or of another version. */
function docOf(text: string): Record<string, unknown> | undefined {
  if (text.length > RULES_FILE_MAX) return undefined;
  try {
    const doc: unknown = JSON.parse(text);
    return isObj(doc) && doc.version === 1 ? doc : undefined;
  } catch {
    return undefined;
  }
}

export const ruleFileContent = (v: object): string => `${JSON.stringify({ version: 1, ...v })}\n`;

export function parseRequest(text: string): RuleAsk[] | undefined {
  return listOf(docOf(text)?.proposals, 100, (x) => {
    const repos = isObj(x) ? listOf(x.repos, 20, textOf) : undefined;
    // the id is part of a file name
    return isObj(x) && typeof x.id === "string" && /^[a-z]{1,20}-\d{4}-\d{2}-\d{2}$/.test(x.id) && repos ? { id: x.id, repos } : undefined;
  });
}

export function parseSubmission(text: string): Submission | undefined {
  const d = docOf(text);
  return d && isText(d.id) && isText(d.repo) && isText(d.kind) && isText(d.ref) ? { id: d.id, repo: d.repo, kind: d.kind, ref: d.ref } : undefined;
}

export function parseSeen(text: string): Seen | undefined {
  const d = docOf(text);
  if (!d || !isText(d.repo) || !isTime(d.at) || typeof d.whole !== "boolean") return undefined;
  const asked = listOf(d.asked, 100, textOf);
  const rules = listOf(d.rules, SEEN_RULES_MAX, (r) => (isObj(r) && isText(r.kind) && isText(r.ref) && isTime(r.at) ? { kind: r.kind, ref: r.ref, at: r.at } : undefined));
  return asked && rules ? { repo: d.repo, at: d.at, asked, whole: d.whole, rules } : undefined;
}

/** The rules of an earlier look and of this one, one per line with the earliest day, the newest `SEEN_RULES_MAX`. */
export function mergeRules(before: Seen["rules"], now: Seen["rules"]): Seen["rules"] {
  const out = new Map<string, Seen["rules"][number]>();
  for (const r of [...before, ...now]) {
    const key = `${r.kind}|${r.ref}`;
    const old = out.get(key);
    if (!old || Date.parse(r.at) < Date.parse(old.at)) out.set(key, r);
  }
  return [...out.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).slice(-SEEN_RULES_MAX);
}

export interface RuleLookup {
  /** The submitted lines of the proposal, those known before and those found now. */
  submitted: RuleLine[];
  /** The earliest of them that is on develop since the proposal. */
  rule?: InstalledRule;
  /** Every repository was looked at whole after the wait, and no rule of this proposal is there. */
  absent: boolean;
}

const same = (a: RuleLine, b: RuleLine): boolean => a.repo === b.repo && a.kind === b.kind && a.ref === b.ref;

export function lookupRule(p: { id: string; at: string; repos?: string[]; submitted?: RuleLine[] }, facts: RuleFacts, waitDays: number): RuleLookup {
  const from = Date.parse(p.at);
  const repos = p.repos ?? [];
  let submitted = [...(p.submitted ?? [])];
  for (const s of facts.submissions) {
    if (s.id !== p.id || !repos.includes(s.repo)) continue;
    const line = { repo: s.repo, kind: s.kind, ref: s.ref };
    if (!submitted.some((x) => same(x, line))) submitted.push(line);
  }
  submitted = submitted.slice(-SUBMITTED_MAX);
  let rule: InstalledRule | undefined;
  // a line of a submitted kind that is on develop with another text: it may be the submitted one, changed before the merge
  let changed = false;
  for (const seen of facts.seen) {
    for (const r of seen.rules) {
      if (Date.parse(r.at) < from) continue;
      const line = { repo: seen.repo, kind: r.kind, ref: r.ref };
      if (submitted.some((x) => same(x, line))) {
        if (!rule || Date.parse(r.at) < Date.parse(rule.at)) rule = { ...line, at: new Date(r.at).toISOString() };
      } else if (submitted.some((x) => x.repo === line.repo && x.kind === line.kind)) changed = true;
    }
  }
  const after = from + waitDays * 86_400_000;
  const looked = (repo: string): boolean => facts.seen.some((s) => s.repo === repo && s.whole && s.asked.includes(p.id) && Date.parse(s.at) >= after);
  const absent = rule === undefined && !changed && !facts.broken && repos.length > 0 && repos.every(looked);
  return { submitted, ...(rule ? { rule } : {}), absent };
}
