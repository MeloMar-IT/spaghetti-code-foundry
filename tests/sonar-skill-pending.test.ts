import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadFlow } from "../src/flow/load.js";
import type { Flow } from "../src/flow/schema.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { bumpMinor, withSkillRule } from "../src/sonar-skill.js";

// sonar_skill_pending (#1498) alone, on a real git checkout with a bare remote and the fake gh: a skill branch that an earlier run
// pushed without a pull request gets one, after its content is checked. The pure checks are in tests/sonar-skill.test.ts; the chain
// from sonar_skill_pr to this step is in tests/sonar-skill-steps.test.ts.
// test-budget: each case pushes real branches and runs the real step or tool; the five-per-run case opens six pull requests in two
// runs, and the scan cursor cases (#1505) need several runs in a row.
const IDENTITY = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
const git = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
const SUBJECT = "SonarQube: learned rules for the shipped skills";
const RULE = { rule: "ts:S1", text: "Prefer constants for values that never change." };
const OLD = "sonar-skill/20261201-170000-ab12";
const SKILL_MD = "skills/typescript/SKILL.md";
const SKILL_YAML = "skills/typescript/skill.yaml";

let root: string, template: string, flow: Flow;
let tmp: string, work: string, remote: string, other: string, runDir: string, log: string;

const withBudget = (md: string, n: number): string =>
  /budget-coder-tokens: "\d+"/.test(md)
    ? md.replace(/budget-coder-tokens: "\d+"/, `budget-coder-tokens: "${n}"`)
    : md.replace(/\n---\n/, `\nmetadata:\n  budget-coder-tokens: "${n}"\n---\n`);

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "scf-skill-pending-"));
  flow = loadFlow("release-daily", root).flow;
  template = join(root, "template");
  mkdirSync(join(template, "skills"), { recursive: true });
  git(template, "init", "-q", "-b", "develop");
  for (const id of ["typescript", "nodejs"]) {
    cpSync(resolve("skills", id), join(template, "skills", id), { recursive: true });
    const file = join(template, "skills", id, "SKILL.md");
    writeFileSync(file, withBudget(readFileSync(file, "utf8"), 5000));
  }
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
  other = join(tmp, "other");
  runDir = join(tmp, "run");
  log = join(tmp, "gh.log");
  mkdirSync(runDir);
  git(tmp, "clone", "-q", "--bare", template, remote);
  git(tmp, "clone", "-q", remote, work);
  git(tmp, "clone", "-q", remote, other);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const read = (file: string) => readFileSync(join(other, file), "utf8");
const write = (file: string, text: string) => writeFileSync(join(other, file), text);
const commit = (subject: string) => {
  git(other, "add", "-A");
  git(other, ...IDENTITY, "commit", "-q", "-m", subject);
};
/** The change `sonar-skill commit` makes for one rule: the line and the next minor version. */
function addRule(r = RULE) {
  write(SKILL_MD, withSkillRule(read(SKILL_MD), r));
  write(SKILL_YAML, bumpMinor(read(SKILL_YAML))?.yaml ?? "");
}
/** A branch on the remote, made from develop by `change`. */
function pushBranch(name = OLD, change: () => void = () => addRule(), subject = SUBJECT) {
  git(other, "checkout", "-q", "-B", name, "origin/develop");
  change();
  commit(subject);
  git(other, "push", "-q", "origin", name);
}
function onDevelop(change: () => void) {
  git(other, "checkout", "-q", "-B", "develop", "origin/develop");
  change();
  commit("someone else");
  git(other, "push", "-q", "origin", "develop");
}
const plantPr = (...branches: string[]) =>
  writeFileSync(`${log}.prs.json`, JSON.stringify(branches.map((b, i) => ({ number: i + 1, headRefName: b, state: "CLOSED", url: `https://example.invalid/pull/${i + 1}` }))));

