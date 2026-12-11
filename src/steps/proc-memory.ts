import { execFile } from "node:child_process";
import { descendants, psEnv, psPath } from "./proc-tree.js";

/** The first reading is taken this long after the process started, then one every MEMORY_SAMPLE_MS. */
export const MEMORY_FIRST_SAMPLE_MS = 1_000;
export const MEMORY_SAMPLE_MS = 10_000;

export interface RssRow {
  pid: number;
  ppid: number;
  rssKb: number;
}

/** `ps -A -o pid=,ppid=,rss=` → rows. Lines that do not fit are skipped. */
export function parsePsRss(text: string): RssRow[] {
  const rows: RssRow[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const rssKb = Number(m[3]);
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(ppid) || !Number.isSafeInteger(rssKb)) continue;
    rows.push({ pid, ppid, rssKb });
  }
  return rows;
}

/** The memory (KB) of `root` and all its descendants; undefined when `root` is not in the table. */
export function treeRssKb(rows: readonly RssRow[], root: number): number | undefined {
  const own = rows.find((r) => r.pid === root);
  if (!own) return undefined;
  return descendants([...rows], root).reduce((sum, r) => sum + r.rssKb, own.rssKb);
}

/** Every process with its memory now; undefined when ps fails or does not answer in time. */
export function rssTableAsync(timeoutMs = 2000): Promise<RssRow[] | undefined> {
  return new Promise((resolve) => {
    try {
      execFile(psPath(), ["-A", "-o", "pid=,ppid=,rss="], { env: psEnv(), timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" }, (err, stdout) => {
        resolve(err ? undefined : parsePsRss(stdout));
      });
    } catch {
      resolve(undefined);
    }
  });
}

export interface PeakMemoryOptions {
  firstMs?: number;
  everyMs?: number;
  table?: () => Promise<RssRow[] | undefined>;
}

/** Notes the highest memory of a process tree while it runs. Never throws; its timers do not keep the process alive. */
export class PeakMemory {
  private first: NodeJS.Timeout | undefined;
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private busy = false;
  private peak: number | undefined;
  private readonly firstMs: number;
  private readonly everyMs: number;
  private readonly table: () => Promise<RssRow[] | undefined>;

  constructor(
    private readonly root: number,
    o: PeakMemoryOptions = {},
  ) {
    this.firstMs = o.firstMs ?? MEMORY_FIRST_SAMPLE_MS;
    this.everyMs = o.everyMs ?? MEMORY_SAMPLE_MS;
    this.table = o.table ?? (() => rssTableAsync());
  }

  get peakKb(): number | undefined {
    return this.peak;
  }

  start(): void {
    if (this.first || this.timer || this.stopped) return;
    this.first = setTimeout(() => {
      this.first = undefined;
      if (this.stopped) return;
      this.timer = setInterval(() => void this.sample(), this.everyMs);
      this.timer.unref();
      void this.sample();
    }, this.firstMs);
    this.first.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.first) clearTimeout(this.first);
    if (this.timer) clearInterval(this.timer);
    this.first = undefined;
    this.timer = undefined;
  }

  /** One reading. Skipped while another is running or after stop(); a reading that ends after stop() is dropped. */
  async sample(): Promise<void> {
    if (this.stopped || this.busy) return;
    this.busy = true;
    try {
      const rows = await this.table();
      if (!rows || this.stopped) return;
      const kb = treeRssKb(rows, this.root);
      if (kb !== undefined && kb > (this.peak ?? 0)) this.peak = kb;
    } catch {
      // keep what is known
    } finally {
      this.busy = false;
    }
  }
}
