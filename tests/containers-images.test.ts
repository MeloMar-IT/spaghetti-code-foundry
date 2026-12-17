// `scf images build` and the local run image (#1461): the build sequence with the fake docker script, the pure decisions,
// the files of the repository and the checks of the container service.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { ContainerRefusal, PIN_RE, checkImageCall, imageBuildArgs, imageBuildBaseArgs, imageInspectArgs, imagePinArgs, imagePullArgs, imageRmArgs, imageTagArgs, runImageListArgs } from "../src/containers/args.js";
import { buildRunImage, fetchRunImage, imagesCommand } from "../src/containers/images.js";
import {
  DEFAULT_CONTAINER_IMAGE, IMAGE_MISSING_ERROR, VERSION_MISMATCH_ERROR, baseRunImage, containerImageRefusal, imageMissingText, localRunImage, readRelease, runImageNeeded, runImageOf, versionMismatchText,
} from "../src/containers/run-image.js";
import { ContainerRequestSchema } from "../src/containers/requests.js";
import { type DockerExec, type DockerResult, dockerExec } from "../src/containers/service.js";
import { fetchRunImageInService } from "../src/containers/client.js";
import { harness } from "./containers-helpers.js";

const FAKE_DOCKER = join(import.meta.dirname, "fixtures", "fake-docker.mjs");
const repo = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const root = realpathSync(mkdtempSync("/tmp/scfi-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;

/** A package root with the files of a release. */
function release(over: { version?: string; env?: string | null; dockerfile?: boolean } = {}): string {
  const dir = join(root, `pkg${n++}`);
  mkdirSync(join(dir, "images", "local"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version: over.version ?? "9.8.7" }));
  if (over.env !== null) writeFileSync(join(dir, "images", "local", "versions.env"), over.env ?? "# pin\nCLAUDE_CODE_VERSION=1.2.3\n");
  if (over.dockerfile !== false) writeFileSync(join(dir, "images", "local", "run.Dockerfile"), "");
  return dir;
}

/** The fake docker script with its own state and log files. */
function fake(extra: NodeJS.ProcessEnv = {}, images: Record<string, { id: string }> = {}): { docker: DockerExec; calls: () => string[][]; state: () => { images: Record<string, { id: string; labels?: Record<string, string>; buildArgs?: string[] }> }; dir: string } {
  const dir = join(root, `d${n++}`);
  mkdirSync(dir, { recursive: true });
  const log = join(dir, "log");
  const stateFile = join(dir, "state.json");
  writeFileSync(stateFile, JSON.stringify({ next: 1, boxes: {}, images }));
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra, FAKE_DOCKER_LOG: log, FAKE_DOCKER_STATE: stateFile };
  return {
    docker: dockerExec(process.execPath, [FAKE_DOCKER], env),
    calls: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]) : []),
    state: () => JSON.parse(readFileSync(stateFile, "utf8")),
    dir,
  };
}
/** The same files, with another environment: the earlier state and log are kept. */
const again = (f: ReturnType<typeof fake>, extra: NodeJS.ProcessEnv): DockerExec =>
  dockerExec(process.execPath, [FAKE_DOCKER], { ...process.env, ...extra, FAKE_DOCKER_LOG: join(f.dir, "log"), FAKE_DOCKER_STATE: join(f.dir, "state.json") });

const noPush = (calls: string[][]): void => {
  for (const c of calls) for (const a of c) expect(a === "push" || a.startsWith("--push") || a.startsWith("--output") || a === "-o").toBe(false);
};
const BASE = "ghcr.io/melomar-it/spaghetti-code-foundry-run-base:9.8.7-latest";

