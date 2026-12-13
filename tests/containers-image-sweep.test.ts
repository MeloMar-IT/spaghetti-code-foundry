// The cleanup of old local run images (#1463): the keep rule, the runs that hold an image, and the failures. Docker is in memory.
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { claimTag, compareImageVersions, parseClaimList, parseRunImageList, runImagesToRemove, sweepRunImages, type LocalRunImage } from "../src/containers/image-sweep.js";
import { DEFAULT_CONTAINER_IMAGE, readKeptVersion, writeKeptVersion } from "../src/containers/run-image.js";
import { sweepContainers } from "../src/containers/service.js";
import { RESTART_INTERRUPTED } from "../src/engine/running.js";
import { INSTALL, addRun, harness, imageId, makeRoot } from "./containers-helpers.js";

const root = makeRoot();
afterAll(() => rmSync(root, { recursive: true, force: true }));
const live: ReturnType<typeof harness>[] = [];
afterEach(() => {
  for (const h of live.splice(0)) for (const r of h.st.runs.values()) if (r.timer) clearTimeout(r.timer);
});

const tag = (v: string): string => `scf-run:${v}`;
const image = (v: string): LocalRunImage => ({ tag: tag(v), version: v, id: imageId(tag(v)) });
const OTHER = "fedcba9876543210fedcba9876543210";
/** A claim of an install on the image of a version. */
const claim = (h: ReturnType<typeof harness>, version: string, install: string = INSTALL): void => {
  h.mem.images.add(claimTag(version, install));
  h.mem.tagIds.set(claimTag(version, install), imageId(tag(version)));
};
/** Images that this install claimed earlier (it ran each of those versions). */
const make = (own: string, versions: string[]) => {
  const h = harness(root, { version: own });
  live.push(h);
  for (const v of versions) {
    h.mem.images.add(tag(v));
    claim(h, v);
  }
  return h;
};
const rms = (h: ReturnType<typeof harness>): string[] => h.mem.calls.filter((c) => c[0] === "image" && c[1] === "rm" && c[2]?.startsWith("scf-run:")).map((c) => c[2] ?? "");
const left = (h: ReturnType<typeof harness>): string[] => [...h.mem.images].filter((i) => i.startsWith("scf-run:")).sort((a, b) => compareImageVersions(a.slice(8), b.slice(8)));
/** A run that stores the image of a version, with a status (and a reason). */
const holder = (h: ReturnType<typeof harness>, id: string, version: string, status: string, reason?: string): void => {
  addRun(h, id, { status, ...(reason ? { reason } : {}), containerImage: { ref: tag(version), id: imageId(tag(version)) } });
};

describe("reading the image list", () => {
  it("takes only `scf-run:<version> sha256:<64 hex>` and skips candidates and other lines", () => {
    const id = imageId("x");
    const out = parseRunImageList(
      [`scf-run:1.0.0 ${id}`, `scf-run:1.0.0-candidate ${id}`, `scf-run:1.1.0-rc.1 ${id}`, `other:1.0.0 ${id}`, "scf-run:2.0.0 sha256:abc", "scf-run:latest " + id, "scf-run:3.0.0", "", `scf-run:4.0.0 ${id} x`].join("\n"),
    );
    expect(out.map((i) => i.tag)).toEqual(["scf-run:1.0.0", "scf-run:1.1.0-rc.1"]);
  });

  it("orders versions by number, and a release above its prerelease", () => {
    expect(compareImageVersions("1.10.0", "1.9.0")).toBe(1);
    expect(compareImageVersions("2.0.0", "2.0.0-rc.1")).toBe(1);
    expect(compareImageVersions("2.0.0-rc.1", "2.0.0-rc.2")).toBe(-1);
    expect(compareImageVersions("1.2.3", "1.2.3")).toBe(0);
  });
});

