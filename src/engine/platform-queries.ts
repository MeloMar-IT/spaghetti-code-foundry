import { createHash, randomBytes } from "node:crypto";
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { repoAccess, type RepoAccess } from "../auth/repos.js";
import { CODE_PLATFORM_TIMEOUT_MS, CodePlatformError, type ChangeCheck, type CheckState, type PlatformReview } from "../code-platforms/contract.js";
import { missingPlatformText, projectPlatform } from "../code-platforms/project.js";
import type { StepIdentity } from "../evidence/identity.js";
import { factoryHome } from "../flow/load.js";
import type { CiLast, CiRunFact } from "../stories/ci-last.js";
import { checkToolCall, toolNameOf } from "../tool-profile/resolve.js";
import type { ToolGrant } from "../tool-profile/schema.js";
import { declaredToolProfile } from "../tool-profile/session.js";
import { TOOL_PROFILE_VERSION } from "../tool-profile/version.js";
import { refuseByPolicy, type Engine, type Scope } from "./execute.js";
import { heldWorkspace, stepIsolated } from "./isolation.js";
import { repositoryFact } from "./policy-hooks.js";
import { makeFolder, syncFolder, withChangeFile, withChangeLock } from "./repo-broker-platform.js";
import { validBranchName } from "./repo-request.js";

/**
 * The read and comment queries of a shell step on a plugin code platform (#1968): checks, reviews, a comment and the last CI state.
 * They come over the same request folder as `pr-open` and `pr-merge`, but are served beside the repository broker: they change no
 * evidence format. The repository is always the run's own. Nothing a plugin says (an error text) is passed on.
 * Since #1891 `edit` (title and text of a pull request) is served too, and the checks watch ends before the step's time limit.
 */

export const PLATFORM_QUERY_OPS = ["checks", "reviews", "comment", "ci-last", "edit"] as const;
export type PlatformQueryOp = (typeof PLATFORM_QUERY_OPS)[number];
export const CHECKS_POLL_MS = 20_000;
export const CHECKS_WATCH_MS = 6 * 60 * 60 * 1000;
/** The checks watch ends this long before the step's time limit (#1891). */
export const CHECKS_STEP_MARGIN_MS = 60_000;
/** Time kept before the step's end to write the answer: no plugin call may run into it. */
export const CHECKS_ANSWER_MS = 5_000;
export const MAX_QUERY_OUTPUT_BYTES = 1024 * 1024;
export const MAX_COMMENT_CHARS = 65_536;
const MAX_COMMENT_RECORDS = 200;

export const QUERY_TEXT = {
  invalid: "the request is not valid",
  held: "queries are not available in a team's run yet",
  github: "this repository is on GitHub",
  deployKey: "a deploy key cannot be used for this operation",
  noAccess: "no sign-in of this repository may be used for this operation",
  policy: "a policy refused this operation",
  cancelled: "cancelled",
  callFailed: "the call failed",
  couldNotRun: "the operation could not run",
  checksTooLarge: "the checks list is too large to show",
  ciTooLarge: "the CI answer is too large to show",
  watchEnded: "the checks did not finish within 6 hours",
  stepEnded: "the checks did not finish within the time limit of the step",
  mayExist: "a comment with this text may already be on the change; check it before posting again",
  recordsUnreadable: "the record of the comments of this run cannot be read; nothing was sent to the code platform",
  recordNotSaved: "the record of this comment could not be saved; nothing was sent to the code platform",
} as const;
export const profileRefusal = (operation: string): string => `the tool profile of the run does not allow ${operation} with the server's sign-in`;
export const tooManyQueries = (n: number): string => `the tool profile allows ${n} calls at once; try again later`;
export const noChecksText = (ref: string): string => `no checks reported on the '${ref}' branch`;

