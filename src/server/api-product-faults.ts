import type { IncomingMessage, ServerResponse } from "node:http";
import { findUserByEmail, firstAdmin } from "../auth/users.js";
import { StoreError, withAuthLock } from "../auth/store.js";
import { CredentialError, listCredentials, readSecret } from "../credentials/store.js";
import { retiredState } from "../data/install.js";
import { factoryHome, homeMoved } from "../home.js";
import { AlertInputError, FaultsFullError, MAX_ALERT_BYTES, faultFingerprint, parseAlert, parseHealth, signatureOk, type FaultAlert } from "../product-faults/model.js";
import { alertSeverity, faultHotfixAction, faultHotfixPolicy, HOTFIX_REASONS, isUrgent, type FaultHotfixAction, type Severity } from "../product-faults/hotfix.js";
import { faultFullText } from "../product-faults/stories.js";
import { RedactionUnavailableError, recordAlert, recordVerifyHealthFailure } from "../product-faults/store.js";
import { applyIntake, dropIntake, hotfixStage, listProductFaults, readProductFault, recordIntake } from "../product-faults/story-files.js";
import { cleanValues, collectNames } from "../monitor/clean.js";
import type { FaultSourceConfig } from "../config.js";
import { BLOCKED, liveRedactor } from "../credentials/redact.js";
import { faultSourceFor, MAX_SOURCE_BODY_BYTES } from "../fault-sources/contract.js";
import { readFaultResolved, readFaultSourceEntry, safeLink } from "../product-faults/source-store.js";
import { answerSourceWebhook } from "./fault-source-webhook.js";
import { localGateway } from "./gateway.js";
import { approvalRefusal } from "./four-eyes.js";
import { HttpError, readJson, send } from "./http.js";
import { clientAddress } from "./net.js";
import type { ApiContext, Route } from "./server.js";
import { askWhileOpen } from "./access-check.js";
import { placesOfName } from "./access-scope.js";
import { findScopedRepo } from "./workspace-scope.js";

/** Product alerts (#1799): POST product-signals/:owner/:name (signed, no session) and GET product-faults?repo=. Every failure answers fixed text. */

/** One text for a missing or wrong signature and for a repository without the setting, so a caller cannot probe which repositories have one. */
export const SIGNATURE_REFUSED = "the signature is missing or does not match";
export const PER_CLIENT = 60;
export const PER_REPO = 60;
export const WINDOW_MS = 60_000;
export const SECRET_TTL_MS = 30_000;
const LOCK_WAIT_MS = 2000;
const MAX_KEYS = 1000;

const TOO_MANY = "too many alerts; try again in a moment";
const MOVED = "the data folder moved; the Foundry must be restarted";
const RETIRED = "this Foundry is retired";
const SECRET_DOWN = "the signature cannot be checked now; try again later";
const BUSY = "the fault record is busy; try again in a moment";
const FAILED = "the alert could not be recorded";
const FULL = "the fault record is full; a new fault is not kept (known faults are still counted)";
const BAD_JSON = "the body is not valid JSON";
const SOURCE_TOO_LARGE = "the report is too large";
const LIST_FAILED = "the faults cannot be read";
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const SEGMENT_RE = /^[\w.-]+$/;

/** A sliding window of calls per key. The keys are capped: the key that was used longest ago goes first. */
export class WindowLimiter {
  private readonly seen = new Map<string, number[]>();
  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxKeys: number = MAX_KEYS,
  ) {}

  take(key: string, now: number): { ok: true } | { ok: false; retryAfterS: number } {
    const times = (this.seen.get(key) ?? []).filter((t) => t > now - this.windowMs);
    this.seen.delete(key);
    if (times.length >= this.limit) {
      this.seen.set(key, times);
      return { ok: false, retryAfterS: Math.max(1, Math.ceil(((times[0] ?? now) + this.windowMs - now) / 1000)) };
    }
    times.push(now);
    this.seen.set(key, times);
    while (this.seen.size > this.maxKeys) {
      const oldest = this.seen.keys().next();
      if (oldest.done) break;
      this.seen.delete(oldest.value);
    }
    return { ok: true };
  }
}

