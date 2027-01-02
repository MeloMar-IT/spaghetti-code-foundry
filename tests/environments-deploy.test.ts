// Deploying an environment (#1790): the DeployService with a fake GitHub, a fake token reader and a temporary data folder. Unit tests.
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendAuditLocked, auditPath } from "../src/auth/audit.js";
import { withAuthLock } from "../src/auth/store.js";
import type { DeployTokenRead } from "../src/auth/deploy-token.js";
import {
  BAD_REF, deployBody, DeployRefused, DeployService, deploysPath, deploysPendingPath, DISPATCH_FAILED, DISPATCH_UNKNOWN, NO_TOKEN, NOT_ON_BRANCH,
  type DeployAsk, type DeployServiceOptions,
} from "../src/environments/deploy.js";
import { STORE_FAILED } from "../src/environments/deploy-text.js";
import { GitHubFailed, type DeployGitHub, type DispatchBody } from "../src/environments/deploy-github.js";
import { deliveryHistoryPath, readDeliveryHistory } from "../src/environments/delivery-history.js";
import { recordOf, readRepos } from "../src/environments/deploy-store.js";

// The auth lock, with two faults a test can switch on: `down` (the lock cannot be had) and `noUnlock` (the work is done, the release fails).
const lock = { down: false, noUnlock: false, stuck: false };
vi.mock("../src/auth/store.js", async (orig) => {
  const m = await orig<typeof import("../src/auth/store.js")>();
  return {
    ...m,
    withAuthLock: <T>(fn: () => T, waitMs?: number, onUnlockFailed?: (e: InstanceType<typeof m.StoreError>) => void): T => {
      if (lock.down) throw new m.StoreError("locked", "auth.lock", "is held by another process");
      const value = m.withAuthLock(fn, waitMs ?? 50);
      if (!lock.noUnlock) return value;
      // a real retained lock: the folder is back on disk with this process's pid, as after a release that failed
      const folder = join(m.dataHome(), "auth.lock");
      mkdirSync(folder);
      writeFileSync(join(folder, "pid"), String(process.pid));
      if (lock.stuck) {
        // and one that cannot be removed while the disk is "down": a folder inside that is not writable
        mkdirSync(join(folder, "inner"));
        writeFileSync(join(folder, "inner", "f"), "");
        chmodSync(join(folder, "inner"), 0o500);
      }
      const e = new m.StoreError("cannot-write", "auth.lock", "cannot be unlocked");
      if (!onUnlockFailed) throw e;
      onUnlockFailed(e);
      return value;
    },
  };
});

// built at run time, so this file holds no token-shaped string
const TOKEN = "fake-" + "Zk9".repeat(8);
const DEV = "a".repeat(40);
const MAIN = "b".repeat(40);
const OLD = "c".repeat(40);
const REPO = "acme/app";
const USER = randomUUID();
const rec = { id: "r1", url: `https://github.com/${REPO}`, method: "github-token" as const };
const staging = { name: "staging", github_environment: "Staging", workflow: "deploy.yml" };
const entry = { id: "r1", environments: [staging, { name: "bare", github_environment: "Bare" }] };

class FakeGh implements DeployGitHub {
  calls: string[] = [];
  dispatches: Array<{ workflow: string; body: DispatchBody }> = [];
  onMain = new Set<string>([OLD]);
  onDevelop = new Set<string>([OLD, DEV]);
  branches: Record<string, string> = { develop: DEV, main: MAIN };
  runs = new Map<number, unknown>();
  runFails = false;
  dispatchImpl: () => Promise<{ runId?: number; url?: string }> = async () => ({ runId: 77, url: `https://github.com/${REPO}/actions/runs/77` });
  async branchCommit(_repo: string, branch: string): Promise<string | "gone"> {
    this.calls.push(`branch ${branch}`);
    return this.branches[branch] ?? "gone";
  }
  async contains(_repo: string, branch: string, sha: string): Promise<boolean | "gone"> {
    this.calls.push(`contains ${branch} ${sha}`);
    return (branch === "main" ? this.onMain : this.onDevelop).has(sha);
  }
  async dispatch(_repo: string, workflow: string, body: DispatchBody): Promise<{ runId?: number; url?: string }> {
    this.calls.push("dispatch");
    this.dispatches.push({ workflow, body });
    return this.dispatchImpl();
  }
  async run(_repo: string, runId: number): Promise<unknown> {
    this.calls.push(`run ${runId}`);
    if (this.runFails || !this.runs.has(runId)) throw new GitHubFailed("failed");
    return this.runs.get(runId);
  }
  runList: unknown = { total_count: 0, workflow_runs: [] };
  listFails = false;
  /** Called inside listRuns, before it answers (a test changes the stored state here). */
  duringList: () => void = () => undefined;
  async listRuns(_repo: string, workflow: string, branch: string): Promise<unknown> {
    this.calls.push(`listRuns ${workflow} ${branch}`);
    this.duringList();
    if (this.listFails) throw new GitHubFailed("unclear");
    return this.runList;
  }
}

