import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { runFlow } from "../src/engine/runner.js";
import { loadFlow, parseFlow } from "../src/flow/load.js";
import type { Flow } from "../src/flow/schema.js";
import type { SonarProjectView } from "../src/sonar-project.js";
import { startFakeSonar, type FakeSonar } from "./helpers/fake-sonar.js";

// The delivery of the kept SonarQube fixes (#1406) as a whole: the shipped fix loop and delivery steps and the shipped release_pr, through
// the engine, on a bare remote with a fake gh and the fake sonar server. Two cases only; the single steps are in sonar-deliver-steps.test.ts.
// test-budget: two whole runs of the fix loop, the merge, the tests, the push and the release pull request on a real git remote; each run is
// a dozen steps, and the tests of the delivery run each time.
const TOKEN = "placeholder-token-value";
vi.mock("../src/engine/guards.js", async (original) => ({ ...(await original<typeof import("../src/engine/guards.js")>()), isShippedFlow: () => true }));
vi.mock("../src/sonar.js", async (original) => ({ ...(await original<typeof import("../src/sonar.js")>()), sonarTokenForScan: () => TOKEN }));
vi.mock("../src/sonar-project.js", async (original) => ({
  ...(await original<typeof import("../src/sonar-project.js")>()),
  ensureSonarProject: async (): Promise<SonarProjectView> => ({ state: "created", key: "scf-repo-r1", at: "2026-01-01T00:00:00.000Z" }),
}));
vi.mock("../src/auth/repos.js", async (original) => ({
  ...(await original<typeof import("../src/auth/repos.js")>()),
  repoIdsOf: () => ["r1"],
  getRepo: () => ({ id: "r1", url: "https://github.com/acme/app", method: "github-token" }),
}));

let root: string, seed: string, bin: string, tmp: string, fake: FakeSonar;
const GIT_ID = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
const git = (dir: string, ...args: string[]) => execFileSync("git", [...GIT_ID, ...args], { cwd: dir, encoding: "utf8" }).trim();
const script = (file: string, body: string) => {
  writeFileSync(file, body);
  chmodSync(file, 0o755);
};

