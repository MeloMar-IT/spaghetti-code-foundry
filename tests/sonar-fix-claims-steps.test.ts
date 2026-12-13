import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadFlow } from "../src/flow/load.js";
import type { Flow } from "../src/flow/schema.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { agreedFileContent, codeFingerprint, EXCEPTIONS_PATH, SECURITY_REASON, withExceptions, type SonarException } from "../src/sonar-exceptions.js";
import { CLAIMS_MAX, FIX_ROUNDS } from "../src/sonar-fix.js";

// The claim steps of the SonarQube fix loop (#1405): each runs alone on a real git checkout. The loop as a whole is in tests/sonar-fix-flow.test.ts.
// test-budget: each case runs a few real shell steps on a real git checkout.
let root: string, template: string, flow: Flow;
let tmp: string, work: string, runDir: string, tested: string;
let outputs: Map<string, string>;

const git = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
const IDENTITY = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
// the component of SonarQube is "<project key>:<path>"; the code of a.ts is one line
const finding = (key: string, severity: string, over: Record<string, unknown> = {}) => ({ key, severity, rule: "ts:S1", path: "p:a.ts", line: 1, message: "bad", security: false, ...over });
const findingsFile = (...findings: unknown[]) => JSON.stringify({ version: 1, projectKey: "p", branch: "develop", taskId: "T1", findings });
const FP = codeFingerprint("export const a = 1;\n", 1) ?? "";
const exception = (key: string, over: Partial<SonarException> = {}): SonarException => ({
  key,
  severity: "Medium",
  rule: "ts:S1",
  path: "a.ts",
  line: 1,
  fingerprint: FP,
  date: "2026-01-02",
  security: false,
  claude: "a false alarm",
  codex: "it is fine",
  ...over,
});
const FILE = () => join(work, EXCEPTIONS_PATH);
const AGREE = "REASON: it is fine\nOPINION: AGREE";

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "scf-sonar-claims-"));
  flow = loadFlow("release-daily", root).flow;
  template = join(root, "template");
  mkdirSync(template);
  git(template, "init", "-q", "-b", "develop");
  writeFileSync(join(template, "a.ts"), "export const a = 1;\n");
  git(template, "add", "-A");
  git(template, ...IDENTITY, "commit", "-q", "-m", "first");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  tmp = mkdtempSync(join(root, "case-"));
  work = join(tmp, "work");
  runDir = join(tmp, "data", "runs", "r1");
  mkdirSync(runDir, { recursive: true });
  cpSync(template, work, { recursive: true });
  tested = git(work, "rev-parse", "HEAD");
  outputs = new Map([["verify", `CHECKS: yes\nTESTED: ${tested}`]]);
  writeFileSync(join(runDir, "sonar-findings.json"), findingsFile(finding("M1", "Medium")));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** One step alone. Its output goes to the end of the history, so that the order of the runs is right. */
async function step(id: string, vars: Record<string, string> = {}, env: Record<string, string> = {}) {
  const r = await runShellStepAlone({
    flow,
    stepId: id,
    workspace: work,
    runDir,
    runId: "r1",
    outputs: [...outputs],
    vars: { github_repo: "acme/app", sonar_fix: "yes", test_cmd: "true", ...vars },
    env: { FACTORY_AGENT_OF_SONAR_FIX_OPINION: "Codex", ...env },
    timeoutMs: 30_000,
  });
  outputs.delete(id);
  outputs.set(id, r.output);
  return r;
}
const said = (id: string, text: string) => {
  outputs.delete(id);
  outputs.set(id, text);
};
const started = async () => {
  await step("sonar_fix_start");
  return step("sonar_fix_batch");
};
const claim = (answer: string, env: Record<string, string> = {}) => {
  said("sonar_fix_code", answer);
  return step("sonar_fix_claims", {}, env);
};
const opinion = (answer: string, env: Record<string, string> = {}) => {
  said("sonar_fix_opinion", answer);
  return step("sonar_fix_claims", {}, env);
};
/** One Medium finding, claimed and agreed. */
const agreed = async () => {
  await started();
  await claim("Done.\nSONAR IS WRONG: 1 | a false alarm");
  return opinion(AGREE);
};
const state = () =>
  JSON.parse(readFileSync(join(runDir, "sonar-fix", "state.json"), "utf8")) as { items: { key: string; state: string; noClaim?: boolean }[]; claims?: { status: string }[] };
const committed = () => git(work, "show", `HEAD:${EXCEPTIONS_PATH}`);
const keyLines = (text: string) => text.split("\n").filter((l) => l === "- Key: `M1`").length;
/** What Claude would write by hand. */
const handWritten = () => {
  mkdirSync(join(work, "docs"), { recursive: true });
  writeFileSync(FILE(), withExceptions("", [exception("M1")]) ?? "");
};

