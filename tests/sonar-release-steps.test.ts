import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { formatRule, RULES_BEGIN, RULES_END, RULES_HEADING } from "../src/sonar-learn.js";
import { runSonarScan, type ScanInput } from "../src/sonar-run.js";
import { startFakeSonar, type FakeSonar } from "./helpers/fake-sonar.js";

// The steps sonar_scan and release_pr of release-daily (#1224). The scan step runs alone (runShellStepAlone) with the fake server
// and a fake scanner or docker; the scanner cases call the run function itself. No real server, scanner or Docker.
// test-budget: each scan case runs the real tool in a new node process through runShellStepAlone (about 1 s each, with a fake git
// call), the release_pr cases run a shell step with a fake gh, and the Docker and cancel cases wait for their fake process to start
// (an event). The findings-list decisions are unit tests (tests/sonar-findings-list.test.ts); only the cases of the whole step stay here.
// The file takes about 20 s alone here.
const flow = parseFlow(readFileSync(resolve("flows/release-daily.yaml"), "utf8"));
const TOKEN = "placeholder-token-value";
const MESSAGE = "secret-looking finding text";
// The commit the tests passed (TESTED in the checks' output), and another one.
const SHA = "1234567890abcdef1234567890abcdef12345678";
const OTHER = "f".repeat(40);
/** A fake git: `rev-parse --show-toplevel` answers the folder itself; `rev-parse HEAD` answers the folder's .head file. */
const GIT_FAKE = [
  'dir="$2"',
  'if [ "$4" = "--show-toplevel" ]; then printf \'%s\\n\' "$dir"; exit 0; fi',
  'if [ "$3" = "status" ]; then [ -f "$dir/.dirty" ] && printf " M a.txt\\n"; exit 0; fi',
  // the committed CLAUDE.md (#1483) is the file .committed of the folder, and only at the spec <head>:CLAUDE.md; the file in the folder itself is never asked
  'if [ "$3" = "cat-file" ] || [ "$3" = "ls-tree" ]; then',
  '  [ -f "$dir/.committed" ] || exit 1',
  '  if [ "$3" = "ls-tree" ]; then printf "100644 blob x\\tCLAUDE.md\\n"; exit 0; fi',
  '  [ "$5" = "$(cat "$dir/.head"):CLAUDE.md" ] || exit 1',
  '  case "$4" in -e) exit 0;; -s) wc -c < "$dir/.committed" | tr -d " ";; blob) cat "$dir/.committed";; *) exit 1;; esac',
  '  exit 0',
  'fi',
  '[ -f "$dir/.head" ] || exit 1',
  'cat "$dir/.head"',
].join("\n");

let fake: FakeSonar;
beforeAll(async () => {
  fake = await startFakeSonar();
});
afterAll(async () => {
  await fake.close();
});

