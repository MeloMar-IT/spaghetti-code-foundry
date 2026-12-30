import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { cleanupStory, story } from "./helpers/risky-story.js";

// finish_back gives up a merge only when it really ended (#2067); each case runs the step alone in a real git repository.
const extra: string[] = [];
afterAll(() => {
  cleanupStory();
  for (const d of extra.splice(0)) rmSync(d, { recursive: true, force: true });
});

const flow = loadFlow("issue-gitflow", process.cwd()).flow;
type Story = ReturnType<typeof story>;
const step = (st: Story, fakeTools?: string) =>
  runShellStepAlone({
    flow, stepId: "finish_back", workspace: st.dir, runDir: st.runDir, runId: "r1", fakeTools,
    vars: { develop_branch: "develop", main_branch: "main", feature_prefix: "feature/", github_repo: "local:x", issue: "6", test_slots: "0" },
  });
const mergeHead = (st: Story) => st.git("rev-parse", "-q", "--verify", "MERGE_HEAD");

/** develop and the feature branch changed src/c.ts differently; develop is left in the merge, unresolved. */
function unresolved(st: Story, failures?: number) {
  st.write("src/c.ts", "feature\n");
  st.commit("feature side");
  st.git("checkout", "-q", "develop");
  st.write("src/c.ts", "develop\n");
  st.commit("develop side");
  st.git("merge", "-q", "--no-ff", "-m", "Merge #6", "feature/6-x");
  if (failures !== undefined) writeFileSync(st.file("back-unresolved"), `${failures}\n`);
}
const lock = (st: Story) => writeFileSync(join(st.dir, ".git", "index.lock"), "");
const marker = /^MERGE_NOT_ABORTED$/m;

function fakeGit(abortExit: number): string {
  const folder = mkdtempSync(join(tmpdir(), "fake-git-"));
  extra.push(folder);
  const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  const file = join(folder, "git");
  writeFileSync(file, `#!/bin/sh\nif [ "$1" = merge ] && [ "$2" = --abort ]; then exit ${abortExit}; fi\nexec "${real}" "$@"\n`);
  chmodSync(file, 0o755);
  return folder;
}

describe.concurrent("finish_back: a second failure gives up only a merge that ended", () => {
  it("stops when the abort is blocked by a lock", async () => {
    const st = story();
    unresolved(st, 1);
    lock(st);
    const r = await step(st);
    expect(r.exitCode).toBe(0);
    expect(r.output).toMatch(marker);
    expect(r.output).toContain("--from finish_back");
    expect(r.output).not.toMatch(/^DEVELOP_BEHIND:/m);
    expect(existsSync(st.file("develop-behind"))).toBe(false);
    expect(mergeHead(st)).not.toBe("");
  });

  it("stops when the abort exits 0 but the merge is still pending", async () => {
    const st = story();
    unresolved(st, 1);
    const r = await step(st, fakeGit(0));
    expect(r.output).toMatch(marker);
    expect(r.output).not.toMatch(/^DEVELOP_BEHIND:/m);
    expect(existsSync(st.file("develop-behind"))).toBe(false);
    expect(mergeHead(st)).not.toBe("");
  });

  it("gives up develop when the abort works", async () => {
    const st = story();
    unresolved(st, 1);
    const r = await step(st);
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain("DEVELOP_BEHIND: the conflicts could not be resolved");
    expect(r.output).not.toMatch(marker);
    expect(readFileSync(st.file("develop-behind"), "utf8")).toContain("the conflicts could not be resolved");
    expect(mergeHead(st)).toBe("");
    expect(st.git("diff", "--name-only", "--diff-filter=U")).toBe("");
  });

  it("reports develop behind when no merge is pending any more", async () => {
    const st = story();
    unresolved(st, 1);
    st.git("merge", "--abort");
    const r = await step(st);
    expect(r.output).toMatch(/^DEVELOP_BEHIND:/m);
    expect(r.output).not.toMatch(marker);
  });

  it("the advertised recovery (resolve, stage, remove the lock, resume) commits the merge", async () => {
    const st = story();
    unresolved(st, 1);
    lock(st);
    const first = await step(st);
    expect(first.output).toMatch(marker);
    expect(first.output).toContain("without committing");
    rmSync(join(st.dir, ".git", "index.lock"));
    st.write("src/c.ts", "resolved\n");
    st.git("add", "-A");
    const r = await step(st);
    expect(r.output).toContain("merge committed after resolving conflicts");
    expect(r.output).not.toMatch(/^DEVELOP_BEHIND:/m);
    expect(st.git("rev-list", "--parents", "-n", "1", "HEAD").split(" ")).toHaveLength(3);
    expect(existsSync(st.file("develop-behind"))).toBe(false);
  });

  it("stops when the abandonment cannot be recorded", async () => {
    const st = story();
    unresolved(st, 1);
    mkdirSync(st.file("develop-behind.tmp"));
    const r = await step(st);
    expect(r.output).toMatch(marker);
    expect(r.output).not.toMatch(/^DEVELOP_BEHIND:/m);
    expect(existsSync(st.file("develop-behind"))).toBe(false);
  });

  it("stops when the failure count cannot be written", async () => {
    const st = story();
    unresolved(st, 1);
    mkdirSync(st.file("back-unresolved.tmp"));
    const r = await step(st);
    expect(r.output).toMatch(marker);
    expect(mergeHead(st)).not.toBe("");
  });

  it("the first failure still goes back to the agent", async () => {
    const st = story();
    unresolved(st);
    const r = await step(st);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("still unresolved");
    expect(r.output).not.toMatch(marker);
    expect(mergeHead(st)).not.toBe("");
    expect(readFileSync(st.file("back-unresolved"), "utf8").trim()).toBe("1");
  });

  it("routes MERGE_NOT_ABORTED to fail, before DEVELOP_BEHIND", () => {
    const routes = (flow.steps.find((s) => s.id === "finish_back") as { routes?: unknown[] }).routes;
    expect(routes?.[0]).toEqual({ if: "^MERGE_NOT_ABORTED\\s*$", goto: "fail" });
    expect(routes).toContainEqual({ if: "^DEVELOP_BEHIND:", goto: "hotfix_done" });
  });
});
