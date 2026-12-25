import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FAULT_MARKER, issueLine } from "../tools/release-issue-line.mjs";
import { faultMarker } from "../src/product-faults/stories.js";

// The line a release pull request body gets for one issue (#1806): a fault's bug story is named, not closed.

describe("issueLine", () => {
  it("closes an ordinary story when the release merges", () => {
    expect(issueLine(5, "Add a feature\n\nSome text")).toBe("Closes #5");
  });

  it("names the bug story of a product fault without a closing keyword", () => {
    const story = `The product reported a fault.\n\n${faultMarker("acme/shop", "a".repeat(64))}`;
    expect(issueLine(7, story)).toBe("Fault check #7");
    expect(story).toContain(FAULT_MARKER);
  });
});

// The tool itself, run as the release step runs it, with a fake `story` that answers a body for each issue number.
describe("the tool", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "release-issue-line-"));
    writeFileSync(join(dir, "story"), [
      "#!/usr/bin/env node",
      `const n = process.env.FACTORY_VAR_ISSUE;`,
      `if (n === "9") { process.stderr.write("story: no\\n"); process.exit(1); }`,
      `process.stdout.write(n === "7" ? "x\\n${FAULT_MARKER}abc -->\\n" : "plain\\n");`,
    ].join("\n"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = (n: string) => spawnSync("node", [resolve("tools/release-issue-line.mjs"), n], { env: { ...process.env, FACTORY_TOOLS: dir }, encoding: "utf8" });

  it("prints Closes for an ordinary story and Fault check for a fault story", () => {
    expect(run("5").stdout).toBe("Closes #5\n");
    expect(run("7").stdout).toBe("Fault check #7\n");
  });

  it("fails, and prints no line, when the story cannot be read or the number is bad", () => {
    const unread = run("9");
    expect(unread.status).toBe(1);
    expect(unread.stdout).toBe("");
    expect(run("x; rm").status).toBe(1);
  });
});
