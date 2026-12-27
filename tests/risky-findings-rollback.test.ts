// Rollback (#1839): an older Foundry version must not be able to drop the owner's state (question, asked, answered, fixRounds) from
// reliability-findings.json. Every older tool saves through `reliability-findings.json.tmp`; the current tool keeps a folder there.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const NEW_TOOL = resolve("tools/risky-findings.mjs");
const OLD_TOOL = resolve("tests/fixtures/risky-findings-before-1810.mjs");
const FILE = "reliability-findings.json";
const ROUND = { review: 1, findings: [{ id: "F1", severity: "high", scope: "changed", text: "[high] [changed] the file can be lost" }] };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rf-rollback-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function run(tool: string, command: string, review: number, extra: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [tool, command, dir], {
    env: { PATH: process.env.PATH ?? "", FACTORY_RAN_RELIABILITY_REVIEW: String(review), FACTORY_OUT_RELIABILITY_REVIEW: "", ...extra },
    encoding: "utf8",
  });
  return { code: r.status, out: r.stdout + r.stderr };
}
const write = (state: object) => writeFileSync(join(dir, FILE), JSON.stringify(state, null, 2) + "\n");
const read = () => readFileSync(join(dir, FILE), "utf8");
const guardPath = () => join(dir, `${FILE}.tmp`);

describe("an older version and the record of the current one", () => {
  it("cannot change a record that holds the owner's state, and the current tool still reads every key", () => {
    write({ reviews: 1, rounds: [ROUND], asked: ["F1"] });
    expect(run(NEW_TOOL, "record", 2, { RF_NO_ROUND: "1" }).code).toBe(0);
    expect(lstatSync(guardPath()).isDirectory()).toBe(true);
    const before = read();
    const old = run(OLD_TOOL, "record", 3);
    expect(old.code).toBe(0);
    expect(old.out).toContain("not recorded");
    expect(read()).toBe(before);
    expect(JSON.parse(read())).toMatchObject({ reviews: 2, asked: ["F1"] });
    expect(run(NEW_TOOL, "record", 2, { RF_NO_ROUND: "1" }).code).toBe(0);
    expect(JSON.parse(read()).asked).toEqual(["F1"]);
  });

  it("a record saved before the guard existed gets it on the next read", () => {
    write({ reviews: 1, rounds: [ROUND], asked: ["F1"] });
    expect(existsSync(guardPath())).toBe(false);
    expect(run(NEW_TOOL, "record", 1, { RF_NO_ROUND: "1" }).code).toBe(0);
    expect(lstatSync(guardPath()).isDirectory()).toBe(true);
    const before = read();
    expect(run(OLD_TOOL, "record", 2).out).toContain("not recorded");
    expect(read()).toBe(before);
  });

  it("a run without the owner's state stays writable by an older version", () => {
    write({ reviews: 1, rounds: [ROUND] });
    expect(run(NEW_TOOL, "record", 2, { RF_NO_ROUND: "1" }).code).toBe(0);
    expect(existsSync(guardPath())).toBe(false);
    expect(run(OLD_TOOL, "record", 3).out).not.toContain("not recorded");
    expect(JSON.parse(read()).reviews).toBe(3);
  });

  it("a file an older writer left at the guard's place is replaced by the guard", () => {
    write({ reviews: 1, rounds: [ROUND], asked: ["F1"] });
    writeFileSync(guardPath(), "half a record");
    expect(run(NEW_TOOL, "record", 2, { RF_NO_ROUND: "1" }).code).toBe(0);
    expect(lstatSync(guardPath()).isDirectory()).toBe(true);
    expect(JSON.parse(read())).toMatchObject({ reviews: 2, asked: ["F1"] });
  });

  it("the guard holds a file, so a backup that skips empty folders restores it", () => {
    write({ reviews: 1, rounds: [ROUND], asked: ["F1"] });
    run(NEW_TOOL, "record", 1, { RF_NO_ROUND: "1" });
    expect(existsSync(join(guardPath(), "keep"))).toBe(true);
  });
});
