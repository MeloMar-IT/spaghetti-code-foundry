import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { StepIdentity } from "../evidence/identity.js";
import type { ShellStep } from "../flow/schema.js";
import { projectPlatform } from "../code-platforms/project.js";
import { declaredToolProfile } from "../tool-profile/session.js";
import type { Engine, Scope } from "./execute.js";
import { heldWorkspace } from "./isolation.js";
import { ownDir, PLATFORM_REQUESTS_DIR } from "./os-sandbox.js";
import { repositoryFact } from "./policy-hooks.js";
import { isPlatformQuery, pause, servePlatformQuery } from "./platform-queries.js";
import { brokerRequest, type RepoGrant } from "./repo-broker.js";
import { repoToolOf } from "./repo-request.js";

/**
 * The live channel of a shell step on a plugin code platform (#1876). `story pr-open` and `story pr-merge` write one request file
 * into the step's own folder and wait for the answer file; the engine reads the request, passes it to the repository broker and
 * writes the answer. No HTTP route and no token: the plugin's credential stays in the server. Since #1968 the channel also carries
 * the queries `checks`, `reviews`, `comment`, `ci-last` and `edit`, which `platform-queries.ts` serves beside the broker.
 */

export { PLATFORM_REQUESTS_DIR };
export const PLATFORM_REQUESTS_ENV = "FACTORY_PLATFORM_REQUESTS";
export const CODE_PLATFORM_ENV = "FACTORY_CODE_PLATFORM";
export const MAX_PLATFORM_REQUESTS = 20;
export const MAX_PLATFORM_REQUEST_BYTES = 256 * 1024;
export const MAX_FOLDER_ENTRIES = 200;
export const PLATFORM_POLL_MS = 100;
export const PLATFORM_STOP_MS = 5000;

const REQUEST_FILE = /^([0-9a-f]{16})\.req\.json$/;
const NAMES_OFF: Record<string, undefined> = { FACTORY_PLATFORM_REQUESTS: undefined, SCF_PLATFORM_REQUESTS: undefined, FACTORY_CODE_PLATFORM: undefined, SCF_CODE_PLATFORM: undefined };

export interface PlatformEnv {
  env: Record<string, string | undefined>;
  /** The step's own request folder, when it has a channel. */
  own?: string;
  /** A reason the step is refused before it starts. */
  refuse?: string;
}

/**
 * The environment names of one shell step. The platform is the one of the repository the step's variables name (the repository
 * the broker works on). A plugin platform: `FACTORY_CODE_PLATFORM` always, and a request folder of its own only for a step with
 * `repo_access: true` that runs on the host (no Docker image, no run container, not a team's run). A platform no plugin supplies
 * refuses a step with `repo_access: true`. Any other repository: both names removed. Throws when the folder cannot be made.
 */
export function platformStepEnv(
  engine: Pick<Engine, "config" | "summary" | "container">,
  scope: Pick<Scope, "ctx">,
  step: Pick<ShellStep, "id" | "repo_access">,
  o: { contained: boolean },
): PlatformEnv {
  const platform = projectPlatform(engine.config, repositoryFact(scope.ctx.vars));
  if (platform.kind === "github") return { env: { ...NAMES_OFF } };
  if (platform.kind === "missing") return step.repo_access === true ? { env: { ...NAMES_OFF }, refuse: platform.reason } : { env: { ...NAMES_OFF } };
  const named = { ...NAMES_OFF, FACTORY_CODE_PLATFORM: platform.name, SCF_CODE_PLATFORM: platform.name };
  if (step.repo_access !== true || o.contained || engine.container || heldWorkspace(engine.summary.workspace)) return { env: named };
  const parent = join(engine.summary.runDir, PLATFORM_REQUESTS_DIR);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (!lstatSync(parent).isDirectory()) throw new Error(`the folder ${PLATFORM_REQUESTS_DIR} of the run is not a folder`);
  // a random name for every visit of every step: two valid step names can never share a folder
  const own = join(parent, randomBytes(8).toString("hex"));
  ownDir(own);
  return { env: { ...named, FACTORY_PLATFORM_REQUESTS: own, SCF_PLATFORM_REQUESTS: own }, own };
}

/**
 * The grant for a request of a shell step with `repo_access: true` (Q4 a): GitHub-kind, `pull-request.write` and
 * `pull-request.merge`, on the run's own repository, with the server's machine credential. A run with a declared tool profile
 * gets that profile's grant for the operation instead (its credential ceiling and approval hold), or none when it has none.
 */
export function shellPlatformGrant(engine: Pick<Engine, "toolProfile">, op: "pull-request" | "merge", target: string): RepoGrant | undefined {
  if (engine.toolProfile !== undefined) {
    const t = repoToolOf(op);
    return declaredToolProfile(engine.toolProfile).grants.find((g): g is RepoGrant => g.kind === t.kind && (g.operations as readonly string[]).includes(t.operation));
  }
  return {
    kind: "github",
    operations: ["pull-request.write", "pull-request.merge"],
    targets: [target],
    dataClassification: "internal",
    credential: "machine",
    timeoutMs: null,
    maxConcurrent: null,
    outputCapBytes: null,
    approval: "none",
  };
}

