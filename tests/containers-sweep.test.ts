// The container sweep (#1454): which containers go and which stay. No socket; the docker calls are in memory.
import { existsSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { containerName } from "../src/containers/names.js";
import { SWEEP_PARALLEL, sweepContainers } from "../src/containers/service.js";
import { runDirCandidates, runIsDriven } from "../src/engine/run-driver.js";
import { RESTART_INTERRUPTED, runAwaitsResume } from "../src/engine/running.js";
import { INSTALL, NAME, addRun, drive, fullId, harness, hold, makeRoot, oldName } from "./containers-helpers.js";

const root = makeRoot();
afterAll(() => rmSync(root, { recursive: true, force: true }));
const FAR = () => String(Date.now() + 3_600_000);
/** The labels of a run container (#1512): this install, the run (r1 unless told) and a deadline. */
const label = (run = "r1", extra: Record<string, string> = {}) => ({ "scf.install": INSTALL, "scf.run": run, "scf.deadline": FAR(), ...extra });
const live: ReturnType<typeof harness>[] = [];
afterEach(() => {
  for (const h of live.splice(0)) for (const r of h.st.runs.values()) if (r.timer) clearTimeout(r.timer);
});
const make = (over = {}) => {
  const h = harness(root, over);
  live.push(h);
  return h;
};
const rmCalls = (h: ReturnType<typeof harness>) => h.mem.calls.filter((c) => c[0] === "rm");

describe("runIsDriven", () => {
  it("is false without a folder or a lock, true with a live lock even without run.json", () => {
    const h = make();
    expect(runIsDriven(h.o.runsDir, "nope")).toBe(false);
    expect(runIsDriven(h.o.runsDir, "r1")).toBe(false);
    const bare = join(h.o.runsDir, "bare");
    drive(bare);
    expect(runIsDriven(h.o.runsDir, "bare")).toBe(true);
    expect(runDirCandidates(h.o.runsDir, "bare")).toEqual([bare]);
    expect(runIsDriven(h.o.runsDir, "../x")).toBe(false);
  });
});

describe("sweepContainers", () => {
  it("removes a container whose run has no live driver, and its exchange folder, but not the workspace", async () => {
    const h = make();
    h.mem.boxes.set(NAME, { id: "r", status: "running", labels: label() });
    await sweepContainers(h.o, h.st);
    expect(h.mem.boxes.has(NAME)).toBe(false);
    expect(rmCalls(h)).toEqual([["rm", "-f", "-v", fullId("r")]]); // by the id the label lookup gave
    expect(h.events.map((e) => e.kind)).toContain("orphan-removed");
    expect(existsSync(join(h.runDir, "container"))).toBe(false);
    expect(existsSync(join(h.runDir, "workspace"))).toBe(true);
    expect(h.logs.join("\n")).toMatch(/removed the container of run r1: its run is not active/);
  });

  it("keeps a container of a driven run and arms its timer", async () => {
    const h = make();
    h.mem.boxes.set(NAME, { id: "r", status: "running", labels: label() });
    drive(h.runDir);
    await sweepContainers(h.o, h.st);
    expect(h.mem.boxes.has(NAME)).toBe(true);
    expect(rmCalls(h)).toEqual([]);
    expect(h.st.runs.get("r1")?.armedId).toBe(fullId("r"));
    expect(existsSync(join(h.runDir, "container"))).toBe(true);
  });

  it("keeps a container when the run folder has a live lock but no run.json", async () => {
    const h = make();
    rmSync(join(h.runDir, "run.json"));
    drive(h.runDir);
    h.mem.boxes.set(NAME, { id: "r", status: "running", labels: label() });
    await sweepContainers(h.o, h.st);
    expect(h.mem.boxes.has(NAME)).toBe(true);
  });

  it("never inspects or removes another install's container or one without the label", async () => {
    const h = make();
    const other = containerName("f".repeat(32), "r1");
    const bare = containerName(INSTALL, "x");
    h.mem.boxes.set(other, { id: "o", status: "running", labels: { "scf.install": "f".repeat(32) } });
    h.mem.boxes.set(bare, { id: "b", status: "running", labels: {} });
    await sweepContainers(h.o, h.st);
    expect(h.mem.boxes.size).toBe(2);
    expect(h.mem.calls.filter((c) => c.includes(other) || c.includes(bare))).toEqual([]);
  });

  it("removes a waiting run's container and exchange folder, and keeps its workspace", async () => {
    const h = make();
    const dir = addRun(h, "w1", { status: "waiting" });
    writeFileSync(join(dir, "workspace", "keep.txt"), "x");
    h.mem.boxes.set(containerName(INSTALL, "w1"), { id: "w", status: "running", labels: label("w1") });
    await sweepContainers(h.o, h.st);
    expect(h.mem.boxes.size).toBe(0);
    expect(existsSync(join(dir, "container"))).toBe(false);
    expect(existsSync(join(dir, "workspace", "keep.txt"))).toBe(true);
  });

  it("never follows a linked run folder or container folder", async () => {
    const h = make();
    const outside = join(h.data, "..", "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.txt"), "x");
    symlinkSync(outside, join(h.o.runsDir, "linked"));
    const dir = addRun(h, "l2");
    rmSync(join(dir, "container"), { recursive: true });
    symlinkSync(outside, join(dir, "container"));
    h.mem.boxes.set(containerName(INSTALL, "linked"), { id: "a", status: "running", labels: label("linked") });
    h.mem.boxes.set(containerName(INSTALL, "l2"), { id: "b", status: "running", labels: label("l2") });
    await sweepContainers(h.o, h.st);
    expect(h.mem.boxes.size).toBe(0);
    expect(existsSync(join(outside, "secret.txt"))).toBe(true);
  });

  it("removes the container of a run that is gone", async () => {
    const h = make();
    h.mem.boxes.set(containerName(INSTALL, "nope"), { id: "n", status: "running", labels: label("nope") });
    await sweepContainers(h.o, h.st);
    expect(h.mem.boxes.size).toBe(0);
  });

  it("removes a stopped container of a driven run but keeps its exchange files", async () => {
    const h = make();
    drive(h.runDir);
    writeFileSync(join(h.runDir, "container", "results", "pending.json"), "{}");
    h.mem.boxes.set(NAME, { id: "r", status: "exited", labels: label() });
    await sweepContainers(h.o, h.st);
    expect(h.mem.boxes.size).toBe(0);
    expect(existsSync(join(h.runDir, "container", "results", "pending.json"))).toBe(true);
  });

  it("keeps the container when docker cannot remove it, arms its timer, and retries at the next sweep", async () => {
    const h = make();
    h.mem.boxes.set(NAME, { id: "r", status: "running", labels: label() });
    h.mem.fail.add("rm");
    await sweepContainers(h.o, h.st);
    expect(h.mem.boxes.has(NAME)).toBe(true);
    expect(h.logs.join("\n")).toMatch(/could not remove the container of run r1/);
    expect(h.st.runs.get("r1")?.armedId).toBe(fullId("r"));
    mkdirSync(join(h.runDir, "container", "requests"), { recursive: true });
    h.mem.fail.delete("rm");
    await sweepContainers(h.o, h.st);
    expect(h.mem.boxes.size).toBe(0);
    expect(existsSync(join(h.runDir, "container"))).toBe(false);
  });

  it("rejects when the containers cannot be listed", async () => {
    const h = make();
    h.mem.fail.add("ps");
    await expect(sweepContainers(h.o, h.st)).rejects.toThrow(/Cannot list/);
  });

  it("fails at start-up when a container cannot be read, but only logs it later", async () => {
    const h = make();
    h.mem.boxes.set(NAME, { id: "r", status: "running", labels: label() });
    h.mem.fail.add("inspect");
    await expect(sweepContainers(h.o, h.st, true)).rejects.toThrow(/Cannot read a container/);
    await sweepContainers(h.o, h.st);
    expect(h.logs.join("\n")).toMatch(/could not read the container of run r1/);
    expect(h.mem.boxes.has(NAME)).toBe(true);
  });

  it("checks at most SWEEP_PARALLEL containers at once and removes all of them", async () => {
    const h = make();
    const inner = h.o.docker;
    let inflight = 0;
    let most = 0;
    h.o.docker = async (args, timeoutMs, signal) => {
      inflight++;
      most = Math.max(most, inflight);
      try {
        await new Promise((r) => setImmediate(r)); // let the other checks start meanwhile
        return await inner(args, timeoutMs, signal);
      } finally {
        inflight--;
      }
    };
    const many = Array.from({ length: SWEEP_PARALLEL * 3 }, (_, i) => `n${i}`);
    for (const id of many) h.mem.boxes.set(containerName(INSTALL, id), { id, status: "running", labels: label(id) });
    await sweepContainers(h.o, h.st);
    expect(h.mem.boxes.size).toBe(0);
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(SWEEP_PARALLEL);
  });

  it("runs on the run's queue, so a start of the same run finishes first", async () => {
    const h = make();
    drive(h.runDir);
    const gate = hold(h.mem, "run");
    const starting = h.req({ op: "start", runId: "r1" });
    await gate.arrived;
    const sweeping = sweepContainers(h.o, h.st);
    gate.release();
    h.mem.gate.delete("run");
    expect(await starting).toEqual({ ok: true, state: "running" });
    await sweeping;
    expect(h.mem.boxes.has(NAME)).toBe(true);
    expect(rmCalls(h)).toEqual([]);
  });
});

