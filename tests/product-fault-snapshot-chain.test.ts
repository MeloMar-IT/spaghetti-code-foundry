// The chain of #1921 with the real product-fault files: the incident ends, the facts are copied, the files change, and the delayed
// postmortem still shows the facts of the end. The story store is an in-process fake; everything else is real.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NO_NAMES } from "../src/monitor/clean.js";
import { gapPolicyFor } from "../src/monitor/gap-stories.js";
import { checkIncidents, type IncidentSources } from "../src/monitor/incident-check.js";
import { readIncidents } from "../src/monitor/incidents.js";
import { checkPostmortems } from "../src/monitor/postmortem-check.js";
import { mergeAlert, type ProductFault } from "../src/product-faults/model.js";
import { faultPostmortemFacts, readFaultIncidentInputs } from "../src/product-faults/incidents.js";
import { saveFaultCheck, verifyFile, type FaultCheck } from "../src/product-faults/store.js";
import { saveFaultStory } from "../src/product-faults/story-files.js";

const mem = vi.hoisted(() => {
  let n = 100;
  const store = () => ({
    listAll: async () => ({ issues: [], cut: false }),
    stepLogin: async () => "foundry-bot",
    createLabelIfMissing: async () => {},
    create: async (o: { title: string }) => ({ number: n++, html_url: `https://example.invalid/issues/${n}`, title: o.title }),
    edit: async () => ({}),
  });
  return { store };
});
vi.mock("../src/stories/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/stories/store.js")>()),
  storeFor: () => mem.store(),
}));

const NOW = new Date("2026-06-10T12:00:00.000Z");
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();
const REPO = "acme/shop";

describe("the facts of the end of a product fault incident", () => {
  let dir: string;
  let faults: string;
  let incidents: string;
  let id: string;
  let readable: boolean;

  const fault = (over: Partial<ProductFault>): ProductFault => ({
    ...mergeAlert([], { repo: REPO, title: "TypeError: x", frame: "at render (view.js:1:2)", text: "boom" }, new Date(ago(300)), (t) => t).fault, ...over,
  });
  const plant = (f: ProductFault, c?: FaultCheck): void => {
    writeFileSync(faults, JSON.stringify({ version: 1, faults: [f] }));
    saveFaultStory(f.id, () => ({ at: ago(280), issue: 7, urgent: { at: ago(290), by: "alert" } }), NOW, faults);
    if (c) saveFaultCheck(f.id, () => c, NOW, faults);
  };
  const check = (over: Partial<FaultCheck>): FaultCheck => ({
    issue: 7, tag: "release-2026-06-10", sha: "a".repeat(40), madeAt: ago(60), until: ago(20), hours: 24, state: "gone", decidedAt: ago(20), baseline: { count: 7, healthCount: 0 }, ...over,
  });
  const sources = (): IncidentSources => ({
    file: incidents, repairsFile: join(dir, "repairs.jsonl"), budgetFile: join(dir, "budget.json"), backupFile: join(dir, "backup.json"),
    postmortemsDir: join(dir, "postmortems"), names: () => ({ ...NO_NAMES, repos: [REPO] }), clean: { scan: async (t) => t },
    gapPolicy: () => gapPolicyFor("delivery-handoff", "build"), repoSignIn: (_r, fn) => fn(), visibility: async () => "private", storyGuard: () => ({ go: true }),
    productFaults: () => readFaultIncidentInputs(new Set([REPO]), faults),
    productFault: (fid, until) => (readable ? faultPostmortemFacts(fid, (t) => t, faults, until) : undefined),
  });
  const detect = (at = NOW) => checkIncidents({ now: at, briefs: [], load: () => undefined, findings: [], sources: sources(), log: () => {}, act: () => {} });
  const write = () => checkPostmortems({ now: NOW, load: () => undefined, findings: [], target: "acme/alpha", sources: sources(), log: () => {}, act: () => {} });
  const stored = () => readIncidents(incidents).file.incidents[0];
  const text = () => readFileSync(join(dir, "postmortems", readdirSync(join(dir, "postmortems"))[0]!), "utf8");

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pf-snapshot-"));
    faults = join(dir, "product-faults.json");
    incidents = join(dir, "monitor-incidents.json");
    readable = true;
    id = fault({}).id;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("a later release and a back check do not change the postmortem of an incident that ended", async () => {
    plant(fault({ count: 7, investigation: { at: ago(280), verdict: "bug", cause: "Cause A" } }), check({}));
    await detect();
    expect(stored()?.faultFacts).toMatchObject({ count: 7, cause: "Cause A", release: { tag: "release-2026-06-10" }, check: { state: "gone" } });
    // The live files move on: a newer release, more reports, another cause, a `back` check.
    plant(
      fault({ count: 12, lastSeen: ago(1), investigation: { at: ago(2), verdict: "bug", cause: "Cause B" } }),
      check({ tag: "release-2026-06-11", madeAt: ago(5), state: "back", decidedAt: ago(1), baseline: { count: 12, healthCount: 0 } }),
    );
    expect(faultPostmortemFacts(id, (t) => t, faults)?.release?.tag).toBe("release-2026-06-11");
    await write();
    const doc = text();
    expect(doc).toContain("release-2026-06-10");
    expect(doc).not.toContain("06-11");
    expect(doc).toContain("Cause A");
    expect(doc).not.toContain("Cause B");
    expect(doc).toContain("Seen 7 times.");
  });

  it("an end whose facts cannot be read keeps its copy pending: no postmortem is written from live files, and the copy comes later", async () => {
    plant(fault({ count: 7 }));
    await detect(new Date(NOW.getTime() - 60_000));
    expect(stored()?.end).toBeUndefined();
    saveFaultCheck(id, () => check({}), NOW, faults);
    readable = false;
    await detect();
    expect(stored()?.end).toBe(ago(20));
    expect(stored()?.factsPending).toBe(true);
    expect(stored()?.faultFacts).toBeUndefined();
    await write();
    expect(existsSync(join(dir, "postmortems"))).toBe(false);
    // A restart: nothing but the file is kept. The files are damaged for the postmortem too.
    writeFileSync(verifyFile(faults), "{not json");
    await detect();
    expect(stored()?.factsPending).toBe(true);
    saveFaultCheck(id, () => check({}), NOW, faults);
    readable = true;
    await detect();
    expect(stored()?.end).toBe(ago(20));
    expect(stored()?.factsPending).toBeUndefined();
    expect(stored()?.faultFacts).toMatchObject({ count: 7, release: { tag: "release-2026-06-10" } });
    await write();
    expect(text()).toContain("release-2026-06-10");
  });
});