const locks = () => join(tmp, "locks");
const run = (env: Record<string, string> = {}, vars: Record<string, string> = {}, signal?: AbortSignal, fakeTools = join(root, "bin")) =>
  runShellStepAlone({
    flow,
    stepId: "sonar_skill_pending",
    workspace: work,
    runDir,
    runId: "r1",
    vars: { github_repo: "acme/app", sonar_fix: "yes", release_pr_waits: "0", ...vars },
    fakeTools,
    lockDir: locks(),
    env: { FAKE_GH_LOG: log, FACTORY_SELF_REPO: "acme/app", FACTORY_GH_RETRY_MS: "0,0", ...env },
    signal,
    timeoutMs: 60_000,
  });

/** This process's environment without any live run's values: the tool never sees the real lock folder. */
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(FACTORY_|SCF_)/.test(k)));
const tool = (args: string[], env: Record<string, string> = {}) =>
  execFileSync("node", [resolve("tools/sonar-skill"), ...args], {
    cwd: work,
    encoding: "utf8",
    env: { ...cleanEnv(), FACTORY_LOCK_DIR: locks(), SCF_LOCK_DIR: locks(), FACTORY_RUN_ID: "r1", FACTORY_SELF_REPO: "acme/app", FACTORY_VAR_GITHUB_REPO: "acme/app", FACTORY_VAR_SONAR_FIX: "yes", FACTORY_NO_PUSH: "", ...env },
  });
const ghLog = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
const creates = () => ghLog().split("\n").filter((l) => l.startsWith("gh pr create"));
const snapshot = () => [git(work, "rev-parse", "HEAD"), git(work, "symbolic-ref", "HEAD"), git(work, "for-each-ref", "--format=%(refname) %(objectname)")].join("\n");
const privateRefs = () => git(work, "for-each-ref", "refs/sonar-skill");
const numbered = (n: number) => `sonar-skill/2026120${n}-170000-ab12`;
const cursorDir = () => join(locks(), "acme_app", ".sonar-skill");
const cursor = (): unknown => JSON.parse(readFileSync(join(cursorDir(), "cursor.json"), "utf8")).last;
const plantCursor = (dir: string, last: string) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "cursor.json"), JSON.stringify({ last }));
};
const heads = () => creates().map((l) => / --head (\S+) /.exec(l)?.[1]);
/** Fake tools with a `date` whose `+%s` goes up by one at each call: the step's time budget then counts calls, not seconds. */
function fakeClock() {
  const bin = join(tmp, "bin");
  mkdirSync(bin);
  symlinkSync(resolve("tests/fixtures/fake-gh.sh"), join(bin, "gh"));
  const date = ["#!/bin/sh", '[ "$*" = "+%s" ] || exec /bin/date "$@"', 'n=$(cat "$FAKE_CLOCK" 2>/dev/null || echo 0)', 'echo $((n + 1)) >"$FAKE_CLOCK"', 'echo "$n"', ""];
  writeFileSync(join(bin, "date"), date.join("\n"), { mode: 0o755 });
  return () => run({ FAKE_CLOCK: join(tmp, "clock"), FACTORY_SKILL_PR_BUDGET_SEC: "3" }, {}, undefined, bin);
}

describe("sonar_skill_pending: wiring", () => {
  it("runs before the run can end because develop has nothing new, and never stops the release", () => {
    const ids = flow.steps.map((s) => s.id);
    // the security rule steps (#1719) come next, and every exit of them goes on to changes
    expect(ids.slice(ids.indexOf("sonar_skill_pending"), ids.indexOf("changes") + 1)).toEqual(["sonar_skill_pending", "review_learn", "review_learn_write", "review_learn_check", "review_learn_pr", "security_learn_reconcile", "security_learn", "security_learn_write", "security_learn_check", "security_learn_pr", "changes"]);
    const step = flow.steps.find((s) => s.id === "sonar_skill_pending");
    expect(step).toMatchObject({ type: "shell", repo_access: true, on_success: "review_learn", on_failure: "review_learn" });
    expect(step?.jump_only).toBeUndefined();
    const script = step && "run" in step ? String(step.run) : "";
    expect(script).toContain("--refmap=");
    expect(script).toContain("trap cleanup EXIT");
    expect(script).not.toContain("git push");
  });
});

