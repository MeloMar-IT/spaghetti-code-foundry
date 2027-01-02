import { z } from "zod";
import { limitText } from "../work-sources/contract.js";
import { RELEASE_UPLOAD_TIMEOUT_MS, readReleases, releasesHandle, releasesProblem } from "./releases.js";
import type { CodePlatformReleases, CodePlatformReleasesHandle, ReleaseCallName } from "./releases.js";

/**
 * The code platform contract (#1873, part 1 of #1776): a named code platform (pull requests, checks, reviews, comments) with six
 * functions (and three optional lookups, #2202, and an optional group of eleven release functions, #2203), the strict check of what a plugin answers, and the guard every call goes through (checked arguments, a deadline, a cap
 * of waiting calls). It imports only zod and `limitText`, so plugins/load.ts can use it without an import cycle. Nothing a plugin
 * says (an error text) is passed on: only the fixed reasons below. The deadline is cooperative: the signal is aborted, but a plugin
 * that blocks the thread cannot be interrupted; its overrun is caught when it returns.
 */

export const CODE_PLATFORM_TIMEOUT_MS = 30_000;
export const MAX_WAITING_CALLS = 8;
export const MAX_CHECKS = 500;
export const MAX_REVIEWS = 1000;
export const GITHUB_PLATFORM_NAME = "github";
export const CODE_PLATFORM_NAME_RE = /^[a-z][a-z0-9-]{0,39}$/;
export const CODE_PLATFORM_FUNCTIONS = ["openChange", "updateChange", "mergeChange", "checks", "reviews", "comment"] as const;
/** The three optional lookups (#2202): a platform gives all three or none. */
export const CODE_PLATFORM_LOOKUPS = ["findChange", "changeState", "branchMerged"] as const;
export type CodePlatformFunction = (typeof CODE_PLATFORM_FUNCTIONS)[number] | (typeof CODE_PLATFORM_LOOKUPS)[number] | ReleaseCallName;
/** The state of a change request; `gone` when the platform has no such change. */
export type PlatformChangeState = "open" | "merged" | "closed" | "gone";
/** Whether a head is merged into a base; `gone` when the base or the head is not there. */
export type PlatformBranchMerge = "merged" | "not_merged" | "gone";
type Answer<T> = T | PromiseLike<T>;

/** A change request (pull request) to open. */
export interface NewChange {
  /** `owner/name`, or `group/sub/name`. */
  repo: string;
  head: string;
  base: string;
  title: string;
  body: string;
  draft?: boolean;
}
/** A change request that was opened. */
export interface OpenedChange {
  /** A positive whole number, unique in the repository. */
  id: number;
  url: string;
}
/** What to change on a change request; at least one field. */
export interface ChangeEdit {
  title?: string;
  body?: string;
  base?: string;
  state?: "open" | "closed";
}
/** How to merge a change request. `expectedHead` is the commit the head must still be at. */
export interface MergeOptions {
  method: "merge" | "squash" | "rebase";
  expectedHead?: string;
}
/** The result of a merge: `merged` is false when the platform did not merge (not open, head moved). */
export interface MergeOutcome {
  merged: boolean;
  sha?: string;
}
export type CheckState = "pending" | "success" | "failure" | "neutral" | "skipped" | "cancelled";
/** One check (CI job) of a commit. */
export interface ChangeCheck {
  name: string;
  state: CheckState;
  url?: string;
}
export type ReviewState = "approved" | "changes_requested" | "commented" | "dismissed" | "pending";
/** One review of a change request. */
export interface PlatformReview {
  id: string;
  author: string;
  state: ReviewState;
  body: string;
  submittedAt?: string;
}

