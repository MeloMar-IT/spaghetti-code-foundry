import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { inContainer } from "../platform/setup.js";
import { imageBuildArgs, imageBuildBaseArgs, imageInspectArgs, imagePinArgs, imagePullArgs, imageRmArgs, imageTagArgs } from "./args.js";
import { PACKAGE_ROOT, baseRunImage, candidateRunImage, localImagesDir, localRunImage, readRelease } from "./run-image.js";
import { type DockerExec, dockerExec } from "./service.js";

/**
 * `scf images build` (#1461): the local run image. It pulls the published base run image of this version and adds Claude Code
 * at the version pinned for this release (Anthropic's npm package). It never pushes: Claude Code is not redistributed.
 */

export type BuildStep = "read the release" | "build the base run image" | "pull the base run image" | "install Claude Code" | "check the new image" | "tag the new image";

export interface BuildDeps {
  docker: DockerExec;
  /** The package root (it holds `package.json` and `images/local`); default: this package. */
  root?: string;
  log?: (line: string) => void;
  /** Build the base run image from `images/run` of the package instead of pulling the published one (a release that is not published). */
  source?: boolean;
}

/** The lines `NAME=value` of `images/run/versions.env`; a comment or an empty line is skipped. */
export function readVersions(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = /^([A-Z][A-Z0-9_]*)=(\S+)\s*$/.exec(line);
    if (m?.[1] && m[2]) out[m[1]] = m[2];
  }
  return out;
}

export type BuildResult =
  | { ok: true; image: string; base: string; claudeCode: string }
  | { ok: false; step: BuildStep; error: string; image?: string; before?: string };

const INSPECT_MS = 30_000;
const PULL_MS = 15 * 60_000;
const BUILD_MS = 30 * 60_000;
const MAX_ERROR_CHARS = 500;

const tail = (s: string): string => s.trim().slice(-MAX_ERROR_CHARS);
const idOf = (stdout: string): string => stdout.trim().split("\n").pop() ?? "";

/** The text of a failed docker call: its last lines, or the timeout. */
function why(r: { stderr: string; stdout: string; timedOut: boolean }): string {
  return r.timedOut ? "docker did not answer in time" : tail(r.stderr || r.stdout) || "docker failed";
}

/**
 * Pulls the base, builds on it under a candidate tag, checks the candidate, and only then moves `scf-run:<version>` onto it.
 * The run image's tag is never moved before the check, so every failure before the promotion leaves the earlier image in use.
 * Nothing here is pushed.
 */
export async function buildRunImage(d: BuildDeps): Promise<BuildResult> {
  const root = d.root ?? PACKAGE_ROOT;
  const log = d.log ?? ((): void => undefined);
  const release = readRelease(root);
  if ("error" in release) return { ok: false, step: "read the release", error: release.error };
  const image = localRunImage(release.version);
  const candidate = candidateRunImage(release.version);
  const base = baseRunImage(release.version);
  const dockerfile = join(localImagesDir(root), "run.Dockerfile");
  if (!existsSync(dockerfile)) return { ok: false, step: "read the release", error: "images/local/run.Dockerfile is missing", image };

  const old = await d.docker(imageInspectArgs(image), INSPECT_MS);
  const before = old.code === 0 && !old.timedOut ? idOf(old.stdout) : undefined;
  const failed = (step: BuildStep, error: string): BuildResult => ({ ok: false, step, error, image, ...(before ? { before } : {}) });
  if (d.source) {
    const runDir = join(root, "images", "run");
    const file = join(runDir, "base.Dockerfile");
    const versions = join(runDir, "versions.env");
    if (!existsSync(file) || !existsSync(versions)) return failed("build the base run image", "images/run/base.Dockerfile or images/run/versions.env is missing");
    log(`Building ${base} from images/run (this release is not published) …`);
    const baseBuilt = await d.docker(imageBuildBaseArgs({ dockerfile: file, context: runDir, versions: readVersions(versions), version: release.version, tag: base }), BUILD_MS);
    if (baseBuilt.code !== 0 || baseBuilt.timedOut) return failed("build the base run image", why(baseBuilt));
  } else {
    log(`Pulling ${base} …`);
    const pulled = await d.docker(imagePullArgs(base), PULL_MS);
    if (pulled.code !== 0 || pulled.timedOut) return failed("pull the base run image", why(pulled));
  }
  log(`Adding Claude Code ${release.claudeCode} …`);
  const built = await d.docker(imageBuildArgs({ dockerfile, context: localImagesDir(root), base, claudeCodeVersion: release.claudeCode, tag: candidate }), BUILD_MS);
  if (built.code !== 0 || built.timedOut) return failed("install Claude Code", why(built));
  const checked = await d.docker(imageInspectArgs(candidate), INSPECT_MS);
  if (checked.code !== 0 || checked.timedOut) return failed("check the new image", why(checked));
  const promoted = await d.docker(imageTagArgs(candidate, image), INSPECT_MS);
  if (promoted.code !== 0 || promoted.timedOut) return failed("tag the new image", why(promoted));
  // the candidate's tag is not needed any more; a failure to remove it leaves a spare tag, not a wrong run image
  await d.docker(imageRmArgs(candidate), INSPECT_MS);
  return { ok: true, image, base, claudeCode: release.claudeCode };
}

