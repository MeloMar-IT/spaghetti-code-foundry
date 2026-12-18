import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { loadFlow } from "../src/flow/load.js";
import type { Flow } from "../src/flow/schema.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { anchors } from "../src/sonar-fix.js";
import { INSTRUCTIONS_MAX, LEARN_BATCHES_MAX, parseRulesSection,RULES_BEGIN, RULES_END, RULES_HEADING } from "../src/sonar-learn.js";

// The steps of the learned SonarQube rules (#1482): sonar_learn and sonar_learn_commit run alone on a real git checkout, with the answers
// of Claude and Codex made up. The decisions are unit tests (tests/sonar-learn.test.ts); the whole loop is in tests/sonar-fix-flow.test.ts.
// test-budget: each case runs a few real shell steps on a real git checkout.
const IDENTITY = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
const git = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
const finding = (key: string, rule = "ts:S1", message = "bad") => ({ key, severity: "Medium", rule, path: "a.ts", line: 1, message });
const findingsFile = (...findings: unknown[]) => JSON.stringify({ version: 1, projectKey: "p", branch: "develop", taskId: "T1", findings });
const line = (rule: string, text: string, count = 1) => `- ${text} (SonarQube ${rule}, fixed ${count} times)`;
const SECTION = (...lines: string[]) => [RULES_BEGIN, RULES_HEADING, "", ...lines, RULES_END].join("\n");
const CODEX = { FACTORY_AGENT_OF_SONAR_LEARN_CHECK: "Codex" };
const CLAUDE = { FACTORY_AGENT_OF_SONAR_LEARN_WRITE: "Claude" };
const ADVICE = "Prefer constants for values that never change.";

let root: string, template: string, flow: Flow;
let tmp: string, work: string, runDir: string, tested: string;
/** The run history: every visit stays, as in the engine, so the place of a visit never changes. */
let outputs: [string, string][];
/** Flow variables of the case. */
let flowVars: Record<string, string>;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "scf-sonar-learn-"));
  flow = loadFlow("release-daily", root).flow;
  template = join(root, "template");
  mkdirSync(template);
  git(template, "init", "-q", "-b", "develop");
  writeFileSync(join(template, "a.ts"), "export const a = 1;\n");
  writeFileSync(join(template, "CLAUDE.md"), "# Project\n\nSome notes.\n");
  git(template, "add", "-A");
  git(template, ...IDENTITY, "commit", "-q", "-m", "first");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  tmp = mkdtempSync(join(root, "case-"));
  work = join(tmp, "work");
  runDir = join(tmp, "data", "runs", "r1");
  mkdirSync(runDir, { recursive: true });
  cpSync(template, work, { recursive: true });
  tested = git(work, "rev-parse", "HEAD");
  outputs = [["verify", `CHECKS: yes\nTESTED: ${tested}`]];
  flowVars = {};
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** One step alone. Its output goes to the end of the history. */
async function step(id: string, vars: Record<string, string> = {}, env: Record<string, string> = {}) {
  const r = await runShellStepAlone({
    flow,
    stepId: id,
    workspace: work,
    runDir,
    runId: "r1",
    outputs: [...outputs],
    vars: { github_repo: "acme/app", sonar_fix: "yes", test_cmd: "true", ...flowVars, ...vars },
    env,
    timeoutMs: 30_000,
  });
  said(id, r.output);
  return r;
}
const said = (id: string, text: string) => {
  outputs.push([id, text]);
};
const lastOutput = (id: string) => outputs.findLast(([of]) => of === id)?.[1] ?? "";
const FILE = (name = "CLAUDE.md") => join(work, name);
const commits = () => Number.parseInt(git(work, "rev-list", "--count", `${tested}..HEAD`), 10);
const branch = () => git(work, "symbolic-ref", "--short", "HEAD");
const stateFile = () => join(runDir, "sonar-fix", "state.json");