let tmp: string, work: string, runDir: string, bin: string;
beforeEach(() => {
  fake.reset();
  tmp = mkdtempSync(join(tmpdir(), "sonar-steps-"));
  work = join(tmp, "work"); runDir = join(tmp, "run"); bin = join(tmp, "bin");
  mkdirSync(work); mkdirSync(runDir); mkdirSync(bin);
  script("git", GIT_FAKE);
  writeFileSync(join(work, ".head"), SHA);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

const script = (name: string, body: string) => {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
};
const read = (f: string) => (existsSync(join(runDir, f)) ? readFileSync(join(runDir, f), "utf8") : undefined);
/** A fake scanner: writes the task file, prints the token in two halves (stdout and stderr), and records its arguments. */
const GOOD_SCANNER = [
  'mkdir -p .scannerwork; printf "ceTaskId=T1\\n" > .scannerwork/report-task.txt',
  'printf "%s\\n" "$@" > "$ARGS_FILE"',
  'a=$(printf %s "$SONAR_TOKEN" | cut -c1-8); b=$(printf %s "$SONAR_TOKEN" | cut -c9-)',
  'printf %s "$a"; printf "%s\\n" "$b"; printf %s "$a" >&2; printf "%s\\n" "$b" >&2',
].join("\n");

let seq = 0;
const issue = (severity: string, message = MESSAGE) => ({ key: `K-${++seq}`, rule: "ts:S1", component: "p:src/a.ts", line: 2, message, impacts: [{ severity }] });
const withFindings = () => {
  fake.findings.BLOCKER = { issues: [issue("BLOCKER")] };
  fake.findings.HIGH = { issues: [issue("HIGH"), issue("HIGH")] };
  fake.findings.LOW = { total: 6000, issues: [] };
  fake.findings.ALL = { total: 6003, issues: [] };
};

const input = (over: Partial<ScanInput> = {}): ScanInput => ({
  runDir, projectDir: work, state: "on", note: "", url: fake.base, projectKey: "scf-repo-1", scanner: "local", image: "sonarsource/sonar-scanner-cli",
  token: TOKEN, verify: "CHECKS: yes", branch: "develop", runId: "r-1", env: { PATH: `${bin}:${process.env.PATH ?? ""}`, ARGS_FILE: join(tmp, "args") },
  scanMs: 5000, waitMs: 500, pollMs: 0, killGraceMs: 100, call: { timeoutMs: 2000 }, ...over,
});

describe("sonar_scan: the flow", () => {
  it("sits between rehearsal and contracts and never routes", () => {
    const ids = flow.steps.filter((s) => !s.jump_only).map((s) => s.id);
    expect(ids.indexOf("sonar_scan")).toBe(ids.indexOf("rehearsal") + 1);
    // the fix loop (#1404) starts between the scan and the contract check; it is off by default
    expect(ids.indexOf("sonar_fix_start")).toBe(ids.indexOf("sonar_scan") + 1);
    expect(ids.indexOf("contracts")).toBe(ids.indexOf("sonar_fix_start") + 1);
    const s = flow.steps.find((x) => x.id === "sonar_scan")!;
    expect(s.on_failure).toBe("contracts");
    expect(s.routes).toBeUndefined();
  });
});

describe("sonar_scan through the tool", () => {
  const scan = async (env: Record<string, string>, verify = `CHECKS: yes\nTESTED: ${SHA}`) => {
    vi.unstubAllEnvs();
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    return runShellStepAlone({ flow, stepId: "sonar_scan", workspace: work, runDir, runId: "r-1", fakeTools: bin, outputs: [["verify", verify]], vars: { github_repo: "acme/app" }, timeoutMs: 30_000 });
  };
  const on = () => ({ FOUNDRY_SONAR: "on", FOUNDRY_SONAR_URL: fake.base, FOUNDRY_SONAR_PROJECT: "scf-repo-1", FOUNDRY_SONAR_SCANNER: "local", FOUNDRY_SONAR_TOKEN: TOKEN, FOUNDRY_SONAR_POLL_MS: "10", ARGS_FILE: join(tmp, "args") });

  it("with the scan off: no request, no files", async () => {
    script("sonar-scanner", GOOD_SCANNER);
    const r = await scan({});
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain("sonar: off");
    expect(fake.requests).toHaveLength(0);
    expect(read("sonar.md")).toBeUndefined();
    expect(read("sonar.on")).toBeUndefined();
  });

  it("with findings: counts, the list, no token and no finding text in the output or the log, and the folder is cleaned", async () => {
    script("sonar-scanner", GOOD_SCANNER);
    withFindings();
    const r = await scan(on());
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain("sonar: scanned — 6003 open findings (Blocker 1, High 2, Medium 0, Low 6000, Info 0)");
    const md = read("sonar.md") ?? "";
    expect(md).toContain("Blocker **1** · High **2** · Medium **0** · Low **6000** · Info **0**");
    expect(md.indexOf("**Blocker**")).toBeLessThan(md.indexOf("**High**"));
    expect(md).toContain(MESSAGE);
    const log = read("sonar-scan.log") ?? "";
    expect(log).not.toContain(TOKEN);
    expect(log).toContain("[redacted]");
    for (const text of [r.output, r.stderr, md, readFileSync(join(tmp, "args"), "utf8")]) expect(text).not.toContain(TOKEN);
    expect(r.output).not.toContain(MESSAGE);
    expect(existsSync(join(work, ".scannerwork"))).toBe(false);
    expect(Object.keys(fake.hits).some((k) => k.startsWith("/api/ce/task"))).toBe(true);
  });

  it("learned rules found again come from the committed CLAUDE.md, not from the file in the folder (#1483)", async () => {
    script("sonar-scanner", GOOD_SCANNER);
    withFindings();
    const line = formatRule({ rule: "ts:S1", text: "Advice that is long enough", count: 2 });
    writeFileSync(join(work, ".committed"), [RULES_BEGIN, RULES_HEADING, "", line, RULES_END].join("\n"));
    writeFileSync(join(work, "CLAUDE.md"), "# nothing learned here\n");
    const r = await scan(on());
    expect(r.output).toContain("sonar: found again — 3 open findings of rules with a learned rule");
    expect(read("sonar.md")).toContain("**Found again despite a learned rule**");
    // the other way round: no section at the commit, a section in the folder
    rmSync(join(work, ".committed"));
    writeFileSync(join(work, "CLAUDE.md"), [RULES_BEGIN, RULES_HEADING, "", line, RULES_END].join("\n"));
    const again = await scan(on());
    expect(again.output).not.toContain("found again");
    expect(read("sonar.md")).not.toContain("Found again");
    expect(read("sonar.md")).toContain("Blocker **1** · High **2**");
  });

  it("when the checks failed: not scanned, and the scanner is not started", async () => {
    script("sonar-scanner", GOOD_SCANNER);
    const r = await scan(on(), "CHECKS: no");
    expect(r.exitCode).toBe(0);
    expect(read("sonar.md")).toContain("**Not scanned** — the checks on develop did not pass");
    expect(existsSync(join(tmp, "args"))).toBe(false);
  });

  const nested = (sha: string) => {
    mkdirSync(join(work, "repo"));
    writeFileSync(join(work, "repo", ".head"), sha);
  };

  it("scans the working folder, never a nested clone at the same commit", async () => {
    script("sonar-scanner", GOOD_SCANNER);
    nested(SHA);
    const r = await scan(on());
    expect(r.output).toContain("sonar: scanned");
    const args = readFileSync(join(tmp, "args"), "utf8");
    expect(args).toMatch(/projectBaseDir=\S+\n/);
    expect(args).not.toMatch(/\/repo\n/);
  });

  it.each([
    ["is at another commit", () => writeFileSync(join(work, ".head"), OTHER)],
    ["has changed tracked files", () => writeFileSync(join(work, ".dirty"), "")],
  ])("scans nothing when the working folder %s, though a nested clone is clean at the tested commit", async (_what, spoil) => {
    script("sonar-scanner", GOOD_SCANNER);
    nested(SHA);
    spoil();
    const r = await scan(on());
    expect(r.exitCode).toBe(0);
    expect(read("sonar.md")).toContain("**Not scanned** — the checkout is not the one that was tested.");
    expect(existsSync(join(tmp, "args"))).toBe(false);
  });

  it("is not scanned when a running analysis of the project is found before the findings are read", async () => {
    script("sonar-scanner", GOOD_SCANNER);
    fake.ce.queue.push({ id: "T2", status: "IN_PROGRESS" });
    const r = await scan(on());
    expect(r.exitCode).toBe(0);
    expect(read("sonar.md")).toContain("**Not scanned** — the project's analysis changed while its findings were read.");
    expect(fake.requests.some((q) => q.path.startsWith("/api/issues/search"))).toBe(false);
  });

  it("is not scanned when an analysis starts while the findings are read (it indexes them before it finishes)", async () => {
    script("sonar-scanner", GOOD_SCANNER);
    withFindings();
    fake.beforeRequest((path) => {
      if (path.startsWith("/api/issues/search")) fake.ce.queue.push({ id: "T2", status: "IN_PROGRESS" });
    });
    const r = await scan(on());
    expect(r.exitCode).toBe(0);
    expect(read("sonar.md")).toContain("**Not scanned** — the project's analysis changed while its findings were read.");
    expect(read("sonar.md")).not.toContain("Blocker **1**");
  });

  it("is not scanned when another analysis completes while the findings are read", async () => {
    script("sonar-scanner", GOOD_SCANNER);
    withFindings();
    fake.beforeRequest((path) => {
      if (path.startsWith("/api/issues/search")) fake.ce.current = { id: "T2", status: "SUCCESS" };
    });
    await scan(on());
    expect(read("sonar.md")).toContain("**Not scanned** — the project's analysis changed while its findings were read.");
  });

  it("says not scanned when no checkout is the tested commit", async () => {
    script("sonar-scanner", GOOD_SCANNER);
    writeFileSync(join(work, ".head"), OTHER);
    const r = await scan(on());
    expect(r.exitCode).toBe(0);
    expect(read("sonar.md")).toContain("**Not scanned** — the checkout is not the one that was tested.");
    expect(existsSync(join(tmp, "args"))).toBe(false);
  });

  it("says not scanned when the checks did not record the tested commit", async () => {
    script("sonar-scanner", GOOD_SCANNER);
    await scan(on(), "CHECKS: yes");
    expect(read("sonar.md")).toContain("**Not scanned** — the checkout is not the one that was tested.");
  });

  it("says not scanned when the project's analysis is not the tested one", async () => {
    script("sonar-scanner", GOOD_SCANNER);
    fake.set("/api/ce/component", { body: '{"current":{"id":"T2","status":"SUCCESS"},"queue":[]}' });
    const r = await scan(on());
    expect(r.exitCode).toBe(0);
    expect(read("sonar.md")).toContain("**Not scanned** — the project's analysis changed while its findings were read.");
  });

  it("when the server is down: not scanned, exit 0", async () => {
    const r = await scan({ ...on(), FOUNDRY_SONAR_URL: "http://127.0.0.1:9" });
    expect(r.exitCode).toBe(0);
    expect(read("sonar.md")).toContain("**Not scanned** — could not connect to the server");
    expect(r.output).toContain("sonar: NOT SCANNED");
  });
});

describe("runSonarScan: what goes wrong", () => {
  const notScanned = (reason: string) => expect(read("sonar.md")).toBe(`### SonarQube on \`develop\`\n\n**Not scanned** — ${reason}.\n`);

  it("the server refuses the token", async () => {
    fake.set("/api/users/current", { status: 401, body: "{}" });
    script("sonar-scanner", GOOD_SCANNER);
    const lines = await runSonarScan(input());
    expect(lines.at(-1)).toContain("NOT SCANNED");
    notScanned("the server does not accept the token");
    expect(existsSync(join(tmp, "args"))).toBe(false);
  });

  it("the scanner is not installed", async () => {
    await runSonarScan(input({ env: { PATH: join(tmp, "empty") } }));
    notScanned("the scanner (sonar-scanner) is not installed");
  });

  it("the scanner fails", async () => {
    script("sonar-scanner", "echo oops; exit 3");
    await runSonarScan(input());
    notScanned("the scanner failed (exit code 3)");
  });

  it("the analysis fails, or does not finish in time", async () => {
    script("sonar-scanner", GOOD_SCANNER);
    fake.set("/api/ce/task", { body: '{"task":{"status":"FAILED"}}' });
    await runSonarScan(input());
    notScanned("the server could not finish the analysis");
    fake.set("/api/ce/task", { body: '{"task":{"status":"IN_PROGRESS"}}' });
    await runSonarScan(input({ waitMs: 30 }));
    notScanned("the analysis did not finish in time");
  });

  it("a cancel while the analysis is pending ends at once, reads no findings and says so", async () => {
    script("sonar-scanner", GOOD_SCANNER);
    fake.set("/api/ce/task", { body: '{"task":{"status":"IN_PROGRESS"}}' });
    const cancel = new AbortController();
    fake.beforeRequest((path) => {
      if (path.startsWith("/api/ce/task")) cancel.abort();
    });
    const started = Date.now();
    const lines = await runSonarScan(input({ signal: cancel.signal, pollMs: 60_000, waitMs: 600_000 }));
    expect(Date.now() - started).toBeLessThan(30_000);
    notScanned("the scan was cancelled");
    expect(lines.at(-1)).toContain("NOT SCANNED");
    expect(fake.requests.some((q) => q.path.startsWith("/api/issues/search"))).toBe(false);
  });

  it("a cancel after the findings were read gives no scanned report and no list", async () => {
    script("sonar-scanner", GOOD_SCANNER);
    withFindings();
    const cancel = new AbortController();
    let settledChecks = 0;
    fake.beforeRequest((path) => {
      if (path.startsWith("/api/ce/component") && ++settledChecks === 2) cancel.abort();
    });
    const lines = await runSonarScan(input({ signal: cancel.signal }));
    notScanned("the scan was cancelled");
    expect(read("sonar-findings.json")).toBeUndefined();
    expect(lines.at(-1)).toContain("NOT SCANNED");
  });

  it("a count that cannot be read, or a finding without a severity: never partial counts", async () => {
    script("sonar-scanner", GOOD_SCANNER);
    fake.set("/api/issues/search", { status: 500, body: "{}" });
    await runSonarScan(input());
    notScanned("the findings could not be read in full");
    fake.reset();
    fake.findings.BLOCKER = { issues: [{ key: "K-no-severity", rule: "x", component: "p:a", message: "m" }] };
    await runSonarScan(input());
    notScanned("the findings could not be read in full");
  });

  it("a scan that is switched off writes nothing and asks nothing; one that failed to prepare says so without a call", async () => {
    const off = await runSonarScan(input({ state: "off", note: "SonarQube is switched off for this repository" }));
    expect(off).toEqual(["sonar: off — SonarQube is switched off for this repository; the release runs as before"]);
    expect(read("sonar.md")).toBeUndefined();
    await runSonarScan(input({ state: "fail", note: "no SonarQube token is stored" }));
    notScanned("no SonarQube token is stored");
    expect(fake.requests).toHaveLength(0);
  });

  it("a rerun never reads a report task of an earlier attempt", async () => {
    mkdirSync(join(work, ".scannerwork"));
    writeFileSync(join(work, ".scannerwork", "report-task.txt"), "ceTaskId=STALE\n");
    script("sonar-scanner", "exit 0");
    await runSonarScan(input());
    notScanned("the scanner left no analysis task");
    expect(fake.requests.some((q) => q.path.includes("STALE"))).toBe(false);
  });

  it("a hanging scanner and its children are stopped at the limit, before the folder goes", async () => {
    script("sonar-scanner", 'mkdir -p .scannerwork; sleep 60 & echo $! > "$PIDS"; echo $$ >> "$PIDS"; wait');
    const pids = join(tmp, "pids");
    // long enough for a Mac to start a new script (it takes more than 300 ms there); the scanner sleeps far longer
    const lines = await runSonarScan(input({ scanMs: 5000, env: { PATH: `${bin}:${process.env.PATH ?? ""}`, PIDS: pids } }));
    notScanned("the scanner ran too long and was stopped");
    expect(lines.at(-1)).toContain("NOT SCANNED");
    expect(existsSync(join(work, ".scannerwork"))).toBe(false);
    for (const pid of readFileSync(pids, "utf8").split("\n").filter(Boolean).map((p) => Number.parseInt(p, 10))) {
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 3000 });
    }
  });
});

