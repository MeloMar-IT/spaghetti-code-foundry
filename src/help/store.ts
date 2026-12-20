import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { authLockHeld, dataHome, readJsonFile, withAuthLock, writeJsonFile } from "../auth/store.js";
import { CheckSchema, checkText, type Check } from "./actions.js";
import { ReplySchema, displayText, type Reply } from "./contract.js";
import { OUTCOMES_KEPT, OutcomeSchema, type Outcome } from "./outcome.js";
import { CONTEXT_KINDS, ContextError, ContextSchema, checkEnvelope, type PageContext } from "./context.js";
import { contentHash, readHoldFile, textHash, writeHoldFile, type StoredHold } from "./hold-file.js";
import { HANDOFF_KEEP, HandoffRecordSchema, type HandoffRecord } from "./handoff.js";
import { SECRET_CATEGORIES, type SecretCategory } from "./guard.js";
import { WATCH_LIMIT, WatchSchema, WatchedSchema, watchText, type Watch, type Watched } from "./watch.js";

export { CONTEXT_KINDS, type PageContext };

/**
 * The stored conversations of Ask Foundry: `help.json` in the data folder, written under the lock of the data folder
 * through a temporary file and a rename. Every conversation belongs to one account, and every call that reads or
 * changes one takes that account: a conversation of another account is the same as one that does not exist.
 */

export type HelpErrorCode = "bad-question" | "bad-context" | "not-found" | "deleted" | "bad-state" | "busy" | "limit" | "bad-feedback" | "changed";

/** A problem with what the caller asked for (not with the file). The message is safe to show. */
export class HelpError extends Error {
  constructor(
    public code: HelpErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "HelpError";
  }
}

export const helpPath = () => join(dataHome(), "help.json");

// ---- the retention policy --------------------------------------------------------------------------

/** A conversation that was not changed for this long expires: it is deleted like one the owner deleted. */
export const KEEP_MS = 90 * 24 * 60 * 60 * 1000;
let keepMs = KEEP_MS;
/**
 * Sets how long an untouched conversation is kept, in days (`help.keep_days`); anything that is not a whole number
 * from 1 to 3650 leaves the default. The server sets it from the settings before it reads or sweeps.
 */
export function setRetentionDays(days: unknown): void {
  keepMs = typeof days === "number" && Number.isInteger(days) && days >= 1 && days <= 3650 ? days * 24 * 60 * 60 * 1000 : KEEP_MS;
}
/** How long an untouched conversation is kept now, in ms. */
export const retentionMs = (): number => keepMs;
/** A deleted conversation keeps an empty record (id, owner, times) this long, then nothing is left. */
export const DELETED_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
/** At most this many conversations per account that are not deleted. */
export const CONVERSATION_LIMIT = 100;
/** At most this many messages in one conversation (a question and its reply are two). */
export const MESSAGE_LIMIT = 100;
export const QUESTION_MAX = 4000;
export const TITLE_MAX = 80;
const TEXT_MAX = 20_000;

export const STATES = ["active", "completed", "failed", "cancelled", "archived", "deleted"] as const;
export type ConversationState = (typeof STATES)[number];
const BEFORE_ARCHIVE = ["active", "completed", "failed", "cancelled"] as const;

export const MESSAGE_STATUS = ["pending", "done", "failed", "cancelled"] as const;
export type MessageStatus = (typeof MESSAGE_STATUS)[number];

/** Why a turn did not end with a reply. `interrupted`: the server stopped while the turn was running. */
export const FAILURE_CODES = ["timeout", "provider", "quota", "limit", "setup", "bad-answer", "interrupted"] as const;
export type FailureCode = (typeof FAILURE_CODES)[number];

/** What a person reads for a failed turn. Fixed sentences: never the text of a provider or of the server. */
export const FAILURE_WORDS: Record<FailureCode, string> = {
  timeout: "The answer took too long, so Ask Foundry stopped waiting. You can try again.",
  provider: "The AI service did not answer. You can try again in a moment.",
  quota: "The AI service has reached its limit for now. Try again later.",
  limit: "The limit for Ask Foundry is reached for today. Try again tomorrow, or ask an administrator.",
  setup: "Ask Foundry is not set up to answer here. Ask an administrator of this Foundry.",
  "bad-answer": "Ask Foundry got an answer it could not use, so it shows none. You can try again.",
  interrupted: "The Foundry restarted before the answer was ready. You can try again.",
};
export const CANCELLED_WORDS = "You stopped this answer. You can ask again.";

// ---- the file --------------------------------------------------------------------------------------

const CONTROL_IN_TEXT = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

/** Why a question is refused before a turn starts. The words are in turn.ts; the statistics count them by this code. */
export const REFUSAL_CODES = ["off", "paused", "not-allowed", "busy", "queue-full", "limit", "unsafe"] as const;

/** The reasons a person can give for a reply that did not help. Fixed: there is no free text. */
export const FEEDBACK_REASONS = ["incorrect", "outdated", "not-my-question", "unclear", "missing-sources", "unsafe"] as const;
export type FeedbackReason = (typeof FEEDBACK_REASONS)[number];

const FeedbackSchema = z
  .object({ vote: z.enum(["helpful", "not-helpful"]), reasons: z.array(z.enum(FEEDBACK_REASONS)).max(FEEDBACK_REASONS.length), at: z.iso.datetime() })
  .strict()
  .superRefine((f, ctx) => {
    if (new Set(f.reasons).size !== f.reasons.length || (f.vote === "helpful" && f.reasons.length > 0)) ctx.addIssue({ code: "custom", message: "invalid", path: ["reasons"] });
  });
export type Feedback = z.infer<typeof FeedbackSchema>;

const FailureSchema = z.object({ code: z.enum(FAILURE_CODES), retry: z.boolean() }).strict();

