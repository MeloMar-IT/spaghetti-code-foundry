import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// The real chain for a late watcher save: real fetch, the real api.js, and a loopback server that commits the write and
// then holds its answer. The time limit is a controller the test aborts (no 15 s wait). The unit cases are in ui-watchers.test.ts.

/* eslint-disable @typescript-eslint/no-explicit-any */
const realFetch = globalThis.fetch;
let api: any;
let server: Server;
let base = "";
const events = new EventEmitter();
/** Watchers the server has committed, by id. */
const committed: { id: string }[] = [];
/** Lets the held answer of the current save go out. */
let release: () => void = () => {};
/** `header`: no answer until released. `body`: the headers and a part of the body, then nothing until released. */
let mode: "header" | "body" = "header";

const readBody = (req: IncomingMessage) => new Promise<string>((resolve) => {
  let raw = "";
  req.on("data", (c: Buffer) => { raw += c; });
  req.on("end", () => resolve(raw));
});

beforeAll(async () => {
  api = ((await import("../ui/api.js" as string)) as { api: any }).api;
  server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(committed.map((w) => ({ id: w.id, source: "issues", enabled: true }))));
      return;
    }
    const body = JSON.parse(await readBody(req));
    committed.push({ id: body.id }); // the write is committed before the answer is held
    const held = new Promise<void>((resolve) => { release = resolve; });
    events.emit("committed");
    res.writeHead(200, { "content-type": "application/json" });
    if (mode === "body") {
      res.write('{"ok":');
      await held;
      res.end("true}");
      return;
    }
    await held;
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  release();
  vi.restoreAllMocks();
  events.removeAllListeners();
  committed.length = 0;
  globalThis.fetch = realFetch;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** The time limits in the order they are made: the save's first, then the reread's. Only the test aborts them. */
const limits: AbortController[] = [];
const useLimits = () => {
  limits.length = 0;
  vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
    const c = new AbortController();
    limits.push(c);
    return c.signal;
  });
};
const lateReason = () => new DOMException("late", "TimeoutError");
/** The real fetch on the loopback server; a save (POST) also runs `afterAnswerStarts`, which is where the test expires it. */
const toServer = (afterAnswerStarts?: () => void) => (async (url: string, init: RequestInit) => {
  const res = await realFetch(base + url, init);
  if (init.method === "POST") afterAnswerStarts?.();
  return res;
}) as typeof fetch;

describe("a late watcher save against a real server", () => {
  it("an answer that does not come in time: late, and the reread shows what was committed", async () => {
    mode = "header";
    useLimits();
    globalThis.fetch = toServer();
    const save = api.addRepoWatcher("r1", { id: "guide-1", source: "issues" }, "a".repeat(64));
    await new Promise<void>((resolve) => events.once("committed", () => resolve()));
    limits[0]!.abort(lateReason());
    await expect(save).rejects.toMatchObject({ late: true, message: expect.stringContaining("It may have been saved") });
    expect(committed.map((w) => w.id)).toEqual(["guide-1"]);
    expect(await api.repoWatchers("r1")).toEqual([{ id: "guide-1", source: "issues", enabled: true }]);
  });

  it("a body that stalls after the headers: late, and the reread shows what was committed", async () => {
    mode = "body";
    useLimits();
    // the limit passes once the headers have come, so the body read is what fails; with no reason the body read
    // fails with an AbortError, not a TimeoutError
    globalThis.fetch = toServer(() => limits[0]!.abort());
    const save = api.addRepoWatcher("r1", { id: "guide-2", source: "issues" }, "b".repeat(64));
    await expect(save).rejects.toMatchObject({ late: true });
    expect(committed.map((w) => w.id)).toEqual(["guide-2"]);
    expect(await api.repoWatchers("r1")).toEqual([{ id: "guide-2", source: "issues", enabled: true }]);
  });
});
