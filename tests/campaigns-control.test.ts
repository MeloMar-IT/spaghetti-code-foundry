import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditPath } from "../src/auth/audit.js";
import { addRepo } from "../src/auth/repos.js";
import { cancelWaiting, markStopCleaned, planFingerprint, reconcileEnded, settleUnknown, storyRunsOf, type ControlDeps, type ControlStore, type RunFacts } from "../src/campaigns/control.js";
import { campaignMarker, fileDryRun } from "../src/campaigns/filing.js";
import { CampaignInputError, parseNoFields, parseTakeBackBody, type Campaign } from "../src/campaigns/model.js";
import { abandonAttempt, beginAttempt, CAMPAIGN_LEASE_MS, claimLease, markCleaned, moveCampaign, readCampaign, recordFiling, recordOutcome, setCampaignState } from "../src/campaigns/store.js";
import { decideCampaign, needsCleanup, sweepCampaigns } from "../src/campaigns/sweep.js";
import { ConfigSchema, type WatcherConfig } from "../src/config.js";
import type { Comment, RestIssue } from "../src/github.js";
import { PublishGrants } from "../src/repos/publish-grants.js";
import { createFor, startFor } from "../src/server/api-campaigns.js";
import { pauseFor, resumeFor, runInfoReady, stopFor, takeBackFor, TAKE_BACK_WORDS, type TakeBackDone, type TakeBackPreview } from "../src/server/api-campaign-control.js";
import { HttpError } from "../src/server/http.js";
import type { ApiContext } from "../src/server/server.js";

// Pause, resume, stop and take-back (#1766) as units: the real campaign files and audit log in a temporary data folder, and an
// in-memory GitHub (stories, pull requests, comments) behind the store the code calls. No process, no server.

const ADMIN = { id: "99999999-9999-4999-8999-999999999999", role: "admin" as const };
const STRANGER = { id: "33333333-3333-4333-8333-333333333333", role: "user" as const };
const OK = { ownerOk: () => true };
const NAMES = ["acme/r1", "acme/r2", "acme/r3", "acme/r4"];
const MISSING = "00000000-0000-4000-8000-000000000000";

let home: string;
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "campaigns-control-"));
  process.env.FACTORY_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

// ---- an in-memory GitHub ---------------------------------------------------------------------------------------------------------

interface Story { state: "open" | "closed"; reason?: string; labels: string[]; comments: string[] }
interface Pull { state: "open" | "closed" | "merged"; comments: string[] }

function world() {
  const stories = new Map<string, Story>();
  const pulls = new Map<string, Pull>();
  const writes: string[] = [];
  const flags = { failClose: new Set<string>(), loseComment: false, prUnknown: new Set<string>(), delayed: new Map<string, number>() };
  /** Marker lookups per repository: a story with `delayed` n is listed from the n-th lookup on (a create that finished late). */
  const lookups = new Map<string, number>();
  /** The stories of a repository the lookup lists now: this call counts as one lookup. */
  const visibleAt = (name: string): [string, Story][] => {
    const n = (lookups.get(name) ?? 0) + 1;
    lookups.set(name, n);
    return [...stories].filter(([k]) => k.startsWith(`${name}#`) && (flags.delayed.get(k) ?? 0) <= n);
  };
  let next = 10;
  const rest = (name: string, n: number, s: Story): RestIssue => ({ number: n, state: s.state, title: "t", body: "", html_url: `https://github.com/${name}/issues/${n}`, created_at: "2026-01-01T00:00:00Z", labels: s.labels.map((l) => ({ name: l })) });
  const storeFor = (name: string): ControlStore => ({
    get: async (n) => {
      const s = stories.get(`${name}#${n}`);
      return s && rest(name, n, s);
    },
    close: async (n, reason) => {
      if (flags.failClose.has(name)) throw new Error("close refused");
      const s = stories.get(`${name}#${n}`)!;
      s.state = "closed";
      s.reason = reason;
      writes.push(`close ${name}#${n} ${reason}`);
      return rest(name, n, s);
    },
    setLabels: async (n, _add, remove) => {
      const s = stories.get(`${name}#${n}`)!;
      s.labels = s.labels.filter((l) => !remove.includes(l));
      writes.push(`labels ${name}#${n}`);
    },
    changeState: async (n) => (flags.prUnknown.has(`${name}#${n}`) ? "unknown" : (pulls.get(`${name}#${n}`)?.state ?? "gone")),
    closeChange: async (n) => {
      pulls.get(`${name}#${n}`)!.state = "closed";
      writes.push(`pr-close ${name}#${n}`);
    },
    upsertStatusComment: async (n, body, o) => {
      const target = o.on === "pr" ? pulls.get(`${name}#${n}`)! : stories.get(`${name}#${n}`)!;
      const asComment = (b: string): Comment => ({ author: { login: "me" }, body: b, createdAt: "2026-01-01T00:00:00Z", viewerDidAuthor: true });
      if (target.comments.some((b) => o.match?.(asComment(b)))) return { changed: false, removed: 0, left: 0 };
      target.comments.push(body);
      writes.push(`comment ${o.on ?? "issue"} ${name}#${n}`);
      if (flags.loseComment) {
        flags.loseComment = false;
        throw new Error("the answer got lost");
      }
      return { changed: true, created: true, removed: 0, left: 0 };
    },
    listAll: async () => ({ issues: visibleAt(name).map(([k, s]) => ({ ...rest(name, Number(k.split("#")[1]), s), body: `${markers.get(k) ?? ""}` })), cut: false }),
    create: async () => {
      const n = next++;
      stories.set(`${name}#${n}`, { state: "open", labels: ["build-it"], comments: [] });
      return rest(name, n, stories.get(`${name}#${n}`)!);
    },
  });
  const markers = new Map<string, string>();
  return { stories, pulls, writes, flags, storeFor, markers };
}

