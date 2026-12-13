import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scannerClientEnv, sonarLaunchWanted, startScannerLaunch, type ScannerLaunch, type ScannerLaunchOptions, type ScannerRunner } from "../src/engine/sonar-launch.js";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { runSonarScan, type ScanInput, type ScannerProcessInput } from "../src/sonar-run.js";
import { startFakeSonar, type FakeSonar } from "./helpers/fake-sonar.js";

// The engine's launch of the scanner container for a sandboxed step (#1352). Most cases use a fake scanner run (`runner`): no process
// starts and the cases wait for events. Only the full scan, the checkout swap during the clean-up, and the tool's own run use a fake
// `docker` on the engine's PATH (never on the tool's). The macOS sandbox itself is in tests/os-sandbox-run.test.ts.
// test-budget: the process cases start a few shell scripts and a node process for the tool (about 1 s each); no timer is waited for.
const TOKEN = "placeholder-token-value";
const KEY = "a".repeat(64);
const SHA = "1234567890abcdef1234567890abcdef12345678";
const GIT_FAKE = [
  'dir="$2"',
  'if [ "$4" = "--show-toplevel" ]; then printf \'%s\\n\' "$dir"; exit 0; fi',
  'if [ "$3" = "status" ]; then exit 0; fi',
  '[ -f "$dir/.head" ] || exit 1',
  'cat "$dir/.head"',
].join("\n");
/** What the fake container does: writes the task file and prints the token in two halves. */
const GOOD_RUN = 'mkdir -p .scannerwork; printf "ceTaskId=T1\\n" > .scannerwork/report-task.txt; a=$(printf %s "$SONAR_TOKEN" | cut -c1-8); b=$(printf %s "$SONAR_TOKEN" | cut -c9-); printf %s "$a"; printf "%s\\n" "$b"';

let fake: FakeSonar;
beforeEach(async () => {
  fake = await startFakeSonar();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const l of launches.splice(0)) await l.close();
  for (const s of sockets.splice(0)) s.destroy();
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise<void>((ok) => s.close(() => ok()));
  }
  await fake.close();
  rmSync(tmp, { recursive: true, force: true });
});

let tmp: string, work: string, runDir: string, engineBin: string, toolBin: string;
const launches: ScannerLaunch[] = [];
const servers: Server[] = [];
const sockets: Socket[] = [];
beforeEach(() => {
  fake.reset();
  tmp = mkdtempSync(join(tmpdir(), "sonar-launch-"));
  work = join(tmp, "work"); runDir = join(tmp, "run"); engineBin = join(tmp, "engine-bin"); toolBin = join(tmp, "tool-bin");
  for (const d of [work, runDir, engineBin, toolBin]) mkdirSync(d);
});

const script = (dir: string, name: string, body: string) => {
  writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, name), 0o755);
};
const dockerLog = () => join(tmp, "docker.log");
const readDockerLog = () => (existsSync(dockerLog()) ? readFileSync(dockerLog(), "utf8") : "");
/** A fake docker: logs every call; `run` does what the case says. */
const docker = (run: string) => script(engineBin, "docker", `printf '%s\\n' "$*" >> "${dockerLog()}"\ncase "$1" in run) ${run} ;; *) exit 0 ;; esac`);
const read = (f: string) => (existsSync(join(runDir, f)) ? readFileSync(join(runDir, f), "utf8") : undefined);

/** A one-time event: `open()` once; `opened` resolves then. */
const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((ok) => (open = ok));
  return { open, opened };
};
/** Resolves when the signal aborts (at once when there is none or it is aborted already). */
const untilAborted = (signal: AbortSignal | undefined): Promise<void> =>
  new Promise<void>((ok) => {
    if (!signal || signal.aborted) return ok();
    signal.addEventListener("abort", () => ok(), { once: true });
  });
