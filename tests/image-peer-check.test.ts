import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { httpRequest, main as peerMain, MAX_BODY, peerArgs, peerVerdict } from "../scripts/image-peer-check.mjs";

// Unit tests only: fake request and timers, no network, no process.
describe("image-peer-check", () => {
  it("peerVerdict is 0 only for 403 with HTTPS required", () => {
    expect(peerVerdict(403, '{"error":"HTTPS required"}').code).toBe(0);
    expect(peerVerdict(403, '{"error":"forbidden host"}').code).toBe(1);
    const ok = peerVerdict(200, '{"user":null}');
    expect(ok.code).toBe(1);
    expect(ok.message).toContain("200");
    expect(peerVerdict(500, "").code).toBe(1);
  });

  it("peerArgs reads an IPv4 address and an optional port", () => {
    expect(peerArgs(["172.17.0.2"])).toEqual({ address: "172.17.0.2", port: 4777 });
    expect(peerArgs(["172.17.0.2", "4777"])).toEqual({ address: "172.17.0.2", port: 4777 });
    for (const bad of [[], ["host.name"], ["999.1.1.1"], ["::1"], ["1.2.3.4", "0"], ["1.2.3.4", "70000"], ["1.2.3.4", "47x"]]) {
      expect(peerArgs(bad)).toBeUndefined();
    }
  });

  describe("main", () => {
    const io = () => {
      const out: string[] = [];
      const err: string[] = [];
      return { out, err, o: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } };
    };

    it("returns 0 for a refusal", async () => {
      const { out, o } = io();
      const code = await peerMain({ ...o, argv: ["172.17.0.2"], request: async () => ({ status: 403, body: '{"error":"HTTPS required"}' }) });
      expect(code).toBe(0);
      expect(out.join("")).toContain("HTTPS required");
    });

    it("returns 1 for any other answer", async () => {
      const { err, o } = io();
      const code = await peerMain({ ...o, argv: ["172.17.0.2"], request: async () => ({ status: 200, body: "{}" }) });
      expect(code).toBe(1);
      expect(err.join("")).toContain("200");
    });

    it("returns 2 when the request fails", async () => {
      const { err, o } = io();
      const code = await peerMain({ ...o, argv: ["172.17.0.2"], request: async () => { throw new Error("refused"); } });
      expect(code).toBe(2);
      expect(err.join("")).toContain("no answer");
    });

    it("returns 2 for bad arguments without a request", async () => {
      const { err, o } = io();
      const request = vi.fn();
      const code = await peerMain({ ...o, argv: ["999.1.1.1"], request });
      expect(code).toBe(2);
      expect(request).not.toHaveBeenCalled();
      expect(err.join("")).toContain("bad arguments");
    });
  });

  describe("httpRequest", () => {
    class Fake extends EventEmitter {
      statusCode = 200;
      destroy = vi.fn();
    }
    /** A fake get and a manual deadline timer; `fire()` runs the deadline. */
    const setup = () => {
      const req = new Fake();
      const res = new Fake();
      let deadline: (() => void) | undefined;
      const clearTimeout = vi.fn();
      const get = vi.fn((_o: unknown, cb: (r: Fake) => void) => {
        setImmediate(() => cb(res));
        return req;
      });
      const deps = {
        get, clearTimeout, timeoutMs: 1000,
        setTimeout: (fn: () => void) => { deadline = fn; return 1; },
      };
      return { req, res, get, clearTimeout, deps, fire: () => deadline?.() };
    };
    const tick = () => new Promise((r) => setImmediate(r));

    it("resolves with status and body and clears the timer", async () => {
      const t = setup();
      const p = httpRequest("172.17.0.2", 4777, t.deps);
      await tick();
      t.res.statusCode = 403;
      t.res.emit("data", Buffer.from('{"error":"HTTPS '));
      t.res.emit("data", Buffer.from('required"}'));
      t.res.emit("end");
      t.res.emit("close");
      await expect(p).resolves.toEqual({ status: 403, body: '{"error":"HTTPS required"}' });
      expect(t.clearTimeout).toHaveBeenCalledTimes(1);
      expect(t.get.mock.calls[0]?.[0]).toMatchObject({ host: "172.17.0.2", port: 4777, headers: { host: "localhost:4777" } });
    });

    it("rejects and destroys when the deadline passes while chunks trickle in", async () => {
      const t = setup();
      const p = httpRequest("172.17.0.2", 4777, t.deps);
      await tick();
      t.res.emit("data", Buffer.from("a"));
      t.fire();
      await expect(p).rejects.toThrow(/within 1 s/);
      expect(t.res.destroy).toHaveBeenCalled();
      expect(t.req.destroy).toHaveBeenCalled();
      expect(t.clearTimeout).toHaveBeenCalled();
    });

    it("rejects and destroys when the body is too long", async () => {
      const t = setup();
      const p = httpRequest("172.17.0.2", 4777, t.deps);
      await tick();
      t.res.emit("data", Buffer.alloc(MAX_BODY + 1));
      await expect(p).rejects.toThrow(/too long/);
      expect(t.res.destroy).toHaveBeenCalled();
      expect(t.req.destroy).toHaveBeenCalled();
    });

    it("rejects on a response error", async () => {
      const t = setup();
      const p = httpRequest("172.17.0.2", 4777, t.deps);
      await tick();
      t.res.emit("error", new Error("reset"));
      await expect(p).rejects.toThrow("reset");
      expect(t.req.destroy).toHaveBeenCalled();
    });

    it("rejects on a request error without a response", async () => {
      const t = setup();
      const p = httpRequest("172.17.0.2", 4777, t.deps);
      t.req.emit("error", new Error("ECONNREFUSED"));
      await expect(p).rejects.toThrow("ECONNREFUSED");
      expect(t.req.destroy).toHaveBeenCalled();
      expect(t.clearTimeout).toHaveBeenCalled();
    });

    it("rejects on a close before the end", async () => {
      const t = setup();
      const p = httpRequest("172.17.0.2", 4777, t.deps);
      await tick();
      t.res.emit("data", Buffer.from("x"));
      t.res.emit("close");
      await expect(p).rejects.toThrow(/closed before/);
      expect(t.res.destroy).toHaveBeenCalled();
    });
  });
});
