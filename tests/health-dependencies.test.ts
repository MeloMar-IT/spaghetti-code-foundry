import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import type { ContainerResponse } from "../src/containers/requests.js";
import { GB } from "../src/disk.js";
import { parseFlow } from "../src/flow/load.js";
import {
  containersDownReason, DependencyHealth, dependencyReport, diskState, serverDependencyChecks,
  type DependencyChecks, type DependencyId,
} from "../src/health/dependencies.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { codexSignInState, type ProbeResult } from "../src/setup-check.js";

const UP: ContainerResponse = { ok: true, state: "absent" };
const unreachable = () => Promise.reject(new Error("Cannot reach the container service: connect ENOENT /x"));
const probed = (code: number | null, out = "", missing = false): ProbeResult => ({ code, out, missing });

const checks = (over: Partial<DependencyChecks> = {}): DependencyChecks => ({
  containersOn: () => true,
  askContainers: async () => UP,
  claudeSignIn: async () => "ok",
  codexSignIn: async () => "ok",
  ghSignIn: async () => probed(0),
  disk: () => ({ state: "ok", reason: "there is enough free space" }),
  platform: "darwin",
  ...over,
});
const find = async (c: DependencyChecks, id: DependencyId) => (await dependencyReport(c)).entries.find((e) => e.id === id);

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe("dependencyReport", () => {
  it("has no container or Docker entry while run containers are off", async () => {
    let asked = 0;
    const r = await dependencyReport(checks({ containersOn: () => false, askContainers: async () => (asked++, UP) }));
    expect(r.entries.map((e) => e.id)).toEqual(["claude-sign-in", "codex-sign-in", "gh-sign-in", "disk"]);
    expect(asked).toBe(0);
  });

  it("says the service is down and Docker unknown when the service cannot be reached", async () => {
    const r = await dependencyReport(checks({ askContainers: unreachable }));
    const [service, docker] = r.entries;
    expect(service).toMatchObject({ id: "container-service", state: "down", fix: "scf containers install" });
    expect(service!.reason).toContain("is not running");
    expect(docker).toMatchObject({ id: "docker", state: "unknown" });
    expect(containersDownReason(r.entries)).toBe(service!.reason);
  });

  it("reads Docker from the answer of the service", async () => {
    const answers = (response: ContainerResponse, platform: NodeJS.Platform = "darwin") => checks({ askContainers: async () => response, platform });
    const failed: ContainerResponse = { ok: false, error: "docker failed: Cannot connect to the Docker daemon" };
    expect((await dependencyReport(answers(UP))).entries.slice(0, 2).map((e) => e.state)).toEqual(["ok", "ok"]);
    expect(containersDownReason((await dependencyReport(answers(UP))).entries)).toBeUndefined();
    expect(await find(answers(failed), "container-service")).toMatchObject({ state: "ok" });
    expect(await find(answers(failed), "docker")).toMatchObject({ state: "down", fix: "open -a Docker" });
    expect(await find(answers(failed, "linux"), "docker")).toMatchObject({ state: "down", fix: "sudo systemctl start docker" });
    expect((await find(answers(failed, "win32"), "docker"))!.fix).toBeUndefined();
    expect(await find(answers({ ok: false, error: "something else" }), "docker")).toMatchObject({ state: "unknown" });
  });

  it("gives each sign-in its state and fix", async () => {
    const out = checks({ claudeSignIn: async () => "signed-out", codexSignIn: async () => "signed-out" });
    expect((await find(out, "claude-sign-in"))!.fix).toContain("scf auth set-token");
    expect(await find(out, "codex-sign-in")).toMatchObject({ state: "down", fix: "codex login" });
    expect(await find(checks(), "claude-sign-in")).toMatchObject({ state: "ok" });
    expect(await find(checks({ claudeSignIn: async () => "unknown" }), "claude-sign-in")).toMatchObject({ state: "unknown" });
    const gh = (r: ProbeResult) => find(checks({ ghSignIn: async () => r }), "gh-sign-in");
    expect(await gh(probed(0))).toMatchObject({ state: "ok" });
    expect(await gh(probed(1))).toMatchObject({ state: "down", fix: "gh auth login" });
    expect(await gh(probed(null, "", true))).toMatchObject({ state: "down", reason: "gh is not on this computer" });
    expect(await gh(probed(null))).toMatchObject({ state: "unknown" });
  });

  it("tells a low disk, a full enough one and one that was not read apart", async () => {
    const free = (bytes: number) => () => ({ freeBytes: bytes, totalBytes: 100 * GB });
    expect(diskState(free(GB), "/d", 3)).toMatchObject({ state: "down" });
    expect(diskState(free(10 * GB), "/d", 3)).toMatchObject({ state: "ok" });
    expect(diskState(() => undefined, "/d", 3)).toMatchObject({ state: "unknown" });
    expect(diskState(undefined, "/d", 3)).toMatchObject({ state: "unknown" });
    expect(diskState(free(GB), "/d", 0)).toMatchObject({ state: "unknown" });
    expect(await find(checks({ disk: () => diskState(free(GB), "/d", 3) }), "disk")).toMatchObject({ state: "down" });
    expect(await find(checks({ disk: undefined }), "disk")).toMatchObject({ state: "unknown" });
  });

  it("makes a check that throws unknown and still resolves", async () => {
    const boom = async (): Promise<never> => {
      throw new Error("boom");
    };
    const r = await dependencyReport(checks({ claudeSignIn: boom, codexSignIn: boom, ghSignIn: boom, disk: () => { throw new Error("boom"); } }));
    expect(r.entries.slice(2).map((e) => e.state)).toEqual(["unknown", "unknown", "unknown", "unknown"]);
  });
});