const watcher = (repo: string): WatcherConfig => {
  const w = ConfigSchema.parse({ watchers: [{ id: `w-${repo.replace("/", "-")}`, github_repo: "acme/app", every: "24h" }] }).watchers[0]!;
  return { ...w, github_repo: repo, label: "build-it" };
};

interface RunTable { briefs: RunFacts[]; pending: { runId: string; githubRepo?: string; issue?: string }[]; active: Set<string>; links: Map<string, string>; cancelled: string[]; unavailable: boolean }
const table = (): RunTable => ({ briefs: [], pending: [], active: new Set(), links: new Map(), cancelled: [], unavailable: false });

function depsOf(w: ReturnType<typeof world>, t: RunTable): ControlDeps {
  return {
    filing: { watchers: NAMES.slice(0, 3).map(watcher), asOwner: (_o, _n, fn) => fn(), stillOwned: () => true, timeoutMs: 1000 },
    runs: (name, issue) => (t.unavailable ? { unavailable: "no" } : storyRunsOf(name, issue, { briefs: t.briefs, pending: t.pending, active: (id) => t.active.has(id), prLink: (id) => t.links.get(id) })),
    cancel: (id) => {
      t.cancelled.push(id);
      const b = t.briefs.find((x) => x.runId === id);
      if (b) b.status = "cancelled";
      t.pending = t.pending.filter((p) => p.runId !== id);
      return true;
    },
    runStatus: (id) => {
      const b = t.briefs.find((x) => x.runId === id);
      if (b) return { status: b.status, active: t.active.has(id) };
      return t.pending.some((p) => p.runId === id) ? { status: "queued", active: false } : undefined;
    },
    store: w.storeFor,
  };
}

/** A campaign of 4 repositories: 3 filed by a dry run (stories 10, 11, 12 in the world) and `acme/r4` not watched. It runs. */
async function runningCampaign(w: ReturnType<typeof world>): Promise<string> {
  for (const n of NAMES) addRepo(ADMIN.id, n, OK);
  const id = createFor(ADMIN, { title: "Bump Node", text: "Use Node 22", repos: NAMES }).id;
  await startFor(ADMIN, id, { dryRun: 4 }, { watchers: NAMES.slice(0, 3).map(watcher), asOwner: (_o, _n, fn) => fn(), stillOwned: () => true, timeoutMs: 1000, store: w.storeFor });
  expect(moveCampaign(id, "dry_run", "running")).toBeDefined();
  return id;
}

const auditText = (): string => (existsSync(auditPath()) ? readFileSync(auditPath(), "utf8") : "");
const refused = async (fn: () => unknown): Promise<HttpError> => {
  try {
    await fn();
  } catch (e) {
    if (e instanceof HttpError) return e;
    throw e;
  }
  throw new Error("expected a refusal");
};
const story = (id: string, name: string) => readCampaign(id)!.repos.find((r) => r.name === name)!;

// ---- pure parts ------------------------------------------------------------------------------------------------------------------

describe("setCampaignState", () => {
  const draft = (): string => {
    addRepo(ADMIN.id, "acme/r1", OK);
    return createFor(ADMIN, { title: "t", text: "x", repos: ["acme/r1"] }).id;
  };
  it("moves from a listed state with a new stateSince, and keeps an `already` state untouched", () => {
    const id = draft();
    const moved = setCampaignState(id, { from: ["draft"], to: "paused" }, () => true, { now: new Date("2026-02-01T00:00:00Z") });
    expect(moved).toMatchObject({ ok: true, changed: true });
    expect(readCampaign(id)).toMatchObject({ state: "paused", stateSince: "2026-02-01T00:00:00.000Z" });
    const again = setCampaignState(id, { from: ["draft"], to: "paused" }, () => true, { now: new Date("2026-03-01T00:00:00Z") });
    expect(again).toMatchObject({ ok: true, changed: false });
    expect(readCampaign(id)!.stateSince).toBe("2026-02-01T00:00:00.000Z");
    expect(setCampaignState(id, { from: ["paused"], to: "running", already: ["running", "cap_reached"] }, () => true)).toMatchObject({ changed: true });
    expect(setCampaignState(id, { from: ["paused"], to: "running", already: ["running", "cap_reached"] }, () => true)).toMatchObject({ changed: false });
  });
  it("answers wrong-state for another state, and missing for an unknown id or a campaign the caller may not see", () => {
    const id = draft();
    expect(setCampaignState(id, { from: ["running"], to: "paused" }, () => true)).toEqual({ ok: false, why: "wrong-state" });
    expect(setCampaignState(id, { from: ["draft"], to: "paused" }, () => false)).toEqual({ ok: false, why: "missing" });
    expect(setCampaignState(MISSING, { from: ["running"], to: "paused" }, () => true)).toEqual({ ok: false, why: "missing" });
    expect(readCampaign(id)!.state).toBe("draft");
  });
});

