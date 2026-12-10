import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { makeRedactor, redactStream } from "../src/credentials/redact.js";
import { testedCheckout } from "../src/sonar-run.js";
import {
  analysisSettled,
  escapeUnsafe,
  findingSeverity,
  parseReportTask,
  readSonarFindings,
  renderNotScanned,
  renderSonarReport,
  safeText,
  scannerUrl,
  waitForAnalysis,
  type SonarFindings,
} from "../src/sonar-scan.js";
import { startFakeSonar, type FakeSonar } from "./helpers/fake-sonar.js";

// The unit cases of the SonarQube scan (#1224): the fake server answers the calls; no process is started.
const TOKEN = "placeholder-token-value";
let fake: FakeSonar;
beforeAll(async () => {
  fake = await startFakeSonar();
});
afterAll(async () => {
  await fake.close();
});
beforeEach(() => fake.reset());

let seq = 0;
const issue = (severity: string, over: Record<string, unknown> = {}) => ({
  key: `K-${++seq}`, rule: "ts:S1", component: "proj:src/a.ts", line: 3, message: "a message", impacts: [{ softwareQuality: "MAINTAINABILITY", severity }], ...over,
});

describe("findingSeverity", () => {
  it("takes the highest impact", () => {
    expect(findingSeverity({ impacts: [{ severity: "LOW" }, { severity: "HIGH" }, { severity: "MEDIUM" }] })).toBe("High");
    expect(findingSeverity({ impacts: [{ severity: "BLOCKER" }, { severity: "HIGH" }] })).toBe("Blocker");
  });
  it("maps the old severity when there are no impacts", () => {
    const names = ["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"].map((severity) => findingSeverity({ severity }));
    expect(names).toEqual(["Blocker", "High", "Medium", "Low", "Info"]);
  });
  it("is undefined when nothing can be read", () => {
    expect(findingSeverity({})).toBeUndefined();
    expect(findingSeverity({ impacts: [{ severity: "NOPE" }], severity: "WHAT" })).toBeUndefined();
    expect(findingSeverity(null)).toBeUndefined();
  });
});

describe("parseReportTask and scannerUrl", () => {
  it("reads only a plain task id", () => {
    expect(parseReportTask("projectKey=x\nceTaskId=AYabc-12_x\nceTaskUrl=https://example.invalid/\n")).toBe("AYabc-12_x");
    expect(parseReportTask("ceTaskId=../../etc\n")).toBeUndefined();
    expect(parseReportTask("projectKey=x\n")).toBeUndefined();
  });
  it("rewrites only local addresses, and only for docker", () => {
    expect(scannerUrl("http://127.0.0.1:9000", "docker")).toBe("http://host.docker.internal:9000");
    expect(scannerUrl("http://localhost:9000", "docker")).toBe("http://host.docker.internal:9000");
    expect(scannerUrl("http://127.0.0.1:9000", "local")).toBe("http://127.0.0.1:9000");
    expect(scannerUrl("https://sonar.example.invalid", "docker")).toBe("https://sonar.example.invalid");
  });
});

describe("waitForAnalysis", () => {
  const wait = (limitMs = 200) => waitForAnalysis(fake.base, TOKEN, "task1", { limitMs, pollMs: 0, timeoutMs: 2000 });
  it("ends on SUCCESS, FAILED and CANCELED", async () => {
    expect(await wait()).toBe("success");
    fake.set("/api/ce/task", { body: '{"task":{"status":"FAILED"}}' });
    expect(await wait()).toBe("failed");
    fake.set("/api/ce/task", { body: '{"task":{"status":"CANCELED"}}' });
    expect(await wait()).toBe("failed");
  });
  it("gives up at the limit while the task is pending", async () => {
    fake.set("/api/ce/task", { body: '{"task":{"status":"PENDING"}}' });
    expect(await wait(30)).toBe("timeout");
  });
  it("says unreadable for an answer that is no task", async () => {
    fake.set("/api/ce/task", { body: '{"nothing":1}' });
    expect(await wait()).toBe("unreadable");
  });
});