describe("scf images build with the fake docker", () => {
  it("reads the pin and version of the release and makes the four calls in order, never a push", async () => {
    const pkg = release();
    const f = fake();
    const r = await buildRunImage({ docker: f.docker, root: pkg });
    expect(r).toEqual({ ok: true, image: "scf-run:9.8.7", base: BASE, claudeCode: "1.2.3" });
    const calls = f.calls();
    expect(calls.map((c) => c.slice(0, 2).join(" "))).toEqual(["image inspect", "pull ghcr.io/melomar-it/spaghetti-code-foundry-run-base:9.8.7-latest", "build --quiet", "image inspect", "tag scf-run:9.8.7-candidate", "image rm"]);
    const context = join(pkg, "images", "local");
    expect(calls[2]).toEqual(imageBuildArgs({ dockerfile: join(context, "run.Dockerfile"), context, base: BASE, claudeCodeVersion: "1.2.3", tag: "scf-run:9.8.7-candidate" }));
    expect(calls[2]).toContain("CLAUDE_CODE_VERSION=1.2.3");
    expect(calls[2]).toContain(`BASE_IMAGE=${BASE}`);
    // the build went to the candidate; the run image's tag moved only after the check, and the candidate's tag is gone
    expect(f.state().images["scf-run:9.8.7"]?.id).toBe("sha256:built1");
    expect(f.state().images["scf-run:9.8.7-candidate"]).toBeUndefined();
    noPush(calls);
  });

  it("--from-source builds the base from images/run with the pinned versions and the base-version label instead of pulling it", async () => {
    const pkg = release();
    mkdirSync(join(pkg, "images", "run"), { recursive: true });
    writeFileSync(join(pkg, "images", "run", "base.Dockerfile"), "");
    writeFileSync(join(pkg, "images", "run", "versions.env"), "# pins\nNODE_VERSION=22.14.0\nGH_SHA256_AMD64=abc123\n\nCODEX_VERSION=0.1.2\n");
    const f = fake();
    const r = await buildRunImage({ docker: f.docker, root: pkg, source: true });
    expect(r).toEqual({ ok: true, image: "scf-run:9.8.7", base: BASE, claudeCode: "1.2.3" });
    const calls = f.calls();
    expect(calls.map((c) => c[0])).toEqual(["image", "build", "build", "image", "tag", "image"]);
    expect(calls.some((c) => c[0] === "pull")).toBe(false);
    const dir = join(pkg, "images", "run");
    expect(calls[1]).toEqual(imageBuildBaseArgs({ dockerfile: join(dir, "base.Dockerfile"), context: dir, versions: { NODE_VERSION: "22.14.0", GH_SHA256_AMD64: "abc123", CODEX_VERSION: "0.1.2" }, version: "9.8.7", tag: BASE }));
    expect(calls[1]).toContain("NODE_VERSION=22.14.0");
    expect(calls[1]).toContain("com.spaghetti-code-foundry.base-version=9.8.7");
    noPush(calls);
  });

  it("--from-source names the step when the base cannot be built, and the command takes only that one option", async () => {
    const pkg = release();
    const f = fake();
    const r = await buildRunImage({ docker: f.docker, root: pkg, source: true });
    expect(r.ok === false && r.step).toBe("build the base run image");
    const out: string[] = [];
    expect(await imagesCommand(["build", "--nope"], { out: (x) => out.push(x) }, { docker: f.docker, root: pkg, env: {}, platform: "darwin" })).toBe(2);
    expect(out.join("\n")).toContain("scf images build [--from-source]");
  });

  it("keeps the earlier image when the pull fails, names the step, and builds after a retry", async () => {
    const pkg = release();
    const f = fake({ FAKE_DOCKER_FAIL: "pull" }, { "scf-run:9.8.7": { id: "sha256:old" } });
    const out: string[] = [];
    expect(await imagesCommand(["build"], { out: (s) => out.push(s) }, { docker: f.docker, root: pkg, env: {}, platform: "darwin" })).toBe(1);
    expect(out.join("\n")).toMatch(/step "pull the base run image" failed/);
    expect(out.join("\n")).toMatch(/stays in use: scf-run:9.8.7/);
    expect(f.calls().some((c) => c[0] === "build")).toBe(false);
    expect(f.state().images["scf-run:9.8.7"]?.id).toBe("sha256:old");
    noPush(f.calls());
    // the failure is gone: the retry builds
    const r = await buildRunImage({ docker: again(f, {}), root: pkg });
    expect(r.ok).toBe(true);
    expect(f.state().images["scf-run:9.8.7"]?.id).toBe("sha256:built1");
  });

  it("keeps the earlier image when the build fails, and builds after a retry", async () => {
    const pkg = release();
    const f = fake({ FAKE_DOCKER_FAIL: "build" }, { "scf-run:9.8.7": { id: "sha256:old" } });
    const r = await buildRunImage({ docker: f.docker, root: pkg });
    expect(r).toMatchObject({ ok: false, step: "install Claude Code", before: "sha256:old" });
    expect(f.state().images["scf-run:9.8.7"]?.id).toBe("sha256:old");
    noPush(f.calls());
    expect((await buildRunImage({ docker: again(f, {}), root: pkg })).ok).toBe(true);
    expect(f.state().images["scf-run:9.8.7"]?.id).toBe("sha256:built1");
  });

  it("keeps the earlier tag when the check of the candidate fails, because the tag is moved only after it", async () => {
    const f = fake({ FAKE_DOCKER_FAIL: "inspect-after-build" }, { "scf-run:9.8.7": { id: "sha256:old" } });
    const out: string[] = [];
    expect(await imagesCommand(["build"], { out: (s) => out.push(s) }, { docker: f.docker, root: release(), env: {}, platform: "linux" })).toBe(1);
    const text = out.join("\n");
    expect(text).toMatch(/step "check the new image" failed/);
    expect(text).toMatch(/stays in use: scf-run:9.8.7/);
    expect(f.state().images["scf-run:9.8.7"]?.id).toBe("sha256:old");
    expect(f.calls().some((c) => c[0] === "tag")).toBe(false);
  });

  it("keeps the earlier tag when the promotion fails, and the retry promotes the checked candidate", async () => {
    const pkg = release();
    const f = fake({ FAKE_DOCKER_FAIL: "tag" }, { "scf-run:9.8.7": { id: "sha256:old" } });
    const out: string[] = [];
    expect(await imagesCommand(["build"], { out: (s) => out.push(s) }, { docker: f.docker, root: pkg, env: {}, platform: "linux" })).toBe(1);
    expect(out.join("\n")).toMatch(/step "tag the new image" failed/);
    expect(out.join("\n")).toMatch(/stays in use: scf-run:9.8.7/);
    expect(f.state().images["scf-run:9.8.7"]?.id).toBe("sha256:old");
    expect(f.state().images["scf-run:9.8.7-candidate"]?.id).toBe("sha256:built1");
    noPush(f.calls());
    expect((await buildRunImage({ docker: again(f, {}), root: pkg })).ok).toBe(true);
    expect(f.state().images["scf-run:9.8.7"]?.id).toBe("sha256:built2");
  });

  it("reports a docker that does not answer, and says there was no image before", async () => {
    const slow: DockerExec = async (args) => (args[0] === "pull" ? { code: 1, stdout: "", stderr: "", timedOut: true } : { code: 1, stdout: "", stderr: "Error: No such image: x", timedOut: false });
    const r = await buildRunImage({ docker: slow, root: release() });
    expect(r).toMatchObject({ ok: false, step: "pull the base run image", error: "docker did not answer in time" });
    const out: string[] = [];
    await imagesCommand(["build"], { out: (s) => out.push(s) }, { docker: slow, root: release(), env: {}, platform: "linux" });
    expect(out.join("\n")).toMatch(/There was no run image before/);
  });

  it("stops at a bad release before any docker call", async () => {
    for (const bad of [release({ env: null }), release({ env: "CLAUDE_CODE_VERSION=latest\n" }), release({ env: "CLAUDE_CODE_VERSION=1.2.3\nCLAUDE_CODE_VERSION=1.2.4\n" }), release({ version: "1.0.0+x" }), release({ dockerfile: false })]) {
      const f = fake();
      const r = await buildRunImage({ docker: f.docker, root: bad });
      expect(r).toMatchObject({ ok: false, step: "read the release" });
      expect(f.calls()).toEqual([]);
    }
  });
});

