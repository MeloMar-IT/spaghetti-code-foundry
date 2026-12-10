import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import { liveCheck, liveCommand, stopForContainer, stopGrace, stopsInContainer, type ContainerStopOptions, type LiveRequest, type LiveResponse, type LiveTransport } from "../src/container.js";
import type { QueuedJob } from "../src/queue/scheduler.js";
import { SelfUpdater } from "../src/self-update.js";

/** A scheduler that records what the stop asks of it, and a clock only the sleeps move. */
function fake(runs: Record<string, string | undefined>, o: { saves?: boolean[]; reject?: boolean; onSleep?: (n: number) => void } = {}) {
  const calls: string[] = [];
  const logs: string[] = [];
  const interrupts: { ids: string[]; timeoutMs?: number; saveFirst?: boolean; resume?: (q: QueuedJob) => boolean }[] = [];
  const saves = [...(o.saves ?? [])];
  let time = 0;
  let sleeps = 0;
  const options: ContainerStopOptions = {
    scheduler: {
      queue: () => ({ active: Object.keys(runs).map((runId) => ({ runId })), pending: [] }) as never,
      currentStep: (id) => runs[id],
      interrupt: async (ids, timeoutMs, x) => {
        calls.push("interrupt");
        interrupts.push({ ids, timeoutMs, ...x });
        if (o.reject) throw new Error("boom");
        return true;
      },
      retryResumes: () => (calls.push("save"), saves.shift() ?? true),
      drain: () => void calls.push("drain"),
      close: () => void calls.push("close"),
      reserveResumes: () => (calls.push("reserve"), []),
    },
    graceMs: 20_000,
    log: (m) => void logs.push(m),
    now: () => time,
    sleep: async (ms) => {
      time += ms;
      o.onSleep?.(++sleeps);
    },
  };
  return { options, calls, logs, interrupts, time: () => time };
}

describe("stopGrace", () => {
  it.each([
    [undefined, 20_000], ["", 20_000], ["0", 0], ["45", 45_000], ["3600", 3_600_000],
  ])("reads %j", (value, ms) => {
    expect(stopGrace({ SCF_STOP_GRACE_SECONDS: value })).toEqual({ ms });
  });

  it.each(["3601", "99999", "abc", "-1", "1.5"])("falls back to 20 s and says so for %j", (value) => {
    const g = stopGrace({ SCF_STOP_GRACE_SECONDS: value });
    expect(g.ms).toBe(20_000);
    expect(g.problem).toContain("SCF_STOP_GRACE_SECONDS");
  });
});

describe("stopsInContainer", () => {
  it("is only SIGTERM in a container", () => {
    expect(stopsInContainer("SIGTERM", true)).toBe(true);
    expect([stopsInContainer("SIGTERM", false), stopsInContainer("SIGINT", true), stopsInContainer("SIGINT", false)]).toEqual([false, false, false]);
  });
});

describe("stopForContainer", () => {
  it("only drains when no run is active", async () => {
    const f = fake({});
    expect(await stopForContainer(f.options)).toEqual({ cut: [], interrupted: [], stopped: true, saved: true });
    expect(f.calls).toEqual(["drain", "close", "reserve", "save"]);
  });

  it("saves the resumes before it waits for a run in a step that must not be cut", async () => {
    const f = fake({ a: "push" }, { onSleep: () => void f.calls.push("sleep") });
    await stopForContainer(f.options);
    expect(f.calls.indexOf("reserve")).toBeGreaterThanOrEqual(0);
    expect(f.calls.indexOf("reserve")).toBeLessThan(f.calls.indexOf("sleep"));
  });

  it("waits while a run pushes, and no longer, then interrupts every active run", async () => {
    const runs: Record<string, string> = { a: "push", b: "implement" };
    const f = fake(runs, { onSleep: (n) => void (n === 2 && (runs.a = "report")) });
    const r = await stopForContainer(f.options);
    expect(r).toMatchObject({ cut: [], interrupted: ["a", "b"], stopped: true });
    expect(f.time()).toBe(1_000);
    expect(f.calls).toEqual(["drain", "close", "reserve", "interrupt", "save"]);
    expect(f.interrupts[0]).toMatchObject({ ids: ["a", "b"], timeoutMs: 10_000, saveFirst: true });
  });

  it("cuts a run that is still in an uncuttable step after the grace time", async () => {
    const f = fake({ a: "merge_develop" });
    const r = await stopForContainer(f.options);
    expect(r.cut).toEqual([{ runId: "a", step: "merge_develop" }]);
    expect(r.interrupted).toEqual(["a"]);
    expect(f.time()).toBe(20_000);
  });

  it("does not wait with a grace time of 0", async () => {
    const f = fake({ a: "push" });
    const r = await stopForContainer({ ...f.options, graceMs: 0 });
    expect(r.interrupted).toEqual(["a"]);
    expect(f.time()).toBe(0);
  });

  it("asks for a resume only for runs no watcher resumes", async () => {
    const f = fake({ a: "implement" });
    await stopForContainer({ ...f.options, watcherResumes: (s) => s === "watched" });
    const resume = f.interrupts[0]!.resume!;
    expect(resume({ runId: "x", source: "watched" } as QueuedJob)).toBe(false);
    expect(resume({ runId: "y", source: "ui" } as QueuedJob)).toBe(true);
  });

  it("tries to save the resumes again, and gives up after 3 failures", async () => {
    const twice = fake({ a: "implement" }, { saves: [false, true] });
    expect((await stopForContainer(twice.options)).saved).toBe(true);
    expect(twice.calls.filter((c) => c === "save")).toHaveLength(2);
    const never = fake({ a: "implement" }, { saves: [false, false, false, true] });
    expect((await stopForContainer(never.options)).saved).toBe(false);
    expect(never.calls.filter((c) => c === "save")).toHaveLength(3);
    expect(never.logs.join("\n")).toContain("could not be saved");
  });

  it("goes on when the interrupt fails", async () => {
    const f = fake({ a: "implement" }, { reject: true });
    expect((await stopForContainer(f.options)).stopped).toBe(false);
    expect(f.logs).toContain("container: not every run stopped in time");
  });
});

