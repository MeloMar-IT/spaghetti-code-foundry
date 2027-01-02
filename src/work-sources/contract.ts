import { z } from "zod";

/**
 * The work source contract (#1767, part 1 of #1644): a named source of work items with seven functions, the strict check of
 * what a plugin answers, and the guard every call goes through (checked arguments, a deadline, a cap of waiting calls).
 * It imports only zod, so plugins/load.ts can use it without an import cycle. Nothing a plugin says (an error text) is passed
 * on: only the fixed reasons below.
 */

export const WORK_SOURCE_TIMEOUT_MS = 30_000;
export const MAX_WAITING_CALLS = 8;
export const MAX_LIST = 1000;
export const GITHUB_SOURCE_NAME = "github";
export const WORK_SOURCE_NAME_RE = /^[a-z][a-z0-9-]{0,39}$/;
export const WORK_SOURCE_FUNCTIONS = ["listOpen", "read", "postComment", "editComment", "addStatus", "removeStatus", "isClosed"] as const;
export type WorkSourceFunction = (typeof WORK_SOURCE_FUNCTIONS)[number];
/** The four optional write functions (#2201): a source gives all of them or none. */
export const WORK_SOURCE_WRITE_FUNCTIONS = ["create", "edit", "close", "reopen"] as const;
export type WorkSourceWriteFunction = (typeof WORK_SOURCE_WRITE_FUNCTIONS)[number];
type Answer<T> = T | PromiseLike<T>;

/** What `create` is given: a new item. */
export interface NewWorkItem {
  title: string;
  body: string;
  statuses: readonly string[];
}
/** What `edit` is given: the new text, and a new title when it changes. */
export interface WorkItemEdit {
  title?: string;
  body: string;
}
export type WorkCloseReason = "completed" | "not_planned";

/** One work item of a source. */
export interface WorkItem {
  /** A positive whole number, unique in the source. */
  id: number;
  title: string;
  body: string;
  /** The status names (labels) the item has now. */
  statuses: string[];
  state: "open" | "closed";
  createdAt?: string;
  updatedAt?: string;
}
/**
 * A place in the list of open items, oldest first: the time of the last item taken and the ids already taken at exactly that
 * time. An item is after it when its time is later, or equal with an id that is not in `ids`.
 */
export interface WorkCursor {
  createdAt: string;
  ids: number[];
}
/** One comment on a work item. */
export interface WorkComment {
  id: string;
  author: string;
  body: string;
  createdAt: string;
  /** Written through this source by the Foundry. */
  mine: boolean;
  /** The source's id of the author (e.g. a Jira account id), when it has one. */
  authorId?: string;
}
/** The characters of an author id (1 to 128 letters, digits, `:`, `_` or `-`). */
export const WORK_AUTHOR_ID_RE = /^[A-Za-z0-9:_-]{1,128}$/;
/** What a plugin gives `api.workSource`. Every function may be synchronous or return a promise. */
export interface WorkSource {
  readonly name: string;
  /**
   * The fourth argument is optional and is one of two kinds:
   * - a number, the `offset` (#1967): skip that many items of the same list, in a fixed order; it is only given above 0. A source that
   *   ignores it answers its first items again: the watcher sees that and reads only those.
   * - a cursor, `after`: answer only the items after that cursor. A source may ignore it (the Foundry then reads only the oldest items).
   */
  listOpen(status: string, limit: number, signal: AbortSignal, from?: number | WorkCursor): Answer<WorkItem[]>;
  read(id: number, signal: AbortSignal): Answer<{ item: WorkItem; comments: WorkComment[] } | null>;
  postComment(id: number, body: string, signal: AbortSignal): Answer<{ id: string }>;
  editComment(id: number, commentId: string, body: string, signal: AbortSignal): Answer<unknown>;
  addStatus(id: number, status: string, signal: AbortSignal): Answer<unknown>;
  removeStatus(id: number, status: string, signal: AbortSignal): Answer<unknown>;
  isClosed(id: number, signal: AbortSignal): Answer<boolean>;
  /** The four writes come as a set: all four or none (#2201). `create` answers the new item, which must be open. */
  create?(item: NewWorkItem, signal: AbortSignal): Answer<WorkItem>;
  edit?(id: number, change: WorkItemEdit, signal: AbortSignal): Answer<unknown>;
  close?(id: number, reason: WorkCloseReason, signal: AbortSignal): Answer<unknown>;
  reopen?(id: number, signal: AbortSignal): Answer<unknown>;
}