/** The secret of a repository for a short time. Only a value that was found is kept: a miss or a failure is looked up again. Never logged. */
export class SecretCache {
  private readonly held = new Map<string, { secret: string; until: number }>();
  constructor(private readonly ttlMs: number) {}

  /** Drops one entry at once (a webhook that was deleted must not be served from here). */
  forget(key: string): void {
    this.held.delete(key);
  }

  get(repo: string, now: number, load: () => string | undefined): string | undefined {
    const have = this.held.get(repo);
    if (have && have.until > now) return have.secret;
    this.held.delete(repo);
    const secret = load();
    if (secret !== undefined) this.held.set(repo, { secret, until: now + this.ttlMs });
    return secret;
  }
}

/** What readRawBody needs of a request (an IncomingMessage, or a fake in a test). */
export interface BodySource {
  on(event: "data", fn: (chunk: Buffer) => void): unknown;
  on(event: "end" | "close", fn: () => void): unknown;
  on(event: "error", fn: (e: Error) => void): unknown;
  off(event: "data", fn: (chunk: Buffer) => void): unknown;
  off(event: "end" | "close", fn: () => void): unknown;
  off(event: "error", fn: (e: Error) => void): unknown;
  pause(): unknown;
}

/**
 * The whole body, at most `max` bytes. Stops at the first chunk past the limit (413) without reading the rest, and takes its
 * listeners off on every path. An upload that ends before its end is a 400 (the caller is gone).
 */
export function readRawBody(req: BodySource, max: number, tooLarge = "the alert is too large"): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const done = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("close", onClose);
      req.off("error", onError);
    };
    const onData = (c: Buffer) => {
      size += c.length;
      if (size > max) {
        done();
        req.on("error", () => undefined); // a late error of the abandoned upload must not throw
        req.pause();
        reject(new HttpError(413, tooLarge, { connection: "close" }));
        return;
      }
      chunks.push(c);
    };
    const onEnd = () => {
      done();
      resolve(Buffer.concat(chunks));
    };
    const onClose = () => {
      done();
      reject(new HttpError(400, "the upload was cut short"));
    };
    const onError = () => {
      done();
      reject(new HttpError(400, "the upload was cut short"));
    };
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("close", onClose);
    req.on("error", onError);
  });
}

interface State {
  clients: WindowLimiter;
  repos: WindowLimiter;
  secrets: SecretCache;
}
const states = new WeakMap<ApiContext, State>();
function stateOf(ctx: ApiContext): State {
  let s = states.get(ctx);
  if (!s) {
    s = { clients: new WindowLimiter(PER_CLIENT, WINDOW_MS), repos: new WindowLimiter(PER_REPO, WINDOW_MS, 100), secrets: new SecretCache(SECRET_TTL_MS) };
    states.set(ctx, s);
  }
  return s;
}

/** A refusal before the body is read: the connection is not reused, as the rest of the body is not read. */
const early = (status: number, text: string, extra: Record<string, string> = {}) => new HttpError(status, text, { connection: "close", ...extra });

/** The token the setting names: the credential of that name and type `token` of the named account (default: the first admin). Undefined when there is none. */
export function secretFor(webhook: { secret: string; owner?: string | undefined }): string | undefined {
  const owner = webhook.owner !== undefined ? findUserByEmail(webhook.owner) : firstAdmin();
  if (!owner) return undefined;
  const c = listCredentials(owner.id).find((x) => x.name === webhook.secret && x.type === "token");
  if (!c) return undefined;
  try {
    const secret = readSecret(owner.id, c.id);
    return secret === "" ? undefined : secret;
  } catch (e) {
    // removed between the check and the read
    if (e instanceof CredentialError && e.code === "not-found") return undefined;
    throw e;
  }
}

