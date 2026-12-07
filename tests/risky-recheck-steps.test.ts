import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { approve, readStale, RISKY_STALE_FILE } from "../src/engine/risky-approval.js";
import { loadFlow } from "../src/flow/load.js";
import type { ShellStep } from "../src/flow/schema.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { cleanupStory, story } from "./helpers/risky-story.js";

afterAll(cleanupStory);

// The shell steps that decide about the reliability approval (#1130), each run alone in a real git repository: the commit,
// the approval, the five repair steps, the gates before develop is pushed, and the refusals of push_develop and push_back.
const flow = loadFlow("issue-gitflow", process.cwd()).flow;
const script = (id: string) => (flow.steps.find((s) => s.id === id) as ShellStep).run;
type Story = ReturnType<typeof story>;
const step = (id: string, st: Story) =>
  runShellStepAlone({
    flow, stepId: id, workspace: st.dir, runDir: st.runDir, runId: "r1",
    vars: { develop_branch: "develop", main_branch: "main", feature_prefix: "feature/", github_repo: "local:x", issue: "6", test_slots: "0" },
  });
const approved = (st: Story) => approve(st.dir, st.runDir);
const head = (st: Story) => st.git("rev-parse", "HEAD");

describe.concurrent("commit: code that changed after the approval is not committed", () => {
  it("commits the approved code", async () => {
    const st = story();
    st.write("src/work.ts", "work\n");
    approved(st);
    const before = head(st);
    const r = await step("commit", st);
    expect([r.ok, r.output]).toEqual([true, expect.not.stringContaining("RISKY_RECHECK")]);
    expect(head(st)).not.toBe(before);
    expect(st.git("status", "--porcelain")).toBe("");
  });

  it("a change to documentation only does not invalidate the approval", async () => {
    const st = story();
    approved(st);
    st.write("docs/CHANGELOG.md", "a line\n");
    st.write("docs/USER_GUIDE.md", "a chapter\n");
    st.write("README.md", "words\n");
    const before = head(st);
    const r = await step("commit", st);
    expect(r.output).not.toContain("RISKY_RECHECK");
    expect(head(st)).not.toBe(before);
    expect(st.git("show", "--stat", "--format=", "HEAD")).toContain("docs/USER_GUIDE.md");
  });

  it("a code change after the approval (fix_fixed_tests) makes the run check again, and commits nothing", async () => {
    const st = story();
    approved(st);
    st.write("src/story.ts", "fixed after the approval\n");
    const before = head(st);
    const r = await step("commit", st);
    expect(r.exitCode).toBe(0);
    expect(r.output).toMatch(/^RISKY_RECHECK: /m);
    expect(head(st)).toBe(before);
    expect(readFileSync(st.file("risky-return"), "utf8").trim()).toBe("final_guard");
  });

  it("a story that touches a risky path and has no approval is checked, not committed", async () => {
    const st = story();
    const before = head(st);
    const r = await step("commit", st);
    expect(r.output).toMatch(/^RISKY_RECHECK: /m);
    expect(r.output).toContain("no reliability approval");
    expect(head(st)).toBe(before);
  });

  it("a story that touches no risky path is committed without an approval", async () => {
    const st = story({ config: "risky_paths:\n  - {name: other, paths: [lib/], chain_tests: [tests/core.test.js]}\n" });
    st.write("src/work.ts", "work\n");
    const before = head(st);
    const r = await step("commit", st);
    expect(r.output).not.toContain("RISKY_RECHECK");
    expect(head(st)).not.toBe(before);
  });

  it("fails, and commits nothing, when the approval cannot be checked", async () => {
    const st = story({ config: "risky_paths: nope\n" });
    st.write("src/more.ts", "x\n");
    const before = head(st);
    const r = await step("commit", st);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("cannot-check");
    expect(head(st)).toBe(before);
  });
});