/** What the Foundry calls: checked arguments, a deadline, checked answers. Rejects with WorkSourceError (or TypeError for bad arguments). */
export interface WorkSourceHandle {
  readonly name: string;
  readonly plugin: string;
  /** `from`: an offset (a number, 0 or more) or a cursor (only the items after it). */
  listOpen(status: string, limit: number, from?: number | WorkCursor): Promise<WorkItem[]>;
  read(id: number): Promise<{ item: WorkItem; comments: WorkComment[] } | null>;
  /** Answers the id of the new comment. */
  postComment(id: number, body: string): Promise<string>;
  editComment(id: number, commentId: string, body: string): Promise<void>;
  addStatus(id: number, status: string): Promise<void>;
  removeStatus(id: number, status: string): Promise<void>;
  isClosed(id: number): Promise<boolean>;
  /** Rejects with a WorkSourceError ("is not supported") when the source has no writes. */
  create(item: NewWorkItem): Promise<WorkItem>;
  edit(id: number, change: WorkItemEdit): Promise<void>;
  close(id: number, reason: WorkCloseReason): Promise<void>;
  reopen(id: number): Promise<void>;
}

export class WorkSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkSourceError";
  }
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const MAX_TEXT = 100_000;

/** Why `source` is not a work source, in fixed words; undefined when it is one. */
export function workSourceProblem(source: unknown): string | undefined {
  if (!source || typeof source !== "object") return "the source must be an object";
  const s = source as Record<string, unknown>;
  const name = s.name;
  if (name === undefined || name === null || name === "") return "the source needs a name";
  if (typeof name !== "string" || !WORK_SOURCE_NAME_RE.test(name)) return "the name must be 1 to 40 lower-case letters, digits or dashes, starting with a letter";
  if (name === GITHUB_SOURCE_NAME) return `the name "${GITHUB_SOURCE_NAME}" is the built-in source`;
  for (const fn of WORK_SOURCE_FUNCTIONS) {
    if (s[fn] === undefined) return `${fn}() is missing`;
    if (typeof s[fn] !== "function") return `${fn} must be a function`;
  }
  let writes = 0;
  for (const fn of WORK_SOURCE_WRITE_FUNCTIONS) {
    if (s[fn] === undefined) continue;
    if (typeof s[fn] !== "function") return `${fn} must be a function`;
    writes++;
  }
  if (writes > 0 && writes < WORK_SOURCE_WRITE_FUNCTIONS.length) return "create(), edit(), close() and reopen() come as a set: give all four or none";
  return undefined;
}

/**
 * Reads each part of `source` once and checks that copy; the copy is what gets supplied. So a getter that answers something else
 * later (a name that is `fake` at the check and `github` at the registration) has no effect. A getter that throws is a problem too.
 */
export function readWorkSource(source: unknown): { source: WorkSource } | { problem: string } {
  if (!source || typeof source !== "object") return { problem: "the source must be an object" };
  const s = source as Record<string, unknown>;
  let copy: Record<string, unknown>;
  try {
    copy = {
      name: s.name,
      listOpen: s.listOpen,
      read: s.read,
      postComment: s.postComment,
      editComment: s.editComment,
      addStatus: s.addStatus,
      removeStatus: s.removeStatus,
      isClosed: s.isClosed,
      create: s.create,
      edit: s.edit,
      close: s.close,
      reopen: s.reopen,
    };
  } catch {
    return { problem: "the source could not be read" };
  }
  const problem = workSourceProblem(copy);
  if (problem) return { problem };
  // workSourceProblem has just checked the name, each of the seven functions and the set of four writes of this copy
  return { source: copy as unknown as WorkSource };
}

