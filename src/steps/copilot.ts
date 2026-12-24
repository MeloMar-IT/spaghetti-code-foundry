/**
 * The GitHub Copilot CLI, headless (`copilot -p … --output-format=json`); see docs/design/copilot/NOTES.md. It gets the
 * stored Copilot token and no other GitHub credential, and it may never run a shell command. No `COPILOT_*` setting of a
 * flow or the server reaches it, and no file of its home keeps the token (see copilot-home.ts).
 */
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { COPILOT_TOKEN_VAR, readCopilotToken, type CopilotTokenRead } from "../auth/copilot-token.js";
import { removeTokenFiles, TOKEN_SCAN_MAX_FILES, TOKEN_SCAN_MAX_MS } from "./copilot-home.js";
import { AGENT_STDERR_KEEP } from "./output-tail.js";
import { inheritedEnv, runProcess, type ProcessMeter, type RunPriority } from "./process.js";
import { timedOutError, type SlotWaitWatch } from "./slot-waits.js";

/** The prompt is one argument of the command, so it cannot be longer than the system takes. */
export const COPILOT_PROMPT_MAX_BYTES = 120_000;
export const COPILOT_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** A call without a time limit of its own ends after this long: a stalled Copilot must not stay forever. */
export const COPILOT_DEFAULT_TIMEOUT_MS = 60 * 60_000;
/** The longest delay a timer takes; a longer one fires at once. */
const TIMER_MAX_MS = 2 ** 31 - 1;

/** The time limit of a call: the given one when it is a positive, finite number, else the default. */
export function copilotTimeoutMs(given: number | undefined): number {
  return given !== undefined && Number.isFinite(given) && given > 0 ? Math.min(given, TIMER_MAX_MS) : COPILOT_DEFAULT_TIMEOUT_MS;
}

const COPILOT_MODEL =/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
export const COPILOT_NOT_SIGNED_IN = "GitHub Copilot is not signed in: there is no stored Copilot token — run `scf auth set-copilot-token`";
export const COPILOT_REFUSED_TOKEN = "GitHub Copilot is not signed in: it refused the stored token — run `scf auth set-copilot-token` with a new one";
export const COPILOT_NOT_FOUND = "GitHub Copilot CLI not found — install it with: npm install -g @github/copilot (or set FACTORY_COPILOT_BIN)";
const UNREADABLE_LINE = "GitHub Copilot sent an event line that could not be read";
export const COPILOT_INVALID_TOKEN = "GitHub Copilot is not signed in: the stored Copilot token is not valid — run `scf auth set-copilot-token` with a new one";

/** Not a sign-in problem: the stored token may well be fine, so the text never asks for a new one. */
const copilotTokenUnreadable = (code: string) =>
  `GitHub Copilot did not start: the secret store could not be read (${code}), so it is not known whether a Copilot token is stored — check that the login keychain is unlocked or the encrypted secret file can be read, then run the step again`;

/** What to tell the user about a read of the stored token; undefined when there is a token to use. */
export function copilotTokenProblem(read: CopilotTokenRead): string | undefined {
  switch (read.state) {
    case "stored":
      return undefined;
    case "missing":
      return COPILOT_NOT_SIGNED_IN;
    case "invalid":
      return COPILOT_INVALID_TOKEN;
    case "unreadable":
      return copilotTokenUnreadable(read.code);
  }
}

/** FACTORY_COPILOT_BIN, else `copilot` on PATH. */
export function resolveCopilotBin(): string {
  return process.env.FACTORY_COPILOT_BIN || "copilot";
}

export interface CopilotRunOptions {
  prompt: string;
  cwd: string;
  logFile: string;
  /** Settings and sessions of Copilot live here; a resume needs the same folder. */
  copilotHome: string;
  /** false: read-only. */
  write: boolean;
  model?: string;
  resumeSessionId?: string;
  copilotBin?: string;
  /** Unset or not a positive, finite number: COPILOT_DEFAULT_TIMEOUT_MS. */
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  /** Pass only `env`, nothing of the server's environment. */
  cleanEnv?: boolean;
  /** Start Copilot inside this `sandbox-exec` profile (see os-sandbox.ts). */
  sandboxProfile?: string;
  priority?: RunPriority;
  meter?: ProcessMeter;
  slotWaits?: SlotWaitWatch;
  onProgress?: (msg: string) => void;
}

