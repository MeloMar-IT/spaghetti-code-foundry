import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Flow, Step } from "../flow/schema.js";
import {
  learnThreshold, parseSecurityRequest, repoKey, runEntryOf, SECURITY_REQUEST_BYTES_MAX, serveSecurityRequest, STORE_FILE, type RunEntry, type StoreAnswer,
} from "../security-learn.js";
import type { Engine, Scope } from "./execute.js";
import { RELEASE_DAILY_FLOW, isShippedFlow } from "./guards.js";
import { readInside } from "./no-follow-read.js";
import { ownDir, SECURITY_REQUESTS_DIR } from "./os-sandbox.js";
import { startRequestChannel, type PlatformChannel } from "./platform-requests.js";

/**
 * The live channel of the security-learning steps of a sandboxed run (#1987). The step cannot open the runs folders or the store, so it
 * writes one request file into its own folder and waits for the answer file; the engine does the store work for the run's own workspace.
 * No HTTP route and no token. A request names no path, workspace, repository or run: the engine takes them from the run itself.
 */

export { SECURITY_REQUESTS_DIR };
export const SECURITY_REQUESTS_ENV = "FACTORY_SECURITY_LEARN_REQUESTS";
export const MAX_SECURITY_REQUESTS = 100;
/** The time one request may take in the engine (the waits for the store lock count). */
export const SECURITY_REQUEST_MS = 60_000;
/** The step ids that get the channel: the built-in release-daily's own steps that use `tools/security-learn.mjs`. */
export const SECURITY_CHANNEL_STEPS: ReadonlySet<string> = new Set(["security_learn_reconcile", "security_learn", "security_learn_pr"]);
/** Every other step has the names removed, also an inherited one. */
export const SECURITY_NAMES_OFF: Record<string, undefined> = { FACTORY_SECURITY_LEARN_REQUESTS: undefined, SCF_SECURITY_LEARN_REQUESTS: undefined };
const FILE_MAX = 4 * 1024 * 1024;

/** The one gate: a shell step of the unchanged built-in release-daily, at the top level, with one of the three ids. Fails closed. */
export function securityChannelStep(step: Pick<Step, "id" | "type">, depth: number, flow: Flow, deps: { isShipped?: (f: Flow) => boolean } = {}): boolean {
  try {
    if (step.type !== "shell" || !SECURITY_CHANNEL_STEPS.has(step.id) || depth !== 0 || flow?.name !== RELEASE_DAILY_FLOW) return false;
    return (deps.isShipped ?? isShippedFlow)(flow);
  } catch {
    return false;
  }
}

/** A request folder of its own for one visit of one step: a random name, mode 0700. Throws when the folder cannot be made. */
export function securityStepEnv(engine: Pick<Engine, "summary">): { env: Record<string, string>; own: string } {
  const parent = join(engine.summary.runDir, SECURITY_REQUESTS_DIR);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (!lstatSync(parent).isDirectory()) throw new Error(`the folder ${SECURITY_REQUESTS_DIR} of the run is not a folder`);
  const own = join(parent, randomBytes(8).toString("hex"));
  ownDir(own);
  return { env: { FACTORY_SECURITY_LEARN_REQUESTS: own, SCF_SECURITY_LEARN_REQUESTS: own }, own };
}

const plain = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The names of the other runs of the workspace, in name order (the names begin with the time). Empty when the folder cannot be read. */
export function workspaceRunNames(runsDir: string, ownRunId: string): string[] {
  try {
    return readdirSync(runsDir)
      .filter((n) => n !== ownRunId)
      .sort(plain);
  } catch {
    return [];
  }
}

/** One batch of runs. A file is read below the runs folder and never through a link that leads out of it; "" when it cannot be read. */
export async function workspaceRunEntries(runsDir: string, names: readonly string[], signal?: AbortSignal): Promise<RunEntry[]> {
  const read = (rel: string): string => {
    const r = readInside(runsDir, rel, FILE_MAX);
    return r.ok ? r.bytes.toString("utf8") : "";
  };
  const out: RunEntry[] = [];
  for (const name of names) {
    if (signal?.aborted) break;
    out.push(runEntryOf(name, read));
  }
  return out;
}

export interface SecurityChannelContext {
  engine: Pick<Engine, "summary" | "signal" | "log">;
  scope: Pick<Scope, "ctx">;
  /** The step's own folder (from securityStepEnv). */
  own: string;
  pollMs?: number;
  stopMs?: number;
  /** Tests only. */
  requestMs?: number;
  lock?: { attempts?: number; waitMs?: number };
}

/** Starts the loop of one step's channel. Never throws. */
export function startSecurityChannel(c: SecurityChannelContext): PlatformChannel {
  const { engine } = c;
  return startRequestChannel({
    engine,
    own: c.own,
    name: "security",
    maxRequests: MAX_SECURITY_REQUESTS,
    maxBytes: SECURITY_REQUEST_BYTES_MAX,
    pollMs: c.pollMs,
    stopMs: c.stopMs,
    opOf: (request) => (request as { op?: unknown } | null)?.op,
    serve: async (request, signal) => {
      const parsed = parseSecurityRequest(request);
      if ("invalid" in parsed) return { outcome: "refused", refusal: parsed.invalid, output: parsed.invalid };
      const runDir = engine.summary.runDir;
      const runsDir = dirname(runDir);
      const vars = c.scope.ctx.vars;
      const limit = new AbortController();
      const timer = setTimeout(() => limit.abort(), c.requestMs ?? SECURITY_REQUEST_MS);
      const stop = AbortSignal.any([signal, limit.signal]);
      let answer: StoreAnswer;
      try {
        answer = await serveSecurityRequest(parsed, {
          storeFile: join(dirname(runsDir), STORE_FILE),
          repo: repoKey(vars.github_repo),
          runId: engine.summary.runId,
          threshold: learnThreshold(vars.security_learn_stories),
          names: () => workspaceRunNames(runsDir, engine.summary.runId),
          runEntries: (names) => workspaceRunEntries(runsDir, names, stop),
          now: () => new Date().toISOString(),
          nowMs: () => Date.now(),
          signal: stop,
          ...(c.lock ? { lock: c.lock } : {}),
        });
      } finally {
        clearTimeout(timer);
      }
      if (limit.signal.aborted && !answer.ok) answer = { ok: false, why: "timeout" };
      return { outcome: "done", output: JSON.stringify(answer) };
    },
  });
}
