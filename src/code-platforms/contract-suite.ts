import { limitText } from "../work-sources/contract.js";
import { ContractFailure, type ContractCase } from "../work-sources/contract-suite.js";
import { MAX_CHECKS, MAX_REVIEWS, codePlatformProblem } from "./contract.js";
import type { ChangeEdit, CodePlatform, MergeOptions } from "./contract.js";

/**
 * The code platform contract as a test suite (#1874, part 2 of #1776). `codePlatformContract()` returns cases ({ name, run });
 * a plugin author gives each one to their test runner. It imports no test framework, so the package needs none.
 * The cases call the platform directly, with their own deadline, so the error text of the platform reaches the author's test output.
 * The cases open, edit, comment on, close and merge changes: they need a disposable repository, never a real one.
 */

/** What the author's `make()` builds, fresh for each case. */
export interface CodePlatformContractSubject {
  /** The platform under test. */
  platform: CodePlatform;
  /** A disposable repository: the cases open, edit, comment on, close and merge changes in it. */
  repo: string;
  /** A branch with at least one commit that `base` does not have; each case opens at most one change from it. */
  head: string;
  /** The branch the changes go into; differs from `head`. */
  base: string;
  /** An id with no change in `repo`. */
  missing: number;
}

export interface CodePlatformContractOptions {
  /** One deadline for a whole case, the making of the subject included: 1 to 30000 ms, default 4000. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 4000;
const MAX_TIMEOUT_MS = 30_000;
const ERROR_TEXT_MAX = 300;
const MAX_TEXT = 100_000;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
// eslint-disable-next-line no-control-regex
const CONTROL_ALL = /[\u0000-\u001f\u007f-\u009f]/g;
// eslint-disable-next-line no-control-regex
const URL_BAD = /[\s\u0000-\u001f\u007f-\u009f]/;
const SEGMENT_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const REF_RE = /^[A-Za-z0-9._/+-]{1,255}$/;
const SHA_RE = /^[0-9a-f]{7,64}$/;
const CHECK_STATES: readonly unknown[] = ["pending", "success", "failure", "neutral", "skipped", "cancelled"];
const REVIEW_STATES: readonly unknown[] = ["approved", "changes_requested", "commented", "dismissed", "pending"];

type Make = () => CodePlatformContractSubject | PromiseLike<CodePlatformContractSubject>;

const clip = (s: string, max = ERROR_TEXT_MAX): string => {
  const t = s.replace(CONTROL_ALL, " ");
  return t.length > max ? `${t.slice(0, max)}...` : t;
};
const errorText = (e: unknown): string => clip(e instanceof Error ? e.message : String(e));
const shown = (v: unknown): string => {
  if (typeof v === "string") return JSON.stringify(clip(v, 60));
  if (typeof v === "object" && v !== null) return Array.isArray(v) ? "an array" : "an object";
  return clip(String(v), 60);
};
const goodLabel = (v: unknown, max = 100): v is string => typeof v === "string" && v.length >= 1 && v.length <= max && !CONTROL.test(v);
const goodId = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
const args = (...a: (string | number)[]): string => a.map((x) => (typeof x === "string" ? JSON.stringify(x) : String(x))).join(", ");
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function goodUrl(v: unknown): boolean {
  if (typeof v !== "string" || v.length > 2000 || URL_BAD.test(v)) return false;
  try {
    const u = new URL(v);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}
function goodRepo(v: unknown): boolean {
  if (typeof v !== "string" || v.length < 1 || v.length > 200) return false;
  const parts = v.split("/");
  return parts.length >= 2 && parts.every((p) => SEGMENT_RE.test(p) && p !== "." && p !== "..");
}
function goodRef(v: unknown): boolean {
  return typeof v === "string" && REF_RE.test(v) && !v.startsWith("-") && !v.startsWith("/") && !v.includes("..");
}

type Raced = { threw: string } | { v: unknown };

/** One run of one case: the deadline of the whole case, and the checked calls. */
class Run {
  private readonly end: number;
  private platform: CodePlatform | undefined;
  constructor(private readonly timeoutMs: number) {
    this.end = performance.now() + timeoutMs;
  }
  private get label(): string {
    const n = this.platform?.name;
    return typeof n === "string" ? `code platform "${clip(n, 40)}": ` : "";
  }
  fail(message: string): ContractFailure {
    return new ContractFailure(`${this.label}${message}`);
  }
  /** Runs `work` against the case deadline. A late answer is a failure that names `what`; a throw is reported, not raised. */
  private async race(what: string, work: (signal: AbortSignal) => unknown): Promise<Raced> {
    const remaining = this.end - performance.now();
    const late = () => this.fail(`${what} did not answer within ${limitText(this.timeoutMs)}`);
    if (remaining <= 0) throw late();
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve("timeout");
      }, Math.max(1, Math.ceil(remaining)));
      timer.unref();
    });
    // a sync throw becomes a rejection; the extra catch marks a rejection after the deadline as handled
    const pending = new Promise<unknown>((resolve) => resolve(work(controller.signal)));
    pending.catch(() => undefined);
    let got: Raced | "timeout";
    try {
      got = await Promise.race([pending.then((v): Raced => ({ v })), limit]);
    } catch (e) {
      got = { threw: errorText(e) };
    } finally {
      clearTimeout(timer);
    }
    if (got === "timeout" || performance.now() > this.end) {
      controller.abort();
      throw late();
    }
    return got;
  }
  private async within(what: string, work: (signal: AbortSignal) => unknown): Promise<unknown> {
    const got = await this.race(what, work);
    if ("threw" in got) throw this.fail(`${what} threw: ${got.threw}`);
    return got.v;
  }
  /** Runs `work` and passes when it throws or rejects. An answer fails, unless `onAnswer` accepts it (it throws on a bad answer). */
  private async refused(what: string, work: (signal: AbortSignal) => unknown, onAnswer?: (v: unknown) => void): Promise<void> {
    const got = await this.race(what, work);
    if ("threw" in got) return;
    if (onAnswer) {
      onAnswer(got.v);
      return;
    }
    throw this.fail(`${what} answered for a change that is not there`);
  }
  async make(make: Make): Promise<CodePlatformContractSubject> {
    let raw: unknown;
    try {
      raw = await this.within("making the subject", () => make());
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      throw new ContractFailure(`the subject could not be made: ${m.replace(/^making the subject threw: /, "")}`);
    }
    const bad = subjectProblem(raw);
    if (bad) throw new ContractFailure(`the subject is not valid: ${bad}`);
    const subject = raw as CodePlatformContractSubject;
    this.platform = subject.platform;
    return subject;
  }
  private plat(): CodePlatform {
    if (!this.platform) throw new ContractFailure("the subject is not made yet");
    return this.platform;
  }
  platformProblem(): string | undefined {
    return codePlatformProblem(this.plat());
  }
  openChange(s: CodePlatformContractSubject): Promise<unknown> {
    const p = this.plat();
    const change = { repo: s.repo, head: s.head, base: s.base, title: "scf contract: a change", body: "scf contract" };
    return this.within(`openChange(${args(s.repo, s.head)})`, (sig) => p.openChange(change, sig));
  }
  updateChange(repo: string, id: number, edit: ChangeEdit): Promise<unknown> {
    const p = this.plat();
    return this.within(`updateChange(${args(repo, id)})`, (sig) => p.updateChange(repo, id, edit, sig));
  }
  mergeChange(repo: string, id: number, options: MergeOptions): Promise<unknown> {
    const p = this.plat();
    return this.within(`mergeChange(${args(repo, id)})`, (sig) => p.mergeChange(repo, id, options, sig));
  }
  checks(repo: string, ref: string): Promise<unknown> {
    const p = this.plat();
    return this.within(`checks(${args(repo, ref)})`, (sig) => p.checks(repo, ref, sig));
  }
  reviews(repo: string, id: number): Promise<unknown> {
    const p = this.plat();
    return this.within(`reviews(${args(repo, id)})`, (sig) => p.reviews(repo, id, sig));
  }
  comment(repo: string, id: number, body: string): Promise<unknown> {
    const p = this.plat();
    return this.within(`comment(${args(repo, id)})`, (sig) => p.comment(repo, id, body, sig));
  }
  /** The calls on a change that is not there: each must throw or reject (a merge may also answer `merged: false`). */
  async missingChange(s: CodePlatformContractSubject): Promise<void> {
    const p = this.plat();
    const { repo, missing: id } = s;
    await this.refused(`updateChange(${args(repo, id)})`, (sig) => p.updateChange(repo, id, { title: "scf contract: new title" }, sig));
    await this.refused(`reviews(${args(repo, id)})`, (sig) => p.reviews(repo, id, sig));
    await this.refused(`comment(${args(repo, id)})`, (sig) => p.comment(repo, id, "scf contract: a comment", sig));
    // a refusal must be a whole, valid outcome with merged: false; a malformed answer fails the case
    const merge = `mergeChange(${args(repo, id)})`;
    await this.refused(merge, (sig) => p.mergeChange(repo, id, { method: "merge" }, sig), (v) => {
      if (checkMerge(this, merge, v)) throw this.fail(`${merge} answered merged: true for a change that is not there`);
    });
  }
}

