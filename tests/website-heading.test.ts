import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript without types
import { headingOf } from "../website/lib/markdown.mjs";

describe("headingOf", () => {
  const title = (line: string) => headingOf(line)?.[2];
  it("drops the closing hashes and the space around the title", () => {
    expect(title("## A title ##  ")).toBe("A title");
    expect(title("## C# and ##b")).toBe("C# and ##b");
    expect(title("## ###")).toBe("");
  });
  it("is not a heading without a space after the hashes", () => {
    expect(headingOf("##title")).toBeNull();
    expect(headingOf("####### seven")).toBeNull();
  });
});
