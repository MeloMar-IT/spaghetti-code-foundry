/**
 * The proof of a setup-agent proposal (#1304). Before a proposed watcher is saved, three checks run on the repository, in
 * order, and stop at the first failure: `reach` (a story can get to its tests from the branch it starts on), `runner` (the
 * test runner can be read from the test command) and `tests` (one test run passes). Each check is a shell step of a hidden flow
 * (proof-steps.ts), run alone with `runShellStepAlone`, in a fresh checkout made from the folder's git objects.
 *
 * Not an OS sandbox: the steps run without sign-ins (`noMachineSignIn`) and with a private HOME, but a test command can still
 * read the user's files and reach the network, as the test step of a story can. The folder itself is only read (`git fetch`).
 * A result never holds test output.
 */
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../config.js";
import { noMachineSignIn } from "../engine/isolation.js";
import { runShellStepAlone, type StepHarnessResult } from "../flow/step-harness.js";
import { addRepoWatcher, RepoWatcherError, type StoredWatcher, type WatcherChangeOptions } from "../repos/watchers.js";
import { detectRepository, type RepoDetection } from "./detect.js";
import { outputField, PROOF_STEPS, proofFlow, proofLine, type ProofStepId } from "./proof-steps.js";
import { privateTextProblem, type ProposedWatcher } from "./propose-rules.js";

export type ProofCheckId = "reach" | "runner" | "tests";
export interface ProofCheck {
  id: ProofCheckId;
  status: "passed" | "failed" | "not-run";
  /** A passed check: what was found. A failed check: what failed and what to do. Fixed text, never test output. */
  message?: string;
}
export interface ProofResult {
  ok: boolean;
  checks: ProofCheck[];
  failed?: ProofCheckId;
  key: string;
  /** The tested commit and the branch it is on. Set when `reach` passed. */
  commit?: string;
  base?: string;
}
export interface ProofTarget {
  repoId: string;
  watcher: ProposedWatcher;
  /** The user's folder. */
  root: string;
  /** A GitHub repository: the branches are read as last seen on GitHub (`origin/*`); otherwise the local ones. */
  github: boolean;
}
export interface ProveInput extends ProofTarget {
  detection: RepoDetection;
}
export interface ProveOptions {
  config?: Config;
  /** The limit of the test run. Default: the step's 1800 s. */
  testTimeoutMs?: number;
  signal?: AbortSignal;
}

const CHECK_OF: Record<ProofStepId, ProofCheckId> = { proof_reach: "reach", proof_runner: "runner", proof_tests: "tests" };
const STEP_OF: Record<ProofCheckId, ProofStepId> = { reach: "proof_reach", runner: "proof_runner", tests: "proof_tests" };

/** Keys of the proofs this process issued: only those count at save time. */
const ISSUED_MAX = 1000;
const issued = new Set<string>();

const sortedVars = (vars: Record<string, string>): [string, string][] => Object.entries(vars).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

/** SHA-256 of the repository id, folder, GitHub flag, watcher (fixed key order) and tested commit. */
export function proofKey(t: ProofTarget, commit: string): string {
  const w = t.watcher;
  const body = JSON.stringify([t.repoId, t.root, t.github, [w.id, w.enabled, w.source, w.flow, w.label, w.every, w.max_per_tick, sortedVars(w.vars)], commit]);
  return createHash("sha256").update(body).digest("hex");
}

const failedCheck = (id: ProofCheckId, message: string): ProofCheck => ({ id, status: "failed", message });

function timeLimitText(ms: number): string {
  return ms >= 120_000 ? `${Math.round(ms / 60_000)} minutes` : `${Math.round(ms / 1000)} seconds`;
}

/** A fixed message for a step that did not end the normal way, or undefined when it did. */
function abnormal(id: ProofCheckId, r: StepHarnessResult, limitMs: number): string | undefined {
  if (r.cancelled) return `${id}: the check was cancelled before it finished. Start it again.`;
  if (r.timedOut) {
    const next = id === "tests" ? "Raise the limit, or set test_cmd to a shorter command, then try again." : "Check that the folder and its git repository are healthy, then try again.";
    return `${id}: the check took longer than ${timeLimitText(limitMs)} and was stopped. ${next}`;
  }
  return undefined;
}

/** The message, or a fixed text when it holds a secret or a private path. */
export function cleanMessage(id: ProofCheckId, message: string, roots: string[]): string {
  const problem = privateTextProblem(message, { privateRoots: roots });
  if (!problem) return message;
  return `${id}: the check failed and its reason cannot be shown here. Look at the folder yourself: commit and push the tests, run the test command in a fresh clone, and try again.`;
}

async function runOne(
  id: ProofCheckId, o: { workspace: string; runDir: string; vars: Record<string, string>; env: Record<string, string | undefined>; config: Config; limitMs?: number; signal?: AbortSignal },
): Promise<{ check: ProofCheck; output: string }> {
  let r: StepHarnessResult;
  try {
    r = await runShellStepAlone({
      flow: proofFlow(), stepId: STEP_OF[id], workspace: o.workspace, runDir: o.runDir, vars: o.vars, env: o.env, config: o.config,
      ...(o.limitMs !== undefined ? { timeoutMs: o.limitMs } : {}), ...(o.signal ? { signal: o.signal } : {}),
    });
  } catch {
    return { check: failedCheck(id, `${id}: the check could not be started. Check that git and node work on this computer, then try again.`), output: "" };
  }
  const step = proofFlow().steps.find((s) => s.id === STEP_OF[id]);
  const limit = o.limitMs ?? (step?.timeout_sec ?? 300) * 1000;
  return { check: interpretStep(id, r, limit), output: r.output };
}

