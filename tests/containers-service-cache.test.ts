// The package cache in the container service (#1455): the mounts, the merge after a stop or an expiry, start-up with leftovers, shutdown.
// In-memory docker and a fake registry; the merge itself is tested in containers-package-cache.test.ts.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { containerName } from "../src/containers/args.js";
import { bucketPath, cacacheOf, contentPath, indexLine, readBucket } from "../src/containers/cacache.js";
import { containerRequest } from "../src/containers/client.js";
import type { RegistryLookup } from "../src/containers/npm-registry.js";
import { startContainerService } from "../src/containers/service.js";
import { INSTALL, NAME, drive, harness, makeRoot, type Harness } from "./containers-helpers.js";

const root = makeRoot();
afterAll(() => rmSync(root, { recursive: true, force: true }));
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.();
});

const BYTES = "foo bytes";
const INTEGRITY = `sha512-${createHash("sha512").update(BYTES).digest("base64")}`;
const KEY = "make-fetch-happen:request-cache:https://registry.npmjs.org/foo/-/foo-1.0.0.tgz";
const good: RegistryLookup = async (name) => (name === "foo" ? new Map([["1.0.0", INTEGRITY]]) : undefined);
const cacheBase = (h: Harness): string => join(h.data, "containers", "package-cache");
const runCache = (h: Harness, id = "r1"): string => join(cacheBase(h), "runs", id);

/** Writes the good tarball entry into a run's own cache, as npm would. */
function writeEntry(runFolder: string): void {
  const c = cacacheOf(runFolder);
  const content = contentPath(c, INTEGRITY) ?? "";
  mkdirSync(dirname(content), { recursive: true });
  writeFileSync(content, BYTES);
  const bucket = bucketPath(c, KEY);
  mkdirSync(dirname(bucket), { recursive: true });
  writeFileSync(bucket, indexLine({ key: KEY, integrity: INTEGRITY, time: 1, size: 1 }));
}
const sharedHas = (h: Harness): boolean => readBucket(bucketPath(cacacheOf(join(cacheBase(h), "shared")), KEY)).length === 1 && existsSync(contentPath(cacacheOf(join(cacheBase(h), "shared")), INTEGRITY) ?? "");
const gate = () => {
  let release!: () => void;
  const open = new Promise<void>((r) => (release = r));
  let arrive!: () => void;
  const arrived = new Promise<void>((r) => (arrive = r));
  return { open, release, arrive, arrived };
};

