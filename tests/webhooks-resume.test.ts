import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { dataHome } from "../src/auth/store.js";
import { resumeWebhookWork, retryWebhookWork, webhookTicketDone, type WorkContext } from "../src/server/api-webhooks.js";
import { DELIVERIES_FILE, loadDeliveries, PendingWork, ReplayGuard, saveDeliveries, webhooksPath } from "../src/webhooks/webhooks.js";

const LIVE = "a".repeat(24);
const DEAD = "b".repeat(24);
const record = (id: string): Record<string, string> => ({
  id,
  watcher: "w1",
  owner: "00000000-0000-4000-8000-000000000001",
  credential: "00000000-0000-4000-8000-000000000002",
  created: "2026-12-01T00:00:00.000Z",
  by: "00000000-0000-4000-8000-000000000003",
});
const deliveriesPath = (): string => join(dataHome(), DELIVERIES_FILE);

function writeHooks(...ids: string[]): void {
  writeFileSync(webhooksPath(), JSON.stringify({ version: 1, hooks: ids.map(record) }));
}
function writeWork(...items: { hook: string; ticket: string }[]): void {
  const work = new PendingWork();
  for (const i of items) work.add({ hook: i.hook, watcher: "w1", ticket: i.ticket });
  saveDeliveries(new ReplayGuard(), work, Date.now());
}
function fixture(accept: (id: string, t?: string) => boolean = () => true): { ctx: WorkContext; kicks: string[]; logs: string[] } {
  const kicks: string[] = [];
  const logs: string[] = [];
  const ctx: WorkContext = {
    opts: { log: (m) => void logs.push(m) },
    watchers: {
      kickNow: (id, t) => {
        const ok = accept(id, t);
        if (ok) kicks.push(`${id}/${t ?? ""}`);
        return ok;
      },
    },
  };
  return { ctx, kicks, logs };
}

afterEach(() => {
  rmSync(deliveriesPath(), { recursive: true, force: true });
  rmSync(webhooksPath(), { force: true });
});

describe("taking up saved webhook tickets again (#2045)", () => {
  it("hands over at start, and a retry afterwards does nothing", () => {
    writeHooks(LIVE);
    writeWork({ hook: LIVE, ticket: "7" });
    const { ctx, kicks } = fixture();
    resumeWebhookWork(ctx, "w1");
    expect(kicks).toEqual(["w1/7"]);
    retryWebhookWork(ctx, "w1");
    expect(kicks).toEqual(["w1/7"]);
  });

  it("an unreadable deliveries file is tried again at the end of the next checks, then once", () => {
    writeHooks(LIVE);
    writeWork({ hook: LIVE, ticket: "7" });
    const keep = readFileSync(deliveriesPath(), "utf8");
    writeFileSync(deliveriesPath(), "{");
    const { ctx, kicks, logs } = fixture();
    resumeWebhookWork(ctx, "w1");
    expect(kicks).toEqual([]);
    expect(logs.some((l) => l.includes("could not be taken up") && l.endsWith("the end of its next check tries again"))).toBe(true);
    retryWebhookWork(ctx, "w1");
    expect(kicks).toEqual([]);
    expect(logs.filter((l) => l.includes("could not be taken up"))).toHaveLength(2);
    writeFileSync(deliveriesPath(), keep);
    retryWebhookWork(ctx, "w1");
    expect(kicks).toEqual(["w1/7"]);
    retryWebhookWork(ctx, "w1");
    expect(kicks).toEqual(["w1/7"]);
  });

  it("an unreadable webhook list is tried again", () => {
    writeHooks(LIVE);
    writeWork({ hook: LIVE, ticket: "7" });
    writeFileSync(webhooksPath(), "{");
    const { ctx, kicks } = fixture();
    resumeWebhookWork(ctx, "w1");
    expect(kicks).toEqual([]);
    writeHooks(LIVE);
    retryWebhookWork(ctx, "w1");
    expect(kicks).toEqual(["w1/7"]);
  });

  it("a retry for another watcher does nothing and does not throw", () => {
    writeFileSync(deliveriesPath(), "{");
    const { ctx, kicks } = fixture();
    resumeWebhookWork(ctx, "w1");
    expect(() => retryWebhookWork(ctx, "w2")).not.toThrow();
    expect(kicks).toEqual([]);
  });

  it("never throws, with both files broken", () => {
    writeFileSync(deliveriesPath(), "{");
    writeFileSync(webhooksPath(), "{");
    const { ctx } = fixture();
    expect(() => resumeWebhookWork(ctx, "w1")).not.toThrow();
    expect(() => retryWebhookWork(ctx, "w1")).not.toThrow();
  });

  it("drops the tickets of a deleted webhook", () => {
    writeHooks(LIVE);
    writeWork({ hook: DEAD, ticket: "8" });
    const { ctx, kicks } = fixture();
    resumeWebhookWork(ctx, "w1");
    expect(kicks).toEqual([]);
    expect(loadDeliveries(Date.now()).work.all()).toEqual([]);
  });

  it("puts dropped tickets back when the save fails, and finishes on a later try with the same context", () => {
    writeHooks(LIVE);
    writeWork({ hook: DEAD, ticket: "8" }, { hook: LIVE, ticket: "7" });
    const keep = readFileSync(deliveriesPath(), "utf8");
    const { ctx, kicks, logs } = fixture();
    webhookTicketDone(ctx, "other", "1"); // loads the saved tickets into this context
    rmSync(deliveriesPath());
    mkdirSync(deliveriesPath()); // a save cannot replace a folder
    resumeWebhookWork(ctx, "w1");
    expect(kicks).toEqual([]);
    expect(logs.some((l) => l.includes("could not be taken up"))).toBe(true);
    rmSync(deliveriesPath(), { recursive: true });
    writeFileSync(deliveriesPath(), keep);
    retryWebhookWork(ctx, "w1");
    expect(kicks).toEqual(["w1/7"]);
    expect(loadDeliveries(Date.now()).work.all().map((w) => w.ticket)).toEqual(["7"]);
    retryWebhookWork(ctx, "w1");
    expect(kicks).toEqual(["w1/7"]);
  });

  it("keeps a refused ticket for a later check without handing over accepted ones again", () => {
    writeHooks(LIVE);
    writeWork({ hook: LIVE, ticket: "7" }, { hook: LIVE, ticket: "9" });
    const state = { open: false };
    const { ctx, kicks } = fixture((_id, t) => state.open || t !== "9");
    resumeWebhookWork(ctx, "w1");
    expect(kicks).toEqual(["w1/7"]);
    retryWebhookWork(ctx, "w1");
    expect(kicks).toEqual(["w1/7"]);
    state.open = true; // room again
    retryWebhookWork(ctx, "w1");
    expect(kicks).toEqual(["w1/7", "w1/9"]);
    retryWebhookWork(ctx, "w1");
    expect(kicks).toEqual(["w1/7", "w1/9"]);
  });
});