/** What a plugin gives `api.codePlatform`. Every function may be synchronous or return a promise. */
export interface CodePlatform {
  readonly name: string;
  openChange(change: NewChange, signal: AbortSignal): Answer<OpenedChange>;
  /** Answers nothing (undefined). */
  updateChange(repo: string, id: number, edit: ChangeEdit, signal: AbortSignal): Answer<void>;
  mergeChange(repo: string, id: number, options: MergeOptions, signal: AbortSignal): Answer<MergeOutcome>;
  checks(repo: string, ref: string, signal: AbortSignal): Answer<ChangeCheck[]>;
  reviews(repo: string, id: number, signal: AbortSignal): Answer<PlatformReview[]>;
  comment(repo: string, id: number, body: string, signal: AbortSignal): Answer<{ id: string }>;
  /** Optional, with `changeState` and `branchMerged` (all three or none): the open change of `head`, or null. */
  findChange?(repo: string, head: string, signal: AbortSignal): Answer<OpenedChange | null>;
  /** Optional, see `findChange`. */
  changeState?(repo: string, id: number, signal: AbortSignal): Answer<PlatformChangeState>;
  /** Optional, see `findChange`. `head` is a branch or a commit id. */
  branchMerged?(repo: string, base: string, head: string, signal: AbortSignal): Answer<PlatformBranchMerge>;
  /** Optional (#2203): the eleven release functions, all or none. Nothing in the Foundry calls them yet. */
  releases?: CodePlatformReleases;
}

/** What a caller may add to a call: its own cancel signal and a deadline; the deadline never exceeds the contract's. */
export interface CallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** What the Foundry calls: checked arguments, a deadline, checked answers. Rejects with CodePlatformError. */
export interface CodePlatformHandle {
  readonly name: string;
  readonly plugin: string;
  /** `options.signal` (the caller's cancel) and `options.timeoutMs` (shorter than the contract's deadline) only shorten the call. */
  openChange(change: NewChange, options?: CallOptions): Promise<OpenedChange>;
  /** `call.signal` and `call.timeoutMs` only shorten the call, as for `openChange`. */
  updateChange(repo: string, id: number, edit: ChangeEdit, call?: CallOptions): Promise<void>;
  /** `call.signal` and `call.timeoutMs` only shorten the call, as for `openChange`. */
  mergeChange(repo: string, id: number, options: MergeOptions, call?: CallOptions): Promise<MergeOutcome>;
  /** `call.signal` and `call.timeoutMs` only shorten the call, as for `openChange`. */
  checks(repo: string, ref: string, call?: CallOptions): Promise<ChangeCheck[]>;
  reviews(repo: string, id: number, call?: CallOptions): Promise<PlatformReview[]>;
  /** Answers the id of the new comment. */
  comment(repo: string, id: number, body: string, call?: CallOptions): Promise<string>;
  /** Only when the platform gives the three lookups. Answers the open change of `head`, or null. */
  findChange?(repo: string, head: string, call?: CallOptions): Promise<OpenedChange | null>;
  changeState?(repo: string, id: number, call?: CallOptions): Promise<PlatformChangeState>;
  branchMerged?(repo: string, base: string, head: string, call?: CallOptions): Promise<PlatformBranchMerge>;
  /** Only when the platform gives the releases group. */
  releases?: CodePlatformReleasesHandle;
}

export class CodePlatformError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CodePlatformError";
  }
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const MAX_TEXT = 100_000;
const SEGMENT_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const REF_RE = /^[A-Za-z0-9._/+-]{1,255}$/;
const SHA_RE = /^[0-9a-f]{7,64}$/;

/** Why `platform` is not a code platform, in fixed words; undefined when it is one. Checks the shape only. */
export function codePlatformProblem(platform: unknown): string | undefined {
  if (!platform || typeof platform !== "object") return "the platform must be an object";
  const s = platform as Record<string, unknown>;
  const name = s.name;
  if (name === undefined || name === null || name === "") return "the platform needs a name";
  if (typeof name !== "string" || !CODE_PLATFORM_NAME_RE.test(name)) return "the name must be 1 to 40 lower-case letters, digits or dashes, starting with a letter";
  for (const fn of CODE_PLATFORM_FUNCTIONS) {
    if (s[fn] === undefined) return `${fn}() is missing`;
    if (typeof s[fn] !== "function") return `${fn} must be a function`;
  }
  const given = CODE_PLATFORM_LOOKUPS.filter((fn) => s[fn] !== undefined);
  for (const fn of given) {
    if (typeof s[fn] !== "function") return `${fn} must be a function`;
  }
  if (given.length > 0 && given.length < CODE_PLATFORM_LOOKUPS.length) {
    const missing = CODE_PLATFORM_LOOKUPS.filter((fn) => s[fn] === undefined);
    return `findChange(), changeState() and branchMerged() come together: ${missing.join("(), ")}() is missing`;
  }
  if (s.releases !== undefined) return releasesProblem(s.releases);
  return undefined;
}