describe("liveCheck", () => {
  const servers: Server[] = [];
  const listen = (handler: RequestListener, host = "127.0.0.1") =>
    new Promise<number>((resolve, reject) => {
      const s = createServer(handler);
      s.once("error", reject);
      s.listen(0, host, () => {
        servers.push(s);
        resolve((s.address() as AddressInfo).port);
      });
    });
  const answer = (status: number, body: string): RequestListener => (_req, res) => void res.writeHead(status).end(body);
  const close = (s: Server) => new Promise((r) => (s.closeAllConnections(), s.close(r)));
  afterEach(async () => {
    await Promise.all(servers.splice(0).map(close));
  });

  it("is true for 200 ok on /api/live", async () => {
    const asked: string[] = [];
    const port = await listen((req, res) => {
      asked.push(`${req.method} ${req.url}`);
      res.end('{"ok":true}');
    });
    expect(await liveCheck({ port })).toEqual({ ok: true });
    expect(asked).toEqual(["GET /api/live"]);
  });

  it("is false when nothing listens", async () => {
    const port = await listen(answer(200, ""));
    await close(servers.pop()!);
    const r = await liveCheck({ port });
    expect(r.ok).toBe(false);
    expect(r.why).toBeTruthy();
  });

  describe("with a fake transport: no socket, no real waiting", () => {
    class FakeRequest extends EventEmitter implements LiveRequest {
      destroyed = false;
      destroy(): void {
        this.destroyed = true;
      }
    }
    class FakeResponse extends EventEmitter implements LiveResponse {
      constructor(readonly statusCode: number) {
        super();
      }
      setEncoding(): void {}
    }
    /** What one address answers. `expire` fires the deadline after the answer, as a silent server would. */
    type Step = { status?: number; chunks?: string[]; end?: boolean; close?: boolean; error?: NodeJS.ErrnoException; advance?: number; expire?: boolean };
    function fake(answer: (host: string) => Step) {
      const hosts: string[] = [];
      const requests: FakeRequest[] = [];
      const timers: { ms: number; fn: () => void; cancelled: boolean }[] = [];
      const clock = { t: 0 };
      const transport: LiveTransport = {
        request(o, onResponse) {
          hosts.push(o.host);
          const req = new FakeRequest();
          requests.push(req);
          queueMicrotask(() => {
            const s = answer(o.host);
            clock.t += s.advance ?? 0;
            if (s.error) {
              req.emit("error", s.error);
              return;
            }
            const res = new FakeResponse(s.status ?? 200);
            onResponse(res);
            for (const c of s.chunks ?? []) res.emit("data", c);
            if (s.end) res.emit("end");
            if (s.close) res.emit("close");
            if (s.expire) for (const t of timers) if (!t.cancelled) t.fn();
          });
          return req;
        },
        setTimer(fn, ms) {
          const t = { ms, fn, cancelled: false };
          timers.push(t);
          return () => void (t.cancelled = true);
        },
      };
      return { transport, hosts, requests, timers, clock };
    }
    const check = (f: ReturnType<typeof fake>, hosts = ["127.0.0.1"], timeoutMs = 5_000) =>
      liveCheck({ port: 1, hosts, timeoutMs, transport: f.transport, now: () => f.clock.t });

    it("is true for 200 with ok:true, and ends the request", async () => {
      const f = fake(() => ({ chunks: ['{"ok":true}'], end: true }));
      expect(await check(f)).toEqual({ ok: true });
      expect(f.requests[0]!.destroyed).toBe(true);
    });

    it.each([
      [503, '{"ok":true}'], [200, '{"ok":false}'], [200, "not json"],
    ])("is false for status %i with the answer %j", async (status, body) => {
      const f = fake(() => ({ status, chunks: [body], end: true }));
      expect((await check(f)).ok).toBe(false);
    });

    it("stops reading an answer that is too long", async () => {
      const f = fake(() => ({ chunks: ["x".repeat(2_000)] }));
      expect(await check(f)).toEqual({ ok: false, why: "the answer is too long" });
      expect(f.requests[0]!.destroyed).toBe(true);
    });

    it("is false for an answer that is cut off before its end", async () => {
      const f = fake(() => ({ chunks: ['{"ok"'], close: true }));
      expect(await check(f)).toEqual({ ok: false, why: "the answer was cut off" });
    });

    it("ends with the deadline for a silent server, and destroys the request", async () => {
      const f = fake(() => ({ expire: true }));
      expect(await check(f)).toEqual({ ok: false, why: "no answer in time" });
      expect(f.timers[0]!.ms).toBe(5_000);
      expect(f.requests[0]!.destroyed).toBe(true);
    });

    it("does not let trickled bytes move the deadline", async () => {
      const f = fake(() => ({ chunks: [" ", " ", " "], expire: true }));
      expect(await check(f)).toEqual({ ok: false, why: "no answer in time" });
    });

    it("reports a request error with its code", async () => {
      const f = fake(() => ({ error: Object.assign(new Error("reset"), { code: "ECONNRESET" }) }));
      expect(await check(f)).toEqual({ ok: false, why: "ECONNRESET" });
    });

    it("tries the next address when one refuses, and not after a wrong answer", async () => {
      const refused = fake((host) => (host === "::1" ? { error: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }) } : { chunks: ['{"ok":true}'], end: true }));
      expect(await check(refused, ["::1", "127.0.0.1"])).toEqual({ ok: true });
      expect(refused.hosts).toEqual(["::1", "127.0.0.1"]);
      const wrong = fake(() => ({ status: 503, end: true }));
      expect((await check(wrong, ["127.0.0.1", "::1"])).ok).toBe(false);
      expect(wrong.hosts).toEqual(["127.0.0.1"]);
    });

    it("gives the next address only the time that is left", async () => {
      const f = fake((host) => (host === "::1" ? { advance: 1_200, error: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }) } : { chunks: ['{"ok":true}'], end: true }));
      expect(await check(f, ["::1", "127.0.0.1"], 5_000)).toEqual({ ok: true });
      expect(f.timers.map((t) => t.ms)).toEqual([5_000, 3_800]);
    });
  });

  it("answers the real loopback server, which the other tests fake", async () => {
    const port = await listen(answer(200, '{"ok":true}'));
    expect(await liveCheck({ port, hosts: ["127.0.0.1"] })).toEqual({ ok: true });
  });

  it("gives scf live its exit code", async () => {
    const port = await listen(answer(200, '{"ok":true}'));
    const out: string[] = [];
    const io = { out: (s: string) => void out.push(s), err: (s: string) => void out.push(s) };
    expect(await liveCommand(["--port", String(port)], io)).toBe(0);
    expect(out).toEqual(["live\n"]);
    for (const argv of [["--port", "0"], ["--port", "x"], ["--port", "70000"], ["--nope"], ["extra"]]) {
      out.length = 0;
      expect(await liveCommand(argv, io)).toBe(1);
      expect(out).toEqual(["usage: scf live [--port 4777]\n"]);
    }
  });
});

describe("the self-updater in a container", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "container-update-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("never starts, even when self-update is on", async () => {
    const logs: string[] = [];
    let read = 0;
    const updater = new SelfUpdater({
      offBecause: "container",
      config: () => (read++, { enabled: true, repo: "acme/foundry" }) as never,
      idle: () => true,
      drain: () => void logs.push("drain"),
      beforeExit: () => {},
      log: (m) => void logs.push(m),
      dir,
      file: join(dir, "self-update.json"),
      everyMs: 1,
    });
    updater.start();
    updater.reopen();
    await updater.tick(true);
    expect(updater.view().status?.stage).toEqual({ kind: "off", reason: "container" });
    expect(logs).toEqual(["self-update: off in a container; updates come from the image (change the image tag)"]);
    expect(read).toBe(0);
    expect(updater.busy()).toBe(false);
    expect(updater.holdsRestart()).toBeUndefined();
    updater.stop();
  });
});
