// Finding the run of a deploy whose dispatch gave no run id (#1895): pickRun, the store helpers and the DeployService follower with a fake GitHub. Unit tests.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DeployRefused, DeployService, deploysPath, type DeployAsk, type DeployServiceOptions } from "../src/environments/deploy.js";
import { FIND_PAGE, GitHubFailed, pickRun, type DeployGitHub } from "../src/environments/deploy-github.js";
import { siblingOverlaps, takenRuns, type Repos } from "../src/environments/deploy-store.js";
import { NO_RUN_AT_DEADLINE, RUN_AMBIGUOUS, STORE_FAILED, TOKEN_GONE } from "../src/environments/deploy-text.js";
import type { DeployTokenRead } from "../src/auth/deploy-token.js";

const TOKEN = "fake-" + "Zk9".repeat(8); // built at run time: no token-shaped string in the file
const DEV = "a".repeat(40);
const OTHER_SHA = "e".repeat(40);
const REPO = "acme/app";
const T0 = Date.parse("2030-01-01T00:00:00Z");
const FROM = T0 - 30_000;
const TO = T0 + 300_000;
const SPAN = { skew: 30_000, findMs: 300_000 };
const opts = (over: Partial<{ taken: ReadonlySet<number>; head: string | undefined }> = {}) => ({
  repo: REPO,
  branch: "develop",
  from: FROM,
  to: TO,
  taken: new Set<number>(),
  head: undefined,
  ...over,
});
const run = (id: unknown, over: Record<string, unknown> = {}) => ({
  id,
  event: "workflow_dispatch",
  head_branch: "develop",
  head_sha: DEV,
  status: "in_progress",
  conclusion: null,
  created_at: new Date(T0 + 1000).toISOString(),
  ...over,
});
const list = (...runs: unknown[]) => ({ total_count: runs.length, workflow_runs: runs });
const at = (ms: number) => new Date(ms).toISOString();

describe("pickRun", () => {
  it("takes the one matching run: its id, state and a github.com link", () => {
    expect(pickRun(list(run(5151)), opts())).toEqual({ state: "running", runId: 5151, url: `https://github.com/${REPO}/actions/runs/5151` });
  });

  it.each([
    ["another event", run(1, { event: "push" })],
    ["another branch", run(1, { head_branch: "main" })],
    ["created before the window", run(1, { created_at: at(FROM - 1) })],
    ["created after the window", run(1, { created_at: at(TO + 1) })],
    ["an id that is a string", run("7")],
    ["the id 0", run(0)],
    ["a fractional id", run(1.5)],
    ["a time that cannot be read", run(2, { created_at: "yesterday" })],
    ["no time", run(2, { created_at: undefined })],
    ["an unknown status", run(2, { status: "strange" })],
  ])("ignores a run with %s", (_name, r) => {
    expect(pickRun(list(r), opts())).toBeUndefined();
  });

  it("ignores a run that another environment or an earlier deploy holds", () => {
    expect(pickRun(list(run(9)), opts({ taken: new Set([9]) }))).toBeUndefined();
  });

  it("for a branch deploy takes only the run at the deployed commit", () => {
    expect(pickRun(list(run(1, { head_sha: OTHER_SHA })), opts({ head: DEV }))).toBeUndefined();
    expect(pickRun(list(run(1)), opts({ head: DEV }))).toMatchObject({ runId: 1 });
  });

  it("says many for two matches, and for a full page whose oldest run is not older than the window", () => {
    expect(pickRun(list(run(1), run(2)), opts())).toBe("many");
    const filler = (ms: number) => run(100, { event: "push", created_at: at(ms) });
    const page = (oldest: number) => list(run(1), ...Array.from({ length: FIND_PAGE - 2 }, () => filler(T0)), filler(oldest));
    expect(pickRun(page(T0), opts())).toBe("many");
    expect(pickRun(page(FROM - 1), opts())).toMatchObject({ runId: 1 });
  });

  it("gives undefined for an answer that is not a list of runs", () => {
    for (const v of [null, "x", [], {}, { workflow_runs: "x" }]) expect(pickRun(v, opts())).toBeUndefined();
  });
});

