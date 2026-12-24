import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bodyOf, campaignMarker, issueWithCampaignMarker, type FilingDeps } from "../src/campaigns/filing.js";
import { NOTE_LIMITS, type Campaign, type CampaignRepo } from "../src/campaigns/model.js";
import { cleanNote, LEARNED_HEADING, learnedSection, pickNotes, reportNoteOf, withoutPaths, type NoteResult } from "../src/campaigns/notes.js";
import { MAX_CAMPAIGN_BYTES, campaignsDir, readCampaign, recordOutcome, updateCampaign } from "../src/campaigns/store.js";
import { sweepCampaigns, type CampaignSweepDeps } from "../src/campaigns/sweep.js";
import { ConfigSchema, type WatcherConfig } from "../src/config.js";
import type { RestIssue } from "../src/github.js";
import { resetRedactCache } from "../src/credentials/redact.js";
import { addCredential, credentialsPath } from "../src/credentials/store.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

// Unit tests of the notes a campaign keeps (#1765): real campaign files in the test data folder, an in-memory story store, no server.

const OWNER = "11111111-1111-4111-8111-111111111111";
const ID = "33333333-3333-4333-8333-333333333333";
const ID_B = "44444444-4444-4444-8444-444444444444";
const NOW = new Date("2026-03-01T12:00:00.000Z");

const repo = (name: string, over: Partial<CampaignRepo> = {}): CampaignRepo => ({ name, repoId: `id-${name}`, ...over });
const filed = (name: string, issue: number, over: Partial<CampaignRepo> = {}): CampaignRepo => repo(name, { filing: "filed", issue, ...over });
const camp = (repos: CampaignRepo[], over: Partial<Campaign> = {}): Campaign => ({
  version: 1, id: ID, title: "Bump Node", text: "Use Node 22", owner: OWNER, workspace: "default", created: "2026-01-01T00:00:00.000Z",
  state: "running", dryRun: 2, parallel: 1, capUsd: 5, repos, ...over,
});
const put = (c: Campaign): Campaign => {
  mkdirSync(campaignsDir(), { recursive: true });
  writeFileSync(join(campaignsDir(), `${c.id}.json`), JSON.stringify(c));
  return c;
};
const at = (n: number): string => new Date(Date.UTC(2026, 1, 1, 0, n)).toISOString();
const noted = (name: string, n: number, text = `note of ${name}`): CampaignRepo => filed(name, n, { outcome: "done", note: { text, at: at(n) } });
const textOf = (r: NoteResult): string => ("text" in r ? r.text : `none:${r.none}`);

beforeEach(() => rmSync(campaignsDir(), { recursive: true, force: true }));

describe("cleanNote", () => {
  it("removes paths, with the rest of their line", () => {
    expect(withoutPaths("see /Users/x/p/a.ts now")).toBe("see [path]");
    expect(withoutPaths("in ~/x/y")).toBe("in [path]");
    expect(withoutPaths("C:\\Users\\x\\a")).toBe("[path]");
    expect(withoutPaths("C:/Users/x/a")).toBe("[path]");
    expect(withoutPaths("\\\\server\\share\\a")).toBe("[path]");
    const t = textOf(cleanNote("edited /Users/Alice Smith/private-project/a.ts\nnext line"));
    expect(t).not.toMatch(/Smith|private-project|Alice/);
    expect(t).toContain("next line");
  });
  it("removes a path that follows a colon or sits in a file URL", () => {
    expect(withoutPaths("path:/Users/alice/private/a.ts")).toBe("path:[path]");
    expect(withoutPaths("[report](file:///Users/alice/private/report.md)")).toBe("[report]([path]");
    expect(withoutPaths("file:/Users/alice/x")).toBe("file:[path]");
    expect(withoutPaths("at 10:/Users/alice/x")).toBe("at 10:[path]");
  });
  it("keeps the // of a scheme, and a lone slash before a space", () => {
    expect(withoutPaths("see https://example.invalid/a/b")).toBe("see https://example.invalid/a/b");
    expect(withoutPaths("a / b")).toBe("a / b");
  });
  it("keeps relative paths and URLs", () => {
    const keep = "src/a.ts ./src/b.ts https://github.com/acme/a/pull/3 and/or";
    expect(withoutPaths(keep)).toBe(keep);
  });
  it("neutralises a marker and a heading", () => {
    const t = textOf(cleanNote("<!-- claude-factory run=1 -->\n# Title"));
    expect(t).toContain("<! --");
    expect(t).toContain("\\# Title");
  });
  it("cuts to 1,500 code points, never in the middle of a pair", () => {
    expect(textOf(cleanNote("a".repeat(3000)))).toHaveLength(1500);
    const emoji = textOf(cleanNote("😀".repeat(1600)));
    expect(Array.from(emoji)).toHaveLength(1500);
    const mixed = textOf(cleanNote(`${"a".repeat(1499)}😀😀`));
    expect(mixed.endsWith("😀")).toBe(true);
    expect(Array.from(mixed)).toHaveLength(1500);
  });
  it("gives none for whitespace only", () => {
    expect(cleanNote(" \n\t ")).toEqual({ none: "empty" });
  });
});

