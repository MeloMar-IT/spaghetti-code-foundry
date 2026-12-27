// Postmortems and follow-up stories of serious product faults (#1807): the pure rules, the readers of the fault files, and the filing
// decisions through an in-process story store (no subprocess, no git). The real GitHub wiring is in product-fault-postmortem-chain.test.ts.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withGhEnv } from "../src/github.js";
import { NO_NAMES } from "../src/monitor/clean.js";
import { gapPolicyFor } from "../src/monitor/gap-stories.js";
import { gapMarker } from "../src/monitor/gaps.js";
import type { IncidentSources } from "../src/monitor/incident-check.js";
import { readIncidents, saveIncidents, type Incident } from "../src/monitor/incidents.js";
import { checkPostmortems } from "../src/monitor/postmortem-check.js";
import { postmortemMarker, type ProductFaultFacts } from "../src/monitor/postmortem.js";
import { mergeAlert, type ProductFault } from "../src/product-faults/model.js";
import { faultIncidentInputs, faultPostmortemFacts, readFaultIncidentInputs } from "../src/product-faults/incidents.js";
import { saveFaultCheck, verifyFile, type FaultCheck } from "../src/product-faults/store.js";
import { saveFaultStory, storiesFile, type FaultStory } from "../src/product-faults/story-files.js";

// The story store of each repository, in this process: its issues (newest first when listed) and every call made to it.
const mem = vi.hoisted(() => {
  interface Rec {
    number: number; state: "open" | "closed"; state_reason: null; closed_at: null; title: string; body: string;
    labels: { name: string }[]; html_url: string; created_at: string; user: { login: string };
  }
  type Call = { op: "create" | "edit" | "label"; repo: string; title?: string; labels?: string[]; body?: string; issue?: number };
  const repos = new Map<string, Rec[]>();
  /** The account the issues made here have as author (a user, or an App's bot). */
  const author = { login: "foundry-bot" };
  const calls: Call[] = [];
  const issues = (repo: string): Rec[] => {
    let list = repos.get(repo);
    if (!list) {
      list = [];
      repos.set(repo, list);
    }
    return list;
  };
  const store = (repo: string) => ({
    listAll: async (o: { pages: number }) => {
      const sorted = [...issues(repo)].sort((a, b) => b.number - a.number);
      const cap = o.pages * 100;
      return { issues: sorted.slice(0, cap), cut: sorted.length > cap };
    },
    stepLogin: async () => author.login.toUpperCase(),
    createLabelIfMissing: async (name: string) => {
      calls.push({ op: "label", repo, labels: [name] });
    },
    create: async (o: { title: string; body: string; labels: string[] }) => {
      const list = issues(repo);
      const number = Math.max(99, ...list.map((x) => x.number)) + 1;
      const rec: Rec = {
        number, state: "open", state_reason: null, closed_at: null, title: o.title, body: o.body, labels: o.labels.map((name) => ({ name })),
        html_url: `https://example.invalid/${repo}/issues/${number}`, created_at: "2026-06-10T12:00:00.000Z",
        user: { login: author.login },
      };
      list.push(rec);
      calls.push({ op: "create", repo, title: o.title, labels: o.labels, body: o.body });
      return rec;
    },
    edit: async (n: number, o: { body: string }) => {
      const rec = issues(repo).find((x) => x.number === n);
      if (!rec) throw new Error(`no issue ${n}`);
      rec.body = o.body;
      calls.push({ op: "edit", repo, issue: n, body: o.body });
      return rec;
    },
  });
  return { repos, calls, issues, store, author };
});
vi.mock("../src/stories/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/stories/store.js")>()),
  storeFor: (repo: string) => mem.store(repo),
}));

const NOW = new Date("2026-06-10T12:00:00.000Z");
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();
const later = (min: number) => new Date(NOW.getTime() + min * 60_000);
const REPO = "acme/shop";
const REPORT_TO = "acme/alpha";
const SHA = "a".repeat(40);
const ID = "0123456789ab";

