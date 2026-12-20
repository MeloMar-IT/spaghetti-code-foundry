import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { listRunBriefs, loadRun } from "../src/engine/state.js";
import { cloneStepBefore, restoreWorkspace } from "../src/engine/workspace.js";
import { cleanWorkspaces } from "../src/engine/workspace-cleanup.js";
import { parseFlow } from "../src/flow/load.js";
import { adminRun, userRun } from "../src/server/user-view.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdio: "ignore" });

let tmp: string;
let source: string;
let runsDir: string;
let gate: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "ws-resume-"));
  source = join(tmp, "source");
  runsDir = join(tmp, "runs");
  gate = join(tmp, "gate");
  mkdirSync(source);
  git(source, "init", "-q");
  writeFileSync(join(source, "hello.txt"), "hello");
  git(source, "add", ".");
  git(source, "commit", "-q", "-m", "first");
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

// The shape of the shipped flows: a clone step that is safe to run again, then a step that needs the files.
const flow = () => parseFlow(`name: clone-then-use
workspace: empty
steps:
  - id: pull_repo
    type: shell
    run: |
      if [ -d .git ]; then git fetch -q origin; else git clone -q -- "${source}" .; fi
      git log --oneline -1
  - id: use
    type: shell
    run: |
      test -f hello.txt && ! test -e "${gate}"
`);

describe("a run whose workspace the clean-up removed", () => {
  it("clones again when it is resumed, and the run page says the workspace was removed", async () => {
    writeFileSync(gate, "");
    const config = ConfigSchema.parse({ protected_branches: [] });
    const failed = await runFlow(flow(), { task: "t", repo: source, runsDir, config });
    expect(failed.status).toBe("failed");
    expect(failed.state.next).toBe("use");
    const first = join(failed.runDir, "workspace");
    expect(existsSync(join(first, ".git"))).toBe(true);

    // ten days later the clean-up removes the workspace
    const later = Date.now() + 10 * 86_400_000;
    const r = await cleanWorkspaces({
      runsDir, days: () => 3, now: () => later, isBusy: () => false, isScheduled: () => false, holders: () => new Set(), yieldTurn: async () => {},
      candidates: (m) => listRunBriefs(runsDir).filter(m),
    });
    expect(r.removed).toEqual([failed.runId]);
    expect(existsSync(first)).toBe(false);
    const stored = loadRun(runsDir, failed.runId)!;
    expect(stored.workspaceRemovedAt).toBeDefined();
    expect(adminRun(stored).workspaceNote).toContain("A resume clones the repository again");
    expect(userRun(stored as never)).toMatchObject({ workspaceRemovedAt: stored.workspaceRemovedAt, workspaceNote: expect.stringContaining("removed to free disk space") });

    // a resume makes the folder again, goes back to the clone step, and the run goes on
    rmSync(gate);
    const done = await resumeRun({ runId: failed.runId, runsDir, config });
    expect(done.status).toBe("succeeded");
    expect(readFileSync(join(first, "hello.txt"), "utf8")).toBe("hello");
    expect(done.workspaceRemovedAt).toBeUndefined();
    expect(loadRun(runsDir, failed.runId)!.workspaceRemovedAt).toBeUndefined();
    expect(readFileSync(join(done.runDir, "live.log"), "utf8")).toContain("removed to free disk space");
  });

  it("can be resumed while the old workspace is still being deleted", async () => {
    writeFileSync(gate, "");
    const config = ConfigSchema.parse({ protected_branches: [] });
    const failed = await runFlow(flow(), { task: "t", repo: source, runsDir, config });
    const workspace = join(failed.runDir, "workspace");
    let started!: () => void;
    let finish!: () => void;
    const deleting = new Promise<void>((r) => (started = r));
    const released = new Promise<void>((r) => (finish = r));
    const later = Date.now() + 10 * 86_400_000;
    const cleaning = cleanWorkspaces({
      runsDir, days: () => 3, now: () => later, isBusy: () => false, isScheduled: () => false, holders: () => new Set(), yieldTurn: async () => {},
      candidates: (m) => listRunBriefs(runsDir).filter(m),
      remove: async (dir) => {
        started();
        await released;
        rmSync(dir, { recursive: true, force: true });
      },
    });
    try {
      await deleting;
      rmSync(gate);
      expect((await resumeRun({ runId: failed.runId, runsDir, config })).status).toBe("succeeded");
      expect(readFileSync(join(workspace, "hello.txt"), "utf8")).toBe("hello");
    } finally {
      finish();
      await cleaning;
    }
    expect(readFileSync(join(workspace, "hello.txt"), "utf8")).toBe("hello");
    expect(existsSync(join(failed.runDir, "workspace.removing"))).toBe(false);
    expect(loadRun(runsDir, failed.runId)!.workspaceRemovedAt).toBeUndefined();
  });

  it("restoreWorkspace makes only the run's own workspace folder", () => {
    const runDir = join(tmp, "run-a");
    mkdirSync(runDir);
    const s = { runDir, workdir: join(runDir, "workspace"), flowDef: { workspace: "empty" } };
    expect(restoreWorkspace(s)).toBe(true);
    expect(existsSync(s.workdir)).toBe(true);
    expect(restoreWorkspace(s)).toBe(false); // already there
    expect(restoreWorkspace({ ...s, workdir: join(tmp, "somewhere-else") })).toBe(false); // not the run's own folder
    expect(existsSync(join(tmp, "somewhere-else"))).toBe(false);
    expect(restoreWorkspace({ runDir, flowDef: {} })).toBe(false);
  });

  it("goes back to the first step that clones", () => {
    const steps = [
      { id: "plan", type: "agent" },
      { id: "pull_repo", type: "shell", run: 'if [ -d .git ]; then git fetch; else gh repo clone "$R" .; fi' },
      { id: "build", type: "shell", run: "make" },
    ];
    expect(cloneStepBefore(steps, "build")).toBe("pull_repo");
    expect(cloneStepBefore(steps, "pull_repo")).toBe("pull_repo");
    expect(cloneStepBefore(steps, "plan")).toBeUndefined();
    expect(cloneStepBefore(steps, "nope")).toBeUndefined();
  });
});