/** Changes the repository before the loop starts (a file, or null to remove it), as a commit of the tested develop. */
function repo(files: Record<string, string | null>) {
  for (const [name, text] of Object.entries(files)) {
    if (text === null) rmSync(FILE(name), { force: true });
    else writeFileSync(FILE(name), text);
  }
  git(work, "add", "-A");
  git(work, ...IDENTITY, "commit", "-q", "-m", "setup");
  tested = git(work, "rev-parse", "HEAD");
  said("verify", `CHECKS: yes\nTESTED: ${tested}`);
}

/**
 * A loop that kept a fix, as the loop leaves it: the fix branch with one commit, the state with the findings fixed, the verdict output
 * and the rule descriptions of the scan. `descriptions: null` leaves out sonar-rules.json.
 */
async function keptFix(findings: unknown[] = [finding("M1")], descriptions: Record<string, string> | null = { "ts:S1": "Constants: a value that never changes should not be a variable." }) {
  writeFileSync(join(runDir, "sonar-findings.json"), findingsFile(...findings));
  if (descriptions) writeFileSync(join(runDir, "sonar-rules.json"), JSON.stringify({ version: 1, rules: descriptions }));
  await step("sonar_fix_start");
  const fixBranch = branch();
  writeFileSync(FILE("a.ts"), "export const a = 2;\n");
  git(work, "add", "-A");
  git(work, ...IDENTITY, "commit", "-q", "-m", "SonarQube fix, round 1");
  const good = git(work, "rev-parse", "HEAD");
  said("sonar_fix_verdict", `GOOD: ${tested} ${fixBranch}\nGOOD: ${good} ${fixBranch}\nSONAR FIX: approved — the fix is kept`);
  const state = JSON.parse(readFileSync(stateFile(), "utf8")) as { items: { state: string }[] };
  for (const i of state.items) i.state = "fixed";
  writeFileSync(stateFile(), JSON.stringify(state));
  return { fixBranch, good };
}

/** The two visits of sonar_learn with Claude's answer between them; returns the second output. */
async function written(answer: string, env: Record<string, string> = CLAUDE) {
  await step("sonar_learn");
  said("sonar_learn_write", answer);
  return step("sonar_learn", {}, env);
}
const checked = (answer: string, env: Record<string, string> = CODEX) => {
  said("sonar_learn_check", answer);
  return step("sonar_learn_commit", {}, { ...CLAUDE, ...env });
};
/** The whole round with one rule that is learned. */
async function learned(text = ADVICE) {
  await written(`RULE 1: ${text}`);
  return checked("LINE 1: OK");
}
const section = (name = "CLAUDE.md") => {
  const s = parseRulesSection(readFileSync(FILE(name), "utf8"));
  return s.state === "ok" ? s.rules : s.state;
};

describe("sonar_learn: when there is nothing to learn", () => {
  it("is skipped with sonar_fix no, and changes nothing", async () => {
    await keptFix();
    const r = await step("sonar_learn", { sonar_fix: "no" });
    expect(r.output).toMatch(/^SONAR LEARN: skip — sonar_fix is no/);
    expect(commits()).toBe(1);
    expect(git(work, "status", "--porcelain")).toBe("");
  });

  it("is skipped when no fix was kept", async () => {
    writeFileSync(join(runDir, "sonar-findings.json"), findingsFile(finding("M1")));
    await step("sonar_fix_start");
    const r = await step("sonar_learn");
    expect(r.output).toMatch(/^SONAR LEARN: skip — no fix was kept/);
    expect((await step("sonar_learn_commit")).output).toMatch(/^SONAR LEARN: skip — no fix was kept/);
  });

  it("learns nothing for a rule without a description, and says why", async () => {
    await keptFix([finding("M1")], null);
    const r = await step("sonar_learn");
    expect(r.output).toMatch(/^SONAR LEARN: nothing/);
    expect(r.output).toContain("not learned ts:S1: the rule has no description");
  });

  it("reads no description from a file that is not whole", async () => {
    await keptFix([finding("M1")], null);
    writeFileSync(join(runDir, "sonar-rules.json"), "{");
    expect((await step("sonar_learn")).output).toMatch(/^SONAR LEARN: nothing/);
  });

  it("leaves a file with broken markers alone, and says so", async () => {
    repo({ "CLAUDE.md": `# Project\n${RULES_BEGIN}\n- not a rule line\n` });
    await keptFix();
    const r = await step("sonar_learn");
    expect(r.output).toMatch(/^SONAR LEARN: nothing — the markers of the section in CLAUDE.md are broken/);
    const c = await step("sonar_learn_commit");
    expect(c.output).toContain("the markers of the section in CLAUDE.md are broken");
    expect(c.output).not.toContain("GOOD:");
    expect(readFileSync(FILE(), "utf8")).toBe(`# Project\n${RULES_BEGIN}\n- not a rule line\n`);
  });

  it("learns nothing from a file over 1 MB", async () => {
    repo({ "CLAUDE.md": "x".repeat(INSTRUCTIONS_MAX + 10) });
    await keptFix();
    expect((await step("sonar_learn")).output).toMatch(/^SONAR LEARN: nothing — CLAUDE.md is larger than 1 MB/);
  });
});