describe("readSonarFindings", () => {
  const read = () => readSonarFindings(fake.base, TOKEN, "scf-repo-1", { timeoutMs: 2000 });
  it("counts each severity from its own total, also above 5,000, and the distinct total", async () => {
    fake.findings.BLOCKER = { total: 7, issues: [issue("BLOCKER"), issue("BLOCKER")] };
    fake.findings.HIGH = { total: 9000, issues: [issue("HIGH")] };
    fake.findings.INFO = { total: 4, issues: [] };
    // a short list is a gap: the lists must be as long as the totals allow
    expect((await read()).ok).toBe(false);
    fake.findings.BLOCKER = { total: 2, issues: [issue("BLOCKER"), issue("BLOCKER")] };
    fake.findings.HIGH = { total: 9000, issues: Array.from({ length: 30 }, () => issue("HIGH")) };
    fake.findings.ALL = { total: 9006, issues: [] };
    const r = await read();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.findings.counts).toEqual({ Blocker: 2, High: 9000, Medium: 0, Low: 0, Info: 4 });
    expect(r.findings.total).toBe(9006);
    expect(r.findings.top).toHaveLength(20);
    expect(r.findings.top.slice(0, 2).map((t) => t.severity)).toEqual(["Blocker", "Blocker"]);
  });
  it("counts a finding with two impacts once in the total and lists it once, at its highest severity", async () => {
    const both = issue("HIGH", { rule: "r-both", impacts: [{ severity: "HIGH" }, { severity: "BLOCKER" }] });
    fake.findings.BLOCKER = { issues: [both] };
    fake.findings.HIGH = { issues: [both] };
    fake.findings.ALL = { total: 1, issues: [] };
    const r = await read();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.findings.total).toBe(1);
    expect(r.findings.top.map((t) => [t.severity, t.rule])).toEqual([["Blocker", "r-both"]]);
    expect(r.findings.more).toBe(0);
  });
  it("is not ok when a count call fails or answers no total", async () => {
    fake.set("/api/issues/search", { status: 500, body: "{}" });
    expect((await read()).ok).toBe(false);
    fake.set("/api/issues/search", { body: '{"paging":{"total":"many"}}' });
    expect((await read()).ok).toBe(false);
    fake.set("/api/issues/search", { body: "not json" });
    expect((await read()).ok).toBe(false);
  });
  it("is not ok when a listed finding has no severity or no key", async () => {
    fake.findings.BLOCKER = { issues: [{ key: "K-x", rule: "x", component: "p:a", message: "m" }] };
    expect((await read()).ok).toBe(false);
    fake.findings.BLOCKER = { issues: [{ rule: "x", component: "p:a", message: "m", impacts: [{ severity: "BLOCKER" }] }] };
    expect((await read()).ok).toBe(false);
  });
  it("falls back to the old filter when the server rejects the new one", async () => {
    fake.set(`/api/issues/search?componentKeys=scf-repo-1&resolved=false&impactSeverities=BLOCKER&ps=1&p=1`, { status: 400, body: "{}" });
    fake.findings.BLOCKER = { issues: [issue("BLOCKER")] };
    const r = await read();
    expect(r.ok).toBe(true);
    expect(fake.requests.some((q) => q.path.includes("severities=CRITICAL"))).toBe(true);
  });
});

