import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseFlow } from "../src/flow/load.js";

// The SonarQube docs (#1227) must say what the code does, and must not say it is not built.

const read = (path: string): string => readFileSync(path, "utf8");
/** The text with every run of white space as one space, so a line break cannot hide a sentence. */
const flat = (path: string): string => read(path).replaceAll(/\s+/g, " ");

const guide = read("docs/USER_GUIDE.md");
const HEADING = "### SonarQube";
const NEXT_HEADING = "### Risky paths and chain tests";

function sonarSection(): string {
  const lines = guide.split("\n");
  const start = lines.indexOf(HEADING);
  const end = lines.indexOf(NEXT_HEADING, start + 1);
  return lines.slice(start, end).join("\n");
}

describe("SonarQube docs (#1227)", () => {
  it("the user guide has one SonarQube section with all its parts", () => {
    const lines = guide.split("\n");
    expect(lines.filter((l) => l === HEADING)).toHaveLength(1);
    const section = sonarSection();
    expect(section.split("\n").length).toBeLessThan(80);
    expect(guide).toContain("[SonarQube](#sonarqube)");
    const leads = [
      "**SonarQube server.**",
      "**SonarQube token.**",
      "**SonarQube connection check.**",
      "**SonarQube projects.**",
      "**SonarQube scan of develop.**",
      "**Fix SonarQube findings (`sonar_fix`).**",
      "**When SonarQube is wrong.**",
      "**Bringing the fixes to `develop`.**",
    ];
    for (const lead of leads) {
      expect(section, lead).toContain(lead);
      expect(guide.split(lead).length - 1, `${lead} once in the guide`).toBe(1);
    }
    for (const part of ["docs/SONAR_EXCEPTIONS.md", "| Blocker |", "| High |", "| Medium |", "| Low |", "| Info |"]) {
      expect(section, part).toContain(part);
    }
  });

  it("the user guide states the sonar_fix defaults of release-daily", () => {
    const flow = parseFlow(read("flows/release-daily.yaml"), "release-daily");
    const fix = String(flow.vars.sonar_fix);
    const size = String(flow.vars.sonar_fix_size);
    expect(fix).toBe("yes");
    const section = sonarSection();
    expect(section).toContain(`On by default (\`${fix}\`)`);
    expect(section).toContain(`\`sonar_fix_size\` (${size} by default`);
  });

  it("no doc says SonarQube is not built", () => {
    const guideText = guide.replaceAll(/\s+/g, " ");
    for (const stale of ["Nothing scans yet", "no scan does yet", "Off by default (`no`)"]) {
      expect(guideText, stale).not.toContain(stale);
    }
    const setup = flat("docs/SONARQUBE_SETUP.md");
    expect(setup).not.toContain("not built yet");
    expect(setup).not.toContain("throwaway");
    expect(setup).toContain("USER_GUIDE.md#sonarqube");
    const plan = flat("docs/design/sonarqube/PLAN.md");
    expect(plan).not.toContain("Nothing in this plan is built");
    expect(plan).toContain("USER_GUIDE.md#sonarqube");
    for (const path of ["README.md", "website/content/features.md", "website/content/faq.yaml"]) {
      const text = flat(path);
      expect(text, path).not.toContain("no built-in SonarQube step");
      expect(text, path).toMatch(/scans? (?:your|own) (?:own )?repositories/);
    }
    for (const path of ["website/content/features.md", "website/content/faq.yaml"]) {
      expect(read(path), path).toContain("/guide/#sonarqube");
    }
  });
});
