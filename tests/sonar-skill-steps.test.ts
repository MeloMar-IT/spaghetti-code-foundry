import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadFlow } from "../src/flow/load.js";
import type { Flow } from "../src/flow/schema.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { RULES_BEGIN, RULES_END, RULES_HEADING } from "../src/sonar-learn.js";
import { bumpMinor, SKILL_HEADING } from "../src/sonar-skill.js";

// The steps of the learned SonarQube rules for the shipped skills (#1484): sonar_skill and sonar_skill_pr run alone on a real git
// checkout with a bare remote and the fake gh; the answers of Claude and Codex are made up. The decisions are unit tests
// (tests/sonar-skill.test.ts); the whole loop is in tests/sonar-fix-flow.test.ts.
// test-budget: each case runs a few real shell steps on real git repositories.
const IDENTITY = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
const git = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
const ADVICE = "Prefer constants for values that never change.";
const OTHER = "Close the stream in a finally block.";
const SECTION = (...rules: [string, string][]) => [RULES_BEGIN, RULES_HEADING, "", ...rules.map(([k, t]) => `- ${t} (SonarQube ${k}, fixed 1 times)`), RULES_END, ""].join("\n");
const CLAUDE = { FACTORY_AGENT_OF_SONAR_SKILL_DECIDE: "Claude" };
const CODEX = { FACTORY_AGENT_OF_SONAR_SKILL_CHECK: "Codex" };
const BRANCH = "sonar-skill/r1";

let root: string, template: string, flow: Flow;
let tmp: string, work: string, remote: string, runDir: string, log: string;
let outputs: Map<string, string>;

/** The skill budgets are raised in the template, so that the real skills have room for a line. */
const withBudget = (md: string, n: number): string =>
  /budget-coder-tokens: "\d+"/.test(md)
    ? md.replace(/budget-coder-tokens: "\d+"/, `budget-coder-tokens: "${n}"`)
    : md.replace(/\n---\n/, `\nmetadata:\n  budget-coder-tokens: "${n}"\n---\n`);

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "scf-sonar-skill-"));
  flow = loadFlow("release-daily", root).flow;
  template = join(root, "template");
  mkdirSync(join(template, "skills"), { recursive: true });
  git(template, "init", "-q", "-b", "develop");
  for (const id of ["typescript", "nodejs"]) {
    cpSync(resolve("skills", id), join(template, "skills", id), { recursive: true });
    const file = join(template, "skills", id, "SKILL.md");
    writeFileSync(file, withBudget(readFileSync(file, "utf8"), 5000));
  }
  writeFileSync(join(template, "a.ts"), "export const a = 1;\n");
  writeFileSync(join(template, "CLAUDE.md"), "# Project\n");
  git(template, "add", "-A");
  git(template, ...IDENTITY, "commit", "-q", "-m", "first");
  mkdirSync(join(root, "bin"));
  symlinkSync(resolve("tests/fixtures/fake-gh.sh"), join(root, "bin", "gh"));
  chmodSync(resolve("tests/fixtures/fake-gh.sh"), 0o755);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  tmp = mkdtempSync(join(root, "case-"));
  work = join(tmp, "work");
  remote = join(tmp, "remote.git");
  runDir = join(tmp, "run");
  log = join(tmp, "gh.log");
  mkdirSync(runDir);
  cpSync(template, work, { recursive: true });
  git(tmp, "clone", "-q", "--bare", template, remote);
  git(work, "remote", "add", "origin", remote);
  git(work, "fetch", "-q", "origin");
  outputs = new Map();
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** The loop as it leaves it: a fix commit, then the commit of learned rules; the checkout stands on the fix branch. */
function prepare(rules: [string, string][] = [["ts:S1", ADVICE]]) {
  const base = git(work, "rev-parse", "HEAD");
  const fixBranch = "sonar-fix/2026-12-13";
  git(work, "checkout", "-q", "-b", fixBranch);
  writeFileSync(join(work, "a.ts"), "export const a = 2;\n");
  git(work, "add", "-A");
  git(work, ...IDENTITY, "commit", "-q", "-m", "SonarQube fix, round 1");
  const good = git(work, "rev-parse", "HEAD");
  writeFileSync(join(work, "CLAUDE.md"), `# Project\n\n${SECTION(...rules)}`);
  git(work, "add", "-A");
  git(work, ...IDENTITY, "commit", "-q", "-m", "SonarQube: learned rules");
  const learn = git(work, "rev-parse", "HEAD");
  writeFileSync(
    join(runDir, "sonar-rules.json"),
    JSON.stringify({ version: 1, rules: Object.fromEntries(rules.map(([k]) => [k, "A description of the rule."])) }),
  );
  outputs.set("sonar_fix_start", `BRANCH: ${fixBranch}\nBASE: ${base}`);
  outputs.set("sonar_fix_verdict", `GOOD: ${base} ${fixBranch}\nGOOD: ${good} ${fixBranch}\nSONAR FIX: approved`);
  outputs.set("sonar_learn_commit", `GOOD: ${learn} ${fixBranch}\nAFTER: ${good}\nSONAR LEARN: committed — ${rules.length} new rules, 0 counts up`);
}