const MessageSchema = z
  .object({
    id: z.uuid(),
    role: z.enum(["user", "assistant", "check", "watch"]),
    at: z.iso.datetime(),
    status: z.enum(MESSAGE_STATUS),
    /** What a person reads. For a reply the server wrote it from `reply`; it is never parsed back. */
    text: z.string().max(TEXT_MAX),
    /** A question: where it was asked. */
    context: ContextSchema.optional(),
    /** A reply: the question it answers. */
    replyTo: z.uuid().optional(),
    /** A reply: the checked, structured output (citations in `evidence`, proposals in `actions`). */
    reply: ReplySchema.optional(),
    failure: FailureSchema.optional(),
    /** A finished reply: how the owner rated it. Only a vote and fixed reasons, never a text. */
    feedback: FeedbackSchema.optional(),
    /** A finished reply: what approved actions ended as, read back from the run (the newest OUTCOMES_KEPT). */
    outcomes: z.array(OutcomeSchema).max(OUTCOMES_KEPT).optional(),
    /** A reply: how often the turn was started (1, and one more for every retry). */
    tries: z.number().int().min(1).max(1000).optional(),
    /** A reply: when it last changed (answered, failed, stopped or started again). */
    updated: z.iso.datetime().optional(),
    /** The kinds of secret the server took out of this text before it was stored. Never a value. */
    redacted: z.array(z.enum(SECRET_CATEGORIES)).min(1).max(SECRET_CATEGORIES.length).optional(),
    /** A check message: the server-written result of a read-only check the person asked for. */
    check: CheckSchema.optional(),
    /** A watch message: how a watched run ended (`watch.ts`). */
    watched: WatchedSchema.optional(),
  })
  .strict()
  .superRefine((m, ctx) => {
    const issue = (path: string) => ctx.addIssue({ code: "custom", message: "invalid", path: [path] });
    if (m.role === "user") {
      if (m.status !== "done") issue("status");
      for (const k of ["replyTo", "reply", "failure", "feedback", "outcomes", "tries", "updated", "check", "watched"] as const) if (m[k] !== undefined) issue(k);
    } else if (m.role === "check") {
      if (m.status !== "done") issue("status");
      if (m.replyTo === undefined) issue("replyTo");
      if (m.check === undefined) issue("check");
      for (const k of ["context", "reply", "failure", "tries", "updated", "feedback", "outcomes", "watched"] as const) if (m[k] !== undefined) issue(k);
    } else if (m.role === "watch") {
      if (m.status !== "done") issue("status");
      if (m.replyTo === undefined) issue("replyTo");
      if (m.watched === undefined) issue("watched");
      for (const k of ["context", "reply", "failure", "tries", "updated", "feedback", "outcomes", "check"] as const) if (m[k] !== undefined) issue(k);
    } else {
      if (m.check !== undefined) issue("check");
      if (m.watched !== undefined) issue("watched");
      if (m.replyTo === undefined) issue("replyTo");
      if (m.tries === undefined) issue("tries");
      if (m.context !== undefined) issue("context");
      if ((m.status === "done") !== (m.reply !== undefined)) issue("reply");
      if ((m.status === "failed") !== (m.failure !== undefined)) issue("failure");
      if (m.feedback !== undefined && m.status !== "done") issue("feedback");
      if (m.outcomes !== undefined && m.status !== "done") issue("outcomes");
    }
  });
export type Message = z.infer<typeof MessageSchema>;

const ConversationSchema = z
  .object({
    id: z.uuid(),
    owner: z.uuid(),
    title: z.string().max(TITLE_MAX),
    state: z.enum(STATES),
    /** While archived: the state to go back to. */
    stateBefore: z.enum(BEFORE_ARCHIVE).optional(),
    deletedAt: z.iso.datetime().optional(),
    /** While deleted: `expired` when the retention time ended it, not the owner. */
    deletedBy: z.enum(["owner", "expired"]).optional(),
    messages: z.array(MessageSchema).max(MESSAGE_LIMIT),
    /** The answers the owner took to another page (the last HANDOFF_KEEP). A file written before they existed has none. */
    handoffs: z.array(HandoffRecordSchema).max(HANDOFF_KEEP).optional(),
    /** The runs this conversation watches now. A file written before they existed has none. */
    watches: z.array(WatchSchema).min(1).max(WATCH_LIMIT).optional(),
    created: z.iso.datetime(),
    updated: z.iso.datetime(),
  })
  .strict()
  .superRefine((c, ctx) => {
    const issue = (path: string) => ctx.addIssue({ code: "custom", message: "invalid", path: [path] });
    if ((c.state === "archived") !== (c.stateBefore !== undefined)) issue("stateBefore");
    if ((c.state === "deleted") !== (c.deletedAt !== undefined)) issue("deletedAt");
    if ((c.state === "deleted") !== (c.deletedBy !== undefined)) issue("deletedBy");
    // a deleted conversation holds nothing a person wrote or read
    if (c.state === "deleted" && (c.messages.length > 0 || c.title !== "")) issue("messages");
    if (c.state !== "deleted" && c.title === "") issue("title");
    const ids = new Set<string>();
    if (c.state === "deleted" && c.handoffs !== undefined) issue("handoffs");
    if (c.state === "deleted" && c.watches !== undefined) issue("watches");
    c.handoffs?.forEach((h, i) => {
      if (!c.messages.some((m) => m.id === h.message && m.role === "assistant")) ctx.addIssue({ code: "custom", message: "invalid", path: ["handoffs", i, "message"] });
    });
    c.messages.forEach((m, i) => {
      if (ids.has(m.id)) ctx.addIssue({ code: "custom", message: "duplicate", path: ["messages", i, "id"] });
      ids.add(m.id);
      // a reply comes right after its question, and only the last reply can be unfinished
      if (m.role === "assistant" && c.messages[i - 1]?.id !== m.replyTo) ctx.addIssue({ code: "custom", message: "invalid", path: ["messages", i, "replyTo"] });
      // a check and a watch result answer an earlier reply of the assistant
      if ((m.role === "check" || m.role === "watch") && !c.messages.slice(0, i).some((x) => x.role === "assistant" && x.id === m.replyTo)) ctx.addIssue({ code: "custom", message: "invalid", path: ["messages", i, "replyTo"] });
      if (m.status === "pending" && i !== c.messages.length - 1) ctx.addIssue({ code: "custom", message: "invalid", path: ["messages", i, "status"] });
    });
  });
export type Conversation = z.infer<typeof ConversationSchema>;

/** The version this code writes. A file with another version is refused and left as it is. */
export const FILE_VERSION = 1;
/** How many turns an account started on one day (UTC), and what they used. Kept apart from the conversations, so deleting those does not change it. */
const UsageSchema = z
  .object({
    day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    owner: z.uuid(),
    turns: z.number().int().min(0),
    failed: z.number().int().min(0),
    costUsd: z.number().min(0),
    inputTokens: z.number().int().min(0),
    outputTokens: z.number().int().min(0),
  })
  .strict();
export type UsageRow = z.infer<typeof UsageSchema>;
/** Usage rows are kept this many days. */
export const USAGE_KEEP_DAYS = 90;

/** A draft of a reply that was (or may have been) filed as a story: it is never filed again. */
const FiledSchema = z.object({ conversation: z.uuid(), message: z.uuid(), draft: z.number().int().min(0), at: z.iso.datetime() }).strict();
type Filed = z.infer<typeof FiledSchema>;