const errorName = (e: unknown): string => (e instanceof Error ? e.name : "error");

/** The lock function of the store (withAuthLock, or a fake in a test). */
export type LockFn = <T>(fn: () => T, waitMs?: number, onUnlockFailed?: (e: StoreError) => void) => T;

/**
 * Records one alert under the lock. A lock that cannot be released after the write is logged and the write's result is kept:
 * the count has gone up, so the caller must not be told to retry.
 */
export function recordUnder(lock: LockFn, alert: FaultAlert, now: Date, log: ((m: string) => void) | undefined) {
  return lock(
    () => recordAlert(alert, now),
    LOCK_WAIT_MS,
    (e) => log?.(`product-signals: the fault was recorded, but the lock was not released (${e.kind})`),
  );
}

/**
 * The fault-source path (#1801): the body is read up to its own limit, the stored signing secret is looked up (cached for a short time under
 * a key of repository, source, credential name and owner) and handed to the plugin, which checks the signature and maps the body.
 */
async function handleSource(ctx: ApiContext, req: IncomingMessage, res: ServerResponse, repo: string, cfg: FaultSourceConfig, now: number): Promise<void> {
  const log = ctx.opts.log;
  const declared = Number.parseInt(req.headers["content-length"] ?? "", 10);
  if (!Number.isNaN(declared) && declared > MAX_SOURCE_BODY_BYTES) throw early(413, SOURCE_TOO_LARGE);
  const raw = await readRawBody(req, MAX_SOURCE_BODY_BYTES, SOURCE_TOO_LARGE);
  let secret: string | undefined;
  try {
    const key = JSON.stringify(["source", repo, cfg.source, cfg.webhook_secret, cfg.owner ?? ""]);
    secret = stateOf(ctx).secrets.get(key, now, () => secretFor({ secret: cfg.webhook_secret, owner: cfg.owner }));
  } catch (e) {
    log?.(`product-signals: the secret of ${repo} cannot be read (${errorName(e)})`);
    throw new HttpError(503, SECRET_DOWN);
  }
  if (secret === undefined) {
    log?.(`product-signals: no token for ${repo}`);
    throw new HttpError(401, SIGNATURE_REFUSED);
  }
  const body = await answerSourceWebhook({
    repo, source: cfg.source, handle: faultSourceFor(cfg.source), headers: req.headers, raw, secret, settings: cfg.settings,
    now: new Date(now), lock: withAuthLock, log,
  });
  send(res, 200, body);
}

