import { dockerCommand, hookMounts, type ExtraMount, type LineScan } from "../engine/guards.js";
import type { HeavyStepLimit } from "../containers/heavy-steps.js";
import type { StepContainer } from "../containers/run-steps.js";
import { AnsiStripper, scanSplitter, TailText } from "./output-tail.js";
import { runProcess, type ProcessMeter, type RunPriority } from "./process.js";
import { DOCKER_SHARING_STOPPED } from "../containers/heartbeats.js";
import { timedOutError, type SlotWaitWatch } from "./slot-waits.js";

/** Characters of shell output the engine keeps when a step sets no `max_output`. */
export const DEFAULT_MAX_OUTPUT = 20_000;
/** The least characters of each stream kept while a command runs: the tail is cut from the text without colour codes. */
export const SHELL_TAIL_MIN = 262_144;

/** Colour codes break output matching and are noise in Claude prompts. */
const NO_COLOR_ENV = { NO_COLOR: "1", FORCE_COLOR: undefined, CLICOLOR_FORCE: undefined };

export interface ShellRunResult {
  ok: boolean;
  output: string;
  /** What the command wrote on stderr (cleaned like `output`). */
  stderr: string;
  /** `scan` applied to the whole output and to the whole stderr, before they were cut to their tail. */
  scanned?: { output: boolean; stderr: boolean };
  exitCode: number | null;
  error?: string;
  /** The command printed more than was kept: `output` is only its tail. */
  truncated?: boolean;
  /** Time the command waited for a test slot (ms). Absent when it did not wait. */
  slotWaitMs?: number;
  /** Time test runs were paused while the machine was overloaded (ms). Absent when not paused. */
  pausedMs?: number;
  /** Docker's file sharing stopped (#1572). */
  dockerSharing?: true;
}

