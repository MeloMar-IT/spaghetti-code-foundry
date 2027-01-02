import { isAbsolute } from "node:path";
import type { CallOptions } from "./contract.js";

/**
 * The optional `releases` group of a code platform (#2203, part 3 of 7 of #1970): eleven functions that read, make, publish and remove
 * releases, attach and remove files, and read and make tags. A platform gives all eleven or none. This module holds the types, the
 * rules for arguments, the shape checks for answers and the guarded handle. It imports only TYPES from contract.ts (the guard is
 * handed over as a `ReleaseGuard`), so there is no import cycle at run time. Nothing a plugin answers reaches a message: a bad
 * answer gives the fixed text of the guard.
 */

export const RELEASE_FUNCTIONS = ["list", "get", "latest", "createDraft", "updateNotes", "publish", "remove", "uploadAsset", "removeAsset", "tagRef", "createTag"] as const;
export type ReleaseFunction = (typeof RELEASE_FUNCTIONS)[number];
export type ReleaseCallName = `releases.${ReleaseFunction}`;
export const MAX_RELEASES = 1000;
export const MAX_RELEASE_ASSETS = 1000;
export const MAX_RELEASE_TEXT = 1_000_000;
/** The deadline of `uploadAsset`; every other release function has the deadline of the contract. */
export const RELEASE_UPLOAD_TIMEOUT_MS = 600_000;
const MAX_NAME = 100_000;
const MAX_TAG_MESSAGE = 100_000;
const MAX_PATH = 4096;

type Answer<T> = T | PromiseLike<T>;

/** A release to make as a draft. */
export interface NewRelease {
  tag: string;
  body: string;
  prerelease: boolean;
  /** 7 to 64 lower-case hex digits: the commit the tag is made at, when the tag is not there yet. */
  commit?: string;
}
export interface PlatformReleaseAsset {
  /** Opaque. */
  id: string;
  name: string;
  url?: string;
  size?: number;
}
export interface PlatformRelease {
  /** Opaque. */
  id: string;
  tag: string;
  draft: boolean;
  prerelease: boolean;
  body: string;
  url?: string;
  createdAt?: string;
  assets: PlatformReleaseAsset[];
}
/** A file to attach: `name` is the name it gets, `file` an absolute path on this computer. */
export interface ReleaseFile {
  name: string;
  file: string;
}
export interface NewTag {
  name: string;
  commit: string;
  message: string;
}
export interface PlatformTag {
  name: string;
  /** 7 to 64 lower-case hex digits. */
  commit: string;
}

/** What a plugin gives as `releases`. Every function may be synchronous or return a promise. */
export interface CodePlatformReleases {
  list(repo: string, signal: AbortSignal): Answer<PlatformRelease[]>;
  /** Answers null when there is no such release. */
  get(repo: string, id: string, signal: AbortSignal): Answer<PlatformRelease | null>;
  /** The newest published release, or null. */
  latest(repo: string, signal: AbortSignal): Answer<PlatformRelease | null>;
  createDraft(repo: string, release: NewRelease, signal: AbortSignal): Answer<PlatformRelease>;
  /** Answers nothing (undefined). */
  updateNotes(repo: string, id: string, body: string, signal: AbortSignal): Answer<void>;
  publish(repo: string, id: string, signal: AbortSignal): Answer<PlatformRelease>;
  /** Answers nothing. A release that is not there counts as removed. */
  remove(repo: string, id: string, signal: AbortSignal): Answer<void>;
  uploadAsset(repo: string, id: string, file: ReleaseFile, signal: AbortSignal): Answer<PlatformReleaseAsset>;
  /** Answers nothing. An asset that is not there counts as removed. */
  removeAsset(repo: string, id: string, assetId: string, signal: AbortSignal): Answer<void>;
  /** Answers null when there is no such tag. */
  tagRef(repo: string, name: string, signal: AbortSignal): Answer<PlatformTag | null>;
  createTag(repo: string, tag: NewTag, signal: AbortSignal): Answer<PlatformTag>;
}