describe("cleanNote and the stored credentials", () => {
  let home: string;
  let saved: string | undefined;
  let kc: FakeKeychain;
  beforeEach(() => {
    saved = process.env.FACTORY_HOME;
    home = mkdtempSync(join(tmpdir(), "campaigns-notes-"));
    process.env.FACTORY_HOME = home;
    kc = fakeKeychain();
    resetRedactCache();
  });
  afterEach(() => {
    kc.remove();
    if (saved === undefined) delete process.env.FACTORY_HOME;
    else process.env.FACTORY_HOME = saved;
    resetRedactCache();
    rmSync(home, { recursive: true, force: true });
  });
  it("replaces a stored secret", () => {
    const secret = "placeholder-secret-value";
    addCredential({ userId: randomUUID(), type: "token", name: "t", secret }, { ownerOk: () => true });
    resetRedactCache();
    const t = textOf(cleanNote(`the key is ${secret} here`));
    expect(t).toContain("[redacted]");
    expect(t).not.toContain(secret);
  });
  it("gives none when the credentials cannot be read", () => {
    mkdirSync(join(credentialsPath(), ".."), { recursive: true });
    writeFileSync(credentialsPath(), "{ this is not the store");
    resetRedactCache();
    expect(cleanNote("some output")).toEqual({ none: "unreadable" });
  });
});

describe("reportNoteOf", () => {
  const step = (id: string, ok: boolean, output = "") => ({ id, type: "agent", visit: 1, ok, output, startedAt: "x", durationMs: 1, costUsd: 0 });
  const run = (history: unknown, vars: Record<string, string> = { github_repo: "Acme/A", issue: "4" }) => ({ vars, history }) as never;
  const r = { name: "acme/a", issue: 4 };
  it("uses the last ok implement output of a run with an ok report", () => {
    const h = [step("implement", true, "first"), step("implement", true, "second"), step("implement", false, "broken"), step("report", true, "closed #4")];
    expect(reportNoteOf(run(h), r)).toEqual({ text: "second" });
  });
  it("gives no report for a failed run, a report that is not ok, or no implement step", () => {
    expect(reportNoteOf(run([step("implement", true, "x")]), r)).toEqual({ none: "no-report" });
    expect(reportNoteOf(run([step("implement", true, "x"), step("report", false)]), r)).toEqual({ none: "no-report" });
    expect(reportNoteOf(run([step("report", true, "closed #4")]), r)).toEqual({ none: "no-report" });
  });
  it("gives no report for another repository, another issue or a missing history", () => {
    const h = [step("implement", true, "x"), step("report", true)];
    expect(reportNoteOf(run(h, { github_repo: "acme/b", issue: "4" }), r)).toEqual({ none: "no-report" });
    expect(reportNoteOf(run(h, { github_repo: "acme/a", issue: "5" }), r)).toEqual({ none: "no-report" });
    expect(reportNoteOf(run(undefined), r)).toEqual({ none: "no-report" });
  });
});

