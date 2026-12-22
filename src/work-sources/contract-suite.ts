import { MAX_COMMENTS, MAX_LIST, limitText, workCommentProblem, workItemProblem, workSourceProblem } from "./contract.js";
import type { WorkComment, WorkItem, WorkSource } from "./contract.js";

/**
 * The work source contract as a test suite (#1770, part 4 of #1644). `workSourceContract()` returns cases ({ name, run });
 * a plugin author gives each one to their test runner. It imports no test framework, so the package needs none.
 * The cases call the source directly, with their own deadline, so the error text of the source reaches the author's test output.
 * The mutating cases (post a comment, add a status) need a disposable fixture: never point them at real work.
 */

/** What the author's `make()` builds, fresh for each case. */
export interface WorkSourceContractSubject {
  /** The source under test. */
  source: WorkSource;
  /** An item that is open and has exactly this status; the list of this status holds at most 1000 items. */
  open: { id: number; status: string };
  /** An id with no item. */
  missing: number;
  /** An item that is closed (its state is closed, and isClosed answers true for it). */
  closed: number;
  /** A status no item has (default `scf-contract-none`). */
  unusedStatus?: string;
  /** A status the open item does not have yet (default `scf-contract-added`); the cases add it and remove it again. */
  addedStatus?: string;
}

export interface WorkSourceContractOptions {
  /** One deadline for a whole case, the making of the subject included: 1 to 30000 ms, default 4000. */
  timeoutMs?: number;
}

export interface ContractCase {
  readonly name: string;
  run(): Promise<void>;
}

/** A rule of the contract that the source breaks. The message says which call, and what is wrong. */
export class ContractFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContractFailure";
  }
}

const DEFAULT_TIMEOUT_MS = 4000;
const MAX_TIMEOUT_MS = 30_000;
const ERROR_TEXT_MAX = 300;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
// eslint-disable-next-line no-control-regex
const CONTROL_ALL = /[\u0000-\u001f\u007f-\u009f]/g;

type Make = () => WorkSourceContractSubject | PromiseLike<WorkSourceContractSubject>;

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
const goodLabel = (v: unknown): v is string => typeof v === "string" && v.length >= 1 && v.length <= 100 && !CONTROL.test(v);
const goodId = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
const args = (...a: (string | number)[]): string => a.map((x) => (typeof x === "string" ? JSON.stringify(x) : String(x))).join(", ");

/** One run of one case: the deadline of the whole case, and the checked calls. */
class Run {
  private readonly end: number;
  private source: WorkSource | undefined;
  constructor(private readonly timeoutMs: number) {
    this.end = performance.now() + timeoutMs;
  }
  private get label(): string {
    const n = this.source?.name;
    return typeof n === "string" ? `work source "${clip(n, 40)}": ` : "";
  }
  fail(message: string): ContractFailure {
    return new ContractFailure(`${this.label}${message}`);
  }
  /** Runs `work` against the case deadline; a throw or a late answer is a failure that names `what`. */
  private async within(what: string, work: (signal: AbortSignal) => unknown): Promise<unknown> {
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
    let got: { v: unknown } | "timeout";
    try {
      got = await Promise.race([pending.then((v) => ({ v })), limit]);
    } catch (e) {
      throw this.fail(`${what} threw: ${errorText(e)}`);
    } finally {
      clearTimeout(timer);
    }
    if (got === "timeout" || performance.now() > this.end) {
      controller.abort();
      throw late();
    }
    return got.v;
  }
  async make(make: Make): Promise<WorkSourceContractSubject> {
    let raw: unknown;
    try {
      raw = await this.within("making the subject", () => make());
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      throw new ContractFailure(`the subject could not be made: ${m.replace(/^making the subject threw: /, "")}`);
    }
    const bad = subjectProblem(raw);
    if (bad) throw new ContractFailure(`the subject is not valid: ${bad}`);
    const subject = raw as WorkSourceContractSubject;
    this.source = subject.source;
    return subject;
  }
  private src(): WorkSource {
    if (!this.source) throw new ContractFailure("the subject is not made yet");
    return this.source;
  }
  listOpen(status: string, limit: number): Promise<unknown> {
    const s = this.src();
    return this.within(`listOpen(${args(status, limit)})`, (sig) => s.listOpen(status, limit, sig));
  }
  read(id: number): Promise<unknown> {
    const s = this.src();
    return this.within(`read(${id})`, (sig) => s.read(id, sig));
  }
  postComment(id: number, body: string): Promise<unknown> {
    const s = this.src();
    return this.within(`postComment(${args(id, body)})`, (sig) => s.postComment(id, body, sig));
  }
  editComment(id: number, commentId: string, body: string): Promise<unknown> {
    const s = this.src();
    return this.within(`editComment(${args(id, commentId, body)})`, (sig) => s.editComment(id, commentId, body, sig));
  }
  addStatus(id: number, status: string): Promise<unknown> {
    const s = this.src();
    return this.within(`addStatus(${args(id, status)})`, (sig) => s.addStatus(id, status, sig));
  }
  removeStatus(id: number, status: string): Promise<unknown> {
    const s = this.src();
    return this.within(`removeStatus(${args(id, status)})`, (sig) => s.removeStatus(id, status, sig));
  }
  isClosed(id: number): Promise<unknown> {
    const s = this.src();
    return this.within(`isClosed(${id})`, (sig) => s.isClosed(id, sig));
  }
  /** The name of the source, for the shape case. */
  sourceProblem(): string | undefined {
    return workSourceProblem(this.src());
  }
}