const fault = (over: Partial<ProductFault> = {}): ProductFault => ({
  ...mergeAlert([], { repo: REPO, title: "TypeError: x", frame: "at render (view.js:1:2)", text: "boom" }, new Date(ago(300)), (t) => t).fault,
  investigation: { at: ago(280), verdict: "bug", cause: "The parser drops the last line." }, ...over,
});
const check = (over: Partial<FaultCheck> = {}): FaultCheck => ({
  issue: 7, tag: "release-2026-06-10", sha: SHA, madeAt: ago(60), until: ago(20), hours: 24, state: "gone", decidedAt: ago(20), baseline: { count: 1, healthCount: 0 }, ...over,
});

describe("which faults are incidents", () => {
  const stories = (s: FaultStory | undefined) => new Map(s ? [[fault().id, s]] : []);
  const repos = new Set([REPO]);

  it("an urgent fault with a story is serious; a back check is serious; a gone check is the end", () => {
    const f = fault();
    expect(faultIncidentInputs([f], stories({ at: ago(280), issue: 7, urgent: { at: ago(290), by: "alert" } }), new Map(), repos))
      .toEqual([{ id: f.id, repo: REPO, start: f.firstSeen, story: 7, serious: "urgent", lastSeen: f.lastSeen }]);
    expect(faultIncidentInputs([f], stories({ at: ago(280), issue: 7 }), new Map([[f.id, check({ state: "back" })]]), repos)[0]).toMatchObject({ serious: "back" });
    const gone = faultIncidentInputs([f], stories({ at: ago(280), issue: 7, urgent: { at: ago(290), by: "alert" } }), new Map([[f.id, check()]]), repos)[0]!;
    expect(gone).toMatchObject({ serious: "urgent", end: ago(20) });
    const plain = faultIncidentInputs([f], stories({ at: ago(280), issue: 7 }), new Map(), repos)[0]!;
    expect(plain.serious).toBeUndefined();
  });

  it("a fault without a story or in another repository gives nothing", () => {
    const f = fault();
    expect(faultIncidentInputs([f], stories({ at: ago(280) }), new Map(), repos)).toEqual([]);
    expect(faultIncidentInputs([f], stories({ at: ago(280), issue: 7 }), new Map(), new Set(["other/repo"]))).toEqual([]);
  });
});