/** A fake scanner run: it reports its start, then ends when it is stopped (as a real run does). */
const stoppable = () => {
  const started = gate();
  const calls: ScannerProcessInput[] = [];
  const runner: ScannerRunner = async (i) => {
    calls.push(i);
    started.open();
    await untilAborted(i.signal);
    return { kind: "stopped", cancelled: true };
  };
  return { runner, calls, started };
};

const launchOptions = (over: Partial<ScannerLaunchOptions> = {}): ScannerLaunchOptions => ({
  projectDir: work, url: fake.base, projectKey: "scf-repo-1", image: "example.invalid/scanner", token: TOKEN, runId: "r-1",
  env: { PATH: `${engineBin}:${process.env.PATH ?? ""}` }, killGraceMs: 100, ...over,
});
const launch = async (over: Partial<ScannerLaunchOptions> = {}): Promise<ScannerLaunch> => {
  const l = await startScannerLaunch(launchOptions(over));
  launches.push(l);
  return l;
};
const input = (l: { port: number; key: string }, over: Partial<ScanInput> = {}): ScanInput => ({
  runDir, projectDir: work, state: "on", note: "", url: fake.base, projectKey: "scf-repo-1", scanner: "docker", image: "ignored", token: TOKEN,
  verify: "CHECKS: yes", branch: "develop", runId: "r-1", env: { PATH: join(tmp, "empty") }, scanMs: 10_000, waitMs: 500, pollMs: 0, killGraceMs: 100,
  call: { timeoutMs: 2000 }, launch: { port: l.port, key: l.key }, ...over,
});
const scanInput = (l: ScannerLaunch, over: Partial<ScanInput> = {}): ScanInput => input({ port: l.port, key: l.env.FOUNDRY_SONAR_LAUNCH_KEY }, over);
/** The status of one request to the launch. */
const call = (port: number, method: string, path: string, key?: string): Promise<number> =>
  new Promise((ok, fail) => {
    const r = request({ host: "127.0.0.1", port, method, path, agent: false, headers: key ? { authorization: `Bearer ${key}` } : {} }, (res) => {
      res.resume();
      ok(res.statusCode ?? 0);
    });
    r.on("error", fail);
    r.end();
  });
const serve = async (handler: Parameters<typeof createServer>[1]): Promise<number> => {
  const s = createServer(handler);
  servers.push(s);
  await new Promise<void>((ok) => s.listen(0, "127.0.0.1", ok));
  return (s.address() as { port: number }).port;
};
const refused = (port: number): Promise<boolean> =>
  new Promise((ok) => {
    const s = connect(port, "127.0.0.1");
    s.on("connect", () => {
      s.destroy();
      ok(false);
    });
    s.on("error", () => ok(true));
  });

describe("sonarLaunchWanted and scannerClientEnv", () => {
  it("wants a launch for the Docker scanner of a scan that is on, and for nothing else", () => {
    expect(sonarLaunchWanted({ FOUNDRY_SONAR: "on", FOUNDRY_SONAR_SCANNER: "docker" })).toBe(true);
    expect(sonarLaunchWanted({ FOUNDRY_SONAR: "on", FOUNDRY_SONAR_SCANNER: "local" })).toBe(false);
    expect(sonarLaunchWanted({ FOUNDRY_SONAR: "fail", FOUNDRY_SONAR_SCANNER: "docker" })).toBe(false);
    expect(sonarLaunchWanted({})).toBe(false);
  });
  it("gives the docker client an allow-list of the environment", () => {
    const env = scannerClientEnv({ PATH: "/bin", DOCKER_HOST: "unix:///x", GH_TOKEN: "x", FOUNDRY_SONAR_TOKEN: "x", FACTORY_X: "1" });
    expect(env).toEqual({ PATH: "/bin", DOCKER_HOST: "unix:///x" });
  });
});

