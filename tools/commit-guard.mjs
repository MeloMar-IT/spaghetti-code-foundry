#!/usr/bin/env node
// The commit guard (#1890): stages the work of a run for a commit, in place of `git add -A`. The rules are in dist/commit-guard.js.
// Usage, in the checkout:  commit-guard.mjs [pathspec…]   (no pathspec: the whole workspace)
// Temporary folders at the root are excluded in .git/info/exclude (never .gitignore); a nested git repository or a login file
// (auth.json, …) stops the commit. Exit 0: staged. Exit 1: refused, nothing is staged. Exit 2: this tool failed.
// repo-access: none
import { spawnSync } from "node:child_process";

const guard = await import(new URL("../dist/commit-guard.js", import.meta.url).href);

// no hook of the checkout runs: agent-written code may have added one
const git = (args, env = {}) => {
  const r = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, ...env },
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? String(r.error ?? "") };
};

try {
  const r = guard.stageWork(git, process.cwd(), process.argv.slice(2));
  for (const line of r.lines) process.stdout.write(`${line}\n`);
  process.exit(r.ok ? 0 : 1);
} catch (e) {
  process.stdout.write(`commit guard: error — ${String(e?.message ?? e).split("\n")[0]}\n`);
  process.exit(2);
}
