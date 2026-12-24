// One health check against a product's address (#1800): GET, its own deadline, the body thrown away, redirects only within the host.
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { MAX_REDIRECTS, redirectStep, type HealthCheck, type ProbeResult } from "./health.js";

export type ProbeOnce = (url: URL, timeoutMs: number, signal?: AbortSignal) => Promise<{ result: ProbeResult; location?: string }>;

/** One GET. Only the status and the Location header are read; the body is never read. Settles once; never rejects. */
export const probeOnce: ProbeOnce = (url, timeoutMs, signal) =>
  new Promise((resolve) => {
    // one controller stops the call on the deadline or on the caller's signal; the listener and the timer are removed on every path
    // (by hand: AbortSignal.any is newer than the oldest Node.js this program supports)
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), timeoutMs);
    const cancel = () => stop.abort();
    let done = false;
    const finish = (v: { result: ProbeResult; location?: string }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      resolve(v);
    };
    if (signal?.aborted) cancel();
    signal?.addEventListener("abort", cancel, { once: true });
    const get = url.protocol === "https:" ? httpsRequest : httpRequest;
    try {
      // agent: false: no connection is kept, so a stalled one cannot hold a socket for the next check
      const req = get(url, { method: "GET", agent: false, signal: stop.signal, headers: { "user-agent": "claude-factory-health-check", accept: "*/*" } }, (res) => {
        const loc = res.headers.location;
        finish({ result: { kind: "status", status: res.statusCode ?? 0 }, ...(typeof loc === "string" ? { location: loc } : {}) });
        res.resume();
        req.destroy();
      });
      req.on("error", (e: NodeJS.ErrnoException) => {
        if (stop.signal.aborted) finish({ result: { kind: "timeout" } });
        else finish({ result: { kind: "error", code: typeof e.code === "string" ? e.code : "error" } });
      });
      req.end();
    } catch {
      finish({ result: { kind: "error", code: "error" } });
    }
  });

/**
 * Runs one check: the final status, or why there is none. The deadline is shared by all hops. A redirect is followed only by
 * redirectStep's rule, at most MAX_REDIRECTS times; the target of a refused redirect is never requested.
 */
export async function probeCheck(check: HealthCheck, probe: ProbeOnce = probeOnce, signal?: AbortSignal): Promise<ProbeResult> {
  const deadline = Date.now() + check.timeout_seconds * 1000;
  let url = new URL(check.url);
  for (let hop = 0; ; hop++) {
    const left = deadline - Date.now();
    if (left <= 0) return { kind: "timeout" };
    const { result, location } = await probe(url, left, signal);
    if (result.kind !== "status" || result.status === check.expected_status) return result;
    const step = redirectStep(url, result.status, location);
    if (!step) return result;
    if ("stop" in step) return { kind: step.stop };
    if (hop >= MAX_REDIRECTS) return { kind: "too-many-redirects" };
    url = step.follow;
  }
}
