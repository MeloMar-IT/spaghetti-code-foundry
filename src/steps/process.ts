import { execFile, spawn, type ChildProcess, type ChildProcessWithoutNullStreams, type SpawnOptions } from "node:child_process";
import { accessSync, constants, createWriteStream, statSync } from "node:fs";
import { getPriority } from "node:os";
import { resolve as resolvePath } from "node:path";
import type { KeptContainerStep } from "../engine/state.js";
import { followContainerStep, giveStepFiles, relayTarget, takeStepFiles, RELAY_FAILED, writeStepRequest, type StepContainer, type StepFollower } from "../containers/run-steps.js";
import { DOCKER_SHARING_STOPPED } from "../containers/heartbeats.js";
import { withHeavySlot, type HeavyStepLimit } from "../containers/heavy-steps.js";
import { busyHolds } from "../ops/busy.js";
import { collected, LineSplitter, MAX_LINE, outputSink, pacedWriter, TailText } from "./output-tail.js";
import { replayKeptOutput } from "../containers/kept-steps.js";
import { ByteSplitter, RawLedger, type RawPiece, type Stream } from "./raw-ledger.js";
import { anyPidAlive, markStep, ProcessTracker, processTable, processTableAsync, signalRows, type ProcRow } from "./proc-tree.js";
import { linuxSpawnWords } from "../platform/linux-sandbox.js";
import { PeakMemory, type PeakMemoryOptions } from "./proc-memory.js";
import { pausedLine, readSlotWaits, slotClock, waitedLine, type SlotWaitWatch } from "./slot-waits.js";
import { KEY_VARS } from "../credentials/key-source.js";
import { combineRedactors, liveRedactor, makeRedactor, redactStream, requireRedaction, type Redactor } from "../credentials/redact.js";

export interface ProcessResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** Streams of which only the tail is in the result (see `keep`). Set only when something was dropped. */
  cut?: { stdout?: true; stderr?: true };
  timedOut: boolean;
  aborted: boolean;
  /** The time the process waited for a test slot (see slot-waits.ts). Set only when it waited. */
  slotWait?: { waitedMs: number; countedMs: number; capped: boolean; pausedMs?: number };
  /** A container step: Docker's file sharing stopped (#1572). */
  dockerSharing?: true;
  /** A step picked up after a restart of the server (#1467): its earlier output was read again, so when a line arrived says nothing. */
  pickedUp?: true;
}

/** Filled by runProcess whenever it settles, also when it rejects: how long the process ran and how many bytes it printed. */
export interface ProcessMeter {
  ms?: number;
  printedBytes?: number;
  /** The time that did not count against the time limit (waits for a test slot and pauses of test runs, at most the bound). */
  slotWaitMs?: number;
  /** The highest memory (RSS, KB) of the process and its children seen while it ran, over every process that filled this meter. Absent when no reading was taken. */
  peakRssKb?: number;
  /** True once a process of this meter ran in a container (the run container or `docker run`): its memory belongs to Docker and is not measured (#1433). */
  memoryUnmeasured?: true;
}