async function step(id: string, env: Record<string, string> = {}, vars: Record<string, string> = {}) {
  const r = await runShellStepAlone({
    flow,
    stepId: id,
    workspace: work,
    runDir,
    runId: "r1",
    outputs: [...outputs],
    vars: { github_repo: "acme/app", sonar_fix: "yes", ...vars },
    fakeTools: join(root, "bin"),
    env: { FAKE_GH_LOG: log, FACTORY_SELF_REPO: "acme/app", ...env },
    timeoutMs: 60_000,
  });
  outputs.delete(id);
  outputs.set(id, r.output);
  return r;
}
const said = (id: string, text: string) => {
  outputs.delete(id);
  outputs.set(id, text);
};

interface Round {
  choose?: string;
  check?: string;
  env?: Record<string, string>;
  vars?: Record<string, string>;
}
/** The whole round up to the end of sonar_skill_pr. */
async function round(o: Round = {}) {
  const env = o.env ?? {};
  const first = await step("sonar_skill", env, o.vars);
  said("sonar_skill_decide", o.choose ?? "RULE 1: typescript");
  const second = await step("sonar_skill", { ...CLAUDE, ...env }, o.vars);
  said("sonar_skill_check", o.check ?? "LINE 1: OK");
  const pr = await step("sonar_skill_pr", { ...CLAUDE, ...CODEX, ...env }, o.vars);
  return { first, second, pr };
}

const ghLog = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
const creates = () => ghLog().split("\n").filter((l) => l.startsWith("gh pr create"));
const remoteBranches = () => git(remote, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");
const remoteFile = (ref: string, path: string) => git(remote, "show", `${ref}:${path}`);
const snapshot = () => [git(work, "rev-parse", "HEAD"), git(work, "symbolic-ref", "HEAD"), git(work, "for-each-ref", "--format=%(refname) %(objectname)")].join("\n");
/** A commit on the remote develop, as another person's push would be. */
function advanceRemote(files: Record<string, string>) {
  const other = join(tmp, "other");
  rmSync(other, { recursive: true, force: true });
  git(tmp, "clone", "-q", "-b", "develop", remote, other);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(other, name, ".."), { recursive: true });
    writeFileSync(join(other, name), text);
  }
  git(other, "add", "-A");
  git(other, ...IDENTITY, "commit", "-q", "-m", "someone else");
  git(other, "push", "-q", "origin", "develop");
  return git(remote, "rev-parse", "develop");
}
const noPublication = () => {
  expect(remoteBranches()).not.toContain(BRANCH);
  expect(ghLog()).not.toMatch(/pr create/);
};

