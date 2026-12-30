import { spawn, spawnSync } from "node:child_process";
// The redaction boundary is faked: the placeholder below stands for a secret-like text. Only that text is changed; every other call
// goes to the real function.
vi.mock("../src/fast-scan.js", async (importOriginal) => {
  const m = await importOriginal<typeof import("../src/fast-scan.js")>();
  return { ...m, hideTokens: (s: string) => (s.includes("FAKE-SECRET-PLACEHOLDER") ? "[redacted]" : m.hideTokens(s)) };
});
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { gateResultFromLog, parseAcceptanceRecord } from "../src/release/security-report.js";
import { giveAcceptedFindings, takeGateFiles } from "../src/containers/accepted-files.js";
import { RunRecorder } from "../src/evidence/record.js";
import { EvidenceStream } from "../src/evidence/stream.js";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import {
  ACCEPTANCE_RECORD_RE, acceptanceEntryRecord, acceptanceReason, acceptanceRecord, acceptedFileContent, atOrAbove, blockingFileContent, fitsGateFile, gateCommands,
  gateDecision, gateFingerprint, gateLevel, newFindings, normaliseSnippet, parseAcceptedFile, parseBlockingFile, type GateAcceptance, type GateFinding, type GateLevel,
} from "../src/merge-scan-gate.js";
import { storeAcceptance } from "../src/server/api-security-gate.js";
import { SETTING_TIERS } from "../src/repos/setting-tiers.js";

// The security gate before the merge (#1720): the decisions (units), the generated flow, and the step run alone (step harness) in a
// temporary repository with fake scanners. No server, no agent.
// test-budget: the step cases run the real generated steps with real git worktrees, git commands and a node process per scanner: about
// 1 s a case, 45 s in all, over the 20 s budget. The time is that work, not waiting. The repository is made once for each describe.
const flow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
const fakeScanner = `node ${resolve("tests/fixtures/fake-sarif-scanner.mjs")}`;
const MARKER = "UNSAFE_EVAL_FIXTURE";

const gf = (over: Partial<GateFinding> = {}): GateFinding => ({
  tool: "t", rule: "r1", level: "error", file: "a.ts", line: 3, message: "bad", snippet: "eval(x)", ...over,
});

describe("the decisions", () => {
  it("reads the level: empty is error, case and spaces do not matter, anything else is refused", () => {
    expect([gateLevel(undefined), gateLevel(""), gateLevel(" Warning "), gateLevel("note")]).toEqual(["error", "error", "warning", "note"]);
    expect(gateLevel("high")).toBeUndefined();
  });

  it("orders the levels", () => {
    const all: GateLevel[] = ["error", "warning", "note"];
    const got = all.map((l) => all.map((m) => atOrAbove(l, m)));
    expect(got).toEqual([[true, true, true], [false, true, true], [false, false, true]]);
  });

  it("takes one scanner a line, and keeps all of a list that is too long", () => {
    expect(gateCommands("\n# a comment\n  one  \n\ntwo\n")).toEqual({ commands: ["one", "two"], tooMany: false });
    expect(gateCommands("OFF")).toEqual({ commands: [], tooMany: false });
    const eleven = Array.from({ length: 11 }, (_, i) => `s${i}`).join("\n");
    const r = gateCommands(eleven);
    expect(r.tooMany).toBe(true);
    expect(r.commands).toHaveLength(11);
  });

  it("normalises white space and never cuts", () => {
    expect(normaliseSnippet("  a \t b\n\n c ")).toBe("a b c");
    expect(normaliseSnippet("x".repeat(5000))).toHaveLength(5000);
  });

  it("makes the fingerprint from tool, rule, file and the snippet, not from the line", () => {
    const fp = gateFingerprint;
    expect(fp(gf({ line: 99 }))).toBe(fp(gf()));
    expect(fp(gf({ file: "b.ts" }))).not.toBe(fp(gf()));
    expect(fp(gf({ rule: "r2" }))).not.toBe(fp(gf()));
    expect(fp(gf({ tool: "u" }))).not.toBe(fp(gf()));
    expect(fp(gf({ snippet: "other" }))).not.toBe(fp(gf()));
  });

  it("lets the partial fingerprints win over the snippet and the message", () => {
    const a = gf({ partial: "k=1", snippet: "one", message: "m1" });
    const b = gf({ partial: "k=1", snippet: "two", message: "m2" });
    expect(gateFingerprint(a)).toBe(gateFingerprint(b));
    expect(gateFingerprint(gf({ partial: "k=2" }))).not.toBe(gateFingerprint(a));
  });

  it("uses the message when there is no snippet", () => {
    expect(gateFingerprint(gf({ snippet: "", message: "m1" }))).not.toBe(gateFingerprint(gf({ snippet: "", message: "m2" })));
  });

  it("does not cut the identity: texts that differ only far out differ", () => {
    const long = "x".repeat(1500);
    expect(gateFingerprint(gf({ snippet: `${long}a` }))).not.toBe(gateFingerprint(gf({ snippet: `${long}b` })));
  });

  it("finds the new findings by set membership", () => {
    const old = gf({ snippet: "old" });
    expect(newFindings([old], [gf({ snippet: "old", line: 40 })])).toEqual([]);
    const fresh = [gf({ snippet: "new", line: 1 }), gf({ snippet: "new", line: 2 })];
    expect(newFindings([old], [old, ...fresh])).toEqual(fresh);
    expect(newFindings([], [old])).toEqual([old]);
  });

  const side = (findings: GateFinding[] = [], problems: string[] = []) => ({ findings, problems });
  const decide = (head: GateFinding[], base: GateFinding[], level: GateLevel = "error") =>
    gateDecision({ level, base: side(base), head: side(head), baseCommit: "b".repeat(40), headCommit: "a".repeat(40) });

  it("blocks on a problem even with no findings, and lists the problem", () => {
    const d = gateDecision({ level: "error", base: side(), head: side([], ["security gate: scanner 1 on the head commit aaaaaaa: skipped"]), baseCommit: "b", headCommit: "a" });
    expect(d.block).toBe(true);
    expect(d.lines.join("\n")).toContain("scanner 1 on the head commit");
    expect(d.lines.join("\n")).toContain("no usable result");
  });

  it("passes a new finding below the level and counts it", () => {
    const d = decide([gf({ level: "warning" }), gf({ snippet: "old" })], [gf({ snippet: "old" })]);
    expect(d.block).toBe(false);
    expect(d.lines.join("\n")).toContain("1 new below it, 1 already on the base");
  });

  it("blocks a new finding at the level and lists it with file and line", () => {
    const d = decide([gf({ level: "warning", file: "f.ts", line: 3 })], [], "warning");
    expect(d.block).toBe(true);
    expect(d.blocking).toHaveLength(1);
    expect(d.lines.join("\n")).toMatch(/1\. warning \| t \| r1 \| f\.ts:3 \| bad/);
    expect(d.lines[0]).toContain("base bbbbbbb, head aaaaaaa");
  });
});

