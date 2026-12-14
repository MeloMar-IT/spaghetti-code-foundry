import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { describeSettings, settingKeys } from "../src/settings/describe.js";
import { formatDefault } from "../src/settings/reference.js";
import { sonarWhyMessage } from "../src/sonar-check.js";
import { SCAN_CANCELLED } from "../src/sonar-run.js";
import { NOT_SCANNED_CHECKOUT, NOT_SCANNED_PARTIAL, renderNotScanned } from "../src/sonar-scan.js";

const root = join(__dirname, "..");
const read = (path: string): string => readFileSync(join(root, path), "utf8");
const page = read("website/content/how-to/sonarqube.md");
const guide = read("docs/USER_GUIDE.md");
const uiText = ["ui/sonar-panel.js", "ui/admin-repos.js", "ui/repo-admin-sections.js"].map(read).join("\n");
const codeText = [read("src/sonar-run.ts"), read("src/sonar-check.ts")].join("\n");

const ALLOWED_HOSTS = new Set(["127.0.0.1", "localhost", "host.docker.internal", "sonar.example.org"]);
const HOST_RE = /https?:\/\/([^/\s:`"')]+)/g;
const hostsOf = (text: string): string[] => [...text.matchAll(HOST_RE)].map((m) => m[1] ?? "");

describe("the SonarQube how-to page", () => {
  it("is a how-to page in Configure and extend", () => {
    expect(page).toMatch(/^slug: sonarqube$/m);
    expect(page).toMatch(/^group: "Configure and extend"$/m);
    for (const h of ["## Before you start", "## Steps", "## Check that it worked", "## When something is wrong", "## Next steps"]) expect(page).toContain(h);
  });

  it("names the SonarQube settings with the labels and defaults of the code", () => {
    const rows = page.split("\n").filter((l) => l.startsWith("| `sonar."));
    const described = describeSettings().filter((d) => d.key.startsWith("sonar.")).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    expect(described.length).toBe(3);
    const keys = rows.map((r) => /^\| `([^`]+)`/.exec(r)?.[1] ?? "").sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(keys).toEqual(described.map((d) => d.key));
    for (const d of described) {
      const row = rows.find((r) => r.startsWith(`| \`${d.key}\``)) ?? "";
      const cells = row.split("|").map((c) => c.trim());
      expect(cells[2], d.key).toBe(`**${d.label}**`);
      expect(cells[3], d.key).toBe(formatDefault(d.default));
    }
  });

  it("names only settings that exist", () => {
    const keys = new Set(settingKeys());
    const named = [...page.matchAll(/`(sonar\.[a-z_]+)`/g)].map((m) => m[1] ?? "");
    expect(named).toContain("sonar.url");
    for (const k of named) expect(keys.has(k), k).toBe(true);
  });

  it("states the flow variables of release-daily with their defaults", () => {
    const vars = parseFlow(read("flows/release-daily.yaml"), "release-daily").vars;
    expect(page).toContain(`\`sonar_fix\` (\`${String(vars.sonar_fix)}\`)`);
    expect(page).toContain(`\`sonar_fix_size\` (${String(vars.sonar_fix_size)} by default, 1 to 50)`);
    expect(page).toContain(`\`sonar_learn_size\` (${String(vars.sonar_learn_size)} by default)`);
  });

  it("uses the labels of the UI", () => {
    const labels = ["Scan with SonarQube", "Check connection", "Save token", "New token", "Remove token", "Reachable", "Wrong token", "Missing rights", "Not reachable", "Project made (", "Not made yet: made at the next scan", "No server set in Settings"];
    for (const l of labels) {
      expect(uiText, l).toContain(l);
      expect(page, l).toContain(l);
    }
  });

  it("quotes the connection-check and Not-scanned messages of the code", () => {
    expect(page).toContain(sonarWhyMessage({ ok: false, why: "refused" }, 10_000));
    expect(page).toContain(sonarWhyMessage({ ok: false, why: "timeout" }, 10_000));
    const quoted = ["the server does not accept the token", "the token does not log in", "no token is stored", "the token may not run analyses", "Docker is not available", "the scanner (sonar-scanner) is not installed", "the scanner ran too long and was stopped", "the analysis did not finish in time", "the token's user lacks:", "the server status is"];
    for (const q of quoted) {
      expect(codeText, q).toContain(q);
      expect(page, q).toContain(q);
    }
    for (const m of [NOT_SCANNED_PARTIAL, NOT_SCANNED_CHECKOUT, SCAN_CANCELLED]) expect(page, m).toContain(m);
    expect(renderNotScanned("x")).toContain("**Not scanned**");
    expect(page).toContain("Not scanned");
    expect(page).toContain("`sonar: NOT SCANNED — …; the release goes on`");
  });

  it("names the fix report fields of the pull request", () => {
    const deliver = read("src/sonar-deliver.ts");
    for (const f of ["**SonarQube fixes**", "Fixed:", "Still open:", "delivered to", "not delivered"]) expect(deliver, f).toContain(f);
    for (const f of ["SonarQube fixes", "Fixed", "Still open", "not delivered"]) expect(page, f).toContain(f);
  });

  it("shows the severity table of the user guide", () => {
    for (const s of ["Blocker", "High", "Medium", "Low", "Info"]) expect(page).toContain(`| ${s} |`);
    const row = (text: string): string => text.split("\n").find((l) => l.startsWith("| Medium |")) ?? "";
    expect(row(page)).not.toBe("");
    expect(row(page)).toBe(row(guide));
  });

  it("holds no token or private address", () => {
    expect(hostsOf("see http://example.org:9000/x")).toEqual(["example.org"]);
    for (const h of hostsOf(page)) expect(ALLOWED_HOSTS.has(h), h).toBe(true);
    for (const ip of page.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) ?? []) expect(ip).toBe("127.0.0.1");
    expect(page).not.toMatch(/\bsq[uap]_[A-Za-z0-9]{8,}/);
    expect(page).not.toMatch(/[\w.-]+@[\w-]+\.[a-z]{2,}/i);
  });

  it("links the setup doc and the guide", () => {
    expect(page).toContain("SONARQUBE_SETUP.md");
    expect(page).toContain("/guide/#sonarqube");
    expect(read("docs/SONARQUBE_SETUP.md")).toContain("how-to/sonarqube.md");
    expect(read("website/content/features.md")).toContain("/how-to/sonarqube/");
  });
});

describe("the test count in DESIGN.md", () => {
  it("is dated and close to the suite", () => {
    const design = read("docs/DESIGN.md");
    const m = /About ([\d,]+) tests in ([\d,]+) files \(vitest, counted on \d{4}-\d{2}-\d{2}\)/.exec(design);
    expect(m).not.toBeNull();
    expect(design).not.toContain("78 files");
    const stated = Number.parseInt((m?.[2] ?? "").replaceAll(",", ""), 10);
    const files = (readdirSync(join(root, "tests"), { recursive: true }) as string[])
      .map((f) => f.split("\\").join("/"))
      .filter((f) => f.endsWith(".test.ts") && !f.startsWith("large/") && !f.startsWith("fixtures/")).length;
    expect(files).toBeGreaterThan(0);
    expect(Math.abs(stated - files) / files).toBeLessThan(0.5);
  });
});
