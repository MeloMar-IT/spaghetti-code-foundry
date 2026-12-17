// The container service's lifecycle (#1450): start-up and reconcile, the socket, the lock and the `scf containers` refusals.
// The docker calls are in memory; one real-process test is in containers-boundary.test.ts.
import { connect, createServer } from "node:net";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { containerRequest, fetchRunImageInService } from "../src/containers/client.js";
import { listArgs, networkListArgs } from "../src/containers/args.js";
import { containerName } from "../src/containers/names.js";
import { containersCommand } from "../src/containers/command.js";
import { baseRunImage } from "../src/containers/run-image.js";
import { startContainerService } from "../src/containers/service.js";
import { INSTALL, NAME, addRun, drive, harness, hold, makeRoot } from "./containers-helpers.js";

const root = makeRoot();
afterAll(() => rmSync(root, { recursive: true, force: true }));
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.();
});

describe("start-up", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => vi.useRealTimers());

  it("removes stopped and overdue containers, and keeps the others until their label deadline", async () => {
    const h = harness(root, { minuteMs: 20, now: () => 10_000 }, { max_minutes: 5 });
    const label = (run: string, deadline: number) => ({ "scf.install": INSTALL, "scf.run": run, "scf.deadline": String(deadline) });
    h.mem.boxes.set(containerName(INSTALL, "gone"), { id: "g", status: "exited", labels: label("gone", 99_999_999) });
    h.mem.boxes.set(containerName(INSTALL, "late"), { id: "l", status: "running", labels: label("late", 5_000) });
    h.mem.boxes.set(NAME, { id: "r", status: "running", labels: label("r1", 10_050) });
    drive(h.runDir);
    drive(addRun(h, "late"));
    const svc = await startContainerService(h.o);
    closers.push(() => svc.close());
    expect([...h.mem.boxes.keys()].sort()).toEqual([NAME, containerName(INSTALL, "late")].sort());
    await vi.advanceTimersByTimeAsync(0);
    await h.waitFor("expired");
    expect(h.mem.boxes.has(NAME)).toBe(true); // retained before its deadline
    await vi.advanceTimersByTimeAsync(49);
    expect(h.mem.boxes.has(NAME)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await h.waitFor("expired", 2);
    expect(h.mem.boxes.size).toBe(0);
  });

  it("answers no request before the containers are reconciled", async () => {
    const h = harness(root);
    h.mem.boxes.set(NAME, { id: "r", status: "running", labels: { "scf.install": INSTALL, "scf.run": "r1", "scf.deadline": String(Date.now() + 60_000) } });
    drive(h.runDir);
    const list = hold(h.mem, "ps");
    const starting = startContainerService(h.o);
    await list.arrived;
    expect(existsSync(h.o.socketPath)).toBe(false);
    await expect(containerRequest(h.o.socketPath, { op: "stop", runId: "r1" })).rejects.toThrow();
    expect(h.mem.calls.filter((c) => c[0] === "rm")).toEqual([]);
    list.release();
    const svc = await starting;
    closers.push(() => svc.close());
    expect(await containerRequest(h.o.socketPath, { op: "status", runId: "r1" })).toEqual({ ok: true, state: "running" });
    expect(h.mem.boxes.has(NAME)).toBe(true);
  });

  it("fails and leaves no socket or lock when a container cannot be read", async () => {
    const h = harness(root);
    h.mem.boxes.set(NAME, { id: "r", status: "running", labels: { "scf.install": INSTALL, "scf.run": "r1", "scf.deadline": "1" } });
    h.mem.fail.add("inspect");
    await expect(startContainerService(h.o)).rejects.toThrow(/Cannot read a container/);
    expect(existsSync(h.o.socketPath)).toBe(false);
    expect(existsSync(join(h.o.socketPath, "..", "service.lock"))).toBe(false);
  });

  it("fails and leaves no socket or lock when the containers cannot be listed", async () => {
    const h = harness(root);
    h.mem.fail.add("ps");
    await expect(startContainerService(h.o)).rejects.toThrow(/Cannot list/);
    expect(existsSync(h.o.socketPath)).toBe(false);
    expect(existsSync(join(h.o.socketPath, "..", "service.lock"))).toBe(false);
  });
});