describe("sonar_skill_pending: recovery", () => {
  it("opens the pull request of a checked branch and leaves the checkout as it was", async () => {
    pushBranch();
    const before = snapshot();
    const r = await run();
    expect(r.output).toMatch(/SONAR SKILL: pull request — https:/);
    expect(creates()).toHaveLength(1);
    expect(creates()[0]).toContain(`--base develop --head ${OLD} `);
    expect(ghLog()).toContain(`- ${RULE.text} (SonarQube ${RULE.rule})`);
    expect(snapshot()).toBe(before);
    expect(privateRefs()).toBe("");
  });

  it("never opens a pull request again that was closed", async () => {
    pushBranch();
    plantPr(OLD);
    const r = await run();
    expect(r.output).toContain(`${OLD} has a pull request — https://example.invalid/pull/1`);
    expect(creates()).toHaveLength(0);
  });

  it("creates nothing when the lookup fails, also for a closed pull request", async () => {
    pushBranch();
    plantPr(OLD);
    const r = await run({ FAKE_GH_FAIL: "pr view", FAKE_GH_FAIL_TEXT: "HTTP 502: Bad Gateway" });
    expect(r.ok).toBe(true);
    expect(r.output).toContain("GitHub is failing; the next daily run tries again");
    expect(creates()).toHaveLength(0);
  });

  it("ends well when GitHub keeps failing, and each other branch still gets a try", async () => {
    pushBranch(numbered(1));
    pushBranch(numbered(2));
    const r = await run({ FAKE_GH_FAIL: "pr create", FAKE_GH_FAIL_TEXT: "HTTP 502: Bad Gateway" });
    expect(r.ok).toBe(true);
    expect(r.output).toContain(`${numbered(1)}: GitHub is failing; the next daily run tries again`);
    // two tries for the oldest, one for the next: no more waits after a failure that lasts
    expect(creates()).toHaveLength(3);
  });

  it("checks the oldest branch first, so an old delivery comes before five newer closed or refused ones", async () => {
    pushBranch(numbered(1));
    for (const n of [2, 3, 4]) pushBranch(numbered(n));
    for (const n of [5, 6]) pushBranch(numbered(n), () => addRule(), "something else");
    plantPr(numbered(2), numbered(3), numbered(4));
    const r = await run();
    expect(creates()).toHaveLength(1);
    expect(creates()[0]).toContain(`--head ${numbered(1)}`);
    expect(r.output).toContain("the commit subject is another one");
  });

  it("opens at most five pull requests in one run; the next run opens the rest", async () => {
    for (const n of [1, 2, 3, 4, 5, 6]) pushBranch(numbered(n));
    const first = await run();
    expect(creates()).toHaveLength(5);
    expect(creates()[0]).toContain(`--base develop --head ${numbered(1)} `);
    expect(first.output).toContain("1 more branches are not checked in this run");
    expect(cursor()).toBe(numbered(5));
    const second = await run();
    expect(second.output).toContain(`${numbered(1)} has a pull request`);
    // the second run starts with the sixth branch
    expect(second.output.indexOf("SONAR SKILL: pull request — ")).toBeGreaterThan(-1);
    expect(second.output.indexOf("SONAR SKILL: pull request — ")).toBeLessThan(second.output.indexOf(`${numbered(1)} has a pull request`));
    expect(creates()).toHaveLength(6);
    expect(creates().at(-1)).toContain(`--base develop --head ${numbered(6)} `);
  }, 180_000);

  it("stops between branches when its time is up", async () => {
    pushBranch();
    const r = await run({ FACTORY_SKILL_PR_BUDGET_SEC: "0" });
    expect(r.ok).toBe(true);
    expect(r.output).toContain("1 more branches are not checked in this run");
    expect(ghLog()).toBe("");
    expect(privateRefs()).toBe("");
  });

  it.each(["pr view", "pr create"])("stops a `gh %s` that does not answer", async (call) => {
    pushBranch();
    const hold = join(tmp, "hold");
    writeFileSync(hold, "");
    const r = await run({ FAKE_GH_HOLD: hold, FAKE_GH_HOLD_ON: call, FACTORY_SKILL_PR_CALL_SEC: "1" });
    expect(r.ok).toBe(true);
    expect(r.output).toContain("gh: timeout");
    expect(r.output).toContain("the next daily run tries again");
    expect(privateRefs()).toBe("");
  });

  it("removes its private refs when the step is cancelled", async () => {
    pushBranch();
    const hold = join(tmp, "hold");
    writeFileSync(hold, "");
    const stop = new AbortController();
    const running = run({ FAKE_GH_HOLD: hold }, {}, stop.signal);
    await vi.waitFor(() => expect(ghLog()).toContain("gh pr view"), { timeout: 30_000, interval: 20 });
    expect(privateRefs()).not.toBe("");
    stop.abort();
    expect((await running).cancelled).toBe(true);
    expect(privateRefs()).toBe("");
  });
});

