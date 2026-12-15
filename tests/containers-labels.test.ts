// The readable names of a run's objects and their lookup by labels and ids (#1512): in-memory Docker, no process, no network.
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { OBJECT_ID_RE } from "../src/containers/args.js";
import { containerName } from "../src/containers/names.js";
import { INSTALL, NAME, type Box, type Harness, type Net, fullId, harness, hold, idOf, makeRoot, oldName } from "./containers-helpers.js";

const root = makeRoot();
afterAll(() => rmSync(root, { recursive: true, force: true }));

const OTHER = "f".repeat(32);
const STEP = "a".repeat(32);
const STORY = { flow: "story", vars: { github_repo: "MeloMar-IT/claude-factory", issue: "1510" } };
const make = (run: object = {}): Harness => {
  const h = harness(root, { proxyReadyMs: 20, proxyPollMs: 1 });
  writeFileSync(join(h.runDir, "run.json"), JSON.stringify(run));
  return h;
};
const runNet = (run = "r1", install = INSTALL): Net => ({
  internal: true,
  driver: "bridge",
  labels: { "scf.install": install, "scf.run": run, "scf.role": "run" },
  options: { "com.docker.network.bridge.inhibit_ipv4": "true" },
});
const deadline = (): string => String(Date.now() + 3_600_000);
/** An old-style run container, proxy and network (before #1512): the names have the install and the run id, the proxy ends in `.egress`. */
function seedOld(h: Harness, runId = "r1"): { container: string; proxy: string; network: string } {
  const container = oldName(runId);
  const proxy = `${container}.egress`;
  h.mem.boxes.set(container, { id: "oldc", status: "running", labels: { "scf.install": INSTALL, "scf.run": runId, "scf.deadline": deadline() }, networks: [container] });
  h.mem.boxes.set(proxy, { id: "oldp", status: "running", labels: { "scf.install": INSTALL, "scf.run": runId, "scf.role": "egress" }, networks: [container] });
  h.mem.networks.set(container, runNet(runId));
  return { container, proxy, network: container };
}
const foreignBox = (run = "r1", extra: Record<string, string> = {}): Box => ({ id: "foreign", status: "running", labels: { "scf.install": OTHER, "scf.run": run, ...extra } });
const rms = (h: Harness): string[][] => h.mem.calls.filter((c) => c[0] === "rm" || (c[0] === "network" && c[1] === "rm"));
const nothingLeft = (h: Harness): void => {
  expect([...h.mem.boxes.keys()]).toEqual([]);
  expect([...h.mem.networks.keys()].filter((n) => !n.endsWith(".egress"))).toEqual([]);
};