export interface CopilotRunResult {
  ok: boolean;
  output: string;
  sessionId?: string;
  error?: string;
  /** The session failed without any answer of the agent. */
  noResult?: boolean;
  /** The session reported an error of its own (a `session.error` event): a crash unless it is a limit or sign-in error. Absent otherwise. */
  crashed?: true;
  /** The tools the Foundry denied that Copilot tried. Absent when none. */
  denied?: string[];
  /** Other tool calls without success: the events do not tell a failure from a refusal. Absent when none. */
  failed?: string[];
  premiumRequests?: number;
  /** Time the session waited for a test slot (ms). Absent when it did not wait. */
  slotWaitMs?: number;
}

export function buildCopilotArgs(o: Pick<CopilotRunOptions, "prompt" | "write" | "model" | "resumeSessionId">): string[] {
  const args = [
    // a prompt that starts with "-" must not be read as an option
    "-p",
    o.prompt.startsWith("-") ? `\n${o.prompt}` : o.prompt,
    "--output-format=json",
    "--no-auto-update",
    "--disable-builtin-mcps",
    o.write ? "--allow-tool" : "--deny-tool",
    "write",
    // also when writing: Copilot runs commands it takes to be read-only without asking
    "--deny-tool",
    "shell",
  ];
  if (o.model) args.push(`--model=${o.model}`);
  if (o.resumeSessionId) args.push(`--resume=${o.resumeSessionId}`);
  return args;
}

const COPILOT_VAR = /^copilot_/i;
const GITHUB_TOKEN_VARS = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"];

/**
 * The environment of the Copilot process: `given` without any `COPILOT_*` variable of its own or of `inherited` (they can
 * switch limits off), plus the Foundry's own. `dropped` names what `given` held. An `undefined` value removes a variable.
 */
export function copilotEnv(given: NodeJS.ProcessEnv, inherited: NodeJS.ProcessEnv, home: string, token: string): { env: NodeJS.ProcessEnv; dropped: string[] } {
  const env: NodeJS.ProcessEnv = { ...given };
  for (const name of [...Object.keys(given), ...Object.keys(inherited)]) if (COPILOT_VAR.test(name)) env[name] = undefined;
  Object.assign(env, { NO_COLOR: "1", COPILOT_HOME: home, [COPILOT_TOKEN_VAR]: token, COPILOT_AUTO_UPDATE: "false" });
  for (const name of GITHUB_TOKEN_VARS) env[name] = undefined;
  const dropped = Object.keys(given)
    .filter((name) => COPILOT_VAR.test(name) && given[name] !== undefined && name !== "COPILOT_HOME" && name !== COPILOT_TOKEN_VAR)
    .sort((a, b) => a.localeCompare(b));
  return { env, dropped };
}

/** What the event lines of one call said so far. */
export interface CopilotParseState {
  sessionId?: string;
  /** The message of the phase `final_answer`. */
  final?: string;
  /** The last message of any phase. */
  last?: string;
  sessionError?: string;
  resultExitCode?: number;
  premiumRequests?: number;
  /** Names of the tool calls by their id. */
  tools: Map<string, string>;
  /** The tool calls without success, refused or not. */
  denied: string[];
  /** A line that could not be read: the call fails. */
  malformed: boolean;
}

export const newCopilotState = (): CopilotParseState => ({ tools: new Map(), denied: [], malformed: false });

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const sessionIdOf = (v: unknown): string | undefined => (typeof v === "string" && COPILOT_SESSION_ID.test(v) ? v : undefined);

function readResult(ev: Record<string, unknown>, s: CopilotParseState): void {
  if (typeof ev.exitCode === "number" && Number.isInteger(ev.exitCode)) s.resultExitCode = ev.exitCode;
  else s.malformed = true;
  s.sessionId = sessionIdOf(ev.sessionId) ?? s.sessionId;
  const premium = isObject(ev.usage) ? ev.usage.premiumRequests : undefined;
  if (typeof premium === "number") s.premiumRequests = premium;
}

