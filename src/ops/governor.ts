import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, cpus } from "node:os";
import { join } from "node:path";
import { setCap } from "./caps.js";
import { localDay } from "./digest.js";
import { loadPerCore } from "./load.js";
import { readBack } from "./read-back.js";
import { linuxSample } from "../platform/linux-sample.js";

export { loadPerCore };

/** What the governor measures each minute. */
export interface Sample {
  /** Load average over 1, 5 and 15 minutes, divided by the number of cores. */
  load1: number;
  load5: number;
  load15: number;
  /** macOS memory pressure: 1 normal, 2 warning, 4 critical. 1 where it cannot be read. */
  pressure: number;
  /** What the usage check measured (part 4). Absent: no figures, and the rules of part 3 apply. */
  measured?: Measured;
  /** Cores of the machine. Absent: no worker number is decided */
  cores?: number;
  /** CPU time counters at this check. Absent: could not be read. */
  cpu?: CpuTimes;
  /** Swap in use (MB). Absent: could not be read (not macOS). */
  swapMb?: number;
  /** Why the machine is throttled. Absent: it is not, or this could not be read. */
  throttled?: string;
  /** The figures this system cannot measure ("memory pressure", "swap", "thermal state"). Reports say so instead of showing a zero. Absent: all are measured. */
  unmeasured?: string[];
}

/** What a report says of the figures a system cannot measure; undefined when all are measured. */
export const unmeasuredLine = (list: unknown): string | undefined => {
  const names = Array.isArray(list) ? list.filter((x): x is string => typeof x === "string" && /^[a-z ]{1,30}$/.test(x)) : [];
  return names.length ? `${names.join(", ")}: not measured on this system` : undefined;
};

/** The figures only macOS measures; where `macProbes` is off and nothing else reads them, they are unmeasured. */
export const MAC_ONLY_FIGURES = ["memory pressure", "swap", "thermal state"];

/** CPU time of all cores since boot (ms, summed over cores): idle, and all states together. */
export interface CpuTimes { idle: number; total: number }

/** The figures the target is worked out from. */
export interface Measured {
  /** Cores of the machine. */
  cores: number;
  /** Cores other programs use now. */
  other: number;
  /** Cores one run uses (see `coresPerRun`). */
  perRun: number;
}

export interface GovernorState {
  /** Runs allowed at once now; undefined: no cap (the configured number applies). */
  runs?: number;
  /** Why the cap on runs went down, as of its last step down; it stays through steps up while the cap holds. Absent: not known. */
  runsWhy?: string;
  tests?: number;
  /** Workers per test run now; undefined: no limit. */
  workers?: number;
  /** Checks in a row in which the machine was calm. */
  calm: number;
  /** Checks in a row in which the 1-minute load was above `high`. Absent: 0. */
  hot?: number;
  /** Checks in a row in which the 1-minute load was above `testsHigh`. Absent: 0. */
  severe?: number;
  /** When test runs beyond the first were paused (ISO time); absent: none is paused. */
  paused?: string;
  /** Checks in a row in which the cap was above the runs that fit (with a measurement). Absent: 0. */
  over?: number;
  /** When the cap on runs last moved (ISO time). Kept only while a pause after a change can still hold. */
  changedAt?: string;
  /** When the cap on runs went down in the last hour (ISO times). */
  downs?: string[];
  /** When this was decided. A state older than the hold time says nothing about the machine now. */
  at?: string;
  /** The CPU counters of the previous check. */
  cpu?: CpuTimes;
  /** The swap in use at the previous check (MB). */
  swapMb?: number;
  /** Checks in a row in which the machine was throttled or its swap grew. Absent: 0. */
  strain?: number;
}

