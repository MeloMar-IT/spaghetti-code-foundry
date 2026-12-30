// Faults a product reports through its signed alert webhook (#1799). Pure code: parse, fingerprint, check the signature, merge. No I/O.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { safeSentence } from "../failure.js";
import type { FaultReport } from "../fault-sources/contract.js";

export const MAX_ALERT_BYTES = 65_536;
export const MAX_FAULT_TEXT = 8_000;
export const MAX_FAULTS = 500;
export const MAX_TITLE = 500;
const MAX_STORED_TITLE = 200;
const MAX_STORED_FRAME = 300;

/** An alert as parsed from the body. `repo` is lower case; `text` is the text and the stack joined (may be empty). */
export interface FaultAlert {
  repo: string;
  title: string;
  frame: string;
  text: string;
}

/** What the read-only investigation found (#1803). `template` is no answer yet: `why` says what stopped it. */
export interface FaultInvestigation {
  at: string;
  /** The commit of the default branch that was checked out. */
  base?: string;
  verdict: "bug" | "one-off" | "person" | "template";
  why?: "limit" | "failed" | "unclear" | "no_checkout";
  /** The full SHA of the commit the agent suspects (one of the listed ones). */
  commit?: string;
  cause?: string;
  evidence?: { kind: "observed" | "inferred" | "unknown"; text: string }[];
  files?: string[];
  todo?: string;
}

export interface ProductFault {
  id: string;
  repo: string;
  title: string;
  frame?: string;
  text: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  investigation?: FaultInvestigation;
  /** Where it came from: the signed alert webhook (#1799) or a health check the Foundry runs (#1800). */
  kind: FaultKind;
  state: FaultState;
  /** When a passing check closed it (a health fault in state `recovered`). */
  recoveredAt?: string;
}

export type FaultKind = "alert" | "health";
export type FaultState = "open" | "recovered";

export interface ProductFaultFile {
  version: 1;
  faults: ProductFault[];
}

export type FaultSummary = Omit<ProductFault, "text" | "investigation">;

/** A fault whose investigation gave no answer is tried again after this long. */
export const FAULT_RETRY_MS = 3_600_000;
/** A fault judged a one-off is not asked again for this long (and then only after a new alert). */
export const FAULT_ONE_OFF_HOLD_MS = 24 * 3_600_000;

/** Is this fault owed an investigation now? `bug` and `person` are final; a one-off waits and then needs a newer alert. */
export function faultDue(f: ProductFault, now: number): boolean {
  const inv = f.investigation;
  if (!inv) return true;
  const age = now - Date.parse(inv.at);
  if (inv.verdict === "bug" || inv.verdict === "person") return false;
  if (inv.verdict === "one-off") return age >= FAULT_ONE_OFF_HOLD_MS && Date.parse(f.lastSeen) > Date.parse(inv.at);
  return age >= FAULT_RETRY_MS;
}

/**
 * The due faults of the given repositories (lower case): never tried first, then the least recently tried (its last answer, or its last
 * attempt in `tried`, which a failed attempt leaves no answer for), then the oldest `firstSeen`, ties by id. So a fault that keeps
 * failing waits its turn behind the others. The caller applies the limit.
 */