/** Reads one line into `s` and gives a progress text, when there is one. Never throws. */
export function readCopilotEvent(line: string, s: CopilotParseState): string | undefined {
  let ev: unknown;
  try {
    ev = JSON.parse(line);
  } catch {
    s.malformed = true;
    return undefined;
  }
  if (!isObject(ev) || typeof ev.type !== "string") {
    s.malformed = true;
    return undefined;
  }
  const data = isObject(ev.data) ? ev.data : {};
  switch (ev.type) {
    case "session.start": {
      const id = sessionIdOf(data.sessionId);
      if (id) s.sessionId = id;
      else s.malformed = true;
      break;
    }
    case "assistant.message": {
      if (typeof data.content !== "string") {
        s.malformed = true;
        break;
      }
      s.last = data.content;
      if (data.phase === "final_answer") s.final = data.content;
      break;
    }
    // the field names of the tool events are not confirmed, so these never make a line malformed
    case "tool.execution_start": {
      if (typeof data.toolCallId !== "string" || typeof data.toolName !== "string") break;
      s.tools.set(data.toolCallId, data.toolName);
      return `Tool: ${data.toolName}`.slice(0, 80);
    }
    case "tool.execution_complete": {
      if (data.success !== false) break;
      const started = typeof data.toolCallId === "string" ? s.tools.get(data.toolCallId) : undefined;
      s.denied.push(started ?? (typeof data.toolName === "string" ? data.toolName : "unknown tool"));
      break;
    }
    case "session.error":
      s.sessionError = typeof data.message === "string" && data.message ? data.message : "session error";
      break;
    case "result":
      readResult(ev, s);
      break;
  }
  return undefined;
}

const refused = (error: string): CopilotRunResult => ({ ok: false, output: "", error, noResult: true });

/** Why the call cannot be started with these values; undefined when it can. */
function badInput(o: CopilotRunOptions): string | undefined {
  if (Buffer.byteLength(o.prompt, "utf8") > COPILOT_PROMPT_MAX_BYTES) return `the prompt is too long for GitHub Copilot (at most ${COPILOT_PROMPT_MAX_BYTES} bytes)`;
  if (o.prompt.includes("\u0000")) return "the prompt for GitHub Copilot must not hold a NUL character";
  if (o.resumeSessionId !== undefined && !COPILOT_SESSION_ID.test(o.resumeSessionId)) return "the GitHub Copilot session id to resume is not valid";
  if (o.model && !COPILOT_MODEL.test(o.model)) return "the model name for GitHub Copilot is not valid";
  return undefined;
}

type Ran = Awaited<ReturnType<typeof runProcess>>;

/** Why the call failed; undefined when it did not. */
function failureOf(o: CopilotRunOptions, res: Ran, s: CopilotParseState, output: string): string | undefined {
  if (res.aborted) return "cancelled";
  if (res.timedOut) return timedOutError(res.slotWait);
  const exit = res.exitCode === 0 ? (s.resultExitCode ?? 0) : res.exitCode;
  if (o.resumeSessionId && exit !== 0 && res.stderr.includes("No session, task, or name matched")) {
    return `the GitHub Copilot session ${o.resumeSessionId} is not there, so it cannot be resumed`;
  }
  if (s.sessionError) return s.sessionError;
  if (exit !== 0) {
    if (/\b401\b|Bad credentials/i.test(res.stderr)) return COPILOT_REFUSED_TOKEN;
    return `copilot exited with code ${exit}. ${res.stderr.trim().slice(-500)}`;
  }
  if (s.malformed) return UNREADABLE_LINE;
  if (!output) return "GitHub Copilot ended without an answer";
  return undefined;
}