describe("runSonarScan: the findings list", () => {
  const listUrl = (p: number) => `/api/issues/search?componentKeys=scf-repo-1&resolved=false&impactSeverities=BLOCKER,HIGH,MEDIUM,LOW&ps=500&p=${p}`;
  const stale = () => writeFileSync(join(runDir, "sonar-findings.json"), "stale\n");
  const scannedReport = () => {
    expect(read("sonar.md")).toContain("Blocker **1** · High **2**");
    expect(read("sonar.md")).not.toContain("Not scanned");
  };
  beforeEach(() => script("sonar-scanner", GOOD_SCANNER));

  it("writes the list after the report, for the owner only, and only reads", async () => {
    withFindings();
    stale();
    const lines = await runSonarScan(input());
    expect(lines.slice(-2)).toEqual([
      "sonar: findings list — 3 open findings (Blocker 1, High 2, Medium 0, Low 0)",
      "sonar: scanned — 6003 open findings (Blocker 1, High 2, Medium 0, Low 6000, Info 0)",
    ]);
    const list = JSON.parse(read("sonar-findings.json") ?? "") as { taskId: string; findings: { severity: string }[] };
    expect(list.taskId).toBe("T1");
    expect(list.findings.map((f) => f.severity)).toEqual(["Blocker", "High", "High"]);
    expect(statSync(join(runDir, "sonar-findings.json")).mode & 0o777).toBe(0o600);
    expect(fake.requests.every((q) => q.method === "GET")).toBe(true);
    const underIssues = fake.requests.map((q) => q.path.split("?")[0] ?? "").filter((p) => p.startsWith("/api/issues/"));
    expect(new Set(underIssues)).toEqual(new Set(["/api/issues/search"]));
  });

  it("a page that fails writes no list, and the report stays", async () => {
    withFindings();
    stale();
    fake.set(listUrl(1), { status: 500, body: "{}" });
    const lines = await runSonarScan(input());
    expect(lines).toContain("sonar: no findings list — could not be read in full");
    expect(read("sonar-findings.json")).toBeUndefined();
    scannedReport();
  });

  it("a cancel while page 2 hangs: no page 3, no list, and the report stays", async () => {
    withFindings();
    fake.findings.HIGH = { issues: Array.from({ length: 1100 }, () => issue("HIGH")) };
    fake.set(listUrl(2), { hang: true });
    const cancel = new AbortController();
    fake.beforeRequest((path) => {
      if (path === listUrl(2)) cancel.abort();
    });
    // no short call timeout here: only the cancel can end the hanging page
    const lines = await runSonarScan(input({ signal: cancel.signal, call: {} }));
    expect(lines).toContain("sonar: no findings list — the scan was cancelled");
    expect(fake.requests.some((q) => q.path === listUrl(3))).toBe(false);
    expect(read("sonar-findings.json")).toBeUndefined();
    expect(read("sonar.md")).toContain("Blocker **1** · High **1100**");
  });

  it("removes a list of an earlier attempt when the scan fails", async () => {
    script("sonar-scanner", "exit 3");
    stale();
    await runSonarScan(input());
    expect(read("sonar-findings.json")).toBeUndefined();
  });

  it("the tool removes a list of an earlier attempt when it cannot load the scan tool", () => {
    mkdirSync(join(tmp, "x", "tools"), { recursive: true });
    writeFileSync(join(tmp, "x", "package.json"), '{"type":"module"}');
    copyFileSync(resolve("tools/sonar-scan"), join(tmp, "x", "tools", "sonar-scan"));
    stale();
    const r = spawnSync(process.execPath, [join(tmp, "x", "tools", "sonar-scan"), runDir], { encoding: "utf8", timeout: 10_000 });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("the scan tool could not be loaded");
    expect(read("sonar-findings.json")).toBeUndefined();
  });
});