export interface ProcessOptions {
  /** A container step that is heavy (a shell step, #1571): it waits for a place before its request is written. */
  heavy?: HeavyStepLimit;
  /** The process is only the client of a container (`docker run`): its memory says nothing about the step, so it is not sampled (#1433). */
  memoryUnavailable?: boolean;
  /** For tests: how the memory of the process is read (only used with `meter`). */
  memory?: PeakMemoryOptions;
  /** Filled when the process settles (see ProcessMeter). */
  meter?: ProcessMeter;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  stdin?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  logFile: string;
  /** Called with each complete stdout line. A line longer than `maxLine` (default MAX_LINE) is skipped. */
  onLine?: (line: string) => void;
  maxLine?: number;
  /** Called once for each stdout line that was skipped for being longer than `maxLine`. */
  onSkippedLine?: () => void;
  /** The most characters of each stream kept in the result: its tail. Unset: all of it. */
  keep?: { stdout?: number; stderr?: number };
  /** Called with each redacted piece of output as it arrives. */
  onText?: (stream: "stdout" | "stderr", text: string) => void;
  /** Secrets to hide from the output. Without it the stored credentials are used (and must be readable). */
  redactor?: Redactor;
  /** Secrets of this process, hidden for its whole life even when the stored credentials change meanwhile. Used with the stored ones. */
  pinnedSecrets?: string[];
  /** Run in a process group of its own and kill the whole group when the process ends (steps that hold a credential). */
  ownGroup?: boolean;
  /** Run in a process group of its own and signal the whole group on cancel and timeout (not when the process ends). A kill waits until the group is gone. */
  groupKill?: boolean;
  /** With groupKill: how often the step's descendants are noted, so ones that left the group are stopped on cancel and time-out too (default 10 s). */
  trackEveryMs?: number;
  /** Start from nothing instead of the server's environment: only `env` is passed (a user's run, see short-env.ts). */
  cleanEnv?: boolean;
  /** Start the command inside `/usr/bin/sandbox-exec` (macOS) or `bwrap` (Linux) with this profile (a shell step of a user's run, see os-sandbox.ts). */
  sandboxProfile?: string;
  /** Where test-slot records its waits: the time limit does not count them (at most `maxExtraMs`). */
  slotWaits?: SlotWaitWatch;
  /** Start the command (and so its children) at this priority, behind `nice` and `taskpolicy` outside any sandbox. Unset or "normal": as it is. */
  priority?: RunPriority;
  /**
   * Run the command in the run container (#1451): the request is written to the container's request folder and a relay process
   * copies the output back and gives the exit code. No priority wrapper and no sandbox profile: the container holds the step.
   */
  container?: StepContainer;
  /** With `container`: called with the id of the request right after it is written (not for a kept step). */
  onContainerRequest?: (requestId: string) => void;
}

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
export const NICE = "/usr/bin/nice";
export const TASKPOLICY = "/usr/sbin/taskpolicy";
/** Linux: the disk priority of a process (util-linux). */
export const IONICE = "/usr/bin/ionice";

/** How much of the machine a run process may take (setting `governor.priority`). */
export type RunPriority = "normal" | "low" | "background";

/** What the priority wrapper needs to know of this machine; tests pass their own. */
export interface PriorityMachine {
  nice: boolean;
  taskpolicy: boolean;
  /** `ionice` works here (Linux). Absent: no. */
  ionice?: boolean;
  /** Nice value of this process. */
  current: number;
}

const PRIORITIES = {
  low: { nice: 5, qos: "utility", io: ["-c", "2", "-n", "7"] },
  background: { nice: 15, qos: "background", io: ["-c", "3"] },
} as const;

const toolTrials = new Map<string, Promise<boolean>>();

/** Whether a tool works here: a trial run, once per process. A tool that is missing, or refuses its flag, counts as not working. */
function toolWorks(tool: string, args: string[]): Promise<boolean> {
  let trial = toolTrials.get(tool);
  if (!trial) {
    trial = new Promise<boolean>((done) => {
      try {
        execFile(tool, args, { timeout: 10_000 }, (err) => done(!err)).on("error", () => done(false));
      } catch {
        done(false);
      }
    });
    toolTrials.set(tool, trial);
  }
  return trial;
}

function niceValue(): number {
  try {
    return getPriority(0);
  } catch {
    return 0;
  }
}

/** Which wrapper tools work here (trial runs without blocking the event loop, cached) and the nice value of this process. */
export async function priorityMachine(): Promise<PriorityMachine> {
  const linux = process.platform === "linux";
  const [nice, taskpolicy, ionice] = await Promise.all([
    toolWorks(NICE, ["-n", "1", "/usr/bin/true"]),
    linux ? Promise.resolve(false) : toolWorks(TASKPOLICY, ["-c", "utility", "/usr/bin/true"]),
    linux ? toolWorks(IONICE, ["-c", "3", "/usr/bin/true"]) : Promise.resolve(false),
  ]);
  return { nice, taskpolicy, ...(ionice ? { ionice } : {}), current: niceValue() };
}

/** The command words in front of the real command for this priority; none for normal or when no tool works. */
export function priorityPrefix(priority: RunPriority | undefined, machine: PriorityMachine): string[] {
  if (!priority || priority === "normal") return [];
  const want = PRIORITIES[priority];
  const prefix: string[] = [];
  if (machine.ionice) prefix.push(IONICE, ...want.io);
  // nice adds to the current value; the target is absolute and a priority is never raised
  const delta = want.nice - machine.current;
  if (machine.nice && delta > 0) prefix.push(NICE, "-n", String(delta));
  if (machine.taskpolicy) prefix.push(TASKPOLICY, "-c", want.qos);
  return prefix;
}