describe("the periodic sweep", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => vi.useRealTimers());

  it("removes a container whose run is not active, while the service runs", async () => {
    const h = harness(root, { sweepMs: 1000 });
    const svc = await startContainerService(h.o);
    closers.push(() => svc.close());
    h.mem.boxes.set(NAME, { id: "r", status: "running", labels: { "scf.install": INSTALL, "scf.run": "r1", "scf.deadline": String(Date.now() + 60_000) } });
    await vi.advanceTimersByTimeAsync(1000);
    await h.waitFor("orphan-removed");
    expect(h.mem.boxes.has(NAME)).toBe(false);
  });

  it("does not set the timer again when the service closes during a sweep", async () => {
    const h = harness(root, { sweepMs: 1000 });
    const svc = await startContainerService(h.o);
    closers.push(() => svc.close()); // registered at once, so a failure below cannot leak the service
    const list = hold(h.mem, "ps");
    await vi.advanceTimersByTimeAsync(1000); // the periodic sweep starts and waits for docker
    await list.arrived;
    const closing = svc.close();
    list.release();
    await closing;
    h.mem.gate.delete("ps");
    const before = h.mem.calls.filter((c) => c[0] === "ps").length;
    h.mem.boxes.set(NAME, { id: "r", status: "running", labels: { "scf.install": INSTALL, "scf.run": "r1", "scf.deadline": "1" } });
    await vi.advanceTimersByTimeAsync(10_000); // well past the next sweep: none may run
    expect(h.mem.calls.filter((c) => c[0] === "ps").length).toBe(before);
    expect(h.mem.boxes.has(NAME)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("the run image of an update, through the socket (#1463)", () => {
  /** Stages a release the way self-update does: a checkout of the commit in the data folder. */
  const stage = (data: string, version: string): void => {
    const dir = join(data, "self-update-stage", "images", "local");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(data, "self-update-stage", "package.json"), JSON.stringify({ version }));
    writeFileSync(join(dir, "versions.env"), "CLAUDE_CODE_VERSION=1.2.3\n");
    writeFileSync(join(dir, "run.Dockerfile"), "");
  };

  it("fails while Docker fails and refuses a run; once Docker works, the fetch builds the image and the run starts on it", async () => {
    const h = harness(root, { version: "9.8.7" }, { image: "node:22-slim", runs: "on" });
    const svc = await startContainerService(h.o);
    closers.push(() => svc.close());
    stage(h.data, "9.8.7");
    h.mem.fail.add("pull");
    const failed = await fetchRunImageInService(h.o.socketPath);
    expect(failed.ok).toBe(false);
    expect(failed.ok === false && failed.error).toMatch(/pull the base run image/);
    expect(h.mem.images.has("scf-run:9.8.7")).toBe(false);
    expect(await containerRequest(h.o.socketPath, { op: "start", runId: "r1", serverVersion: "9.8.7" })).toMatchObject({ ok: false });

    h.mem.fail.delete("pull");
    h.mem.pullable.add(baseRunImage("9.8.7"));
    expect(await fetchRunImageInService(h.o.socketPath)).toEqual({ ok: true, image: "scf-run:9.8.7", built: true });
    expect(await containerRequest(h.o.socketPath, { op: "start", runId: "r1", serverVersion: "9.8.7" })).toMatchObject({ ok: true });
    expect(h.mem.calls.some((c) => c[0] === "run" && c.includes("scf-run:9.8.7"))).toBe(true);
  });
});

describe("the socket", () => {
  it("has the modes 0700 and 0600, and answers through the client", async () => {
    const h = harness(root);
    const svc = await startContainerService(h.o);
    closers.push(() => svc.close());
    expect(statSync(join(h.o.socketPath, "..")).mode & 0o777).toBe(0o700);
    expect(statSync(h.o.socketPath).mode & 0o777).toBe(0o600);
    expect(await containerRequest(h.o.socketPath, { op: "status", runId: "r1" })).toEqual({ ok: true, state: "absent" });
    expect(await containerRequest(h.o.socketPath, { op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    expect(await containerRequest(h.o.socketPath, { op: "stop", runId: "r1" })).toEqual({ ok: true, state: "stopped" });
    await expect(containerRequest(h.o.socketPath, { op: "logs", runId: "r1", lines: 0 })).rejects.toThrow();
  });

  it("refuses a bad line from a client, logs it, and closes the connection", async () => {
    const h = harness(root);
    const svc = await startContainerService(h.o);
    closers.push(() => svc.close());
    const answer = await new Promise<string>((resolve, reject) => {
      const c = connect(h.o.socketPath);
      let buf = "";
      c.on("data", (d) => (buf += String(d)));
      c.on("close", () => resolve(buf));
      c.on("error", reject);
      c.write('{"op":"start","runId":"r1","mounts":["/"]}\n');
    });
    expect(JSON.parse(answer)).toMatchObject({ ok: false });
    expect(h.logs.some((l) => l.startsWith("refused a request"))).toBe(true);
    expect(h.mem.calls).toEqual([
      listArgs(INSTALL),
      networkListArgs(INSTALL),
      // the sweep of old run images (#1463)
      ["image", "ls", "--no-trunc", "--filter", "reference=scf-run", "--filter", "reference=scf-run-claim", "--format", "{{.Repository}}:{{.Tag}} {{.ID}}"],
    ]);
  });

  it("lets only one of two services start, also at the same time", async () => {
    const h = harness(root);
    const both = await Promise.allSettled([startContainerService(h.o), startContainerService(h.o)]);
    const won = both.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    expect(won).toHaveLength(1);
    closers.push(() => won[0]?.close() ?? Promise.resolve());
    expect(both.find((r) => r.status === "rejected")).toMatchObject({ reason: { message: expect.stringMatching(/already running/) } });
    await expect(startContainerService(h.o)).rejects.toThrow(/already running/);
  });

  it("closes: the socket and lock are gone, and an open connection ends", async () => {
    const h = harness(root);
    const svc = await startContainerService(h.o);
    const idle = connect(h.o.socketPath);
    idle.on("error", () => undefined);
    await new Promise<void>((resolve) => idle.once("connect", () => resolve()));
    const ended = new Promise<void>((resolve) => idle.once("close", () => resolve()));
    await svc.close();
    await ended;
    expect(existsSync(h.o.socketPath)).toBe(false);
    expect(existsSync(join(h.o.socketPath, "..", "service.lock"))).toBe(false);
  });

  it("closes a client that never sends a line", async () => {
    const h = harness(root, { receiveMs: 30 });
    const svc = await startContainerService(h.o);
    closers.push(() => svc.close());
    const idle = connect(h.o.socketPath);
    idle.on("error", () => undefined);
    let answer = "";
    idle.on("data", (chunk) => (answer += chunk));
    await new Promise<void>((resolve) => idle.once("close", () => resolve()));
    expect(answer).toBe(""); // closed by the service, without an answer
  });

  /** Stale: the socket file stays where the listener was, but nothing listens on it any more. */
  async function staleSocket(h: ReturnType<typeof harness>): Promise<void> {
    const svc = await startContainerService(h.o);
    const kept = `${h.o.socketPath}.kept`;
    renameSync(h.o.socketPath, kept);
    await svc.close();
    renameSync(kept, h.o.socketPath);
  }

  it("replaces a stale socket file", async () => {
    const h = harness(root);
    await staleSocket(h);
    const svc = await startContainerService(h.o);
    closers.push(() => svc.close());
    expect(await containerRequest(h.o.socketPath, { op: "status", runId: "r1" })).toMatchObject({ ok: true });
  });

  it("does not remove a socket that cannot be checked", async () => {
    const h = harness(root);
    await staleSocket(h);
    chmodSync(h.o.socketPath, 0);
    await expect(startContainerService(h.o)).rejects.toThrow(/not removed/);
    expect(existsSync(h.o.socketPath)).toBe(true);
    expect(existsSync(join(h.o.socketPath, "..", "service.lock"))).toBe(false);
  });

  it("does not delete a file that is not a socket", async () => {
    const h = harness(root);
    mkdirSync(join(h.o.socketPath, ".."), { recursive: true });
    writeFileSync(h.o.socketPath, "precious");
    await expect(startContainerService(h.o)).rejects.toThrow(/not a socket/);
    expect(readFileSync(h.o.socketPath, "utf8")).toBe("precious");
  });

  it("does not remove the socket of a newer service when an older one closes", async () => {
    const h = harness(root);
    const old = await startContainerService(h.o);
    unlinkSync(h.o.socketPath);
    const newer = createServer();
    await new Promise<void>((resolve) => newer.listen(h.o.socketPath, () => resolve()));
    await old.close();
    expect(existsSync(h.o.socketPath)).toBe(true);
    await new Promise<void>((resolve) => newer.close(() => resolve()));
  });

  it("refuses a socket path that is too long, and makes nothing", async () => {
    const h = harness(root, { socketPath: join(root, "x".repeat(100), "service.sock") });
    await expect(startContainerService(h.o)).rejects.toThrow(/longer than/);
    expect(existsSync(join(root, "x".repeat(100)))).toBe(false);
  });

  it("replaces the lock of a process that is gone", async () => {
    const h = harness(root);
    mkdirSync(join(h.o.socketPath, ".."), { recursive: true });
    writeFileSync(join(h.o.socketPath, "..", "service.lock"), "2147483646\n");
    const svc = await startContainerService(h.o);
    closers.push(() => svc.close());
    expect(readFileSync(join(h.o.socketPath, "..", "service.lock"), "utf8").trim()).toBe(String(process.pid));
  });
});

describe("scf containers", () => {
  const out: string[] = [];
  const io = { out: (s: string) => void out.push(s) };
  let n = 0;
  const home = (): string => {
    const h = join(root, `home${n++}`);
    mkdirSync(h, { recursive: true });
    return h;
  };

  it("refuses in the Foundry's own container", async () => {
    expect(await containersCommand([], io, { env: { SCF_CONTAINER: "1" }, uid: 501, home: home() })).toBe(1);
    expect(out.at(-1)).toMatch(/runs on the host/);
  });

  it("refuses extra arguments, root and Windows", async () => {
    expect(await containersCommand(["--x"], io, { env: {}, uid: 501, home: home() })).toBe(2);
    expect(await containersCommand([], io, { env: {}, uid: 0, home: home() })).toBe(1);
    expect(out.at(-1)).toMatch(/root/);
    expect(await containersCommand([], io, { env: {}, uid: 501, platform: "win32", home: home() })).toBe(1);
    expect(out.at(-1)).toMatch(/Windows/);
  });

  it("refuses an address for --tcp that is not valid, and a lone --tcp", async () => {
    for (const args of [["--tcp"], ["--tcp", "0.0.0.0:4780"], ["--tcp", "nonsense"], ["--tcp", "127.0.0.1:4780", "x"]]) expect(await containersCommand(args, io, { env: {}, uid: 501, home: home() }), args.join(" ")).toBe(2);
  });

  it("with --tcp makes the token file once (mode 0600), listens for it, and stops on SIGINT", async () => {
    const h = home();
    const port = await new Promise<number>((resolve) => {
      const s = createServer();
      s.listen(0, "127.0.0.1", () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => resolve(p));
      });
    });
    const before = out.length;
    const done = containersCommand(["--tcp", `127.0.0.1:${port}`], io, { env: {}, uid: 501, home: h, docker: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false }) });
    for (let i = 0; i < 200 && !out.slice(before).some((l) => /also listens/.test(l)); i++) await new Promise((r) => setTimeout(r, 25));
    const file = join(h, "containers", "token");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const token = readFileSync(file, "utf8").trim();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(out.slice(before).join("\n")).not.toContain(token);
    expect(await containerRequest({ host: "127.0.0.1", port, token }, { op: "status", runId: "r1" })).toEqual({ ok: true, state: "absent" });
    process.emit("SIGINT");
    expect(await done).toBe(0);
    // a second start keeps the token
    const again = containersCommand(["--tcp", `127.0.0.1:${port}`], io, { env: {}, uid: 501, home: h, docker: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false }) });
    for (let i = 0; i < 200 && !out.slice(before).filter((l) => /also listens/.test(l))[1]; i++) await new Promise((r) => setTimeout(r, 25));
    expect(readFileSync(file, "utf8").trim()).toBe(token);
    process.emit("SIGINT");
    expect(await again).toBe(0);
  });

  it("refuses when the install record cannot be read, and makes no folder", async () => {
    const h = home();
    writeFileSync(join(h, "install.json"), "not json");
    expect(await containersCommand([], io, { env: {}, uid: 501, home: h })).toBe(1);
    expect(out.at(-1)).toMatch(/install record/);
    expect(existsSync(join(h, "containers"))).toBe(false);
  });
});
