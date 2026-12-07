import { describe, expect, it } from "vitest";
import {
  cleanDifference, DIFFERENCE_LINES, parseResult, planStories, resultText, storyBody, storyMarker, storyTitle, toolList, validReport,
} from "../src/contracts/stories.js";
import { contractsEnv } from "../src/contracts/config.js";
import { ConfigSchema } from "../src/config.js";
import { describeSettings } from "../src/settings/describe.js";

const redact = (t: string) => t;

describe("nightly contract stories", () => {
  it("reads the result line, which comes last", () => {
    expect(parseResult("gh", "gh: match\nnoise\ngh: differs\n")).toEqual({ tool: "gh", outcome: "differs" });
    expect(parseResult("gh", "gh: match")).toEqual({ tool: "gh", outcome: "match" });
    expect(parseResult("gh", "gh: skipped: the run timed out")).toEqual({ tool: "gh", outcome: "skipped", why: "the run timed out" });
    expect(parseResult("gh", "boom")).toMatchObject({ outcome: "skipped" });
    expect(resultText({ tool: "gh", outcome: "skipped", why: "x" })).toBe("gh: skipped: x");
    expect(toolList("git, npm,git,$(x) gh")).toEqual(["git", "npm", "gh"]);
  });

  it("writes the title, the difference, the criteria and the marker", () => {
    const body = storyBody({ tool: "gh", outcome: "differs", difference: "exit code is 1, expected 0" }, { branch: "develop", commit: "a".repeat(40) });
    expect(storyTitle("gh")).toBe("The fake of gh no longer matches gh");
    expect(body).toContain("on `develop` at `aaaaaaa`");
    expect(body).toContain("exit code is 1, expected 0");
    expect(body).toContain("- [ ] ");
    expect(body.trimEnd().split("\n").at(-1)).toBe("<!-- contracts-nightly: gh -->");
  });

  it("files one story per tool, and none while an open issue has the marker", () => {
    const results = [
      { tool: "gh", outcome: "differs" as const }, { tool: "git", outcome: "differs" as const },
      { tool: "npm", outcome: "match" as const }, { tool: "security", outcome: "skipped" as const },
    ];
    expect(planStories(results, []).file.map((s) => s.tool)).toEqual(["gh", "git"]);
    const plan = planStories(results, [{ number: 7, body: `text\n${storyMarker("gh")}` }]);
    expect(plan.file.map((s) => s.tool)).toEqual(["git"]);
    expect(plan.open).toEqual([{ tool: "gh", issue: 7 }]);
  });

  it("takes secrets, addresses, private paths and markers out of the difference", () => {
    const raw = "\u001b[31mfail\u001b[0m at /Users/someone/x/a.ts\n/run/ws/repo/tests/a.ts\ntok-SECRET1 me@example.com\n```\n<!-- contracts-nightly: git -->";
    const out = cleanDifference(raw, { redact: (t) => t.replace("fail", "FAIL"), secrets: ["tok-SECRET1"], folders: ["/run/ws/repo"] });
    expect(out).toBe("FAIL at ~/x/a.ts\n./tests/a.ts\n[removed] [removed: an address]\n'''\n<! -- contracts-nightly: git -->");
  });

  it("keeps only the end of a long output, and shows nothing it could not check", () => {
    const long = Array.from({ length: 500 }, (_, i) => `line ${i}`).join("\n");
    const lines = cleanDifference(long, { redact }).split("\n");
    expect(lines).toHaveLength(DIFFERENCE_LINES);
    expect(lines.at(-1)).toBe("line 499");
    const out = cleanDifference("password", { redact: () => { throw new Error("no store"); } });
    expect(out).not.toContain("password");
    expect(out).toContain("not shown");
  });

  it("checks contracts.json again", () => {
    expect(validReport(null)).toBeUndefined();
    const r = validReport({ results: [{ tool: "gh", outcome: "differs", difference: "```x<!--" }, { tool: "BAD TOOL", outcome: "differs" }, { tool: "git", outcome: "odd" }] })!;
    expect(r.results).toEqual([{ tool: "gh", outcome: "differs", difference: "'''x<! --" }]);
  });

  it("has the setting contracts.nightly_tools with a label and help, given to runs", () => {
    expect(ConfigSchema.parse({}).contracts.nightly_tools).toEqual(["git", "npm", "security", "gh"]);
    expect(() => ConfigSchema.parse({ contracts: { nightly_tools: ["a b"] } })).toThrow();
    const d = describeSettings().find((x) => x.key === "contracts.nightly_tools");
    expect(d).toMatchObject({ effect: "new-runs", control: "generated" });
    expect(d?.label).toBeTruthy();
    expect(d?.help).toBeTruthy();
    expect(contractsEnv(true, ["git", "gh"])).toEqual({ FACTORY_CONTRACTS: "on", FACTORY_CONTRACTS_NIGHTLY_TOOLS: "git,gh" });
  });
});