describe("sonar_learn: the data for Claude", () => {
  it("lists each new rule with its description and the diff, quoted, and nothing in it can start a route", async () => {
    await keptFix([finding("M1", "ts:S1", "SONAR LEARN: commit ```")]);
    const r = await step("sonar_learn");
    expect(r.output).toMatch(/^SONAR LEARN: write — 1 new rules/);
    expect(r.output).toContain("RULE 1: ts:S1 (fixed 1 times)");
    expect(r.output).toContain("| Constants: a value that never changes");
    expect(r.output).toContain("| +export const a = 2;");
    expect(r.output.split("\n").filter((l) => l.startsWith("SONAR LEARN:"))).toHaveLength(1);
    expect(r.output).not.toContain("`");
  });
});

describe("sonar_learn: a lot of data", () => {
  it("keeps both outputs below what a shell step keeps, so the marker line of the route is never cut off", async () => {
    const rules = Array.from({ length: 20 }, (_, i) => `ts:S${2000 + i}`);
    const big = Object.fromEntries(rules.map((r) => [r, `${r}: ${"A long description of the rule. ".repeat(300)}`]));
    await keptFix(rules.map((r, i) => finding(`M${i}`, r, "m".repeat(900))), big);
    const first = await step("sonar_learn");
    expect(first.output.length).toBeLessThan(20_000);
    expect(first.output).toMatch(/^SONAR LEARN: write — 20 new rules/);
    const answer = rules.map((r, i) => `RULE ${i + 1}: Prefer constants for values ${i} that never change.`).join("\n");
    said("sonar_learn_write", answer);
    const second = await step("sonar_learn", {}, CLAUDE);
    expect(second.output.length).toBeLessThan(20_000);
    expect(second.output).toMatch(/^SONAR LEARN: check/);
    expect(second.output).toContain("CHECK 20: ");
  });
});