export type RunImageFetch = { ok: true; image: string; built: boolean } | { ok: false; error: string };

/**
 * Makes sure the run image of the release at `d.root` is on this computer (#1463): nothing is pulled or built when
 * `scf-run:<version>` is there with the pin of the release. Never throws.
 */
export async function fetchRunImage(d: BuildDeps): Promise<RunImageFetch> {
  try {
    const root = d.root ?? PACKAGE_ROOT;
    const release = readRelease(root);
    if ("error" in release) return { ok: false, error: release.error };
    const image = localRunImage(release.version);
    const have = await d.docker(imagePinArgs(image), INSPECT_MS);
    if (have.code === 0 && !have.timedOut && have.stdout.trim() === release.claudeCode) return { ok: true, image, built: false };
    const r = await buildRunImage({ ...d, root });
    return r.ok ? { ok: true, image: r.image, built: true } : { ok: false, error: `the step "${r.step}" failed: ${r.error}` };
  } catch (e) {
    return { ok: false, error: tail(e instanceof Error ? e.message : String(e)) || "unexpected error" };
  }
}

export interface ImagesCommandDeps {
  docker?: DockerExec;
  env?: NodeJS.ProcessEnv;
  platform?: string;
  root?: string;
}

/** `scf images build`: returns the exit code. */
export async function imagesCommand(args: string[], io: { out(s: string): void }, deps?: ImagesCommandDeps): Promise<number> {
  const d = deps ?? {};
  if (args[0] !== "build" || args.length > 2 || (args.length === 2 && args[1] !== "--from-source")) {
    io.out("Usage: scf images build [--from-source]   (--from-source builds the base run image from this code instead of pulling the published one)");
    return 2;
  }
  if (inContainer(d.env ?? process.env)) {
    io.out("The run image is for runs on the host. In Compose, build the server image instead: docker compose build --pull");
    return 1;
  }
  if ((d.platform ?? process.platform) === "win32") {
    io.out("Run images are not available on Windows.");
    return 1;
  }
  const r = await buildRunImage({ docker: d.docker ?? dockerExec("docker"), ...(d.root ? { root: d.root } : {}), ...(args[1] === "--from-source" ? { source: true } : {}), log: io.out });
  if (r.ok) {
    io.out(`Built ${r.image} from ${r.base} with Claude Code ${r.claudeCode}. It stays on this computer and is never pushed.`);
    return 0;
  }
  // every failure happens before the run image's tag moves, so the image used before (if any) is still the one in use
  const kept = r.before
    ? `The run image used before stays in use: ${r.image}.`
    : "There was no run image before; runs in containers refuse to start until a build works.";
  io.out(`The run image was not built. The step "${r.step}" failed: ${r.error}. ${kept}`);
  return 1;
}
