import { execFileSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import { AGENT_STDERR_KEEP } from "./output-tail.js";
import type { StepContainer } from "../containers/run-steps.js";
import { runProcess, type ProcessMeter, type RunPriority } from "./process.js";
import { DOCKER_SHARING_STOPPED } from "../containers/heartbeats.js";
import { timedOutError, type SlotWaitWatch } from "./slot-waits.js";

/** Codex CLIs that ship inside apps (the ChatGPT desktop app bundles one). */
const BUNDLED_CODEX = ["/Applications/ChatGPT.app/Contents/Resources/codex", "/Applications/Codex.app/Contents/Resources/codex"];

const executable = (p: string) => {
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** FACTORY_CODEX_BIN, else `codex` on PATH, else the one bundled with the ChatGPT app. */
export function resolveCodexBin(): string {
  if (process.env.FACTORY_CODEX_BIN) return process.env.FACTORY_CODEX_BIN;
  const onPath = (process.env.PATH ?? "").split(delimiter).some((d) => d && executable(join(d, "codex")));
  if (onPath) return "codex";
  return BUNDLED_CODEX.find(executable) ?? "codex";
}

export type CodexSandbox = "read-only" | "workspace-write" | "danger-full-access";

export interface CodexRunOptions {
  prompt: string;
  cwd: string;
  logFile: string;
  codexBin?: string;
  model?: string;
  /** ollama | lmstudio: run on a local model instead of OpenAI. */
  localProvider?: string;
  /** Base URL of the local provider, if not the default port. */
  localBaseUrl?: string;
  systemPrompt?: string;
  sandbox: CodexSandbox;
  /** low | medium | high | xhigh | max (max is sent as xhigh) */
  effort?: string;
  resumeSessionId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  /** Pass only `env`, nothing of the server's environment. */
  cleanEnv?: boolean;
  /** Start Codex inside this `sandbox-exec` profile (a user's run, see os-sandbox.ts). */
  sandboxProfile?: string;
  /** Start Codex at this priority (see ProcessOptions). */
  priority?: RunPriority;
  /** Run in the run container (#1451). */
  container?: StepContainer;
  /** Filled with the process time and the bytes it printed (see ProcessMeter). */
  meter?: ProcessMeter;
  /** Where test-slot records its waits: the time limit does not count them. */
  slotWaits?: SlotWaitWatch;
  onProgress?: (msg: string) => void;
  /** Read-only reviewer: switch off MCP servers and hooks. It also passes `--ignore-user-config`, unless `ignoreUserConfig` says otherwise (the login is kept). */
  reviewer?: boolean;
  /** Put the agent note in `<instructions>` (an isolated session). */
  agentNote?: boolean;
  /** Skip the personal config.toml. Unset: only a reviewer does. false: not even a reviewer (boxed, private folder, CLI without the flag). */
  ignoreUserConfig?: boolean;
  /** A clean Codex folder: no MCP servers and no hooks, whatever a config says. */
  clean?: boolean;
  /** No network in Codex's own sandbox (only `workspace-write` has the setting): pushing and other outbound calls are not possible. */
  noNetwork?: boolean;
  /** More folders `workspace-write` may write (the request folder of a step with repo_ops). */
  writableRoots?: string[];
}

/** What an isolated Codex session is told about its setup. */
export const CODEX_AGENT_NOTE = [
  "You run unattended inside an automated Foundry run: nobody can answer questions, so decide and continue.",
  "Your setup is isolated from the person's personal Codex setup. Do not look in ~/.codex for skills or settings.",
  "If the prompt holds a <foundry-skills> block, those are the skills selected for this run; follow them.",
].join("\n");

const FLAGS_TTL_MS = 10 * 60_000;
const flagsCache = new Map<string, { at: number; flags: ReadonlySet<string> }>();

/** The options `codex exec` (or `codex exec resume`) lists in its help; empty when the help cannot be read. Cached per program and form for 10 minutes. */
export function codexExecFlags(bin: string, o: { resume?: boolean; now?: number; run?: (bin: string, args: string[]) => string } = {}): ReadonlySet<string> {
  const key = `${bin}\n${o.resume ? "resume" : "new"}`;
  const now = o.now ?? Date.now();
  const hit = flagsCache.get(key);
  if (hit && now - hit.at < FLAGS_TTL_MS) return hit.flags;
  const run = o.run ?? ((b: string, a: string[]) => execFileSync(b, a, { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] }));
  let flags: ReadonlySet<string>;
  try {
    flags = new Set(run(bin, o.resume ? ["exec", "resume", "--help"] : ["exec", "--help"]).match(/--[a-z][a-z-]+/g) ?? []);
  } catch {
    flags = new Set();
  }
  flagsCache.set(key, { at: now, flags });
  return flags;
}

export function resetCodexFlagsCache(): void {
  flagsCache.clear();
}

export interface CodexRunResult {
  ok: boolean;
  output: string;
  sessionId?: string;
  inputTokens: number;
  outputTokens: number;
  /** Part of `inputTokens` the service read from its cache. */
  cachedInputTokens?: number;
  error?: string;
  /** The session failed without any answer of the agent. */
  noResult?: boolean;
  /** Time the session waited for a test slot (ms). Absent when it did not wait. */
  slotWaitMs?: number;
  /** Pushes or pull requests the run's autonomy level refused in the session's own commands. Absent when none. */
  refusals?: ("push" | "pull-request")[];
}

interface CodexItem {
  type?: string;
  text?: string;
  message?: string;
  command?: string;
  aggregated_output?: string;
  exit_code?: number | null;
  changes?: { path?: string; kind?: string }[];
  server?: string;
  tool?: string;
  query?: string;
}

interface CodexEvent {
  type?: string;
  thread_id?: string;
  item?: CodexItem;
  usage?: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number };
  error?: { message?: string };
  message?: string;
}

