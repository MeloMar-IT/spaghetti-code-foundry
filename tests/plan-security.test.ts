// The "## Security" section of a plan (#1715): the reader tool, the prompts, and the two steps that post a plan.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import type { ClaudeStep, Flow } from "../src/flow/schema.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { parseProposal } from "../src/turn-actions.js";
import { parsePlanSecurity, requestsSecuritySkill, securityLine } from "../tools/plan-security.mjs";

const builtin = (name: string): Flow => parseFlow(readFileSync(`flows/${name}.yaml`, "utf8"));
const SKILL = (ids: string[]) => `SKILL_REQUEST: ${JSON.stringify({ version: 1, skills: ids.map((id) => ({ id, reason: "r", evidence: ["path:a"] })) })}`;

describe("parsePlanSecurity", () => {
  it("lists the categories in a fixed order, each once", () => {
    const text = "## Security\n- **New dependencies:** none added, but x\n- untrusted input: checked with zod\n- Untrusted input again\n";
    expect(parsePlanSecurity(text)).toEqual({ state: "risks", risks: ["untrusted input", "new dependencies"] });
  });

  it("maps the other names and puts unknown ones last", () => {
    const text = "## Security\n- rate limits: x\n- personal or secret data: y\n- sign-in and permissions: z\n";
    expect(parsePlanSecurity(text).risks).toEqual(["sign-in and permissions", "personal or secret data", "other risks"]);
  });

  it.each(["## Security\nnone", "## Security\n- None — no input from outside", "## Security\n\n`none`\n", "### Security:\n**None**"])("reads none in %j", (text) => {
    expect(parsePlanSecurity(text)).toEqual({ state: "none", risks: [] });
  });

  it("says missing without a heading, or with the heading only in a code fence", () => {
    expect(parsePlanSecurity("## Goal\nx").state).toBe("missing");
    expect(parsePlanSecurity("```md\n## Security\n- untrusted input: x\n```\n## Design\n").state).toBe("missing");
  });

  it("says empty for a heading with nothing under it", () => {
    expect(parsePlanSecurity("## Security\n## Design\n- untrusted input: x").state).toBe("empty");
    expect(parsePlanSecurity("## Security\nSome words, no list.\n").state).toBe("empty");
  });

  it("stops at the next heading and ignores other headings", () => {
    expect(parsePlanSecurity("## Security\nnone\n## Design\n- untrusted input: x")).toEqual({ state: "none", risks: [] });
    expect(parsePlanSecurity("## Security review checks\n- untrusted input: x").state).toBe("missing");
  });

  it("returns for a very long line", () => {
    expect(parsePlanSecurity(`## Security\n- ${"a".repeat(200_000)}`).risks).toEqual(["other risks"]);
  });

  it("returns for a heading followed by a long run of spaces and text (no backtracking)", () => {
    // Regression: the heading pattern used to backtrack quadratically over this input.
    const text = `## Security${" ".repeat(40_000)}x\n`;
    expect(parsePlanSecurity(text)).toEqual({ state: "missing", risks: [] });
    expect(parsePlanSecurity(`## Security${" ".repeat(40_000)}\n- untrusted input: a`).risks).toEqual(["untrusted input"]);
  });
});

describe("requestsSecuritySkill", () => {
  it("is true only when the line holds the security skill", () => {
    expect(requestsSecuritySkill(`x\n${SKILL(["nodejs", "security"])}`)).toBe(true);
    expect(requestsSecuritySkill(SKILL([]))).toBe(false);
    expect(requestsSecuritySkill(SKILL(["nodejs"]))).toBe(false);
    expect(requestsSecuritySkill("SKILL_REQUEST: {broken")).toBe(false);
    expect(requestsSecuritySkill("SKILL_REQUEST: null")).toBe(false);
    expect(requestsSecuritySkill("no line")).toBe(false);
  });
});

describe("securityLine", () => {
  const risks = "## Security\n- untrusted input: a\n- new dependencies: b\n";
  it("names the risks, and the missing skill only when it is not requested", () => {
    expect(securityLine(`${risks}${SKILL(["security"])}`)).toBe("**Security:** untrusted input, new dependencies");
    expect(securityLine(`${risks}${SKILL([])}`)).toBe("**Security:** untrusted input, new dependencies — the `security` skill is not requested");
  });
  it("says none, empty and missing", () => {
    expect(securityLine("## Security\nnone")).toBe("**Security:** none");
    expect(securityLine("## Security\n## Design")).toBe("**Security:** the section names no risk and does not say none");
    expect(securityLine("plan")).toBe("**Security:** the plan has no security section");
  });
  it("never prints words of the plan", () => {
    const line = securityLine("## Security\n- untrusted input: <script>MARKER\n- MARKER <b>: x");
    expect(line).not.toContain("MARKER");
    expect(line).not.toContain("<");
  });
});

