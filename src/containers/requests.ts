import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { DIGEST_IMAGE_RE, SCANNER_IMAGE_RE } from "../config.js";
import { RUN_ID_RE } from "../engine/state.js";
import { DEPENDENCY_FOLDERS } from "./deps-volume.js";

/** The wire format of the container service (#1450): one JSON line in, one JSON line out. */

/** A `start` request may carry credentials (#1452), so the limit is larger than the 16 KiB of the first version. */
export const MAX_REQUEST_BYTES = 64 * 1024;
export const MAX_LOG_LINES = 1000;
export const DEFAULT_LOG_LINES = 100;

export const RUN_ID = z.string().max(128).regex(RUN_ID_RE);

/** The id of a credential: how a step names it. The value is never named in a request, a log or an answer. */
export const CREDENTIAL_ID = /^[a-z][a-z0-9-]{0,31}$/;
/** A credential value: 8 to 4096 printable ASCII characters, no spaces. */
export const CREDENTIAL_VALUE = /^[\x21-\x7e]{8,4096}$/;
export const MAX_CREDENTIALS = 8;

/** The id of a step (#1466): the id of its request file, 32 lowercase hex characters. */
export const STEP_ID_RE = /^[0-9a-f]{32}$/;
export const STEP_ID = z.string().regex(STEP_ID_RE);

export const RunCredentialSchema = z.object({ id: z.string().regex(CREDENTIAL_ID), value: z.string().regex(CREDENTIAL_VALUE) }).strict();
export type RunCredential = z.infer<typeof RunCredentialSchema>;

/** The most hosts a `start` request may name for the run's egress proxy (#1468). */
export const MAX_EGRESS_HOSTS = 64;
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** An entry of the egress allow list: `host`, `host:port` or `*.domain[:port]`; lower case, at most 260 characters, a port from 1 to 65535. */
export function isEgressHost(s: string): boolean {
  if (typeof s !== "string" || s.length === 0 || s.length > 260) return false;
  const colon = s.indexOf(":");
  let name = colon < 0 ? s : s.slice(0, colon);
  if (colon >= 0) {
    const port = s.slice(colon + 1);
    if (!/^\d{1,5}$/.test(port)) return false;
    const n = Number.parseInt(port, 10);
    if (n < 1 || n > 65535) return false;
  }
  if (name.startsWith("*.")) name = name.slice(2);
  if (name.length === 0 || name.length > 253) return false;
  return name.split(".").every((l) => HOST_LABEL.test(l));
}

/** The tools a run container may be checked for (#1465): a fixed list, never free text. tools/containers/step-runner.mjs keeps a copy; a test compares them. */
export const RUN_TOOLS = ["claude", "codex", "git", "gh"] as const;
export type RunTool = (typeof RUN_TOOLS)[number];

const DEPS = z
  .array(z.enum(DEPENDENCY_FOLDERS))
  .max(DEPENDENCY_FOLDERS.length)
  .refine((list) => new Set(list).size === list.length);