/** A hold as one build wrote it into `help.json`. Only read: holds are in `help-holds.json` now (`hold-file.ts`). */
const HoldSchema = z.object({ id: z.uuid(), owner: z.uuid(), message: z.uuid(), usd: z.number().min(0), at: z.iso.datetime() }).strict();
/** What a model call of a question may cost, kept from before the call until its usage is stored. */
export type SpendHold = Omit<StoredHold, "settle">;

const FileSchema = z
  // `usage`, `filed` and `held` came after the first version of the file: a file without them has none
  .object({ version: z.literal(FILE_VERSION), conversations: z.array(ConversationSchema), usage: z.array(UsageSchema).default([]), filed: z.array(FiledSchema).optional(), held: z.array(HoldSchema).optional() })
  .strict()
  .superRefine((f, ctx) => {
    const ids = new Set<string>();
    f.conversations.forEach((c, i) => {
      if (ids.has(c.id)) ctx.addIssue({ code: "custom", message: "duplicate", path: ["conversations", i, "id"] });
      ids.add(c.id);
    });
  });
type FileData = z.infer<typeof FileSchema>;

const EMPTY: FileData = { version: FILE_VERSION, conversations: [], usage: [] };
const read = (): FileData => readJsonFile(helpPath(), FileSchema, EMPTY);
/** The holds of `help-holds.json`, with those an earlier build left in `help.json`. */
function storedHolds(file: FileData): StoredHold[] {
  const own = readHoldFile();
  const ids = new Set(own.map((h) => h.id));
  return [...(file.held ?? []).filter((h) => !ids.has(h.id)), ...own];
}
const keepAll = (_hold: StoredHold): boolean => false;
/** A settlement of a hold: the usage it adds, and the hash of the `help.json` that holds it (once named). */
type Settled = NonNullable<StoredHold["settle"]>;

/**
 * Writes `help.json` with these conversations; the usage rows of `file` stay as they are unless given, and the usage of the
 * holds not in the file yet is added to them. A filed draft stays as long as the record of its conversation does. The
 * holds that `drop` names are removed (their usage is not added). Order, so that a stop between two writes never loses
 * usage: (1) the holds already in the file leave the holds file, (2) the new content is named in the holds file,
 * (3) `help.json` is written, (4) the holds that were added leave the holds file. Returns the usage rows written.
 */
const save = (file: FileData, conversations: Conversation[], usage: UsageRow[] = file.usage, drop: (hold: StoredHold) => boolean = keepAll): UsageRow[] => {
  const current = contentHash(helpPath());
  const inFile = (h: StoredHold) => h.settle?.after === current;
  let holds = storedHolds(file);
  // (1) holds of an earlier build leave help.json only when they are in their own file
  if (holds.some(inFile) || file.held?.length) {
    holds = holds.filter((h) => !inFile(h));
    writeHoldFile(holds);
  }
  const pending = holds.filter((h): h is StoredHold & { settle: Settled } => h.settle !== undefined && !drop(h));
  const total = pending.reduce((rows, h) => withUsage(rows, h.owner, h.settle.day, h.settle.add), usage);
  const kept = new Set(conversations.map((c) => c.id));
  const filed = (file.filed ?? []).filter((f) => kept.has(f.conversation));
  const body = { version: FILE_VERSION, conversations, usage: total, ...(filed.length ? { filed } : {}) };
  // (2) the content is named before it is written: a stop in between leaves a hash that help.json does not have
  const after = textHash(`${JSON.stringify(body, null, 2)}\n`);
  const added = new Set(pending.map((h) => h.id));
  const journal = holds.filter((h) => !drop(h)).map((h) => (added.has(h.id) && h.settle ? { ...h, settle: { ...h.settle, after } } : h));
  if (added.size || journal.length !== holds.length) writeHoldFile(journal);
  // (3)
  writeJsonFile(helpPath(), body);
  // (4) a failure here is harmless: the holds are in help.json, and the next write removes them first, in (1)
  if (added.size) {
    try {
      writeHoldFile(journal.filter((h) => !added.has(h.id)));
    } catch {
      // see above: the holds stay until the next write of help.json
    }
  }
  return total;
};
const copy = <T>(v: T): T => structuredClone(v);

export interface StoreOptions {
  now?: () => Date;
}
const clock = (opts: StoreOptions) => (opts.now ?? (() => new Date()))();

// ---- retention -------------------------------------------------------------------------------------

/** The empty record that is left of a deleted conversation: no title, no messages, no page context. */
function wiped(c: Conversation, at: string, by: "owner" | "expired"): Conversation {
  return { id: c.id, owner: c.owner, title: "", state: "deleted", deletedAt: at, deletedBy: by, messages: [], created: c.created, updated: at };
}

/**
 * The conversations as they are at `now`: one that was not changed for KEEP_MS is deleted (its content is gone, its
 * record says when it expired), and the record of a deleted one is left out after DELETED_KEEP_MS. Reads use this
 * too, so nothing past its time is shown while it waits for the next write.
 */
function current(list: Conversation[], now: Date): Conversation[] {
  const t = now.getTime();
  const KEEP_MS = keepMs;
  const out: Conversation[] = [];
  for (const c of list) {
    if (c.state !== "deleted" && t - Date.parse(c.updated) >= KEEP_MS) {
      const at = new Date(Date.parse(c.updated) + KEEP_MS).toISOString();
      if (t - Date.parse(at) < DELETED_KEEP_MS) out.push(wiped(c, at, "expired"));
    } else if (c.state !== "deleted" || t - Date.parse(c.deletedAt ?? c.updated) < DELETED_KEEP_MS) out.push(c);
  }
  return out;
}

const pendingOf = (c: Conversation): Message | undefined => {
  const last = c.messages[c.messages.length - 1];
  return last?.role === "assistant" && last.status === "pending" ? last : undefined;
};

// ---- checking input --------------------------------------------------------------------------------

export function checkQuestion(input: unknown): string {
  const bad = (m: string) => new HelpError("bad-question", m);
  if (typeof input !== "string") throw bad("type your question");
  const q = input.replace(/\r\n/g, "\n").trim();
  if (!q) throw bad("type your question");
  if (q.length > QUESTION_MAX) throw bad(`a question can have at most ${QUESTION_MAX} characters`);
  if (CONTROL_IN_TEXT.test(q)) throw bad("the question has characters that are not allowed");
  return q;
}

/** The page context of a question as it is kept (see `checkEnvelope`), or undefined when none was sent. */
export function checkContext(input: unknown): PageContext | undefined {
  try {
    return checkEnvelope(input);
  } catch (e) {
    if (e instanceof ContextError) throw new HelpError("bad-context", e.message);
    throw e;
  }
}

function titleOf(question: string): string {
  const first = question.split("\n").find((l) => l.trim()) ?? "";
  return first.replace(/\t/g, " ").trim().slice(0, TITLE_MAX).trim() || "Question";
}