describe("storyRunsOf", () => {
  const briefs: RunFacts[] = [
    { runId: "a", status: "waiting", githubRepo: "Acme/R1", issue: "5" },
    { runId: "b", status: "stopped", githubRepo: "acme/r1", issue: "5" },
    { runId: "c", status: "running", githubRepo: "acme/r1", issue: "5" },
    { runId: "d", status: "waiting", githubRepo: "acme/r1", issue: "6" },
    { runId: "e", status: "waiting", githubRepo: "acme/r2", issue: "5" },
    { runId: "f", status: "succeeded", githubRepo: "acme/r1", issue: "5" },
  ];
  const links = new Map([["a", "https://github.com/acme/r1/pull/9"], ["b", "https://github.com/acme/r1/pull/7"], ["c", "https://github.com/acme/r1/pull/9"], ["f", "https://github.com/other/x/pull/3"]]);
  const src = (active: string[] = []) => ({ briefs, pending: [], active: (id: string) => active.includes(id), prLink: (id: string) => links.get(id) });

  it("sorts waiting and stopped runs to cancel, working runs to running, and ignores other stories (any case)", () => {
    expect(storyRunsOf("acme/r1", 5, src())).toMatchObject({ started: true, cancel: ["a", "b"], running: ["c"] });
  });
  it("never offers an active run for cancelling", () => {
    expect(storyRunsOf("acme/r1", 5, src(["a"]))).toMatchObject({ cancel: ["b"], running: ["a", "c"] });
  });
  it("lists each pull request once, by number, and ignores a link to another repository", () => {
    expect(storyRunsOf("acme/r1", 5, src()).pullRequests).toEqual([
      { number: 7, url: "https://github.com/acme/r1/pull/7" },
      { number: 9, url: "https://github.com/acme/r1/pull/9" },
    ]);
  });
  it("a queued job with no run record is cancelled and does not count as started", () => {
    const r = storyRunsOf("acme/r3", 1, { briefs: [], pending: [{ runId: "q", githubRepo: "ACME/r3", issue: "1" }], active: () => false, prLink: () => undefined });
    expect(r).toEqual({ started: false, cancel: ["q"], running: [], pullRequests: [] });
  });
});

describe("the bodies and the plan", () => {
  it("parseTakeBackBody takes dryRun:true or confirm, and nothing else", () => {
    expect(parseTakeBackBody({ dryRun: true })).toEqual({ dryRun: true });
    expect(parseTakeBackBody({ confirm: "x" })).toEqual({ confirm: "x" });
    for (const bad of [{}, { dryRun: false }, { dryRun: true, confirm: "x" }, { confirm: 1 }, { other: 1 }]) expect(() => parseTakeBackBody(bad)).toThrow(CampaignInputError);
  });
  it("parseNoFields refuses any field", () => {
    expect(() => parseNoFields({})).not.toThrow();
    expect(() => parseNoFields({ a: 1 })).toThrow(CampaignInputError);
  });
  it("planFingerprint changes when a repository gets filed", () => {
    const c: Campaign = { version: 1, id: MISSING, title: "t", text: "x", owner: ADMIN.id, workspace: "default", created: "2026-01-01T00:00:00.000Z", state: "running", repos: [{ name: "a/b", repoId: "1" }] };
    const filed: Campaign = { ...c, repos: [{ name: "a/b", repoId: "1", filing: "filed", issue: 4 }] };
    expect(planFingerprint(c)).not.toBe(planFingerprint(filed));
  });
  it("the sweep keeps paused, stopped and taken_back and files nothing", () => {
    for (const state of ["paused", "stopped", "taken_back"]) {
      const c: Campaign = { version: 1, id: MISSING, title: "t", text: "x", owner: ADMIN.id, workspace: "default", created: "2026-01-01T00:00:00.000Z", state, parallel: 3, capUsd: 10, repos: [{ name: "a/b", repoId: "1" }] };
      expect(decideCampaign(c, new Map(), 0)).toMatchObject({ state, file: [] });
    }
  });
  it("fileDryRun stops before a target when stillFiling says no", async () => {
    const c: Campaign = { version: 1, id: MISSING, title: "t", text: "x", owner: ADMIN.id, workspace: "default", created: "2026-01-01T00:00:00.000Z", state: "dry_run", repos: [{ name: "a/b", repoId: "1" }] };
    const out = await fileDryRun(c, c.repos, { watchers: [], asOwner: (_o, _n, fn) => fn(), stillOwned: () => true, timeoutMs: 1, record: () => { throw new Error("must not record"); }, stillFiling: () => false });
    expect(out.size).toBe(0);
  });
  it("cancelWaiting cancels again while the run still waits, and never an active run", () => {
    const t = table();
    t.briefs.push({ runId: "w", status: "waiting" }, { runId: "x", status: "waiting" });
    t.active.add("x");
    const d = depsOf(world(), t);
    // a cancel that leaves the run waiting (a queued resume of a stopped run is only dropped) is repeated
    let calls = 0;
    d.cancel = (id) => { calls++; if (calls >= 2) t.briefs[0]!.status = "cancelled"; return true; };
    expect(cancelWaiting(["w", "x"], d)).toEqual(["w"]);
    expect(calls).toBe(2);
  });
});

// ---- the handlers ----------------------------------------------------------------------------------------------------------------