describe("which images go", () => {
  const none = new Set<string>();
  it("keeps its own version, the two below it and every newer one", () => {
    const all = ["0.5.0", "1.0.0", "1.5.0", "2.0.0", "3.0.0"].map(image);
    expect(runImagesToRemove(all, { own: "2.0.0", held: none }).map((i) => i.version)).toEqual(["0.5.0"]);
    expect(runImagesToRemove(["1.0.0", "2.0.0", "3.0.0"].map(image), { own: "3.0.0", held: none })).toEqual([]);
  });

  it("keeps an image that a run holds", () => {
    const all = ["0.5.0", "0.6.0", "1.0.0", "1.5.0", "2.0.0"].map(image);
    expect(runImagesToRemove(all, { own: "2.0.0", held: new Set([imageId(tag("0.5.0"))]) }).map((i) => i.version)).toEqual(["0.6.0"]);
  });
});

describe("the sweep of the container service", () => {
  it("removes the tag that nothing needs, keeps the rest, and logs the tag", async () => {
    const h = make("2.0.0", ["0.5.0", "1.0.0", "1.5.0", "2.0.0", "3.0.0"]);
    await sweepContainers(h.o, h.st);
    expect(rms(h)).toEqual([tag("0.5.0")]);
    expect(left(h)).toEqual(["1.0.0", "1.5.0", "2.0.0", "3.0.0"].map(tag));
    expect(h.logs.some((l) => l.includes("removed the run image scf-run:0.5.0"))).toBe(true);
  });

  it("keeps the image of every run in the runs folders, whatever its status, and removes the one no run holds", async () => {
    const h = make("5.0.0", ["0.1.0", "0.2.0", "0.3.0", "0.4.0", "0.5.0", "0.6.0", "0.7.0", "3.0.0", "4.0.0", "5.0.0"]);
    holder(h, "w1", "0.1.0", "waiting");
    holder(h, "s1", "0.2.0", "stopped");
    holder(h, "f1", "0.3.0", "failed");
    holder(h, "i1", "0.4.0", "cancelled", RESTART_INTERRUPTED); // its container is gone, and it is resumed
    holder(h, "ok", "0.5.0", "succeeded");
    holder(h, "c1", "0.6.0", "cancelled", "cancelled by a person");
    await sweepContainers(h.o, h.st);
    // a cancelled run can be resumed and a succeeded run run again from a step: both still hold theirs
    expect(rms(h)).toEqual([tag("0.7.0")]);
    expect(left(h)).toEqual(["0.1.0", "0.2.0", "0.3.0", "0.4.0", "0.5.0", "0.6.0", "3.0.0", "4.0.0", "5.0.0"].map(tag));
  });

  it("removes nothing, and logs once, when a run record cannot be read", async () => {
    const h = make("5.0.0", ["0.1.0", "3.0.0", "4.0.0", "5.0.0"]);
    mkdirSync(join(h.data, "runs", "bad"), { recursive: true });
    writeFileSync(join(h.data, "runs", "bad", "run.json"), "{ not json");
    await sweepContainers(h.o, h.st);
    await sweepContainers(h.o, h.st);
    expect(rms(h)).toEqual([]);
    expect(h.logs.filter((l) => l.includes("no run image is removed"))).toHaveLength(1);
    expect(h.logs.join("\n")).toContain("bad");
  });

  it("removes nothing when a workspace folder cannot be listed", async () => {
    if (process.getuid?.() === 0) return; // root reads everything
    const h = make("5.0.0", ["0.1.0", "3.0.0", "4.0.0", "5.0.0"]);
    const folder = join(h.data, "workspaces");
    mkdirSync(folder, { recursive: true });
    chmodSync(folder, 0o000);
    try {
      await sweepContainers(h.o, h.st);
    } finally {
      chmodSync(folder, 0o755);
    }
    expect(rms(h)).toEqual([]);
    expect(h.logs.some((l) => l.includes("no run image is removed"))).toBe(true);
  });

  it("reads no run record when the version rule leaves nothing to remove", async () => {
    const h = make("3.0.0", ["1.0.0", "2.0.0", "3.0.0"]);
    mkdirSync(join(h.data, "runs", "bad"), { recursive: true });
    writeFileSync(join(h.data, "runs", "bad", "run.json"), "{ not json");
    await sweepContainers(h.o, h.st);
    expect(rms(h)).toEqual([]);
    expect(h.logs.some((l) => l.includes("no run image is removed"))).toBe(false);
  });

  it("logs a refusal of Docker for an image that a container uses, and goes on with the others", async () => {
    const h = make("5.0.0", ["0.1.0", "0.2.0", "3.0.0", "4.0.0", "5.0.0"]);
    h.mem.boxes.set("other-box", { id: "id1", status: "running", labels: {}, image: tag("0.1.0") });
    await sweepContainers(h.o, h.st);
    expect(rms(h).sort((a, b) => a.localeCompare(b))).toEqual([tag("0.1.0"), tag("0.2.0")]);
    expect(h.logs.some((l) => l.includes("could not remove the run image scf-run:0.1.0"))).toBe(true);
    expect(left(h)).toContain(tag("0.1.0"));
    expect(left(h)).not.toContain(tag("0.2.0"));
  });

  it("logs a failing list, and neither the sweep nor the start-up pass throws", async () => {
    const h = make("5.0.0", ["0.1.0", "3.0.0", "4.0.0", "5.0.0"]);
    h.mem.fail.add("image");
    await expect(sweepContainers(h.o, h.st, true)).resolves.toBeUndefined();
    expect(rms(h)).toEqual([]);
    expect(h.logs.some((l) => l.includes("could not list the run images"))).toBe(true);
  });

  it("makes no image call without an own version, and never removes a candidate", async () => {
    const calls: string[][] = [];
    const logs: string[] = [];
    const call = async (args: string[]) => {
      calls.push(args);
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    };
    await sweepRunImages({ call, runsDir: join(root, "none"), own: undefined, log: (l) => logs.push(l) });
    expect(calls).toEqual([]);
    const h = make("5.0.0", ["0.1.0", "3.0.0", "4.0.0", "5.0.0"]);
    h.mem.images.add("scf-run:0.0.1-candidate");
    await sweepContainers(h.o, h.st);
    expect(rms(h)).toEqual([tag("0.1.0")]);
    expect(h.mem.images.has("scf-run:0.0.1-candidate")).toBe(true);
  });
});

