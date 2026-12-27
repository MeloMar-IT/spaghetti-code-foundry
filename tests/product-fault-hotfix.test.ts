import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditPath } from "../src/auth/audit.js";
import { ConfigSchema, type Config } from "../src/config.js";
import { AlertInputError, mergeAlert, type FaultInvestigation, type ProductFault } from "../src/product-faults/model.js";
import {
  alertSeverity, decisionFits, faultHotfixAction, faultHotfixPolicy, faultHotfixTurns, HOTFIX_REASONS, isUrgent, storyLabels, type FaultHotfixInput, type FaultHotfixPolicy,
} from "../src/product-faults/hotfix.js";
import { FAULT_HOTFIX_STALE, faultsWantingLabels, fileFaultStories, type FaultStoryDeps } from "../src/product-faults/stories.js";
import { hotfixFile, hotfixStage, readFaultStories, readProductFault, saveFaultStory, storiesFile, type FaultStory } from "../src/product-faults/story-files.js";
import type { Names } from "../src/monitor/clean.js";
import type { LogEntry } from "../src/monitor/guard.js";
import { buildTurn } from "../src/your-turn.js";

// Urgent product faults (#1805): the decisions are unit tests (no server, no git repository, no child process); the whole chain is in
// product-fault-hotfix-chain.test.ts.

const REPO = "acme/shop";
const NOW = new Date("2026-01-10T12:00:00.000Z");
const PERSON = randomUUID();
const OTHER = randomUUID();
const ON: FaultHotfixPolicy = { state: "on", label: "bug" };
const NAMES: Names = { target: REPO, users: [], emails: [], repos: [], watchers: [], complete: true };
const INV: FaultInvestigation = { at: "2026-01-09T00:00:00.000Z", verdict: "bug", cause: "The parser drops the last line." };

let tmp: string;
let file: string;
const savedHome = process.env.FACTORY_HOME;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "product-fault-hotfix-"));
  file = join(tmp, "product-faults.json");
  // The audit log is written to the data folder: a temporary one.
  process.env.FACTORY_HOME = join(tmp, "home");
  mkdirSync(process.env.FACTORY_HOME, { recursive: true });
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = savedHome;
  rmSync(tmp, { recursive: true, force: true });
});

const fault = (n = 1, verdict: FaultInvestigation["verdict"] | null = "bug"): ProductFault => ({
  ...mergeAlert([], { repo: REPO, title: `TypeError ${n}`, frame: `at f (app.js:${n}:2)`, text: `boom ${n}\nat f (app.js:${n}:2)` }, new Date("2026-01-01T00:00:00.000Z"), (t) => t).fault,
  ...(verdict ? { investigation: { ...INV, verdict } } : {}),
});
const plant = (...faults: ProductFault[]) => writeFileSync(file, JSON.stringify({ version: 1, faults }));
const entry = (id: string): FaultStory | undefined => readFaultStories(file).map.get(id);
const auditLines = (): { action: string; target?: string; detail?: string; by: string }[] => {
  try {
    return readFileSync(auditPath(), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { action: string; target?: string; detail?: string; by: string });
  } catch {
    return [];
  }
};
const act = (id: string, over: Partial<FaultHotfixInput> = {}) =>
  faultHotfixAction({ id, action: "urgent", by: PERSON, policy: ON, refusal: () => undefined, now: NOW, file, ...over });
const wait = (id: string, urgentBy: string = PERSON): void => {
  expect(saveFaultStory(id, () => ({ at: NOW.toISOString(), urgent: { at: NOW.toISOString(), by: urgentBy } }), NOW, file)).toBe(true);
};

describe("alertSeverity", () => {
  it("takes the four severities and none, and refuses anything else with a fixed text", () => {
    for (const s of ["critical", "high", "medium", "low"]) expect(alertSeverity({ title: "x", severity: s })).toBe(s);
    expect(alertSeverity({ title: "x" })).toBeUndefined();
    expect(alertSeverity({ severity: undefined })).toBeUndefined();
    for (const bad of ["urgent", "Critical", 1, null, ""]) {
      expect(() => alertSeverity({ severity: bad }), String(bad)).toThrow(AlertInputError);
    }
    expect(() => alertSeverity({ severity: "urgent" })).toThrow("severity must be critical, high, medium or low");
  });

  it("calls only critical urgent", () => {
    expect(isUrgent("critical")).toBe(true);
    for (const s of ["high", "medium", "low", undefined] as const) expect(isUrgent(s)).toBe(false);
  });
});