export interface Settings {
  /** Load per core above which the cap may go one down. */
  high: number;
  /** Load per core at or below which the machine counts as calm. */
  low: number;
  /** Load per core above which only one test run may work at a time. This is an emergency: it acts at once. */
  testsHigh: number;
  /** Calm checks in a row before the cap goes one up. */
  calmChecks: number;
  /** The cap never goes below this (0 is allowed: nothing new starts); not set: half of the configured number (at least 2). Above the configured number it counts as that number. */
  floor?: number;
  /** Checks in a row with the 1-minute load above `high` before the cap goes down (a spike is shorter). */
  hotChecks: number;
  /** Minutes after the cap moved before it may go up; one more period for each step down in the last hour. */
  settleMinutes: number;
  /** Minutes after the cap moved before it may go further down. */
  downPauseMinutes: number;
  /** Cores kept free for other programs when the runs that fit are worked out. */
  reserveCores: number;
  /** Share of all cores busy at or above which a high load counts (and a calm count stops). */
  cpuHigh: number;
  /** Share of all cores busy at or below which a load in the band counts as calm. */
  cpuLow: number;
  /** Growth of swap since the last check (MB) above which the machine counts as swapping. */
  swapGrowMb: number;
}

/** The file in the slots folder that tells tools/test-slot to pause the test runs beyond the first. */
export const PAUSE_FILE = "pause";

export const DEFAULTS: Settings = { cpuHigh: 0.8, cpuLow: 0.5, swapGrowMb: 64, high: 2.5, low: 1.2, testsHigh: 4, calmChecks: 5, hotChecks: 3, settleMinutes: 10, downPauseMinutes: 3, reserveCores: 2 };

/** With a measurement the cap goes down only when its runs use more than the free cores by this much (a figure that wobbles moves nothing). */
export const SLACK_CORES = 0.5;

/** Workers for a test run on a busy machine: half of vitest's default (half the cores), at least 2. */
export const testWorkers = (cores: number): number => Math.max(2, Math.floor(cores / 4));

/** CPU counters summed over cores; undefined for an empty list or figures that are not numbers. */
export function cpuTimes(list: { times: { user: number; nice: number; sys: number; idle: number; irq: number } }[]): CpuTimes | undefined {
  let idle = 0;
  let total = 0;
  for (const c of list) {
    idle += c.times.idle;
    total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
  }
  return list.length && Number.isFinite(idle) && Number.isFinite(total) ? { idle, total } : undefined;
}

/** Share of CPU time that was not idle between two readings; undefined without a previous reading or when the counters did not move forward. */
export function cpuBusy(prev: CpuTimes | undefined, now: CpuTimes | undefined): number | undefined {
  if (!prev || !now) return undefined;
  const dt = now.total - prev.total;
  const di = now.idle - prev.idle;
  return dt > 0 && di >= 0 && di <= dt ? 1 - di / dt : undefined;
}

/** Swap in use (MB) from `sysctl -n vm.swapusage`; undefined when the text is not understood. */
export function parseSwap(text: string): number | undefined {
  const m = /used\s*=\s*([\d.]+)\s*([KMG])/i.exec(text);
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return undefined;
  const unit = m[2]!.toUpperCase();
  return unit === "K" ? n / 1024 : unit === "G" ? n * 1024 : n;
}

export interface Therm { speedLimit: number; warning: number }

/** The thermal state from `pmset -g therm`; undefined when the text is not understood. */
export function parseTherm(text: string): Therm | undefined {
  const limits = [...text.matchAll(/CPU_(?:Speed|Scheduler)_Limit\s*=\s*(\d+)/g)].map((m) => Number(m[1]));
  const warnings = [...text.matchAll(/(?:thermal|performance) warning level[^\d\n]*(\d+)/gi)].map((m) => Number(m[1]));
  const none = /No (?:thermal|performance) warning level has been recorded/i.test(text);
  if (!limits.length && !warnings.length && !none) return undefined;
  return { speedLimit: Math.min(100, ...limits), warning: Math.max(0, ...warnings) };
}

/** Why the machine counts as throttled; undefined when it does not. */
export function throttleReason(t: Therm | undefined): string | undefined {
  if (!t) return undefined;
  if (t.speedLimit < 100) return `throttled: CPU speed limit ${t.speedLimit}%`;
  return t.warning > 0 ? `throttled: thermal warning level ${t.warning}` : undefined;
}

