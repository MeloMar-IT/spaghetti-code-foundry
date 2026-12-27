// Recovery of the postmortem issue and the gap stories of a product fault (#1921): the search that reads further at each check, the
// facts copy used by the postmortem, and the account saved before an issue is made. In-process store, no network.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withGhEnv, type RestIssue } from "../src/github.js";
import { NO_NAMES } from "../src/monitor/clean.js";
import { gapPolicyFor } from "../src/monitor/gap-stories.js";
import type { IncidentSources } from "../src/monitor/incident-check.js";
import { readIncidents, saveIncidents, type Incident } from "../src/monitor/incidents.js";
import { ownMarked, requiredLogin } from "../src/monitor/own-issues.js";
import { checkPostmortems } from "../src/monitor/postmortem-check.js";
import { postmortemHash, postmortemMarker, type ProductFaultFacts } from "../src/monitor/postmortem.js";

const mem = vi.hoisted(() => {
  interface Rec {
    number: number; state: "open" | "closed"; state_reason: null; closed_at: null; title: string; body: string;
    labels: { name: string }[]; html_url: string; created_at: string; user: { login: string };
  }
  const repos = new Map<string, Rec[]>();
  const author = { login: "foundry-bot" };
  const calls: { op: "create" | "label"; repo: string; title?: string; labels?: string[] }[] = [];
  const pages: number[] = [];
  const hooks: { onCreate?: (labels: string[]) => void; forceCut: boolean; loginCalls: number; loginFails: boolean } = { forceCut: false, loginCalls: 0, loginFails: false };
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
      pages.push(o.pages);
      const sorted = [...issues(repo)].sort((a, b) => b.number - a.number);
      const cap = o.pages * 100;
      return { issues: sorted.slice(0, cap), cut: hooks.forceCut || sorted.length > cap };
    },
    stepLogin: async () => {
      hooks.loginCalls++;
      if (hooks.loginFails) throw new Error("no login");
      return author.login.toUpperCase();
    },
    createLabelIfMissing: async (name: string) => {
      calls.push({ op: "label", repo, labels: [name] });
    },
    create: async (o: { title: string; body: string; labels: string[] }) => {
      hooks.onCreate?.(o.labels);
      const list = issues(repo);
      const number = Math.max(99, ...list.map((x) => x.number)) + 1;
      const rec: Rec = {
        number, state: "open", state_reason: null, closed_at: null, title: o.title, body: o.body, labels: o.labels.map((name) => ({ name })),
        html_url: `https://example.invalid/${repo}/issues/${number}`, created_at: "2026-06-10T12:00:00.000Z", user: { login: author.login },
      };
      list.push(rec);
      calls.push({ op: "create", repo, title: o.title, labels: o.labels });
      return rec;
    },
    edit: async (n: number, o: { body: string }) => {
      const rec = issues(repo).find((x) => x.number === n);
      if (!rec) throw new Error(`no issue ${n}`);
      rec.body = o.body;
      return rec;
    },
  });
  return { repos, calls, issues, store, author, pages, hooks };
});
vi.mock("../src/stories/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/stories/store.js")>()),
  storeFor: (repo: string) => mem.store(repo),
}));

const NOW = new Date("2026-06-10T12:00:00.000Z");
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();
const later = (min: number) => new Date(NOW.getTime() + min * 60_000);
const REPO = "acme/shop";
const FID = "f".repeat(64);
const ID = "0123456789ab";

const facts = (over: Partial<ProductFaultFacts> = {}): ProductFaultFacts => ({
  id: FID, title: "TypeError: x", frame: "at render (view.js:1:2)", cause: "The parser drops the last line.", count: 3,
  firstSeen: ago(300), lastSeen: ago(250), story: { issue: 7, at: ago(280) }, urgentAt: ago(290),
  release: { tag: "release-2026-06-10", at: ago(60) }, check: { state: "gone", at: ago(20) }, ...over,
});
const incident = (over: Partial<Incident> = {}): Incident => ({
  id: ID, kind: "product-fault", repo: REPO, subject: `${REPO}|${FID}`, key: `${REPO}|${FID}`, start: ago(300), end: ago(20), seenAt: ago(300),
  summary: "A product fault was marked urgent.", evidence: { fault: FID, story: 7, serious: "urgent" }, ...over,
});

