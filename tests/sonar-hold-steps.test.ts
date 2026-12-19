import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { holdInputContent, keyHash, parseRecordOut, type SonarScanRecord } from "../src/sonar-hold.js";

// The steps of release-daily around the release hold (#1536), each alone. The tool runs on a small real git repository:
// one commit on origin/main and one more on develop.
const flow = parseFlow(readFileSync(resolve("flows/release-daily.yaml"), "utf8"));

let root: string, work: string, onMain: string, onDevelop: string;
let runDir: string, bin: string;
let cases = 0;
const git = (...args: string[]) => execFileSync("git", ["-C", work, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "sonar-hold-"));
  work = join(root, "work");
  mkdirSync(work);
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "released");
  onMain = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", onMain);
  git("commit", "-q", "--allow-empty", "-m", "Resolve #1: more");
  onDevelop = git("rev-parse", "HEAD");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  runDir = join(root, `run-${++cases}`);
  bin = join(root, `bin-${cases}`);
  mkdirSync(runDir);
  mkdirSync(bin);
});

const write = (name: string, content: string) => writeFileSync(join(runDir, name), content);
const read = (name: string) => (existsSync(join(runDir, name)) ? readFileSync(join(runDir, name), "utf8") : undefined);
const finding = (key: string, severity: string) => ({ key, severity, rule: "ts:S1", path: "p:src/a.ts", line: 2, message: `finding ${key}` });
const findings = (list: ReturnType<typeof finding>[], commit = onDevelop) => JSON.stringify({ version: 1, commit, findings: list });
const record = (commit: string, day: number, ...keys: string[]): SonarScanRecord => ({ commit, at: `2026-01-0${day}T00:00:00.000Z`, keys: keys.map(keyHash) });

interface Setup {
  hold?: boolean;
  records?: SonarScanRecord[];
  list?: string;
}
const setup = ({ hold = true, records, list }: Setup = {}) => {
  write("sonar.on", "");
  write("sonar-records-in.json", holdInputContent(hold, records ?? [record(onMain, 1, "H1")]));
  const content = list ?? findings([finding("H1", "High"), finding("H2", "High")]);
  if (content) write("sonar-findings.json", content);
};
const run = (stepId: string, outputs: Array<[string, string]> = [], vars: Record<string, string> = {}) =>
  runShellStepAlone({ flow, stepId, workspace: work, runDir, fakeTools: bin, vars: { github_repo: "acme/app", ...vars }, outputs: [["verify", `CHECKS: yes\nTESTED: ${onDevelop}`], ...outputs], timeoutMs: 20_000 });
const hold = async () => (await run("sonar_draft")).output;

describe("the step sonar_draft", () => {
  it("holds on a High that was not open at the scan of the released commit, and keeps the record", async () => {
    setup();
    expect(await hold()).toContain("SONAR HOLD: held — 1 new Blocker or High findings");
    expect(read("sonar-hold.md")).toContain("finding H2");
    expect(read("sonar-hold.md")).not.toContain("finding H1");
    expect(parseRecordOut(read("sonar-record.json") ?? "")).toEqual({ commit: onDevelop, keys: [keyHash("H1"), keyHash("H2")], base: onMain });
  });

  it("changes nothing with the switch off, but still leaves a record", async () => {
    setup({ hold: false });
    expect(await hold()).toContain("SONAR HOLD: off");
    expect(read("sonar-hold.md")).toBeUndefined();
    expect(read("sonar-record.json")).toBeDefined();
  });

  it("does not hold on old findings, or without an earlier record", async () => {
    setup({ records: [record(onMain, 1, "H1", "H2")] });
    expect(await hold()).toContain("SONAR HOLD: not held — no new");
    setup({ records: [] });
    expect(await hold()).toContain("SONAR HOLD: not held — no earlier record");
    expect(read("sonar-record.json")).toBeDefined();
  });

  it("ignores a newer record of a commit that never reached main", async () => {
    setup({ records: [record(onMain, 1, "H1"), record(onDevelop, 2, "H1", "H2")] });
    expect(await hold()).toContain("SONAR HOLD: held — 1");
  });

  it("does not hold after a failed scan, or on findings of another commit", async () => {
    for (const list of ["", findings([finding("H2", "High")], onMain)]) {
      setup({ list });
      expect(await hold()).toContain("SONAR HOLD: not held — not checked");
      expect(read("sonar-hold.md")).toContain("not checked");
      expect(read("sonar-record.json")).toBeUndefined();
    }
  });

  it("after a delivery, looks at the scan of the delivered develop only", async () => {
    // the first scan is clean; develop gained a High while the fixes were delivered
    setup({ list: findings([finding("H1", "High")]) });
    write("sonar-delivered", "");
    mkdirSync(join(runDir, "sonar-hold-scan"));
    write("sonar-hold-scan/sonar-findings.json", findings([finding("H3", "High")]));
    expect(await hold()).toContain("SONAR HOLD: held — 1");
    expect(read("sonar-hold.md")).toContain("finding H3");
  });

  it("is off without SonarQube, and says so when it got no input", async () => {
    expect(await hold()).toContain("SONAR HOLD: off");
    write("sonar.on", "");
    expect(await hold()).toContain("SONAR HOLD: not checked");
    expect(read("sonar-hold.md")).toBeUndefined();
  });
});