describe("accepted findings (#1721)", () => {
  const UUID = "11111111-2222-4333-8444-555555555555";
  const side = (findings: GateFinding[] = [], problems: string[] = []) => ({ findings, problems });
  const decide = (head: GateFinding[], accepted: GateAcceptance[] = [], base: GateFinding[] = [], problems: string[] = []) =>
    gateDecision({ level: "error", base: side(base), head: side(head, problems), baseCommit: "b".repeat(40), headCommit: "a".repeat(40), accepted });
  const accept = (fingerprint: string, over: Partial<GateAcceptance> = {}): GateAcceptance => ({
    fingerprint, commit: "c".repeat(40), by: UUID, at: "2026-01-02T03:04:05.000Z", reason: "checked by hand", ...over,
  });
  const opts = { base: "b".repeat(40), head: "a".repeat(40), level: "error" as const };

  it("passes when every blocking finding is accepted, lists them, and writes them under accepted", () => {
    const f = gf();
    const d = decide([f], [accept(gateFingerprint(f))]);
    expect(d.block).toBe(false);
    expect(d.accepted).toHaveLength(1);
    expect(d.lines[0]).toContain("passed");
    expect(d.lines[0]).toContain("1 accepted");
    expect(d.lines[1]).toBe("security gate: accepted — error | r1 | a.ts:3 (accepted at ccccccc)");
  });

  it("keeps the old pass line when nothing is accepted", () => {
    const d = decide([gf({ snippet: "old" })], [], [gf({ snippet: "old" })]);
    expect(d.lines).toEqual(["security gate: passed — the change adds no finding at level error or above (0 new below it, 1 already on the base)"]);
    expect(d.accepted).toEqual([]);
  });

  it("blocks when one finding is still open, and counts the accepted one", () => {
    const a = gf({ snippet: "one" });
    const b = gf({ snippet: "two", line: 9 });
    const d = decide([a, b], [accept(gateFingerprint(a))]);
    expect(d.block).toBe(true);
    expect(d.lines[0]).toContain("2 finding(s)");
    expect(d.lines[0]).toContain("1 accepted, 1 still open");
    expect(d.lines.join("\n")).toContain("accept each one with a reason");
    expect(d.lines[1]).toContain("a.ts:9");
    expect(d.lines[1]).not.toContain("a.ts:3");
  });

  it("keeps an acceptance when the line moves, and with partial fingerprints when the snippet changes", () => {
    const before = gf({ partial: "k=1", snippet: "one" });
    const fp = gateFingerprint(before);
    expect(decide([gf({ partial: "k=1", snippet: "two", line: 40 })], [accept(fp)]).block).toBe(false);
    expect(decide([gf({ partial: "k=2", snippet: "one" })], [accept(fp)]).block).toBe(true);
  });

  it("blocks again when the snippet changes without partial fingerprints, and when the message changes without a snippet", () => {
    const fp = gateFingerprint(gf());
    expect(decide([gf({ line: 80 })], [accept(fp)]).block).toBe(false);
    expect(decide([gf({ snippet: "other" })], [accept(fp)]).block).toBe(true);
    const bare = gateFingerprint(gf({ snippet: "", message: "m1" }));
    expect(decide([gf({ snippet: "", message: "m1" })], [accept(bare)]).block).toBe(false);
    expect(decide([gf({ snippet: "", message: "m2" })], [accept(bare)]).block).toBe(true);
  });

  it("never lets a scanner problem be accepted", () => {
    const f = gf();
    const d = decide([f], [accept(gateFingerprint(f))], [], ["security gate: scanner 1 on the head commit aaaaaaa: skipped"]);
    expect(d.block).toBe(true);
    expect(d.blocking).toEqual([]);
    expect(d.accepted).toEqual([]);
  });

  it("lists at most 5,000 findings in the file, counts the rest, and says the rest must be fixed", () => {
    const many = Array.from({ length: 5001 }, (_, i) => gf({ snippet: `s${i}`, line: i + 1 }));
    const d = decide(many);
    expect(d.blocking).toHaveLength(5001);
    expect(d.lines.join("\n")).toContain("the other 1 must be fixed");
    const file = parseBlockingFile(blockingFileContent(d, opts));
    expect(file?.findings).toHaveLength(5000);
    expect(file?.more).toBe(1);
  });

  it("round-trips the blocking file, open findings first, without snippet or partial fingerprint", () => {
    const a = gf({ snippet: "one", partial: "k=1", message: "first" });
    const b = gf({ snippet: "two", line: 9, message: "second" });
    const d = decide([a, b], [accept(gateFingerprint(a))]);
    const text = blockingFileContent(d, opts);
    expect(text).not.toContain("snippet");
    expect(text).not.toContain("partial");
    const file = parseBlockingFile(text);
    expect(file).toMatchObject({ version: 1, head: opts.head, base: opts.base, level: "error", more: 0 });
    expect(file?.findings.map((f) => f.message)).toEqual(["second", "first"]);
    expect(parseBlockingFile(text.replace('"version":1', '"version":2'))).toBeUndefined();
    expect(parseBlockingFile("{")).toBeUndefined();
  });

  it("reads a valid acceptance file", () => {
    const list = [accept("1".repeat(64)), accept("2".repeat(64), { reason: "another reason" })];
    expect(parseAcceptedFile(acceptedFileContent(list))).toEqual(list);
    expect(parseAcceptedFile(acceptedFileContent([]))).toEqual([]);
  });

  it.each([
    ["a bad fingerprint", accept("xyz")],
    ["a bad commit", accept("1".repeat(64), { commit: "abc" })],
    ["an account that is not a uuid", accept("1".repeat(64), { by: "ann" })],
    ["a bad time", accept("1".repeat(64), { at: "yesterday" })],
    ["an empty reason", accept("1".repeat(64), { reason: "" })],
    ["a reason with a line break", accept("1".repeat(64), { reason: "a\nb" })],
  ])("rejects the whole file for %s", (_why, bad) => {
    expect(parseAcceptedFile(acceptedFileContent([accept("2".repeat(64)), bad]))).toBeUndefined();
  });

  it("rejects a file with a duplicate, an extra key, or more than 5,000 entries", () => {
    expect(parseAcceptedFile(acceptedFileContent([accept("1".repeat(64)), accept("1".repeat(64))]))).toBeUndefined();
    expect(parseAcceptedFile(JSON.stringify({ version: 1, accepted: [{ ...accept("1".repeat(64)), extra: 1 }] }))).toBeUndefined();
    const many = Array.from({ length: 5001 }, (_, i) => accept(i.toString(16).padStart(64, "0")));
    expect(parseAcceptedFile(acceptedFileContent(many))).toBeUndefined();
    expect(parseAcceptedFile(acceptedFileContent(many.slice(0, 5000)))).toHaveLength(5000);
  });

  it("checks the reason: trimmed, 1 to 500 characters, one line, no hidden characters, no secret", () => {
    expect(acceptanceReason("  fine  ")).toBe("fine");
    expect(acceptanceReason("x".repeat(500))).toHaveLength(500);
    for (const bad of ["", "   ", "x".repeat(501), "a\nb", "a\u202eb", "a\u200bb", "a\u0007b", 5, undefined, "FAKE-SECRET-PLACEHOLDER"]) {
      expect(acceptanceReason(bad), String(bad)).toBeUndefined();
    }
  });

  it("keeps the acceptance file within the size the reader accepts, at the boundary", () => {
    const long = "😀".repeat(500);
    const entries = (n: number) => Array.from({ length: n }, (_, i) => accept(i.toString(16).padStart(64, "0"), { reason: long }));
    expect(fitsGateFile(acceptedFileContent(entries(3000)))).toBe(true);
    expect(fitsGateFile(acceptedFileContent(entries(4000)))).toBe(false);
  });

  it("shortens the blocking list to the size the reader accepts, and counts what is left out", () => {
    const big = Array.from({ length: 5000 }, (_, i) => gf({ file: "😀".repeat(300), snippet: `s${i}`, line: i + 1, message: "😀".repeat(300) }));
    const text = blockingFileContent(decide(big), opts);
    expect(fitsGateFile(text)).toBe(true);
    const file = parseBlockingFile(text);
    expect(file?.more).toBeGreaterThan(0);
    expect((file?.findings.length ?? 0) + (file?.more ?? 0)).toBe(5000);
  });

  it("names a record the server writes for one acceptance, by its content", () => {
    const one = acceptanceEntryRecord(accept("1".repeat(64)));
    expect(one.name).toMatch(ACCEPTANCE_RECORD_RE);
    expect(acceptanceEntryRecord(accept("1".repeat(64)))).toEqual(one);
    expect(acceptanceEntryRecord(accept("2".repeat(64))).name).not.toBe(one.name);
    expect(JSON.parse(one.text)).toMatchObject({ fingerprint: "1".repeat(64), reason: "checked by hand", by: UUID });
  });

  it("names a record by its content", () => {
    const f = gf();
    const d = decide([f], [accept(gateFingerprint(f))]);
    const one = acceptanceRecord({ ...opts, accepted: d.accepted });
    expect(one.name).toMatch(ACCEPTANCE_RECORD_RE);
    expect(acceptanceRecord({ ...opts, accepted: d.accepted })).toEqual(one);
    const other = acceptanceRecord({ ...opts, head: "9".repeat(40), accepted: d.accepted });
    expect(other.name).not.toBe(one.name);
    expect(JSON.parse(one.text)).toMatchObject({ version: 1, accepted: [{ reason: "checked by hand", finding: { rule: "r1" } }] });
  });
});