describe("the prompts", () => {
  it.each(["issue-gitflow", "issue-plan"])("%s asks for the section, keeps it and checks it", (name) => {
    const prompt = (id: string) => (builtin(name).steps.find((s) => s.id === id) as ClaudeStep).prompt;
    const plan = prompt("plan");
    expect(plan).toContain("## Security");
    for (const c of ["untrusted input", "sign-in and permissions", "personal or secret data", "new dependencies"]) expect(plan).toContain(c);
    expect(plan).toContain("request the `security` skill");
    expect(prompt("revise_plan")).toContain("Keep the ## Security section");
    expect(prompt("plan_review")).toContain("Does the ## Security section");
  });

  it("is asked for by the simple plan block", () => {
    expect(readFileSync("blocks/plan.yaml", "utf8")).toContain('"## Security" section');
  });
});

describe("the steps that post a plan", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "plan-security-"));
    mkdirSync(join(dir, "bin"));
    symlinkSync(resolve("tests/fixtures/fake-gh.sh"), join(dir, "bin", "gh"));
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  const planOf = (section: string, skills: string[]) => `The plan.\n${section}RISK_SCORE: 20\nRISK_REASON: small\n${SKILL(skills)}\nPLAN_STATUS: READY`;
  const run = async (flow: string, stepId: string, plan: string) => {
    const log = join(mkdtempSync(join(dir, "call-")), "gh.log");
    vi.stubEnv("FAKE_GH_LOG", log);
    const r = await runShellStepAlone({
      flow: builtin(flow),
      stepId,
      workspace: dir,
      runDir: dir,
      fakeTools: join(dir, "bin"),
      vars: { github_repo: "acme/app", issue: "5" },
      outputs: [["plan", plan]],
      env: { FACTORY_RAN_PLAN: "1" },
    });
    return { r, said: existsSync(log) ? readFileSync(log, "utf8") : "", all: `${r.output}\n${r.stderr}` };
  };
  const WITH = "## Security\n- untrusted input: checked\n- new dependencies: none added\n";

  it("risk_gate shows the summary under the risk line, and keeps its output", async () => {
    const { r, said, all } = await run("issue-gitflow", "risk_gate", planOf(WITH, ["security"]));
    expect(r.ok, all).toBe(true);
    expect(r.output).not.toContain("PLAN_REFUSED");
    expect(r.output).not.toContain("**Security:**");
    expect(said).toContain("## Security");
    expect(said.indexOf("**Security:** untrusted input, new dependencies")).toBeGreaterThan(said.indexOf("**Risk: 20/100**"));
    const lines = r.output.trim().split("\n");
    expect(lines.slice(-3, -1)).toEqual(["RISK: 20", "GATE: no"]);
    expect(lines.at(-1)).toMatch(/^SKILL_REQUEST: /);
  });

  it("risk_gate notes a missing security skill, none, and a missing section", async () => {
    const noSkill = await run("issue-gitflow", "risk_gate", planOf(WITH, []));
    expect(noSkill.said).toContain("the `security` skill is not requested");
    const none = await run("issue-gitflow", "risk_gate", planOf("## Security\nnone\n", []));
    expect(none.said).toContain("**Security:** none");
    const missing = await run("issue-gitflow", "risk_gate", planOf("", []));
    expect(missing.r.ok, missing.all).toBe(true);
    expect(missing.r.output).not.toContain("PLAN_REFUSED");
    expect(missing.r.output).toContain("RISK: 20");
    expect(missing.r.output).toContain("GATE: no");
    expect(missing.said).toContain("**Security:** the plan has no security section");
  });

  it("post_plan shows the summary under the heading and ends as before", async () => {
    const { r, said, all } = await run("issue-plan", "post_plan", planOf(WITH, ["security"]));
    expect(r.ok, all).toBe(true);
    expect(said).toMatch(/Spaghetti Code Foundry plan\*\*[^\n]*\n\n\*\*Security:\*\* untrusted input, new dependencies\n/);
    const lines = r.output.trim().split("\n");
    expect(lines.at(-2)).toMatch(/^PLAN_COMMENT_SHA256: sha256:/);
    expect(lines.at(-1)).toMatch(/^SKILL_REQUEST: /);
  });
});

describe("parseProposal", () => {
  it("still reads the risk and keeps the Security line", () => {
    const body = "🤖 **Spaghetti Code Foundry plan**\n\n**Risk: 40/100** — small\n\n**Security:** none\n\nThe plan.";
    const p = parseProposal(body);
    expect(p.risk).toBe(40);
    expect(p.reason).toBe("small");
    expect(p.text).toContain("**Security:** none");
  });
});
