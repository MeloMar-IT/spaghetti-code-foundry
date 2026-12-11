import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { loadFlow, parseFlow } from "../src/flow/load.js";
import type { Flow } from "../src/flow/schema.js";
import type { SonarProjectView } from "../src/sonar-project.js";
import { startFakeSonar, type FakeSonar } from "./helpers/fake-sonar.js";

// The SonarQube fix loop of release-daily (#1404) as a whole: the shipped loop steps through the engine with the fake claude,
// codex, scanner and server. The single gates are in tests/sonar-fix-steps.test.ts.
// test-budget: two whole runs of the loop on a real git checkout, each with about a dozen steps.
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
const loop = (): Flow => {
  const shipped = loadFlow("release-daily", root).flow;
  const shell = (id: string, run: string) => ({ id, type: "shell", run });
  const findings = JSON.stringify({ version: 1, findings: [{ key: "B1", severity: "Blocker", rule: "ts:S1", path: "a.ts", line: 1, message: "bad" }] });
  return parseFlow(
    JSON.stringify({
      name: "release-daily",
      workspace: "empty",
      vars: shipped.vars,
      steps: [
        shell("verify", `git clone -q '${template}' . && echo "TESTED: $(git rev-parse HEAD)"`),
        shell("sonar_scan", `printf '%s' '${findings}' > "{{run.dir}}/sonar-findings.json"`),
        ...shipped.steps.filter((s) => s.id.startsWith("sonar_fix_")),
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
const start = (claudeBin?: string) =>
  runFlow(loop(), { ...options(claudeBin), task: "t", repo: join(tmp, "repo"), vars: { github_repo: "acme/app", sonar_fix: "yes", test_cmd: "true" } });

describe("the fix loop through the engine", () => {
  it("fixes a finding on the fix branch, checked by Codex, and goes on to contracts on develop", async () => {
    const s = await start();
    expect(s.status).toBe("succeeded");
    expect(s.history.map((h) => h.id)).toEqual(["verify", "sonar_scan", "sonar_fix_start", "sonar_fix_batch", "sonar_fix_code", "sonar_fix_guard", "sonar_fix_tests", "sonar_fix_rescan", "sonar_fix_review", "sonar_fix_verdict", "sonar_fix_batch", "sonar_fix_end", "contracts"]);
    const out = (id: string) => s.history.find((h) => h.id === id)?.output ?? "";
    expect(out("sonar_fix_end")).toContain("1 fixed, 0 dropped, 0 open");
    expect(out("contracts")).toContain("on develop");
    const fixBranch = git(s.workdir!, "branch", "--format=%(refname:short)").split("\n").find((b) => b.startsWith("sonar-fix/"));
    expect(git(s.workdir!, "rev-list", "--count", `develop..${fixBranch}`)).toBe("1");
    expect(existsSync(join(s.runDir, "sonar-fix.json"))).toBe(true);
    expect(JSON.stringify(s.history)).not.toContain(TOKEN);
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
