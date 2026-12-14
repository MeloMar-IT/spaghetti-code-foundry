import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { loadFlow, parseFlow } from "../src/flow/load.js";
import type { Flow } from "../src/flow/schema.js";
import type { SonarProjectView } from "../src/sonar-project.js";
import { startFakeSonar, type FakeSonar } from "./helpers/fake-sonar.js";

// The SonarQube fix loop of release-daily (#1404) as a whole: the shipped loop steps through the engine with the fake claude,
// codex, scanner and server. The single gates are in tests/sonar-fix-steps.test.ts.
// test-budget: whole runs of the loop on a real git checkout, each with a dozen steps or more.
const TOKEN = "placeholder-token-value";
vi.mock("../src/engine/guards.js", async (original) => ({ ...(await original<typeof import("../src/engine/guards.js")>()), isShippedFlow: () => true }));
vi.mock("../src/sonar.js", async (original) => ({ ...(await original<typeof import("../src/sonar.js")>()), sonarTokenForScan: () => "placeholder-token-value" }));
vi.mock("../src/sonar-project.js", async (original) => ({
  ...(await original<typeof import("../src/sonar-project.js")>()),
  ensureSonarProject: async (): Promise<SonarProjectView> => ({ state: "created", key: "scf-repo-r1", at: "2026-01-01T00:00:00.000Z" }),
}));
vi.mock("../src/auth/repos.js", async (original) => ({
  ...(await original<typeof import("../src/auth/repos.js")>()),
  repoIdsOf: () => ["r1"],
  getRepo: () => ({ id: "r1", url: "https://github.com/acme/app", method: "github-token" }),
}));

let root: string, template: string, bin: string, tmp: string, fake: FakeSonar;
const git = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
const script = (file: string, body: string) => {
  writeFileSync(file, body);
  chmodSync(file, 0o755);
};