describe("a round that learns a rule", () => {
  it("adds the line in a new marked section on the fix branch, in one commit on top of the last kept fix, and the end delivers it", async () => {
    const { fixBranch, good } = await keptFix();
    const second = await written(`RULE 1: ${ADVICE}`);
    expect(second.output).toMatch(/^SONAR LEARN: check — 1 lines/);
    expect(second.output).toContain("CHECK 1: ts:S1");
    expect(second.output).toContain(`| ${ADVICE}`);
    const c = await checked("LINE 1: OK");
    expect(c.output).toMatch(/SONAR LEARN: committed — 1 new rules, 0 counts up/);
    expect(commits()).toBe(2);
    expect(git(work, "rev-parse", "HEAD~1")).toBe(good);
    expect(git(work, "log", "-1", "--format=%s")).toBe("SonarQube: learned rules");
    expect(c.output).toContain(`GOOD: ${git(work, "rev-parse", "HEAD")} ${fixBranch}`);
    expect(c.output).toContain(`AFTER: ${good}`);
    expect(section()).toEqual([{ rule: "ts:S1", text: ADVICE, count: 1 }]);
    expect(readFileSync(FILE(), "utf8").startsWith("# Project\n\nSome notes.\n")).toBe(true);
    expect(git(work, "status", "--porcelain")).toBe("");
    const learnSha = git(work, "rev-parse", "HEAD");
    const end = await step("sonar_fix_end");
    expect(end.output.trimEnd().split("\n").at(-1)).toBe(`SONAR FIX: deliver ${fixBranch} ${learnSha}`);
    expect(git(work, "rev-parse", `refs/heads/${fixBranch}`)).toBe(learnSha);
    expect(git(work, "rev-parse", "develop")).toBe(tested);
    expect(branch()).toBe("develop");
  });

  it("a repeat of the commit step makes no second commit and counts nothing twice", async () => {
    const { good } = await keptFix();
    await written(`RULE 1: ${ADVICE}`);
    const first = await checked("LINE 1: OK");
    const sha = git(work, "rev-parse", "HEAD");
    // before the output is recorded: it starts from the verdict's good commit again
    const again = await step("sonar_learn_commit", {}, CLAUDE);
    expect(commits()).toBe(2);
    expect(git(work, "rev-parse", "HEAD~1")).toBe(good);
    expect(section()).toEqual([{ rule: "ts:S1", text: ADVICE, count: 1 }]);
    expect(again.output).toContain(`AFTER: ${good}`);
    // after: the recorded commit is returned as it is
    said("sonar_learn_commit", first.output);
    git(work, "reset", "-q", "--hard", sha);
    const recorded = await step("sonar_learn_commit", {}, CLAUDE);
    expect(recorded.output).toContain(`GOOD: ${sha} `);
    expect(recorded.output).toContain(`AFTER: ${good}`);
    expect(git(work, "rev-parse", "HEAD")).toBe(sha);
    expect(commits()).toBe(2);
    const at = anchors(lastOutput("sonar_fix_start"), lastOutput("sonar_fix_verdict"), recorded.output);
    expect(at?.good).toBe(sha);
  });

  it("puts the section in AGENTS.md when that is the only file, in CLAUDE.md when both are there, and creates CLAUDE.md when neither is", async () => {
    repo({ "CLAUDE.md": null, "AGENTS.md": "# Agents\n" });
    await keptFix();
    await learned();
    expect(section("AGENTS.md")).toEqual([{ rule: "ts:S1", text: ADVICE, count: 1 }]);
    expect(existsSync(FILE("CLAUDE.md"))).toBe(false);
  });

  it("goes into CLAUDE.md when both files are there", async () => {
    repo({ "AGENTS.md": "# Agents\n" });
    await keptFix();
    await learned();
    expect(section()).toEqual([{ rule: "ts:S1", text: ADVICE, count: 1 }]);
    expect(readFileSync(FILE("AGENTS.md"), "utf8")).toBe("# Agents\n");
  });

  it("creates CLAUDE.md when neither is there", async () => {
    repo({ "CLAUDE.md": null });
    await keptFix();
    await learned();
    expect(readFileSync(FILE(), "utf8").startsWith(RULES_BEGIN)).toBe(true);
    expect(section()).toEqual([{ rule: "ts:S1", text: ADVICE, count: 1 }]);
  });

  it("counts a rule that is in the section already, with no agent step and no second line", async () => {
    repo({ "CLAUDE.md": `# Project\n\n${SECTION(line("ts:S1", "Old advice that stays as it is.", 2))}\n\nTail text.\n` });
    await keptFix();
    const r = await step("sonar_learn");
    expect(r.output).toMatch(/^SONAR LEARN: commit — 1 counts go up/);
    const c = await step("sonar_learn_commit");
    expect(c.output).toMatch(/SONAR LEARN: committed — 0 new rules, 1 counts up/);
    expect(section()).toEqual([{ rule: "ts:S1", text: "Old advice that stays as it is.", count: 3 }]);
    expect(readFileSync(FILE(), "utf8").endsWith("\n\nTail text.\n")).toBe(true);
    expect(commits()).toBe(2);
  });
});