describe("pause and resume", () => {
  it("pause stops filing, resume goes on; a repeat answers 200 and changes nothing", async () => {
    const w = world();
    const id = await runningCampaign(w);
    expect(pauseFor(ADMIN, id, {}).state).toBe("paused");
    const since = readCampaign(id)!.stateSince;
    expect(decideCampaign(readCampaign(id)!, new Map(), 0).file).toEqual([]);
    expect(pauseFor(ADMIN, id, {}).state).toBe("paused");
    expect(readCampaign(id)!.stateSince).toBe(since);
    expect(resumeFor(ADMIN, id, {}).state).toBe("running");
    expect(resumeFor(ADMIN, id, {}).state).toBe("running");
    const lines = auditText().split("\n").filter((l) => l.includes("campaign-pause"));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain(id);
    expect(lines[1]).toContain("no change");
  });
  it("refuses a draft with 409, an unknown field with 400, and another account with 404; an admin may", async () => {
    const w = world();
    const id = await runningCampaign(w);
    const draft = createFor(ADMIN, { title: "t", text: "x", repos: ["acme/r1"] }).id;
    expect((await refused(() => pauseFor(ADMIN, draft, {}))).status).toBe(409);
    expect((await refused(() => resumeFor(ADMIN, draft, {}))).status).toBe(409);
    expect(() => pauseFor(ADMIN, id, { x: 1 })).toThrow();
    expect((await refused(() => pauseFor(STRANGER, id, {}))).status).toBe(404);
    expect((await refused(() => pauseFor(ADMIN, MISSING, {}))).status).toBe(404);
  });
});

describe("stop", () => {
  it("takes the trigger label off the stories that have not started, cancels their waiting runs, and leaves the others", async () => {
    const w = world();
    const id = await runningCampaign(w);
    const t = table();
    const [a, b, c] = ["acme/r1", "acme/r2", "acme/r3"].map((n) => story(id, n).issue!) as [number, number, number];
    t.briefs.push({ runId: "started", status: "running", githubRepo: "acme/r1", issue: String(a) });
    t.active.add("started");
    t.briefs.push({ runId: "wait", status: "waiting", githubRepo: "acme/r2", issue: String(b) });
    t.briefs.push({ runId: "old", status: "stopped", githubRepo: "acme/r2", issue: String(b) });
    t.pending.push({ runId: "job", githubRepo: "acme/r3", issue: String(c) });
    const done = await stopFor(ADMIN, id, {}, depsOf(w, t));
    expect(done.campaign.state).toBe("stopped");
    expect(done.stories.map((s) => s.label)).toEqual(["started", "started", "removed"]);
    // r2 has run records, so it has started: its label stays, and its runs are left alone
    expect(w.stories.get(`acme/r1#${a}`)!.labels).toEqual(["build-it"]);
    expect(w.stories.get(`acme/r2#${b}`)!.labels).toEqual(["build-it"]);
    expect(w.stories.get(`acme/r3#${c}`)!.labels).toEqual([]);
    expect(t.cancelled).toEqual(["job"]);
    // a second stop answers 200 and runs the label step again
    expect((await stopFor(ADMIN, id, {}, depsOf(w, t))).campaign.state).toBe("stopped");
    const lines = auditText().split("\n").filter((l) => l.includes("campaign-stop"));
    expect(lines.length).toBe(4);
    expect(lines[0]).toContain("accepted");
    expect(lines[1]).toContain("1 trigger label removed");
  });
  it("answers 503 and changes nothing while the run information is not complete", async () => {
    const w = world();
    const id = await runningCampaign(w);
    const t = table();
    t.unavailable = true;
    expect((await refused(() => stopFor(ADMIN, id, {}, depsOf(w, t)))).status).toBe(503);
    expect(readCampaign(id)!.state).toBe("running");
    expect(w.writes).toEqual([]);
    expect(auditText()).not.toContain("campaign-stop");
  });
  it("answers 409 for a draft and 404 for another account", async () => {
    const w = world();
    for (const n of NAMES) addRepo(ADMIN.id, n, OK);
    const draft = createFor(ADMIN, { title: "t", text: "x", repos: ["acme/r1"] }).id;
    expect((await refused(() => stopFor(ADMIN, draft, {}, depsOf(w, table())))).status).toBe(409);
    expect((await refused(() => stopFor(STRANGER, draft, {}, depsOf(w, table())))).status).toBe(404);
  });
});