describe("hotfixStage and storyLabels", () => {
  const at = NOW.toISOString();
  it("tells the stage from the entry", () => {
    expect(hotfixStage(undefined)).toBe("none");
    expect(hotfixStage({ at })).toBe("none");
    expect(hotfixStage({ at, urgent: { at, by: "alert" } })).toBe("waiting");
    expect(hotfixStage({ at, held: true })).toBe("waiting"); // held without `urgent`: it still waits
    expect(hotfixStage({ at, urgent: { at, by: "alert", normal: "off" } })).toBe("normal");
    expect(hotfixStage({ at, urgent: { at, by: "alert" }, hotfix: { decision: "approve", at, by: PERSON, label: "bug" } })).toBe("approved");
    expect(hotfixStage({ at, urgent: { at, by: "alert" }, hotfix: { decision: "decline", at, by: PERSON } })).toBe("declined");
  });

  it("decisionFits: a decline always fits, an approval only while its label is a hotfix label (trimmed, any letter case)", () => {
    const decline = { decision: "decline" as const, at, by: PERSON };
    const approve = { decision: "approve" as const, at, by: PERSON, label: "bug" };
    expect(decisionFits(decline, [])).toBe(true);
    expect(decisionFits(decline, undefined)).toBe(true);
    expect(decisionFits(undefined, [])).toBe(true);
    expect(decisionFits(approve, ["Bug"])).toBe(true);
    expect(decisionFits(approve, [" bug "])).toBe(true);
    expect(decisionFits(approve, ["urgent"])).toBe(false);
    expect(decisionFits(approve, [])).toBe(false);
    expect(decisionFits(approve, undefined)).toBe(false);
    expect(decisionFits({ decision: "approve", at, by: PERSON }, ["bug"])).toBe(false);
  });

  it("gives the labels of a new story in all four cases", () => {
    expect(storyLabels(undefined, "build")).toEqual({ labels: ["build"], held: false, decided: false });
    expect(storyLabels({ at, urgent: { at, by: "alert" } }, "build")).toEqual({ labels: [], held: true, decided: false });
    expect(storyLabels({ at, urgent: { at, by: "alert", normal: "off" } }, "build")).toEqual({ labels: ["build"], held: false, decided: false });
    expect(storyLabels({ at, urgent: { at, by: "alert" }, hotfix: { decision: "approve", at, by: PERSON, label: "bug" } }, "build")).toEqual({ labels: ["bug", "build"], held: false, decided: true });
    expect(storyLabels({ at, urgent: { at, by: "alert" }, hotfix: { decision: "decline", at, by: PERSON } }, "build")).toEqual({ labels: ["build"], held: false, decided: true });
  });
});

describe("the stored hotfix fields", () => {
  it("leaves a malformed field out, keeps the rest (the issue too) and counts the read as partial", () => {
    const f = fault();
    plant(f);
    const at = NOW.toISOString();
    writeFileSync(storiesFile(file), JSON.stringify({ version: 1, stories: { [f.id]: { at, issue: 7 } } }));
    writeFileSync(hotfixFile(file), JSON.stringify({ version: 1, hotfix: { [f.id]: { at, urgent: { at, by: "somebody" }, hotfix: { decision: "approve", at, by: "alert" } } }, intake: {} }));
    const r = readFaultStories(file);
    expect(r.partial).toBe(true);
    expect(r.map.get(f.id)).toEqual({ at, issue: 7 });
  });

  it("reads a good entry back as it was written, and shows no account id in the item", () => {
    const f = fault();
    plant(f);
    const at = NOW.toISOString();
    saveFaultStory(f.id, () => ({ at, urgent: { at, by: PERSON }, hotfix: { decision: "approve", at, by: OTHER, label: "bug" }, held: true, labelled: at, issue: 3 }), NOW, file);
    expect(readFaultStories(file).partial).toBe(false);
    const item = readProductFault(f.id, file)!.item;
    expect(item).toMatchObject({ urgent: { by: "person" }, hotfix: "approved" });
    expect(JSON.stringify(item)).not.toContain(PERSON);
    expect(JSON.stringify(item)).not.toContain(OTHER);
  });

  it("says the labels come later for a decided story that is not labelled yet", () => {
    const f = fault();
    plant(f);
    const at = NOW.toISOString();
    saveFaultStory(f.id, () => ({ at, issue: 3, urgent: { at, by: "alert" }, hotfix: { decision: "decline", at, by: PERSON } }), NOW, file);
    expect(readProductFault(f.id, file)!.item.hotfixNote).toBe("The labels are added at the next check of the monitor.");
  });
});

