// What the /fix check keeps between checks and restarts (#1872): the commands it found but could not decide yet, and the place of its sweep
// over the open pull requests. The file holds only numbers and times: never comment text, never a login.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { factoryHome } from "../home.js";

/** The most commands kept. Beyond it a new command is not kept and the `since` time stays, so the sweep finds it again later. */
export const FIX_MAX_PENDING = 2000;

/** The most thread reads kept between checks. A new thread is not admitted beyond it: the running ones finish first (no eviction, so none starves). */
export const FIX_MAX_SCANS = 20;
const MAX_MARKS = 10_000;
export const FIX_RUN_ID = /^[A-Za-z0-9._-]{1,100}$/;
const RUN_ID = FIX_RUN_ID;

/** A long thread read over several checks: the next page, the comment id the read ended on, and the markers seen so far. Numbers and run ids only. */
export interface ThreadScan {
  page: number;
  /** The id of the last comment read: a resumed read must find it again, or it starts over (comments may have been deleted). */
  last?: number;
  commands: number[];
  runs: string[];
}

export interface FixBacklog {
  /** Command comment id → pull request number, the one tried longest ago first. */
  pending: Map<number, number>;
  /** The sweep: the next open pull request number to read, and the next page of its comments. */
  cursor: number;
  page: number;
  /** The pull request the saved page belongs to; another pull request starts at its first page. */
  pagePr?: number;
  /** The sweep takes only commands created at or after this time (ISO). */
  since?: string;
  /** When the running pass of the sweep began (ISO). */
  sweepStart?: string;
  /** A pull request could not be read, or something was not kept, in this pass: `since` does not move at its end. */
  sweepGap: boolean;
  /** The page of the open-pull-request listing (past the pages the watcher reads) the sweep is on; unset when it is not there. */
  listPage?: number;
  /** Thread reads in progress, by pull request number. */
  scans: Map<number, ThreadScan>;
  /** Not saved: how often the late failure report of a run could not be made (the runs tried least come first). */
  reportTries: Map<string, number>;
}

export const emptyBacklog = (): FixBacklog => ({ pending: new Map(), cursor: 0, page: 1, sweepGap: false, scans: new Map(), reportTries: new Map() });

const Positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const Iso = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/);
const FileSchema = z.object({
  version: z.literal(1),
  pending: z.array(z.tuple([Positive, Positive])).max(100_000),
  cursor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  page: Positive.optional(),
  pagePr: Positive.optional(),
  since: Iso.optional(),
  sweepStart: Iso.optional(),
  sweepGap: z.boolean().optional(),
  listPage: Positive.optional(),
  // checked on its own (ScansSchema): a broken value drops the saved scans, never the waiting commands
  scans: z.unknown().optional(),
});
const ScansSchema = z.array(z.tuple([Positive, z.object({
  page: Positive,
  last: Positive.optional(),
  commands: z.array(Positive).max(MAX_MARKS),
  runs: z.array(z.string().regex(RUN_ID)).max(MAX_MARKS),
})])).max(100);

export const prFixBacklogFile = (watcherId: string): string => join(process.env.FACTORY_HOME ?? factoryHome(), "pr-fix", `${encodeURIComponent(watcherId)}.json`);

export class FixBacklogFile {
  /** Why the file was not used or not written; undefined when all is well. */
  problem: string | undefined;

  constructor(private readonly file: string) {}

  load(): FixBacklog {
    const b = emptyBacklog();
    let text: string;
    try {
      text = readFileSync(this.file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.problem = "the /fix backlog cannot be read; it starts empty";
      return b;
    }
    try {
      const p = FileSchema.safeParse(JSON.parse(text));
      if (!p.success) throw new Error("not a backlog");
      for (const [command, pr] of p.data.pending) b.pending.set(command, pr);
      b.cursor = p.data.cursor;
      b.page = p.data.page ?? 1;
      if (p.data.pagePr !== undefined) b.pagePr = p.data.pagePr;
      b.sweepGap = p.data.sweepGap === true;
      if (p.data.since) b.since = p.data.since;
      if (p.data.sweepStart) b.sweepStart = p.data.sweepStart;
      if (p.data.listPage !== undefined) b.listPage = p.data.listPage;
      const scans = ScansSchema.safeParse(p.data.scans ?? []);
      if (scans.success) {
        for (const [pr, s] of scans.data.slice(0, FIX_MAX_SCANS)) b.scans.set(pr, { page: s.page, ...(s.last !== undefined ? { last: s.last } : {}), commands: s.commands, runs: s.runs });
      }
    } catch {
      this.problem = "the /fix backlog is broken; it starts empty";
      return emptyBacklog();
    }
    return b;
  }

  /** Writes a temporary file and renames it: a full disk leaves the old file. Never throws. */
  save(b: FixBacklog): void {
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      mkdirSync(join(this.file, ".."), { recursive: true });
      // a scan over the caps is not written: that thread starts again later (the file must stay loadable)
      const scans = [...b.scans].filter(([, s]) => s.commands.length <= MAX_MARKS && s.runs.length <= MAX_MARKS && s.runs.every((r) => RUN_ID.test(r))).slice(0, FIX_MAX_SCANS);
      const out = {
        version: 1, pending: [...b.pending], cursor: b.cursor, page: b.page, ...(b.pagePr !== undefined ? { pagePr: b.pagePr } : {}), sweepGap: b.sweepGap,
        ...(b.since ? { since: b.since } : {}), ...(b.sweepStart ? { sweepStart: b.sweepStart } : {}),
        ...(b.listPage !== undefined ? { listPage: b.listPage } : {}), ...(scans.length ? { scans } : {}),
      };
      writeFileSync(tmp, JSON.stringify(out));
      renameSync(tmp, this.file);
      this.problem = undefined;
    } catch {
      rmSync(tmp, { force: true });
      this.problem = "the /fix backlog cannot be written; it is kept in memory until the next check";
    }
  }
}
