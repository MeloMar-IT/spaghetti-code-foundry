import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import type { Names } from "../src/monitor/clean.js";
import { mergeAlert, type FaultInvestigation, type ProductFault } from "../src/product-faults/model.js";
import { fileFaultStories, FAULT_HOTFIX_STALE, type FaultStoryDeps } from "../src/product-faults/stories.js";
import { hotfixFile, readFaultStories, readHotfixFile, recordIntake, saveFaultStory } from "../src/product-faults/story-files.js";
import { ConfigSchema } from "../src/config.js";

// A lightweight fixture (#1866): a temporary folder and a fake keychain. No git repository and no fake `gh`: the story store is in-process.

const REPO = "acme/shop";
const NOW = new Date("2026-01-10T12:00:00.000Z");
const NAMES: Names = { target: REPO, users: [], emails: [], repos: [], watchers: [], complete: true };
const INV: FaultInvestigation = { at: "2026-01-09T00:00:00.000Z", verdict: "bug", cause: "The parser drops the last line." };
const CLEAN = { scan: async (t: string) => t };

let kc: FakeKeychain;
let tmp: string;
let file: string;
/** The labels each create carried, in order. */
let created: string[][];
/** The label calls of the store, as `issue:label`. */
let calls: string[];
let acts: string[];
let logs: string[];

beforeEach(() => {
  kc = fakeKeychain();
  tmp = mkdtempSync(join(tmpdir(), "product-fault-recovery-"));
  file = join(tmp, "product-faults.json");
  created = [];
  calls = [];
  acts = [];
  logs = [];
});
afterEach(() => {
  kc.remove();
  rmSync(tmp, { recursive: true, force: true });
});

const fault = (n: number): ProductFault => ({
  ...mergeAlert([], { repo: REPO, title: `TypeError ${n}`, frame: `at f (app.js:${n}:2)`, text: `boom ${n}` }, new Date("2026-01-01T00:00:00.000Z"), (t) => t).fault,
  investigation: { ...INV, at: "2026-01-02T00:00:00.000Z" },
});
const write = (...faults: ProductFault[]) => writeFileSync(file, JSON.stringify({ version: 1, faults }));
const problemOf = (f: ProductFault): string | undefined => readFaultStories(file).map.get(f.id)?.problem;
const backups = (name: string): string[] => readdirSync(tmp).filter((n) => new RegExp(`^product-faults\\.${name}\\.broken-\\d+-[0-9a-f]+\\.json$`).test(n));
const at = NOW.toISOString();

/** The monitor's deps with an in-process store: creates and label calls are recorded, nothing runs in a process. */
function deps(over: Partial<FaultStoryDeps> = {}): FaultStoryDeps {
  return {
    config: () => ConfigSchema.parse({ product_signals: { repositories: { [REPO]: {} } } }),
    names: () => NAMES, guard: () => ({ go: true }), policy: () => ({ buildLabel: "build", allowed: true, hotfix: ["bug"] }),
    signIn: (_r, fn) => fn(), act: (m) => acts.push(m), log: (m) => logs.push(m), record: () => undefined,
    budget: { left: () => 30, spend: () => undefined },
    file, lock: (fn) => fn(), clean: CLEAN, madeToday: () => 0, madeSince: () => 0, visibility: async () => "public",
    store: () => ({
      listAll: async () => ({ issues: [], cut: false }),
      create: async (o) => {
        created.push(o.labels);
        const n = 100 + created.length;
        return { number: n, state: "open", title: o.title, body: o.body, html_url: `https://github.com/${REPO}/issues/${n}`, created_at: NOW.toISOString(), labels: o.labels };
      },
      stateAndLabels: async () => ({ state: "OPEN", labels: [] }),
      setLabels: async (issue, add) => {
        calls.push(`${issue}:${add}`);
      },
    }),
    ...over,
  };
}
const run = (over: Partial<FaultStoryDeps> = {}) => fileFaultStories(NOW, deps(over));

describe("the hotfix file is damaged (#1866)", () => {
  it("recovers from a hotfix file that is not JSON: it is kept once, and the save works", () => {
    const f = fault(1);
    write(f);
    writeFileSync(hotfixFile(file), "not json");
    expect(readHotfixFile(file)).toMatchObject({ broken: true, partial: false });
    expect(readFaultStories(file).partial).toBe(true);
    expect(saveFaultStory(f.id, () => ({ at, urgent: { at, by: "alert" } }), NOW, file)).toBe(true);
    const kept = backups("hotfix");
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(tmp, kept[0]!), "utf8")).toBe("not json");
    expect(readHotfixFile(file).broken).toBe(false);
    expect(readFaultStories(file).map.get(f.id)?.urgent).toMatchObject({ by: "alert" });
  });

  it("recovers from a hotfix file of an unsupported version: the intake is recorded and read back", () => {
    const f = fault(1);
    write(f);
    const old = { version: 2, hotfix: {}, intake: {} };
    writeFileSync(hotfixFile(file), JSON.stringify(old));
    recordIntake(f.id, { at }, NOW, file);
    const kept = backups("hotfix");
    expect(kept).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(tmp, kept[0]!), "utf8"))).toEqual(old);
    expect(readHotfixFile(file).intake.has(f.id)).toBe(true);
  });
});

describe("an approval whose label is no longer a hotfix label (#1866)", () => {
  const approval = (f: ProductFault) => saveFaultStory(f.id, () => ({ at, urgent: { at, by: "alert" }, hotfix: { decision: "approve", at, by: randomUUID(), label: "bug" } }), NOW, file);

  it("makes no story for an approval whose label is no longer a hotfix label, and makes it once the label fits again", async () => {
    const f = fault(1);
    write(f);
    approval(f);
    for (const hotfix of [["urgent"], []]) {
      expect(await run({ policy: () => ({ buildLabel: "build", allowed: true, hotfix }) })).toEqual({ made: 0, taken: 0 });
      expect(created).toEqual([]);
      expect(problemOf(f)).toBe(FAULT_HOTFIX_STALE);
      expect(readFaultStories(file).map.get(f.id)).not.toHaveProperty("pending");
    }
    expect(await run({ policy: () => ({ buildLabel: "build", allowed: true, hotfix: ["Bug"] }) })).toEqual({ made: 1, taken: 0 });
    expect(created).toEqual([["bug", "build"]]);
    expect(readFaultStories(file).map.get(f.id)?.labelled).toBeDefined();
    expect(problemOf(f)).toBeUndefined();
  });

  it("holds when the hotfix labels change while the check waits", async () => {
    const f = fault(1);
    write(f);
    approval(f);
    let labels = ["bug"];
    await run({
      policy: () => ({ buildLabel: "build", allowed: true, hotfix: labels }),
      visibility: async () => {
        labels = ["urgent"];
        return "public";
      },
    });
    expect(created).toEqual([]);
    expect(calls).toEqual([]);
    expect(problemOf(f)).toBe(FAULT_HOTFIX_STALE);
    expect(readFaultStories(file).map.get(f.id)).not.toHaveProperty("pending");
  });
});