const toml = (s: string) => JSON.stringify(s); // a JSON string is a valid TOML basic string

export function buildCodexArgs(o: CodexRunOptions): string[] {
  const args = ["exec"];
  if (o.resumeSessionId) args.push("resume");
  args.push("--json", "--skip-git-repo-check");
  if (o.ignoreUserConfig ?? o.reviewer) args.push("--ignore-user-config");
  args.push("-c", `sandbox_mode=${toml(o.sandbox)}`, "-c", `approval_policy=${toml("never")}`);
  if (o.reviewer || o.clean) args.push("-c", "mcp_servers={}", "-c", "features.codex_hooks=false");
  if (o.noNetwork && o.sandbox === "workspace-write") args.push("-c", "sandbox_workspace_write.network_access=false");
  if (o.writableRoots?.length && o.sandbox === "workspace-write") args.push("-c", `sandbox_workspace_write.writable_roots=${JSON.stringify(o.writableRoots)}`);
  if (o.model) args.push("-m", o.model);
  if (o.effort) args.push("-c", `model_reasoning_effort=${toml(o.effort === "max" ? "xhigh" : o.effort)}`);
  if (o.localProvider) args.push("-c", `model_provider=${toml(o.localProvider)}`);
  if (o.resumeSessionId) args.push(o.resumeSessionId);
  else args.push("-C", o.cwd, "--color", "never");
  args.push("-");
  return args;
}

function describe(item: CodexItem): string | undefined {
  switch (item.type) {
    case "command_execution": return `Bash: ${(item.command ?? "").replace(/\s+/g, " ").slice(0, 80)}`;
    case "file_change": return `Edit: ${(item.changes ?? []).map((c) => c.path).join(", ").slice(0, 80)}`;
    case "mcp_tool_call": return `${item.server}.${item.tool}`;
    case "web_search": return `WebSearch: ${item.query ?? ""}`;
    default: return undefined;
  }
}

/** Run the OpenAI Codex CLI headlessly (`codex exec --json`). The prompt goes via stdin. */
/**
 * A command of the session that the autonomy level refused (the pre-push hook or a tool printed the fixed sentence and
 * exited non-zero). Codex writes these results itself, so the engine reads them even where the session cannot write the
 * push log (a read-only session). Only the action is kept: the sentence is rebuilt by the engine.
 */