describe("the package cache of a run container", () => {
  it("makes both folders at a start, and merges and removes the run's cache after a stop", async () => {
    const h = harness(root, { registry: good });
    await h.req({ op: "start", runId: "r1" });
    const args = h.mem.calls.find((c) => c[0] === "run") ?? [];
    expect(args.some((a) => a.includes("package-cache/shared,target=/scf/cache/shared,readonly"))).toBe(true);
    expect(args.some((a) => a.includes("package-cache/runs/r1,target=/scf/cache/run") && !a.endsWith("readonly"))).toBe(true);
    writeEntry(runCache(h));
    await h.req({ op: "stop", runId: "r1" });
    await h.waitFor("cache-merged");
    expect(h.events.filter((e) => e.kind === "cache-merged")).toEqual([{ kind: "cache-merged", runId: "r1" }]);
    expect(existsSync(runCache(h))).toBe(false);
    expect(readdirSync(join(cacheBase(h), "pending"))).toEqual([]);
    expect(sharedHas(h)).toBe(true);
    expect(h.logs).toContain("npm cache of run r1: shared 1, dropped 0, not shared 0");
  });

  it("a start for a run whose container is running does not empty its cache folder", async () => {
    const h = harness(root, { registry: good });
    await h.req({ op: "start", runId: "r1" });
    writeFileSync(join(runCache(h), "mark"), "x");
    expect(await h.req({ op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    expect(existsSync(join(runCache(h), "mark"))).toBe(true);
    await h.req({ op: "stop", runId: "r1" });
    await h.waitFor("cache-merged");
  });

  it("merges the cache of a container that was removed because its time was up", async () => {
    const h = harness(root, { registry: good, minuteMs: 20 }, { max_minutes: 5 });
    await h.req({ op: "start", runId: "r1" });
    writeEntry(runCache(h));
    await h.waitFor("expired");
    await h.waitFor("cache-merged");
    expect(sharedHas(h)).toBe(true);
    expect(existsSync(runCache(h))).toBe(false);
  });

  it("a start right after a stop does not wait for the merge and gets a fresh folder", async () => {
    const g = gate();
    const h = harness(root, { registry: async (n, s) => (g.arrive(), await g.open, s.aborted ? undefined : good(n, s)) });
    await h.req({ op: "start", runId: "r1" });
    writeEntry(runCache(h));
    await h.req({ op: "stop", runId: "r1" });
    await g.arrived; // the merge is held
    expect(await h.req({ op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    expect(existsSync(bucketPath(cacacheOf(runCache(h)), KEY))).toBe(false);
    expect(h.events.some((e) => e.kind === "cache-merged")).toBe(false);
    g.release();
    await h.waitFor("cache-merged");
    expect(sharedHas(h)).toBe(true);
    await h.req({ op: "stop", runId: "r1" });
    await h.waitFor("cache-merged", 2);
  });
});

describe("start-up and shutdown with a package cache", () => {
  const leftover = (h: Harness, id: string): string => {
    const dir = runCache(h, id);
    mkdirSync(dir, { recursive: true });
    writeEntry(dir);
    return dir;
  };

  it("keeps the folder of a container that could not be removed, and merges it once the container is gone", async () => {
    const h = harness(root, { registry: good });
    const dir = leftover(h, "r2");
    h.mem.boxes.set(containerName(INSTALL, "r2"), { id: "x", status: "exited", labels: { "scf.install": INSTALL } });
    h.mem.fail.add("rm");
    const first = await startContainerService(h.o);
    await first.close();
    expect(existsSync(dir)).toBe(true);
    expect(sharedHas(h)).toBe(false);
    expect(h.logs.join("\n")).toContain("could not remove the container of run r2");
    h.mem.fail.delete("rm");
    const second = await startContainerService(h.o); // its `rm` works now: the container is gone
    closers.push(() => second.close());
    await h.waitFor("cache-merged");
    expect(sharedHas(h)).toBe(true);
    expect(existsSync(dir)).toBe(false);
  });

  it("keeps the folder of a running container", async () => {
    const h = harness(root, { registry: good });
    const dir = leftover(h, "r2");
    drive(join(h.o.runsDir, "r2")); // its run is still driven
    h.mem.boxes.set(containerName(INSTALL, "r2"), { id: "x", status: "running", labels: { "scf.install": INSTALL, "scf.deadline": String(Date.now() + 600_000) } });
    const svc = await startContainerService(h.o);
    closers.push(() => svc.close());
    expect(existsSync(dir)).toBe(true);
    expect(h.events.some((e) => e.kind === "cache-merged")).toBe(false);
  });

  it("merges the folder of a run whose container is gone, and a pending folder", async () => {
    const h = harness(root, { registry: good });
    const dir = leftover(h, "r3");
    mkdirSync(join(cacheBase(h), "pending"), { recursive: true });
    const svc = await startContainerService(h.o);
    closers.push(() => svc.close());
    await h.waitFor("cache-merged");
    expect(existsSync(dir)).toBe(false);
    expect(sharedHas(h)).toBe(true);
  });

  it("close during a held merge returns after the merge has stopped, and the next service starts cleanly", async () => {
    const g = gate();
    const h = harness(root, { registry: (n, s) => new Promise((resolve) => (g.arrive(), s.addEventListener("abort", () => resolve(undefined)), void n)) });
    const svc = await startContainerService(h.o);
    expect(await containerRequest(h.o.socketPath, { op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    writeEntry(runCache(h));
    expect(await containerRequest(h.o.socketPath, { op: "stop", runId: "r1" })).toEqual({ ok: true, state: "stopped" });
    await g.arrived;
    await svc.close();
    expect(readdirSync(join(cacheBase(h), "shared", "npm", "_cacache", "tmp"))).toEqual([]);
    expect(sharedHas(h)).toBe(false);
    expect(readdirSync(join(cacheBase(h), "pending")).length).toBe(1);
    const next = harness(root, { registry: good });
    const again = await startContainerService({ ...h.o, registry: good, onEvent: next.o.onEvent });
    closers.push(() => again.close());
    await next.waitFor("cache-merged");
    expect(sharedHas(h)).toBe(true);
    expect(readdirSync(join(cacheBase(h), "pending"))).toEqual([]);
    expect(NAME).toContain("r1");
  });
});