describe("a story run gets readable names", () => {
  const names = containerName(INSTALL, "r1", { repo: "MeloMar-IT/claude-factory", issue: "1510" });

  it("starts under scf-<repository>-<story>-<ending>, with the labels, and stop leaves nothing", async () => {
    const h = make(STORY);
    expect(names).toMatch(/^scf-claude-factory-1510-[0-9a-f]{6}$/);
    expect(await h.req({ op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    expect([...h.mem.boxes.keys()].sort((a, b) => a.localeCompare(b))).toEqual([names, `${names}-proxy`]);
    expect(h.mem.networks.has(names)).toBe(true);
    expect(h.mem.boxes.get(names)?.labels).toMatchObject({ "scf.install": INSTALL, "scf.run": "r1", "scf.role": "run" });
    expect(h.mem.boxes.get(`${names}-proxy`)?.labels).toMatchObject({ "scf.install": INSTALL, "scf.run": "r1", "scf.role": "egress" });
    expect(h.mem.networks.get(names)?.labels).toMatchObject({ "scf.install": INSTALL, "scf.run": "r1", "scf.role": "run" });
    expect(await h.req({ op: "status", runId: "r1" })).toEqual({ ok: true, state: "running" });
    expect(await h.req({ op: "logs", runId: "r1", lines: 2 })).toEqual({ ok: true, logs: "line 1\nline 2\n" });
    expect(await h.req({ op: "exec", runId: "r1", stepId: STEP })).toEqual({ ok: true });
    await h.waitFor("step-finished");
    expect(h.mem.calls.filter((c) => c[0] === "exec").at(-1)).toContain(idOf(h.mem, names)); // acts on the id
    expect(await h.req({ op: "stop", runId: "r1" })).toEqual({ ok: true, state: "stopped" });
    nothingLeft(h);
  });

  it("names a run without a story after its flow", async () => {
    const h = make({ flow: "release", vars: { github_repo: "MeloMar-IT/claude-factory" } });
    await h.req({ op: "start", runId: "r1" });
    const made = [...h.mem.boxes.keys()].filter((n) => !n.endsWith("-proxy"));
    expect(made).toEqual([expect.stringMatching(/^scf-release-[0-9a-f]{6}$/)]);
    await h.req({ op: "stop", runId: "r1" });
  });

  it("falls back to scf-run-<ending> when the name parts of run.json are not text", async () => {
    const h = make({ flow: 5, vars: { github_repo: ["x"], issue: 1510 } });
    expect(await h.req({ op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    expect([...h.mem.boxes.keys()]).toContain(NAME);
    await h.req({ op: "stop", runId: "r1" });
  });

  it("reuses the container when the story changes after the start, and every operation still finds it", async () => {
    const h = make({ flow: "story", vars: { github_repo: "MeloMar-IT/claude-factory" } });
    expect(await h.req({ op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    const first = [...h.mem.boxes.keys()].filter((n) => !n.endsWith("-proxy"))[0] ?? "";
    expect(first).toMatch(/^scf-story-/);
    const id = idOf(h.mem, first);
    writeFileSync(join(h.runDir, "run.json"), JSON.stringify(STORY)); // the story is set later in the run
    expect(await h.req({ op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    expect(h.mem.calls.filter((c) => c[0] === "run")).toHaveLength(1);
    expect(h.mem.boxes.size).toBe(2);
    expect(await h.req({ op: "status", runId: "r1" })).toEqual({ ok: true, state: "running" });
    expect(await h.req({ op: "logs", runId: "r1", lines: 1 })).toEqual({ ok: true, logs: "line 1\n" });
    expect(await h.req({ op: "exec", runId: "r1", stepId: STEP })).toEqual({ ok: true });
    await h.waitFor("step-finished");
    expect(h.mem.calls.filter((c) => c[0] === "exec").at(-1)).toContain(id);
    expect(await h.req({ op: "stop", runId: "r1" })).toEqual({ ok: true, state: "stopped" });
    nothingLeft(h);
    expect(h.mem.calls).toContainEqual(["rm", "-f", "-v", id]);
  });
});

describe("objects with the old names (#1512)", () => {
  it("answers status and logs, keeps a running container on start, and stop removes the container, the proxy and the network", async () => {
    const h = make(STORY);
    const old = seedOld(h);
    expect(await h.req({ op: "status", runId: "r1" })).toEqual({ ok: true, state: "running" });
    expect(await h.req({ op: "logs", runId: "r1", lines: 1 })).toEqual({ ok: true, logs: "line 1\n" });
    expect(await h.req({ op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    expect(h.mem.calls.some((c) => c[0] === "run")).toBe(false); // the old container is kept
    expect(await h.req({ op: "stop", runId: "r1" })).toEqual({ ok: true, state: "stopped" });
    expect(h.mem.boxes.size).toBe(0);
    expect(h.mem.networks.has(old.network)).toBe(false);
    expect(rms(h).map((c) => c.at(-1))).toEqual(expect.arrayContaining([fullId("oldc"), fullId("oldp")]));
  });

  it("does the same for a run id of 128 characters (a name of 145 characters)", async () => {
    const runId = "x".repeat(128);
    const h = make();
    const old = seedOld(h, runId);
    expect(old.container).toHaveLength(145);
    expect(await h.req({ op: "status", runId })).toEqual({ ok: true, state: "running" });
    expect(await h.req({ op: "stop", runId })).toEqual({ ok: true, state: "stopped" });
    expect(h.mem.boxes.size).toBe(0);
    expect(h.mem.networks.size).toBe(0);
  });

  it("rebuilds an old container whose proxy is gone under the new names, and removes the old container by its id", async () => {
    const h = make(STORY);
    const old = seedOld(h);
    h.mem.boxes.delete(old.proxy);
    expect(await h.req({ op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    expect(h.mem.boxes.has(old.container)).toBe(false);
    expect(h.mem.calls).toContainEqual(["rm", "-f", "-v", fullId("oldc")]);
    expect([...h.mem.boxes.keys()].some((n) => n.startsWith("scf-claude-factory-1510-"))).toBe(true);
    await h.req({ op: "stop", runId: "r1" });
    expect(h.mem.boxes.size).toBe(0);
    expect([...h.mem.networks.keys()].filter((n) => !n.endsWith(".egress"))).toEqual([]); // the old network of the run goes by its label too
  });
});

describe("another install's objects are never touched", () => {
  it("does not see a container of another install that has the run's label", async () => {
    const h = make();
    h.mem.boxes.set("theirs", foreignBox());
    expect(await h.req({ op: "status", runId: "r1" })).toEqual({ ok: true, state: "absent" });
    expect(await h.req({ op: "logs", runId: "r1", lines: 1 })).toMatchObject({ ok: false });
    expect(await h.req({ op: "stop", runId: "r1" })).toEqual({ ok: true, state: "stopped" });
    expect(h.mem.boxes.has("theirs")).toBe(true);
    expect(h.mem.calls.filter((c) => c.includes("theirs") || c.includes(fullId("foreign")))).toEqual([]);
  });

  it("starts under the next name when a container of another install holds the computed name, and leaves it alone", async () => {
    const h = make();
    h.mem.boxes.set(NAME, foreignBox());
    expect(await h.req({ op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    expect(h.mem.boxes.get(NAME)?.id).toBe("foreign");
    expect(h.mem.calls.filter((c) => c[0] === "rm" && (c.includes(NAME) || c.includes(fullId("foreign"))))).toEqual([]);
    const ours = [...h.mem.boxes].filter(([n, b]) => b.labels["scf.install"] === INSTALL && !n.endsWith("-proxy"));
    expect(ours).toHaveLength(1);
    expect(ours[0]?.[0]).toBe(containerName(INSTALL, "r1", {}, 1)); // attempt 1
    expect(await h.req({ op: "stop", runId: "r1" })).toEqual({ ok: true, state: "stopped" });
    expect(h.mem.boxes.get(NAME)?.id).toBe("foreign");
    expect(h.mem.boxes.size).toBe(1);
  });

  it("refuses the start after three clashes, with nothing of this attempt left, and the other containers untouched", async () => {
    const h = make();
    for (const attempt of [0, 1, 2]) h.mem.boxes.set(containerName(INSTALL, "r1", {}, attempt), foreignBox());
    const answer = await h.req({ op: "start", runId: "r1" });
    expect(answer).toMatchObject({ ok: false, error: expect.stringMatching(/already in use/) });
    expect(h.mem.boxes.size).toBe(3);
    expect([...h.mem.boxes.values()].every((b) => b.id === "foreign")).toBe(true);
    expect(h.mem.calls.filter((c) => c[0] === "run")).toHaveLength(3);
    expect(rms(h).filter((c) => c.includes(fullId("foreign")))).toEqual([]);
    expect([...h.mem.networks.keys()].filter((n) => !n.endsWith(".egress"))).toEqual([]);
  });

  it("removes only the labelled container after a docker run of unknown outcome", async () => {
    const h = make();
    h.mem.boxes.set("theirs", foreignBox());
    h.mem.failAfterRun = true;
    expect(await h.req({ op: "start", runId: "r1" })).toMatchObject({ ok: false });
    expect([...h.mem.boxes.keys()]).toEqual(["theirs"]);
    expect(rms(h).filter((c) => c.includes("theirs") || c.includes(fullId("foreign")))).toEqual([]);
    expect(h.mem.calls.some((c) => c[0] === "rm" && OBJECT_ID_RE.test(c.at(-1) ?? ""))).toBe(true); // by id
  });

  it("removes nothing when the look for the containers fails after a failed run", async () => {
    const h = make();
    h.mem.failAfterRun = true;
    const inner = h.o.docker;
    h.o.docker = async (args, t, s, i) =>
      args[0] === "ps" && args.includes("label=scf.run=r1") && h.mem.boxes.has(NAME)
        ? { code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon", timedOut: false }
        : inner(args, t, s, i);
    expect(await h.req({ op: "start", runId: "r1" })).toMatchObject({ ok: false });
    expect(h.mem.boxes.has(NAME)).toBe(true); // left to the deadline label and the sweep
    expect(h.logs.join("\n")).toMatch(/could not look for the containers of run r1/);
  });
});

describe("a name that changes owner between the lookup and the operation", () => {
  /** After the lookup, another install's container takes the name of this run's container (and ours is gone). */
  const swapAfter = async (h: Harness, cmd: string, action: () => Promise<unknown>): Promise<void> => {
    const gate = hold(h.mem, cmd);
    const pending = action();
    await gate.arrived;
    h.mem.gate.delete(cmd);
    h.mem.boxes.set(NAME, foreignBox());
    gate.release();
    await pending;
  };

  it("stop acts on the id: it fails, and the new owner stays", async () => {
    const h = make();
    await h.req({ op: "start", runId: "r1" });
    const id = idOf(h.mem, NAME);
    let answer: unknown;
    await swapAfter(h, "rm", async () => (answer = await h.req({ op: "stop", runId: "r1" })));
    expect(answer).toMatchObject({ ok: false });
    expect(h.mem.calls).toContainEqual(["rm", "-f", "-v", id]);
    expect(h.mem.boxes.get(NAME)?.id).toBe("foreign");
    expect(h.mem.calls.some((c) => c[0] === "rm" && c.includes(NAME))).toBe(false);
  });

  it("exec acts on the id: the new owner is not executed in", async () => {
    const h = make();
    await h.req({ op: "start", runId: "r1" });
    const id = idOf(h.mem, NAME);
    await swapAfter(h, "exec", async () => {
      await h.req({ op: "exec", runId: "r1", stepId: STEP });
      await h.waitFor("step-finished");
    });
    const execs = h.mem.calls.filter((c) => c[0] === "exec");
    expect(execs).toHaveLength(1);
    expect(execs[0]).toContain(id);
    expect(execs[0]).not.toContain(NAME);
    expect(h.mem.boxes.get(NAME)?.id).toBe("foreign");
  });

  it("the credentials go to the id: the start is refused, and the new owner stays", async () => {
    const h = make();
    let answer: unknown;
    await swapAfter(h, "exec", async () => (answer = await h.req({ op: "start", runId: "r1", credentials: [{ id: "claude", value: "fake-credential-value-aaaa" }] })));
    expect(answer).toMatchObject({ ok: false });
    expect(h.mem.boxes.get(NAME)?.id).toBe("foreign");
    expect(h.mem.calls.some((c) => c[0] === "rm" && c.includes(NAME))).toBe(false);
  });
});

describe("a stop with no container", () => {
  it("answers stopped and removes the run's network and proxy", async () => {
    const h = make();
    h.mem.networks.set(NAME, runNet());
    h.mem.boxes.set(`${NAME}-proxy`, { id: "p", status: "running", labels: { "scf.install": INSTALL, "scf.run": "r1", "scf.role": "egress" }, networks: [NAME] });
    expect(await h.req({ op: "stop", runId: "r1" })).toEqual({ ok: true, state: "stopped" });
    expect(h.mem.networks.has(NAME)).toBe(false);
    expect(h.mem.boxes.size).toBe(0);
  });

  it("keeps a network of another install with the same name", async () => {
    const h = make();
    h.mem.networks.set(NAME, runNet("r1", OTHER));
    expect(await h.req({ op: "stop", runId: "r1" })).toEqual({ ok: true, state: "stopped" });
    expect(h.mem.networks.has(NAME)).toBe(true);
  });
});
