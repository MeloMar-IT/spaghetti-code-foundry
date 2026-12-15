// The own run image of a repository (#1464): the allow list, the pull, the base label and the re-check of a pin. In-memory docker.
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { IMAGE_NOT_ALLOWED_ERROR, IMAGE_NOT_ON_BASE_ERROR, BASE_VERSION_LABEL } from "../src/containers/repo-run-image.js";
import { ContainerRequestSchema } from "../src/containers/requests.js";
import { harness, imageId, makeRoot } from "./containers-helpers.js";

const root = makeRoot();
afterAll(() => rmSync(root, { recursive: true, force: true }));

const REF = `example.invalid/me/java-run:1@sha256:${"a".repeat(64)}`;
const OTHER = `example.invalid/me/java-run:1@sha256:${"b".repeat(64)}`;
const FOUNDRY = "example.invalid/scf-run:test";
const label = (v: string): Record<string, string> => ({ [BASE_VERSION_LABEL]: v });
const make = (allowed: string[] = [REF]) => harness(root, { version: "9.8.7" }, { allowed_images: allowed });
const runs = (h: ReturnType<typeof make>): string[][] => h.mem.calls.filter((c) => c[0] === "run" || c[0] === "create");
/** A stored image of the run; `repo` is the flag set when the image was chosen as a repository's own (#1464). */
const withPin = (h: ReturnType<typeof make>, ref: string, repo = true): void =>
  writeFileSync(join(h.runDir, "run.json"), JSON.stringify({ containerImage: { ref, id: imageId(ref), ...(repo ? { repo: true } : {}) } }));
const start = (h: ReturnType<typeof make>, extra: object = {}) => h.req({ op: "start", runId: "r1", serverVersion: "9.8.7", ...extra });

describe("the request field", () => {
  it("takes a digest reference only", () => {
    const parse = (repoImage: unknown) => ContainerRequestSchema.safeParse({ op: "start", runId: "r1", repoImage }).success;
    expect(parse(REF)).toBe(true);
    expect(parse("example.invalid/me/java-run:1")).toBe(false);
    expect(parse(`${REF}; rm -rf /`)).toBe(false);
    expect(parse(REF.toUpperCase())).toBe(false);
  });
});

describe("a repository image that is allowed", () => {
  it("is used by its digest reference and answered with its base", async () => {
    const h = make();
    h.mem.images.add(REF);
    h.mem.imageLabels.set(REF, label("9.8.7"));
    const r = await start(h, { repoImage: REF });
    expect(r).toEqual({ ok: true, state: "running", image: { ref: REF, id: imageId(REF), repo: true }, imageBase: { ref: REF, version: "9.8.7" } });
    expect(runs(h)[0]).toContain(REF);
  });

  it("is pulled by its digest when Docker has not got it, then its labels are read", async () => {
    const h = make();
    h.mem.pullable.add(REF);
    h.mem.imageLabels.set(REF, label("9.8.7"));
    expect(await start(h, { repoImage: REF })).toMatchObject({ ok: true, imageBase: { ref: REF, version: "9.8.7" } });
    const kinds = h.mem.calls.map((c) => c[0]);
    expect(kinds.indexOf("pull")).toBeGreaterThanOrEqual(0);
    expect(h.mem.calls.find((c) => c[0] === "pull")).toEqual(["pull", REF]);
  });

  it("fails with the Docker error when the pull fails, and makes no container", async () => {
    const h = make();
    const r = await start(h, { repoImage: REF });
    expect(r).toMatchObject({ ok: false });
    expect(JSON.stringify(r)).toContain("docker failed");
    expect(runs(h)).toEqual([]);
    expect(h.mem.networks.size).toBe(0);
  });

  it("is used on an older base, and the answer names that base", async () => {
    const h = make();
    h.mem.images.add(REF);
    h.mem.imageLabels.set(REF, label("9.1.0"));
    expect(await start(h, { repoImage: REF })).toMatchObject({ ok: true, imageBase: { ref: REF, version: "9.1.0" } });
  });

  it("is refused without the base label, naming the image, and makes no container", async () => {
    for (const labels of [undefined, { other: "x" }, label("latest")]) {
      const h = make();
      h.mem.images.add(REF);
      if (labels) h.mem.imageLabels.set(REF, labels);
      const r = await start(h, { repoImage: REF });
      expect(r).toMatchObject({ ok: false, error: expect.stringContaining(IMAGE_NOT_ON_BASE_ERROR) });
      expect(JSON.stringify(r)).toContain(REF);
      expect(runs(h)).toEqual([]);
      expect(h.mem.networks.size).toBe(0);
    }
  });

  it("sends no base to an engine that did not send its version", async () => {
    const h = make();
    h.mem.images.add(REF);
    h.mem.imageLabels.set(REF, label("9.8.7"));
    expect(await h.req({ op: "start", runId: "r1", repoImage: REF })).toEqual({ ok: true, state: "running" });
  });
});

