// Self-update fetches the run image of the new version before it drains the queue and switches (#1463). Docker is in memory.
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchRunImage, type RunImageFetch } from "../src/containers/images.js";
import { readKeptVersion } from "../src/containers/run-image.js";
import type { DockerExec, DockerResult } from "../src/containers/service.js";
import { RESTART_CODE } from "../src/supervise.js";
import { fixture, removeFixtures, sha7, updater, type Fx } from "./helpers/self-update.js";

vi.setConfig({ testTimeout: 60_000 });
afterEach(removeFixtures);

const MIN = 60_000;
const start = Date.parse("2026-01-01T00:00:00Z");
const PIN_KEY = "com.spaghetti-code-foundry.claude-code";
const V2 = {
  "app.txt": "v2\n",
  "package.json": JSON.stringify({ version: "2.0.0" }),
  "images/local/versions.env": "CLAUDE_CODE_VERSION=1.2.3\n",
  "images/local/run.Dockerfile": "FROM scratch\n",
};

/** The docker of the run image build, in memory: images by tag with their pin label. */
function memDocker() {
  const images = new Map<string, string>();
  const calls: string[][] = [];
  const mem = { images, calls, failPull: false };
  const done = (code: number, stdout = "", stderr = ""): DockerResult => ({ code, stdout, stderr, timedOut: false });
  const exec: DockerExec = async (args) => {
    calls.push(args);
    const last = args[args.length - 1] ?? "";
    if (args[0] === "image" && args[1] === "inspect") {
      const pin = images.get(last);
      return pin === undefined ? done(1, "", `No such image: ${last}`) : done(0, args[3]?.includes("Labels") ? `${pin}\n` : "sha256:x\n");
    }
    if (args[0] === "pull") return mem.failPull ? done(1, "", "Cannot connect to the Docker daemon") : done(0);
    if (args[0] === "build") {
      const label = args.find((a) => a.startsWith(`${PIN_KEY}=`)) ?? "";
      images.set(args[args.indexOf("--tag") + 1] ?? "", label.slice(PIN_KEY.length + 1));
      return done(0);
    }
    if (args[0] === "tag") images.set(args[2] ?? "", images.get(args[1] ?? "") ?? "");
    if (args[0] === "image" && args[1] === "rm") images.delete(last);
    return done(0);
  };
  return Object.assign(mem, { exec });
}

const testRuns = (logs: string[]): number => logs.filter((l) => l.includes("runs its tests")).length;
const imageLogs = (logs: string[]): string[] => logs.filter((l) => /run image .* could not be fetched/.test(l));

function setup(f: Fx, over: { runs?: boolean } = {}) {
  const docker = memDocker();
  let clock = start;
  let enabled = true;
  const t = updater(f, {
    now: () => clock,
    config: () => ({ enabled, repo: "acme/foundry" }),
    // the container service reads the staged commit; here the same folder is read in process
    runImage: { needed: () => over.runs !== false, fetch: () => fetchRunImage({ docker: docker.exec, root: f.stage }) },
  });
  return { t, docker, advance: (ms: number) => { clock += ms; }, off: () => { enabled = false; } };
}