describe("what keeps a line out", () => {
  // The approval rules themselves are unit tests (tests/sonar-learn.test.ts, approvedLines); these are the wiring of the step.
  it.each([
    ["a refusal", "LINE 1: REFUSE it is wrong", CODEX],
    ["an answer of Claude", "LINE 1: OK", { FACTORY_AGENT_OF_SONAR_LEARN_CHECK: "Claude" }],
    ["a Codex step that failed", "LINE 1: OK", { ...CODEX, FACTORY_FAILED_SONAR_LEARN_CHECK: "1" }],
  ])("adds no line for %s, and the output says so", async (_name, answer, env) => {
    const { good } = await keptFix();
    await written(`RULE 1: ${ADVICE}`);
    const c = await checked(answer, env);
    expect(c.output).toMatch(/^SONAR LEARN: nothing/);
    expect(c.output).toContain("not added ts:S1: Codex ");
    expect(c.output).not.toContain("GOOD:");
    expect(commits()).toBe(1);
    expect(git(work, "rev-parse", "HEAD")).toBe(good);
    expect(readFileSync(FILE(), "utf8")).toBe("# Project\n\nSome notes.\n");
    const end = await step("sonar_fix_end");
    expect(end.output.trimEnd().split("\n").at(-1)).toContain(`deliver`);
    expect(end.output).toContain(good);
  });

  it("does not write through a link that the checkout tracks at the temporary name of the file", async () => {
    // a tracked link at the name the write would use: a write through it would change a.ts (#1482 review)
    symlinkSync("a.ts", join(work, "CLAUDE.md.tmp"));
    git(work, "add", "-A");
    git(work, ...IDENTITY, "commit", "-q", "-m", "a link");
    tested = git(work, "rev-parse", "HEAD");
    said("verify", `CHECKS: yes\nTESTED: ${tested}`);
    const { good } = await keptFix();
    await learned();
    expect(section()).toEqual([{ rule: "ts:S1", text: ADVICE, count: 1 }]);
    expect(readFileSync(join(work, "a.ts"), "utf8")).toBe("export const a = 2;\n");
    expect(git(work, "rev-parse", "HEAD~1")).toBe(good);
  });

  it("adds no line when Codex was signed out (no check step ran), and still delivers the fix", async () => {
    const { good } = await keptFix();
    await written(`RULE 1: ${ADVICE}`);
    const c = await step("sonar_learn_commit", {}, CLAUDE);
    expect(c.output).toContain("not added ts:S1: Codex did not check the line");
    expect((await step("sonar_fix_end")).output).toContain(`SONAR FIX: deliver`);
    expect(git(work, "rev-parse", "HEAD")).toBe(tested);
    expect(good).not.toBe(tested);
  });

  it("takes no line from a write step that failed or that was not Claude", async () => {
    await keptFix();
    await step("sonar_learn");
    said("sonar_learn_write", `RULE 1: ${ADVICE}`);
    const failed = await step("sonar_learn", {}, { ...CLAUDE, FACTORY_FAILED_SONAR_LEARN_WRITE: "1" });
    expect(failed.output).toMatch(/^SONAR LEARN: commit — no line passed the checks/);
    expect(failed.output).toContain("dropped ts:S1: there is no answer of Claude");
    said("sonar_learn_write", `RULE 1: ${ADVICE}`);
    const other = await step("sonar_learn", {}, { FACTORY_AGENT_OF_SONAR_LEARN_WRITE: "Codex" });
    expect(other.output).toMatch(/^SONAR LEARN: commit — no line passed the checks/);
  });

  it("drops a line that copies six words from a finding message, with the reason, and Codex is not asked", async () => {
    await keptFix([finding("M1", "ts:S1", "Remove this unused import of fs please")]);
    const r = await written("RULE 1: Always remove this unused import of fs early.");
    expect(r.output).toMatch(/^SONAR LEARN: commit — no line passed the checks/);
    expect(r.output).toContain("dropped ts:S1: the line copies 6 words in a row");
    expect(r.output).not.toContain("CHECK 1:");
  });

  it("drops a line with a link, an HTML tag, a marker or a second line", async () => {
    await keptFix();
    for (const bad of ["See https://example.invalid/x for more advice.", "Use <b>constants</b> for fixed values.", `Keep ${RULES_END} out`, "Short"]) {
      const r = await written(`RULE 1: ${bad}`);
      expect(r.output).toMatch(/^SONAR LEARN: commit/);
      expect(r.output).toMatch(/dropped ts:S1: /);
    }
  });

  it("lets the next accepted rule take the single free slot when the leading one is refused", async () => {
    flowVars = { sonar_learn_size: "1" };
    await keptFix([finding("M1", "ts:S1"), finding("M2", "ts:S1"), finding("M3", "ts:S2")], { "ts:S1": "One. Text.", "ts:S2": "Two. Text." });
    const r = await written("RULE 1: Prefer constants for values that never change.\nRULE 2: Close every handle in a finally block.");
    expect(r.output).toContain("CHECK 1: ts:S1");
    expect(r.output).toContain("CHECK 2: ts:S2");
    await checked("LINE 1: REFUSE not right\nLINE 2: OK");
    expect(section()).toEqual([{ rule: "ts:S2", text: "Close every handle in a finally block.", count: 1 }]);
  });
});