/** Run GitHub Copilot CLI once. Without a stored token nothing is started: Copilot would use the `gh` sign-in. */
export async function runCopilot(o: CopilotRunOptions): Promise<CopilotRunResult> {
  const progress = (msg: string) => {
    try {
      o.onProgress?.(msg);
    } catch {
      // showing progress must not break the call
    }
  };
  const bad = badInput(o);
  if (bad) return refused(bad);
  const read = await readCopilotToken(progress);
  if (read.state !== "stored") return refused(copilotTokenProblem(read)!);
  const token = read.value;
  if (o.signal?.aborted) return refused("cancelled");
  const home = resolve(o.copilotHome);
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
  } catch (e) {
    return refused(`COPILOT_HOME could not be created (${(e as NodeJS.ErrnoException).code ?? "error"})`);
  }

  /** Removes the files that hold the token; why the step must fail when that cannot be done. */
  const cleanHome = async (signal: AbortSignal | undefined): Promise<string | undefined> => {
    const { removed, error } = await removeTokenFiles(home, token, { signal, maxFiles: TOKEN_SCAN_MAX_FILES, maxMs: TOKEN_SCAN_MAX_MS });
    for (const file of removed) progress(`warning: removed ${file} from COPILOT_HOME, it held the Copilot token`);
    return error === undefined ? undefined : `COPILOT_HOME could not be checked for the stored Copilot token (${error})`;
  };
  // before the start a cancel may stop the check; the step is not started then
  const unchecked = await cleanHome(o.signal);
  if (unchecked) return refused(unchecked);
  if (o.signal?.aborted) return refused("cancelled");

  const { env, dropped } = copilotEnv(o.env ?? {}, o.cleanEnv ? {} : inheritedEnv(), home, token);
  if (dropped.length) progress(`${dropped.join(", ")} ignored — GitHub Copilot gets no such setting from a flow`);
  // never throws, so the home is checked again however the process ended
  const result = await callCopilot(o, env, token, progress);
  // after the call the check is not cancelled: a cancelled step may still hold the token. The limits still bound it.
  const left = await cleanHome(undefined);
  return left ? { ...result, ok: false, error: left } : result;
}

/** Starts the process and reads its answer. Never throws. */
async function callCopilot(o: CopilotRunOptions, env: NodeJS.ProcessEnv, token: string, progress: (msg: string) => void): Promise<CopilotRunResult> {
  const state = newCopilotState();
  let res: Ran;
  try {
    res = await runProcess(o.copilotBin ?? resolveCopilotBin(), buildCopilotArgs(o), {
      cwd: o.cwd,
      env,
      cleanEnv: o.cleanEnv,
      sandboxProfile: o.sandboxProfile,
      priority: o.priority,
      meter: o.meter,
      slotWaits: o.slotWaits,
      stdin: "",
      timeoutMs: copilotTimeoutMs(o.timeoutMs),
      signal: o.signal,
      logFile: o.logFile,
      keep: { stdout: 0, stderr: AGENT_STDERR_KEEP },
      pinnedSecrets: [token],
      ownGroup: true,
      onLine: (line) => {
        const step = readCopilotEvent(line, state);
        if (step) progress(step);
      },
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return refused(message.includes("ENOENT") ? COPILOT_NOT_FOUND : message);
  }

  const output = state.final ?? state.last ?? "";
  // only a tool the Foundry denied is surely refused
  const wasDenied = (tool: string) => tool === "shell" || (tool === "write" && !o.write);
  const denied = state.denied.filter(wasDenied);
  const failed = state.denied.filter((tool) => !wasDenied(tool));
  const base = {
    output,
    ...(state.sessionId ? { sessionId: state.sessionId } : {}),
    ...(denied.length ? { denied } : {}),
    ...(failed.length ? { failed } : {}),
    ...(state.premiumRequests !== undefined ? { premiumRequests: state.premiumRequests } : {}),
    ...(res.slotWait ? { slotWaitMs: res.slotWait.waitedMs } : {}),
  };
  const error = failureOf(o, res, state, output);
  if (error === undefined) return { ...base, ok: true };
  const crashed = state.sessionError !== undefined && error === state.sessionError;
  return { ...base, ok: false, error, ...(output ? {} : { noResult: true as const }), ...(crashed ? { crashed: true as const } : {}) };
}