beforeAll(async () => {
  fake = await startFakeSonar();
  root = mkdtempSync(join(tmpdir(), "scf-sonar-deliver-flow-"));
  bin = join(root, "bin");
  mkdirSync(bin);
  script(join(bin, "sonar-scanner"), '#!/bin/sh\nmkdir -p .scannerwork && printf "ceTaskId=T1\\n" > .scannerwork/report-task.txt\n');
  symlinkSync(resolve("tests/fixtures/fake-gh.sh"), join(bin, "gh"));
  chmodSync(resolve("tests/fixtures/fake-gh.sh"), 0o755);
  // the seed: main and develop at one commit; every case gets its own bare remote made from it
  seed = join(root, "seed");
  mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  writeFileSync(join(seed, "a.ts"), "export const a = 1;\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "first");
  git(seed, "branch", "develop");
});
afterAll(async () => {
  await fake.close();
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  fake.reset();
  fake.findings.ALL = { total: 0, issues: [] };
  tmp = mkdtempSync(join(root, "case-"));
  mkdirSync(join(tmp, "repo"));
  execFileSync("git", ["clone", "-q", "--bare", seed, join(tmp, "remote.git")]);
  vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
  vi.stubEnv("FAKE_SONAR_FIX", "a.ts export const a = 2;");
  vi.stubEnv("FAKE_CODEX_VERDICT", "Fine.\nVERDICT: APPROVE");
  // the learning round (#1482): Claude writes one line, Codex approves it
  vi.stubEnv("FAKE_SONAR_LEARN", "RULE 1: Prefer constants for values that never change.");
  vi.stubEnv("FAKE_CODEX_LEARN", "LINE 1: OK");
  vi.stubEnv("FAKE_GH_LOG", join(tmp, "gh.log"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

/** The shipped fix loop and delivery, with stand-ins for verify, sonar_scan, contracts, handoff and final_ask. */
const flowFor = (conflict: boolean): Flow => {
  const shipped = loadFlow("release-daily", root).flow;
  const shell = (id: string, run: string) => ({ id, type: "shell", run });
  const remote = join(tmp, "remote.git");
  const findings = JSON.stringify({ version: 1, findings: [{ key: "B1", severity: "Blocker", rule: "ts:S1", path: "a.ts", line: 1, message: "bad" }] });
  // The conflict: develop moves on the remote after the tested commit, with a change to the same line.
  const moveDevelop = `c=$(mktemp -d) && git clone -q '${remote}' "$c/x" && (cd "$c/x" && git checkout -q develop && echo 'export const a = 3;' > a.ts && git -c user.name=t -c user.email=t@example.invalid commit -qam other && git push -q origin develop) && rm -rf "$c"`;
  const sonarScan = [
    // as the shipped step: after a delivery the checks run again, and the report with its fix part stays
    '[ ! -f "{{run.dir}}/sonar-delivered" ] || exit 0',
    `printf '%s' '${findings}' > "{{run.dir}}/sonar-findings.json"`,
    // the rule descriptions of the first scan (#1482)
    `printf '%s' '${JSON.stringify({ version: 1, rules: { "ts:S1": "Constants: a value that never changes should not be a variable." } })}' > "{{run.dir}}/sonar-rules.json"`,
    `printf '%s\\n' '### SonarQube on \`develop\`' '' '**1** open finding' > "{{run.dir}}/sonar.md"`,
    ': > "{{run.dir}}/sonar.on"',
    ...(conflict ? [moveDevelop] : []),
  ].join("\n");
  const deliverSteps = shipped.steps.filter((s) => s.id.startsWith("sonar_deliver_"));
  const releasePr = shipped.steps.find((s) => s.id === "release_pr");
  if (!releasePr) throw new Error("release_pr is not in release-daily");
  return parseFlow(
    JSON.stringify({
      name: "release-daily",
      workspace: "empty",
      vars: shipped.vars,
      steps: [
        // The second time (after a delivery) the checkout is already there, on the delivered develop.
        shell("verify", `[ -d .git ] || { git clone -q '${remote}' . && git checkout -q -B develop origin/develop && git config user.name t && git config user.email t@example.invalid; } && printf 'checks\\n' > "{{run.dir}}/checks.md" && echo "CHECKS: yes" && echo "TESTED: $(git rev-parse HEAD)"`),
        shell("sonar_scan", sonarScan),
        // sonar_skill_pending (#1498) is not a step of the loop: it runs before the release starts
        ...shipped.steps.filter((s) => s.id.startsWith("sonar_fix_") || s.id.startsWith("sonar_learn") || (s.id.startsWith("sonar_skill") && s.id !== "sonar_skill_pending")),
        ...deliverSteps,
        shell("contracts", 'echo "on $(git rev-parse --abbrev-ref HEAD)"'),
        releasePr,
        shell("handoff", "echo handoff"),
        shell("final_ask", "echo final"),
      ],
    }),
  );
};
const options = (): Parameters<typeof runFlow>[1] => ({
  runsDir: join(tmp, "data", "runs"),
  claudeBin: resolve("tests/fixtures/fake-claude.mjs"),
  codexBin: resolve("tests/fixtures/fake-codex.mjs"),
  config: ConfigSchema.parse({ protected_branches: [], sonar: { url: fake.base, scanner: "local" } }),
  task: "t",
  repo: join(tmp, "repo"),
  vars: { github_repo: "acme/app", sonar_fix: "yes", test_cmd: "true" },
});
const idsAfterFixEnd = (ids: string[]) => ids.slice(ids.indexOf("sonar_fix_end"));

describe("the delivery of the kept SonarQube fixes", () => {
  it("delivers the fix as a merge commit on the remote develop, and the release is built from it", async () => {
    const s = await runFlow(flowFor(false), options());
    expect(s.status).toBe("succeeded");
    expect(idsAfterFixEnd(s.history.map((h) => h.id))).toEqual(["sonar_fix_end", "sonar_deliver_merge", "sonar_deliver_risky", "sonar_deliver_scan", "sonar_deliver_tests", "sonar_deliver_push", "sonar_deliver_end", "verify", "sonar_scan", "sonar_fix_start", "contracts", "release_pr", "handoff", "final_ask"]);
    // the learning round ran after the loop, before its end, and its commit was delivered with the fix
    const ids = s.history.map((h) => h.id);
    expect(ids.slice(ids.indexOf("sonar_learn"), ids.indexOf("sonar_fix_end") + 1)).toEqual(["sonar_learn", "sonar_learn_write", "sonar_learn", "sonar_learn_check", "sonar_learn_commit", "sonar_skill", "sonar_fix_end"]);
    expect(s.history.find((h) => h.id === "sonar_fix_end")?.output).toMatch(/^SONAR FIX: deliver sonar-fix\/\d{4}-\d{2}-\d{2} [0-9a-f]{40}$/m);
    expect(git(join(tmp, "remote.git"), "show", "develop:CLAUDE.md")).toContain("- Prefer constants for values that never change. (SonarQube ts:S1, fixed 1 times)");
    // the checks ran again on the delivered commit, and the release is built from that run
    const verifyRuns = s.history.filter((h) => h.id === "verify");
    expect(verifyRuns).toHaveLength(2);
    expect(verifyRuns[1]?.output).toContain(`TESTED: ${git(join(tmp, "remote.git"), "rev-parse", "refs/heads/develop")}`);
    const remote = join(tmp, "remote.git");
    const merged = git(remote, "rev-parse", "refs/heads/develop");
    expect(git(remote, "log", "-1", "--format=%s", "develop")).toMatch(/^Merge SonarQube fixes \(sonar-fix\/\d{4}-\d{2}-\d{2}\)$/);
    expect(git(remote, "rev-list", "--parents", "-n", "1", "develop").split(" ")).toHaveLength(3);
    expect(git(remote, "show", "develop:a.ts")).toBe("export const a = 2;");
    expect([git(s.workdir!, "rev-parse", "HEAD"), git(s.workdir!, "rev-parse", "refs/remotes/origin/develop")]).toEqual([merged, merged]);
    const pr = readFileSync(join(s.runDir, "pr.md"), "utf8");
    expect(pr).toContain("**SonarQube fixes** — delivered to `develop`");
    expect(pr.indexOf("**SonarQube fixes**")).toBeLessThan(pr.indexOf("### Issues"));
  });

  it("when develop moved to a conflicting change, nothing is pushed, the release goes on and says so", async () => {
    const s = await runFlow(flowFor(true), options());
    expect(s.status).toBe("succeeded");
    expect(idsAfterFixEnd(s.history.map((h) => h.id))).toEqual(["sonar_fix_end", "sonar_deliver_merge", "sonar_deliver_end", "contracts", "release_pr", "handoff", "final_ask"]);
    const remote = join(tmp, "remote.git");
    expect(git(remote, "show", "develop:a.ts")).toBe("export const a = 3;");
    expect(git(remote, "ls-tree", "--name-only", "develop")).not.toContain("CLAUDE.md");
    const tested = /^TESTED: ([0-9a-f]{40})$/m.exec(s.history.find((h) => h.id === "verify")?.output ?? "")?.[1];
    expect(tested).toMatch(/^[0-9a-f]{40}$/);
    expect([git(s.workdir!, "rev-parse", "HEAD"), git(s.workdir!, "rev-parse", "refs/remotes/origin/develop")]).toEqual([tested, tested]);
    const pr = readFileSync(join(s.runDir, "pr.md"), "utf8");
    expect(pr).toContain("not delivered: the fixes conflict with the newest develop");
    expect(pr.indexOf("**SonarQube fixes**")).toBeLessThan(pr.indexOf("### Issues"));
  });
});