describe("renderSonarReport", () => {
  const redactor = makeRedactor(["placeholder-token-value"]);
  const findings = (top: SonarFindings["top"], counts = { Blocker: 1, High: 1, Medium: 0, Low: 0, Info: 0 }, more = 0): SonarFindings => ({ counts, total: 2, top, more });

  it("lists the counts, and the Blockers before the Highs, with no address", () => {
    const md = renderSonarReport(
      findings([
        { severity: "Blocker", rule: "r1", path: "a.ts", line: 4, message: "bad" },
        { severity: "High", rule: "r2", path: "b.ts", message: "worse" },
      ]),
      "scf-repo-1",
      "develop",
      redactor,
    );
    expect(md).toContain("### SonarQube on `develop`");
    expect(md).toContain("Blocker **1** · High **1** · Medium **0** · Low **0** · Info **0**");
    expect(md.indexOf("**Blocker** `r1`")).toBeLessThan(md.indexOf("**High** `r2`"));
    expect(md).not.toMatch(/https?:/);
  });

  it("says how many more there are when the list is capped", () => {
    const md = renderSonarReport(findings([{ severity: "Blocker", rule: "r", path: "a", message: "m" }], { Blocker: 30, High: 5, Medium: 0, Low: 0, Info: 0 }, 34), "k", "develop", redactor);
    expect(md).toContain("… and 34 more on the server");
  });

  it("keeps hostile text on one safe line in a code span", () => {
    const hostile = `bad \`tick\` <!-- x --> @user\n$(rm -rf /) ‮ evil \u0007 placeholder-token-value`;
    const md = renderSonarReport(findings([{ severity: "Blocker", rule: hostile, path: hostile, message: hostile }]), "k", "develop", redactor);
    const line = md.split("\n").find((l) => l.startsWith("- **Blocker**")) ?? "";
    expect(line).not.toContain("placeholder-token-value");
    expect(line).not.toContain("<!--");
    expect(line).not.toContain("‮");
    expect(line).toContain("\\u202e");
    expect(line).toContain("\\u0007");
    expect(line).not.toMatch(/@user/);
    expect(line.match(/`/g)?.length).toBe(6); // three code spans, no stray backtick from the text
    expect(md.split("\n").filter((l) => l.includes("rm -rf"))).toHaveLength(1);
  });

  it("renders the not-scanned report with a fixed reason", () => {
    expect(renderNotScanned("the scan did not finish")).toBe("### SonarQube on `develop`\n\n**Not scanned** — the scan did not finish.\n");
  });
});

describe("safeText and escapeUnsafe", () => {
  it("escapes control and direction characters", () => {
    expect(escapeUnsafe("a‮b⁦c\u0000d")).toBe("a\\u202eb\\u2066c\\u0000d");
  });
  it("holds back a text it cannot check", () => {
    expect(safeText("x".repeat(300_000))).toBe("(held back)");
  });
});

describe("the streaming redactor", () => {
  it("catches a token split across chunks", () => {
    let out = "";
    const s = redactStream((t) => (out += t), () => makeRedactor(["placeholder-token-value"]));
    s.write("start placeholder-");
    s.write("token-value end\n");
    s.end();
    expect(out).not.toContain("placeholder-token-value");
    expect(out).toContain("[redacted]");
  });
});

describe("analysisSettled and testedCheckout", () => {
  const GOOD = "1234567890abcdef1234567890abcdef12345678";
  const OTHER = "f".repeat(40);
  const settled = () => analysisSettled(fake.base, TOKEN, "scf-repo-1", "T1", { timeoutMs: 2000 });
  it("is settled only on the project's current, successful analysis of the task, with nothing queued or running", async () => {
    expect(await settled()).toBe(true);
    fake.ce.current = { id: "T2", status: "SUCCESS" };
    expect(await settled()).toBe(false);
    fake.ce.current = { id: "T1", status: "FAILED" };
    expect(await settled()).toBe(false);
    fake.ce.current = { id: "T1", status: "SUCCESS" };
    fake.ce.queue.push({ id: "T2", status: "PENDING" });
    expect(await settled()).toBe(false);
    fake.ce.queue.length = 0;
    fake.ce.queue.push({ id: "T2", status: "IN_PROGRESS" });
    expect(await settled()).toBe(false);
    fake.ce.queue.length = 0;
    expect(await settled()).toBe(true);
  });
  it("asks nothing that needs project admin rights", async () => {
    expect(await settled()).toBe(true);
    expect(fake.requests.some((q) => q.path.startsWith("/api/ce/activity"))).toBe(false);
  });
  it("sends the parameter `component`, and nothing else for the project", async () => {
    expect(await settled()).toBe(true);
    const sent = fake.requests.filter((q) => q.path.startsWith("/api/ce/")).map((q) => q.path);
    expect(sent.length).toBeGreaterThan(0);
    for (const p of sent) expect(p).not.toContain("componentKey");
    expect(sent.some((p) => p.startsWith("/api/ce/component?component=scf-repo-1"))).toBe(true);
  });
  it("is not settled when the server does not answer", async () => {
    fake.set("/api/ce/component", { status: 500, body: "{}" });
    expect(await settled()).toBe(false);
  });
  it("takes the folder only when its head is the tested commit", () => {
    expect(testedCheckout("/w", GOOD, () => GOOD)).toBe("/w");
    expect(testedCheckout("/w", GOOD, () => OTHER)).toBeUndefined();
    expect(testedCheckout("/w", GOOD, () => undefined)).toBeUndefined();
    expect(testedCheckout("/w", undefined, () => undefined)).toBeUndefined();
    expect(testedCheckout("/w", "not-a-sha", () => "not-a-sha")).toBeUndefined();
  });
});
