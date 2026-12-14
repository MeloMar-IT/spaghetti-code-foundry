// Waiting for the run's own Docker (#1240): `GET /version` on its Unix socket, polled until a deadline. Used by tools/test-env.
// Everything that touches the clock, the socket or the sleep is passed in, so tests run it in-process with a fake clock.
import { request as httpRequest } from "node:http";

/** The unix socket of a DOCKER_HOST value (`unix:///path`), or undefined for any other address. */
export function socketOfHost(dockerHost) {
  const m = /^unix:\/\/(\/.+)$/.exec(dockerHost ?? "");
  return m ? m[1] : undefined;
}

/** True when an Engine answers `GET /version` with 200 on this socket within `limitMs`. Never rejects. */
export function probeEngine(socketPath, limitMs) {
  return new Promise((resolve) => {
    const req = httpRequest({ socketPath, path: "/version", method: "GET", timeout: limitMs }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode === 200));
      res.on("error", () => resolve(false));
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
    req.end();
  });
}

/**
 * Polls `probe(socket, limitMs)` until it answers true or `waitMs` has passed (by `now()`). Each probe is limited to what is left of
 * the wait, and at least a second. Returns true when an answer came, false at the deadline.
 */
export async function waitForEngine({ socket, waitMs, pollMs, probe = probeEngine, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const from = now();
  for (;;) {
    const left = waitMs - (now() - from);
    if (await probe(socket, Math.max(1000, Math.min(20_000, left)))) return true;
    if (now() - from >= waitMs) return false;
    await sleep(Math.min(pollMs, Math.max(1, waitMs - (now() - from))));
  }
}
