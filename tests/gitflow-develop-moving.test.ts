import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import type { DetectorInput } from "../src/monitor/detectors.js";
import { repairsSince, resetRepairMemory } from "../src/monitor/repair-log.js";
import { readRepairSubjects, repairedSubjects, repairFailed } from "../src/monitor/repair-state.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

// Gitflow, develop keeps moving: after 3 moves the run waits for a quiet moment and tries once more; if develop moves
// again it stops and asks once. (The shell step alone is tested in wait-quiet-develop-step.test.ts.)
const REPO = "acme/app";
const LABELS = { working: "Factory_working", done: "Factory_done", needs_info: "Factory_needs_info", waiting: "Factory_waiting", failed: "Factory_ERROR" };
// On the merge commit of #6, the first 4 test runs push an empty commit to develop, so the push that follows is rejected.
const moves = (file: string) => [
  's=$(git log -1 --format=%s)',
  `case "$s" in "Merge #6:"*) n=$(cat "${file}" 2>/dev/null || echo 0); if [ "$n" -lt 4 ]; then git fetch -q origin develop && c=$(git -c user.name=t -c user.email=t@t commit-tree "FETCH_HEAD^{tree}" -p FETCH_HEAD -m other) && git push -q origin "$c:refs/heads/develop" && echo $((n + 1)) > "${file}" || exit 1; fi;; esac`,
].join("; ");
const ENV = { AREA_LOCK_POLL_MS: "100", FACTORY_DEVELOP_SETTLE_SEC: "0.2", FACTORY_DEVELOP_QUIET_POLL_SEC: "0.1" };
const FAKES = ["FAKE_SIZE", "FAKE_AREAS", "FAKE_RISK", "FAKE_GH_COMMENTS", "FAKE_ISSUE_PLAN"];

beforeAll(() => {
  process.env.FACTORY_CODEX_BIN = resolve("tests/fixtures/fake-codex.mjs");
  Object.assign(process.env, ENV);
});

describe("gitflow: develop keeps moving", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let scheduler: Scheduler;
  const config = ConfigSchema.parse({ protected_branches: ["main"] });
  const runsDir = () => join(gh.tmp, "runs");

  beforeEach(() => {
    gh = fakeGithub();
    process.env.FACTORY_LOCK_DIR = join(gh.tmp, "locks");
    scheduler = new Scheduler({ runsDir: runsDir(), config: () => config, claudeBin });
    for (const k of FAKES) delete process.env[k];
    resetRepairMemory();
  });
  afterEach(() => gh.restore());

  it("waits after 3 moves, tries once more, then raises one notice; a resume lands the work and resolves it", async () => {
    const vars = { test_cmd: moves(join(gh.tmp, "moves")), reuse_test_results: "no", docs_required: "docs/CHANGELOG.md", union_merge_files: "docs/CHANGELOG.md" };
    process.env.FAKE_GH_ISSUES = JSON.stringify([{ number: 6, title: "issue 6", labels: [{ name: "Factory_go" }] }]);
    const began = Date.now() - 1000;
    await new Watcher(WatcherSchema.parse({
      id: "go", github_repo: REPO, label: "Factory_go", flow: "issue-gitflow",
      status_labels: LABELS, remove_on_done: ["Factory_go"], dependency_done_labels: ["Factory_done"], vars,
    }), { scheduler, runsDir: runsDir(), repo: gh.tmp, log: () => {} }).tick();
    await scheduler.idle();
    const runOf = () => scheduler.list().find((s) => s.flow === "issue-gitflow")!;
    const run = runOf();
    expect(run.status, run.reason).toBe("failed");
    const outputs = (id: string) => run.history.filter((h) => h.id === id).map((h) => h.output ?? "");
    expect(outputs("push_develop")).toHaveLength(4);
    expect(outputs("wait_quiet_develop")).toHaveLength(4);
    expect(outputs("wait_quiet_develop")[2]).toContain("waiting for a quiet moment");
    expect(outputs("wait_quiet_develop")[3]).toContain("develop was not changed");
    expect(gh.remoteGit("log", "--format=%s", "develop")).not.toContain("Merge #6");
    expect(gh.remoteGit("branch", "--list", "feature/*")).toContain("feature/6-");
    const locks = spawnSync(resolve("tools/area-lock"), ["list"], { encoding: "utf8", env: { ...process.env, FACTORY_VAR_GITHUB_REPO: REPO } }).stdout;
    expect(locks).not.toContain("@develop");
    const logged = () => repairsSince(began).filter((e) => e.repair === "develop-kept-moving");
    const findings = () => repairFailed.run({ repairs: readRepairSubjects() } as unknown as DetectorInput);
    expect(logged().map((e) => e.result)).toEqual(["failed"]);
    expect(findings()).toHaveLength(1);

    scheduler.submit({ kind: "resume", runId: run.runId }, { source: "ui" });
    await scheduler.idle();
    expect(runOf().status, runOf().reason).toBe("succeeded");
    expect(gh.remoteGit("log", "--format=%s", "develop")).toContain("Merge #6:");
    expect(readFileSync(join(runsDir(), run.runId, "develop-moves"), "utf8")).toContain("moves=4\n");
    expect(logged().map((e) => e.result).sort()).toEqual(["done", "failed"]);
    expect(findings()).toEqual([]);
    expect(repairedSubjects(readRepairSubjects())).toContain(logged()[0]!.subject);
  }, 180_000);
});
