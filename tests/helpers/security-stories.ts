import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseFindings, ruleKey } from "../../src/security-learn.js";

/** Story run folders whose security-learn/findings.json was written by tools/fast-scan.mjs itself (#1988). */
export interface ScannedStories {
  /** The folder that holds the story run folders (a runs folder). */
  dir: string;
  /** The story run ids: s1, s2, … */
  ids: string[];
  /** The one rule key every story has. */
  key: string;
}

const KEY = ruleKey("fake-scanner", "fixture/unsafe-eval") as string;
const git = (cwd: string, ...a: string[]) => {
  const r = spawnSync("git", a, { cwd, encoding: "utf8", timeout: 30_000 });
  if (r.status !== 0) throw new Error(`git ${a.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
};

/**
 * Runs the fast scan once per story, in a small checkout with a file that holds the marker of the fake SARIF scanner, and leaves
 * the run folders <root>/runs/s1 … sN with the findings file the tool wrote and a finished run.json. Needs `npm run build` (the tool reads dist/).
 */
export function scanStories(root: string, count = 3, githubRepo = "acme/app"): ScannedStories {
  const work = join(root, "scan-work");
  const dir = join(root, "runs");
  mkdirSync(work, { recursive: true });
  git(work, "init", "-q", "-b", "develop");
  writeFileSync(join(work, "a.ts"), "export const a = 1;\n");
  git(work, "add", "-A");
  git(work, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "first");
  git(work, "update-ref", "refs/remotes/origin/develop", "HEAD");
  // a changed file the scanner reports: untracked, so it counts as part of the story
  writeFileSync(join(work, "b.ts"), "eval(input); // UNSAFE_EVAL_FIXTURE\n");
  const scanner = `"${process.execPath}" "${resolve("tests/fixtures/fake-sarif-scanner.mjs")}"`;
  const ids: string[] = [];
  for (let i = 1; i <= count; i++) {
    const id = `s${i}`;
    const runDir = join(dir, id);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "run.json"), '{"state":{"visits":{}}}');
    const r = spawnSync(process.execPath, [resolve("tools/fast-scan.mjs"), runDir, "run_tests", "fix_findings", "1"], {
      cwd: work,
      encoding: "utf8",
      timeout: 30_000,
      env: { ...process.env, FACTORY_VAR_SCAN_CMDS: scanner, FACTORY_RUN_ID: id, FACTORY_VAR_ISSUE: String(i), FACTORY_VAR_GITHUB_REPO: githubRepo },
    });
    const text = (() => {
      try {
        return readFileSync(join(runDir, "security-learn", "findings.json"), "utf8");
      } catch {
        return "";
      }
    })();
    const f = parseFindings(text);
    if (!f || f.rules.length !== 1 || f.rules[0]?.key !== KEY) throw new Error(`the fast scan of ${id} left no findings file with the one rule (exit ${r.status}):\n${r.stdout}\n${r.stderr}`);
    writeFileSync(join(runDir, "run.json"), '{"status":"succeeded"}');
    ids.push(id);
  }
  return { dir, ids, key: KEY };
}

/** Copies the scanned story run folders into a runs folder (each case gets its own copy). */
export function copyStories(s: ScannedStories, runsDir: string): void {
  mkdirSync(runsDir, { recursive: true });
  for (const id of s.ids) cpSync(join(s.dir, id), join(runsDir, id), { recursive: true });
}