describe("the version an update replaced (#1463)", () => {
  it("is kept in a file of the data folder, and an unreadable file is not a version", () => {
    const dir = join(root, "kept-file");
    mkdirSync(dir, { recursive: true });
    expect(readKeptVersion(dir)).toBeUndefined();
    expect(writeKeptVersion(dir, "1.0.0")).toBe(true);
    expect(readKeptVersion(dir)).toBe("1.0.0");
    expect(writeKeptVersion(dir, "1.0.0; rm")).toBe(false);
    writeFileSync(join(dir, "run-image-keep.json"), '{"version":"latest"}');
    expect(readKeptVersion(dir)).toBe("unreadable");
  });

  it("keeps that version's image when a version was skipped, although two newer ones lie between", () => {
    const all = ["1.0.0", "2.0.0", "3.0.0"].map(image);
    expect(runImagesToRemove(all, { own: "4.0.0", held: new Set(), replaced: "1.0.0" })).toEqual([]);
    expect(runImagesToRemove(all, { own: "4.0.0", held: new Set() }).map((i) => i.version)).toEqual(["1.0.0"]);
  });

  it("is honoured by the sweep, and an unreadable file removes nothing", async () => {
    const h = make("4.0.0", ["1.0.0", "2.0.0", "3.0.0", "4.0.0"]);
    writeKeptVersion(h.data, "1.0.0");
    await sweepContainers(h.o, h.st);
    expect(rms(h)).toEqual([]);
    writeFileSync(join(h.data, "run-image-keep.json"), "not json");
    await sweepContainers(h.o, h.st);
    expect(rms(h)).toEqual([]);
    expect(h.logs.some((l) => l.includes("could not read run-image-keep.json"))).toBe(true);
  });
});