let home: string;
let saved: string | undefined;
let gh: FakeGh;
let logs: string[];
let tokenRead: DeployTokenRead;
let now: number;
let services: DeployService[];

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), "deploy-")));
  process.env.FACTORY_HOME = home;
  gh = new FakeGh();
  logs = [];
  tokenRead = { state: "stored", value: TOKEN };
  now = Date.parse("2030-01-01T00:00:00Z");
  services = [];
  lock.down = false;
  lock.noUnlock = false;
  lock.stuck = false;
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
const ask = (ref: string, over: Partial<DeployAsk> = {}): DeployAsk => ({ rec, entry, env: "staging", body: { ref }, by: USER, ...over });
const audit = (): Array<{ result: string; detail: string; target: string; by: string }> =>
  existsSync(auditPath())
    ? readFileSync(auditPath(), "utf8").split("\n").filter((l) => l.includes('"deploy-start"')).map((l) => JSON.parse(l) as { result: string; detail: string; target: string; by: string })
    : [];
const stored = (): string => (existsSync(deploysPath()) ? readFileSync(deploysPath(), "utf8") : "");
const refused = async (p: Promise<unknown>): Promise<DeployRefused> => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(DeployRefused);
    return e as DeployRefused;
  }
  throw new Error("not refused");
};
const record = () => {
  const repos = (JSON.parse(stored()) as { repos: Record<string, Record<string, Record<string, unknown>>> }).repos;
  return repos[REPO]!.staging!;
};
const runBody = (id: number, status: string, conclusion: string | null = null, extra: Record<string, unknown> = {}) => ({ id, status, conclusion, ...extra });

