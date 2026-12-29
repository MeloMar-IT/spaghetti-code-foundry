// The check of a running app (#1933): the address policy, the URLs, the path requests and the verdict (src/environments/smoke.ts).
// Unit tests. The path requests go to the fake preview server (three small child processes, started once for the file).
import { spawn, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BAD_ADDRESS, checkAddress, HAS_LOGIN, judge, NOT_HTTPS, PRIVATE_HOST, runPathChecks, smokeUrls, type PathResult,
} from "../src/environments/smoke.js";
import { freePort } from "../src/preview/runner.js";
import type { ProbeOnce } from "../src/product-faults/probe.js";

const fixture = resolve("tests/fixtures/fake-preview-server.mjs");

interface Server {
  base: string;
}

/** Every child this file starts, registered at the spawn, so `afterAll` stops each one even when a start failed. */
const children: ChildProcess[] = [];
const READY_MS = 10_000;

async function startServer(env: Record<string, string>): Promise<Server> {
  const port = await freePort();
  const child = spawn(process.execPath, [fixture], { env: { ...process.env, HOST: "127.0.0.1", PORT: String(port), ...env }, stdio: ["ignore", "pipe", "ignore"] });
  children.push(child);
  await new Promise<void>((resolveReady, reject) => {
    const timer = setTimeout(() => reject(new Error("the fake server did not start")), READY_MS);
    const done = (fn: () => void) => () => {
      clearTimeout(timer);
      fn();
    };
    child.once("error", done(() => reject(new Error("the fake server could not start"))));
    child.stdout?.on("data", (d: Buffer) => {
      if (d.toString().includes("listening")) done(resolveReady)();
    });
    child.once("exit", done(() => reject(new Error("the fake server stopped"))));
  });
  return { base: `http://127.0.0.1:${port}` };
}

let ok: Server;
let failing: Server;
let hanging: Server;

beforeAll(async () => {
  [ok, failing, hanging] = await Promise.all([startServer({}), startServer({ FAKE_PREVIEW_FAIL_PATH: "/health" }), startServer({ FAKE_PREVIEW_MODE: "hang" })]);
});
afterAll(() => {
  for (const c of children) c.kill("SIGKILL");
});

const base = (u: string): URL => {
  const c = checkAddress(u);
  if (!c.ok) throw new Error("the address was refused");
  return c.url;
};

describe("checkAddress", () => {
  it.each(["https://example.com", "http://127.0.0.1:1234/", "https://127.0.0.1", "https://example.com/app?x=1"])("allows %s", (a) => {
    expect(checkAddress(a).ok).toBe(true);
  });

  it.each([
    ["http://example.com", NOT_HTTPS],
    ["http://localhost", NOT_HTTPS],
    ["ftp://x", NOT_HTTPS],
    ["not a url", BAD_ADDRESS],
    ["https://user:pw@example.com", HAS_LOGIN],
    ["https://u@example.com", HAS_LOGIN],
    ["https://10.0.0.1", PRIVATE_HOST],
    ["https://172.16.0.1", PRIVATE_HOST],
    ["https://192.168.1.1", PRIVATE_HOST],
    ["https://169.254.169.254", PRIVATE_HOST],
    ["https://127.0.0.2", PRIVATE_HOST],
    ["https://0x7f000002", PRIVATE_HOST],
    ["https://[::1]", PRIVATE_HOST],
    ["https://[fe80::1]", PRIVATE_HOST],
    ["https://[fc00::1]", PRIVATE_HOST],
    ["https://[::ffff:127.0.0.1]", PRIVATE_HOST],
    ["https://localhost", PRIVATE_HOST],
    ["https://a.localhost", PRIVATE_HOST],
    [`https://example.com/${"x".repeat(600)}`, BAD_ADDRESS],
  ])("refuses %s with its fixed reason", (a, reason) => {
    expect(checkAddress(a)).toEqual({ ok: false, reason });
  });
});

describe("smokeUrls", () => {
  it("puts the base first, with its own path and query", () => {
    const { urls, skipped } = smokeUrls(base("https://example.com/app?x=1"), ["/health"]);
    expect(urls.map((u) => u.path)).toEqual(["/app?x=1", "/health"]);
    expect(urls[1]?.url).toBe("https://example.com/health");
    expect(skipped).toBe(0);
  });

  it("drops exact duplicates and keeps the first 10 distinct paths, counting the rest", () => {
    const paths = ["/a", "/a", ...Array.from({ length: 11 }, (_, i) => `/p${i}`)];
    const { urls, skipped } = smokeUrls(base("https://example.com"), paths);
    expect(urls).toHaveLength(11); // the base and 10 paths
    expect(urls.slice(1).map((u) => u.path)).toEqual(["/a", ...Array.from({ length: 9 }, (_, i) => `/p${i}`)]);
    expect(skipped).toBe(2);
  });

  it("keeps a path that starts with // on the same host", () => {
    const { urls } = smokeUrls(base("https://example.com"), ["//evil.com/x"]);
    expect(new URL(urls[1]!.url).host).toBe("example.com");
  });
});