describe("the service", () => {
  it("refuses a wrong or missing key without starting a scan, and knows only POST /scan and POST /stop", async () => {
    const s = stoppable();
    const l = await launch({ runner: s.runner });
    expect(await call(l.port, "POST", "/scan", "b".repeat(64))).toBe(401);
    expect(await call(l.port, "POST", "/scan")).toBe(401);
    expect(await call(l.port, "POST", "/stop", "short")).toBe(401);
    const key = l.env.FOUNDRY_SONAR_LAUNCH_KEY;
    expect(await call(l.port, "GET", "/scan", key)).toBe(404);
    expect(await call(l.port, "POST", "/other", key)).toBe(404);
    expect(s.calls).toHaveLength(0);
  });

  it("fixes the key and port for the step, and refuses a checkout that is not a folder", async () => {
    const l = await launch({ runner: stoppable().runner });
    expect(l.env.FOUNDRY_SONAR_LAUNCH_KEY).toMatch(/^[0-9a-f]{64}$/);
    expect(l.env.FOUNDRY_SONAR_LAUNCH_PORT).toBe(String(l.port));
    await expect(startScannerLaunch(launchOptions({ projectDir: join(tmp, "missing") }))).rejects.toThrow();
  });
});

describe("a scan through the launch, with a fake scanner run", () => {
  it("a second /scan while one runs gets 409", async () => {
    const s = stoppable();
    const l = await launch({ runner: s.runner });
    const cancel = new AbortController();
    const done = runSonarScan(scanInput(l, { signal: cancel.signal }));
    await s.started.opened;
    expect(await call(l.port, "POST", "/scan", l.env.FOUNDRY_SONAR_LAUNCH_KEY)).toBe(409);
    cancel.abort();
    await done;
  });

  it("the tool's cancel reaches the scan: the run is stopped, and the report says so", async () => {
    const s = stoppable();
    const l = await launch({ runner: s.runner });
    const cancel = new AbortController();
    const done = runSonarScan(scanInput(l, { signal: cancel.signal }));
    await s.started.opened;
    cancel.abort();
    await done;
    expect(read("sonar.md")).toContain("**Not scanned** — the scan was cancelled.");
    expect(s.calls[0]?.signal?.aborted).toBe(true);
  });

  it("the tool's own limit stops the run and says the scanner ran too long", async () => {
    const s = stoppable();
    const l = await launch({ runner: s.runner });
    await runSonarScan(scanInput(l, { scanMs: 50 }));
    expect(read("sonar.md")).toContain("the scanner ran too long and was stopped");
    expect(s.calls[0]?.signal?.aborted).toBe(true);
  });

  it("the engine's close stops a running scan, and the port is closed afterwards", async () => {
    const s = stoppable();
    const l = await launch({ runner: s.runner });
    const done = runSonarScan(scanInput(l));
    await s.started.opened;
    await l.close();
    expect(s.calls[0]?.signal?.aborted).toBe(true);
    expect(await refused(l.port)).toBe(true);
    await done;
  });

  it("the engine's own signal stops the run", async () => {
    const s = stoppable();
    const engine = new AbortController();
    const l = await launch({ runner: s.runner, signal: engine.signal });
    const done = runSonarScan(scanInput(l));
    await s.started.opened;
    engine.abort();
    await done;
    expect(s.calls[0]?.signal?.aborted).toBe(true);
    expect(read("sonar.md")).toContain("the scan was cancelled");
  });

  it("a client that stops reading: the output stays bounded, the run is stopped and the launch ends", async () => {
    const chunk = "x".repeat(65_536);
    const sent = gate();
    let chunks = 0;
    const runner: ScannerRunner = async (i, _token, sink) => {
      // the run writes until the service stops it; the cap only ends a test that never stops
      while (!i.signal?.aborted && chunks < 2000) {
        sink(chunk);
        chunks++;
        await new Promise((ok) => setImmediate(ok));
      }
      sent.open();
      return { kind: "stopped", cancelled: true };
    };
    const l = await launch({ runner, maxBufferedBytes: 10_000 });
    const s = connect(l.port, "127.0.0.1");
    sockets.push(s);
    s.on("error", () => undefined);
    await new Promise<void>((ok) => s.once("connect", ok));
    s.pause();
    s.write(`POST /scan HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${l.env.FOUNDRY_SONAR_LAUNCH_KEY}\r\ncontent-length: 0\r\n\r\n`);
    await sent.opened;
    expect(chunks).toBeLessThan(2000);
    await l.close();
    expect(await refused(l.port)).toBe(true);
  });

  it("an end of the run that is a failure is reported as it is today", async () => {
    const l = await launch({ runner: async () => ({ kind: "exit", code: 3 }) });
    await runSonarScan(scanInput(l));
    expect(read("sonar.md")).toContain("the scanner failed (exit code 3)");
  });
});