describe("start", () => {
  it("saves a starting record before the dispatch, then queued, and writes one ok audit line", async () => {
    const s = make();
    let beforeDispatch = "";
    gh.dispatchImpl = async () => {
      beforeDispatch = (JSON.parse(stored()) as { repos: Record<string, Record<string, { state: string }>> }).repos[REPO]!.staging!.state;
      return { runId: 77, url: `https://github.com/${REPO}/actions/runs/77` };
    };
    const v = await s.start(ask("develop"));
    expect(beforeDispatch).toBe("starting");
    expect(v).toMatchObject({ environment: "staging", state: "queued", ref: "develop", commit: DEV, url: `https://github.com/${REPO}/actions/runs/77` });
    expect(gh.dispatches).toEqual([{ workflow: "deploy.yml", body: { ref: "develop", inputs: { ref: DEV, environment: "Staging" }, return_run_details: true } }]);
    expect(record()).toMatchObject({ state: "queued", runId: 77, by: USER });
    const lines = audit();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ result: "ok", target: REPO, by: USER });
    expect(lines[0]!.detail).toContain(`environment staging, ref develop, commit ${DEV}`);
    expect(lines[0]!.detail).toContain("result ok");
    expect(existsSync(deploysPendingPath())).toBe(false);
  });

  it("deploys a commit by the branch that holds it, main first, and lowercases it", async () => {
    gh.onMain.add(OLD);
    const s = make();
    await s.start(ask(OLD.toUpperCase()));
    expect(gh.dispatches[0]!.body).toMatchObject({ ref: "main", inputs: { ref: OLD } });
    expect(record().commit).toBe(OLD);
  });

  it("sends the commit that was resolved as the input, so a branch that moves meanwhile changes nothing", async () => {
    const moved = "e".repeat(40);
    gh.dispatchImpl = async () => {
      gh.branches.develop = moved; // the branch advances while the dispatch is under way
      return { runId: 77 };
    };
    const s = make();
    await s.start(ask("develop"));
    expect(gh.dispatches[0]!.body).toMatchObject({ ref: "develop", inputs: { ref: DEV } });
    expect(record()).toMatchObject({ ref: "develop", commit: DEV });
    expect(audit()[0]!.detail).toContain(`commit ${DEV}`);
  });

  it("uses develop for a commit only develop holds", async () => {
    const s = make();
    await s.start(ask(DEV));
    expect(gh.dispatches[0]!.body.ref).toBe("develop");
  });

  it("refuses a commit on neither branch, a feature branch and a missing branch, sending nothing", async () => {
    const s = make();
    expect((await refused(s.start(ask("d".repeat(40))))).message).toBe(NOT_ON_BRANCH);
    const feature = await refused(s.start(ask("feature/x")));
    expect(feature.status).toBe(409);
    expect(feature.message).toBe(BAD_REF);
    delete gh.branches.develop;
    expect((await refused(s.start(ask("develop")))).message).toContain("does not exist");
    expect(gh.dispatches).toEqual([]);
    expect(audit().map((l) => l.result)).toEqual(["failed", "failed", "failed"]);
  });

  it("does not ask GitHub for a ref that is not allowed", async () => {
    await refused(make().start(ask("feature/x")));
    expect(gh.calls).toEqual([]);
  });

  it("uses the configured branch names", async () => {
    const s = make();
    const custom = { ...rec, settings: { developBranch: "dev", mainBranch: "trunk" } };
    gh.branches = { dev: DEV };
    expect(await s.check(ask("dev", { rec: custom }))).toMatchObject({ commit: DEV });
    expect((await refused(s.check(ask("develop", { rec: custom })))).message).toBe(BAD_REF);
  });

  it.each<[string, Partial<DeployAsk>, RegExp]>([
    ["no entry", { entry: undefined }, /no environments/],
    ["an entry that cannot be read", { entry: { id: "r1", error: "bad" } }, /no environments/],
    ["an unknown environment", { env: "prod" }, /not an environment/],
    ["no workflow", { env: "bare" }, /no workflow setting/],
    ["a local repository", { rec: { id: "r1", url: "/tmp/x", method: "local" } }, /not on GitHub/],
  ])("refuses with 409 and sends nothing: %s", async (_name, over, text) => {
    const e = await refused(make().start(ask("develop", over)));
    expect(e.status).toBe(409);
    expect(e.message).toMatch(text);
    expect(gh.calls).toEqual([]);
    expect(audit()).toHaveLength(1);
    expect(audit()[0]!.result).toBe("failed");
  });

  it.each<[DeployTokenRead, number]>([[{ state: "missing" }, 409], [{ state: "invalid" }, 409], [{ state: "unreadable", code: "x" }, 503]])("refuses for the token %j", async (read, status) => {
    tokenRead = read;
    const e = await refused(make().start(ask("develop")));
    expect(e.status).toBe(status);
    if (status === 409) expect(e.message).toBe(NO_TOKEN);
    expect(gh.calls).toEqual([]);
  });

  it("answers 400 for a bad body, and audits nothing", async () => {
    const s = make();
    for (const body of [null, {}, { ref: "" }, { ref: "a b" }, { ref: "develop", more: 1 }, { ref: "x".repeat(256) }, { ref: "develop", dryRun: "yes" }]) {
      expect((await refused(s.start(ask("x", { body })))).status).toBe(400);
    }
    expect(audit()).toEqual([]);
    expect(deployBody({ ref: "develop", dryRun: true })).toEqual({ ref: "develop", dryRun: true });
  });

  it("a dry run checks everything and sends, saves and audits nothing", async () => {
    const plan = await make().check(ask("develop"));
    expect(plan).toEqual({ environment: "staging", ref: "develop", commit: DEV, workflow: "deploy.yml", workflowRef: "develop" });
    expect(gh.dispatches).toEqual([]);
    expect(audit()).toEqual([]);
    expect(stored()).toBe("");
  });
});