describe("recovery of a product fault's postmortem", () => {
  let dir: string;
  let file: string;
  let sources: IncidentSources;
  let logs: string[];
  let liveCalls: number;

  beforeEach(() => {
    mem.repos.clear();
    mem.calls.length = 0;
    mem.pages.length = 0;
    mem.author.login = "foundry-bot";
    mem.hooks.onCreate = undefined;
    mem.hooks.forceCut = false;
    mem.hooks.loginCalls = 0;
    mem.hooks.loginFails = false;
    dir = mkdtempSync(join(tmpdir(), "pf-recovery-"));
    file = join(dir, "monitor-incidents.json");
    logs = [];
    liveCalls = 0;
    sources = {
      file, postmortemsDir: join(dir, "postmortems"), repairsFile: join(dir, "repairs.jsonl"), names: () => ({ ...NO_NAMES, repos: [REPO] }),
      clean: { scan: async (t) => t }, gapPolicy: () => gapPolicyFor("delivery-handoff", "build"),
      productFault: () => {
        liveCalls++;
        return facts({ release: { tag: "release-2026-06-11", at: ago(5) }, check: { state: "back", at: ago(2) } });
      },
      repoSignIn: (_r, fn) => fn(), visibility: async () => "private", storyGuard: () => ({ go: true }),
    };
    saveIncidents({ version: 1, incidents: [incident()] }, file);
  });
  afterEach(() => {
    mem.hooks.onCreate = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  const run = (now = NOW) => checkPostmortems({ now, load: () => undefined, findings: [], target: "acme/alpha", sources, log: (l) => logs.push(l), act: () => {} });
  const record = () => readIncidents(file).file.incidents[0]!;
  const ref = () => record().postmortem!;
  const edit = (fn: (i: Incident) => void): void => {
    const data = readIncidents(file).file;
    fn(data.incidents[0]!);
    saveIncidents(data, file);
  };
  const created = () => mem.calls.filter((c) => c.op === "create");
  const stories = () => created().filter((c) => c.labels?.includes("postmortem-gap"));
  const issueFile = () => readFileSync(join(sources.postmortemsDir!, readdirSync(sources.postmortemsDir!)[0]!), "utf8");
  const filler = (n: number): void => {
    for (let k = 0; k < n; k++) {
      mem.issues(REPO).push({
        number: 1000 + k, state: "open", state_reason: null, closed_at: null, title: "other", body: "", labels: [], html_url: `https://example.invalid/${k}`,
        created_at: ago(1), user: { login: "someone" },
      });
    }
  };
  /** The state after everything was made, then the early-signal story is lost: its gap has no story, and 600 newer issues hide the other. */
  const lostStories = async (): Promise<void> => {
    await run();
    const lost = mem.issues(REPO).findIndex((x) => x.title.startsWith("Report this fault sooner"));
    mem.issues(REPO).splice(lost, 1);
    edit((i) => {
      for (const g of i.postmortem!.gaps!) {
        delete g.issue;
        delete g.repo;
        delete g.url;
      }
      delete i.postmortem!.gapsListed;
    });
    filler(600);
    mem.calls.length = 0;
    mem.pages.length = 0;
  };

  it("a story hidden by newer issues is found at a later check, and the page count goes away", async () => {
    await lostStories();
    await run(later(1));
    expect(created()).toEqual([]);
    expect(ref().gapPages).toBe(10);
    expect(ref().gapsTriedAt).toBeDefined();
    expect(mem.pages).toEqual([5]);
    await run(later(2));
    expect(mem.pages.at(-1)).toBe(10);
    // The story that was there is taken up; the one that was lost is made once.
    expect(stories().map((s) => s.title)).toEqual(["Report this fault sooner after: A serious product fault"]);
    expect(ref().gaps!.every((g) => g.issue !== undefined)).toBe(true);
    expect(ref().gapsListed).toBe(true);
    expect(ref().gapPages).toBeUndefined();
  });

  it("the search never reads more than 64 pages and says so", async () => {
    await lostStories();
    edit((i) => {
      i.postmortem!.gapPages = 1000;
    });
    mem.hooks.forceCut = true;
    await run(later(1));
    expect(mem.pages).toEqual([64]);
    expect(ref().gapPages).toBe(64);
    expect(created()).toEqual([]);
    expect(logs.join("\n")).toContain("too many issues to search");
  });

  it("the page count doubles at each check up to the limit", async () => {
    await lostStories();
    mem.hooks.forceCut = true;
    for (let n = 0; n < 6; n++) await run(later(n + 1));
    expect(mem.pages).toEqual([5, 10, 20, 40, 64, 64]);
    expect(created()).toEqual([]);
  });

  it("the account is saved with the marker before the issue and the stories are made", async () => {
    const seen: { labels: string[]; by?: string; gapBy: (string | undefined)[] }[] = [];
    mem.hooks.onCreate = (labels) => {
      const p = record().postmortem!;
      seen.push({ labels, by: p.attempt?.by, gapBy: (p.gaps ?? []).filter((g) => g.attempt).map((g) => g.by) });
    };
    await run();
    expect(seen).toHaveLength(3);
    expect(seen[0]).toMatchObject({ labels: ["postmortem"], by: "foundry-bot" });
    expect(seen[1]!.gapBy).toEqual(["foundry-bot"]);
    expect(seen[2]!.gapBy).toEqual(["foundry-bot"]);
    expect(ref().attempt).toBeUndefined();
    expect(ref().gaps!.every((g) => g.attempt === undefined && g.by === undefined)).toBe(true);
  });

  describe("a product fault needs a readable login before anything is made (#2004)", () => {
    const seen: { labels: string[]; by?: string; gapBy: (string | undefined)[] }[] = [];
    beforeEach(() => {
      seen.length = 0;
      mem.hooks.onCreate = (labels) => {
        const p = record().postmortem!;
        seen.push({ labels, by: p.attempt?.by, gapBy: (p.gaps ?? []).filter((g) => g.attempt).map((g) => g.by) });
      };
    });
    const pm = () => created().filter((c) => c.labels?.includes("postmortem") && !c.labels.includes("postmortem-gap"));

    it("a failed login call makes nothing; the next check makes the issue and both stories once", async () => {
      mem.hooks.loginFails = true;
      await run();
      expect(mem.calls).toEqual([]);
      expect(ref().attempt).toBeUndefined();
      expect(ref().issue).toBeUndefined();
      expect(ref().triedAt).toBeDefined();
      expect(logs.join("\n")).toContain("cannot be read");
      mem.hooks.loginFails = false;
      await run(later(1));
      expect(created()).toHaveLength(3);
      expect(seen[0]).toMatchObject({ labels: ["postmortem"], by: "foundry-bot" });
      expect(seen[1]!.gapBy).toEqual(["foundry-bot"]);
      expect(seen[2]!.gapBy).toEqual(["foundry-bot"]);
      expect(ref().gapsListed).toBe(true);
      await run(later(2));
      expect(created()).toHaveLength(3);
    });

    it("an empty answer makes nothing", async () => {
      mem.author.login = "  ";
      await run();
      expect(mem.calls).toEqual([]);
      expect(logs.join("\n")).toContain("cannot be read");
      mem.author.login = "foundry-bot";
      await run(later(1));
      expect(pm()).toHaveLength(1);
      expect(stories()).toHaveLength(2);
    });

    it("an incomplete search makes nothing; the next check makes the issue with the login saved", async () => {
      mem.hooks.forceCut = true;
      mem.hooks.loginFails = true;
      await run();
      expect(created()).toEqual([]);
      expect(mem.calls).toEqual([]);
      mem.hooks.forceCut = false;
      mem.hooks.loginFails = false;
      await run(later(1));
      expect(pm()).toHaveLength(1);
      expect(seen[0]).toMatchObject({ by: "foundry-bot" });
    });

    it("the issue is filed earlier and the login fails at the gaps step: no story and no label until it is readable", async () => {
      const policy = sources.gapPolicy;
      sources.gapPolicy = undefined;
      await run();
      expect(pm()).toHaveLength(1);
      expect(stories()).toEqual([]);
      sources.gapPolicy = policy;
      mem.hooks.loginFails = true;
      mem.calls.length = 0;
      await run(later(1));
      expect(created()).toEqual([]);
      expect(JSON.stringify(mem.calls)).not.toContain("postmortem-gap");
      expect(ref().gaps!.every((g) => g.issue === undefined && g.attempt === undefined)).toBe(true);
      expect(ref().gapsTriedAt).toBeDefined();
      expect(logs.join("\n")).toMatch(/gap stories.*cannot be read/);
      mem.hooks.loginFails = false;
      seen.length = 0;
      await run(later(2));
      expect(stories()).toHaveLength(2);
      expect(seen.map((s) => s.gapBy)).toEqual([["foundry-bot"], ["foundry-bot"]]);
    });

    it("a login that fails right after the issue is made stops the stories; the next check makes both", async () => {
      const first = mem.hooks.onCreate;
      mem.hooks.onCreate = (labels) => {
        first?.(labels);
        if (labels.includes("postmortem") && !labels.includes("postmortem-gap")) mem.hooks.loginFails = true;
      };
      await run();
      expect(pm()).toHaveLength(1);
      expect(stories()).toEqual([]);
      expect(ref().gapsTriedAt).toBeDefined();
      mem.hooks.onCreate = undefined;
      mem.hooks.loginFails = false;
      await run(later(1));
      expect(stories()).toHaveLength(2);
      expect(pm()).toHaveLength(1);
    });

    it("an App without a session login makes nothing; with a known login it files once", async () => {
      sources.repoSignIn = (_r, fn) => withGhEnv({ stamp: "app", app: true }, fn);
      await run();
      expect(mem.calls).toEqual([]);
      expect(mem.hooks.loginCalls).toBe(0);
      expect(ref().triedAt).toBeDefined();
      expect(logs.join("\n")).toContain("cannot be read");
      mem.author.login = "foundry-app[bot]";
      sources.repoSignIn = (_r, fn) => withGhEnv({ stamp: "app", app: true, login: "Foundry-App[bot]" }, fn);
      await run(later(1));
      expect(pm()).toHaveLength(1);
      expect(seen[0]).toMatchObject({ by: "foundry-app[bot]" });
    });
  });

  it("takes up the postmortem issue made by the earlier account after the sign-in changed", async () => {
    await run();
    const issue = ref().issue!;
    edit((i) => {
      const p = i.postmortem!;
      delete p.issue;
      delete p.repo;
      delete p.url;
      p.attempt = { repo: REPO, at: ago(1), pages: 1, by: "foundry-bot" };
    });
    mem.author.login = "new-bot";
    mem.calls.length = 0;
    await run(later(1));
    expect(created()).toEqual([]);
    expect(ref().issue).toBe(issue);
  });

  it("takes it up also when the new App's login cannot be read", async () => {
    await run();
    const issue = ref().issue!;
    edit((i) => {
      const p = i.postmortem!;
      delete p.issue;
      delete p.repo;
      p.attempt = { repo: REPO, at: ago(1), pages: 1, by: "foundry-bot" };
    });
    sources.repoSignIn = (_r, fn) => withGhEnv({ stamp: "app", app: true }, fn);
    mem.calls.length = 0;
    await run(later(1));
    expect(created()).toEqual([]);
    expect(ref().issue).toBe(issue);
  });

  it("takes up the story made by the earlier account after the sign-in changed", async () => {
    await run();
    const made = mem.issues(REPO).find((x) => x.title.startsWith("Report this fault sooner"))!;
    edit((i) => {
      const g = i.postmortem!.gaps![1]!;
      delete g.issue;
      delete g.repo;
      delete g.url;
      g.attempt = true;
      g.by = "foundry-bot";
      delete i.postmortem!.gapsListed;
    });
    mem.author.login = "new-bot";
    mem.calls.length = 0;
    await run(later(1));
    expect(stories()).toEqual([]);
    expect(ref().gaps![1]).toMatchObject({ kind: "early-signal", issue: made.number });
    expect(ref().gaps![1]!.attempt).toBeUndefined();
    expect(ref().gaps![1]!.by).toBeUndefined();
  });

  it("a login saved for one gap does not authorise another gap's marker", async () => {
    await run();
    const copy = mem.issues(REPO).find((x) => x.title.startsWith("Report this fault sooner"))!;
    copy.user = { login: "bot-b" };
    edit((i) => {
      const [first, second] = i.postmortem!.gaps!;
      for (const g of [first!, second!]) {
        delete g.issue;
        delete g.repo;
        delete g.url;
      }
      first!.attempt = true;
      first!.by = "bot-b";
      delete i.postmortem!.gapsListed;
    });
    mem.author.login = "new-bot";
    mem.calls.length = 0;
    await run(later(1));
    expect(stories().map((s) => s.title)).toEqual(["Add a test for the cause after: A serious product fault", "Report this fault sooner after: A serious product fault"]);
    expect(ref().gaps![1]!.issue).not.toBe(copy.number);
  });

  it("a copied marker of someone else stays rejected when a login is saved for the issue", async () => {
    mem.issues(REPO).push({
      number: 500, state: "open", state_reason: null, closed_at: null, title: "Looks like ours", body: `Copied.\n\n${postmortemMarker(ID)}`, labels: [],
      html_url: "https://example.invalid/500", created_at: ago(30), user: { login: "intruder" },
    });
    await run();
    expect(ref().issue).toBeGreaterThan(500);
    expect(created().filter((c) => c.labels?.includes("postmortem"))).toHaveLength(1);
  });

  it("a record that lost the new fields recovers as before, with the current account", async () => {
    await run();
    const issue = ref().issue!;
    edit((i) => {
      const p = i.postmortem!;
      delete p.issue;
      delete p.repo;
      p.attempt = { repo: REPO, at: ago(1), pages: 1 };
    });
    mem.calls.length = 0;
    await run(later(1));
    expect(created()).toEqual([]);
    expect(ref().issue).toBe(issue);
  });

  it("the postmortem shows the facts copy, not the live files", async () => {
    edit((i) => {
      i.faultFacts = facts();
    });
    await run();
    expect(liveCalls).toBe(0);
    expect(issueFile()).toContain("release-2026-06-10");
    expect(issueFile()).not.toContain("06-11");
  });

  it("a record without a copy is written from the live facts", async () => {
    await run();
    expect(liveCalls).toBeGreaterThan(0);
    expect(issueFile()).toContain("The incident ended.");
  });
});

describe("requiredLogin", () => {
  beforeEach(() => {
    mem.author.login = "FOUNDRY-BOT";
    mem.hooks.loginFails = false;
  });
  it("returns the login in lower case", async () => {
    expect(await requiredLogin(REPO, 1000)).toBe("foundry-bot");
  });
  it("rejects when the call fails, and says why", async () => {
    mem.hooks.loginFails = true;
    const err = await requiredLogin(REPO, 1000).catch((e: unknown) => e);
    expect(String(err)).toMatch(/cannot be read.*no login/);
  });
  it("rejects for an empty answer", async () => {
    mem.author.login = " ";
    await expect(requiredLogin(REPO, 1000)).rejects.toThrow(/cannot be read/);
  });
  it("rejects for an App without a session login and resolves with one", async () => {
    await withGhEnv({ stamp: "app", app: true }, async () => {
      await expect(requiredLogin(REPO, 1000)).rejects.toThrow(/cannot be read/);
    });
    await withGhEnv({ stamp: "app", app: true, login: "Foundry-App[bot]" }, async () => {
      expect(await requiredLogin(REPO, 1000)).toBe("foundry-app[bot]");
    });
  });
});

describe("ownMarked with an accepted login", () => {
  const hash = postmortemHash(ID);
  const other = postmortemHash("another-id");
  const issue = (n: number, body: string, login: string): RestIssue => ({
    number: n, state: "open", title: "t", body, html_url: `https://example.invalid/${n}`, created_at: ago(1), labels: [], user: { login },
  });
  beforeEach(() => {
    mem.author.login = "current";
    mem.hooks.loginCalls = 0;
    mem.hooks.loginFails = false;
  });

  it("keeps an issue by the saved login of its own marker without asking for the account", async () => {
    const issues = [issue(1, postmortemMarker(ID), "Foundry-Bot")];
    const got = await ownMarked(REPO, issues, new Set([hash]), 1000, new Map([[hash, "foundry-bot"]]));
    expect(got).toEqual(issues);
    expect(mem.hooks.loginCalls).toBe(0);
  });

  it("drops an intruder next to an accepted author, with one login call", async () => {
    const mine = issue(1, postmortemMarker(ID), "foundry-bot");
    const got = await ownMarked(REPO, [mine, issue(2, postmortemMarker(ID), "intruder")], new Set([hash]), 1000, new Map([[hash, "foundry-bot"]]));
    expect(got).toEqual([mine]);
    expect(mem.hooks.loginCalls).toBe(1);
  });

  it("a login saved for another marker is no help", async () => {
    const dropped = await ownMarked(REPO, [issue(1, postmortemMarker(ID), "foundry-bot")], new Set([hash, other]), 1000, new Map([[other, "foundry-bot"]]));
    expect(dropped).toEqual([]);
    expect(mem.hooks.loginCalls).toBe(1);
  });

  it("an App without a login: only accepted authors pass, an intruder throws", async () => {
    await withGhEnv({ stamp: "app", app: true }, async () => {
      const mine = issue(1, postmortemMarker(ID), "foundry-bot");
      expect(await ownMarked(REPO, [mine], new Set([hash]), 1000, new Map([[hash, "foundry-bot"]]))).toEqual([mine]);
      await expect(ownMarked(REPO, [mine, issue(2, postmortemMarker(ID), "intruder")], new Set([hash]), 1000, new Map([[hash, "foundry-bot"]]))).rejects.toThrow(/cannot be read/);
    });
  });
});
