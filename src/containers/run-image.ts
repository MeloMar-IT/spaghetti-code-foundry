import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ContainersConfig } from "../config.js";
import { runFile } from "../engine/state.js";
import { IMAGE_VERSION_RE, PIN_RE } from "./args.js";
import { RunImageSchema, type RunImage } from "./requests.js";

/**
 * The local run image (#1461): which image a run uses and why it is refused. Pure and free of Docker, so the engine, the
 * container service and `scf images build` all name the same image.
 */

/** The default of `containers.image` in config.ts. It now means: use the local run image of this version. */
export const DEFAULT_CONTAINER_IMAGE = "node:22-slim";
/** The published run images (#1460); the owner is the same as in compose.yaml and the image workflow. */
export const PUBLISHED_RUN_PREFIX = "ghcr.io/melomar-it/spaghetti-code-foundry-run";
/** Prefixes of refusals that the engine passes on as they are (no "start `scf containers`" hint). */
export const IMAGE_MISSING_ERROR = "the run image is not on this computer";
export const VERSION_MISMATCH_ERROR = "the container service runs another version";
/** The start of the refusal for a tool the run image lacks (#1465); the engine passes it on as it is. */
export const TOOL_MISSING_ERROR = "the run image has no";
export const TOOLS_UNCHECKED = "the tools of the run image could not be checked";
export const toolMissingText = (tools: readonly string[]): string =>
  `${TOOL_MISSING_ERROR} ${tools.join(", ")}; build the local run image with \`scf images build\`, or set containers.image to an image that has it`;
/** The root of this package (it holds `package.json` and `images/local`). */
export const PACKAGE_ROOT = fileURLToPath(new URL("../..", import.meta.url));
export const localImagesDir = (root: string = PACKAGE_ROOT): string => join(root, "images", "local");

