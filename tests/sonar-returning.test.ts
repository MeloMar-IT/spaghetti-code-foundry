import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { formatRule, RULES_BEGIN, RULES_END, RULES_HEADING, type InstructionsFile } from "../src/sonar-learn.js";
import { returningPart, FINDINGS_FILE, type ScanInput } from "../src/sonar-run.js";

// The learned rules found again (#1483), as unit cases: `returningPart` gets a fake findings file and an injected section.
// No server, no process and no git: the section comes from the test hook `instructions`.
const TOKEN = "placeholder-token-value";
const SHA = "1234567890abcdef1234567890abcdef12345678";
let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "sonar-returning-"));
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const learned = (ruleKey: string): InstructionsFile => ({
  name: "CLAUDE.md",
  content: [RULES_BEGIN, RULES_HEADING, "", formatRule({ rule: ruleKey, text: "Advice that is long enough", count: 2 }), RULES_END].join("\n"),
});
const listed = (findings: { key: string; severity: string; rule: string; path: string; line?: number; message: string }[]) =>
  `${JSON.stringify({ version: 1, projectKey: "scf-repo-1", branch: "develop", taskId: "T1", findings }, null, 2)}\n`;

/** A run folder with the findings file `text` (or none) under a name of its own. */
let seq = 0;
const runWith = (text: string | undefined): string => {
  const dir = join(tmp, `run-${++seq}`);
  mkdirSync(dir);
  if (text !== undefined) writeFileSync(join(dir, FINDINGS_FILE), text);
  return dir;
};
const input = (runDir: string, over: Partial<ScanInput> = {}): ScanInput => ({
  runDir,
  projectDir: join(tmp, "no-checkout"),
  state: "on",
  note: "",
  url: "https://example.invalid/sonar",
  projectKey: "scf-repo-1",
  scanner: "local",
  image: "",
  token: TOKEN,
  verify: "CHECKS: yes",
  branch: "develop",
  runId: "r-1",
  env: {},
  commit: SHA,
  ...over,
});

const two = listed([
  { key: "K-1", severity: "High", rule: "ts:S1", path: "src/a.ts", line: 2, message: "bad" },
  { key: "K-2", severity: "Blocker", rule: "ts:S1", path: "src/b.ts", message: "worse" },
  { key: "K-3", severity: "High", rule: "ts:S2", path: "src/c.ts", line: 1, message: "other" },
  { key: "K-4", severity: "Info", rule: "ts:S1", path: "src/d.ts", line: 1, message: "info" },
]);

describe("returningPart (#1483)", () => {
  it("lists the open findings of a rule with a learned line, without Info, and counts them", () => {
    const part = returningPart(input(runWith(two), { instructions: () => learned("ts:S1") }));
    expect(part.count).toBe(2);
    expect(part.text).toContain("**Found again despite a learned rule**");
    expect(part.text.split("\n").filter((l) => l.startsWith("- `"))).toEqual(["- `Blocker` `ts:S1` — `src/b.ts`", "- `High` `ts:S1` — `src/a.ts:2`"]);
  });

  it("names the file that was read, the committed one", () => {
    const part = returningPart(input(runWith(two), { instructions: () => ({ name: "AGENTS.md", content: learned("ts:S1").content }) }));
    expect(part.text).toContain("learned line in `AGENTS.md`");
  });

  it("the committed section decides: a file with no section at the commit gives no part, whatever the folder holds", () => {
    const noSection = { name: "CLAUDE.md" as const, content: "# the committed file, no section\n" };
    expect(returningPart(input(runWith(two), { instructions: () => noSection }))).toEqual({ text: "", count: 0 });
  });

  it("gives no part without a commit, a file, a section, a match or a findings file", () => {
    const none = { text: "", count: 0 };
    expect(returningPart(input(runWith(two), { commit: undefined, instructions: () => learned("ts:S1") }))).toEqual(none);
    expect(returningPart(input(runWith(two), { instructions: () => undefined }))).toEqual(none);
    expect(returningPart(input(runWith(two), { instructions: () => ({ name: "CLAUDE.md", content: "<!-- spaghetti-code-foundry:sonar-rules:begin -->" }) }))).toEqual(none);
    expect(returningPart(input(runWith(two), { instructions: () => learned("ts:S9") }))).toEqual(none);
    expect(returningPart(input(runWith(undefined), { instructions: () => learned("ts:S1") }))).toEqual(none);
    expect(returningPart(input(runWith("not json"), { instructions: () => learned("ts:S1") }))).toEqual(none);
  });

  it("never throws when the reader throws", () => {
    const part = returningPart(
      input(runWith(two), {
        instructions: () => {
          throw new Error("git failed");
        },
      }),
    );
    expect(part).toEqual({ text: "", count: 0 });
  });

  it("the token is not shown in the part", () => {
    const withToken = listed([{ key: "K-5", severity: "High", rule: "ts:S1", path: `src/${TOKEN}.ts`, line: 3, message: "m" }]);
    const part = returningPart(input(runWith(withToken), { instructions: () => learned("ts:S1") }));
    expect(part.count).toBe(1);
    expect(part.text).not.toContain(TOKEN);
  });
});
