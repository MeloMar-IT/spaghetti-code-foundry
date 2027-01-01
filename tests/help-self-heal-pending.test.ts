import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { RunSummary } from "../src/engine/state.js";
import { ENTRIES_MAX, KEYS_MAX, healKey, healPending, type HealEntry, type HealPendingFacts } from "../src/help/self-heal.js";
import { runNextStep } from "../src/next-step.js";
import { buildTurn, needsUser, type TurnSource } from "../src/your-turn.js";

const END = "2026-03-01T10:00:00.000Z";
const SINCE = "2026-03-01T09:00:00.000Z";
const at = (min: number): string => new Date(Date.parse(END) + min * 60_000).toISOString();
const RUN = { runId: "r1", status: "failed" as const, finishedAt: END };
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

const facts = (over: Partial<HealPendingFacts> = {}): HealPendingFacts => ({
  on: true,
  since: SINCE,
  done: [],
  limits: { perRunUsd: 2, perDayUsd: 10 },
  now: new Date(at(5)),
  lookInto: () => ({ step: "a", fingerprint: "f" }),
  ...over,
});

const entry = (over: Partial<HealEntry> = {}): HealEntry => ({
  key: healKey("r1", "a"),
  run: "r1",
  step: "a",
  fingerprint: sha("f"),
  at: at(1),
  result: "running",
  costUsd: 0,
  ...over,
});
/** Another error than the one `lookInto` gives, so the same-error rule does not apply. */
const UNRELATED = { fingerprint: sha("other") };
const act = (result: string, over: Partial<{ run: string; at: string }> = {}) => ({ run: "r1", at: at(1), result, ...over });
const pending = (entries: HealEntry[] = [], acts: { run: string; at: string; result: string }[] = [], f: HealPendingFacts = facts(), run: Parameters<typeof healPending>[2] = RUN) =>
  healPending(entries, acts, run, f);

describe("healPending: a failure self-healing has not looked at yet", () => {
  it("is pending when the next look would claim it", () => {
    expect(pending()).toBe(true);
  });

  it("is not pending with self-healing off, for a run that did not fail, or one without an end", () => {
    expect(pending([], [], facts({ on: false }))).toBe(false);
    expect(pending([], [], facts(), { ...RUN, status: "stopped" })).toBe(false);
    expect(pending([], [], facts(), { runId: "r1", status: "failed" })).toBe(false);
  });

  it("is not pending when it ended before self-healing was switched on, or the time is not known", () => {
    expect(pending([], [], facts({ since: at(1) }))).toBe(false);
    expect(pending([], [], facts({ since: undefined }))).toBe(false);
  });

  it("is still pending a long time later: the healer looks at old failures too", () => {
    expect(pending([], [], facts({ now: new Date(at(30 * 60)) }))).toBe(true);
  });

  it("is not pending when no failure of it can be looked into, and asks that last", () => {
    expect(pending([], [], facts({ lookInto: () => undefined }))).toBe(false);
    const lookInto = vi.fn(() => ({ step: "a", fingerprint: "f" }));
    pending([], [], facts({ on: false, lookInto }));
    pending([entry({ result: "asked" })], [], facts({ lookInto }));
    pending([], [], facts({ since: at(1), lookInto }));
    expect(lookInto).not.toHaveBeenCalled();
    pending([], [], facts({ lookInto }));
    expect(lookInto).toHaveBeenCalledTimes(1);
  });

  it("is not pending when the failure is known: dropped to a key, or an older entry of the same step", () => {
    expect(pending([], [], facts({ done: [healKey("r1", "a")] }))).toBe(false);
    expect(pending([entry({ at: at(-30), result: "asked" })])).toBe(false);
    // another step of the same run is another failure
    expect(pending([entry({ ...UNRELATED, key: healKey("r1", "b"), step: "b", at: at(-30), result: "asked" })])).toBe(true);
  });

  it("is not pending when the same error was looked into before, as the claim decides", () => {
    const other = entry({ key: healKey("r0", "a"), run: "r0", at: at(-60), result: "asked" });
    expect(pending([other])).toBe(false);
    expect(pending([{ ...other, result: "daily-limit" }])).toBe(true);
    expect(pending([{ ...other, fingerprint: sha("g") }])).toBe(true);
  });

  it("follows the daily limit of self-healing", () => {
    const spent = (usd: number) => entry({ key: healKey("r0", "z"), run: "r0", step: "z", fingerprint: sha("g"), at: at(-60), result: "nothing-found", costUsd: usd, days: [{ day: "2026-03-01", usd }] });
    expect(pending([spent(9)])).toBe(false);
    expect(pending([spent(8)])).toBe(true);
    // what was spent on another day does not count
    expect(pending([{ ...spent(9), days: [{ day: "2026-02-28", usd: 9 }] }])).toBe(true);
  });

  it("follows what the daily budget of Ask Foundry has left, when it applies", () => {
    const limits = (helpLeftUsd?: number) => ({ perRunUsd: 2, perDayUsd: 10, ...(helpLeftUsd !== undefined ? { helpLeftUsd } : {}) });
    expect(pending([], [], facts({ limits: limits(1.99) }))).toBe(false);
    expect(pending([], [], facts({ limits: limits(2) }))).toBe(true);
    expect(pending([], [], facts({ limits: limits() }))).toBe(true);
  });

  it("agrees with the claim on a full record: old audited entries are compacted first", () => {
    const fill = (n: number, over: Partial<HealEntry> = {}): HealEntry[] =>
      Array.from({ length: n }, (_, i) => entry({ key: healKey(`o${i}`, "a"), run: `o${i}`, fingerprint: sha(`x${i}`), at: at(-60), result: "nothing-found", ...over }));
    expect(pending(fill(ENTRIES_MAX))).toBe(false);
    expect(pending(fill(ENTRIES_MAX - 1))).toBe(true);
    // 31 days old and audited: reduced to keys before the claim looks at the capacity, so there is room
    const old = { at: at(-31 * 24 * 60), audited: true };
    expect(pending(fill(ENTRIES_MAX, old))).toBe(true);
    // their keys still count in the total
    expect(pending(fill(ENTRIES_MAX, old), [], facts({ done: Array.from({ length: KEYS_MAX - ENTRIES_MAX }, (_, i) => `d${i}|a`) }))).toBe(false);
  });

  it("agrees with the claim on the limit of all keys", () => {
    const done = Array.from({ length: KEYS_MAX }, (_, i) => `k${i}|a`);
    expect(pending([], [], facts({ done }))).toBe(false);
    expect(pending([], [], facts({ done: done.slice(1) }))).toBe(true);
  });
});