describe("the size of the section", () => {
  it("applies the limit to the accepted lines: the rule fixed most stays, the old one on a tie", async () => {
    repo({ "CLAUDE.md": `${SECTION(line("ts:S5", "An old line that is long enough.", 1), line("ts:S6", "Another old line that is long enough.", 4))}\n` });
    await keptFix([finding("M1", "ts:S1"), finding("M2", "ts:S1"), finding("M3", "ts:S2")], { "ts:S1": "One. Text.", "ts:S2": "Two. Text." });
    flowVars = { sonar_learn_size: "2" };
    await written("RULE 1: Prefer constants for values that never change.\nRULE 2: Close every handle in a finally block.");
    const c = await checked("LINE 1: OK\nLINE 2: OK");
    const rules = section();
    expect(Array.isArray(rules) ? rules.map((r) => [r.rule, r.count]) : rules).toEqual([["ts:S6", 4], ["ts:S1", 2]]);
    expect(c.output).toContain("not added ts:S2: the section holds 2 lines");
  });
});

describe("more new rules than one batch holds (#1488)", () => {
  const rules = Array.from({ length: 21 }, (_, i) => `ts:S${2000 + i}`);
  const answers = (from: number, n: number) => Array.from({ length: n }, (_, i) => `RULE ${i + 1}: Prefer constants for values of kind ${from + i} that never change.`).join("\n");
  const oks = (n: number) => Array.from({ length: n }, (_, i) => `LINE ${i + 1}: OK`).join("\n");
  const progressFile = () => join(runDir, "sonar-fix", "learn.json");
  const count = () => {
    const kept = section();
    return Array.isArray(kept) ? kept.length : kept;
  };

  /** The first batch up to and with its commit step. */
  async function firstBatch(checkAnswer = oks(20)) {
    const fix = await keptFix(rules.map((r, i) => finding(`M${i}`, r)), Object.fromEntries(rules.map((r) => [r, `${r}: a rule.`])));
    const check = await written(answers(0, 20));
    expect(check.output).toMatch(/^SONAR LEARN: check — 20 lines/);
    return { ...fix, commit: await checked(checkAnswer) };
  }

  it("learns them in two batches, with one commit that holds every line", async () => {
    const { good, commit } = await firstBatch();
    expect(commit.output.trim()).toBe("SONAR LEARN: next — batch 2 of 2");
    expect(commits()).toBe(1);
    const write = await step("sonar_learn");
    expect(write.output).toMatch(/^SONAR LEARN: write — 1 new rules \(batch 2 of 2\)/);
    said("sonar_learn_write", answers(20, 1));
    expect((await step("sonar_learn", {}, CLAUDE)).output).toMatch(/^SONAR LEARN: check — 1 lines/);
    const c = await checked("LINE 1: OK");
    expect(c.output).toContain("SONAR LEARN: committed — 21 new rules, 0 counts up");
    expect(commits()).toBe(2);
    expect(git(work, "rev-parse", "HEAD~1")).toBe(good);
    expect(count()).toBe(21);
  });

  it("gives the place of a refused line in the section to a rule of a later batch", async () => {
    flowVars = { sonar_learn_size: "20" };
    await firstBatch(oks(20).replace("LINE 1: OK", "LINE 1: REFUSE no"));
    await written(answers(20, 1));
    const c = await checked("LINE 1: OK");
    expect(c.output).toContain("committed — 20 new rules");
    expect(c.output).toContain("not added ts:S2000: Codex did not approve the line");
    expect(readFileSync(FILE(), "utf8")).toContain("(SonarQube ts:S2020, fixed 1 times)");
  });

  it("gives the same answer on a repeat of the commit step, recorded or not, and does not move on twice", async () => {
    await firstBatch();
    const saved = readFileSync(progressFile(), "utf8");
    const recorded = await step("sonar_learn_commit", {}, { ...CLAUDE, ...CODEX });
    // as after a restart between saving the progress and recording the output
    outputs = outputs.filter(([id]) => id !== "sonar_learn_commit");
    const unrecorded = await step("sonar_learn_commit", {}, { ...CLAUDE, ...CODEX });
    for (const r of [recorded, unrecorded]) expect(r.output.trim()).toBe("SONAR LEARN: next — batch 2 of 2");
    expect(readFileSync(progressFile(), "utf8")).toBe(saved);
    expect(commits()).toBe(1);
  });

  it("never applies the answer of the batch before to the next batch", async () => {
    await firstBatch();
    await step("sonar_learn");
    // the write step of batch 2 did not run: only the answer of batch 1 is there
    const c = await step("sonar_learn_commit", {}, { ...CLAUDE, ...CODEX });
    expect(c.output).toContain("dropped ts:S2020: there is no answer of Claude");
    expect(c.output).toContain("committed — 20 new rules");
    expect(count()).toBe(20);
  });

  it("learns nothing when the saved progress cannot be read", async () => {
    await firstBatch();
    writeFileSync(progressFile(), "{");
    expect((await step("sonar_learn")).output).toMatch(/^SONAR LEARN: nothing — the progress of the learning could not be read/);
  });

  it("learns and commits nothing when the saved progress is there but cannot be read, and does not overwrite it (#1504)", async () => {
    const { good } = await firstBatch();
    await written(answers(20, 1));
    // a folder at the name of the file makes the read fail, also for root
    rmSync(progressFile());
    mkdirSync(progressFile());
    const nothing = /^SONAR LEARN: nothing — the progress of the learning could not be read/;
    const learn = await step("sonar_learn");
    expect(learn.output).toMatch(nothing);
    expect(learn.output).not.toContain("write —");
    const c = await checked("LINE 1: OK");
    expect(c.output).toMatch(nothing);
    expect(c.output).not.toContain("GOOD:");
    expect(c.output).not.toContain("next —");
    expect(commits()).toBe(1);
    expect(git(work, "rev-parse", "HEAD")).toBe(good);
    expect(readFileSync(FILE(), "utf8")).toBe("# Project\n\nSome notes.\n");
    expect(statSync(progressFile()).isDirectory()).toBe(true);
  });
});

