import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { installFakeDom } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
// The patterns that were rewritten so they cannot backtrack for a long time: they must still do the same.
let restore: () => void;
let workspace: any;
let move: any;
let words: any;
beforeAll(async () => {
  restore = installFakeDom();
  workspace = await import("../ui/refinement-workspace.js" as string);
  move = await import("../ui/repo-move.js" as string);
  words = await import("../ui/simple-words.js" as string);
});
afterAll(() => restore());

describe("rewritten patterns", () => {
  it("reads the headings of a brief", () => {
    expect(workspace.briefParts("intro\n##   Two  words  \na\n## \nb\n##no")).toEqual([
      { title: "", body: "intro" },
      { title: "Two  words", body: "a\n## \nb\n##no" },
    ]);
  });
  it("suggests a name without the end slashes and outer dashes", () => {
    expect(move.suggestName("https://example.com/a/my--repo.git//")).toBe("my--repo");
    expect(move.suggestName("/tmp/--x y--")).toBe("x-y");
    expect(move.suggestName("///")).toBe("project");
  });
  it("drops list marks, indents and the space before punctuation", () => {
    expect(words.plainText("Do this :\n\n\n   - one\n\t2) two .\n> three")).toBe("Do this: one two. three");
  });
});