/** Only a run id (and `lines` for `logs`, `credentials` and `hosts` for `start`). No other field is allowed: the service builds every Docker argument itself. */
export const ContainerRequestSchema = z.discriminatedUnion("op", [
  z
    .object({
      op: z.literal("start"),
      runId: RUN_ID,
      credentials: z
        .array(RunCredentialSchema)
        .max(MAX_CREDENTIALS)
        .refine((list) => new Set(list.map((c) => c.id)).size === list.length)
        .optional(),
      /** A Docker of the run's own (#1240). Only `true` or absent; `false` is refused so the flag has one spelling. */
      docker: z.literal(true).optional(),
      /** The hosts the run's egress proxy lets through (#1468); without it the proxy allows nothing. */
      hosts: z.array(z.string().max(260).refine(isEgressHost)).max(MAX_EGRESS_HOSTS).optional(),
      /** The tools the run needs (#1465): the service checks that the run image has them and refuses the start when one is missing. Absent: no check. */
      tools: z
        .array(z.enum(RUN_TOOLS))
        .min(1)
        .max(RUN_TOOLS.length)
        .refine((list) => new Set(list).size === list.length)
        .optional(),
      /** The version of the server (#1461): the service refuses when it runs another one, so it never uses another release's run image. Absent: an old engine. */
      serverVersion: z.string().max(50).regex(/^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.]{1,40})?$/).optional(),
      /** #1464: the run image the run's repository names as its own, by its digest. The service uses it only when `containers.allowed_images` lists it. */
      repoImage: z.string().max(400).regex(DIGEST_IMAGE_RE).optional(),
      /** #1573: the dependency folders that should get a volume (`[]`: none, but say whether the image can). Absent: an old engine. */
      deps: DEPS.optional(),
    })
    .strict(),
  z.object({ op: z.literal("stop"), runId: RUN_ID }).strict(),
  z.object({ op: z.literal("status"), runId: RUN_ID }).strict(),
  /** Sets the processor limit of the run container to the base or the test value of the settings; the caller never names a number. */
  z.object({ op: z.literal("limits"), runId: RUN_ID, mode: z.enum(["base", "test"]) }).strict(),
  /** #1522: pauses the run container and starts the GitHub container next to it, for one step that signs in to the repository. */
  z.object({ op: z.literal("github-start"), runId: RUN_ID }).strict(),
  /** #1522: removes the GitHub container and lets the run container go on. */
  z.object({ op: z.literal("github-stop"), runId: RUN_ID }).strict(),
  /** #1463: fetches the run image of the release staged by self-update. The folder is the service's own; no caller names a path. */
  z.object({ op: z.literal("image") }).strict(),
  z.object({ op: z.literal("logs"), runId: RUN_ID, lines: z.number().int().min(1).max(MAX_LOG_LINES).default(DEFAULT_LOG_LINES) }).strict(),
  /** #1466: runs one step (by its request id) in the run's container; the answer comes at once, the step goes on. */
  z.object({ op: z.literal("exec"), runId: RUN_ID, stepId: STEP_ID, github: z.literal(true).optional() }).strict(),
  /** The state of a step: running, or finished with the exit code that Docker reported. */
  z.object({ op: z.literal("step"), runId: RUN_ID, stepId: STEP_ID }).strict(),
  /** Asks the container to stop the step (not the container). */
  z.object({ op: z.literal("cancel"), runId: RUN_ID, stepId: STEP_ID, github: z.literal(true).optional() }).strict(),
]);
export type ContainerRequest = z.input<typeof ContainerRequestSchema>;

export const StepStateSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("running") }).strict(),
  z.object({ state: z.literal("finished"), code: z.number().int().min(0).max(255) }).strict(),
]);
export type StepState = z.infer<typeof StepStateSchema>;

/** The value of the base version label of a run image (#1464): a plain X.Y.Z. */
export const BASE_VERSION_RE = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
/** The id Docker gives an image (#1462). */
export const IMAGE_ID_RE = /^sha256:[a-f0-9]{64}$/;
/** The image a run container started with: the name it was asked for and the id Docker used. */
/** `repo` (#1464): the image was chosen as a repository's own image. Stored with the run, so a later start checks the pin by it, not by the current global image. */
export const RunImageSchema = z.object({ ref: z.string().max(400).regex(SCANNER_IMAGE_RE), id: z.string().regex(IMAGE_ID_RE), repo: z.literal(true).optional() }).strict();
export type RunImage = z.infer<typeof RunImageSchema>;

