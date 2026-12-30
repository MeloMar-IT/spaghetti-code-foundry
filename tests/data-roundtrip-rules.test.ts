// The quick part of the round-trip rules (#1046): the samples cover the whole catalogue, every release keeps a bundle
// fixture, and every fixture still imports. The full round trip is in tests/large/data-roundtrip.test.ts.
// test-budget: every fixture of the older versions is imported in full (about 27 s); that import is the check, so no case is cut.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { CATALOGUE, matchItem } from "../src/data/catalogue.js";
import { LARGE_TESTS } from "../vitest.config.js";
import { checkFixtureImport, fixtureContents, fixtureNames, fixturesOfVersion } from "./data-bundle-fixtures.js";
import { dataSamples, SHADOWED } from "./data-samples.js";

const version = (JSON.parse(readFileSync(resolve("package.json"), "utf8")) as { version: string }).version;

describe("samples", () => {
  const samples = dataSamples({ user: "/Users/example", data: "/Users/example/.spaghetti-code-foundry" });

  it("has one for every item of the catalogue, and each path belongs to its item", () => {
    const without = CATALOGUE.filter((i) => !samples.some((s) => s.item.id === i.id));
    expect(without.map((i) => i.id).sort()).toEqual([...SHADOWED].sort());
    expect(without.every((i) => i.kind === "cache")).toBe(true);
    const wrong = samples.flatMap((s) => {
      const got = matchItem(s.path, s.link ? "link" : "file")?.id;
      return got === s.item.id ? [] : [`${s.path}: ${got} instead of ${s.item.id}`];
    });
    expect(wrong).toEqual([]);
    expect(new Set(samples.map((s) => s.path)).size).toBe(samples.length);
  });
});

describe("bundle fixtures of earlier versions", () => {
  it("keeps one for the version of package.json: a release adds one with scripts/make-bundle-fixture.ts", () => {
    expect(fixturesOfVersion(fixtureNames(), version)).not.toEqual([]);
  });

  it.each(fixtureNames())("imports %s", async (name) => {
    await checkFixtureImport(name, version);
  });

  it("holds every older schema version, so each migrator runs on a bundle", async () => {
    const upgraded = new Set<string>();
    for (const name of fixtureNames()) for (const u of (await checkFixtureImport(name, version)).upgraded) upgraded.add(`${u.item} ${u.from}`);
    const older = CATALOGUE.flatMap((i) => Array.from({ length: i.schema.version - 1 }, (_, n) => `${i.id} ${n + 1}`));
    expect(older.filter((o) => !upgraded.has(o))).toEqual([]);
  });

  it("names only made-up folders", async () => {
    for (const name of fixtureNames()) {
      const { manifest, files } = await fixtureContents(name);
      const text = [JSON.stringify(manifest), ...[...files.values()].map(String)].join("\n");
      const folders = [...text.matchAll(/\/(?:Users|home|private|var)\/[\w.-]+/g)].map((m) => m[0]);
      expect([...new Set(folders)], name).toEqual(["/Users/example"]);
    }
  });
});

describe("the large lane", () => {
  it("has the round-trip test, so the update rehearsal runs it", () => {
    expect(LARGE_TESTS).toBe("tests/large/**/*.test.ts");
    expect(readFileSync(resolve("tests/large/data-roundtrip.test.ts"), "utf8")).toContain("describe(");
    expect(readFileSync(resolve("package.json"), "utf8")).toContain('"test:large": "SCF_TEST_LARGE=1 vitest run --project large"');
  });
});
