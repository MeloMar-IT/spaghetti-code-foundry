import { spawnSync } from "node:child_process";

// Runs `git` in a local clone for the project pins reader (src/skills/project-pins.ts): read-only plumbing, argument arrays only,
// no GIT_* variable from the environment, a time limit and an output limit. Never throws. No network command is started here.

/** What one git call gave: the exit code (null when it did not run to its end), the raw stdout, and why it has no usable answer. Never thrown. */
export interface GitOutcome {
  code: number | null;
  stdout: Buffer;
  stderr: string;
  timedOut: boolean;
  tooLarge: boolean;
  /** Set when the call could not be made or its output cannot be trusted (not a git error). */
  failed?: string;
}

/** An async git call in a fixed folder: argument array, optional input. Never rejects. */
export type AsyncGitCall = (args: readonly string[], o?: { stdin?: string; timeoutMs?: number; maxBytes?: number }) => Promise<GitOutcome>;

/** One git call of a conversation (see `driveSync` and `driveAsync`). */
export interface GitRequest {
  args: readonly string[];
  stdin?: string;
}

/** A git conversation: it yields each call and receives its outcome. The same logic runs on the host and in a container. */
export type GitConversation<T> = Generator<GitRequest, T, GitOutcome>;

export const hostOutcome = (r: { status: number | null; stdout: Buffer }): GitOutcome => ({
  code: r.status,
  stdout: r.stdout,
  stderr: "",
  timedOut: false,
  tooLarge: false,
});

/** Answers a conversation with a synchronous runner. */
export function driveSync<T>(conversation: GitConversation<T>, run: (req: GitRequest) => GitOutcome): T {
  let next = conversation.next();
  while (!next.done) next = conversation.next(run(next.value));
  return next.value;
}

/** Answers a conversation with an async runner. */
export async function driveAsync<T>(conversation: GitConversation<T>, run: (req: GitRequest) => Promise<GitOutcome>): Promise<T> {
  let next = conversation.next();
  while (!next.done) next = conversation.next(await run(next.value));
  return next.value;
}

export type LocalGit =(args: readonly string[]) => { status: number | null; stdout: Buffer };

export function localGit(workdir: string, limits: { timeoutMs: number; maxBytes: number }): LocalGit {
  return (args) => {
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_")) env[k] = v;
    try {
      const r = spawnSync("git", [...args], { cwd: workdir, stdio: ["ignore", "pipe", "ignore"], timeout: limits.timeoutMs, maxBuffer: limits.maxBytes, env });
      return r.error || r.signal ? { status: null, stdout: Buffer.alloc(0) } : { status: r.status, stdout: r.stdout ?? Buffer.alloc(0) };
    } catch {
      return { status: null, stdout: Buffer.alloc(0) };
    }
  };
}
