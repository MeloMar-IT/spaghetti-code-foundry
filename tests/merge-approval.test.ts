import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { giveMergeApproval } from "../src/containers/accepted-files.js";
import {
  ANSWER_DIR,
  ANSWER_RECORD_RE,
  APPROVED_FILE,
  approveExactCommit,
  CHANGE_FILE,
  CHANGE_FILE_MAX,
  changeFactsContent,
  numstatTotals,
  prepareExactCommit,
  readApprovedCommit,
  readChangeFacts,
  recordApprovalOutcome,
  securityGateFact,
  verifyChange,
} from "../src/merge-approval.js";
import type { OutsideChange } from "../src/plugins/outside-gates.js";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const CHANGE: OutsideChange = { commit: SHA, base: "c".repeat(40), files: 2, added: 5, removed: 1, gates: [{ name: "security-gate", state: "off", accepted: 0 }] };
const AT = "2026-12-26T00:00:00.000Z";
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "merge-approval-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const records = () => (existsSync(join(dir, ANSWER_DIR)) ? readdirSync(join(dir, ANSWER_DIR)) : []);
const input = { step: "merge_approval", gate: "sec-board", commit: SHA, at: AT };

describe("numstatTotals", () => {
  it("adds files and lines; a binary file is a file with no lines", () => {
    expect(numstatTotals("3\t1\ta.ts\n10\t0\tb.ts\n-\t-\timg.png\n")).toEqual({ files: 3, added: 13, removed: 1 });
  });
  it("empty and garbage give nothing", () => {
    expect(numstatTotals("")).toEqual({ files: 0, added: 0, removed: 0 });
    expect(numstatTotals("garbage\nx\ty\tz\n\t\t")).toEqual({ files: 0, added: 0, removed: 0 });
  });
});

describe("securityGateFact", () => {
  const rec = (head: string, ...findings: Record<string, unknown>[]) => ({ head, accepted: findings.map((finding) => ({ finding })) });
  it("off: one entry that says so", () => {
    expect(securityGateFact({ on: false, head: SHA, acceptanceRecords: [] })).toEqual({ gates: [{ name: "security-gate", state: "off", accepted: 0 }] });
  });
  it("on and not passed for this commit: a problem", () => {
    const r = securityGateFact({ on: true, approvedHead: OTHER, head: SHA, acceptanceRecords: [] });
    expect(r).toEqual({ problem: `the security gate has not passed commit ${SHA.slice(0, 12)}` });
    expect(securityGateFact({ on: true, head: SHA, acceptanceRecords: [] })).toHaveProperty("problem");
  });
  it("on and passed with nothing accepted", () => {
    expect(securityGateFact({ on: true, approvedHead: SHA, head: SHA, acceptanceRecords: [] })).toEqual({ gates: [{ name: "security-gate", state: "passed", accepted: 0 }] });
  });
  it("lists the accepted findings of this commit only: rule, level and key, no path", () => {
    const r = securityGateFact({
      on: true,
      approvedHead: SHA,
      head: SHA,
      acceptanceRecords: [
        rec(SHA, { rule: "js.eval", level: "error", fingerprint: "fp1", path: "src/a.ts" }, { rule: "js.xss", level: "warning", fingerprint: "fp2" }),
        rec(OTHER, { rule: "js.other", level: "error", fingerprint: "fp3" }),
      ],
    });
    expect(r).toEqual({
      gates: [
        { name: "security-gate", state: "passed", accepted: 1, rule: "js.eval", severity: "error", key: "fp1" },
        { name: "security-gate", state: "passed", accepted: 1, rule: "js.xss", severity: "warning", key: "fp2" },
      ],
    });
    expect(JSON.stringify(r)).not.toContain("src/a.ts");
  });
  const facts = (...acceptanceRecords: unknown[]) => securityGateFact({ on: true, approvedHead: SHA, head: SHA, acceptanceRecords });
  it("10 accepted findings are sent; 11 stop the approval, they are never cut", () => {
    const list = (n: number) => Array.from({ length: n }, (_, i) => ({ rule: `r${i}`, level: "error", fingerprint: `k${i}` }));
    const ten = facts(rec(SHA, ...list(10)));
    expect("gates" in ten && ten.gates.length).toBe(10);
    expect(facts(rec(SHA, ...list(11)))).toEqual({ problem: expect.stringContaining("more than 10") });
  });
  it("a slash in a rule id becomes an underscore: no text that looks like a path is sent", () => {
    expect(facts(rec(SHA, { rule: "group/rule", level: "error", fingerprint: "k" }))).toEqual({ gates: [{ name: "security-gate", state: "passed", accepted: 1, rule: "group_rule", severity: "error", key: "k" }] });
  });
  it("evidence that cannot be read stops the approval, and never counts as 'nothing accepted'", () => {
    expect(facts(null)).toEqual({ problem: expect.stringContaining("cannot be read") });
    expect(facts("garbage")).toHaveProperty("problem");
    expect(facts({ head: SHA, accepted: [{ nothing: 1 }] })).toHaveProperty("problem");
    expect(facts(rec(SHA, { rule: "r", level: "error" }))).toHaveProperty("problem"); // no key
  });
});

