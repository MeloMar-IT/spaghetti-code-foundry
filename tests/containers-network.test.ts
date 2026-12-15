// The run network and its proxy (#1468) in the container service: the start order, readiness, ownership of what is removed, cleanup.
// The docker calls are in memory (tests/containers-helpers.ts); no process, no network.
import { rmSync } from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INSTALL, NAME, fullId, harness, makeRoot, type Harness, type Net } from "./containers-helpers.js";
import { containerName } from "../src/containers/names.js";
import { waitForProxy } from "../src/containers/network.js";

const root = makeRoot();
afterAll(() => rmSync(root, { recursive: true, force: true }));

const PROXY = `${NAME}-proxy`;
/** The full id of the box with this name now (the service acts on ids). */
const idOf = (h: Harness, name: string): string => fullId(h.mem.boxes.get(name)?.id ?? "");
const EGRESS_NET = `scf-${INSTALL.slice(0, 12)}.egress`;
const make = (over = {}): Harness => harness(root, { proxyReadyMs: 20, proxyPollMs: 1, ...over });
const runNet = (over: Partial<Net> = {}): Net => ({
  internal: true,
  driver: "bridge",
  labels: { "scf.install": INSTALL, "scf.run": "r1", "scf.role": "run" },
  options: { "com.docker.network.bridge.inhibit_ipv4": "true" },
  ...over,
});
/** What a call is, in one word: `network create:<name>` for the network calls that make something. */
const word = (c: string[]): string => (c[0] === "network" && c[1] === "create" ? `network create:${c.at(-1)}` : c[0] === "network" ? `network ${c[1]}` : (c[0] ?? ""));
const nothingLeft = (h: Harness): void => {
  expect([...h.mem.boxes.keys()]).toEqual([]);
  expect([...h.mem.networks.keys()].filter((n) => n !== EGRESS_NET)).toEqual([]);
};