export const freeCores = (m: Measured, reserve: number) => Math.max(0, m.cores - m.other - reserve);

/** Runs that fit next to the other programs: free cores (cores − other programs − reserve) divided by what one run uses, rounded down. */
export function runsFit(m: Measured, reserve: number): number {
  return Math.max(0, Math.floor(freeCores(m, reserve) / m.perRun));
}

export const fitsText = (n: number): string => `${n} run${n === 1 ? " fits" : "s fit"}`;

/** How long a step down makes the next step up wait longer. */
export const DOWN_WINDOW_MS = 60 * 60_000;

/** The readable step-down times of the last hour. */
function recentDowns(list: unknown, t: number): string[] {
  if (!Array.isArray(list)) return [];
  return list.filter((d): d is string => {
    const at = typeof d === "string" ? Date.parse(d) : Number.NaN;
    return at <= t && t - at < DOWN_WINDOW_MS;
  });
}

export interface Decision { state: GovernorState; change?: string }

/**
 * One step at a time. With a measurement (`s.measured`) the cap moves towards the runs that fit (`runsFit`): one run
 * fewer when it is above that number (and its runs use more than the free cores plus `SLACK_CORES`) for `hotChecks`
 * checks in a row, one more when it is below and the machine has been calm for `calmChecks` checks; the load alone does
 * not lower it then. Without a measurement: sustained load (5-minute load above `high`, or the 1-minute load above `high` for
 * `hotChecks` checks in a row): one run fewer (running work is never stopped, only new starts wait). A spike of
 * a minute or two moves nothing. An emergency (memory pressure critical, 1-minute load above `testsHigh`) acts at
 * once. After the cap moved there is no step down for `downPauseMinutes` and no step up for `settleMinutes`,
 * except for an emergency. Calm for a while: one run more, until the configured number is back and the cap goes
 * away. The 1- and 5-minute load must be at or below `low` for that; in between (load between `low` and `high`) the
 * cap never goes up. The last step back to the configured number also needs the 15-minute load below `low`. The
 * wait before a step up is `settleMinutes` plus one more period for each step down in the last hour. Memory pressure "warning" alone is no reason
 * to go down (macOS reports it for hours on a full but idle machine). Very high load: one test run at a time,
 * because tests are what loads the machine most. The cap goes down to the floor (`set.floor`, which may be 0: then
 * nothing new starts until the machine is calmer; not set: half of the configured number, at least 2). `now` is the time of the check.
 * Test workers: while the machine is loaded (1- or 5-minute load above `high`, or an emergency) each test run gets
 * `testWorkers(cores)` workers; the number stays while the load is between `low` and `high` and goes when the 1- and
 * 5-minute load are both at or below `low`. Without the cores (`s.cores`) none is decided.
 * Test runs beyond the first are paused (`state.paused`) when memory pressure is critical, or when the 1-minute load is above
 * `testsHigh` for `hotChecks` checks in a row. The pause ends when the pressure is not critical and the load is at or below
 * `high`; while it holds, only one test run may work at a time.
 */