export interface PlatformChannel {
  /** Takes no new request, cancels a pending call and waits for the loop (at most PLATFORM_STOP_MS). Never throws. A problem text, or undefined. */
  stop(): Promise<string | undefined>;
}

export interface PlatformChannelContext {
  engine: Engine;
  scope: Scope;
  identity: StepIdentity;
  logFile: string;
  /** The step's own folder (from platformStepEnv). */
  own: string;
  /** The step's time limit in ms, when it has one: the queries get its end as `stepEndsAt` (counted from the start of the channel). */
  stepTimeoutMs?: number;
  /** Tests only. */
  broker?: typeof brokerRequest;
  /** Tests only: serves the query operations (checks, reviews, comment, ci-last). */
  query?: typeof servePlatformQuery;
  pollMs?: number;
  stopMs?: number;
}

type Read = { request: unknown } | { refused: string };

/** One request file, read the careful way: no link followed, only a plain file, a size cap; removed only when the path still names it. */
function readRequest(file: string, maxBytes: number): Read {
  let fd: number | undefined;
  try {
    try {
      fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    } catch {
      // a link (ELOOP) or anything else we cannot open: a link is removed, never followed
      try {
        if (lstatSync(file).isSymbolicLink()) unlinkSync(file);
      } catch {
        // nothing to remove
      }
      return { refused: "the request is not a plain file" };
    }
    const st = fstatSync(fd);
    if (!st.isFile()) return { refused: "the request is not a plain file" };
    if (st.size > maxBytes) return { refused: `the request is larger than ${maxBytes / 1024} KiB` };
    const buf = Buffer.alloc(st.size);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, got);
      if (n <= 0) break;
      got += n;
    }
    try {
      return { request: JSON.parse(buf.subarray(0, got).toString("utf8")) as unknown };
    } catch {
      return { request: null };
    }
  } catch {
    return { refused: "the request could not be read" };
  } finally {
    if (fd !== undefined) {
      try {
        const opened = fstatSync(fd);
        const now = lstatSync(file, { throwIfNoEntry: false });
        if (now && now.dev === opened.dev && now.ino === opened.ino && opened.isFile()) unlinkSync(file);
      } catch {
        // nothing to remove
      }
      closeSync(fd);
    }
  }
}

export interface RequestResult {
  outcome: "done" | "failed" | "refused";
  refusal?: string;
  output: string;
}

/** The generic loop of a request folder (#1876, #1987): who answers, what it is called, and its limits. */
export interface RequestChannelOptions {
  engine: Pick<Engine, "signal" | "log">;
  /** The step's own folder. */
  own: string;
  /** The word of the log lines: "platform", "security". */
  name: string;
  maxRequests: number;
  maxBytes: number;
  /** Answers one parsed request (`null` when the file was not JSON). Never needs to catch: a throw becomes "failed". */
  serve: (request: unknown, signal: AbortSignal) => Promise<RequestResult>;
  /** The operation of a request, for the log line. */
  opOf: (request: unknown) => unknown;
  pollMs?: number;
  stopMs?: number;
}

/** Starts the loop of one step's channel. Never throws. */
export function startPlatformChannel(c: PlatformChannelContext): PlatformChannel {
  const { engine } = c;
  const broker = c.broker ?? brokerRequest;
  const query = c.query ?? servePlatformQuery;
  const stepEndsAt = c.stepTimeoutMs !== undefined && c.stepTimeoutMs > 0 ? performance.now() + c.stepTimeoutMs : undefined;
  return startRequestChannel({
    engine,
    own: c.own,
    name: "platform",
    maxRequests: MAX_PLATFORM_REQUESTS,
    maxBytes: MAX_PLATFORM_REQUEST_BYTES,
    pollMs: c.pollMs,
    stopMs: c.stopMs,
    opOf: (request) => (request as { op?: unknown } | null)?.op,
    serve: async (request, signal) => {
      const op = (request as { op?: unknown } | null)?.op;
      if (isPlatformQuery(request)) {
        // checks, reviews, comments and the CI state: served beside the broker (#1968)
        return query({ engine, scope: c.scope, identity: c.identity, signal, ...(stepEndsAt !== undefined ? { stepEndsAt } : {}) }, request);
      }
      const target = repositoryFact(c.scope.ctx.vars);
      const grant = target !== undefined && (op === "pull-request" || op === "merge") ? shellPlatformGrant(engine, op, target) : undefined;
      return broker({ engine, scope: c.scope, step: c.identity, logFile: c.logFile, signal }, request, grant);
    },
  });
}