async function handleAlert(ctx: ApiContext, req: IncomingMessage, res: ServerResponse, seg: string[]): Promise<void> {
  const log = ctx.opts.log;
  const st = stateOf(ctx);
  const now = (ctx.opts.signInClock ?? Date.now)();
  if (homeMoved()) throw early(503, MOVED);
  if (retiredState(process.env.FACTORY_HOME ?? factoryHome())) throw early(409, RETIRED);
  const client = clientAddress(req.socket.remoteAddress ?? "unknown", req.headers["x-forwarded-for"], localGateway());
  const byClient = st.clients.take(client, now);
  if (!byClient.ok) throw early(429, TOO_MANY, { "retry-after": String(byClient.retryAfterS) });

  const owner = seg[1] ?? "";
  const name = seg[2] ?? "";
  if (!SEGMENT_RE.test(owner) || !SEGMENT_RE.test(name)) throw early(401, SIGNATURE_REFUSED);
  const repo = `${owner}/${name}`.toLowerCase();
  const repos = ctx.config().product_signals.repositories;
  const repoConfig = Object.hasOwn(repos, repo) ? repos[repo] : undefined;
  const webhook = repoConfig?.webhook;
  const faultSource = repoConfig?.fault_source;
  if (!webhook && !faultSource) throw early(401, SIGNATURE_REFUSED);
  const byRepo = st.repos.take(repo, now);
  if (!byRepo.ok) throw early(429, TOO_MANY, { "retry-after": String(byRepo.retryAfterS) });
  const header = req.headers["x-signature"];
  // A request without X-Signature goes to the fault source of the repository (#1801): its plugin checks its own signature.
  if (header === undefined && faultSource) return handleSource(ctx, req, res, repo, faultSource, now);
  if (!webhook) throw early(401, SIGNATURE_REFUSED);
  if (typeof header !== "string" || !/^sha256=[0-9a-fA-F]{64}$/.test(header)) throw early(401, SIGNATURE_REFUSED);
  const declared = Number.parseInt(req.headers["content-length"] ?? "", 10);
  if (!Number.isNaN(declared) && declared > MAX_ALERT_BYTES) throw early(413, "the alert is too large");
  const raw = await readRawBody(req, MAX_ALERT_BYTES);

  let secret: string | undefined;
  try {
    secret = st.secrets.get(repo, now, () => secretFor(webhook));
  } catch (e) {
    log?.(`product-signals: the secret of ${repo} cannot be read (${errorName(e)})`);
    throw new HttpError(503, SECRET_DOWN);
  }
  if (secret === undefined) {
    log?.(`product-signals: no token for ${repo}`);
    throw new HttpError(401, SIGNATURE_REFUSED);
  }
  if (!signatureOk(secret, raw, header)) throw new HttpError(401, SIGNATURE_REFUSED);
  if (!req.headers["content-type"]?.startsWith("application/json")) throw new HttpError(415, "expected application/json");

  let alert;
  let severity: Severity | undefined;
  let health;
  try {
    const body = JSON.parse(raw.toString("utf8")) as unknown;
    health = parseHealth(body);
    if (!health) {
      alert = parseAlert(repo, body);
      severity = alertSeverity(body);
    }
  } catch (e) {
    throw new HttpError(400, e instanceof AlertInputError ? e.message : BAD_JSON);
  }

  // A health result (#1806): a failed one is noted for the repository; a good one changes nothing.
  if (health) {
    if (health.ok) return send(res, 200, { ok: true, health: "ok" });
    try {
      const noted = withAuthLock(() => recordVerifyHealthFailure(repo, new Date(now)), LOCK_WAIT_MS);
      log?.(`product-signals: a health check of ${repo} failed (count ${noted.count})`);
      return send(res, 200, { ok: true, health: "failed", count: noted.count });
    } catch (e) {
      if (e instanceof StoreError) {
        log?.(`product-signals: the health record of ${repo} is not available (${e.kind})`);
        throw new HttpError(503, BUSY);
      }
      log?.(`product-signals: the health result of ${repo} could not be written (${errorName(e)})`);
      throw new HttpError(500, FAILED);
    }
  }
  if (!alert) throw new HttpError(500, FAILED);

  // A critical alert is recorded as an intake first, then its fault, then its urgent mark is applied (#1805). A restart or a failed write
  // in between leaves the intake: the next monitor check applies it before any story of the fault is made, so urgency is never lost.
  const at = new Date(now);
  const intakeId = isUrgent(severity) ? faultFingerprint(alert.repo, alert.title, alert.frame) : undefined;
  if (intakeId !== undefined) {
    const policy = faultHotfixPolicy(ctx.config(), ctx.opts.repo, repo);
    const st = policy.state;
    const normal = st === "on" ? undefined : HOTFIX_REASONS[st];
    try {
      withAuthLock(() => recordIntake(intakeId, { at: at.toISOString(), ...(normal !== undefined ? { normal } : {}) }, at), LOCK_WAIT_MS);
    } catch (e) {
      log?.(`product-signals: the urgent alert of ${repo} could not be recorded (${errorName(e)})`);
      throw new HttpError(503, BUSY);
    }
  }

  let out;
  try {
    out = recordUnder(withAuthLock, alert, at, log);
  } catch (e) {
    if (intakeId !== undefined) {
      try {
        withAuthLock(() => dropIntake(intakeId, at), LOCK_WAIT_MS);
      } catch (dropped) {
        log?.(`product-signals: the urgent intake of ${repo} stays until the next check (${errorName(dropped)})`);
      }
    }
    if (e instanceof StoreError) {
      log?.(`product-signals: the fault record of ${repo} is not available (${e.kind})`);
      throw new HttpError(503, BUSY);
    }
    if (e instanceof RedactionUnavailableError) {
      log?.(`product-signals: the alert text of ${repo} cannot be redacted now; nothing was written`);
      throw new HttpError(503, SECRET_DOWN);
    }
    if (e instanceof FaultsFullError) {
      log?.(`product-signals: the fault record is full; a new fault of ${repo} was not kept`);
      throw new HttpError(507, FULL);
    }
    log?.(`product-signals: the fault of ${repo} could not be written (${errorName(e)})`);
    throw new HttpError(500, FAILED);
  }
  // The urgent mark is applied before the answer: when that fails the sender is told to resend (the intake stays), so an urgent alert is
  // never answered 200 with its urgency lost.
  let urgent = false;
  if (intakeId !== undefined) {
    try {
      urgent = withAuthLock(() => applyIntake(at).urgent.has(intakeId), LOCK_WAIT_MS);
    } catch (e) {
      log?.(`product-signals: the urgent mark of a fault of ${repo} could not be saved (${errorName(e)})`);
      throw new HttpError(503, BUSY);
    }
  }
  if (out.partial) log?.(`product-signals: the fault record was damaged; a copy was kept and some history may be lost`);
  log?.(`product-signals: fault ${out.fault.id.slice(0, 12)} of ${repo} (count ${out.fault.count})`);
  send(res, 200, { ok: true, id: out.fault.id, count: out.fault.count, created: out.created, ...(out.partial ? { partial: true } : {}), ...(out.reset ? { reset: true } : {}), ...(urgent ? { urgent: true } : {}) });
}

