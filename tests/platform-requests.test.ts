// The live request folder of a shell step on a plugin code platform (#1876): the step's environment, its grant, and the channel
// loop. Unit tests with a stub broker; the real broker and the real sandboxes are covered elsewhere.
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { disposeCodePlatforms, readCodePlatform, supplyCodePlatform } from "../src/code-platforms/contract.js";
import type { Engine, Scope } from "../src/engine/execute.js";
import {
  MAX_PLATFORM_REQUEST_BYTES, MAX_PLATFORM_REQUESTS, platformStepEnv, shellPlatformGrant, startPlatformChannel, type PlatformChannel,
} from "../src/engine/platform-requests.js";
import type { BrokerContext, BrokerResult, RepoGrant } from "../src/engine/repo-broker.js";
import { fakeCodePlatform } from "./fixtures/fake-code-platform.js";

let root: string;
let n = 0;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "platform-requests-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const config = (repositories: Record<string, string> = { "acme/app": "fake" }) => ConfigSchema.parse({ protected_branches: [], code_platform: { repositories } });
const runDirOf = () => {
  const dir = join(root, `run${++n}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const engineOf = (runDir: string, over: Record<string, unknown> = {}, signal?: AbortSignal) =>
  ({ config: config(), summary: { runDir, workspace: undefined }, container: undefined, signal, log: () => undefined, toolProfile: undefined, ...over }) as unknown as Engine;
const scopeOf = (repo = "acme/app") => ({ ctx: { vars: { github_repo: repo } } }) as unknown as Scope;
const supplyFake = () => {
  const read = readCodePlatform(fakeCodePlatform().platform);
  if (!("platform" in read)) throw new Error(read.problem);
  expect(supplyCodePlatform({ owner: "test", plugin: "p", platform: read.platform, report: () => undefined })).toBe("ok");
};
afterEach(() => disposeCodePlatforms("test"));

describe("the environment of a shell step", () => {
  it("gives a plugin platform's step with repo_access a request folder of its own, made fresh in a fresh run", () => {
    supplyFake();
    const runDir = runDirOf();
    const a = platformStepEnv(engineOf(runDir), scopeOf(), { id: "a", repo_access: true }, { contained: false });
    const b = platformStepEnv(engineOf(runDir), scopeOf(), { id: "a", repo_access: true }, { contained: false });
    expect(a.env.FACTORY_CODE_PLATFORM).toBe("fake");
    expect(a.own).toMatch(/platform-requests[\\/][0-9a-f]{16}$/);
    expect(a.env.FACTORY_PLATFORM_REQUESTS).toBe(a.own);
    expect(lstatSync(a.own!).isDirectory()).toBe(true);
    // the same step name twice gets two folders: two valid names can never share one
    expect(b.own).not.toBe(a.own);
  });

  it("gives only the platform's name to a step that has no channel", () => {
    supplyFake();
    const runDir = runDirOf();
    const only = (e: ReturnType<typeof platformStepEnv>) => {
      expect(e.own).toBeUndefined();
      expect(e.refuse).toBeUndefined();
      expect(e.env.FACTORY_PLATFORM_REQUESTS).toBeUndefined();
      expect(e.env.FACTORY_CODE_PLATFORM).toBe("fake");
    };
    only(platformStepEnv(engineOf(runDir), scopeOf(), { id: "a", repo_access: true }, { contained: true }));
    only(platformStepEnv(engineOf(runDir, { container: {} }), scopeOf(), { id: "a", repo_access: true }, { contained: false }));
    only(platformStepEnv(engineOf(runDir), scopeOf(), { id: "a" }, { contained: false }));
    expect(existsSync(join(runDir, "platform-requests"))).toBe(false);
  });

  it("removes both names on a GitHub repository", () => {
    supplyFake();
    const e = platformStepEnv(engineOf(runDirOf()), scopeOf("acme/other"), { id: "a", repo_access: true }, { contained: false });
    expect(e).toMatchObject({ env: { FACTORY_CODE_PLATFORM: undefined, FACTORY_PLATFORM_REQUESTS: undefined } });
    expect(e.own).toBeUndefined();
  });

  it("refuses a step with repo_access on a platform no plugin supplies, and only that", () => {
    const refused = platformStepEnv(engineOf(runDirOf()), scopeOf(), { id: "a", repo_access: true }, { contained: false });
    expect(refused.refuse).toContain("not supplied by a loaded plugin");
    expect(platformStepEnv(engineOf(runDirOf()), scopeOf(), { id: "a" }, { contained: false }).refuse).toBeUndefined();
  });

  it("takes the platform of the repository the step's variables name, as a sub-flow may change it", () => {
    supplyFake();
    const engine = engineOf(runDirOf(), { config: config({ "acme/sub": "fake", "acme/gone": "nowhere" }) });
    expect(platformStepEnv(engine, scopeOf("acme/sub"), { id: "a", repo_access: true }, { contained: false }).own).toBeDefined();
    expect(platformStepEnv(engine, scopeOf("acme/gone"), { id: "a", repo_access: true }, { contained: false }).refuse).toBeDefined();
    expect(platformStepEnv(engine, scopeOf("acme/app"), { id: "a", repo_access: true }, { contained: false }).env.FACTORY_CODE_PLATFORM).toBeUndefined();
  });

  it("throws when the parent is a link", () => {
    supplyFake();
    const runDir = runDirOf();
    const elsewhere = mkdtempSync(join(root, "elsewhere-"));
    symlinkSync(elsewhere, join(runDir, "platform-requests"));
    expect(() => platformStepEnv(engineOf(runDir), scopeOf(), { id: "a", repo_access: true }, { contained: false })).toThrow();
  });
});

describe("the grant of a shell step's requests", () => {
  const declared = (over: Partial<RepoGrant> = {}) => ({
    version: 1,
    profile: { id: "mine", version: "1" },
    grants: [{ kind: "github", operations: ["pull-request.write", "pull-request.merge"], targets: ["acme/app"], dataClassification: "internal", credential: "machine", timeoutMs: null, maxConcurrent: null, outputCapBytes: null, approval: "none", ...over }],
  });
  it("is a machine grant for the run's repository when the run declares no profile", () => {
    const g = shellPlatformGrant({ toolProfile: undefined }, "merge", "acme/app");
    expect(g).toMatchObject({ kind: "github", credential: "machine", targets: ["acme/app"] });
    expect(g?.operations).toEqual(["pull-request.write", "pull-request.merge"]);
  });
  it("is the declared profile's grant, with its credential ceiling and approval, or none", () => {
    expect(shellPlatformGrant({ toolProfile: declared({ credential: "repository" }) }, "pull-request", "acme/app")).toMatchObject({ credential: "repository" });
    expect(shellPlatformGrant({ toolProfile: declared({ approval: "required" }) }, "merge", "acme/app")).toMatchObject({ approval: "required" });
    expect(shellPlatformGrant({ toolProfile: declared({ operations: ["pull-request.write"] }) }, "merge", "acme/app")).toBeUndefined();
  });
});

describe("the channel", () => {
  let stoppable: PlatformChannel[] = [];
  afterEach(async () => {
    for (const c of stoppable) await c.stop();
    stoppable = [];
  });
  const ID = (i: number) => i.toString(16).padStart(16, "0");

  function start(over: { engine?: Engine; broker?: (ctx: BrokerContext, req: unknown, grant: RepoGrant | undefined) => Promise<BrokerResult>; stopMs?: number; stepTimeoutMs?: number; query?: (req: unknown) => Promise<{ outcome: "done" | "failed" | "refused"; output: string }> } = {}) {
    supplyFake();
    const runDir = runDirOf();
    const engine = over.engine ?? engineOf(runDir);
    const env = platformStepEnv(engine, scopeOf(), { id: "a", repo_access: true }, { contained: false });
    const own = env.own!;
    const calls: { ctx: BrokerContext; req: unknown; grant: RepoGrant | undefined }[] = [];
    const queries: unknown[] = [];
    const queryContexts: { stepEndsAt?: number }[] = [];
    const broker = over.broker ?? (async () => ({ outcome: "done", output: "ok" }) as BrokerResult);
    const prepare = () => {
      const channel = startPlatformChannel({
        engine, scope: scopeOf(), identity: { id: "a", visit: 1 } as never, logFile: join(runDir, "a.log"), own, pollMs: 5, stopMs: over.stopMs ?? 2000, ...(over.stepTimeoutMs !== undefined ? { stepTimeoutMs: over.stepTimeoutMs } : {}),
        broker: (async (ctx: BrokerContext, req: unknown, grant: RepoGrant | undefined) => {
          calls.push({ ctx, req, grant });
          return broker(ctx, req, grant);
        }) as never,
        query: (async (ctx: { stepEndsAt?: number }, req: unknown) => {
          queryContexts.push(ctx);
          queries.push(req);
          return (over.query ?? (async () => ({ outcome: "done", output: "queried" })))(req);
        }) as never,
      });
      stoppable.push(channel);
      return channel;
    };
    return { own, calls, queries, queryContexts, runDir, prepare };
  }
  const put = (own: string, i: number, body: unknown) => writeFileSync(join(own, `${ID(i)}.req.json`), typeof body === "string" ? body : JSON.stringify(body));
  const answerOf = async (own: string, i: number) => {
    const file = join(own, `${ID(i)}.res.json`);
    await vi.waitFor(() => expect(existsSync(file)).toBe(true));
    return JSON.parse(readFileSync(file, "utf8")) as { outcome: string; output: string };
  };
  const OPEN = { op: "pull-request", head: "feat/x", base: "main", title: "T" };

  it("passes a request to the broker with the grant and the channel's signal, and writes the answer", async () => {
    const t = start({ broker: async () => ({ outcome: "done", output: "https://code.example/1" }) });
    const channel = t.prepare();
    put(t.own, 1, OPEN);
    expect(await answerOf(t.own, 1)).toEqual({ outcome: "done", output: "https://code.example/1" });
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]!.req).toEqual(OPEN);
    expect(t.calls[0]!.grant).toMatchObject({ kind: "github", credential: "machine" });
    expect(t.calls[0]!.ctx.signal).toBeInstanceOf(AbortSignal);
    // the request file is gone, and stop leaves no problem
    expect(existsSync(join(t.own, `${ID(1)}.req.json`))).toBe(false);
    expect(await channel.stop()).toBeUndefined();
  });

  it("sends the query operations to the query handler and every other operation to the broker (#1968)", async () => {
    const t = start();
    t.prepare();
    const sent = [{ op: "checks", ref: "feat/x" }, { op: "reviews", id: 1 }, { op: "comment", id: 1, body: "x" }, { op: "ci-last", commit: "a".repeat(40) }, { op: "edit", id: 1, title: "T", body: "" }];
    for (const [i, req] of sent.entries()) {
      put(t.own, i + 1, req);
      expect(await answerOf(t.own, i + 1)).toEqual({ outcome: "done", output: "queried" });
    }
    expect(t.queries).toEqual(sent);
    expect(t.calls).toHaveLength(0);
    put(t.own, 9, OPEN);
    await answerOf(t.own, 9);
    expect(t.calls).toHaveLength(1);
    expect(t.queries).toHaveLength(5);
  });

  it("gives the query handler the end of the step's time limit, and none for a step with no limit (#1891)", async () => {
    const limited = start({ stepTimeoutMs: 120_000 });
    const before = performance.now();
    limited.prepare();
    const after = performance.now();
    put(limited.own, 1, { op: "checks", ref: "feat/x" });
    await answerOf(limited.own, 1);
    const ends = limited.queryContexts[0]?.stepEndsAt;
    expect(ends).toBeGreaterThanOrEqual(before + 120_000);
    expect(ends).toBeLessThanOrEqual(after + 120_000);
  });

  it("gives the query handler no end of the step when the step has no time limit (#1891)", async () => {
    const open = start();
    open.prepare();
    put(open.own, 1, { op: "checks", ref: "feat/x" });
    await answerOf(open.own, 1);
    expect(open.queryContexts[0]).toBeDefined();
    expect(open.queryContexts[0]?.stepEndsAt).toBeUndefined();
  });

  it("answers failed when the query handler throws", async () => {
    const t = start({ query: async () => Promise.reject(new Error("boom")) });
    t.prepare();
    put(t.own, 1, { op: "checks", ref: "feat/x" });
    expect(await answerOf(t.own, 1)).toEqual({ outcome: "failed", output: "the operation could not run" });
  });

  it("gives a request that is not a pull request or a merge no grant", async () => {
    const t = start();
    t.prepare();
    put(t.own, 1, { op: "push", branch: "feat/x" });
    await answerOf(t.own, 1);
    expect(t.calls[0]!.grant).toBeUndefined();
  });

  it("does not follow a link, read a folder or read an oversize file, and answers refused", async () => {
    const t = start();
    const outside = join(t.runDir, "secret.json");
    writeFileSync(outside, JSON.stringify(OPEN));
    symlinkSync(outside, join(t.own, `${ID(1)}.req.json`));
    mkdirSync(join(t.own, `${ID(2)}.req.json`));
    writeFileSync(join(t.own, `${ID(3)}.req.json`), Buffer.alloc(MAX_PLATFORM_REQUEST_BYTES + 1, 0x20));
    t.prepare();
    for (const i of [1, 2, 3]) expect((await answerOf(t.own, i)).outcome).toBe("refused");
    expect(t.calls).toHaveLength(0);
    expect(existsSync(outside)).toBe(true);
  });

  it("answers the request after the twentieth as too many, with no broker call", async () => {
    const t = start();
    for (let i = 1; i <= MAX_PLATFORM_REQUESTS + 1; i++) put(t.own, i, OPEN);
    t.prepare();
    const last = await answerOf(t.own, MAX_PLATFORM_REQUESTS + 1);
    expect(last.outcome).toBe("refused");
    expect(last.output).toContain("too many");
    expect(t.calls).toHaveLength(MAX_PLATFORM_REQUESTS);
  });

  it("stops the channel at the first request over the limit, so fresh ids after it are never taken", async () => {
    const lines: string[] = [];
    const t = start({ engine: engineOf(runDirOf(), { log: (l: string) => lines.push(l) }) });
    for (let i = 1; i <= MAX_PLATFORM_REQUESTS + 1; i++) put(t.own, i, OPEN);
    const channel = t.prepare();
    await answerOf(t.own, MAX_PLATFORM_REQUESTS + 1);
    await vi.waitFor(() => expect(lines.join("\n")).toContain("channel was stopped"));
    // stop() returns only after the loop has ended: a later request, however fresh its id, is not taken
    expect(await channel.stop()).toContain("more than 20 requests");
    mkdirSync(t.own, { recursive: true });
    put(t.own, 100, OPEN);
    expect(t.calls).toHaveLength(MAX_PLATFORM_REQUESTS);
    expect(existsSync(join(t.own, `${ID(100)}.res.json`))).toBe(false);
  });

  it("reports a folder with more than 200 entries as a problem", async () => {
    const t = start();
    for (let i = 0; i < 201; i++) writeFileSync(join(t.own, `junk${i}`), "");
    const channel = t.prepare();
    await vi.waitFor(async () => expect(await channel.stop()).toContain("more than 200"));
  });

  it("writes no answer outside the folder when it is replaced during a call, and reports a problem", async () => {
    let release!: () => void;
    const lines: string[] = [];
    const t = start({ engine: engineOf(runDirOf(), { log: (l: string) => lines.push(l) }), broker: () => new Promise<BrokerResult>((r) => (release = () => r({ outcome: "done", output: "x" }))) });
    const channel = t.prepare();
    put(t.own, 1, OPEN);
    await vi.waitFor(() => expect(t.calls).toHaveLength(1));
    const target = mkdtempSync(join(root, "target-"));
    renameSync(t.own, `${t.own}.old`);
    symlinkSync(target, t.own);
    release();
    await vi.waitFor(() => expect(lines.join("\n")).toContain("replaced"));
    expect(await channel.stop()).toContain("replaced");
    expect(existsSync(join(target, `${ID(1)}.res.json`))).toBe(false);
    expect(basename(target)).toContain("target-");
  });

  it("cancels a pending call when stopped, and takes no request after", async () => {
    let seen: AbortSignal | undefined;
    const t = start({
      broker: (ctx) => {
        seen = ctx.signal;
        return new Promise<BrokerResult>((resolve) => ctx.signal?.addEventListener("abort", () => resolve({ outcome: "failed", output: "cancelled" })));
      },
    });
    const channel = t.prepare();
    put(t.own, 1, OPEN);
    await vi.waitFor(() => expect(t.calls).toHaveLength(1));
    const began = Date.now();
    expect(await channel.stop()).toBeUndefined();
    expect(seen?.aborted).toBe(true);
    expect(Date.now() - began).toBeLessThan(2000);
    // stop returns only once the loop has ended, so a request written after it is never taken
    mkdirSync(t.own, { recursive: true });
    put(t.own, 2, OPEN);
    expect(t.calls).toHaveLength(1);
  });

  it("stops within its bound even when the broker never answers", async () => {
    const t = start({ stopMs: 50, broker: () => new Promise<BrokerResult>(() => undefined) });
    const channel = t.prepare();
    put(t.own, 1, OPEN);
    await vi.waitFor(() => expect(t.calls).toHaveLength(1));
    expect(await channel.stop()).toContain("did not stop in time");
  });

  it("reports a folder it cannot remove as a problem and does not throw, so the step's cleanup goes on", async () => {
    // root removes anything, so there is nothing to test as root
    if (process.getuid?.() === 0) return;
    const t = start();
    const channel = t.prepare();
    const stuck = join(t.own, "stuck");
    mkdirSync(stuck);
    writeFileSync(join(stuck, "x"), "");
    chmodSync(stuck, 0o000);
    try {
      expect(await channel.stop()).toContain("could not be removed");
    } finally {
      chmodSync(stuck, 0o700);
    }
  });

  it("aborts the channel's signal when the run is cancelled", async () => {
    const ac = new AbortController();
    const t = start({ engine: engineOf(runDirOf(), {}, ac.signal) });
    const channel = t.prepare();
    ac.abort();
    expect(await channel.stop()).toBeUndefined();
  });
});