describe("a repository image that is not allowed", () => {
  it.each([[[]], [[OTHER]]])("is refused before any pull, network or run (list %j)", async (list) => {
    const h = make(list);
    h.mem.pullable.add(REF);
    const r = await start(h, { repoImage: REF });
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining(IMAGE_NOT_ALLOWED_ERROR) });
    expect(JSON.stringify(r)).toContain(REF);
    expect(h.mem.calls).toEqual([expect.arrayContaining(["ps"])]); // only the look for an existing container (by its labels)
    expect(h.mem.networks.size).toBe(0);
  });
});

describe("the pin of a run on a repository image", () => {
  it("is used by its id, and the base is read from the stored image", async () => {
    const h = make();
    h.mem.images.add(REF);
    h.mem.imageLabels.set(REF, label("9.1.0"));
    withPin(h, REF);
    expect(await start(h)).toEqual({ ok: true, state: "running", image: { ref: REF, id: imageId(REF), repo: true }, imageBase: { ref: REF, version: "9.1.0" } });
    expect(runs(h)[0]).toContain(imageId(REF));
  });

  it("reports the base of the pinned image by its reference when the repository now names another image, and the pin keeps winning", async () => {
    const h = make([REF, OTHER]);
    h.mem.images.add(REF);
    h.mem.images.add(OTHER);
    h.mem.imageLabels.set(REF, label("9.1.0"));
    h.mem.imageLabels.set(OTHER, label("9.8.7"));
    withPin(h, REF);
    const r = await start(h, { repoImage: OTHER });
    expect(r).toMatchObject({ ok: true, image: { ref: REF, repo: true }, imageBase: { ref: REF, version: "9.1.0" } });
    expect(runs(h)[0]).toContain(imageId(REF));
  });

  it("does not check a stored image that was the global image at its start, even after the global image changed to another digest", async () => {
    const h = harness(root, { version: "9.8.7" }, { image: OTHER, allowed_images: [] });
    h.mem.images.add(REF);
    withPin(h, REF, false);
    expect(await start(h)).toMatchObject({ ok: true, image: { ref: REF } });
  });

  it.each([
    ["the same image is asked for", { repoImage: REF }],
    ["another image is asked for", { repoImage: OTHER }],
    ["none is asked for (the setting was cleared)", {}],
  ])("is refused after the administrator removed it, when %s", async (_what, extra) => {
    const h = make([]);
    h.mem.images.add(REF);
    h.mem.imageLabels.set(REF, label("9.8.7"));
    withPin(h, REF);
    const r = await start(h, extra);
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining(IMAGE_NOT_ALLOWED_ERROR) });
    expect(runs(h)).toEqual([]);
    expect(h.mem.networks.size).toBe(0);
    expect(h.mem.inputs).toEqual([]);
  });

  it("is refused for a container that still runs, before credentials are given, and the container stays", async () => {
    const h = make();
    h.mem.images.add(REF);
    h.mem.imageLabels.set(REF, label("9.8.7"));
    withPin(h, REF);
    expect(await start(h)).toMatchObject({ ok: true });
    const again = harness(root, { version: "9.8.7" }, { allowed_images: [] });
    Object.assign(again.mem, { boxes: h.mem.boxes, images: h.mem.images, networks: h.mem.networks, imageLabels: h.mem.imageLabels });
    withPin(again, REF);
    const r = await start(again, { credentials: [{ id: "git", value: "fake-credential-value" }] });
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining(IMAGE_NOT_ALLOWED_ERROR) });
    expect(again.mem.inputs).toEqual([]);
    expect(h.mem.boxes.size).toBeGreaterThan(0);
    expect(again.mem.calls.some((c) => c[0] === "rm")).toBe(false);
  });

  it("is answered running with its base for a container that still runs and is allowed", async () => {
    const h = make();
    h.mem.images.add(REF);
    h.mem.imageLabels.set(REF, label("9.1.0"));
    withPin(h, REF);
    expect(await start(h)).toMatchObject({ ok: true });
    const made = runs(h).length;
    expect(await start(h)).toEqual({ ok: true, state: "running", imageBase: { ref: REF, version: "9.1.0" } });
    expect(runs(h)).toHaveLength(made);
  });

  it("is never checked against the list when it was not chosen as a repository's image", async () => {
    for (const ref of [FOUNDRY, "example.invalid/old:1"]) {
      const h = make([]);
      h.mem.images.add(ref);
      withPin(h, ref, false);
      expect(await start(h)).toEqual({ ok: true, state: "running", image: { ref, id: imageId(ref) } });
    }
    const digestConfigured = harness(root, { version: "9.8.7" }, { image: REF, allowed_images: [] });
    digestConfigured.mem.images.add(REF);
    withPin(digestConfigured, REF, false);
    expect(await start(digestConfigured)).toMatchObject({ ok: true, image: { ref: REF } });
  });
});

describe("a run without a repository image", () => {
  it("is answered as before: no base", async () => {
    const h = make();
    expect(await start(h)).toEqual({ ok: true, state: "running", image: { ref: FOUNDRY, id: imageId(FOUNDRY) } });
  });
});