describe("faultHotfixPolicy", () => {
  const cfg = (watcher: Record<string, unknown> | null, over: Record<string, unknown> = {}): Config =>
    ConfigSchema.parse({
      hotfix_to_main: true,
      ...(watcher ? { watchers: [{ id: "shop", source: "issues", github_repo: REPO, every: "1h", label: "Factory_go", ...watcher }] } : {}),
      ...over,
    });
  const policy = (c: Config) => faultHotfixPolicy(c, tmp, REPO);

  it("is on for the shipped issue-gitflow with the hotfix setting on, and gives the label", () => {
    expect(policy(cfg({ flow: "issue-gitflow" }))).toEqual({ state: "on", label: "bug", labels: ["bug"] });
  });

  it("resolves a watcher that names no flow to the flow of its source", () => {
    expect(policy(cfg({}))).toEqual({ state: "on", label: "bug", labels: ["bug"] });
  });

  it("is off when the setting is off, other for another flow, and none without a watcher", () => {
    expect(policy(cfg({ flow: "issue-gitflow" }, { hotfix_to_main: false })).state).toBe("off");
    expect(policy(cfg({ flow: "github-issue" })).state).toBe("other");
    expect(policy(cfg(null)).state).toBe("none");
    expect(policy(cfg({ flow: "issue-gitflow", enabled: false })).state).toBe("none");
  });

  it("is other, and never throws, for a flow that cannot be loaded", () => {
    expect(policy(cfg({ flow: "no-such-flow-at-all" })).state).toBe("other");
  });

  it("takes the first of the hotfix labels", () => {
    expect(policy(cfg({ flow: "issue-gitflow", vars: { hotfix_labels: "urgent, bug" } }))).toEqual({ state: "on", label: "urgent", labels: ["urgent", "bug"] });
  });

  it("is other without a hotfix label", () => {
    expect(policy(cfg({ flow: "issue-gitflow", vars: { hotfix_labels: " , " } })).state).toBe("other");
  });

  it("is other when the build label is a hotfix label, in any letter case (declining must not be a hotfix)", () => {
    for (const build of ["bug", "BUG", "Hotfix", "urgent"]) {
      expect(policy(cfg({ flow: "issue-gitflow", label: build, vars: { hotfix_labels: "hotfix,urgent,bug" } })).state, build).toBe("other");
    }
  });
});