describe("self-update: the run image of the new version", () => {
  it("stays on the running version when the fetch fails, waits, and installs without new tests once Docker works", async () => {
    const f = fixture();
    const v1 = f.head();
    const v2 = f.publish(V2);
    const { t, docker, advance } = setup(f);
    docker.failPull = true;
    t.idle = false;
    await t.u.tick(true);
    t.idle = true;
    await t.u.tick(true);
    expect(t.drained).toBe(0);
    expect(t.exits).toEqual([]);
    expect(f.head()).toBe(v1);
    expect(f.state().tested?.commit).toBe(v2);
    expect(t.u.view().status?.stage).toMatchObject({ kind: "blocked", reason: "image_wait", commit: v2 });
    expect(t.u.view().update?.text).toContain("the run image of its version could not be fetched");
    expect(imageLogs(t.logs).length).toBeGreaterThan(0);
    expect(testRuns(t.logs)).toBe(1);

    // inside the wait no docker call is made
    const before = docker.calls.length;
    advance(19 * MIN);
    await t.u.tick(true);
    expect(docker.calls.length).toBe(before);
    expect(t.drained).toBe(0);

    // after the wait, with Docker back: the image is built, then the drain and the install, and the tests do not run again
    advance(2 * MIN);
    docker.failPull = false;
    await t.u.tick(true);
    expect(docker.images.get("scf-run:2.0.0")).toBe("1.2.3");
    expect(t.drained).toBe(1);
    expect(t.exits).toEqual([RESTART_CODE]);
    expect(f.head()).toBe(v2);
    expect(testRuns(t.logs)).toBe(1);
    expect(t.logs.some((l) => l.includes(`the run image scf-run:2.0.0 of ${sha7(v2)} is ready (built)`))).toBe(true);
  });

  it("switches nothing when the version it replaces cannot be recorded, and says why", async () => {
    const f = fixture();
    f.takeIn(f.publish({ "package.json": JSON.stringify({ version: "1.0.0" }) }));
    const before = f.head();
    f.publish(V2);
    mkdirSync(join(dirname(f.file), "run-image-keep.json")); // a folder where the file goes: the write cannot work
    const { t, docker } = setup(f);
    docker.images.set("scf-run:2.0.0", "1.2.3");
    await t.u.tick(true); // tested and drained
    await t.u.tick(true); // the install is refused
    expect(t.exits).not.toContain(RESTART_CODE);
    expect(f.head()).toBe(before);
    expect(f.state().pending).toBeUndefined();
    expect(t.u.view().status?.stage).toMatchObject({ kind: "blocked", reason: "image_wait" });
    expect(t.u.view().update?.text).toContain("could not be recorded");
  });

  it("keeps the run image of the version it replaces, for a way back (#1463)", async () => {
    const f = fixture();
    // the checkout runs version 1.0.0, then main moves on to 2.0.0
    f.takeIn(f.publish({ "package.json": JSON.stringify({ version: "1.0.0" }) }));
    const v2 = f.publish(V2);
    const { t, docker } = setup(f);
    docker.images.set("scf-run:2.0.0", "1.2.3");
    await t.u.tick(true); // tested and drained
    await t.u.tick(true); // installed
    expect(t.exits).toEqual([RESTART_CODE]);
    expect(f.head()).toBe(v2);
    expect(readKeptVersion(dirname(f.file))).toBe("1.0.0");
  });

  it("fetches nothing and installs as before when no run image is needed", async () => {
    const f = fixture();
    const v2 = f.publish({ "app.txt": "v2\n" });
    const { t, docker } = setup(f, { runs: false });
    await t.u.tick(true); // tested and drained
    await t.u.tick(true); // installed
    expect(docker.calls).toEqual([]);
    expect(t.exits).toEqual([RESTART_CODE]);
    expect(f.head()).toBe(v2);
  });

  /** A fetch that waits until the test lets it end. */
  function deferred() {
    let release: (r: RunImageFetch) => void = () => undefined;
    let called: () => void = () => undefined;
    const wasCalled = new Promise<void>((resolve) => { called = resolve; });
    const fetch = (): Promise<RunImageFetch> => {
      called();
      return new Promise((resolve) => { release = resolve; });
    };
    return { fetch, wasCalled, release: (r: RunImageFetch) => release(r) };
  }
  const good: RunImageFetch = { ok: true, image: "scf-run:2.0.0", built: true };

  it("does not drain, install or exit when self-update is switched off during a fetch of a fresh tested commit", async () => {
    const f = fixture();
    const v1 = f.head();
    f.publish(V2);
    const d = deferred();
    let enabled = true;
    const t = updater(f, { config: () => ({ enabled, repo: "acme/foundry" }), runImage: { needed: () => true, fetch: d.fetch } });
    const round = t.u.tick(true);
    await d.wasCalled;
    enabled = false;
    d.release(good);
    await round;
    expect(t.drained).toBe(0);
    expect(t.exits).toEqual([]);
    expect(f.head()).toBe(v1);
  });

  it("does not drain, install or exit when self-update is switched off during a fetch of a saved tested commit", async () => {
    const f = fixture();
    const v1 = f.head();
    const v2 = f.publish(V2);
    const d = deferred();
    let clock = start;
    let enabled = true;
    let first = true;
    const t = updater(f, {
      now: () => clock,
      config: () => ({ enabled, repo: "acme/foundry" }),
      runImage: { needed: () => true, fetch: () => (first ? Promise.resolve<RunImageFetch>({ ok: false, error: "no docker" }) : d.fetch()) },
    });
    await t.u.tick(true); // tested, but its image could not be fetched
    expect(f.state().tested?.commit).toBe(v2);
    first = false;
    clock += 21 * MIN;
    const round = t.u.tick(true); // the saved tested commit: the "ready" branch
    await d.wasCalled;
    enabled = false;
    d.release(good);
    await round;
    expect(t.drained).toBe(0);
    expect(t.exits).toEqual([]);
    expect(f.head()).toBe(v1);
  });
});