describe("the start order", () => {
  it("makes the egress network, the run network, the proxy, waits for it, and only then runs the container on the run network", async () => {
    const h = make();
    expect(await h.req({ op: "start", runId: "r1", hosts: ["github.com", "api.anthropic.com:443"] })).toEqual({ ok: true, state: "running" });
    const order = h.mem.calls.map(word).filter((w) => ["network create:" + EGRESS_NET, "network create:" + NAME, "create", "network connect", "start", "logs", "run"].includes(w));
    expect(order).toEqual([`network create:${EGRESS_NET}`, `network create:${NAME}`, "create", "network connect", "start", "logs", "run"]);
    const run = h.mem.calls.find((c) => c[0] === "run")!;
    expect(run[run.indexOf("--network") + 1]).toBe(NAME);
    expect(run.filter((a) => a === "--network")).toHaveLength(1);
    expect(h.mem.calls.find((c) => c[0] === "network" && c[1] === "connect")).toEqual(["network", "connect", EGRESS_NET, PROXY]);
    expect(h.mem.networks.get(NAME)).toMatchObject({ internal: true, driver: "bridge" });
    expect(h.mem.networks.get(EGRESS_NET)).toMatchObject({ internal: false });
    expect(h.mem.boxes.get(PROXY)?.status).toBe("running");
  });

  it("ends the proxy's list with the hosts of the request, and logs a start without hosts", async () => {
    const h = make();
    await h.req({ op: "start", runId: "r1", hosts: ["github.com", "*.example.org:8443"] });
    const create = h.mem.calls.find((c) => c[0] === "create")!;
    expect(create.slice(-4)).toEqual(["serve", "3128", "github.com", "*.example.org:8443"]);
    const g = make();
    await g.req({ op: "start", runId: "r1" });
    expect(g.mem.calls.find((c) => c[0] === "create")?.slice(-2)).toEqual(["serve", "3128"]);
    expect(g.logs.join("\n")).toMatch(/no hosts were given, so the run's proxy allows nothing/);
  });

  it("refuses a request with an invalid host and makes no docker call", async () => {
    const h = make();
    expect(await h.req({ op: "start", runId: "r1", hosts: ["a b"] })).toEqual({ ok: false, error: "refused: not a valid request" });
    expect(h.mem.calls).toEqual([]);
  });

  it("waits for a proxy that is ready only after some looks", async () => {
    const h = make();
    h.mem.proxy.readyAfter = 3;
    expect(await h.req({ op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    expect(h.mem.calls.filter((c) => c[0] === "logs")).toHaveLength(4);
    expect(h.mem.calls.map(word).lastIndexOf("logs")).toBeLessThan(h.mem.calls.map(word).indexOf("run"));
  });

  it("reuses the egress network for a second run, and never makes it twice", async () => {
    const h = make();
    await h.req({ op: "start", runId: "r1" });
    await h.req({ op: "stop", runId: "r1" });
    await h.req({ op: "start", runId: "r1" });
    expect(h.mem.calls.filter((c) => c[0] === "network" && c[1] === "create" && c.at(-1) === EGRESS_NET)).toHaveLength(1);
    expect(h.mem.networks.has(EGRESS_NET)).toBe(true);
  });
});

describe("a failure leaves nothing that this attempt made", () => {
  const cases: [string, (h: Harness) => void][] = [
    ["the proxy create", (h) => h.mem.fail.add("create")],
    ["the network connect", (h) => h.mem.fail.add("network connect")],
    ["the proxy start", (h) => h.mem.fail.add("start")],
    ["the run", (h) => h.mem.fail.add("run")],
    ["a proxy that exits at once", (h) => (h.mem.proxy.exitOnStart = true)],
    ["a proxy that never listens", (h) => (h.mem.proxy.readyAfter = Number.POSITIVE_INFINITY)],
    [
      "the run network create",
      (h) => {
        const inner = h.o.docker;
        h.o.docker = async (args, t, s, i) => (args[0] === "network" && args[1] === "create" && args.at(-1) === NAME ? { code: 1, stdout: "", stderr: "boom", timedOut: false } : inner(args, t, s, i));
      },
    ],
  ];
  it.each(cases)("%s", async (_what, setup) => {
    const h = make();
    setup(h);
    const answer = await h.req({ op: "start", runId: "r1", hosts: ["github.com"] });
    expect(answer).toMatchObject({ ok: false });
    nothingLeft(h);
    expect(h.mem.networks.has(EGRESS_NET)).toBe(true); // shared: never removed
    expect(h.st.runs.get("r1")?.timer).toBeUndefined();
  });

  it("says the proxy stopped, or did not listen in time", async () => {
    const a = make();
    a.mem.proxy.exitOnStart = true;
    expect(await a.req({ op: "start", runId: "r1" })).toMatchObject({ ok: false, error: expect.stringMatching(/run network could not be made: the proxy stopped/) });
    const b = make();
    b.mem.proxy.readyAfter = Number.POSITIVE_INFINITY;
    expect(await b.req({ op: "start", runId: "r1" })).toMatchObject({ ok: false, error: expect.stringMatching(/did not report that it listens in time/) });
  });

  it("stops waiting when the service closes", async () => {
    const h = make({ proxyReadyMs: 60_000 });
    h.mem.proxy.readyAfter = Number.POSITIVE_INFINITY;
    const starting = h.req({ op: "start", runId: "r1" });
    await vi.waitFor(() => expect(h.mem.calls.filter((c) => c[0] === "logs").length).toBeGreaterThan(0));
    h.st.controller.abort();
    expect(await starting).toMatchObject({ ok: false, error: expect.stringMatching(/cancelled/) });
    nothingLeft(h);
  });

  const foreign: [string, Net][] = [
    ["not internal", runNet({ internal: false })],
    ["another install", runNet({ labels: { "scf.install": "f".repeat(32), "scf.run": "r1" } })],
    ["no inhibit_ipv4", runNet({ options: {} })],
    ["another run label", runNet({ labels: { "scf.install": INSTALL, "scf.run": "r2" } })],
  ];
  it.each(foreign)("keeps a network that is not the helper's own (%s) and starts under the next name", async (_what, net) => {
    const h = make();
    h.mem.networks.set(NAME, net);
    expect(await h.req({ op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    expect(h.mem.calls.some((c) => c[0] === "network" && c[1] === "rm")).toBe(false);
    expect(h.mem.networks.get(NAME)).toBe(net); // never changed or removed
    const made = [...h.mem.boxes.keys()].filter((n) => !n.endsWith("-proxy"));
    expect(made).toHaveLength(1);
    expect(made[0]).not.toBe(NAME);
    expect(h.mem.networks.has(made[0] ?? "")).toBe(true);
  });

  it("refuses the start after three names that are taken by networks that are not the helper's own", async () => {
    const h = make();
    for (const attempt of [0, 1, 2]) h.mem.networks.set(containerName(INSTALL, "r1", {}, attempt), runNet({ internal: false }));
    expect(await h.req({ op: "start", runId: "r1" })).toMatchObject({ ok: false, error: expect.stringMatching(/not the helper's own/) });
    expect(h.mem.calls.some((c) => c[0] === "run" || (c[0] === "network" && c[1] === "rm"))).toBe(false);
    expect(h.mem.networks.size).toBe(4); // the three of others and the egress network
    expect(h.mem.boxes.size).toBe(0);
  });

  it("does not remove a proxy that carries another install's labels; the start goes on under the next name", async () => {
    const h = make();
    h.mem.boxes.set(PROXY, { id: "x", status: "running", labels: { "scf.install": "f".repeat(32), "scf.run": "r1", "scf.role": "egress" } });
    expect(await h.req({ op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    expect(h.mem.boxes.get(PROXY)?.id).toBe("x");
    expect(h.mem.calls.filter((c) => c[0] === "rm" && (c.at(-1) === PROXY || c.at(-1) === fullId("x")))).toEqual([]);
    expect(h.mem.networks.has(NAME)).toBe(false); // the network of the first attempt went
  });

  it("removes a stale proxy of this install and run, and starts again", async () => {
    const h = make();
    h.mem.boxes.set(PROXY, { id: "old", status: "exited", labels: { "scf.install": INSTALL, "scf.run": "r1", "scf.role": "egress" } });
    expect(await h.req({ op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    expect(h.mem.boxes.get(PROXY)?.id).not.toBe("old");
  });

  it("keeps a pre-existing valid network that a failed start did not make", async () => {
    const h = make();
    h.mem.networks.set(NAME, runNet());
    h.mem.fail.add("run");
    expect(await h.req({ op: "start", runId: "r1" })).toMatchObject({ ok: false });
    expect(h.mem.networks.has(NAME)).toBe(true);
    expect(h.mem.boxes.size).toBe(0); // but its proxy went
  });
});

describe("the readiness wait is bounded by elapsed time (#1468)", () => {
  // A fake clock: every docker call takes the whole time it is given (a slow Docker), and a pause moves the clock.
  const slow = (readyMs: number, pollMs: number, answers: { logs: string; status: string }, slowCalls = true) => {
    let clock = 0;
    const timeouts: number[] = [];
    const call = async (args: string[], timeoutMs: number) => {
      timeouts.push(timeoutMs);
      if (slowCalls) clock += timeoutMs;
      return { code: 0, stdout: args[0] === "logs" ? answers.logs : answers.status, stderr: "", timedOut: false };
    };
    const opts = { proxy: PROXY, readyMs, pollMs, now: () => clock, wait: async (ms: number) => void (clock += ms) };
    return { run: () => waitForProxy(call, opts), elapsed: () => clock, timeouts };
  };

  it("gives up at the deadline even when every docker call takes the whole time it is given", async () => {
    const t = slow(10_000, 200, { logs: "", status: "running\n" });
    expect(await t.run()).toMatch(/did not report that it listens in time/);
    expect(t.elapsed()).toBe(10_000);
    expect(Math.max(...t.timeouts)).toBeLessThanOrEqual(10_000);
  });

  it("never gives a docker call more time than is left", async () => {
    const t = slow(1_000, 300, { logs: "", status: "running\n" });
    await t.run();
    expect(t.elapsed()).toBe(1_000);
    for (const ms of t.timeouts) expect(ms).toBeLessThanOrEqual(1_000);
  });

  it("succeeds on the line as soon as it is printed, within the deadline", async () => {
    const t = slow(10_000, 200, { logs: "listening 3128\n", status: "running\n" });
    expect(await t.run()).toBeUndefined();
    expect(t.elapsed()).toBeLessThanOrEqual(10_000);
  });

  it("reports a proxy that stopped without waiting for the deadline", async () => {
    const t = slow(10_000, 200, { logs: "", status: "exited\n" }, false);
    expect(await t.run()).toMatch(/the proxy stopped/);
    expect(t.elapsed()).toBeLessThan(10_000);
  });
});

describe("a transient docker error on the proxy's state (#1468)", () => {
  it("leaves a running run container alone and refuses, when the proxy's state cannot be read", async () => {
    const h = make();
    expect(await h.req({ op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    const inner = h.o.docker;
    h.o.docker = async (args, t, s, i) =>
      args[0] === "inspect" && args.at(-1) === idOf(h, PROXY) && args.includes("{{.State.Status}}")
        ? { code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon", timedOut: false }
        : inner(args, t, s, i);
    const answer = await h.req({ op: "start", runId: "r1" });
    expect(answer).toMatchObject({ ok: false });
    expect(h.mem.boxes.has(NAME)).toBe(true);
    expect(h.mem.calls.some((c) => c[0] === "rm")).toBe(false);
    expect(h.mem.boxes.has(PROXY)).toBe(true);
  });

  it("treats a timed-out proxy state the same way: nothing is removed", async () => {
    const h = make();
    await h.req({ op: "start", runId: "r1" });
    const inner = h.o.docker;
    h.o.docker = async (args, t, s, i) =>
      args[0] === "inspect" && args.at(-1) === idOf(h, PROXY) ? { code: 1, stdout: "", stderr: "", timedOut: true } : inner(args, t, s, i);
    expect(await h.req({ op: "start", runId: "r1" })).toMatchObject({ ok: false });
    expect(h.mem.boxes.has(NAME)).toBe(true);
  });

  it("rebuilds only when Docker says the proxy is absent", async () => {
    const h = make();
    await h.req({ op: "start", runId: "r1" });
    h.mem.boxes.delete(PROXY);
    expect(await h.req({ op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    expect(h.mem.calls.filter((c) => c[0] === "run")).toHaveLength(2);
  });
});

describe("stop, and a container that lost its proxy", () => {
  it("removes the container, its proxy and its network on stop, and keeps the egress network", async () => {
    const h = make();
    await h.req({ op: "start", runId: "r1" });
    expect(h.mem.boxes.size).toBe(2);
    expect(await h.req({ op: "stop", runId: "r1" })).toEqual({ ok: true, state: "stopped" });
    nothingLeft(h);
    expect(h.mem.networks.has(EGRESS_NET)).toBe(true);
  });

  it("rebuilds a running container whose proxy is gone", async () => {
    const h = make();
    await h.req({ op: "start", runId: "r1" });
    h.mem.boxes.delete(PROXY);
    expect(await h.req({ op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    expect(h.mem.calls.filter((c) => c[0] === "run")).toHaveLength(2);
    expect(h.mem.boxes.get(PROXY)?.status).toBe("running");
    expect(h.mem.boxes.has(NAME)).toBe(true);
  });

  it("keeps a running container with its proxy as it is", async () => {
    const h = make();
    await h.req({ op: "start", runId: "r1" });
    expect(await h.req({ op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    expect(h.mem.calls.filter((c) => c[0] === "run")).toHaveLength(1);
    await h.req({ op: "stop", runId: "r1" });
  });
});

describe("expiry", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }));
  afterEach(() => vi.useRealTimers());

  it("removes the container, its proxy and its network when its time is up", async () => {
    const h = harness(root, { minuteMs: 20, proxyReadyMs: 20, proxyPollMs: 1 }, { max_minutes: 5 });
    await h.req({ op: "start", runId: "r1" });
    await vi.advanceTimersByTimeAsync(100);
    await h.waitFor("expired");
    nothingLeft(h);
  });
});