beforeAll(async () => {
  fake = await startFakeSonar();
  root = mkdtempSync(join(tmpdir(), "scf-sonar-fix-flow-"));
  template = join(root, "template");
  bin = join(root, "bin");
  mkdirSync(template);
  mkdirSync(bin);
  symlinkSync(resolve("tests/fixtures/fake-gh.sh"), join(bin, "gh"));
  chmodSync(resolve("tests/fixtures/fake-gh.sh"), 0o755);
  script(join(bin, "sonar-scanner"), '#!/bin/sh\nmkdir -p .scannerwork && printf "ceTaskId=T1\\n" > .scannerwork/report-task.txt\n');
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
  // the scan after the fix lists nothing: the finding is gone
  fake.findings.ALL = { total: 0, issues: [] };
  tmp = mkdtempSync(join(root, "case-"));
  mkdirSync(join(tmp, "repo"));
  vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
  vi.stubEnv("FAKE_SONAR_FIX", "a.ts export const a = 2;");
  vi.stubEnv("FAKE_CODEX_VERDICT", "Fine.\nVERDICT: APPROVE");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

/** The shipped loop steps, with stand-ins for verify, sonar_scan and contracts. */
const loop = (severity = "Blocker", key = "B1", rules?: Record<string, string>, source = template, listed?: unknown[], vars: Record<string, string> = {}): Flow => {
  const shipped = loadFlow("release-daily", root).flow;
  const shell = (id: string, run: string) => ({ id, type: "shell", run });
  const findings = JSON.stringify({ version: 1, findings: listed ?? [{ key, severity, rule: "ts:S1", path: "a.ts", line: 1, message: "bad", security: false }] });
  // the rule descriptions of the first scan (#1482), when the case has them
  const rulesFile = rules ? [`printf '%s' '${JSON.stringify({ version: 1, rules })}' > "{{run.dir}}/sonar-rules.json"`] : [];
  return parseFlow(
    JSON.stringify({
      name: "release-daily",
      workspace: "empty",
      vars: { ...shipped.vars, ...vars },
      steps: [
        shell("verify", `git clone -q '${source}' . && echo "TESTED: $(git rev-parse HEAD)"`),
        shell("sonar_scan", [`printf '%s' '${findings}' > "{{run.dir}}/sonar-findings.json"`, ...rulesFile].join("\n")),
        // sonar_skill_pending (#1498) is not a step of the loop: it runs before the release starts
        ...shipped.steps.filter((s) => s.id.startsWith("sonar_fix_") || s.id.startsWith("sonar_learn") || (s.id.startsWith("sonar_skill") && s.id !== "sonar_skill_pending")),
        // The delivery to develop has its own tests (tests/sonar-deliver-flow.test.ts); here it only hands over to contracts.
        { ...shell("sonar_deliver_merge", "true"), jump_only: true },
        { ...shell("sonar_deliver_end", "true"), jump_only: true },
        shell("contracts", 'echo "on $(git rev-parse --abbrev-ref HEAD)"'),
      ],
    }),
  );
};
const options = (claudeBin = resolve("tests/fixtures/fake-claude.mjs")) => ({
  runsDir: join(tmp, "data", "runs"),
  claudeBin,
  codexBin: resolve("tests/fixtures/fake-codex.mjs"),
  config: ConfigSchema.parse({ protected_branches: [], sonar: { url: fake.base, scanner: "local" } }),
});
const start = (claudeBin?: string, flow: Flow = loop()) =>
  runFlow(flow, { ...options(claudeBin), task: "t", repo: join(tmp, "repo"), vars: { github_repo: "acme/app", sonar_fix: "yes", test_cmd: "true" } });

/** A finding that the new scan still lists. */
const stillListed = (impact: string, key: string) => {
  fake.findings[impact] = { issues: [{ key, rule: "ts:S1", component: "scf-repo-r1:a.ts", line: 1, message: "bad", impacts: [{ severity: impact }] }] };
  fake.findings.ALL = { total: 1, issues: [] };
};
const idsOf = (s: { history: { id: string }[] }, id: string) => s.history.filter((h) => h.id === id);
const fixBranchOf = (workdir: string) => git(workdir, "branch", "--format=%(refname:short)").split("\n").find((b) => b.startsWith("sonar-fix/")) ?? "";
const claimed = (reason: string) => vi.stubEnv("FAKE_SONAR_FIX_SAY", `Done.\\nSONAR IS WRONG: 1 | ${reason}`);

// Claude says that SonarQube is wrong about a finding; Codex is asked; the fake server keeps listing the finding.
describe("a claim that SonarQube is wrong", () => {
  beforeEach(() => {
    vi.stubEnv("FAKE_SONAR_FIX", "");
  });

  it("leaves a Medium finding when Claude and Codex agree: one question, the entry on the fix branch, nothing sent to the server", async () => {
    stillListed("MEDIUM", "M1");
    claimed("false positive");
    vi.stubEnv("FAKE_CODEX_OPINION", "REASON: the check is made elsewhere.\\nOPINION: AGREE");
    const s = await start(undefined, loop("Medium", "M1"));
    expect(s.status).toBe("succeeded");
    expect(s.history.map((h) => h.id).filter((id) => !id.startsWith("sonar_deliver_"))).toEqual(["verify", "sonar_scan", "sonar_fix_start", "sonar_fix_batch", "sonar_fix_code", "sonar_fix_claims", "sonar_fix_opinion", "sonar_fix_claims", "sonar_fix_guard", "sonar_fix_tests", "sonar_fix_rescan", "sonar_fix_review", "sonar_fix_verdict", "sonar_fix_batch", "sonar_learn", "sonar_fix_end", "contracts"]);
    expect(idsOf(s, "sonar_fix_opinion")[0]?.output).toContain("OPINION: AGREE");
    const entry = git(s.workdir!, "show", `${fixBranchOf(s.workdir!)}:docs/SONAR_EXCEPTIONS.md`);
    expect(entry).toContain("- Key: `M1`");
    expect(entry).toContain("- File: `a.ts`");
    expect(entry).toMatch(/^- Fingerprint: `[0-9a-f]{64}`$/m);
    expect(entry).toMatch(/^- Date: \d{4}-\d{2}-\d{2}$/m);
    expect(entry).toContain("- Claude: false positive");
    expect(entry).toContain("- Codex: the check is made elsewhere.");
    expect(idsOf(s, "sonar_fix_end")[0]?.output).toContain("1 left as SonarQube is wrong");
    const report = JSON.parse(readFileSync(join(s.runDir, "sonar-fix.json"), "utf8")) as { excepted: { key: string }[]; counts: { excepted: Record<string, number> } };
    expect(report.excepted.map((x) => x.key)).toEqual(["M1"]);
    expect(report.counts.excepted.Medium).toBe(1);
    expect((report as { added?: unknown }).added).toEqual([{ rule: "ts:S1", file: "a.ts", line: 1 }]);
    expect(fake.requests.filter((r) => r.method !== "GET")).toEqual([]);
    expect(git(s.workdir!, "symbolic-ref", "--short", "HEAD")).toBe("develop");
  });

  it("fixes the finding in a later round when Codex does not agree, and does not ask again", async () => {
    stillListed("MEDIUM", "M1");
    claimed("false positive");
    vi.stubEnv("FAKE_CODEX_OPINION", "REASON: it is a real problem.\\nOPINION: DISAGREE");
    const s = await start(undefined, loop("Medium", "M1"));
    expect(s.status).toBe("succeeded");
    expect(idsOf(s, "sonar_fix_opinion")).toHaveLength(1);
    expect(idsOf(s, "sonar_fix_batch")[1]?.output).toContain("fix them: 1");
    expect(git(s.workdir!, "ls-tree", "-r", "--name-only", fixBranchOf(s.workdir!))).not.toContain("SONAR_EXCEPTIONS");
    const report = JSON.parse(readFileSync(join(s.runDir, "sonar-fix.json"), "utf8")) as { open: { key: string }[]; excepted: unknown[] };
    expect([report.open.map((x) => x.key), report.excepted]).toEqual([["M1"], []]);
    expect(idsOf(s, "sonar_fix_end")[0]?.output).not.toContain("left as SonarQube is wrong");
  });

  it("counts an answer of Codex that cannot be read as no agreement", async () => {
    stillListed("MEDIUM", "M1");
    claimed("false positive");
    vi.stubEnv("FAKE_CODEX_OPINION", "GARBAGE");
    const s = await start(undefined, loop("Medium", "M1"));
    expect(s.status).toBe("succeeded");
    expect(idsOf(s, "sonar_fix_opinion")).toHaveLength(1);
    expect(git(s.workdir!, "ls-tree", "-r", "--name-only", fixBranchOf(s.workdir!))).not.toContain("SONAR_EXCEPTIONS");
    expect(idsOf(s, "sonar_fix_end")[0]?.output).toContain("1 open");
  });

  it("refuses a claim for a High finding without asking Codex", async () => {
    stillListed("HIGH", "H1");
    claimed("false positive");
    vi.stubEnv("FAKE_CODEX_OPINION", "REASON: fine.\\nOPINION: AGREE");
    const s = await start(undefined, loop("High", "H1"));
    expect(s.status).toBe("succeeded");
    expect(idsOf(s, "sonar_fix_opinion")).toHaveLength(0);
    expect(git(s.workdir!, "ls-tree", "-r", "--name-only", fixBranchOf(s.workdir!))).not.toContain("SONAR_EXCEPTIONS");
    expect(idsOf(s, "sonar_fix_end")[0]?.output).toContain("1 open");
    expect(idsOf(s, "sonar_fix_end")[0]?.output).not.toContain("left as SonarQube is wrong");
  });
});

describe("the fix loop through the engine", () => {
  it("fixes a finding on the fix branch, checked by Codex, and goes on to contracts on develop", async () => {
    const s = await start();
    expect(s.status).toBe("succeeded");
    expect(s.history.map((h) => h.id).filter((id) => !id.startsWith("sonar_deliver_"))).toEqual(["verify", "sonar_scan", "sonar_fix_start", "sonar_fix_batch", "sonar_fix_code", "sonar_fix_claims", "sonar_fix_guard", "sonar_fix_tests", "sonar_fix_rescan", "sonar_fix_review", "sonar_fix_verdict", "sonar_fix_batch", "sonar_learn", "sonar_fix_end", "contracts"]);
    // no rule description is known: the learning step says so and no agent step runs
    expect(idsOf(s, "sonar_learn")[0]?.output).toMatch(/^SONAR LEARN: nothing/);
    const out = (id: string) => s.history.find((h) => h.id === id)?.output ?? "";
    expect(out("sonar_fix_end")).toContain("1 fixed, 0 dropped, 0 open");
    expect(out("contracts")).toContain("on develop");
    const fixBranch = git(s.workdir!, "branch", "--format=%(refname:short)").split("\n").find((b) => b.startsWith("sonar-fix/"));
    expect(git(s.workdir!, "rev-list", "--count", `develop..${fixBranch}`)).toBe("1");
    expect(existsSync(join(s.runDir, "sonar-fix.json"))).toBe(true);
    expect(JSON.stringify(s.history)).not.toContain(TOKEN);
  });

  it("learns the rule it fixed: Claude writes, Codex checks, and the fix branch ends with the commit of the line", async () => {
    vi.stubEnv("FAKE_SONAR_LEARN", "RULE 1: Prefer constants for values that never change.");
    vi.stubEnv("FAKE_CODEX_LEARN", "LINE 1: OK");
    const s = await start(undefined, loop("Blocker", "B1", { "ts:S1": "Constants: a value that never changes should not be a variable." }));
    expect(s.status).toBe("succeeded");
    const ids = s.history.map((h) => h.id).filter((id) => !id.startsWith("sonar_deliver_"));
    // not the Foundry's own repository: the skill step is visited once and skips
    expect(ids.slice(ids.indexOf("sonar_learn"))).toEqual(["sonar_learn", "sonar_learn_write", "sonar_learn", "sonar_learn_check", "sonar_learn_commit", "sonar_skill", "sonar_fix_end", "contracts"]);
    expect(idsOf(s, "sonar_skill")[0]?.output).toMatch(/^SONAR SKILL: skip — this is not the Foundry's own repository/);
    const fixBranch = fixBranchOf(s.workdir!);
    expect(git(s.workdir!, "rev-list", "--count", `develop..${fixBranch}`)).toBe("2");
    expect(git(s.workdir!, "log", "-1", "--format=%s", fixBranch)).toBe("SonarQube: learned rules");
    expect(git(s.workdir!, "show", `${fixBranch}:CLAUDE.md`)).toContain("- Prefer constants for values that never change. (SonarQube ts:S1, fixed 1 times)");
    expect(idsOf(s, "sonar_fix_end")[0]?.output.trimEnd().split("\n").at(-1)).toBe(`SONAR FIX: deliver ${fixBranch} ${git(s.workdir!, "rev-parse", fixBranch)}`);
    expect(git(s.workdir!, "symbolic-ref", "--short", "HEAD")).toBe("develop");
    expect(JSON.stringify(s.history)).not.toContain(TOKEN);
  });

  it("still learns the rule when its description is far larger than a step keeps of its output", async () => {
    vi.stubEnv("FAKE_SONAR_LEARN", "RULE 1: Prefer constants for values that never change.");
    vi.stubEnv("FAKE_CODEX_LEARN", "LINE 1: OK");
    const huge = `Constants: ${"a value that never changes should not be a variable. ".repeat(900)}`;
    const s = await start(undefined, loop("Blocker", "B1", { "ts:S1": huge }));
    expect(s.status).toBe("succeeded");
    const ids = s.history.map((h) => h.id).filter((id) => !id.startsWith("sonar_deliver_"));
    expect(ids.slice(ids.indexOf("sonar_learn"))).toEqual(["sonar_learn", "sonar_learn_write", "sonar_learn", "sonar_learn_check", "sonar_learn_commit", "sonar_skill", "sonar_fix_end", "contracts"]);
    expect(idsOf(s, "sonar_learn")[0]?.output.length).toBeLessThan(20_000);
    expect(git(s.workdir!, "show", `${fixBranchOf(s.workdir!)}:CLAUDE.md`)).toContain("(SonarQube ts:S1, fixed 1 times)");
  });

  it("learns more rules than one batch holds through the routes of the engine, with one commit (#1488)", async () => {
    // 21 findings, one rule each, all fixed by the one change (the new scan lists nothing)
    const rules = Array.from({ length: 21 }, (_, i) => `ts:S${2000 + i}`);
    const listed = rules.map((rule, i) => ({ key: `B${i}`, severity: "Blocker", rule, path: "a.ts", line: 1, message: "bad", security: false }));
    // the same answers for both batches: the second batch has one rule, so only its RULE 1 and LINE 1 count
    vi.stubEnv("FAKE_SONAR_LEARN", rules.slice(0, 20).map((_, i) => `RULE ${i + 1}: Prefer constants for values of kind ${i} that never change.`).join("\\n"));
    vi.stubEnv("FAKE_CODEX_LEARN", rules.slice(0, 20).map((_, i) => `LINE ${i + 1}: OK`).join("\\n"));
    const s = await start(undefined, loop("Blocker", "B0", Object.fromEntries(rules.map((r) => [r, `${r}: a rule.`])), template, listed, { sonar_fix_size: "50" }));
    expect(s.status).toBe("succeeded");
    const ids = s.history.map((h) => h.id).filter((id) => !id.startsWith("sonar_deliver_"));
    const batch = ["sonar_learn", "sonar_learn_write", "sonar_learn", "sonar_learn_check", "sonar_learn_commit"];
    expect(ids.slice(ids.indexOf("sonar_learn"))).toEqual([...batch, ...batch, "sonar_skill", "sonar_fix_end", "contracts"]);
    expect(idsOf(s, "sonar_learn_commit")[0]?.output.trim()).toBe("SONAR LEARN: next — batch 2 of 2");
    expect(idsOf(s, "sonar_learn_commit")[1]?.output).toContain("committed — 21 new rules");
    const fixBranch = fixBranchOf(s.workdir!);
    expect(git(s.workdir!, "rev-list", "--count", `develop..${fixBranch}`)).toBe("2");
    expect(git(s.workdir!, "show", `${fixBranch}:CLAUDE.md`).match(/\(SonarQube ts:S20\d\d, fixed 1 times\)/g)).toHaveLength(21);
  });

  it("delivers the fix and adds no line when the check by Codex fails", async () => {
    vi.stubEnv("FAKE_SONAR_LEARN", "RULE 1: Prefer constants for values that never change.");
    vi.stubEnv("FAKE_CODEX_LEARN", "FAIL");
    const s = await start(undefined, loop("Blocker", "B1", { "ts:S1": "Constants: a value that never changes should not be a variable." }));
    expect(s.status).toBe("succeeded");
    expect(idsOf(s, "sonar_learn_commit")[0]?.output).toContain("not added ts:S1: Codex did not check the line");
    const fixBranch = fixBranchOf(s.workdir!);
    expect(git(s.workdir!, "rev-list", "--count", `develop..${fixBranch}`)).toBe("1");
    expect(git(s.workdir!, "ls-tree", "-r", "--name-only", fixBranch)).not.toContain("CLAUDE.md");
  });

  it("on the Foundry's own repository, a learned rule goes into a shipped skill through a pull request to develop (#1484)", async () => {
    // the running Foundry is a checkout of acme/app; the release repository has the skills
    const self = join(tmp, "self");
    mkdirSync(self);
    git(self, "init", "-q", "-b", "develop");
    git(self, "remote", "add", "origin", "https://github.com/acme/app.git");
    git(self, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "x");
    vi.stubEnv("FACTORY_SELF_DIR", self);
    const source = join(tmp, "source");
    cpSync(template, source, { recursive: true });
    for (const id of ["typescript", "nodejs"]) {
      cpSync(resolve("skills", id), join(source, "skills", id), { recursive: true });
      const file = join(source, "skills", id, "SKILL.md");
      const md = readFileSync(file, "utf8");
      // room for the line: the real skills are close to their budgets
      writeFileSync(file, /budget-coder-tokens: "\d+"/.test(md) ? md.replace(/budget-coder-tokens: "\d+"/, 'budget-coder-tokens: "5000"') : md.replace(/\n---\n/, '\nmetadata:\n  budget-coder-tokens: "5000"\n---\n'));
    }
    git(source, "add", "-A");
    git(source, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "skills");
    const ghLog = join(tmp, "gh.log");
    vi.stubEnv("FAKE_GH_LOG", ghLog);
    vi.stubEnv("FAKE_SONAR_LEARN", "RULE 1: Prefer constants for values that never change.");
    vi.stubEnv("FAKE_CODEX_LEARN", "LINE 1: OK");
    vi.stubEnv("FAKE_SONAR_SKILL", "RULE 1: typescript");
    vi.stubEnv("FAKE_CODEX_SKILL", "LINE 1: OK");
    const s = await start(undefined, loop("Blocker", "B1", { "ts:S1": "Constants: a value that never changes should not be a variable." }, source));
    expect(s.status).toBe("succeeded");
    const ids = s.history.map((h) => h.id).filter((id) => !id.startsWith("sonar_deliver_"));
    expect(ids.slice(ids.indexOf("sonar_learn_commit"))).toEqual(["sonar_learn_commit", "sonar_skill", "sonar_skill_decide", "sonar_skill", "sonar_skill_check", "sonar_skill_pr", "sonar_fix_end", "contracts"]);
    const branches = git(source, "branch", "--format=%(refname:short)").split("\n").filter((b) => b.startsWith("sonar-skill/"));
    expect(branches).toEqual([`sonar-skill/${basename(s.runDir)}`]);
    expect(git(source, "show", `${branches[0]}:skills/typescript/SKILL.md`)).toContain("- Prefer constants for values that never change. (SonarQube ts:S1)");
    expect(readFileSync(ghLog, "utf8").split("\n").filter((l) => l.startsWith("gh pr create"))).toHaveLength(1);
    expect(readFileSync(ghLog, "utf8")).toContain("--base develop");
    // the release goes on from develop; the checkout has no sonar-skill ref
    expect(git(s.workdir!, "symbolic-ref", "--short", "HEAD")).toBe("develop");
    expect(git(s.workdir!, "for-each-ref", "refs/sonar-skill")).toBe("");
  });

  it("stops at the fix step on a Claude usage limit, and a resume finishes the loop", async () => {
    // the fake answers with a usage limit while the file "limit" is there
    const limit = join(tmp, "limit");
    writeFileSync(limit, "");
    const limited = join(tmp, "limited-claude.mjs");
    script(
      limited,
      [
        "#!/usr/bin/env node",
        'import { existsSync } from "node:fs";',
        `if (existsSync(${JSON.stringify(limit)})) {`,
        "  for await (const _ of process.stdin);",
        '  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "You have hit your limit · resets 3:50pm (Europe/Amsterdam)", session_id: "s", total_cost_usd: 0, num_turns: 1 }));',
        "  process.exit(1);",
        "}",
        `await import(${JSON.stringify(resolve("tests/fixtures/fake-claude.mjs"))});`,
      ].join("\n"),
    );
    const first = await start(limited);
    expect(first.status).toBe("stopped");
    expect(first.state?.next).toBe("sonar_fix_code");
    rmSync(limit);
    const second = await resumeRun({ ...options(limited), runId: first.runId });
    expect(second.status).toBe("succeeded");
    expect(second.history.at(-1)?.output).toContain("on develop");
  });
});