const text =(max: number, min = 0) => z.string().min(min).max(max);
const label = (max: number) => z.string().min(1).max(max).refine((s) => !CONTROL.test(s), "has a control character");
const date = z.string().max(40).refine((s) => !Number.isNaN(Date.parse(s)), "is not a date");
export const MAX_COMMENTS = 5000;

const ItemSchema = z.object({
  id: z.number().int().positive().refine((n) => Number.isSafeInteger(n)),
  title: label(1000),
  body: text(MAX_TEXT).optional(),
  statuses: z.array(label(100)).max(100),
  state: z.enum(["open", "closed"]),
  createdAt: date.optional(),
  updatedAt: date.optional(),
});
const CommentSchema = z.object({
  id: label(100),
  author: label(100),
  body: text(MAX_TEXT),
  createdAt: date,
  mine: z.boolean(),
  authorId: z.string().regex(WORK_AUTHOR_ID_RE).optional(),
});
const ReadSchema = z.object({ item: ItemSchema, comments: z.array(CommentSchema).max(MAX_COMMENTS) });
const PostedSchema = z.object({ id: label(100) });

function toItem(d: z.infer<typeof ItemSchema>): WorkItem {
  return {
    id: d.id,
    title: d.title,
    body: d.body ?? "",
    statuses: [...d.statuses],
    state: d.state,
    ...(d.createdAt !== undefined ? { createdAt: d.createdAt } : {}),
    ...(d.updatedAt !== undefined ? { updatedAt: d.updatedAt } : {}),
  };
}

/** A copy of a valid item (extra fields dropped); undefined when `value` is not one. Never throws. */
export function parseWorkItem(value: unknown): WorkItem | undefined {
  try {
    const p = ItemSchema.safeParse(value);
    return p.success ? toItem(p.data) : undefined;
  } catch {
    return undefined;
  }
}
/** A copy of a valid comment; undefined when `value` is not one. Never throws. */
export function parseWorkComment(value: unknown): WorkComment | undefined {
  try {
    const p = CommentSchema.safeParse(value);
    return p.success ? { ...p.data } : undefined;
  } catch {
    return undefined;
  }
}

function firstProblem(schema: z.ZodType, value: unknown): string | undefined {
  try {
    const p = schema.safeParse(value);
    if (p.success) return undefined;
    const issue = p.error.issues[0];
    if (!issue) return "the value is not valid";
    const path = issue.path.map((k) => String(k)).join(".");
    return `${path === "" ? "the value" : path}: ${issue.message}`;
  } catch {
    return "the value is not valid";
  }
}
/** Why `value` is not a valid item, as "<field>: <reason>"; undefined when it is valid. Never throws. */
export function workItemProblem(value: unknown): string | undefined {
  return firstProblem(ItemSchema, value);
}
/** Why `value` is not a valid comment, as "<field>: <reason>"; undefined when it is valid. Never throws. */
export function workCommentProblem(value: unknown): string | undefined {
  return firstProblem(CommentSchema, value);
}

/** The most ids a cursor holds. */
export const MAX_CURSOR_IDS = 1000;

/** True when `item` comes after the cursor; false when it has no usable time. */
export function isAfterCursor(item: Pick<WorkItem, "createdAt" | "id">, c: WorkCursor): boolean {
  if (item.createdAt === undefined) return false;
  const t = Date.parse(item.createdAt);
  const at = Date.parse(c.createdAt);
  if (Number.isNaN(t) || Number.isNaN(at)) return false;
  return t > at || (t === at && !c.ids.includes(item.id));
}

