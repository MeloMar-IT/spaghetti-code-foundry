import type { IncomingMessage, ServerResponse } from "node:http";
import { StoreError } from "../auth/store.js";
import { CredentialError } from "../credentials/store.js";
import { KeyError } from "../credentials/keychain.js";
import { retiredState } from "../data/install.js";
import { factoryHome, homeMoved } from "../home.js";
import {
  checkDelivery, createWebhook, DELIVERY_HEADER, deleteWebhook, findWebhook, listWebhooks, MAX_WEBHOOK_BYTES, parseWebhookBody, recordDelivery,
  type PendingWork, type ReplayGuard, type TicketWork, deliveryKey, loadDeliveries, saveDeliveries, SIGNATURE_HEADER, TIMESTAMP_HEADER, WEBHOOK_ID_RE, WEBHOOK_REFUSED, webhookSecret, WebhookError, DELIVERY_RE, TIMESTAMP_RE, type WebhookRecord,
} from "../webhooks/webhooks.js";
import { localGateway } from "./gateway.js";
import { HttpError, readJson, send } from "./http.js";
import { clientAddress } from "./net.js";
import { PER_CLIENT, readRawBody, SECRET_TTL_MS, SecretCache, WindowLimiter, WINDOW_MS } from "./api-product-faults.js";
import type { ApiContext, Route } from "./server.js";

/** Signed incoming webhooks (#1751): POST webhooks/:id (signed, no session) and the admin routes admin/webhooks. Every failure answers fixed text. */

const PER_HOOK = 60;
const TOO_MANY = "too many deliveries; try again in a moment";
const MOVED = "the data folder moved; the Foundry must be restarted";
const RETIRED = "this Foundry is retired";
const SECRET_DOWN = "the signature cannot be checked now; try again later";
const FAILED = "the webhook could not be handled";
const SAVE_FAILED = "the webhook cannot be saved now";
const NO_HOOK = "no such webhook";
const GONE = "the watcher of this webhook is gone";
const ISSUE_RE = /^[1-9]\d{0,8}$/;
const WATCHER_RE = /^[\w-]{1,100}$/;

/** What a delivery needs of the server (a test passes fakes). */
export interface DeliveryDeps {
  secretOf(h: WebhookRecord): string | undefined;
  watcher(id: string): { id: string; source: string } | undefined;
  kick(id: string, ticket?: string): boolean;
  nowMs: number;
  notBeforeMs: number;
  guard: ReplayGuard;
  work: PendingWork;
  /** Saves the guard and the unfinished tickets before the check starts; when it throws, nothing starts and the call is refused. */
  persist: () => void;
  log?: (m: string) => void;
}

export interface DeliveryInput {
  signature: unknown;
  timestamp: unknown;
  delivery: unknown;
  contentType: unknown;
  raw: Buffer;
}

export type DeliveryAnswer = { status: 202; body: { ok: true; watcher: string; check: "started"; ticket?: string } } | { status: number; text: string };

const refuse = (status: number, text: string): DeliveryAnswer => ({ status, text });
const SAVE_DOWN_DELIVERY = "the delivery cannot be saved now; try again later";

/**
 * The decision about one delivery. Synchronous from the guard check to the guard record (the kick returns at once), so two identical
 * deliveries cannot both start a check. A refusal leaves the guard unchanged: the same delivery id can succeed after the cause is fixed.
 */