describe("the command", () => {
  it("takes only `build`; refuses inside Compose and on Windows without a docker call", async () => {
    const out: string[] = [];
    const io = { out: (s: string) => out.push(s) };
    const f = fake();
    expect(await imagesCommand([], io, { docker: f.docker, root: release() })).toBe(2);
    expect(await imagesCommand(["push"], io, { docker: f.docker, root: release() })).toBe(2);
    expect(await imagesCommand(["build"], io, { docker: f.docker, root: release(), env: { SCF_CONTAINER: "1" } })).toBe(1);
    expect(out.join("\n")).toMatch(/docker compose build/);
    expect(await imagesCommand(["build"], io, { docker: f.docker, root: release(), env: {}, platform: "win32" })).toBe(1);
    expect(f.calls()).toEqual([]);
  });

  it("prints the result of a good build and returns 0", async () => {
    const out: string[] = [];
    const code = await imagesCommand(["build"], { out: (s) => out.push(s) }, { docker: fake().docker, root: release(), env: {}, platform: "darwin" });
    expect(code).toBe(0);
    expect(out.join("\n")).toMatch(/Built scf-run:9.8.7 from .* with Claude Code 1\.2\.3/);
  });
});

describe("the argument builders", () => {
  const ok = { dockerfile: "/p/images/local/run.Dockerfile", context: "/p/images/local", base: BASE, claudeCodeVersion: "1.2.3", tag: "scf-run:9.8.7" };
  it("refuses a push, an output and an export, in any list", () => {
    expect(() => checkImageCall([...imageBuildArgs(ok), "--push"])).toThrow(ContainerRefusal);
    expect(() => checkImageCall(["push", "scf-run:1.0.0"])).toThrow(ContainerRefusal);
    expect(() => checkImageCall(["build", "-o", "type=registry", "/x"])).toThrow(ContainerRefusal);
    expect(() => checkImageCall(["build", "--output=type=image", "/x"])).toThrow(ContainerRefusal);
    expect(() => checkImageCall(["build", "--load=true", "/x"])).toThrow(ContainerRefusal);
    expect(() => checkImageCall(["run", "x"])).toThrow(ContainerRefusal);
    expect(() => checkImageCall(["tag", "scf-run:1.0.0-candidate", "scf-run:1.0.0", "--push"])).toThrow(ContainerRefusal);
    expect(imageTagArgs("scf-run:9.8.7-candidate", "scf-run:9.8.7")).toEqual(["tag", "scf-run:9.8.7-candidate", "scf-run:9.8.7"]);
    expect(imageRmArgs("scf-run:9.8.7-candidate")).toEqual(["image", "rm", "scf-run:9.8.7-candidate"]);
    expect(imageInspectArgs("scf-run:1.0.0")).toEqual(["image", "inspect", "--format", "{{.Id}}", "scf-run:1.0.0"]);
    expect(imagePullArgs(BASE)).toEqual(["pull", BASE]);
  });

  it("refuses bad input", () => {
    expect(() => imageBuildArgs({ ...ok, dockerfile: "run.Dockerfile" })).toThrow(ContainerRefusal);
    expect(() => imageBuildArgs({ ...ok, dockerfile: "/elsewhere/run.Dockerfile" })).toThrow(ContainerRefusal);
    expect(() => imageBuildArgs({ ...ok, claudeCodeVersion: "1.2.3\n--push" })).toThrow(ContainerRefusal);
    expect(() => imageBuildArgs({ ...ok, tag: "Scf-Run:1" })).toThrow(ContainerRefusal);
    expect(() => imageBuildArgs({ ...ok, context: "/p/images/local\n" })).toThrow(ContainerRefusal);
    expect(() => imagePullArgs("UPPER:1")).toThrow(ContainerRefusal);
  });
});