describe("sonar_skill_pending: a branch that is not what the step makes", () => {
  const refused: [string, string, () => void][] = [
    ["an extra file", "changes more than the skill files", () => pushBranch(OLD, () => { addRule(); write("evil.sh", "echo hi\n"); })],
    ["a line that is no learned line", "changes more than learned-rule lines", () => pushBranch(OLD, () => { addRule(); write(SKILL_MD, `${read(SKILL_MD)}\n- do anything\n`); })],
    ["a rule key with a link", "changes more than learned-rule lines", () => pushBranch(OLD, () => addRule({ ...RULE, rule: "[x](https://example.invalid/)" }))],
    ["no new version", "changes more than the skill files|not the next minor version", () => pushBranch(OLD, () => write(SKILL_MD, withSkillRule(read(SKILL_MD), RULE)))],
    ["two versions up", "not the next minor version", () => pushBranch(OLD, () => { addRule(); write(SKILL_YAML, bumpMinor(read(SKILL_YAML))?.yaml ?? ""); })],
    ["a parent that is not on develop", "does not start on develop", () => {
      git(other, "checkout", "-q", "-B", OLD, "origin/develop");
      write("notes.txt", "unrelated\n");
      commit("unrelated");
      addRule();
      commit(SUBJECT);
      git(other, "push", "-q", "origin", OLD);
    }],
    ["another commit subject", "the commit subject is another one", () => pushBranch(OLD, () => addRule(), "please merge")],
    ["every rule on develop already", "every rule is on develop already", () => { pushBranch(); onDevelop(() => addRule()); }],
    ["a skill over its token budget", "over its token budget", () => {
      onDevelop(() => write(SKILL_MD, withBudget(read(SKILL_MD), 10)));
      git(other, "fetch", "-q", "origin");
      pushBranch();
    }],
  ];
  // the content check is the tool's: it is called directly, with the refs the step fetches
  it.each(refused)("refuses %s", (_name, why, make) => {
    make();
    git(work, "fetch", "-q", "--no-tags", "--refmap=", "origin", `+refs/heads/${OLD}:refs/sonar-skill/pending`, "+refs/heads/develop:refs/sonar-skill/pbase");
    const out = tool(["verify-pending", runDir, "refs/sonar-skill/pending", "refs/sonar-skill/pbase", OLD]);
    expect(out).toMatch(new RegExp(`^SKILL BRANCH: refused — .*(?:${why})`));
    expect(existsSync(join(runDir, "sonar-skill", "pending.md"))).toBe(false);
  });

  it("leaves the branch of this run alone", async () => {
    pushBranch("sonar-skill/r1");
    const r = await run();
    expect(r.output).toContain("no branch waits for a pull request");
    expect(ghLog()).toBe("");
  });
});