describe("the generated flow", () => {
  type Loose = { id: string; on_success?: string; routes?: Array<{ if: string; goto: string }>; run?: string; repo_access?: boolean };
  const step = (id: string): Loose => flow.steps.find((s) => s.id === id) as unknown as Loose;
  const goto = (id: string, text: string): string | undefined => step(id).routes?.find((r) => new RegExp(r.if, "m").test(text))?.goto;

  it("has the two settings, both of tier 3", () => {
    expect(flow.vars.merge_gate_cmds).toBe("");
    expect(flow.vars.merge_gate_level).toBe("error");
    expect(flow.var_info?.merge_gate_cmds).toMatchObject({ kind: "list", separator: "line" });
    expect(flow.var_info?.merge_gate_level).toMatchObject({ kind: "choice", choices: ["error", "warning", "note"] });
    expect(SETTING_TIERS["vars.merge_gate_cmds"]?.tier).toBe(3);
    expect(SETTING_TIERS["vars.merge_gate_level"]?.tier).toBe(3);
  });

  it("puts the gate between the push and the merge, for a story and for a hotfix", () => {
    expect(step("push_feature").on_success).toBe("merge_scan_gate");
    expect(goto("push_feature", "HOTFIX: yes")).toBe("merge_scan_gate");
    // the outside approval (#1722) names the commit that is pushed, so it is not asked here: the story goes on to the tests as before
    expect(step("merge_scan_gate").on_success).toBe("pretest_merge");
    expect(goto("merge_scan_gate", "HOTFIX: yes")).toBe("merge_main");
    expect(goto("feature_branch", "FINISHED_BEFORE")).toBe("merge_scan_gate");
  });

  it("scans the merge result on develop after a clean merge, a conflict resolution and the check of it", () => {
    expect(step("merge_develop").on_success).toBe("merged_scan_gate");
    expect(step("finish_merge").on_success).toBe("merged_scan_gate");
    expect(step("check_merge").on_success).toBe("merged_scan_gate");
    expect(step("merged_scan_gate").on_success).toBe("test_develop");
    expect(step("merged_scan_gate").run).toContain("merge-scan-gate.mjs");
  });

  it("scans again after a fix and after a commit made in the merge step", () => {
    expect(step("commit_develop_fix").on_success).toBe("fix_scan_gate");
    expect(step("fix_scan_gate").on_success).toBe("merge_develop");
    expect(goto("merge_develop", "MERGE_CHANGED")).toBe("merge_scan_gate");
  });

  it("asks the outside gate about the merge commit right before push_develop, and the hotfix before push_main", () => {
    expect(step("risky_gate_develop").on_success).toBe("merge_approval_facts");
    expect(goto("merge_approval_facts", "MERGE_APPROVAL: off")).toBe("push_develop");
    expect(step("merge_approval").on_success).toBe("merge_approval_turn");
    expect(step("merge_approval_turn").on_success).toBe("push_develop");
    expect(step("test_main").on_success).toBe("hotfix_approval_facts");
    expect(goto("hotfix_approval_facts", "MERGE_APPROVAL: off")).toBe("push_main");
    expect(step("hotfix_approval").on_success).toBe("push_main");
  });

  it.each(["merge_scan_gate", "fix_scan_gate", "merged_scan_gate"])("%s has no repository access and reads the scanners from the environment only", (id) => {
    expect(step(id).repo_access).toBeUndefined();
    expect(step(id).run).toContain("$FACTORY_VAR_MERGE_GATE_CMDS");
    expect(step(id).run).toContain("merge-scan-gate.mjs");
    expect(step(id).run).not.toContain("{{vars.merge_gate_cmds}}");
  });
});