// ---- reading ---------------------------------------------------------------------------------------

/** The conversations of one account that are not deleted, last changed first. Archived ones only when asked for. */
export function listConversations(owner: string, opts: StoreOptions & { archived?: boolean } = {}): Conversation[] {
  return current(read().conversations, clock(opts))
    .filter((c) => c.owner === owner && c.state !== "deleted" && (c.state === "archived") === (opts.archived === true))
    .sort((a, b) => b.updated.localeCompare(a.updated))
    .map(copy);
}

/**
 * One conversation of the account. `not-found` for an unknown id and for a conversation of another account alike;
 * a deleted one comes back as its empty record.
 */
export function getConversation(owner: string, id: string, opts: StoreOptions = {}): Conversation {
  const c = current(read().conversations, clock(opts)).find((x) => x.id === id && x.owner === owner);
  if (!c) throw new HelpError("not-found", NOT_FOUND);
  return copy(c);
}

/** Reads the file and throws when it cannot be read: a broken file stops an account delete before anything changes. */
export function checkHelp(): void {
  read();
  readHoldFile();
}

const NOT_FOUND = "no such conversation";
const DELETED = "this conversation was deleted";

// ---- changing --------------------------------------------------------------------------------------

/** Under the lock: changes one conversation of `owner` and saves the list as it is now (expired ones wiped). */
function change<T>(owner: string | undefined, id: string, opts: StoreOptions, fn: (c: Conversation, at: string) => { next: Conversation; value: T } | undefined): T | undefined {
  return withAuthLock(() => {
    const now = clock(opts);
    const file = read();
    const list = current(file.conversations, now);
    const cur = list.find((c) => c.id === id && (owner === undefined || c.owner === owner));
    if (!cur) {
      if (owner !== undefined) throw new HelpError("not-found", NOT_FOUND);
      return undefined;
    }
    if (cur.state === "deleted") {
      if (owner !== undefined) throw new HelpError("deleted", DELETED);
      return undefined;
    }
    const r = fn(cur, now.toISOString());
    if (!r) return undefined;
    save(file, list.map((c) => (c === cur ? r.next : c)));
    return r.value;
  });
}

export interface NewQuestion {
  /** The conversation to go on with; without it a new one is made. */
  conversation?: string;
  question: unknown;
  context?: unknown;
  /** A context that `checkContext` already passed (and the server then cleaned); it is used instead of `context`. */
  checked?: PageContext;
  /** The kinds of secret that were taken out of the question before it came here. */
  redacted?: readonly SecretCategory[];
}

export interface Turn {
  conversation: Conversation;
  /** The stored question and its reply, which is `pending` until the turn ends. */
  question: Message;
  reply: Message;
}

/**
 * Stores a question and the reply that is waited for. A new conversation without `conversation`; else the turn is
 * added to that one. Refused while the last reply is still waited for (`busy`), in a conversation that is completed
 * or archived (`bad-state`), and at the limits.
 */
export function addQuestion(owner: string, input: NewQuestion, opts: StoreOptions = {}): Turn {
  const text = checkQuestion(input.question);
  const context = input.checked !== undefined ? ContextSchema.parse(input.checked) : checkContext(input.context);
  const redacted = SECRET_CATEGORIES.filter((c) => input.redacted?.includes(c));
  const messages = (at: string): [Message, Message] => {
    const q: Message = { id: randomUUID(), role: "user", at, status: "done", text, ...(context ? { context } : {}), ...(redacted.length ? { redacted } : {}) };
    return [q, { id: randomUUID(), role: "assistant", at, status: "pending", text: "", replyTo: q.id, tries: 1, updated: at }];
  };
  if (input.conversation === undefined) {
    return withAuthLock(() => {
      const now = clock(opts);
      const at = now.toISOString();
      const file = read();
      const list = current(file.conversations, now);
      if (list.filter((c) => c.owner === owner && c.state !== "deleted").length >= CONVERSATION_LIMIT) {
        throw new HelpError("limit", `you have ${CONVERSATION_LIMIT} conversations, the most an account can keep; delete one first`);
      }
      const [q, a] = messages(at);
      const c: Conversation = { id: randomUUID(), owner, title: titleOf(text), state: "active", messages: [q, a], created: at, updated: at };
      save(file, [...list, c]);
      return copy({ conversation: c, question: q, reply: a });
    });
  }
  return change(owner, input.conversation, opts, (c, at) => {
    if (pendingOf(c)) throw new HelpError("busy", "Ask Foundry is still answering your last question in this conversation; wait for it or stop it");
    if (c.state === "completed" || c.state === "archived") throw new HelpError("bad-state", `a conversation that is ${c.state} takes no new question`);
    if (c.messages.length + 2 > MESSAGE_LIMIT) throw new HelpError("limit", `a conversation can have at most ${MESSAGE_LIMIT} messages; start a new one`);
    const [q, a] = messages(at);
    const next: Conversation = { ...c, state: "active", messages: [...c.messages, q, a], updated: at };
    return { next, value: copy({ conversation: next, question: q, reply: a }) };
  })!;
}

/**
 * Starts the last turn again after it failed, was stopped or was interrupted. The same two messages are used: the
 * question stays, its reply is waited for again and counts one more try. Nothing is added.
 */
export function retryTurn(owner: string, id: string, opts: StoreOptions = {}): Turn {
  return change(owner, id, opts, (c, at) => {
    if (pendingOf(c)) throw new HelpError("busy", "Ask Foundry is already answering this question");
    const last = c.messages[c.messages.length - 1];
    const question = c.messages[c.messages.length - 2];
    if ((c.state !== "failed" && c.state !== "cancelled") || !last || !question || last.role !== "assistant" || (last.status !== "failed" && last.status !== "cancelled")) {
      throw new HelpError("bad-state", "there is no failed or stopped answer to try again in this conversation");
    }
    const { failure: _failure, reply: _reply, feedback: _feedback, ...rest } = last;
    const again: Message = { ...rest, status: "pending", text: "", tries: (last.tries ?? 1) + 1, updated: at };
    const next: Conversation = { ...c, state: "active", messages: [...c.messages.slice(0, -1), again], updated: at };
    return { next, value: copy({ conversation: next, question, reply: again }) };
  })!;
}

/** The reply a running turn writes to: its id and the try it belongs to. A result of an earlier try is never stored. */
export interface TurnRef {
  message: string;
  tries: number;
}