describe("failures of the dispatch", () => {
  it("a refusal is a failed record and a fixed 502, with the token in no output", async () => {
    gh.dispatchImpl = async () => {
      throw Object.assign(new GitHubFailed("failed"), { message: `HTTP 422 ${TOKEN}`, stderr: TOKEN });
    };
    const s = make();
    const e = await refused(s.start(ask("develop")));
    expect(e).toMatchObject({ status: 502, message: DISPATCH_FAILED });
    expect(record()).toMatchObject({ state: "failed", reason: DISPATCH_FAILED });
    expect(audit()).toHaveLength(1);
    expect(audit()[0]!.result).toBe("failed");
    for (const text of [e.message, stored(), readFileSync(auditPath(), "utf8"), logs.join("\n")]) expect(text).not.toContain(TOKEN);
    // a failed deploy no longer reserves the environment
    gh.dispatchImpl = async () => ({ runId: 5 });
    expect((await s.start(ask("develop"))).state).toBe("queued");
  });

  it.each<[string]>([["timeout"], ["unclear"]])("an unclear dispatch (%s) is unknown, not retried, with one audit line", async (kind) => {
    gh.dispatchImpl = async () => {
      throw new GitHubFailed(kind as "timeout" | "unclear");
    };
    const e = await refused(make().start(ask("develop")));
    expect(e).toMatchObject({ status: 502, message: DISPATCH_UNKNOWN });
    expect(gh.dispatches).toHaveLength(1);
    expect(record()).toMatchObject({ state: "unknown" });
    expect(audit()).toHaveLength(1);
    expect(audit()[0]!.detail).toContain("result unknown");
  });

  it("an answer without a run id stays queued, and becomes unknown at the find deadline", async () => {
    gh.dispatchImpl = async () => ({});
    const s = make({ findMs: 1000 });
    const v = await s.start(ask("develop"));
    expect(v.state).toBe("queued");
    expect(v.reason).toMatch(/did not say which run/);
    now += 999;
    await s.refresh(REPO, "staging");
    expect(record().state).toBe("queued");
    expect(gh.calls).toContain("listRuns deploy.yml develop"); // the run is looked for by workflow, branch and time
    expect(gh.calls.some((c) => c.startsWith("run "))).toBe(false); // there is no run id to ask for
    now += 1;
    await s.refresh(REPO, "staging");
    expect(record()).toMatchObject({ state: "unknown" });
    expect(audit()).toHaveLength(1);
  });
});

describe("one deploy at a time per GitHub repository and environment", () => {
  it("refuses a second start while one is queued, also through another record of the repository", async () => {
    const s = make();
    await s.start(ask("develop"));
    const other = { ...rec, id: "r2" };
    const e = await refused(s.start(ask("develop", { rec: other, entry: { id: "r2", environments: [staging] } })));
    expect(e).toMatchObject({ status: 409 });
    expect(e.message).toMatch(/still running/);
    expect(gh.dispatches).toHaveLength(1);
    expect(s.list(REPO).map((d) => d.state)).toEqual(["queued"]);
  });

  it("two starts at once give one deploy and one 409", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    gh.dispatchImpl = async () => {
      await held;
      return { runId: 9 };
    };
    const s = make();
    const first = s.start(ask("develop"));
    const second = refused(s.start(ask("develop")));
    expect((await second).status).toBe(409);
    release();
    expect((await first).state).toBe("queued");
    expect(gh.dispatches).toHaveLength(1);
  });

  it("a start that waits for the lock ends with one record and one audit line", async () => {
    const s = make();
    const p = s.start(ask("develop"));
    // the lock is taken for a moment by something else; the start only waits (a StoreError would be a 503)
    withAuthLock(() => undefined);
    expect((await p).state).toBe("queued");
    expect(audit()).toHaveLength(1);
  });
});