describe("wiring of release-daily", () => {
  const byId = (id: string) => flow.steps.find((s) => s.id === id);
  it("routes the commit of learned rules to the skill steps", () => {
    const commit = byId("sonar_learn_commit");
    // the first route sends the next batch of rules back to sonar_learn (#1488)
    expect(commit?.routes).toEqual([{ if: "^SONAR LEARN: next", goto: "sonar_learn" }, { if: "^SONAR LEARN: committed", goto: "sonar_skill" }]);
    expect(commit?.on_success).toBe("sonar_fix_end");
    expect(byId("sonar_skill")?.routes).toEqual([
      { if: "^SONAR SKILL: (skip|nothing)", goto: "sonar_fix_end" },
      { if: "^SONAR SKILL: check", goto: "sonar_skill_check" },
    ]);
    expect(byId("sonar_skill")?.on_success).toBe("sonar_skill_decide");
    expect(byId("sonar_skill_decide")?.on_success).toBe("sonar_skill");
    expect(byId("sonar_skill_check")?.on_success).toBe("sonar_skill_pr");
    expect(byId("sonar_skill_pr")?.on_success).toBe("sonar_fix_end");
    expect(byId("sonar_skill_pr")).toMatchObject({ type: "shell", repo_access: true });
    expect(byId("sonar_skill")).not.toHaveProperty("repo_access");
  });
  it("tells both agents to read the skill and to refuse guidance it has already", () => {
    for (const id of ["sonar_skill_decide", "sonar_skill_check"]) {
      const step = byId(id);
      const prompt = step && "prompt" in step ? String(step.prompt) : "";
      expect(prompt).toMatch(/Read the SKILL\.md|read the SKILL\.md/);
      expect(prompt).toMatch(/already|equivalent duplicate/);
      expect(prompt).not.toContain("FOUNDRY_SONAR");
    }
    const check = byId("sonar_skill_check");
    expect(check && "agent" in check ? check.agent : "").toBe("codex");
  });
  it("pushes with plain git push, never to develop, and never turns the hook off", () => {
    const pr = byId("sonar_skill_pr");
    const run = pr && "run" in pr ? String(pr.run) : "";
    expect(run).toContain('git push -q origin "$sha:refs/heads/$branch"');
    expect(run).not.toContain("hooksPath");
    expect(run).toContain("--refmap=");
    expect(run).toContain("trap cleanup EXIT");
  });
});

describe("sonar_skill: what Claude and Codex are asked", () => {
  it("hands the new rule to Claude, then the chosen rule to Codex", async () => {
    prepare();
    const first = await step("sonar_skill");
    expect(first.output).toMatch(/^SONAR SKILL: decide — 1 rules/);
    expect(first.output).toContain("RULE 1: ts:S1");
    expect(first.output).toContain(`| ${ADVICE}`);
    said("sonar_skill_decide", "RULE 1: typescript");
    const second = await step("sonar_skill", CLAUDE);
    expect(second.output).toMatch(/^SONAR SKILL: check — 1 rules/);
    expect(second.output).toContain("CHECK 1: ts:S1 → typescript");
  });
  it("ends with nothing when Claude says none, answered nothing or is not Claude", async () => {
    prepare();
    await step("sonar_skill");
    for (const [answer, env] of [["RULE 1: none", CLAUDE], ["no idea", CLAUDE], ["RULE 1: typescript", { FACTORY_AGENT_OF_SONAR_SKILL_DECIDE: "Codex" }], ["RULE 1: typescript", { ...CLAUDE, FACTORY_FAILED_SONAR_SKILL_DECIDE: "1" }]] as const) {
      said("sonar_skill_decide", answer);
      expect((await step("sonar_skill", env)).output).toMatch(/^SONAR SKILL: nothing — /);
    }
  });
  it("hands over every rule that is new in the section", async () => {
    prepare([["ts:S1", ADVICE], ["ts:S2", OTHER]]);
    const out = (await step("sonar_skill")).output;
    expect(out).toMatch(/^SONAR SKILL: decide — 2 rules/);
    expect(out).toContain("RULE 2: ts:S2");
  });
  it("is skipped when the learn step committed nothing", async () => {
    prepare();
    outputs.set("sonar_learn_commit", "SONAR LEARN: nothing — no line was added");
    expect((await step("sonar_skill")).output).toMatch(/^SONAR SKILL: nothing — no rule was learned/);
  });
});