/** What the Foundry calls: checked arguments, a deadline, checked answers. The last argument is the optional call options. */
export interface CodePlatformReleasesHandle {
  list(repo: string, call?: CallOptions): Promise<PlatformRelease[]>;
  get(repo: string, id: string, call?: CallOptions): Promise<PlatformRelease | null>;
  latest(repo: string, call?: CallOptions): Promise<PlatformRelease | null>;
  createDraft(repo: string, release: NewRelease, call?: CallOptions): Promise<PlatformRelease>;
  updateNotes(repo: string, id: string, body: string, call?: CallOptions): Promise<void>;
  publish(repo: string, id: string, call?: CallOptions): Promise<PlatformRelease>;
  remove(repo: string, id: string, call?: CallOptions): Promise<void>;
  /** Has a deadline of 10 minutes. */
  uploadAsset(repo: string, id: string, file: ReleaseFile, call?: CallOptions): Promise<PlatformReleaseAsset>;
  removeAsset(repo: string, id: string, assetId: string, call?: CallOptions): Promise<void>;
  tagRef(repo: string, name: string, call?: CallOptions): Promise<PlatformTag | null>;
  createTag(repo: string, tag: NewTag, call?: CallOptions): Promise<PlatformTag>;
}

// ---- the rules for arguments (also used by the contract suite) ----
// eslint-disable-next-line no-control-regex
const TAG_BAD = /[\s\u0000-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const ASSET_RE = /^\w[\w.-]{0,254}$/;
const SHA_RE = /^[0-9a-f]{7,64}$/;

/** The loose tag rule of the story store: not empty, no whitespace or control character, no leading `-`, no `..`. No length limit. */
export function validTag(v: unknown): v is string {
  return typeof v === "string" && v !== "" && v !== "." && !TAG_BAD.test(v) && !v.startsWith("-") && !v.includes("..");
}
export function validAssetName(v: unknown): v is string {
  return typeof v === "string" && ASSET_RE.test(v);
}
/** An absolute path of at most 4096 characters without a control character. */
export function validUploadFile(v: unknown): v is string {
  return typeof v === "string" && v.length >= 1 && v.length <= MAX_PATH && !CONTROL.test(v) && isAbsolute(v);
}
function validCommit(v: unknown): v is string {
  return typeof v === "string" && SHA_RE.test(v);
}
/** An opaque id: 1 to 100000 characters without a control character, and not `.` or `..` (a path segment that would climb). */
function validId(v: unknown): v is string {
  return typeof v === "string" && v.length >= 1 && v.length <= MAX_NAME && !CONTROL.test(v) && v !== "." && v !== "..";
}
function validText(v: unknown, max: number): v is string {
  return typeof v === "string" && v.length <= max;
}
function httpUrl(v: unknown): v is string {
  // eslint-disable-next-line no-control-regex
  if (typeof v !== "string" || v.length > 2000 || /[\s\u0000-\u001f\u007f-\u009f]/.test(v)) return false;
  try {
    const u = new URL(v);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// ---- the shape of the group ----
/** Why `group` is not a releases group, in fixed words; undefined when it is one. Checks the shape only. */
export function releasesProblem(group: unknown): string | undefined {
  if (!group || typeof group !== "object") return "releases must be an object";
  const g = group as Record<string, unknown>;
  for (const fn of RELEASE_FUNCTIONS) {
    let f: unknown;
    try {
      f = g[fn];
    } catch {
      return "the releases group could not be read";
    }
    if (f === undefined) return `releases.${fn}() is missing`;
    if (typeof f !== "function") return `releases.${fn} must be a function`;
  }
  return undefined;
}

/** Reads each function of `group` once and binds it to `group`: the result is frozen, so a later change by the plugin has no effect. */
export function readReleases(group: unknown): { group: Readonly<CodePlatformReleases> } | { problem: string } {
  if (!group || typeof group !== "object") return { problem: "releases must be an object" };
  const g = group as Record<string, unknown>;
  const copy: Record<string, unknown> = {};
  try {
    for (const fn of RELEASE_FUNCTIONS) copy[fn] = g[fn];
  } catch {
    return { problem: "the releases group could not be read" };
  }
  const problem = releasesProblem(copy);
  if (problem) return { problem };
  const bound: Record<string, unknown> = {};
  for (const fn of RELEASE_FUNCTIONS) {
    const f = copy[fn] as (...a: unknown[]) => unknown; // releasesProblem has just checked it is a function
    bound[fn] = (...a: unknown[]): unknown => f.apply(group, a);
  }
  // releasesProblem has just checked each of the eleven functions
  return { group: Object.freeze(bound) as unknown as Readonly<CodePlatformReleases> };
}

// ---- the shape of answers: a value, or a reason in our own fixed words (never the platform's text) ----
export type Checked<T> = { value: T } | { problem: string };
const bad = (problem: string): { problem: string } => ({ problem });

export function checkAsset(v: unknown): Checked<PlatformReleaseAsset> {
  if (!isRecord(v)) return bad("an asset that is not an object");
  const { id, name, url, size } = v;
  if (!validId(id)) return bad("an asset id that is not 1 to 100000 characters without control characters");
  if (!validAssetName(name)) return bad("an asset name that is not valid");
  if (url !== undefined && !httpUrl(url)) return bad("an asset url that is not an http(s) address");
  if (size !== undefined && !(typeof size === "number" && Number.isSafeInteger(size) && size >= 0)) return bad("an asset size that is not a whole number");
  return { value: { id, name, ...(typeof url === "string" ? { url } : {}), ...(typeof size === "number" ? { size } : {}) } };
}

export function checkRelease(v: unknown): Checked<PlatformRelease> {
  if (!isRecord(v)) return bad("something that is not a release object");
  const { id, tag, draft, prerelease, body, url, createdAt, assets } = v;
  if (!validId(id)) return bad("a release id that is not 1 to 100000 characters without control characters");
  if (!validTag(tag) || tag.length > MAX_NAME) return bad("a release tag that is not valid");
  if (typeof draft !== "boolean") return bad("a draft flag that is not true or false");
  if (typeof prerelease !== "boolean") return bad("a prerelease flag that is not true or false");
  if (!validText(body, MAX_RELEASE_TEXT)) return bad(`release notes that are not a string of at most ${MAX_RELEASE_TEXT} characters`);
  if (url !== undefined && !httpUrl(url)) return bad("a release url that is not an http(s) address");
  if (createdAt !== undefined && (typeof createdAt !== "string" || createdAt.length > 40 || Number.isNaN(Date.parse(createdAt)))) return bad("a createdAt that is not a date");
  // the size is checked before any entry is read, so an oversized answer costs no more than its length
  if (!Array.isArray(assets) || assets.length > MAX_RELEASE_ASSETS) return bad(`assets that are not a list of at most ${MAX_RELEASE_ASSETS}`);
  const list: PlatformReleaseAsset[] = [];
  const seen = new Set<string>();
  // an index loop, not forEach: forEach skips the holes of a sparse list
  for (let i = 0; i < assets.length; i++) {
    const a = checkAsset(assets[i]);
    if ("problem" in a) return bad(`${a.problem} at assets[${i}]`);
    if (seen.has(a.value.id)) return bad(`an asset id twice at assets[${i}]`);
    seen.add(a.value.id);
    list.push(a.value);
  }
  return { value: { id, tag, draft, prerelease, body, ...(typeof url === "string" ? { url } : {}), ...(typeof createdAt === "string" ? { createdAt } : {}), assets: list } };
}

export function checkReleaseList(v: unknown): Checked<PlatformRelease[]> {
  if (!Array.isArray(v)) return bad("something that is not a list");
  if (v.length > MAX_RELEASES) return bad(`more than ${MAX_RELEASES} releases`);
  const out: PlatformRelease[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < v.length; i++) {
    const r = checkRelease(v[i]);
    if ("problem" in r) return bad(`${r.problem} at [${i}]`);
    if (seen.has(r.value.id)) return bad(`a release id twice at [${i}]`);
    seen.add(r.value.id);
    out.push(r.value);
  }
  return { value: out };
}

export function checkTag(v: unknown): Checked<PlatformTag> {
  if (!isRecord(v)) return bad("something that is not a tag object");
  const { name, commit } = v;
  if (!validTag(name) || name.length > MAX_NAME) return bad("a tag name that is not valid");
  if (!validCommit(commit)) return bad("a commit that is not 7 to 64 lower-case hex digits");
  return { value: { name, commit } };
}

/** Whether two commit ids name the same commit (one may be an abbreviation of the other). */
export function sameCommit(a: string, b: string): boolean {
  return a.startsWith(b) || b.startsWith(a);
}

// ---- the guarded handle ----
/** What the guard of contract.ts hands over: its private call, reject, repo check and deadlines. */
export interface ReleaseGuard {
  call<T>(fn: ReleaseCallName, timeoutMs: number, invoke: (signal: AbortSignal) => unknown, check: (v: unknown) => T | undefined, outer?: AbortSignal): Promise<T>;
  reject(fn: ReleaseCallName, what: string): Error;
  repo(v: unknown): v is string;
  timeoutMs: number;
  uploadTimeoutMs: number;
}

/** The deadline of one call: the caller's, when it is shorter than `max`. */
function shorter(opts: CallOptions | undefined, max: number): number {
  const asked = opts?.timeoutMs;
  return typeof asked === "number" && Number.isFinite(asked) && asked > 0 ? Math.min(asked, max) : max;
}

/** Reads the keys of an argument object once. A getter that throws is a bad argument. */
function readKeys(g: ReleaseGuard, fn: ReleaseCallName, v: unknown, what: string, keys: readonly string[]): Record<string, unknown> {
  if (!isRecord(v)) throw g.reject(fn, what);
  const out: Record<string, unknown> = {};
  try {
    for (const k of keys) out[k] = v[k];
  } catch {
    throw g.reject(fn, what);
  }
  return out;
}

export function releasesHandle(f: Readonly<CodePlatformReleases>, g: ReleaseGuard): CodePlatformReleasesHandle {
  const t = g.timeoutMs;
  const repoOf = (fn: ReleaseCallName, repo: unknown): string => {
    if (!g.repo(repo)) throw g.reject(fn, "a repository");
    return repo;
  };
  const idOf = (fn: ReleaseCallName, id: unknown, what = "a release id"): string => {
    if (!validId(id)) throw g.reject(fn, what);
    return id;
  };
  // `undefined` is "not valid" to the guard, so each answer travels in a wrapper
  const done = (v: unknown): { done: true } | undefined => (v === undefined ? { done: true } : undefined);
  const one = (id: string, v: unknown): { v: PlatformRelease } | undefined => {
    const r = checkRelease(v);
    return "value" in r && r.value.id === id ? { v: r.value } : undefined;
  };
  const oneOrNull = (id: string | undefined, v: unknown): { v: PlatformRelease | null } | undefined => {
    if (v === null) return { v: null };
    const r = checkRelease(v);
    return "value" in r && (id === undefined || r.value.id === id) ? { v: r.value } : undefined;
  };
  // `latest` answers a published release only: a draft is "not valid" here, never an answer
  const publishedOrNull = (v: unknown): { v: PlatformRelease | null } | undefined => {
    const a = oneOrNull(undefined, v);
    return a && a.v !== null && a.v.draft ? undefined : a;
  };
  const tagOrNull = (name: string, v: unknown): { v: PlatformTag | null } | undefined => {
    if (v === null) return { v: null };
    const r = checkTag(v);
    return "value" in r && r.value.name === name ? { v: r.value } : undefined;
  };

  return Object.freeze({
    async list(repo: string, opts?: CallOptions): Promise<PlatformRelease[]> {
      const fn = "releases.list";
      const r = repoOf(fn, repo);
      const got = await g.call(fn, shorter(opts, t), (sig) => f.list(r, sig), (v) => {
        const c = checkReleaseList(v);
        return "value" in c ? { v: c.value } : undefined;
      }, opts?.signal);
      return got.v;
    },
    async get(repo: string, id: string, opts?: CallOptions): Promise<PlatformRelease | null> {
      const fn = "releases.get";
      const r = repoOf(fn, repo);
      const i = idOf(fn, id);
      return (await g.call(fn, shorter(opts, t), (sig) => f.get(r, i, sig), (v) => oneOrNull(i, v), opts?.signal)).v;
    },
    async latest(repo: string, opts?: CallOptions): Promise<PlatformRelease | null> {
      const fn = "releases.latest";
      const r = repoOf(fn, repo);
      return (await g.call(fn, shorter(opts, t), (sig) => f.latest(r, sig), publishedOrNull, opts?.signal)).v;
    },
    async createDraft(repo: string, release: NewRelease, opts?: CallOptions): Promise<PlatformRelease> {
      const fn = "releases.createDraft";
      const r = repoOf(fn, repo);
      const c = readKeys(g, fn, release, "a release", ["tag", "body", "prerelease", "commit"]);
      if (!validTag(c.tag)) throw g.reject(fn, "a tag");
      if (!validText(c.body, MAX_RELEASE_TEXT)) throw g.reject(fn, "release notes");
      if (typeof c.prerelease !== "boolean") throw g.reject(fn, "a prerelease flag");
      if (c.commit !== undefined && !validCommit(c.commit)) throw g.reject(fn, "a commit");
      const made: NewRelease = Object.freeze({ tag: c.tag, body: c.body, prerelease: c.prerelease, ...(c.commit !== undefined ? { commit: c.commit } : {}) });
      const tag = made.tag;
      const got = await g.call(fn, shorter(opts, t), (sig) => f.createDraft(r, made, sig), (v) => {
        const a = checkRelease(v);
        return "value" in a && a.value.draft && a.value.tag === tag ? { v: a.value } : undefined;
      }, opts?.signal);
      return got.v;
    },
    async updateNotes(repo: string, id: string, body: string, opts?: CallOptions): Promise<void> {
      const fn = "releases.updateNotes";
      const r = repoOf(fn, repo);
      const i = idOf(fn, id);
      if (!validText(body, MAX_RELEASE_TEXT)) throw g.reject(fn, "release notes");
      await g.call(fn, shorter(opts, t), (sig) => f.updateNotes(r, i, body, sig), done, opts?.signal);
    },
    async publish(repo: string, id: string, opts?: CallOptions): Promise<PlatformRelease> {
      const fn = "releases.publish";
      const r = repoOf(fn, repo);
      const i = idOf(fn, id);
      const got = await g.call(fn, shorter(opts, t), (sig) => f.publish(r, i, sig), (v) => {
        const a = one(i, v);
        return a && !a.v.draft ? a : undefined;
      }, opts?.signal);
      return got.v;
    },
    async remove(repo: string, id: string, opts?: CallOptions): Promise<void> {
      const fn = "releases.remove";
      const r = repoOf(fn, repo);
      const i = idOf(fn, id);
      await g.call(fn, shorter(opts, t), (sig) => f.remove(r, i, sig), done, opts?.signal);
    },
    async uploadAsset(repo: string, id: string, file: ReleaseFile, opts?: CallOptions): Promise<PlatformReleaseAsset> {
      const fn = "releases.uploadAsset";
      const r = repoOf(fn, repo);
      const i = idOf(fn, id);
      const c = readKeys(g, fn, file, "a file", ["name", "file"]);
      if (!validAssetName(c.name)) throw g.reject(fn, "an asset name");
      if (!validUploadFile(c.file)) throw g.reject(fn, "a file path");
      const given: ReleaseFile = Object.freeze({ name: c.name, file: c.file });
      const name = given.name;
      const got = await g.call(fn, shorter(opts, g.uploadTimeoutMs), (sig) => f.uploadAsset(r, i, given, sig), (v) => {
        const a = checkAsset(v);
        return "value" in a && a.value.name === name ? { v: a.value } : undefined;
      }, opts?.signal);
      return got.v;
    },
    async removeAsset(repo: string, id: string, assetId: string, opts?: CallOptions): Promise<void> {
      const fn = "releases.removeAsset";
      const r = repoOf(fn, repo);
      const i = idOf(fn, id);
      const a = idOf(fn, assetId, "an asset id");
      await g.call(fn, shorter(opts, t), (sig) => f.removeAsset(r, i, a, sig), done, opts?.signal);
    },
    async tagRef(repo: string, name: string, opts?: CallOptions): Promise<PlatformTag | null> {
      const fn = "releases.tagRef";
      const r = repoOf(fn, repo);
      if (!validTag(name)) throw g.reject(fn, "a tag");
      return (await g.call(fn, shorter(opts, t), (sig) => f.tagRef(r, name, sig), (v) => tagOrNull(name, v), opts?.signal)).v;
    },
    async createTag(repo: string, tag: NewTag, opts?: CallOptions): Promise<PlatformTag> {
      const fn = "releases.createTag";
      const r = repoOf(fn, repo);
      const c = readKeys(g, fn, tag, "a tag", ["name", "commit", "message"]);
      if (!validTag(c.name)) throw g.reject(fn, "a tag name");
      if (!validCommit(c.commit)) throw g.reject(fn, "a commit");
      if (!validText(c.message, MAX_TAG_MESSAGE) || c.message === "") throw g.reject(fn, "a tag message");
      const made: NewTag = Object.freeze({ name: c.name, commit: c.commit, message: c.message });
      const got = await g.call(fn, shorter(opts, t), (sig) => f.createTag(r, made, sig), (v) => {
        const a = checkTag(v);
        return "value" in a && a.value.name === made.name && sameCommit(a.value.commit, made.commit) ? { v: a.value } : undefined;
      }, opts?.signal);
      return got.v;
    },
  });
}
