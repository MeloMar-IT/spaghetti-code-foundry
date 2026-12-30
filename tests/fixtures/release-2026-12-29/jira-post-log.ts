// FROZEN. A copy of `JiraPostLog` of the release `release-2026-12-29` (src/queue/jira-post-log.ts), the supported way back.
// Only the imports changed and `jiraPostsFile` was left out. Do not edit it to follow the code: it stands for the older reader.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { MAX_COMMENTS } from "../../../src/work-sources/contract.js";

export const JIRA_POST_LOG_RUNS = 1000;

const logSchema = (keys: number) => z.object({ version: z.literal(1), runs: z.record(z.string(), z.array(z.string().max(120)).max(keys)) }).strict();
const LogSchema = logSchema(100);
const StrictLogSchema = logSchema(2 * MAX_COMMENTS + 100);

export class JiraPostLog {
  private runs = new Map<string, Set<string>>();
  problem: string | undefined;
  blocked = false;

  constructor(private readonly file: string, what = "Jira post log", private readonly strict = false) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.fail(`the ${what} cannot be read; it starts empty`, what);
      return;
    }
    try {
      const parsed = (strict ? StrictLogSchema : LogSchema).safeParse(JSON.parse(text));
      if (!parsed.success) throw new Error("not a post log");
      for (const [id, keys] of Object.entries(parsed.data.runs)) this.runs.set(id, new Set(keys));
    } catch {
      this.fail(`the ${what} is broken; it starts empty`, what);
    }
  }

  private fail(problem: string, what: string): void {
    if (!this.strict) {
      this.problem = problem;
      return;
    }
    this.blocked = true;
    this.problem = `the ${what} cannot be used and is left as it is: fix or remove ${this.file}`;
  }

  has(runId: string, key: string): boolean {
    return this.runs.get(runId)?.has(key) === true;
  }

  keys(runId: string): string[] {
    return [...(this.runs.get(runId) ?? [])];
  }

  add(runId: string, key: string): boolean {
    if (this.blocked) return false;
    const before = this.runs.get(runId);
    const set = new Set(before ?? []);
    set.add(key);
    this.runs.set(runId, set);
    if (this.save()) return true;
    if (this.strict) {
      if (before) this.runs.set(runId, before);
      else this.runs.delete(runId);
      return false;
    }
    return true;
  }

  replace(runId: string, keys: readonly string[]): boolean {
    if (this.blocked) return false;
    const before = this.runs.get(runId);
    this.runs.set(runId, new Set(keys));
    if (this.save()) return true;
    if (before) this.runs.set(runId, before);
    else this.runs.delete(runId);
    return false;
  }

  private save(): boolean {
    if (this.blocked) return false;
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      mkdirSync(join(this.file, ".."), { recursive: true });
      const runs: Record<string, string[]> = {};
      for (const [id, keys] of this.runs) runs[id] = [...keys];
      writeFileSync(tmp, JSON.stringify({ version: 1, runs }));
      renameSync(tmp, this.file);
      this.problem = undefined;
      return true;
    } catch {
      try {
        rmSync(tmp, { force: true });
      } catch {
        /* a temporary name that cannot be removed leaves the old file as it is */
      }
      this.problem = this.strict
        ? `the work source post log cannot be written; the marker on the item stops a repeated post`
        : "the Jira post log cannot be written; the marker on the ticket stops a repeated post";
      return false;
    }
  }
}