describe("sonar_skill_pr: the pull request", () => {
  it("adds the line, bumps the version, pushes a branch and opens a pull request to develop", async () => {
    prepare();
    // develop moved on after the checkout was prepared: the branch is built on the newest develop
    const newest = advanceRemote({ "notes.txt": "later\n" });
    const before = snapshot();
    const { pr } = await round();
    expect(pr.output).toMatch(/SONAR SKILL: ready — 1 rules in 1 skills/);
    expect(pr.output).toMatch(/SONAR SKILL: pull request — /);
    expect(remoteBranches()).toContain(BRANCH);
    const md = remoteFile(BRANCH, "skills/typescript/SKILL.md");
    expect(md).toContain(SKILL_HEADING);
    expect(md).toContain(`- ${ADVICE} (SonarQube ts:S1)`);
    const wanted = bumpMinor(readFileSync(join(template, "skills", "typescript", "skill.yaml"), "utf8"));
    expect(wanted?.to).toMatch(/^\d+\.\d+\.0$/);
    expect(remoteFile(BRANCH, "skills/typescript/skill.yaml")).toContain(`version: ${wanted?.to}`);
    expect(remoteFile(BRANCH, "skills/nodejs/skill.yaml")).toBe(readFileSync(join(template, "skills", "nodejs", "skill.yaml"), "utf8").trimEnd());
    expect(git(remote, "rev-parse", `${BRANCH}^`)).toBe(newest);
    expect(git(remote, "rev-parse", "develop")).toBe(newest);
    expect(creates()).toHaveLength(1);
    expect(creates()[0]).toContain("--base develop");
    expect(creates()[0]).toContain("--head sonar-skill/r1");
    expect(ghLog()).not.toContain("claude-factory run=");
    // the release checkout: HEAD, branch and every ref are as they were; the private refs are gone
    expect(snapshot()).toBe(before);
    expect(snapshot()).not.toContain("refs/sonar-skill");
  });

  it.each([
    ["Codex refuses", { check: "LINE 1: REFUSE not general" }, {}],
    ["Codex answers something else", { check: "I think it looks fine." }, {}],
    ["Codex failed", { check: "LINE 1: OK" }, { FACTORY_FAILED_SONAR_SKILL_CHECK: "1" }],
    ["the check was not Codex", { check: "LINE 1: OK" }, { FACTORY_AGENT_OF_SONAR_SKILL_CHECK: "Claude" }],
    ["Claude says none", { choose: "RULE 1: none" }, {}],
  ] as const)("adds nothing when %s", async (_why, o: Round, extra: Record<string, string>) => {
    prepare();
    const first = await step("sonar_skill");
    expect(first.output).toMatch(/decide/);
    said("sonar_skill_decide", o.choose ?? "RULE 1: typescript");
    await step("sonar_skill", CLAUDE);
    said("sonar_skill_check", o.check ?? "LINE 1: OK");
    const pr = await step("sonar_skill_pr", { ...CLAUDE, ...CODEX, ...extra });
    expect(pr.exitCode).toBe(0);
    expect(pr.output).toMatch(/SONAR SKILL: nothing — /);
    noPublication();
  });

  it("adds nothing when the rule is in the skill already, by key or by text", async () => {
    prepare();
    const md = readFileSync(join(template, "skills", "typescript", "SKILL.md"), "utf8");
    advanceRemote({ "skills/typescript/SKILL.md": `${md.trimEnd()}\n\n${SKILL_HEADING}\n\n- Something else. (SonarQube ts:S1)\n` });
    expect((await round()).pr.output).toMatch(/not added ts:S1: the typescript skill has it already/);
    noPublication();
    advanceRemote({ "skills/typescript/SKILL.md": `${md.trimEnd()}\n\n- prefer constants for values that never change\n` });
    expect((await round()).pr.output).toMatch(/has it already/);
    noPublication();
  });

  it("leaves a rule out that would go over the token budget, and says why", async () => {
    prepare();
    advanceRemote({ "skills/typescript/SKILL.md": withBudget(readFileSync(join(template, "skills", "typescript", "SKILL.md"), "utf8"), 10) });
    const { pr } = await round();
    expect(pr.output).toMatch(/not added ts:S1: the typescript skill would be \d+ tokens, over its budget of 10/);
    noPublication();
  });

  it("makes nothing when pushing is off", async () => {
    prepare();
    const { pr } = await round({ env: { FACTORY_NO_PUSH: "1" } });
    expect(pr.output).toMatch(/SONAR SKILL: nothing — pushing is off/);
    noPublication();
  });

  it("does not open a second pull request, and does not push again", async () => {
    prepare();
    await round();
    const tip = git(remote, "rev-parse", BRANCH);
    const again = await step("sonar_skill_pr", { ...CLAUDE, ...CODEX });
    expect(again.output).toMatch(/is there already; it is not pushed again/);
    expect(again.output).toMatch(/the pull request is there already/);
    expect(creates()).toHaveLength(1);
    expect(git(remote, "rev-parse", BRANCH)).toBe(tip);
  });

  const DOWN = { FAKE_GH_FAIL: "pr create", FAKE_GH_FAIL_TEXT: "HTTP 502: Bad Gateway" };
  /** sonar_skill_pr alone: the answers of Claude and Codex are given, and the step makes the commit, the push and the pull request. */
  const skillPr = async (env: Record<string, string> = {}, vars: Record<string, string> = {}) => {
    said("sonar_skill_decide", "RULE 1: typescript");
    said("sonar_skill_check", "LINE 1: OK");
    return step("sonar_skill_pr", { ...CLAUDE, ...CODEX, ...env }, vars);
  };

  it("tries again after a short GitHub failure, in the same step", async () => {
    prepare();
    const pr = await skillPr({ ...DOWN, FAKE_GH_FAIL_TIMES: "1" }, { release_pr_waits: "0" });
    expect(pr.output).toContain("GitHub failed for a moment — trying again in 0 s");
    expect(pr.output).toMatch(/SONAR SKILL: pull request — https:/);
    expect(creates()).toHaveLength(2);
  });

  it("retries the pull request on the commit that is on the remote, with no second push", async () => {
    prepare();
    const env = { ...DOWN, FAKE_GH_FAIL_TIMES: "2" };
    const vars = { release_pr_waits: "0" };
    const first = await skillPr(env, vars);
    expect(first.output).toMatch(/SONAR SKILL: nothing — the pull request was not opened; the next daily run tries again/);
    const tip = git(remote, "rev-parse", BRANCH);
    expect(git(work, "for-each-ref", "refs/sonar-skill")).toBe("");
    const second = await step("sonar_skill_pr", { ...CLAUDE, ...CODEX, ...env }, vars);
    expect(second.output).toMatch(/SONAR SKILL: pull request — /);
    expect(git(remote, "rev-parse", BRANCH)).toBe(tip);
    expect(git(work, "for-each-ref", "refs/sonar-skill")).toBe("");
    expect(creates()).toHaveLength(3);
  });

  it("does not try a refusal again", async () => {
    prepare();
    const env = { FAKE_GH_FAIL: "pr create", FAKE_GH_FAIL_TEXT: "HTTP 422: Validation Failed" };
    const pr = await skillPr(env, { release_pr_waits: "0 0" });
    expect(pr.ok).toBe(true);
    expect(pr.output).toMatch(/the next daily run tries again/);
    expect(creates()).toHaveLength(1);
  });

  it("makes no second pull request when the failed call made it", async () => {
    prepare();
    const env = { FAKE_GH_CREATE_THEN_FAIL: "1", FAKE_GH_FAIL_TEXT: "HTTP 502: Bad Gateway" };
    const pr = await skillPr(env, { release_pr_waits: "0" });
    expect(pr.output).toMatch(/SONAR SKILL: the pull request is there already — https:/);
    expect(creates()).toHaveLength(1);
  });

  it("creates nothing when the lookup of the pull request fails", async () => {
    prepare();
    const env = { FAKE_GH_FAIL: "pr view", FAKE_GH_FAIL_TEXT: "HTTP 502: Bad Gateway", FACTORY_GH_RETRY_MS: "0,0" };
    const pr = await skillPr(env, { release_pr_waits: "0" });
    expect(pr.ok).toBe(true);
    expect(pr.output).toMatch(/the next daily run tries again/);
    expect(creates()).toHaveLength(0);
  });

  it("leaves a lasting failure to a later run, which opens the pull request of this very branch", async () => {
    prepare();
    const { pr } = await round({ env: DOWN, vars: { release_pr_waits: "0 0" } });
    expect(pr.ok).toBe(true);
    expect(pr.output).toMatch(/the next daily run tries again/);
    expect(creates()).toHaveLength(3);
    expect(remoteBranches()).toContain(BRANCH);
    // a later run: a fresh checkout and run folder, nothing of the earlier one
    const later = join(tmp, "later");
    const laterRun = join(tmp, "later-run");
    git(tmp, "clone", "-q", remote, later);
    mkdirSync(laterRun);
    const r = await runShellStepAlone({
      flow,
      stepId: "sonar_skill_pending",
      workspace: later,
      runDir: laterRun,
      runId: "r2",
      vars: { github_repo: "acme/app", sonar_fix: "yes" },
      fakeTools: join(root, "bin"),
      env: { FAKE_GH_LOG: log, FACTORY_SELF_REPO: "acme/app" },
      timeoutMs: 60_000,
    });
    expect(r.output).toMatch(/SONAR SKILL: pull request — https:/);
    expect(creates()).toHaveLength(4);
    expect(creates().at(-1)).toContain(`--base develop --head ${BRANCH} `);
    expect(ghLog()).toContain(`- ${ADVICE} (SonarQube ts:S1)`);
  });

  it("refuses a remote branch whose tip is a commit this run did not make, even with the same skill files", async () => {
    prepare();
    await round();
    const count = creates().length;
    // an unrelated commit, then a commit with the same skill files as the branch of this run
    const other = join(tmp, "other");
    rmSync(other, { recursive: true, force: true });
    git(tmp, "clone", "-q", "-b", BRANCH, remote, other);
    writeFileSync(join(other, "notes.txt"), "unrelated\n");
    git(other, "add", "-A");
    git(other, ...IDENTITY, "commit", "-q", "-m", "unrelated");
    for (const f of ["skills/typescript/SKILL.md", "skills/typescript/skill.yaml"]) writeFileSync(join(other, f), remoteFile(BRANCH, f));
    git(other, "add", "-A");
    git(other, ...IDENTITY, "commit", "-q", "-m", "skill files");
    git(other, "push", "-q", "origin", BRANCH);
    const pr = await step("sonar_skill_pr", { ...CLAUDE, ...CODEX });
    expect(pr.output).toMatch(/not the one this step made/);
    expect(creates()).toHaveLength(count);
  });

  it("refuses a remote branch whose skill change this run did not make", async () => {
    prepare();
    await round();
    const count = creates().length;
    // a single commit on develop with other skill text, pushed over the branch of this run
    const other = join(tmp, "other");
    rmSync(other, { recursive: true, force: true });
    git(tmp, "clone", "-q", "-b", "develop", remote, other);
    git(other, "checkout", "-q", "-B", BRANCH);
    writeFileSync(join(other, "skills/nodejs/SKILL.md"), `${readFileSync(join(other, "skills/nodejs/SKILL.md"), "utf8")}\n- not approved by anyone (SonarQube ts:S9)\n`);
    git(other, "add", "-A");
    git(other, ...IDENTITY, "commit", "-q", "-m", "other skill text");
    git(other, "push", "-q", "-f", "origin", BRANCH);
    const pr = await step("sonar_skill_pr", { ...CLAUDE, ...CODEX });
    expect(pr.output).toMatch(/not the one this step made/);
    expect(creates()).toHaveLength(count);
  });

  it("refuses a branch on the remote that changes more than the skill files", async () => {
    prepare();
    const other = join(tmp, "other");
    git(tmp, "clone", "-q", "-b", "develop", remote, other);
    git(other, "checkout", "-q", "-b", BRANCH);
    writeFileSync(join(other, "evil.sh"), "echo hi\n");
    git(other, "add", "-A");
    git(other, ...IDENTITY, "commit", "-q", "-m", "x");
    git(other, "push", "-q", "origin", BRANCH);
    const { pr } = await round();
    expect(pr.output).toMatch(/not the one this step made/);
    expect(creates()).toHaveLength(0);
    expect(git(work, "for-each-ref", "refs/sonar-skill")).toBe("");
  });
});

describe("only the Foundry's own repository", () => {
  it.each([
    ["another name", { FACTORY_SELF_REPO: "acme/other" }, {}],
    ["no own repository known", { FACTORY_SELF_REPO: "" }, {}],
    ["a local project", {}, { github_repo: "local:app" }],
  ] as const)("does nothing for %s", async (_why, env: Record<string, string>, vars: Record<string, string>) => {
    prepare();
    const first = await step("sonar_skill", env, vars);
    expect(first.output).toMatch(/^SONAR SKILL: skip — this is not the Foundry's own repository/);
    // sonar_skill_pr with approving answers, run directly
    said("sonar_skill_decide", "RULE 1: typescript");
    said("sonar_skill_check", "LINE 1: OK");
    const pr = await step("sonar_skill_pr", { ...CLAUDE, ...CODEX, ...env }, vars);
    expect(pr.output).toMatch(/SONAR SKILL: skip — this is not the Foundry's own repository/);
    noPublication();
    expect(ghLog()).toBe("");
  });
});