export function acceptDelivery(d: DeliveryDeps, hook: WebhookRecord, i: DeliveryInput): DeliveryAnswer {
  if (typeof i.signature !== "string" || typeof i.timestamp !== "string" || typeof i.delivery !== "string") return refuse(401, WEBHOOK_REFUSED);
  if (!TIMESTAMP_RE.test(i.timestamp) || !DELIVERY_RE.test(i.delivery)) return refuse(401, WEBHOOK_REFUSED);
  let secret: string | undefined;
  try {
    secret = d.secretOf(hook);
  } catch {
    return refuse(503, SECRET_DOWN);
  }
  if (secret === undefined) {
    d.log?.(`webhooks: no secret for ${hook.id}`);
    return refuse(401, WEBHOOK_REFUSED);
  }
  const checked = checkDelivery({
    hookId: hook.id, secret, raw: i.raw, signature: i.signature, timestamp: i.timestamp, delivery: i.delivery,
    nowMs: d.nowMs, notBeforeMs: d.notBeforeMs, guard: d.guard,
  });
  if (!checked.ok) return refuse(checked.status, checked.text);
  if (i.raw.length > 0 && !(typeof i.contentType === "string" && i.contentType.startsWith("application/json"))) return refuse(415, "expected application/json");
  const body = parseWebhookBody(i.raw);
  if (!body) return refuse(400, 'the body must be empty, {} or { "ticket": "<key>" }');
  const watcher = d.watcher(hook.watcher);
  if (!watcher || watcher.source === "monitor") return refuse(409, GONE);
  const ticket = body.ticket;
  if (ticket !== undefined) {
    if (watcher.source !== "issues") return refuse(400, "this watcher takes no ticket");
    if (!ISSUE_RE.test(ticket)) return refuse(400, "the ticket must be an issue number");
  }
  // The delivery is reserved and saved, with its ticket as unfinished work, before the check starts. A save that fails starts nothing and
  // answers 503 (fail closed), so a restart can never forget a delivery that started a check. A stop after the save loses nothing either:
  // the watcher checks when it starts and gets the ticket again (`resumeWebhookWork`). A refusal by the watcher gives both back.
  const key = deliveryKey(hook.id, i.delivery);
  const work: TicketWork | undefined = ticket === undefined ? undefined : { hook: hook.id, watcher: watcher.id, ticket };
  recordDelivery(d.guard, hook.id, i.delivery, i.timestamp, d.nowMs);
  const added = work !== undefined && d.work.add(work);
  const giveBack = () => {
    d.guard.release(key);
    if (work && added) d.work.remove(work); // one that waited already belongs to an earlier delivery
  };
  try {
    d.persist();
  } catch {
    giveBack();
    d.log?.(`webhooks: the delivery of ${hook.id} could not be saved; nothing was started`);
    return refuse(503, SAVE_DOWN_DELIVERY);
  }
  if (!d.kick(watcher.id, ticket)) {
    giveBack();
    try {
      d.persist();
    } catch {
      // the saved file still holds the reservation until it expires: a repeat within that time is answered 409 (logged here)
      d.log?.(`webhooks: the reservation of a refused delivery of ${hook.id} could not be removed from the saved file`);
    }
    return refuse(409, "the watcher is not running now");
  }
  d.log?.(`webhooks: ${hook.id} started the check of watcher ${watcher.id}${ticket !== undefined ? ` for ticket ${ticket}` : ""}`);
  return { status: 202, body: { ok: true, watcher: watcher.id, check: "started", ...(ticket !== undefined ? { ticket } : {}) } };
}

interface State {
  clients: WindowLimiter;
  hooks: WindowLimiter;
  secrets: SecretCache;
  guard: ReplayGuard;
  work: PendingWork;
}
/** What the hand-over of saved tickets uses of the server context (an `ApiContext` fits). */
export interface WorkContext {
  opts: { log?: (msg: string) => void; signInClock?: () => number };
  watchers: { kickNow(id: string, ticket?: string): boolean };
}
const states = new WeakMap<WorkContext, State>();
const clock = (ctx: WorkContext): number => (ctx.opts.signInClock ?? Date.now)();
/** Per watcher whose hand-over is unfinished: the tickets still to hand over (undefined: all saved ones). Apart from `State`, as `stateOf` may be what fails. */
const unresumed = new WeakMap<WorkContext, Map<string, Set<string> | undefined>>();
function owedOf(ctx: WorkContext): Map<string, Set<string> | undefined> {
  let m = unresumed.get(ctx);
  if (!m) {
    m = new Map();
    unresumed.set(ctx, m);
  }
  return m;
}
function stateOf(ctx: WorkContext): State {
  let s = states.get(ctx);
  if (!s) {
    // The deliveries accepted before a restart are read back: a failure here refuses the call (nothing is remembered) and is tried again.
    s = { clients: new WindowLimiter(PER_CLIENT, WINDOW_MS), hooks: new WindowLimiter(PER_HOOK, WINDOW_MS, 200), secrets: new SecretCache(SECRET_TTL_MS), ...loadDeliveries(clock(ctx)) };
    states.set(ctx, s);
  }
  return s;
}

/**
 * Watcher `id` was started: it gets the saved tickets no check has finished. Looking at a ticket twice is harmless, as every check applies
 * the same gates. A ticket of a webhook deleted meanwhile is dropped. Never throws.
 */
export function resumeWebhookWork(ctx: WorkContext, id: string): void {
  owedOf(ctx).delete(id); // a new start hands over every saved ticket
  takeUp(ctx, id);
}

