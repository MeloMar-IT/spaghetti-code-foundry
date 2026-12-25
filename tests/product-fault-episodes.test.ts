// The episodes of a product-fault incident (#1807) in every ordering of its inputs: the real fault files, the real decision of the
// check after a release and the real incident file, one step after the other. No GitHub calls, no server.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadIncidents, mergeIncidents, productFaultIncidents, readIncidents, saveIncidents, type Incident } from "../src/monitor/incidents.js";
import { readFaultIncidentInputs } from "../src/product-faults/incidents.js";
import { mergeAlert, type ProductFault } from "../src/product-faults/model.js";
import { readProductFaults, recordVerifyHealthFailure } from "../src/product-faults/store.js";
import { saveFaultStory } from "../src/product-faults/story-files.js";
import { checkFaultFixes, type VerifyDeps } from "../src/product-faults/verify.js";
import type { ClosingRelease } from "../src/release/tag-claims.js";

const REPO = "acme/shop";
/** The time `h` hours after the first alert. */
const at = (h: number) => new Date(Date.parse("2026-06-01T00:00:00.000Z") + h * 3_600_000);
const hour = (t: string) => (Date.parse(t) - at(0).getTime()) / 3_600_000;

/**
 * alert / health: the product reports. release: a release that closes the story. verify: the check after the release (its window is
 * 24 hours). monitor: the incidents are recorded. lost: the same, but the write fails. Every step reads the files again (a restart).
 */
type Op = "alert" | "health" | "release" | "verify" | "monitor" | "lost";
type Step = [Op, number];
type Episode = [start: number, end: number | null];

/** The fix is out and stayed quiet: the first episode is [0, 27]. */
const FIXED: Step[] = [["release", 2], ["verify", 27], ["monitor", 28], ["monitor", 28]];

const CASES: { name: string; urgent: boolean; steps: Step[]; want: Episode[] }[] = [
  { name: "gone ends the episode, and a repeated run changes nothing", urgent: true, steps: FIXED, want: [[0, 27]] },
  { name: "gone decided again after a newer release, without a new alert", urgent: true, steps: [...FIXED, ["release", 40], ["verify", 41], ["monitor", 42], ["verify", 65], ["monitor", 66]], want: [[0, 27]] },
  { name: "a health check alone brings it back", urgent: true, steps: [...FIXED, ["health", 30], ["verify", 31], ["monitor", 32], ["monitor", 33]], want: [[0, 27], [31, null]] },
  { name: "the health recurrence ends with the next gone", urgent: true, steps: [...FIXED, ["health", 30], ["verify", 31], ["monitor", 32], ["release", 40], ["verify", 65], ["monitor", 66], ["monitor", 67]], want: [[0, 27], [31, 65]] },
  { name: "a newer release replaces the `back` check before the monitor runs", urgent: true, steps: [...FIXED, ["health", 30], ["verify", 31], ["release", 32], ["verify", 33], ["monitor", 34]], want: [[0, 27], [31, null]] },
  { name: "a newer release replaces the first `back` check before the monitor runs", urgent: false, steps: [["release", 2], ["alert", 3], ["verify", 4], ["release", 5], ["verify", 6], ["monitor", 7]], want: [[0, null]] },
  { name: "an alert before the check knows of it: the old `gone` is not the end of the new episode", urgent: true, steps: [...FIXED, ["alert", 30], ["monitor", 31], ["monitor", 31], ["verify", 32], ["monitor", 33]], want: [[0, 27], [30, null]] },
  { name: "that episode ends with the next gone", urgent: true, steps: [...FIXED, ["alert", 30], ["monitor", 31], ["verify", 32], ["release", 40], ["verify", 65], ["monitor", 66]], want: [[0, 27], [30, 65]] },
  { name: "alert and check after the end, both before the monitor runs", urgent: true, steps: [...FIXED, ["alert", 30], ["verify", 31], ["monitor", 32]], want: [[0, 27], [30, null]] },
  { name: "gone and a later alert before the first run: two episodes, the second at the next run", urgent: true, steps: [["release", 2], ["verify", 27], ["alert", 30], ["monitor", 31], ["monitor", 32], ["monitor", 33]], want: [[0, 27], [30, null]] },
  { name: "gone and back before the monitor ever saw the gone: one open episode", urgent: true, steps: [["release", 2], ["verify", 27], ["alert", 28], ["verify", 29], ["monitor", 30]], want: [[0, null]] },
  { name: "an alert after the release, before its check ran", urgent: true, steps: [["monitor", 1], ["release", 2], ["alert", 3], ["monitor", 4], ["verify", 30], ["monitor", 31]], want: [[0, null]] },
  { name: "not urgent: nothing until it comes back, then it ends with gone", urgent: false, steps: [["monitor", 1], ["release", 2], ["alert", 3], ["verify", 4], ["monitor", 5], ["release", 6], ["verify", 31], ["monitor", 32]], want: [[0, 31]] },
  { name: "it came back once: a later alert is a recurrence before the check says so", urgent: false, steps: [["release", 2], ["alert", 3], ["verify", 4], ["monitor", 5], ["release", 6], ["verify", 31], ["monitor", 32], ["alert", 33], ["monitor", 34]], want: [[0, 31], [33, null]] },
  { name: "a failed write of the end is made again", urgent: true, steps: [["monitor", 1], ["release", 2], ["verify", 27], ["lost", 28], ["monitor", 29]], want: [[0, 27]] },
  { name: "a failed write of the recurrence is made again", urgent: true, steps: [...FIXED, ["alert", 30], ["lost", 31], ["verify", 32], ["monitor", 33]], want: [[0, 27], [30, null]] },
  { name: "a failed write of the end, then the fault comes back", urgent: true, steps: [["monitor", 1], ["release", 2], ["verify", 27], ["lost", 28], ["alert", 30], ["monitor", 31], ["monitor", 32]], want: [[0, 27], [30, null]] },
];