describe("DependencyHealth", () => {
  it("asks the service once for two refreshes at the same time", async () => {
    let asked = 0;
    const h = new DependencyHealth({ checks: checks({ askContainers: async () => (asked++, UP) }) });
    await Promise.all([h.refresh(), h.refresh(), h.refreshContainers()]);
    expect(asked).toBe(1);
  });

  it("tells a change of the hold reason once, and logs a down entry once", async () => {
    let up = true;
    const changes: (string | undefined)[] = [];
    const lines: string[] = [];
    const h = new DependencyHealth({
      checks: checks({ askContainers: () => (up ? Promise.resolve(UP) : unreachable()) }),
      onChange: (why) => changes.push(why),
      log: (l) => lines.push(l),
    });
    await h.refreshContainers();
    up = false;
    await h.refreshContainers();
    await h.refreshContainers();
    expect(h.containersDown()).toContain("is not running");
    expect(h.dockerDown()).toBe(false);
    up = true;
    await h.refreshContainers();
    expect(changes).toHaveLength(2);
    expect(changes[1]).toBeUndefined();
    expect(lines.filter((l) => l.startsWith("✘"))).toHaveLength(1);
    expect(lines.filter((l) => l.startsWith("✔"))).toHaveLength(1);
  });

  it("sets and lifts the hold when the log throws", async () => {
    let up = false;
    const changes: (string | undefined)[] = [];
    const h = new DependencyHealth({
      checks: checks({ askContainers: () => (up ? Promise.resolve(UP) : unreachable()) }),
      onChange: (why) => changes.push(why),
      log: () => {
        throw new Error("the log is broken");
      },
    });
    await h.refresh();
    expect(h.containersDown()).toContain("is not running");
    up = true;
    await h.refresh();
    expect(h.containersDown()).toBeUndefined();
    expect(changes).toHaveLength(2);
  });

  it("holds nothing once run containers are off, and does not start the CLI probes for a container check", async () => {
    let on = true;
    let cli = 0;
    const h = new DependencyHealth({ checks: checks({ containersOn: () => on, askContainers: unreachable, claudeSignIn: async () => (cli++, "ok") }) });
    await h.refreshContainers();
    expect(h.containersDown()).toBeDefined();
    expect(cli).toBe(0);
    on = false;
    expect(h.containersDown()).toBeUndefined();
    expect(h.containersStale()).toBe(false);
  });

  it("says the containers are up only when both the service and Docker answered well", async () => {
    let on = true;
    let answer = () => unreachable() as Promise<ContainerResponse>;
    const h = new DependencyHealth({ checks: checks({ containersOn: () => on, askContainers: () => answer() }) });
    const ask = async () => (await h.refreshContainers(), h.containersUp());
    expect(h.containersUp()).toBe(false);
    expect(await ask()).toBe(false);
    answer = async () => ({ ok: false, error: "something unexpected" });
    expect(await ask()).toBe(false);
    answer = async () => ({ ok: false, error: "docker failed: no daemon" });
    expect(await ask()).toBe(false);
    answer = async () => UP;
    expect(await ask()).toBe(true);
    on = false;
    expect(h.containersUp()).toBe(false);
  });

  it("is stale before the first answer and after the cache lifetime", async () => {
    let time = 1000;
    let on = false;
    const h = new DependencyHealth({ checks: checks({ containersOn: () => on, now: () => new Date(time) }), cacheMs: 50 });
    await h.refreshContainers();
    on = true; // switched on in the settings: nothing is known yet
    expect(h.containersStale()).toBe(true);
    await h.refreshContainers();
    expect(h.containersStale()).toBe(false);
    time += 50;
    expect(h.containersStale()).toBe(true);
  });

  it.each(["the CLI probes first", "the container check first"])("keeps the newest container answer when a full report ends with %s", async (order) => {
    const cli = deferred<ProbeResult>();
    let up = false;
    const h = new DependencyHealth({ checks: checks({ askContainers: () => (up ? Promise.resolve(UP) : unreachable()), ghSignIn: () => cli.promise }) });
    const full = h.refresh(); // sees the service down
    if (order === "the CLI probes first") {
      cli.resolve(probed(0));
      await full;
      up = true;
      await h.refreshContainers();
    } else {
      await h.refreshContainers(); // joins the request that is out
      up = true;
      await h.refreshContainers(); // a newer one, while the report still waits for gh
      cli.resolve(probed(0));
      expect((await full).entries[0]!.state).toBe("ok");
    }
    expect(h.containersDown()).toBeUndefined();
    expect(h.last()!.entries[0]!.state).toBe("ok");
  });
});