describe("restart", () => {
  const base = (state: string, extra: Record<string, unknown> = {}) => ({
    id: randomUUID(), environment: "staging", githubEnvironment: "Staging", workflow: "deploy.yml", workflowRef: "develop", ref: "develop", commit: DEV, by: USER,
    startedAt: new Date(now).toISOString(), state, ...extra,
  });
  const plant = (r: Record<string, unknown>) =>
    withAuthLock(() => writeFileSync(deploysPath(), JSON.stringify({ version: 1, repos: { [REPO]: { staging: r } } })));

  it("finishes a record cut off before the dispatch or before the final save: unknown, one audit line, also after a second start", async () => {
    const r = base("starting");
    plant(r);
    make().resume();
    expect(record()).toMatchObject({ state: "unknown", id: r.id });
    make().resume();
    expect(audit().filter((l) => l.detail.includes(`deploy ${String(r.id)}`))).toHaveLength(1);
    expect(existsSync(deploysPendingPath())).toBe(false);
    // the environment is free again
    expect((await make().start(ask("develop"))).state).toBe("queued");
  });

  // The journal of a deploy: the whole record, the audit line it owes. A cut-off write is finished from it alone.
  const journal = (r: Record<string, unknown>, result: "ok" | "failed" = "ok") => {
    const detail = `result ${result === "ok" ? "ok" : "unknown"}, environment staging, ref develop, commit ${DEV}, deploy ${String(r.id)}`;
    return { version: 1, githubRepo: REPO, record: r, by: USER, target: REPO, detail, result };
  };
  const lines = (id: string) => audit().filter((l) => l.detail.includes(`deploy ${id}`));

  it("is finished after a cut between the journal and the record: the record of the journal is saved, with one line", () => {
    const r = base("queued", { runId: 3 });
    plant(base("starting", { id: r.id }));
    withAuthLock(() => writeFileSync(deploysPendingPath(), JSON.stringify(journal(r))));
    make().resume();
    expect(record()).toMatchObject({ state: "queued", runId: 3 });
    expect(lines(r.id)).toHaveLength(1);
    expect(existsSync(deploysPendingPath())).toBe(false);
  });

  it("is finished after a cut between the record and the audit line: one line, and a second start writes none", () => {
    const r = base("queued", { runId: 3 });
    plant(r);
    withAuthLock(() => writeFileSync(deploysPendingPath(), JSON.stringify(journal(r))));
    make().resume();
    make().resume();
    expect(lines(r.id)).toHaveLength(1);
    expect(record()).toMatchObject({ state: "queued", runId: 3 });
    expect(existsSync(deploysPendingPath())).toBe(false);
  });

  it("is finished after a cut between the audit line and the removal of the journal: no second line", () => {
    const r = base("queued", { runId: 3 });
    plant(r);
    const j = journal(r);
    withAuthLock(() => {
      appendAuditLocked(USER, { action: "deploy-start", result: "ok", target: REPO, detail: j.detail });
      writeFileSync(deploysPendingPath(), JSON.stringify(j));
    });
    make().resume();
    expect(lines(r.id)).toHaveLength(1);
    expect(existsSync(deploysPendingPath())).toBe(false);
  });

  it("a cut after the dispatch but before the journal is unknown, one line (no run id is guessed)", () => {
    const r = base("starting");
    plant(r);
    make().resume();
    expect(record()).toMatchObject({ state: "unknown" });
    expect(lines(r.id)).toHaveLength(1);
  });

  it("a failed dispatch whose save also fails is followed, and written once the store is back; the environment is free again", async () => {
    gh.dispatchImpl = async () => {
      lock.down = true; // the store is gone right after GitHub refused
      throw new GitHubFailed("failed");
    };
    const s = make({ everyMs: 1 });
    expect((await refused(s.start(ask("develop")))).status).toBe(502);
    expect(record().state).toBe("starting");
    lock.down = false;
    await vi.waitFor(() => expect(record().state).toBe("failed"));
    expect(audit()).toHaveLength(1);
    gh.dispatchImpl = async () => ({ runId: 5 });
    expect((await s.start(ask("develop"))).state).toBe("queued");
    s.stop();
  });

  it("a lock that cannot be released after the reservation does not lose it: one dispatch, one record, one line", async () => {
    lock.noUnlock = true;
    const s = make();
    expect((await s.start(ask("develop"))).state).toBe("queued");
    lock.noUnlock = false;
    expect(gh.dispatches).toHaveLength(1);
    expect(record()).toMatchObject({ state: "queued", runId: 77 });
    expect(audit()).toHaveLength(1);
    expect((await refused(s.start(ask("develop")))).status).toBe(409);
    // the retained lock was released again: no folder is left, and a later write gets the lock at once
    expect(existsSync(join(home, "auth.lock"))).toBe(false);
    expect(withAuthLock(() => "got it", 100)).toBe("got it");
  });

  it("a lock that both releases could not remove is released again when the disk is back, and the owed write goes through", async () => {
    const inner = join(home, "auth.lock", "inner");
    lock.noUnlock = true;
    lock.stuck = true;
    const s = make({ everyMs: 1 });
    try {
      expect((await s.start(ask("develop"))).state).toBe("queued");
      expect(record().state).toBe("starting"); // the lock stayed, so the result could not be written yet
      lock.noUnlock = false;
      lock.stuck = false;
      chmodSync(inner, 0o700); // the disk is back
      await vi.waitFor(() => expect(record().state).toBe("queued"));
      expect(audit()).toHaveLength(1);
      expect(existsSync(join(home, "auth.lock"))).toBe(false);
    } finally {
      s.stop();
      if (existsSync(inner)) chmodSync(inner, 0o700);
    }
  });

  it("recovery that fails on one deploy does not write the next one over its journal; both end with one line", async () => {
    const a = base("starting");
    const b = base("starting", { environment: "prod" });
    withAuthLock(() => writeFileSync(deploysPath(), JSON.stringify({ version: 1, repos: { [REPO]: { staging: a, prod: b } } })));
    writeFileSync(auditPath(), "");
    chmodSync(auditPath(), 0o400); // the lines cannot be written, the journal can
    const s = make({ everyMs: 1 });
    s.resume();
    chmodSync(auditPath(), 0o600);
    await vi.waitFor(() => expect(audit()).toHaveLength(2));
    const repos = (JSON.parse(stored()) as { repos: Record<string, Record<string, { state: string }>> }).repos[REPO]!;
    expect([repos.staging!.state, repos.prod!.state]).toEqual(["unknown", "unknown"]);
    expect(lines(String(a.id))).toHaveLength(1);
    expect(lines(String(b.id))).toHaveLength(1);
    expect(existsSync(deploysPendingPath())).toBe(false);
    s.stop();
  });

  it("start-up recovery that meets a busy lock is repeated, and still follows the other deploys", async () => {
    const r = base("starting");
    plant(r);
    const s = make({ everyMs: 1 });
    lock.down = true;
    s.resume();
    expect(record().state).toBe("starting");
    lock.down = false;
    await vi.waitFor(() => expect(record().state).toBe("unknown"));
    expect(lines(r.id)).toHaveLength(1);
    s.stop();
  });

  it("an audit line that cannot be written keeps the deploy saved and followed, and a later tick writes it without a restart", async () => {
    writeFileSync(auditPath(), ""); // the audit log exists but cannot be appended to: the line cannot be written
    chmodSync(auditPath(), 0o400);
    let ticks = 0;
    const s = make({
      everyMs: 1,
      onTick: () => {
        ticks++;
        if (ticks === 2) chmodSync(auditPath(), 0o600);
      },
    });
    const v = await s.start(ask("develop"));
    expect(v.state).toBe("queued");
    expect(record()).toMatchObject({ state: "queued", runId: 77 });
    await vi.waitFor(() => expect(audit()).toHaveLength(1));
    s.stop(); // the record stays open on purpose; stop the follower so nothing writes after the test
    expect(audit()[0]!.result).toBe("ok");
    expect(existsSync(deploysPendingPath())).toBe(false);
    expect(record()).toMatchObject({ state: "queued", runId: 77 });
  });

  it("follows a stored queued record: the next tick reads the run", async () => {
    plant(base("queued", { runId: 3 }));
    gh.runs.set(3, runBody(3, "completed", "success"));
    const ticked = new Promise<void>((resolve) => make({ everyMs: 1, onTick: () => resolve() }).resume());
    await ticked;
    expect(record()).toMatchObject({ state: "succeeded", url: `https://github.com/${REPO}/actions/runs/3` });
  });
});