describe.concurrent("risky_approve", () => {
  it("records the approval, clears the repaired files, and goes on to docs", async () => {
    const st = story();
    writeFileSync(st.file(RISKY_STALE_FILE), "src/a.ts\n");
    const r = await step("risky_approve", st);
    expect(r.output).toMatch(/^NEXT: docs$/m);
    expect(existsSync(st.file("risky-approval.json"))).toBe(true);
    expect(readStale(st.runDir)).toEqual([]);
  });

  it.each(["final_guard", "merge_develop", "push_back"])("goes back to %s when a recheck came from there, once", async (to) => {
    const st = story();
    writeFileSync(st.file("risky-return"), `${to}\n`);
    expect((await step("risky_approve", st)).output).toMatch(new RegExp(`^NEXT: ${to}$`, "m"));
    expect(existsSync(st.file("risky-return"))).toBe(false);
    expect((await step("risky_approve", st)).output).toMatch(/^NEXT: docs$/m);
  });

  it("a name that is not a place to go back to is ignored", async () => {
    const st = story();
    writeFileSync(st.file("risky-return"), "report; rm -rf /\n");
    const r = await step("risky_approve", st);
    expect(r.output).toMatch(/^NEXT: docs$/m);
  });

  it("fails when the approval cannot be recorded", async () => {
    const st = story();
    mkdirSync(st.file("risky-approval.json.tmp")); // the approval is written through this name
    const r = await step("risky_approve", st);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("the approval could not be recorded");
  });
});

// A conflict between the story and develop, in a code file and in the changelog; the merge steps note the files in conflict.
function conflict(st: Story, files: string[]) {
  const text = (f: string, side: string) => st.write(f, `${side}\n`);
  for (const f of files) text(f, "feature");
  st.commit("feature side");
  st.git("checkout", "-q", "develop");
  for (const f of files) text(f, "develop");
  st.commit("develop side");
  st.git("push", "-q", "origin", "develop");
  writeFileSync(st.file("develop-before"), `${head(st)}\n`);
  st.git("merge", "-q", "--no-ff", "-m", "Merge #6", "feature/6-x");
  // the line of merge_develop that notes them
  const files2 = st.git("diff", "-z", "--name-only", "--diff-filter=U").split("\0").filter(Boolean).join("\n");
  writeFileSync(st.file("merge-conflicts"), `${files2}\n`);
  for (const f of files) text(f, "resolved");
  st.git("add", "-A");
}

describe.concurrent.each(["finish_merge", "finish_back"])("%s: the agent's resolution is a repair after the approval", (id) => {
  it("a conflict in a code file notes it; the merge is committed", async () => {
    const st = story();
    approved(st);
    conflict(st, ["src/c.ts", "docs/CHANGELOG.md"]);
    const r = await step(id, st);
    expect(r.output).toContain("merge committed after resolving conflicts");
    expect(readStale(st.runDir)).toEqual(["src/c.ts"]);
    expect(st.git("rev-list", "--parents", "-n", "1", "HEAD").split(" ")).toHaveLength(3);
  });

  it("a conflict in documentation only notes nothing", async () => {
    const st = story();
    approved(st);
    conflict(st, ["docs/CHANGELOG.md"]);
    const r = await step(id, st);
    expect(r.output).toContain("merge committed after resolving conflicts");
    expect(existsSync(st.file(RISKY_STALE_FILE))).toBe(false);
  });
});

describe.concurrent.each(["commit_develop_fix", "commit_back_fix"])("%s: a fix after the approval", (id) => {
  const prepare = async (change: string) => {
    const st = story();
    approved(st);
    st.git("checkout", "-q", "-b", "fixing");
    writeFileSync(st.file("feature-branch"), "feature/6-x\n");
    st.git("checkout", "-q", "feature/6-x");
    st.write(change, "fix\n");
    return st;
  };

  it("a fix in a code file is noted before it is committed", async () => {
    const st = await prepare("src/fix.ts");
    const before = head(st);
    const r = await step(id, st);
    expect(r.exitCode).toBe(0);
    expect(readStale(st.runDir)).toEqual(["src/fix.ts"]);
    expect(head(st)).not.toBe(before);
  });

  it("a fix in documentation is not noted", async () => {
    const st = await prepare("docs/CHANGELOG.md");
    await step(id, st);
    expect(existsSync(st.file(RISKY_STALE_FILE))).toBe(false);
  });

  it("a fix that changed nothing notes nothing", async () => {
    const st = story();
    approved(st);
    const r = await step(id, st);
    expect(r.exitCode).toBe(0);
    expect(existsSync(st.file(RISKY_STALE_FILE))).toBe(false);
  });
});