/**
 * POST /api/product-signals/:owner/:name: needs no session. Checked in the order that costs least; whatever goes wrong that is not
 * named here is answered with fixed text (the generic handler would echo the message of an error).
 */
export async function productSignalRoute(ctx: ApiContext, req: IncomingMessage, res: ServerResponse, seg: string[], method: string): Promise<boolean> {
  if (method !== "POST" || seg[0] !== "product-signals" || seg.length !== 3) return false;
  try {
    await handleAlert(ctx, req, res, seg);
  } catch (e) {
    if (e instanceof HttpError) throw e;
    ctx.opts.log?.(`product-signals: unexpected ${errorName(e)}`);
    throw new HttpError(500, FAILED);
  }
  return true;
}

const NO_FAULT = "no such fault";
const DETAIL_FAILED = "the fault cannot be shown now";
const FAILED_ACTION = "the action could not be made";

/**
 * GET /api/product-faults/:id: one fault with its text (cleaned again as for a story: names, e-mail addresses, paths, secrets out),
 * its investigation and its story. An admin any fault; a user only one of a repository of theirs. A malformed id, an unknown id and
 * a fault of another user all answer the same 404. When the text cannot be cleaned the answer is a 500 with fixed text.
 */
async function faultDetail(ctx: Parameters<Route>[0], res: ServerResponse, id: string, user: Parameters<Route>[5]): Promise<void> {
  if (!/^[0-9a-f]{64}$/.test(id)) throw new HttpError(404, NO_FAULT);
  let found: ReturnType<typeof readProductFault>;
  try {
    found = readProductFault(id);
  } catch (e) {
    ctx.opts.log?.(`product-signals: a fault cannot be read (${errorName(e)})`);
    throw new HttpError(500, DETAIL_FAILED);
  }
  if (!found) throw new HttpError(404, NO_FAULT);
  const { fault, item } = found;
  visibleOrThrow(user, fault.repo, "read");
  const config = ctx.config();
  // Where an urgent fault waits (#1805): why this account may not approve, and why only "build as a normal bug" is left.
  const waiting = hotfixStage(found.story) === "waiting";
  const urgentBy = found.story?.urgent && found.story.urgent.by !== "alert" ? found.story.urgent.by : undefined;
  const refused = waiting ? approvalRefusal(config, user, urgentBy) : undefined;
  const policy = waiting ? faultHotfixPolicy(config, ctx.opts.repo, fault.repo) : undefined;
  const hotfixOff = policy && policy.state !== "on" ? HOTFIX_REASONS[policy.state] : undefined;
  const names = collectNames(fault.repo, config);
  const text = await faultFullText(fault.text, names, { guard: { patterns: config.help.sensitive_patterns ?? [] } });
  // Where a fault from a fault source came from (#1801). A side file that cannot be read leaves the fault without it.
  let origin: ReturnType<typeof readFaultSourceEntry>;
  try {
    origin = readFaultSourceEntry(id);
  } catch {
    origin = undefined;
  }
  // That the source said the fault is resolved (#1802); a note that cannot be read is left out.
  let resolved: ReturnType<typeof readFaultResolved>;
  try {
    resolved = readFaultResolved(id);
  } catch {
    resolved = undefined;
  }
  const heads = await cleanValues([fault.title, fault.frame ?? "", origin?.culprit ?? ""], names);
  if (text === undefined || !heads) {
    ctx.opts.log?.("product-signals: the text of a fault could not be cleaned; nothing was sent");
    throw new HttpError(500, DETAIL_FAILED);
  }
  // The stored link is checked again against the credentials stored now: one that changed (or a redactor that is down) is not sent.
  const redactor = liveRedactor();
  const link = origin?.link !== undefined && safeLink(origin.link) !== undefined && redactor !== BLOCKED && redactor.redact(origin.link) === origin.link ? origin.link : undefined;
  const culprit = heads[2] ? heads[2] : undefined;
  // The stored title and frame are not sent: only their cleaned versions are.
  const shown = Object.fromEntries(Object.entries(item).filter(([k]) => k !== "title" && k !== "frame"));
  send(res, 200, {
    fault: {
      ...shown,
      title: heads[0] ?? `Product fault ${id.slice(0, 12)}`,
      ...(heads[1] ? { frame: heads[1] } : {}),
      ...(origin || resolved
        ? { source: { name: origin?.source ?? resolved?.source, ...(link !== undefined ? { link } : {}), ...(culprit !== undefined ? { culprit } : {}), ...(resolved ? { resolvedAt: resolved.at } : {}) } }
        : {}),
      text,
      ...(fault.investigation ? { investigation: fault.investigation } : {}),
      ...(refused !== undefined ? { approveRefused: refused } : {}),
      ...(hotfixOff !== undefined ? { hotfixOff } : {}),
    },
  });
}

