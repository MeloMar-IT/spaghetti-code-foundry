import { join } from "node:path";
import { z } from "zod";
import { getRepo } from "./auth/repos.js";
import { dataHome, readJsonFile, withAuthLock, writeJsonFile } from "./auth/store.js";
import { NOT_SCANNED_CHECKS, SCAN_CANCELLED } from "./sonar-run.js";

/**
 * The repositories whose daily release could not be scanned with SonarQube (#2123). One entry for each repository, from the
 * first unscanned release until a release is scanned again. An entry holds the repository, the start and a cause code of a
 * closed list. No text of the scan, no token and no address is stored: the words of the Your-turn item come from the code.
 */
export type SonarCause = "no-answer" | "timeout" | "token" | "scanner" | "other";
export const SONAR_CAUSES: readonly SonarCause[] = ["no-answer", "timeout", "token", "scanner", "other"];

export const NOTE_NO_ANSWER = "the SonarQube server does not answer";
export const NOTE_TIMED_OUT = "the SonarQube server timed out";
export const NOTE_TOKEN_REFUSED = "the SonarQube server refused the token";
export const NOTE_NO_TOKEN = "no SonarQube token is stored";

/** The reason of each cause, as one fixed sentence. */
export const CAUSE_REASON: Record<SonarCause, string> = {
  "no-answer": "the SonarQube server does not answer",
  timeout: "the SonarQube server was too slow",
  token: "the SonarQube server refused the token",
  scanner: "the scanner could not run",
  other: "the scan could not be made",
};

export const isSonarCause = (v: unknown): v is SonarCause => typeof v === "string" && (SONAR_CAUSES as readonly string[]).includes(v);

const NO_ANSWER = new Set([NOTE_NO_ANSWER, "could not connect to the server"]);
const TIMEOUT = new Set([NOTE_TIMED_OUT, "the analysis did not finish in time"]);
const TOKEN = new Set([NOTE_TOKEN_REFUSED, NOTE_NO_TOKEN, "no token is stored", "the server does not accept the token", "the token does not log in", "the token may not run analyses"]);
const SCANNER = new Set(["Docker is not available", "the scanner (sonar-scanner) is not installed", "the scanner could not be started", "the scanner ran too long and was stopped"]);
const TIMEOUT_RE = /^the server did not answer within \d{1,6} seconds$/;

/**
 * The cause of a reason the scan tool printed. The text is only compared with known sentences, never kept.
 * `undefined`: the reason is not about SonarQube (red checks, a cancel).
 */
export function sonarCauseOf(reason: string): SonarCause | undefined {
  if (reason === NOT_SCANNED_CHECKS || reason === SCAN_CANCELLED) return undefined;
  if (NO_ANSWER.has(reason) || reason.startsWith("the server status is ")) return "no-answer";
  if (TIMEOUT.has(reason) || TIMEOUT_RE.test(reason)) return "timeout";
  if (TOKEN.has(reason) || reason.startsWith("the token's user ")) return "token";
  if (SCANNER.has(reason) || reason.startsWith("the scanner failed (exit code ")) return "scanner";
  return "other";
}

export type ScanOutcome = { kind: "scanned" } | { kind: "not-scanned"; cause: SonarCause | undefined };

const SCANNED_PREFIX = "sonar: scanned — ";
const NOT_SCANNED_PREFIX = "sonar: NOT SCANNED — ";
const NOT_SCANNED_SUFFIX = "; the release goes on";
const TAIL_BYTES = 64 * 1024;
const MAX_REASON = 200;

/** The result of the scan tool, from the last recognized result line of its output. No such line: undefined. */
export function scanOutcomeOf(output: string): ScanOutcome | undefined {
  const lines = output.slice(-TAIL_BYTES).split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = (lines[i] ?? "").replace(/\r$/, "");
    if (line.startsWith(SCANNED_PREFIX)) return { kind: "scanned" };
    if (line.startsWith(NOT_SCANNED_PREFIX) && line.endsWith(NOT_SCANNED_SUFFIX)) {
      const reason = line.slice(NOT_SCANNED_PREFIX.length, line.length - NOT_SCANNED_SUFFIX.length);
      if (reason.length >= 1 && reason.length <= MAX_REASON) return { kind: "not-scanned", cause: sonarCauseOf(reason) };
    }
  }
  return undefined;
}