describe.concurrent("the other repair steps note the repair too", () => {
  it.each(["finish_merge", "finish_back", "check_merge", "check_merge_back", "commit_develop_fix", "commit_back_fix"])("%s", (id) => {
    expect(script(id)).toContain('risky-approval.mjs" mark-stale "{{run.dir}}"');
  });
  it.each(["merge_develop", "merge_back"])("%s notes the files in conflict, and starts without an old list", (id) => {
    expect(script(id)).toContain('> "{{run.dir}}/merge-conflicts"');
    expect(script(id)).toMatch(/rm -f [^\n]*merge-conflicts/);
  });
});

describe.concurrent("risky_gate_develop (develop is held, the tests passed)", () => {
  const merged = (st: Story) => {
    st.merge();
    st.git("checkout", "-q", "develop");
  };

  it("lets an approved merge go on to push_develop", async () => {
    const st = story();
    approved(st);
    merged(st);
    const r = await step("risky_gate_develop", st);
    expect([r.exitCode, r.output]).toEqual([0, expect.not.stringContaining("RISKY_RECHECK")]);
    expect(st.git("rev-parse", "--abbrev-ref", "HEAD")).toBe("develop");
    expect(existsSync(st.file("risky-return"))).toBe(false);
  });

  it("a repair after the approval: gives up develop, carries the merge onto the feature branch, and asks for the recheck", async () => {
    const st = story();
    approved(st);
    merged(st);
    writeFileSync(st.file(RISKY_STALE_FILE), "src/c.ts\n");
    const tested = head(st);
    const tip = st.git("rev-parse", "feature/6-x");
    const r = await step("risky_gate_develop", st);
    expect(r.exitCode).toBe(0);
    expect(r.output).toMatch(/^RISKY_RECHECK: /m);
    expect(r.output).toContain("gave up develop");
    expect(readFileSync(st.file("risky-return"), "utf8").trim()).toBe("merge_develop");
    // the merge result is on the feature branch: the tested tree, with the old tip and the commit before the merge as parents
    expect(st.git("rev-parse", "--abbrev-ref", "HEAD")).toBe("feature/6-x");
    expect(st.git("rev-parse", "HEAD^{tree}")).toBe(st.git("rev-parse", `${tested}^{tree}`));
    expect(st.git("rev-list", "--parents", "-n", "1", "HEAD").split(" ").slice(1)).toEqual([tip, readFileSync(st.file("develop-before"), "utf8").trim()]);
    expect(st.git("rev-parse", "origin/develop")).toBe(readFileSync(st.file("develop-before"), "utf8").trim());
  });

  it("a risky change with no approval at all (a resumed run) is checked before develop", async () => {
    const st = story();
    merged(st);
    const r = await step("risky_gate_develop", st);
    expect(r.output).toMatch(/^RISKY_RECHECK: /m);
    expect(r.output).toContain("no reliability approval");
  });

  it("a repair in a story that touches no risky path needs no recheck", async () => {
    const st = story({ config: "risky_paths:\n  - {name: other, paths: [lib/], chain_tests: [tests/core.test.js]}\n" });
    merged(st);
    writeFileSync(st.file(RISKY_STALE_FILE), "src/c.ts\n");
    const r = await step("risky_gate_develop", st);
    expect([r.exitCode, r.output]).toEqual([0, expect.not.stringContaining("RISKY_RECHECK")]);
  });

  it("fails, and keeps develop as it is, when the approval cannot be checked", async () => {
    const st = story({ config: "risky_paths: nope\n" });
    merged(st);
    const r = await step("risky_gate_develop", st);
    expect(r.exitCode).toBe(1);
    expect(r.output).not.toContain("RISKY_RECHECK");
    expect(st.git("rev-parse", "--abbrev-ref", "HEAD")).toBe("develop");
  });
});

