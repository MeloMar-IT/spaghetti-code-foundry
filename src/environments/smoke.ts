import { isIP } from "node:net";
import { blockedAddress } from "../engine/egress.js";
import { probeOnce, type ProbeOnce } from "../product-faults/probe.js";

/**
 * The check of a running app (#1933): the address policy, the URLs, the path requests and the verdict. No state, no files.
 * Every reason is a fixed sentence: text from the app, `gh` or GitHub is never passed on. Only the address policy limits where a
 * request goes; a DNS name that points at a private address is not resolved here (a residual risk that a person accepted).
 */

export const PATH_MS = 15_000;
export const MAX_PATHS = 10;
export const MAX_ADDRESS = 500;
const MAX_URL = 1000;

export const NOT_HTTPS = "the address is not checked: only https:// addresses (and http:// on 127.0.0.1) are requested";
export const HAS_LOGIN = "the address is not checked: it holds a user name or password";
export const PRIVATE_HOST = "the address is not checked: its host is a private, loopback or link-local address";
export const BAD_ADDRESS = "the address is not checked: it is not a usable web address";
export const NO_ADDRESS = "the deployment has no address, so the running app was not checked";
export const NOT_SERVED = "the environment does not serve this commit now, so the running app was not checked";
export const INTERRUPTED_CHECK = "the check was interrupted by a restart; it is not repeated";
export const WORKFLOW_INTERRUPTED = "the smoke workflow start was interrupted by a restart; it is not started again";
export const WORKFLOW_HELD = "the smoke workflow was not started: the server is paused or stopping";
export const WORKFLOW_NOT_SAVED = "the smoke workflow was not started: its start could not be saved";
export const SMOKE_NO_RUN = "GitHub did not say which smoke run was started; check the Actions page of the repository";
export const ARTIFACTS_FAILED = "the artifacts of the smoke run could not be read from GitHub";
export const TOO_LONG = "the smoke run is no longer followed after 2 hours; check the Actions page of the repository";

export interface PathResult {
  path: string;
  url: string;
  status?: number;
  ms: number;
  error?: "timeout" | "failed";
}

export type WorkflowState = "starting" | "queued" | "running" | "succeeded" | "failed" | "unknown";

export type AddressCheck = { ok: true; url: URL } | { ok: false; reason: string };

/** May this address be requested? https; http only to 127.0.0.1; no user name or password; no literal private, loopback or link-local host. */
export function checkAddress(raw: string): AddressCheck {
  if (typeof raw !== "string" || raw.length > MAX_ADDRESS || !URL.canParse(raw)) return { ok: false, reason: BAD_ADDRESS };
  const url = new URL(raw);
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (url.protocol !== "https:" && !(url.protocol === "http:" && host === "127.0.0.1")) return { ok: false, reason: NOT_HTTPS };
  if (url.username !== "" || url.password !== "") return { ok: false, reason: HAS_LOGIN };
  if (host === "localhost" || host.endsWith(".localhost")) return { ok: false, reason: PRIVATE_HOST };
  if (isIP(host) !== 0 && host !== "127.0.0.1" && blockedAddress(host)) return { ok: false, reason: PRIVATE_HOST };
  if (url.href.length > MAX_ADDRESS) return { ok: false, reason: BAD_ADDRESS };
  return { ok: true, url };
}

export interface SmokeUrl {
  path: string;
  url: string;
}

/** The base address first, then the first 10 distinct paths. `skipped` counts the distinct paths left out. */
export function smokeUrls(base: URL, paths: readonly string[]): { urls: SmokeUrl[]; skipped: number } {
  const urls: SmokeUrl[] = [{ path: `${base.pathname}${base.search}`.slice(0, MAX_ADDRESS), url: base.href }];
  const seen = new Set<string>();
  let skipped = 0;
  for (const p of paths) {
    if (seen.has(p)) continue;
    seen.add(p);
    if (urls.length - 1 >= MAX_PATHS) {
      skipped++;
      continue;
    }
    // the path is joined to the origin as text, so `//host` stays a path of this host
    const joined = URL.canParse(base.origin + p) ? new URL(base.origin + p) : undefined;
    if (!joined || joined.origin !== base.origin || joined.href.length > MAX_URL || p.length > MAX_ADDRESS) {
      skipped++;
      continue;
    }
    urls.push({ path: p, url: joined.href });
  }
  return { urls, skipped };
}

/**
 * One request after another: GET, no redirect followed, a time limit, the body unread. A stop signal that has fired ends the loop.
 * Never throws.
 */
export async function runPathChecks(urls: readonly SmokeUrl[], o: { timeoutMs?: number; probe?: ProbeOnce; signal?: AbortSignal } = {}): Promise<PathResult[]> {
  const probe = o.probe ?? probeOnce;
  const timeoutMs = o.timeoutMs ?? PATH_MS;
  const out: PathResult[] = [];
  for (const u of urls) {
    if (o.signal?.aborted) break;
    const t0 = performance.now();
    let res: PathResult;
    try {
      const { result } = await probe(new URL(u.url), timeoutMs, o.signal);
      const ms = Math.max(0, Math.round(performance.now() - t0));
      if (result.kind === "status" && Number.isSafeInteger(result.status) && result.status >= 100 && result.status <= 599) res = { path: u.path, url: u.url, status: result.status, ms };
      else res = { path: u.path, url: u.url, ms, error: result.kind === "timeout" ? "timeout" : "failed" };
    } catch {
      res = { path: u.path, url: u.url, ms: Math.max(0, Math.round(performance.now() - t0)), error: "failed" };
    }
    out.push(res);
  }
  return out;
}

export const passedStatus = (status: number | undefined): boolean => status !== undefined && status >= 200 && status <= 399;

export interface Verdict {
  state: "passed" | "failed" | "running" | "unknown";
  failing?: string;
  reason?: string;
}

/** The verdict, by the first rule that applies: a failed path, a failed workflow, an open workflow, an unknown workflow, a held start, else passed. */
export function judge(paths: readonly PathResult[], workflow?: { file: string; state: WorkflowState; reason?: string }, held?: string): Verdict {
  const bad = paths.find((p) => !passedStatus(p.status));
  if (bad) return { state: "failed", failing: bad.path };
  if (workflow?.state === "failed") return { state: "failed", failing: workflow.file };
  if (workflow && (workflow.state === "starting" || workflow.state === "queued" || workflow.state === "running")) return { state: "running" };
  if (workflow?.state === "unknown") return { state: "unknown", ...(workflow.reason ? { reason: workflow.reason } : {}) };
  if (held) return { state: "unknown", reason: held };
  return { state: "passed" };
}