export interface Release {
  version: string;
  claudeCode: string;
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** The version of the package at `root`, or undefined when it cannot be read or is not a plain version. */
export function readPackageVersion(root: string = PACKAGE_ROOT): string | undefined {
  const text = readText(join(root, "package.json"));
  if (text === undefined) return undefined;
  try {
    const v = (JSON.parse(text) as { version?: unknown } | null)?.version;
    return typeof v === "string" && IMAGE_VERSION_RE.test(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

const PIN_PREFIX = "CLAUDE_CODE_VERSION=";

/** The pin in `images/local/versions.env`: exactly one line `CLAUDE_CODE_VERSION=x.y.z`; comment and empty lines are skipped. */
export function readPin(root: string = PACKAGE_ROOT): string | undefined {
  const text = readText(join(localImagesDir(root), "versions.env"));
  if (text === undefined) return undefined;
  const pins = text.split(/\r?\n/).filter((l) => l.startsWith(PIN_PREFIX));
  const value = pins.length === 1 ? (pins[0] ?? "").slice(PIN_PREFIX.length) : "";
  return PIN_RE.test(value) ? value : undefined;
}

/** The release at `root`: its version and the pinned Claude Code version. Never throws. */
export function readRelease(root: string = PACKAGE_ROOT): Release | { error: string } {
  const version = readPackageVersion(root);
  if (version === undefined) return { error: "the version of this package cannot be read from package.json" };
  const claudeCode = readPin(root);
  if (claudeCode === undefined) return { error: "images/local/versions.env has no single line CLAUDE_CODE_VERSION=x.y.z" };
  return { version, claudeCode };
}

let cached: { version: string | undefined } | undefined;
/** The version of this server (read once). */
export function releaseVersion(): string | undefined {
  cached ??= { version: readPackageVersion() };
  return cached.version;
}

export const localRunImage = (version: string): string => `scf-run:${version}`;
/** Where a build lands before it is checked and promoted to the run image tag: the run image's tag moves only after the check. */
export const candidateRunImage = (version: string): string => `scf-run:${version}-candidate`;
export const baseRunImage = (version: string): string => `${PUBLISHED_RUN_PREFIX}-base:${version}-latest`;

/** The image a run container uses: the local one for the default setting, else the setting as it is. */
export function runImageOf(c: Pick<ContainersConfig, "image">, version: string | undefined): { image: string; local: boolean } | undefined {
  if (c.image !== DEFAULT_CONTAINER_IMAGE) return { image: c.image, local: false };
  return version === undefined ? undefined : { image: localRunImage(version), local: true };
}

export const imageMissingText = (image: string): string => `${IMAGE_MISSING_ERROR}: ${image}; build it with \`scf images build\``;
export const versionMismatchText = (server: string, service: string): string =>
  `${VERSION_MISMATCH_ERROR} (${service}) than the server (${server}); restart \`scf containers\``;

/**
 * Why runs cannot start in a container with this image setting, or undefined. Only two cases: the local run image is missing
 * (`present === false`, known by the service), or the version is unknown so the image has no name.
 */
export function containerImageRefusal(c: Pick<ContainersConfig, "image" | "runs">, o: { version: string | undefined; present?: boolean }): string | undefined {
  if (c.runs !== "on") return undefined;
  const chosen = runImageOf(c, o.version);
  if (!chosen) return "the version of this server cannot be read, so its run image is not known; set containers.image to an image with git, gh, Codex and Claude Code";
  if (chosen.local && o.present === false) return imageMissingText(chosen.image);
  return undefined;
}

/** The first 12 hex characters of an image id, with `sha256:`. */
export const shortImageId = (id: string): string => id.slice(0, 19);

/**
 * The image stored with a run (#1462), read from its run.json. `undefined`: no record yet, or a record without the field (an
 * older run). `invalid`: the field is there but not a usable value. `unreadable`: the record cannot be read or is not JSON; the
 * caller must not guess an image then, or a pinned run could switch images.
 */
export function storedRunImage(runDir: string): RunImage | "invalid" | "unreadable" | undefined {
  const r = runImageRecord(runDir);
  return r === undefined || r === "unreadable" ? r : r.image;
}

/** What a run.json says about a run's image (#1463). `status` and `reason` are as stored, not checked. */
export interface RunImageRecord {
  status: unknown;
  reason: unknown;
  image: RunImage | "invalid" | undefined;
}

/**
 * Reads the image fields of the run.json in `runDir`. `undefined`: no record yet. `unreadable`: the record cannot be read or is not
 * a JSON object. Never throws.
 */
export function runImageRecord(runDir: string): RunImageRecord | "unreadable" | undefined {
  let text: string;
  try {
    text = readFileSync(runFile(runDir), "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? undefined : "unreadable";
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "unreadable";
  }
  if (typeof parsed !== "object" || parsed === null) return "unreadable";
  const o = parsed as { containerImage?: unknown; status?: unknown; reason?: unknown };
  let image: RunImageRecord["image"];
  if (o.containerImage !== undefined) {
    const r = RunImageSchema.safeParse(o.containerImage);
    image = r.success ? r.data : "invalid";
  }
  return { status: o.status, reason: o.reason, image };
}

/** The file in the data folder that names the version the last update replaced (#1463): its run image stays, for a way back. */
export const keptVersionFile = (dataDir: string): string => join(dataDir, "run-image-keep.json");

/** Saves the version an update replaces (written to a temporary file first). False when it cannot be saved. Never throws. */
export function writeKeptVersion(dataDir: string, version: string): boolean {
  if (!IMAGE_VERSION_RE.test(version)) return false;
  const file = keptVersionFile(dataDir);
  try {
    writeFileSync(`${file}.tmp`, JSON.stringify({ version }));
    renameSync(`${file}.tmp`, file);
    return true;
  } catch {
    return false;
  }
}

/**
 * The version that was replaced last: undefined when there is no such file yet, `unreadable` when the file cannot be read or is
 * not a version (then no image may be removed). Never throws.
 */
export function readKeptVersion(dataDir: string): string | undefined | "unreadable" {
  let text: string;
  try {
    text = readFileSync(keptVersionFile(dataDir), "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? undefined : "unreadable";
  }
  try {
    const v = (JSON.parse(text) as { version?: unknown } | null)?.version;
    return typeof v === "string" && IMAGE_VERSION_RE.test(v) ? v : "unreadable";
  } catch {
    return "unreadable";
  }
}

/** Does self-update have to fetch the run image of a new version before it switches (#1463)? Only for the local image of a host install. */
export function runImageNeeded(c: Pick<ContainersConfig, "runs" | "image">, platform: string = process.platform): boolean {
  return c.runs === "on" && c.image === DEFAULT_CONTAINER_IMAGE && platform !== "win32";
}
