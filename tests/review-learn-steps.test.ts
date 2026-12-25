import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadFlow } from "../src/flow/load.js";
import type { Flow } from "../src/flow/schema.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { markerText, parseRecord, REVIEW_FORM } from "../src/review-learn.js";
import { repoKey } from "../src/security-learn.js";
import { parseRulesSection } from "../src/sonar-learn.js";
import { parseSeen, parseSubmission, REQUEST_FILE, ruleFileContent, ruleRef, RULES_DIR, seenFile, submittedFile } from "../src/send-back-rules.js";

// The steps of the rules learned from repeated review findings (#1756): review_learn and review_learn_pr run alone on a real git checkout
// with a bare remote and the fake gh; the answers of Claude and Codex are made up. The decisions are unit tests (tests/review-learn.test.ts).
// test-budget: each case runs a few real shell steps on real git repositories.
const IDENTITY = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
const git = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
const LINE = "Handle every error that you catch.";
const LINE2 = "Take the locks in one fixed order everywhere.";
const CLAUDE = { FACTORY_AGENT_OF_REVIEW_LEARN_WRITE: "Claude" };
const CODEX = { FACTORY_AGENT_OF_REVIEW_LEARN_CHECK: "Codex" };
const ERRORS = "[high] the handler swallows an error";
const LOCKS = "[high] a deadlock in the queue";
const DAY = 86_400_000;
const KEY = repoKey("acme/app");