/** Changes the reply of `turn` while it is still waited for. Undefined (and nothing written) when it is not: answered, stopped, started again, deleted or gone. */
function endTurn(id: string, turn: TurnRef, opts: StoreOptions, fn: (m: Message, at: string) => { message: Message; state: ConversationState }): Conversation | undefined {
  return change(undefined, id, opts, (c, at) => {
    const m = pendingOf(c);
    if (!m || m.id !== turn.message || m.tries !== turn.tries) return undefined;
    const r = fn(m, at);
    const next: Conversation = { ...c, state: r.state, messages: [...c.messages.slice(0, -1), r.message], updated: at };
    return { next, value: copy(next) };
  });
}

/**
 * Stores the reply of a turn: the checked structure, and the text the server writes from it. A reply that comes
 * after the turn was stopped or the conversation was deleted is not stored.
 */
export function finishTurn(id: string, turn: TurnRef, reply: Reply, opts: StoreOptions = {}, removed: readonly SecretCategory[] = []): Conversation | undefined {
  const checked = ReplySchema.parse(reply);
  const redacted = SECRET_CATEGORIES.filter((c) => removed.includes(c));
  return endTurn(id, turn, opts, (m, at) => ({ state: "active", message: { ...m, status: "done", reply: checked, text: displayText(checked).slice(0, TEXT_MAX), updated: at, ...(redacted.length ? { redacted } : {}) } }));
}

/** The reply to rate, the vote (`null` takes it back) and the reasons, as `rateReply` takes them. */
export interface Rating {
  message: string;
  vote: "helpful" | "not-helpful" | null;
  reasons: FeedbackReason[];
}

/** Checks the body of a rating. `vote` is `null` (or "none") to take a vote back. Throws `bad-feedback`; free text and unknown keys are refused. */
export function checkFeedback(input: unknown): Rating {
  const bad = (m: string) => new HelpError("bad-feedback", m);
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw bad("send a vote");
  const body = input as Record<string, unknown>;
  for (const k of Object.keys(body)) if (k !== "message" && k !== "vote" && k !== "reasons") throw bad("only a vote and reasons from the list are taken");
  if (typeof body.message !== "string" || !body.message) throw bad("say which answer you rate");
  const vote = body.vote === null || body.vote === "none" ? null : body.vote;
  if (vote !== null && vote !== "helpful" && vote !== "not-helpful") throw bad("the vote is helpful or not-helpful");
  const reasons = body.reasons === undefined ? [] : body.reasons;
  if (!Array.isArray(reasons) || reasons.some((r) => !(FEEDBACK_REASONS as readonly unknown[]).includes(r))) throw bad("the reasons must be from the list");
  if (new Set(reasons).size !== reasons.length) throw bad("a reason can be given once");
  if (reasons.length > 0 && vote !== "not-helpful") throw bad("reasons go with a vote of not-helpful");
  return { message: body.message, vote, reasons: reasons as FeedbackReason[] };
}

/**
 * Stores (or, with a `null` vote, removes) the owner's rating of one finished reply. Returns the conversation and the
 * rating before and after; nothing is written when they are the same. The time of a vote stays when only its reasons change.
 */
export function rateReply(owner: string, id: string, rating: Rating, opts: StoreOptions = {}): { conversation: Conversation; before?: Feedback; after?: Feedback } {
  let out: { conversation: Conversation; before?: Feedback; after?: Feedback } | undefined;
  change(owner, id, opts, (c, at) => {
    const i = c.messages.findIndex((m) => m.id === rating.message);
    const m = c.messages[i];
    if (!m || m.role !== "assistant" || m.status !== "done") throw new HelpError("bad-state", "only a finished answer can be rated");
    const before = m.feedback;
    let after: Feedback | undefined = rating.vote === null ? undefined : { vote: rating.vote, reasons: [...rating.reasons], at };
    if (after && before && before.vote === after.vote) after = { ...after, at: before.at };
    const same = before?.vote === after?.vote && JSON.stringify(before?.reasons ?? []) === JSON.stringify(after?.reasons ?? []);
    if (same) {
      out = { conversation: copy(c), ...(before ? { before } : {}), ...(after ? { after } : {}) };
      return undefined;
    }
    const { feedback: _old, ...rest } = m;
    const next: Conversation = { ...c, messages: c.messages.map((x, j) => (j === i ? { ...rest, ...(after ? { feedback: after } : {}) } : x)) };
    out = { conversation: copy(next), ...(before ? { before } : {}), ...(after ? { after } : {}) };
    return { next, value: undefined };
  });
  return out!;
}

/** Adds an outcome to a finished reply of the owner; the newest OUTCOMES_KEPT stay. `updated` is not changed (like rateReply). */
export function addOutcome(owner: string, id: string, message: string, outcome: Outcome, opts: StoreOptions = {}): Conversation {
  return change(owner, id, opts, (c) => {
    const m = c.messages.find((x) => x.id === message);
    if (!m || m.role !== "assistant" || m.status !== "done") throw new HelpError("bad-state", "only a finished answer can hold an outcome");
    const outcomes = [...(m.outcomes ?? []), OutcomeSchema.parse(outcome)].slice(-OUTCOMES_KEPT);
    const next: Conversation = { ...c, messages: c.messages.map((x) => (x === m ? { ...m, outcomes } : x)) };
    return { next, value: copy(next) };
  })!;
}

/** What an outcome of an action without a press starts with. */
export const ALONE_PREFIX = "Ask Foundry did this without asking first, because you asked for it. ";

/** Says in the answer that the newest outcome of this reply was done without a press: in the outcome and in the text. */
export function sayAlone(owner: string, id: string, message: string, action: string, opts: StoreOptions = {}): void {
  change(owner, id, opts, (c) => {
    const m = c.messages.find((x) => x.id === message);
    const last = m?.outcomes?.at(-1);
    if (!m || !last || last.action !== action || last.words.startsWith(ALONE_PREFIX)) return undefined;
    const words = `${ALONE_PREFIX}${last.words}`.slice(0, 500);
    const outcomes = [...m.outcomes!.slice(0, -1), { ...last, words }];
    const text = `${m.text}\n\n${words} ${last.recovery}`.slice(0, TEXT_MAX);
    const next: Conversation = { ...c, messages: c.messages.map((x) => (x === m ? { ...m, outcomes, text } : x)) };
    return { next, value: undefined };
  });
}

// ---- filed drafts ----------------------------------------------------------------------------------

const sameDraft = (f: Filed, conversation: string, message: string, draft: number): boolean => f.conversation === conversation && f.message === message && f.draft === draft;

/** Whether this draft of a reply of the owner was filed, or may have been. */
export function isFiled(owner: string, conversation: string, message: string, draft: number, opts: StoreOptions = {}): boolean {
  getConversation(owner, conversation, opts);
  return (read().filed ?? []).some((f) => sameDraft(f, conversation, message, draft));
}