describe("faultHotfixAction", () => {
  it("marks a fault urgent with the policy on: saved, one audit line with the fault and the repository", () => {
    const f = fault();
    plant(f);
    const r = act(f.id);
    expect(r).toMatchObject({ ok: true, item: { urgent: { by: "person" }, hotfix: "waiting" } });
    expect(entry(f.id)?.urgent).toEqual({ at: NOW.toISOString(), by: PERSON });
    expect(auditLines().filter((l) => l.target === f.id)).toEqual([expect.objectContaining({ action: "fault-urgent", target: f.id, detail: REPO, by: PERSON })]);
  });

  it("marks it with the reason when the policy is not on: it is built as a normal bug", () => {
    for (const state of ["off", "other", "none"] as const) {
      const f = fault(Number(state.length));
      plant(f);
      expect(act(f.id, { policy: { state } })).toMatchObject({ ok: true, item: { hotfix: "normal", hotfixNote: HOTFIX_REASONS[state] } });
    }
  });

  it("refuses urgent when the fault is urgent, has a story or has a create pending, and writes no line", () => {
    const f = fault();
    plant(f);
    const before = auditLines().length;
    expect(act(f.id).ok).toBe(true);
    expect(act(f.id)).toMatchObject({ ok: false, status: 409 });
    for (const have of [{ issue: 5 }, { pending: { at: NOW.toISOString() } }]) {
      const g = fault(2);
      plant(f, g);
      saveFaultStory(g.id, () => ({ at: NOW.toISOString(), ...have }), NOW, file);
      expect(act(g.id), JSON.stringify(have)).toMatchObject({ ok: false, status: 409 });
      expect(entry(g.id)?.urgent).toBeUndefined();
    }
    expect(auditLines().length).toBe(before + 1);
  });

  it("approves with the label of the policy, once: a second decision is a 409", () => {
    const f = fault();
    plant(f);
    wait(f.id);
    expect(act(f.id, { action: "approve", by: OTHER })).toMatchObject({ ok: true, item: { hotfix: "approved" } });
    expect(entry(f.id)?.hotfix).toEqual({ decision: "approve", at: NOW.toISOString(), by: OTHER, label: "bug" });
    expect(act(f.id, { action: "approve", by: OTHER })).toMatchObject({ ok: false, status: 409 });
    expect(act(f.id, { action: "decline", by: OTHER })).toMatchObject({ ok: false, status: 409 });
    expect(auditLines().filter((l) => l.target === f.id).map((l) => l.action)).toEqual(["hotfix-approve"]);
  });

  it("declines with no label, also when the hotfix path is off now, but refuses an approval then", () => {
    const f = fault();
    const g = fault(2);
    plant(f, g);
    wait(f.id);
    wait(g.id);
    expect(act(f.id, { action: "approve", policy: { state: "off" } })).toMatchObject({ ok: false, status: 409 });
    expect(act(f.id, { action: "approve", policy: { state: "on" } })).toMatchObject({ ok: false, status: 409 }); // on, but no label
    expect(entry(f.id)?.hotfix).toBeUndefined();
    expect(act(g.id, { action: "decline", policy: { state: "off" } })).toMatchObject({ ok: true, item: { hotfix: "declined" } });
    expect(entry(g.id)?.hotfix).toEqual({ decision: "decline", at: NOW.toISOString(), by: PERSON });
    expect(auditLines().filter((l) => l.target === g.id).map((l) => l.action)).toEqual(["hotfix-decline"]);
  });

  it("needs a waiting fault judged a bug", () => {
    const person = fault(1, "person");
    const plain = fault(2);
    plant(person, plain);
    wait(person.id);
    expect(act(person.id, { action: "approve" })).toMatchObject({ ok: false, status: 409 });
    expect(act(person.id, { action: "decline" })).toMatchObject({ ok: false, status: 409 });
    expect(act(plain.id, { action: "approve" })).toMatchObject({ ok: false, status: 409 }); // not urgent
  });

  it("answers 404 for an unknown fault", () => {
    plant(fault());
    expect(act("f".repeat(64))).toMatchObject({ ok: false, status: 404 });
  });

  it("asks the refusal callback with the person who marked it urgent (none for an alert), and a refusal saves nothing and writes no line", () => {
    const f = fault();
    const g = fault(2);
    plant(f, g);
    wait(f.id, PERSON);
    wait(g.id, "alert");
    const asked: (string | undefined)[] = [];
    const refusal = (by: string | undefined) => {
      asked.push(by);
      return by === PERSON ? "You started this change, and here a second person must approve it." : undefined;
    };
    const before = auditLines().length;
    expect(act(f.id, { action: "approve", refusal })).toEqual({ ok: false, status: 403, text: "You started this change, and here a second person must approve it." });
    expect(entry(f.id)?.hotfix).toBeUndefined();
    expect(auditLines().length).toBe(before);
    expect(act(g.id, { action: "approve", refusal }).ok).toBe(true);
    expect(asked).toEqual([PERSON, undefined]);
  });

  it("saves no decision when the audit line cannot be written", () => {
    const f = fault();
    plant(f);
    wait(f.id);
    // The audit path is a folder, so the log cannot be opened for appending.
    const path = auditPath();
    const saved = existsOrNull(path);
    rmSync(path, { force: true });
    mkdirSync(path, { recursive: true });
    try {
      expect(() => act(f.id, { action: "approve" })).toThrow();
    } finally {
      rmSync(path, { recursive: true, force: true });
      if (saved !== null) writeFileSync(path, saved);
    }
    expect(entry(f.id)?.hotfix).toBeUndefined();
  });
});

function existsOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