describe("sonar_fix_claims", () => {
  it("asks Codex once about a Medium claim, with the finding in the data fence", async () => {
    await started();
    const r = await claim("SONAR IS WRONG: 1 | a false alarm");
    expect(r.output).toContain("ASK: 0");
    expect(r.output).toContain("```text\n1. Medium | ts:S1 | p:a.ts:1 | bad\n```");
    expect(r.output).toContain("```text\n| a false alarm\n```");
    expect(r.output).not.toMatch(/^SONAR FIX: claims done/m);
    expect(flow.steps.find((s) => s.id === "sonar_fix_claims")?.routes).toEqual([{ if: "^SONAR FIX: claims done", goto: "sonar_fix_guard" }]);
  });

  it("repeats the same ask after a restart, and takes Codex's answer only once", async () => {
    await started();
    const first = await claim("SONAR IS WRONG: 1 | a false alarm");
    expect((await step("sonar_fix_claims")).output).toBe(first.output);
    expect((await opinion(AGREE)).output).toContain("claims done — 1 agreed, 0 refused");
    // the opinion step did not run again: the same answer is not taken twice
    expect((await step("sonar_fix_claims")).output).toContain("claims done — 1 agreed, 0 refused");
    expect(state().claims?.map((c) => c.status)).toEqual(["agreed"]);
  });

  it.each([
    ["an answer that cannot be read", () => opinion("I think so.")],
    ["a failed or signed-out step", () => opinion(AGREE, { FACTORY_FAILED_SONAR_FIX_OPINION: "1" })],
    ["an answer of another agent", () => opinion(AGREE, { FACTORY_AGENT_OF_SONAR_FIX_OPINION: "Claude" })],
    ["a DISAGREE", () => opinion("REASON: no\nOPINION: DISAGREE")],
    ["an AGREE example in a code fence, then a refusal", () => opinion(`\`\`\`text\n${AGREE}\n\`\`\`\nThis is a real bug and must be fixed.`)],
  ])("counts %s as no agreement, writes no entry, and the guard finds nothing changed", async (_name, answer) => {
    await started();
    await claim("SONAR IS WRONG: 1 | a false alarm");
    expect((await answer()).output).toContain("claims done — 0 agreed, 1 refused");
    expect((await step("sonar_fix_guard")).output).toContain("SONAR FIX: nothing changed");
    expect(existsSync(join(work, "docs"))).toBe(false);
    expect(state().items[0]).toMatchObject({ key: "M1", state: "open", noClaim: true });
  });

  it("refuses a claim when the fix step ran on Codex, and a claim for a High finding, without asking", async () => {
    await started();
    expect((await claim("SONAR IS WRONG: 1 | x", { FACTORY_AGENT_OF_SONAR_FIX_CODE: "Codex" })).output).toContain("claims done — 0 agreed, 1 refused");
    writeFileSync(join(runDir, "sonar-findings.json"), findingsFile(finding("H1", "High")));
    await step("sonar_fix_start");
    await step("sonar_fix_batch");
    expect((await claim("SONAR IS WRONG: 1 | x")).output).toContain("claims done — 0 agreed, 1 refused");
  });

  it("is shipped with the visits the constants need, and Codex without a sign-in is skipped", () => {
    const byId = (id: string) => flow.steps.find((s) => s.id === id);
    expect(byId("sonar_fix_claims")?.max_visits).toBe(FIX_ROUNDS * (CLAIMS_MAX + 1));
    expect(byId("sonar_fix_opinion")).toMatchObject({ max_visits: FIX_ROUNDS * CLAIMS_MAX, agent: "codex", skip_if_signed_out: true, on_success: "sonar_fix_claims", on_failure: "sonar_fix_claims", on_no_result: "sonar_fix_claims" });
    expect(byId("sonar_fix_code")).toMatchObject({ on_success: "sonar_fix_claims" });
    expect(byId("sonar_fix_opinion")).toMatchObject({ allowed_tools: ["Read", "Glob", "Grep"] });
  });
});

