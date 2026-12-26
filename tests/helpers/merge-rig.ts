import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse, stringify } from "yaml";
import { parseFlow } from "../../src/flow/load.js";
import type { Flow, ShellStep } from "../../src/flow/schema.js";
import { runShellStepAlone, type StepHarnessResult } from "../../src/flow/step-harness.js";

// A rig for the steps of blocks/merge.yaml (#1861): a local repository with a bare origin (main) and a branch feat, the fake gh on the
// PATH, and a run folder. The real block text is run; only gh is faked.
const roots: string[] = [];
export const cleanupRigs = (): void => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
};

const BLOCK = parse(readFileSync(resolve("blocks/merge.yaml"), "utf8")) as { vars: Record<string, string>; steps: Array<Record<string, unknown>> };
export const mergeFlow: Flow = parseFlow(stringify({ name: "merge-test", vars: BLOCK.vars, steps: BLOCK.steps }));
export const stepOf = (id: string): ShellStep & { routes?: Array<{ if: string; goto: string }> } => {
  const s = mergeFlow.steps.find((x) => x.id === id);
  if (!s || s.type !== "shell") throw new Error(`no shell step ${id}`);
  return s as ShellStep & { routes?: Array<{ if: string; goto: string }> };
};
export const SCANNER = `node ${resolve("tests/fixtures/fake-sarif-scanner.mjs")}`;

export interface PrState {
  state?: string;
  headRefOid?: string;
  baseRefName?: string;
  reviewDecision?: string;
  /** The commits that have an APPROVED review. Default: the head. */
  approvedOn?: string[];
}

const gitIn = (cwd: string, ...args: string[]): string => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

/** The repository every rig starts from, made once per test file: a bare origin with main, and a clone on the branch feat with one commit. */
let template: string | undefined;
function templateRoot(): string {
  if (template !== undefined) return template;
  const root = mkdtempSync(join(tmpdir(), "merge-rig-template-"));
  roots.push(root);
  const work = join(root, "work");
  const origin = join(root, "origin.git");
  mkdirSync(work, { recursive: true });
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  const git = (...args: string[]): string => gitIn(work, ...args);
  git("init", "-q", "-b", "main");
  git("config", "user.name", "t");
  git("config", "user.email", "t@t");
  git("remote", "add", "origin", origin);
  writeFileSync(join(work, "base.txt"), "base\n");
  git("add", "-A");
  git("commit", "-qm", "start");
  git("push", "-q", "origin", "main");
  git("checkout", "-q", "-b", "feat");
  writeFileSync(join(work, "feature.txt"), "feature\n");
  git("add", "-A");
  git("commit", "-qm", "change feature.txt");
  template = root;
  return root;
}

export function mergeRig() {
  const from = templateRoot();
  const root = mkdtempSync(join(tmpdir(), "merge-rig-"));
  roots.push(root);
  // a copy of the template: no git process, only the path of the origin in the clone's config is rewritten
  cpSync(from, root, { recursive: true });
  const work = join(root, "work");
  const config = join(work, ".git", "config");
  writeFileSync(config, readFileSync(config, "utf8").split(from).join(root));
  const runDir = join(root, "run");
  const tools = join(root, "tools");
  const ghLog = join(root, "gh.log");
  for (const d of [runDir, tools]) mkdirSync(d, { recursive: true });
  copyFileSync(resolve("tests/fixtures/fake-gh.sh"), join(tools, "gh"));
  chmodSync(join(tools, "gh"), 0o755);
  writeFileSync(ghLog, "");
  const git = (...args: string[]): string => gitIn(work, ...args);
  const commit = (file: string, text: string): string => {
    writeFileSync(join(work, file), text);
    git("add", "-A");
    git("commit", "-qm", `change ${file}`);
    return git("rev-parse", "HEAD");
  };

  const rig = {
    root, work, runDir, git, commit,
    head: () => git("rev-parse", "HEAD"),
    /** The answer of the fake gh to the merge-state read. */
    pr: {} as PrState,
    file: (name: string) => join(runDir, name),
    has: (name: string) => existsSync(join(runDir, name)),
    read: (name: string) => readFileSync(join(runDir, name), "utf8").trim(),
    write: (name: string, text: string) => {
      mkdirSync(join(runDir, name, ".."), { recursive: true });
      writeFileSync(join(runDir, name), text);
    },
    ghLines: () => readFileSync(ghLog, "utf8").split("\n").filter((l) => l.startsWith("gh ")),
    merges: () => rig.ghLines().filter((l) => l.startsWith("gh pr merge")),
    state: (): string => {
      const p = rig.pr;
      const head = p.headRefOid ?? rig.head();
      return JSON.stringify({
        state: p.state ?? "OPEN", headRefOid: head, baseRefName: p.baseRefName ?? "main", reviewDecision: p.reviewDecision ?? "APPROVED",
        reviews: (p.approvedOn ?? [head]).map((oid) => ({ state: "APPROVED", authorAssociation: "MEMBER", commit: { oid } })),
      });
    },
    run: (id: string, o: { vars?: Record<string, string>; env?: Record<string, string | undefined>; timeoutMs?: number } = {}): Promise<StepHarnessResult> =>
      runShellStepAlone({
        flow: mergeFlow, stepId: id, workspace: work, runDir, runId: "r1", fakeTools: tools, ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
        vars: { github_repo: "o/r", ...o.vars },
        env: { FAKE_GH_LOG: ghLog, FAKE_GH_PR_MERGE_STATE: rig.state(), FACTORY_GH_BIN: "", ...o.env },
      }),
  };
  return rig;
}
export type MergeRig = ReturnType<typeof mergeRig>;
