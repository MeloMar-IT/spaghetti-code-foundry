// The command line's side of the export hold (#1098) with a fake client: transient failures, the lease and the drain limit.
import { describe, expect, it, vi } from "vitest";
import { holdForExport, type HoldClient } from "../src/data/export-hold-client.js";
import type { HoldView } from "../src/server/data-export-hold.js";

const MINUTE = 60_000;

function view(over: Partial<HoldView> = {}): HoldView {
  const now = Date.now();
  return {
    id: "h1", pid: 42, since: new Date(now).toISOString(), until: new Date(now + 10 * MINUTE).toISOString(),
    waitUntil: new Date(now).toISOString(), waitMinutes: 0, state: "waiting", active: [], finished: [], stopped: [], ...over,
  };
}

function client(over: Partial<HoldClient> = {}) {
  return {
    hold: vi.fn(async () => view()),
    renew: vi.fn(async () => view()),
    status: vi.fn(async (): Promise<HoldView | null> => view({ state: "ready" })),
    release: vi.fn(async () => ({ released: true })),
    ...over,
  };
}

const opts = (c: HoldClient, over: Partial<Parameters<typeof holdForExport>[0]> = {}) => ({
  client: c, waitMinutes: 0, say: () => {}, pollMs: 1, renewMs: 1, retryMs: 1, ...over,
});

describe("holdForExport", () => {
  it("goes on after one failed renewal: the next one renews the same lease", async () => {
    const c = client({
      renew: vi.fn().mockRejectedValueOnce(new Error("network")).mockResolvedValue(view({ state: "ready" })),
      status: vi.fn().mockResolvedValueOnce(view()).mockResolvedValueOnce(view()).mockResolvedValue(view({ state: "ready" })),
    });
    const held = await holdForExport(opts(c));
    // the second renewal happens while the wait goes on
    await vi.waitFor(() => expect(c.renew.mock.calls.length).toBeGreaterThanOrEqual(2));
    await expect(held.confirm()).resolves.toBeUndefined();
    expect(await held.release()).toBeUndefined();
    expect(c.release).toHaveBeenCalledTimes(1);
  });

  it("is lost when no renewal succeeds before the lease the server granted ends", async () => {
    const c = client({
      hold: vi.fn(async () => view({ until: new Date(Date.now() + 40).toISOString() })),
      renew: vi.fn(async () => { throw new Error("down"); }),
      status: vi.fn(async () => view()),
    });
    await expect(holdForExport(opts(c, { renewMs: 5 }))).rejects.toThrow("the server ended the hold during the export");
    expect(c.release).toHaveBeenCalledTimes(1);
  });

  it("fails and releases when the Foundry does not drain within the limit after the wait", async () => {
    const c = client({ status: vi.fn(async () => view({ active: [{ runId: "r9", step: "implement", uncuttable: false }] })) });
    await expect(holdForExport(opts(c, { drainMs: 20, pollMs: 5 }))).rejects.toThrow("did not drain within 30 minutes");
    expect(c.release).toHaveBeenCalledTimes(1);
  });

  it("asks for the status again after one that cannot be read", async () => {
    const c = client({
      status: vi.fn().mockRejectedValueOnce(new Error("reset")).mockResolvedValue(view({ state: "ready" })),
    });
    await expect(holdForExport(opts(c))).resolves.toBeDefined();
    expect(c.status).toHaveBeenCalledTimes(2);
  });

  it("confirms again after one failed renewal, and fails when the hold is gone", async () => {
    const ok = client({ renew: vi.fn().mockRejectedValueOnce(new Error("network")).mockResolvedValue(view({ state: "ready" })) });
    const held = await holdForExport(opts(ok));
    await expect(held.confirm()).resolves.toBeUndefined();
    await held.release();

    const gone = client({ renew: vi.fn().mockRejectedValue(new Error("this export hold has ended")) });
    const held2 = await holdForExport(opts(gone, { renewMs: 60_000 }));
    await expect(held2.confirm()).rejects.toThrow("the server ended the hold during the export");
    await held2.release();
  });
});