describe("the fault files", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pf-pm-"));
    file = join(dir, "product-faults.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const plant = (f: ProductFault, s?: FaultStory, c?: FaultCheck) => {
    writeFileSync(file, JSON.stringify({ version: 1, faults: [f] }));
    if (s) saveFaultStory(f.id, () => s, NOW, file);
    if (c) saveFaultCheck(f.id, () => c, NOW, file);
  };

  it("a broken stories file is not known", () => {
    const f = fault();
    plant(f, { at: ago(280), issue: 7 });
    expect(readFaultIncidentInputs(new Set([REPO]), file)).toHaveLength(1);
    writeFileSync(storiesFile(file), "{not json");
    expect(readFaultIncidentInputs(new Set([REPO]), file)).toBeUndefined();
  });

  it("the facts go through the guard, and an unknown id gives none", () => {
    const f = fault({ title: "TypeError: SECRETWORD in x" });
    plant(f, { at: ago(280), issue: 7 }, check());
    const facts = faultPostmortemFacts(f.id, (t) => t.replace(/SECRETWORD/g, "").replace(/\s+/g, " "), file)!;
    expect(facts.title).toBe("TypeError: in x");
    expect(facts.cause).toBe("The parser drops the last line.");
    expect(facts.release).toEqual({ tag: "release-2026-06-10", at: ago(60) });
    expect(faultPostmortemFacts("0".repeat(64), (t) => t, file)).toBeUndefined();
    expect(faultPostmortemFacts(f.id, () => { throw new Error("guard"); }, file)).toBeUndefined();
  });

  it("a damaged file leaves the facts unknown until it is repaired", () => {
    const f = fault();
    plant(f, { at: ago(280), issue: 7 }, check());
    const goodVerify = readFileSync(verifyFile(file), "utf8");
    const goodStories = readFileSync(storiesFile(file), "utf8");
    expect(faultPostmortemFacts(f.id, (t) => t, file)?.release).toBeDefined();
    // A damaged verification file: the release is unknown, so nothing is written.
    writeFileSync(verifyFile(file), "{not json");
    expect(faultPostmortemFacts(f.id, (t) => t, file)).toBeUndefined();
    writeFileSync(verifyFile(file), goodVerify);
    expect(faultPostmortemFacts(f.id, (t) => t, file)?.release).toBeDefined();
    // A damaged stories file: the story is unknown, so nothing is written either.
    writeFileSync(storiesFile(file), "{not json");
    expect(faultPostmortemFacts(f.id, (t) => t, file)).toBeUndefined();
    writeFileSync(storiesFile(file), goodStories);
    expect(faultPostmortemFacts(f.id, (t) => t, file)?.story).toEqual({ issue: 7, at: ago(280) });
  });

  it("events after the end of the incident are left out", () => {
    const f = fault();
    // gone at 20 minutes ago, then back (a newer release and check): the facts stop at the end.
    plant(f, { at: ago(280), issue: 7, urgent: { at: ago(290), by: "alert" } }, check({ state: "back", madeAt: ago(10), decidedAt: ago(5), tag: "release-2026-06-11" }));
    const cut = faultPostmortemFacts(f.id, (t) => t, file, ago(20))!;
    expect(cut.release).toBeUndefined();
    expect(cut.check).toEqual({ state: "gone", at: ago(20) });
    expect(cut.urgentAt).toBe(ago(290));
    expect(cut.count).toBe(1);
    const open = faultPostmortemFacts(f.id, (t) => t, file)!;
    expect(open.check).toEqual({ state: "back", at: ago(5) });
  });
});

