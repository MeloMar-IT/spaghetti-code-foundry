import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { quarantineLines, quarantineStory, upkeepQuarantines } from "../src/quarantine.js";
// @ts-expect-error a plain JavaScript tool without types
import { byTest, cutShort, excused, note } from "../tools/quarantine.mjs";

type Tests = Record<string, { since?: string; until?: string; issue?: number; target: string; test: string; targets: string[]; runs: { run: string; at: string }[] }>;
const NOW = Date.parse("2027-01-01T12:00:00Z");
const failing = (target = "tests/a.test.ts", test = "a slow") => byTest([{ target, test }]).tests;
const three = (tests: Tests, f = failing(), max = 5, words = ""): string[] =>
  ["r1", "r2", "r3"].flatMap((run) => note(tests, f, { run, now: NOW, max, words }));
const KEY = "tests/a.test.ts\ta slow";

describe("quarantine: counting and excusing", () => {
  it("quarantines after load failures in three runs, not before; one run counts once", () => {
    const tests: Tests = {};
    for (const run of ["r1", "r1", "r2"]) note(tests, failing(), { run, now: NOW, max: 5 });
    expect(tests[KEY]!.since).toBeUndefined();
    expect(note(tests, failing(), { run: "r3", now: NOW, max: 5 }).join()).toContain("quarantined");
    expect(tests[KEY]!.until).toBe("2027-01-15T12:00:00.000Z");
  });

  it("keeps the cap", () => {
    const tests: Tests = {};
    three(tests, failing(), 1);
    expect(three(tests, failing("tests/b.test.ts"), 1).join()).toContain("quarantine_max");
    expect(Object.values(tests).filter((e) => e.since)).toHaveLength(1);
  });

  it("never quarantines a protected test, by default or by setting", () => {
    for (const target of ["tests/security.test.ts", "tests/auth/x.test.ts", "tests/delivery.test.ts", "com.acme.merge.FooTest"]) {
      const tests: Tests = {};
      expect(three(tests, failing(target)).join(), target).toContain("never quarantined");
      expect(Object.values(tests)[0]!.since, target).toBeUndefined();
    }
    const tests: Tests = {};
    three(tests, failing("tests/billing.test.ts"), 5, "billing");
    expect(Object.values(tests)[0]!.since).toBeUndefined();
  });

  it("excuses only a test with a repair story, and knows it however a report writes it", () => {
    const tests: Tests = {};
    three(tests);
    const asJson = byTest([{ target: "tests/a.test.ts", test: "a slow" }]).tests;
    expect(excused(tests, asJson, { max: 5 })).toEqual([]);
    tests[KEY]!.issue = 7;
    expect(excused(tests, asJson, { max: 5 })).toHaveLength(1);
    expect(excused(tests, asJson, { max: 5, words: "tests/a" })).toEqual([]);
    expect(excused(tests, failing("tests/a.test.ts", "a > other"), { max: 5 })).toEqual([]);
  });

  it("does not excuse a run that may have left tests out", () => {
    expect(cutShort("all fine", "npm test")).toBe("");
    expect(cutShort("test-silence: stopped — no output", "npm test")).toContain("silence");
    expect(cutShort("[INFO] web ......... SKIPPED", "mvn test")).toContain("Maven");
    expect(cutShort("", "pytest -x")).toContain("first failure");
    expect(cutShort("", "./gradlew test", { gradleSettings: "include 'a', 'b'" })).toContain("Gradle");
    expect(cutShort("", "./gradlew test --continue", { gradleSettings: "include 'a'" })).toBe("");
  });
});

describe("quarantine: the repair story and the end", () => {
  let home: string, created: { title: string; body: string }[], closed: boolean, log: string[];
  const file = () => join(home, "quarantine.json");
  const entries = (): Tests => JSON.parse(readFileSync(file(), "utf8")).repos["o/r"].tests;
  const store = {
    listOpen: async () => ({ issues: [], cut: false }),
    create: async (s: { title: string; body: string }) => (created.push(s), { number: 40 + created.length, html_url: "u" }) as never,
    isClosed: async () => closed,
  };
  const upkeep = (now = NOW, runs: unknown[] = [], label?: string) => upkeepQuarantines({ repo: "O/R", runs: runs as never, runsDir: join(home, "runs"), store, label, log: (m) => log.push(m), now });

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "quarantine-"));
    mkdirSync(join(home, "runs"));
    created = []; closed = false; log = [];
    const tests: Tests = {};
    three(tests);
    writeFileSync(file(), JSON.stringify({ version: 1, repos: { "o/r": { tests } } }));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("files one repair story with the evidence", async () => {
    await upkeep();
    await upkeep();
    expect(created).toHaveLength(1);
    expect(created[0]!.body).toContain("tests/a.test.ts");
    for (const run of ["r1", "r2", "r3"]) expect(created[0]!.body).toContain(run);
    expect(entries()[KEY]!.issue).toBe(41);
    expect(quarantineLines(home, new Date(NOW))).toEqual(["o/r: tests/a.test.ts > a slow — until 2027-01-15, repair story #41"]);
  });

  it("gives the repair story the build label of the watcher", async () => {
    await upkeep(NOW, [], "Factory_go");
    expect(created).toMatchObject([{ labels: ["Factory_go"] }]);
  });

  it("ends when the repair story is closed", async () => {
    await upkeep();
    closed = true;
    await upkeep();
    expect(entries()).toEqual({});
    expect(quarantineLines(home, new Date(NOW))).toEqual([]);
  });

  it("ends when a run pushed the repair to develop", async () => {
    await upkeep();
    await upkeep(NOW, [{ status: "succeeded", vars: { issue: "41" }, finishedAt: "2027-01-02T00:00:00Z", history: [{ id: "push_develop" }] }]);
    expect(entries()).toEqual({});
  });

  it("ends after 14 days", async () => {
    await upkeep();
    await upkeep(NOW + 14 * 86_400_000);
    expect(entries()).toEqual({});
    expect(log.at(-1)).toContain("14 days");
  });

  it("keeps names from the repository harmless in the story", () => {
    const story = quarantineStory("o/r", { target: "a`.test.ts", test: "@all <!-- x -->\n# head", targets: [], runs: [] });
    expect(story.body.replace(story.marker, "")).not.toMatch(/@all|<!--|\n# head/);
  });
});