describe("the rule descriptions (#1482)", () => {
  const rulesUrl = "/api/rules/show";
  const asked = () => fake.requests.filter((q) => q.path.startsWith(rulesUrl));
  beforeEach(() => script("sonar-scanner", GOOD_SCANNER));

  it("with rules: writes sonar-rules.json, one plain text per rule, in the order of the fix candidates, with no token", async () => {
    fake.findings.LOW = { issues: [{ ...issue("LOW"), rule: "ts:S9" }] };
    fake.findings.HIGH = { issues: [issue("HIGH")] };
    writeFileSync(join(runDir, "sonar-rules.json"), "stale\n");
    const lines = await runSonarScan(input({ rules: true, scanMs: 30_000 }));
    expect(lines).toContain("sonar: rule descriptions — 2 rules");
    const file = JSON.parse(read("sonar-rules.json") ?? "") as { version: number; rules: Record<string, string> };
    expect(Object.keys(file.rules)).toEqual(["ts:S1", "ts:S9"]);
    expect(file.rules["ts:S1"]).toBe("Rule ts:S1: Why ts:S1 matters & how to fix it.");
    expect(read("sonar-rules.json")).not.toContain(TOKEN);
    expect(statSync(join(runDir, "sonar-rules.json")).mode & 0o777).toBe(0o600);
    expect(asked().every((q) => q.method === "GET")).toBe(true);
  });

  it("without rules: no request to /api/rules/show, and a file of an earlier attempt is removed", async () => {
    withFindings();
    writeFileSync(join(runDir, "sonar-rules.json"), "stale\n");
    await runSonarScan(input({ rules: false, scanMs: 30_000 }));
    await runSonarScan(input({ scanMs: 30_000 }));
    expect(asked()).toHaveLength(0);
    expect(read("sonar-rules.json")).toBeUndefined();
  });

  it("a rule that fails is left out, and the report and the list stay", async () => {
    withFindings();
    fake.set("/api/rules/show?key=ts%3AS1", { status: 500, body: "{}" });
    const lines = await runSonarScan(input({ rules: true, scanMs: 30_000 }));
    expect(lines.join("\n")).toContain("sonar: rule descriptions — 0 rules");
    expect(read("sonar-findings.json")).toBeDefined();
    expect(read("sonar.md")).toContain("Blocker **1**");
  });

  describe("through the steps", () => {
    const run = async (id: string, env: Record<string, string>, vars: Record<string, string> = {}, outputs: [string, string][] = [["verify", `CHECKS: yes\nTESTED: ${SHA}`]]) => {
      vi.unstubAllEnvs();
      for (const [k, v] of Object.entries({ FOUNDRY_SONAR: "on", FOUNDRY_SONAR_URL: fake.base, FOUNDRY_SONAR_PROJECT: "scf-repo-1", FOUNDRY_SONAR_SCANNER: "local", FOUNDRY_SONAR_TOKEN: TOKEN, FOUNDRY_SONAR_POLL_MS: "10", ARGS_FILE: join(tmp, "args"), ...env })) vi.stubEnv(k, v);
      return runShellStepAlone({ flow, stepId: id, workspace: work, runDir, runId: "r-1", fakeTools: bin, outputs, vars: { github_repo: "acme/app", ...vars }, timeoutMs: 30_000 });
    };

    it("sonar_scan reads them only when sonar_fix is yes", async () => {
      withFindings();
      await run("sonar_scan", {}, { sonar_fix: "yes" });
      expect(asked().length).toBeGreaterThan(0);
      expect(JSON.parse(read("sonar-rules.json") ?? "{}")).toMatchObject({ version: 1 });
      fake.reset();
      await run("sonar_scan", {}, { sonar_fix: "no" });
      expect(asked()).toHaveLength(0);
      expect(read("sonar-rules.json")).toBeUndefined();
    });

    it("the real sonar_fix_rescan step scans again and makes no /api/rules/show request", async () => {
      withFindings();
      await run("sonar_fix_rescan", {}, { sonar_fix: "yes" }, [["sonar_fix_tests", `CHECKS: yes\nTESTED: ${SHA}`]]);
      expect(fake.requests.some((q) => q.path.startsWith("/api/issues/search"))).toBe(true);
      expect(asked()).toHaveLength(0);
      expect(existsSync(join(runDir, "sonar-rescan", "sonar-findings.json"))).toBe(true);
      expect(existsSync(join(runDir, "sonar-rescan", "sonar-rules.json"))).toBe(false);
    });
  });
});