describe("judge", () => {
  const p = (path: string, status?: number): PathResult => ({ path, url: `https://x${path}`, ms: 1, ...(status ? { status } : { error: "failed" as const }) });

  it("passes when every path answers 200 to 399, a redirect included", () => {
    expect(judge([p("/", 200), p("/a", 302)])).toEqual({ state: "passed" });
  });
  it("fails on the first path that is not 200 to 399, also while a workflow is open", () => {
    expect(judge([p("/", 200), p("/health", 503), p("/x")], { file: "smoke.yml", state: "running" })).toEqual({ state: "failed", failing: "/health" });
    expect(judge([p("/", 200), p("/nothing")])).toEqual({ state: "failed", failing: "/nothing" });
  });
  it("fails on a failed workflow, with its file", () => {
    expect(judge([p("/", 200)], { file: "smoke.yml", state: "failed" })).toEqual({ state: "failed", failing: "smoke.yml" });
  });
  it("is running while the workflow is open", () => {
    for (const state of ["starting", "queued", "running"] as const) expect(judge([p("/", 200)], { file: "smoke.yml", state }).state).toBe("running");
  });
  it("is unknown with the reason of an unknown workflow, or of a held start", () => {
    expect(judge([p("/", 200)], { file: "smoke.yml", state: "unknown", reason: "why" })).toEqual({ state: "unknown", reason: "why" });
    expect(judge([p("/", 200)], undefined, "held")).toEqual({ state: "unknown", reason: "held" });
  });
  it("passes with a succeeded workflow", () => {
    expect(judge([p("/", 200)], { file: "smoke.yml", state: "succeeded" })).toEqual({ state: "passed" });
  });
});

describe("runPathChecks against the fake preview server", () => {
  it("saves each requested URL with its status and a time", async () => {
    const { urls } = smokeUrls(base(ok.base), ["/", "/health"]);
    const r = await runPathChecks(urls);
    expect(r.map((x) => x.status)).toEqual([200, 200, 200]);
    expect(r.map((x) => x.url)).toEqual([`${ok.base}/`, `${ok.base}/`, `${ok.base}/health`]);
    for (const x of r) expect(x.ms).toBeGreaterThanOrEqual(0);
    expect(judge(r)).toEqual({ state: "passed" });
  });

  it("gives a path that answers 503 as failing", async () => {
    const { urls } = smokeUrls(base(failing.base), ["/", "/health"]);
    const r = await runPathChecks(urls);
    expect(r.map((x) => x.status)).toEqual([200, 200, 503]);
    expect(judge(r)).toEqual({ state: "failed", failing: "/health" });
  });

  it("gives error timeout for a server that never answers, inside the limit", async () => {
    const t0 = Date.now();
    const r = await runPathChecks(smokeUrls(base(hanging.base), []).urls, { timeoutMs: 200 });
    expect(r).toHaveLength(1);
    expect(r[0]?.error).toBe("timeout");
    expect(r[0]?.status).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it("gives error failed for a closed port", async () => {
    const port = await freePort();
    const r = await runPathChecks(smokeUrls(base(`http://127.0.0.1:${port}`), []).urls, { timeoutMs: 2000 });
    expect(r[0]?.error).toBe("failed");
  });
});

describe("runPathChecks with an injected probe", () => {
  const urls = [{ path: "/", url: "https://example.com/" }, { path: "/b", url: "https://example.com/b" }];

  it("records a redirect and does not follow it", async () => {
    const calls: string[] = [];
    const probe: ProbeOnce = async (u) => {
      calls.push(u.href);
      return { result: { kind: "status", status: 302 }, location: "https://other.example/" };
    };
    const r = await runPathChecks([urls[0]!], { probe });
    expect(r[0]?.status).toBe(302);
    expect(calls).toEqual(["https://example.com/"]);
  });

  it("gives failed when the probe throws, and goes on", async () => {
    let n = 0;
    const probe: ProbeOnce = async () => {
      if (n++ === 0) throw new Error("boom");
      return { result: { kind: "status", status: 200 } };
    };
    const r = await runPathChecks(urls, { probe });
    expect(r.map((x) => x.error ?? x.status)).toEqual(["failed", 200]);
  });

  it("stops the remaining paths once the signal has fired", async () => {
    const stop = new AbortController();
    const probe: ProbeOnce = async () => {
      stop.abort();
      return { result: { kind: "status", status: 200 } };
    };
    const r = await runPathChecks(urls, { probe, signal: stop.signal });
    expect(r).toHaveLength(1);
  });
});