describe("the proxies and run networks of the sweep (#1468)", () => {
  const PROXY = `${NAME}-proxy`;
  const EGRESS_NET = `scf-${INSTALL.slice(0, 12)}.egress`;
  const net = (labels: Record<string, string> = {}) => ({
    internal: true,
    driver: "bridge",
    labels: { "scf.install": INSTALL, "scf.run": "r1", "scf.role": "run", ...labels },
    options: { "com.docker.network.bridge.inhibit_ipv4": "true" },
  });
  /** A run that has a proxy, a network and the shared egress network, and no run container. */
  const leftover = (h: ReturnType<typeof harness>) => {
    h.mem.boxes.set(PROXY, { id: "p", status: "running", labels: { "scf.install": INSTALL, "scf.run": "r1", "scf.role": "egress" }, networks: [NAME] });
    h.mem.networks.set(NAME, net());
    h.mem.networks.set(EGRESS_NET, { internal: false, driver: "bridge", labels: { "scf.install": INSTALL, "scf.role": "egress" }, options: { "com.docker.network.bridge.enable_icc": "false" } });
  };

  it("removes the proxy and the network of an undriven run with no container, and never the egress network", async () => {
    const h = make();
    leftover(h);
    await sweepContainers(h.o, h.st);
    expect(h.mem.boxes.size).toBe(0);
    expect([...h.mem.networks.keys()]).toEqual([EGRESS_NET]);
    expect(h.logs.join("\n")).toMatch(/removed the proxy and network of run r1/);
  });

  it("keeps the proxy and the network of a driven run", async () => {
    const h = make();
    leftover(h);
    drive(h.runDir);
    await sweepContainers(h.o, h.st);
    expect(h.mem.boxes.has(PROXY)).toBe(true);
    expect(h.mem.networks.has(NAME)).toBe(true);
  });

  it("keeps them while the run has a container, and removes both when the run is no longer driven", async () => {
    const h = make();
    leftover(h);
    h.mem.boxes.set(NAME, { id: "r", status: "running", labels: label(), networks: [NAME] });
    drive(h.runDir);
    await sweepContainers(h.o, h.st);
    expect([...h.mem.boxes.keys()].sort((a, b) => (a < b ? -1 : 1))).toEqual([NAME, PROXY]);
    rmSync(join(h.runDir, "driver.lock"));
    await sweepContainers(h.o, h.st);
    expect(h.mem.boxes.size).toBe(0);
    expect(h.mem.networks.has(NAME)).toBe(false);
  });

  it("does not treat the proxy as a run container: its run's exchange folder is not touched", async () => {
    const h = make();
    leftover(h);
    await sweepContainers(h.o, h.st);
    expect(existsSync(join(h.runDir, "container"))).toBe(true);
  });

  it("never removes a network with this name that carries another install's label", async () => {
    const h = make();
    h.mem.networks.set(NAME, net({ "scf.install": "f".repeat(32) }));
    await sweepContainers(h.o, h.st);
    expect(h.mem.networks.has(NAME)).toBe(true);
    expect(h.mem.calls.some((c) => c[0] === "network" && c[1] === "rm")).toBe(false);
  });

  it("keeps everything of a run whose start completes between the listing and the removal", async () => {
    const h = make();
    h.mem.networks.set(NAME, net());
    const list = hold(h.mem, "network ls");
    const sweeping = sweepContainers(h.o, h.st);
    await list.arrived;
    h.mem.gate.delete("network ls");
    expect(await h.req({ op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    list.release();
    await sweeping;
    expect(h.mem.boxes.has(NAME)).toBe(true);
    expect(h.mem.boxes.has(PROXY)).toBe(true);
    expect(h.mem.networks.has(NAME)).toBe(true);
  });

  it("keeps everything when the container cannot be read", async () => {
    const h = make();
    leftover(h);
    const inner = h.o.docker;
    // the look at this run's containers (the filter has its run label) fails; the listing of the whole install works
    h.o.docker = async (args, t, s, i) =>
      args[0] === "ps" && args.includes("label=scf.run=r1") ? { code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon", timedOut: false } : inner(args, t, s, i);
    await sweepContainers(h.o, h.st);
    expect(h.mem.boxes.has(PROXY)).toBe(true);
    expect(h.mem.networks.has(NAME)).toBe(true);
  });

  it("removes the container, the proxy and the network of an old name (#1512) of a run that is not driven", async () => {
    const h = make();
    const old = oldName("r1");
    h.mem.boxes.set(`${old}.egress`, { id: "p", status: "running", labels: { "scf.install": INSTALL, "scf.run": "r1", "scf.role": "egress" }, networks: [old] });
    h.mem.boxes.set(old, { id: "r", status: "running", labels: label(), networks: [old] });
    h.mem.networks.set(old, net());
    await sweepContainers(h.o, h.st);
    expect(h.mem.boxes.size).toBe(0);
    expect(h.mem.networks.has(old)).toBe(false);
    expect(h.mem.calls.filter((c) => c[0] === "rm").map((c) => c.at(-1)).sort((a, b) => (a ?? "").localeCompare(b ?? ""))).toEqual([fullId("p"), fullId("r")].sort((a, b) => a.localeCompare(b)));
  });

  it("keeps the old-named container of a driven run, and arms its timer", async () => {
    const h = make();
    const old = oldName("r1");
    h.mem.boxes.set(old, { id: "r", status: "running", labels: label() });
    drive(h.runDir);
    await sweepContainers(h.o, h.st);
    expect(h.mem.boxes.has(old)).toBe(true);
    expect(rmCalls(h)).toEqual([]);
    expect(h.st.runs.get("r1")?.armedId).toBe(fullId("r"));
  });

  it("removes the old-named objects of a run with a 128-character id", async () => {
    const h = make();
    const runId = "x".repeat(128);
    const old = oldName(runId);
    expect(old.length).toBe(145);
    h.mem.boxes.set(`${old}.egress`, { id: "p", status: "running", labels: { "scf.install": INSTALL, "scf.run": runId, "scf.role": "egress" }, networks: [old] });
    h.mem.boxes.set(old, { id: "r", status: "running", labels: label(runId), networks: [old] });
    h.mem.networks.set(old, net({ "scf.run": runId }));
    await sweepContainers(h.o, h.st);
    expect(h.mem.boxes.size).toBe(0);
    expect(h.mem.networks.has(old)).toBe(false);
  });

  it("never touches another install's proxy or network of the same run id", async () => {
    const h = make();
    const other = "f".repeat(32);
    h.mem.boxes.set("theirs-proxy", { id: "tp", status: "running", labels: { "scf.install": other, "scf.run": "r1", "scf.role": "egress" } });
    h.mem.boxes.set("theirs", { id: "tr", status: "running", labels: { "scf.install": other, "scf.run": "r1" } });
    h.mem.networks.set("theirs", net({ "scf.install": other }));
    await sweepContainers(h.o, h.st);
    expect(h.mem.boxes.size).toBe(2);
    expect(h.mem.networks.has("theirs")).toBe(true);
    expect(h.mem.calls.filter((c) => c[0] === "rm" || (c[0] === "network" && c[1] === "rm"))).toEqual([]);
  });

  it("logs when the networks cannot be listed, and still cleans a run that has a proxy; a network alone stays for the next sweep", async () => {
    const h = make();
    leftover(h);
    h.mem.networks.set(`scf-${INSTALL.slice(0, 12)}-r2`, net({ "scf.run": "r2" }));
    h.mem.fail.add("network ls");
    await sweepContainers(h.o, h.st);
    expect(h.logs.join("\n")).toMatch(/could not list the run networks/);
    expect(h.mem.boxes.size).toBe(0); // the proxy is found by its label with `ps`
    expect(h.mem.networks.has(NAME)).toBe(true); // networks are found with `network ls`, which fails: the next sweep removes it
    expect(h.mem.networks.has(`scf-${INSTALL.slice(0, 12)}-r2`)).toBe(true);
    expect(h.logs.join("\n")).toMatch(/could not read the network of run r1/);
  });
});

describe("a run that a restart interrupted, with a step that goes on in its container (#1467)", () => {
  const kept = { requestId: "0123456789abcdef0123456789abcdef", stepId: "build", stdoutBytes: 4, stderrBytes: 0 };
  const interrupted = (over: object = {}) => ({ status: "cancelled", reason: RESTART_INTERRUPTED, containerStep: kept, ...over });
  const withRun = (run: object) => {
    const h = make();
    writeFileSync(join(h.runDir, "run.json"), JSON.stringify(run));
    h.mem.boxes.set(NAME, { id: "r", status: "running", labels: label() });
    return h;
  };

  it("keeps the running container of the run and arms its timer, with no driver", async () => {
    const h = withRun(interrupted());
    expect(runIsDriven(h.o.runsDir, "r1")).toBe(false);
    expect(runAwaitsResume(h.o.runsDir, "r1")).toBe(true);
    await sweepContainers(h.o, h.st);
    expect(h.mem.boxes.has(NAME)).toBe(true);
    expect(rmCalls(h)).toEqual([]);
    expect(h.st.runs.get("r1")?.armedId).toBe(fullId("r"));
    expect(existsSync(join(h.runDir, "container"))).toBe(true);
  });

  it.each([
    ["a person cancelled it", interrupted({ reason: "cancelled by user" })],
    ["it has no containerStep", interrupted({ containerStep: undefined })],
    ["its containerStep is malformed", interrupted({ containerStep: { ...kept, stdoutBytes: -1 } })],
    ["it failed for another reason", interrupted({ status: "failed", reason: "step failed" })],
    ["it is a finished run", interrupted({ status: "succeeded", reason: undefined })],
  ])("removes the container when %s", async (_what, run) => {
    const h = withRun(run);
    expect(runAwaitsResume(h.o.runsDir, "r1")).toBe(false);
    await sweepContainers(h.o, h.st);
    expect(h.mem.boxes.has(NAME)).toBe(false);
    expect(existsSync(join(h.runDir, "container"))).toBe(false);
  });

  it("keeps the container when the server stopped after the step was recorded and before the run was saved as interrupted", async () => {
    // status still "running" and no driver: the run's process is gone, the step record is there
    const h = withRun(interrupted({ status: "running", reason: undefined }));
    expect(runAwaitsResume(h.o.runsDir, "r1")).toBe(true);
    await sweepContainers(h.o, h.st);
    expect(h.mem.boxes.has(NAME)).toBe(true);
    expect(h.st.runs.get("r1")?.armedId).toBe(fullId("r"));
  });

  it("removes the container of an archived run", async () => {
    const h = withRun(interrupted());
    const archive = join(h.data, "runs-archive");
    mkdirSync(archive, { recursive: true });
    renameSync(h.runDir, join(archive, "r1"));
    expect(runAwaitsResume(h.o.runsDir, "r1")).toBe(false);
    await sweepContainers(h.o, h.st);
    expect(h.mem.boxes.has(NAME)).toBe(false);
  });

  it("keeps the container when run.json cannot be read, and arms its time limit", async () => {
    const h = withRun(interrupted());
    writeFileSync(join(h.runDir, "run.json"), "{not json");
    expect(runAwaitsResume(h.o.runsDir, "r1")).toBe(true);
    await sweepContainers(h.o, h.st);
    expect(h.mem.boxes.has(NAME)).toBe(true);
    expect(h.st.runs.get("r1")?.armedId).toBe(fullId("r")); // armed: the deadline of its label removes it
  });

  it("removes a stopped container of such a run, as for a driven run, and keeps its exchange files", async () => {
    const h = withRun(interrupted());
    h.mem.boxes.set(NAME, { id: "r", status: "exited", labels: label() });
    await sweepContainers(h.o, h.st);
    expect(h.mem.boxes.has(NAME)).toBe(false);
    expect(existsSync(join(h.runDir, "container"))).toBe(true);
  });
});