describe.concurrent("risky_gate_back (hotfix: develop is held from the merge to the push)", () => {
  it("lets a merge with no repair go on", async () => {
    const st = story();
    st.merge();
    const r = await step("risky_gate_back", st);
    expect([r.exitCode, r.output]).toEqual([0, expect.not.stringContaining("RISKY_RECHECK")]);
  });

  it("a repair of the merge after the approval goes to the recheck and comes back to push_back", async () => {
    const st = story();
    approved(st);
    st.merge();
    writeFileSync(st.file(RISKY_STALE_FILE), "src/c.ts\n");
    const r = await step("risky_gate_back", st);
    expect(r.output).toMatch(/^RISKY_RECHECK: /m);
    expect(readFileSync(st.file("risky-return"), "utf8").trim()).toBe("push_back");
    expect(st.git("rev-parse", "--abbrev-ref", "HEAD")).toBe("develop");
  });
});

describe.concurrent("risky_back_stop", () => {
  it("leaves develop without the fix and says why", async () => {
    const st = story();
    const r = await step("risky_back_stop", st);
    expect(r.output).toMatch(/^DEVELOP_BEHIND: .*repaired after the reliability approval/m);
    expect(readFileSync(st.file("develop-behind"), "utf8")).toContain("did not pass the chain tests");
  });
});

// push_develop and push_back refuse a commit whose approval is missing or out of date, also in a run that was resumed there.
describe.concurrent("push_develop and push_back refuse an approval that is missing or out of date", () => {
  const remoteHead = (st: Story) => st.git("--git-dir", st.remote, "rev-parse", "develop");
  const ready = (st: Story, file: string) => {
    st.merge();
    writeFileSync(st.file(file), `${head(st)}\n`);
  };

  it("push_develop: a risky change with no approval is not pushed", async () => {
    const st = story();
    ready(st, "develop-tested");
    const r = await step("push_develop", st);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("the reliability approval is missing or out of date — nothing was pushed to develop");
    expect(r.output).toContain("Resume this run at merge_develop");
    expect(remoteHead(st)).toBe(readFileSync(st.file("develop-before"), "utf8").trim());
  });

  it("push_develop: a repair after the approval is not pushed, also after a resume", async () => {
    const st = story();
    approved(st);
    ready(st, "develop-tested");
    writeFileSync(st.file(RISKY_STALE_FILE), "src/c.ts\n");
    const r = await step("push_develop", st);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("src/c.ts");
    expect(remoteHead(st)).toBe(readFileSync(st.file("develop-before"), "utf8").trim());
  });

  it("push_develop: an approved merge is pushed (a local project here, so develop moves in the folder)", async () => {
    const st = story();
    approved(st);
    ready(st, "develop-tested");
    const r = await step("push_develop", st);
    expect(r.output).not.toContain("reliability approval");
  });

  it("push_back: a repair after the approval leaves develop behind, and pushes nothing", async () => {
    const st = story();
    approved(st);
    ready(st, "back-tested");
    writeFileSync(st.file(RISKY_STALE_FILE), "src/c.ts\n");
    const r = await step("push_back", st);
    expect(r.output).toMatch(/^DEVELOP_BEHIND: the reliability approval is out of date after a repair of the merge, so nothing was pushed$/m);
    expect(remoteHead(st)).toBe(readFileSync(st.file("develop-before"), "utf8").trim());
  });

  it("push_back: a merge with no repair is not stopped by the approval", async () => {
    const st = story();
    ready(st, "back-tested");
    const r = await step("push_back", st);
    expect(r.output).not.toContain("reliability approval");
  });
});