function subjectProblem(raw: unknown): string | undefined {
  if (!raw || typeof raw !== "object") return "make() must answer an object";
  const s = raw as Partial<WorkSourceContractSubject>;
  if (!s.source || typeof s.source !== "object") return "source is missing";
  if (!s.open || typeof s.open !== "object") return "open is missing";
  if (!goodId(s.open.id)) return "open.id must be a positive whole number";
  if (!goodLabel(s.open.status)) return "open.status must be 1 to 100 characters without control characters";
  if (!goodId(s.missing)) return "missing must be a positive whole number";
  if (s.missing === s.open.id) return "missing must not be the id of the open item";
  if (!goodId(s.closed)) return "closed must be a positive whole number";
  if (s.closed === s.open.id || s.closed === s.missing) return "closed must differ from open.id and missing";
  const unused = s.unusedStatus ?? "scf-contract-none";
  const added = s.addedStatus ?? "scf-contract-added";
  if (!goodLabel(unused) || !goodLabel(added)) return "unusedStatus and addedStatus must be 1 to 100 characters without control characters";
  if (new Set([unused, added, s.open.status]).size !== 3) return "open.status, unusedStatus and addedStatus must differ";
  return undefined;
}

const unusedOf = (s: WorkSourceContractSubject): string => s.unusedStatus ?? "scf-contract-none";
const addedOf = (s: WorkSourceContractSubject): string => s.addedStatus ?? "scf-contract-added";

function checkItem(r: Run, call: string, v: unknown, at = ""): WorkItem {
  const problem = workItemProblem(v);
  if (problem) throw r.fail(`${call} answered an item that is not valid${at}: ${problem}`);
  return v as WorkItem;
}
function checkComments(r: Run, call: string, v: unknown): WorkComment[] {
  if (!Array.isArray(v)) throw r.fail(`${call} answered comments that are not a list`);
  if (v.length > MAX_COMMENTS) throw r.fail(`${call} answered more than ${MAX_COMMENTS} comments`);
  v.forEach((c, i) => {
    const problem = workCommentProblem(c);
    if (problem) throw r.fail(`${call} answered a comment that is not valid at [${i}]: ${problem}`);
  });
  return v as WorkComment[];
}
function checkRead(r: Run, id: number, v: unknown): { item: WorkItem; comments: WorkComment[] } {
  const call = `read(${id})`;
  if (v === null || typeof v !== "object") throw r.fail(`${call} answered ${v === null ? "null" : shown(v)}, not { item, comments }`);
  const o = v as { item?: unknown; comments?: unknown };
  const item = checkItem(r, call, o.item);
  if (item.id !== id) throw r.fail(`${call} answered item ${item.id}`);
  return { item, comments: checkComments(r, call, o.comments) };
}
async function readOk(r: Run, id: number): Promise<{ item: WorkItem; comments: WorkComment[] }> {
  return checkRead(r, id, await r.read(id));
}
async function listOk(r: Run, status: string): Promise<WorkItem[]> {
  const call = `listOpen(${args(status, MAX_LIST)})`;
  const v = await r.listOpen(status, MAX_LIST);
  if (!Array.isArray(v)) throw r.fail(`${call} answered ${shown(v)}, not a list`);
  if (v.length > MAX_LIST) throw r.fail(`${call} answered ${v.length} items, more than the limit`);
  const seen = new Set<number>();
  return v.map((x, i) => {
    const it = checkItem(r, call, x, ` at [${i}]`);
    if (it.state !== "open") throw r.fail(`${call} answered item ${it.id}, which is not open`);
    if (seen.has(it.id)) throw r.fail(`${call} answered item ${it.id} twice`);
    seen.add(it.id);
    return it;
  });
}
async function isClosedOk(r: Run, id: number): Promise<boolean> {
  const v = await r.isClosed(id);
  if (typeof v !== "boolean") throw r.fail(`isClosed(${id}) answered ${shown(v)}, not true or false`);
  return v;
}
async function postOk(r: Run, id: number, body: string): Promise<string> {
  const v = await r.postComment(id, body);
  const posted = v && typeof v === "object" ? (v as { id?: unknown }).id : undefined;
  if (!goodLabel(posted)) throw r.fail(`postComment(${id}) answered something that is not { id } with an id of 1 to 100 characters`);
  return posted;
}

interface Def {
  name: string;
  run: (r: Run, s: WorkSourceContractSubject) => Promise<void>;
}

