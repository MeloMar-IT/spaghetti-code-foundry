import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Engine, Scope } from "../src/engine/execute.js";
import { securityStepEnv, startSecurityChannel } from "../src/engine/security-requests.js";
import { loadFlow } from "../src/flow/load.js";
import type { Flow } from "../src/flow/schema.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { findingsContent, parseSecuritySection, readStoreFile, ruleKey, type SecurityStore } from "../src/security-learn.js";

// The steps of the learned security rules (#1719): security_learn_reconcile, security_learn and security_learn_pr run alone on a real git
// checkout with a bare remote and the fake gh; the answers of Claude and Codex are made up. The decisions are unit tests
// (tests/security-learn.test.ts).
// The runner-driven chain (the real release-daily through runFlow, with a stop and resume, and a team's run in the OS sandbox) is in
// tests/security-learn-flow.test.ts and tests/security-learn-sandbox-run.test.ts (#1988).
// test-budget: each case runs a few real shell steps on real git repositories.
const IDENTITY = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
const git = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
const REPO = "github.com/acme/app";
const KEY = ruleKey("fk", "fx/r") as string;
const LINE = "Validate the path before you open any file.";
const CLAUDE = { FACTORY_AGENT_OF_SECURITY_LEARN_WRITE: "Claude" };
const CODEX = { FACTORY_AGENT_OF_SECURITY_LEARN_CHECK: "Codex" };

let root: string, template: string, flow: Flow;
let tmp: string, work: string, remote: string, data: string, log: string;
let outputs: Map<string, string>;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "scf-security-learn-"));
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

