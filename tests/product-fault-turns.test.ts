import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, type Config } from "../src/config.js";
import { mergeAlert, type FaultInvestigation, type ProductFault } from "../src/product-faults/model.js";
import { faultPersonTurns } from "../src/product-faults/turns.js";
import { buildTurn } from "../src/your-turn.js";

// The Your turn items of faults judged "for a person" (#1808): unit tests of the builder (no server).

const REPO = "acme/shop";
const INV: FaultInvestigation = { at: "2026-01-09T00:00:00.000Z", verdict: "person", todo: "Renew the certificate." };

let tmp: string;
let file: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "product-fault-turns-"));
  file = join(tmp, "product-faults.json");
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const cfg = (repos: Record<string, unknown> = { [REPO]: {} }): Config => ConfigSchema.parse({ product_signals: { repositories: repos } });
const fault = (n = 1, verdict: FaultInvestigation["verdict"] | null = "person", over: Partial<ProductFault> = {}, repo = REPO): ProductFault => ({
  ...mergeAlert([], { repo, title: `TypeError ${n}`, frame: `at f (app.js:${n}:2)`, text: `boom ${n}\nat f (app.js:${n}:2)` }, new Date("2026-01-01T00:00:00.000Z"), (t) => t).fault,
  ...(verdict ? { investigation: { ...INV, verdict } } : {}),
  ...over,
});
const plant = (...faults: ProductFault[]) => writeFileSync(file, JSON.stringify({ version: 1, faults }));

describe("faultPersonTurns", () => {
  it("gives one dismissable item for an open person fault, with a link to the fault and no fault text", () => {
    const f = fault();
    plant(f);
    const items = faultPersonTurns(cfg(), "mon", file);
    expect(items).toHaveLength(1);
    const it0 = items[0]!;
    expect(it0).toMatchObject({ key: `fault|person|${f.id}`, dismissable: true, watcher: "mon", stamp: INV.at, since: INV.at });
    expect(it0.next).toMatchObject({ kind: "monitor_needs_you", who: "You", status: "waiting for you — only a person can fix it", where: { url: `#/product-faults/${f.id}` } });
    expect(it0.next.monitor).toBeUndefined();
    const json = JSON.stringify(it0.next);
    expect(json).not.toContain("TypeError");
    expect(json).not.toContain("boom");
    expect(json).not.toContain("certificate");
  });

  it("works without a watcher (the monitor is off)", () => {
    plant(fault());
    const items = faultPersonTurns(cfg(), undefined, file);
    expect(items).toHaveLength(1);
    expect(items[0]!.watcher).toBeUndefined();
  });

  it("gives none for other verdicts, an unconfigured repository, a recovered fault or no investigation", () => {
    plant(fault(1, "bug"), fault(2, "one-off"), fault(3, "template"), fault(4, null), fault(5, "person", { state: "recovered" }), fault(6, "person", {}, "other/repo"));
    expect(faultPersonTurns(cfg(), "mon", file)).toEqual([]);
    plant(fault());
    expect(faultPersonTurns(cfg({}), "mon", file)).toEqual([]);
  });

  it("is hidden by a dismiss and shown again after a newer investigation", () => {
    const f = fault();
    plant(f);
    const item = faultPersonTurns(cfg(), "mon", file)[0]!;
    expect(buildTurn([item]).data.count).toBe(1);
    expect(buildTurn([item], { dismissed: { [item.key]: { since: item.stamp } } }).data.count).toBe(0);
    plant({ ...f, investigation: { ...INV, at: "2026-01-10T00:00:00.000Z" } });
    const again = faultPersonTurns(cfg(), "mon", file)[0]!;
    expect(buildTurn([again], { dismissed: { [item.key]: { since: item.stamp } } }).data.count).toBe(1);
  });

  it("lists the oldest first and gives none for a broken file", () => {
    const a = fault(1);
    const b = fault(2, "person", { investigation: { ...INV, at: "2026-01-05T00:00:00.000Z" } });
    plant(a, b);
    expect(faultPersonTurns(cfg(), "mon", file).map((i) => i.key)).toEqual([`fault|person|${b.id}`, `fault|person|${a.id}`]);
    writeFileSync(file, "{ not json");
    expect(faultPersonTurns(cfg(), "mon", file)).toEqual([]);
  });
});
