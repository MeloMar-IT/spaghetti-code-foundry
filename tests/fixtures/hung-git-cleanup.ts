// A process of its own for tests/workspace-cleanup.test.ts: one clean-up with a `git` on PATH that hangs.
// Usage: node --import tsx tests/fixtures/hung-git-cleanup.ts <runsDir> <now in ms> <gitTimeoutMs>. Prints one JSON line.
import { listRunBriefs } from "../../src/engine/state.js";
import { cleanWorkspaces } from "../../src/engine/workspace-cleanup.js";

const [runsDir, now, gitTimeoutMs] = process.argv.slice(2) as [string, string, string];
const lines: string[] = [];
const result = await cleanWorkspaces({
  runsDir, days: () => 3, now: () => Number(now), gitTimeoutMs: Number(gitTimeoutMs),
  isBusy: () => false, isScheduled: () => false, holders: () => new Set(),
  candidates: (match) => listRunBriefs(runsDir).filter(match),
  log: (line) => lines.push(line),
});
process.stdout.write(JSON.stringify({ result, lines }) + "\n");