describe("push_develop pushes only what the gate approved", () => {
  let tmp: string, work: string, runDir: string;
  const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8" });
  const push = async (approved: string | undefined) => {
    if (approved !== undefined) {
      mkdirSync(join(runDir, "merge-gate"), { recursive: true });
      writeFileSync(join(runDir, "merge-gate", "approved"), `${approved}\n`);
    }
    const r = await runShellStepAlone({
      flow, stepId: "push_develop", workspace: work, runDir, runId: "r1",
      vars: { develop_branch: "develop", merge_gate_cmds: "scan-a" },
    });
    return r.output;
  };

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "push-develop-gate-"));
    work = join(tmp, "work"); runDir = join(tmp, "runs", "r1");
    mkdirSync(work, { recursive: true });
    git("init", "-q", "-b", "develop");
    git("config", "user.name", "t");
    git("config", "user.email", "t@example.invalid");
    writeFileSync(join(work, "a.txt"), "a\n");
    git("add", ".");
    git("commit", "-qm", "merge result");
    // origin is a local bare repository: the step fetches and may push, nothing goes over the network
    spawnSync("git", ["init", "-q", "--bare", join(tmp, "origin.git")]);
    git("remote", "add", "origin", join(tmp, "origin.git"));
    git("push", "-q", "origin", "develop");
  });
  beforeEach(() => {
    rmSync(runDir, { recursive: true, force: true });
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "feature-branch"), "develop\n");
    writeFileSync(join(runDir, "develop-tested"), `${git("rev-parse", "HEAD").stdout.trim()}\n`);
  });
  afterAll(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("refuses a merge result the gate did not approve, and says so", async () => {
    const out = await push("0".repeat(40));
    expect(out).toContain("the security gate did not approve this merge result");
    expect(out).toContain("nothing was pushed");
  });

  it("refuses a merge result that was never scanned", async () => {
    const out = await push(undefined);
    expect(out).toContain("the security gate did not approve this merge result");
  });

  it("does not refuse for the gate when the approved commit is the tested one", async () => {
    const out = await push(git("rev-parse", "HEAD").stdout.trim());
    expect(out).not.toContain("the security gate did not approve");
  });
});