/**
 * Reserves a draft before its story is created: checked and written under one lock, so of two callers (also of two
 * processes) one gets it. False when it is reserved already. Throws when it cannot be written: create nothing then.
 */
export function reserveFiling(owner: string, conversation: string, message: string, draft: number, opts: StoreOptions = {}): boolean {
  return withAuthLock(() => {
    const now = clock(opts);
    const file = read();
    const list = current(file.conversations, now);
    const c = list.find((x) => x.id === conversation && x.owner === owner);
    if (!c) throw new HelpError("not-found", NOT_FOUND);
    if (c.state === "deleted") throw new HelpError("deleted", DELETED);
    const filed = file.filed ?? [];
    if (filed.some((f) => sameDraft(f, conversation, message, draft))) return false;
    save({ ...file, filed: [...filed, { conversation, message, draft, at: now.toISOString() }] }, list);
    return true;
  });
}

/** Takes a reservation back. Only for a create that was refused before anything was written. */
export function releaseFiling(owner: string, conversation: string, message: string, draft: number, opts: StoreOptions = {}): void {
  withAuthLock(() => {
    const file = read();
    const list = current(file.conversations, clock(opts));
    if (!list.some((c) => c.id === conversation && c.owner === owner)) return;
    save({ ...file, filed: (file.filed ?? []).filter((f) => !sameDraft(f, conversation, message, draft)) }, list);
  });
}

/**
 * Records that the owner took a finished answer to another page. Only the conversation changes (`updated`, not
 * `state`); the last HANDOFF_KEEP records are kept. An archived conversation and anything but a finished reply are `bad-state`.
 */
export function addHandoff(owner: string, id: string, rec: Omit<HandoffRecord, "at">, opts: StoreOptions = {}): Conversation {
  return change(owner, id, opts, (c, at) => {
    if (c.state === "archived") throw new HelpError("bad-state", "restore the conversation first");
    const m = c.messages.find((x) => x.id === rec.message);
    if (!m || m.role !== "assistant" || m.status !== "done") throw new HelpError("bad-state", "only a finished answer can be taken to another page");
    const next: Conversation = { ...c, handoffs: [...(c.handoffs ?? []), { ...rec, at }].slice(-HANDOFF_KEEP), updated: at };
    return { next, value: copy(next) };
  })!;
}

/** Marks a turn as failed, with the fixed sentence for its reason. */
export function failTurn(id: string, turn: TurnRef, failure: { code: FailureCode; retry: boolean }, opts: StoreOptions = {}): Conversation | undefined {
  return endTurn(id, turn, opts, (m, at) => ({ state: "failed", message: { ...m, status: "failed", failure: { code: failure.code, retry: failure.retry }, text: FAILURE_WORDS[failure.code], updated: at } }));
}

/** The owner stops the reply that is waited for. Returns the conversation and the id of the stopped reply. */
export function cancelTurn(owner: string, id: string, opts: StoreOptions = {}): { conversation: Conversation; message: string } {
  return change(owner, id, opts, (c, at) => {
    const m = pendingOf(c);
    if (!m) throw new HelpError("bad-state", "no answer is being written in this conversation");
    const next: Conversation = { ...c, state: "cancelled", messages: [...c.messages.slice(0, -1), { ...m, status: "cancelled", text: CANCELLED_WORDS, updated: at }], updated: at };
    return { next, value: { conversation: copy(next), message: m.id } };
  })!;
}

const notWhilePending = (c: Conversation) => {
  if (pendingOf(c)) throw new HelpError("busy", "Ask Foundry is still answering in this conversation; wait for it or stop it first");
};

/** The owner closes a conversation: it stays readable and takes no new question. */
export function completeConversation(owner: string, id: string, opts: StoreOptions = {}): Conversation {
  return change(owner, id, opts, (c, at) => {
    notWhilePending(c);
    if (c.state === "completed") return { next: c, value: copy(c) };
    if (c.state === "archived") throw new HelpError("bad-state", "restore the conversation first");
    const next: Conversation = { ...c, state: "completed", updated: at };
    return { next, value: copy(next) };
  })!;
}

/** Moves a conversation out of the list. It keeps its content and remembers the state it had. */
export function archiveConversation(owner: string, id: string, opts: StoreOptions = {}): Conversation {
  return change(owner, id, opts, (c, at) => {
    notWhilePending(c);
    if (c.state === "archived") return { next: c, value: copy(c) };
    const next: Conversation = { ...c, state: "archived", stateBefore: c.state as (typeof BEFORE_ARCHIVE)[number], updated: at };
    return { next, value: copy(next) };
  })!;
}

/** Takes a conversation out of the archive: it gets the state it had. */
export function restoreConversation(owner: string, id: string, opts: StoreOptions = {}): Conversation {
  return change(owner, id, opts, (c, at) => {
    if (c.state !== "archived" || c.stateBefore === undefined) throw new HelpError("bad-state", "only an archived conversation can be restored");
    const { stateBefore, ...rest } = c;
    const next: Conversation = { ...rest, state: stateBefore, updated: at };
    return { next, value: copy(next) };
  })!;
}

/**
 * Deletes a conversation of the account: its title, its messages (with their page context, sources and drafts) are
 * removed at once and cannot be brought back. `pending` is the reply that was still waited for, so its turn can be stopped.
 */
export function deleteConversation(owner: string, id: string, opts: StoreOptions = {}): { conversation: Conversation; pending?: string } {
  return change(owner, id, opts, (c, at) => {
    const next = wiped(c, at, "owner");
    const pending = pendingOf(c)?.id;
    return { next, value: { conversation: copy(next), ...(pending !== undefined ? { pending } : {}) } };
  })!;
}

// ---- checks ----------------------------------------------------------------------------------------

/** A fingerprint of the conversation as a check starts. Every turn and state change moves `updated`; a rating does not. */
export function revisionOf(c: Conversation): string {
  const last = c.messages[c.messages.length - 1];
  return [c.updated, c.state, c.messages.length, last?.id ?? "", last?.status ?? ""].join("|");
}

/** Why a check cannot run in this conversation now, before anything is contacted. */
export function checkBlocked(c: Conversation): "busy" | "bad-state" | "limit" | undefined {
  if (pendingOf(c)) return "busy";
  if (c.state !== "active") return "bad-state";
  if (c.messages.length + 1 > MESSAGE_LIMIT) return "limit";
  return undefined;
}

/**
 * Stores the result of a check as a `check` message after the reply it came from. Refused when a reply is pending
 * (`busy`), the conversation is not active (`bad-state`), it is not the one `expect` (the fingerprint taken before the
 * check ran) any more (`changed`), the reply or its offer is not as the check says (`not-found`), or it is full (`limit`).
 */