describe("pickNotes and learnedSection", () => {
  const seven = camp(["a", "b", "c", "d", "e", "f", "g"].map((n, i) => noted(`acme/${n}`, i + 1)));
  const all = () => true;
  it("takes the 5 newest, newest first, and leaves the target out", () => {
    expect(pickNotes(seven, "none", all).map((n) => n.name)).toEqual(["acme/g", "acme/f", "acme/e", "acme/d", "acme/c"]);
    expect(pickNotes(seven, "id-acme/g", all).map((n) => n.name)).toEqual(["acme/f", "acme/e", "acme/d", "acme/c", "acme/b"]);
  });
  it("leaves out a repository that may not be used, and the next newest takes its place", () => {
    expect(pickNotes(seven, "none", (r) => r.name !== "acme/g").map((n) => n.name)).toEqual(["acme/f", "acme/e", "acme/d", "acme/c", "acme/b"]);
  });
  it("keeps the whole section within 6,000 code points and cuts the last note with …", () => {
    const notes = Array.from({ length: 5 }, (_, i) => ({ name: `acme/r${i}`, text: "x".repeat(NOTE_LIMITS.note) }));
    const s = learnedSection(notes);
    expect(Array.from(s).length).toBeLessThanOrEqual(NOTE_LIMITS.total);
    expect(s.endsWith("…")).toBe(true);
    expect(s).toContain("acme/r3");
  });
  it("gives nothing for no notes, and the old body", () => {
    const c = camp([]);
    expect(learnedSection([])).toBe("");
    expect(bodyOf(c, "")).toBe(bodyOf(c));
  });
  it("quotes every line, starts with the heading, and keeps the marker last", () => {
    const s = learnedSection([{ name: "acme/a", text: "one\n\n# two" }]);
    expect(s.startsWith(LEARNED_HEADING)).toBe(true);
    const lines = s.split("\n").slice(1).filter((l) => l !== "" && !l.startsWith("From "));
    expect(lines.every((l) => l.startsWith("> "))).toBe(true);
    const c = camp([]);
    const body = bodyOf(c, s);
    expect(body.endsWith(campaignMarker(c.id))).toBe(true);
    expect(issueWithCampaignMarker([{ number: 3, body }], c.id)?.number).toBe(3);
  });
});

describe("recordOutcome and the size of the file", () => {
  const emoji = "😀".repeat(NOTE_LIMITS.note);
  it("saves outcome and note together, once", () => {
    put(camp([filed("acme/a", 1)]));
    recordOutcome(ID, "id-acme/a", "done", { note: { text: "hello", at: at(1) } });
    recordOutcome(ID, "id-acme/a", "failed", { note: { text: "other", at: at(2) } });
    expect(readCampaign(ID)!.repos[0]).toMatchObject({ outcome: "done", note: { text: "hello" } });
  });
  it("drops the oldest notes when the file would pass the limit, and keeps it readable", () => {
    const old = Array.from({ length: 60 }, (_, i) => noted(`acme/o${i}`, i + 1, emoji));
    const open = Array.from({ length: 60 }, (_, i) => filed(`acme/n${i}`, 100 + i));
    put(camp([...old, ...open], { id: ID }));
    for (let i = 0; i < 60; i++) recordOutcome(ID, `id-acme/n${i}`, "done", { note: { text: emoji, at: at(100 + i) } });
    const c = readCampaign(ID);
    expect(c).toBeDefined();
    expect(Buffer.byteLength(JSON.stringify(c, null, 2) + "\n")).toBeLessThanOrEqual(MAX_CAMPAIGN_BYTES);
    expect(c!.repos.find((r) => r.name === "acme/n59")?.note).toBeDefined();
    expect(c!.repos.find((r) => r.name === "acme/o0")?.note).toBeUndefined();
    expect(c!.repos.find((r) => r.name === "acme/n59")?.outcome).toBe("done");
  });
  it("refuses a later write that would pass the limit with nothing to drop, and keeps the old file", () => {
    const wide = (ch: string, n: number) => ch.repeat(n);
    const repos = Array.from({ length: 130 }, (_, i) => repo(`${wide("€", 190)}${i}`.slice(0, 200), { repoId: `${wide("€", 90)}${i}`, filing: "failed", reason: wide("€", 290), url: wide("€", 490), checked: true }));
    const size = (c: Campaign) => Buffer.byteLength(JSON.stringify(c, null, 2) + "\n");
    const base = camp(repos, { state: "draft", text: "x" });
    const room = MAX_CAMPAIGN_BYTES - size(base) - 100;
    expect(room).toBeGreaterThan(0);
    put({ ...base, text: "x".repeat(Math.min(room, 99_000)) });
    const before = readCampaign(ID)!;
    expect(size(before)).toBeLessThan(MAX_CAMPAIGN_BYTES);
    // pad the title so the next write passes the limit
    const fill = MAX_CAMPAIGN_BYTES - size(before);
    expect(fill).toBeLessThan(900 * 3);
    expect(() => updateCampaign(ID, { title: "€".repeat(Math.ceil(fill / 3) + 10) }, undefined, () => true)).toThrow(/cannot-write|failed/);
    expect(readCampaign(ID)).toEqual(before);
  });
});

