import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// A repository with a remote, a develop branch and a story on a feature branch that changes the risky path src/, for the steps
// that decide about the reliability approval (#1130). `merge()` makes the merge into develop the way merge_develop does.
const roots: string[] = [];
export const cleanupStory = () => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
};

const CONFIG = "risky_paths:\n  - {name: core, paths: [src/], chain_tests: [tests/core.test.js]}\n";

export function story(o: { config?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "risky-story-"));
  roots.push(root);
  const dir = join(root, "work");
  const remote = join(root, "remote.git");
  const runDir = join(root, "runs", "r1");
  mkdirSync(dir, { recursive: true });
  mkdirSync(runDir, { recursive: true });
  const git = (...args: string[]) => {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    return r.stdout.trim();
  };
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const commit = (message: string) => {
    git("add", "-A");
    git("commit", "-qm", message);
  };
  spawnSync("git", ["init", "-q", "--bare", "-b", "develop", remote]);
  git("init", "-q", "-b", "develop");
  git("config", "user.name", "t");
  git("config", "user.email", "t@t");
  git("remote", "add", "origin", remote);
  write(".claude-factory/config.yaml", o.config ?? CONFIG);
  write("src/c.ts", "base\n");
  write("docs/CHANGELOG.md", "base\n");
  write("tests/core.test.js", "");
  commit("start");
  git("push", "-q", "origin", "develop");
  git("checkout", "-q", "-b", "feature/6-x");
  write("src/story.ts", "story\n");
  commit("implement #6");
  writeFileSync(join(runDir, "feature-branch"), "feature/6-x\n");
  return {
    dir, runDir, remote, git, write, commit,
    /** What merge_develop does: a fresh develop, the feature branch merged into it; the commit before it is noted. */
    merge: () => {
      git("fetch", "-q", "origin");
      git("checkout", "-q", "-B", "develop", "origin/develop");
      writeFileSync(join(runDir, "develop-before"), `${git("rev-parse", "HEAD")}\n`);
      git("merge", "--no-ff", "-q", "-m", "Merge #6", "feature/6-x");
    },
    file: (name: string) => join(runDir, name),
  };
}