function takeUp(ctx: WorkContext, id: string): void {
  try {
    const st = stateOf(ctx);
    const owed = owedOf(ctx);
    const only = owed.get(id); // tickets the watcher refused before; undefined: all saved tickets
    const mine = st.work.of(id).filter((w) => !only || only.has(w.ticket));
    const gone = mine.filter((w) => !findWebhook(w.hook));
    if (gone.length > 0) {
      for (const w of gone) st.work.remove(w);
      try {
        saveDeliveries(st.guard, st.work, clock(ctx));
      } catch (e) {
        // the file still holds them: put them back, so the next try drops and saves them again
        for (const w of gone) st.work.add(w);
        throw e;
      }
    }
    const refused = new Set<string>();
    for (const w of mine) {
      if (gone.includes(w)) continue;
      if (ctx.watchers.kickNow(id, w.ticket)) ctx.opts.log?.(`webhooks: watcher ${id} looks again at ticket ${w.ticket}, which no check had finished`);
      else refused.add(w.ticket);
    }
    // a refused ticket (watcher full or stopped) is tried again at the end of a later check; a new start hands over everything anyway
    if (refused.size > 0) owed.set(id, refused);
    else owed.delete(id);
  } catch (e) {
    // `only` stays as it was: nothing is lost, everything not yet handed over is tried again
    if (!owedOf(ctx).has(id)) owedOf(ctx).set(id, undefined);
    ctx.opts.log?.(`! webhooks: the unfinished tickets of watcher ${id} could not be taken up (${errorName(e)}); the end of its next check tries again`);
  }
}

/** After a check of watcher `id`: takes up its saved tickets again if that failed before. Never throws. */
export function retryWebhookWork(ctx: WorkContext, id: string): void {
  try {
    if (owedOf(ctx).has(id)) takeUp(ctx, id);
  } catch {
    // takeUp does not throw; nothing to do
  }
}

/** A check that looked at the ticket ended well: it is no unfinished work any more. Never throws. */
export function webhookTicketDone(ctx: WorkContext, id: string, ticket: string): void {
  try {
    const st = stateOf(ctx);
    if (st.work.done(id, ticket)) saveDeliveries(st.guard, st.work, clock(ctx));
  } catch (e) {
    // the file still holds the ticket: at worst it is looked at once more after a restart
    ctx.opts.log?.(`webhooks: a finished ticket of watcher ${id} could not be saved (${errorName(e)})`);
  }
}

/** A refusal before the body is read: the connection is not reused, as the rest of the body is not read. */
const early = (status: number, text: string, extra: Record<string, string> = {}) => new HttpError(status, text, { connection: "close", ...extra });
const errorName = (e: unknown): string => (e instanceof Error ? e.name : "error");
const header = (req: IncomingMessage, name: string): unknown => req.headers[name];

async function handleDelivery(ctx: ApiContext, req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  const log = ctx.opts.log;
  const st = stateOf(ctx);
  const nowMs = (ctx.opts.signInClock ?? Date.now)();
  if (homeMoved()) throw early(503, MOVED);
  if (retiredState(process.env.FACTORY_HOME ?? factoryHome())) throw early(409, RETIRED);
  const client = clientAddress(req.socket.remoteAddress ?? "unknown", req.headers["x-forwarded-for"], localGateway());
  const byClient = st.clients.take(client, nowMs);
  if (!byClient.ok) throw early(429, TOO_MANY, { "retry-after": String(byClient.retryAfterS) });
  if (!WEBHOOK_ID_RE.test(id)) throw early(401, WEBHOOK_REFUSED);
  let hook: WebhookRecord | undefined;
  try {
    hook = findWebhook(id);
  } catch (e) {
    log?.(`webhooks: the webhook list cannot be read (${errorName(e)})`);
    throw early(503, SECRET_DOWN);
  }
  if (!hook) throw early(401, WEBHOOK_REFUSED);
  const byHook = st.hooks.take(id, nowMs);
  if (!byHook.ok) throw early(429, TOO_MANY, { "retry-after": String(byHook.retryAfterS) });
  const signature = header(req, SIGNATURE_HEADER);
  const timestamp = header(req, TIMESTAMP_HEADER);
  const delivery = header(req, DELIVERY_HEADER);
  if (typeof signature !== "string" || !/^sha256=[0-9a-fA-F]{64}$/.test(signature)) throw early(401, WEBHOOK_REFUSED);
  if (typeof timestamp !== "string" || !TIMESTAMP_RE.test(timestamp)) throw early(401, WEBHOOK_REFUSED);
  if (typeof delivery !== "string" || !DELIVERY_RE.test(delivery)) throw early(401, WEBHOOK_REFUSED);
  const declared = Number.parseInt(req.headers["content-length"] ?? "", 10);
  if (!Number.isNaN(declared) && declared > MAX_WEBHOOK_BYTES) throw early(413, "the body is too large");
  const raw = await readRawBody(req, MAX_WEBHOOK_BYTES, "the body is too large");

  // The upload may have taken a while: the clock is read again, and the webhook is looked up again (it may be deleted meanwhile).
  const after = (ctx.opts.signInClock ?? Date.now)();
  let current: WebhookRecord | undefined;
  try {
    current = findWebhook(id);
  } catch (e) {
    log?.(`webhooks: the webhook list cannot be read (${errorName(e)})`);
    throw new HttpError(503, SECRET_DOWN);
  }
  if (!current) {
    st.secrets.forget(id);
    throw new HttpError(401, WEBHOOK_REFUSED);
  }
  const answer = acceptDelivery(
    {
      secretOf: (h) => st.secrets.get(h.id, after, () => webhookSecret(h)),
      watcher: (wid) => ctx.config().watchers.find((w) => w.id === wid),
      kick: (wid, t) => ctx.watchers.kickNow(wid, t),
      nowMs: after,
      notBeforeMs: performance.timeOrigin,
      guard: st.guard,
      work: st.work,
      persist: () => saveDeliveries(st.guard, st.work, after),
      ...(log ? { log } : {}),
    },
    current,
    { signature, timestamp, delivery, contentType: req.headers["content-type"], raw },
  );
  if ("text" in answer) throw new HttpError(answer.status, answer.text);
  send(res, answer.status, answer.body);
}