/**
 * What is really started: the command itself, or the command inside the given sandbox profile,
 * and with a priority behind the priority wrappers (outside the sandbox: `nice … taskpolicy … sandbox-exec … cmd`).
 */
export function spawnTarget(cmd: string, args: string[], profile?: string, priority?: RunPriority, machine?: PriorityMachine): { cmd: string; args: string[] } {
  const inner = profile === undefined ? [cmd, ...args] : (linuxSpawnWords(profile, cmd, args) ?? [SANDBOX_EXEC, "-p", profile, cmd, ...args]);
  const words = [...(machine ? priorityPrefix(priority, machine) : []), ...inner];
  return { cmd: words[0]!, args: words.slice(1) };
}

/** Where a step's process starts (#785). Only a local one exists; this is the plugin point for a remote executor later. */
export interface StepExecutor {
  readonly where: "local";
  start(target: { cmd: string; args: string[] }, o: SpawnOptions): ChildProcess;
}

/** Starts the process on this computer. Every step process starts through it. */
export const localExecutor: StepExecutor = { where: "local", start: (t, o) => spawn(t.cmd, t.args, o) };

/** Whether `cmd` can be found and executed the way spawn looks it up (a path with `/` from the cwd, else the PATH folders; no PATH means /usr/bin:/bin). */
function canStart(cmd: string, pathVar: string | undefined, cwd: string): boolean {
  const ok = (f: string) => {
    try {
      accessSync(f, constants.X_OK);
      return statSync(f).isFile();
    } catch {
      return false;
    }
  };
  if (cmd.includes("/")) return ok(resolvePath(cwd, cmd));
  return (pathVar ?? "/usr/bin:/bin").split(":").some((dir) => ok(resolvePath(cwd, dir || ".", cmd)));
}

/**
 * Variables a Claude host session (the desktop app, an IDE, another Claude Code) puts in its
 * children's environment. A Claude Code started with them believes that host manages its login
 * ("host auth refresh") and can lose its own stored login. Steps must never inherit them.
 */
const HOST_SESSION_VAR = /^(CLAUDECODE$|CLAUDE_CODE_|CLAUDE_AGENT_SDK_|CLAUDE_PID$|CLAUDE_EFFORT$|CLAUDE_PREVIEW_|ANTHROPIC_BASE_URL$)/;
const KEEP_VAR = /^(CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_USE_[A-Z]+)$/; // set on purpose by the owner

/**
 * Never passed on: the variables that name the credential key file (#1234), and a Copilot token in the server's own
 * environment — the stored token is the only source (#1661).
 */
const NEVER_INHERITED: readonly string[] = [...KEY_VARS, "COPILOT_GITHUB_TOKEN"];

export function inheritedEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(base).filter(([k]) => !NEVER_INHERITED.includes(k)));
  if (!base.CLAUDECODE && !base.CLAUDE_CODE_HOST_SESSION_ID && !base.CLAUDE_CODE_ENTRYPOINT) return env;
  return Object.fromEntries(Object.entries(env).filter(([k]) => !HOST_SESSION_VAR.test(k) || KEEP_VAR.test(k)));
}

/** process.env (without a Claude host session's variables) + overrides; an override of `undefined` removes the variable. */
function mergeEnv(overrides: NodeJS.ProcessEnv = {}, clean = false): NodeJS.ProcessEnv {
  const env = { ...(clean ? {} : inheritedEnv()), ...overrides };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  return env;
}

/** Process groups of running steps that must not outlive this process (see runProcess, `groupKill`). */
const liveGroups = new Map<number, ProcessTracker | undefined>();
let exitHook = false;

/**
 * SIGKILL to every live process group of a step; returns how many. Runs when this process exits (a Ctrl+C no longer reaches a detached group).
 * The processes a step's tracker knows that left the group (the command of a test-slot runs in a group of its own, and may be
 * stopped by a pause) are killed too: nothing is left to continue them.
 */