/** An admin sees every fault, a user only one of a repository of theirs; anything else is the same 404 as an unknown fault. */
function visibleOrThrow(user: Parameters<Route>[5], repo: string, need: "read" | "write" = "write"): void {
  if (user.role === "admin") return;
  let mine: unknown;
  try {
    mine = findScopedRepo(user, repo, need);
  } catch {
    mine = undefined;
  }
  if (!mine) throw new HttpError(404, NO_FAULT);
}

const HOTFIX_ACTIONS: readonly FaultHotfixAction[] = ["urgent", "approve", "decline"];
const HOTFIX_BODY = "the body must be { action: urgent, approve or decline }";

/**
 * POST /api/product-faults/:id/hotfix (#1805): `{ action }`. Visibility as for reading the fault (the same 404). The action is checked
 * and written under one lock with its audit line; see faultHotfixAction. The labels are added later, by the monitor.
 */
async function faultHotfix(ctx: Parameters<Route>[0], req: IncomingMessage, res: ServerResponse, id: string, user: Parameters<Route>[5]): Promise<void> {
  if (!/^[0-9a-f]{64}$/.test(id)) throw new HttpError(404, NO_FAULT);
  const found = readProductFault(id);
  if (!found) throw new HttpError(404, NO_FAULT);
  visibleOrThrow(user, found.fault.repo);
  const body = await readJson(req);
  const keys = Object.keys(body);
  const action = HOTFIX_ACTIONS.find((a) => a === body.action);
  if (!action || keys.length !== 1) throw new HttpError(400, HOTFIX_BODY);
  const config = ctx.config();
  let result: ReturnType<typeof faultHotfixAction>;
  try {
    result = faultHotfixAction({
      id, action, by: user.id, now: new Date((ctx.opts.signInClock ?? Date.now)()),
      policy: faultHotfixPolicy(config, ctx.opts.repo, found.fault.repo),
      refusal: (by) => approvalRefusal(config, user, by),
      lock: (fn, wait) => withAuthLock(fn, wait ?? LOCK_WAIT_MS),
    });
  } catch (e) {
    ctx.opts.log?.(`product-signals: a hotfix action could not be made (${e instanceof StoreError ? e.kind : errorName(e)})`);
    throw new HttpError(503, BUSY);
  }
  if (!result.ok) throw new HttpError(result.status, result.text);
  send(res, 200, { fault: result.item });
}