describe("a scan through the launch, with the real scanner", () => {
  it("scans with docker only on the engine's PATH, with today's arguments, and the token never leaves the engine", async () => {
    docker(GOOD_RUN);
    const l = await launch();
    const lines = await runSonarScan(scanInput(l));
    expect(read("sonar.md")).toContain("open finding");
    expect(lines.at(-1)).toContain("sonar: scanned");
    const log = readDockerLog();
    expect(log).toMatch(/^run --rm --name scf-scan-r-1 -e SONAR_TOKEN /m);
    expect(log).toContain(`${realpathSync(work)}:/usr/src`);
    expect(log).toContain("example.invalid/scanner");
    expect(log).not.toContain(TOKEN);
    const scanLog = read("sonar-scan.log") ?? "";
    expect(scanLog).not.toContain(TOKEN);
    expect(scanLog).toContain("[redacted]");
  });

  it("starts nothing when the checkout became a link, or another folder, after the launch started", async () => {
    docker(GOOD_RUN);
    const first = await launch();
    renameSync(work, join(tmp, "work.old"));
    const other = join(tmp, "other");
    mkdirSync(other);
    symlinkSync(other, work);
    await runSonarScan(scanInput(first));
    expect(read("sonar.md")).toContain("the scanner could not be started");
    expect(readDockerLog()).toBe("");
    rmSync(work);
    mkdirSync(work);
    const second = await launch({ projectDir: work });
    renameSync(work, join(tmp, "work.moved"));
    mkdirSync(work);
    await runSonarScan(scanInput(second));
    expect(read("sonar.md")).toContain("the scanner could not be started");
    expect(readDockerLog()).toBe("");
  });

  it("a checkout swapped during the clean-up of an old container, before the start, starts no container", async () => {
    const other = join(tmp, "other");
    mkdirSync(other);
    // the clean-up (`docker rm -f`) runs after the first check: the swap happens there
    script(engineBin, "docker", `printf '%s\\n' "$*" >> "${dockerLog()}"\ncase "$1" in rm) mv "${work}" "${join(tmp, "work.moved")}"; ln -s "${other}" "${work}" ;; run) ${GOOD_RUN} ;; *) exit 0 ;; esac`);
    const l = await launch();
    await runSonarScan(scanInput(l));
    expect(read("sonar.md")).toContain("the scanner could not be started");
    expect(readDockerLog()).toMatch(/^rm -f scf-scan-r-1$/m);
    expect(readDockerLog()).not.toMatch(/^run /m);
  });

  it("the tool's run through the engine: the tool scans with no docker on its PATH", async () => {
    const flow = parseFlow(readFileSync(resolve("flows/release-daily.yaml"), "utf8"));
    script(toolBin, "git", GIT_FAKE);
    writeFileSync(join(work, ".head"), SHA);
    docker(GOOD_RUN);
    const l = await launch();
    const env: Record<string, string> = {
      FOUNDRY_SONAR: "on", FOUNDRY_SONAR_URL: fake.base, FOUNDRY_SONAR_PROJECT: "scf-repo-1", FOUNDRY_SONAR_SCANNER: "docker", FOUNDRY_SONAR_TOKEN: TOKEN,
      FOUNDRY_SONAR_POLL_MS: "10", ...l.env,
    };
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    const r = await runShellStepAlone({ flow, stepId: "sonar_scan", workspace: work, runDir, runId: "r-1", fakeTools: toolBin, outputs: [["verify", `CHECKS: yes\nTESTED: ${SHA}`]], vars: { github_repo: "acme/app" }, timeoutMs: 30_000 });
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain("sonar: scanned");
    expect(readDockerLog()).toMatch(/^run --rm --name scf-scan-r-1 /m);
    for (const text of [r.output, r.stderr, read("sonar.md") ?? "", read("sonar-scan.log") ?? ""]) expect(text).not.toContain(TOKEN);
  });
});