/** The loop of one step's request folder: reads requests the careful way, serves them one by one, answers atomically, stops in time. Never throws. */
export function startRequestChannel(o: RequestChannelOptions): PlatformChannel {
  const { engine, own } = o;
  const pollMs = o.pollMs ?? PLATFORM_POLL_MS;
  const stopMs = o.stopMs ?? PLATFORM_STOP_MS;
  const ac = new AbortController();
  const onEngineAbort = () => ac.abort();
  if (engine.signal?.aborted) ac.abort();
  else engine.signal?.addEventListener("abort", onEngineAbort, { once: true });
  let problem: string | undefined;
  let stopped = false;
  let served = 0;
  const handled = new Set<string>();
  const parent = dirname(own);
  let identity: { dev: number; ino: number } | undefined;
  try {
    const st = lstatSync(own);
    if (st.isDirectory()) identity = { dev: st.dev, ino: st.ino };
  } catch {
    // reported below
  }
  const fail = (text: string) => {
    if (problem === undefined) engine.log(`    ! ${o.name} requests: ${text}`);
    problem ??= text;
    stopped = true;
    ac.abort();
  };
  if (!identity) fail("the request folder of the step is not there");

  /** The folder is still the very directory this step was given. */
  const folderIntact = (): boolean => {
    try {
      const st = lstatSync(own);
      if (!identity || !st.isDirectory() || st.dev !== identity.dev || st.ino !== identity.ino) return false;
      return realpathSync(own) === join(realpathSync(parent), basename(own));
    } catch {
      return false;
    }
  };

  const answer = (id: string, outcome: "done" | "failed" | "refused", output: string): void => {
    if (!folderIntact()) return fail("the request folder of the step was replaced; no answer was written");
    const tmp = join(own, `.${id}.${randomBytes(4).toString("hex")}.tmp`);
    try {
      writeFileSync(tmp, JSON.stringify({ outcome, output }), { flag: "wx", mode: 0o600 });
      renameSync(tmp, join(own, `${id}.res.json`));
    } catch {
      rmSync(tmp, { force: true });
      fail("an answer could not be written into the request folder of the step");
    }
  };

  const serve = async (name: string, id: string): Promise<void> => {
    const file = join(own, name);
    served++;
    if (served > o.maxRequests) {
      rmSync(file, { force: true });
      answer(id, "refused", `more than ${o.maxRequests} requests in one step: too many`);
      // the channel ends here: a step that goes on cannot make the server keep more state, and the step fails with this problem
      return fail(`the step sent more than ${o.maxRequests} requests; the request channel was stopped`);
    }
    const read = readRequest(file, o.maxBytes);
    if ("refused" in read) return answer(id, "refused", read.refused);
    if (stopped || ac.signal.aborted) return;
    const op = o.opOf(read.request);
    const firstLine = (t: string): string => (t.split("\n").find((l) => l.trim()) ?? "").trim().slice(0, 120);
    let r: RequestResult;
    try {
      r = await o.serve(read.request, ac.signal);
    } catch {
      r = { outcome: "failed", output: "the operation could not run" };
    }
    const why = r.outcome === "refused" ? (r.refusal ?? firstLine(r.output)) : r.outcome === "failed" ? firstLine(r.output) : "";
    engine.log(`    · ${o.name} ${typeof op === "string" ? op.slice(0, 20) : "unknown"}: ${r.outcome}${why ? ` (${why})` : ""}`);
    if (stopped || ac.signal.aborted) return;
    answer(id, r.outcome, r.output);
  };

  const tick = async (): Promise<void> => {
    if (!folderIntact()) return fail("the request folder of the step was replaced");
    const names = readdirSync(own);
    if (names.length > MAX_FOLDER_ENTRIES) return fail(`the request folder of the step holds more than ${MAX_FOLDER_ENTRIES} files`);
    const requests = names.filter((n) => REQUEST_FILE.test(n) && !handled.has(n)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of requests) {
      if (stopped) return;
      handled.add(name);
      await serve(name, REQUEST_FILE.exec(name)![1]!);
    }
  };

  const loop = (async () => {
    while (!stopped && !ac.signal.aborted) {
      try {
        await tick();
      } catch {
        fail("the request folder of the step could not be read");
      }
      await pause(pollMs, ac.signal);
    }
  })();

  return {
    async stop() {
      stopped = true;
      ac.abort();
      engine.signal?.removeEventListener("abort", onEngineAbort);
      let timer: NodeJS.Timeout | undefined;
      try {
        const limit = new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), stopMs);
          timer.unref();
        });
        const finished = await Promise.race([loop.then(() => true as const), limit]);
        clearTimeout(timer);
        // a folder the step left unreadable cannot be removed: that is a problem of the step, and the caller's cleanup goes on
        let removal: string | undefined;
        if (finished) {
          try {
            rmSync(own, { recursive: true, force: true });
          } catch {
            removal = "the request folder of the step could not be removed";
          }
        }
        return problem ?? removal ?? (finished ? undefined : "the request channel of the step did not stop in time");
      } catch {
        clearTimeout(timer);
        return problem ?? "the request channel of the step could not be stopped";
      }
    },
  };
}
