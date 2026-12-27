// The search for a product fault's gap stories across checks (#2003), through a real LocalStore on temp files and the real incident
// file. Only the choice of the store is replaced. 650 issues hide the stories: the first check reads 500, the second reaches the end.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NO_NAMES } from "../src/monitor/clean.js";
import { gapPolicyFor } from "../src/monitor/gap-stories.js";
import type { IncidentSources } from "../src/monitor/incident-check.js";
import { readIncidents, saveIncidents, type Incident } from "../src/monitor/incidents.js";
import { checkPostmortems } from "../src/monitor/postmortem-check.js";
import type { ProductFaultFacts } from "../src/monitor/postmortem.js";
import { LocalStore } from "../src/stories/local-store.js";
import { formatStoryFile } from "../src/stories/story-file.js";

const holder = vi.hoisted(() => ({ store: undefined as unknown }));
vi.mock("../src/stories/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/stories/store.js")>()),
  storeFor: () => holder.store,
}));

const NOW = new Date("2026-06-10T12:00:00.000Z");
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();
const later = (min: number) => new Date(NOW.getTime() + min * 60_000);
const REPO = "acme/shop";
const FID = "f".repeat(64);
const ID = "0123456789ab";

const facts: ProductFaultFacts = {
  id: FID, title: "TypeError: x", frame: "at render (view.js:1:2)", cause: "The parser drops the last line.", count: 3,
  firstSeen: ago(300), lastSeen: ago(250), story: { issue: 7, at: ago(280) }, urgentAt: ago(290),
  release: { tag: "release-2026-06-10", at: ago(60) }, check: { state: "gone", at: ago(20) },
};
const incident: Incident = {
  id: ID, kind: "product-fault", repo: REPO, subject: `${REPO}|${FID}`, key: `${REPO}|${FID}`, start: ago(300), end: ago(20), seenAt: ago(300),
  summary: "A product fault was marked urgent.", evidence: { fault: FID, story: 7, serious: "urgent" }, faultFacts: facts,
};

describe("the gap search over a local store", () => {
  let dir: string;
  let file: string;
  let stories: string;
  let sources: IncidentSources;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gap-scan-local-"));
    file = join(dir, "monitor-incidents.json");
    stories = join(dir, "p", ".scf", "stories");
    mkdirSync(stories, { recursive: true });
    // A local store has no platform account; the monitor needs one to make a story (#2004), so the test gives it a fake login.
    holder.store = Object.assign(new LocalStore(join(dir, "p"), REPO, { commit: false, now: () => NOW, lockPollMs: 5 }), { stepLogin: async () => "foundry-bot" });
    sources = {
      file, postmortemsDir: join(dir, "postmortems"), repairsFile: join(dir, "repairs.jsonl"), names: () => ({ ...NO_NAMES, repos: [REPO] }),
      clean: { scan: async (t) => t }, gapPolicy: () => gapPolicyFor("delivery-handoff", "build"),
      productFault: () => facts, repoSignIn: (_r, fn) => fn(), visibility: async () => "private", storyGuard: () => ({ go: true }),
    };
    saveIncidents({ version: 1, incidents: [incident] }, file);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const logs: string[] = [];
  const run = (now: Date) => checkPostmortems({ now, load: () => undefined, findings: [], target: "acme/alpha", sources, log: (l) => logs.push(l), act: () => {} });
  const ref = () => readIncidents(file).file.incidents[0]!.postmortem!;
  const files = (): string[] => readdirSync(stories).filter((f) => f.endsWith(".md"));
  const titlesOf = (): string[] => files().map((f) => /^title: "?(.*?)"?$/m.exec(readFileSync(join(stories, f), "utf8"))?.[1] ?? "");
  const gapFiles = (): string[] => files().filter((f) => readFileSync(join(stories, f), "utf8").includes("postmortem-gap"));

  it("makes both missing stories at the check that reaches the end of the list, exactly once", async () => {
    await run(NOW);
    expect(gapFiles(), logs.join("\n")).toHaveLength(2);
    for (const f of gapFiles()) rmSync(join(stories, f));
    const data = readIncidents(file).file;
    for (const g of data.incidents[0]!.postmortem!.gaps!) {
      delete g.issue;
      delete g.repo;
      delete g.url;
    }
    delete data.incidents[0]!.postmortem!.gapsListed;
    saveIncidents(data, file);
    for (let n = 10; n < 660; n++) {
      writeFileSync(join(stories, `${n}-story.md`), formatStoryFile({
        number: n, title: `Other ${n}`, state: "open", kind: "story", labels: [], dependsOn: [], createdAt: new Date(NOW.getTime() + n * 1000).toISOString(),
        updatedAt: ago(0), body: "b", comments: [],
      }));
    }
    const before = files().length;

    await run(later(1));
    expect(files()).toHaveLength(before);
    expect(ref().gapScan).toMatchObject({ repo: REPO, next: 5, boundary: { number: 160 } });

    await run(later(2));
    expect(gapFiles()).toHaveLength(2);
    expect(new Set(titlesOf().filter((t) => /after: A serious product fault/.test(t))).size).toBe(2);
    expect(ref().gapScan).toBeUndefined();
    expect(ref().gapsListed).toBe(true);

    await run(later(3));
    expect(gapFiles()).toHaveLength(2);
  });
});
