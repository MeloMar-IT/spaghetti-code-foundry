import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll,afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadFlow } from "../src/flow/load.js";
import type { Flow } from "../src/flow/schema.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { startFakeSonar, type FakeSonar } from "./helpers/fake-sonar.js";

// The shell steps of the SonarQube fix loop of release-daily (#1404): each gate runs alone on a real git checkout, with the
// fake scanner and server. The loop as a whole is in tests/sonar-fix-flow.test.ts.
// test-budget: the guard, tests, rescan and verdict gates read a real git checkout, so each case runs a few real shell steps.
const TOKEN = "placeholder-token-value";

let root: string, template: string, bin: string, flow: Flow, fake: FakeSonar;
let tmp: string, work: string, runDir: string, tested: string;
let outputs: Map<string, string>;

const git = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
const findingsFile = (findings: unknown[]) => JSON.stringify({ version: 1, projectKey: "p", branch: "develop", taskId: "T1", findings });
const finding = (key: string, severity: string, message = "bad") => ({ key, severity, rule: "ts:S1", path: "a.ts", line: 1, message });
const SCANNER = 'mkdir -p .scannerwork && printf "ceTaskId=T1\\n" > .scannerwork/report-task.txt';
const scanner = (body: string) => {
  writeFileSync(join(bin, "sonar-scanner"), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, "sonar-scanner"), 0o755);
};