describe("the output of the commit (#1488)", () => {
  it("counts as new only what the written section holds, after the counts of known rules went up", async () => {
    flowVars = { sonar_learn_size: "1" };
    repo({ "CLAUDE.md": `${SECTION(line("ts:S1", "Old advice that stays as it is.", 1))}\n` });
    await keptFix([finding("M1", "ts:S1"), finding("M2", "ts:S1"), finding("M3", "ts:S2"), finding("M4", "ts:S2")], { "ts:S2": "Two. Text." });
    await written("RULE 1: Close every handle in a finally block.");
    const c = await checked("LINE 1: OK");
    expect(c.output).toContain("committed — 0 new rules, 1 counts up");
    expect(c.output).toContain("not added ts:S2: the section holds 1 lines");
    expect(section()).toEqual([{ rule: "ts:S1", text: "Old advice that stays as it is.", count: 3 }]);
  });
});

describe("the wiring in release-daily", () => {
  const find = (id: string) => flow.steps.find((s) => s.id === id);

  it("sends a finished loop to sonar_learn and the learn steps on", () => {
    expect(find("sonar_fix_batch")?.routes).toEqual([{ if: "^SONAR FIX: done", goto: "sonar_learn" }]);
    expect(find("sonar_learn")).toMatchObject({
      type: "shell",
      on_success: "sonar_learn_write",
      on_failure: "sonar_fix_end",
      routes: [
        { if: "^SONAR LEARN: (skip|nothing)", goto: "sonar_fix_end" },
        { if: "^SONAR LEARN: commit", goto: "sonar_learn_commit" },
        { if: "^SONAR LEARN: check", goto: "sonar_learn_check" },
      ],
    });
    expect((find("sonar_learn_commit") as { routes?: unknown[] } | undefined)?.routes?.[0]).toEqual({ if: "^SONAR LEARN: next", goto: "sonar_learn" });
    const visits = ["sonar_learn", "sonar_learn_write", "sonar_learn_check", "sonar_learn_commit"].map((id) => find(id)?.max_visits);
    expect(visits).toEqual([2, 1, 1, 1].map((n) => n * LEARN_BATCHES_MAX));
    expect(find("sonar_learn_write")).toMatchObject({ type: "claude", on_success: "sonar_learn", on_failure: "sonar_learn", on_no_result: "sonar_learn" });
    expect(find("sonar_learn_commit")).toMatchObject({ type: "shell", on_success: "sonar_fix_end", on_failure: "sonar_fix_end" });
  });

  it("checks with Codex, signed out or not, and every outcome goes to the commit step", () => {
    expect(find("sonar_learn_check")).toMatchObject({
      type: "claude",
      agent: "codex",
      skip_if_signed_out: true,
      jump_only: true,
      on_success: "sonar_learn_commit",
      on_failure: "sonar_learn_commit",
      on_no_result: "sonar_learn_commit",
    });
  });

  it("gives the learn variable a default, and keeps the token away from the agent steps", () => {
    expect(flow.vars?.sonar_learn_size).toBe("30");
    for (const id of ["sonar_learn", "sonar_learn_write", "sonar_learn_check", "sonar_learn_commit"]) expect(JSON.stringify(find(id))).not.toContain("FOUNDRY_SONAR");
  });

  it("tells every coding step that starts its own session to follow the section (#1488)", () => {
    const sentence = "read it (in whichever of the two files has it) and follow its rules in your change";
    type Step = { id: string; type?: string; resume?: string; permission_mode?: string; prompt?: string };
    // they write documents and skills, not code
    const noCode = new Set(["docs", "skill-write/write"]);
    const missing: string[] = [];
    let found = 0;
    for (const dir of ["flows", "tests/fixtures/flows", "blocks"]) {
      for (const name of readdirSync(resolve(dir))) {
        const text = readFileSync(resolve(dir, name), "utf8");
        // the hand-written flows of the engine tests are not shipped
        if (dir.startsWith("tests/") && !text.includes("Generated by scripts/build-flows.mjs")) continue;
        const doc = parseYaml(text) as { defaults?: { permission_mode?: string }; steps: Step[] };
        const flowName = name.replace(/\.yaml$/, "");
        for (const s of doc.steps) {
          const edits = (s.permission_mode ?? doc.defaults?.permission_mode) === "acceptEdits";
          if (s.type !== "claude" || s.resume !== undefined || !edits || noCode.has(s.id) || noCode.has(`${flowName}/${s.id}`)) continue;
          found++;
          // a block wraps its lines
          if (!(s.prompt ?? "").replace(/\s+/g, " ").includes(sentence)) missing.push(`${dir}/${flowName}: ${s.id}`);
        }
      }
    }
    expect(missing).toEqual([]);
    expect(found).toBeGreaterThan(20);
  });

  it("tells the reviewers to check against the section", () => {
    const sentence = 'section "SonarQube rules (kept by the Foundry)"';
    const promptOf = (s: { prompt?: string } | undefined) => s?.prompt ?? "";
    const prompts = [
      promptOf(find("sonar_fix_review") as { prompt?: string } | undefined),
      promptOf(loadFlow("issue-gitflow", root).flow.steps.find((s) => s.id === "review_1") as { prompt?: string } | undefined),
      readFileSync(resolve("blocks/code-review.yaml"), "utf8"),
      readFileSync(resolve("blocks/cross-review.yaml"), "utf8"),
    ];
    for (const p of prompts) expect(p).toContain(sentence);
  });
});