/**
 * Reads each part of `platform` once and checks that copy; the copy is what gets supplied. The functions are called with `this` set
 * to the plugin's own object, so a class-based platform works. The name `github` is the built-in platform and is refused here.
 */
export function readCodePlatform(platform: unknown): { platform: CodePlatform } | { problem: string } {
  if (!platform || typeof platform !== "object") return { problem: "the platform must be an object" };
  const s = platform as Record<string, unknown>;
  let copy: Record<string, unknown>;
  let rel: ReturnType<typeof readReleases> | undefined;
  try {
    copy = {
      name: s.name,
      openChange: s.openChange,
      updateChange: s.updateChange,
      mergeChange: s.mergeChange,
      checks: s.checks,
      reviews: s.reviews,
      comment: s.comment,
      findChange: s.findChange,
      changeState: s.changeState,
      branchMerged: s.branchMerged,
    };
    rel = s.releases === undefined ? undefined : readReleases(s.releases);
    if (rel && "group" in rel) copy.releases = rel.group;
  } catch {
    return { problem: "the platform could not be read" };
  }
  const problem = codePlatformProblem(copy) ?? (rel && "problem" in rel ? rel.problem : undefined);
  if (problem) return { problem };
  if (copy.name === GITHUB_PLATFORM_NAME) return { problem: `the name "${GITHUB_PLATFORM_NAME}" is the built-in platform` };
  const bound: Record<string, unknown> = { name: copy.name };
  for (const fn of CODE_PLATFORM_FUNCTIONS) {
    const f = copy[fn] as (...a: unknown[]) => unknown; // codePlatformProblem has just checked it is a function
    bound[fn] = (...a: unknown[]): unknown => f.apply(s, a);
  }
  for (const fn of CODE_PLATFORM_LOOKUPS) {
    if (copy[fn] === undefined) continue;
    const f = copy[fn] as (...a: unknown[]) => unknown; // codePlatformProblem has just checked it is a function
    bound[fn] = (...a: unknown[]): unknown => f.apply(s, a);
  }
  if (rel && "group" in rel) bound.releases = rel.group;
  // codePlatformProblem has just checked the name and each of the six functions
  return { platform: Object.freeze(bound) as unknown as CodePlatform };
}

