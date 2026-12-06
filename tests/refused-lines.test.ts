import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { findRefusedLines, markRefusedLines, markedLines, PERSON_MARK } from "../src/stories/refused-lines.js";

const story = (...lines: string[]) => ["### Acceptance criteria", ...lines.map((l) => `- [ ] ${l}`), "", "### Notes for this codebase", "- text"].join("\n");

describe("findRefusedLines", () => {
  it("finds a line that asks for busy CPU loops", () => {
    const f = findRefusedLines(story("With 16 busy CPU loops running alongside, the test passes 10 times out of 10 under load."));
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ section: "Acceptance criteria" });
    expect(f[0]!.reason).toContain("CPU or memory load");
  });

  it("does not find a normal line", () => {
    expect(findRefusedLines(story("`npm test` passes", "The new setting `quiet` is documented"))).toEqual([]);
  });

  it.each([
    ["`stress --cpu 8` runs next to the test"],
    ["`yes >/dev/null` in the background"],
    ["`security dump-keychain` shows no new item"],
    ["the test runs for 6 hours without a failure"],
    ["it passes 20 out of 20 times under load"],
    ["memory load of 2 GB while the suite runs"],
  ])("finds: %s", (line) => expect(findRefusedLines(story(line))).toHaveLength(1));

  it.each([["stress the importance of the changelog line"], ["the hour of the day is shown"], ["runs in one second"]])("leaves out: %s", (line) =>
    expect(findRefusedLines(story(line))).toEqual([]));

  it("looks only at the Done when, Acceptance criteria and Tests sections", () => {
    const text = ["## Goal", "make 16 busy CPU loops", "## Tests — the cases", "- a case with `stress -c 4`", "## Risks", "- cpu load"].join("\n");
    expect(findRefusedLines(text).map((f) => f.line)).toEqual(["- a case with `stress -c 4`"]);
    expect(findRefusedLines("**Done when**\n- no busy loops pass\n").map((f) => f.section)).toEqual(["Done when"]);
  });

  it("does not find a marked line again", () => {
    expect(findRefusedLines(story(`16 busy CPU loops ${PERSON_MARK}`))).toEqual([]);
  });
});

describe("markRefusedLines", () => {
  it("adds the mark once, to the matching lines only", () => {
    const text = story("16 busy CPU loops run", "`npm test` passes");
    const once = markRefusedLines(text);
    expect(once.text).toContain(`- [ ] 16 busy CPU loops run ${PERSON_MARK}`);
    expect(once.text).toContain("- [ ] `npm test` passes\n");
    expect(once.marked).toEqual(["- [ ] 16 busy CPU loops run"]);
    expect(markRefusedLines(once.text).text).toBe(once.text);
  });

  it("keeps a line of the same words outside the wanted sections", () => {
    const text = ["## Notes", "- 16 busy CPU loops", "## Tests", "- 16 busy CPU loops"].join("\n");
    expect(markRefusedLines(text).text.split("\n")).toEqual(["## Notes", "- 16 busy CPU loops", "## Tests", `- 16 busy CPU loops ${PERSON_MARK}`]);
  });

  it("lists the lines a person marked", () => expect(markedLines(`a\nb ${PERSON_MARK}\nc`)).toEqual(["b"]));
});

describe("tools/refused-lines", () => {
  const run = (mode: string, input: string) => execFileSync(process.execPath, ["tools/refused-lines", mode], { input, encoding: "utf8" });
  it("checks, marks and lists", () => {
    const text = story("16 busy CPU loops run");
    expect(run("check", text)).toMatch(/^REFUSED: 1\n- Acceptance criteria: - \[ \] 16 busy CPU loops run \(agents may never make CPU or memory load\)/);
    expect(run("check", story("`npm test` passes"))).toBe("REFUSED: 0\n");
    expect(run("marked", run("mark", text))).toBe("- [ ] 16 busy CPU loops run\n");
  });
});