export function killLiveGroups(): number {
  let n = 0;
  for (const [pid, tracker] of liveGroups) {
    let extra: ProcRow[] = [];
    try {
      extra = tracker?.toStop() ?? [];
    } catch {
      // keep going with the group
    }
    try {
      process.kill(-pid, "SIGKILL");
      n++;
    } catch {
      // already gone
    }
    if (extra.length) signalRows(extra, "SIGKILL");
  }
  liveGroups.clear();
  return n;
}

function ensureExitHook(): void {
  if (exitHook) return;
  exitHook = true;
  process.on("exit", killLiveGroups);
}

/** Keep a process group in the list killed when this process exits (see killLiveGroups); returns the release. */
export function holdLiveGroup(pid: number): () => void {
  liveGroups.set(pid, undefined);
  ensureExitHook();
  return () => void liveGroups.delete(pid);
}

const groupAlive = (pid: number): boolean => {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** SIGTERM and SIGCONT to the group, SIGKILL after `graceMs`; resolves when the group is gone (at most 1 s after the SIGKILL). */
export async function stopGroup(pid: number, graceMs = 5000): Promise<void> {
  const signal = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pid, sig);
    } catch {
      // already gone
    }
  };
  const began = Date.now();
  signal("SIGTERM");
  signal("SIGCONT");
  let hard = 0;
  while (groupAlive(pid)) {
    const now = Date.now();
    if (!hard && now - began >= graceMs) {
      signal("SIGKILL");
      hard = now + 1000;
    }
    if (hard && now > hard) break;
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** The priority wrapper could not be started at all (the real command never ran), so the command may be started without it. */
class WrapperStartError extends Error {}

/** The priority a process starts at: busy mode ("I'm using this machine") makes every run process background. A process without a priority (the server's own) stays as it is. */
export function busyPriority(p: RunPriority | undefined, busy: boolean): RunPriority | undefined {
  if (p === undefined) return undefined;
  return busy ? "background" : p;
}

/**
 * The kept step of an earlier process, if this call picks one up. The record is taken only once its output can be redacted: when the
 * stored credentials cannot be read this throws, and the record stays for the next resume (#1618).
 */
export function takeKeptStep(opts: Pick<ProcessOptions, "container" | "redactor">, ready: () => unknown = requireRedaction): KeptContainerStep | undefined {
  const restart = opts.container?.restart;
  if (!restart) return undefined;
  if (!opts.redactor) ready();
  return restart.take();
}

/** Spawn a process, tee stdout/stderr into a log file, and collect output. While busy mode holds, a process with a priority starts at background. */
export async function runProcess(cmd: string, args: string[], given: ProcessOptions): Promise<ProcessResult> {
  if (given.container) {
    const opts: ProcessOptions = { ...given, priority: undefined, sandboxProfile: undefined };
    // a step that went on through a restart of the server (#1467) is taken here: it already runs and does not wait for a place
    const kept = takeKeptStep(opts);
    if (!opts.heavy) return startProcess(cmd, args, opts, undefined, kept);
    return withHeavySlot(
      opts.heavy,
      { logFile: opts.logFile, signal: opts.signal, running: kept !== undefined },
      () => startProcess(cmd, args, opts, undefined, kept),
      () => cancelledBeforeStart(opts),
    );
  }
  const priority = busyPriority(given.priority, busyHolds());
  const opts: ProcessOptions = priority === given.priority ? given : { ...given, priority };
  let machine: PriorityMachine | undefined;
  // A program that cannot be found starts unwrapped, so it fails as it always did (the wrapper would exit 127 instead).
  if (opts.priority && opts.priority !== "normal" && canStart(cmd, mergeEnv(opts.env, opts.cleanEnv).PATH, opts.cwd)) machine = await priorityMachine();
  try {
    return await startProcess(cmd, args, opts, machine);
  } catch (e) {
    if (e instanceof WrapperStartError) return startProcess(cmd, args, opts, undefined); // the sandbox stays; nothing of the command ran yet
    throw e;
  }
}

/** The result of a container step that was cancelled while it waited for a place: nothing of it ran. */
function cancelledBeforeStart(opts: ProcessOptions): ProcessResult {
  if (opts.meter) {
    opts.meter.ms = 0;
    opts.meter.printedBytes = 0;
    opts.meter.slotWaitMs = undefined;
    opts.meter.memoryUnmeasured = true;
  }
  return { exitCode: null, stdout: "", stderr: "", timedOut: false, aborted: true };
}

function startProcess(cmd: string, args: string[], opts: ProcessOptions, machine: PriorityMachine | undefined, keptStep?: KeptContainerStep): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    if (opts.meter) {
      opts.meter.ms = undefined;
      opts.meter.printedBytes = undefined;
      opts.meter.slotWaitMs = undefined;
      if (opts.container || opts.memoryUnavailable) opts.meter.memoryUnmeasured = true;
    }
    // fail before anything starts when the stored credentials cannot be read
    let current: () => Redactor;
    try {
      if (opts.redactor) {
        const fixed = opts.redactor;
        current = () => fixed;
      } else {
        requireRedaction();
        const pinned = opts.pinnedSecrets?.length ? makeRedactor(opts.pinnedSecrets) : undefined;
        current = pinned ? () => combineRedactors(liveRedactor(), pinned) : liveRedactor;
      }
    } catch (e) {
      return reject(e);
    }
    // a step in the run container: its request is written first; a request that cannot be written fails the step
    let relay: { cmd: string; args: string[] } | undefined;
    let stepId: string | undefined;
    // a step that went on through a restart of the server (#1467): no new request, the relay starts where the old one stopped
    const kept: KeptContainerStep | undefined = keptStep;
    if (opts.container) {
      try {
        // a step that is still running keeps what it has written
        if (!kept) giveStepFiles(opts.container);
        stepId = kept ? kept.requestId : writeStepRequest(opts.container, { cmd, args, cwd: opts.cwd, env: opts.env ?? {}, stdin: opts.stdin ?? "" });
        relay = relayTarget(opts.container, stepId, kept);
        if (!kept) opts.onContainerRequest?.(stepId);
      } catch (e) {
        return reject(e);
      }
    }
    const log = createWriteStream(opts.logFile, { flags: "a" });
    if (kept) log.write("↻ this step went on through a restart of the server; its earlier output is in the log of the interrupted attempt\n");
    let logError: NodeJS.ErrnoException | undefined;
    const grouped = Boolean(opts.ownGroup || opts.groupKill);
    const wrapped = Boolean(machine && priorityPrefix(opts.priority, machine).length);
    const target = relay ?? spawnTarget(cmd, args, opts.sandboxProfile, opts.priority, machine);
    // the relay waits for the runner in the container to end a step that was asked to stop (up to 8 s), so it is not killed before
    const graceMs = opts.container ? 9000 : 5000;
    // stdio is "pipe" for all three, so the streams exist
    const child = localExecutor.start(target, {
      cwd: opts.cwd,
      env: opts.container ? {} : mergeEnv(opts.env, opts.cleanEnv),
      stdio: ["pipe", "pipe", "pipe"],
      ...(grouped ? { detached: true } : {}),
    }) as ChildProcessWithoutNullStreams;
    // the exit code of a container step is Docker's, told by the container service; the relay only copies the output (#1466)
    const follow: StepFollower | undefined = opts.container && stepId ? followContainerStep(opts.container, stepId, { attached: kept !== undefined }) : undefined;
    let followFailed = false;
    void follow?.done.then((o) => {
      if (!o.failed) return;
      // the relay waits for an end marker that cannot be written: it is stopped now, and the step fails (the step itself is over)
      followFailed = true;
      child.kill("SIGKILL");
    });
    const unmark = child.pid ? markStep(opts.logFile, child.pid) : () => {};
    const tracker = opts.groupKill && child.pid ? new ProcessTracker(child.pid, { everyMs: opts.trackEveryMs ?? 10_000 }) : undefined;
    if (grouped && child.pid) {
      liveGroups.set(child.pid, tracker);
      ensureExitHook();
    }
    tracker?.start();
    const memory = opts.meter && child.pid && !opts.container && !opts.memoryUnavailable ? new PeakMemory(child.pid, opts.memory) : undefined;
    memory?.start();
    const began = Date.now();
    let printed = 0;
    const measure = () => {
      if (opts.meter) {
        opts.meter.ms = Date.now() - began;
        opts.meter.printedBytes = printed;
        if (memory?.peakKb !== undefined) opts.meter.peakRssKb = Math.max(opts.meter.peakRssKb ?? 0, memory.peakKb);
      }
    };
    // a signal to the child, or to its whole group when it has one
    const signalTree = (sig: NodeJS.Signals) => {
      try {
        if (grouped && child.pid) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        // already gone
      }
    };
    if (opts.ownGroup) child.on("exit", () => signalTree("SIGKILL")); // background children must not outlive the step

    const [stdout, stderr] = [new TailText(opts.keep?.stdout ?? Infinity), new TailText(opts.keep?.stderr ?? Infinity)];
    const logPace = pacedWriter(log, [child.stdout, child.stderr]);
    const lines = opts.onLine ? new LineSplitter((l) => void (l.trim() && opts.onLine!(l)), opts.maxLine ?? MAX_LINE, undefined, opts.onSkippedLine) : undefined;
    let timedOut = false;
    let aborted = false;
    // the raw bytes of each stream that are in the log (#1467), and the splitters that cut each stream into characters
    const ledger = new RawLedger({ stdout: kept?.stdoutBytes ?? 0, stderr: kept?.stderrBytes ?? 0 });
    const splitters: Record<Stream, ByteSplitter> = { stdout: new ByteSplitter(), stderr: new ByteSplitter() };

    let killedAt = 0;
    let killTimer: NodeJS.Timeout | undefined;
    // Processes of the step that left its group, read at the first kill (see proc-tree.ts).
    let extra: ProcRow[] = [];
    let extraDone = false; // the extra rows were validated and SIGKILLed
    let extraBusy = false; // a table read for them is running
    // SIGKILL to the extra rows, once a fresh table confirms them. A failed read is retried on the next call.
    const killExtra = () => {
      if (extraDone || extraBusy || !extra.length) return;
      extraBusy = true;
      const rows = extra;
      void processTableAsync(1000).then((t) => {
        extraBusy = false;
        if (!t) return;
        signalRows(rows, "SIGKILL", t);
        extraDone = true;
      });
    };
    const hardKill = () => {
      signalTree("SIGKILL");
      killExtra();
    };
    const kill = () => {
      const first = !killedAt;
      killedAt ||= Date.now();
      logPace.release(); // a paused stream would never end, and the step would never close
      follow?.stop(); // the container service ends the step in its container; the relay waits for it
      if (!killTimer) {
        killTimer = setTimeout(hardKill, graceMs);
        if (!grouped) killTimer.unref(); // a group is waited for, so its timer must stay
      }
      // before the group goes: the children that left it still point to their parents
      if (first && tracker) extra = tracker.toStop();
      // SIGCONT follows every SIGTERM: a test run paused by the load governor is stopped (SIGSTOP) and would never see it
      signalTree("SIGTERM");
      signalTree("SIGCONT");
      // validated against a fresh table; when that read fails, the SIGKILL path retries it
      if (first && extra.length) {
        const t = processTable(2000);
        if (t) {
          signalRows(extra, "SIGTERM", t);
          signalRows(extra, "SIGCONT", t);
        }
      }
    };
    // After a kill, the step is not over until nothing of its group runs: SIGKILL at 5 s, and at most 1 s more.
    const groupGone = async () => {
      const pid = child.pid;
      if (!pid) return;
      let hard = 0;
      while (groupAlive(pid) || anyPidAlive(extra)) {
        const now = Date.now();
        if (!hard && now - killedAt >= graceMs) {
          signalTree("SIGKILL");
          hard = now + 1000;
        }
        if (hard) killExtra();
        if (hard && now > hard) break;
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    // The server restarts (#1467): a container step is left running. The log is flushed, the text the filter still holds is dropped
    // (it is not in the log), and the run records the bytes that are: the next relay starts right after them. "detaching": output that
    // arrives meanwhile waits.
    let phase: "run" | "detaching" | "detached" = "run";
    const waiting: (() => void)[] = [];
    const resumeFeed = () => {
      phase = "run";
      for (const w of waiting.splice(0)) w();
    };
    const detach = () => {
      const restart = opts.container?.restart;
      const requestId = stepId;
      if (!restart || !requestId || !follow) return false;
      phase = "detaching";
      logPace.release();
      // an empty write is done when everything before it is in the file; no text is fed meanwhile (output waits), so the counts are final
      log.write("", () => {
        if (phase !== "detaching") return; // the step ended meanwhile
        if (killedAt) return resumeFeed(); // it was stopped for another reason
        if (restart.kept({ requestId, stdoutBytes: ledger.committed.stdout, stderrBytes: ledger.committed.stderr })) {
          phase = "detached";
          follow.detach();
          signalTree("SIGKILL"); // not SIGTERM: the relay would then write the cancel file
        } else {
          resumeFeed();
          kill(); // the run could not be saved: the step is stopped as it was before
        }
      });
      return true;
    };
    const onAbort = () => {
      aborted = true;
      if (phase === "run" && !killedAt && !logError && opts.container?.restart?.keeps(opts.signal?.reason) && detach()) return;
      kill();
    };
    // A log that cannot be written (a folder that is gone, a full disk) fails the step: the transcript would be missing or cut.
    // The child is stopped, and the promise is rejected once it has exited.
    log.on("error", (err: NodeJS.ErrnoException) => {
      if (logError) return;
      logError = err;
      kill();
    });
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });

    // The limit is looked at when it is reached: time spent waiting for a test slot moves it back (never past the bound).
    const clockNow = (limitMs: number) => {
      const watch = opts.slotWaits!;
      const now = Date.now();
      return slotClock(readSlotWaits(watch.dir, now), { began, limitMs, maxExtraMs: watch.maxExtraMs, now });
    };
    let timer: NodeJS.Timeout | undefined;
    const atDeadline = () => {
      if (killedAt) return;
      const next = opts.slotWaits ? clockNow(opts.timeoutMs!).nextCheckMs : 0;
      if (next > 0) {
        timer = setTimeout(atDeadline, next);
        return;
      }
      timedOut = true;
      kill();
    };
    if (opts.timeoutMs) timer = setTimeout(atDeadline, opts.timeoutMs);

    // One filter for the combined log: halves of a secret that arrive on stdout and stderr must not join unseen.
    const logFilter = redactStream(logPace.write, current);
    const outFilter = redactStream(outputSink("stdout", stdout, opts.onText, lines), current);
    const errFilter = redactStream(outputSink("stderr", stderr, opts.onText), current);
    const feed = (name: Stream, piece: RawPiece) => {
      if (piece.text === "" && piece.raw === 0) return;
      ledger.add(name, piece);
      logFilter.write(piece.text);
      ledger.sync(logFilter.held()); // what the log filter released is in the log now
      (name === "stdout" ? outFilter : errFilter).write(piece.text);
    };
    const onData = (name: Stream, buf: Buffer): void => {
      if (phase === "detaching") return void waiting.push(() => onData(name, buf));
      if (phase === "detached") return; // not in the log, not counted: the next relay reads it again
      printed += buf.length;
      feed(name, splitters[name].push(buf));
    };
    // The output the log has already (#1467): the parsers and collectors of this step (the result of a model, the text a check scans) get
    // it again, so the step ends with the same result as one that was never interrupted. It is not logged again and not counted.
    if (kept && opts.container) {
      for (const name of ["stdout", "stderr"] as const) {
        const splitter = new ByteSplitter();
        const sink = name === "stdout" ? outFilter : errFilter;
        const bytes = name === "stdout" ? kept.stdoutBytes : kept.stderrBytes;
        const ok = replayKeptOutput(opts.container.resultsDir, kept.requestId, name, bytes, (chunk) => sink.write(splitter.push(chunk).text));
        sink.write(splitter.end().text);
        if (!ok) log.write(`! the earlier ${name} of this step could not be read again; the result of the step may miss it\n`);
      }
    }
    child.stdout.on("data", (buf: Buffer) => onData("stdout", buf));
    child.stderr.on("data", (buf: Buffer) => onData("stderr", buf));

    const cleanup = () => {
      clearTimeout(timer);
      tracker?.stop();
      memory?.stop();
      opts.signal?.removeEventListener("abort", onAbort);
    };
    child.on("error", (err) => {
      follow?.stop();
      void follow?.result(RELAY_FAILED);
      if (child.pid) liveGroups.delete(child.pid);
      unmark();
      cleanup();
      measure();
      log.end();
      if (wrapped && !child.pid) return reject(new WrapperStartError(err.message));
      reject(new Error(`failed to start "${cmd}": ${err.message}`));
    });
    let dockerSharing = false;
    child.on("close", (code) => {
      cleanup();
      if (phase === "detaching") resumeFeed(); // the step ended by itself while the log was flushed
      if (phase === "detached") return settleDetached();
      const finish = (exit: number | null, failure?: string) => {
        if (grouped && child.pid && killedAt) void groupGone().then(() => settle(exit, failure));
        else settle(exit, failure);
      };
      if (!follow) return finish(code);
      // the relay copied everything (0): the exit code is the one Docker reported; any other relay result stands
      void follow.result(followFailed ? RELAY_FAILED : code, opts.signal).then((o) => {
        dockerSharing = o.sharing === true;
        // the step is over: what it kept in the run folder comes back before anyone reads it (#1522)
        try {
          takeStepFiles(opts.container!);
        } catch (e) {
          // the step ends the way every step ends (unmark, kill timer, log), and the log says why it fails (#1897)
          return finish(RELAY_FAILED, `the files of the step could not be read back (${(e as NodeJS.ErrnoException).code ?? "error"})`);
        }
        finish(o.failed ? RELAY_FAILED : o.code);
      });
    });
    // The relay was killed and the run holds the step's record. The filters are not ended: the held part of a line is neither written nor saved.
    const settleDetached = () => {
      clearTimeout(killTimer);
      unmark();
      if (child.pid) liveGroups.delete(child.pid);
      measure();
      log.end((err?: Error | null) => {
        if (err || logError) return reject(new Error(`could not write the log file (${(err as NodeJS.ErrnoException | null | undefined)?.code ?? logError?.code ?? "error"})`));
        resolve({ exitCode: null, ...collected(stdout, stderr), timedOut: false, aborted: true });
      });
    };
    const settle = (code: number | null, failure?: string) => {
      clearTimeout(killTimer);
      unmark();
      if (child.pid) liveGroups.delete(child.pid);
      feed("stdout", splitters.stdout.end());
      feed("stderr", splitters.stderr.end());
      outFilter.end();
      errFilter.end();
      logFilter.end();
      lines?.end();
      measure();
      let slotWait: ProcessResult["slotWait"];
      if (opts.slotWaits) {
        const c = clockNow(Infinity);
        if (c.waitedMs > 0) {
          // `waitedMs` of the result is the wait for a slot only; the pause is told apart
          const slotOnly = c.waitedMs - c.pausedMs;
          slotWait = { waitedMs: slotOnly, countedMs: c.countedMs, capped: c.waitedMs > opts.slotWaits.maxExtraMs, ...(c.pausedMs > 0 ? { pausedMs: c.pausedMs } : {}) };
          if (opts.meter) opts.meter.slotWaitMs = c.countedMs;
          if (!logError) {
            if (slotOnly > 0) log.write(`${waitedLine(slotOnly)}\n`);
            if (c.pausedMs > 0) log.write(`${pausedLine(c.pausedMs)}\n`);
          }
        }
      }
      if (dockerSharing && !logError) log.write(`! ${DOCKER_SHARING_STOPPED}\n`);
      if (failure && !logError) log.write(`! ${failure}\n`);
      if (logError) {
        log.end();
        return reject(new Error(failure ?? `could not write the log file (${logError.code ?? "error"})`));
      }
      log.end((err?: Error | null) => {
        if (failure) return reject(new Error(failure));
        if (err || logError) return reject(new Error(`could not write the log file (${(err as NodeJS.ErrnoException | null | undefined)?.code ?? logError?.code ?? "error"})`));
        resolve({ exitCode: code, ...collected(stdout, stderr), timedOut, aborted, ...(slotWait ? { slotWait } : {}), ...(dockerSharing ? { dockerSharing: true as const } : {}), ...(kept ? { pickedUp: true as const } : {}) });
      });
    };

    child.stdin.on("error", () => {}); // process may exit before reading stdin
    child.stdin.end(opts.container ? "" : (opts.stdin ?? "")); // the input of a container step is in its request file
  });
}