export function decide(prev: GovernorState, s: Sample, configured: number, now: Date, set: Settings = DEFAULTS): Decision {
  const floor = Math.min(configured, set.floor ?? Math.max(2, Math.ceil(configured / 2)));
  // a stored cap above the configured number is no cap: the number was lowered in the settings meanwhile.
  // Below the floor is none either: the floor was raised meanwhile (silent, like the clamp above).
  const have = Math.max(floor, Math.min(prev.runs ?? configured, configured));
  const critical = s.pressure >= 4;
  const busy = cpuBusy(prev.cpu, s.cpu);
  const cpuAgrees = busy === undefined || busy >= set.cpuHigh;
  const cpuIdle = busy !== undefined && busy <= set.cpuLow;
  const cpuSaturated = busy !== undefined && busy >= set.cpuHigh;
  const high1 = s.load1 > set.high && cpuAgrees;
  const high5 = s.load5 > set.high && cpuAgrees;
  const loadEmergency = s.load1 > set.testsHigh && cpuAgrees;
  const emergency = critical || loadEmergency;
  const grew = s.swapMb !== undefined && prev.swapMb !== undefined ? s.swapMb - prev.swapMb : undefined;
  const strainWhy = s.throttled ?? (grew !== undefined && grew > set.swapGrowMb ? `swapping: swap grew by ${Math.round(grew)} MB` : undefined);
  const strain = strainWhy ? (prev.strain ?? 0) + 1 : 0;
  const strainDown = strain >= set.hotChecks;
  const cpuText = busy !== undefined ? `, CPU ${Math.round(busy * 100)}% busy` : "";
  const m = s.measured;
  const fit = m ? runsFit(m, set.reserveCores) : undefined;
  // with no free cores at all the slack does not apply: a run of any size is then over the target
  const overFree = m ? freeCores(m, set.reserveCores) : 0;
  const over = m && have > fit! && (overFree === 0 || have * m.perRun > overFree + SLACK_CORES) ? (prev.over ?? 0) + 1 : 0;
  const hot = high1 ? (prev.hot ?? 0) + 1 : 0;
  const sustained = high5 || hot >= set.hotChecks;
  const loaded = emergency || high1 || high5 || strain > 0;
  const changed = Date.parse(prev.changedAt ?? "");
  const t = now.getTime();
  let downs = recentDowns(prev.downs, t);
  const upWait = set.settleMinutes * 60_000 * (1 + downs.length);
  // no time, an unreadable time or one in the future (the clock moved back): no pause
  const age = Number.isFinite(changed) && changed <= t ? t - changed : Infinity;
  const severe = loadEmergency ? (prev.severe ?? 0) + 1 : 0;
  const calmer = !critical && !high1;
  const wasPaused = Boolean(prev.paused);
  const paused = prev.paused ? (calmer ? undefined : prev.paused) : critical || severe >= set.hotChecks ? now.toISOString() : undefined;
  const tests = emergency || paused ? 1 : undefined;
  const baseWhy = critical ? "memory pressure critical" : loadEmergency ? `load ${s.load1.toFixed(1)} per core${cpuText}` : fit !== undefined ? fitsText(fit) : high5 ? `load ${s.load5.toFixed(1)} per core over 5 minutes${cpuText}` : hot ? `load ${s.load1.toFixed(1)} per core for ${hot} checks${cpuText}` : strainWhy ?? "";
  // throttling and swap are named next to any other reason that applies
  const why = strainDown && strainWhy && baseWhy !== strainWhy ? (baseWhy ? `${baseWhy}, ${strainWhy}` : strainWhy) : baseWhy;
  const notes: string[] = [];
  let runs = have;
  let runsWhy = prev.runsWhy;
  let calm = 0;
  let moved = false;
  const wantDown = (m ? over >= set.hotChecks : sustained) || strainDown;
  if (have > floor && (emergency || (wantDown && age >= set.downPauseMinutes * 60_000))) {
    runs = have - 1;
    runsWhy = why;
    moved = true;
    downs = [...downs, now.toISOString()];
    notes.push(`runs at once ${have} → ${runs} (${why})`);
  } else if (!loaded) {
    const quiet = calmLoad(s, set) || (cpuIdle && s.load1 <= set.high && s.load5 <= set.high);
    calm = quiet && !cpuSaturated && (fit === undefined || fit > have) ? prev.calm + 1 : 0;
    if (calm >= set.calmChecks) {
      if (have >= configured) calm = 0;
      else if (age >= upWait && (have + 1 < configured || s.load15 < set.low || (cpuIdle && s.load15 <= set.high))) {
        runs = have + 1;
        moved = true;
        notes.push(`runs at once ${have} → ${runs} (calm: load ${s.load5.toFixed(1)} per core${cpuText})`);
        calm = 0;
      }
      // held by the wait or the 15-minute load: the count goes on, and the step comes when they are over
    }
  }
  const cores = s.cores;
  const workers = cores === undefined ? undefined : loaded ? testWorkers(cores) : s.load1 <= set.low && s.load5 <= set.low ? undefined : prev.workers;
  if (workers !== prev.workers) notes.push(workers ? `test workers → ${workers} (${critical ? "memory pressure critical" : strainWhy && !high1 && !high5 ? strainWhy : `load ${Math.max(s.load1, s.load5).toFixed(1)} per core${cpuText}`})` : "test workers: back to normal");
  if (tests !== prev.tests) notes.push(tests ? `test runs at once → 1 (${critical ? "memory pressure critical" : `load ${s.load1.toFixed(1)} per core${cpuText}`})` : "test runs at once: back to normal");
  if (paused && !wasPaused) notes.push(`test runs beyond the first paused (${critical ? "memory pressure critical" : `load ${s.load1.toFixed(1)} per core for ${severe} checks${cpuText}`})`);
  if (!paused && wasPaused) notes.push(`paused test runs go on (load ${s.load1.toFixed(1)} per core)`);
  const keep = Number.isFinite(changed) && age < Math.max(upWait, set.downPauseMinutes * 60_000) ? changed : undefined;
  const stamp = moved ? t : keep;
  const state: GovernorState = {
    calm,
    ...(downs.length ? { downs } : {}),
    ...(hot ? { hot } : {}),
    ...(severe ? { severe } : {}),
    ...(paused ? { paused } : {}),
    ...(over ? { over } : {}),
    ...(strain ? { strain } : {}),
    ...(s.cpu ? { cpu: s.cpu } : {}),
    ...(s.swapMb !== undefined ? { swapMb: s.swapMb } : {}),
    ...(runs < configured ? { runs, ...(runsWhy ? { runsWhy } : {}) } : {}),
    ...(tests ? { tests } : {}),
    ...(workers ? { workers } : {}),
    ...(stamp !== undefined ? { changedAt: new Date(stamp).toISOString() } : {}),
  };
  return { state, ...(notes.length ? { change: notes.join("; ") } : {}) };
}