describe("following the run", () => {
  async function queued(o: DeployServiceOptions = {}): Promise<DeployService> {
    const s = make(o);
    await s.start(ask("develop"));
    return s;
  }

  it("moves from queued to running to succeeded by the run id, and stops following", async () => {
    const s = await queued();
    gh.runs.set(77, runBody(77, "queued"));
    await s.refresh(REPO, "staging");
    expect(record().state).toBe("queued");
    gh.runs.set(77, runBody(77, "in_progress", null, { html_url: `https://github.com/${REPO}/actions/runs/77` }));
    await s.refresh(REPO, "staging");
    expect(record()).toMatchObject({ state: "running", url: `https://github.com/${REPO}/actions/runs/77` });
    gh.runs.set(77, runBody(77, "completed", "success"));
    await s.refresh(REPO, "staging");
    expect(record().state).toBe("succeeded");
    const calls = gh.calls.length;
    await s.refresh(REPO, "staging");
    expect(gh.calls).toHaveLength(calls);
    expect(audit()).toHaveLength(1);
  });

  it("a failed run is failed; a link that is not on github.com is replaced", async () => {
    const s = await queued();
    gh.runs.set(77, runBody(77, "completed", "failure", { html_url: "https://example.invalid/x" }));
    await s.refresh(REPO, "staging");
    expect(record()).toMatchObject({ state: "failed", url: `https://github.com/${REPO}/actions/runs/77` });
  });

  it("is not moved by 25 newer runs: only the run id is asked", async () => {
    const s = await queued();
    for (let i = 100; i < 125; i++) gh.runs.set(i, runBody(i, "completed", "success"));
    gh.runs.set(77, runBody(77, "in_progress"));
    await s.refresh(REPO, "staging");
    expect(record().state).toBe("running");
    expect(gh.calls.filter((c) => c.startsWith("run "))).toEqual(["run 77"]);
  });

  it("holds the deadlines when every call fails", async () => {
    const s = await queued({ findMs: 1000, maxMs: 5000 });
    gh.runFails = true;
    now += 500;
    await s.refresh(REPO, "staging");
    expect(record().state).toBe("queued");
    now += 500;
    await s.refresh(REPO, "staging");
    expect(record()).toMatchObject({ state: "unknown" });
    expect(record().reason).toMatch(/did not show the started run/);
  });

  it("gives up after the maximum time, also for a run that was seen", async () => {
    const s = await queued({ findMs: 1000, maxMs: 5000 });
    gh.runs.set(77, runBody(77, "in_progress"));
    await s.refresh(REPO, "staging");
    gh.runFails = true;
    now += 5000;
    await s.refresh(REPO, "staging");
    expect(record()).toMatchObject({ state: "unknown" });
    expect(record().reason).toMatch(/2 hours/);
  });

  it("a removed token makes it unknown; an unreadable store keeps the state", async () => {
    const s = await queued();
    tokenRead = { state: "unreadable", code: "x" };
    await s.refresh(REPO, "staging");
    expect(record().state).toBe("queued");
    tokenRead = { state: "missing" };
    await s.refresh(REPO, "staging");
    expect(record()).toMatchObject({ state: "unknown" });
    expect(record().reason).toMatch(/token was removed/);
  });

  it("keeps the state when the call fails or the answer is another run", async () => {
    const s = await queued();
    gh.runs.set(77, runBody(78, "completed", "success"));
    await s.refresh(REPO, "staging");
    expect(record().state).toBe("queued");
    gh.runFails = true;
    await s.refresh(REPO, "staging");
    expect(record().state).toBe("queued");
  });

  it("schedules no follower after stop, also for a dispatch that is still pending", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    gh.dispatchImpl = async () => {
      await held;
      return { runId: 9 };
    };
    const s = make({ everyMs: 12_345 });
    const spy = vi.spyOn(globalThis, "setTimeout");
    try {
      const p = s.start(ask("develop"));
      await vi.waitFor(() => expect(gh.dispatches).toHaveLength(1));
      s.stop();
      release();
      expect((await p).state).toBe("queued"); // the sent deploy is still saved
      expect(spy.mock.calls.some((c) => c[1] === 12_345)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("list", () => {
  it("skips a record it cannot read, and answers nothing for a repository without deploys", async () => {
    const s = make();
    await s.start(ask("develop"));
    const file = JSON.parse(stored()) as { version: number; repos: Record<string, Record<string, unknown>> };
    file.repos[REPO]!.broken = { state: "nonsense" };
    withAuthLock(() => writeFileSync(deploysPath(), JSON.stringify(file)));
    expect(s.list(REPO).map((d) => d.environment)).toEqual(["staging"]);
    expect(s.list("acme/other")).toEqual([]);
  });

  it("a missing deploys.json means no deploys yet", () => {
    expect(make().list(REPO)).toEqual([]);
  });
});

describe("the note of a request and the latest-deploy guard (#1793)", () => {
  const NOTE = `rollback from commit ${MAIN}, proposal ${randomUUID()}`;

  it("writes the note into the one audit line and keeps it out of the saved record", async () => {
    const v = await make().start(ask("develop", { note: NOTE }));
    expect(v.reason).toBeUndefined();
    expect(record().reason).toBeUndefined();
    const lines = audit();
    expect(lines).toHaveLength(1);
    expect(lines[0]!.detail).toContain(NOTE);
    expect(lines[0]!.detail).toContain(`commit ${DEV}`);
  });

  it("puts the note into the audit line of a refused request", async () => {
    const e = await refused(make().start(ask("feature/x", { note: NOTE })));
    expect(e.message).toBe(BAD_REF);
    const lines = audit();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ result: "failed" });
    expect(lines[0]!.detail).toContain(NOTE);
  });

  it("keeps the note of a start that a restart cut off: the interrupted line holds both", () => {
    const id = randomUUID();
    const r = {
      id, environment: "staging", githubEnvironment: "Staging", workflow: "deploy.yml", workflowRef: "main", ref: OLD, commit: OLD, by: USER,
      startedAt: new Date(now).toISOString(), state: "starting", reason: NOTE,
    };
    withAuthLock(() => writeFileSync(deploysPath(), JSON.stringify({ version: 1, repos: { [REPO]: { staging: r } } })));
    make().resume();
    make().resume();
    const lines = audit().filter((l) => l.detail.includes(`deploy ${id}`));
    expect(lines).toHaveLength(1);
    expect(lines[0]!.detail).toContain("interrupted");
    expect(lines[0]!.detail).toContain("rollback from commit");
    expect(record()).toMatchObject({ state: "unknown", id });
  });

  it("refuses the reservation when the environment's latest deploy is not the one named, and sends nothing", async () => {
    const s = make();
    await s.start(ask("develop"));
    const first = record().id as string;
    gh.dispatches.length = 0;
    // the deploy is over: the environment is free again, and its latest record is not the one the request names
    withAuthLock(() => {
      const file = JSON.parse(stored()) as { version: number; repos: Record<string, Record<string, Record<string, unknown>>> };
      file.repos[REPO]!.staging = { ...file.repos[REPO]!.staging!, state: "succeeded" };
      writeFileSync(deploysPath(), JSON.stringify(file));
    });
    const e = await refused(s.start(ask("develop", { latestId: randomUUID(), note: NOTE })));
    expect(e.status).toBe(409);
    expect(e.message).toContain("newer deploy");
    expect(gh.dispatches).toEqual([]);
    expect(record().id).toBe(first);
    expect((await s.start(ask("develop", { latestId: first, note: NOTE }))).state).toBe("queued");
    expect(gh.dispatches).toHaveLength(1);
  });
});

// The delivery history (#1794) on the real DeployService: a dispatch that fails is a final deploy in the history, and a rollback's link is
// written with its reservation, so a failed write refuses the rollback.
describe("the delivery history of deploys", () => {
  it("keeps a failed dispatch in the history after a newer deploy replaces the record", async () => {
    gh.dispatchImpl = async () => {
      throw new GitHubFailed("failed");
    };
    const s = make();
    await s.start(ask(DEV)).catch(() => undefined);
    const failedId = recordOf(readRepos(), REPO, "staging")?.id;
    expect(failedId).toBeDefined();
    gh.dispatchImpl = async () => ({ runId: 78, url: `https://github.com/${REPO}/actions/runs/78` });
    await s.start(ask(DEV)).catch(() => undefined);
    expect(recordOf(readRepos(), REPO, "staging")?.id).not.toBe(failedId);
    const deploys = (readDeliveryHistory(REPO, "staging")?.events ?? []).filter((e) => e.kind === "deploy");
    expect(deploys).toContainEqual(expect.objectContaining({ id: failedId, state: "failed" }));
  });

  it("links a rollback to the deploy it goes back from, with its reservation", async () => {
    gh.dispatchImpl = async () => {
      throw new GitHubFailed("failed");
    };
    const s = make();
    await s.start(ask(DEV)).catch(() => undefined);
    const from = recordOf(readRepos(), REPO, "staging")!.id;
    gh.onMain.add(MAIN);
    gh.dispatchImpl = async () => ({ runId: 79 });
    await s.start(ask(MAIN, { latestId: from, rollbackOf: { deployId: from } })).catch(() => undefined);
    const rollbackDeployId = recordOf(readRepos(), REPO, "staging")!.id;
    const rollbacks = (readDeliveryHistory(REPO, "staging")?.events ?? []).filter((e) => e.kind === "rollback");
    expect(rollbacks).toEqual([expect.objectContaining({ kind: "rollback", id: rollbackDeployId, deployId: from, rollbackDeployId })]);
  });

  it("refuses a rollback when the history cannot be written, and keeps the deploy record as it was", async () => {
    gh.dispatchImpl = async () => {
      throw new GitHubFailed("failed");
    };
    const s = make();
    await s.start(ask(DEV)).catch(() => undefined);
    const from = recordOf(readRepos(), REPO, "staging")!.id;
    gh.onMain.add(MAIN);
    const before = stored();
    writeFileSync(deliveryHistoryPath(), "{ not json");
    const e = await refused(s.start(ask(MAIN, { latestId: from, rollbackOf: { deployId: from } })));
    expect([e.status, e.message]).toEqual([503, STORE_FAILED]);
    expect(stored()).toBe(before);
    expect(readFileSync(deliveryHistoryPath(), "utf8")).toBe("{ not json");
  });
});
