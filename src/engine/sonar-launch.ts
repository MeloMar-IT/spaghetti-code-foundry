import { randomBytes, timingSafeEqual } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { runScannerProcess, SCAN_LIMIT_MS, type ScannerEnded } from "../sonar-run.js";

/** What runs the scanner: `runScannerProcess`, unless a unit test gives a fake. */
export type ScannerRunner = typeof runScannerProcess;

/**
 * The scanner container of a sandboxed step (#1352). The OS sandbox denies Unix sockets, so the step cannot reach Docker. The
 * engine starts the container itself, outside the sandbox: a small service on 127.0.0.1 that lives for one step, like the egress
 * proxy. The step only asks "start the scan" with a one-time key. The engine alone chooses the image, the server address, the
 * project key, the token, the container name and the one mount: the run's own checkout, fixed by its real path when the launch
 * starts and checked again when the scan starts. Only `POST /scan` and `POST /stop` exist; one scan per launch.
 * The answer is one JSON per line: `{"out": text}` (the scanner output, token hidden) and, last, `{"end": how it ended}`.
 */

/** The most output the engine holds for a client that does not read. */
export const MAX_BUFFERED_BYTES = 1024 * 1024;

const CLIENT_ENV = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "TMPDIR", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY"];

/** Does this step get a launch? The scan is on and the scanner is Docker. */
export function sonarLaunchWanted(given: Record<string, string | undefined>): boolean {
  return given.FOUNDRY_SONAR === "on" && given.FOUNDRY_SONAR_SCANNER === "docker";
}

/** The environment of the docker client: an allow-list of the server's, nothing else. */
export function scannerClientEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const k of CLIENT_ENV) {
    const v = source[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export interface ScannerLaunchOptions {
  /** The step's checkout. */
  projectDir: string;
  url: string;
  projectKey: string;
  image: string;
  token: string;
  runId: string;
  /** The engine's own signal: the container is stopped when it aborts. */
  signal?: AbortSignal;
  log?: (message: string) => void;
  /** The environment the docker client is made from (the server's, unless a test gives another). */
  env?: NodeJS.ProcessEnv;
  scanMs?: number;
  killGraceMs?: number;
  /** The most output held for a client that does not read. */
  maxBufferedBytes?: number;
  /** For tests: runs the scanner instead of `runScannerProcess`. */
  runner?: ScannerRunner;
}

export interface ScannerLaunch {
  port: number;
  /** What the step gets in its environment. */
  env: { FOUNDRY_SONAR_LAUNCH_PORT: string; FOUNDRY_SONAR_LAUNCH_KEY: string };
  /** Stops a running scan and its container, then the service. Never throws. */
  close(): Promise<void>;
}

const HEADERS = { "content-type": "application/x-ndjson", "cache-control": "no-store" };

/** Starts the service for one step. Throws when the checkout is not a folder: the engine then runs the step without a launch. */
export async function startScannerLaunch(o: ScannerLaunchOptions): Promise<ScannerLaunch> {
  const realProjectDir = realpathSync(o.projectDir);
  const identity = statSync(realProjectDir);
  if (!identity.isDirectory()) throw new Error("the checkout is not a folder");
  const key = randomBytes(32).toString("hex");
  const want = Buffer.from(`Bearer ${key}`);
  const max = o.maxBufferedBytes ?? MAX_BUFFERED_BYTES;
  const log = o.log ?? (() => undefined);
  const ctl = new AbortController();
  const link = (): void => ctl.abort();
  if (o.signal?.aborted) ctl.abort();
  else o.signal?.addEventListener("abort", link, { once: true });
  const sockets = new Set<Socket>();
  let running: Promise<void> | undefined;

  const authorized = (req: IncomingMessage): boolean => {
    const got = Buffer.from(req.headers.authorization ?? "");
    return got.length === want.length && timingSafeEqual(got, want);
  };
  /** The checkout is still the folder it was: a real folder (no link), with the same real path and the same identity on disk. */
  const checkoutIsSame = (): boolean => {
    try {
      const st = lstatSync(o.projectDir);
      return st.isDirectory() && !st.isSymbolicLink() && st.ino === identity.ino && st.dev === identity.dev && realpathSync(o.projectDir) === realProjectDir;
    } catch {
      return false;
    }
  };

  async function scan(res: ServerResponse): Promise<void> {
    let end: ScannerEnded = { kind: "error" };
    let overflow = false;
    const scanCtl = new AbortController();
    const stop = (): void => scanCtl.abort();
    if (ctl.signal.aborted) scanCtl.abort();
    else ctl.signal.addEventListener("abort", stop, { once: true });
    res.on("close", () => {
      if (!res.writableEnded) stop();
    });
    const sink = (text: string): void => {
      if (res.destroyed || overflow) return;
      const ok = res.write(`${JSON.stringify({ out: text })}\n`);
      if (!ok && res.writableLength > max) {
        overflow = true;
        stop();
      }
    };
    try {
      res.writeHead(200, HEADERS);
      if (scanCtl.signal.aborted) {
        end = { kind: "stopped", cancelled: true };
      } else if (!checkoutIsSame()) {
        log("sonar: the checkout changed after the step started — the scanner is not started");
      } else {
        // the checkout is checked again right before the container starts: the clean-up of an old container comes first
        const mayStart = (): boolean => {
          const same = checkoutIsSame();
          if (!same) log("sonar: the checkout changed after the step started — the scanner is not started");
          return same;
        };
        end = await (o.runner ?? runScannerProcess)(
          { projectDir: realProjectDir, url: o.url, projectKey: o.projectKey, scanner: "docker", image: o.image, runId: o.runId, env: scannerClientEnv(o.env), signal: scanCtl.signal, mayStart, ...(o.killGraceMs === undefined ? {} : { killGraceMs: o.killGraceMs }) },
          o.token,
          sink,
          log,
          o.scanMs ?? SCAN_LIMIT_MS,
        );
      }
    } catch {
      end = { kind: "error" };
    } finally {
      ctl.signal.removeEventListener("abort", stop);
    }
    if (overflow) {
      // the client does not read: the container is gone, so the connection goes too
      res.destroy();
      return;
    }
    if (!res.destroyed) res.end(`${JSON.stringify({ end })}\n`);
  }

  const server: Server = createServer((req, res) => {
    const route = `${req.method ?? ""} ${req.url ?? ""}`;
    if (route !== "POST /scan" && route !== "POST /stop") {
      res.writeHead(404).end();
      return;
    }
    if (!authorized(req)) {
      res.writeHead(401).end();
      return;
    }
    req.resume();
    if (route === "POST /stop") {
      ctl.abort();
      res.writeHead(204).end();
      return;
    }
    if (running) {
      res.writeHead(409).end();
      return;
    }
    running = scan(res).catch(() => {
      if (!res.destroyed) res.destroy();
    });
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  server.on("clientError", (_e, s) => s.destroy());
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", fail);
      ok();
    });
  });
  server.on("error", () => undefined);
  const port = (server.address() as AddressInfo).port;
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      try {
        ctl.abort();
        o.signal?.removeEventListener("abort", link);
        if (running) await running;
      } catch {
        // the scan ended in its own way; the service goes either way
      }
      for (const s of sockets) s.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    })();
    return closing;
  };
  return { port, env: { FOUNDRY_SONAR_LAUNCH_PORT: String(port), FOUNDRY_SONAR_LAUNCH_KEY: key }, close };
}