const AUTONOMY_REFUSED_COMMAND = /autonomy \S+ does not allow (a push|a pull request); next step: promote the repository or flow/;

export async function runCodex(o: CodexRunOptions): Promise<CodexRunResult> {
  const bin = o.codexBin ?? resolveCodexBin();
  const instructions = [o.agentNote ? CODEX_AGENT_NOTE : "", o.systemPrompt ?? ""].filter(Boolean).join("\n\n");
  const prompt = instructions ? `<instructions>\n${instructions}\n</instructions>\n\n${o.prompt}` : o.prompt;
  let sessionId: string | undefined;
  let last = "";
  let failure: string | undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  const refusals: ("push" | "pull-request")[] = [];

  const env: NodeJS.ProcessEnv = { ...o.env, NO_COLOR: "1" };
  if (o.localProvider && o.localBaseUrl) env.CODEX_OSS_BASE_URL = `${o.localBaseUrl.replace(/\/$/, "")}/v1`;

  let res;
  try {
    res = await runProcess(bin, buildCodexArgs(o), {
      cwd: o.cwd,
      env,
      cleanEnv: o.cleanEnv,
      sandboxProfile: o.sandboxProfile,
      priority: o.priority,
      container: o.container,
      meter: o.meter,
      slotWaits: o.slotWaits,
      stdin: prompt,
      timeoutMs: o.timeoutMs,
      signal: o.signal,
      logFile: o.logFile,
      keep: { stdout: 0, stderr: AGENT_STDERR_KEEP },
      onLine: (line) => {
        let ev: CodexEvent;
        try {
          ev = JSON.parse(line) as CodexEvent;
        } catch {
          return;
        }
        if (ev.type === "thread.started") sessionId = ev.thread_id;
        else if (ev.type === "turn.completed") {
          inputTokens += ev.usage?.input_tokens ?? 0;
          outputTokens += ev.usage?.output_tokens ?? 0;
          cachedInputTokens += ev.usage?.cached_input_tokens ?? 0;
        } else if (ev.type === "turn.failed") failure = ev.error?.message ?? "turn failed";
        else if (ev.type === "error") failure = ev.message ?? "error";
        else if (ev.type === "item.completed" && ev.item) {
          if (ev.item.type === "agent_message") last = ev.item.text ?? "";
          if (ev.item.type === "command_execution" && ev.item.exit_code !== 0) {
            const m = AUTONOMY_REFUSED_COMMAND.exec(ev.item.aggregated_output ?? "");
            if (m) refusals.push(m[1] === "a push" ? "push" : "pull-request");
          }
          const d = describe(ev.item);
          if (d) o.onProgress?.(d);
        }
      },
    });
  } catch (e) {
    const msg = /ENOENT/.test((e as Error).message) ? `codex CLI not found — install it with: npm i -g @openai/codex` : (e as Error).message;
    return { ok: false, output: "", inputTokens, outputTokens, cachedInputTokens, error: msg };
  }

  const base = { output: last, sessionId, inputTokens, outputTokens, cachedInputTokens, ...(res.slotWait ? { slotWaitMs: res.slotWait.waitedMs } : {}), ...(refusals.length ? { refusals } : {}) };
  if (res.aborted) return { ...base, ok: false, error: "cancelled" };
  if (res.timedOut) return { ...base, ok: false, error: timedOutError(res.slotWait) };
  if (res.dockerSharing && res.exitCode !== 0) return { ...base, ok: false, error: DOCKER_SHARING_STOPPED };
  if (failure || res.exitCode !== 0) {
    const err = failure ?? `codex exited with code ${res.exitCode}. ${res.stderr.trim().slice(-500)}`;
    return { ...base, ok: false, ...(last ? {} : { noResult: true as const }), error: /not logged in|\b401\b|unauthorized/i.test(err) ? `${err} — run \`codex login\`` : err };
  }
  return { ...base, ok: true };
}
