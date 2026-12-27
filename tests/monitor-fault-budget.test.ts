import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import type { Finding } from "../src/monitor/findings.js";
import type { Names } from "../src/monitor/clean.js";
import { Monitor } from "../src/monitor/monitor.js";
import { Reporter } from "../src/monitor/report.js";
import { investigateOpenFaults } from "../src/product-faults/investigate.js";
import { faultDue, mergeAlert, type ProductFault } from "../src/product-faults/model.js";
import { readProductFaults } from "../src/product-faults/store.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { fakeGithub } from "./helpers/fake-github.js";

const T0 = new Date(2026, 9, 1, 12, 0, 0);
const TARGET = "acme/app";
const NAMES: Names = { target: TARGET, users: [], emails: [], repos: [], watchers: [], complete: true };

const config = () => ConfigSchema.parse({ monitor: { report_to: TARGET } }).monitor;
const input = (id: string): Finding => ({ detector: "restart-loop", fingerprint: `restart-loop|${id}`, severity: "critical", summary: "s", about: "foundry", evidence: {}, firstSeen: "", lastSeen: "", count: 0, gone: false });

// The real Reporter and the real investigateOpenFaults share the limit of three investigations per check (#1965).
describe("a check's investigations: the Reporter's and the product faults' together (#1965)", () => {
  let gh: ReturnType<typeof fakeGithub>;
  // One fake GitHub for the file (the Reporter looks stories up through the fake gh); each `mixed()` call uses its own new folder, so a retried case starts clean (#1999).
  beforeAll(() => {
    gh = fakeGithub();
  });
  afterAll(() => gh.restore());

  const mixed = async (tag: string, findingIds: string[]) => {
    let clock = T0;
    const asked: string[] = [];
    let checkouts = 0;
    const tried = new Map<string, number>();
    const dir = mkdtempSync(join(gh.tmp, `${tag}-`));
    const file = join(dir, "findings.json");
    const faultFile = join(dir, "faults.json");
    const runsDir = join(dir, "runs");
    const rep = new Reporter({
      config, buildLabel: () => "go", names: () => NAMES, builtinSteps: () => ({}), log: () => {},
      investigate: async (f, t, at) => { asked.push(f.fingerprint); return { verdict: "one-off", at: at.toISOString(), for: t }; },
    });
    const full = ConfigSchema.parse({ product_signals: { repositories: { [TARGET]: {} } } });
    const scheduler = new Scheduler({ runsDir, config: () => ConfigSchema.parse({}) });
    const m = new Monitor(WatcherSchema.parse({ id: "mon", source: "monitor", every: "1h" }), {
      scheduler, watchers: () => [], thresholds: config, log: () => {}, file, reporter: rep, now: () => clock,
      detectors: [{ name: "t", description: "t", run: () => findingIds.map((id) => input(id)) }],
      productFaults: (at, _left, n) =>
        investigateOpenFaults(at, {
          max: n, config: () => full, names: () => NAMES, runsDir, file: faultFile, lock: (fn) => fn(), tried,
          clean: { scan: async (t) => t },
          checkout: async () => { checkouts += 1; return undefined; },
          run: async () => { throw new Error("no agent call expected"); },
        }).then(() => undefined),
    });
    const faults: ProductFault[] = [1, 2, 3].map((n) => mergeAlert([], { repo: TARGET, title: `TypeError ${n}`, frame: `at f (app.js:${n}:2)`, text: "boom" }, new Date(2026, 8, n), (t) => t).fault);
    await m.tick(true);
    expect(asked).toEqual([]);
    writeFileSync(faultFile, JSON.stringify({ version: 1, faults }));
    clock = new Date(T0.getTime() + 3_600_000);
    await m.tick(true);
    return { dir, asked, checkouts: () => checkouts, tried, stored: () => readProductFaults(faultFile).file.faults, now: () => clock };
  };

  it("one check makes at most three investigations, the Reporter's and the product faults' together, failed ones included (#1965)", async () => {
    const r = await mixed("two", ["a", "b"]);
    expect(r.asked).toHaveLength(2);
    expect(r.checkouts()).toBe(1);
    expect(r.asked.length + r.checkouts()).toBe(3);
    const stored = r.stored();
    expect(stored.filter((f) => f.investigation?.why === "no_checkout")).toHaveLength(1);
    const left = stored.filter((f) => f.investigation === undefined);
    expect(left).toHaveLength(2);
    expect(left.every((f) => faultDue(f, r.now().getTime()))).toBe(true);
  });

  it("a check whose Reporter used all three investigations leaves every product fault pending (#1965)", async () => {
    const r = await mixed("three", ["a", "b", "c"]);
    expect(r.asked).toHaveLength(3);
    expect(r.checkouts()).toBe(0);
    expect(r.tried.size).toBe(0);
    expect(r.stored().every((f) => f.investigation === undefined)).toBe(true);
  });

  it("a retried case starts from clean files: the same tag twice gives the same counts (#1999)", async () => {
    const first = await mixed("again", ["a", "b"]);
    const second = await mixed("again", ["a", "b"]);
    expect(second.dir).not.toBe(first.dir);
    expect(first.asked).toHaveLength(2);
    expect(second.asked).toHaveLength(2);
    expect(first.checkouts()).toBe(1);
    expect(second.checkouts()).toBe(1);
  });
});