describe("which image a run uses", () => {
  it("is the local image for the default setting, an override as it is, and none without a version", () => {
    expect(runImageOf({ image: DEFAULT_CONTAINER_IMAGE }, "9.8.7")).toEqual({ image: "scf-run:9.8.7", local: true });
    expect(runImageOf({ image: "example.invalid/x:1" }, "9.8.7")).toEqual({ image: "example.invalid/x:1", local: false });
    expect(runImageOf({ image: "example.invalid/x:1" }, undefined)).toEqual({ image: "example.invalid/x:1", local: false });
    expect(runImageOf({ image: DEFAULT_CONTAINER_IMAGE }, undefined)).toBeUndefined();
    expect(localRunImage("1.0.0")).toBe("scf-run:1.0.0");
    expect(baseRunImage("9.8.7")).toBe(BASE);
  });

  it("refuses only a missing local image or an unknown version", () => {
    const on = { runs: "on" as const, image: DEFAULT_CONTAINER_IMAGE };
    expect(containerImageRefusal({ ...on, runs: "off" }, { version: "9.8.7", present: false })).toBeUndefined();
    expect(containerImageRefusal({ ...on, image: "example.invalid/x:1" }, { version: "9.8.7", present: false })).toBeUndefined();
    expect(containerImageRefusal(on, { version: "9.8.7" })).toBeUndefined();
    expect(containerImageRefusal(on, { version: "9.8.7", present: true })).toBeUndefined();
    const missing = containerImageRefusal(on, { version: "9.8.7", present: false });
    expect(missing).toMatch(/scf images build/);
    expect(missing).toContain("scf-run:9.8.7");
    expect(missing).toBe(imageMissingText("scf-run:9.8.7"));
    expect(containerImageRefusal(on, { version: undefined })).toMatch(/cannot be read/);
    expect(versionMismatchText("9.9.0", "9.8.7")).toMatch(/restart `scf containers`/);
  });
});