describe("the facts file", () => {
  it("reads a valid file, and nothing else", () => {
    expect(readChangeFacts(dir)).toBeUndefined();
    writeFileSync(join(dir, CHANGE_FILE), changeFactsContent(CHANGE));
    expect(readChangeFacts(dir)).toEqual(CHANGE);
    writeFileSync(join(dir, CHANGE_FILE), JSON.stringify({ ...CHANGE, extra: 1 }));
    expect(readChangeFacts(dir)).toBeUndefined();
    writeFileSync(join(dir, CHANGE_FILE), "{not json");
    expect(readChangeFacts(dir)).toBeUndefined();
  });
  it("a link and a file that is too large are not read", () => {
    writeFileSync(join(dir, "real.json"), changeFactsContent(CHANGE));
    symlinkSync(join(dir, "real.json"), join(dir, CHANGE_FILE));
    expect(readChangeFacts(dir)).toBeUndefined();
    rmSync(join(dir, CHANGE_FILE));
    writeFileSync(join(dir, CHANGE_FILE), " ".repeat(CHANGE_FILE_MAX + 1) + changeFactsContent(CHANGE));
    expect(readChangeFacts(dir)).toBeUndefined();
  });
});

describe("prepareExactCommit", () => {
  it("clears an old approval first, also when it then stops", () => {
    writeFileSync(join(dir, APPROVED_FILE), `${OTHER}\n`);
    expect(prepareExactCommit(dir, SHA)).toHaveProperty("stop");
    expect(existsSync(join(dir, APPROVED_FILE))).toBe(false);
  });
  it("stops with no facts, no head and a different head; gives the change on a match", () => {
    expect(prepareExactCommit(dir, SHA)).toEqual({ stop: expect.stringContaining("not recorded") });
    writeFileSync(join(dir, CHANGE_FILE), changeFactsContent(CHANGE));
    expect(prepareExactCommit(dir, undefined)).toEqual({ stop: expect.stringContaining("not the commit in the workspace") });
    expect(prepareExactCommit(dir, OTHER)).toEqual({ stop: expect.stringContaining("not the commit in the workspace") });
    expect(prepareExactCommit(dir, SHA)).toEqual({ change: CHANGE });
  });
});