/** POST /api/webhooks/:id: needs no session; the signature is the check. Whatever goes wrong that is not named is answered with fixed text. */
export async function webhookRoute(ctx: ApiContext, req: IncomingMessage, res: ServerResponse, seg: string[], method: string): Promise<boolean> {
  if (method !== "POST" || seg[0] !== "webhooks" || seg.length !== 2) return false;
  try {
    await handleDelivery(ctx, req, res, seg[1] ?? "");
  } catch (e) {
    if (e instanceof HttpError) throw e;
    ctx.opts.log?.(`webhooks: unexpected ${errorName(e)}`);
    throw new HttpError(500, FAILED);
  }
  return true;
}

/** What the admin sees of a webhook: never the secret, the credential id or a fingerprint. */
function view(ctx: ApiContext, h: WebhookRecord) {
  const missing = !ctx.config().watchers.some((w) => w.id === h.watcher && w.source !== "monitor");
  return { id: h.id, watcher: h.watcher, created: h.created, by: h.by, path: `/api/webhooks/${h.id}`, ...(missing ? { watcherMissing: true } : {}) };
}

const SIGNATURE_NOTE = "HMAC-SHA256 of <timestamp>.<delivery>.<body>, as sha256=<hex>";

/** GET, POST admin/webhooks and DELETE admin/webhooks/:id (admins only; the table decides who may call). */
export const webhookAdminRoutes: Route = async (ctx, req, res, seg, method, user) => {
  if (seg[0] !== "admin" || seg[1] !== "webhooks") return false;
  if (seg.length === 2 && method === "GET") {
    try {
      send(res, 200, { webhooks: listWebhooks().map((h) => view(ctx, h)) });
    } catch (e) {
      ctx.opts.log?.(`webhooks: the list cannot be read (${errorName(e)})`);
      throw new HttpError(503, SAVE_FAILED);
    }
    return true;
  }
  if (seg.length === 2 && method === "POST") {
    const body = await readJson(req);
    const wid = body.watcher;
    const watcher = typeof wid === "string" && WATCHER_RE.test(wid) ? ctx.config().watchers.find((w) => w.id === wid && w.source !== "monitor") : undefined;
    if (!watcher || Object.keys(body).length !== 1) throw new HttpError(400, "watcher must be the id of a repository watcher");
    try {
      const made = createWebhook({ watcher: watcher.id, by: user.id });
      // The secret is a stored credential now, so `send` would hide it (it keeps only public keys). This one answer is the one place it
      // is shown, so it is written directly: the other fields are ids, a time and fixed text.
      res.writeHead(201, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ webhook: view(ctx, made.hook), secret: made.secret, signature: SIGNATURE_NOTE }));
    } catch (e) {
      if (e instanceof WebhookError && e.code === "full") throw new HttpError(409, e.message);
      ctx.opts.log?.(`webhooks: a webhook could not be saved (${e instanceof StoreError || e instanceof KeyError || e instanceof CredentialError || e instanceof WebhookError ? e.name : errorName(e)})`);
      throw new HttpError(503, SAVE_FAILED);
    }
    return true;
  }
  if (seg.length === 3 && method === "DELETE") {
    const id = seg[2] ?? "";
    if (!WEBHOOK_ID_RE.test(id)) throw new HttpError(404, NO_HOOK);
    let r: ReturnType<typeof deleteWebhook>;
    // The cached secret goes before and after the removal, so no call is served from it once a delete has begun.
    states.get(ctx)?.secrets.forget(id);
    try {
      r = deleteWebhook(id, user.id);
      states.get(ctx)?.secrets.forget(id);
    } catch (e) {
      states.get(ctx)?.secrets.forget(id);
      ctx.opts.log?.(`webhooks: a webhook could not be removed (${errorName(e)})`);
      throw new HttpError(503, "the webhook cannot be removed now; delete again");
    }
    if (r.pending) throw new HttpError(503, "removal not finished; delete again");
    if (!r.removed) throw new HttpError(404, NO_HOOK);
    send(res, 200, { removed: id });
    return true;
  }
  return false;
};