describe("the postmortem issue and the follow-up stories", () => {
  let file: string;
  let dir: string;
  let sources: IncidentSources;
  let logs: string[];
  let visibility: "public" | "private" | "unknown";
  let guardGo: boolean;

  const facts: ProductFaultFacts = {
    id: "f".repeat(64), title: "TypeError: x", frame: "at render (view.js:1:2)", cause: "The parser drops the last line.", count: 3,
    firstSeen: ago(300), lastSeen: ago(250), story: { issue: 7, at: ago(280) }, urgentAt: ago(290),
    release: { tag: "release-2026-06-10", at: ago(60) }, check: { state: "gone", at: ago(20) },
  };
  const incident = (over: Partial<Incident> = {}): Incident => ({
    id: ID, kind: "product-fault", repo: REPO, subject: `${REPO}|${"f".repeat(64)}`, key: `${REPO}|${"f".repeat(64)}`, start: ago(300), end: ago(20), seenAt: ago(300),
    summary: "A product fault was marked urgent.", evidence: { fault: "f".repeat(64), story: 7, serious: "urgent" }, ...over,
  });

  beforeEach(() => {
    mem.repos.clear();
    mem.calls.length = 0;
    mem.author.login = "foundry-bot";
    dir = mkdtempSync(join(tmpdir(), "pf-pm-case-"));
    file = join(dir, "monitor-incidents.json");
    logs = [];
    visibility = "private";
    guardGo = true;
    sources = {
      file, postmortemsDir: join(dir, "postmortems"), repairsFile: join(dir, "repairs.jsonl"), names: () => ({ ...NO_NAMES, repos: [REPO, REPORT_TO] }),
      clean: { scan: async (t) => t }, gapPolicy: () => gapPolicyFor("delivery-handoff", "build"),
      productFault: () => facts, repoSignIn: (_r, fn) => fn(), visibility: async () => visibility, storyGuard: () => ({ go: guardGo }),
    };
    saveIncidents({ version: 1, incidents: [incident()] }, file);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = (now = NOW) => checkPostmortems({ now, load: () => undefined, findings: [], target: REPORT_TO, epic: 1038, sources, log: (l) => logs.push(l), act: () => {} });
  const ref = () => readIncidents(file).file.incidents[0]!.postmortem!;
  const created = () => mem.calls.filter((c) => c.op === "create");
  const pmIssues = () => created().filter((c) => c.labels?.includes("postmortem"));
  const stories = () => created().filter((c) => c.labels?.includes("postmortem-gap"));
  const fileText = () => readFileSync(join(sources.postmortemsDir!, readdirSync(sources.postmortemsDir!)[0]!), "utf8");

  it("files the issue once, in the repository of the fault and not in report_to, with the label and the marker", async () => {
    await run();
    await run(later(1));
    expect(pmIssues()).toHaveLength(1);
    expect(pmIssues()[0]!.title).toBe("Postmortem 2026-06-10: A serious product fault");
    expect(pmIssues()[0]!.body).toContain(postmortemMarker(ID));
    expect(ref()).toMatchObject({ repo: REPO });
    expect(mem.calls.some((c) => c.repo === REPORT_TO)).toBe(false);
  });

  it("every value is in a code span and the alert text is never there", async () => {
    await run();
    const body = pmIssues()[0]!.body!;
    expect(body).toContain("- Title: `TypeError: x`");
    expect(body).toContain("- Cause found by the investigation: `The parser drops the last line.`");
    expect(body).not.toContain("boom");
  });

  it("a private repository gets the first frame; a public or unknown one does not (the file keeps it)", async () => {
    await run();
    expect(pmIssues()[0]!.body).toContain("- First frame: `at render (view.js:1:2)`");
    for (const v of ["public", "unknown"] as const) {
      mem.repos.clear();
      mem.calls.length = 0;
      const data = readIncidents(file).file;
      const p = data.incidents[0]!.postmortem!;
      delete p.issue;
      delete p.repo;
      delete p.url;
      delete p.gaps;
      saveIncidents(data, file);
      visibility = v;
      await run();
      expect(pmIssues().at(-1)!.body, v).not.toContain("- First frame:");
      expect(pmIssues().at(-1)!.body, v).toContain("- Title: `TypeError: x`");
    }
    expect(fileText()).toContain("- First frame: `at render (view.js:1:2)`");
  });

  it("without a sign-in for the repository nothing is filed and the postmortem stays pending", async () => {
    delete sources.repoSignIn;
    await run();
    expect(pmIssues()).toEqual([]);
    expect(mem.calls.filter((c) => c.repo === REPO)).toEqual([]);
    expect(ref().issue).toBeUndefined();
    expect(ref().triedAt).toBeDefined();
    // The sign-in is asked for that repository, and a refusal is not an ambient fallback.
    const asked: string[] = [];
    sources.repoSignIn = async (r) => {
      asked.push(r);
      throw new Error(`no eligible sign-in for ${r}`);
    };
    await run();
    expect(asked).toEqual([REPO]);
    expect(pmIssues()).toEqual([]);
  });

  it("while stories wait, nothing is filed", async () => {
    guardGo = false;
    await run();
    expect(pmIssues()).toEqual([]);
    expect(stories()).toEqual([]);
    guardGo = true;
    await run(later(1));
    expect(pmIssues()).toHaveLength(1);
  });

  it("makes the two follow-up stories once each, with the id marker, and lists them", async () => {
    await run();
    expect(stories().map((s) => s.title)).toEqual(["Add a test for the cause after: A serious product fault", "Report this fault sooner after: A serious product fault"]);
    expect(stories()[0]!.body).toContain(gapMarker("product-fault", "cause-test", ID));
    expect(stories()[0]!.body).toContain("Bug story: #7");
    expect(stories()[0]!.body).not.toContain("Epic");
    expect(fileText()).toMatch(/## Gaps[\s\S]*Add a test for the cause after: A serious product fault: story #\d+/);
    expect(ref().gapsListed).toBe(true);
    await run(later(1));
    expect(stories()).toHaveLength(2);
  });

  it("finds a story again after a lost save, also when it was closed or lost its label", async () => {
    await run();
    const made = mem.issues(REPO).find((i) => i.title.startsWith("Report this fault sooner"));
    if (!made) throw new Error("the story was not made");
    made.state = "closed";
    made.labels = [];
    const data = readIncidents(file).file;
    const p = data.incidents[0]!.postmortem!;
    p.gaps![1] = { kind: "early-signal", attempt: true };
    delete p.gapsListed;
    saveIncidents(data, file);
    await run(later(1));
    expect(stories()).toHaveLength(2);
    expect(ref().gaps![1]).toMatchObject({ kind: "early-signal", issue: made.number });
    expect(ref().gaps![1]!.covered).toBeUndefined();
  });

  /** An issue of someone else that copies the marker line of ours. */
  const forged = (number: number, body: string): void => {
    mem.issues(REPO).push({
      number, state: "open", state_reason: null, closed_at: null, title: "Looks like ours", body, labels: [], html_url: `https://example.invalid/${number}`,
      created_at: ago(30), user: { login: "intruder" },
    });
  };

  it("an issue of someone else with the marker of the postmortem is not taken up: ours is filed", async () => {
    forged(500, `Copied.\n\n${postmortemMarker(ID)}`);
    await run();
    expect(pmIssues()).toHaveLength(1);
    expect(ref().issue).toBeGreaterThan(500);
    expect(ref().issue).not.toBe(500);
  });

  it("an issue of someone else with the marker of a gap is not taken up: the story is made, and found again after a lost save", async () => {
    forged(500, `Copied.\n\n${gapMarker("product-fault", "early-signal", ID)}`);
    await run();
    expect(stories()).toHaveLength(2);
    const ours = ref().gaps![1]!.issue!;
    expect(ours).toBeGreaterThan(500);
    // A lost save: the record knows only that a story may have been made. The search finds ours, not the copy.
    const data = readIncidents(file).file;
    const p = data.incidents[0]!.postmortem!;
    p.gaps![1] = { kind: "early-signal", attempt: true };
    delete p.gapsListed;
    saveIncidents(data, file);
    await run(later(1));
    expect(stories()).toHaveLength(2);
    expect(ref().gaps![1]).toMatchObject({ issue: ours });
  });

  it("with a GitHub App, a copied marker of someone else is discarded and the issue is filed by its bot; its own is found again", async () => {
    mem.author.login = "foundry-app[bot]";
    sources.repoSignIn = (_r, fn) => withGhEnv({ stamp: "app", app: true, login: "Foundry-App[bot]" }, fn);
    forged(500, `Copied.\n\n${postmortemMarker(ID)}`);
    await run();
    expect(pmIssues()).toHaveLength(1);
    const ours = ref().issue!;
    expect(ours).toBeGreaterThan(500);
    // A lost save: the search finds the issue of the bot, not the copy.
    const data = readIncidents(file).file;
    const p = data.incidents[0]!.postmortem!;
    delete p.issue;
    delete p.repo;
    delete p.url;
    delete p.gaps;
    saveIncidents(data, file);
    await run(later(1));
    expect(pmIssues()).toHaveLength(1);
    expect(ref().issue).toBe(ours);
  });

  it("with a GitHub App whose login is not known, the step stays pending and nothing is made, also without such an issue", async () => {
    sources.repoSignIn = (_r, fn) => withGhEnv({ stamp: "app", app: true }, fn);
    forged(500, `Copied.\n\n${postmortemMarker(ID)}`);
    await run();
    expect(created()).toEqual([]);
    expect(ref().issue).toBeUndefined();
    expect(ref().triedAt).toBeDefined();
    // Without such an issue the App still files nothing while its login is unknown (#2004).
    mem.repos.clear();
    await run(later(1));
    expect(created()).toEqual([]);
    expect(logs.join("\n")).toContain("cannot be read");
    // Once a login is known it files once.
    mem.author.login = "foundry-app[bot]";
    sources.repoSignIn = (_r, fn) => withGhEnv({ stamp: "app", app: true, login: "Foundry-App[bot]" }, fn);
    await run(later(2));
    expect(pmIssues()).toHaveLength(1);
  });

  it("the postmortem keeps the facts up to the end when the fault came back afterwards", async () => {
    const faults = join(dir, "product-faults.json");
    const f = fault();
    writeFileSync(faults, JSON.stringify({ version: 1, faults: [f] }));
    saveFaultStory(f.id, () => ({ at: ago(280), issue: 7 }), NOW, faults);
    saveFaultCheck(f.id, () => check({ state: "back", madeAt: ago(10), decidedAt: ago(5), tag: "release-2026-06-11" }), NOW, faults);
    sources.productFault = (id, until) => faultPostmortemFacts(id, (t) => t, faults, until);
    saveIncidents({ version: 1, incidents: [incident({ evidence: { fault: f.id, story: 7, serious: "urgent" } })] }, file);
    await run();
    const text = fileText();
    expect(text).toContain("The check after the release found the fault gone.");
    expect(text).not.toContain("The fault came back after the release of its fix.");
    expect(text).not.toContain("release-2026-06-11");
  });

  describe("with more issues in the repository than one search reads", () => {
    // The postmortem and its two stories are made first; then the stories are taken away and the repository is filled with 600 issues.
    // The list is newest first and reads 500 of them: the newest are numbers 1100 to 1599.
    const RECENT = "2026-06-10T11:55:00.000Z";
    const OLD = "2026-06-10T11:00:00.000Z";
    const MARKER_NUMBER = 1550;
    const addIssue = (number: number, created: string, body = "filler") => {
      mem.issues(REPO).push({
        number, state: "open", state_reason: null, closed_at: null, title: `Filler ${number}`, body, labels: [], html_url: `https://example.invalid/${number}`, created_at: created,
        user: { login: "someone" },
      });
    };
    async function withGapsToFind(): Promise<number> {
      await run();
      const data = readIncidents(file).file;
      const p = data.incidents[0]!.postmortem!;
      delete p.gaps;
      delete p.gapsListed;
      saveIncidents(data, file);
      mem.repos.set(REPO, mem.issues(REPO).filter((i) => !i.labels.some((l) => l.name === "postmortem-gap")));
      for (let n = 1000; n < 1600; n++) addIssue(n, RECENT);
      // The story of the first gap is among the newest 500: found by its marker, with no label and in any state.
      mem.issues(REPO).push({
        number: MARKER_NUMBER, state: "open", state_reason: null, closed_at: null, title: "Add a test for the cause after: A serious product fault",
        body: `Earlier.\n\n${gapMarker("product-fault", "cause-test", ID)}`, labels: [], html_url: `https://example.invalid/${MARKER_NUMBER}`, created_at: RECENT, user: { login: "foundry-bot" },
      });
      return stories().length;
    }

    it("takes a story it finds, and makes nothing while a gap is not found and the list does not reach back far enough", async () => {
      const before = await withGapsToFind();
      await run(later(1));
      expect(ref().gaps![0]).toMatchObject({ kind: "cause-test", issue: MARKER_NUMBER });
      expect(ref().gaps![1]).toEqual({ kind: "early-signal" });
      expect(stories()).toHaveLength(before);
      expect(ref().gapsTriedAt).toBeDefined();
      expect(ref().gapsListed).toBeUndefined();
    });

    it("makes the missing story once the list reaches an issue older than the postmortem file", async () => {
      const before = await withGapsToFind();
      addIssue(1200, OLD);
      await run(later(1));
      expect(ref().gaps![0]).toMatchObject({ kind: "cause-test", issue: MARKER_NUMBER });
      expect(ref().gaps![1]).toMatchObject({ kind: "early-signal" });
      expect(ref().gaps![1]!.issue).toBeGreaterThan(0);
      expect(stories()).toHaveLength(before + 1);
      expect(ref().gapsListed).toBe(true);
    });
  });
});