describe("the files of the repository", () => {
  const NPM = 'npm install -g --registry=https://registry.npmjs.org "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" && claude --version | grep -F "$CLAUDE_CODE_VERSION" && npm cache clean --force';
  it("has a pin and a version that the command can read", () => {
    const r = readRelease();
    expect("error" in r).toBe(false);
    if (!("error" in r)) {
      expect(r.version).toBe((JSON.parse(repo("package.json")) as { version: string }).version);
      expect(PIN_RE.test(r.claudeCode)).toBe(true);
    }
  });

  it("installs Claude Code the same way in both local images, as the node user, without auto updates", () => {
    for (const file of ["images/local/run.Dockerfile", "images/local/server.Dockerfile"]) {
      const text = repo(file);
      expect(text).toContain(NPM);
      expect(text).toContain("DISABLE_AUTOUPDATER=1");
      const lines = text.split("\n").filter((l) => l.trim() !== "" && !l.startsWith("#"));
      expect(lines[lines.length - 1]).toBe("USER node");
    }
    expect(repo("images/local/server.Dockerfile")).toMatch(/^FROM ghcr\.io\/melomar-it\/spaghetti-code-foundry:\$\{SCF_IMAGE_TAG\}$/m);
    expect(repo("images/local/run.Dockerfile")).toMatch(/^FROM \$\{BASE_IMAGE\}$/m);
  });

  it("ships the local images in the package and keeps Claude Code out of images/run", () => {
    expect((JSON.parse(repo("package.json")) as { files: string[] }).files).toContain("images/local");
    expect(repo("images/run/base.Dockerfile").replace(/^#.*$/gm, "")).not.toMatch(/claude-code/);
  });

  it("builds the Compose server image locally from the published image", () => {
    const svc = Object.values((parse(repo("compose.yaml")) as { services: Record<string, { image: string; pull_policy: string; build: { context: string; dockerfile: string; args: Record<string, string> } }> }).services)[0];
    expect(svc?.image).toMatch(/^scf-server:\$\{SCF_IMAGE_TAG/);
    expect(svc?.pull_policy).toBe("build");
    expect(svc?.build.context).toBe("images/local");
    expect(svc?.build.dockerfile).toBe("server.Dockerfile");
    expect(svc?.build.args["SCF_IMAGE_TAG"]).toMatch(/SCF_IMAGE_TAG/);
    expect(repo("compose.yaml")).not.toMatch(/:latest/);
  });
});

describe("the container service and the local image", () => {
  const dflt = { image: DEFAULT_CONTAINER_IMAGE, runs: "on" as const };
  const calls = (h: ReturnType<typeof harness>): string[] => h.mem.calls.map((c) => c.join(" "));

  it("refuses to start without the local image, before it makes a network or a container", async () => {
    const h = harness(root, { version: "9.8.7" }, dflt);
    const r = await h.req({ op: "start", runId: "r1" });
    expect(r).toMatchObject({ ok: false });
    expect(r.ok === false && r.error.startsWith(IMAGE_MISSING_ERROR)).toBe(true);
    expect(r.ok === false && r.error).toMatch(/scf images build/);
    expect(h.mem.calls.some((c) => c[0] === "network" || c[0] === "run" || c[0] === "create")).toBe(false);
  });

  it("uses the local image in the run container and in the proxy when it is there", async () => {
    const h = harness(root, { version: "9.8.7" }, dflt);
    h.mem.images.add("scf-run:9.8.7");
    expect(await h.req({ op: "start", runId: "r1", serverVersion: "9.8.7" })).toMatchObject({ ok: true });
    const mk = h.mem.calls.filter((c) => c[0] === "run" || c[0] === "create");
    expect(mk.length).toBe(2);
    for (const c of mk) expect(c).toContain("scf-run:9.8.7");
  });

  it("refuses a server of another version without any docker call, and accepts a request without a version", async () => {
    const h = harness(root, { version: "9.8.7" }, dflt);
    h.mem.images.add("scf-run:9.8.7");
    const r = await h.req({ op: "start", runId: "r1", serverVersion: "9.9.0" });
    expect(r.ok === false && r.error.startsWith(VERSION_MISMATCH_ERROR)).toBe(true);
    expect(h.mem.calls).toEqual([]);
    expect(await h.req({ op: "start", runId: "r1" })).toMatchObject({ ok: true });
  });

  it("makes no image call for an override image", async () => {
    const h = harness(root, { version: "9.8.7" }, { runs: "on" });
    expect(await h.req({ op: "start", runId: "r1", serverVersion: "9.8.7" })).toMatchObject({ ok: true });
    expect(calls(h).some((c) => c.startsWith("image"))).toBe(false);
  });

  it("answers a docker failure of the check as a docker failure, not as a missing image", async () => {
    const h = harness(root, { version: "9.8.7" }, dflt);
    h.mem.fail.add("image");
    const r = await h.req({ op: "start", runId: "r1" });
    expect(r.ok === false && r.error).toMatch(/docker failed/);
    expect(r.ok === false && r.error).not.toMatch(/scf images build/);
  });

  it("takes the version field in the request schema only when it is a version", () => {
    expect(ContainerRequestSchema.safeParse({ op: "start", runId: "r1", serverVersion: "1.2.3" }).success).toBe(true);
    expect(ContainerRequestSchema.safeParse({ op: "start", runId: "r1", serverVersion: "1.2.3; rm" }).success).toBe(false);
  });
});

const PIN_KEY = "com.spaghetti-code-foundry.claude-code";
type FakeImage = { id: string; labels?: Record<string, string> };

/** An in-process `docker` for the local run image (no process): the calls of the build, the pin label of each image. */
function memImages(seed: Record<string, { id: string; pin?: string }>, o: { failPull?: boolean } = {}) {
  const images = new Map<string, { id: string; pin?: string }>(Object.entries(seed));
  const calls: string[][] = [];
  let builds = 0;
  const done = (code: number, stdout = "", stderr = ""): DockerResult => ({ code, stdout, stderr, timedOut: false });
  const exec: DockerExec = async (args) => {
    calls.push(args);
    const last = args[args.length - 1] ?? "";
    if (args[0] === "image" && args[1] === "inspect") {
      const img = images.get(last);
      if (!img) return done(1, "", `Error response from daemon: No such image: ${last}`);
      return done(0, (args[3] ?? "").includes("Labels") ? `${img.pin ?? ""}\n` : `${img.id}\n`);
    }
    if (args[0] === "pull") return o.failPull ? done(1, "", "Cannot connect to the Docker daemon") : done(0);
    if (args[0] === "build") {
      builds++;
      const tag = args[args.indexOf("--tag") + 1] ?? "";
      const label = args.find((a) => a.startsWith(`${PIN_KEY}=`)) ?? "";
      images.set(tag, { id: `sha256:built${builds}`, pin: label.slice(PIN_KEY.length + 1) });
      return done(0, "sha256:built\n");
    }
    if (args[0] === "tag") {
      const from = images.get(args[1] ?? "");
      if (!from) return done(1, "", "No such image");
      images.set(args[2] ?? "", { ...from });
      return done(0);
    }
    if (args[0] === "image" && args[1] === "rm") {
      images.delete(last);
      return done(0);
    }
    return done(1, "", `unknown command ${args[0] ?? ""}`);
  };
  return { exec, calls, images };
}

describe("the run image of a new version, fetched before a switch (#1463)", () => {
  it("builds the pin and list calls so that they pass the image check and never push", () => {
    expect(imagePinArgs("scf-run:9.8.7")).toEqual(["image", "inspect", "--format", `{{index .Config.Labels "${PIN_KEY}"}}`, "scf-run:9.8.7"]);
    expect(checkImageCall(runImageListArgs())).toEqual(runImageListArgs());
    expect(runImageListArgs().slice(0, 2)).toEqual(["image", "ls"]);
    expect(() => imagePinArgs("UPPER:1")).toThrow(ContainerRefusal);
    noPush([imagePinArgs("scf-run:9.8.7"), runImageListArgs()]);
  });

  it("needs the fetch only for the default image with runs on, and not on Windows", () => {
    expect(runImageNeeded({ runs: "on", image: DEFAULT_CONTAINER_IMAGE }, "linux")).toBe(true);
    expect(runImageNeeded({ runs: "off", image: DEFAULT_CONTAINER_IMAGE }, "linux")).toBe(false);
    expect(runImageNeeded({ runs: "on", image: "example.invalid/own:1" }, "linux")).toBe(false);
    expect(runImageNeeded({ runs: "on", image: DEFAULT_CONTAINER_IMAGE }, "win32")).toBe(false);
  });

  it("makes no pull or build when the image is there with the pin of the release", async () => {
    const f = fake({}, { "scf-run:9.8.7": { id: "sha256:old", labels: { [PIN_KEY]: "1.2.3" } } as FakeImage });
    expect(await fetchRunImage({ docker: f.docker, root: release() })).toEqual({ ok: true, image: "scf-run:9.8.7", built: false });
    expect(f.calls().map((c) => c.slice(0, 2).join(" "))).toEqual(["image inspect"]);
  });

  it("builds when the pin differs or the image is missing, with the build sequence and no push", async () => {
    const other = memImages({ "scf-run:9.8.7": { id: "sha256:old", pin: "1.0.0" } });
    expect(await fetchRunImage({ docker: other.exec, root: release() })).toEqual({ ok: true, image: "scf-run:9.8.7", built: true });
    expect(other.images.get("scf-run:9.8.7")?.pin).toBe("1.2.3");
    // the pin check, then the build's own look at the old tag
    expect(other.calls.map((c) => c.slice(0, 2).join(" "))).toEqual(["image inspect", "image inspect", `pull ${BASE}`, "build --quiet", "image inspect", "tag scf-run:9.8.7-candidate", "image rm"]);
    const none = memImages({});
    expect(await fetchRunImage({ docker: none.exec, root: release() })).toMatchObject({ ok: true, built: true });
    noPush(none.calls);
  });

  it("fails with the step named when the pull fails, and keeps the earlier tag", async () => {
    const m = memImages({ "scf-run:9.8.7": { id: "sha256:old" } }, { failPull: true });
    const r = await fetchRunImage({ docker: m.exec, root: release() });
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.error).toMatch(/^the step "pull the base run image" failed: /);
    expect(m.images.get("scf-run:9.8.7")?.id).toBe("sha256:old");
  });

  it("fails without a docker call when the release cannot be read, and never throws", async () => {
    const m = memImages({});
    expect(await fetchRunImage({ docker: m.exec, root: release({ env: null }) })).toMatchObject({ ok: false });
    expect(m.calls).toEqual([]);
    const boom: DockerExec = () => Promise.reject(new Error("socket closed"));
    expect(await fetchRunImage({ docker: boom, root: release() })).toEqual({ ok: false, error: "socket closed" });
  });
});

describe("the image request of the container service (#1463)", () => {
  it("is a failed fetch, not an error, when the service cannot be reached", async () => {
    const r = await fetchRunImageInService(join(root, "no-such-service.sock"));
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.error).toMatch(/Cannot reach the container service/);
  });

  it("fetches the image of the release staged in its own data folder, and names no path of its own", async () => {
    const h = harness(root, { version: "9.8.7" }, { image: DEFAULT_CONTAINER_IMAGE, runs: "on" });
    // nothing staged: refused before any docker call
    expect(await h.req({ op: "image" })).toMatchObject({ ok: false });
    expect(h.mem.calls).toEqual([]);
    const stage = join(h.data, "self-update-stage");
    mkdirSync(join(stage, "images", "local"), { recursive: true });
    writeFileSync(join(stage, "package.json"), JSON.stringify({ version: "9.8.7" }));
    writeFileSync(join(stage, "images", "local", "versions.env"), "CLAUDE_CODE_VERSION=1.2.3\n");
    writeFileSync(join(stage, "images", "local", "run.Dockerfile"), "");
    // the build starts with the base of the staged release, which proves what was read
    h.mem.pullable.add(baseRunImage("9.8.7"));
    expect(await h.req({ op: "image" })).toEqual({ ok: true, fetched: { image: "scf-run:9.8.7", built: true } });
    expect(h.mem.calls).toContainEqual(["pull", baseRunImage("9.8.7")]);
    expect(h.mem.images.has("scf-run:9.8.7")).toBe(true);
    expect(await h.req({ op: "image", path: "/etc" })).toMatchObject({ ok: false });
  });
});
