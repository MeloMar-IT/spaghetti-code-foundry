// A gap story whose save was lost, after an older version stripped the login from the record and the sign-in changed (#2005),
// through a real LocalStore on temp files and the real incident files. Only the choice of the store is replaced.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NO_NAMES } from "../src/monitor/clean.js";
import { gapPolicyFor } from "../src/monitor/gap-stories.js";
import type { IncidentSources } from "../src/monitor/incident-check.js";
import { recoveryFile } from "../src/monitor/incident-recovery.js";
import { faultIncidentsFile, readIncidents, saveIncidents, type Incident } from "../src/monitor/incidents.js";
import { checkPostmortems } from "../src/monitor/postmortem-check.js";
import type { ProductFaultFacts } from "../src/monitor/postmortem.js";
import { LocalStore } from "../src/stories/local-store.js";
import { olderIncidentSave } from "./helpers/older-incident-save.js";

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

describe("a lost gap story after an older save", () => {
  let dir: string;
  let file: string;
  let stories: string;
  let sources: IncidentSources;
  let login = "foundry-bot";

  beforeEach(() => {
    login = "foundry-bot";
    dir = mkdtempSync(join(tmpdir(), "inc-recovery-local-"));
    file = join(dir, "monitor-incidents.json");
    stories = join(dir, "p", ".scf", "stories");
    mkdirSync(stories, { recursive: true });
    const real = new LocalStore(join(dir, "p"), REPO, { commit: false, now: () => NOW, lockPollMs: 5 });
    const authors = new Map<number, string>();
    // A local store has no platform account and its issues have no author: the test records who made each one.
    holder.store = Object.assign(real, {
      stepLogin: async () => login,
      create: async (o: Parameters<LocalStore["create"]>[0], t?: number, g?: () => void) => {
        const made = await LocalStore.prototype.create.call(real, o, t, g);
        authors.set(made.number, login);
        return made;
      },
      listAll: async (o: Parameters<LocalStore["listAll"]>[0]) => {
        const r = await LocalStore.prototype.listAll.call(real, o);
        return { ...r, issues: r.issues.map((i) => ({ ...i, user: { login: authors.get(i.number) ?? "someone" } })) };
      },
    });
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
  const gapFiles = (): string[] => readdirSync(stories).filter((f) => f.endsWith(".md") && readFileSync(join(stories, f), "utf8").includes("postmortem-gap"));

  /** The first check makes the issue and both stories; then the save of the second story is lost, with the login kept in the record. */
  async function loseSecondStory(): Promise<number> {
    await run(NOW);
    expect(gapFiles(), logs.join("\n")).toHaveLength(2);
    const data = readIncidents(file).file;
    const pm = data.incidents[0]!.postmortem!;
    const original = pm.gaps![1]!.issue!;
    const gap = pm.gaps![1]!;
    delete gap.issue;
    delete gap.repo;
    delete gap.url;
    gap.attempt = true;
    gap.by = "foundry-bot";
    delete pm.gapsListed;
    saveIncidents(data, file);
    olderIncidentSave(file);
    const side = JSON.parse(readFileSync(faultIncidentsFile(file), "utf8")) as { incidents: Incident[] };
    expect(side.incidents[0]?.postmortem?.gaps?.[1]?.by).toBeUndefined();
    login = "new-bot";
    return original;
  }

  it("takes the story up after the sign-in changed, and makes no second one", async () => {
    const original = await loseSecondStory();
    await run(later(1));
    expect(gapFiles()).toHaveLength(2);
    const pm = readIncidents(file).file.incidents[0]!.postmortem!;
    expect(pm.gaps![1]!.issue).toBe(original);
    expect(pm.gaps![1]!.attempt).toBeUndefined();
    expect(pm.gaps![1]!.by).toBeUndefined();
    await run(later(2));
    expect(gapFiles()).toHaveLength(2);
  });

  it("control: without any saved login a second story is made", async () => {
    await loseSecondStory();
    rmSync(recoveryFile(file));
    const side = JSON.parse(readFileSync(faultIncidentsFile(file), "utf8")) as { incidents: (Incident & { gapLogins?: unknown })[] };
    for (const i of side.incidents) delete i.gapLogins;
    writeFileSync(faultIncidentsFile(file), JSON.stringify(side));
    await run(later(1));
    expect(gapFiles()).toHaveLength(3);
  });
});
