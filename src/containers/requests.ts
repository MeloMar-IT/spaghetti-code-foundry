import { join } from "node:path";
import { z } from "zod";
import { RUN_ID_RE } from "../engine/state.js";

/** The wire format of the container service (#1450): one JSON line in, one JSON line out. */

export const MAX_REQUEST_BYTES = 16 * 1024;
export const MAX_LOG_LINES = 1000;
export const DEFAULT_LOG_LINES = 100;

export const RUN_ID = z.string().max(128).regex(RUN_ID_RE);

/** Only a run id (and `lines` for `logs`). No other field is allowed: the service builds every Docker argument itself. */
export const ContainerRequestSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("start"), runId: RUN_ID }).strict(),
  z.object({ op: z.literal("stop"), runId: RUN_ID }).strict(),
  z.object({ op: z.literal("status"), runId: RUN_ID }).strict(),
  z.object({ op: z.literal("logs"), runId: RUN_ID, lines: z.number().int().min(1).max(MAX_LOG_LINES).default(DEFAULT_LOG_LINES) }).strict(),
]);
export type ContainerRequest = z.input<typeof ContainerRequestSchema>;

export const ContainerResponseSchema = z.union([
  z.object({ ok: z.literal(true), state: z.enum(["running", "exited", "absent", "stopped"]).optional(), logs: z.string().optional() }).strict(),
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
export const containersSocket =(home: string): string => join(containersDir(home), "service.sock");
