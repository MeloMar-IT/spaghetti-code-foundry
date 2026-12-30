import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { cleanupStory, story } from "./helpers/risky-story.js";

// finish_back gives up a merge only when it really ended (#2067); each case runs the step alone in a real git repository.
// test-budget: every case builds its own real git repository and runs the real shell step (git and sh); the cases run concurrently, but on a loaded machine the file takes longer than 20 s.
const extra: string[] = [];
afterAll(() => {
  cleanupStory();
  for (const d of extra.splice(0)) rmSync(d, { recursive: true, force: true });
});

const flow = loadFlow("issue-gitflow", process.cwd()).flow;
type Story = ReturnType<typeof story>;
const step = (st: Story, fakeTools?: string, outputs?: Array<[string, string]>) =>
  runShellStepAlone({
    flow, stepId: "finish_back", workspace: st.dir, runDir: st.runDir, runId: "r1", fakeTools, outputs,
    vars: { develop_branch: "develop", main_branch: "main", feature_prefix: "feature/", github_repo: "local:x", issue: "6", test_slots: "0" },
  });
const mergeHead = (st: Story) => st.git("rev-parse", "-q", "--verify", "MERGE_HEAD");

/** develop and the feature branch changed src/c.ts differently; develop is left in the merge, unresolved. */
function unresolved(st: Story, failures?: number, record = `${failures} 0 0`, file = "src/c.ts") {
  st.write(file, "feature\n");
  st.commit("feature side");
  st.git("checkout", "-q", "develop");
  st.write(file, "develop\n");
  st.commit("develop side");
  st.git("merge", "-q", "--no-ff", "-m", "Merge #6", "feature/6-x");
  if (failures !== undefined) writeFileSync(st.file("back-repairs"), `${record}\n`);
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

  it("stops when the repair count cannot be written", async () => {
    const st = story();
    unresolved(st, 1);
    mkdirSync(st.file("back-repairs.tmp"));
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
    expect(readFileSync(st.file("back-repairs"), "utf8").trim()).toBe("1 0 0");
  });

  it("routes MERGE_NOT_ABORTED to fail, before DEVELOP_BEHIND", () => {
    const routes = (flow.steps.find((s) => s.id === "finish_back") as { routes?: unknown[] }).routes;
    expect(routes?.[0]).toEqual({ if: "^MERGE_NOT_ABORTED\\s*$", goto: "fail" });
    expect(routes).toContainEqual({ if: "^DEVELOP_BEHIND:", goto: "hotfix_done" });
  });
});

type Outputs = Array<[string, string]>;
const same: Outputs = [["merge_back", ""], ["resolve_back", ""]];
const later: Outputs = [["merge_back", ""], ["resolve_back", ""], ["finish_back", ""], ["resolve_back", ""]];
const round2: Outputs = [["merge_back", ""], ["resolve_back", ""], ["merge_back", ""], ["resolve_back", ""]];
const record = (st: Story) => readFileSync(st.file("back-repairs"), "utf8").trim();

describe.concurrent("finish_back: the repair count (#2028)", () => {
  it("counts every failure when only merge_back is in the history (empty resolve_back position)", async () => {
    const st = story();
    unresolved(st);
    const only: Outputs = [["merge_back", ""]];
    expect((await step(st, undefined, only)).exitCode).toBe(1);
    expect(record(st)).toBe("1 0 1");
    const second = await step(st, undefined, only);
    expect(second.output).toMatch(/^DEVELOP_BEHIND:/m);
    expect(mergeHead(st)).toBe("");
  });

  it("three tries of the same repair count once", async () => {
    const st = story();
    // script-level check: the unresolved file is named 503.txt in the repository, so the output that names it looks like an outage;
    // the engine's outage retries of this step are driven in tests/hotfix-finish-back-engine.test.ts
    unresolved(st, undefined, undefined, "503.txt");
    for (let i = 0; i < 3; i++) {
      const r = await step(st, undefined, same);
      expect(r.exitCode).toBe(1);
      expect(r.output).toContain("still unresolved");
      expect(r.output).not.toMatch(/^DEVELOP_BEHIND:/m);
    }
    expect(mergeHead(st)).not.toBe("");
    expect(record(st)).toBe("1 2 1");
  });

  it("a later repair in the same round gives up", async () => {
    const st = story();
    unresolved(st, 1, "1 2 1");
    const r = await step(st, undefined, later);
    expect(r.output).toMatch(/^DEVELOP_BEHIND:/m);
    expect(mergeHead(st)).toBe("");
  });

  it("a new merge_back round starts again at 1", async () => {
    const st = story();
    unresolved(st, 1, "1 2 1");
    const r = await step(st, undefined, round2);
    expect(r.exitCode).toBe(1);
    expect(r.output).not.toMatch(/^DEVELOP_BEHIND:/m);
    expect(mergeHead(st)).not.toBe("");
    expect(record(st)).toBe("1 4 3");
  });

  it("ignores an old back-unresolved counter", async () => {
    for (const old of ["1", "2"]) {
      const st = story();
      unresolved(st);
      writeFileSync(st.file("back-unresolved"), `${old}\n`);
      const r = await step(st, undefined, same);
      expect(r.exitCode).toBe(1);
      expect(r.output).not.toMatch(/^DEVELOP_BEHIND:/m);
      expect(mergeHead(st)).not.toBe("");
      expect(readFileSync(st.file("back-unresolved"), "utf8").trim()).toBe(old);
    }
  });

  it("reads a corrupt count as 0", async () => {
    const st = story();
    unresolved(st, 1, "x 9 1");
    const r = await step(st, undefined, later);
    expect(r.exitCode).toBe(1);
    expect(mergeHead(st)).not.toBe("");
  });

  it("stops when the record cannot be read", async () => {
    const st = story();
    unresolved(st);
    mkdirSync(st.file("back-repairs"));
    const r = await step(st, undefined, same);
    expect(r.output).toMatch(marker);
    expect(mergeHead(st)).not.toBe("");
  });

  it("keeps the earlier record when the new one cannot be written", async () => {
    const st = story();
    unresolved(st, 1, "1 2 1");
    mkdirSync(st.file("back-repairs.tmp"));
    const r = await step(st, undefined, later);
    expect(r.output).toMatch(marker);
    expect(mergeHead(st)).not.toBe("");
    expect(record(st)).toBe("1 2 1");
  });

  it("the script does not use back-unresolved", () => {
    const run = (flow.steps.find((s) => s.id === "finish_back") as { run: string }).run;
    expect(run).not.toContain("back-unresolved");
  });
});