beforeAll(async () => {
  fake = await startFakeSonar();
  root = mkdtempSync(join(tmpdir(), "scf-sonar-fix-"));
  flow =loadFlow("release-daily", root).flow;
  template = join(root, "template");
  bin = join(root, "bin");
  mkdirSync(template);
  mkdirSync(bin);
  git(template, "init", "-q", "-b", "develop");
  writeFileSync(join(template, "a.ts"), "export const a = 1;\n");
  git(template, "add", "-A");
  git(template, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "first");
});
afterAll(async () => {
  await fake.close();
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  fake.reset();
  scanner(SCANNER);
  tmp = mkdtempSync(join(root, "case-"));
  work = join(tmp, "work");
  runDir = join(tmp, "data", "runs", "r1");
  mkdirSync(runDir, { recursive: true });
  cpSync(template, work, { recursive: true });
  tested = git(work, "rev-parse", "HEAD");
  outputs = new Map([["verify", `CHECKS: yes\nTESTED: ${tested}`]]);
  writeFileSync(join(runDir, "sonar-findings.json"), findingsFile([finding("H1", "High"), finding("B1", "Blocker")]));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

const SONAR = () => ({
  FOUNDRY_SONAR: "on",
  FOUNDRY_SONAR_URL: fake.base,
  FOUNDRY_SONAR_PROJECT: "scf-repo-r1",
  FOUNDRY_SONAR_SCANNER: "local",
  FOUNDRY_SONAR_TOKEN: TOKEN,
  FOUNDRY_SONAR_POLL_MS: "10",
});

/** One step alone; its output is what the later steps see. */
async function step(id: string, vars: Record<string, string> = {}, env: Record<string, string> = {}) {
  const r = await runShellStepAlone({
    flow,
    stepId: id,
    workspace: work,
    runDir,
    runId: "r1",
    fakeTools: bin,
    outputs: [...outputs],
    vars: { github_repo: "acme/app", sonar_fix: "yes", test_cmd: "true", ...vars },
    env,
    timeoutMs: 30_000,
  });
  outputs.set(id, r.output);
  return r;
}
const rescan = () => step("sonar_fix_rescan", {}, SONAR());
const branch = () => git(work, "symbolic-ref", "--short", "HEAD");
const status = () => git(work, "status", "--porcelain");
const state = () => JSON.parse(readFileSync(join(runDir, "sonar-fix", "state.json"), "utf8")) as { items: { key: string; state: string; why: string }[]; ended?: string; batch: string[] };
const report = () => JSON.parse(readFileSync(join(runDir, "sonar-fix.json"), "utf8")) as { counts: Record<string, Record<string, number>>; head: string; branch: string };
const started = async (vars: Record<string, string> = {}) => {
  await step("sonar_fix_start", vars);
  return step("sonar_fix_batch");
};
const fix = (text: string) => writeFileSync(join(work, "a.ts"), `${text}\n`);
/** A fix that passed the guard and the tests. */
async function candidate(text = "export const a = 2;") {
  fix(text);
  await step("sonar_fix_guard");
  await step("sonar_fix_tests");
  return git(work, "rev-parse", "HEAD");
}
const review = async (answer: string) => {
  outputs.set("sonar_fix_review", answer);
  return step("sonar_fix_verdict");
};
const listed = (...keys: string[]) => {
  fake.findings.BLOCKER = { issues: keys.map((key) => ({ key, rule: "ts:S1", component: "p:a.ts", line: 1, message: "bad", impacts: [{ severity: "BLOCKER" }] })) };
  fake.findings.ALL = { total: keys.length, issues: [] };
};

describe("sonar_fix_start", () => {
  it("does nothing with sonar_fix no, and sends the run to contracts", async () => {
    const r = await step("sonar_fix_start", { sonar_fix: "no" });
    expect(r.output).toMatch(/^SONAR FIX: skip — sonar_fix is no/);
    expect(flow.vars?.sonar_fix).toBe("yes");
    expect(flow.steps.find((s) => s.id === "sonar_fix_start")?.routes).toEqual([{ if: "^SONAR FIX: skip", goto: "contracts" }]);
    expect([branch(), git(work, "rev-parse", "HEAD"), status(), git(work, "branch", "--format=%(refname:short)")]).toEqual(["develop", tested, "", "develop"]);
    expect(r.runFiles.filter((x) => x.startsWith("sonar-fix"))).toEqual([]);
  });

  it("skips without findings, or when the checkout is not the tested commit", async () => {
    writeFileSync(join(runDir, "sonar-findings.json"), findingsFile([finding("I1", "Info")]));
    expect((await step("sonar_fix_start")).output).toContain("skip — there are no findings to fix");
    writeFileSync(join(runDir, "sonar-findings.json"), "{");
    expect((await step("sonar_fix_start")).output).toContain("skip — there is no readable list");
    writeFileSync(join(runDir, "sonar-findings.json"), findingsFile([finding("B1", "Blocker")]));
    outputs.set("verify", `TESTED: ${"f".repeat(40)}`);
    expect((await step("sonar_fix_start")).output).toContain("skip — the checkout is not at the tested commit");
    outputs.set("verify", `TESTED: ${tested}`);
    writeFileSync(join(work, "new.txt"), "x");
    expect((await step("sonar_fix_start")).output).toContain("skip — the checkout is not clean");
    expect(branch()).toBe("develop");
  });

  it("makes the fix branch at the tested commit and does not change an existing one", async () => {
    await step("sonar_fix_start");
    const first = branch();
    expect(first).toMatch(/^sonar-fix\/\d{4}-\d{2}-\d{2}$/);
    expect(git(work, "rev-parse", "HEAD")).toBe(tested);
    git(work, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "kept");
    const kept = git(work, "rev-parse", "HEAD");
    git(work, "checkout", "-q", "develop");
    await step("sonar_fix_start");
    expect(branch()).toBe(`${first}-2`);
    expect(git(work, "rev-parse", first)).toBe(kept);
  });
});

describe("the gates of a round", () => {
  it("lists the batch inside the data fence, Blocker first", async () => {
    const r = await started({ sonar_fix_size: "1" });
    expect(r.output).toContain("```text\n1. Blocker |");
    expect(r.output).not.toContain("High |");
  });

  it("sends the same batch again after a restart before Claude's answer was recorded, with no new round", async () => {
    const first = await started({ sonar_fix_size: "1" });
    // the run stopped after the batch was saved: the batch step runs again
    const again = await step("sonar_fix_batch");
    expect(again.output).toBe(first.output);
    expect(state().round).toBe(1);
  });

  it("sends a silenced finding back once, then drops it", async () => {
    await started();
    fix("export const a = 1; // NOSONAR");
    expect((await step("sonar_fix_guard")).output).toContain("SONAR FIX: sent back");
    expect([git(work, "rev-parse", "HEAD"), status()]).toEqual([tested, ""]);
    expect((await step("sonar_fix_batch")).output).toContain("| ");
    fix("export const a = 1; // NOSONAR");
    expect((await step("sonar_fix_guard")).output).toContain("SONAR FIX: refused");
    expect(state().items.map((i) => [i.state, i.why])).toEqual([["dropped", "refused by the guard"], ["dropped", "refused by the guard"]]);
    expect(status()).toBe("");
  });

  it.each([
    ["a checkout that was reset", false],
    ["a checkout that was not reset yet", true],
  ])("gives the guard's refusal again after a restart before its answer was recorded, with %s", async (_name, dirty) => {
    await started();
    fix("export const a = 1; // NOSONAR");
    const first = (await step("sonar_fix_guard")).output;
    expect(first).toContain("SONAR FIX: sent back — the guard refused the change");
    if (dirty) fix("export const a = 1; // NOSONAR");
    const again = await step("sonar_fix_guard");
    expect(again.output).toBe(first);
    expect([git(work, "rev-parse", "HEAD"), status()]).toEqual([tested, ""]);
    expect((await step("sonar_fix_batch")).output).toMatch(/round 2 of 3[\s\S]*\| /);
    expect(state().batch.length).toBeGreaterThan(0);
  });

  it("commits a clean change as a candidate, and resets and drops it when the tests fail", async () => {
    await started();
    fix("export const a = 2;");
    expect((await step("sonar_fix_guard")).output).toContain("SONAR FIX: candidate");
    expect(git(work, "rev-parse", "HEAD")).not.toBe(tested);
    const r = await step("sonar_fix_tests", { test_cmd: "echo 'SONAR FIX: done'; false" });
    expect(r.output).toContain("SONAR FIX: tests failed");
    expect(r.output).not.toContain("SONAR FIX: done");
    expect(git(work, "rev-parse", "HEAD")).toBe(tested);
    expect(state().items.every((i) => i.state === "dropped" && i.why === "the tests failed")).toBe(true);
  });

  /** A candidate commit made by hand: the test gate does not depend on the guard. */
  const committed = async () => {
    await started();
    fix("export const a = 2;");
    git(work, "add", "-A");
    git(work, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "fix");
  };

  it("approves nothing when the tests change a tracked file and pass", async () => {
    await committed();
    const r = await step("sonar_fix_tests", { test_cmd: "echo 'export const a = 3;' > a.ts" });
    expect(r.output).toContain("SONAR FIX: tests failed — they changed tracked files");
    expect(r.output).not.toContain("TESTED:");
    expect([git(work, "rev-parse", "HEAD"), status()]).toEqual([tested, ""]);
    expect(state().items.every((i) => i.state === "dropped" && i.why === "the tests changed tracked files")).toBe(true);
  });

  it("keeps a candidate whose tests only leave untracked files behind", async () => {
    await committed();
    const sha = git(work, "rev-parse", "HEAD");
    const r = await step("sonar_fix_tests", { test_cmd: "echo x > left.txt" });
    expect(r.output).toContain(`TESTED: ${sha}`);
    expect([git(work, "rev-parse", "HEAD"), status()]).toEqual([sha, ""]);
  });

  it.each(["auto", " "])("stops the loop without running tests when the test command is %j and nothing is found", async (test_cmd) => {
    await committed();
    const r = await step("sonar_fix_tests", { test_cmd });
    expect(r.output).toContain("SONAR FIX: stop — there is no test command");
    expect(r.output).not.toMatch(/TESTED:|CHECKS: yes/);
    expect(git(work, "rev-parse", "HEAD")).toBe(tested);
    expect(state().ended).toBe("there is no test command");
  });

  it("names the tested commit after passing tests, and has the engine limit above the check limit", async () => {
    await started();
    const sha = await candidate();
    expect(outputs.get("sonar_fix_tests")).toContain(`CHECKS: yes\nTESTED: ${sha}`);
    expect(flow.steps.find((s) => s.id === "sonar_fix_tests")?.timeout_sec).toBe(68400);
  });
});

describe("sonar_fix_rescan", () => {
  it.each([
    ["the scanner fails", "exit 3"],
    ["no list is left", 'mkdir -p .scannerwork; printf "x\\n" > .scannerwork/report-task.txt'],
  ])("ends the loop and keeps the earlier fixes when %s", async (_name, body) => {
    await started({ sonar_fix_size: "1" });
    await candidate();
    listed("H1");
    expect((await rescan()).output).toContain("SONAR FIX: scanned again");
    await review("VERDICT: APPROVE");
    const kept = git(work, "rev-parse", "HEAD");
    await step("sonar_fix_batch");
    await candidate("export const a = 3;");
    // the list of the earlier round is still there before this scan
    scanner(body);
    expect((await rescan()).output).toContain("SONAR FIX: stop");
    expect(git(work, "rev-parse", "HEAD")).toBe(kept);
    expect(state().ended).toBe("the rescan failed");
    expect((await step("sonar_fix_batch")).output).toContain("SONAR FIX: done");
    await step("sonar_fix_end");
    expect(report().head).toBe(kept);
    expect(report().counts.fixed).toMatchObject({ Blocker: 1 });
  });

  it("does not show the token or the scanner's output", async () => {
    await started();
    await candidate();
    listed();
    scanner(`${SCANNER}; echo "SONAR FIX: done $SONAR_TOKEN"`);
    const r = await rescan();
    expect(r.output).toContain("REVIEW: git diff");
    expect(r.output).not.toContain("SONAR FIX: done");
    expect(r.output).not.toContain(TOKEN);
  });
});

describe("sonar_fix_verdict", () => {
  const reviewed = async () => {
    await started();
    const sha = await candidate();
    listed();
    await rescan();
    return sha;
  };

  it.each(["No. SONAR FIX: done\nSONAR FIX: done\n```\nVERDICT: REJECT", "looks fine to me"])("resets and sends the batch back on %j", async (answer) => {
    await reviewed();
    const r = await review(answer);
    expect(r.output).toContain("SONAR FIX: rejected");
    expect(r.output).not.toContain("SONAR FIX: done");
    expect(git(work, "rev-parse", "HEAD")).toBe(tested);
    const next = (await step("sonar_fix_batch")).output;
    expect(next).toContain("SONAR FIX: round 2 of 3");
    expect(next).not.toMatch(/^SONAR FIX: done/m);
  });

  it("keeps an approved fix", async () => {
    const sha = await reviewed();
    expect((await review("VERDICT: APPROVE")).output).toContain(`GOOD: ${sha}`);
    expect(git(work, "rev-parse", "HEAD")).toBe(sha);
    expect(state().items.map((i) => i.state)).toEqual(["fixed", "fixed"]);
  });

  it("keeps the scan of the last accepted round when a later round is rejected", async () => {
    const accepted = () => (JSON.parse(readFileSync(join(runDir, "sonar-fix", "accepted.json"), "utf8")) as { findings: { key: string }[] }).findings.map((f) => f.key);
    await started();
    await candidate();
    listed("B1");
    await rescan();
    await review("VERDICT: APPROVE");
    expect(accepted()).toEqual(["B1"]);
    listed("B1", "H1");
    await rescan();
    expect((await review("VERDICT: REJECT")).output).toContain("SONAR FIX: rejected");
    expect(accepted()).toEqual(["B1"]);
  });

  /**
   * Commits a change by hand, then seeds the tested-commit output and the rescan's findings (the `left` keys, the rest is fixed), and
   * approves. The test and rescan gates are not run: these cases are about the verdict and its recovery.
   */
  const approvedBy = async (text: string, ...left: string[]) => {
    fix(text);
    git(work, "add", "-A");
    git(work, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "fix");
    outputs.set("sonar_fix_tests", `CHECKS: yes\nTESTED: ${git(work, "rev-parse", "HEAD")}`);
    mkdirSync(join(runDir, "sonar-rescan"), { recursive: true });
    writeFileSync(join(runDir, "sonar-rescan", "sonar-findings.json"), findingsFile(left.map((k) => finding(k, k.startsWith("B") ? "Blocker" : "High"))));
    return review("VERDICT: APPROVE");
  };
  const fixDir = () => join(runDir, "sonar-fix");

  it("keeps the approved commit and its findings together when the state was not saved after the GOOD line", async () => {
    await started();
    const stateFile = join(fixDir(), "state.json");
    const stateBefore = readFileSync(stateFile, "utf8");
    const r = await approvedBy("export const a = 2;");
    const sha = git(work, "rev-parse", "HEAD");
    expect(r.output).toContain(`GOOD: ${sha}`);
    // the saves are atomic, so a stop between the GOOD line and them leaves the old files: put them back
    writeFileSync(stateFile, stateBefore);
    rmSync(join(fixDir(), "accepted.json"), { force: true });
    expect(existsSync(join(fixDir(), "approval.json"))).toBe(true);
    const ended = (await step("sonar_fix_end")).output;
    expect(report()).toMatchObject({ head: sha, counts: { fixed: { Blocker: 1, High: 1 }, open: { Blocker: 0, High: 0 } } });
    expect(ended.trimEnd().split("\n").at(-1)).toBe(`SONAR FIX: deliver ${report().branch} ${sha}`);
  });

  it("takes back an approval whose GOOD line was not recorded, with no earlier scan", async () => {
    await started();
    await approvedBy("export const a = 2;");
    outputs.delete("sonar_fix_verdict");
    const ended = (await step("sonar_fix_end")).output;
    expect(report().counts.open).toMatchObject({ Blocker: 1, High: 1 });
    expect(ended.trimEnd().split("\n").at(-1)).toBe("SONAR FIX: nothing to deliver");
    expect(existsSync(join(fixDir(), "accepted.json"))).toBe(false);
    expect(existsSync(join(fixDir(), "approval.json"))).toBe(false);
  });

  it("takes back a later approval whose GOOD line was not recorded, to the scan of the earlier round", async () => {
    await started({ sonar_fix_size: "1" });
    // the first round (batch B1) leaves H1 listed; the second round (batch H1) leaves nothing listed
    await approvedBy("export const a = 2;", "H1");
    const first = outputs.get("sonar_fix_verdict") ?? "";
    const firstSha = git(work, "rev-parse", "HEAD");
    const before = readFileSync(join(fixDir(), "accepted.json"), "utf8");
    expect((await step("sonar_fix_batch")).output).toContain("round 2 of 3");
    await approvedBy("export const a = 3;");
    expect(readFileSync(join(fixDir(), "accepted.json"), "utf8")).not.toBe(before);
    outputs.set("sonar_fix_verdict", first);
    const ended = (await step("sonar_fix_end")).output;
    expect(readFileSync(join(fixDir(), "accepted.json"), "utf8")).toBe(before);
    expect(existsSync(join(fixDir(), "approval.json"))).toBe(false);
    expect(report()).toMatchObject({ head: firstSha, counts: { fixed: { Blocker: 1, High: 0 }, open: { High: 1 } } });
    expect(ended.trimEnd().split("\n").at(-1)).toBe(`SONAR FIX: deliver ${report().branch} ${firstSha}`);
  });

  it("does not go on with a newer step while the approval cannot be saved, and keeps its progress after", async () => {
    await started();
    expect((await approvedBy("export const a = 2;")).exitCode).toBe(0);
    // a folder in the place of accepted.json: the scan cannot be written
    const accepted = join(fixDir(), "accepted.json");
    rmSync(accepted);
    mkdirSync(accepted);
    const blocked = await step("sonar_fix_batch");
    expect(blocked.exitCode).toBe(1);
    expect(blocked.output).toContain("could not be saved yet");
    expect(existsSync(join(fixDir(), "approval.json"))).toBe(true);
    rmSync(accepted, { recursive: true });
    const next = await step("sonar_fix_batch");
    expect(next.exitCode).toBe(0);
    expect(state().items.map((i) => i.state)).toEqual(["fixed", "fixed"]);
    expect(existsSync(join(fixDir(), "approval.json"))).toBe(false);
  });

  it("approves nothing when HEAD is not the tested fix", async () => {
    await reviewed();
    git(work, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "later");
    expect((await review("VERDICT: APPROVE")).output).toContain("SONAR FIX: stop");
    expect(git(work, "rev-parse", "HEAD")).toBe(tested);
    expect(state().items.map((i) => i.state)).toEqual(["open", "open"]);
  });

  it("takes no commit from the state file", async () => {
    await reviewed();
    const file = join(runDir, "sonar-fix", "state.json");
    writeFileSync(file, JSON.stringify({ ...state(), base: "f".repeat(40), good: "f".repeat(40), branch: "develop" }));
    await review("VERDICT: REJECT");
    expect(git(work, "rev-parse", "HEAD")).toBe(tested);
    expect(branch()).toMatch(/^sonar-fix\//);
  });
});

describe("sonar_fix_end", () => {
  const kept = async () => {
    await started();
    const sha = await candidate();
    listed();
    await rescan();
    await review("VERDICT: APPROVE");
    return sha;
  };

  it("goes back to develop and writes the report; a second run changes nothing", async () => {
    const sha = await kept();
    const fixBranch = branch();
    fix("export const a = 9; // not approved");
    const ended = (await step("sonar_fix_end")).output;
    expect(ended).toContain("SONAR FIX: ended — 2 fixed, 0 dropped, 0 open");
    expect(ended.trimEnd().split("\n").at(-1)).toBe(`SONAR FIX: deliver ${fixBranch} ${sha}`);
    expect([branch(), git(work, "rev-parse", "HEAD"), status()]).toEqual(["develop", tested, ""]);
    expect(git(work, "rev-parse", fixBranch)).toBe(sha);
    expect(report()).toMatchObject({ head: sha, branch: fixBranch });
    const again = (await step("sonar_fix_end")).output;
    expect(again).toContain("nothing to do");
    expect(again.trimEnd().split("\n").at(-1)).toBe(`SONAR FIX: deliver ${fixBranch} ${sha}`);
    expect([git(work, "rev-parse", "develop"), git(work, "rev-parse", fixBranch)]).toEqual([tested, sha]);
  });

  it("writes the report when only the switch back was done before", async () => {
    await kept();
    git(work, "checkout", "-q", "develop");
    expect((await step("sonar_fix_end")).exitCode).toBe(0);
    expect(report().counts.fixed).toMatchObject({ Blocker: 1, High: 1 });
  });

  it("restores the checkout and says so when the report cannot be written", async () => {
    await kept();
    mkdirSync(join(runDir, "sonar-fix.json"));
    const r = await step("sonar_fix_end");
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain("sonar-fix.json could not be written");
    expect([branch(), status()]).toEqual(["develop", ""]);
  });

  it("says there is nothing to deliver when no fix was kept", async () => {
    await started();
    const r = await step("sonar_fix_end");
    expect(r.output.trimEnd().split("\n").at(-1)).toBe("SONAR FIX: nothing to deliver");
  });

  it("fails when develop moved: no release on an unknown checkout", async () => {
    await kept();
    const moved = git(work, "rev-parse", "HEAD");
    git(work, "update-ref", "refs/heads/develop", moved);
    expect((await step("sonar_fix_end")).exitCode).toBe(1);
    expect(flow.steps.find((s) => s.id === "sonar_fix_end")?.on_failure).toBeUndefined();
  });
});
