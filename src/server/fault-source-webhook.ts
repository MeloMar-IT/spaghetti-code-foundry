import type { IncomingHttpHeaders } from "node:http";
import { StoreError } from "../auth/store.js";
import { retiredState } from "../data/install.js";
import { factoryHome, homeMoved } from "../home.js";
import type { FaultSourceHandle } from "../fault-sources/contract.js";
import { FaultsFullError } from "../product-faults/model.js";
import { RedactionUnavailableError } from "../product-faults/store.js";
import { recordSourceFault, recordSourceResolved, SourceDetailsError } from "../product-faults/source-store.js";
import { HttpError } from "./http.js";
import type { LockFn } from "./api-product-faults.js";

/**
 * The fault-source path of POST /api/product-signals/:owner/:name (#1801): the plugin checks its own signature and maps the body; this
 * file turns its answer into an HTTP answer and a stored fault. Every failure answers fixed text; nothing a plugin says is passed on.
 */

const LOCK_WAIT_MS = 2000;
const NOT_AVAILABLE = "the fault source is not available now";
const CANNOT_CHECK = "the fault source cannot check this now";
const BAD_REPORT = "the body is not a usable report";
const BAD_SETTINGS = "the fault source settings of this repository are not usable";
const SECRET_DOWN = "the report cannot be stored now; try again later";
const BUSY = "the fault record is busy; try again in a moment";
const FAILED = "the report could not be recorded";
const FULL = "the fault record is full; a new fault is not kept (known faults are still counted)";
const DETAILS_LOST = "the fault was recorded, but its details were not saved; send it again";
const MOVED = "the data folder moved; the Foundry must be restarted";
const RETIRED = "this Foundry is retired";
/** The text of the signature refusal of #1799: the same for an unknown repository, a missing secret and a bad signature. */
export const SOURCE_REFUSED = "the signature is missing or does not match";

/** Headers a plugin never gets: the ones that carry a login or the signature of the alert path. */
const HIDDEN_HEADERS: ReadonlySet<string> = new Set(["authorization", "cookie", "proxy-authorization", "x-signature"]);

/** The request headers for the plugin: lower-case names, one string each, without the hidden ones. */
export function pluginHeaders(h: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) {
    const name = k.toLowerCase();
    if (HIDDEN_HEADERS.has(name) || v === undefined) continue;
    out[name] = Array.isArray(v) ? v.join(", ") : v;
  }
  return out;
}

const errorName = (e: unknown): string => (e instanceof Error ? e.name : "error");

/** Whether the Foundry can still take a write: undefined when it can. */
export function defaultLiveness(): "moved" | "retired" | undefined {
  if (homeMoved()) return "moved";
  if (retiredState(process.env.FACTORY_HOME ?? factoryHome())) return "retired";
  return undefined;
}

export interface SourceWebhookInput {
  repo: string;
  source: string;
  handle: FaultSourceHandle | undefined;
  headers: IncomingHttpHeaders;
  raw: Buffer;
  secret: string;
  settings: Readonly<Record<string, string>>;
  now: Date;
  lock: LockFn;
  log?: ((m: string) => void) | undefined;
  /** Checked again after the plugin answered (it may take seconds); default: the data folder and retirement checks. */
  liveness?: () => "moved" | "retired" | undefined;
}

/** What the route sends on success. */
export type SourceWebhookBody =
  | { ok: true; ignored: true }
  | { ok: true; id: string; count: number; created: boolean; partial?: true; reset?: true }
  | { ok: true; id: string; resolved: true; noted: boolean };