export interface UnscannedEntry {
  repo: string;
  since: string;
  cause: SonarCause;
}

/** The entry after a result: the new entry, `undefined` (remove it), or "same" (nothing to write). Pure. */
export function nextUnscanned(prev: UnscannedEntry | undefined, o: ScanOutcome, repo: string, now: Date): UnscannedEntry | undefined | "same" {
  if (o.kind === "scanned") return prev === undefined ? "same" : undefined;
  if (o.cause === undefined) return "same";
  const next: UnscannedEntry = { repo, since: prev?.since ?? now.toISOString(), cause: o.cause };
  return prev && prev.repo === next.repo && prev.since === next.since && prev.cause === next.cause ? "same" : next;
}

export const sonarUnscannedPath = (): string => join(dataHome(), "sonar-unscanned.json");

// not strict, and the entries are parsed one by one: a field or a cause a later version adds must not stop this one
const FileSchema = z.object({ version: z.literal(1), repos: z.record(z.string(), z.unknown()) });
type Raw = Record<string, unknown>;
const EntrySchema = z.object({ repo: z.string().max(200), since: z.string().max(40), cause: z.string().max(20) });

function entryOf(raw: unknown): UnscannedEntry | undefined {
  const p = EntrySchema.safeParse(raw);
  if (!p.success) return undefined;
  return { repo: p.data.repo, since: p.data.since, cause: isSonarCause(p.data.cause) ? p.data.cause : "other" };
}

const readRaw = (): Raw => readJsonFile(sonarUnscannedPath(), FileSchema, { version: 1 as const, repos: {} as Raw }).repos;

/** The open periods by repository id. A missing or broken file gives `{}`. Never throws. */
export function readUnscanned(): Record<string, UnscannedEntry> {
  const out: Record<string, UnscannedEntry> = {};
  try {
    for (const [id, raw] of Object.entries(readRaw())) {
      const e = entryOf(raw);
      if (e) out[id] = e;
    }
  } catch {
    return {};
  }
  return out;
}

/**
 * Opens, keeps or closes the period of one repository. A file that cannot be read is never overwritten. Never throws: a
 * problem is one fixed log line and "not-saved".
 */
export function recordScanOutcome(repoId: string, repo: string, o: ScanOutcome, now: Date, log?: (m: string) => void): "opened" | "updated" | "closed" | "unchanged" | "not-saved" {
  try {
    return withAuthLock(() => {
      let raw: Raw;
      try {
        raw = readRaw();
      } catch {
        log?.("sonar: sonar-unscanned.json unreadable, not changed");
        return "not-saved";
      }
      const prev = entryOf(raw[repoId]);
      const next = nextUnscanned(prev, o, repo.slice(0, 200), now);
      if (next === "same") return "unchanged";
      const repos: Raw = { ...raw };
      if (next === undefined) delete repos[repoId];
      else repos[repoId] = next;
      writeJsonFile(sonarUnscannedPath(), { version: 1, repos });
      return next === undefined ? "closed" : prev ? "updated" : "opened";
    });
  } catch {
    log?.("sonar: sonar-unscanned.json not saved");
    return "not-saved";
  }
}

export interface UnscannedNotice {
  key: string;
  repoId: string;
  repo: string;
  since: string;
  cause: SonarCause;
}

/** One notice for each open period. A repository that is gone is left out. Never throws. */
export function unscannedNotices(known: (id: string) => boolean = (id) => getRepo(id) !== undefined): UnscannedNotice[] {
  const out: UnscannedNotice[] = [];
  for (const [repoId, e] of Object.entries(readUnscanned())) {
    try {
      if (known(repoId)) out.push({ key: `sonar-unscanned|${repoId}`, repoId, repo: e.repo, since: e.since, cause: e.cause });
    } catch {
      // a lookup that fails leaves the notice out
    }
  }
  return out.sort((a, b) => (a.since < b.since ? -1 : a.since > b.since ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

export const unscannedTitle = (repo: string): string => `SonarQube: ${repo.slice(0, 37)} not scanned`;
