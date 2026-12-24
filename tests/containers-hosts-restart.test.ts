// A retained run container keeps the list of hosts its proxy was started with (#1743), in the run's folder, so a restart of the
// service (a fresh service state) still compares it. The fake docker is in memory: no process is started.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ContainerResponseSchema } from "../src/containers/requests.js";
import { handleRequest, newServiceState } from "../src/containers/service.js";
import { harness, makeRoot, type Harness } from "./containers-helpers.js";

const root = makeRoot();
afterAll(() => rmSync(root, { recursive: true, force: true }));

const A = "a.example.invalid";
const B = "b.example.invalid";
const C = "c.example.invalid";

/** A start request; `fresh` asks as a service that has just restarted (a state of its own: no timers, no armed id). */
const start = async (h: Harness, hosts?: string[], fresh = false) => {
  const body = JSON.stringify({ op: "start", runId: "r1", ...(hosts ? { hosts } : {}) });
  return ContainerResponseSchema.parse(await handleRequest(body, h.o, fresh ? newServiceState() : h.st));
};
const runs = (h: Harness): number => h.mem.calls.filter((c) => c[0] === "run").length;
const recordFile = (h: Harness): string => join(h.runDir, "container", "proxy-hosts.json");

describe("a start while the run's proxy is still running", () => {
  it("goes on with the same list, in any order, also after a restart of the service", async () => {
    const h = harness(root);
    expect(await start(h, [A, B])).toMatchObject({ ok: true, state: "running" });
    expect(await start(h, [B, A], true)).toMatchObject({ ok: true, state: "running" });
    expect(runs(h)).toBe(1);
  });

  it("refuses an added or a removed host after a restart, and leaves the container as it is", async () => {
    const h = harness(root);
    await start(h, [A, B]);
    const boxes = h.mem.boxes.size;
    for (const hosts of [[A, B, C], [A]]) {
      const r = await start(h, hosts, true);
      expect(r).toMatchObject({ ok: false });
      expect(JSON.stringify(r)).toContain("stop the run to apply it");
    }
    expect(runs(h)).toBe(1);
    expect(h.mem.boxes.size).toBe(boxes);
  });

  it("refuses a record that cannot be read, since the list cannot be verified", async () => {
    const h = harness(root);
    await start(h, [A]);
    writeFileSync(recordFile(h), "not json");
    expect(await start(h, [A], true)).toMatchObject({ ok: false });
    writeFileSync(recordFile(h), JSON.stringify({ hosts: "A" }));
    expect(await start(h, [A], true)).toMatchObject({ ok: false });
    expect(runs(h)).toBe(1);
  });

  it("goes on for a run started before this change, which has no record", async () => {
    const h = harness(root);
    await start(h, [A]);
    rmSync(recordFile(h));
    expect(await start(h, [A, B], true)).toMatchObject({ ok: true, state: "running" });
    expect(runs(h)).toBe(1);
  });

  it("saves the list the proxy is started with, before the proxy is made", async () => {
    const h = harness(root);
    mkdirSync(join(h.runDir, "container"), { recursive: true });
    expect(await start(h, [A, B])).toMatchObject({ ok: true, state: "running" });
    expect(JSON.parse(readFileSync(recordFile(h), "utf8"))).toEqual({ hosts: [A, B] });
    expect(runs(h)).toBe(1);
  });
});
