import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { factoryHome } from "../home.js";

export const JIRA_POST_LOG_RUNS = 1000;

const LogSchema = z.object({ version: z.literal(1), runs: z.record(z.string(), z.array(z.string().max(120)).max(100)) }).strict();

/** The posts (and transitions) already delivered, by run: a file written to a temporary name and renamed, so a crash leaves the old one. */
export class JiraPostLog {
  private runs = new Map<string, Set<string>>();
  /** Why the file was not used or not written; undefined when all is well. The marker on the ticket guards the posts meanwhile. */
  problem: string | undefined;

  constructor(private readonly file: string) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.problem = "the Jira post log cannot be read; it starts empty";
      return;
    }
    try {
      const parsed = LogSchema.safeParse(JSON.parse(text));
      if (!parsed.success) throw new Error("not a post log");
      for (const [id, keys] of Object.entries(parsed.data.runs)) this.runs.set(id, new Set(keys));
    } catch {
      this.problem = "the Jira post log is broken; it starts empty";
    }
  }

  has(runId: string, key: string): boolean {
    return this.runs.get(runId)?.has(key) === true;
  }

  add(runId: string, key: string): void {
    const set = this.runs.get(runId) ?? new Set<string>();
    set.add(key);
    this.runs.set(runId, set);
    this.save();
  }

  /** Drops the oldest runs beyond the newest JIRA_POST_LOG_RUNS, never one of `keep` (runs with posts still to deliver). */
  prune(keep: ReadonlySet<string>): void {
    let over = this.runs.size - JIRA_POST_LOG_RUNS;
    if (over <= 0) return;
    for (const id of [...this.runs.keys()]) {
      if (over <= 0) break;
      if (keep.has(id)) continue;
      this.runs.delete(id);
      over--;
    }
    this.save();
  }

  private save(): void {
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      mkdirSync(join(this.file, ".."), { recursive: true });
      const runs: Record<string, string[]> = {};
      for (const [id, keys] of this.runs) runs[id] = [...keys];
      writeFileSync(tmp, JSON.stringify({ version: 1, runs }));
      renameSync(tmp, this.file);
      this.problem = undefined;
    } catch {
      rmSync(tmp, { force: true });
      this.problem = "the Jira post log cannot be written; the marker on the ticket stops a repeated post";
    }
  }
}

export const jiraPostsFile = (watcherId: string): string => join(process.env.FACTORY_HOME ?? factoryHome(), "jira-posts", `${encodeURIComponent(watcherId)}.json`);
