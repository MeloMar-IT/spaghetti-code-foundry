import { connect } from "node:net";
import { type ContainerRequest, type ContainerResponse, ContainerRequestSchema, ContainerResponseSchema } from "./requests.js";

const DEFAULT_TIMEOUT_MS = 30_000;
/** `start` may pull an image. */
const START_TIMEOUT_MS = 15 * 60_000;
const MAX_RESPONSE_BYTES = 512 * 1024;

/**
 * Sends one request to the container service and returns its answer. The request is checked first; the answer too.
 * An aborted `signal` closes the connection and rejects (the service may still have done the work: ask `status` after it).
 */
export async function containerRequest(socketPath: string, req: ContainerRequest, o?: { timeoutMs?: number; signal?: AbortSignal }): Promise<ContainerResponse> {
  // the schema's own error is not passed on: it could name a part of a credential
  const parsed = ContainerRequestSchema.safeParse(req);
  if (!parsed.success) throw new Error("The request to the container service is not valid.");
  const checked = parsed.data;
  const timeoutMs = o?.timeoutMs ?? (checked.op === "start" ? START_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
  return new Promise<ContainerResponse>((resolve, reject) => {
    const socket = connect(socketPath);
    let buf = "";
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      o?.signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      fn();
    };
    const onAbort = (): void => finish(() => reject(new Error("The request to the container service was cancelled.")));
    const timer = setTimeout(() => finish(() => reject(new Error("The container service did not answer in time."))), timeoutMs);
    if (o?.signal?.aborted) onAbort();
    else o?.signal?.addEventListener("abort", onAbort, { once: true });
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify(checked)}\n`));
    socket.on("data", (chunk: string) => {
      buf += chunk;
      if (buf.length > MAX_RESPONSE_BYTES) return finish(() => reject(new Error("The answer of the container service is too long.")));
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const line = buf.slice(0, nl);
      finish(() => {
        try {
          resolve(ContainerResponseSchema.parse(JSON.parse(line)));
        } catch (e) {
          reject(new Error("The container service gave an answer that is not understood.", { cause: e }));
        }
      });
    });
    socket.on("error", (e) => finish(() => reject(new Error(`Cannot reach the container service: ${e.message}`, { cause: e }))));
    socket.on("close", () => finish(() => reject(new Error("The container service closed the connection."))));
  });
}