export async function runShell(o: {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  logFile: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Run inside this Docker image with only the workspace mounted. */
  dockerImage?: string;
  /** Names of more variables to pass into the container (their values come from `env`). */
  dockerEnv?: string[];
  /** More folders the container sees, at the same path. */
  dockerMounts?: ExtraMount[];
  /** Secrets of this step, hidden for its whole life. */
  pinnedSecrets?: string[];
  /** Makes a check of the complete output (not only its tail), fed line by line as it arrives. */
  scan?: () => LineScan;
  /** Characters of output to keep (default 20,000). */
  maxOutput?: number;
  /** The step holds a credential: its whole process group is killed when it ends. */
  ownGroup?: boolean;
  /** Pass only `env`, nothing of the server's environment. */
  cleanEnv?: boolean;
  /** Hold the command in this `sandbox-exec` profile (not used with a Docker image: the container holds it). */
  sandboxProfile?: string;
  /** Start the process at this priority (see ProcessOptions). */
  priority?: RunPriority;
  /** Filled with the process time and the bytes it printed (see ProcessMeter). */
  meter?: ProcessMeter;
  /** Where test-slot records its waits: the time limit does not count them. */
  slotWaits?: SlotWaitWatch;
  /** Run the command in the run container (#1451). */
  container?: StepContainer;
  /** The heavy-step limit of run containers (#1571); used only with `container`. */
  heavy?: HeavyStepLimit;
}):Promise<ShellRunResult> {
  const env: NodeJS.ProcessEnv = { ...NO_COLOR_ENV, ...o.env };
  let cmd = "/bin/sh";
  let args = ["-c", o.command];
  if (o.dockerImage) {
    env.FACTORY_WORKDIR = "/work";
    env.SCF_WORKDIR = "/work";
    const extra = new Set(o.dockerEnv ?? []);
    // A run that may not push (FACTORY_NO_PUSH) takes the pre-push hook into the container: GIT_CONFIG_* names it, and its folder and the push-log folder are mounted (see hookMounts)
    const hook = env.FACTORY_NO_PUSH ? /^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/ : /^$^/;
    const names = Object.keys(env).filter((k) => (/^(FACTORY_|SCF_|NO_COLOR$|CI$)/.test(k) || hook.test(k) || extra.has(k)) && env[k] !== undefined);
    ({ cmd, args } = dockerCommand(o.dockerImage, o.cwd, o.command, names, [...hookMounts(env), ...(o.dockerMounts ?? [])]));
  }
  // The tail is kept from the text without colour codes, as it arrives: that's where test failures and stack traces usually are.
  const shown = collectShown(o.maxOutput ?? DEFAULT_MAX_OUTPUT, o.scan);
  const res = await runProcess(cmd, args, {
    keep: { stdout: 0, stderr: 0 },
    onText: shown.add,
    cwd: o.cwd,
    env,
    timeoutMs: o.timeoutMs,
    signal: o.signal,
    logFile: o.logFile,
    pinnedSecrets: o.pinnedSecrets,
    ownGroup: o.ownGroup,
    groupKill: true,
    cleanEnv: o.cleanEnv,
    sandboxProfile: o.dockerImage ? undefined : o.sandboxProfile,
    priority: o.priority,
    meter: o.meter,
    slotWaits: o.slotWaits,
    container: o.container,
    heavy: o.container ? o.heavy : undefined,
    memoryUnavailable: o.dockerImage ? true : undefined,
  });
  const slot = res.slotWait ? { slotWaitMs: res.slotWait.waitedMs, ...(res.slotWait.pausedMs ? { pausedMs: res.slotWait.pausedMs } : {}) } : {};
  const { output, stderr, scanned, truncated: cut } = shown.end();
  const truncated = cut ? { truncated: true } : {};
  if (res.aborted) return { ok: false, output, stderr, scanned, exitCode: res.exitCode, error: "cancelled", ...truncated, ...slot };
  if (res.timedOut) return { ok: false, output, stderr, scanned, exitCode: res.exitCode, error: timedOutError(res.slotWait), ...truncated, ...slot };
  if (res.dockerSharing && res.exitCode !== 0) return { ok: false, output, stderr, scanned, exitCode: res.exitCode, error: DOCKER_SHARING_STOPPED, dockerSharing: true, ...truncated, ...slot };
  return {
    ok: res.exitCode === 0,
    output,
    stderr,
    scanned,
    exitCode: res.exitCode,
    error: res.exitCode === 0 ? undefined : `exit code ${res.exitCode}`,
    ...truncated,
    ...slot,
  };
}

/**
 * What the step shows: the output without colour codes, the last `keep` characters of it and of stderr, and the checks
 * over the whole output and the whole stderr. Everything is done as the text arrives, so the server never holds the raw output.
 */
function collectShown(keep: number, make?: () => LineScan) {
  // more than `keep` is kept per stream, so the last `keep` characters of stdout + stderr are always in the tails
  const tail = Math.max(2 * keep, SHELL_TAIL_MIN);
  const all = make?.();
  const errOnly = make?.();
  const out = shownPart(tail, all && ((l: string) => all.line(l)));
  const err = shownPart(tail, all && errOnly && ((l: string) => { all.line(l); errOnly.line(l); }));
  return {
    add: (stream: "stdout" | "stderr", text: string) => (stream === "stdout" ? out : err).add(text),
    end: () => {
      const o = out.end();
      const e = err.end();
      return {
        output: (o.text + e.text).slice(-keep),
        stderr: e.text.slice(-keep),
        truncated: o.total + e.total > keep,
        scanned: all && errOnly ? { output: all.found(), stderr: errOnly.found() } : undefined,
      };
    },
  };
}

/** One stream of what the step shows: colour codes removed, the tail kept, and the cleaned lines given to a check. */
function shownPart(tail: number, check?: (line: string) => void) {
  const strip = new AnsiStripper();
  const kept = new TailText(tail);
  const lines = check ? scanSplitter(check) : undefined;
  let total = 0;
  const take = (clean: string) => {
    total += clean.length;
    kept.add(clean);
    lines?.write(clean);
  };
  return {
    add: (text: string) => take(strip.write(text)),
    end: () => {
      take(strip.end());
      lines?.end();
      return { text: kept.text(), total };
    },
  };
}
