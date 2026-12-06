import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import type { DetectorInput } from "../src/monitor/detectors.js";
import { repairsSince, resetRepairMemory } from "../src/monitor/repair-log.js";
import { readRepairSubjects, repairFailed } from "../src/monitor/repair-state.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

// Gitflow: the conflict agent ends without a result. The work tree decides (check_merge); the check itself is tested in
// conflict-check-step.test.ts. Two cases: a clean merge goes on to the tests, markers left stop the run and ask once.
const REPO = "acme/app";
const LABELS = { working: "Factory_working", done: "Factory_done", needs_info: "Factory_needs_info", waiting: "Factory_waiting", failed: "Factory_ERROR" };
const VARS = { test_cmd: "true", reuse_test_results: "no", docs_required: "docs/CHANGELOG.md", union_merge_files: "docs/CHANGELOG.md" };
const FAKES = ["FAKE_SIZE", "FAKE_AREAS", "FAKE_RISK", "FAKE_GH_COMMENTS", "FAKE_ISSUE_PLAN", "FAKE_RESOLVE_NO_RESULT"];

beforeAll(() => {
  process.env.FACTORY_CODEX_BIN = resolve("tests/fixtures/fake-codex.mjs");
  process.env.AREA_LOCK_POLL_MS = "100";
});

describe("gitflow: the conflict agent ends without a result", () => {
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

  /** An earlier run finished the story on its feature branch; develop then moved on in the same file. */
  const conflictingDevelop = () => {
    const wc = join(gh.tmp, "wc");
    const git = (...a: string[]) => spawnSync("git", a, { cwd: wc, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
    spawnSync("git", ["clone", "-q", gh.remote, wc]);
    git("checkout", "-q", "-b", "develop"); git("push", "-q", "origin", "develop");
    git("checkout", "-q", "-b", "feature/5-add-a-feature");
    writeFileSync(join(wc, "feature.txt"), "implemented #5 by the earlier run\n");
    git("add", "."); git("commit", "-q", "-m", "Resolve #5: Add a feature"); git("push", "-q", "origin", "feature/5-add-a-feature");
    git("checkout", "-q", "develop");
    writeFileSync(join(wc, "feature.txt"), "other work that landed on develop\n");
    git("add", "."); git("commit", "-q", "-m", "Merge #9: other work"); git("push", "-q", "origin", "develop");
  };
  let developBefore = "";
  const start = async () => {
    conflictingDevelop();
    developBefore = gh.remoteGit("rev-parse", "develop");
    process.env.FAKE_GH_ISSUES = JSON.stringify([{ number: 5, title: "issue 5", labels: [{ name: "Factory_go" }] }]);
    await new Watcher(WatcherSchema.parse({
      id: "go", github_repo: REPO, label: "Factory_go", flow: "issue-gitflow",
      status_labels: LABELS, remove_on_done: ["Factory_go"], dependency_done_labels: ["Factory_done"], vars: VARS,
    }), { scheduler, runsDir: runsDir(), repo: gh.tmp, log: () => {} }).tick();
    await scheduler.idle();
    return scheduler.list().find((s) => s.flow === "issue-gitflow")!;
  };
  const findings = () => repairFailed.run({ repairs: readRepairSubjects() } as unknown as DetectorInput);

  it("a clean merge is committed, tested and pushed, with one repair line and no notice", async () => {
    process.env.FAKE_RESOLVE_NO_RESULT = "clean";
    const began = Date.now() - 1000;
    const run = await start();
    expect(run.status, run.reason).toBe("succeeded");
    const ids = run.history.map((h) => h.id);
    expect(run.history.find((h) => h.id === "resolve_conflicts")!.error).toMatch(/no result/);
    const at = (id: string) => ids.indexOf(id);
    expect(at("check_merge")).toBeGreaterThan(at("resolve_conflicts"));
    expect(at("test_develop")).toBeGreaterThan(at("check_merge"));
    expect(at("push_develop")).toBeGreaterThan(at("test_develop"));
    expect(ids).not.toContain("finish_merge");
    const merged = gh.remoteGit("show", "develop:feature.txt");
    expect(merged).toContain("implemented #5 by the earlier run");
    expect(merged).toContain("other work that landed on develop");
    const lines = repairsSince(began).filter((e) => e.repair.startsWith("conflict-tree"));
    expect(lines.map((e) => [e.repair, e.result, e.class])).toEqual([["conflict-tree-clean", "done", "auto"]]);
    expect(findings()).toEqual([]);
  }, 120_000);

  it("markers left stop the run at check_merge, nothing is pushed, and one notice is raised", async () => {
    process.env.FAKE_RESOLVE_NO_RESULT = "markers";
    const began = Date.now() - 1000;
    const run = await start();
    expect(run.status).toBe("failed");
    const failed = run.history.filter((h) => !h.ok).map((h) => h.id);
    expect(failed).toEqual(["resolve_conflicts", "check_merge"]);
    expect(run.history.find((h) => h.id === "check_merge")!.output).toContain("feature.txt");
    expect(run.history.map((h) => h.id)).not.toContain("push_develop");
    expect(gh.remoteGit("rev-parse", "develop")).toBe(developBefore);
    const lines = repairsSince(began).filter((e) => e.repair.startsWith("conflict-tree"));
    expect(lines.map((e) => [e.repair, e.result])).toEqual([["conflict-tree-left", "failed"]]);
    expect(findings()).toHaveLength(1);
  }, 120_000);
});