let root: string, template: string, flow: Flow;
let tmp: string, work: string, remote: string, data: string, log: string;
let outputs: Map<string, string>;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "scf-review-learn-"));
  flow = loadFlow("release-daily", root).flow;
  template = join(root, "template");
  mkdirSync(template);
  git(template, "init", "-q", "-b", "develop");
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
  data = join(tmp, "data");
  log = join(tmp, "gh.log");
  mkdirSync(join(data, "runs"), { recursive: true });
  cpSync(template, work, { recursive: true });
  git(tmp, "clone", "-q", "--bare", template, remote);
  git(work, "remote", "add", "origin", remote);
  git(work, "fetch", "-q", "origin");
  outputs = new Map();
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** A finished story run with its findings list (#1755): one finding in the first pass. */
function story(id: string, n: number, text = ERRORS, daysAgo = 1) {
  const dir = join(data, "runs", id);
  mkdirSync(dir, { recursive: true });
  const startedAt = new Date(Date.now() - daysAgo * DAY).toISOString();
  writeFileSync(join(dir, "run.json"), JSON.stringify({ status: "succeeded", startedAt, vars: { github_repo: "acme/app", issue: String(n) } }));
  const severity = /^\[(high|medium|low)\]/.exec(text)?.[1] ?? "high";
  const findings = [{ id: "C1", sources: ["review"], severity, text, blocking: false }];
  writeFileSync(join(dir, "findings.json"), JSON.stringify({ version: 1, collect: { cause: "review", findings } }));
}
const stories = (n: number, text = ERRORS, daysAgo = 1, from = 1) => Array.from({ length: n }, (_, i) => story(`s${from + i}`, from + i, text, daysAgo));

interface Where {
  run?: string;
  inRuns?: boolean;
}
async function step(id: string, env: Record<string, string> = {}, vars: Record<string, string> = {}, where: Where = {}) {
  const run = where.run ?? "r1";
  const runDir = where.inRuns === false ? join(tmp, "elsewhere") : join(data, "runs", run);
  mkdirSync(runDir, { recursive: true });
  const r = await runShellStepAlone({
    flow,
    stepId: id,
    workspace: work,
    runDir,
    runId: run,
    outputs: [...outputs],
    vars: { github_repo: "acme/app", review_learn_stories: "3", ...vars },
    fakeTools: join(root, "bin"),
    env: { FAKE_GH_LOG: log, ...env },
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
const ghLog = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
const creates = () => ghLog().split("\n").filter((l) => l.startsWith("gh pr create"));
const made = (): { headRefName: string }[] => (existsSync(`${log}.prs.json`) ? JSON.parse(readFileSync(`${log}.prs.json`, "utf8")) : []);
const remoteBranches = () => git(remote, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");
const snapshot = () => [git(work, "rev-parse", "HEAD"), git(work, "symbolic-ref", "HEAD"), git(work, "for-each-ref", "--format=%(refname) %(objectname)")].join("\n");
const recordOf = (run: string) => parseRecord(readFileSync(join(data, "runs", run, "review-learn", "record.json"), "utf8"));
/** The proposal of a run reaches develop: a fast-forward in the bare remote. */
const merge = (run: string) => {
  git(remote, "update-ref", "refs/heads/develop", `refs/heads/review-rules/proposal-${run}`);
  git(work, "fetch", "-q", "origin");
};
/** The instruction file with one rule line in the review section. */
const fileWithRule = (kind = "error-handling", text = LINE, count = 3) =>
  `# Project\n\n${["<!-- spaghetti-code-foundry:review-rules:begin -->", "## Review rules (kept by the Foundry)", "", REVIEW_FORM.format({ rule: kind, text, count, since: "2026-01-01" }), "<!-- spaghetti-code-foundry:review-rules:end -->"].join("\n")}\n`;
/** A rule line that reached develop `days` days ago. */
function ruleOnDevelop(days: number, kind = "error-handling", text = LINE, count = 3) {
  writeFileSync(join(work, "CLAUDE.md"), fileWithRule(kind, text, count));
  git(work, "add", "-A");
  const date = new Date(Date.now() - days * DAY).toISOString();
  execFileSync("git", [...IDENTITY, "commit", "-q", "-m", "rule"], { cwd: work, env: { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } });
  git(work, "push", "-q", "origin", "develop");
}

/** A squash merge of a proposal into develop: its instruction file on develop, with the proposal's marker in the commit message. */
function squashMerge(run: string) {
  const doc = git(remote, "show", `review-rules/proposal-${run}:CLAUDE.md`);
  git(work, "checkout", "-q", "develop");
  writeFileSync(join(work, "CLAUDE.md"), `${doc}\n`);
  git(work, "add", "-A");
  git(work, ...IDENTITY, "commit", "-q", "-m", `Review: squash\n\n<!-- ${markerText(run)} -->`);
  git(work, "push", "-q", "origin", "develop");
}

/** The round up to the end of review_learn_pr. */
async function round(o: { write?: string; check?: string; env?: Record<string, string>; run?: string } = {}) {
  const where = { run: o.run };
  const first = await step("review_learn", o.env, {}, where);
  said("review_learn_write", o.write ?? `RULE 1: ${LINE}`);
  const second = await step("review_learn", { ...CLAUDE, ...o.env }, {}, where);
  said("review_learn_check", o.check ?? "LINE 1: OK");
  const pr = await step("review_learn_pr", { ...CLAUDE, ...CODEX, ...o.env }, {}, where);
  return { first, second, pr };
}

describe("wiring of release-daily and the prompts", () => {
  const byId = (id: string) => flow.steps.find((s) => s.id === id);
  const text = (id: string) => String((byId(id) as { run?: string } | undefined)?.run ?? "");
  it("puts the steps between the skill pull requests and the security rules, and never stops the release", () => {
    expect(byId("sonar_skill_pending")).toMatchObject({ on_success: "review_learn", on_failure: "review_learn" });
    expect(byId("review_learn")).toMatchObject({ type: "shell", jump_only: true, max_visits: 2, repo_access: true, on_success: "review_learn_write", on_failure: "security_learn_reconcile" });
    expect(byId("review_learn")?.routes).toEqual([
      { if: "^REVIEW LEARN: (skip|nothing)", goto: "security_learn_reconcile" },
      { if: "^REVIEW LEARN: check", goto: "review_learn_check" },
      { if: "^REVIEW LEARN: commit", goto: "review_learn_pr" },
    ]);
    expect(byId("review_learn_write")).toMatchObject({ type: "claude", on_success: "review_learn", on_failure: "review_learn", on_no_result: "review_learn" });
    expect(byId("review_learn_check")).toMatchObject({ type: "claude", agent: "codex", skip_if_signed_out: true, on_success: "review_learn_pr" });
    expect(byId("review_learn_pr")).toMatchObject({ type: "shell", repo_access: true, on_success: "security_learn_reconcile", on_failure: "security_learn_reconcile" });
    expect(flow.vars).toMatchObject({ review_learn_stories: "3", review_learn_size: "30" });
  });
  it("uses its own pull request title and a branch of its own for each run", () => {
    expect(text("review_learn_pr")).toContain('--title "Review: learned rules from repeated review findings"');
    expect(text("review_learn")).toContain("refs/heads/review-rules/proposal-*");
    expect(text("review_learn_pr")).not.toContain("--force");
  });
  it.each([
    ["issue-gitflow", "plan"],
    // issue-code-daily has no plan step of its own: it codes from the plan that issue-plan wrote
    ["issue-plan", "plan"],
    ["issue-gitflow", "implement"],
    ["issue-code-daily", "implement"],
    ["pr-fix", "implement"],
  ])("the %s flow's %s prompt tells the agent to follow the review rules", (name, id) => {
    const prompt = String((loadFlow(name, root).flow.steps.find((s) => s.id === id) as { prompt?: string } | undefined)?.prompt ?? "");
    expect(prompt.replace(/\s+/g, " ")).toContain('section "Review rules (kept by the Foundry)", read it');
  });
});

describe("review_learn: when it does nothing", () => {
  it.each([
    ["review_learn_stories is 0", { vars: { review_learn_stories: "0" } }],
    ["pushing is off", { env: { FACTORY_NO_PUSH: "1" } }],
    ["a local project", { vars: { github_repo: "local:proj" } }],
    ["host steps needed", { where: { inRuns: false } }],
  ] as const)("skips: %s", async (why, o) => {
    stories(3);
    const r = await step("review_learn", "env" in o ? o.env : {}, "vars" in o ? o.vars : {}, "where" in o ? o.where : {});
    expect(r.output).toMatch(new RegExp(`^REVIEW LEARN: skip — .*${why.split(" ")[0]}`));
    expect(r.output).not.toContain("write —");
    expect(ghLog()).not.toContain("gh pr");
  });
  it("hands over nothing for a kind in 2 stories", async () => {
    stories(2);
    const r = await step("review_learn");
    expect(r.output).toMatch(/^REVIEW LEARN: nothing — no kind of review finding was seen in 3 stories yet/);
  });
  it("does not count test failures, a low finding, a run that is still going or another repository", async () => {
    stories(3, "[low] the handler swallows an error");
    stories(3, ERRORS, 1, 4);
    writeFileSync(join(data, "runs", "s4", "run.json"), JSON.stringify({ status: "running", startedAt: new Date().toISOString(), vars: { github_repo: "acme/app", issue: "4" } }));
    writeFileSync(join(data, "runs", "s5", "run.json"), JSON.stringify({ status: "succeeded", startedAt: new Date().toISOString(), vars: { github_repo: "acme/other", issue: "5" } }));
    const r = await step("review_learn");
    expect(r.output).toMatch(/^REVIEW LEARN: nothing — no kind/);
  });
  it("reads no list of a run that is older than 30 days", async () => {
    stories(3, ERRORS, 31);
    expect((await step("review_learn")).output).toMatch(/^REVIEW LEARN: nothing/);
  });
});

describe("review_learn: the first visit and the gate", () => {
  it("hands over the data of a kind in 3 stories", async () => {
    stories(3);
    const r = await step("review_learn");
    expect(r.output).toMatch(/^REVIEW LEARN: write — 1 kinds/);
    expect(r.output).toContain("RULE 1: error-handling (seen in 3 stories)");
    expect(r.output).toContain("| [high] the handler swallows an error");
  });
  it("does nothing and runs no agent step while a proposal branch with a pull request waits", async () => {
    stories(3);
    await round();
    expect(remoteBranches()).toContain("review-rules/proposal-r1");
    outputs = new Map();
    const r = await step("review_learn", {}, {}, { run: "r2" });
    expect(r.output).toMatch(/^REVIEW LEARN: nothing — a proposal waits on review-rules\/proposal-r1/);
    expect(creates()).toHaveLength(1);
  });
  it("is not held back by a proposal branch that is in develop, and the next proposal has its own branch and pull request", async () => {
    stories(3);
    await round();
    merge("r1");
    outputs = new Map();
    stories(3, LOCKS, 1, 4);
    const { pr } = await round({ run: "r2", write: `RULE 1: ${LINE2}` });
    expect(pr.output).toMatch(/REVIEW LEARN: pull request — https:/);
    expect(remoteBranches()).toEqual(expect.arrayContaining(["review-rules/proposal-r1", "review-rules/proposal-r2"]));
    expect(creates()).toHaveLength(2);
    expect(creates()[1]).toContain("--head review-rules/proposal-r2");
    // the second pull request is for the second branch, so a lookup by branch never meets the first one
    expect(made().map((p) => p.headRefName)).toEqual(["review-rules/proposal-r1", "review-rules/proposal-r2"]);
    const section = parseRulesSection(git(remote, "show", "review-rules/proposal-r2:CLAUDE.md"), REVIEW_FORM);
    expect(section).toMatchObject({ state: "ok", rules: [{ rule: "error-handling", text: LINE }, { rule: "concurrency", text: LINE2 }] });
  });
  it("opens the pull request of a pushed branch that has none, without a new branch or a new commit", async () => {
    stories(3);
    await round({ env: { FAKE_GH_FAIL_ON: "pr create" } });
    expect(made()).toHaveLength(0);
    const tip = git(remote, "rev-parse", "review-rules/proposal-r1");
    outputs = new Map();
    const next = await step("review_learn", {}, {}, { run: "r2" });
    expect(next.output).toMatch(/REVIEW LEARN: pull request — https:.*for the pushed branch review-rules\/proposal-r1/);
    expect(next.output).toMatch(/REVIEW LEARN: nothing — a proposal waits on review-rules\/proposal-r1/);
    expect(made().map((p) => p.headRefName)).toEqual(["review-rules/proposal-r1"]);
    expect(creates().at(-1)).toContain("--head review-rules/proposal-r1");
    expect(remoteBranches().filter((b) => b.startsWith("review-rules/"))).toEqual(["review-rules/proposal-r1"]);
    expect(git(remote, "rev-parse", "review-rules/proposal-r1")).toBe(tip);
    // the body of the pull request is the body of the commit message: kinds and counts, no finding text
    const body = readFileSync(`${log}.lastbody`, "utf8");
    expect(body).toContain("`error-handling`, seen in 3 stories");
    expect(body).not.toContain("swallows");
  });
});

describe("review_learn_pr: the pull request", () => {
  it("pushes one commit that changes only CLAUDE.md, opens the pull request and proposes the kind only once", async () => {
    stories(3);
    const before = snapshot();
    const { second, pr } = await round();
    expect(second.output).toMatch(/^REVIEW LEARN: check — 1 lines/);
    expect(pr.output).toMatch(/REVIEW LEARN: ready — 1 lines, 0 removed/);
    expect(pr.output).toMatch(/REVIEW LEARN: pull request — https:/);
    expect(git(remote, "show", "--name-only", "--format=", "review-rules/proposal-r1")).toBe("CLAUDE.md");
    expect(git(remote, "rev-parse", "review-rules/proposal-r1^")).toBe(git(remote, "rev-parse", "develop"));
    const doc = git(remote, "show", "review-rules/proposal-r1:CLAUDE.md");
    expect(doc.startsWith("# Project\n")).toBe(true);
    expect(parseRulesSection(doc, REVIEW_FORM)).toMatchObject({ state: "ok", rules: [{ rule: "error-handling", text: LINE, count: 3 }] });
    expect(creates()).toHaveLength(1);
    expect(creates()[0]).toContain("--base develop");
    expect(creates()[0]).toContain("--head review-rules/proposal-r1");
    expect(creates()[0]).toContain("Review: learned rules from repeated review findings");
    expect(git(remote, "log", "-1", "--format=%s", "review-rules/proposal-r1")).toBe("Review: learned rules from repeated review findings");
    // an accepted kind is not "tried": the open pull request holds it back, and a merged line is in the section
    expect(recordOf("r1")).toMatchObject({ dropped: [], tried: [] });
    expect(snapshot()).toBe(before);
    expect(snapshot()).not.toContain("refs/review-learn");
  });
  it("drops a line that copies a finding and pushes nothing", async () => {
    stories(3, "[high] never swallow an error silently in the handler");
    const { second, pr } = await round({ write: "RULE 1: Please never swallow an error silently in the handler." });
    expect(second.output).toMatch(/^REVIEW LEARN: nothing — no line passed the checks/);
    expect(pr.output).toMatch(/REVIEW LEARN: nothing/);
    expect(remoteBranches()).not.toContain("review-rules/proposal-r1");
    expect(ghLog()).not.toContain("pr create");
    expect(recordOf("r1")).toMatchObject({ tried: ["error-handling"] });
  });
  it("pushes nothing when Codex refuses, records the kind as tried and does not try it again for 30 days", async () => {
    stories(3);
    const { pr } = await round({ check: "LINE 1: REFUSE not true" });
    expect(pr.output).toMatch(/REVIEW LEARN: nothing — no line was approved/);
    expect(remoteBranches()).not.toContain("review-rules/proposal-r1");
    expect(recordOf("r1")).toMatchObject({ tried: ["error-handling"] });
    outputs = new Map();
    expect((await step("review_learn", {}, {}, { run: "r2" })).output).toMatch(/^REVIEW LEARN: nothing — no kind/);
  });
  it.each([
    ["Codex failed", { FACTORY_FAILED_REVIEW_LEARN_CHECK: "1" }],
    ["the check was not Codex", { FACTORY_AGENT_OF_REVIEW_LEARN_CHECK: "Claude" }],
  ])("pushes nothing and records no try when %s", async (_name, env) => {
    stories(3);
    await step("review_learn");
    said("review_learn_write", `RULE 1: ${LINE}`);
    await step("review_learn", CLAUDE);
    said("review_learn_check", "LINE 1: OK");
    const pr = await step("review_learn_pr", { ...CLAUDE, ...CODEX, ...env });
    expect(pr.output).toMatch(/REVIEW LEARN: nothing — no line was approved/);
    expect(remoteBranches()).not.toContain("review-rules/proposal-r1");
    expect(recordOf("r1")).toMatchObject({ tried: [] });
  });
  it("pushes nothing when the push fails, and leaves the checkout alone", async () => {
    stories(3);
    const hook = join(remote, "hooks", "pre-receive");
    mkdirSync(join(remote, "hooks"), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\nexit 1\n");
    chmodSync(hook, 0o755);
    const before = snapshot();
    const { pr } = await round();
    expect(pr.output).toMatch(/the push of review-rules\/proposal-r1 failed/);
    expect(ghLog()).not.toContain("pr create");
    expect(snapshot()).toBe(before);
    // nothing is recorded for a proposal that never reached the remote
    expect(recordOf("r1")).toMatchObject({ dropped: [], tried: [] });
    // the next run, with the hook gone, proposes the kind again on its own branch
    rmSync(hook);
    outputs = new Map();
    const again = await round({ run: "r2" });
    expect(again.pr.output).toMatch(/REVIEW LEARN: pull request — https:/);
    expect(made().map((p) => p.headRefName)).toEqual(["review-rules/proposal-r2"]);
  });

  it("a proposal squash merged into develop is settled: it does not hold back the next run", async () => {
    stories(3);
    await round();
    squashMerge("r1");
    outputs = new Map();
    // the branch is not in develop's history, but its marker is: the line is in the section, so no kind is due and nothing waits
    const r = await step("review_learn", {}, {}, { run: "r2" });
    expect(r.output).not.toContain("waits on");
    expect(r.output).toMatch(/^REVIEW LEARN: nothing — no kind/);
  });

  it("a closed proposal that was not merged keeps blocking until its branch is deleted", async () => {
    stories(3);
    await round();
    const prs = JSON.parse(readFileSync(`${log}.prs.json`, "utf8")) as { state: string }[];
    for (const p of prs) p.state = "CLOSED";
    writeFileSync(`${log}.prs.json`, JSON.stringify(prs));
    outputs = new Map();
    const r = await step("review_learn", {}, {}, { run: "r2" });
    expect(r.output).toMatch(/^REVIEW LEARN: nothing — a proposal waits on review-rules\/proposal-r1/);
    expect(creates()).toHaveLength(1);
  });
});

describe("rules that did not help", () => {
  it("removes a rule whose kind comes back at the same rate 14 days after it reached develop, and logs the drop", async () => {
    ruleOnDevelop(20);
    stories(3, ERRORS, 3);
    const before = snapshot();
    const first = await step("review_learn");
    expect(first.output).toMatch(/^REVIEW LEARN: commit — 1 drops/);
    // the visit leaves the day each rule reached develop for the server (#1760): kinds, times and hashes, never the text of a rule
    const seenText = readFileSync(join(data, RULES_DIR, seenFile(KEY)), "utf8");
    const seen = parseSeen(seenText);
    expect(seen).toMatchObject({ whole: true, asked: [], rules: [{ kind: "error-handling", ref: ruleRef(LINE) }] });
    expect(Math.abs(Date.parse(seen?.rules[0]?.at ?? "") - (Date.now() - 20 * DAY))).toBeLessThan(DAY);
    expect(seenText).not.toContain(LINE);
    expect(first.output).toMatch(/\nREVIEW DROP: error-handling — not helping: 3 stories in 20 days since \d{4}-\d{2}-\d{2}, 3 stories in the 30 days before/);
    const pr = await step("review_learn_pr");
    expect(pr.output).toMatch(/REVIEW LEARN: ready — 0 lines, 1 removed/);
    expect(pr.output).toMatch(/REVIEW DROP: error-handling/);
    const doc = git(remote, "show", "review-rules/proposal-r1:CLAUDE.md");
    expect(parseRulesSection(doc, REVIEW_FORM)).toMatchObject({ state: "ok", rules: [] });
    expect(doc.startsWith("# Project\n")).toBe(true);
    expect(creates()).toHaveLength(1);
    expect(recordOf("r1")).toMatchObject({ dropped: ["error-handling"] });
    expect(snapshot()).toBe(before);
    // the kind is not proposed again for 90 days, also when it comes back in 3 more stories
    merge("r1");
    stories(3, ERRORS, 1, 10);
    outputs = new Map();
    expect((await step("review_learn", {}, {}, { run: "r2" })).output).toMatch(/^REVIEW LEARN: nothing — no kind/);
  });
  it("keeps a rule that is less than 14 days on develop, or whose kind comes back at a lower rate", async () => {
    ruleOnDevelop(13);
    stories(5, ERRORS, 2);
    expect((await step("review_learn")).output).toMatch(/^REVIEW LEARN: nothing/);
  });
  it("keeps a rule when the kind came back in one story only", async () => {
    ruleOnDevelop(20);
    stories(1, ERRORS, 3);
    const r = await step("review_learn");
    expect(r.output).toMatch(/^REVIEW LEARN: nothing/);
    expect(r.output).not.toContain("REVIEW DROP");
  });
  it("starts the clock at the merge, not at the proposal: a proposal made 20 days ago and merged today is not dropped", async () => {
    // the proposal commit is 20 days old; it reaches develop today by a merge commit
    const old = new Date(Date.now() - 20 * DAY).toISOString();
    git(work, "checkout", "-q", "-b", "review-rules/proposal-old");
    writeFileSync(join(work, "CLAUDE.md"), fileWithRule());
    git(work, "add", "-A");
    execFileSync("git", [...IDENTITY, "commit", "-q", "-m", "proposal"], { cwd: work, env: { ...process.env, GIT_COMMITTER_DATE: old, GIT_AUTHOR_DATE: old } });
    git(work, "checkout", "-q", "develop");
    git(work, ...IDENTITY, "merge", "-q", "--no-ff", "-m", "Merge the proposal", "review-rules/proposal-old");
    git(work, "push", "-q", "origin", "develop");
    stories(3, ERRORS, 3);
    const r = await step("review_learn");
    expect(r.output).not.toContain("REVIEW DROP");
    expect(r.output).toMatch(/^REVIEW LEARN: nothing/);
  });
  it("starts the clock where the line's current presence began: removed and restored 5 days ago, it is not judged", async () => {
    ruleOnDevelop(30);
    const gone = new Date(Date.now() - 20 * DAY).toISOString();
    writeFileSync(join(work, "CLAUDE.md"), "# Project\n");
    git(work, "add", "-A");
    execFileSync("git", [...IDENTITY, "commit", "-q", "-m", "remove"], { cwd: work, env: { ...process.env, GIT_COMMITTER_DATE: gone, GIT_AUTHOR_DATE: gone } });
    ruleOnDevelop(5);
    stories(3, ERRORS, 3);
    const r = await step("review_learn");
    expect(r.output).not.toContain("REVIEW DROP");
  });
  it("removes only the rule that was judged: a rule revised on develop while the agents ran stays", async () => {
    ruleOnDevelop(20);
    stories(3, ERRORS, 3);
    expect((await step("review_learn")).output).toMatch(/^REVIEW LEARN: commit — 1 drops/);
    // someone rewrites the rule on develop before the commit step
    writeFileSync(join(work, "CLAUDE.md"), fileWithRule("error-handling", "Always handle the errors you catch."));
    git(work, "add", "-A");
    git(work, ...IDENTITY, "commit", "-q", "-m", "revise");
    git(work, "push", "-q", "origin", "develop");
    const pr = await step("review_learn_pr");
    expect(pr.output).toMatch(/REVIEW LEARN: nothing/);
    expect(remoteBranches()).not.toContain("review-rules/proposal-r1");
    expect(git(remote, "show", "develop:CLAUDE.md")).toContain("Always handle the errors you catch.");
  });
  it("does not judge a rule that is on develop with no history for its exact line", async () => {
    ruleOnDevelop(20);
    // the line is edited on develop: its history starts again today
    writeFileSync(join(work, "CLAUDE.md"), readFileSync(join(work, "CLAUDE.md"), "utf8").replace("since 2026-01-01", "since 2026-02-02"));
    git(work, "add", "-A");
    git(work, ...IDENTITY, "commit", "-q", "-m", "edit");
    git(work, "push", "-q", "origin", "develop");
    stories(3, ERRORS, 3);
    expect((await step("review_learn")).output).not.toContain("REVIEW DROP");
  });
});

describe("a rule proposal of the server (#1760)", () => {
  const ID = "review-2026-12-07";
  const ask = () => {
    mkdirSync(join(data, RULES_DIR), { recursive: true });
    writeFileSync(join(data, RULES_DIR, REQUEST_FILE), ruleFileContent({ proposals: [{ id: ID, repos: [KEY] }] }));
  };
  const submission = (run: string) => join(data, RULES_DIR, submittedFile(ID, run));

  it("proposes the top kind below the threshold, records the line it submitted and then sees that line on develop", async () => {
    ask();
    stories(1);
    const { first, pr } = await round();
    expect(first.output).toMatch(/^REVIEW LEARN: write — 1 kinds/);
    expect(pr.output).toMatch(/REVIEW LEARN: ready — 1 lines/);
    expect(parseSubmission(readFileSync(submission("r1"), "utf8"))).toEqual({ id: ID, repo: KEY, kind: "error-handling", ref: ruleRef(LINE) });
    merge("r1");
    outputs = new Map();
    await step("review_learn", {}, {}, { run: "r2" });
    expect(parseSeen(readFileSync(join(data, RULES_DIR, seenFile(KEY)), "utf8"))).toMatchObject({ asked: [ID], rules: [{ ref: ruleRef(LINE) }] });
  });

  it("pushes no line when the submission cannot be written, and does both at the next visit", async () => {
    ask();
    stories(1);
    mkdirSync(join(submission("r1"), "in-the-way"), { recursive: true });
    const failed = await round();
    expect(failed.pr.output).not.toContain("REVIEW LEARN: ready");
    expect(remoteBranches()).not.toContain("review-rules/proposal-r1");
    rmSync(submission("r1"), { recursive: true });
    outputs = new Map();
    await round({ run: "r2" });
    expect(parseSubmission(readFileSync(submission("r2"), "utf8"))).toMatchObject({ ref: ruleRef(LINE) });
    expect(remoteBranches()).toContain("review-rules/proposal-r2");
  });

  it("finds a submitted line after the record of it could not be written, also when the line is gone again", async () => {
    ask();
    stories(1);
    await round();
    merge("r1");
    const seen = join(data, RULES_DIR, seenFile(KEY));
    const last = readFileSync(seen, "utf8");
    // the write fails while the line is on develop: the older record stays, and it does not have the line
    rmSync(seen);
    mkdirSync(seen);
    outputs = new Map();
    await step("review_learn", {}, {}, { run: "r2" });
    rmSync(seen, { recursive: true });
    writeFileSync(seen, last);
    expect(parseSeen(last)?.rules).toEqual([]);
    // the line is removed before the next visit that can write
    git(work, "checkout", "-q", "develop");
    git(work, "reset", "-q", "--hard", "origin/develop");
    writeFileSync(join(work, "CLAUDE.md"), "# Project\n");
    git(work, "add", "-A");
    git(work, ...IDENTITY, "commit", "-q", "-m", "remove");
    git(work, "push", "-q", "origin", "develop");
    outputs = new Map();
    await step("review_learn", {}, {}, { run: "r3" });
    expect(parseSeen(readFileSync(seen, "utf8"))).toMatchObject({ whole: true, asked: [ID], rules: [{ kind: "error-handling", ref: ruleRef(LINE) }] });
  });
});
