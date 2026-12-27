import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closedIssues, faultCheckIssues, readTagLinks, readTagRefs, readTagRelease, releasesClosing, releaseTagsDir, writeTagRefs, writeTagRelease } from "../src/release/tag-claims.js";

const REPO = "acme/shop";
const SHA = "b".repeat(40);
const NAME = "release-2026-01-10";
const AT = "2026-01-09T00:00:00.000Z";
const MADE = "2026-01-10T00:00:00.000Z";
const upTo = (n: number): number[] => Array.from({ length: n }, (_, i) => i + 1);

let home: string | undefined;
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "release-tag-refs-"));
  process.env.FACTORY_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  if (home) rmSync(home, { recursive: true, force: true });
});

const refsFile = (): string => {
  const root = releaseTagsDir();
  const [dir] = readdirSync(root).filter((d) => d !== "state.json");
  return join(root, dir ?? "", "refs", SHA.slice(0, 2), SHA);
};
const big = (): void => writeTagRelease(REPO, SHA, { state: "wait", name: NAME, at: AT, madeAt: MADE, closes: upTo(150), checks: upTo(120) });

describe("references of a release beyond 100", () => {
  it("reads every Closes and Fault check line, up to 10,000", () => {
    const lines = (word: string, n: number): string => upTo(n).map((i) => `${word} #${i}`).join("\n");
    expect(closedIssues(lines("Closes", 150))).toEqual(upTo(150));
    expect(faultCheckIssues(lines("Fault check", 150))).toEqual(upTo(150));
    expect(closedIssues(lines("Closes", 10_001))).toHaveLength(10_000);
  });

  it("keeps 100 in the record and the links, and all of them in the refs file", () => {
    big();
    expect(readTagRelease(REPO, SHA)?.closes).toHaveLength(100);
    expect(readTagRelease(REPO, SHA)?.checks).toHaveLength(100);
    expect(readTagLinks(REPO, SHA)?.closes).toHaveLength(100);
    expect(readTagLinks(REPO, SHA)?.checks).toHaveLength(100);
    expect(readTagRefs(REPO, SHA)).toMatchObject({ name: NAME, madeAt: MADE });
    const [r] = releasesClosing(REPO);
    expect(r?.rec.closes).toHaveLength(150);
    expect(r?.rec.checks).toHaveLength(120);
  });

  it("keeps them when the record is completed from its stored 100, or rewritten without lists", () => {
    big();
    const rec = readTagRelease(REPO, SHA);
    expect(rec).toBeDefined();
    if (!rec) return;
    writeTagRelease(REPO, SHA, { ...rec, state: "made", madeAt: MADE });
    expect(releasesClosing(REPO)[0]?.rec.closes).toHaveLength(150);
    writeTagRelease(REPO, SHA, { state: "made", name: NAME, at: AT });
    expect(releasesClosing(REPO)[0]?.rec.closes).toHaveLength(150);
    expect(releasesClosing(REPO)[0]?.rec.checks).toHaveLength(120);
  });

  it("ignores the refs of another tag", () => {
    big();
    writeTagRelease(REPO, SHA, { state: "made", name: "release-2026-01-11", at: AT, madeAt: MADE, closes: [3] });
    expect(releasesClosing(REPO)[0]?.rec.closes).toEqual([3]);
    writeTagRelease(REPO, SHA, { state: "made", name: NAME, at: AT, madeAt: "2026-01-12T00:00:00.000Z", closes: [4] });
    expect(releasesClosing(REPO)[0]?.rec.closes).toEqual([4]);
  });

  it("ignores a damaged refs file and falls back to the links", () => {
    big();
    writeFileSync(refsFile(), "x");
    expect(readTagRefs(REPO, SHA)).toBeUndefined();
    expect(releasesClosing(REPO)[0]?.rec.closes).toHaveLength(100);
    writeFileSync(refsFile(), JSON.stringify({ name: NAME, madeAt: MADE, closes: [0], checks: [] }));
    expect(readTagRefs(REPO, SHA)).toBeUndefined();
    expect(releasesClosing(REPO)[0]?.rec.checks).toHaveLength(100);
  });

  it("writes no refs file for a small release", () => {
    writeTagRelease(REPO, SHA, { state: "wait", name: NAME, at: AT, madeAt: MADE, closes: upTo(100), checks: [1] });
    expect(readTagRefs(REPO, SHA)).toBeUndefined();
    expect(releasesClosing(REPO)[0]?.rec.closes).toHaveLength(100);
  });

  it("keeps the full lists when a stop comes before the record, and an older recovery writes only the capped record", () => {
    // Before the tag: the full lists are saved; the pending record keeps 100 of each (what an older Foundry can read and recover).
    writeTagRefs(REPO, SHA, { name: NAME, madeAt: MADE, closes: upTo(150), checks: upTo(120) });
    expect(readTagRefs(REPO, SHA)).toMatchObject({ closes: upTo(150), checks: upTo(120) });
    // The older recovery rebuilds the record and the links from the capped pending record.
    writeTagRelease(REPO, SHA, { state: "wait", name: NAME, at: AT, madeAt: MADE, closes: upTo(100), checks: upTo(100) });
    expect(readTagRelease(REPO, SHA)?.closes).toHaveLength(100);
    expect(readTagLinks(REPO, SHA)?.checks).toHaveLength(100);
    expect(releasesClosing(REPO)[0]?.rec.closes).toHaveLength(150);
    expect(releasesClosing(REPO)[0]?.rec.checks).toHaveLength(120);
  });

  it("a refused refs write leaves the earlier refs file as it was", () => {
    writeTagRefs(REPO, SHA, { name: NAME, madeAt: MADE, closes: upTo(150), checks: [] });
    expect(() => writeTagRefs(REPO, SHA, { name: NAME, madeAt: MADE, closes: [...upTo(100), 0], checks: [] })).toThrow();
    expect(readTagRefs(REPO, SHA)?.closes).toHaveLength(150);
  });

  it("refuses invalid oversized lists before writing anything", () => {
    const closes = [...upTo(100), 0];
    expect(() => writeTagRelease(REPO, SHA, { state: "wait", name: NAME, at: AT, madeAt: MADE, closes })).toThrow();
    expect(readTagRelease(REPO, SHA)).toBeUndefined();
    expect(readTagLinks(REPO, SHA)).toBeUndefined();
  });
});