const id = z.number().int().positive().refine((n) => Number.isSafeInteger(n), "must be a safe integer");
/** True when the text holds no C0 or C1 control character. */
const noControls = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) return false;
  }
  return true;
};
export const PlatformQuerySchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("edit"), id, title: z.string().min(1).max(1000).refine(noControls, "must not hold control characters"), body: z.string().max(MAX_COMMENT_CHARS).refine((s) => !s.includes("\0"), "must not hold NUL") }).strict(),
  z.object({ op: z.literal("checks"), ref: z.string().refine(validBranchName, "must be a valid branch name") }).strict(),
  z.object({ op: z.literal("reviews"), id }).strict(),
  z.object({ op: z.literal("comment"), id, body: z.string().min(1).max(MAX_COMMENT_CHARS).refine((s) => !s.includes("\0"), "must not hold NUL") }).strict(),
  z.object({ op: z.literal("ci-last"), commit: z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/) }).strict(),
]);
export type PlatformQuery = z.infer<typeof PlatformQuerySchema>;

export interface QueryResult {
  outcome: "done" | "failed" | "refused";
  output: string;
}

/** True when the request names one of the query operations (safe on null and on values that are not objects). */
export function isPlatformQuery(request: unknown): boolean {
  if (!request || typeof request !== "object") return false;
  const op = (request as { op?: unknown }).op;
  return typeof op === "string" && (PLATFORM_QUERY_OPS as readonly string[]).includes(op);
}

type QueryOperation = "checks.read" | "pull-request.read" | "pull-request.write";
export function queryOperation(op: PlatformQueryOp): QueryOperation {
  if (op === "comment" || op === "edit") return "pull-request.write";
  return op === "checks" || op === "ci-last" ? "checks.read" : "pull-request.read";
}

type GithubGrant = Extract<ToolGrant, { kind: "github" }>;

/**
 * The grant of the run's tool profile for the operation. No declared profile: allowed with no limits of its own (`grant: undefined`).
 * A declared profile needs a github grant that allows the operation on the repository, with a machine credential.
 */
export function queryGrant(engine: Pick<Engine, "toolProfile">, op: PlatformQueryOp, target: string): { grant: GithubGrant | undefined } | { refused: string } {
  const operation = queryOperation(op);
  if (engine.toolProfile === undefined) return { grant: undefined };
  try {
    const grant = declaredToolProfile(engine.toolProfile).grants.find((g): g is GithubGrant => g.kind === "github" && (g.operations as readonly string[]).includes(operation));
    if (!grant || grant.credential !== "machine") return { refused: profileRefusal(operation) };
    const decision = checkToolCall({ version: TOOL_PROFILE_VERSION, profile: { id: "platform-query", version: "1" }, grants: [grant] }, { kind: "github", operation, target });
    return decision.outcome === "allow" ? { grant } : { refused: profileRefusal(operation) };
  } catch {
    return { refused: profileRefusal(operation) };
  }
}

export function queryLimits(grant: GithubGrant | undefined): { timeoutMs: number; outputCapBytes: number; maxConcurrent: number | undefined } {
  return {
    timeoutMs: Math.min(grant?.timeoutMs ?? CODE_PLATFORM_TIMEOUT_MS, CODE_PLATFORM_TIMEOUT_MS),
    outputCapBytes: Math.min(grant?.outputCapBytes ?? MAX_QUERY_OUTPUT_BYTES, MAX_QUERY_OUTPUT_BYTES),
    maxConcurrent: grant?.maxConcurrent ?? undefined,
  };
}

const running = new WeakMap<object, number>();
/** How many queries of this run are running now. */
export const runningQueries = (engine: object): number => running.get(engine) ?? 0;

/** The address without search and fragment; undefined for one with user information or one that is not an address. */
export function cleanLink(url: string): string | undefined {
  try {
    const u = new URL(url);
    if (u.username !== "" || u.password !== "") return undefined;
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    return undefined;
  }
}

export function checksVerdict(list: readonly ChangeCheck[]): "none" | "pending" | "failed" | "passed" {
  if (list.length === 0) return "none";
  if (list.some((c) => c.state === "failure" || c.state === "cancelled")) return "failed";
  return list.some((c) => c.state === "pending") ? "pending" : "passed";
}