function subjectProblem(raw: unknown): string | undefined {
  if (!isObject(raw)) return "make() must answer an object";
  const s = raw as Partial<Record<keyof CodePlatformContractSubject, unknown>>;
  if (!s.platform || typeof s.platform !== "object") return "platform is missing";
  if (!goodRepo(s.repo)) return "repo must be owner/name (or group/sub/name) with letters, digits, dots, dashes or underscores";
  if (!goodRef(s.head)) return "head must be a branch name";
  if (!goodRef(s.base)) return "base must be a branch name";
  if (s.head === s.base) return "head and base must differ";
  if (!goodId(s.missing)) return "missing must be a positive whole number";
  return undefined;
}

// ---- the answer checks: the same rules as the guard in contract.ts, with messages for the author ----
function checkOpened(r: Run, call: string, v: unknown): number {
  if (!isObject(v)) throw r.fail(`${call} answered ${v === null ? "null" : shown(v)}, not { id, url }`);
  if (!goodId(v.id)) throw r.fail(`${call} answered an id that is not a positive whole number`);
  if (!goodUrl(v.url)) throw r.fail(`${call} answered a url that is not an http(s) address`);
  return v.id;
}
function checkMerge(r: Run, call: string, v: unknown): boolean {
  if (!isObject(v)) throw r.fail(`${call} answered ${v === null ? "null" : shown(v)}, not { merged }`);
  if (typeof v.merged !== "boolean") throw r.fail(`${call} answered merged that is not true or false`);
  if (v.sha !== undefined && (typeof v.sha !== "string" || !SHA_RE.test(v.sha))) throw r.fail(`${call} answered a sha that is not 7 to 64 lower-case hex digits`);
  return v.merged;
}
function checkChecks(r: Run, call: string, v: unknown): void {
  if (!Array.isArray(v)) throw r.fail(`${call} answered ${shown(v)}, not a list`);
  if (v.length > MAX_CHECKS) throw r.fail(`${call} answered more than ${MAX_CHECKS} checks`);
  // an index loop, not forEach: forEach skips the holes of a sparse list, which the guard refuses
  for (let i = 0; i < v.length; i++) {
    const c: unknown = v[i];
    if (!isObject(c)) throw r.fail(`${call} answered a check that is not an object at [${i}]`);
    if (!goodLabel(c.name, 200)) throw r.fail(`${call} answered a check name that is not 1 to 200 characters without control characters at [${i}]`);
    if (!CHECK_STATES.includes(c.state)) throw r.fail(`${call} answered a check state that is not valid at [${i}]`);
    if (c.url !== undefined && !goodUrl(c.url)) throw r.fail(`${call} answered a check url that is not an http(s) address at [${i}]`);
  }
}
function checkReviews(r: Run, call: string, v: unknown): void {
  if (!Array.isArray(v)) throw r.fail(`${call} answered ${shown(v)}, not a list`);
  if (v.length > MAX_REVIEWS) throw r.fail(`${call} answered more than ${MAX_REVIEWS} reviews`);
  const seen = new Set<string>();
  // an index loop, not forEach: forEach skips the holes of a sparse list, which the guard refuses
  for (let i = 0; i < v.length; i++) {
    const x: unknown = v[i];
    if (!isObject(x)) throw r.fail(`${call} answered a review that is not an object at [${i}]`);
    if (!goodLabel(x.id)) throw r.fail(`${call} answered a review id that is not 1 to 100 characters without control characters at [${i}]`);
    if (!goodLabel(x.author)) throw r.fail(`${call} answered a review author that is not 1 to 100 characters without control characters at [${i}]`);
    if (!REVIEW_STATES.includes(x.state)) throw r.fail(`${call} answered a review state that is not valid at [${i}]`);
    if (typeof x.body !== "string" || x.body.length > MAX_TEXT) throw r.fail(`${call} answered a review text that is not a string of at most ${MAX_TEXT} characters at [${i}]`);
    if (x.submittedAt !== undefined && (typeof x.submittedAt !== "string" || x.submittedAt.length > 40 || Number.isNaN(Date.parse(x.submittedAt)))) {
      throw r.fail(`${call} answered a submittedAt that is not a date at [${i}]`);
    }
    if (seen.has(x.id)) throw r.fail(`${call} answered review ${args(x.id)} twice`);
    seen.add(x.id);
  }
}
function checkPosted(r: Run, call: string, v: unknown): string {
  const id = isObject(v) ? v.id : undefined;
  if (!goodLabel(id)) throw r.fail(`${call} answered something that is not { id } with an id of 1 to 100 characters`);
  return id;
}