describe("a new run after an update", () => {
  it("starts on the image of the service's own version, not on an older one", async () => {
    const h = harness(root, { version: "9.8.7" }, { image: DEFAULT_CONTAINER_IMAGE, runs: "on" });
    live.push(h);
    h.mem.images.add(tag("9.8.6"));
    h.mem.images.add(tag("9.8.7"));
    expect(await h.req({ op: "start", runId: "r1", serverVersion: "9.8.7" })).toMatchObject({ ok: true });
    const made = h.mem.calls.filter((c) => c[0] === "run" || c[0] === "create");
    expect(made.length).toBeGreaterThan(0);
    for (const c of made) {
      expect(c).toContain(tag("9.8.7"));
      expect(c).not.toContain(tag("9.8.6"));
    }
  });
});

describe("several installs on one computer (#1463)", () => {
  const old = ["0.1.0", "3.0.0", "4.0.0", "5.0.0"];

  it("reads the claim tags, and only those", () => {
    const id = imageId("x");
    const out = parseClaimList([`scf-run-claim:1.0.0_${INSTALL} ${id}`, `scf-run-claim:latest_abc ${id}`, `scf-run:1.0.0 ${id}`, `scf-run-claim:1.0.0 ${id}`].join("\n"));
    expect(out).toEqual([{ tag: claimTag("1.0.0", INSTALL), version: "1.0.0", install: INSTALL, id }]);
  });

  it("never removes an image that it did not claim", async () => {
    const h = make("5.0.0", ["3.0.0", "4.0.0", "5.0.0"]);
    h.mem.images.add(tag("0.1.0"));
    claim(h, "0.1.0", OTHER);
    h.mem.images.add(tag("0.2.0")); // claimed by nobody
    await sweepContainers(h.o, h.st);
    expect(rms(h)).toEqual([]);
    expect(left(h)).toEqual(["0.1.0", "0.2.0", "3.0.0", "4.0.0", "5.0.0"].map(tag));
  });

  it("only drops its own claim while another install claims the image", async () => {
    const h = make("5.0.0", old);
    claim(h, "0.1.0", OTHER);
    await sweepContainers(h.o, h.st);
    expect(rms(h)).toEqual([]);
    expect(h.mem.images.has(claimTag("0.1.0", INSTALL))).toBe(false);
    expect(h.mem.images.has(claimTag("0.1.0", OTHER))).toBe(true);
  });

  it("claims its own version and what its runs hold", async () => {
    const h = harness(root, { version: "5.0.0" });
    live.push(h);
    for (const v of ["0.1.0", "0.2.0", "5.0.0"]) h.mem.images.add(tag(v));
    holder(h, "w1", "0.1.0", "waiting");
    await sweepContainers(h.o, h.st);
    expect(h.mem.images.has(claimTag("0.1.0", INSTALL))).toBe(true);
    expect(h.mem.images.has(claimTag("5.0.0", INSTALL))).toBe(true);
    expect(h.mem.images.has(claimTag("0.2.0", INSTALL))).toBe(false);
    expect(rms(h)).toEqual([]);
  });

  it("claims again an image that Docker would not remove", async () => {
    const h = make("5.0.0", old);
    h.mem.boxes.set("other-box", { id: "id1", status: "running", labels: {}, image: tag("0.1.0") });
    await sweepContainers(h.o, h.st);
    expect(left(h)).toContain(tag("0.1.0"));
    expect(h.mem.images.has(claimTag("0.1.0", INSTALL))).toBe(true);
  });
});