describe("faultHotfixTurns", () => {
  const cfg = (extra: Record<string, unknown> = {}): Config =>
    ConfigSchema.parse({
      hotfix_to_main: true, watchers: [{ id: "shop", source: "issues", github_repo: REPO, every: "1h", flow: "issue-gitflow", label: "Factory_go" }],
      product_signals: { repositories: { [REPO]: {} } }, ...extra,
    });
  const turns = (c = cfg()) => faultHotfixTurns(c, tmp, "mon", file);

  it("gives one item that cannot be dismissed for a waiting bug, and none once a decision is saved", () => {
    const f = fault();
    plant(f);
    wait(f.id);
    const items = turns();
    expect(items).toHaveLength(1);
    const it0 = items[0]!;
    expect(it0).toMatchObject({ key: `fault|hotfix|${f.id}`, dismissable: false, watcher: "mon" });
    expect(it0.next).toMatchObject({ kind: "monitor_needs_you", who: "You", status: "waiting for you — approve a hotfix", where: { url: `#/product-faults/${f.id}` } });
    expect(it0.next.monitor).toBeUndefined();
    expect(JSON.stringify(it0.next)).not.toContain("TypeError");
    const turn = buildTurn(items);
    expect(turn.data.count).toBe(1);
    expect(turn.data.groups[0]!.items[0]!.dismissable).toBe(false);
    expect(buildTurn(items, { dismissed: { [it0.key]: { since: it0.stamp } } }).data.count).toBe(1); // a dismiss does not hide it
    act(f.id, { action: "decline" });
    expect(turns()).toEqual([]);
  });

  it("gives none with the hotfix path off, for a fault that is not a bug, for an unconfigured repository, or without an urgent mark", () => {
    const f = fault();
    const g = fault(2, "person");
    const h = fault(3);
    plant(f, g, h);
    wait(f.id);
    wait(g.id);
    expect(turns(cfg({ hotfix_to_main: false }))).toEqual([]);
    expect(turns(cfg({ product_signals: { repositories: {} } }))).toEqual([]);
    expect(turns().map((t) => t.key)).toEqual([`fault|hotfix|${f.id}`]); // g is a person's, h is not urgent
  });

  it("gives none (and does not throw) for a broken stories file", () => {
    const f = fault();
    plant(f);
    writeFileSync(storiesFile(file), "{ not json");
    expect(turns()).toEqual([]);
    writeFileSync(file, "{ not json");
    expect(turns()).toEqual([]);
  });
});

