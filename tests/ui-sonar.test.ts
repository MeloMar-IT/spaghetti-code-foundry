import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type FakeElement, installFakeDom } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
// Fixes after a SonarQube scan. The rewritten patterns cannot backtrack for a long time and must still do the same.
let restore: () => void;
let workspace: any;
let move: any;
let words: any;
let dom: any;
beforeAll(async () => {
  restore = installFakeDom();
  workspace = await import("../ui/refinement-workspace.js" as string);
  move = await import("../ui/repo-move.js" as string);
  words = await import("../ui/simple-words.js" as string);
  dom = await import("../ui/dom.js" as string);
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

describe("markdown links in plain text", () => {
  // the pattern the scan replaced
  const old = /\[([^\]]*)\]\([^)]*\)/g;
  it("keeps what the pattern kept", () => {
    for (const t of ["[a](u)", "[a [b](u) c", "[a] [b](u)", "[a](u [b](v)", "[a](", "](u) [", "[](u)x[y](v)z", "[[a]](u)", "[a]b](u)"]) {
      expect(words.plainText(t), t).toBe(words.plainText(t.replace(old, "$1")));
    }
    expect(words.plainText("see [the page](https://example.com) now")).toBe("see the page now");
  });
  it("is quick on many opening brackets", () => {
    expect(words.plainText("[".repeat(200_000), 5)).toBe("[[[[\u2026");
  });
});

describe("showUnexpected", () => {
  it("logs the error and shows it", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const error = new Error("it broke");
    dom.showUnexpected(error);
    const box = document.getElementById("toast") as unknown as FakeElement;
    expect(box.textContent).toBe("Something went wrong. it broke");
    expect(box.getAttribute("role")).toBe("alert");
    expect(log).toHaveBeenCalledWith(error);
    box.replaceChildren();
    log.mockRestore();
  });
});
