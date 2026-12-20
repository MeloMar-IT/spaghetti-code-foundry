import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SCAN_ORDER_MAX } from "../src/sonar-skill.js";

// The scan cursor commands of tools/sonar-skill alone (#1505): the file work, without a git repository. The order itself is tested in
// tests/sonar-skill.test.ts, the step that uses the commands in tests/sonar-skill-pending.test.ts.
let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "scf-skill-cursor-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const numbered = (n: number) => `sonar-skill/2026120${n}-170000-ab12`;
const locks = () => join(tmp, "locks");
const cursorDir = () => join(locks(), "acme_app", ".sonar-skill");
const cursorPath = () => join(cursorDir(), "cursor.json");
const plantCursor = (dir: string, last: string) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "cursor.json"), JSON.stringify({ last }));
};
/** This process's environment without any live run's values: the tool never sees the real lock folder. */
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(FACTORY_|SCF_)/.test(k)));
const tool = (args: string[], input = "") =>
  execFileSync("node", [resolve("tools/sonar-skill"), ...args], {
    cwd: tmp,
    encoding: "utf8",
    input,
    timeout: 30_000,
    env: { ...cleanEnv(), FACTORY_LOCK_DIR: locks(), SCF_LOCK_DIR: locks(), FACTORY_VAR_GITHUB_REPO: "acme/app" },
  });
const order = () => tool(["scan-order", tmp], `${numbered(2)}\n${numbered(1)}\n`);
const oldestFirst = `${numbered(1)}\n${numbered(2)}\n`;

describe("sonar-skill: scan cursor file", () => {
  it("records a skill branch and nothing else", () => {
    expect(() => tool(["scan-mark", tmp, "main"])).toThrow();
    expect(existsSync(cursorPath())).toBe(false);
    tool(["scan-mark", tmp, numbered(1)]);
    expect(order()).toBe(`${numbered(2)}\n${numbered(1)}\n`);
  });

  it("does not follow a linked cursor file, and does not block on a FIFO", () => {
    plantCursor(join(tmp, "outside"), numbered(1));
    mkdirSync(cursorDir(), { recursive: true });
    symlinkSync(join(tmp, "outside", "cursor.json"), cursorPath());
    expect(order()).toBe(oldestFirst);
    rmSync(cursorPath());
    execFileSync("mkfifo", [cursorPath()]);
    expect(order()).toBe(oldestFirst);
  });

  it.each(["repository", ".sonar-skill"])("does not read or write through a linked %s folder", (which) => {
    const outside = join(tmp, "outside");
    const inside = which === "repository" ? join(outside, ".sonar-skill") : outside;
    const link = which === "repository" ? join(locks(), "acme_app") : cursorDir();
    plantCursor(inside, numbered(1));
    mkdirSync(join(link, ".."), { recursive: true });
    symlinkSync(outside, link);
    expect(order()).toBe(oldestFirst);
    expect(() => tool(["scan-mark", tmp, numbered(2)])).toThrow();
    expect(JSON.parse(readFileSync(join(inside, "cursor.json"), "utf8"))).toEqual({ last: numbered(1) });
  });
});

describe("sonar-skill: scan-order above 1,000,000 characters (#1605)", () => {
  const names = Array.from({ length: 15_000 }, (_, i) => `sonar-skill/${String(i).padStart(6, "0")}-${"a".repeat(50)}`);
  // newest first: the order of the input does not matter
  const input = `${[...names].reverse().join("\n")}\n`;
  const afterMarking = (i: number) => {
    tool(["scan-mark", tmp, names[i] ?? ""]);
    return tool(["scan-order", tmp], input).trimEnd().split("\n");
  };

  it("goes on after the last branch over repeated runs and wraps", () => {
    expect(input.length).toBeGreaterThan(1_000_000);
    const first = afterMarking(11_999);
    expect(first).toHaveLength(SCAN_ORDER_MAX);
    expect(first).toEqual([...names.slice(12_000), ...names.slice(0, 2000)]);
    expect(afterMarking(names.indexOf(first.at(-1) ?? ""))[0]).toBe(names[2000]);
    expect(afterMarking(14_999)[0]).toBe(names[0]);
  });
});