export function faultsToInvestigate(faults: readonly ProductFault[], repos: ReadonlySet<string>, now: number, tried: ReadonlyMap<string, number> = new Map()): ProductFault[] {
  const last = (f: ProductFault): number => Math.max(f.investigation ? Date.parse(f.investigation.at) : -Infinity, tried.get(f.id) ?? -Infinity);
  return faults
    .filter((f) => repos.has(f.repo.toLowerCase()) && faultDue(f, now))
    .sort((a, b) => {
      const la = last(a);
      const lb = last(b);
      if (la !== lb) return la < lb ? -1 : 1;
      return a.firstSeen < b.firstSeen ? -1 : a.firstSeen > b.firstSeen ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
}

/** The body is not a usable alert. The message is a fixed sentence: it never repeats the input. */
export class AlertInputError extends Error {}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The first stack frame: the first trimmed line that starts with `at ` or `File "`; else the first non-empty line of a given stack; else "". */
export function firstFrame(stack: string | undefined, text: string | undefined): string {
  const hasStack = stack !== undefined && stack.trim() !== "";
  const lines = (hasStack ? stack : (text ?? "")).split("\n").map((l) => l.trim());
  const frame = lines.find((l) => l.startsWith("at ") || l.startsWith('File "'));
  if (frame !== undefined) return frame;
  return hasStack ? (lines.find((l) => l !== "") ?? "") : "";
}

/** The key of a fault: SHA-256 (hex) of repository, title and first frame. */
export function faultFingerprint(repo: string, title: string, frame: string): string {
  return createHash("sha256").update(JSON.stringify([repo, title.trim(), frame])).digest("hex");
}

/** Reads the body of a signed alert. Throws AlertInputError (fixed text) for anything that is not an object with a `title`. */
export function parseAlert(repo: string, body: unknown): FaultAlert {
  if (!isPlainObject(body)) throw new AlertInputError("the alert must be a JSON object");
  const { title, text, stack } = body;
  if (typeof title !== "string" || title.trim() === "" || title.length > MAX_TITLE) throw new AlertInputError("the alert needs a title of 1 to 500 characters");
  if ((text !== undefined && typeof text !== "string") || (stack !== undefined && typeof stack !== "string")) throw new AlertInputError("text and stack must be strings");
  const parts = [text, stack].filter((p): p is string => p !== undefined && p.trim() !== "");
  return { repo: repo.toLowerCase(), title: title.trim(), frame: firstFrame(stack, text), text: parts.join("\n") };
}

/** A health result the product's own monitoring posts to the signed route (#1806). */
export interface HealthSignal {
  ok: boolean;
  /** At most 200 characters. Never logged or put in a comment. */
  name?: string;
}

const MAX_HEALTH_NAME = 200;

/** A health result `{"kind":"health","ok":boolean}`; undefined for any body of another kind (that is an alert). Throws AlertInputError for a bad health body. */
export function parseHealth(body: unknown): HealthSignal | undefined {
  if (!isPlainObject(body) || body.kind !== "health") return undefined;
  const { ok, name } = body;
  if (typeof ok !== "boolean") throw new AlertInputError("a health result needs ok as true or false");
  if (name !== undefined && (typeof name !== "string" || name.length > MAX_HEALTH_NAME)) throw new AlertInputError("the name of a health result must be a string of at most 200 characters");
  return { ok, ...(name !== undefined ? { name } : {}) };
}

const SIGNATURE_RE =/^sha256=([0-9a-fA-F]{64})$/;

/** True when `header` is `sha256=<hex>` of the HMAC-SHA256 of `raw` with `secret`. Any bad header is false; never throws. */
export function signatureOk(secret: string, raw: Buffer, header: unknown): boolean {
  if (typeof header !== "string") return false;
  const m = SIGNATURE_RE.exec(header);
  if (!m?.[1]) return false;
  const given = Buffer.from(m[1], "hex");
  const want = createHmac("sha256", secret).update(raw).digest();
  return given.length === want.length && timingSafeEqual(given, want);
}

/** The stored text: control characters (but newline and tab) out, redacted, then cut to MAX_FAULT_TEXT characters. */
function storedText(raw: string, redact: (t: string) => string): string {
  const plain = raw.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
  const chars = Array.from(redact(plain));
  return chars.length > MAX_FAULT_TEXT ? chars.slice(0, MAX_FAULT_TEXT).join("") : chars.join("");
}

/** A new fault that does not fit: the record is full. Known faults still count up; nothing is dropped. */
export class FaultsFullError extends Error {}

/**
 * Adds an alert: a new fault (count 1), or the one with the same key (count + 1, the newest title, frame and text; `firstSeen` and
 * `state` stay). At `max` records a NEW fault is refused with FaultsFullError: no stored fault is ever dropped. Never changes its input.
 */
export function mergeAlert(
  faults: readonly ProductFault[],
  alert: FaultAlert,
  now: Date,
  redact: (t: string) => string,
  max: number = MAX_FAULTS,
): { faults: ProductFault[]; fault: ProductFault; created: boolean } {
  const id = faultFingerprint(alert.repo, alert.title, alert.frame);
  const at = now.toISOString();
  const title = safeSentence(redact(alert.title), MAX_STORED_TITLE);
  const frame = safeSentence(redact(alert.frame), MAX_STORED_FRAME);
  const text = storedText(alert.text.trim() === "" ? alert.title : alert.text, redact);
  const have = faults.find((f) => f.id === id);
  if (!have && faults.length >= max) throw new FaultsFullError("the fault record is full");
  const fault: ProductFault = {
    id, repo: alert.repo, title, ...(frame !== "" ? { frame } : {}), text,
    count: (have?.count ?? 0) + 1, firstSeen: have?.firstSeen ?? at, lastSeen: at, kind: "alert", state: "open",
    ...(have?.investigation ? { investigation: have.investigation } : {}),
  };
  const out = have ? faults.map((f) => (f.id === id ? fault : { ...f })) : [...faults.map((f) => ({ ...f })), fault];
  return { faults: out, fault, created: have === undefined };
}

/** The key of a fault a fault source reported (#1801): SHA-256 (hex) of the word "source", the source, the repository and the source's own key. Apart from every alert and health key. */
export function sourceFingerprint(repo: string, source: string, key: string): string {
  return createHash("sha256").update(JSON.stringify(["source", source, repo, key])).digest("hex");
}

/**
 * Adds a fault a fault source reported: a new id gives a fault with count 1 (title, frame and text redacted on the full value, then cut,
 * as for an alert); a known id changes nothing (`changed` false), so a resend does not count up. At `max` records a NEW fault is
 * refused with FaultsFullError. The link and culprit are not part of the record (see source-store.ts). Never changes its input.
 */
export function mergeSourceReport(
  faults: readonly ProductFault[],
  repo: string,
  source: string,
  report: FaultReport,
  now: Date,
  redact: (t: string) => string,
  max: number = MAX_FAULTS,
): { faults: ProductFault[]; fault: ProductFault; changed: boolean; created: boolean } {
  const lower = repo.toLowerCase();
  const id = sourceFingerprint(lower, source, report.key);
  const have = faults.find((f) => f.id === id);
  if (have) return { faults: faults.map((f) => ({ ...f })), fault: have, changed: false, created: false };
  if (faults.length >= max) throw new FaultsFullError("the fault record is full");
  const at = now.toISOString();
  const title = safeSentence(redact(report.title), MAX_STORED_TITLE);
  const frame = safeSentence(redact(report.frame ?? ""), MAX_STORED_FRAME);
  const fault: ProductFault = {
    id, repo: lower, title, ...(frame !== "" ? { frame } : {}), text: storedText(report.text, redact),
    count: 1, firstSeen: at, lastSeen: at, kind: "alert", state: "open",
  };
  return { faults: [...faults.map((f) => ({ ...f })), fault], fault, changed: true, created: true };
}

/** A fault without its text. */
export const faultSummary = (f: ProductFault): FaultSummary => ({
  id: f.id, repo: f.repo, title: f.title, ...(f.frame !== undefined ? { frame: f.frame } : {}),
  count: f.count, firstSeen: f.firstSeen, lastSeen: f.lastSeen, kind: f.kind, state: f.state,
  ...(f.recoveredAt !== undefined ? { recoveredAt: f.recoveredAt } : {}),
});

/** A failed health check, as the sweep reports it. `reason` is a fixed sentence. */
export interface HealthFailure {
  repo: string;
  url: string;
  reason: string;
  /**
   * A replay of an outage that was owed since this time (ISO). A fault that is open already but was last seen before it is touched
   * (its `lastSeen` moves to at least this time), so the record shows that the owed outage was handled even though nothing else changes.
   */
  at?: string;
}

/** True when a replay with `at` must still be acknowledged in the fault: it was last seen before the outage became owed. */
export const needsAck = (fault: Pick<ProductFault, "lastSeen">, at: string | undefined): boolean => at !== undefined && Date.parse(fault.lastSeen) < Date.parse(at);

/** The key of a health fault: SHA-256 (hex) of the kind, repository and address. Apart from every alert key. */
export function healthFingerprint(repo: string, url: string): string {
  return createHash("sha256").update(JSON.stringify(["health", repo, url])).digest("hex");
}

/**
 * Opens the health fault of a check. New: count 1. In state `recovered`: open again, count + 1, `lastSeen` now. Already open:
 * nothing changes (`changed` false). A new fault at `max` records throws FaultsFullError. Never changes its input.
 */
export function mergeHealthFailure(
  faults: readonly ProductFault[],
  f: HealthFailure,
  now: Date,
  redact: (t: string) => string,
  max: number = MAX_FAULTS,
): { faults: ProductFault[]; fault: ProductFault; changed: boolean; created: boolean } {
  const repo = f.repo.toLowerCase();
  const id = healthFingerprint(repo, f.url);
  const have = faults.find((x) => x.id === id);
  if (have?.state === "open") {
    if (!needsAck(have, f.at)) return { faults: faults.map((x) => ({ ...x })), fault: have, changed: false, created: false };
    const touched: ProductFault = { ...have, lastSeen: new Date(Math.max(now.getTime(), Date.parse(f.at ?? ""))).toISOString() };
    return { faults: faults.map((x) => (x.id === id ? touched : { ...x })), fault: touched, changed: true, created: false };
  }
  if (!have && faults.length >= max) throw new FaultsFullError("the fault record is full");
  const at = now.toISOString();
  const fault: ProductFault = {
    id, repo, title: safeSentence(redact(`health check failed: ${f.url}`), MAX_STORED_TITLE), text: storedText(f.reason, redact),
    count: (have?.count ?? 0) + 1, firstSeen: have?.firstSeen ?? at, lastSeen: at, kind: "health", state: "open",
  };
  const out = have ? faults.map((x) => (x.id === id ? fault : { ...x })) : [...faults.map((x) => ({ ...x })), fault];
  return { faults: out, fault, changed: true, created: have === undefined };
}

/** Marks an open health fault `recovered`. An alert, a missing id or a fault that is not open is left as it is (`changed` false). */
export function markRecovered(faults: readonly ProductFault[], id: string, now: Date): { faults: ProductFault[]; fault?: ProductFault; changed: boolean } {
  const have = faults.find((x) => x.id === id);
  if (have?.kind !== "health" || have.state !== "open") return { faults: faults.map((x) => ({ ...x })), ...(have ? { fault: have } : {}), changed: false };
  const fault: ProductFault = { ...have, state: "recovered", recoveredAt: now.toISOString() };
  return { faults: faults.map((x) => (x.id === id ? fault : { ...x })), fault, changed: true };
}