describe("healPending: a failure self-healing has an entry or an action for", () => {
  it("is pending while an investigation runs, however long it takes", () => {
    expect(pending([entry({ result: "running" })])).toBe(true);
    expect(pending([entry({ result: "running" })], [], facts({ now: new Date(at(30 * 60)) }))).toBe(true);
    expect(pending([entry({ result: "running" })], [], facts({ on: false }))).toBe(false);
  });

  it("is given back to the person by every finished result", () => {
    for (const result of ["asked", "nothing-found", "daily-limit", "looked-into-before", "failed"] as const) {
      expect(pending([entry({ result })]), result).toBe(false);
    }
  });

  it("ignores an entry from before the run ended and one of another run", () => {
    expect(pending([entry({ ...UNRELATED, key: healKey("r1", "b"), step: "b", at: at(-5), result: "asked" })])).toBe(true);
    expect(pending([entry({ ...UNRELATED, key: healKey("r2", "a"), run: "r2", result: "running" })])).toBe(true);
    expect(pending([entry({ ...UNRELATED, key: healKey("r1", "b"), step: "b", at: at(-5), result: "running" })])).toBe(true);
  });

  it("is pending after an action that started, was done or was queued, however old", () => {
    for (const result of ["started", "done", "queued"]) {
      expect(pending([entry({ result: "nothing-found" })], [act(result)]), result).toBe(true);
      expect(pending([], [act(result)], facts({ now: new Date(at(30 * 60)) })), result).toBe(true);
    }
  });

  it("is not pending after an action that was refused, failed or could not be confirmed", () => {
    for (const result of ["refused", "failed", "unconfirmed"]) {
      expect(pending([entry({ result: "asked" })], [act(result)]), result).toBe(false);
    }
  });

  it("ignores an action of another run, or from before the run ended, and with self-healing off", () => {
    expect(pending([entry({ result: "asked" })], [act("done", { run: "r2" })])).toBe(false);
    expect(pending([entry({ result: "asked" })], [act("done", { at: at(-1) })])).toBe(false);
    expect(pending([], [act("done")], facts({ on: false }))).toBe(false);
  });
});

describe("a failed record that self-healing holds", () => {
  const failed = {
    runId: "r1", flow: "issue-gitflow", task: "t", vars: { github_repo: "o/r", issue: "7" }, repo: "/x", status: "failed", reason: "step a failed",
    runDir: "/x", workdir: "/x", startedAt: at(-30), finishedAt: END, totalCostUsd: 0, state: { next: "a", steps: {}, visits: {} },
    history: [{ id: "a", type: "shell", visit: 1, ok: false, error: "zorp broke", output: "" }],
  } as unknown as RunSummary;

  it("is the Foundry's turn, keeps the kind and the failure, and does not need the person", () => {
    const rec = runNextStep(failed, { healing: true });
    expect(rec).toMatchObject({ kind: "failed", who: "Foundry", healing: true, runId: "r1", status: "failed — the Foundry looks into it" });
    expect(rec.text).not.toContain("Something is wrong");
    expect(rec.failure).toBeDefined();
    expect(needsUser(rec)).toBe(false);
    const user = runNextStep(failed, { healing: true, forUser: true });
    expect(user).toMatchObject({ who: "Foundry", healing: true });
    expect(needsUser(user)).toBe(false);
  });

  it("is the person's turn as before without the option", () => {
    const rec = runNextStep(failed, {});
    expect(rec.who).toBe("Something is wrong");
    expect(rec).not.toHaveProperty("healing");
    expect(needsUser(rec)).toBe(true);
  });

  it("changes nothing for a run that was interrupted", () => {
    const rec = runNextStep({ ...failed, reason: "interrupted by a restart" } as RunSummary, { healing: true });
    expect(rec.kind).toBe("interrupted");
    expect(rec).not.toHaveProperty("healing");
  });

  it("is not listed on the Your turn page", () => {
    const source = (key: string, next: TurnSource["next"]): TurnSource => ({ key, next, stamp: "", dismissable: true });
    const { data } = buildTurn([source("held", runNextStep(failed, { healing: true })), source("plain", runNextStep({ ...failed, runId: "r2" } as RunSummary, {}))]);
    expect(data.groups.flatMap((g) => g.items.map((i) => i.key))).toEqual(["plain"]);
  });
});
