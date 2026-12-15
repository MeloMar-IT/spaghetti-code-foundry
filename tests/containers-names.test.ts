// The readable names of a run's Docker objects (#1512): the slug, the ending, the forms, and the name parts read from run.json.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { OBJECT_NAME_RE } from "../src/containers/args.js";
import { NAME_PART_MAX, containerName, namePart, proxyName, runEnding, runNameParts, runNames } from "../src/containers/names.js";

const INSTALL = "0123456789abcdef0123456789abcdef";
const DOCKER_RULE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/;

const root = realpathSync(mkdtempSync(join(tmpdir(), "containers-names-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("runNames", () => {
  it("names a story run after the repository and the story, with the network like the container and the proxy with -proxy", () => {
    const n = runNames(INSTALL, "r1", { repo: "MeloMar-IT/claude-factory", issue: "1510", flow: "story" });
    expect(n.container).toMatch(/^scf-claude-factory-1510-[0-9a-f]{6}$/);
    expect(n.network).toBe(n.container);
    expect(n.proxy).toBe(`${n.container}-proxy`);
    expect(Object.isFrozen(n)).toBe(true);
    expect(containerName(INSTALL, "r1", { repo: "MeloMar-IT/claude-factory", issue: "1510" })).toBe(n.container);
    expect(proxyName(INSTALL, "r1", { repo: "MeloMar-IT/claude-factory", issue: "1510" })).toBe(n.proxy);
  });

  it("names a run without a story after the flow, and a run with nothing usable `scf-run-<ending>`", () => {
    expect(runNames(INSTALL, "r1", { repo: "o/claude-factory", flow: "release" }).container).toMatch(/^scf-release-[0-9a-f]{6}$/);
    expect(runNames(INSTALL, "r1", { flow: "story" }).container).toMatch(/^scf-story-[0-9a-f]{6}$/);
    expect(runNames(INSTALL, "r1", { flow: "\u{1F600}" }).container).toMatch(/^scf-run-[0-9a-f]{6}$/);
    expect(runNames(INSTALL, "r1").container).toMatch(/^scf-run-[0-9a-f]{6}$/);
  });

  it("names a story without a repository after the flow and the story", () => {
    expect(runNames(INSTALL, "r1", { flow: "story", issue: "42" }).container).toMatch(/^scf-story-42-[0-9a-f]{6}$/);
    expect(runNames(INSTALL, "r1", { repo: "!!!", flow: "story", issue: "42" }).container).toMatch(/^scf-story-42-[0-9a-f]{6}$/);
    expect(runNames(INSTALL, "r1", { issue: "42" }).container).toMatch(/^scf-run-42-[0-9a-f]{6}$/);
  });

  it("uses only the name part of the repository", () => {
    expect(runNames(INSTALL, "r1", { repo: "a/b/Some.Repo_Name", issue: "7" }).container).toMatch(/^scf-some-repo-name-7-/);
    expect(runNames(INSTALL, "r1", { repo: "plain", issue: "7" }).container).toMatch(/^scf-plain-7-/);
  });

  it("ignores a story that is not 1 to 9 digits", () => {
    for (const issue of ["12a", "", "1234567890", "-5", " 5", "5\n", "0x10", "١٢"]) {
      expect(runNames(INSTALL, "r1", { repo: "o/r", issue }).container, JSON.stringify(issue)).toMatch(/^scf-run-[0-9a-f]{6}$/);
    }
    expect(runNames(INSTALL, "r1", { repo: "o/r", issue: "123456789" }).container).toMatch(/^scf-r-123456789-/);
  });

  const hostile: [string, string][] = [
    ["control characters", "re\u0000po\u001b[31m\r\nx\u007f"],
    ["a path", "../../etc/passwd"],
    ["a command", "$(rm -rf /)`id`;&|"],
    ["an option", "--privileged"],
    ["emoji", "\u{1F600}\u{1F680}"],
    ["capitals", "ABC.DEF_GHI"],
    ["an empty text", ""],
    ["10 000 characters", "ab-".repeat(3400)],
    ["10 000 dashes", "-".repeat(10_000)],
    ["a text-direction mark", "‮abc‬"],
  ];
  it.each(hostile)("keeps %s inside Docker's rule, 63 characters and the part limit", (_label, text) => {
    for (const parts of [{ repo: `o/${text}`, issue: "5", flow: text }, { flow: text }, { repo: text, issue: "5" }]) {
      const n = runNames(INSTALL, "r1", parts);
      for (const name of [n.container, n.network, n.proxy]) {
        expect(name).toMatch(DOCKER_RULE);
        expect(name).toMatch(OBJECT_NAME_RE);
        expect(name.length).toBeLessThanOrEqual(63);
      }
      expect(n.container).not.toContain("--");
      const middle = n.container.split("-").slice(1, -1);
      expect(middle.every((p) => p.length <= Math.max(NAME_PART_MAX, 9) && p !== "")).toBe(true);
    }
  });

  it("makes a long input fast", () => {
    const t = performance.now();
    runNames(INSTALL, "r1", { repo: `o/${"a-".repeat(5000)}`, flow: "-".repeat(10_000) });
    expect(performance.now() - t).toBeLessThan(500);
  });

  it("gives the same name for the same input, and other endings for other runs, installs and attempts", () => {
    const p = { repo: "o/claude-factory", issue: "1510" };
    expect(runNames(INSTALL, "r1", p)).toEqual(runNames(INSTALL, "r1", p));
    const endings = new Set([
      runEnding(INSTALL, "r1"),
      runEnding(INSTALL, "r2"),
      runEnding("f".repeat(32), "r1"),
      runEnding(INSTALL, "r1", 1),
      runEnding(INSTALL, "r1", 2),
    ]);
    expect(endings.size).toBe(5);
    expect(runEnding(INSTALL, "r1")).toMatch(/^[0-9a-f]{6}$/);
    expect(runNames(INSTALL, "r1", p, 1).container).not.toBe(runNames(INSTALL, "r1", p, 0).container);
    // two installs that share the first 12 characters still get other names
    expect(runEnding(`${INSTALL.slice(0, 12)}aaaa`, "r1")).not.toBe(runEnding(`${INSTALL.slice(0, 12)}bbbb`, "r1"));
  });

  it("refuses an install id and a run id that are not valid", () => {
    expect(() => runNames("bad install!", "r1")).toThrow(/install/);
    expect(() => runNames("", "r1")).toThrow(/install/);
    expect(() => runNames(INSTALL, "a/b")).toThrow(/run id/);
    expect(() => runNames(INSTALL, "")).toThrow(/run id/);
    expect(() => runNames(INSTALL, "x".repeat(129))).toThrow(/run id/);
    expect(() => runNames(INSTALL, "x".repeat(128))).not.toThrow();
  });
});

describe("namePart", () => {
  it("lower-cases, joins every run of other characters with one dash, trims the dashes and cuts at 24 characters", () => {
    expect(namePart("Claude__Factory!!")).toBe("claude-factory");
    expect(namePart("--a--")).toBe("a");
    expect(namePart("a".repeat(40))).toBe("a".repeat(24));
    expect(namePart(`${"a".repeat(23)}-bbb`)).toBe("a".repeat(23)); // the cut leaves a dash at the end: trimmed again
    expect(namePart("\u{1F600}")).toBe("");
    expect(namePart(5)).toBe("");
    expect(namePart(undefined)).toBe("");
  });
});

describe("runNameParts", () => {
  let count = 0;
  const write = (text: string): string => {
    const dir = join(root, `r${count++}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "run.json"), text);
    return dir;
  };

  it("reads the flow, the repository and the story from the record", () => {
    expect(runNameParts(write(JSON.stringify({ flow: "story", vars: { github_repo: "o/claude-factory", issue: "1510", other: "x" } })))).toEqual({ flow: "story", repo: "o/claude-factory", issue: "1510" });
  });

  it("reads only the fields that are text, and gives {} for a record that cannot be used", () => {
    expect(runNameParts(write(JSON.stringify({ flow: 5, vars: { github_repo: ["x"], issue: 1510 } })))).toEqual({});
    expect(runNameParts(write(JSON.stringify({ flow: "story", vars: "no" })))).toEqual({ flow: "story" });
    expect(runNameParts(write("[]"))).toEqual({});
    expect(runNameParts(write("null"))).toEqual({});
    expect(runNameParts(write("{not json"))).toEqual({});
    expect(runNameParts(join(root, "missing"))).toEqual({});
  });

  it("gives a repository without a slash as it is, which names the repository", () => {
    const parts = runNameParts(write(JSON.stringify({ vars: { github_repo: "plain", issue: "3" } })));
    expect(parts).toEqual({ repo: "plain", issue: "3" });
    expect(runNames(INSTALL, "r1", parts).container).toMatch(/^scf-plain-3-/);
  });
});