describe("runSonarScan: Docker", () => {
  const dockerLog = () => join(tmp, "docker.log");
  const docker = (run: string) => script("docker", `printf '%s\\n' "$*" >> "${dockerLog()}"\ncase "$1" in run) ${run} ;; *) exit 0 ;; esac`);
  const dockerInput = (over: Partial<ScanInput> = {}) => input({ scanner: "docker", env: { PATH: `${bin}:${process.env.PATH ?? ""}` }, ...over });

  it("gets the token's name only, a named container, and the address of this computer", async () => {
    docker('mkdir -p .scannerwork; printf "ceTaskId=T1\\n" > .scannerwork/report-task.txt; echo "$SONAR_TOKEN" > "' + join(tmp, "seen") + '"');
    withFindings();
    await runSonarScan(dockerInput());
    const log = readFileSync(dockerLog(), "utf8");
    expect(log).toContain("-e SONAR_TOKEN ");
    expect(log).not.toContain(TOKEN);
    expect(log).toMatch(/^run --rm --name scf-scan-r-1 /m);
    expect(log).toContain(`SONAR_HOST_URL=http://host.docker.internal:${new URL(fake.base).port}`);
    expect(readFileSync(join(tmp, "seen"), "utf8").trim()).toBe(TOKEN); // the container gets it from the environment
    expect(read("sonar.md")).toContain("open finding");
  });

  it("stops and removes the container when the limit passes", async () => {
    docker("sleep 60");
    await runSonarScan(dockerInput({ scanMs: 300 }));
    expect(read("sonar.md")).toContain("the scanner ran too long and was stopped");
    const log = readFileSync(dockerLog(), "utf8");
    expect(log).toMatch(/^stop -t 5 scf-scan-r-1$/m);
    expect(log).toMatch(/^rm -f scf-scan-r-1$/m);
  });

  it("a cancelled scan stops and removes its container, and says so", async () => {
    const started = join(tmp, "started");
    docker(`touch "${started}"; sleep 60`);
    const cancel = new AbortController();
    const done = runSonarScan(dockerInput({ signal: cancel.signal }));
    await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 10_000 });
    cancel.abort();
    await done;
    expect(read("sonar.md")).toContain("**Not scanned** — the scan was cancelled.");
    const log = readFileSync(dockerLog(), "utf8");
    expect(log).toMatch(/^stop -t 5 scf-scan-r-1$/m);
    expect(log).toMatch(/^rm -f scf-scan-r-1$/m);
  });
});