describe("sonar_fix_guard and the exceptions file", () => {
  it("writes the entry on the fix branch, with the header, and commits it as the candidate", async () => {
    await agreed();
    const r = await step("sonar_fix_guard");
    expect(r.output).toContain("SONAR FIX: candidate");
    const text = committed();
    expect(text.startsWith("# SonarQube exceptions\n")).toBe(true);
    expect(text).toContain(`- Rule: \`ts:S1\`\n- File: \`a.ts\`\n- Line: 1\n- Severity: Medium\n- Fingerprint: \`${FP}\`\n- Date: `);
    expect(text).toContain("- Key: `M1`\n- Claude: a false alarm\n- Codex: it is fine");
    expect(git(work, "status", "--porcelain")).toBe("");
    expect(JSON.parse(readFileSync(join(runDir, "sonar-fix", "agreed.json"), "utf8"))).toMatchObject({ version: 1, agreed: [{ key: "M1", severity: "Medium" }] });
  });

  it("holds each entry once when the guard runs again, after the entry was written or after it was committed", async () => {
    await agreed();
    const first = (await step("sonar_fix_guard")).output;
    expect((await step("sonar_fix_guard")).output).toBe(first);
    expect(keyLines(committed())).toBe(1);
    git(work, "reset", "-q", "--mixed", tested);
    expect(existsSync(FILE())).toBe(true);
    expect((await step("sonar_fix_guard")).output).toContain("SONAR FIX: candidate");
    expect(keyLines(committed())).toBe(1);
    expect(keyLines(readFileSync(FILE(), "utf8"))).toBe(1);
  });

  it("commits the entry also when the file is ignored", async () => {
    await agreed();
    writeFileSync(join(work, ".gitignore"), "docs/SONAR_EXCEPTIONS.md\n");
    // a change elsewhere: the flagged code of a.ts stays as it was, so the entry is still written
    writeFileSync(join(work, "b.ts"), "export const b = 2;\n");
    expect((await step("sonar_fix_guard")).output).toContain("SONAR FIX: candidate");
    expect(keyLines(committed())).toBe(1);
  });

  it("sends back an entry that Claude wrote by hand, and removes it", async () => {
    await started();
    handWritten();
    expect((await step("sonar_fix_guard")).output).toContain("SONAR FIX: sent back");
    expect([git(work, "rev-parse", "HEAD"), existsSync(FILE())]).toEqual([tested, false]);
  });

  it("writes the file of the agreed findings from the state, and does not trust one that was left or changed", async () => {
    await started();
    await claim("SONAR IS WRONG: 1 | a false alarm");
    await opinion("REASON: no\nOPINION: DISAGREE");
    writeFileSync(join(runDir, "sonar-fix", "agreed.json"), agreedFileContent([exception("M1")]));
    handWritten();
    expect((await step("sonar_fix_guard")).output).toContain("SONAR FIX: sent back");
    expect(JSON.parse(readFileSync(join(runDir, "sonar-fix", "agreed.json"), "utf8"))).toEqual({ version: 1, agreed: [] });
    expect(existsSync(FILE())).toBe(false);
  });

  it("writes nothing through a link, and the claim is refused", async () => {
    await agreed();
    mkdirSync(join(work, "docs"));
    symlinkSync("../a.ts", FILE());
    expect((await step("sonar_fix_guard")).output).toContain("SONAR FIX: sent back");
    expect(readFileSync(join(work, "a.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(state().items[0]).toMatchObject({ key: "M1", noClaim: true });
    expect(state().claims).toBeUndefined();
  });

  it("does not append to an exceptions file without a final newline: the claim is refused", async () => {
    mkdirSync(join(work, "docs"));
    writeFileSync(FILE(), "# notes");
    git(work, "add", "-A");
    git(work, ...IDENTITY, "commit", "-q", "-m", "notes");
    tested = git(work, "rev-parse", "HEAD");
    outputs.set("verify", `CHECKS: yes\nTESTED: ${tested}`);
    await agreed();
    expect((await step("sonar_fix_guard")).output).toContain("SONAR FIX: nothing changed");
    expect(readFileSync(FILE(), "utf8")).toBe("# notes");
    expect(state().items[0]).toMatchObject({ key: "M1", noClaim: true });
  });
});

describe("sonar_fix_start and the exceptions file", () => {
  const commitList = () => {
    handWritten();
    git(work, "add", "-A");
    git(work, ...IDENTITY, "commit", "-q", "-m", "exceptions");
    tested = git(work, "rev-parse", "HEAD");
    outputs.set("verify", `CHECKS: yes\nTESTED: ${tested}`);
  };

  it("does not send a listed Medium finding, and skips when it was the only one", async () => {
    commitList();
    expect((await step("sonar_fix_start")).output).toContain("skip — there are no findings to fix");
    expect(git(work, "symbolic-ref", "--short", "HEAD")).toBe("develop");
  });

  it("sends a finding that is on the list as a High one", async () => {
    commitList();
    writeFileSync(join(runDir, "sonar-findings.json"), findingsFile(finding("M1", "High"), finding("M2", "Medium", { rule: "ts:S2" })));
    await step("sonar_fix_start");
    const batch = (await step("sonar_fix_batch")).output;
    expect(batch).toContain("1. High |");
    expect(batch).toContain("2. Medium |");
  });

  it("does not read a file that is not committed: the checkout is not clean", async () => {
    handWritten();
    expect((await step("sonar_fix_start")).output).toContain("SONAR FIX: skip — the checkout is not clean");
  });
});

describe("the fingerprint of the flagged code", () => {
  // Two blank lines first: SonarQube counts them, so the file must be read without trimming.
  const code = (lead: number, flagged = "l5") => `${"\n".repeat(lead)}l3\nl4\n${flagged}\nl6\nl7\n`;
  const LINE = 5;
  const commitCode = (text: string, withEntry?: string) => {
    writeFileSync(join(work, "a.ts"), text);
    if (withEntry !== undefined) {
      mkdirSync(join(work, "docs"), { recursive: true });
      writeFileSync(FILE(), withEntry);
    }
    git(work, "add", "-A");
    git(work, ...IDENTITY, "commit", "-q", "-m", "code");
    tested = git(work, "rev-parse", "HEAD");
    outputs.set("verify", `CHECKS: yes\nTESTED: ${tested}`);
  };
  const flag = (line: number, over: Record<string, unknown> = {}) => writeFileSync(join(runDir, "sonar-findings.json"), findingsFile(finding("M1", "Medium", { line, ...over })));
  /** The agreed claim on the code, and the guard; returns the text of the entries file of the candidate. */
  const entryFor = async () => {
    commitCode(code(2));
    flag(LINE);
    expect((await agreed()).output).toContain("1 agreed");
    expect((await step("sonar_fix_guard")).output).toContain("SONAR FIX: candidate");
    return committed();
  };
  /** The committed entry of the flagged code at LINE, as the tool writes it (the fingerprint is the one the start step compares). */
  const entryOf = (text: string) => withExceptions("", [exception("M1", { fingerprint: codeFingerprint(text, LINE) ?? "" })]) ?? "";

  it("an agreed claim writes the fingerprint of the code at the finding's line and the date of the run", async () => {
    const text = await entryFor();
    expect(text).toContain(`- Fingerprint: \`${codeFingerprint(code(2), LINE)}\``);
    expect(text).toContain("- Severity: Medium");
    const branch = git(work, "symbolic-ref", "--short", "HEAD");
    expect(text).toContain(`- Date: ${branch.replace("sonar-fix/", "")}`);
    expect(text).toContain("- Claude: a false alarm");
  });

  // The start step only: the committed entry is written directly (the guard is not run), so the matching is the start step's decision.
  it("a committed entry for the same code skips the finding at start, also when its line moved", async () => {
    commitCode(code(2), entryOf(code(2)));
    flag(LINE);
    expect((await step("sonar_fix_start")).output).toContain("skip — there are no findings to fix");
    // two more blank lines above: the flagged line is two lines lower, the code around it is the same
    commitCode(code(4), entryOf(code(2)));
    flag(LINE + 2);
    expect((await step("sonar_fix_start")).output).toContain("skip — there are no findings to fix");
  });

  it("changed flagged code starts the loop again", async () => {
    commitCode(code(2, "l5 changed"), entryOf(code(2)));
    flag(LINE);
    expect((await step("sonar_fix_start")).output).toContain("SONAR FIX: started");
    expect(git(work, "symbolic-ref", "--short", "HEAD")).toMatch(/^sonar-fix\//);
  });

  it("a finding that is High is not skipped, also with an entry for the same code", async () => {
    commitCode(code(2), entryOf(code(2)));
    flag(LINE, { severity: "High" });
    expect((await step("sonar_fix_start")).output).toContain("SONAR FIX: started");
  });

  it("refuses the claim on a file that is not in the checkout, and the finding is fixed", async () => {
    flag(1, { path: "p:missing.ts" });
    await started();
    const r = await claim("SONAR IS WRONG: 1 | a false alarm");
    expect(r.output).toContain("claims done — 0 agreed, 1 refused");
    expect(state().items[0]).toMatchObject({ key: "M1", state: "open", noClaim: true });
  });

  // Wiring through the guard only: the held-back text for a security finding (the rest of the rule is tested with the pure functions).
  it("the entry of a security finding holds the held-back text, not the reasons", async () => {
    commitCode(code(2));
    flag(LINE, { security: true });
    await agreed();
    expect((await step("sonar_fix_guard")).output).toContain("SONAR FIX: candidate");
    const text = committed();
    expect(text).toContain(`- Reason: ${SECURITY_REASON}`);
    expect(text).not.toContain("a false alarm");
    expect(text).not.toContain("it is fine");
  });

  it("an agreed claim whose flagged code changed in the same round is not written", async () => {
    commitCode(code(2));
    flag(LINE);
    await agreed();
    // the round changed the flagged line before the guard checks the candidate
    writeFileSync(join(work, "a.ts"), code(2, "l5 changed in this round"));
    expect((await step("sonar_fix_guard")).output).toContain("SONAR FIX: candidate");
    expect(git(work, "ls-tree", "-r", "--name-only", "HEAD")).not.toContain(EXCEPTIONS_PATH);
    expect(state().items[0]).toMatchObject({ key: "M1", noClaim: true });
  });
});