export const ContainerResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      state: z.enum(["running", "exited", "absent", "stopped"]).optional(),
      logs: z.string().optional(),
      /** From `docker inspect` (#1466): the exit code of an exited container, and whether the kernel killed it for its memory. */
      exitCode: z.number().int().optional(),
      oomKilled: z.literal(true).optional(),
      /** The answer to `step`. */
      step: StepStateSchema.optional(),
      /** #1462: the image of a container that was just started; only sent to a request with `serverVersion`. */
      image: RunImageSchema.optional(),
      /** #1462: the image stored with the run, when Docker no longer has it (`image` is then the current one). */
      imageGone: RunImageSchema.optional(),
      /** #1573: the folders that got a volume; only sent to a request with `deps`, and only when the image supports volumes. */
      deps: DEPS.optional(),
      /** #1464: the base version label of a repository image, with the reference it was read from (a run's pin may differ from the image the repository names now). */
      imageBase: z.object({ ref: z.string().max(400).regex(DIGEST_IMAGE_RE), version: z.string().regex(BASE_VERSION_RE) }).strict().optional(),
      /** The answer of `image` (#1463): the run image is on this computer; `built` when it was built now. */
      fetched: z.object({ image: z.string().max(400), built: z.boolean() }).strict().optional(),
    })
    .strict(),
  z.object({ ok: z.literal(false), error: z.string() }).strict(),
]);
export type ContainerResponse = z.infer<typeof ContainerResponseSchema>;

export const containersDir = (home: string): string => join(home, "containers");
export const packageCacheDir = (home: string): string => join(containersDir(home), "package-cache");
/** The folders of the package cache (#1455): the shared one, the writable one of a run, and where a finished run waits for its merge. */
export function packageCachePaths(home: string, runId: string): { shared: string; run: string; pending: string } {
  const base = packageCacheDir(home);
  return { shared: join(base, "shared"), run: join(base, "runs", runId), pending: join(base, "pending") };
}
/** The state files of the steps of a run (#1466): outside every mount of the run, so a container cannot write them. */
/** The refusal of `step` for a step whose keeper is gone and left no exit code (#1467): the follower ends the step at once on it. */
export const STEP_LOST_ERROR = "the exit code of this step was lost";
export const stepStatesDir =(home: string, runId: string): string => join(containersDir(home), "steps", runId);
export const containersSocket =(home: string): string => join(containersDir(home), "service.sock");
/** The folder (in the data folder) where self-update checks out a commit to build its run image from (#1463). */
export const SELF_UPDATE_STAGE = "self-update-stage";

/** Where the container service is: a Unix socket, or (for a server in a container) a TCP address and the token that opens it. */
export type ContainerTarget = string | { host: string; port: number; token: string };
export const TOKEN_RE = /^[0-9a-f]{32,128}$/;
export const containersTokenFile = (home: string): string => join(containersDir(home), "token");
/** `host:port` of the TCP listener: an IPv4 address or a name, never an address that listens everywhere. */
export function parseTcpAddress(text: string): { host: string; port: number } | undefined {
  const m = /^([A-Za-z0-9.-]{1,253}):(\d{1,5})$/.exec(text);
  if (!m) return undefined;
  const port = Number(m[2]);
  if (port < 1 || port > 65535 || m[1] === "0.0.0.0") return undefined;
  return { host: m[1]!, port };
}
/**
 * The target of the engine: with `SCF_CONTAINERS_URL=tcp://host:port` (a server in a container) the TCP address and the token from
 * `SCF_CONTAINERS_TOKEN_FILE` (default `/run/secrets/scf-containers-token`); otherwise the socket of the data folder.
 * Throws a plain sentence for a setting that is not valid, so a run fails before its first step.
 */
export function containerTarget(home: string, env: NodeJS.ProcessEnv, read: (file: string) => string = (f) => readFileSync(f, "utf8")): ContainerTarget {
  const url = env.SCF_CONTAINERS_URL;
  if (!url) return containersSocket(home);
  const addr = url.startsWith("tcp://") ? parseTcpAddress(url.slice(6)) : undefined;
  if (!addr) throw new Error("SCF_CONTAINERS_URL must look like tcp://host:port.");
  const file = env.SCF_CONTAINERS_TOKEN_FILE || "/run/secrets/scf-containers-token";
  let token: string;
  try {
    token = read(file).trim();
  } catch {
    throw new Error(`The token of the container service cannot be read (${file}).`);
  }
  if (!TOKEN_RE.test(token)) throw new Error(`The token of the container service in ${file} is not valid.`);
  return { ...addr, token };
}