// ---- argument checks (TypeError, before the plugin is called) ----
function checkCursor(v: unknown): WorkCursor {
  const bad = () => new TypeError(`the cursor must have createdAt (a date) and ids (up to ${MAX_CURSOR_IDS} positive whole numbers)`);
  if (!v || typeof v !== "object" || Array.isArray(v)) throw bad();
  const { createdAt, ids } = v as Record<string, unknown>;
  if (typeof createdAt !== "string" || createdAt.length > 40 || Number.isNaN(Date.parse(createdAt))) throw bad();
  if (!Array.isArray(ids) || ids.length > MAX_CURSOR_IDS) throw bad();
  const copy: number[] = [];
  for (const x of ids as unknown[]) {
    if (typeof x !== "number" || !Number.isSafeInteger(x) || x < 1) throw bad();
    copy.push(x);
  }
  return { createdAt, ids: copy };
}
function checkId(id: unknown): number {
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) throw new TypeError("the item id must be a positive whole number");
  return id;
}
function checkLabel(v: unknown, what: string): string {
  if (typeof v !== "string" || v.length < 1 || v.length > 100 || CONTROL.test(v)) throw new TypeError(`${what} must be 1 to 100 characters without control characters`);
  return v;
}
function checkBody(v: unknown): string {
  if (typeof v !== "string" || v.length > MAX_TEXT) throw new TypeError(`the text must be a string of at most ${MAX_TEXT} characters`);
  return v;
}
function checkTitle(v: unknown): string {
  if (typeof v !== "string" || v.length < 1 || v.length > 1000 || CONTROL.test(v)) throw new TypeError("the title must be 1 to 1000 characters without control characters");
  return v;
}
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
function checkNewItem(v: unknown): NewWorkItem {
  if (!isPlainObject(v)) throw new TypeError("the new item must be an object");
  const title = checkTitle(v.title);
  const body = checkBody(v.body);
  const list = v.statuses;
  if (!Array.isArray(list) || list.length > 100) throw new TypeError("the statuses must be a list of at most 100 names");
  const statuses: string[] = [];
  for (const x of list as unknown[]) {
    const st = checkLabel(x, "a status");
    if (statuses.includes(st)) throw new TypeError("the statuses must not repeat");
    statuses.push(st);
  }
  return Object.freeze({ title, body, statuses: Object.freeze(statuses) });
}
function checkEdit(v: unknown): WorkItemEdit {
  if (!isPlainObject(v)) throw new TypeError("the change must be an object");
  const body = checkBody(v.body);
  if (v.title === undefined) return Object.freeze({ body });
  return Object.freeze({ title: checkTitle(v.title), body });
}
function checkReason(v: unknown): WorkCloseReason {
  if (v !== "completed" && v !== "not_planned") throw new TypeError('the reason must be "completed" or "not_planned"');
  return v;
}
function checkLimit(v: unknown): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1 || v > MAX_LIST) throw new TypeError(`the limit must be a whole number from 1 to ${MAX_LIST}`);
  return v;
}
function checkOffset(v: unknown): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw new TypeError("the offset must be a whole number, 0 or more");
  return v;
}

// ---- the registry ----
interface Registration {
  owner: string;
  plugin: string;
  name: string;
  fns: Readonly<WorkSource>;
  report: (reason: string) => void;
  reported: Set<string>;
  waiting: number;
  disposed: boolean;
}
const registry = new Map<string, Registration>();

/** Takes the name. `workSourceProblem` must have passed already. */
export function supplyWorkSource(s: { owner: string; plugin: string; source: WorkSource; report: (reason: string) => void }): "ok" | { taken: string } {
  const name = s.source.name;
  const held = registry.get(name);
  if (held) return { taken: held.plugin };
  // the functions are bound now: a plugin that changes its object later has no effect
  const src = s.source;
  const fns = Object.freeze({
    name,
    listOpen: src.listOpen.bind(src),
    read: src.read.bind(src),
    postComment: src.postComment.bind(src),
    editComment: src.editComment.bind(src),
    addStatus: src.addStatus.bind(src),
    removeStatus: src.removeStatus.bind(src),
    isClosed: src.isClosed.bind(src),
    ...(src.create ? { create: src.create.bind(src) } : {}),
    ...(src.edit ? { edit: src.edit.bind(src) } : {}),
    ...(src.close ? { close: src.close.bind(src) } : {}),
    ...(src.reopen ? { reopen: src.reopen.bind(src) } : {}),
  });
  registry.set(name, { owner: s.owner, plugin: s.plugin, name, fns, report: s.report, reported: new Set(), waiting: 0, disposed: false });
  return "ok";
}