describe("the tool's side of the protocol (in-process server)", () => {
  it("does not remove .scannerwork before the engine's end line, when the stop is slow", async () => {
    const scanning = gate();
    const stopped = gate();
    let endScan: (() => void) | undefined;
    const port = await serve((req, res) => {
      if (req.url === "/scan") {
        mkdirSync(join(work, ".scannerwork"));
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.write(`${JSON.stringify({ out: "scanning\n" })}\n`);
        endScan = () => res.end(`${JSON.stringify({ end: { kind: "stopped", cancelled: true } })}\n`);
        scanning.open();
        return;
      }
      // the stop is answered at once; the end line comes only when the case sends it
      req.resume();
      res.writeHead(204).end();
      stopped.open();
    });
    const cancel = new AbortController();
    const done = runSonarScan(input({ port, key: KEY }, { signal: cancel.signal }));
    await scanning.opened;
    cancel.abort();
    await stopped.opened;
    expect(existsSync(join(work, ".scannerwork"))).toBe(true);
    endScan?.();
    await done;
    expect(existsSync(join(work, ".scannerwork"))).toBe(false);
    expect(read("sonar.md")).toContain("the scan was cancelled");
  });

  it("cuts off a /stop that gets no answer, and gives up the wait for the end line", async () => {
    const stopSockets: Socket[] = [];
    const scanning = gate();
    const stopAsked = gate();
    const port = await serve((req, res) => {
      if (req.url === "/scan") {
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.write(`${JSON.stringify({ out: "scanner started\n" })}\n`);
        scanning.open();
        return;
      }
      stopSockets.push(req.socket);
      stopAsked.open();
    });
    const cancel = new AbortController();
    const done = runSonarScan(input({ port, key: KEY }, { signal: cancel.signal, launch: { port, key: KEY, stopRequestMs: 100, backstopMs: 300 } }));
    await scanning.opened;
    cancel.abort();
    await stopAsked.opened;
    await done;
    expect(read("sonar.md")).toContain("the scan was cancelled");
  });

  it("an end line that is not valid, a stream that is cut off, and a refusal all end as 'could not be started'", async () => {
    const bad = await serve((_req, res) => {
      res.writeHead(200);
      res.end(`${JSON.stringify({ end: { kind: "bogus" } })}\n`);
    });
    const cut = await serve((_req, res) => {
      res.writeHead(200);
      res.write(`${JSON.stringify({ out: "x" })}\n`);
      setImmediate(() => res.destroy());
    });
    const no = await serve((_req, res) => res.writeHead(401).end());
    for (const port of [bad, cut, no]) {
      await runSonarScan(input({ port, key: KEY }));
      expect(read("sonar.md"), String(port)).toContain("the scanner could not be started");
    }
  });

  it("keeps a scanner output with the token out of the log, also when the engine did not hide it", async () => {
    const port = await serve((_req, res) => {
      res.writeHead(200);
      res.write(`${JSON.stringify({ out: `key ${TOKEN}\n` })}\n`);
      res.end(`${JSON.stringify({ end: { kind: "exit", code: 3 } })}\n`);
    });
    await runSonarScan(input({ port, key: KEY }));
    expect(read("sonar-scan.log")).not.toContain(TOKEN);
    expect(read("sonar.md")).toContain("the scanner failed (exit code 3)");
  });
});