describe("the episodes of a product-fault incident (#1807)", () => {
  let dir: string;
  let file: string;
  let incidents: string;
  let releases: ClosingRelease[];
  let id: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pf-episodes-"));
    file = join(dir, "product-faults.json");
    incidents = join(dir, "monitor-incidents.json");
    releases = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function alert(h: number): void {
    const faults: ProductFault[] = h === 0 ? [] : readProductFaults(file).file.faults;
    const r = mergeAlert(faults, { repo: REPO, title: "TypeError: x", frame: "at a (b.js:1:1)", text: "boom" }, at(h), (t) => t);
    id = r.fault.id;
    writeFileSync(file, JSON.stringify({ version: 1, faults: r.faults }));
  }

  const deps = (now: Date): VerifyDeps => ({
    config: () => ({ product_signals: { repositories: { [REPO]: {} } } }) as unknown as ReturnType<VerifyDeps["config"]>,
    guard: () => ({ go: true }) as ReturnType<VerifyDeps["guard"]>,
    policy: () => ({}) as ReturnType<VerifyDeps["policy"]>,
    signIn: (_r, fn) => fn(),
    // No GitHub calls: the outcomes on the story are not part of the episodes.
    budget: { left: () => 0, spend: () => {} },
    act: () => {}, log: (m) => { throw new Error(m); }, file, lock: (fn) => fn(), releases: () => releases, clock: () => now,
  });

  function monitor(h: number, save: boolean): void {
    const results = [productFaultIncidents(readFaultIncidentInputs(new Set([REPO]), file))!];
    const cur = loadIncidents(incidents).file;
    const merged = mergeIncidents(cur.incidents, results, at(h), cur.droppedBefore);
    if (save) saveIncidents({ version: 1, incidents: merged.incidents }, incidents);
  }

  async function step([op, h]: Step): Promise<void> {
    if (op === "alert") alert(h);
    else if (op === "health") recordVerifyHealthFailure(REPO, at(h), file);
    else if (op === "release") releases.push({ sha: String(releases.length + 1).repeat(40), rec: { state: "made", name: `release-${h}`, at: at(h).toISOString(), madeAt: at(h).toISOString(), closes: [7], checks: [] } });
    else if (op === "verify") await checkFaultFixes(at(h), deps(at(h)));
    else monitor(h, op === "monitor");
  }

  const episodes = (): Episode[] => readIncidents(incidents).file.incidents
    .map((i): Episode => [hour(i.start), i.end ? hour(i.end) : null])
    .sort((a, b) => a[0] - b[0]);

  it.each(CASES)("$name", async ({ urgent, steps, want }) => {
    alert(0);
    saveFaultStory(id, () => ({ at: at(1).toISOString(), issue: 7, ...(urgent ? { urgent: { at: at(0).toISOString(), by: "alert" } } : {}) }), at(1), file);
    for (const s of steps) await step(s);
    expect(episodes()).toEqual(want);
  });

  const FID = "a".repeat(64);
  const signal = (over: { lastSeen?: number; back?: number; end?: number }) => productFaultIncidents([{
    id: FID, repo: REPO, start: at(0).toISOString(), story: 7, serious: "back",
    ...(over.lastSeen !== undefined ? { lastSeen: at(over.lastSeen).toISOString() } : {}),
    ...(over.back !== undefined ? { back: at(over.back).toISOString() } : {}),
    ...(over.end !== undefined ? { end: at(over.end).toISOString() } : {}),
  }])!;

  it("an old stored record that ends before it starts never changes, and a later alert opens a new episode", () => {
    const old: Incident = {
      id: "1".repeat(12), kind: "product-fault", repo: REPO, subject: `${REPO}|${FID}`, key: `${REPO}|${FID}`, start: at(30).toISOString(), end: at(27).toISOString(),
      seenAt: at(31).toISOString(), summary: "x", evidence: {},
    };
    expect(mergeIncidents([old], [signal({ lastSeen: 30, end: 27 })], at(31)).incidents).toEqual([old]);
    const next = mergeIncidents([old], [signal({ lastSeen: 40, end: 27 })], at(41)).incidents;
    expect(next).toHaveLength(2);
    expect(next[1]).toMatchObject({ start: at(40).toISOString() });
    expect(next[1]!.end).toBeUndefined();
  });

  it("an episode dropped at the limit is not recorded again, but a recurrence after it is, without its old end", () => {
    const floor = at(27).toISOString();
    expect(mergeIncidents([], [signal({ lastSeen: 0, back: 4, end: 27 })], at(50), floor).incidents).toEqual([]);
    const made = mergeIncidents([], [signal({ lastSeen: 0, back: 31, end: 27 })], at(50), floor).incidents;
    expect(made).toMatchObject([{ start: at(31).toISOString() }]);
    expect(made[0]!.end).toBeUndefined();
  });
});