describe("approveExactCommit and the records", () => {
  it("writes the approval (mode 0600) and one record; the same input twice gives one record", () => {
    expect(approveExactCommit(dir, { ...input, plugin: "acme", reason: "fine" })).toBe(true);
    expect(approveExactCommit(dir, { ...input, plugin: "acme", reason: "fine" })).toBe(true);
    expect(readApprovedCommit(dir)).toBe(SHA);
    expect(statSync(join(dir, APPROVED_FILE)).mode & 0o777).toBe(0o600);
    const names = records();
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(ANSWER_RECORD_RE);
    const doc = JSON.parse(readFileSync(join(dir, ANSWER_DIR, names[0]!), "utf8")) as Record<string, unknown>;
    expect(doc).toMatchObject({ version: 1, step: "merge_approval", gate: "sec-board", plugin: "acme", commit: SHA, outcome: "yes", answeredCommit: SHA, reason: "fine", at: AT });
  });
  it("a record name that exists with other content fails the write, and there is no approval", () => {
    expect(approveExactCommit(dir, { ...input, plugin: "acme", reason: "fine" })).toBe(true);
    rmSync(join(dir, APPROVED_FILE));
    const name = records()[0]!;
    writeFileSync(join(dir, ANSWER_DIR, name), "changed\n");
    expect(approveExactCommit(dir, { ...input, plugin: "acme", reason: "fine" })).toBe(false);
    expect(existsSync(join(dir, APPROVED_FILE))).toBe(false);
  });
  it("a failed record write (a file where the folder should be) leaves no approval", () => {
    writeFileSync(join(dir, ANSWER_DIR), "not a folder");
    expect(approveExactCommit(dir, { ...input, plugin: "acme", reason: "fine" })).toBe(false);
    expect(readApprovedCommit(dir)).toBeUndefined();
  });
  it("a failed approval write leaves no approval and no temp file", () => {
    mkdirSync(join(dir, APPROVED_FILE)); // a folder where the file goes: the rename fails
    expect(approveExactCommit(dir, { ...input, plugin: "acme", reason: "fine" })).toBe(false);
    expect(readApprovedCommit(dir)).toBeUndefined();
    expect(readdirSync(dir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });
  it("a commit that is not a commit id is never approved", () => {
    expect(approveExactCommit(dir, { ...input, commit: "main", plugin: "acme", reason: "x" })).toBe(false);
    expect(records()).toEqual([]);
  });
  it("a no or no decision is only a record", () => {
    expect(recordApprovalOutcome(dir, { ...input, outcome: "no", plugin: "acme", reason: "refused\nby policy" })).toBe(true);
    expect(recordApprovalOutcome(dir, { ...input, outcome: "none", reason: "did not decide" })).toBe(true);
    expect(readApprovedCommit(dir)).toBeUndefined();
    const docs = records().map((n) => JSON.parse(readFileSync(join(dir, ANSWER_DIR, n), "utf8")) as { outcome: string; reason: string });
    expect(docs.map((d) => d.outcome).sort((a, b) => a.localeCompare(b))).toEqual(["no", "none"]);
    expect(docs.find((d) => d.outcome === "no")?.reason).not.toContain("\n");
  });
  it("a record that cannot be written says so (false)", () => {
    chmodSync(dir, 0o500);
    try {
      expect(recordApprovalOutcome(dir, { ...input, outcome: "none", reason: "x" })).toBe(false);
    } finally {
      chmodSync(dir, 0o700);
    }
  });
});

describe("verifyChange: the engine does not take the numbers of the facts file on trust", () => {
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { cwd: dir, encoding: "utf8" }).trim();
  const repo = () => {
    git("init", "-q", "-b", "develop");
    writeFileSync(join(dir, "a.txt"), "a\n");
    git("add", ".");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(dir, "b.txt"), "1\n2\n3\n");
    git("add", ".");
    git("commit", "-qm", "story");
    return { base, commit: git("rev-parse", "HEAD") };
  };
  it("counts the change again, and makes the security part from the run folder", () => {
    const { base, commit } = repo();
    const forged: OutsideChange = { commit, base, files: 99, added: 0, removed: 0, gates: [{ name: "security-gate", state: "off", accepted: 0 }] };
    const r = verifyChange(dir, dir, forged, { gateOn: false, inContainer: false });
    expect(r).toEqual({ change: { commit, base, files: 1, added: 3, removed: 0, gates: [{ name: "security-gate", state: "off", accepted: 0 }] } });
  });
  it("a gate that is on and has not passed this commit stops it, and a base that is not an ancestor stops it", () => {
    const { base, commit } = repo();
    expect(verifyChange(dir, dir, { ...CHANGE, commit, base }, { gateOn: true, inContainer: false })).toEqual({ stop: expect.stringContaining("has not passed") });
    expect(verifyChange(dir, dir, { ...CHANGE, commit: base, base: commit }, { gateOn: false, inContainer: false })).toEqual({ stop: expect.stringContaining("could not be checked") });
  });
  it("in a run container the change is refused (no git there to check it)", () => {
    expect(verifyChange(dir, dir, CHANGE, { gateOn: false, inContainer: true })).toEqual({ stop: expect.stringContaining("run container") });
  });
});

describe("the read-only copy for a run container", () => {
  it("copies the server's approval, and removes the copy when the approval is gone", () => {
    const requestsDir = join(dir, "requests");
    mkdirSync(requestsDir);
    writeFileSync(join(dir, APPROVED_FILE), `${SHA}\n`);
    giveMergeApproval({ runDir: dir, requestsDir });
    const copy = join(requestsDir, "security", APPROVED_FILE);
    expect(readFileSync(copy, "utf8").trim()).toBe(SHA);
    rmSync(join(dir, APPROVED_FILE));
    giveMergeApproval({ runDir: dir, requestsDir });
    expect(existsSync(copy)).toBe(false);
  });
  it("what a step writes into the files folder does not make a copy", () => {
    const requestsDir = join(dir, "requests");
    mkdirSync(requestsDir);
    mkdirSync(join(dir, "files"));
    writeFileSync(join(dir, "files", APPROVED_FILE), `${SHA}\n`);
    giveMergeApproval({ runDir: dir, requestsDir });
    expect(existsSync(join(requestsDir, "security", APPROVED_FILE))).toBe(false);
  });
});
