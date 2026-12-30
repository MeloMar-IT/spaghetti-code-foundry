// The chain findings_list → rule_fix of issue-gitflow (#1909), driven by the real engine: the real steps and tools, in a real git repository
// with a configured formatter (a fake `npm` on PATH), a real static check and a real test command. Only run_tests and review_1 are stubs
// (they print what the real ones would), and fix_findings and docs only show which way the engine went.
// Both endings: every finding cleared by rule (on to docs), and findings left (on to fix_findings).
// test-budget: two runs of the engine with a git repository, node and a shell for each step; about 3 s on a quiet machine.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { runFlow } from "../src/engine/runner.js";
import { loadFlow } from "../src/flow/load.js";
import { StepSchema, type Flow, type Step } from "../src/flow/schema.js";

const real = loadFlow("issue-gitflow", process.cwd()).flow;
const config = ConfigSchema.parse({ isolate_agents: false, protected_branches: [] });
const gitEnv = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", env: { ...process.env, ...gitEnv } });

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

/** A step of the real flow, as it is (findings_list without its repository sign-in: the test has none to give). */
function keep(id: string, withoutRepo = false): Step {
  const step = real.steps.find((s) => s.id === id);
  if (!step) throw new Error(`issue-gitflow has no step "${id}"`);
  const copy: Record<string, unknown> = structuredClone(step);
  if (withoutRepo) delete copy.repo_access;
  return StepSchema.parse(copy);
}
const plain = (id: string, run: string, extra: Record<string, unknown> = {}): Step => StepSchema.parse({ id, type: "shell", run, ...extra });

const REVIEW_CHANGES = ["[medium] package.json: bump the version to 1.3.0.", "[low] src/a.js:1 rename the constant", "VERDICT: CHANGES"].join("\n");

/** A git repository with a formatter that formats src/a.js, a lint that fails on a double space, and a test command that passes. */
function repo(): { root: string; dir: string } {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "rule-fix-chain-"));
  roots.push(root);
  const dir = join(root, "repo");
  const bin = join(root, "bin");
  for (const d of [dir, bin, join(dir, "src"), join(dir, "scripts"), join(dir, "node_modules")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(dir, "node_modules", "x"), "x\n");
  writeFileSync(join(dir, ".gitignore"), "node_modules\n");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "demo", version: "1.2.0", scripts: { format: "x" } }, null, 2) + "\n");
  writeFileSync(join(dir, "lint.mjs"), 'import { readFileSync } from "node:fs";\nif (readFileSync("src/a.js", "utf8").includes("  ")) { console.log("lint: double space"); process.exit(1); }\n');
  writeFileSync(join(dir, "run-tests.mjs"), "process.exit(0);\n");
  writeFileSync(join(dir, "scripts", "format.mjs"), 'import { readFileSync, writeFileSync } from "node:fs";\nwriteFileSync("src/a.js", readFileSync("src/a.js", "utf8").replaceAll("  ", " "));\n');
  writeFileSync(join(dir, "src", "a.js"), "const a = 1;\n");
  writeFileSync(join(dir, "other.js"), "const o = 1;\n");
  // the fake npm: `run <script>` runs scripts/<script>.mjs; an install (when node_modules looks empty) is a no-op
  writeFileSync(join(bin, "npm"), '#!/bin/sh\n[ "$1" = run ] || exit 0\nexec node "scripts/$2.mjs"\n');
  chmodSync(join(bin, "npm"), 0o755);
  git(dir, "init", "-q", "-b", "develop");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "one");
  writeFileSync(join(dir, "src", "a.js"), "const  a  =  1;\n"); // the story's own, unformatted change
  vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`);
  return { root, dir };
}

async function drive(review: string) {
  const p = repo();
  const steps: Step[] = [
    plain("run_tests", 'echo "exit 1" > "{{run.dir}}/static-failed"\necho "result: PASSED"', { on_success: "review_1" }),
    plain("review_1", `printf '%s\\n' '${review.replaceAll("'", "")}'`, { on_success: "findings_list" }),
    keep("findings_list", true),
    keep("rule_fix"),
    plain("fix_findings", "echo fix agent", { jump_only: true }),
    plain("fail", "echo failed", { jump_only: true }),
    plain("docs", "echo docs", { jump_only: true }),
  ];
  const flow: Flow = { ...real, steps, workspace: "inplace" };
  const s = await runFlow(flow, {
    task: "t", repo: p.dir, runsDir: join(p.root, "runs"), config,
    vars: { develop_branch: "develop", main_branch: "main", feature_prefix: "feature/", github_repo: "local:x", issue: "6", static_check_cmd: "node lint.mjs", test_cmd: "node run-tests.mjs", quick_test_cmd: "off" },
  });
  const saved = () => JSON.parse(readFileSync(join(s.runDir, "findings.json"), "utf8")) as {
    collect: { findings: Array<{ id: string; sources: string[]; text: string; appliedByRule?: string }>; fixedByRule?: Array<{ sources: string[] }> };
  };
  return { s, p, saved, read: (f: string) => readFileSync(join(p.dir, f), "utf8") };
}

describe("findings_list → rule_fix, driven by the engine", () => {
  it("every finding cleared by the formatter: the engine goes from rule_fix to docs", async () => {
    const c = await drive("looks fine\nVERDICT: APPROVE");
    expect(c.s.status, c.s.reason).toBe("succeeded");
    expect(c.s.history.map((h) => h.id)).toEqual(["run_tests", "review_1", "findings_list", "rule_fix", "docs"]);
    expect(c.saved().collect.findings).toEqual([]);
    expect(c.saved().collect.fixedByRule?.[0]?.sources).toEqual(["static"]);
    expect(c.read("src/a.js")).toBe("const a = 1;\n");
    expect(c.read("other.js")).toBe("const o = 1;\n");
    expect(c.s.history.at(-2)?.output.trimEnd().split("\n").at(-1)).toBe("NEXT: none");
  });

  it("findings left: the engine goes from rule_fix to fix_findings, with the version finding marked", async () => {
    const c = await drive(REVIEW_CHANGES);
    expect(c.s.status, c.s.reason).toBe("succeeded");
    expect(c.s.history.map((h) => h.id)).toEqual(["run_tests", "review_1", "findings_list", "rule_fix", "fix_findings"]);
    const left = c.saved().collect.findings;
    expect(left.some((f) => f.sources.includes("static"))).toBe(false);
    expect(left.filter((f) => f.appliedByRule === "version").map((f) => f.text)).toEqual([expect.stringContaining("bump the version")]);
    expect(left.filter((f) => !f.appliedByRule).map((f) => f.text)).toEqual([expect.stringContaining("rename the constant")]);
    expect(JSON.parse(c.read("package.json")).version).toBe("1.3.0");
    expect(c.read("src/a.js")).toBe("const a = 1;\n");
    const out = c.s.history.find((h) => h.id === "rule_fix")?.output ?? "";
    expect(out.split("\n").filter((l) => l.startsWith("NEXT:"))).toEqual(["NEXT: fix"]);
  });
});