const BUCKET: Record<CheckState, string> = { success: "pass", failure: "fail", cancelled: "cancel", neutral: "skipping", skipped: "skipping", pending: "pending" };
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const bytes = (s: string): number => Buffer.byteLength(s);

/** One line `<name>\t<bucket>\t<link>` per check, sorted by name. "too-large" when the text is longer than `cap` bytes (a cut list would hide failures). */
export function checksText(list: readonly ChangeCheck[], cap: number): string | "too-large" {
  const lines = [...list]
    .sort((a, b) => byText(a.name, b.name) || byText(a.state, b.state))
    .map((c) => `${c.name}\t${BUCKET[c.state]}\t${(c.url !== undefined ? cleanLink(c.url) : undefined) ?? ""}`);
  const text = lines.length ? `${lines.join("\n")}\n` : "";
  return bytes(text) > cap ? "too-large" : text;
}

/** The start of `text` that fits `cap` bytes, valid UTF-8, with a note at the end. */
export function capOutput(text: string, cap: number): string {
  if (bytes(text) <= cap) return text;
  const note = `\n[cut: the answer is longer than ${cap} bytes]\n`;
  const room = cap - bytes(note);
  if (room <= 0) return Buffer.from(note).subarray(0, Math.max(0, cap)).toString("utf8").replace(/\uFFFD+$/, "");
  return `${Buffer.from(text).subarray(0, room).toString("utf8").replace(/\uFFFD+$/, "")}${note}`;
}

/** Each review that has a text, in the GitHub format. Longer than `cap` bytes: the start and a note. */
export function reviewsText(list: readonly PlatformReview[], cap: number): string {
  const text = list.filter((r) => r.body.trim() !== "").map((r) => `--- review by ${r.author} (${r.state.toUpperCase()}):\n${r.body}\n`).join("");
  return capOutput(text, cap);
}

const RED = new Set<CheckState>(["failure"]);
/**
 * The CI answer text: the JSON of the CI state and its newline. "too-large" when the text is longer than `cap` bytes: a cut JSON is
 * never sent as a done answer.
 */
export function ciLastText(list: readonly ChangeCheck[], commit: string, at: string, cap: number): string | "too-large" {
  const text = `${JSON.stringify(ciLastOf(list, commit, at))}\n`;
  return bytes(text) > cap ? "too-large" : text;
}

/** The CI state of one commit, built from its checks. A name with several entries is red when any completed entry is red. */
export function ciLastOf(list: readonly ChangeCheck[], commit: string, at: string): CiLast {
  const names = new Map<string, ChangeCheck[]>();
  for (const c of list) {
    if (c.state === "pending") continue;
    names.set(c.name, [...(names.get(c.name) ?? []), c]);
  }
  const runs: CiRunFact[] = [];
  for (const [name, entries] of [...names].sort((a, b) => byText(a[0], b[0]))) {
    const first = entries.find((e) => RED.has(e.state)) ?? entries[0];
    if (!first) continue;
    const link = entries.map((e) => (e.url !== undefined ? cleanLink(e.url) : undefined)).find((u) => u !== undefined);
    runs.push({ workflow: name.slice(0, 200), conclusion: first.state, sha: commit, ...(link !== undefined ? { url: link } : {}), at });
  }
  const state: CiLast["state"] = runs.length === 0 ? "none" : runs.some((r) => r.conclusion === "failure") ? "red" : "green";
  return { state, runs };
}

/** A pause that ends early when the signal aborts. */
export function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** SHA-256 of repository, change id and text: the text itself is never kept. */
export function commentKey(repo: string, changeId: number, body: string): string {
  return createHash("sha256").update(`${repo}\n${changeId}\n${body}`).digest("hex");
}