export function addCheck(owner: string, id: string, replyTo: string, check: Check, expect: string, opts: StoreOptions = {}): Conversation {
  const checked = CheckSchema.parse(check);
  return change(owner, id, opts, (c, at) => {
    const blocked = checkBlocked(c);
    if (blocked === "busy" || blocked === "bad-state") throw new HelpError(blocked, checkText[blocked]);
    if (revisionOf(c) !== expect) throw new HelpError("changed", checkText.changed);
    const offer = c.messages.find((m) => m.id === replyTo && m.role === "assistant" && m.status === "done")?.reply?.offers?.[checked.offer];
    if (!offer || offer.type !== checked.type || offer.subject.kind !== checked.subject.kind || offer.subject.id !== checked.subject.id) throw new HelpError("not-found", "no such offer in this conversation");
    if (blocked === "limit") throw new HelpError("limit", checkText.limit);
    const message: Message = { id: randomUUID(), role: "check", at, status: "done", text: `${checked.title}: ${checkText.outcome[checked.outcome]}`.slice(0, TEXT_MAX), replyTo, check: checked };
    const next: Conversation = { ...c, messages: [...c.messages, message], updated: at };
    return { next, value: copy(next) };
  })!;
}

// ---- watched runs ----------------------------------------------------------------------------------

const withWatches = (c: Conversation, watches: Watch[]): Conversation => {
  const { watches: _old, ...rest } = c;
  return watches.length ? { ...rest, watches } : rest;
};

/**
 * Starts to watch a run, from a finished reply of the owner. A run that is watched already stays as it is. At most
 * WATCH_LIMIT runs at once; an archived conversation watches none.
 */
export function addWatch(owner: string, id: string, watch: { run: string; message: string }, opts: StoreOptions = {}): Conversation {
  return change(owner, id, opts, (c, at) => {
    if (c.state === "archived") throw new HelpError("bad-state", "restore the conversation first");
    if (!c.messages.some((m) => m.id === watch.message && m.role === "assistant" && m.status === "done")) throw new HelpError("bad-state", "only a finished answer can start a watch");
    const others = (c.watches ?? []).filter((w) => w.run !== watch.run);
    if ((c.watches ?? []).some((w) => w.run === watch.run && !w.report)) return { next: c, value: copy(c) };
    if (others.length >= WATCH_LIMIT) throw new HelpError("limit", `a conversation can watch at most ${WATCH_LIMIT} runs at once`);
    const next = withWatches({ ...c, updated: at }, [...others, WatchSchema.parse({ run: watch.run, message: watch.message, since: at })]);
    return { next, value: copy(next) };
  })!;
}

/** Every watched run of every conversation that is not deleted, for the server's own look at them. */
export function listWatches(opts: StoreOptions = {}): { owner: string; conversation: string; watch: Watch }[] {
  return current(read().conversations, clock(opts)).flatMap((c) => (c.watches ?? []).map((w) => ({ owner: c.owner, conversation: c.id, watch: { ...w } })));
}

/**
 * Writes the result of a watch into its conversation and ends the watch, or with `keep` leaves it for the
 * investigation. Undefined (nothing written) when the watch is gone, or while a reply is being written: it is tried
 * again then. A full conversation ends the watch without a message (`added` is false).
 */
export function reportWatch(id: string, watch: Watch, watched: Watched, keep: boolean, opts: StoreOptions = {}): { conversation: Conversation; added: boolean } | undefined {
  const checked = WatchedSchema.parse(watched);
  return change(undefined, id, opts, (c, at) => {
    const found = (c.watches ?? []).find((w) => w.run === watch.run && w.since === watch.since);
    if (!found || pendingOf(c)) return undefined;
    const reply = c.messages.find((m) => m.id === found.message && m.role === "assistant");
    const added = !!reply && c.messages.length < MESSAGE_LIMIT;
    const message: Message = { id: randomUUID(), role: "watch", at, status: "done", text: watchText(checked), replyTo: found.message, watched: checked };
    const rest = (c.watches ?? []).filter((w) => w !== found);
    // a message after a failed or stopped answer ends the offer to try that one again
    const state = added && (c.state === "failed" || c.state === "cancelled") ? "active" : c.state;
    const next = withWatches({ ...c, state, messages: added ? [...c.messages, message] : c.messages, updated: at }, keep && added ? [...rest, { ...found, report: true }] : rest);
    return { next, value: { conversation: copy(next), added } };
  });
}

/** Ends a watch without a message. */
export function dropWatch(id: string, watch: Watch, opts: StoreOptions = {}): void {
  change(undefined, id, opts, (c) => {
    const rest = (c.watches ?? []).filter((w) => !(w.run === watch.run && w.since === watch.since));
    return rest.length === (c.watches ?? []).length ? undefined : { next: withWatches(c, rest), value: undefined };
  });
}

// ---- the server's own housekeeping -----------------------------------------------------------------

/**
 * Marks every reply that is still waited for as failed (`interrupted`), except the ones in `alive`. The server calls
 * it at its start, when no turn can be running: such a turn can then be tried again. What a model call of such a turn
 * held is charged to its owner: its real cost is not known. It counts on the last day the call could still have run
 * (`until`), never later than this recovery; a hold without `until` counts on the day of the recovery. Returns the
 * turns marked.
 */
export function settleInterrupted(alive: ReadonlySet<string> = new Set(), opts: StoreOptions = {}): number {
  return withAuthLock(() => {
    const now = clock(opts);
    const at = now.toISOString();
    const file = read();
    const list = current(file.conversations, now);
    let n = 0;
    const next = list.map((c) => {
      const m = pendingOf(c);
      if (!m || alive.has(m.id)) return c;
      n++;
      const failed: Message = { ...m, status: "failed", failure: { code: "interrupted", retry: true }, text: FAILURE_WORDS.interrupted, updated: at };
      return { ...c, state: "failed" as const, messages: [...c.messages.slice(0, -1), failed], updated: at };
    });
    const holds = storedHolds(file);
    const left = holds.filter((h) => !alive.has(h.message));
    const due = new Set(left.filter((h) => !h.settle && h.usd > 0).map((h) => h.id));
    if (due.size) {
      const day = (h: StoredHold) => dayOf(new Date(Math.min(now.getTime(), Date.parse(h.until ?? at))));
      // journaled first: the usage is then added by the write below, once, also after a stop in between
      writeHoldFile(holds.map((h) => (due.has(h.id) ? { ...h, settle: { day: day(h), add: { costUsd: h.usd } } } : h)));
    }
    if (n > 0 || left.length > 0) save(file, next, file.usage, (h) => !h.settle && h.usd <= 0 && !alive.has(h.message));
    return n;
  });
}