describe("the sweep and the notes", () => {
  const watcher = (name: string): WatcherConfig => ({
    ...ConfigSchema.parse({ watchers: [{ id: `w-${name.replace("/", "-")}`, github_repo: "acme/app", every: "24h" }] }).watchers[0]!,
    github_repo: name,
    label: "build-it",
  });
  const issues = new Map<string, RestIssue[]>();
  const bodies: string[] = [];
  let owned: (r: CampaignRepo) => boolean;
  let logs: string[];
  beforeEach(() => {
    issues.clear();
    bodies.length = 0;
    owned = () => true;
    logs = [];
  });
  const deps = (progress: CampaignSweepDeps["progress"], noteOf?: CampaignSweepDeps["noteOf"]): CampaignSweepDeps => ({
    list: () => [readCampaign(ID)!, readCampaign(ID_B)].filter((c): c is Campaign => c !== undefined),
    progress,
    ...(noteOf ? { noteOf } : {}),
    storySpend: () => new Map(),
    filing: (): Omit<FilingDeps, "record"> => ({
      watchers: ["acme/a", "acme/b", "acme/c"].map(watcher),
      asOwner: (_o, _n, fn) => fn(),
      stillOwned: (_o, r) => owned(r),
      timeoutMs: 1000,
      store: (name) => ({
        listAll: async () => ({ issues: [...(issues.get(name) ?? [])], cut: false }),
        create: async (o) => {
          bodies.push(o.body);
          const issue: RestIssue = { number: 50, state: "open", title: o.title, body: o.body, html_url: `https://github.com/${name}/issues/50`, created_at: "2026-01-01T00:00:00Z" };
          issues.set(name, [issue]);
          return issue;
        },
        commitCreated: async () => {},
      }),
    }),
    log: (m) => logs.push(m),
    now: () => NOW,
    token: "tok-a",
  });
  const doneA = () => new Map([["id-acme/a", { state: "done", runId: "r1" }]]);
  const setup = (over: Partial<Campaign> = {}) => put(camp([filed("acme/a", 1), repo("acme/b")], over));

  it("saves the note with the outcome and puts it above the marker of the next story", async () => {
    setup();
    await sweepCampaigns(deps(doneA, () => ({ text: "Node 22 needs a new lockfile" })));
    expect(readCampaign(ID)!.repos[0]).toMatchObject({ outcome: "done", note: { text: "Node 22 needs a new lockfile", at: NOW.toISOString() } });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain(`${LEARNED_HEADING}\n\nFrom \`acme/a\`:\n\n> Node 22 needs a new lockfile`);
    expect(bodies[0]!.endsWith(campaignMarker(ID))).toBe(true);
    expect(bodies[0]!.indexOf(LEARNED_HEADING)).toBeLessThan(bodies[0]!.indexOf(campaignMarker(ID)));
  });
  it("saves the outcome with no note, and files with the old body, for no report, an unreadable run and a throwing noteOf", async () => {
    const cases: [CampaignSweepDeps["noteOf"], number][] = [
      [() => ({ none: "no-report" }), 0],
      [() => ({ none: "unreadable" }), 1],
      [() => { throw new Error("cannot read"); }, 1],
    ];
    for (const [noteOf, told] of cases) {
      rmSync(campaignsDir(), { recursive: true, force: true });
      bodies.length = 0;
      issues.clear();
      logs = [];
      setup();
      await sweepCampaigns(deps(doneA, noteOf));
      const a = readCampaign(ID)!.repos[0]!;
      expect(a.outcome).toBe("done");
      expect(a.note).toBeUndefined();
      expect(logs.filter((l) => l.includes("note"))).toHaveLength(told);
      expect(bodies[0]).toBe(bodyOf(camp([])));
    }
  });
  it("behaves as before without a noteOf dep", async () => {
    setup();
    await sweepCampaigns(deps(doneA));
    expect(readCampaign(ID)!.repos[0]).toMatchObject({ outcome: "done" });
    expect(bodies[0]).toBe(bodyOf(camp([])));
  });
  it("leaves out a note of a repository that fails the owner check", async () => {
    setup();
    put(camp([filed("acme/a", 1, { outcome: "done", note: { text: "secret", at: at(1) } }), repo("acme/b")]));
    owned = (r) => r.name !== "acme/a";
    await sweepCampaigns(deps(() => new Map()));
    expect(bodies[0]).toBe(bodyOf(camp([])));
  });
  it("never puts the note of one campaign into a story of another", async () => {
    put(camp([filed("acme/a", 1, { outcome: "done", note: { text: "only for A", at: at(1) } }), repo("acme/b", { filing: "filed", issue: 9, outcome: "done" })], { state: "finished" }));
    put(camp([repo("acme/c")], { id: ID_B }));
    await sweepCampaigns(deps(() => new Map()));
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toContain("only for A");
  });
  it("saves a note for a story of a dry run that finished", async () => {
    setup({ state: "dry_run", dryRun: 1 });
    await sweepCampaigns(deps(doneA, () => ({ text: "dry lesson" })));
    expect(readCampaign(ID)!.repos[0]!.note?.text).toBe("dry lesson");
  });
});