describe("the baseline and the failed post-delivery scan", () => {
  it("keeps no record when the commits of main cannot be checked, so the protected baseline is not dropped", async () => {
    // a missing main branch makes git fail (not "not an ancestor"): as after five unmerged scans, the baseline is never reached
    setup({ records: [record(onMain, 1, "H1"), record(onDevelop, 2), record(onDevelop, 3), record(onDevelop, 4), record(onDevelop, 5), record(onDevelop, 6)] });
    const r = await run("sonar_draft", [], { main_branch: "no-such-branch" });
    expect(r.output).toContain("SONAR HOLD: not held — not checked: the commits of no-such-branch could not be checked");
    expect(r.output).toContain("sonar: no scan record — the commits of no-such-branch could not be checked");
    expect(read("sonar-record.json")).toBeUndefined();
  });

  it("says why the post-delivery scan left no list, from its own report", async () => {
    setup({ list: "" });
    write("sonar-delivered", "");
    mkdirSync(join(runDir, "sonar-hold-scan"));
    write("sonar-hold-scan/sonar.md", "### SonarQube on `develop`\n\n**Not scanned** — the scanner failed (exit code 1).\n");
    const r = await hold();
    expect(r).toContain("SONAR HOLD: not held — not checked: the scan of the delivered develop did not finish: the scanner failed (exit code 1)");
    expect(read("sonar-hold.md")).toContain("the scanner failed (exit code 1)");
    expect(read("sonar-record.json")).toBeUndefined();
  });
});

describe("the steps that act on it", () => {
  const HELD = "SONAR HOLD: held — 1 new Blocker or High findings";
  const SECTION = "#### Held as a draft: new serious SonarQube findings";
  /** The steps call their tools as `node $FACTORY_TOOLS/…`, so `node` is faked: it records its arguments. */
  const fakeNode = () => {
    writeFileSync(join(bin, "node"), [
      "#!/bin/sh",
      `case "$1" in -e) exec '${process.execPath}' "$@" ;; esac`,
      `echo "$*" >> '${join(runDir, "calls")}'`,
      // pr-list shows PR 7 as a draft once a `pr-ready 7 --undo` was called, and nothing before
      `drafted() { grep -q -- --undo '${join(runDir, "calls")}' && echo '[{"number":7,"isDraft":true}]' || echo '[]'; }`,
      'case "$2" in pr-list) drafted ;; pr-open) echo "https://github.com/acme/app/pull/7" ;; pr-comment) cat > /dev/null ;; esac',
    ].join("\n"));
    chmodSync(join(bin, "node"), 0o755);
    write("checks.md", "checks\n");
    write("sonar.on", "");
    write("sonar.md", "### SonarQube on `develop`\n");
  };
  const releasePr = async (output: string) => {
    fakeNode();
    return run("release_pr", [["sonar_draft", output]]);
  };

  it("release_pr opens a held release as a draft, with the section in the body", async () => {
    write("sonar-hold.md", `${SECTION}\n`);
    const r = await releasePr(HELD);
    expect(r.output).toContain("DRAFT: yes");
    expect(read("calls")).toMatch(/pr-open .*--draft/);
    expect(read("pr.md")).toContain(SECTION);
  });

  it("release_pr is as before when nothing is held", async () => {
    const r = await releasePr("SONAR HOLD: off — the switch is off for this repository");
    expect(r.output).not.toContain("DRAFT:");
    expect(read("calls")).not.toContain("--draft");
    expect(read("pr.md")).not.toContain("Held");
  });

  it("handoff keeps a held release a draft, and marks it ready otherwise", async () => {
    fakeNode();
    const pr: [string, string] = ["release_pr", "PR: 7\nTITLE: Release"];
    const kept = await run("handoff", [pr, ["sonar_draft", HELD]]);
    expect(kept.output).toContain("PR #7 is a draft");
    expect(read("calls")).toContain("pr-ready 7 --undo");
    const ready = await run("handoff", [pr, ["sonar_draft","SONAR HOLD: not held — no new Blocker or High finding"]]);
    expect(ready.output).toContain("ready to merge");
  });

  it("final_ask of a local project shows the list", async () => {
    write("sonar-hold.md", "#### New serious SonarQube findings\n- **High** x\n");
    git("update-ref", "refs/remotes/origin/develop", onDevelop);
    const r = await run("final_ask", [], { github_repo: "local:app" });
    expect(r.output).toContain("New serious SonarQube findings");
  });
});
