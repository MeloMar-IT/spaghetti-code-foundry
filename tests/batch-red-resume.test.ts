// test-budget: one case runs the real red_develop step through the engine (a run cut after the batch drop, recovered and resumed), with local git only; a few seconds.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { lockRoot, markRunInterrupted } from "../src/engine/running.js";
import { resumeRun, runFlow, type RunSummary } from "../src/engine/runner.js";
import { parseFlow } from "../src/flow/load.js";
import type { ShellStep } from "../src/flow/schema.js";
import { WORK_DETECTORS } from "../src/monitor/work-detectors.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

const generated = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
const real = (id: string) => generated.steps.find((s) => s.id === id) as ShellStep;
const LIMIT_MS = 50_000;

describe("a batch red that is cut after the drop and resumed, through the engine", { timeout: 60_000 }, () => {
  let gh: ReturnType<typeof fakeGithub> | undefined;
  // a fresh controller for every attempt (a retry must not start already aborted)
  let abort = new AbortController();
  const timer = { id: undefined as NodeJS.Timeout | undefined };

  beforeEach(() => {
    gh = undefined;
    // the controller and its deadline are made together; the deadline aborts its own attempt's controller
    const own = new AbortController();
    abort = own;
    timer.id = setTimeout(() => own.abort(), LIMIT_MS);
  });

  afterEach(() => {
    clearTimeout(timer.id);
    timer.id = undefined;
    abort.abort();
    vi.unstubAllEnvs();
    gh?.restore();
    gh = undefined;
  });

  it("stays a batch red: the monitor does not count it", async () => {
    // a retry must start with a live signal
    expect(abort.signal.aborted, "a retry must start with a live signal").toBe(false);
    const g = fakeGithub();
    gh = g;
    vi.stubEnv("FACTORY_HOME", join(g.tmp, "home"));
    vi.stubEnv("FACTORY_LOCK_DIR", join(g.tmp, "locks"));
    mkdirSync(join(g.tmp, "home"), { recursive: true });
    const runsDir = join(g.tmp, "runs");
    const runDir = join(runsDir, "r1");
    const config = ConfigSchema.parse({ protected_branches: [] });
    const snap = join(g.tmp, "run-at-cut.json");

    // A fake `node` first on PATH fails the first `area-lock release` (the one after the drop) and copies run.json then:
    // that is what the disk holds when the process dies at that point. Everything else goes to the real node.
    const bin = join(g.tmp, "cut-bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "node"), `#!/bin/sh\ncase "$1 $2" in */area-lock\\ release) if [ ! -e "${snap}" ]; then cp "${runDir}/run.json" "${snap}"; exit 1; fi;; esac\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);

    const setup = [
      "set -e",
      "git init -q -b develop",
      "git config user.name t && git config user.email t@t",
      "echo a > a.txt && git add . && git commit -qm start",
      "git checkout -q -b feature/6-x && echo f > f.txt && git add . && git commit -qm feature && git checkout -q develop",
      'git merge --no-ff -q -m "Merge #6: x" feature/6-x; own=$(git rev-parse HEAD)',
      'git commit --allow-empty -qm "Merge #7: y (batch)"; top=$(git rev-parse HEAD)',
      'echo feature/6-x > "{{run.dir}}/feature-branch"',
      `printf '{"id":"r1","items":[{"runId":"r1","issue":"6","commit":"%s"},{"runId":"r7","issue":"7","commit":"%s"}],"lo":0,"results":{},"started":%s000}' "$own" "$top" "$(date +%s)" > "{{run.dir}}/batch.json"`,
      'echo "$own" > "{{run.dir}}/test-own-merge"; echo "$top" > "{{run.dir}}/test-batch-top"',
      '"$FACTORY_TOOLS/area-lock" acquire "$FACTORY_RUN_ID" "{{run.dir}}" @develop --wait-sec 0',
    ].join("\n");
    const flow = parseFlow(JSON.stringify({
      name: "batch-red-resume",
      workspace: "empty",
      vars: { github_repo: "acme/app", issue: "6", develop_branch: "develop", feature_prefix: "feature/" },
      steps: [
        { id: "setup", type: "shell", run: setup, timeout_sec: 30 },
        { id: "test_develop", type: "shell", run: "printf '$ npm test\\n\\n=== summary ===\\nresult: FAILED (exit 1)\\n'; exit 1", on_failure: "red_develop", timeout_sec: 30 },
        { ...real("red_develop"), repo_access: undefined, sign: undefined, routes: [], on_success: undefined, on_failure: "fail", timeout_sec: 30 },
      ],
    }));

    const lockFiles = () => {
      const dir = join(lockRoot(), "acme_app");
      return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => readFileSync(join(dir, f), "utf8")) : [];
    };
    const holdsDevelop = () => lockFiles().some((t) => t.includes("@develop"));
    const wsGit = (dir: string, ...a: string[]) => spawnSync("git", a, { cwd: dir, encoding: "utf8" }).stdout.trim();

    // 1. The first run: the drop is made, the release fails, and the run ends there.
    const first = await runFlow(flow, { task: "t", repo: g.tmp, runsDir, claudeBin, config, runId: "r1", signal: abort.signal });
    expect(first.status).toBe("failed");
    expect(first.history.at(-1)?.id).toBe("red_develop");
    expect(first.history.at(-1)?.output).toMatch(/^BATCH_RED$/m);

    // 2. What the disk held at the cut: the run was still running, at red_develop, with no record of it.
    const cut = JSON.parse(readFileSync(snap, "utf8")) as { status: string; state: { next: string }; history: { id: string }[] };
    expect(cut.status).toBe("running");
    expect(cut.state.next).toBe("red_develop");
    expect(cut.history.map((h) => h.id)).toEqual(["setup", "test_develop"]);

    // 3. The drop moved develop back to the story's own merge; the batch commit is written down; develop is still held.
    const work = first.workdir ?? "";
    expect(work).not.toBe("");
    const own = readFileSync(join(runDir, "test-own-merge"), "utf8").trim();
    const top = readFileSync(join(runDir, "test-batch-top"), "utf8").trim();
    expect(own).not.toBe(top);
    expect(wsGit(work, "rev-parse", "HEAD")).toBe(own);
    expect(existsSync(join(runDir, "batch.json"))).toBe(false);
    expect(readFileSync(join(runDir, "batch-red-commit"), "utf8").trim()).toBe(top);
    expect(existsSync(join(runDir, "red-decision"))).toBe(false);

    // 4. The crash: the stored run is the copy from the cut, and the server marks it interrupted at its start. Its lock stays.
    copyFileSync(snap, join(runDir, "run.json"));
    expect(markRunInterrupted(runDir, { ownPidDead: true })).toBe(true);
    // the lock file of the run is kept for the resume (read directly: `area-lock list` would remove a lock of a run that is not running)
    expect(holdsDevelop()).toBe(true);

    // 5. The resume runs red_develop again: still a batch red, retest, no fixer, and develop is given up.
    const done: RunSummary = await resumeRun({ runsDir, runId: "r1", claudeBin, config, signal: abort.signal });
    expect(done.status, done.reason).toBe("succeeded");
    expect(done.history.map((h) => h.id)).toEqual(["setup", "test_develop", "red_develop"]);
    const output = done.history.at(-1)?.output ?? "";
    expect(output).toMatch(/^BATCH_RED$/m);
    expect(output).toMatch(/^RETEST\s*$/m);
    expect(output).not.toContain("fix attempt");
    expect(existsSync(join(runDir, "red-decision"))).toBe(false);
    expect(wsGit(work, "rev-parse", "HEAD")).toBe(own);
    expect(holdsDevelop()).toBe(false);

    // 6. The monitor: the batch red is left out, the other story's red alone does not make a finding.
    const detector = WORK_DETECTORS.find((d) => d.name === "develop-red");
    if (!detector) throw new Error("no develop-red check");
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
    const other = {
      runId: "r7", flow: "issue-gitflow", status: "failed", vars: { github_repo: "acme/app", issue: "7" },
      history: [
        { id: "test_develop", type: "shell", visit: 1, ok: false, output: "", startedAt: at(1), durationMs: 1 },
        { id: "red_develop", type: "shell", visit: 1, ok: true, output: "| The failing tests (from the test log), 1 in all:\n|   - tests/a.test.ts > t: x\n", startedAt: at(1), durationMs: 1 },
      ],
    } as unknown as RunSummary;
    const input = (runs: RunSummary[]) => ({ now: new Date(), asleep: false, config: ConfigSchema.parse({}).monitor, runs, watchers: [], log: [], queue: { pending: [], active: [], concurrency: 2 }, monitorId: "mon" }) as unknown as Parameters<typeof detector.run>[0];
    expect(detector.run(input([done, other]))).toEqual([]);

    // Control: the same run with a red_develop output that is not a batch red (unnamed tests) is counted with the other story.
    const control = { ...done, history: done.history.map((h) => (h.id === "red_develop" ? { ...h, output: "" } : h)) } as RunSummary;
    expect(detector.run(input([control, other]))).toHaveLength(1);
  });
});
