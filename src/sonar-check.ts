import { isSonarUrl } from "./config.js";
import { appBase } from "./public-url.js";

/**
 * The SonarQube connection check (#1323). It asks the server for its status and for the user of the stored token, and runs
 * no scan. It never follows a redirect, and every answer is fixed text: nothing the server says, and neither the token nor
 * the address, reaches a message. It does not know the Keychain; the caller gives the token.
 */
export const SONAR_CHECK_TIMEOUT_MS = 10_000;
export const SONAR_CHECK_MAX_BYTES = 1_048_576;

export type SonarCheckState = "reachable" | "wrong-token" | "missing-rights" | "unreachable";
export interface SonarCheck {
  state: SonarCheckState;
  message: string;
  version?: string;
  missing?: string[];
}
export type SonarFetch = (
  url: string,
  init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string; redirect: "manual"; signal: AbortSignal },
) => Promise<Response>;
export interface SonarCheckOptions {
  timeoutMs?: number;
  fetch?: SonarFetch;
}

type Why = "refused" | "timeout" | "redirect" | "http" | "not-json" | "too-large";
export type SonarGot = { ok: true; data: unknown } | { ok: false; why: Why; status?: number };

export const NOT_SONAR = "the answer is not SonarQube's";
const VERSION_RE = /^[\w.-]{1,40}$/;
const STATUS_RE = /^[A-Z_]{1,40}$/;

/** A version of plain characters; undefined for anything else. */
export function cleanVersion(v: unknown): string | undefined {
  return typeof v === "string" && VERSION_RE.test(v) ? v : undefined;
}

/** A status word of capital letters; undefined for anything else. */
export function cleanStatus(v: unknown): string | undefined {
  return typeof v === "string" && STATUS_RE.test(v) ? v : undefined;
}

export const isSonarObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Reads at most `max` bytes. Returns undefined when the answer is bigger. */
async function readCapped(res: Response, max: number): Promise<string | undefined> {
  const declared = Number.parseInt(res.headers.get("content-length") ?? "", 10);
  if (!Number.isNaN(declared) && declared > max) {
    await res.body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** One call (GET or POST) with the same rules for both: no redirect, a size cap, the caller's signal. */
export async function sonarCall(
  doFetch: SonarFetch,
  url: string,
  req: { method: "GET" | "POST"; headers: Record<string, string>; body?: string },
  signal: AbortSignal,
): Promise<SonarGot> {
  let res: Response;
  try {
    res = await doFetch(url, { method: req.method, headers: req.headers, ...(req.body === undefined ? {} : { body: req.body }), redirect: "manual", signal });
  } catch {
    return { ok: false, why: signal.aborted ? "timeout" : "refused" };
  }
  if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
    await res.body?.cancel().catch(() => undefined);
    return { ok: false, why: "redirect", status: res.status };
  }
  if (res.status < 200 || res.status > 299) {
    await res.body?.cancel().catch(() => undefined);
    return { ok: false, why: "http", status: res.status };
  }
  let text: string | undefined;
  try {
    text = await readCapped(res, SONAR_CHECK_MAX_BYTES);
  } catch {
    return { ok: false, why: signal.aborted ? "timeout" : "refused" };
  }
  if (text === undefined) return { ok: false, why: "too-large" };
  try {
    return { ok: true, data: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, why: "not-json" };
  }
}

export function sonarWhyMessage(g: Extract<SonarGot, { ok: false }>, timeoutMs: number): string {
  switch (g.why) {
    case "refused":
      return "could not connect to the server";
    case "timeout":
      return `the server did not answer within ${Math.max(1, Math.ceil(timeoutMs / 1000))} seconds`;
    case "redirect":
      return "the server sends the call on to another address (a redirect); it was not followed";
    case "http":
      return `the server answered HTTP ${g.status ?? 0}`;
    case "not-json":
    case "too-large":
      return NOT_SONAR;
    default: {
      const never: never = g.why;
      return never;
    }
  }
}

const RIGHTS: readonly { key: string; name: string }[] = [
  { key: "scan", name: "Execute Analysis" },
  { key: "provisioning", name: "Create Projects" },
];

/** Checks the server and the token. Never throws and never runs a scan. */
export async function checkSonar(url: string, token: string | undefined, opts: SonarCheckOptions = {}): Promise<SonarCheck> {
  const base = appBase(url);
  if (!base || !isSonarUrl(base)) return { state: "unreachable", message: "the SonarQube server address is not valid" };
  const timeoutMs = opts.timeoutMs ?? SONAR_CHECK_TIMEOUT_MS;
  const doFetch: SonarFetch = opts.fetch ?? ((u, init) => fetch(u, init));
  const signal = AbortSignal.timeout(timeoutMs);

  const status = await sonarCall(doFetch, `${base}/api/system/status`, { method: "GET", headers: { accept: "application/json" } }, signal);
  if (!status.ok) return { state: "unreachable", message: sonarWhyMessage(status, timeoutMs) };
  if (!isSonarObject(status.data)) return { state: "unreachable", message: NOT_SONAR };
  const version = cleanVersion(status.data.version);
  const withVersion = <T extends SonarCheck>(c: T): T => (version === undefined ? c : { ...c, version });
  const word = cleanStatus(status.data.status);
  if (word !== "UP") {
    return withVersion({ state: "unreachable", message: word === undefined ? "the server status is not known" : `the server status is ${word}` });
  }
  if (token === undefined) return withVersion({ state: "wrong-token", message: "no token is stored" });

  const basic = Buffer.from(`${token}:`).toString("base64");
  const users = await sonarCall(doFetch, `${base}/api/users/current`, { method: "GET", headers: { accept: "application/json", authorization: `Basic ${basic}` } }, signal);
  if (!users.ok) {
    if (users.why === "http" && users.status === 401) return withVersion({ state: "wrong-token", message: "the server does not accept the token" });
    if (users.why === "http" && users.status === 403) {
      return withVersion({
        state: "missing-rights",
        message: "the token may not read its user: use a user token of the scanner user, not an analysis token",
      });
    }
    return withVersion({ state: "unreachable", message: sonarWhyMessage(users, timeoutMs) });
  }
  const data = users.data;
  if (!isSonarObject(data) || typeof data.isLoggedIn !== "boolean") return withVersion({ state: "unreachable", message: NOT_SONAR });
  if (!data.isLoggedIn) return withVersion({ state: "wrong-token", message: "the token does not log in" });
  const perms = data.permissions;
  const global = isSonarObject(perms) ? perms.global : undefined;
  if (!Array.isArray(global)) return withVersion({ state: "unreachable", message: NOT_SONAR });
  const have = new Set(global.filter((x): x is string => typeof x === "string"));
  const missing = RIGHTS.filter((r) => !have.has(r.key)).map((r) => r.name);
  if (missing.length > 0) {
    return withVersion({ state: "missing-rights", message: `the token's user lacks: ${missing.join(", ")}`, missing });
  }
  return withVersion({
    state: "reachable",
    message: `SonarQube${version === undefined ? "" : ` ${version}`} is up; the token may run analyses and create projects`,
  });
}