/** Removes the sources of this owner; handles kept from before refuse every call. */
export function disposeWorkSources(owner: string): void {
  for (const [name, r] of registry) {
    if (r.owner !== owner) continue;
    r.disposed = true;
    registry.delete(name);
  }
}

export function limitText(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${Math.round(ms / 1000)} s`;
}

function fail(reg: Registration, reason: string): WorkSourceError {
  const message = `work source "${reg.name}": ${reason}`;
  if (!reg.reported.has(reason)) {
    reg.reported.add(reason);
    try {
      reg.report(message);
    } catch {
      /* a failing report must not reach the caller */
    }
  }
  return new WorkSourceError(message);
}

/** The guarded call: a deadline with an abort, a cap of waiting calls, a checked answer. */
async function call<T>(reg: Registration, fn: WorkSourceFunction | WorkSourceWriteFunction,timeoutMs: number, invoke: (signal: AbortSignal) => unknown, check: (v: unknown) => T | undefined): Promise<T> {
  if (reg.disposed) throw new WorkSourceError(`work source "${reg.name}" is no longer supplied`);
  if (reg.waiting >= MAX_WAITING_CALLS) throw fail(reg, `${fn}() has ${MAX_WAITING_CALLS} calls waiting`);
  const controller = new AbortController();
  reg.waiting++;
  let timer: NodeJS.Timeout | undefined;
  const started = performance.now();
  const limit = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve("timeout");
    }, timeoutMs);
    timer.unref();
  });
  let pending: Promise<unknown>;
  try {
    pending = Promise.resolve(invoke(controller.signal));
  } catch (e) {
    pending = Promise.reject(e);
  }
  // the call keeps counting as waiting until it settles, even after the deadline; the handlers also mark a late rejection as handled
  void pending.then(
    () => void reg.waiting--,
    () => void reg.waiting--,
  );
  let threw = false;
  let r: { v: unknown } | "timeout" = "timeout";
  try {
    r = await Promise.race([pending.then((v) => ({ v })), limit]);
  } catch {
    threw = true;
  } finally {
    clearTimeout(timer);
  }
  if (threw) throw fail(reg, `${fn}() failed`);
  if (r === "timeout" || performance.now() - started > timeoutMs) {
    controller.abort();
    throw fail(reg, `${fn}() did not answer within ${limitText(timeoutMs)}`);
  }
  let out: T | undefined;
  try {
    out = check(r.v);
  } catch {
    out = undefined;
  }
  if (out === undefined) throw fail(reg, `${fn}() gave an answer that is not valid`);
  return out;
}

/** The caller's mistake, not the plugin's: a fixed text, and nothing is reported. */
function unsupported(reg: Registration, fn: WorkSourceWriteFunction): WorkSourceError {
  if (reg.disposed) return new WorkSourceError(`work source "${reg.name}" is no longer supplied`);
  return new WorkSourceError(`work source "${reg.name}": ${fn}() is not supported`);
}

/** The handle of a supplied source; undefined when no plugin supplies that name. */
export function suppliedWorkSource(name: string, o?: { timeoutMs?: number }): WorkSourceHandle | undefined {
  const reg = registry.get(name);
  if (!reg) return undefined;
  const t = o?.timeoutMs ?? WORK_SOURCE_TIMEOUT_MS;
  const f = reg.fns;
  return Object.freeze({
    name: reg.name,
    plugin: reg.plugin,
    async listOpen(status: string, limit: number, from?: number | WorkCursor): Promise<WorkItem[]> {
      const s = checkLabel(status, "the status");
      const n = checkLimit(limit);
      const skip = typeof from === "number" ? checkOffset(from) : 0;
      const cur = from === undefined || typeof from === "number" ? undefined : checkCursor(from);
      // without an offset above 0 or a cursor the plugin gets exactly the three arguments it always got
      const invoke = (sig: AbortSignal) => {
        if (cur !== undefined) return f.listOpen(s, n, sig, Object.freeze({ createdAt: cur.createdAt, ids: cur.ids }));
        return skip > 0 ? f.listOpen(s, n, sig, skip) : f.listOpen(s, n, sig);
      };
      return call(reg, "listOpen", t, invoke, (v) => {
        if (!Array.isArray(v)) return undefined;
        const items: WorkItem[] = [];
        const seen = new Set<number>();
        for (const x of v.slice(0, n)) {
          const it = parseWorkItem(x);
          if (!it || it.state !== "open" || seen.has(it.id)) return undefined;
          seen.add(it.id);
          items.push(it);
        }
        return items;
      });
    },
    async read(id: number): Promise<{ item: WorkItem; comments: WorkComment[] } | null> {
      const n = checkId(id);
      // null is an answer; wrap it so the check can tell it from "not valid"
      const got = await call(reg, "read", t, (sig) => f.read(n, sig), (v) => {
        if (v === null) return { none: true as const };
        const p = ReadSchema.safeParse(v);
        if (!p.success || p.data.item.id !== n) return undefined;
        return { none: false as const, value: { item: toItem(p.data.item), comments: p.data.comments.map((c) => ({ ...c })) } };
      });
      return got.none ? null : got.value;
    },
    async postComment(id: number, body: string): Promise<string> {
      const n = checkId(id);
      const b = checkBody(body);
      const p = await call(reg, "postComment", t, (sig) => f.postComment(n, b, sig), (v) => {
        const r = PostedSchema.safeParse(v);
        return r.success ? { id: r.data.id } : undefined;
      });
      return p.id;
    },
    async editComment(id: number, commentId: string, body: string): Promise<void> {
      const n = checkId(id);
      const c = checkLabel(commentId, "the comment id");
      const b = checkBody(body);
      await call(reg, "editComment", t, (sig) => f.editComment(n, c, b, sig), () => true);
    },
    async addStatus(id: number, status: string): Promise<void> {
      const n = checkId(id);
      const s = checkLabel(status, "the status");
      await call(reg, "addStatus", t, (sig) => f.addStatus(n, s, sig), () => true);
    },
    async removeStatus(id: number, status: string): Promise<void> {
      const n = checkId(id);
      const s = checkLabel(status, "the status");
      await call(reg, "removeStatus", t, (sig) => f.removeStatus(n, s, sig), () => true);
    },
    async isClosed(id: number): Promise<boolean> {
      const n = checkId(id);
      const r = await call(reg, "isClosed", t, (sig) => f.isClosed(n, sig), (v) => (typeof v === "boolean" ? { closed: v } : undefined));
      return r.closed;
    },
    async create(item: NewWorkItem): Promise<WorkItem> {
      const run = f.create;
      if (!run || reg.disposed) throw unsupported(reg, "create");
      const copy = checkNewItem(item);
      return call(reg, "create", t, (sig) => run(copy, sig), (v) => {
        const it = parseWorkItem(v);
        return it && it.state === "open" ? it : undefined;
      });
    },
    async edit(id: number, change: WorkItemEdit): Promise<void> {
      const run = f.edit;
      if (!run || reg.disposed) throw unsupported(reg, "edit");
      const n = checkId(id);
      const c = checkEdit(change);
      await call(reg, "edit", t, (sig) => run(n, c, sig), () => true);
    },
    async close(id: number, reason: WorkCloseReason): Promise<void> {
      const run = f.close;
      if (!run || reg.disposed) throw unsupported(reg, "close");
      const n = checkId(id);
      const why = checkReason(reason);
      await call(reg, "close", t, (sig) => run(n, why, sig), () => true);
    },
    async reopen(id: number): Promise<void> {
      const run = f.reopen;
      if (!run || reg.disposed) throw unsupported(reg, "reopen");
      const n = checkId(id);
      await call(reg, "reopen", t, (sig) => run(n, sig), () => true);
    },
  });
}