/** Is the machine calm by its load: the 1- and 5-minute load per core both at or below `low`. */
export const calmLoad = (l: Pick<Sample, "load1" | "load5">, set: Settings = DEFAULTS): boolean => l.load1 <= set.low && l.load5 <= set.low;

/**
 * On Linux the figures come from /proc and /sys (`linuxSample`). The portable part is the load per core and the CPU times. Memory pressure, swap and thermal state come from macOS
 * tools; `macProbes: false` skips them (pressure stays 1, no swap, no throttle) where the setup has none.
 */
export function sample(o: { macProbes?: boolean } = {}): Sample {
  if (process.platform === "linux" && o.macProbes !== false) return linuxSample();
  const cores = availableParallelism();
  const load = loadPerCore();
  const cpu = cpuTimes(cpus());
  if (o.macProbes === false) return { ...load, pressure: 1, cores, ...(cpu ? { cpu } : {}), unmeasured: [...MAC_ONLY_FIGURES] };
  let pressure = 1;
  try {
    pressure = Number(execFileSync("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }).trim()) || 1;
  } catch {
    // not macOS
  }
  const run = (cmd: string, args: string[]) => execFileSync(cmd, args, { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });
  let swapMb: number | undefined;
  try {
    swapMb = parseSwap(run("/usr/sbin/sysctl", ["-n", "vm.swapusage"]));
  } catch {
    // not macOS
  }
  let throttled: string | undefined;
  try {
    throttled = throttleReason(parseTherm(run("/usr/bin/pmset", ["-g", "therm"])));
  } catch {
    // not macOS
  }
  return {
    ...load,
    pressure,
    cores,
    ...(cpu ? { cpu } : {}),
    ...(swapMb !== undefined ? { swapMb } : {}),
    ...(throttled ? { throttled } : {}),
  };
}

/** How long a cap holds without a new check: three missed checks and the Foundry is free again. */
export const HOLD_MS = 4 * 60_000;

/**
 * What the last check decided. A state older than the hold time (the machine slept, the governor was stopped) is
 * not used: its caps have ended, and the first check after a night must not put yesterday's cap back.
 */
export function loadState(dir: string, now = new Date()): GovernorState {
  try {
    const s = JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as GovernorState;
    const age = now.getTime() - Date.parse(s.at ?? "");
    if (!(age <= HOLD_MS)) return { calm: 0 };
    const downs = recentDowns(s.downs, now.getTime());
    const cpu = s.cpu as Partial<CpuTimes> | undefined;
    const cpuOk = !!cpu && typeof cpu === "object" && Number.isFinite(cpu.idle) && Number.isFinite(cpu.total) && cpu.idle! >= 0 && cpu.idle! <= cpu.total!;
    return {
      calm: Number(s.calm) || 0,
      ...(downs.length ? { downs } : {}),
      ...(Number(s.hot) > 0 ? { hot: Number(s.hot) } : {}),
      ...(Number(s.over) > 0 ? { over: Number(s.over) } : {}),
      ...(Number(s.severe) > 0 ? { severe: Number(s.severe) } : {}),
      ...(typeof s.paused === "string" && Number.isFinite(Date.parse(s.paused)) ? { paused: s.paused } : {}),
      ...(Number(s.strain) > 0 ? { strain: Number(s.strain) } : {}),
      ...(Number.isInteger(s.runs) ? { runs: s.runs, ...(typeof s.runsWhy === "string" && s.runsWhy ? { runsWhy: s.runsWhy } : {}) } : {}),
      ...(s.tests ? { tests: 1 } : {}),
      ...(Number.isInteger(s.workers) && s.workers! >= 1 ? { workers: s.workers } : {}),
      ...(cpuOk ? { cpu: { idle: cpu!.idle!, total: cpu!.total! } } : {}),
      ...(typeof s.swapMb === "number" && Number.isFinite(s.swapMb) && s.swapMb >= 0 ? { swapMb: s.swapMb } : {}),
      ...(typeof s.changedAt === "string" && Number.isFinite(Date.parse(s.changedAt)) ? { changedAt: s.changedAt } : {}),
    };
  } catch {
    return { calm: 0 };
  }
}

/**
 * Ends and moves of the cap that `decide` makes without a line: a state older than the hold time (the machine slept), and a
 * stored cap that the settings now clamp (the floor was raised, or the configured number lowered). The history reads the log.
 */
function logSilentEnds(o: { dir: string; configured: number; now: Date; settings?: Settings }) {
  const cap = stateCap(o.dir);
  if (!cap) return;
  const t = o.now.getTime();
  if (t - cap.at > HOLD_MS) return logStale(o.dir, cap);
  const floor = Math.min(o.configured, (o.settings ?? DEFAULTS).floor ?? Math.max(2, Math.ceil(o.configured / 2)));
  const have = Math.max(floor, Math.min(cap.runs, o.configured));
  if (have === cap.runs) return;
  logLine(o.dir, t, have >= o.configured ? `${CAP_ENDED} from ${cap.runs} (the settings changed)` : `runs at once ${cap.runs} → ${have} (the settings changed)`);
}

/** One check: measure, decide, write the caps, log a change. `dir` is <data folder>/governor. */
export function runGovernor(o: { dir: string; slotsDir: string; capsFile: string; configured: number; now: Date; sample: Sample; settings?: Settings; cause?: string }): Decision {
  mkdirSync(o.dir, { recursive: true });
  logSilentEnds(o);
  const d = decide(loadState(o.dir, o.now), o.sample, o.configured, o.now, o.settings);
  writeFileSync(join(o.dir, "state.json"), JSON.stringify({ ...d.state, at: o.now.toISOString() }));
  try {
    setCap("load", d.state.runs !== undefined ? { runs: d.state.runs, until: new Date(o.now.getTime() + HOLD_MS).toISOString(), why: "machine load" } : undefined, o.capsFile);
  } finally {
    // also when the cap on runs could not be written. Written again at every check while it holds: test-slot
    // ignores a cap file that was not touched for the hold time, so a governor that stopped cannot hold tests down.
    const capFile = join(o.slotsDir, "cap");
    if (d.state.tests) {
      mkdirSync(o.slotsDir, { recursive: true });
      writeFileSync(capFile, String(d.state.tests));
    } else rmSync(capFile, { force: true });
    const workersFile = join(o.slotsDir, "workers");
    if (d.state.workers) {
      mkdirSync(o.slotsDir, { recursive: true });
      writeFileSync(workersFile, String(d.state.workers));
    } else rmSync(workersFile, { force: true });
    // the pause is told the same way: rewritten at every check while it holds, so it goes stale when the governor stops
    const pauseFile = join(o.slotsDir, PAUSE_FILE);
    if (d.state.paused) {
      mkdirSync(o.slotsDir, { recursive: true });
      writeFileSync(pauseFile, `${d.state.paused}\n`);
    } else rmSync(pauseFile, { force: true });
    if (d.change) appendFileSync(join(o.dir, "changes.log"), `${o.now.toISOString()} ${d.change}${o.cause ? ` — ${o.cause}` : ""}\n`);
  }
  return d;
}

/** More changes than this in a day is worth a line in the digest. */
export const MANY_CHANGES = 20;

/**
 * How many changes the governor logged today (local time of `now`). Reads changes.log from the end, one chunk at a
 * time, and stops at the first line of an earlier day: the log grows forever. 0 when it cannot be read.
 */
export function changesToday(dir: string, now: Date): number {
  try {
    const today = localDay(now);
    let n = 0;
    readBack(join(dir, "changes.log"), (line) => {
      const at = Date.parse(line.slice(0, 24));
      if (!Number.isFinite(at)) return true;
      const day = localDay(new Date(at));
      if (day === today) n++;
      return day >= today;
    });
    return n;
  } catch {
    return 0;
  }
}

/** The start of a change-log line that says a cap ended. It names the cap that ended ("… from 4 (why)"), so the log alone gives the history. */
export const CAP_ENDED = "runs at once: back to the configured number";

/** The cap in state.json as it is stored, fresh or not; undefined when there is none or it cannot be read. */
export function stateCap(dir: string): { runs: number; at: number; why?: string } | undefined {
  try {
    const s = JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as { runs?: unknown; at?: unknown; runsWhy?: unknown };
    const at = typeof s.at === "string" ? Date.parse(s.at) : Number.NaN;
    const runs = s.runs;
    return typeof runs === "number" && Number.isInteger(runs) && runs >= 0 && Number.isFinite(at)
      ? { runs, at, ...(typeof s.runsWhy === "string" && s.runsWhy ? { why: s.runsWhy } : {}) }
      : undefined;
  } catch {
    return undefined;
  }
}

function logLine(dir: string, at: number, text: string) {
  try {
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "changes.log"), `${new Date(at).toISOString()} ${text}\n`);
  } catch {
    // best effort: the log is for the history only
  }
}

/** The end of a cap that nobody logged: the state went stale (no check for the hold time). */
function logStale(dir: string, c: { runs: number; at: number }) {
  logLine(dir, c.at + HOLD_MS, `${CAP_ENDED} from ${c.runs} (no check for ${Math.round(HOLD_MS / 60_000)} minutes, so the cap ended)`);
}

/** Take away everything the governor set. */
export function clearGovernor(dir: string, slotsDir: string, capsFile: string, now = new Date()) {
  const cap = stateCap(dir);
  if (cap) {
    if (now.getTime() - cap.at > HOLD_MS) logStale(dir, cap);
    else logLine(dir, now.getTime(), `${CAP_ENDED} from ${cap.runs} (limits taken away by hand)`);
  }
  rmSync(join(slotsDir, "cap"), { force: true });
  rmSync(join(slotsDir, "workers"), { force: true });
  rmSync(join(slotsDir, PAUSE_FILE), { force: true });
  rmSync(join(dir, "state.json"), { force: true });
  setCap("load", undefined, capsFile);
  setCap("busy-apps", undefined, capsFile); // never "busy": that is the person's own switch
}