async function openOk(r: Run, s: CodePlatformContractSubject): Promise<number> {
  return checkOpened(r, `openChange(${args(s.repo, s.head)})`, await r.openChange(s));
}

interface Def {
  name: string;
  run: (r: Run, s: CodePlatformContractSubject) => Promise<void>;
}

const DEFS: readonly Def[] = [
  {
    name: "has a valid name and all six functions",
    run: async (r) => {
      const problem = r.platformProblem();
      if (problem) throw r.fail(problem);
    },
  },
  {
    name: "opens a change and answers its id and address",
    run: async (r, s) => {
      await openOk(r, s);
    },
  },
  {
    name: "updates the change it opened",
    run: async (r, s) => {
      const id = await openOk(r, s);
      const v = await r.updateChange(s.repo, id, { title: "scf contract: new title", body: "scf contract: new text" });
      if (v !== undefined) throw r.fail(`updateChange(${args(s.repo, id)}) answered ${shown(v)}, not nothing`);
    },
  },
  {
    name: "reads the checks of the head branch",
    run: async (r, s) => {
      checkChecks(r, `checks(${args(s.repo, s.head)})`, await r.checks(s.repo, s.head));
    },
  },
  {
    name: "reads the reviews of the change it opened",
    run: async (r, s) => {
      const id = await openOk(r, s);
      checkReviews(r, `reviews(${args(s.repo, id)})`, await r.reviews(s.repo, id));
    },
  },
  {
    name: "comments on the change it opened and answers new ids",
    run: async (r, s) => {
      const id = await openOk(r, s);
      const first = checkPosted(r, `comment(${args(s.repo, id)})`, await r.comment(s.repo, id, "scf contract: first comment"));
      const second = checkPosted(r, `comment(${args(s.repo, id)})`, await r.comment(s.repo, id, "scf contract: second comment"));
      if (first === second) throw r.fail(`comment(${args(s.repo, id)}) answered the same id ${args(first)} for two comments`);
    },
  },
  {
    name: "merges the change it opened, once",
    run: async (r, s) => {
      const id = await openOk(r, s);
      const call = `mergeChange(${args(s.repo, id)})`;
      if (!checkMerge(r, call, await r.mergeChange(s.repo, id, { method: "merge" }))) throw r.fail(`${call} answered merged: false for an open change`);
      if (checkMerge(r, call, await r.mergeChange(s.repo, id, { method: "merge" }))) throw r.fail(`${call} answered merged: true for a change that is merged already`);
    },
  },
  {
    name: "does not merge when the head moved",
    run: async (r, s) => {
      const id = await openOk(r, s);
      const call = `mergeChange(${args(s.repo, id)})`;
      if (checkMerge(r, call, await r.mergeChange(s.repo, id, { method: "merge", expectedHead: "0".repeat(40) }))) {
        throw r.fail(`${call} answered merged: true for a head that moved`);
      }
    },
  },
  {
    name: "does not merge a closed change",
    run: async (r, s) => {
      const id = await openOk(r, s);
      const call = `mergeChange(${args(s.repo, id)})`;
      await r.updateChange(s.repo, id, { state: "closed" });
      if (checkMerge(r, call, await r.mergeChange(s.repo, id, { method: "merge" }))) throw r.fail(`${call} answered merged: true for a closed change`);
    },
  },
  {
    name: "fails for a change that is not there",
    run: async (r, s) => {
      await r.missingChange(s);
    },
  },
];

/**
 * The contract cases for a code platform. `make` builds a fresh subject for each case, when the case runs.
 * Give each case to your test runner, for example `for (const c of codePlatformContract(make)) it(c.name, () => c.run());`.
 * A broken rule rejects with ContractFailure. Throws TypeError at once for a bad argument.
 */
export function codePlatformContract(make: Make, options?: CodePlatformContractOptions): ContractCase[] {
  if (typeof make !== "function") throw new TypeError("make must be a function");
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new TypeError(`timeoutMs must be a whole number from 1 to ${MAX_TIMEOUT_MS}`);
  }
  return DEFS.map((d) => ({
    name: d.name,
    async run(): Promise<void> {
      const r = new Run(timeoutMs);
      const subject = await r.make(make);
      await d.run(r, subject);
    },
  }));
}
