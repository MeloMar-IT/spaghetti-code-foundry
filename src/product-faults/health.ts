// Health checks of a product (#1800): the schema of one check and the rules that decide, with no I/O.
import { z } from "zod";
import { isConnectorUrl } from "../connectors/schema.js";

export const MAX_HEALTH_CHECKS = 10;
/** Failed checks in a row that open a fault. */
export const FAILS_TO_OPEN = 2;
export const MAX_REDIRECTS = 3;

export const HealthCheckSchema = z
  .object({
    url: z.string().refine(isConnectorUrl, "must be an https address (plain http only for this computer) without user, password, ? or #"),
    expected_status: z.number().int().min(100).max(599).default(200),
    interval_seconds: z.number().int().min(60).max(86_400).default(300),
    timeout_seconds: z.number().int().min(1).max(60).default(10),
  })
  .strict();

export const HealthCheckListSchema = z
  .array(HealthCheckSchema)
  .max(MAX_HEALTH_CHECKS, `at most ${MAX_HEALTH_CHECKS} health checks`)
  .refine((l) => new Set(l.map((c) => c.url)).size === l.length, "names the same address twice");

export type HealthCheck = z.infer<typeof HealthCheckSchema>;

/** What one call to a health address came to. The body of an answer is never part of it. */
export type ProbeResult =
  | { kind: "status"; status: number }
  | { kind: "timeout" }
  | { kind: "error"; code: string }
  | { kind: "redirect-away" }
  | { kind: "too-many-redirects" };

const CODE_RE = /^[A-Z_]{1,40}$/;

/** Passes when the final status is the expected one. The reason of a failure is a fixed sentence (a code only when it has the shape of one). */
export function judgeProbe(r: ProbeResult, expected: number, timeoutS: number): { ok: true } | { ok: false; reason: string } {
  switch (r.kind) {
    case "status":
      return r.status === expected ? { ok: true } : { ok: false, reason: `expected status ${expected}, got ${r.status}` };
    case "timeout":
      return { ok: false, reason: `no answer within ${timeoutS} s` };
    case "error":
      return { ok: false, reason: `could not connect (${CODE_RE.test(r.code) ? r.code : "error"})` };
    case "redirect-away":
      return { ok: false, reason: "redirected to another host" };
    case "too-many-redirects":
      return { ok: false, reason: "too many redirects" };
    default: {
      const never: never = r;
      return never;
    }
  }
}

/**
 * What to do with an answer: follow a redirect (same host and port, a usable address, no step down from https to http),
 * stop (anything else a redirect points to, also one that is not an address), or none (not a redirect).
 */
export function redirectStep(from: URL, status: number, location: string | undefined): { follow: URL } | { stop: "redirect-away" } | undefined {
  if (status < 300 || status > 399 || status === 304 || location === undefined || location === "") return undefined;
  if (location.length > 2048 || !URL.canParse(location, from)) return { stop: "redirect-away" };
  const to = new URL(location, from);
  const down = from.protocol === "https:" && to.protocol !== "https:";
  if (to.host !== from.host || down || !isConnectorUrl(to.href)) return { stop: "redirect-away" };
  return { follow: to };
}

export interface CheckTrack {
  /** Failed checks in a row. */
  fails: number;
  /** True: a fault is open for it; false: none is; undefined: not known (after a start). */
  open: boolean | undefined;
  /** When it was last started. */
  lastRun?: number;
  /** A fault that must be opened but could not be written yet. It is written again before anything else, whatever the next result is. */
  pending?: { reason: string; /** When it became owed (ISO time): a stored fault seen at or after it already holds this transition. */ at: string };
}

/** The streak after one check, and what to write: `open` at the second failure in a row, `recover` at a pass unless the fault is known to be none. */
export function nextTrack(t: CheckTrack, ok: boolean): { track: CheckTrack; action: "open" | "recover" | "none" } {
  const keep = { ...(t.lastRun === undefined ? {} : { lastRun: t.lastRun }), ...(t.pending ? { pending: t.pending } : {}) };
  if (ok) return { track: { fails: 0, open: false, ...keep }, action: t.open === false ? "none" : "recover" };
  const fails = t.fails + 1;
  if (fails >= FAILS_TO_OPEN && t.open !== true) return { track: { fails, open: true, ...keep }, action: "open" };
  return { track: { fails, open: t.open, ...keep }, action: "none" };
}

export function isDue(lastRun: number | undefined, now: number, intervalMs: number): boolean {
  return lastRun === undefined || now - lastRun >= intervalMs;
}

interface WatcherLike {
  github_repo: string;
  enabled?: boolean | undefined;
  source?: string | undefined;
}

/**
 * True when the repository has a watcher (other than the monitor) and every one of them is switched off or waits because its
 * owner is blocked. A repository without a watcher is not paused.
 */
export function repoChecksPaused(
  repo: string,
  watchers: readonly WatcherLike[],
  blocked: readonly { github_repo: string; enabled?: boolean | undefined; paused?: true | undefined; source?: string | undefined }[],
): boolean {
  const want = repo.toLowerCase();
  const mine = (w: { github_repo: string; source?: string | undefined }) => w.source !== "monitor" && w.github_repo.toLowerCase() === want;
  const states = [...watchers.filter(mine).map((w) => w.enabled === false), ...blocked.filter(mine).map((w) => w.enabled === false || w.paused === true)];
  return states.length > 0 && states.every((s) => s);
}

/** Every check of every repository, by repository name, then in the order of the list. */
export function healthChecksOf(ps: { repositories: Record<string, { health?: HealthCheck[] | undefined }> }): { repo: string; index: number; check: HealthCheck }[] {
  return Object.keys(ps.repositories)
    .sort((a, b) => a.localeCompare(b))
    .flatMap((repo) => (ps.repositories[repo]?.health ?? []).map((check, index) => ({ repo, index, check })));
}