const text = (max: number) => z.string().max(max);
const label = (max: number) => z.string().min(1).max(max).refine((s) => !CONTROL.test(s), "has a control character");
const date = z.string().max(40).refine((s) => !Number.isNaN(Date.parse(s)), "is not a date");
const positiveId = z.number().int().positive().refine((n) => Number.isSafeInteger(n));
const httpUrl = z.string().max(2000).refine((s) => {
  if (/[\s\u0000-\u001f\u007f-\u009f]/.test(s)) return false;
  try {
    const u = new URL(s);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}, "is not an http(s) address");

const OpenedSchema = z.object({ id: positiveId, url: httpUrl });
const MergeSchema = z.object({ merged: z.boolean(), sha: z.string().regex(SHA_RE).optional() });
const CheckSchema = z.object({
  name: label(200),
  state: z.enum(["pending", "success", "failure", "neutral", "skipped", "cancelled"]),
  url: httpUrl.optional(),
});
const ReviewSchema = z.object({
  id: label(100),
  author: label(100),
  state: z.enum(["approved", "changes_requested", "commented", "dismissed", "pending"]),
  body: text(MAX_TEXT),
  submittedAt: date.optional(),
});
const ChecksSchema = z.array(CheckSchema).max(MAX_CHECKS);
const ReviewsSchema = z.array(ReviewSchema).max(MAX_REVIEWS);
const ChangeStateSchema = z.enum(["open", "merged", "closed", "gone"]);
const BranchMergeSchema = z.enum(["merged", "not_merged", "gone"]);
const PostedSchema = z.object({ id: label(100) });

// ---- argument checks (a CodePlatformError in fixed words, before the plugin is called) ----
/** The answer as a list when it is an array of at most `max` entries; undefined otherwise. Reads no entry. */
function boundedList(v: unknown, max: number): unknown[] | undefined {
  if (!Array.isArray(v) || v.length > max) return undefined;
  return v;
}
function validRepo(v: unknown): v is string {
  if (typeof v !== "string" || v.length < 1 || v.length > 200) return false;
  const parts = v.split("/");
  return parts.length >= 2 && parts.every((p) => SEGMENT_RE.test(p) && p !== "." && p !== "..");
}
function validRef(v: unknown): v is string {
  return typeof v === "string" && REF_RE.test(v) && !v.startsWith("-") && !v.startsWith("/") && !v.includes("..");
}
function validId(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
}
function validTitle(v: unknown): v is string {
  return typeof v === "string" && v.length >= 1 && v.length <= 1000 && !CONTROL.test(v);
}
function validBody(v: unknown): v is string {
  return typeof v === "string" && v.length <= MAX_TEXT;
}

// ---- the registry ----
interface Registration {
  owner: string;
  plugin: string;
  name: string;
  fns: Readonly<CodePlatform>;
  report: (reason: string) => void;
  reported: Set<string>;
  waiting: number;
  disposed: boolean;
}
const registry = new Map<string, Registration>();

/** Takes the name. `readCodePlatform` must have passed already. */
export function supplyCodePlatform(s: { owner: string; plugin: string; platform: CodePlatform; report: (reason: string) => void }): "ok" | { taken: string } {
  const name = s.platform.name;
  const held = registry.get(name);
  if (held) return { taken: held.plugin };
  // the functions are bound now: a plugin that changes its object later has no effect
  const p = s.platform;
  const lookups: Partial<Pick<CodePlatform, "findChange" | "changeState" | "branchMerged">> = {};
  if (p.findChange && p.changeState && p.branchMerged) {
    lookups.findChange = p.findChange.bind(p);
    lookups.changeState = p.changeState.bind(p);
    lookups.branchMerged = p.branchMerged.bind(p);
  }
  const rel = p.releases === undefined ? undefined : readReleases(p.releases);
  const fns = Object.freeze({
    ...lookups,
    ...(rel && "group" in rel ? { releases: rel.group } : {}),
    name,
    openChange: p.openChange.bind(p),
    updateChange: p.updateChange.bind(p),
    mergeChange: p.mergeChange.bind(p),
    checks: p.checks.bind(p),
    reviews: p.reviews.bind(p),
    comment: p.comment.bind(p),
  });
  registry.set(name, { owner: s.owner, plugin: s.plugin, name, fns, report: s.report, reported: new Set(), waiting: 0, disposed: false });
  return "ok";
}

/** Removes the platforms of this owner; handles kept from before refuse every call. */
export function disposeCodePlatforms(owner: string): void {
  for (const [name, r] of registry) {
    if (r.owner !== owner) continue;
    r.disposed = true;
    registry.delete(name);
  }
}

function fail(reg: Registration, reason: string): CodePlatformError {
  const message = `code platform "${reg.name}": ${reason}`;
  if (!reg.reported.has(reason)) {
    reg.reported.add(reason);
    try {
      reg.report(message);
    } catch {
      /* a failing report must not reach the caller */
    }
  }
  return new CodePlatformError(message);
}

/** The guarded call: a deadline with an abort, a cap of waiting calls, a checked answer. */
async function call<T>(reg: Registration, fn: CodePlatformFunction, timeoutMs: number, invoke: (signal: AbortSignal) => unknown, check: (v: unknown) => T | undefined, outer?: AbortSignal): Promise<T> {
  if (reg.disposed) throw new CodePlatformError(`code platform "${reg.name}" is no longer supplied`);
  if (outer?.aborted) throw new CodePlatformError(`code platform "${reg.name}": ${fn}() was not called because the run was cancelled`);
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
  // a cancel settles the call at once, even when the plugin ignores its signal
  let onOuter: () => void = () => undefined;
  const cancelled = new Promise<"cancelled">((resolve) => {
    onOuter = () => {
      controller.abort();
      resolve("cancelled");
    };
  });
  outer?.addEventListener("abort", onOuter, { once: true });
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
  let r: { v: unknown } | "timeout" | "cancelled" = "timeout";
  try {
    r = await Promise.race([pending.then((v) => ({ v })), limit, cancelled]);
  } catch {
    threw = true;
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", onOuter);
  }
  // a cancelled run gets no answer, even a late one: the caller is told, and the plugin's failure is not reported
  if (r === "cancelled" || outer?.aborted) {
    controller.abort();
    throw new CodePlatformError(`code platform "${reg.name}": ${fn}() was cancelled`);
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

function reject(reg: Registration, fn: CodePlatformFunction, what: string): CodePlatformError {
  return new CodePlatformError(`code platform "${reg.name}": ${fn}() got ${what} that is not valid`);
}

/** Reads the known keys of `change` once; the result is what the plugin gets. A getter that throws is a bad argument. */
function readChange(reg: Registration, change: unknown): NewChange {
  const fn = "openChange";
  if (!change || typeof change !== "object") throw reject(reg, fn, "a change");
  let c: Record<string, unknown>;
  try {
    const o = change as Record<string, unknown>;
    c = { repo: o.repo, head: o.head, base: o.base, title: o.title, body: o.body, draft: o.draft };
  } catch {
    throw reject(reg, fn, "a change");
  }
  if (!validRepo(c.repo)) throw reject(reg, fn, "a repository");
  if (!validRef(c.head)) throw reject(reg, fn, "a head branch");
  if (!validRef(c.base)) throw reject(reg, fn, "a base branch");
  if (c.head === c.base) throw reject(reg, fn, "the same head and base branch");
  if (!validTitle(c.title)) throw reject(reg, fn, "a title");
  if (!validBody(c.body)) throw reject(reg, fn, "a text");
  if (c.draft !== undefined && typeof c.draft !== "boolean") throw reject(reg, fn, "a draft flag");
  return Object.freeze({ repo: c.repo, head: c.head, base: c.base, title: c.title, body: c.body, ...(c.draft !== undefined ? { draft: c.draft } : {}) });
}

function readEdit(reg: Registration, edit: unknown): ChangeEdit {
  const fn = "updateChange";
  if (!edit || typeof edit !== "object") throw reject(reg, fn, "an edit");
  let e: Record<string, unknown>;
  try {
    const o = edit as Record<string, unknown>;
    e = { title: o.title, body: o.body, base: o.base, state: o.state };
  } catch {
    throw reject(reg, fn, "an edit");
  }
  const out: ChangeEdit = {};
  if (e.title !== undefined) {
    if (!validTitle(e.title)) throw reject(reg, fn, "a title");
    out.title = e.title;
  }
  if (e.body !== undefined) {
    if (!validBody(e.body)) throw reject(reg, fn, "a text");
    out.body = e.body;
  }
  if (e.base !== undefined) {
    if (!validRef(e.base)) throw reject(reg, fn, "a base branch");
    out.base = e.base;
  }
  if (e.state !== undefined) {
    if (e.state !== "open" && e.state !== "closed") throw reject(reg, fn, "a state");
    out.state = e.state;
  }
  if (Object.keys(out).length === 0) throw reject(reg, fn, "an empty edit");
  return Object.freeze(out);
}

function readMerge(reg: Registration, options: unknown): MergeOptions {
  const fn = "mergeChange";
  if (!options || typeof options !== "object") throw reject(reg, fn, "options");
  let m: Record<string, unknown>;
  try {
    const o = options as Record<string, unknown>;
    m = { method: o.method, expectedHead: o.expectedHead };
  } catch {
    throw reject(reg, fn, "options");
  }
  if (m.method !== "merge" && m.method !== "squash" && m.method !== "rebase") throw reject(reg, fn, "a merge method");
  if (m.expectedHead === undefined) return Object.freeze({ method: m.method });
  if (typeof m.expectedHead !== "string" || !SHA_RE.test(m.expectedHead)) throw reject(reg, fn, "an expected head");
  return Object.freeze({ method: m.method, expectedHead: m.expectedHead });
}

function checkRepoId(reg: Registration, fn: CodePlatformFunction, repo: unknown, id: unknown): { repo: string; id: number } {
  if (!validRepo(repo)) throw reject(reg, fn, "a repository");
  if (!validId(id)) throw reject(reg, fn, "a change id");
  return { repo, id };
}

/** The deadline of one call: the caller's, when it is shorter than `max`. */
function shorter(opts: CallOptions | undefined, max: number): number {
  const asked = opts?.timeoutMs;
  return typeof asked === "number" && Number.isFinite(asked) && asked > 0 ? Math.min(asked, max) : max;
}

/** The handle of a supplied platform; undefined when no plugin supplies that name. */
export function suppliedCodePlatform(name: string, o?: { timeoutMs?: number }): CodePlatformHandle | undefined {
  const reg = registry.get(name);
  if (!reg) return undefined;
  const t = o?.timeoutMs ?? CODE_PLATFORM_TIMEOUT_MS;
  const f = reg.fns;
  const handle: CodePlatformHandle = {
    name: reg.name,
    plugin: reg.plugin,
    async openChange(change: NewChange, options?: CallOptions): Promise<OpenedChange> {
      const c = readChange(reg, change);
      const asked = options?.timeoutMs;
      const limit = typeof asked === "number" && Number.isFinite(asked) && asked > 0 ? Math.min(asked, t) : t;
      return call(reg, "openChange", limit, (sig) => f.openChange(c, sig), (v) => {
        const p = OpenedSchema.safeParse(v);
        return p.success ? { id: p.data.id, url: p.data.url } : undefined;
      }, options?.signal);
    },
    async updateChange(repo: string, id: number, edit: ChangeEdit, opts?: CallOptions): Promise<void> {
      const a = checkRepoId(reg, "updateChange", repo, id);
      const e = readEdit(reg, edit);
      await call(reg, "updateChange", shorter(opts, t), (sig) => f.updateChange(a.repo, a.id, e, sig), (v) => (v === undefined ? { done: true } : undefined), opts?.signal);
    },
    async mergeChange(repo: string, id: number, options: MergeOptions, opts?: CallOptions): Promise<MergeOutcome> {
      const a = checkRepoId(reg, "mergeChange", repo, id);
      const m = readMerge(reg, options);
      const asked = opts?.timeoutMs;
      const limit = typeof asked === "number" && Number.isFinite(asked) && asked > 0 ? Math.min(asked, t) : t;
      return call(reg, "mergeChange", limit, (sig) => f.mergeChange(a.repo, a.id, m, sig), (v) => {
        const p = MergeSchema.safeParse(v);
        if (!p.success) return undefined;
        return p.data.merged && p.data.sha !== undefined ? { merged: true, sha: p.data.sha } : { merged: p.data.merged };
      }, opts?.signal);
    },
    async checks(repo: string, ref: string, opts?: CallOptions): Promise<ChangeCheck[]> {
      if (!validRepo(repo)) throw reject(reg, "checks", "a repository");
      if (!validRef(ref)) throw reject(reg, "checks", "a ref");
      return call(reg, "checks", shorter(opts, t), (sig) => f.checks(repo, ref, sig), (v) => {
        // the size is checked before any entry is read, so an oversized answer costs no more than its length
        const list = boundedList(v, MAX_CHECKS);
        if (!list) return undefined;
        const p = ChecksSchema.safeParse(list);
        return p.success ? p.data.map((c) => ({ name: c.name, state: c.state, ...(c.url !== undefined ? { url: c.url } : {}) })) : undefined;
      }, opts?.signal);
    },
    async reviews(repo: string, id: number, opts?: CallOptions): Promise<PlatformReview[]> {
      const a = checkRepoId(reg, "reviews", repo, id);
      return call(reg, "reviews", shorter(opts, t), (sig) => f.reviews(a.repo, a.id, sig), (v) => {
        const list = boundedList(v, MAX_REVIEWS);
        if (!list) return undefined;
        const p = ReviewsSchema.safeParse(list);
        if (!p.success) return undefined;
        if (new Set(p.data.map((r) => r.id)).size !== p.data.length) return undefined;
        return p.data.map((r) => ({ id: r.id, author: r.author, state: r.state, body: r.body, ...(r.submittedAt !== undefined ? { submittedAt: r.submittedAt } : {}) }));
      }, opts?.signal);
    },
    async comment(repo: string, id: number, body: string, opts?: CallOptions): Promise<string> {
      const a = checkRepoId(reg, "comment", repo, id);
      if (!validBody(body)) throw reject(reg, "comment", "a text");
      const p = await call(reg, "comment", shorter(opts, t), (sig) => f.comment(a.repo, a.id, body, sig), (v) => {
        const r = PostedSchema.safeParse(v);
        return r.success ? { id: r.data.id } : undefined;
      }, opts?.signal);
      return p.id;
    },
  };
  const { findChange, changeState, branchMerged } = f;
  if (findChange && changeState && branchMerged) {
    handle.findChange = async (repo: string, head: string, opts?: CallOptions): Promise<OpenedChange | null> => {
      if (!validRepo(repo)) throw reject(reg, "findChange", "a repository");
      if (!validRef(head)) throw reject(reg, "findChange", "a head branch");
      // null is a valid answer, but `call` treats undefined as "not valid": the answer travels in a wrapper
      const r = await call(reg, "findChange", shorter(opts, t), (sig) => findChange(repo, head, sig), (v) => {
        if (v === null) return { found: null };
        const p = OpenedSchema.safeParse(v);
        return p.success ? { found: { id: p.data.id, url: p.data.url } } : undefined;
      }, opts?.signal);
      return r.found;
    };
    handle.changeState = async (repo: string, id: number, opts?: CallOptions): Promise<PlatformChangeState> => {
      const a = checkRepoId(reg, "changeState", repo, id);
      const r = await call(reg, "changeState", shorter(opts, t), (sig) => changeState(a.repo, a.id, sig), (v) => {
        const p = ChangeStateSchema.safeParse(v);
        return p.success ? { state: p.data } : undefined;
      }, opts?.signal);
      return r.state;
    };
    handle.branchMerged = async (repo: string, base: string, head: string, opts?: CallOptions): Promise<PlatformBranchMerge> => {
      if (!validRepo(repo)) throw reject(reg, "branchMerged", "a repository");
      if (!validRef(base)) throw reject(reg, "branchMerged", "a base branch");
      if (!validRef(head)) throw reject(reg, "branchMerged", "a head");
      const r = await call(reg, "branchMerged", shorter(opts, t), (sig) => branchMerged(repo, base, head, sig), (v) => {
        const p = BranchMergeSchema.safeParse(v);
        return p.success ? { state: p.data } : undefined;
      }, opts?.signal);
      return r.state;
    };
  }
  if (f.releases) {
    handle.releases = releasesHandle(f.releases, {
      call: (fn, limit, invoke, check, outer) => call(reg, fn, limit, invoke, check, outer),
      reject: (fn, what) => reject(reg, fn, what),
      repo: validRepo,
      timeoutMs: t,
      uploadTimeoutMs: o?.timeoutMs ?? RELEASE_UPLOAD_TIMEOUT_MS,
    });
  }
  return Object.freeze(handle);
}
