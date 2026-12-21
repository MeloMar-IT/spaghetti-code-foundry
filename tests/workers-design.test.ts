import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The workers design (#1639) must stay a complete draft whose code paths exist.

const PLAN = "docs/design/workers/PLAN.md";
const raw = readFileSync(PLAN, "utf8");
const flat = raw.replaceAll(/\s+/g, " ");

const HEADINGS = [
  "When to build it",
  "Decisions",
  "What stays central",
  "What a worker holds",
  "How a run moves",
  "Locks",
  "Secrets",
  "Run state and evidence",
  "A lost worker",
  "One machine",
  "Threats",
  "Open questions",
  "Stories after the measurement",
];

describe("workers design (#1639)", () => {
  it("the plan says it is a draft", () => {
    expect(flat).toContain("Nothing in this design is built");
    expect(flat).toContain("#1639");
  });

  it("the plan has its sections in order", () => {
    const found = raw
      .split("\n")
      .filter((l) => l.startsWith("## "))
      .map((l) => l.slice(3).trim());
    const wanted = found.filter((h) => HEADINGS.includes(h));
    expect(wanted).toEqual(HEADINGS);
  });

  it("has five story drafts with criteria", () => {
    const parts = raw.split("\n### ").slice(1);
    for (const n of [2, 3, 4, 5, 6]) {
      const mine = parts.filter((p) => p.startsWith(`${n}. `));
      expect(mine, `story ${n}`).toHaveLength(1);
      expect(mine[0]).toContain("DEPENDS_ON:");
      expect(mine[0]).toContain("Acceptance criteria");
    }
  });

  it("quotes both Done when lines", () => {
    expect(flat).toContain("Two workers take runs from one server, and a lost worker's runs continue on the other.");
    expect(flat).toContain("A one-machine install works as it does today, with no new services.");
  });

  it("every named code path exists", () => {
    const paths = [...raw.matchAll(/`((?:src|tools)\/[\w./-]+)`/g)].map((m) => m[1] ?? "");
    expect(paths.length).toBeGreaterThan(5);
    for (const p of paths) expect(existsSync(p), p).toBe(true);
  });

  it("names the step execution id, the deadlines and the capacity rule", () => {
    expect(flat).toContain("step execution id");
    expect(flat).toContain("visit");
    expect(flat).toContain("Checkpoint upload | 120 s per upload");
    expect(flat).toContain("Capacity** is the number of new runs");
    expect(raw.split("\n").length).toBeLessThan(500);
  });

  it("the design links to it", () => {
    expect(readFileSync("docs/DESIGN.md", "utf8")).toContain("(design/workers/PLAN.md)");
  });
});
