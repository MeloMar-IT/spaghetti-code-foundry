import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closedIssues, faultCheckIssues, keepForRecovery, readTagLinks, readTagRefs, readTagRefsChecked, readTagRelease, releasesClosing, releaseTagsDir, writeTagRefs, writeTagRelease, type TagReleaseRecord } from "../src/release/tag-claims.js";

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
const linksFile = (): string => join(refsFile(), "..", "..", "..", "links", SHA.slice(0, 2), SHA);
const bodyOf = (closes: number, checks: number): string => [...upTo(closes).map((i) => `Closes #${i}`), ...upTo(checks).map((i) => `Fault check #${i}`)].join("\n");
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

  it("reports a damaged refs file and falls back to the links", () => {
    big();
    // an older finalizer drops the body: nothing to rebuild from
    writeFileSync(refsFile(), "x");
    expect(readTagRefs(REPO, SHA)).toBeUndefined();
    expect(releasesClosing(REPO)[0]?.rec.closes).toHaveLength(100);
    expect(releasesClosing(REPO)[0]?.incomplete).toBe("damaged");
    writeFileSync(refsFile(), JSON.stringify({ name: NAME, madeAt: MADE, closes: [0], checks: [] }));
    expect(readTagRefs(REPO, SHA)).toBeUndefined();
    expect(releasesClosing(REPO)[0]?.rec.checks).toHaveLength(100);
    expect(releasesClosing(REPO)[0]?.incomplete).toBe("damaged");
  });

  it("writes no refs file for a small release, and reports nothing", () => {
    writeTagRelease(REPO, SHA, { state: "wait", name: NAME, at: AT, madeAt: MADE, closes: upTo(100), checks: [1] });
    expect(readTagRefs(REPO, SHA)).toBeUndefined();
    expect(releasesClosing(REPO)[0]?.rec.closes).toHaveLength(100);
    expect(releasesClosing(REPO)[0]?.incomplete).toBeUndefined();
    expect(readTagLinks(REPO, SHA)?.more).toBeUndefined();
  });

  it("marks the links with more, keeps the marker through a capped rewrite, and keeps the old keys and the 100 limit", () => {
    big();
    expect(readTagLinks(REPO, SHA)?.more).toBe(true);
    expect(releasesClosing(REPO)[0]?.incomplete).toBeUndefined();
    const rec = readTagRelease(REPO, SHA);
    if (!rec) throw new Error("no record");
    writeTagRelease(REPO, SHA, { ...rec, state: "made" });
    const links = JSON.parse(readFileSync(linksFile(), "utf8")) as Record<string, unknown>;
    expect(Object.keys(links).sort((a, b) => a.localeCompare(b))).toEqual(["at", "checks", "closes", "madeAt", "more", "name"]);
    expect(links.more).toBe(true);
    expect(links.closes).toHaveLength(100);
    expect(links.checks).toHaveLength(100);
  });

  it("reports a missing refs file only when the links say the full lists are needed", () => {
    big();
    rmSync(refsFile());
    expect(releasesClosing(REPO)[0]).toMatchObject({ incomplete: "missing" });
    expect(releasesClosing(REPO)[0]?.rec.closes).toHaveLength(100);
    expect(readTagRefsChecked(REPO, SHA)).toEqual({ kind: "none" });
  });

  it("reports the refs of another tag when the links say the full lists are needed", () => {
    big();
    writeTagRefs(REPO, SHA, { name: "release-2026-01-11", madeAt: MADE, closes: upTo(150), checks: [] });
    expect(releasesClosing(REPO)[0]?.incomplete).toBe("other-tag");
    expect(releasesClosing(REPO)[0]?.rec.closes).toHaveLength(100);
  });

  it("reports a refs file that cannot be read", () => {
    big();
    rmSync(refsFile());
    mkdirSync(refsFile());
    expect(readTagRefsChecked(REPO, SHA)).toEqual({ kind: "unreadable" });
    expect(releasesClosing(REPO)[0]?.incomplete).toBe("unreadable");
  });

  it("rebuilds the full lists from the stored body when the refs file is damaged", () => {
    big();
    const rec = readTagRelease(REPO, SHA);
    if (!rec) throw new Error("no record");
    writeTagRelease(REPO, SHA, { ...rec, body: bodyOf(150, 120) });
    writeFileSync(refsFile(), "x");
    const [r] = releasesClosing(REPO);
    expect(r?.rec.closes).toHaveLength(150);
    expect(r?.rec.checks).toHaveLength(120);
    expect(r?.incomplete).toBeUndefined();
    expect(readTagRefsChecked(REPO, SHA)).toEqual({ kind: "damaged" }); // the reader never writes
  });

  it("keepForRecovery repairs a damaged or missing refs file from the body", () => {
    big();
    const rec: TagReleaseRecord = { state: "wait", name: NAME, at: AT, madeAt: MADE, body: bodyOf(150, 120) };
    writeFileSync(refsFile(), "x");
    expect(keepForRecovery(REPO, SHA, rec)).toBeUndefined();
    expect(readTagRefs(REPO, SHA)?.closes).toHaveLength(150);
    rmSync(refsFile());
    expect(keepForRecovery(REPO, SHA, rec)).toBeUndefined();
    expect(readTagRefs(REPO, SHA)?.checks).toHaveLength(120);
  });

  it("keepForRecovery leaves good refs, small bodies and records without a body alone", () => {
    big();
    const before = readFileSync(refsFile(), "utf8");
    expect(keepForRecovery(REPO, SHA, { state: "wait", name: NAME, at: AT, madeAt: MADE, body: bodyOf(150, 120) })).toBeUndefined();
    expect(readFileSync(refsFile(), "utf8")).toBe(before);
    writeFileSync(refsFile(), "x");
    expect(keepForRecovery(REPO, SHA, { state: "wait", name: NAME, at: AT, madeAt: MADE, body: bodyOf(5, 0) })).toBeUndefined();
    expect(keepForRecovery(REPO, SHA, { state: "wait", name: NAME, at: AT, madeAt: MADE })).toBeUndefined();
    expect(readFileSync(refsFile(), "utf8")).toBe("x");
  });

  it("keepForRecovery returns the body and does not throw when the repair write fails", () => {
    big();
    const body = bodyOf(150, 0);
    rmSync(refsFile());
    mkdirSync(refsFile()); // a write onto a folder fails
    expect(keepForRecovery(REPO, SHA, { state: "wait", name: NAME, at: AT, madeAt: MADE, body })).toBe(body);
    expect(readTagRefsChecked(REPO, SHA)).toEqual({ kind: "unreadable" });
    // a refs folder that is a file: the write cannot even start
    const folder = join(refsFile(), "..");
    rmSync(folder, { recursive: true });
    writeFileSync(folder, "x");
    expect(keepForRecovery(REPO, SHA, { state: "wait", name: NAME, at: AT, madeAt: MADE, body })).toBe(body);
  });

  it("mixed versions: links without the marker still use good refs, and damaged refs are reported", () => {
    big();
    const links = readTagLinks(REPO, SHA);
    if (!links) throw new Error("no links");
    const { more: _m, ...old } = links;
    writeFileSync(linksFile(), JSON.stringify(old)); // an older writer drops the marker
    expect(releasesClosing(REPO)[0]?.rec.closes).toHaveLength(150);
    expect(releasesClosing(REPO)[0]?.incomplete).toBeUndefined();
    writeFileSync(refsFile(), "x");
    expect(releasesClosing(REPO)[0]?.incomplete).toBe("damaged");
    // the next write of the release adds the marker again
    writeTagRefs(REPO, SHA, { name: NAME, madeAt: MADE, closes: upTo(150), checks: upTo(120) });
    writeTagRelease(REPO, SHA, { state: "made", name: NAME, at: AT, madeAt: MADE, closes: upTo(100), checks: upTo(100) });
    expect(readTagLinks(REPO, SHA)?.more).toBe(true);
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

  it("a refs file with a duplicated issue is damaged: the body decides, or the release is reported", () => {
    big();
    const dup = [...upTo(149), 149];
    writeFileSync(refsFile(), JSON.stringify({ name: NAME, madeAt: MADE, closes: dup, checks: upTo(120) }));
    expect(readTagRefsChecked(REPO, SHA)).toEqual({ kind: "damaged" });
    expect(releasesClosing(REPO)[0]?.incomplete).toBe("damaged");
    expect(releasesClosing(REPO)[0]?.rec.closes).toHaveLength(100);
    // with the stored body (150 Closes lines) the body's lists are used, and the repair writes them back exactly
    const rec = readTagRelease(REPO, SHA);
    if (!rec) throw new Error("no record");
    const body = bodyOf(150, 120);
    writeTagRelease(REPO, SHA, { ...rec, body });
    expect(releasesClosing(REPO)[0]?.rec.closes).toEqual(upTo(150));
    expect(releasesClosing(REPO)[0]?.incomplete).toBeUndefined();
    expect(keepForRecovery(REPO, SHA, { ...rec, body })).toBeUndefined();
    expect(readTagRefsChecked(REPO, SHA)).toMatchObject({ kind: "ok", refs: { closes: upTo(150) } });
  });

  it("refs that miss an issue of the body are not trusted: the body's lists are used and repaired", () => {
    big();
    const rec = readTagRelease(REPO, SHA);
    if (!rec) throw new Error("no record");
    const body = bodyOf(150, 120);
    writeTagRefs(REPO, SHA, { name: NAME, madeAt: MADE, closes: upTo(149), checks: upTo(120) }); // valid JSON, 150 is missing
    expect(releasesClosing(REPO)[0]?.rec.closes).toHaveLength(149);
    writeTagRelease(REPO, SHA, { ...rec, body });
    expect(releasesClosing(REPO)[0]?.rec.closes).toEqual(upTo(150));
    expect(keepForRecovery(REPO, SHA, { ...rec, body })).toBeUndefined();
    expect(readTagRefs(REPO, SHA)?.closes).toEqual(upTo(150));
  });

  it("refs that do not hold the links' issues are damaged, even without a body", () => {
    big();
    const far = Array.from({ length: 150 }, (_, i) => i + 101);
    writeTagRefs(REPO, SHA, { name: NAME, madeAt: MADE, closes: far, checks: upTo(120) });
    expect(releasesClosing(REPO)[0]?.incomplete).toBe("damaged");
    expect(releasesClosing(REPO)[0]?.rec.closes).toHaveLength(100);
  });

  it("a record from before the marker (no more in the links, refs deleted) is rebuilt from its body, and the marker follows", () => {
    big();
    const rec = readTagRelease(REPO, SHA);
    if (!rec) throw new Error("no record");
    const body = bodyOf(150, 120);
    writeTagRelease(REPO, SHA, { ...rec, body });
    const links = readTagLinks(REPO, SHA);
    if (!links) throw new Error("no links");
    const { more: _m, ...old } = links;
    writeFileSync(linksFile(), JSON.stringify(old)); // written by a Foundry before #1994
    rmSync(refsFile());
    expect(releasesClosing(REPO)[0]?.rec.closes).toEqual(upTo(150));
    expect(releasesClosing(REPO)[0]?.incomplete).toBeUndefined();
    expect(keepForRecovery(REPO, SHA, { ...rec, body })).toBeUndefined();
    writeTagRelease(REPO, SHA, { ...rec, state: "made", closes: upTo(100), checks: upTo(100) });
    expect(readTagLinks(REPO, SHA)?.more).toBe(true);
    expect(readTagRefs(REPO, SHA)?.closes).toEqual(upTo(150));
  });

  it("a finished record that keeps its body after a failed repair gets the marker from the body (#2002)", () => {
    big();
    const rec = readTagRelease(REPO, SHA);
    if (!rec) throw new Error("no record");
    const links = readTagLinks(REPO, SHA);
    if (!links) throw new Error("no links");
    const { more: _m, ...old } = links;
    writeFileSync(linksFile(), JSON.stringify(old));
    rmSync(refsFile());
    writeTagRelease(REPO, SHA, { ...rec, state: "made", closes: upTo(100), checks: upTo(100), body: bodyOf(150, 120) });
    expect(readTagLinks(REPO, SHA)?.more).toBe(true);
    expect(readTagRefsChecked(REPO, SHA)).toEqual({ kind: "none" });
    const first = releasesClosing(REPO)[0];
    expect(first?.rec.closes).toEqual(upTo(150));
    expect(first?.rec.checks).toEqual(upTo(120));
    expect(first?.incomplete).toBeUndefined();
    writeTagRelease(REPO, SHA, { ...rec, state: "made", closes: upTo(100), checks: upTo(100) });
    expect(readTagLinks(REPO, SHA)?.more).toBe(true);
    expect(releasesClosing(REPO)[0]?.incomplete).toBe("missing");
  });

  it("a short body or a first-tag body does not set the marker (#2002)", () => {
    writeTagRelease(REPO, SHA, { state: "made", name: NAME, at: AT, madeAt: MADE, closes: [1], body: bodyOf(5, 0) });
    expect(readTagLinks(REPO, SHA)?.more).toBeUndefined();
    writeTagRelease(REPO, SHA, { state: "made", name: NAME, at: AT, madeAt: MADE, closes: [1], first: true, body: bodyOf(150, 0) });
    expect(readTagLinks(REPO, SHA)?.more).toBeUndefined();
    expect(releasesClosing(REPO)[0]?.incomplete).toBeUndefined();
  });

  it("refuses invalid oversized lists before writing anything", () => {
    const closes = [...upTo(100), 0];
    expect(() => writeTagRelease(REPO, SHA, { state: "wait", name: NAME, at: AT, madeAt: MADE, closes })).toThrow();
    expect(readTagRelease(REPO, SHA)).toBeUndefined();
    expect(readTagLinks(REPO, SHA)).toBeUndefined();
  });
});