const record = (env: string, over: Record<string, unknown> = {}) => ({
  id: randomUUID(),
  environment: env,
  githubEnvironment: env,
  workflow: "deploy.yml",
  workflowRef: "develop",
  ref: "develop",
  commit: DEV,
  by: "u",
  startedAt: at(T0),
  state: "queued",
  ...over,
});

describe("takenRuns and siblingOverlaps", () => {
  const repos: Repos = {
    [REPO]: {
      me: record("me"),
      qa: record("qa", { runId: 8 }),
      other: record("other", { startedAt: at(T0 + 60_000) }),
      old: record("old", { startedAt: at(T0 - 3_600_000) }),
      bad: { nonsense: true },
    },
  };
  const overlaps = (startedAt: number, workflow = "deploy.yml", branch = "develop", store: Repos = repos) =>
    siblingOverlaps(store, REPO, "me", workflow, branch, startedAt, SPAN);

  it("takenRuns lists the ids of the other environments, and the given earlier ones; it skips a record it cannot read", () => {
    expect([...takenRuns(repos, REPO, "me")]).toEqual([8]);
    expect([...takenRuns(repos, REPO, "me", new Set([3]))].sort()).toEqual([3, 8]);
    expect([...takenRuns(repos, REPO, "qa")]).toEqual([]);
    expect([...takenRuns(repos, "other/repo", "me")]).toEqual([]);
  });

  it("siblingOverlaps is true for a deploy of the same workflow and branch whose window overlaps, however far apart the starts are", () => {
    expect(overlaps(T0)).toBe(true); // "other" starts 60 s later, inside this window
    expect(overlaps(T0 + 400_000)).toBe(false); // "other" looks until T0 + 360 s; this one only from T0 + 370 s
    expect(overlaps(T0, "other.yml")).toBe(false);
    expect(overlaps(T0, "deploy.yml", "main")).toBe(false);
    expect(overlaps(T0, "deploy.yml", "develop", { [REPO]: { me: record("me"), old: record("old", { startedAt: at(T0 - 3_600_000) }) } })).toBe(false);
  });

  it("siblingOverlaps leaves out a record with a run id of its own", () => {
    expect(overlaps(T0, "deploy.yml", "develop", { [REPO]: { me: record("me"), qa: record("qa", { runId: 8 }) } })).toBe(false);
  });
});

class FakeGh implements DeployGitHub {
  calls: string[] = [];
  runList: unknown = list();
  listFails = false;
  duringList: () => void = () => undefined;
  dispatchRun: number | undefined;
  async branchCommit(): Promise<string> {
    return DEV;
  }
  async contains(): Promise<boolean> {
    return false;
  }
  async dispatch(): Promise<{ runId?: number }> {
    return this.dispatchRun === undefined ? {} : { runId: this.dispatchRun };
  }
  async run(_repo: string, runId: number): Promise<unknown> {
    this.calls.push(`run ${runId}`);
    return run(runId, { status: "completed", conclusion: "success" });
  }
  async listRuns(_repo: string, workflow: string, branch: string): Promise<unknown> {
    this.calls.push(`listRuns ${workflow} ${branch}`);
    this.duringList();
    if (this.listFails) throw new GitHubFailed("unclear");
    return this.runList;
  }
}

const rec = { id: "r1", url: `https://github.com/${REPO}`, method: "github-token" as const };
const entry = { id: "r1", environments: ["staging", "qa"].map((name) => ({ name, github_environment: name, workflow: "deploy.yml" })) };