describe("the queue with the cached health", () => {
  it("makes a new run wait when the service stopped after a healthy start, without a failed run", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "factory-health-queue-"));
    mkdirSync(join(tmp, "runs"));
    let up = true;
    let time = 0;
    const h = new DependencyHealth({ checks: checks({ askContainers: () => (up ? Promise.resolve(UP) : unreachable()), now: () => new Date(time) }) });
    await h.refreshContainers();
    let checked = () => {};
    const s = new Scheduler({
      runsDir: join(tmp, "runs"),
      config: () => ConfigSchema.parse({}),
      onProblem: () => {},
      containerService: { down: () => h.containersDown(), stale: () => h.containersStale(), recheck: () => h.refreshContainers().then(() => checked()) },
    });
    const started: string[] = [];
    (s as unknown as { start: (q: { source?: string }) => void }).start = (q) => void started.push(q.source!);
    try {
      up = false;
      time += 60_000;
      const asked = new Promise<void>((r) => (checked = r));
      const flow = parseFlow('name: plain\nworkspace: empty\nsteps:\n  - {id: a, type: shell, run: "true"}\n');
      const id = s.submit({ kind: "run", flow, task: "t", repo: tmp, vars: {} }, { source: "ui" });
      expect(started).toEqual([]);
      await asked;
      await new Promise<void>((r) => setImmediate(r));
      expect(started).toEqual([]);
      expect(s.queue().pending.find((p) => p.runId === id)?.limit).toBe("containers");
    } finally {
      s.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("the real checks", () => {
  it("reads the codex login state", async () => {
    const state = (r: ProbeResult) => codexSignInState({ probe: async () => r, codexBin: "codex" });
    expect(await state(probed(0, "Logged in"))).toBe("ok");
    expect(await state(probed(0, "Not logged in"))).toBe("signed-out");
    expect(await state(probed(null))).toBe("unknown");
    expect(await state(probed(null, "", true))).toBe("unknown");
  });

  it("starts no program when tests turn it off, and reports a bad address as a failed request", async () => {
    const c = serverDependencyChecks({ home: "/nowhere", env: { SCF_CONTAINERS_URL: "nope", FACTORY_NO_DEPENDENCY_PROBE: "1" }, containersOn: () => true });
    await expect(c.askContainers()).rejects.toThrow("tcp://host:port");
    expect([c.claudeSignIn, c.codexSignIn, c.ghSignIn]).toEqual([undefined, undefined, undefined]);
  });

  it("asks gh for its sign-in", async () => {
    const calls: string[] = [];
    const c = serverDependencyChecks({ home: "/nowhere", env: {}, containersOn: () => false, probe: async (cmd, args) => (calls.push(`${cmd} ${args.join(" ")}`), probed(0)) });
    await c.ghSignIn!();
    expect(calls).toEqual(["gh auth status"]);
  });
});
