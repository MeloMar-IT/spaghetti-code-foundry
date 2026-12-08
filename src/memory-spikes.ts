import { Session } from "node:inspector/promises";
import { cleanLine } from "./errors.js";

/**
 * Says what asked for the memory when the server's memory climbs fast. A spike that is over in minutes is gone before
 * anyone looks, and the log is often silent while it happens, so the server samples its own allocations (the V8 heap
 * profiler, inside this process: no port is opened). A line holds only function names, files of the code and sizes.
 */

/** A climb of this much above the lowest value seen is reported. */
export const SPIKE_MB = 750;
export const SPIKE_EVERY_MS = 5_000;
/** The allocation record is started afresh this often, so it stays small and tells about the last minutes only. */
export const SPIKE_FRESH_MS = 5 * 60_000;
/** One stack in about this many bytes of allocation is recorded. */
export const SPIKE_SAMPLE_BYTES = 1_048_576;
const TOP = 5;
const FRAMES = 3;

/** One node of a V8 sampling heap profile. */
export interface ProfileNode {
  callFrame: { functionName: string; url: string; lineNumber: number };
  selfSize: number;
  children: ProfileNode[];
}

export interface AllocationProfiler {
  start(): Promise<void>;
  /** Ends the record and returns what was allocated since `start`. */
  stop(): Promise<ProfileNode | undefined>;
}

export function v8Profiler(): AllocationProfiler {
  let session: Session | undefined;
  return {
    async start() {
      if (!session) {
        session = new Session();
        session.connect();
      }
      // Memory already freed counts too: a spike is mostly short-lived data.
      const options = { samplingInterval: SPIKE_SAMPLE_BYTES, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true };
      await session.post("HeapProfiler.startSampling", options);
    },
    async stop() {
      const r = await session?.post("HeapProfiler.stopSampling");
      return r?.profile.head;
    },
  };
}

/** A file of the code, without the folders of this machine. */
function fileOf(url: string): string {
  for (const mark of ["/dist/", "/src/", "/node_modules/"]) {
    const i = url.lastIndexOf(mark);
    if (i >= 0) return url.slice(i + mark.length);
  }
  return url.startsWith("node:") ? url : url.slice(url.lastIndexOf("/") + 1);
}

const frameOf = (n: ProfileNode): string => {
  const name = n.callFrame.functionName || "(anonymous)";
  return n.callFrame.url ? `${name} ${fileOf(n.callFrame.url)}:${n.callFrame.lineNumber + 1}` : name;
};

/** The callers that asked for the most memory, the largest first: "800 MB loadRun engine/state.js:752 < collect …". */
export function topAllocations(head: ProfileNode, top = TOP): string[] {
  const sizes = new Map<string, number>();
  const walk = (n: ProfileNode, path: string[]) => {
    const here = n.callFrame.functionName === "(root)" ? path : [frameOf(n), ...path].slice(0, FRAMES);
    if (n.selfSize > 0 && here.length) {
      const key = here.join(" < ");
      sizes.set(key, (sizes.get(key) ?? 0) + n.selfSize);
    }
    for (const c of n.children) walk(c, here);
  };
  walk(head, []);
  return [...sizes]
    .sort((a, b) => b[1] - a[1])
    .slice(0, top)
    .map(([key, bytes]) => `${Math.round(bytes / 1_048_576)} MB ${key}`);
}

export interface SpikeLogOptions {
  log: (m: string) => void;
  /** The resident memory in bytes. */
  read?: () => number;
  now?: () => number;
  profiler?: AllocationProfiler;
  everyMs?: number;
}

export class SpikeLog {
  private profiler: AllocationProfiler;
  private low = 0;
  private since = 0;
  private busy = false;
  private timer?: NodeJS.Timeout;

  constructor(private o: SpikeLogOptions) {
    this.profiler = o.profiler ?? v8Profiler();
  }

  /** Starts the record and the checks. Never throws: a server without a profiler works as before. */
  async start(): Promise<void> {
    try {
      await this.profiler.start();
    } catch (e) {
      this.say(`health: memory spikes are not recorded: ${cleanLine(String((e as Error)?.message ?? e)).slice(0, 200)}`);
      return;
    }
    this.low = this.mb();
    this.since = this.time();
    this.timer = setInterval(() => void this.check(), this.o.everyMs ?? SPIKE_EVERY_MS);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One look at the memory. Never throws. */
  async check(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const mb = this.mb();
      const spike = mb - this.low >= SPIKE_MB;
      if (!spike && this.time() - this.since < SPIKE_FRESH_MS) {
        this.low = Math.min(this.low, mb);
        return;
      }
      const head = await this.profiler.stop();
      if (spike) {
        const top = head ? topAllocations(head) : [];
        this.say(`health: memory rose from ${this.low} MB to ${mb} MB. Most memory was asked for by: ${top.length ? top.join("; ") : "nothing was recorded"}`);
      }
      await this.profiler.start();
      this.low = mb;
      this.since = this.time();
    } catch (e) {
      this.say(`health: the memory spike check failed: ${cleanLine(String((e as Error)?.message ?? e)).slice(0, 200)}`);
    } finally {
      this.busy = false;
    }
  }

  private mb(): number {
    return Math.round((this.o.read ?? (() => process.memoryUsage.rss()))() / 1_048_576);
  }

  private time(): number {
    return (this.o.now ?? Date.now)();
  }

  private say(line: string): void {
    try {
      this.o.log(line);
    } catch {
      // the check never throws
    }
  }
}
