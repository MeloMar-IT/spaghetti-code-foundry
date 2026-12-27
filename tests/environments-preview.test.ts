// Previews of waiting stories (#1791): the PreviewEnvService with a fake GitHub, a fake token reader and a temporary data folder.
// Unit tests: `tick()` is called directly, the clock is a number.
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditPath } from "../src/auth/audit.js";
import type { DeployTokenRead } from "../src/auth/deploy-token.js";
import { GitHubFailed, type DeployGitHub, type DispatchBody } from "../src/environments/deploy-github.js";
import { DISPATCH_FAILED, INTERRUPTED, NO_TOKEN } from "../src/environments/deploy-text.js";
import {
  BRANCH_FAILED, FOLLOW_PER_TICK, MAX_CONCURRENT, MAX_PER_TICK, NO_HTTPS, NOT_PREVIEWABLE, PREVIEW_FAILED, PREVIEW_MS, PREVIEW_SLOW, PreviewEnvService, type PreviewCandidate,
} from "../src/environments/preview.js";
import { previewDeploysPath, previewOf, previewRecordOf, readPreviews, type PreviewRecord } from "../src/environments/preview-store.js";
import type { DeploymentReader } from "../src/environments/read.js";

// built at run time, so this file holds no token-shaped string
const TOKEN = "fake-" + "Qm7".repeat(8);
const REPO = "acme/app";
const USER = randomUUID();
const sha = (c: string) => c.repeat(40);
const A = sha("a");
const B = sha("b");
const START = Date.parse("2030-01-01T00:00:00Z");

class FakeGh implements DeployGitHub {
  branch: string | "gone" = A;
  dispatches: Array<{ workflow: string; body: DispatchBody }> = [];
  branchCalls = 0;
  runs = new Map<number, unknown>();
  dispatchFails = false;
  beforeDispatch: () => void = () => undefined;
  async branchCommit(): Promise<string | "gone"> {
    this.branchCalls++;
    return this.branch;
  }
  async contains(): Promise<boolean> {
    return false;
  }
  async dispatch(_repo: string, workflow: string, body: DispatchBody): Promise<{ runId?: number }> {
    this.beforeDispatch();
    if (this.dispatchFails) throw new GitHubFailed("failed");
    this.dispatches.push({ workflow, body });
    return { runId: 4242 };
  }
  async run(_repo: string, runId: number): Promise<unknown> {
    if (!this.runs.has(runId)) throw new GitHubFailed("failed");
    return this.runs.get(runId);
  }
  async listRuns(): Promise<unknown> {
    return { total_count: 0, workflow_runs: [] };
  }
}

/** The deployments of preview-12 as GitHub says them: newest first, each with its newest status. */
class FakeReader implements DeploymentReader {
  list: Array<{ id: number; sha: string; status: { state: string; environment_url?: unknown } }> = [];
  calls = 0;
  /** The environments asked for, in order. */
  seen: string[] = [];
  async deployments(_repo?: string, environment?: string): Promise<unknown> {
    this.calls++;
    this.seen.push(environment ?? "");
    return this.list.map((d) => ({ id: d.id, sha: d.sha, created_at: "2030-01-01T00:00:00Z" }));
  }
  async statuses(_repo: string, id: number): Promise<unknown> {
    const d = this.list.find((x) => x.id === id);
    return d ? [{ ...d.status, created_at: "2030-01-01T00:00:00Z" }] : [];
  }
}

let home: string;
let saved: string | undefined;
let gh: FakeGh;
let reader: FakeReader;
let logs: string[];
let tokenRead: DeployTokenRead;
let now: number;
let cands: PreviewCandidate[];
let paused: boolean;
let off: boolean;
let services: PreviewEnvService[];