/** The check a finished step stands for. Every failure is fixed text with a next step. */
export function interpretStep(id: ProofCheckId, r: StepHarnessResult, limitMs: number): ProofCheck {
  const odd = abnormal(id, r, limitMs);
  if (odd) return failedCheck(id, odd);
  const line = proofLine(r.output);
  if (!line) return failedCheck(id, `${id}: the check could not run to its end and gave no result. Check that git and node work on this computer, then try again.`);
  if (!line.ok) return failedCheck(id, line.text);
  if (r.exitCode !== 0) return failedCheck(id, `${id}: the check ended with exit code ${String(r.exitCode)}. Try again.`);
  return { id, status: "passed", message: line.text };
}

function remember(key: string): void {
  issued.add(key);
  while (issued.size > ISSUED_MAX) {
    const oldest = issued.values().next().value;
    if (oldest === undefined) break;
    issued.delete(oldest);
  }
}

function stepVars(t: ProofTarget): Record<string, string> {
  return { ...t.watcher.vars, proof_source: t.root, proof_github: t.github ? "yes" : "no" };
}

/** Runs the three checks. A failed check is a result, not an exception. */
export async function proveProposal(input: ProveInput, opts: ProveOptions = {}): Promise<ProofResult> {
  const config = opts.config ?? loadConfig();
  const own = mkdtempSync(join(tmpdir(), "scf-proof-"));
  let result: ProofResult;
  try {
    const dirs = { workspace: join(own, "work"), runDir: join(own, "run"), gh: join(own, "gh"), home: join(own, "home") };
    for (const d of Object.values(dirs)) mkdirSync(d);
    const env = { ...noMachineSignIn(config, dirs.gh), CI: "1", HOME: dirs.home };
    const roots = [input.root, homedir(), own];
    const vars = stepVars(input);
    const checks: ProofCheck[] = PROOF_STEPS.map((s) => ({ id: CHECK_OF[s], status: "not-run" as const }));
    let commit: string | undefined;
    let base: string | undefined;
    let failed: ProofCheckId | undefined;
    for (const [i, step] of PROOF_STEPS.entries()) {
      const id = CHECK_OF[step];
      const run = await runOne(id, { workspace: dirs.workspace, runDir: dirs.runDir, vars, env, config, ...(id === "tests" && opts.testTimeoutMs !== undefined ? { limitMs: opts.testTimeoutMs } : {}), ...(opts.signal ? { signal: opts.signal } : {}) });
      let check = run.check;
      if (check.status === "passed" && id === "reach") {
        commit = outputField(run.output, "COMMIT");
        base = outputField(run.output, "BASE");
        if (!commit || !base) check = failedCheck(id, "reach: the check gave no commit. Check that the folder is a healthy git repository, then try again.");
        else if (input.detection.testSuite.files > 0 && detectRepository(dirs.workspace).testSuite.files === 0) {
          check = failedCheck(id, `reach: the folder has test files, but the branch ${base} has none. Commit and push the tests to ${base} (or fetch origin if they are pushed), then try again.`);
        }
      }
      if (check.status === "failed") check = failedCheck(id, cleanMessage(id, check.message ?? "", roots));
      checks[i] = check;
      if (check.status === "failed") {
        failed = id;
        break;
      }
    }
    const key = proofKey(input, commit ?? "");
    result = { ok: failed === undefined, checks, ...(failed ? { failed } : {}), key, ...(commit ? { commit } : {}), ...(base ? { base } : {}) };
    if (result.ok) remember(key);
  } finally {
    try {
      rmSync(own, { recursive: true, force: true });
    } catch {
      // a leftover temporary folder must not replace the result
    }
  }
  return result;
}

function gitCommitOf(root: string, ref: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile("git", ["-C", root, "rev-parse", "-q", "--verify", `${ref}^{commit}`], { timeout: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (err, stdout) => {
      resolve(err ? undefined : stdout.trim() || undefined);
    });
  });
}

const refused = (message: string) => new RepoWatcherError("bad-watcher", message, [{ path: "", message }]);

/**
 * Saves a proposed watcher only when this process proved it: the proof passed, was issued here, and still matches the
 * repository, the folder, the watcher, the `github` flag and the current commit of the tested branch. Otherwise throws a
 * `RepoWatcherError` ("bad-watcher") that names the failed check or the mismatch.
 */
export async function saveProvenProposal(target: ProofTarget, proof: ProofResult, opts: WatcherChangeOptions = {}): Promise<StoredWatcher> {
  if (!proof.ok) {
    const check = proof.checks.find((c) => c.status === "failed");
    throw refused(`the proof failed at the check "${proof.failed ?? check?.id ?? "unknown"}": ${check?.message ?? "fix it and prove the proposal again"}`);
  }
  if (!issued.has(proof.key) || !proof.base) throw refused("the proposal was not proved by this server run; prove it again before saving");
  const ref = `${target.github ? "refs/remotes/origin" : "refs/heads"}/${proof.base}`;
  const now = await gitCommitOf(target.root, ref);
  if (!now || proofKey(target, now) !== proof.key) {
    throw refused("the proof is for another repository, watcher or commit than this one, or the tested branch has changed; prove the proposal again");
  }
  return addRepoWatcher(target.repoId, target.watcher, { ...opts, actor: "setup-agent" });
}