/** Applies the retention policy to the file: wipes expired conversations and removes old deleted records. Returns how many changed. */
export function sweepHelp(opts: StoreOptions = {}): { expired: number; removed: number } {
  return withAuthLock(() => {
    const now = clock(opts);
    const file = read();
    const before = file.conversations;
    const after = current(before, now);
    const usage = file.usage.filter((u) => u.day >= dayOf(new Date(now.getTime() - USAGE_KEEP_DAYS * 86_400_000)));
    const expired = after.filter((c) => c.state === "deleted" && before.find((b) => b.id === c.id)?.state !== "deleted").length;
    const removed = before.length - after.length;
    if (expired > 0 || removed > 0 || usage.length !== file.usage.length) save(file, after, usage);
    return { expired, removed };
  });
}

/** Removes every conversation of an account, with nothing left, when the account is deleted. Only inside withAuthLock. */
export function removeHelpLocked(owner: string): number {
  if (!authLockHeld()) throw new Error("removeHelpLocked must run inside withAuthLock");
  const file = read();
  const mine = file.conversations.filter((c) => c.owner === owner);
  if (!mine.length && !file.usage.some((u) => u.owner === owner) && !storedHolds(file).some((h) => h.owner === owner)) return 0;
  save(file, file.conversations.filter((c) => c.owner !== owner), file.usage.filter((u) => u.owner !== owner), (h) => h.owner === owner);
  return mine.length;
}

// ---- usage -----------------------------------------------------------------------------------------

/** The day of a time, in UTC: the key of a usage row. */
export const dayOf = (d: Date): string => d.toISOString().slice(0, 10);

/** The usage rows, oldest day first. For administrators only: the routes decide who gets them. */
export function readUsage(): UsageRow[] {
  return read().usage.map(copy).sort((a, b) => a.day.localeCompare(b.day) || a.owner.localeCompare(b.owner));
}

/** What an account used on the day of `now`. */
export function usageToday(owner: string, opts: StoreOptions = {}): UsageRow {
  const day = dayOf(clock(opts));
  return copy(read().usage.find((u) => u.day === day && u.owner === owner) ?? { day, owner, turns: 0, failed: 0, costUsd: 0, inputTokens: 0, outputTokens: 0 });
}

/** What all accounts together spent on the day of `now`, in USD. */
export function spentToday(opts: StoreOptions = {}): number {
  const day = dayOf(clock(opts));
  return read().usage.filter((u) => u.day === day).reduce((n, u) => n + u.costUsd, 0);
}

type UsageAdd = Partial<Omit<UsageRow, "day" | "owner">>;

/** The rows with `add` put on the one of this account and day. Numbers that are not finite or below zero count as 0. */
function withUsage(usage: UsageRow[], owner: string, day: string, add: UsageAdd): UsageRow[] {
  const n = (v: number | undefined) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  const old = usage.find((u) => u.day === day && u.owner === owner) ?? { day, owner, turns: 0, failed: 0, costUsd: 0, inputTokens: 0, outputTokens: 0 };
  const next: UsageRow = {
    day,
    owner,
    turns: old.turns + Math.floor(n(add.turns)),
    failed: old.failed + Math.floor(n(add.failed)),
    costUsd: old.costUsd + n(add.costUsd),
    inputTokens: old.inputTokens + Math.floor(n(add.inputTokens)),
    outputTokens: old.outputTokens + Math.floor(n(add.outputTokens)),
  };
  return [...usage.filter((u) => u !== old), next];
}

/** Adds to the usage row of the account for the day of `now`. */
export function addUsage(owner: string, add: UsageAdd, opts: StoreOptions = {}): UsageRow {
  return withAuthLock(() => {
    const day = dayOf(clock(opts));
    const file = read();
    const usage = save(file, file.conversations, withUsage(file.usage, owner, day, add));
    return copy(usage.find((u) => u.day === day && u.owner === owner)!);
  });
}

// ---- holds -----------------------------------------------------------------------------------------

/** A call that timed out takes a moment to stop. */
export const HOLD_GRACE_MS = 60_000;

export interface HoldOptions extends StoreOptions {
  /** The time limit of the call: the hold then says until when the call can still run. */
  timeoutMs?: number;
}

/** The holds whose usage is not in `help.json` yet. Throws when a file cannot be read. */
export function readHolds(): SpendHold[] {
  const current = contentHash(helpPath());
  return storedHolds(read())
    .filter((h) => h.settle?.after !== current)
    .map(({ settle: _settle, ...h }) => h);
}

/** Stores what a model call may cost, before it is made. Returns the id of the hold; throws when it cannot be written. */
export function holdSpend(owner: string, message: string, usd: number, opts: HoldOptions = {}): string {
  return withAuthLock(
    () => {
      const now = clock(opts);
      const until = opts.timeoutMs === undefined ? undefined : new Date(now.getTime() + opts.timeoutMs + HOLD_GRACE_MS).toISOString();
      const hold: SpendHold = { id: randomUUID(), owner, message, usd, at: now.toISOString(), ...(until ? { until } : {}) };
      writeHoldFile([...storedHolds(read()), hold]);
      return hold.id;
    },
    undefined,
    // a hold that is written must be known to its call, else nothing would ever settle it
    () => {},
  );
}

/** The numbers of `add` that change a usage row. */
function counted(add: UsageAdd): UsageAdd {
  const keys = ["turns", "failed", "costUsd", "inputTokens", "outputTokens"] as const;
  return Object.fromEntries(
    keys.flatMap((k) => {
      const v = add[k];
      if (typeof v !== "number" || !Number.isFinite(v)) return [];
      const n = k === "costUsd" ? v : Math.floor(v);
      return n > 0 ? [[k, n]] : [];
    }),
  );
}

/**
 * Stores what a call used, on the day of `now`, and removes its hold. The usage is journaled in the hold first
 * (`hold-file.ts`), so it is added exactly once, also when a write fails or the server stops in between. A hold that is
 * gone or settled adds nothing again, so a call that only seemed to fail can be repeated.
 */
export function settleSpend(hold: string, owner: string, add: UsageAdd, opts: StoreOptions = {}): void {
  withAuthLock(() => {
    const file = read();
    const found = storedHolds(file).find((h) => h.id === hold);
    if (!found) return;
    // a hold already settled (its usage is in help.json, or waits in its journal) only gets its write
    if (found.settle) return void save(file, file.conversations, file.usage);
    const used = counted(add);
    if (Object.keys(used).length === 0) return void save(file, file.conversations, file.usage, (h) => h.id === hold);
    writeHoldFile(storedHolds(file).map((h) => (h.id === hold ? { ...h, owner, settle: { day: dayOf(clock(opts)), add: used } } : h)));
    save(file, file.conversations, file.usage);
  });
}