const DEFS: readonly Def[] = [
  {
    name: "has a valid name and all seven functions",
    run: async (r) => {
      const problem = r.sourceProblem();
      if (problem) throw r.fail(problem);
    },
  },
  {
    name: "lists open items with a status",
    run: async (r, s) => {
      const items = await listOk(r, s.open.status);
      for (const it of items) if (!it.statuses.includes(s.open.status)) throw r.fail(`listOpen(${args(s.open.status, MAX_LIST)}) answered item ${it.id}, which does not have that status`);
      if (!items.some((it) => it.id === s.open.id)) throw r.fail(`listOpen(${args(s.open.status, MAX_LIST)}) did not answer item ${s.open.id}, which is open with that status`);
    },
  },
  {
    name: "lists nothing for a status no item has",
    run: async (r, s) => {
      const items = await listOk(r, unusedOf(s));
      if (items.length > 0) throw r.fail(`listOpen(${args(unusedOf(s), MAX_LIST)}) answered ${items.length} item${items.length === 1 ? "" : "s"} for a status no item has`);
    },
  },
  {
    name: "reads an item with its comments",
    run: async (r, s) => {
      const got = await readOk(r, s.open.id);
      if (got.item.state !== "open") throw r.fail(`read(${s.open.id}) answered state "${got.item.state}" for an open item`);
      if (!got.item.statuses.includes(s.open.status)) throw r.fail(`read(${s.open.id}) answered an item without the status ${args(s.open.status)}`);
    },
  },
  {
    name: "answers null for an item that is not there",
    run: async (r, s) => {
      const v = await r.read(s.missing);
      if (v !== null) throw r.fail(`read(${s.missing}) answered something other than null for an item that is not there`);
    },
  },
  {
    name: "tells that an open item is not closed",
    run: async (r, s) => {
      if (await isClosedOk(r, s.open.id)) throw r.fail(`isClosed(${s.open.id}) answered true for an open item`);
    },
  },
  {
    name: "posts a comment and answers its id",
    run: async (r, s) => {
      await postOk(r, s.open.id, "scf contract: a comment");
    },
  },
  {
    name: "edits the comment it posted",
    run: async (r, s) => {
      const id = await postOk(r, s.open.id, "scf contract: first text");
      await r.editComment(s.open.id, id, "scf contract: second text");
    },
  },
  {
    name: "adds and removes a status",
    run: async (r, s) => {
      await r.addStatus(s.open.id, addedOf(s));
      await r.removeStatus(s.open.id, addedOf(s));
    },
  },
  {
    name: "tells that a closed item is closed",
    run: async (r, s) => {
      const id = s.closed;
      if (!(await isClosedOk(r, id))) throw r.fail(`isClosed(${id}) answered false for a closed item`);
      const got = await readOk(r, id);
      if (got.item.state !== "closed") throw r.fail(`read(${id}) answered state "${got.item.state}" for a closed item`);
    },
  },
  {
    name: "shows a posted and edited comment on the next read",
    run: async (r, s) => {
      const id = s.open.id;
      const first = "scf contract: first text";
      const second = "scf contract: second text";
      const cid = await postOk(r, id, first);
      const find = async () => (await readOk(r, id)).comments.find((c) => c.id === cid);
      const posted = await find();
      if (!posted) throw r.fail(`read(${id}) does not show comment ${args(cid)} that postComment(${id}) answered`);
      if (!posted.mine) throw r.fail(`read(${id}) shows comment ${args(cid)} with mine: false, but the source wrote it`);
      if (posted.body !== first) throw r.fail(`read(${id}) shows comment ${args(cid)} with other text than postComment(${id}) wrote`);
      await r.editComment(id, cid, second);
      const edited = await find();
      if (!edited || edited.body !== second) throw r.fail(`read(${id}) does not show the new text of comment ${args(cid)} after editComment`);
    },
  },
  {
    name: "shows an added status, and not after removing it",
    run: async (r, s) => {
      const id = s.open.id;
      const st = addedOf(s);
      if ((await readOk(r, id)).item.statuses.includes(st)) throw new ContractFailure(`the subject is not valid: item ${id} already has the status ${args(st)}`);
      await r.addStatus(id, st);
      if (!(await readOk(r, id)).item.statuses.includes(st)) throw r.fail(`read(${id}) does not show the status ${args(st)} that addStatus(${id}) added`);
      if (!(await listOk(r, st)).some((it) => it.id === id)) throw r.fail(`listOpen(${args(st, MAX_LIST)}) did not answer item ${id} after addStatus(${id})`);
      await r.removeStatus(id, st);
      if ((await readOk(r, id)).item.statuses.includes(st)) throw r.fail(`read(${id}) still shows the status ${args(st)} after removeStatus(${id})`);
    },
  },
];

/**
 * The contract cases for a work source. `make` builds a fresh subject for each case, when the case runs.
 * Give each case to your test runner, for example `for (const c of workSourceContract(make)) it(c.name, () => c.run());`.
 * A broken rule rejects with ContractFailure. Throws TypeError at once for a bad argument.
 */
export function workSourceContract(make: Make, options?: WorkSourceContractOptions): ContractCase[] {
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