/** GET /api/product-faults?repo=owner/name (no alert text) and GET /api/product-faults/:id: an admin any repository, a user a repository of theirs in their workspaces. */
export const productFaultRoutes: Route = async (ctx, req, res, seg, method, user) => {
  if (seg[0] !== "product-faults") return false;
  if (method === "POST") {
    if (seg.length !== 3 || seg[2] !== "hotfix") return false;
    try {
      await faultHotfix(ctx, req, res, seg[1] ?? "", user);
    } catch (e) {
      if (e instanceof HttpError) throw e;
      ctx.opts.log?.(`product-signals: unexpected ${errorName(e)}`);
      throw new HttpError(500, FAILED_ACTION);
    }
    return true;
  }
  if (method !== "GET") return false;
  if (seg.length === 2) {
    try {
      await faultDetail(ctx, res, seg[1] ?? "", user);
    } catch (e) {
      if (e instanceof HttpError) throw e;
      ctx.opts.log?.(`product-signals: unexpected ${errorName(e)}`);
      throw new HttpError(500, DETAIL_FAILED);
    }
    return true;
  }
  if (seg.length !== 1) return false;
  const repo = new URL(req.url ?? "/", "http://x").searchParams.get("repo");
  if (repo === null || !REPO_RE.test(repo)) throw new HttpError(400, "repo must be a repository as owner/name");
  if (user.role !== "admin") {
    let mine: unknown;
    try {
      mine = findScopedRepo(user, repo, "read");
    } catch {
      mine = undefined;
    }
    if (!mine) throw new HttpError(404, "no such repository");
  }
  // the repository is in the query, so the access decider (#1710) is asked here
  if (!(await askWhileOpen(res, user, ["see-work"], placesOfName(repo, user.role === "admin" ? undefined : user.id)))) return true;
  try {
    const r = listProductFaults(repo, undefined, new Date((ctx.opts.signInClock ?? Date.now)()));
    send(res, 200, { repo: repo.toLowerCase(), faults: r.faults, ...(r.partial ? { partial: true } : {}), ...(r.lostAt ? { lostAt: r.lostAt } : {}) });
  } catch (e) {
    ctx.opts.log?.(`product-signals: the fault list cannot be read (${errorName(e)})`);
    throw new HttpError(500, LIST_FAILED);
  }
  return true;
};