/** A `resolved` answer (#1802): notes it for the fault it names. An unknown fault is ignored; a fault record that cannot be read is a 503, so the sender retries. */
function noteResolved(i: SourceWebhookInput, key: string): SourceWebhookBody {
  const log = i.log;
  let out;
  try {
    out = i.lock(
      () => recordSourceResolved({ repo: i.repo, source: i.source, key, now: i.now }),
      LOCK_WAIT_MS,
      (e) => log?.(`product-signals: the resolved note was written, but the lock was not released (${e.kind})`),
    );
  } catch (e) {
    if (e instanceof StoreError) {
      log?.(`product-signals: the fault record of ${i.repo} is not available (${e.kind})`);
      throw new HttpError(503, BUSY);
    }
    log?.(`product-signals: the resolved note of ${i.repo} could not be written (${errorName(e)})`);
    throw new HttpError(500, FAILED);
  }
  if (out.state === "unreadable") {
    log?.(`product-signals: the fault record of ${i.repo} cannot be read`);
    throw new HttpError(503, BUSY);
  }
  if (out.state === "unknown") {
    log?.(`product-signals: a resolved report of ${i.repo} from ${i.source} is not a known fault`);
    return { ok: true, ignored: true };
  }
  log?.(`product-signals: fault ${out.id.slice(0, 12)} of ${i.repo} from ${i.source} is resolved`);
  return { ok: true, id: out.id, resolved: true, noted: out.state === "noted" };
}

/** Asks the plugin, then records the fault it reports. Throws HttpError (fixed text) for every failure. */
export async function answerSourceWebhook(i: SourceWebhookInput): Promise<SourceWebhookBody> {
  const log = i.log;
  if (!i.handle) {
    log?.(`product-signals: the fault source ${i.source} of ${i.repo} is not supplied by a plugin`);
    throw new HttpError(503, NOT_AVAILABLE);
  }
  let answer;
  try {
    answer = await i.handle.webhook({ repo: i.repo, headers: pluginHeaders(i.headers), body: i.raw, secret: i.secret, settings: i.settings });
  } catch (e) {
    log?.(`product-signals: the fault source ${i.source} of ${i.repo} failed (${errorName(e)})`);
    throw new HttpError(503, CANNOT_CHECK);
  }
  switch (answer.kind) {
    case "refused":
      throw new HttpError(401, SOURCE_REFUSED);
    case "invalid":
      throw new HttpError(400, BAD_REPORT);
    case "settings":
      log?.(`product-signals: the fault source settings of ${i.repo} are not usable`);
      throw new HttpError(503, BAD_SETTINGS);
    case "ignored":
      return { ok: true, ignored: true };
    case "fault":
    case "resolved":
      break;
    default: {
      const never: never = answer;
      void never;
      throw new HttpError(500, FAILED);
    }
  }
  // the plugin may have taken seconds: the data folder may have moved or the Foundry been retired meanwhile
  const dead = (i.liveness ?? defaultLiveness)();
  if (dead === "moved") throw new HttpError(503, MOVED);
  if (dead === "retired") throw new HttpError(409, RETIRED);
  if (answer.kind === "resolved") return noteResolved(i, answer.key);
  const report = answer.fault;
  let out;
  try {
    out = i.lock(
      () => recordSourceFault({ repo: i.repo, source: i.source, report, now: i.now }),
      LOCK_WAIT_MS,
      (e) => log?.(`product-signals: the fault was recorded, but the lock was not released (${e.kind})`),
    );
  } catch (e) {
    if (e instanceof StoreError) {
      log?.(`product-signals: the fault record of ${i.repo} is not available (${e.kind})`);
      throw new HttpError(503, BUSY);
    }
    if (e instanceof RedactionUnavailableError) {
      log?.(`product-signals: the report text of ${i.repo} cannot be redacted now; nothing was written`);
      throw new HttpError(503, SECRET_DOWN);
    }
    if (e instanceof FaultsFullError) {
      log?.(`product-signals: the fault record is full; a new fault of ${i.repo} was not kept`);
      throw new HttpError(507, FULL);
    }
    if (e instanceof SourceDetailsError) {
      log?.(`product-signals: the details of a fault of ${i.repo} were not saved`);
      throw new HttpError(503, DETAILS_LOST);
    }
    log?.(`product-signals: the fault of ${i.repo} could not be written (${errorName(e)})`);
    throw new HttpError(500, FAILED);
  }
  if (out.partial) log?.("product-signals: the fault record was damaged; a copy was kept and some history may be lost");
  log?.(`product-signals: fault ${out.fault.id.slice(0, 12)} of ${i.repo} from ${i.source} (count ${out.fault.count})`);
  return { ok: true, id: out.fault.id, count: out.fault.count, created: out.created, ...(out.partial ? { partial: true as const } : {}), ...(out.reset ? { reset: true as const } : {}) };
}