describe("the step run alone", () => {
  let tmp: string, work: string, fake: string, runDir: string, c0: string;
  const git = (...a: string[]) => spawnSync("git", a, { cwd: work, encoding: "utf8" });
  const tool = (name: string, body: string) => writeFileSync(join(fake, "bin", name), `#!/bin/sh\necho x >> "$FAKE/${name}.calls"\n${body}\n`, { mode: 0o755 });
  const write = (files: Record<string, string>) => {
    for (const [p, text] of Object.entries(files)) {
      mkdirSync(dirname(join(work, p)), { recursive: true });
      writeFileSync(join(work, p), text);
    }
  };
  // The base is a commit of `target`; the head is a commit on top of it. HEAD stays detached on the head.
  const scenario = (o: { base?: Record<string, string>; head: Record<string, string>; target?: string }) => {
    git("checkout", "-q", "-f", "--detach", c0);
    git("clean", "-qfdx");
    if (o.base) {
      write(o.base);
      git("add", "-A");
      git("commit", "-qm", "base");
    }
    git("update-ref", `refs/remotes/origin/${o.target ?? "develop"}`, "HEAD");
    write(o.head);
    git("add", "-A");
    git("commit", "-qm", "head");
  };
  const calls = (name: string): number => (existsSync(join(fake, `${name}.calls`)) ? readFileSync(join(fake, `${name}.calls`), "utf8").trimEnd().split("\n").length : 0);
  const gate = async (vars: Record<string, string>, env: Record<string, string> = {}) => {
    const r = await runShellStepAlone({
      flow, stepId: "merge_scan_gate", workspace: work, runDir, runId: "r1", fakeTools: join(fake, "bin"), timeoutMs: 60_000, env,
      vars: { develop_branch: "develop", main_branch: "main", merge_gate_level: "error", ...vars },
    });
    return { status: r.exitCode, out: r.output };
  };
  const headSha = () => git("rev-parse", "HEAD").stdout.trim();

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "merge-scan-gate-"));
    work = join(tmp, "work"); fake = join(tmp, "fake"); runDir = join(tmp, "runs", "r1");
    for (const d of [work, join(fake, "bin")]) mkdirSync(d, { recursive: true });
    const sarif = (extra: string) => `{"version":"2.1.0","runs":[{"tool":{"driver":{"name":"fk"}}${extra}}]}`;
    tool("scan-empty", "true");
    tool("scan-broken", "echo '{'");
    // a document with a run that has no tool and a result with nothing in it: the reader fills defaults, the gate does not trust it
    tool("scan-bare", `printf '%s' '{"version":"2.1.0","runs":[{"results":[{}]}]}'`);
    // a level the schema does not know would be read as a warning, which passes the default error level
    tool("scan-bad-level", `printf '%s' '${sarif(',"results":[{"ruleId":"r","level":"invalid","message":{"text":"m"}}]')}'`);
    tool("scan-bad-kind", `printf '%s' '${sarif(',"results":[{"ruleId":"r","kind":"invalid","level":"error","message":{"text":"m"}}]')}'`);
    tool("scan-zero-runs", `printf '%s' '{"version":"2.1.0","runs":[]}'`);
    tool("scan-failed", `printf '%s' '${sarif(',"results":[],"invocations":[{"executionSuccessful":false}]')}'`);
    tool("scan-count", "exit 0");
    tool("scan-hang", "sleep 30");
    tool("scan-long", `node -e 'process.stdout.write(JSON.stringify({version:"2.1.0",runs:[{tool:{driver:{name:"fk"}},results:[{ruleId:"r",level:"error",message:{text:"m"},locations:[{physicalLocation:{artifactLocation:{uri:"n.txt"},region:{startLine:1,snippet:{text:"x".repeat(4100)}}}}]}]}]}))'`);
    // broken (or ending with status 2) only on the base: the base has no head.txt
    tool("scan-base-broken", `[ -f head.txt ] || { echo '{'; exit 0; }\nexec ${fakeScanner}`);
    tool("scan-base-exit2", `[ -f head.txt ] || export FAKE_SARIF_EXIT=2\nexec ${fakeScanner}`);
    vi.stubEnv("FAKE", fake);
    write({ "a.txt": "a\n" });
    git("init", "-q", "-b", "develop");
    git("config", "user.name", "t");
    git("config", "user.email", "t@example.invalid");
    git("add", ".");
    git("commit", "-qm", "start");
    c0 = headSha();
  });
  beforeEach(() => {
    rmSync(runDir, { recursive: true, force: true });
    mkdirSync(runDir, { recursive: true });
    rmSync(join(fake, "scan-count.calls"), { force: true });
    git("update-ref", "-d", "refs/remotes/origin/main");
  });
  afterEach(() => {
    git("worktree", "prune");
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("is off with no scanner, and says so", async () => {
    scenario({ head: { "n.txt": `${MARKER}\n` } });
    const r = await gate({ merge_gate_cmds: "" });
    expect(r.status).toBe(0);
    expect(r.out).toContain("security gate: off");
  });

  it("blocks a finding the head adds, with file, line, rule and message", async () => {
    scenario({ head: { "n.txt": `${MARKER}\n` } });
    const r = await gate({ merge_gate_cmds: fakeScanner });
    expect(r.status).toBe(1);
    expect(r.out).toContain("fixture/unsafe-eval");
    expect(r.out).toContain("n.txt:1");
    expect(r.out).toContain("eval of unchecked input");
    expect(r.out).toContain("MERGE_GATE: blocked");
    expect(existsSync(join(runDir, "merge-gate", "approved"))).toBe(false);
  });

  it("writes the blocking findings, and lets a pass with an acceptance go on, with a record (#1721)", async () => {
    scenario({ head: { "n.txt": `${MARKER}\n` } });
    const blocked = await gate({ merge_gate_cmds: fakeScanner });
    expect(blocked.status).toBe(1);
    const listed = JSON.parse(readFileSync(join(runDir, "merge-gate", "blocking.json"), "utf8")) as { head: string; findings: { fingerprint: string; file: string; line: number }[] };
    expect(listed.head).toBe(headSha());
    expect(listed.findings).toHaveLength(1);
    expect(listed.findings[0]).toMatchObject({ file: "n.txt", line: 1 });
    // the server writes this file; here the test does
    const accepted = [{ fingerprint: listed.findings[0]!.fingerprint, commit: headSha(), by: "11111111-2222-4333-8444-555555555555", at: "2026-01-02T03:04:05.000Z", reason: "checked by hand" }];
    mkdirSync(join(runDir, "logs"), { recursive: true });
    writeFileSync(join(runDir, "logs", "security-accepted.json"), JSON.stringify({ version: 1, accepted }));
    const passed = await gate({ merge_gate_cmds: fakeScanner });
    expect(passed.status).toBe(0);
    expect(passed.out).toContain("accepted — error | fixture/unsafe-eval | n.txt:1");
    expect(readFileSync(join(runDir, "merge-gate", "approved"), "utf8").trim()).toBe(headSha());
    expect(existsSync(join(runDir, "merge-gate", "blocking.json"))).toBe(false);
    const records = readdirSync(join(runDir, "merge-gate")).filter((n) => ACCEPTANCE_RECORD_RE.test(n));
    expect(records).toHaveLength(1);
    // the security report of a release reads the scanned commit and the pass from this output and record (#1725)
    const read = gateResultFromLog(passed.out);
    expect(read).toMatchObject({ result: "passed", head: headSha(), accepted: 1 });
    expect(parseAcceptanceRecord(readFileSync(join(runDir, "merge-gate", records[0]!), "utf8"))?.pass).toEqual({ head: read.head, base: read.base, level: "error", count: 1 });
    // a broken file: no acceptance counts, the gate blocks again, and the record stays as it was
    writeFileSync(join(runDir, "logs", "security-accepted.json"), "{");
    const broken = await gate({ merge_gate_cmds: fakeScanner });
    expect(broken.status).toBe(1);
    expect(broken.out).toContain("cannot be read; none counts");
    expect(readdirSync(join(runDir, "merge-gate")).filter((n) => ACCEPTANCE_RECORD_RE.test(n))).toEqual(records);
    // In a run container the step's environment names the server's read-only copy, and only that path counts. A valid-looking file that
    // a step wrote into the run folder (here: the same file as above) is not read, so it cannot let the gate pass.
    const doc = JSON.stringify({ version: 1, accepted });
    writeFileSync(join(runDir, "logs", "security-accepted.json"), doc);
    const forged = await gate({ merge_gate_cmds: fakeScanner }, { FACTORY_SECURITY_ACCEPTED_FILE: join(tmp, "no-such-copy.json") });
    expect(forged.status).toBe(1);
    expect(existsSync(join(runDir, "merge-gate", "approved"))).toBe(false);
    const copy = join(tmp, "server-copy.json");
    writeFileSync(copy, doc);
    const fromCopy = await gate({ merge_gate_cmds: fakeScanner }, { FACTORY_SECURITY_ACCEPTED_FILE: copy });
    expect(fromCopy.status).toBe(0);
    // an empty name is a file that is not there: none counts
    const empty = await gate({ merge_gate_cmds: fakeScanner }, { FACTORY_SECURITY_ACCEPTED_FILE: "" });
    expect(empty.status).toBe(1);
  });

  it("takes the gate's files out of a container's folder, through an acceptance and a resumed gate, into the evidence (#1721)", async () => {
    scenario({ head: { "n.txt": `${MARKER}\n` } });
    // the container's run folder is <run>/files; the server's is <run>
    const box = join(runDir, "files");
    mkdirSync(box, { recursive: true });
    const requestsDir = join(runDir, "container", "requests");
    mkdirSync(requestsDir, { recursive: true });
    const inBox = (env: Record<string, string>, cmds = fakeScanner) => runShellStepAlone({
      flow, stepId: "merge_scan_gate", workspace: work, runDir: box, runId: "r1", fakeTools: join(fake, "bin"), timeoutMs: 60_000, env,
      vars: { develop_branch: "develop", main_branch: "main", merge_gate_level: "error", merge_gate_cmds: cmds },
    });
    const copy = join(requestsDir, "security", "accepted.json");

    // 1. the gate blocks inside the container: its list is in the container's folder only, until the step is taken
    expect((await inBox({ FACTORY_SECURITY_ACCEPTED_FILE: copy })).exitCode).toBe(1);
    expect(existsSync(join(runDir, "merge-gate", "blocking.json"))).toBe(false);
    takeGateFiles(runDir);
    const blocked = readFileSync(join(runDir, "merge-gate", "blocking.json"), "utf8");
    const listed = parseBlockingFile(blocked);
    expect(listed?.findings).toHaveLength(1);

    // 2. the API stores an acceptance (its own function, as the route calls it) and the server gives its copy to the next step
    const entry = storeAcceptance(runDir, { fingerprint: listed!.findings[0]!.fingerprint, commit: listed!.head, reason: "checked by hand" }, "11111111-2222-4333-8444-555555555555");
    const serverRecord = acceptanceEntryRecord(entry);
    expect(existsSync(join(runDir, "logs", serverRecord.name))).toBe(true);
    giveAcceptedFindings({ runDir, requestsDir });
    expect(readFileSync(copy, "utf8")).toBe(acceptedFileContent([entry]));

    // 3. the resumed gate passes. The server's folder cannot be written when the step is taken: the take fails, the container keeps its
    // files and the untaken ones are kept on the server; when the folder works again the take brings them and removes the list
    expect((await inBox({ FACTORY_SECURITY_ACCEPTED_FILE: copy })).exitCode).toBe(0);
    const aside = join(runDir, "merge-gate-aside");
    renameSync(join(runDir, "merge-gate"), aside);
    writeFileSync(join(runDir, "merge-gate"), "in the way");
    expect(() => takeGateFiles(runDir)).toThrow();
    expect(existsSync(join(box, "merge-gate", "approved"))).toBe(true);
    // the approval is never kept in pending; the record of the step is
    expect(readdirSync(join(runDir, "pending-gate"))).toEqual([expect.stringMatching(ACCEPTANCE_RECORD_RE)]);
    rmSync(join(runDir, "merge-gate"));
    renameSync(aside, join(runDir, "merge-gate"));
    takeGateFiles(runDir);
    expect(existsSync(join(runDir, "pending-gate"))).toBe(false);
    expect(existsSync(join(runDir, "merge-gate", "blocking.json"))).toBe(false);
    const records = readdirSync(join(runDir, "merge-gate")).filter((n) => ACCEPTANCE_RECORD_RE.test(n));
    expect(records).toHaveLength(1);

    // 4. a record a step wrote itself (right name, an acceptance the server never stored) is not brought
    const forged = `${JSON.stringify({ version: 1, accepted: [{ ...entry, reason: "forged", finding: {} }] })}\n`;
    writeFileSync(join(box, "merge-gate", `acceptance-${createHash("sha256").update(forged).digest("hex").slice(0, 16)}.json`), forged);
    takeGateFiles(runDir);
    expect(readdirSync(join(runDir, "merge-gate")).filter((n) => ACCEPTANCE_RECORD_RE.test(n))).toEqual(records);

    // 5. the evidence of the gate step names the record that was brought and the record of the API; a record of an accept whose list
    // write never happened (no entry in the list) is not named
    const orphan = acceptanceEntryRecord({ ...entry, fingerprint: "9".repeat(64), at: "2026-01-02T03:04:06.000Z" });
    writeFileSync(join(runDir, "logs", orphan.name), orphan.text);
    const recorder = new RunRecorder(new EvidenceStream(runDir, "r1", () => {}), runDir);
    recorder.stepEnded({ id: "merge_scan_gate", type: "shell", visit: 1, ok: true, output: "", startedAt: "2026-01-31T12:00:00.000Z", durationMs: 5, logFile: join(runDir, "logs", "001-gate.log") });
    const evidence = readFileSync(join(runDir, "evidence.jsonl"), "utf8");
    expect(evidence).toContain(`merge-gate/${records[0]}`);
    expect(evidence).toContain(`logs/${serverRecord.name}`);
    expect(evidence).not.toContain(orphan.name);

    // 6. the gate blocks again and the take fails; a rerun whose scan fails before it writes its list cannot erase the pending one
    // the container holds the list the gate wrote in step 1 (the same run as above, so it is not run again here)
    const blockingText = blocked;
    writeFileSync(join(box, "merge-gate", "blocking.json"), blockingText);
    renameSync(join(runDir, "merge-gate"), aside);
    writeFileSync(join(runDir, "merge-gate"), "in the way");
    expect(() => takeGateFiles(runDir)).toThrow();
    expect((await inBox({ FACTORY_SECURITY_ACCEPTED_FILE: copy }, "scan-empty")).exitCode).toBe(1);
    expect(existsSync(join(box, "merge-gate", "blocking.json"))).toBe(false);
    rmSync(join(runDir, "merge-gate"));
    renameSync(aside, join(runDir, "merge-gate"));
    takeGateFiles(runDir);
    expect(readFileSync(join(runDir, "merge-gate", "blocking.json"), "utf8")).toBe(blockingText);
    expect(existsSync(join(runDir, "pending-gate"))).toBe(false);
  });

  it("blocks both copies of a new finding", async () => {
    scenario({ head: { "n.txt": `${MARKER}\nx\n${MARKER}\n` } });
    const r = await gate({ merge_gate_cmds: fakeScanner });
    expect(r.status).toBe(1);
    expect(r.out).toContain("adds 2 finding(s)");
  });

  it("passes a finding that is already on the base, also when it moved", async () => {
    scenario({ base: { "n.txt": `${MARKER}\n` }, head: { "n.txt": `a\nb\n${MARKER}\n` } });
    const r = await gate({ merge_gate_cmds: fakeScanner });
    expect(r.status).toBe(0);
    expect(r.out).toContain("1 already on the base");
    expect(readFileSync(join(runDir, "merge-gate", "approved"), "utf8").trim()).toBe(headSha());
  });

  it("lets a new finding below the level pass, and blocks it at that level", async () => {
    scenario({ head: { "n.txt": `${MARKER}\n` } });
    const cmd = `FAKE_SARIF_LEVEL=warning ${fakeScanner}`;
    const pass = await gate({ merge_gate_cmds: cmd });
    expect(pass.status).toBe(0);
    expect(pass.out).toContain("1 new below it");
    const block = await gate({ merge_gate_cmds: cmd, merge_gate_level: "warning" });
    expect(block.status).toBe(1);
    expect(block.out).toContain("warning");
  });

  it("blocks a level that is not one", async () => {
    scenario({ head: { "n.txt": "x\n" } });
    const r = await gate({ merge_gate_cmds: fakeScanner, merge_gate_level: "high" });
    expect(r.status).toBe(1);
    expect(r.out).toContain("is not error, warning or note");
  });

  it.each([
    ["prints nothing", "scan-empty"],
    ["prints broken SARIF", "scan-broken"],
    ["prints no run", "scan-zero-runs"],
    ["prints a result with no tool, rule or message", "scan-bare"],
    ["prints a level the schema does not know", "scan-bad-level"],
    ["prints a kind the schema does not know", "scan-bad-kind"],
    ["says its run failed", "scan-failed"],
  ])("blocks a scanner that %s", async (_why, cmd) => {
    scenario({ head: { "n.txt": "x\n" } });
    const r = await gate({ merge_gate_cmds: cmd });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/scanner 1 on the head commit/);
    expect(r.out).toContain("MERGE_GATE: blocked");
  });

  it("does not trust a valid SARIF with an exit status other than 0 or 1", async () => {
    scenario({ head: { "n.txt": "x\n" } });
    const r = await gate({ merge_gate_cmds: `FAKE_SARIF_EXIT=2 ${fakeScanner}` });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/scanner 1 on the head commit .*ended abnormally \(exit 2\)/);
  });

  it.each([["a scanner that cannot read the base", "scan-base-broken"], ["a scanner that ends with status 2 on the base", "scan-base-exit2"]])("blocks %s", async (_why, cmd) => {
    scenario({ head: { "head.txt": "x\n" } });
    const r = await gate({ merge_gate_cmds: cmd });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/scanner 1 on the base commit/);
    expect(r.out).not.toMatch(/scanner 1 on the head commit/);
  });

  it("scans the merge result on develop too: a finding a conflict resolution adds blocks it", async () => {
    scenario({ head: { "n.txt": `${MARKER}\n` } });
    const r = await runShellStepAlone({
      flow, stepId: "merged_scan_gate", workspace: work, runDir, runId: "r1", fakeTools: join(fake, "bin"), timeoutMs: 60_000,
      vars: { develop_branch: "develop", main_branch: "main", merge_gate_level: "error", merge_gate_cmds: fakeScanner },
    });
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("n.txt:1");
    expect(r.output).toContain("MERGE_GATE: blocked");
  });

  it("blocks eleven scanners and runs none", async () => {
    scenario({ head: { "n.txt": "x\n" } });
    const r = await gate({ merge_gate_cmds: Array.from({ length: 11 }, () => "scan-count").join("\n") });
    expect(r.status).toBe(1);
    expect(r.out).toContain("at most 10");
    expect(calls("scan-count")).toBe(0);
  });

  it("blocks when two findings differ only past the text limit", async () => {
    scenario({ head: { "n.txt": "x\n" } });
    const r = await gate({ merge_gate_cmds: "scan-long" });
    expect(r.status).toBe(1);
    expect(r.out).toContain("longer than the gate's limit");
  });

  it("stops a scanner at the time limit and gives no verdict", async () => {
    scenario({ head: { "n.txt": "x\n" } });
    const r = await gate({ merge_gate_cmds: "scan-hang" }, { FACTORY_SCAN_TOTAL_MS: "400" });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/deadline|no time left/);
  });

  it("blocks when the base commit cannot be found", async () => {
    scenario({ head: { "n.txt": "x\n" } });
    git("update-ref", "-d", "refs/remotes/origin/develop");
    const r = await gate({ merge_gate_cmds: fakeScanner });
    expect(r.status).toBe(1);
    expect(r.out).toContain("base commit cannot be found");
  });

  it("judges a hotfix against main, and says HOTFIX: yes when it passes", async () => {
    git("checkout", "-q", "-f", "--detach", c0);
    git("clean", "-qfdx");
    git("update-ref", "refs/remotes/origin/develop", c0);
    scenario({ base: { "m.txt": `${MARKER}\n` }, head: { "n.txt": "x\n" }, target: "main" });
    writeFileSync(join(runDir, "hotfix"), "");
    const r = await gate({ merge_gate_cmds: fakeScanner });
    expect(r.status).toBe(0);
    expect(r.out).toContain("HOTFIX: yes");
    expect(r.out).toContain("1 already on the base");
    // the same commits as a story are judged against develop, where m.txt is new
    rmSync(join(runDir, "hotfix"));
    const story = await gate({ merge_gate_cmds: fakeScanner });
    expect(story.status).toBe(1);
    expect(story.out).toContain("m.txt:1");
  });

  it("leaves the workspace and the worktree list as they were", async () => {
    scenario({ head: { "n.txt": `${MARKER}\n` } });
    const before = headSha();
    await gate({ merge_gate_cmds: fakeScanner });
    scenario({ head: { "n.txt": "x\n" } });
    const after = headSha();
    const ok = await gate({ merge_gate_cmds: fakeScanner });
    expect(ok.status).toBe(0);
    expect(readFileSync(join(runDir, "merge-gate", "approved"), "utf8").trim()).toBe(after);
    expect(before).not.toBe(after);
    expect(headSha()).toBe(after);
    expect(git("status", "--porcelain").stdout).toBe("");
    expect(git("worktree", "list", "--porcelain").stdout.split("\n").filter((l) => l.startsWith("worktree "))).toHaveLength(1);
  });

  it("stops the scanner's own children and removes its worktrees when it is stopped during a scan", async () => {
    scenario({ head: { "n.txt": "x\n" } });
    const pidFile = join(tmp, "scanner-child.pid");
    let childPid = 0;
    // the scanner starts a child that outlives its shell: only the group kill stops it
    const cmd = 'sleep 30 & echo $! > "$GATE_PIDFILE"; wait';
    const child = spawn("node", [resolve("tools/merge-scan-gate.mjs"), runDir, "develop"], {
      cwd: work,
      env: { ...process.env, PATH: [join(fake, "bin"), process.env.PATH].join(delimiter), FACTORY_VAR_MERGE_GATE_CMDS: cmd, FACTORY_VAR_MERGE_GATE_LEVEL: "error", GATE_PIDFILE: pidFile },
      stdio: ["ignore", "pipe", "ignore"],
    });
    const closed = new Promise<void>((done) => child.once("close", () => done()));
    try {
      await new Promise<void>((done, fail) => {
        let text = "";
        child.stdout.on("data", (b: Buffer) => {
          text += b.toString();
          if (text.includes("security gate: $")) done();
        });
        void closed.then(() => fail(new Error("the gate ended before the scan started")));
      });
      expect(git("worktree", "list", "--porcelain").stdout.split("\n").filter((l) => l.startsWith("worktree "))).toHaveLength(2);
      // wait for the event: the scanner has written the pid of its child
      const deadline = Date.now() + 10_000;
      while (!existsSync(pidFile) || readFileSync(pidFile, "utf8").trim() === "") {
        if (Date.now() > deadline) throw new Error("the scanner did not start its child");
        await new Promise((r) => setTimeout(r, 20));
      }
      childPid = Number(readFileSync(pidFile, "utf8").trim());
      child.kill("SIGTERM");
      await closed;
    } finally {
      child.kill("SIGKILL");
    }
    expect(git("worktree", "list", "--porcelain").stdout.split("\n").filter((l) => l.startsWith("worktree "))).toHaveLength(1);
    // the child is gone too (a zombie still answers signal 0, so wait until it is reaped)
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const until = Date.now() + 10_000;
    while (alive(childPid) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    expect(alive(childPid)).toBe(false);
  });
});