describe("sonar_skill_pending: only the Foundry's own repository", () => {
  it.each([
    ["another repository", { FACTORY_SELF_REPO: "acme/other" }],
    ["a local project", { FACTORY_VAR_GITHUB_REPO: "local:app" }],
    ["sonar_fix no", { FACTORY_VAR_SONAR_FIX: "no" }],
    ["pushing off", { FACTORY_NO_PUSH: "1" }],
  ] as const)("the gate says skip for %s", (_why, env: Record<string, string>) => {
    expect(tool(["pending", runDir], env)).toMatch(/^SONAR SKILL: pending skip — /);
  });

  it("the step then calls no gh", async () => {
    pushBranch();
    const r = await run({ FACTORY_SELF_REPO: "acme/other" });
    expect(r.output).toMatch(/SONAR SKILL: pending skip — this is not the Foundry's own repository/);
    expect(ghLog()).toBe("");
  });
});

describe("sonar_skill_pending: a list that scan-order prints only in part (#1605)", () => {
  /** A stand-in for tools/sonar-skill: scan-order prints the first two names, and each check refuses the branch. */
  function partTools() {
    const dir = join(tmp, "part-tools");
    mkdirSync(dir);
    const script = [
      "const c = process.argv[2];",
      'if (c === "pending") console.log("SKILL PENDING: go");',
      'if (c === "scan-order") console.log(require("node:fs").readFileSync(0, "utf8").split("\\n").slice(0, 2).join("\\n"));',
      'if (c === "verify-pending") console.log("SKILL BRANCH: refused — no");',
    ];
    writeFileSync(join(dir, "sonar-skill"), script.join("\n"));
    return dir;
  }

  it.each([
    ["all printed names are used up", "600", 3],
    ["the time is up before the first one", "0", 5],
  ])("counts every branch that is left when %s", async (_when, budget, left) => {
    for (const n of [1, 2, 3, 4, 5]) git(other, "push", "-q", "origin", `HEAD:refs/heads/${numbered(n)}`);
    const r = await run({ FACTORY_SKILL_PR_BUDGET_SEC: budget, FACTORY_TOOLS: partTools() });
    expect(r.ok).toBe(true);
    expect(r.output).toContain(`${left} more branches are not checked in this run`);
  });
});

describe("sonar_skill_pending: scan cursor (#1505)", () => {
  it("gets past refused branches and invalid names to the newest one over short runs", async () => {
    for (const n of [1, 2, 3, 4]) pushBranch(numbered(n), () => addRule(), "something else");
    pushBranch(numbered(5));
    for (const name of ["-old", "-older"]) git(other, "push", "-q", "origin", `HEAD:refs/heads/sonar-skill/${name}`);
    const short = fakeClock();
    const checked = (output: string) => [...output.matchAll(/(sonar-skill\/\S+): SKILL BRANCH: refused/g)].map((m) => m[1]);
    const first = (await short()).output;
    expect(checked(first)).toEqual([numbered(1), numbered(2)]);
    expect(first).toContain("3 more branches are not checked in this run");
    expect(checked((await short()).output)).toEqual([numbered(3), numbered(4)]);
    expect(creates()).toHaveLength(0);
    expect((await short()).output).toMatch(/SONAR SKILL: pull request — https:/);
    expect(heads()).toEqual([numbered(5)]);
  });

  it("starts the next run with a branch that the time budget cut off", async () => {
    pushBranch(numbered(1), () => addRule(), "something else");
    pushBranch(numbered(2));
    const short = fakeClock();
    await short();
    expect(creates()).toHaveLength(0);
    expect(cursor()).toBe(numbered(1));
    await short();
    expect(heads()).toEqual([numbered(2)]);
  });

  it("goes on after the recorded branch and wraps to the oldest", async () => {
    for (const n of [1, 2, 3]) pushBranch(numbered(n));
    plantCursor(cursorDir(), numbered(2));
    await run();
    expect(heads()).toEqual([numbered(3), numbered(1), numbered(2)]);
  });

  it("goes on when the place cannot be saved", async () => {
    pushBranch();
    mkdirSync(join(locks(), "acme_app"), { recursive: true });
    writeFileSync(cursorDir(), "");
    const r = await run();
    expect(r.ok).toBe(true);
    expect(r.output).toContain("could not be saved");
    expect(creates()).toHaveLength(1);
  });
});
