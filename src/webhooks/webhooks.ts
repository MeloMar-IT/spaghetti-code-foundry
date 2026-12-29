import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { appendAuditLocked, prepareAuditLocked } from "../auth/audit.js";
import { dataHome, readJsonFile, withAuthLock, writeJsonFile } from "../auth/store.js";
import { addCredentialLocked, CredentialError, readSecret, removeCredentialsLocked } from "../credentials/store.js";
import { signatureOk } from "../product-faults/model.js";

/** Signed incoming webhooks (#1751): a webhook starts the check of one repository watcher. The secret is an encrypted credential; this file holds only ids. */

export const WEBHOOKS_FILE = "webhooks.json";
export const MAX_WEBHOOKS = 100;
export const MAX_WEBHOOK_BYTES = 16_384;
/** How far back and forward a timestamp may be, in seconds. */
export const PAST_S = 300;
export const FUTURE_S = 60;
export const WEBHOOK_ID_RE = /^[0-9a-f]{24}$/;
export const DELIVERY_RE = /^[A-Za-z0-9._-]{1,100}$/;
export const TIMESTAMP_RE = /^\d{1,12}$/;
export const SIGNATURE_HEADER = "x-foundry-signature";
export const TIMESTAMP_HEADER = "x-foundry-timestamp";
export const DELIVERY_HEADER = "x-foundry-delivery";
/** One text for every refusal of a signature, an unknown webhook or a missing secret, so a caller cannot probe. */
export const WEBHOOK_REFUSED = "the signature is missing or does not match";
export const MAX_GUARD = 50_000;

const HookRecord = z
  .object({
    id: z.string().regex(WEBHOOK_ID_RE),
    watcher: z.string().min(1).max(100),
    owner: z.uuid(),
    credential: z.uuid(),
    created: z.iso.datetime(),
    by: z.uuid(),
    /** Set while the creation is not finished: the webhook does not exist yet, and `recoverWebhooks` undoes it. */
    pending: z.literal(true).optional(),
  })
  .strict();
const FileSchema = z.object({ version: z.literal(1), hooks: z.array(HookRecord) }).strict();

export type WebhookRecord = z.infer<typeof HookRecord>;
type HookFile = z.infer<typeof FileSchema>;

export const webhooksPath = (): string => join(dataHome(), WEBHOOKS_FILE);
const EMPTY: HookFile = { version: 1, hooks: [] };
const readFile = (): HookFile => readJsonFile(webhooksPath(), FileSchema, EMPTY);

/** The finished webhooks. Throws StoreError when the file cannot be read. */
export const listWebhooks = (): WebhookRecord[] => readFile().hooks.filter((h) => !h.pending);
export const findWebhook = (id: string): WebhookRecord | undefined => listWebhooks().find((h) => h.id === id);

export class WebhookError extends Error {
  constructor(
    public code: "full" | "audit",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "WebhookError";
  }
}

/** Writes the file without webhook `id`, or with `hook` in its place. Only inside withAuthLock. */
function putLocked(id: string, hook?: WebhookRecord): void {
  const others = readFile().hooks.filter((h) => h.id !== id);
  writeJsonFile(webhooksPath(), { version: 1, hooks: hook ? [...others, hook] : others });
}

/**
 * Undoes one creation that did not finish: its credential, then its record. An audit line of the removal is written when the line of the
 * creation may be in the log (`audited`). When a part fails the record stays pending, and the next call tries again.
 */
function undoLocked(hook: WebhookRecord, audited: boolean): void {
  if (audited) appendAuditLocked(hook.by, { action: "credential-remove", result: "ok", target: `webhook:${hook.id}`, detail: `watcher ${hook.watcher} (creation not finished)` });
  if (removeCredentialsLocked(hook.owner, hook.credential).oldKeysLeft > 0) return;
  putLocked(hook.id);
}

function recoverLocked(): number {
  const pending = readFile().hooks.filter((h) => h.pending);
  for (const h of pending) undoLocked(h, true);
  return pending.length;
}

/** Undoes the creations a stop cut off (at the start of the server, and before every create and delete). Returns how many it found. */
export function recoverWebhooks(): number {
  if (!readFile().hooks.some((h) => h.pending)) return 0;
  return withAuthLock(recoverLocked);
}

/**
 * Creates a webhook for `watcher`: an id and a secret (64 hex characters, from node:crypto). The secret is stored as a `token` credential
 * of `by`. The record is written first, as pending, and finished last: a stop anywhere in between leaves a pending record, which is no
 * webhook and is undone by `recoverWebhooks`. A failure undoes everything and returns nothing.
 */