/** A finished story run that left the rule in its run folder. */
function story(id: string, n: number, keys: string[] = [KEY], sample = "bad thing") {
  const dir = join(data, "runs", id);
  mkdirSync(join(dir, "security-learn"), { recursive: true });
  writeFileSync(join(dir, "run.json"), JSON.stringify({ status: "succeeded" }));
  writeFileSync(join(dir, "security-learn", "findings.json"), findingsContent({ run: id, repo: REPO, story: `issue:${n}`, rules: keys.map((key) => ({ key, sample })) }));
}
const stories = (n: number, keys?: string[], sample?: string) => Array.from({ length: n }, (_, i) => story(`s${i + 1}`, i + 1, keys, sample));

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
    vars: { github_repo: "acme/app", security_learn_stories: "3", ...vars },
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
const store = (): SecurityStore => {
  const s = readStoreFile(join(data, "security-rules.json"));
  if (s === "broken") throw new Error("the store is broken");
  return s;
};
const rule = () => store().repos[REPO]?.rules[KEY];
const ghLog = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
const creates = () => ghLog().split("\n").filter((l) => l.startsWith("gh pr create"));
const remoteBranches = () => git(remote, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");
const snapshot = () => [git(work, "rev-parse", "HEAD"), git(work, "symbolic-ref", "HEAD"), git(work, "for-each-ref", "--format=%(refname) %(objectname)")].join("\n");

/** The round up to the end of security_learn_pr. */
async function round(o: { write?: string; check?: string; env?: Record<string, string>; run?: string } = {}) {
  const where = { run: o.run };
  const first = await step("security_learn", o.env, {}, where);
  said("security_learn_write", o.write ?? `RULE 1: ${LINE}`);
  const second = await step("security_learn", { ...CLAUDE, ...o.env }, {}, where);
  said("security_learn_check", o.check ?? "LINE 1: OK");
  const pr = await step("security_learn_pr", { ...CLAUDE, ...CODEX, ...o.env }, {}, where);
  return { first, second, pr };
}

describe("wiring of release-daily", () => {
  const byId = (id: string) => flow.steps.find((s) => s.id === id);
  it("settles earlier proposals after the skill pull requests and before the changes, and never stops the release", () => {
    expect(byId("sonar_skill_pending")).toMatchObject({ on_success: "review_learn", on_failure: "review_learn" });
    expect(byId("security_learn_reconcile")).toMatchObject({ type: "shell", repo_access: true, on_success: "security_learn", on_failure: "changes" });
    expect(byId("security_learn_reconcile")?.routes).toEqual([{ if: "^SECURITY LEARN: skip", goto: "changes" }]);
    expect(byId("security_learn")).toMatchObject({ type: "shell", jump_only: true, max_visits: 2, on_success: "security_learn_write", on_failure: "changes" });
    expect(byId("security_learn")?.routes).toEqual([{ if: "^SECURITY LEARN: (skip|nothing)", goto: "changes" }, { if: "^SECURITY LEARN: check", goto: "security_learn_check" }]);
    expect(byId("security_learn_write")).toMatchObject({ type: "claude", on_success: "security_learn", on_failure: "security_learn", on_no_result: "security_learn" });
    expect(byId("security_learn_check")).toMatchObject({ type: "claude", agent: "codex", skip_if_signed_out: true, on_success: "security_learn_pr" });
    expect(byId("security_learn_pr")).toMatchObject({ type: "shell", repo_access: true, on_success: "changes", on_failure: "changes" });
    expect(flow.vars?.security_learn_stories).toBe("3");
  });
  it("keeps the title of the SonarQube skill pull request and uses its own title here", () => {
    const text = (id: string) => String((byId(id) as { run?: string } | undefined)?.run ?? "");
    expect(text("sonar_skill_pr")).toContain('--title "SonarQube: learned rules for the shipped skills"');
    expect(text("security_learn_pr")).toContain('--title "Security: learned rules from the fast scanners"');
  });
});

describe("security_learn: when it does nothing", () => {
  it.each([
    ["security_learn_stories is 0", { vars: { security_learn_stories: "0" } }],
    ["pushing is off", { env: { FACTORY_NO_PUSH: "1" } }],
    ["a local project", { vars: { github_repo: "local:proj" } }],
    ["host steps needed", { where: { inRuns: false } }],
  ] as const)("skips: %s", async (why, o) => {
    stories(3);
    const r = await step("security_learn", "env" in o ? o.env : {}, "vars" in o ? o.vars : {}, "where" in o ? o.where : {});
    expect(r.output).toMatch(new RegExp(`^SECURITY LEARN: skip — .*${why.split(" ")[0]}`));
    expect(r.output).not.toContain("write —");
    expect(existsSync(join(data, "security-rules.json"))).toBe(false);
  });
  it("the reconcile step skips with the same line and routes to changes", async () => {
    const r = await step("security_learn_reconcile", {}, { security_learn_stories: "0" });
    expect(r.output).toMatch(/^SECURITY LEARN: skip — security_learn_stories is 0/);
  });
  it("hands over nothing for a rule with 2 stories", async () => {
    stories(2);
    const r = await step("security_learn");
    expect(r.output).toMatch(/^SECURITY LEARN: nothing — no rule was seen in 3 stories yet/);
    expect(rule()?.stories).toHaveLength(2);
    expect(rule()?.state).toBeUndefined();
  });
  it("leaves a store that cannot be read alone", async () => {
    stories(3);
    writeFileSync(join(data, "security-rules.json"), "{ not json");
    const r = await step("security_learn");
    expect(r.output).toMatch(/^SECURITY LEARN: nothing — the store of the counted rules cannot be read/);
    expect(readFileSync(join(data, "security-rules.json"), "utf8")).toBe("{ not json");
  });
  it("does not count a run that is still running, and counts a story once however often it is ingested", async () => {
    stories(3);
    writeFileSync(join(data, "runs", "s3", "run.json"), JSON.stringify({ status: "running" }));
    expect((await step("security_learn")).output).toMatch(/nothing/);
    expect(rule()?.stories).toEqual(["issue:1", "issue:2"]);
    writeFileSync(join(data, "runs", "s3", "run.json"), JSON.stringify({ status: "succeeded" }));
    story("s4", 1);
    expect((await step("security_learn")).output).toMatch(/^SECURITY LEARN: write — 1 rules/);
    expect(rule()?.stories).toEqual(["issue:1", "issue:2", "issue:3"]);
  });
});

describe("security_learn: the first visit", () => {
  it("claims a rule with 3 stories and hands over its data, and a second release run gets nothing", async () => {
    stories(3);
    const r = await step("security_learn");
    expect(r.output).toMatch(/^SECURITY LEARN: write — 1 rules/);
    expect(r.output).toContain(`RULE 1: ${KEY} (found in 3 stories)`);
    expect(r.output).toContain("| bad thing");
    expect(rule()).toMatchObject({ state: "claimed", run: "r1", branch: "security-rules/r1" });
    const other = await step("security_learn", {}, {}, { run: "r2" });
    expect(other.output).toMatch(/^SECURITY LEARN: nothing/);
    expect(rule()).toMatchObject({ run: "r1" });
  });
});

describe("security_learn_pr: the pull request", () => {
  it("pushes one commit that changes only CLAUDE.md, opens the pull request and proposes the rule only once", async () => {
    stories(3);
    const before = snapshot();
    const { second, pr } = await round();
    expect(second.output).toMatch(/^SECURITY LEARN: check — 1 lines/);
    expect(pr.output).toMatch(/SECURITY LEARN: ready — 1 lines/);
    expect(pr.output).toMatch(/SECURITY LEARN: pull request — https:/);
    expect(remoteBranches()).toContain("security-rules/r1");
    expect(git(remote, "show", "--name-only", "--format=", "security-rules/r1")).toBe("CLAUDE.md");
    expect(git(remote, "rev-parse", "security-rules/r1^")).toBe(git(remote, "rev-parse", "develop"));
    const section = parseSecuritySection(git(remote, "show", "security-rules/r1:CLAUDE.md"));
    expect(section).toMatchObject({ state: "ok", rules: [{ key: KEY, text: LINE, stories: 3 }] });
    expect(creates()).toHaveLength(1);
    expect(creates()[0]).toContain("--base develop");
    expect(creates()[0]).toContain("--head security-rules/r1");
    expect(creates()[0]).toContain("Security: learned rules from the fast scanners");
    expect(rule()).toMatchObject({ state: "done", pr: expect.stringMatching(/^https:/) });
    expect(snapshot()).toBe(before);
    expect(snapshot()).not.toContain("refs/security-learn");
    // the next daily run proposes nothing for the same rule
    const again = await step("security_learn", {}, {}, { run: "r2" });
    expect(again.output).toMatch(/^SECURITY LEARN: nothing/);
    // and not once the line is on develop
    expect(creates()).toHaveLength(1);
  });

  it("drops a line that copies a message, counts a try and pushes nothing", async () => {
    stories(3, undefined, "never open a user supplied path directly");
    const { second, pr } = await round({ write: "RULE 1: Please never open a user supplied path directly anywhere." });
    expect(second.output).toMatch(/^SECURITY LEARN: nothing — no line passed the checks/);
    expect(pr.output).toMatch(/SECURITY LEARN: nothing/);
    expect(rule()).toMatchObject({ tries: 1 });
    expect(rule()?.state).toBeUndefined();
    expect(remoteBranches()).not.toContain("security-rules/r1");
    expect(ghLog()).not.toContain("pr create");
  });

  it("pushes nothing when Codex refuses, and counts a try", async () => {
    stories(3);
    const { pr } = await round({ check: "LINE 1: REFUSE not true" });
    expect(pr.output).toMatch(/SECURITY LEARN: nothing — no line was approved/);
    expect(remoteBranches()).not.toContain("security-rules/r1");
    expect(rule()).toMatchObject({ tries: 1 });
    expect(rule()?.state).toBeUndefined();
  });

  it.each([
    ["Codex failed", { FACTORY_FAILED_SECURITY_LEARN_CHECK: "1" }],
    ["the check was not Codex", { FACTORY_AGENT_OF_SECURITY_LEARN_CHECK: "Claude" }],
  ])("pushes nothing and counts no try when %s", async (_name, env) => {
    stories(3);
    await step("security_learn");
    said("security_learn_write", `RULE 1: ${LINE}`);
    await step("security_learn", CLAUDE);
    said("security_learn_check", "LINE 1: OK");
    const pr = await step("security_learn_pr", { ...CLAUDE, ...CODEX, ...env });
    expect(pr.output).toMatch(/SECURITY LEARN: nothing — no line was approved/);
    expect(remoteBranches()).not.toContain("security-rules/r1");
    expect(rule()).toMatchObject({ tries: 0 });
    expect(rule()?.state).toBeUndefined();
  });

  it("gives a rule up after 3 tries", async () => {
    stories(3);
    for (let i = 1; i <= 3; i++) {
      outputs = new Map();
      await round({ check: "LINE 1: REFUSE no", run: `t${i}` });
    }
    expect(rule()?.tries).toBe(3);
    expect((await step("security_learn", {}, {}, { run: "t4" })).output).toMatch(/^SECURITY LEARN: nothing/);
  });

  it("pushes nothing when the store cannot be written", async () => {
    stories(3);
    await step("security_learn");
    said("security_learn_write", `RULE 1: ${LINE}`);
    await step("security_learn", CLAUDE);
    said("security_learn_check", "LINE 1: OK");
    writeFileSync(join(data, "security-rules.json"), "{ not json");
    const pr = await step("security_learn_pr", { ...CLAUDE, ...CODEX });
    expect(pr.output).toMatch(/SECURITY LEARN: nothing/);
    expect(remoteBranches()).not.toContain("security-rules/r1");
  });
});

/** Runs `fn` with the data folder read-only, so no lock folder can be made in it; the folder is writable again afterwards. */
async function withReadOnlyData<T>(fn: () => Promise<T>): Promise<T> {
  chmodSync(data, 0o555);
  try {
    return await fn();
  } finally {
    chmodSync(data, 0o755);
  }
}
// a read-only folder does not stop the user root
const notRoot = process.getuid?.() !== 0;

describe("the store saves of security_learn_pr and security_learn", () => {
  const K2 = ruleKey("fk", "fx/r2") as string;
  it.skipIf(!notRoot)("tells SECURITY LEARN: nothing and pushes nothing when the last store save fails after the commit was made", async () => {
    stories(3);
    await step("security_learn");
    said("security_learn_write", `RULE 1: ${LINE}`);
    await step("security_learn", CLAUDE);
    said("security_learn_check", "LINE 1: OK");
    const pr = await withReadOnlyData(() => step("security_learn_pr", { ...CLAUDE, ...CODEX }));
    // the commit was made (the text of the pull request is written after it), then the save failed
    expect(existsSync(join(data, "runs", "r1", "security-learn", "pr.md"))).toBe(true);
    expect(pr.output).toMatch(/^SECURITY LEARN: nothing — /m);
    expect(pr.output).not.toContain("SECURITY COMMIT");
    expect(remoteBranches()).not.toContain("security-rules/r1");
    expect(creates()).toHaveLength(0);
    // the claim is still there: the store could not be written
    expect(rule()).toMatchObject({ state: "claimed", run: "r1" });
  });
  it.skipIf(!notRoot)("tells a note when choose cannot save the tries of a dropped line, and the last save repairs it: only the committed rule is done", async () => {
    stories(3, [KEY, K2]);
    const [first, dropped] = [KEY, K2].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) as [string, string];
    await step("security_learn");
    said("security_learn_write", `RULE 1: ${LINE}`);
    const second = await withReadOnlyData(() => step("security_learn", CLAUDE));
    expect(second.output).toMatch(/^SECURITY LEARN: check — 1 lines/);
    expect(second.output).toMatch(/^SECURITY LEARN: note — the store of the counted rules could not be updated/m);
    said("security_learn_check", "LINE 1: OK");
    const pr = await step("security_learn_pr", { ...CLAUDE, ...CODEX });
    expect(pr.output).toMatch(/SECURITY LEARN: ready — 1 lines/);
    const rules = store().repos[REPO]?.rules ?? {};
    expect(rules[first]).toMatchObject({ state: "done", tries: 0 });
    expect(rules[dropped]?.state).toBeUndefined();
    expect(rules[dropped]?.tries).toBe(1);
  });
  it("settles the tries of a visit whose every line is dropped at once", async () => {
    stories(3, undefined, "never open a user supplied path directly");
    await step("security_learn");
    said("security_learn_write", "RULE 1: Please never open a user supplied path directly anywhere.");
    const second = await step("security_learn", CLAUDE);
    expect(second.output).toMatch(/^SECURITY LEARN: nothing — no line passed the checks/);
    expect(rule()).toMatchObject({ tries: 1 });
    expect(rule()?.state).toBeUndefined();
  });
  it.skipIf(!notRoot)("tells the note when a visit with every line dropped cannot save, and keeps the claim it could not settle", async () => {
    stories(3, undefined, "never open a user supplied path directly");
    await step("security_learn");
    said("security_learn_write", "RULE 1: Please never open a user supplied path directly anywhere.");
    const second = await withReadOnlyData(() => step("security_learn", CLAUDE));
    expect(second.output).toMatch(/^SECURITY LEARN: nothing — no line passed the checks/);
    expect(second.output).toMatch(/^SECURITY LEARN: note — the store of the counted rules could not be updated \(in use\)/m);
    // the store could not be written: the claim stays, and the next reconcile settles it (without this try)
    expect(rule()).toMatchObject({ state: "claimed", run: "r1", tries: 0 });
  });
  it("opens one pull request for each waiting branch, each with the rules and the run id of its own branch", async () => {
    const at = "2026-12-01T00:00:00.000Z";
    const pushed = (run: string) => ({ stories: ["issue:1"], samples: [], first: at, last: at, tries: 0, state: "pushed" as const, run, branch: `security-rules/${run}`, at });
    const s: SecurityStore = { version: 1, ingested: [], repos: { [REPO]: { rules: { [KEY]: pushed("rA"), [K2]: pushed("rB") } } } };
    writeFileSync(join(data, "security-rules.json"), `${JSON.stringify(s)}\n`);
    for (const run of ["rA", "rB"]) git(work, "push", "-q", "origin", `HEAD:refs/heads/security-rules/${run}`);
    const r = await step("security_learn_reconcile", {}, {}, { run: "r2" });
    expect(r.output).toContain("SECURITY LEARN: done — security-rules/rA");
    expect(r.output).toContain("SECURITY LEARN: done — security-rules/rB");
    expect(creates()).toHaveLength(2);
    const prs = JSON.parse(readFileSync(`${log}.prs.json`, "utf8")) as { headRefName: string; url: string }[];
    const bodies = JSON.parse(readFileSync(`${log}.bodies.json`, "utf8")) as Record<string, { title: string; body: string }>;
    const bodyOf = (run: string) => bodies[prs.find((p) => p.headRefName === `security-rules/${run}`)?.url ?? ""]?.body ?? "";
    expect(bodyOf("rA")).toContain(`\`${KEY}\``);
    expect(bodyOf("rA")).toContain("run=rA ");
    expect(bodyOf("rA")).not.toContain(K2);
    expect(bodyOf("rB")).toContain(`\`${K2}\``);
    expect(bodyOf("rB")).toContain("run=rB ");
    expect(bodyOf("rB")).not.toContain(KEY);
    const rules = store().repos[REPO]?.rules ?? {};
    expect(rules[KEY]?.state).toBe("done");
    expect(rules[K2]?.state).toBe("done");
  });
});

