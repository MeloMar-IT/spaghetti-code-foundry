import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CSV_WRITE_TIMEOUT_MS, sendCsv } from "../src/server/http.js";

interface Fake {
  res: ServerResponse;
  chunks: string[];
  ended: () => boolean;
  /** Resolves when the first write has happened. */
  written: Promise<void>;
}

/** A real, unconnected response; its write/end/destroy are replaced by spies. `onWrite` gives write's answer. */
function fakeRes(onWrite: (res: ServerResponse) => boolean): Fake {
  const res = new ServerResponse(new IncomingMessage(new Socket()));
  const chunks: string[] = [];
  let ended = false;
  let markWritten = () => {};
  const written = new Promise<void>((done) => {
    markWritten = done;
  });
  vi.spyOn(res, "writeHead").mockImplementation(() => res);
  vi.spyOn(res, "write").mockImplementation((chunk: unknown) => {
    chunks.push(String(chunk));
    const answer = onWrite(res);
    markWritten();
    return answer;
  });
  vi.spyOn(res, "end").mockImplementation(() => {
    ended = true;
    return res;
  });
  vi.spyOn(res, "destroy").mockImplementation(() => {
    res.destroyed = true;
    return res;
  });
  return { res, chunks, ended: () => ended, written };
}

function makeRows(count: number, size: number) {
  const state = { pulled: 0, finished: false };
  async function* rows(): AsyncGenerator<string[]> {
    try {
      for (let i = 0; i < count; i++) {
        state.pulled++;
        yield ["x".repeat(size)];
      }
    } finally {
      state.finished = true;
    }
  }
  return { rows, state };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("sendCsv write deadline", () => {
  it("destroys a response that never drains and removes its listeners", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = fakeRes(() => false);
    const { rows, state } = makeRows(1, 5);
    const done = sendCsv(f.res, "x.csv", ["a"], rows(), { writeTimeoutMs: 10 });
    await f.written;
    await vi.advanceTimersByTimeAsync(10);
    await done;
    expect(f.res.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(f.ended()).toBe(false);
    expect(f.res.listenerCount("drain")).toBe(0);
    expect(f.res.listenerCount("close")).toBe(0);
    expect(state.finished).toBe(true);
  });

  it("stops reading rows right after a mid-loop timeout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = fakeRes(() => false);
    const { rows, state } = makeRows(5, 70 * 1024);
    const done = sendCsv(f.res, "x.csv", ["a"], rows(), { writeTimeoutMs: 10 });
    await f.written;
    await vi.advanceTimersByTimeAsync(10);
    await done;
    expect(state.pulled).toBe(1);
    expect(state.finished).toBe(true);
    expect(f.ended()).toBe(false);
  });

  it("finishes when the response drains", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = fakeRes((res) => {
      setImmediate(() => res.emit("drain"));
      return false;
    });
    const { rows } = makeRows(3, 5);
    await sendCsv(f.res, "x.csv", ["a"], rows(), { writeTimeoutMs: 1000 });
    expect(f.ended()).toBe(true);
    expect(f.res.destroyed).toBe(false);
    expect(f.chunks.join("")).toBe("a\r\nxxxxx\r\nxxxxx\r\nxxxxx\r\n");
    expect(f.res.listenerCount("drain")).toBe(0);
    expect(f.res.listenerCount("close")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns quietly when the client closes during the wait", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = fakeRes((res) => {
      setImmediate(() => {
        res.destroyed = true;
        res.emit("close");
      });
      return false;
    });
    const { rows, state } = makeRows(5, 70 * 1024);
    await sendCsv(f.res, "x.csv", ["a"], rows(), { writeTimeoutMs: 1000 });
    expect(f.ended()).toBe(false);
    expect(state.pulled).toBe(1);
    expect(state.finished).toBe(true);
    expect(f.res.listenerCount("drain")).toBe(0);
    expect(f.res.listenerCount("close")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not wait when the response is already destroyed", async () => {
    const f = fakeRes((res) => {
      res.destroyed = true;
      return false;
    });
    const once = vi.spyOn(f.res, "once");
    const { rows } = makeRows(1, 5);
    await sendCsv(f.res, "x.csv", ["a"], rows());
    expect(once).not.toHaveBeenCalled();
    expect(f.ended()).toBe(false);
  });

  it("uses CSV_WRITE_TIMEOUT_MS by default, also for an invalid value", async () => {
    for (const opts of [undefined, { writeTimeoutMs: 0 }]) {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const f = fakeRes(() => false);
      const { rows } = makeRows(1, 5);
      const done = sendCsv(f.res, "x.csv", ["a"], rows(), opts);
      await f.written;
      await vi.advanceTimersByTimeAsync(CSV_WRITE_TIMEOUT_MS - 1);
      expect(f.res.destroyed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await done;
      expect(f.res.destroyed).toBe(true);
      vi.useRealTimers();
    }
  });
});