export function createWebhook(o: { watcher: string; by: string }): { hook: WebhookRecord; secret: string } {
  return withAuthLock(() => {
    recoverLocked();
    const file = readFile();
    if (file.hooks.length >= MAX_WEBHOOKS) throw new WebhookError("full", `at most ${MAX_WEBHOOKS} webhooks`);
    const id = randomBytes(12).toString("hex");
    const secret = randomBytes(32).toString("hex");
    const credential = randomUUID();
    const audit = prepareAuditLocked(o.by, { action: "credential-add", result: "ok", target: `webhook:${id}`, detail: `watcher ${o.watcher}` });
    const hook: WebhookRecord = { id, watcher: o.watcher, owner: o.by, credential, created: new Date().toISOString(), by: o.by };
    let audited = false;
    try {
      putLocked(id, { ...hook, pending: true });
      addCredentialLocked({ id: credential, userId: o.by, type: "token", name: `webhook:${id}`, secret });
      try {
        audit.write();
      } catch (e) {
        throw new WebhookError("audit", "the audit line could not be written", { cause: e });
      }
      audited = true;
      putLocked(id, hook);
      return { hook, secret };
    } catch (e) {
      try {
        undoLocked(hook, audited);
      } catch {
        // the pending record stays: the next create, delete or start undoes it, and the first error is the one to tell
      }
      throw e;
    } finally {
      audit.close();
    }
  });
}

/**
 * Removes a webhook: the credential first, the record last. While old keys of the credential store could not be removed the record stays
 * (`pending`), and a repeat call finishes the cleanup.
 */
export function deleteWebhook(id: string, by: string): { removed: boolean; pending?: true } {
  return withAuthLock(() => {
    recoverLocked();
    const hook = findWebhook(id);
    if (!hook) return { removed: false };
    const audit = prepareAuditLocked(by, { action: "credential-remove", result: "ok", target: `webhook:${id}`, detail: `watcher ${hook.watcher}` });
    try {
      // The audit line comes first: when it cannot be written nothing has changed and a repeat is safe. A repeat after a half-done
      // removal may write a second line, which is better than none.
      audit.write();
      const r = removeCredentialsLocked(hook.owner, hook.credential);
      if (r.oldKeysLeft > 0) return { removed: false, pending: true as const };
      putLocked(id);
      return { removed: true };
    } finally {
      audit.close();
    }
  });
}

/** The secret of a webhook, or undefined when its credential is gone (or its owner). Other failures are thrown. */
export function webhookSecret(hook: WebhookRecord): string | undefined {
  try {
    return readSecret(hook.owner, hook.credential);
  } catch (e) {
    if (e instanceof CredentialError && e.code === "not-found") return undefined;
    throw e;
  }
}

/** The text that is signed: `<timestamp>.<delivery>.<body>`. */
export function signedText(timestamp: string, delivery: string, raw: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`${timestamp}.${delivery}.`, "utf8"), raw]);
}

/** The header value of a delivery: `sha256=<hex>`. */
export function signDelivery(secret: string, timestamp: string, delivery: string, raw: Buffer): string {
  return `sha256=${createHmac("sha256", secret).update(signedText(timestamp, delivery, raw)).digest("hex")}`;
}

/** The accepted delivery ids, each kept until its timestamp is outside the window. Capped; saved with `saveDeliveries`. */
export class ReplayGuard {
  private readonly held = new Map<string, number>();
  constructor(private readonly max: number = MAX_GUARD) {}

  private prune(now: number): void {
    for (const [k, until] of this.held) if (until <= now) this.held.delete(k);
  }

  seen(key: string, now: number): boolean {
    const until = this.held.get(key);
    return until !== undefined && until > now;
  }

  hasRoom(now: number): boolean {
    this.prune(now);
    return this.held.size < this.max;
  }

  add(key: string, untilMs: number, now: number): void {
    this.prune(now);
    this.held.set(key, untilMs);
  }

  /** Gives a reservation back (a refused or failed start), so the same delivery id can be used again. */
  release(key: string): void {
    this.held.delete(key);
  }

  /** The entries that are still valid, for saving. */
  entries(now: number): [string, number][] {
    this.prune(now);
    return [...this.held];
  }

  /** Takes in entries read from the file (those still valid; at most `max`). */
  restore(list: readonly (readonly [string, number])[], now: number): void {
    for (const [k, until] of list) if (until > now && this.held.size < this.max) this.held.set(k, until);
  }
}

const WorkSchema = z.object({ hook: z.string().regex(WEBHOOK_ID_RE), watcher: z.string().min(1).max(100), ticket: z.string().min(1).max(100) }).strict();
/** A ticket a webhook asked a watcher to look at. */
export type TicketWork = z.infer<typeof WorkSchema>;
const workKey = (w: TicketWork): string => `${w.hook}:${w.watcher}:${w.ticket}`;

/**
 * The tickets no check has finished yet, saved together with the deliveries: a stop anywhere between the reservation and the end of the
 * check leaves them in the file, and the watcher gets them again when it starts. They do not expire. A call without a ticket needs no
 * entry: every watcher checks when it starts. Small by itself: a watcher takes only a few waiting tickets (see `Watcher.kick`).
 */