describe("take-back", () => {
  /** A: open story, open pull request 7, a waiting run. B: closed, merged pull request 8. C: closed, closed pull request 9. D: not watched. */
  async function mixed() {
    const w = world();
    const id = await runningCampaign(w);
    const [a, b, c] = ["acme/r1", "acme/r2", "acme/r3"].map((n) => story(id, n).issue!) as [number, number, number];
    w.stories.get(`acme/r2#${b}`)!.state = "closed";
    w.stories.get(`acme/r3#${c}`)!.state = "closed";
    w.pulls.set("acme/r1#7", { state: "open", comments: [] });
    w.pulls.set("acme/r2#8", { state: "merged", comments: [] });
    w.pulls.set("acme/r3#9", { state: "closed", comments: [] });
    const t = table();
    t.briefs.push({ runId: "ra", status: "waiting", githubRepo: "acme/r1", issue: String(a) }, { runId: "rb", status: "succeeded", githubRepo: "acme/r2", issue: String(b) }, { runId: "rc", status: "failed", githubRepo: "acme/r3", issue: String(c) });
    t.links.set("ra", "https://github.com/acme/r1/pull/7");
    t.links.set("rb", "https://github.com/acme/r2/pull/8");
    t.links.set("rc", "https://github.com/acme/r3/pull/9");
    let clock = 1_000_000;
    const grants = new PublishGrants({ now: () => clock });
    return { w, id, t, a, b, c, grants, tick: (ms: number) => (clock += ms), deps: () => depsOf(w, t) };
  }
  const preview = async (m: Awaited<ReturnType<typeof mixed>>) => (await takeBackFor(ADMIN, m.id, { dryRun: true }, m.deps(), m.grants)) as TakeBackPreview;
  const confirm = async (m: Awaited<ReturnType<typeof mixed>>, token: string) => (await takeBackFor(ADMIN, m.id, { confirm: token }, m.deps(), m.grants)) as TakeBackDone;

  it("a preview lists what would happen, gives a token, and writes nothing", async () => {
    const m = await mixed();
    const p = await preview(m);
    expect(p.confirm.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(p.stories.map((s) => [s.name, s.pullRequests.map((x) => x.number), s.cancel])).toEqual([["acme/r1", [7], ["ra"]], ["acme/r2", [8], []], ["acme/r3", [9], []]]);
    expect(p.notFiled).toEqual(["acme/r4"]);
    expect(m.w.writes).toEqual([]);
    expect(readCampaign(m.id)!.state).toBe("running");
    expect(auditText()).not.toContain("campaign-take-back");
  });

  it("closes the open story and its open pull request with a comment, cancels the waiting run, and lists the merged pull request", async () => {
    const m = await mixed();
    const done = await confirm(m, (await preview(m)).confirm.token);
    expect(done.campaign.state).toBe("taken_back");
    expect(m.w.stories.get(`acme/r1#${m.a}`)).toMatchObject({ state: "closed", reason: "not_planned" });
    expect(m.w.stories.get(`acme/r1#${m.a}`)!.comments).toHaveLength(1);
    expect(m.w.pulls.get("acme/r1#7")).toMatchObject({ state: "closed" });
    expect(m.w.pulls.get("acme/r1#7")!.comments).toHaveLength(1);
    expect(m.t.cancelled).toEqual(["ra"]);
    expect(done.merged).toEqual(["https://github.com/acme/r2/pull/8"]);
    expect(done.stories.map((s) => s.story)).toEqual(["closed", "was_closed", "was_closed"]);
    expect(m.w.pulls.get("acme/r2#8")!.state).toBe("merged");
    // the closed stories get no close call and no comment
    expect(m.w.writes.filter((x) => x.includes("r2") || x.includes("r3"))).toEqual([]);
    const lines = auditText().split("\n").filter((l) => l.includes("campaign-take-back"));
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("1 story closed, 1 pull request closed, 1 run cancelled, 1 merged pull request left");
  });

  it("is safe to repeat: a second preview and confirm make no write", async () => {
    const m = await mixed();
    await confirm(m, (await preview(m)).confirm.token);
    const before = m.w.writes.length;
    const again = await confirm(m, (await preview(m)).confirm.token);
    expect(m.w.writes).toHaveLength(before);
    expect(again.stories.map((s) => s.story)).toEqual(["was_closed", "was_closed", "was_closed"]);
    expect(again.stories[0]!.pullRequests[0]!.state).toBe("was_closed");
  });

  it("repairs a comment whose answer was lost without a second comment", async () => {
    const m = await mixed();
    m.w.flags.loseComment = true; // the pull request comment is posted, the answer is lost, the pull request stays open
    const first = await confirm(m, (await preview(m)).confirm.token);
    expect(first.stories[0]!.pullRequests[0]).toMatchObject({ state: "failed" });
    expect(m.w.pulls.get("acme/r1#7")).toMatchObject({ state: "open" });
    await confirm(m, (await preview(m)).confirm.token);
    expect(m.w.pulls.get("acme/r1#7")).toMatchObject({ state: "closed" });
    expect(m.w.pulls.get("acme/r1#7")!.comments).toHaveLength(1);
    expect(m.w.stories.get(`acme/r1#${m.a}`)!.comments).toHaveLength(1);
  });

  it("a failing close is that story's failure; the others are still done, and its runs stay", async () => {
    const m = await mixed();
    m.w.flags.failClose.add("acme/r1");
    const done = await confirm(m, (await preview(m)).confirm.token);
    expect(done.stories[0]).toMatchObject({ story: "failed", cancelled: [] });
    expect(done.stories[0]!.reason).toBeTruthy();
    expect(m.t.cancelled).toEqual([]);
    expect(done.stories[1]!.story).toBe("was_closed");
  });

  it("a pull request whose state is unknown is a failure, not a close", async () => {
    const m = await mixed();
    m.w.flags.prUnknown.add("acme/r1#7");
    const done = await confirm(m, (await preview(m)).confirm.token);
    expect(done.stories[0]!.pullRequests[0]).toMatchObject({ state: "failed" });
    expect(m.w.pulls.get("acme/r1#7")!.state).toBe("open");
  });

  it("refuses a used, expired, foreign or outdated token with 409 and changes nothing", async () => {
    const m = await mixed();
    const first = await preview(m);
    await confirm(m, first.confirm.token);
    const writes = m.w.writes.length;
    expect((await refused(() => confirm(m, first.confirm.token))).message).toBe(TAKE_BACK_WORDS.used);
    const slow = await preview(m);
    m.tick(11 * 60_000);
    expect((await refused(() => confirm(m, slow.confirm.token))).message).toBe(TAKE_BACK_WORDS.used);
    expect((await refused(() => takeBackFor(ADMIN, m.id, { confirm: "short" }, m.deps(), m.grants))).message).toBe(TAKE_BACK_WORDS.needed);
    expect(m.w.writes).toHaveLength(writes);
  });

  it("a token for another campaign does not fit, and a story filed since the preview makes it outdated", async () => {
    const m = await mixed();
    const p = await preview(m);
    const other = createFor(ADMIN, { title: "t", text: "x", repos: ["acme/r1"] }).id;
    expect(moveCampaign(other, "draft", "paused")).toBeDefined();
    expect((await refused(() => takeBackFor(ADMIN, other, { confirm: p.confirm.token }, m.deps(), m.grants))).message).toBe(TAKE_BACK_WORDS.mismatch);
    // the other way round: a token of B used on A
    const forB = (await takeBackFor(ADMIN, other, { dryRun: true }, m.deps(), m.grants)) as TakeBackPreview;
    expect((await refused(() => takeBackFor(ADMIN, m.id, { confirm: forB.confirm.token }, m.deps(), m.grants))).message).toBe(TAKE_BACK_WORDS.mismatch);
    // one more repository got filed after the preview
    const q = await preview(m);
    expect(recordFiling(m.id, readCampaign(m.id)!.repos[3]!.repoId, { filing: "failed", reason: "x" })).toBeDefined();
    expect((await refused(() => confirm(m, q.confirm.token))).message).toBe(TAKE_BACK_WORDS.changed);
    expect(readCampaign(m.id)!.state).toBe("running");
    expect(m.w.writes).toEqual([]);
  });

  it("a story that a lookup finds during take-back is closed in the same answer", async () => {
    const m = await mixed();
    expect(recordFiling(m.id, readCampaign(m.id)!.repos[3]!.repoId, { filing: "failed", reason: "lost" })).toBeDefined();
    m.w.stories.set("acme/r4#99", { state: "open", labels: ["build-it"], comments: [] });
    m.w.markers.set("acme/r4#99", campaignMarker(m.id));
    // listed from the second lookup of acme/r4: the first settle does not see it, the one during take-back does
    m.w.flags.delayed.set("acme/r4#99", 2);
    const done = await confirm(m, (await preview(m)).confirm.token);
    expect(m.w.stories.get("acme/r4#99")).toMatchObject({ state: "closed", reason: "not_planned" });
    expect(readCampaign(m.id)!.repos[3]).toMatchObject({ filing: "filed", issue: 99 });
    expect(done.stories.find((s) => s.name === "acme/r4")).toMatchObject({ story: "closed" });
  });

  it("pause and resume refuse with 503, and keep the state, when the audit line cannot be written", async () => {
    const w = world();
    const id = await runningCampaign(w);
    mkdirSync(auditPath(), { recursive: true }); // a folder where the audit log should be
    const answer = await refused(() => pauseFor(ADMIN, id, {}));
    rmSync(auditPath(), { recursive: true, force: true });
    expect(answer.status).toBe(503);
    expect(readCampaign(id)!.state).toBe("running");
  });

  it("adopts a story whose filing is not settled (found by its marker) and takes it back", async () => {
    const m = await mixed();
    const r4 = readCampaign(m.id)!.repos[3]!;
    expect(recordFiling(m.id, r4.repoId, { filing: "failed", reason: "lost" })).toBeDefined();
    m.w.stories.set("acme/r4#99", { state: "open", labels: [], comments: [] });
    m.w.markers.set("acme/r4#99", campaignMarker(m.id));
    const done = await confirm(m, (await preview(m)).confirm.token);
    expect(readCampaign(m.id)!.repos[3]).toMatchObject({ filing: "filed", issue: 99 });
    expect(m.w.stories.get("acme/r4#99")).toMatchObject({ state: "closed", reason: "not_planned" });
    expect(done.stories.map((s) => s.name)).toContain("acme/r4");
  });

  it("refuses a draft with 409, another account with 404, and 503 while the run information is not complete", async () => {
    const m = await mixed();
    for (const n of ["x/y"]) addRepo(ADMIN.id, n, OK);
    const draft = createFor(ADMIN, { title: "t", text: "x", repos: ["x/y"] }).id;
    expect((await refused(() => takeBackFor(ADMIN, draft, { dryRun: true }, m.deps(), m.grants))).status).toBe(409);
    expect((await refused(() => takeBackFor(STRANGER, m.id, { dryRun: true }, m.deps(), m.grants))).status).toBe(404);
    m.t.unavailable = true;
    expect((await refused(() => takeBackFor(ADMIN, m.id, { dryRun: true }, m.deps(), m.grants))).status).toBe(503);
    expect(readCampaign(m.id)!.state).toBe("running");
  });

  it("refuses with 503 and writes nothing when the accept line cannot be written", async () => {
    const m = await mixed();
    const p = await preview(m);
    mkdirSync(auditPath(), { recursive: true }); // a folder where the audit log should be
    const answer = await refused(() => confirm(m, p.confirm.token));
    rmSync(auditPath(), { recursive: true, force: true });
    expect(answer.status).toBe(503);
    expect(m.w.writes).toEqual([]);
    expect(readCampaign(m.id)!.state).toBe("running");
  });
});

describe("an ended campaign with a filing that is not settled (#1766)", () => {
  /** A campaign of 4 repositories whose first one is filed and whose second has a `pending` attempt, then `stopped` or `taken_back`. */
  async function ended(w: ReturnType<typeof world>, state: "stopped" | "taken_back") {
    for (const n of NAMES) addRepo(ADMIN.id, n, OK);
    const id = createFor(ADMIN, { title: "Bump Node", text: "Use Node 22", repos: NAMES }).id;
    await startFor(ADMIN, id, { dryRun: 1 }, { watchers: NAMES.slice(0, 3).map(watcher), asOwner: (_o, _n, fn) => fn(), stillOwned: () => true, timeoutMs: 1000, store: w.storeFor });
    expect(moveCampaign(id, "dry_run", "running")).toBeDefined();
    const now = new Date();
    expect(claimLease(id, "tok", now)).toBe(true);
    expect(beginAttempt(id, readCampaign(id)!.repos[1]!.repoId, "tok", now)).toBe(true);
    expect(setCampaignState(id, { from: ["running"], to: state }, () => true)).toMatchObject({ ok: true });
    return id;
  }
  const lateStory = (w: ReturnType<typeof world>, id: string) => {
    w.stories.set("acme/r2#99", { state: "open", labels: ["build-it"], comments: [] });
    w.markers.set("acme/r2#99", campaignMarker(id));
  };
  const afterLease = () => new Date(Date.now() + CAMPAIGN_LEASE_MS + 60_000);

  it("reports a pending attempt as unknown while a create may still run, and ends it once the lease has run out", async () => {
    const w = world();
    const id = await ended(w, "stopped");
    const d = depsOf(w, table());
    expect((await settleUnknown(readCampaign(id)!, d)).unknown).toEqual(["acme/r2"]);
    expect(await reconcileEnded(readCampaign(id)!, d, new Date())).toMatchObject({ found: 0, abandoned: 0 });
    expect(readCampaign(id)!.repos[1]).toMatchObject({ filing: "pending" });
    expect(await reconcileEnded(readCampaign(id)!, d, afterLease())).toMatchObject({ found: 0, abandoned: 1 });
    expect(readCampaign(id)!.repos[1]).toMatchObject({ filing: "failed", checked: true });
    expect(readCampaign(id)!.repos.some((r) => r.filing === "pending")).toBe(false);
  });

  it("closes a story that a late create made, in a taken-back campaign", async () => {
    const w = world();
    const id = await ended(w, "taken_back");
    lateStory(w, id);
    expect(await reconcileEnded(readCampaign(id)!, depsOf(w, table()), new Date())).toMatchObject({ found: 1, abandoned: 0 });
    expect(w.stories.get("acme/r2#99")).toMatchObject({ state: "closed", reason: "not_planned" });
    expect(readCampaign(id)!.repos[1]).toMatchObject({ filing: "filed", issue: 99 });
  });

  it("takes the trigger label off a story that a late create made, in a stopped campaign", async () => {
    const w = world();
    const id = await ended(w, "stopped");
    lateStory(w, id);
    expect(await reconcileEnded(readCampaign(id)!, depsOf(w, table()), new Date())).toMatchObject({ found: 1, abandoned: 0 });
    expect(w.stories.get("acme/r2#99")).toMatchObject({ state: "open", labels: [] });
  });

  it("a create that finishes after the take-back and saves `filed` is cleaned up by the next pass, which then stops", async () => {
    const w = world();
    const id = await ended(w, "taken_back");
    // the in-flight create of the sweep ends after the take-back: its result is saved as `filed` (a filed record is always saved)
    w.stories.set("acme/r2#77", { state: "open", labels: ["build-it"], comments: [] });
    expect(recordFiling(id, readCampaign(id)!.repos[1]!.repoId, { filing: "filed", issue: 77 })).toBeDefined();
    const needing = () => readCampaign(id)!.repos.filter((r) => needsCleanup(readCampaign(id)!, r)).map((r) => r.name);
    expect(needing()).toContain("acme/r2");
    expect(await reconcileEnded(readCampaign(id)!, depsOf(w, table()), new Date())).toMatchObject({ found: 0 });
    expect(w.stories.get("acme/r2#77")).toMatchObject({ state: "closed", reason: "not_planned" });
    expect(needing()).toEqual([]);
    const writes = w.writes.length;
    expect(await reconcileEnded(readCampaign(id)!, depsOf(w, table()), new Date())).toMatchObject({ cleaned: 0 });
    expect(w.writes).toHaveLength(writes);
  });

  it("a failed cleanup, or a restart between recording the story and cleaning it, keeps the obligation for the next pass", async () => {
    const w = world();
    const id = await ended(w, "taken_back");
    lateStory(w, id);
    w.flags.failClose.add("acme/r2");
    // pass 1: the lookup records the story as `filed`, then the close fails (the same state a crash leaves): not marked
    expect(await reconcileEnded(readCampaign(id)!, depsOf(w, table()), new Date())).toMatchObject({ found: 1 });
    expect(readCampaign(id)!.repos[1]).toMatchObject({ filing: "filed", issue: 99 });
    expect(readCampaign(id)!.repos[1]!.checked).toBeUndefined();
    expect(w.stories.get("acme/r2#99")!.state).toBe("open");
    // pass 2, a new process, with nothing to look up: the missing mark is enough to try again
    w.flags.failClose.delete("acme/r2");
    expect(await reconcileEnded(readCampaign(id)!, depsOf(w, table()), new Date())).toMatchObject({ found: 0 });
    expect(w.stories.get("acme/r2#99")).toMatchObject({ state: "closed", reason: "not_planned" });
    expect(readCampaign(id)!.repos[1]).toMatchObject({ checked: true });
  });

  it("a stop that went through does not hide a take-back that fails: the marks are cleared with the state, and the sweep retries", async () => {
    const w = world();
    const id = await ended(w, "stopped");
    const r1 = readCampaign(id)!.repos[0]!;
    w.pulls.set(`acme/r1#7`, { state: "open", comments: [] });
    const t = table();
    t.briefs.push({ runId: "ra", status: "succeeded", githubRepo: "acme/r1", issue: String(r1.issue) });
    t.links.set("ra", "https://github.com/acme/r1/pull/7");
    // the stop cleaned r1 up and marked it
    expect(markCleaned(id, r1.repoId, { state: "stopped", issue: r1.issue! })).toBe(true);
    expect(needsCleanup(readCampaign(id)!, readCampaign(id)!.repos[0]!)).toBe(false);
    // the owner takes the campaign back: the state moves, and the stop's marks go with it
    expect(setCampaignState(id, { from: ["stopped"], to: "taken_back" }, () => true)).toMatchObject({ ok: true, changed: true });
    expect(readCampaign(id)!.repos[0]!.checked).toBeUndefined();
    expect(needsCleanup(readCampaign(id)!, readCampaign(id)!.repos[0]!)).toBe(true);
    // the take-back fails (the close is refused), then the process restarts: the sweep's pass closes both, and only then marks
    w.flags.failClose.add("acme/r1");
    await reconcileEnded(readCampaign(id)!, depsOf(w, t), new Date());
    expect(w.stories.get(`acme/r1#${r1.issue}`)!.state).toBe("open");
    expect(needsCleanup(readCampaign(id)!, readCampaign(id)!.repos[0]!)).toBe(true);
    w.flags.failClose.delete("acme/r1");
    await reconcileEnded(readCampaign(id)!, depsOf(w, t), new Date());
    expect(w.stories.get(`acme/r1#${r1.issue}`)).toMatchObject({ state: "closed", reason: "not_planned" });
    expect(w.pulls.get("acme/r1#7")!.state).toBe("closed");
    expect(needsCleanup(readCampaign(id)!, readCampaign(id)!.repos[0]!)).toBe(false);
  });

  it("a stale stop cleanup cannot mark a story of a campaign that was taken back meanwhile, and a mark names the story it is for", async () => {
    const w = world();
    const id = await ended(w, "stopped");
    const stale = readCampaign(id)!; // what the stop's cleanup works from
    const r1 = stale.repos[0]!;
    // the take-back begins while the stop is still removing labels, and its own cleanup is not done yet
    expect(setCampaignState(id, { from: ["stopped"], to: "taken_back" }, () => true)).toMatchObject({ ok: true, changed: true });
    // the stop's cleanup ends now: its mark must not count for the take-back
    expect(markStopCleaned(stale, [{ name: r1.name, issue: r1.issue!, label: "removed", cancelled: [] }])).toBe(0);
    expect(needsCleanup(readCampaign(id)!, readCampaign(id)!.repos[0]!)).toBe(true);
    // a mark for another story than the saved one changes nothing; the right state and story do
    expect(markCleaned(id, r1.repoId, { state: "taken_back", issue: r1.issue! + 1 })).toBe(false);
    expect(markCleaned(id, r1.repoId, { state: "stopped", issue: r1.issue! })).toBe(false);
    expect(markCleaned(id, r1.repoId, { state: "taken_back", issue: r1.issue! })).toBe(true);
    expect(needsCleanup(readCampaign(id)!, readCampaign(id)!.repos[0]!)).toBe(false);
  });

  it("a stopped campaign leaves a story with a saved outcome alone, and a failed label removal is retried", async () => {
    const w = world();
    const id = await ended(w, "stopped");
    const r1 = readCampaign(id)!.repos[0]!;
    // the story of r1 has its outcome: stop does not touch it, so the sweep has nothing to do for it
    recordOutcome(id, r1.repoId, "done");
    expect(needsCleanup(readCampaign(id)!, readCampaign(id)!.repos[0]!)).toBe(false);
    lateStory(w, id);
    const labels = w.storeFor("acme/r2").setLabels;
    let failing = true;
    const deps = depsOf(w, table());
    deps.store = (name) => ({ ...w.storeFor(name), setLabels: async (...a: Parameters<typeof labels>) => { if (failing) throw new Error("labels refused"); return labels(...a); } });
    await reconcileEnded(readCampaign(id)!, deps, new Date());
    expect(w.stories.get("acme/r2#99")!.labels).toEqual(["build-it"]);
    expect(needsCleanup(readCampaign(id)!, readCampaign(id)!.repos[1]!)).toBe(true);
    failing = false;
    await reconcileEnded(readCampaign(id)!, deps, new Date());
    expect(w.stories.get("acme/r2#99")!.labels).toEqual([]);
    expect(needsCleanup(readCampaign(id)!, readCampaign(id)!.repos[1]!)).toBe(false);
  });

  it("the sweep calls the cleanup for an ended campaign with a filing not settled, and for no other", async () => {
    const w = world();
    const id = await ended(w, "stopped");
    const seen: string[] = [];
    const sweepDeps = (list: Campaign[]) => ({ list: () => list, progress: () => new Map(), storySpend: () => new Map<string, number>(), filing: () => depsOf(w, table()).filing, log: () => {}, cleanup: async (c: Campaign) => void seen.push(c.id) });
    await sweepCampaigns(sweepDeps([readCampaign(id)!]));
    expect(seen).toEqual([id]);
    // settled and cleaned up: nothing is left to do
    expect(abandonAttempt(id, readCampaign(id)!.repos[1]!.repoId)).toBe(true);
    const first = readCampaign(id)!.repos[0]!;
    expect(markCleaned(id, first.repoId, { state: "stopped", issue: first.issue! })).toBe(true);
    await sweepCampaigns(sweepDeps([readCampaign(id)!]));
    expect(seen).toEqual([id]);
  });
});

describe("runInfoReady", () => {
  const ctxOf = (ready: Promise<void>, complete: boolean) => ({ scheduler: { whenIndexReady: () => ready, runIndexComplete: () => complete } }) as unknown as ApiContext;
  it("answers 503 when the index is not ready in time, or is not complete", async () => {
    expect((await refused(() => runInfoReady(ctxOf(new Promise(() => {}), false), 5))).status).toBe(503);
    expect((await refused(() => runInfoReady(ctxOf(Promise.resolve(), false), 5))).status).toBe(503);
  });
  it("goes on when the index is complete", async () => {
    await expect(runInfoReady(ctxOf(Promise.resolve(), true), 5)).resolves.toBeUndefined();
  });
});