let home: string;
let saved: string | undefined;
let gh: FakeGh;
let tokenRead: DeployTokenRead;
let now: number;
let logs: string[];
let services: DeployService[];

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), "deploy-find-")));
  process.env.FACTORY_HOME = home;
  gh = new FakeGh();
  tokenRead = { state: "stored", value: TOKEN };
  now = T0;
  logs = [];
  services = [];
});
afterEach(() => {
  for (const s of services) s.stop();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

function make(o: DeployServiceOptions = {}): DeployService {
  const s = new DeployService({ github: () => gh, token: async () => tokenRead, log: (m) => logs.push(m), now: () => now, everyMs: 3_600_000, ...o });
  services.push(s);
  return s;
}
const ask = (env: string): DeployAsk => ({ rec, entry, env, body: { ref: "develop" }, by: randomUUID() });
const stored = (env: string): Record<string, unknown> => (JSON.parse(readFileSync(deploysPath(), "utf8")) as { repos: Record<string, Record<string, Record<string, unknown>>> }).repos[REPO]![env]!;
const listings = (): number => gh.calls.filter((c) => c.startsWith("listRuns")).length;
/** Writes a record of another environment straight into the file (the state a concurrent start leaves). */
function plant(env: string, over: Record<string, unknown> = {}): void {
  const file = JSON.parse(readFileSync(deploysPath(), "utf8")) as { repos: Record<string, Record<string, unknown>> };
  file.repos[REPO] = { ...(file.repos[REPO] ?? {}), [env]: record(env, over) };
  writeFileSync(deploysPath(), JSON.stringify(file));
}

describe("the follower looks for a run that has no id", () => {
  it("(a) an empty listing keeps the deploy queued, with one listing call", async () => {
    const s = make();
    await s.start(ask("staging"));
    await s.refresh(REPO, "staging");
    expect(stored("staging")).toMatchObject({ state: "queued" });
    expect(gh.calls).toEqual(["listRuns deploy.yml develop"]);
  });

  it("(b) one matching run is taken with its id, link and state, and then followed by its id", async () => {
    const s = make();
    await s.start(ask("staging"));
    now += 5000;
    gh.runList = list(run(5151, { created_at: at(T0 + 2000) }));
    await s.refresh(REPO, "staging");
    const r = stored("staging");
    expect(r).toMatchObject({ state: "running", runId: 5151, url: `https://github.com/${REPO}/actions/runs/5151`, checkedAt: at(now) });
    expect(r.reason).toBeUndefined();
    await s.refresh(REPO, "staging");
    expect(gh.calls).toEqual(["listRuns deploy.yml develop", "run 5151"]);
    expect(stored("staging")).toMatchObject({ state: "succeeded", runId: 5151 });
  });

  it("(c) two matching runs make it unknown, with the fixed reason", async () => {
    const s = make();
    await s.start(ask("staging"));
    gh.runList = list(run(1), run(2));
    await s.refresh(REPO, "staging");
    expect(stored("staging")).toMatchObject({ state: "unknown", reason: RUN_AMBIGUOUS });
    expect(stored("staging").runId).toBeUndefined();
  });

  it("(d) a run that another environment holds is not taken", async () => {
    const s = make();
    gh.dispatchRun = 5151;
    await s.start(ask("qa"));
    gh.dispatchRun = undefined;
    await s.start(ask("staging"));
    gh.runList = list(run(5151));
    await s.refresh(REPO, "staging");
    expect(listings()).toBe(1);
    expect(stored("staging")).toMatchObject({ state: "queued" });
    expect(stored("staging").runId).toBeUndefined();
  });

  it("(e) a failed listing changes nothing; at the deadline the deploy is unknown", async () => {
    const s = make({ findMs: 1000 });
    await s.start(ask("staging"));
    gh.listFails = true;
    now += 999;
    await s.refresh(REPO, "staging");
    expect(stored("staging")).toMatchObject({ state: "queued" });
    now += 1;
    await s.refresh(REPO, "staging");
    expect(stored("staging")).toMatchObject({ state: "unknown", reason: NO_RUN_AT_DEADLINE });
    expect(listings()).toBe(1);
  });

  it("(f) a removed token stops the lookup", async () => {
    const s = make();
    await s.start(ask("staging"));
    tokenRead = { state: "missing" };
    await s.refresh(REPO, "staging");
    expect(stored("staging")).toMatchObject({ state: "unknown", reason: TOKEN_GONE });
    expect(listings()).toBe(0);
  });

  it("(g) a run id that another environment gets meanwhile is not written", async () => {
    const s = make();
    gh.dispatchRun = 9;
    await s.start(ask("qa"));
    gh.dispatchRun = undefined;
    await s.start(ask("staging"));
    gh.runList = list(run(5151));
    gh.duringList = () => {
      const file = JSON.parse(readFileSync(deploysPath(), "utf8")) as { repos: Record<string, Record<string, Record<string, unknown>>> };
      file.repos[REPO]!.qa!.runId = 5151;
      writeFileSync(deploysPath(), JSON.stringify(file));
    };
    await s.refresh(REPO, "staging");
    expect(stored("staging")).toMatchObject({ state: "queued" });
    expect(stored("staging").runId).toBeUndefined();
  });

  it("(h) two deploys of one workflow and branch whose looks overlap are both unknown, even 60 s apart and with one run visible", async () => {
    const s = make();
    await s.start(ask("staging"));
    now += 60_000;
    await s.start(ask("qa"));
    gh.runList = list(run(5151, { created_at: at(T0 + 61_000) })); // the run of the later deploy is the only visible one
    await s.refresh(REPO, "qa");
    expect(stored("qa")).toMatchObject({ state: "unknown", reason: RUN_AMBIGUOUS });
    expect(stored("qa").runId).toBeUndefined();
    await s.refresh(REPO, "staging");
    expect(stored("staging")).toMatchObject({ state: "unknown", reason: RUN_AMBIGUOUS });
    expect(listings()).toBe(0);
  });

  it("(i) a deploy of the same workflow and branch that starts during the listing makes the claim unknown", async () => {
    const s = make();
    await s.start(ask("staging"));
    gh.runList = list(run(5151));
    gh.duringList = () => plant("qa", { startedAt: at(T0 + 5000) });
    await s.refresh(REPO, "staging");
    expect(stored("staging")).toMatchObject({ state: "unknown", reason: RUN_AMBIGUOUS });
    expect(stored("staging").runId).toBeUndefined();
  });

  it("(j) a redeploy within the skew does not take the run of the earlier deploy of its environment", async () => {
    const s = make();
    gh.dispatchRun = 1;
    await s.start(ask("staging"));
    await s.refresh(REPO, "staging");
    expect(stored("staging")).toMatchObject({ state: "succeeded", runId: 1 });
    now += 10_000;
    gh.dispatchRun = undefined;
    await s.start(ask("staging"));
    gh.runList = list(run(1, { created_at: at(T0 + 1000) })); // the earlier run is still listed
    await s.refresh(REPO, "staging");
    expect(stored("staging")).toMatchObject({ state: "queued" });
    expect(stored("staging").runId).toBeUndefined();
    gh.runList = list(run(1, { created_at: at(T0 + 1000) }), run(2, { created_at: at(T0 + 11_000) }));
    await s.refresh(REPO, "staging");
    expect(stored("staging")).toMatchObject({ state: "running", runId: 2 });
  });

  it("(k) a run at another commit of the branch is not taken for a branch deploy", async () => {
    const s = make();
    await s.start(ask("staging"));
    gh.runList = list(run(7, { head_sha: OTHER_SHA }));
    await s.refresh(REPO, "staging");
    expect(stored("staging")).toMatchObject({ state: "queued" });
    expect(stored("staging").runId).toBeUndefined();
  });
});

describe("list() with a store that cannot be read", () => {
  const status = (s: DeployService): [number, string] | undefined => {
    try {
      s.list(REPO);
    } catch (e) {
      return e instanceof DeployRefused ? [e.status, e.message] : undefined;
    }
    return undefined;
  };

  it("(l) a missing file is no deploys; a malformed file and a folder are a 503 with the fixed sentence", () => {
    const s = make();
    expect(existsSync(deploysPath())).toBe(false);
    expect(s.list(REPO)).toEqual([]);
    writeFileSync(deploysPath(), "{oops");
    expect(status(s)).toEqual([503, STORE_FAILED]);
    expect(logs).toContain("deploy: deploys.json not-json");
    rmSync(deploysPath());
    mkdirSync(deploysPath());
    expect(status(s)).toEqual([503, STORE_FAILED]);
  });
});