export class PendingWork {
  private readonly items = new Map<string, TicketWork>();

  /** False when it waits already. */
  add(w: TicketWork): boolean {
    if (this.items.has(workKey(w))) return false;
    this.items.set(workKey(w), w);
    return true;
  }

  remove(w: TicketWork): void {
    this.items.delete(workKey(w));
  }

  /** The ticket is done for this watcher, whichever webhook named it. False when none waited. */
  done(watcher: string, ticket: string): boolean {
    const found = this.of(watcher).filter((w) => w.ticket === ticket);
    for (const w of found) this.remove(w);
    return found.length > 0;
  }

  of(watcher: string): TicketWork[] {
    return this.all().filter((w) => w.watcher === watcher);
  }

  all(): TicketWork[] {
    return [...this.items.values()];
  }
}

export const DELIVERIES_FILE = "webhook-deliveries.json";
const DeliveriesSchema = z
  .object({ version: z.literal(1), entries: z.array(z.tuple([z.string().max(200), z.number().int()])), work: z.array(WorkSchema) })
  .strict();
const deliveriesPath = (): string => join(dataHome(), DELIVERIES_FILE);

/** The accepted deliveries that are still inside their window and the unfinished tickets, from the file. Throws StoreError. */
export function loadDeliveries(now: number): { guard: ReplayGuard; work: PendingWork } {
  const file = readJsonFile(deliveriesPath(), DeliveriesSchema, { version: 1 as const, entries: [], work: [] });
  const guard = new ReplayGuard();
  guard.restore(file.entries, now);
  const work = new PendingWork();
  for (const w of file.work) work.add(w);
  return { guard, work };
}

/** Saves the accepted deliveries and the unfinished tickets in one write (temporary file and rename, under the auth lock). */
export function saveDeliveries(guard: ReplayGuard, work: PendingWork, now: number): void {
  withAuthLock(() => writeJsonFile(deliveriesPath(), { version: 1, entries: guard.entries(now), work: work.all() }));
}

export type DeliveryCheck = { ok: true } | { ok: false; status: 401 | 409 | 503; text: string };

const fail = (status: 401 | 409 | 503, text: string): DeliveryCheck => ({ ok: false, status, text });

/** The key of a delivery in the guard. */
export const deliveryKey = (hookId: string, delivery: string): string => `${hookId}:${delivery}`;

/**
 * Checks a delivery: formats, the signature, the time window, the process start, then the replay guard. Only reads the guard: the caller
 * reserves the delivery (`recordDelivery`) right before the check starts, so a refusal here does not use up a delivery id.
 */
export function checkDelivery(o: {
  hookId: string;
  secret: string;
  raw: Buffer;
  signature: string;
  timestamp: string;
  delivery: string;
  nowMs: number;
  notBeforeMs: number;
  guard: ReplayGuard;
}): DeliveryCheck {
  if (!TIMESTAMP_RE.test(o.timestamp) || !DELIVERY_RE.test(o.delivery)) return fail(401, WEBHOOK_REFUSED);
  if (!signatureOk(o.secret, signedText(o.timestamp, o.delivery, o.raw), o.signature)) return fail(401, WEBHOOK_REFUSED);
  const ts = Number.parseInt(o.timestamp, 10);
  const nowS = Math.trunc(o.nowMs / 1000);
  if (ts < nowS - PAST_S || ts > nowS + FUTURE_S || ts < Math.floor(o.notBeforeMs / 1000)) return fail(401, "the timestamp is too old or not yet valid");
  if (o.guard.seen(deliveryKey(o.hookId, o.delivery), o.nowMs)) return fail(409, "this delivery was received already");
  if (!o.guard.hasRoom(o.nowMs)) return fail(503, "too many deliveries; try again in a moment");
  return { ok: true };
}

/** Remembers an accepted delivery until its timestamp is outside the window. */
export function recordDelivery(guard: ReplayGuard, hookId: string, delivery: string, timestamp: string, nowMs: number): void {
  guard.add(deliveryKey(hookId, delivery), (Number.parseInt(timestamp, 10) + PAST_S + 1) * 1000, nowMs);
}

const TicketSchema = z
  .object({
    ticket: z.union([z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/), z.number().int().positive().max(999_999_999)]).optional(),
  })
  .strict();

/** The body of a delivery: empty, `{}` or `{ "ticket": "<key>" }`. Undefined when it is anything else. */
export function parseWebhookBody(raw: Buffer): { ticket?: string } | undefined {
  if (raw.length === 0) return {};
  let value: unknown;
  try {
    value = JSON.parse(raw.toString("utf8"));
  } catch {
    return undefined;
  }
  const r = TicketSchema.safeParse(value);
  if (!r.success) return undefined;
  return r.data.ticket === undefined ? {} : { ticket: String(r.data.ticket) };
}