const cand = (over: Partial<PreviewCandidate> = {}): PreviewCandidate => ({
  runId: "run-1", owner: USER, githubRepo: REPO, issue: 12, branch: "feature/12", name: "preview",
  environment: { name: "preview", github_environment: "Preview", workflow: "preview.yml" }, ...over,
});

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), "preview-")));
  process.env.FACTORY_HOME = home;
  gh = new FakeGh();
  reader = new FakeReader();
  logs = [];
  tokenRead = { state: "stored", value: TOKEN };
  now = START;
  cands = [cand()];
  paused = false;
  off = false;
  services = [];
});
afterEach(async () => {
  for (const s of services) await s.stop();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

function make(): PreviewEnvService {
  const s = new PreviewEnvService({
    candidates: () => cands, home, github: () => gh, token: async () => tokenRead, reader, now: () => now, log: (m) => logs.push(m),
    off: () => off, paused: () => paused,
  });
  services.push(s);
  return s;
}
const audit = (): Array<{ result: string; detail: string; target: string; by: string }> =>
  existsSync(auditPath())
    ? readFileSync(auditPath(), "utf8").split("\n").filter((l) => l.includes('"preview-start"')).map((l) => JSON.parse(l) as { result: string; detail: string; target: string; by: string })
    : [];
const view = (commit?: string) => previewOf(REPO, 12, commit ? { commit } : {});
const minutes = (n: number) => n * 60_000;

describe("starting a preview", () => {
  it("starts nothing when no run waits (the setting is not set)", async () => {
    cands = [];
    await make().tick();
    expect(gh.dispatches).toEqual([]);
    expect(existsSync(previewDeploysPath())).toBe(false);
    expect(audit()).toEqual([]);
  });

  it("sends the workflow for the branch with the commit and the story's environment, once, with one audit line", async () => {
    const s = make();
    await s.tick();
    expect(gh.dispatches).toEqual([{ workflow: "preview.yml", body: { ref: "feature/12", inputs: { ref: A, environment: "preview-12" }, return_run_details: true } }]);
    expect(view()).toMatchObject({ state: "queued", commit: A, branch: "feature/12", environment: "preview" });
    const stored = previewRecordOf(readPreviews(), REPO, 12, A)!;
    expect(stored.ghRunId).toBe(4242);
    expect(audit()).toHaveLength(1);
    expect(audit()[0]).toMatchObject({ result: "ok", by: USER, target: REPO });
    expect(audit()[0]!.detail).toContain("preview started by the Foundry");
    now += minutes(5);
    await s.tick();
    expect(gh.dispatches).toHaveLength(1);
    expect(audit()).toHaveLength(1);
  });

  it("looks at the branch at most every 2 minutes, and starts nothing for a branch that is not on GitHub", async () => {
    gh.branch = "gone";
    const s = make();
    await s.tick();
    await s.tick();
    expect(gh.branchCalls).toBe(1);
    expect(gh.dispatches).toEqual([]);
    now += minutes(3);
    gh.branch = A;
    await s.tick();
    expect(gh.dispatches).toHaveLength(1);
  });

  it("sends A, then B, then A again when the environment no longer serves A: three sends, and A's old link is not shown as ready", async () => {
    const s = make();
    reader.list = [{ id: 1, sha: A, status: { state: "success", environment_url: "https://a.example.invalid" } }];
    await s.tick();
    now += minutes(3);
    gh.branch = B;
    await s.tick(); // A is ready now, B is sent
    expect(view(A)?.state).toBe("ready");
    reader.list = [{ id: 2, sha: B, status: { state: "success", environment_url: "https://b.example.invalid" } }, ...reader.list];
    now += minutes(3);
    gh.branch = A;
    await s.tick(); // the environment serves B: A is sent again
    expect(gh.dispatches.map((d) => d.body.inputs.ref)).toEqual([A, B, A]);
    expect(view(A)).toMatchObject({ state: "queued", commit: A });
    expect(view(A)).not.toHaveProperty("url");
    expect(view(B)?.commit).toBe(B);
    expect(audit()).toHaveLength(3);
    // the branch is at A now: the run page asks for the preview of that commit, not the newest one
    expect(s.headOf(REPO, 12, "feature/12")).toBe(A);
  });

  it("a failed read cannot show A as ready after the branch went back to A: the link is withheld, then A is sent when the read works", async () => {
    const s = make();
    reader.list = [{ id: 1, sha: A, status: { state: "success", environment_url: "https://a.example.invalid" } }];
    await s.tick();
    now += minutes(3);
    gh.branch = B;
    await s.tick();
    expect(view(A)).toMatchObject({ state: "ready", url: "https://a.example.invalid" });
    now += minutes(3);
    gh.branch = A;
    const read = reader.deployments.bind(reader);
    reader.deployments = async () => {
      throw new Error("down");
    };
    await s.tick();
    expect(view(A)?.state).not.toBe("ready");
    expect(view(A)).not.toHaveProperty("url");
    expect(gh.dispatches).toHaveLength(2);
    // the reads work again and the environment serves B: A is sent
    reader.deployments = read;
    reader.list = [{ id: 2, sha: B, status: { state: "success", environment_url: "https://b.example.invalid" } }, ...reader.list];
    now += minutes(3);
    await s.tick();
    expect(gh.dispatches.map((d) => d.body.inputs.ref)).toEqual([A, B, A]);
    expect(view(A)?.state).toBe("queued");
  });

  it("after a restart between a failed invalidation and the recovery, A is not shown as ready while B is deployed, also when B cannot be saved", async () => {
    const s = make();
    reader.list = [{ id: 1, sha: A, status: { state: "success", environment_url: "https://a.example.invalid" } }];
    await s.tick();
    now += minutes(3);
    gh.branch = B;
    await s.tick();
    const read = reader.deployments.bind(reader);
    reader.deployments = async () => {
      throw new Error("down");
    };
    now += minutes(3);
    gh.branch = A;
    chmodSync(home, 0o500); // every write fails from here on
    try {
      await s.tick();
      expect(view(A)).not.toHaveProperty("url");
      await s.stop();
      const restarted = make();
      expect(readPreviews()[REPO]?.["12"]).toMatchObject({ commits: [{ commit: A, state: "ready" }, { commit: B }] });
      expect(view(A)?.state).toBe("queued");
      reader.deployments = read;
      reader.list = [{ id: 2, sha: B, status: { state: "success", environment_url: "https://b.example.invalid" } }, ...reader.list];
      now += minutes(3);
      await restarted.tick();
      expect(view(A)?.state).toBe("queued");
      expect(view(A)).not.toHaveProperty("url");
    } finally {
      chmodSync(home, 0o700);
    }
  });

  it("after a restart a saved ready preview is shown once the environment is seen to serve it, with one read", async () => {
    const s = make();
    reader.list = [{ id: 1, sha: A, status: { state: "success", environment_url: "https://a.example.invalid" } }];
    await s.tick();
    now += minutes(1);
    await s.tick();
    await s.stop();
    cands = [];
    const restarted = make();
    expect(view(A)?.state).toBe("queued");
    const read = reader.deployments.bind(reader);
    reader.deployments = async () => {
      throw new Error("down");
    };
    await restarted.tick();
    expect(view(A)).not.toHaveProperty("url");
    reader.deployments = read;
    now += minutes(1);
    const before = reader.calls;
    await restarted.tick();
    await restarted.tick();
    expect(view(A)).toMatchObject({ state: "ready", url: "https://a.example.invalid" });
    expect(reader.calls).toBe(before + 1);
  });

  it("after a restart during a rerun of A's deployment, the preview is shown ready when the rerun succeeds, asked again with a growing wait (F6)", async () => {
    const s = make();
    reader.list = [{ id: 1, sha: A, status: { state: "success", environment_url: "https://a.example.invalid" } }];
    await s.tick();
    now += minutes(1);
    await s.tick();
    await s.stop();
    cands = [];
    const restarted = make();
    // the deployment of A is running again: no successful deployment is there to see
    reader.list = [{ id: 2, sha: A, status: { state: "in_progress" } }];
    await restarted.tick();
    expect(view(A)?.state).toBe("queued");
    expect(view(A)).not.toHaveProperty("url");
    reader.list = [{ id: 2, sha: A, status: { state: "success", environment_url: "https://a.example.invalid" } }];
    now += minutes(0.5);
    const calls = reader.calls;
    await restarted.tick();
    expect(reader.calls).toBe(calls); // asked again later, not at every check
    expect(view(A)?.state).toBe("queued");
    now += minutes(0.5);
    await restarted.tick();
    expect(view(A)).toMatchObject({ state: "ready", url: "https://a.example.invalid" });
  });

  it("after a restart, an eight-day-old ready preview that is still served is shown ready (F8)", async () => {
    const s = make();
    reader.list = [{ id: 1, sha: A, status: { state: "success", environment_url: "https://a.example.invalid" } }];
    await s.tick();
    now += minutes(1);
    await s.tick();
    await s.stop();
    cands = [];
    now += 8 * 24 * 60 * 60_000;
    const restarted = make();
    expect(view(A)?.state).toBe("queued");
    await restarted.tick();
    expect(view(A)).toMatchObject({ state: "ready", url: "https://a.example.invalid" });
  });

  it("an old A withheld during a long outage is ready again, with its link, when the reads recover and the environment serves A", async () => {
    const s = make();
    reader.list = [{ id: 1, sha: A, status: { state: "success", environment_url: "https://a.example.invalid" } }];
    await s.tick();
    now += minutes(3);
    gh.branch = B;
    await s.tick();
    // A is more than 20 minutes old, the branch is back at A, and the reads fail for two checks
    now = START + minutes(25);
    gh.branch = A;
    const read = reader.deployments.bind(reader);
    reader.deployments = async () => {
      throw new Error("down");
    };
    await s.tick();
    expect(view(A)?.state).not.toBe("ready");
    now += minutes(3);
    await s.tick();
    expect(view(A)?.state).toBe("queued");
    // the reads recover and the environment serves A
    reader.deployments = read;
    reader.list = [{ id: 3, sha: A, status: { state: "success", environment_url: "https://a.example.invalid" } }];
    now += minutes(3);
    await s.tick();
    expect(view(A)).toMatchObject({ state: "ready", url: "https://a.example.invalid" });
    expect(view(A)).not.toHaveProperty("reason");
    expect(gh.dispatches).toHaveLength(2);
  });

  it("does not send A again when the environment serves A, or when the read of it fails", async () => {
    const s = make();
    await s.tick();
    now += minutes(3);
    gh.branch = B;
    await s.tick();
    now += minutes(3);
    gh.branch = A;
    reader.list = [{ id: 3, sha: A, status: { state: "success", environment_url: "https://a.example.invalid" } }];
    await s.tick();
    expect(gh.dispatches.map((d) => d.body.inputs.ref)).toEqual([A, B]);
    reader.list = [];
    reader.deployments = async () => {
      throw new Error("down");
    };
    now += minutes(3);
    await s.tick();
    expect(gh.dispatches).toHaveLength(2);
  });

  it("a branch read that fails writes one failed record with a fixed reason, then a commit supersedes it", async () => {
    const read = gh.branchCommit.bind(gh);
    let failing = true;
    gh.branchCommit = async () => {
      if (failing) throw new GitHubFailed("unclear");
      return read();
    };
    const s = make();
    await s.tick();
    now += minutes(3);
    await s.tick();
    expect(view()).toMatchObject({ state: "failed", reason: BRANCH_FAILED });
    expect(audit()).toHaveLength(1);
    failing = false;
    now += minutes(3);
    await s.tick();
    expect(gh.dispatches).toHaveLength(1);
    expect(view()).toMatchObject({ state: "queued", commit: A });
  });

  it("writes a failed record with a fixed reason when GitHub refuses, and one audit line with result failed", async () => {
    gh.dispatchFails = true;
    await make().tick();
    expect(view()).toMatchObject({ state: "failed", reason: DISPATCH_FAILED });
    expect(audit()).toHaveLength(1);
    expect(audit()[0]!.result).toBe("failed");
  });

  it("an environment that is not in the list or has no workflow gives NOT_PREVIEWABLE, no send, and one audit line", async () => {
    const { environment: _gone, ...none } = cand();
    cands = [none];
    const s = make();
    await s.tick();
    now += minutes(3);
    await s.tick();
    expect(gh.dispatches).toEqual([]);
    expect(view()).toMatchObject({ state: "failed", reason: NOT_PREVIEWABLE });
    expect(audit()).toHaveLength(1);
    cands = [cand({ environment: { name: "preview", github_environment: "Preview" } })];
    now += minutes(3);
    await s.tick();
    expect(gh.dispatches).toEqual([]);
  });

  it("without a token the run gets a failed record with no commit and nothing is sent; a token later starts the preview", async () => {
    tokenRead = { state: "missing" };
    const s = make();
    await s.tick();
    expect(gh.dispatches).toEqual([]);
    expect(gh.branchCalls).toBe(0);
    expect(view()).toMatchObject({ state: "failed", reason: NO_TOKEN });
    expect(view()).not.toHaveProperty("commit");
    now += minutes(3);
    await s.tick();
    expect(audit()).toHaveLength(1);
    tokenRead = { state: "stored", value: TOKEN };
    now += minutes(3);
    await s.tick();
    expect(gh.dispatches).toHaveLength(1);
    expect(view()).toMatchObject({ state: "queued", commit: A });
  });

  it("keeps the token out of the records, the audit log, the log lines and process.env", async () => {
    const s = make();
    await s.tick();
    reader.list = [{ id: 1, sha: A, status: { state: "success", environment_url: "https://pr-12.example.invalid" } }];
    now += minutes(1);
    await s.tick();
    const all = [readFileSync(previewDeploysPath(), "utf8"), existsSync(auditPath()) ? readFileSync(auditPath(), "utf8") : "", logs.join("\n"), JSON.stringify(process.env)];
    for (const text of all) expect(text).not.toContain(TOKEN);
  });
});

describe("the import pause and shutdown", () => {
  it("starts nothing while paused, and looks again right before the send", async () => {
    paused = true;
    const s = make();
    await s.tick();
    expect(gh.branchCalls).toBe(0);
    expect(gh.dispatches).toEqual([]);
    paused = false;
    // the pause comes after the branch read
    gh.branchCalls = 0;
    const read = gh.branchCommit.bind(gh);
    gh.branchCommit = async () => {
      const sha1 = await read();
      paused = true;
      return sha1;
    };
    await s.tick();
    expect(gh.branchCalls).toBe(1);
    expect(gh.dispatches).toEqual([]);
    expect(existsSync(previewDeploysPath())).toBe(false);
  });

  it("goes on following a queued preview during a pause (a read is not a send)", async () => {
    const s = make();
    await s.tick();
    paused = true;
    reader.list = [{ id: 1, sha: A, status: { state: "success", environment_url: "https://pr-12.example.invalid" } }];
    now += minutes(1);
    await s.tick();
    expect(view()?.state).toBe("ready");
  });

  it("does nothing when the server is retired, and a stopped service starts nothing", async () => {
    off = true;
    const s = make();
    await s.tick();
    expect(gh.branchCalls).toBe(0);
    off = false;
    await s.stop();
    await s.tick();
    expect(gh.dispatches).toEqual([]);
  });

  it("stop() resolves after the sweep in progress, and that sweep starts nothing more", async () => {
    cands = [cand(), cand({ runId: "run-2", issue: 13, branch: "feature/13" })];
    const s = make();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    gh.beforeDispatch = () => undefined;
    const read = gh.branchCommit.bind(gh);
    gh.branchCommit = async () => {
      await gate;
      return read();
    };
    const running = s.tick();
    const stopped = s.stop();
    release();
    await stopped;
    await running;
    expect(gh.dispatches.length).toBeLessThanOrEqual(2);
    await s.tick();
    expect(gh.dispatches.length).toBeLessThanOrEqual(2);
  });
});

describe("following a preview", () => {
  const started = async (): Promise<PreviewEnvService> => {
    const s = make();
    await s.tick();
    now += minutes(1);
    return s;
  };

  it("becomes ready with the link of the newest successful deployment of its commit", async () => {
    const s = await started();
    reader.list = [{ id: 1, sha: A, status: { state: "success", environment_url: "https://pr-12.example.invalid" } }];
    await s.tick();
    expect(view()).toMatchObject({ state: "ready", url: "https://pr-12.example.invalid" });
  });

  it("stays queued for a success with no link; a later read with an https:// link makes it ready", async () => {
    const s = await started();
    reader.list = [{ id: 1, sha: A, status: { state: "success" } }];
    await s.tick();
    expect(view()).toMatchObject({ state: "queued" });
    expect(view()).not.toHaveProperty("url");
    reader.list = [{ id: 1, sha: A, status: { state: "success", environment_url: "https://pr-12.example.invalid" } }];
    await s.tick();
    expect(view()?.state).toBe("ready");
  });

  it("stays queued when only an older commit is deployed", async () => {
    const s = await started();
    reader.list = [{ id: 1, sha: B, status: { state: "success", environment_url: "https://old.example.invalid" } }];
    await s.tick();
    expect(view()?.state).toBe("queued");
  });

  it.each(["http://pr-12.example.invalid", "javascript:alert(1)"])("fails with NO_HTTPS for the link %s and shows none", async (url) => {
    const s = await started();
    reader.list = [{ id: 1, sha: A, status: { state: "success", environment_url: url } }];
    await s.tick();
    expect(view()).toMatchObject({ state: "failed", reason: NO_HTTPS });
    expect(view()).not.toHaveProperty("url");
  });

  it("fails with a fixed reason when the workflow run failed", async () => {
    const s = await started();
    gh.runs.set(4242, { id: 4242, status: "completed", conclusion: "failure" });
    await s.tick();
    expect(view()).toMatchObject({ state: "failed", reason: PREVIEW_FAILED });
  });

  it("is slow after 20 minutes without a link, after one last look, and is not looked at again", async () => {
    const s = await started();
    now = START + PREVIEW_MS;
    reader.calls = 0;
    await s.tick();
    expect(view()).toMatchObject({ state: "slow", reason: PREVIEW_SLOW });
    expect(reader.calls).toBe(1);
    await s.tick();
    expect(reader.calls).toBe(1);
  });

  it("is ready, not slow, when the last look after 20 minutes finds the link; and slow when the last look fails", async () => {
    const s = await started();
    reader.list = [{ id: 1, sha: A, status: { state: "success", environment_url: "https://pr-12.example.invalid" } }];
    now = START + PREVIEW_MS + 1;
    await s.tick();
    expect(view()).toMatchObject({ state: "ready", url: "https://pr-12.example.invalid" });
    cands = [cand({ runId: "run-2", issue: 13, branch: "feature/13" })];
    now += minutes(3);
    await s.tick();
    reader.deployments = async () => {
      throw new Error("down");
    };
    now += PREVIEW_MS;
    await s.tick();
    expect(previewOf(REPO, 13)?.state).toBe("slow");
  });

  it("reads every queued preview in turn, also when there are more than a check can read", async () => {
    cands = Array.from({ length: 35 }, (_, i) => cand({ runId: `run-${i}`, issue: 100 + i, branch: `feature/${100 + i}` }));
    const s = make();
    for (let i = 0; i < 4; i++) {
      await s.tick();
      now += minutes(3);
    }
    expect(gh.dispatches).toHaveLength(35);
    cands = [];
    reader.seen = [];
    await s.tick();
    expect(new Set(reader.seen).size).toBe(FOLLOW_PER_TICK);
    await s.tick();
    expect(new Set(reader.seen).size).toBe(35);
  });

  it("a read that fails is tried again at the next check", async () => {
    const s = await started();
    reader.deployments = async () => {
      throw new Error("down");
    };
    await s.tick();
    expect(view()?.state).toBe("queued");
  });

  describe("when the deployments cannot be read (#1914)", () => {
    const down = (): void => {
      reader.deployments = async () => {
        throw new Error("down");
      };
    };

    it("still finds out that the workflow run failed", async () => {
      const s = await started();
      down();
      gh.runs.set(4242, { id: 4242, status: "completed", conclusion: "failure" });
      await s.tick();
      expect(view()).toMatchObject({ state: "failed", reason: PREVIEW_FAILED });
    });

    it("calls a failed run failed, not slow, at the last look after 20 minutes", async () => {
      const s = await started();
      down();
      gh.runs.set(4242, { id: 4242, status: "completed", conclusion: "failure" });
      now = START + PREVIEW_MS;
      await s.tick();
      expect(view()).toMatchObject({ state: "failed", reason: PREVIEW_FAILED });
    });

    it("stays queued, with no reason, while the run is in progress or cannot be read", async () => {
      const s = await started();
      down();
      gh.runs.set(4242, { id: 4242, status: "in_progress" });
      await s.tick();
      expect(view()?.state).toBe("queued");
      gh.runs.delete(4242); // the run read throws
      await s.tick();
      expect(view()?.state).toBe("queued");
      expect(view()).not.toHaveProperty("reason");
    });
  });
});

describe("a start that was cut off, and the load", () => {
  it("a leftover starting record becomes failed INTERRUPTED with one audit line, once", async () => {
    const id = randomUUID();
    const r: PreviewRecord = {
      id, issue: 12, runId: "run-1", environment: "preview", githubEnvironment: "preview-12", workflow: "preview.yml", branch: "feature/12", commit: A,
      by: USER, startedAt: new Date(START).toISOString(), checkedAt: new Date(START).toISOString(), state: "starting",
    };
    writeFileSync(previewDeploysPath(), JSON.stringify({ version: 1, repos: { [REPO]: { "12": { commits: [r] } } } }));
    cands = [];
    const s = make();
    await s.tick();
    await s.tick();
    expect(view()).toMatchObject({ state: "failed", reason: INTERRUPTED });
    expect(audit().filter((l) => l.detail.includes(id))).toHaveLength(1);
    expect(gh.dispatches).toEqual([]);
  });

  it("handles at most 10 runs a check, 3 at a time, and the others on the next check", async () => {
    cands = Array.from({ length: 15 }, (_, i) => cand({ runId: `run-${i}`, issue: 100 + i, branch: `feature/${100 + i}` }));
    let live = 0;
    let most = 0;
    gh.branchCommit = async () => {
      live++;
      most = Math.max(most, live);
      await new Promise<void>((r) => setImmediate(r));
      live--;
      return A;
    };
    const s = make();
    await s.tick();
    expect(gh.dispatches).toHaveLength(MAX_PER_TICK);
    expect(most).toBeLessThanOrEqual(MAX_CONCURRENT);
    await s.tick();
    expect(gh.dispatches).toHaveLength(15);
  });

  it("one run that fails does not stop the others", async () => {
    cands = [cand({ runId: "run-1" }), cand({ runId: "run-2", issue: 13, branch: "feature/13" })];
    const read = gh.branchCommit.bind(gh);
    let n = 0;
    gh.branchCommit = async () => {
      if (n++ === 0) throw new GitHubFailed("unclear");
      return read();
    };
    await make().tick();
    expect(gh.dispatches).toHaveLength(1);
  });

  it("a slow candidate does not delay the 20-minute check of an open preview", async () => {
    const s = make();
    await s.tick();
    now = START + PREVIEW_MS + 1;
    let release: (sha1: string) => void = () => undefined;
    gh.branchCommit = () => new Promise<string>((r) => (release = r)); // answers only when the test says so
    cands = [cand({ runId: "run-9", issue: 99, branch: "feature/99" })];
    const running = s.tick();
    // the deadline work ran before the start that waits
    await new Promise<void>((r) => setImmediate(r));
    expect(view()?.state).toBe("slow");
    release(A);
    await running;
  });
});
