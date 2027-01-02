import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addRepo, reposPath, setRepoSettings } from "../src/auth/repos.js";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

// Runs of one skill library work at the same time: only the publish turn, and runs for the same skill, take turns. Two end-to-end cases with
// the fakes (claude, scf, gh, a bare remote); the decisions of each step are tested alone in tests/skill-write-turns.test.ts.
const REPO = "acme/app";
const DEMO = resolve("tests/fixtures/skill-write/demo-skill");
const LABELS = { working: "Factory_working", done: "Factory_done", needs_info: "Factory_needs_info", waiting: "Factory_waiting", failed: "Factory_ERROR" };
const FAKES = ["FAKE_SKILL_PLAN", "FAKE_SKILL_SRC", "FAKE_SKILL_NAME", "FAKE_SKILL_REVIEW", "FAKE_SKILL_INDEX", "FAKE_SCF_EFFECT", "FAKE_GH_ISSUE_BODIES", "FAKE_SCF_LOG", "FAKE_GH_COMMENTS", "FACTORY_CLI_BIN", "AREA_LOCK_POLL_MS"];

describe("skill-write runs of one library at the same time", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let scheduler: Scheduler;
  const config = ConfigSchema.parse({ protected_branches: ["main"], concurrency: 3 });
  const runsDir = () => join(gh.tmp, "runs");

  beforeEach(() => {
    gh = fakeGithub();
    scheduler = new Scheduler({ runsDir: runsDir(), config: () => config, claudeBin });
    for (const k of FAKES) delete process.env[k];
    const bin = join(gh.tmp, "fake-scf.sh");
    writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${resolve("tests/fixtures/fake-scf.mjs")}" "$@"\n`);
    chmodSync(bin, 0o755);
    // a turn that is not free is asked again every 50 ms instead of every 15 s
    Object.assign(process.env, { FACTORY_CLI_BIN: bin, FAKE_SCF_LOG: join(gh.tmp, "scf.log"), FAKE_SKILL_SRC: DEMO, FAKE_SKILL_INDEX: "1", AREA_LOCK_POLL_MS: "50" });
    rmSync(reposPath(), { force: true });
    const rec = addRepo("11111111-1111-4111-8111-111111111111", `https://github.com/${REPO}`, { ownerOk: () => true });
    setRepoSettings(rec.id, { kind: "skill-library" });
    // the index and the changelog of the library, which every run adds a line to
    const dir = mkdtempSync(join(gh.tmp, "wc-"));
    execFileSync("git", ["clone", "-q", gh.remote, dir]);
    writeFileSync(join(dir, "README.md"), "# Skills\n\n- old\n");
    writeFileSync(join(dir, "CHANGELOG.md"), "# Changes\n\n- old\n");
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["commit", "-qm", "Index and changelog"], { cwd: dir });
    execFileSync("git", ["push", "-q", "origin", "main"], { cwd: dir });
  });
  afterEach(async () => {
    // stop every run still going and wait until its processes have ended, before the fixtures and the environment are put back
    const live = scheduler.list().filter((s) => s.status === "running" || s.status === "waiting").map((s) => s.runId);
    if (live.length) await scheduler.interrupt(live, 10_000);
    await scheduler.idle();
    for (const k of FAKES) delete process.env[k];
    gh.restore();
  });

  const watcher = () => new Watcher(WatcherSchema.parse({
    id: "sw", github_repo: REPO, label: "Skill_write", flow: "skill-write", max_per_tick: 3,
    status_labels: LABELS, remove_on_done: ["Skill_write"], vars: {},
  }), { scheduler, runsDir: runsDir(), repo: gh.tmp, log: () => {} });
  /** Issues with a body that names the skill (the fake plan reads the line). */
  const issues = (skills: Record<number, string>) => {
    process.env.FAKE_GH_ISSUES = JSON.stringify(Object.keys(skills).map((n) => ({ number: Number(n), title: `Skill ${n}`, body: "", labels: [{ name: "Skill_write" }] })));
    process.env.FAKE_GH_ISSUE_BODIES = JSON.stringify(Object.fromEntries(Object.entries(skills).map(([n, s]) => [n, `Please write the skill.\nFAKE_PLAN_SKILL ${s}\n`])));
  };
  const runOf = (issue: string) => scheduler.list().find((s) => s.flow === "skill-write" && s.vars.issue === issue)!;
  /** Until every run of these issues has ended (the watcher submits them after the tick returns). */
  const finish = async (issueNumbers: string[]) => {
    for (let i = 0; i < 1200; i++) {
      await scheduler.idle();
      const runs = issueNumbers.map((n) => scheduler.list().find((s) => s.flow === "skill-write" && s.vars.issue === n));
      if (runs.every((r) => r && ["succeeded", "failed", "stopped"].includes(r.status))) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`the runs did not end: ${JSON.stringify(scheduler.list().map((s) => [s.vars.issue, s.status, s.reason, s.history.map((h) => h.id).join(">"), s.history.at(-1)?.output?.slice(0, 200)]))}`);
  };
  const mainLog = () => gh.remoteGit("log", "--format=%s", "main").trim().split("\n");
  const file = (path: string) => gh.remoteGit("show", `main:${path}`);
  const at = (run: ReturnType<typeof runOf>, id: string) => run.history.find((h) => h.id === id)!;
  const start = (run: ReturnType<typeof runOf>, id: string) => Date.parse(at(run, id).startedAt);
  const end = (run: ReturnType<typeof runOf>, id: string) => start(run, id) + at(run, id).durationMs;

  it("three skills are written at the same time, and each adds its skill and its index lines on main", async () => {
    issues({ 11: "alpha-skill", 12: "beta-skill", 13: "gamma-skill" });
    await watcher().tick();
    await finish(["11", "12", "13"]);
    const runs = ["11", "12", "13"].map((n) => runOf(n));
    for (const r of runs) {
      expect(r.reason, r.runId).toBeUndefined();
      expect(r.status, r.runId).toBe("succeeded");
    }
    // one commit per skill on top of the seed, each folder is the tree its run measured
    expect(mainLog().slice(0, 3).sort((a, b) => (a < b ? -1 : 1))).toEqual(["Add skill alpha-skill (#11)", "Add skill beta-skill (#12)", "Add skill gamma-skill (#13)"]);
    for (const [r, name] of [[runs[0]!, "alpha-skill"], [runs[1]!, "beta-skill"], [runs[2]!, "gamma-skill"]] as const) {
      const measured = /^SKILL_TREE: (\w+)$/m.exec(at(r, "measure").output)![1];
      expect(gh.remoteGit("rev-parse", `main:skills/${name}`).trim(), name).toBe(measured);
    }
    for (const f of ["README.md", "CHANGELOG.md"]) {
      expect(file(f), f).not.toContain("<<<<<<<");
      for (const name of ["alpha-skill", "beta-skill", "gamma-skill"]) expect(file(f).split("\n"), `${f} ${name}`).toContain(`- ${name}`);
      expect(file(f).split("\n")).toContain("- old");
    }
    // at the same time: every run had started before any run had published (one after the other, the last run would start after the first one was done)
    const firstPublished = Math.min(...runs.map((r) => end(r, "publish")));
    for (const r of runs) expect(start(r, "clone"), r.runId).toBeLessThan(firstPublished);
    // and they did not wait for each other's turn of a skill: the names differ
    for (const r of runs) expect(at(r, "skill_base").output).toContain("SKILL_TURN: ok");
  }, 180_000);

  it("two runs for the same skill take turns: the second starts again from the newest main and changes the skill", async () => {
    issues({ 21: "beta-skill", 22: "beta-skill" });
    await watcher().tick();
    await finish(["21", "22"]);
    const runs = ["21", "22"].map((n) => runOf(n));
    for (const r of runs) {
      expect(r.reason, r.runId).toBeUndefined();
      expect(r.status, r.runId).toBe("succeeded");
    }
    // the run that waited: its skill_base said again, and it cloned twice
    const second = runs.find((r) => r.history.some((h) => h.id === "skill_base" && /^SKILL_TURN: again$/m.test(h.output)))!;
    expect(second).toBeDefined();
    const first = runs.find((r) => r !== second)!;
    expect(second.history.filter((h) => h.id === "clone")).toHaveLength(2);
    expect(second.history.map((h) => h.id).filter((i) => i === "skill_turn" || i === "skill_base")).toEqual(["skill_turn", "skill_base", "skill_turn", "skill_base"]);
    expect(first.history.filter((h) => h.id === "clone")).toHaveLength(1);
    expect(mainLog().slice(0, 2)).toEqual([`Change skill beta-skill (#${second.vars.issue})`, `Add skill beta-skill (#${first.vars.issue})`]);
    expect(file("skills/beta-skill/SKILL.md")).toMatch(/^version: 1\.0\.1$/m);
    // the first run was done before the second one took the turn
    expect(end(first, "publish")).toBeLessThan(start(second, "skill_base"));
  }, 180_000);
});