describe("the labels of a decision (the monitor's second phase)", () => {
  let calls: string[];
  let logs: string[];
  let left: number;
  let failOn: string | undefined;
  let readFails: boolean;
  let issueNow: { state: string; labels: string[] }; // the story on GitHub now
  const records: LogEntry[] = [];

  beforeEach(() => {
    calls = [];
    logs = [];
    left = 6;
    failOn = undefined;
    readFails = false;
    issueNow = { state: "OPEN", labels: [] };
  });

  const deps = (over: Partial<FaultStoryDeps> = {}): FaultStoryDeps => ({
    config: () => ConfigSchema.parse({ product_signals: { repositories: { [REPO]: {} } } }),
    names: () => NAMES, guard: () => ({ go: true }), policy: () => ({ buildLabel: "build", allowed: true, hotfix: ["bug"] }),
    signIn: (_r, fn) => fn(), act: () => undefined, log: (m) => logs.push(m), record: (e) => records.push(e),
    budget: { left: () => left, spend: (n) => { left -= n; } },
    file, lock: (fn) => fn(), timeoutMs: 1234,
    store: () => ({
      listAll: () => Promise.reject(new Error("no listing expected")),
      create: () => Promise.reject(new Error("no create expected")),
      stateAndLabels: () => (readFails ? Promise.reject(new Error("no answer")) : Promise.resolve({ state: issueNow.state, labels: issueNow.labels.map((name) => ({ name })) })),
      setLabels: (issue, add, _remove, timeout) => {
        calls.push(`${issue}:${add}:${timeout}`);
        return failOn === add ? Promise.reject(new Error("boom")) : Promise.resolve();
      },
    }),
    ...over,
  });
  const decided = (id: string, decision: "approve" | "decline", extra: Partial<FaultStory> = {}): void => {
    const at = NOW.toISOString();
    saveFaultStory(id, () => ({ at, issue: 9, urgent: { at, by: "alert" }, hotfix: decision === "approve" ? { decision, at, by: PERSON, label: "bug" } : { decision, at, by: PERSON }, held: true, ...extra }), NOW, file);
  };

  it("adds the hotfix label and then the build label on an approval, with the timeout, and marks the story labelled", async () => {
    const f = fault();
    plant(f);
    decided(f.id, "approve");
    await fileFaultStories(NOW, deps());
    expect(calls).toEqual(["9:bug:1234", "9:build:1234"]);
    expect(entry(f.id)?.labelled).toBe(NOW.toISOString());
    await fileFaultStories(NOW, deps());
    expect(calls).toHaveLength(2); // done: no second call
  });

  it("adds only the build label on a decline", async () => {
    const f = fault();
    plant(f);
    decided(f.id, "decline");
    await fileFaultStories(NOW, deps());
    expect(calls).toEqual(["9:build:1234"]);
    expect(entry(f.id)?.labelled).toBeDefined();
  });

  it("adds no label, and says why, when the build label is a hotfix label of the flow: the clash is refused here too", async () => {
    const f = fault();
    plant(f);
    decided(f.id, "approve");
    await fileFaultStories(NOW, deps({ policy: () => ({ buildLabel: "build", allowed: true, hotfix: ["Build"] }) }));
    expect(calls).toEqual([]);
    expect(logs.join("\n")).toContain("hotfix label");
    expect(entry(f.id)?.labelled).toBeUndefined();
  });

  const taken = { buildLabel: "build", allowed: true, hotfix: ["bug"], status: ["Factory_working", "Factory_waiting"] };

  it("adds no label to a story a run took (a status label on it), and marks the decision labelled", async () => {
    const f = fault();
    plant(f);
    decided(f.id, "approve");
    issueNow = { state: "OPEN", labels: ["Factory_Working"] }; // the watcher took it: the build label is gone, in any letter case
    await fileFaultStories(NOW, deps({ policy: () => taken }));
    expect(calls).toEqual([]);
    expect(entry(f.id)?.labelled).toBeDefined();
    expect(logs.join("\n")).toContain("no label is added again");
  });

  it("adds no label to a story that is closed", async () => {
    const f = fault();
    plant(f);
    decided(f.id, "approve");
    issueNow = { state: "CLOSED", labels: [] };
    await fileFaultStories(NOW, deps({ policy: () => taken }));
    expect(calls).toEqual([]);
    expect(entry(f.id)?.labelled).toBeDefined();
  });

  it("adds no label to a story that has the build label already, in any letter case", async () => {
    const f = fault();
    plant(f);
    decided(f.id, "decline");
    issueNow = { state: "OPEN", labels: ["BUILD"] };
    await fileFaultStories(NOW, deps({ policy: () => taken }));
    expect(calls).toEqual([]);
    expect(entry(f.id)?.labelled).toBeDefined();
  });

  it("adds only the build label when the hotfix label is on already", async () => {
    const f = fault();
    plant(f);
    decided(f.id, "approve");
    issueNow = { state: "OPEN", labels: ["Bug"] };
    await fileFaultStories(NOW, deps({ policy: () => taken }));
    expect(calls).toEqual(["9:build:1234"]);
    expect(entry(f.id)?.labelled).toBeDefined();
  });

  it("does not restore the build label of a story a person parked after the answer of the label call got lost", async () => {
    const f = fault();
    plant(f);
    decided(f.id, "approve");
    failOn = "build"; // the build label went on, but its answer was lost: the call fails, and `labelled` is not saved
    await fileFaultStories(NOW, deps({ policy: () => taken }));
    expect(calls).toEqual(["9:bug:1234", "9:build:1234"]);
    expect(entry(f.id)?.labelled).toBeUndefined();
    // the watcher started the story, and a person parked it: /park removed the build label and every status label, so the labels show
    // nothing; the run on record does
    failOn = undefined;
    issueNow = { state: "OPEN", labels: ["bug"] };
    await fileFaultStories(NOW, deps({ policy: () => taken, tookRun: (repo, issue) => repo === REPO && issue === 9 }));
    expect(calls).toHaveLength(2); // no third call: nothing is added again
    expect(entry(f.id)?.labelled).toBeDefined();
  });

  it("adds nothing and tries again at the next check when the runs cannot be read", async () => {
    const f = fault();
    plant(f);
    decided(f.id, "approve");
    await fileFaultStories(NOW, deps({ policy: () => taken, tookRun: () => { throw new Error("no runs"); } }));
    expect(calls).toEqual([]);
    expect(entry(f.id)?.labelled).toBeUndefined();
    expect(logs.join("\n")).toContain("could not be read now");
    await fileFaultStories(NOW, deps({ policy: () => taken, tookRun: () => false }));
    expect(calls).toEqual(["9:bug:1234", "9:build:1234"]);
  });

  it("adds nothing and tries again at the next check when the story cannot be read", async () => {
    const f = fault();
    plant(f);
    decided(f.id, "approve");
    readFails = true;
    await fileFaultStories(NOW, deps({ policy: () => taken }));
    expect(calls).toEqual([]);
    expect(entry(f.id)?.labelled).toBeUndefined();
    readFails = false;
    await fileFaultStories(NOW, deps({ policy: () => taken }));
    expect(calls).toEqual(["9:bug:1234", "9:build:1234"]);
  });

  it("tries again at the next check when a call fails, also when the hotfix label went on and the build label failed", async () => {
    const f = fault();
    plant(f);
    decided(f.id, "approve");
    failOn = "build";
    await fileFaultStories(NOW, deps());
    expect(calls).toEqual(["9:bug:1234", "9:build:1234"]);
    expect(entry(f.id)?.labelled).toBeUndefined();
    expect(logs.join("\n")).toContain("the next check tries again");
    failOn = undefined;
    left = 6;
    await fileFaultStories(NOW, deps());
    expect(calls).toEqual(["9:bug:1234", "9:build:1234", "9:bug:1234", "9:build:1234"]);
    expect(entry(f.id)?.labelled).toBeDefined();
  });

  it("makes no call when the autonomy level does not let a story be built, when the budget is used up, or when the guard says no", async () => {
    const f = fault();
    plant(f);
    decided(f.id, "approve");
    await fileFaultStories(NOW, deps({ policy: () => ({ buildLabel: "build", allowed: false }) }));
    left = 1;
    await fileFaultStories(NOW, deps());
    left = 6;
    await fileFaultStories(NOW, deps({ guard: () => ({ go: false, reason: "breaker", note: "the circuit breaker is open" }) }));
    expect(calls).toEqual([]);
    expect(entry(f.id)?.labelled).toBeUndefined();
  });

  it("does not mark a decision labelled that changed while the labels were added", async () => {
    const f = fault();
    plant(f);
    decided(f.id, "decline");
    const later = new Date("2026-01-10T12:30:00.000Z").toISOString();
    await fileFaultStories(NOW, deps({
      store: () => ({
        listAll: () => Promise.reject(new Error("no")), create: () => Promise.reject(new Error("no")),
        stateAndLabels: () => Promise.resolve({ state: "OPEN", labels: [] }),
        setLabels: () => {
          saveFaultStory(f.id, (cur) => (cur ? { ...cur, hotfix: { decision: "decline", at: later, by: OTHER } } : undefined), NOW, file);
          return Promise.resolve();
        },
      }),
    }));
    expect(entry(f.id)?.labelled).toBeUndefined();
  });

  it("holds an approval whose label is no longer a hotfix label, says so on the fault, and labels it once it fits again", async () => {
    const f = fault();
    plant(f);
    decided(f.id, "approve");
    const acts: string[] = [];
    const stale = { policy: () => ({ buildLabel: "build", allowed: true, hotfix: ["urgent"] }), act: (m: string) => acts.push(m) };
    await fileFaultStories(NOW, deps(stale));
    await fileFaultStories(NOW, deps(stale));
    expect(calls).toEqual([]);
    expect(entry(f.id)?.labelled).toBeUndefined();
    expect(readProductFault(f.id, file)!.item.hotfixNote).toBe(FAULT_HOTFIX_STALE);
    expect(acts).toHaveLength(1); // said once
    await fileFaultStories(NOW, deps());
    expect(calls).toEqual(["9:bug:1234", "9:build:1234"]);
    expect(entry(f.id)?.labelled).toBeDefined();
    expect(entry(f.id)?.problem).toBeUndefined();
    expect(readProductFault(f.id, file)!.item.hotfixNote).toBeUndefined();
  });

  it("labels a decline also while the hotfix path is off", async () => {
    const f = fault();
    plant(f);
    decided(f.id, "decline");
    await fileFaultStories(NOW, deps({ policy: () => ({ buildLabel: "build", allowed: true, hotfix: [] }) }));
    expect(calls).toEqual(["9:build:1234"]);
  });

  it("marks a stale approval labelled without labels when a run already took the story", async () => {
    const f = fault();
    plant(f);
    decided(f.id, "approve");
    await fileFaultStories(NOW, deps({ tookRun: () => true, policy: () => ({ buildLabel: "build", allowed: true, hotfix: ["urgent"] }) }));
    expect(calls).toEqual([]);
    expect(entry(f.id)?.labelled).toBeDefined();
    expect(entry(f.id)?.problem).toBeUndefined();
  });

  it("stops when the hotfix labels change during the read of the story: no label, no labelled mark, the note is saved", async () => {
    const f = fault();
    plant(f);
    decided(f.id, "approve");
    let labels = ["bug"];
    await fileFaultStories(NOW, deps({
      policy: () => ({ buildLabel: "build", allowed: true, hotfix: labels }),
      store: () => ({
        listAll: () => Promise.reject(new Error("no listing expected")),
        create: () => Promise.reject(new Error("no create expected")),
        stateAndLabels: () => { labels = ["urgent"]; return Promise.resolve({ state: "OPEN", labels: [] }); },
        setLabels: (issue, add) => { calls.push(`${issue}:${add}`); return Promise.resolve(); },
      }),
    }));
    expect(calls).toEqual([]);
    expect(entry(f.id)?.labelled).toBeUndefined();
    expect(entry(f.id)?.problem).toBe(FAULT_HOTFIX_STALE);
  });

  it("does not add the build label when the hotfix labels change during the call that adds the hotfix label", async () => {
    const f = fault();
    plant(f);
    decided(f.id, "approve");
    let labels = ["bug"];
    await fileFaultStories(NOW, deps({
      policy: () => ({ buildLabel: "build", allowed: true, hotfix: labels }),
      store: () => ({
        listAll: () => Promise.reject(new Error("no listing expected")),
        create: () => Promise.reject(new Error("no create expected")),
        stateAndLabels: () => Promise.resolve({ state: "OPEN", labels: [] }),
        setLabels: (issue, add) => { calls.push(`${issue}:${add}`); labels = []; return Promise.resolve(); },
      }),
    }));
    expect(calls).toEqual(["9:bug"]); // only the hotfix label: the story does not start without the build label
    expect(entry(f.id)?.labelled).toBeUndefined();
    expect(entry(f.id)?.problem).toBe(FAULT_HOTFIX_STALE);
  });

  it("does not let three held approvals use up the slots of a later decision", async () => {
    const stale = [fault(1), fault(2), fault(3)];
    const ok = fault(4);
    plant(...stale, ok);
    stale.forEach((x, n) => decided(x.id, "approve", { issue: 20 + n, hotfix: { decision: "approve", at: `2026-01-09T00:00:0${n}.000Z`, by: PERSON, label: "old" } }));
    decided(ok.id, "decline", { issue: 30 });
    await fileFaultStories(NOW, deps());
    expect(calls).toEqual(["30:build:1234"]);
    expect(entry(ok.id)?.labelled).toBeDefined();
    for (const x of stale) expect(entry(x.id)?.labelled).toBeUndefined();
  });

  it("lists, oldest decision first, only the stories with a decision that are not labelled", () => {
    const a = fault(1);
    const b = fault(2);
    const c = fault(3);
    plant(a, b, c);
    decided(a.id, "decline", {});
    decided(b.id, "approve", { hotfix: { decision: "approve", at: "2026-01-09T00:00:00.000Z", by: PERSON, label: "bug" } });
    decided(c.id, "decline", { labelled: NOW.toISOString() });
    const repos = new Set([REPO]);
    expect(faultsWantingLabels([a, b, c], readFaultStories(file).map, repos).map((f) => f.id)).toEqual([b.id, a.id]);
    expect(faultsWantingLabels([a, b, c], readFaultStories(file).map, new Set())).toEqual([]);
  });
});
