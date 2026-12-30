import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  REASON_DECIDER_QUEUE_FULL,
  REASON_DECIDER_QUEUE_TIMEOUT,
  REASON_DECIDER_TIMEOUT,
  disposeAccessDecider,
  supplyAccessDecider,
  type AccessQuestion,
} from "../src/auth/access-decider.js";
import { askPlaces, ownAccessScope } from "../src/server/access-scope.js";

// The queue for the 16 turns of the access decider (#2017): its size, its deadline, and leaving it. Unit tests with a fake clock.

const user = { id: "u1", role: "user" as const };
let reports: string[] = [];
let calls: { q: AccessQuestion; signal: AbortSignal }[] = [];
let resolvers: (() => void)[] = [];
let asked: Promise<boolean>[] = [];
let settled = 0;
let draining = false;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  reports = [];
  calls = [];
  resolvers = [];
  asked = [];
  settled = 0;
  draining = false;
  supplyAccessDecider({
    owner: "t",
    plugin: "p",
    decider: {
      decide: (q, signal) => {
        calls.push({ q, signal });
        if (draining) return { decision: "allow" as const };
        return new Promise((resolve) => resolvers.push(() => resolve({ decision: "allow" as const })));
      },
    },
    report: (r) => void reports.push(r),
  });
});

const flush = (): Promise<void> => vi.advanceTimersByTimeAsync(0);

/** Settles every question that is asked, also the ones that start while this runs. Bounded: it fails instead of hanging. */
async function settleAll(): Promise<void> {
  draining = true;
  try {
    for (let round = 0; round < 100 && settled < asked.length; round++) {
      const now = resolvers.splice(0);
      for (const r of now) r();
      await flush();
    }
    expect(settled).toBe(asked.length);
  } finally {
    draining = false;
  }
}

afterEach(async () => {
  try {
    await settleAll();
  } finally {
    vi.useRealTimers();
    disposeAccessDecider("t");
  }
});

function ask(workspaces: string[], signal?: AbortSignal): Promise<boolean> {
  const p = ownAccessScope(() => askPlaces(user, "see-work", workspaces.map((workspace) => ({ workspace })), signal)).then((ok) => {
    settled++;
    return ok;
  });
  asked.push(p);
  return p;
}

/** 16 questions that hold all turns: 4 callers with 4 places each. */
async function hold(): Promise<void> {
  for (let c = 0; c < 4; c++) void ask([0, 1, 2, 3].map((i) => `h${c}-${i}`));
  await flush();
  expect(calls).toHaveLength(16);
}

const workspacesAsked = (): string[] => calls.map((c) => c.q.place.workspace);

describe("the queue for turns of the access decider", () => {
  it("does not ask a question whose request is already gone", async () => {
    await hold();
    const gone = new AbortController();
    gone.abort();
    expect(await ask(["late"], gone.signal)).toBe(false);
    await settleAll();
    expect(workspacesAsked()).not.toContain("late");
  });

  it("lets a waiting question leave when its request disconnects, and gives the turn to the next", async () => {
    await hold();
    const gone = new AbortController();
    const a = ask(["a"], gone.signal);
    const b = ask(["b"]);
    await flush();
    gone.abort();
    expect(await a).toBe(false);
    resolvers[0]!();
    await flush();
    expect(workspacesAsked()).toContain("b");
    expect(workspacesAsked()).not.toContain("a");
    await settleAll();
    expect(await b).toBe(true);
  });

  it("refuses the 65th waiting question at once and reports it once", async () => {
    await hold();
    for (let c = 0; c < 16; c++) void ask([0, 1, 2, 3].map((i) => `q${c}-${i}`));
    await flush();
    expect(calls).toHaveLength(16);
    expect(await ask(["extra"])).toBe(false);
    expect(await ask(["extra2"])).toBe(false);
    expect(reports.filter((r) => r === REASON_DECIDER_QUEUE_FULL)).toEqual([REASON_DECIDER_QUEUE_FULL]);
    expect(calls).toHaveLength(16);
  });

  it("refuses a question that waited 5 s for a turn, and never asks it", async () => {
    await hold();
    const w = ask(["w"]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await w).toBe(false);
    expect(reports).toContain(REASON_DECIDER_QUEUE_TIMEOUT);
    await settleAll();
    expect(workspacesAsked()).not.toContain("w");
  });

  it("counts the waiting time in the limit of the decider call", async () => {
    await hold();
    const w = ask(["w"]);
    await vi.advanceTimersByTimeAsync(3_000);
    resolvers[0]!();
    await flush();
    const mine = calls.find((c) => c.q.place.workspace === "w");
    expect(mine).toBeDefined();
    expect(mine!.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await w).toBe(false);
    expect(reports).toContain(REASON_DECIDER_TIMEOUT);
    expect(mine!.signal.aborted).toBe(true);
  });

  it("keeps the count of turns right after an abort and a timeout", async () => {
    await hold();
    const gone = new AbortController();
    const a = ask(["a"], gone.signal);
    const t = ask(["t"]);
    await flush();
    gone.abort();
    expect(await a).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await t).toBe(false);
    await settleAll();
    calls = [];
    for (let i = 0; i < 20; i++) void ask([`n${i}`]);
    await flush();
    expect(calls).toHaveLength(16);
    await settleAll();
    expect(calls).toHaveLength(20);
  });

  it("passes the turn on when a question is aborted around its grant", async () => {
    await hold();
    const gone = new AbortController();
    const q = ask(["q"], gone.signal);
    const r = ask(["r"]);
    await flush();
    resolvers[0]!();
    gone.abort();
    await flush();
    expect(await q).toBe(false);
    expect(workspacesAsked()).not.toContain("q");
    expect(workspacesAsked()).toContain("r");
    await settleAll();
    expect(await r).toBe(true);
  });

  it("asks nothing and answers yes when there is no decider", async () => {
    disposeAccessDecider("t");
    expect(await askPlaces(user, "see-work", [{ workspace: "x" }])).toBe(true);
    expect(calls).toHaveLength(0);
  });
});