describe("failures and the next run's reconcile", () => {
  it("a pull request that was created but whose answer was lost is recorded as done, and no second one is opened", async () => {
    stories(3);
    const { pr } = await round({ env: { FAKE_GH_CREATE_THEN_FAIL: "1" } });
    expect(pr.output).toMatch(/the pull request was not opened/);
    expect(rule()).toMatchObject({ state: "pushed", branch: "security-rules/r1" });
    const next = await step("security_learn_reconcile", {}, {}, { run: "r2" });
    expect(next.output).toMatch(/SECURITY LEARN: done|SECURITY LEARN: open-pr/);
    expect(rule()).toMatchObject({ state: "done", pr: expect.stringMatching(/^https:/) });
    expect(creates()).toHaveLength(1);
  });

  it("opens the pull request of a pushed branch that has none, without a new branch", async () => {
    stories(3);
    await round({ env: { FAKE_GH_FAIL_ON: "pr create" } });
    expect(rule()).toMatchObject({ state: "pushed" });
    // the one try failed: no pull request exists
    const made = (): unknown[] => (existsSync(`${log}.prs.json`) ? JSON.parse(readFileSync(`${log}.prs.json`, "utf8")) : []);
    expect(made()).toHaveLength(0);
    const next = await step("security_learn_reconcile", {}, {}, { run: "r2" });
    expect(next.output).toContain("SECURITY LEARN: done — security-rules/r1");
    expect(made()).toHaveLength(1);
    expect(creates().at(-1)).toContain("--head security-rules/r1");
    expect(remoteBranches().filter((b) => b.startsWith("security-rules/"))).toEqual(["security-rules/r1"]);
    expect(rule()).toMatchObject({ state: "done" });
  });

  it("a push that fails leaves the rule claimed with its branch; a young claim is kept, an old one is released", async () => {
    stories(3);
    const hook = join(remote, "hooks", "pre-receive");
    mkdirSync(join(remote, "hooks"), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\nexit 1\n");
    chmodSync(hook, 0o755);
    const { pr } = await round();
    expect(pr.output).toMatch(/the push of security-rules\/r1 failed/);
    expect(rule()).toMatchObject({ state: "claimed", branch: "security-rules/r1" });
    const young = await step("security_learn_reconcile", {}, {}, { run: "r2" });
    expect(young.output).toContain("SECURITY LEARN: keep");
    expect(rule()?.state).toBe("claimed");
    const file = join(data, "security-rules.json");
    writeFileSync(file, readFileSync(file, "utf8").replace(/"at":"[^"]+"/, '"at":"2020-01-01T00:00:00.000Z"'));
    const old = await step("security_learn_reconcile", {}, {}, { run: "r2" });
    expect(old.output).toContain("SECURITY LEARN: release — security-rules/r1");
    expect(rule()?.state).toBeUndefined();
    expect((await step("security_learn", {}, {}, { run: "r3" })).output).toMatch(/^SECURITY LEARN: write — 1 rules/);
  });

  it("a step with the request folder of the engine claims the due rule in the store of its workspace, and needs no host folder (#1987)", async () => {
    stories(3);
    // the step's own run folder is not in the runs folder: the host way would refuse it; the engine's run is `r1` of the data folder
    const engine = { summary: { runDir: join(data, "runs", "r1"), runId: "r1" }, signal: undefined, log: () => undefined } as unknown as Engine;
    const scope = { ctx: { vars: { github_repo: "acme/app", security_learn_stories: "3" } } } as unknown as Scope;
    const { env, own } = securityStepEnv(engine);
    const channel = startSecurityChannel({ engine, scope, own, pollMs: 5, stopMs: 5000 });
    try {
      const r = await step("security_learn", env, {}, { inRuns: false });
      expect(r.output).toMatch(/^SECURITY LEARN: write — 1 rules/);
      expect(rule()).toMatchObject({ state: "claimed", run: "r1", branch: "security-rules/r1" });
      expect(existsSync(join(tmp, "elsewhere", "security-learn", "candidates.json"))).toBe(true);
      // a repeat after a lost answer gets the same rules
      const again = await step("security_learn", env, {}, { inRuns: false });
      expect(again.output).toMatch(/^SECURITY LEARN: write — 1 rules/);
    } finally {
      expect(await channel.stop()).toBeUndefined();
    }
  });

  it("the reconcile step says nothing waits when there is nothing to settle", async () => {
    const r = await step("security_learn_reconcile");
    expect(r.output).toMatch(/^SECURITY LEARN: nothing — no proposal waits/);
  });
});
