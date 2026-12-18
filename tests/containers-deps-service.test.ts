// The dependency volumes of a start (#1573): the service mounts only what was asked, what passes its own checks, and only for a labelled image.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEPS_VOLUME_LABEL } from "../src/containers/deps-volume.js";
import { ContainerResponseSchema } from "../src/containers/requests.js";
import { harness, makeRoot, type Harness } from "./containers-helpers.js";

const root = makeRoot();
afterAll(() => rmSync(root, { recursive: true, force: true }));

const IMAGE = "example.invalid/scf-run:test";

/** A run whose workspace holds a checkout that qualifies, and the image with (or without) the label. */
function make(label = true): Harness {
  const h = harness(root);
  const ws = join(h.runDir, "workspace");
  mkdirSync(join(ws, ".git"));
  mkdirSync(join(ws, "node_modules"));
  for (const f of ["package.json", "package-lock.json"]) writeFileSync(join(ws, f), "{}");
  h.mem.images.add(IMAGE);
  if (label) h.mem.imageLabels.set(IMAGE, { [DEPS_VOLUME_LABEL]: "1" });
  return h;
}
const volumes = (h: Harness): string[] => {
  const args = h.mem.calls.find((c) => c[0] === "run") ?? [];
  return args.filter((a, i) => args[i - 1] === "--mount" && a.startsWith("type=volume"));
};
const start = async (h: Harness, extra: object) => ContainerResponseSchema.parse(await h.req({ op: "start", runId: "r1", ...extra }));

describe("a start with dependency folders", () => {
  it("mounts a volume for each asked folder that qualifies, and names them in the answer", async () => {
    const h = make();
    expect(await start(h, { deps: ["node_modules", "repo/node_modules"] })).toEqual({ ok: true, state: "running", deps: ["node_modules"] });
    expect(volumes(h)).toEqual(["type=volume,target=/work/node_modules"]);
  });

  it("answers an empty list for a request without folders, so the engine knows the image can", async () => {
    const h = make();
    expect(await start(h, { deps: [] })).toEqual({ ok: true, state: "running", deps: [] });
    expect(volumes(h)).toEqual([]);
  });

  it("gives no volume and no answer for an image without the label", async () => {
    const plain = make(false);
    expect(await start(plain, { deps: ["node_modules"] })).toEqual({ ok: true, state: "running" });
    expect(volumes(plain)).toEqual([]);
  });

  it("refuses the start when the label cannot be read, and runs nothing: no silent loss of the volumes", async () => {
    const h = make();
    const inner = h.o.docker;
    h.o.docker = async (args, timeoutMs, signal, input) =>
      args.some((a) => a.includes(DEPS_VOLUME_LABEL)) ? { code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon", timedOut: false } : inner(args, timeoutMs, signal, input);
    const got = await h.req({ op: "start", runId: "r1", deps: ["node_modules"] });
    expect(got).toMatchObject({ ok: false, error: expect.stringMatching(/dependency volumes/) });
    expect(h.mem.calls.filter((c) => c[0] === "run")).toEqual([]);
  });

  it("starts without volumes when the image is not on this computer yet: `docker run` pulls it", async () => {
    const h = make();
    h.mem.images.delete(IMAGE);
    expect(await start(h, { deps: ["node_modules"] })).toEqual({ ok: true, state: "running" });
    expect(volumes(h)).toEqual([]);
  });

  it("gives no volume to a request without deps (an older engine)", async () => {
    const h = make();
    expect(await start(h, {})).toEqual({ ok: true, state: "running" });
    expect(volumes(h)).toEqual([]);
  });

  it("gives no volume for a filled folder or one that is not there", async () => {
    const filled = make();
    writeFileSync(join(filled.runDir, "workspace", "node_modules", "a"), "x");
    expect(await start(filled, { deps: ["node_modules"] })).toMatchObject({ ok: true, deps: [] });
    expect(volumes(filled)).toEqual([]);
    const missing = make();
    rmSync(join(missing.runDir, "workspace", "node_modules"), { recursive: true });
    expect(await start(missing, { deps: ["node_modules"] })).toMatchObject({ ok: true, deps: [] });
  });

  it("refuses a folder that is not on the fixed list, and one named twice", async () => {
    const h = make();
    expect(await h.req({ op: "start", runId: "r1", deps: ["../node_modules"] })).toMatchObject({ ok: false });
    expect(await h.req({ op: "start", runId: "r1", deps: ["node_modules", "node_modules"] })).toMatchObject({ ok: false });
    expect(h.mem.calls.filter((c) => c[0] === "run")).toEqual([]);
  });

  it("never gives the GitHub container a volume", async () => {
    const h = make();
    await start(h, { deps: ["node_modules"] });
    mkdirSync(join(h.runDir, "container-github", "requests"), { recursive: true });
    mkdirSync(join(h.runDir, "container-github", "results"), { recursive: true });
    expect(await h.req({ op: "github-start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    const github = h.mem.calls.filter((c) => c[0] === "run")[1] ?? [];
    expect(github.join(" ")).toContain("scf.role=github");
    expect(github.join(" ")).not.toContain("type=volume");
  });
});