describe("release_pr with the SonarQube section", () => {
  // One git fixture for the file: release_pr only reads it, so it is made once, not for each case.
  let fixtureRoot = "", fixtureWork = "";
  beforeAll(() => {
    fixtureRoot = mkdtempSync(join(tmpdir(), "sonar-git-"));
    fixtureWork = join(fixtureRoot, "work");
    mkdirSync(fixtureWork);
    const git = (...a: string[]) => spawnSync("git", a, { cwd: fixtureWork, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    git("config", "user.name", "t"); git("config", "user.email", "t@t");
    git("commit", "-q", "--allow-empty", "-m", "start");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("commit", "-q", "--allow-empty", "-m", "Merge #5: a change");
    git("update-ref", "refs/remotes/origin/develop", "HEAD");
  });
  afterAll(() => rmSync(fixtureRoot, { recursive: true, force: true }));

  let log: string;
  beforeEach(() => {
    work = fixtureWork;
    log = join(tmp, "gh.log");
    mkdirSync(join(tmp, "bin2"));
    symlinkSync(resolve("tests/fixtures/fake-gh.sh"), join(tmp, "bin2", "gh"));
    chmodSync(resolve("tests/fixtures/fake-gh.sh"), 0o755);
    writeFileSync(join(runDir, "checks.md"), "checks\n");
  });
  const release = async () => {
    vi.stubEnv("FAKE_GH_LOG", log);
    const r = await runShellStepAlone({ flow, stepId: "release_pr", workspace: work, runDir, runId: "r-1", fakeTools: join(tmp, "bin2"), outputs: [["verify", "CHECKS: yes"]], vars: { github_repo: "acme/app" } });
    return { status: r.exitCode, pr: read("pr.md") ?? "", gh: existsSync(log) ? readFileSync(log, "utf8") : "" };
  };
  const OLD_PR = "Everything merged into `develop` since the last release. Merge this to bring it to `main`.\n\n### Issues\n- #5 a change\n\nCloses #5\n\n<!-- claude-factory run=r-1 release -->\n";

  it("with the scan off, the pull request and the comment have no SonarQube text, and the pull request is the old text", async () => {
    const r = await release();
    expect(r.status).toBe(0);
    expect(r.pr).toBe(OLD_PR);
    expect(r.gh).not.toContain("SonarQube");
    expect(r.gh).toContain("checks");
  });

  it("puts sonar.md above the issues, and after the checks in the comment", async () => {
    writeFileSync(join(runDir, "sonar.on"), "");
    writeFileSync(join(runDir, "sonar.md"), "### SonarQube on `develop`\n\n**1** open finding\n");
    const r = await release();
    expect(r.status).toBe(0);
    expect(r.pr.indexOf("### SonarQube on")).toBeGreaterThan(-1);
    expect(r.pr.indexOf("### SonarQube on")).toBeLessThan(r.pr.indexOf("### Issues"));
    // the comment is the last text the fake gh logged: the checks come first, then the section
    expect(r.gh.lastIndexOf("\nchecks\n")).toBeGreaterThan(-1);
    expect(r.gh.lastIndexOf("\nchecks\n")).toBeLessThan(r.gh.lastIndexOf("### SonarQube on"));
  });

  it("puts the fix part of sonar.md above the issues, and in the comment", async () => {
    writeFileSync(join(runDir, "sonar.on"), "");
    writeFileSync(join(runDir, "sonar.md"), "### SonarQube on `develop`\n\n**1** open finding\n\n<!-- sonar-fix -->\n\n**SonarQube fixes** — not delivered: the fixes conflict with the newest develop.\n");
    const r = await release();
    expect(r.status).toBe(0);
    expect(r.pr.indexOf("**SonarQube fixes** — not delivered: the fixes conflict with the newest develop")).toBeGreaterThan(-1);
    expect(r.pr.indexOf("**SonarQube fixes**")).toBeLessThan(r.pr.indexOf("### Issues"));
    expect(r.gh).toContain("**SonarQube fixes** — not delivered");
  });

  it("says not scanned when the scan was on and left no report", async () => {
    writeFileSync(join(runDir, "sonar.on"), "");
    const r = await release();
    expect(r.pr).toContain("**Not scanned** — the scan did not produce a report.");
    expect(r.pr.indexOf("Not scanned")).toBeLessThan(r.pr.indexOf("### Issues"));
    expect(r.gh).toContain("the scan did not produce a report");
  });
});