// ---- the record of comments of a run: written before the call and after it, so a rerun does not post twice ----
interface CommentRecord {
  key: string;
  state: "posting" | "posted" | "unknown";
  id?: string;
}
const CommentFileSchema = z
  .object({
    version: z.literal(1),
    runId: z.string(),
    comments: z.array(z.object({ key: z.string().regex(/^[0-9a-f]{64}$/), state: z.enum(["posting", "posted", "unknown"]), id: z.string().max(100).optional() }).strict()).max(MAX_COMMENT_RECORDS),
  })
  .strict();

/** `<data>/repo-broker/<runId>.comments.json`. Throws on a run id that could name another path. */
export function commentsFile(data: string, runId: string): string {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(runId)) throw new Error("the run id is not valid for the record of comments");
  return join(data, "repo-broker", `${runId}.comments.json`);
}

function readComments(file: string, runId: string): CommentRecord[] | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? [] : undefined;
  }
  try {
    const p = CommentFileSchema.safeParse(JSON.parse(text));
    return p.success && p.data.runId === runId ? p.data.comments : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Temporary file, fsync, rename, fsync of the folder: the old records stay whole when a step of this fails, and the new entry is on
 * disk before a call is made (a crash must not lose the `posting` record). Throws.
 */
function writeComments(file: string, runId: string, list: CommentRecord[]): void {
  const dir = dirname(file);
  makeFolder(dir);
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify({ version: 1, runId, comments: list }));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
    syncFolder(dir);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Sets the record of one key in one short transaction. True when it is saved. */
async function saveComment(file: string, runId: string, next: CommentRecord): Promise<boolean> {
  try {
    return await withChangeFile(file, () => {
      const list = readComments(file, runId);
      if (!list) return false;
      const i = list.findIndex((r) => r.key === next.key);
      if (i < 0 && list.length >= MAX_COMMENT_RECORDS) return false;
      writeComments(file, runId, i < 0 ? [...list, next] : list.map((r, j) => (j === i ? next : r)));
      return true;
    });
  } catch {
    return false;
  }
}

export interface QueryContext {
  engine: Engine;
  scope: Scope;
  identity: StepIdentity;
  /** The channel's signal: it ends every wait and every plugin call. */
  signal: AbortSignal;
  /** A `performance.now()` time: the step is stopped then. Not set for a step with no time limit. */
  stepEndsAt?: number;
  /** Tests only. */
  access?: (owner: string | undefined, repo: string, o: { unlisted: "admin-server" }) => RepoAccess;
  pollMs?: number;
  watchMs?: number;
  now?: () => Date;
  data?: string;
}

const done = (output: string): QueryResult => ({ outcome: "done", output });
const failed = (output: string): QueryResult => ({ outcome: "failed", output });
const refused = (output: string): QueryResult => ({ outcome: "refused", output });

/** Why a call failed, in the contract's fixed words only. */
const whyOf = (e: unknown): string => (e instanceof CodePlatformError ? e.message : QUERY_TEXT.callFailed);

/** Serves one query. Never throws. */
export async function servePlatformQuery(ctx: QueryContext, request: unknown): Promise<QueryResult> {
  try {
    return await serve(ctx, request);
  } catch {
    return failed(QUERY_TEXT.couldNotRun);
  }
}

async function serve(ctx: QueryContext, request: unknown): Promise<QueryResult> {
  const { engine, signal } = ctx;
  const parsed = PlatformQuerySchema.safeParse(request);
  if (!parsed.success) return refused(QUERY_TEXT.invalid);
  const req = parsed.data;
  const target = repositoryFact(ctx.scope.ctx.vars);
  if (target === undefined) return refused(QUERY_TEXT.invalid);
  if (heldWorkspace(engine.summary.workspace)) return refused(QUERY_TEXT.held);
  const platform = projectPlatform(engine.config, target);
  if (platform.kind === "github") return failed(QUERY_TEXT.github);
  if (platform.kind === "missing") return failed(missingPlatformText(platform.name));
  const operation = queryOperation(req.op);
  const picked = queryGrant(engine, req.op, target);
  if ("refused" in picked) return refused(picked.refused);
  const access = (ctx.access ?? repoAccess)(engine.summary.owner, target, { unlisted: "admin-server" });
  if (access.kind === "key") return refused(QUERY_TEXT.deployKey);
  if (access.kind === "refused") return refused(QUERY_TEXT.noAccess);
  const answer = engine.policy?.at("repository.access", { repository: target, step: ctx.identity.id, tool: toolNameOf("github", operation), credential: "machine", isolated: stepIsolated(engine.summary.owner, ctx.scope.ctx.vars.github_repo) }, ctx.identity);
  if (answer?.denied) {
    try {
      refuseByPolicy(engine, ctx.identity, answer.denied);
    } catch {
      // the refusal stands even when it could not be noted
    }
    return refused(QUERY_TEXT.policy);
  }
  const limits = queryLimits(picked.grant);
  if (limits.maxConcurrent !== undefined && runningQueries(engine) >= limits.maxConcurrent) return refused(tooManyQueries(limits.maxConcurrent));
  if (signal.aborted) return failed(QUERY_TEXT.cancelled);
  running.set(engine, runningQueries(engine) + 1);
  try {
    const result = await run(ctx, req, target, platform.name, platform.handle, limits);
    return limits.outputCapBytes === 0 ? { outcome: result.outcome, output: "" } : { outcome: result.outcome, output: capOutput(result.output, limits.outputCapBytes) };
  } finally {
    running.set(engine, Math.max(0, runningQueries(engine) - 1));
  }
}

type Handle = Extract<ReturnType<typeof projectPlatform>, { kind: "plugin" }>["handle"];
type Limits = ReturnType<typeof queryLimits>;

async function run(ctx: QueryContext, req: PlatformQuery, target: string, platformName: string, handle: Handle, limits: Limits): Promise<QueryResult> {
  const { signal } = ctx;
  const call = { signal, timeoutMs: limits.timeoutMs };
  const cap = limits.outputCapBytes === 0 ? MAX_QUERY_OUTPUT_BYTES : limits.outputCapBytes;
  try {
    if (req.op === "reviews") return done(reviewsText(await handle.reviews(target, req.id, call), cap));
    if (req.op === "ci-last") {
      const list = await handle.checks(target, req.commit, call);
      const out = ciLastText(list, req.commit, (ctx.now ?? (() => new Date()))().toISOString(), cap);
      return out === "too-large" ? failed(QUERY_TEXT.ciTooLarge) : done(out);
    }
    if (req.op === "edit") {
      // no record: the same title and text twice change nothing, so a retry after an uncertain outcome is safe
      await handle.updateChange(target, req.id, { title: req.title, body: req.body }, call);
      return done("");
    }
    if (req.op === "comment") return await postComment(ctx, req, target, platformName, handle, call);
    return await watchChecks(ctx, req.ref, target, handle, call, cap);
  } catch (e) {
    return failed(signal.aborted ? QUERY_TEXT.cancelled : whyOf(e));
  }
}

/**
 * Polls the checks until all are done, or one failed (as `gh pr checks --watch --fail-fast`), or the watch bound passes. The bound is
 * the earlier of 6 hours and one minute before the step's end (#1891). No plugin call is started or left running into the last
 * seconds of the step: each is capped to the time left, and a step that is over its bound gets one last poll at most.
 */
async function watchChecks(ctx: QueryContext, ref: string, target: string, handle: Handle, call: { signal: AbortSignal; timeoutMs: number }, cap: number): Promise<QueryResult> {
  const started = performance.now();
  const stepEnd = ctx.stepEndsAt;
  const sixHours = started + (ctx.watchMs ?? CHECKS_WATCH_MS);
  const byStep = stepEnd !== undefined && stepEnd - CHECKS_STEP_MARGIN_MS < sixHours;
  const watchEnd = byStep ? stepEnd - CHECKS_STEP_MARGIN_MS : sixHours;
  const endText = byStep ? QUERY_TEXT.stepEnded : QUERY_TEXT.watchEnded;
  // the room of the step: no call may run into the seconds kept for the answer
  const roomEnd = stepEnd === undefined ? Infinity : stepEnd - CHECKS_ANSWER_MS;
  let last = "";
  while (!ctx.signal.aborted) {
    const now = performance.now();
    const left = watchEnd - now;
    const room = roomEnd - now;
    // the watch bound has passed: the list already seen is the answer, and no further call is started
    if (left <= 0 && last !== "") return failed(`${last}${endText}\n`);
    if (room <= 0) return failed(`${last}${QUERY_TEXT.stepEnded}\n`);
    // a call that is capped by the watch bound ends with that bound's text; a late first poll is capped by the step's room only
    const bound = left > 0 ? Math.min(left, room) : room;
    const boundText = left > 0 && left <= room ? endText : QUERY_TEXT.stepEnded;
    const timeoutMs = Math.min(call.timeoutMs, bound);
    let list: ChangeCheck[];
    try {
      list = await handle.checks(target, ref, { signal: call.signal, timeoutMs });
    } catch (e) {
      // a call that our own cap ended is the bound's answer, not a failure of the platform
      if (timeoutMs < call.timeoutMs && !ctx.signal.aborted && performance.now() - now >= timeoutMs - 250) return failed(`${last}${boundText}\n`);
      throw e;
    }
    const verdict = checksVerdict(list);
    if (verdict === "none") return failed(noChecksText(ref));
    const text = checksText(list, cap);
    if (text === "too-large") return failed(QUERY_TEXT.checksTooLarge);
    if (verdict === "passed") return done(text);
    if (verdict === "failed") return failed(text);
    last = text;
    if (watchEnd - performance.now() <= 0) return failed(`${text}${endText}\n`);
    // A timer can fire a little before its time: when the pause is cut by the watch bound it runs 1 ms past it, so the loop sees the bound
    // as passed and starts no further call.
    await pause(Math.min(ctx.pollMs ?? CHECKS_POLL_MS, watchEnd - performance.now() + 1), ctx.signal);
  }
  return failed(QUERY_TEXT.cancelled);
}

/**
 * Posts a comment at most once. The record is written before the call; an outcome that is not certain (a throw, a timeout, a cancel,
 * an answer that could not be recorded) is kept as `unknown`, and a rerun is refused so a blind retry cannot post twice.
 */
async function postComment(ctx: QueryContext, req: Extract<PlatformQuery, { op: "comment" }>, target: string, platformName: string, handle: Handle, call: { signal: AbortSignal; timeoutMs: number }): Promise<QueryResult> {
  const { signal, engine } = ctx;
  const runId = engine.summary.runId;
  const file = commentsFile(ctx.data ?? factoryHome(), runId);
  const key = commentKey(`${platformName}|${target}`, req.id, req.body);
  const out = await withChangeLock(`comment|${runId}|${key}`, signal, async (): Promise<QueryResult> => {
    const known = await withChangeFile(file, () => readComments(file, runId));
    if (!known) return failed(QUERY_TEXT.recordsUnreadable);
    const have = known.find((r) => r.key === key);
    if (have?.state === "posted" && have.id !== undefined) return done(`${have.id}\n`);
    if (have) return failed(QUERY_TEXT.mayExist);
    if (signal.aborted) return failed(QUERY_TEXT.cancelled);
    if (!(await saveComment(file, runId, { key, state: "posting" }))) return failed(QUERY_TEXT.recordNotSaved);
    let posted: string;
    try {
      posted = await handle.comment(target, req.id, req.body, call);
    } catch {
      await saveComment(file, runId, { key, state: "unknown" });
      return failed(`${QUERY_TEXT.mayExist}`);
    }
    if (!(await saveComment(file, runId, { key, state: "posted", id: posted }))) {
      await saveComment(file, runId, { key, state: "unknown" });
      return failed(`${QUERY_TEXT.mayExist}`);
    }
    return done(`${posted}\n`);
  });
  return out === "cancelled" ? failed(QUERY_TEXT.cancelled) : out;
}
