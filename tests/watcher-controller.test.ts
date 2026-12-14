import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ControllerSettings } from "../src/config.js";
import { auditPath } from "../src/auth/audit.js";
import { emptyRedactor, makeRedactor } from "../src/credentials/redact.js";
import { controllerChangesPath, controllerOffPath, setRepoController } from "../src/repos/controller-limits.js";
import { listSettingBackups, settingBackupsPath } from "../src/repos/setting-backups.js";
import type { TestCommandReading } from "../src/repos/settings-rules.js";
import { applyControllerChange, applyControllerChanges, type ControllerChecks, type ControllerDeps, type ControllerProposal } from "../src/repos/watcher-controller.js";
import { addRepoWatcher, listRepoWatchers, repoWatchersPath, storedEntryOf, updateRepoWatcher } from "../src/repos/watchers.js";
import { backupByName } from "../src/server/api-setting-backups.js";
import { DELETED_OWNER } from "../src/auth/run-owner.js";

const repo = randomUUID();
const ADMIN = "admin-1";
let home: string;
let saved: string | undefined;

const goodChecks = (flowVars: () => Record<string, string> = () => ({})): ControllerChecks => ({
  describe: () => ({}), rules: { read: undefined, flowVars }, flowError: () => undefined, local: false, references: () => undefined,
});
/** Switch on, limits out of the way: the older cases make several changes in a row. */
const LOOSE: ControllerSettings = { enabled: true, per_day: 1000, same_setting_hours: 1, max_factor: 1000 };
const audit = vi.fn<(by: string, repoId: string, lines: string[]) => void>();
const onSaved = vi.fn<() => void>();
const deps = (o: Partial<ControllerDeps> = {}): ControllerDeps => ({
  checksFor: async () => goodChecks(), audit, onSaved, isAdmin: (id) => id === ADMIN, redactor: emptyRedactor, settings: () => LOOSE, ...o,
});
const prop = (o: Partial<ControllerProposal> = {}): ControllerProposal => ({ repoId: repo, watcherId: "w1", path: "vars.test_slots", value: "3", reason: "tests were slow", ...o });
const fileText = () => readFileSync(repoWatchersPath(), "utf8");
const backups = () => listSettingBackups({}, storedEntryOf());

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "watcher-controller-"));
  process.env.FACTORY_HOME = home;
  audit.mockReset();
  onSaved.mockReset();
  addRepoWatcher(repo, { id: "w1", vars: { keep: "1", agent_env: "FAKE_VAR=fake-placeholder-value" } });
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

describe("tier 1", () => {
  it("is saved with a backup and audit lines, and keeps the other variables", async () => {
    const out = await applyControllerChange(prop(), deps());
    expect(out).toMatchObject({ status: "applied", tier: 1 });
    expect(listRepoWatchers()[0]!.vars).toEqual({ keep: "1", agent_env: "FAKE_VAR=fake-placeholder-value", test_slots: "3" });
    expect(backups()).toHaveLength(1);
    expect(out.status === "applied" && out.backupId).toBe(backups()[0]!.id);
    expect(backups()[0]).toMatchObject({ actor: "controller", by: "monitor", reason: "tests were slow" });
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit.mock.calls[0]![0]).toBe("monitor");
    expect(audit.mock.calls[0]![2]).toEqual(["watcher w1 (controller): vars.test_slots: (not set) -> \"3\""]);
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it("outside its safe range, or removed, needs approval and saves nothing", async () => {
    addRepoWatcher(repo, { id: "w2", vars: { test_slots: "2" } });
    const before = fileText();
    for (const p of [prop({ path: "max_per_tick", value: 50 }), prop({ watcherId: "w2", value: null }), prop({ value: "0" })]) {
      const out = await applyControllerChange(p, deps());
      expect(out, JSON.stringify(out)).toMatchObject({ status: "needs-approval", tier: 2 });
    }
    expect(fileText()).toBe(before);
    expect(existsSync(settingBackupsPath())).toBe(false);
  });
});

describe("tier 2", () => {
  const every = prop({ path: "every", value: "30m" });

  it("without approval returns a sanitized preview and saves nothing", async () => {
    const before = fileText();
    const out = await applyControllerChange(every, deps());
    expect(out).toMatchObject({ status: "needs-approval", tier: 2 });
    if (out.status !== "needs-approval") throw new Error("unexpected");
    expect(out.preview.shown).toMatch(/^[0-9a-f]{64}$/);
    expect(fileText()).toBe(before);
    expect(audit).not.toHaveBeenCalled();
  });

  it("with the approval of an admin for the same preview is saved in the admin's name", async () => {
    const first = await applyControllerChange(every, deps());
    if (first.status !== "needs-approval") throw new Error("unexpected");
    const out = await applyControllerChange(every, deps(), { by: ADMIN, shown: first.preview.shown });
    expect(out).toMatchObject({ status: "applied", tier: 2 });
    expect(listRepoWatchers()[0]!.every).toBe("30m");
    expect(backups()[0]).toMatchObject({ by: ADMIN, actor: "controller" });
    expect(audit.mock.calls[0]![0]).toBe(ADMIN);
  });

  it("is refused for a non-admin, a stale preview, and nothing is saved", async () => {
    const first = await applyControllerChange(every, deps());
    if (first.status !== "needs-approval") throw new Error("unexpected");
    const before = fileText();
    expect((await applyControllerChange(every, deps(), { by: "someone", shown: first.preview.shown })).status).toBe("refused");
    expect((await applyControllerChange(every, deps(), { by: ADMIN, shown: "0".repeat(64) })).status).toBe("refused");
    updateRepoWatcher(repo, "w1", { comment_on_failure: false });
    const after = fileText();
    expect((await applyControllerChange(every, deps(), { by: ADMIN, shown: first.preview.shown })).status).toBe("refused");
    expect(before).not.toBe(after);
    expect(fileText()).toBe(after);
    expect(listRepoWatchers()[0]!.every).not.toBe("30m");
  });

  it("changes and removes an object setting although the diff names leaves", async () => {
    const set = prop({ path: "status_labels", value: { done: "finished" } });
    const a = await applyControllerChange(set, deps());
    if (a.status !== "needs-approval") throw new Error("unexpected");
    expect(a.preview.lines.join("\n")).toContain("status_labels.done");
    expect((await applyControllerChange(set, deps(), { by: ADMIN, shown: a.preview.shown })).status).toBe("applied");
    expect(listRepoWatchers()[0]!.status_labels).toEqual({ done: "finished" });
    const del = prop({ path: "status_labels", value: null });
    const b = await applyControllerChange(del, deps());
    if (b.status !== "needs-approval") throw new Error("unexpected");
    expect((await applyControllerChange(del, deps(), { by: ADMIN, shown: b.preview.shown })).status).toBe("applied");
    expect(listRepoWatchers()[0]!.status_labels).toEqual({});
  });

  it("shows the old and new value of a tier-2 variable in the preview the admin approves", async () => {
    const out = await applyControllerChange(prop({ path: "vars.test_rules", value: "yes" }), deps());
    if (out.status !== "needs-approval") throw new Error("unexpected");
    expect(out.preview.lines).toEqual(['vars.test_rules: (not set) -> "yes"']);
    expect(out.proposal.value).toBe('"yes"');
  });

  it("judges a change with the defaults the flow gives, so it is refused when those make it invalid", async () => {
    // the watcher's own test command has shell signs (unreadable); the flow's default turns on quick tests, which need a readable command
    addRepoWatcher(repo, { id: "w3", vars: { test_cmd: "vitest run | tee log" } });
    const read = (): TestCommandReading => ({ reading: "unreadable", runner: "vitest", shellSigns: true });
    const withDefault = goodChecks(() => ({ quick_test_cmd: "auto" }));
    withDefault.rules.read = read;
    const refused = await applyControllerChange(prop({ watcherId: "w3", path: "every", value: "30m" }), deps({ checksFor: async () => withDefault }));
    expect(refused).toMatchObject({ status: "refused", problems: [expect.objectContaining({ path: "vars.test_cmd" })] });
    // the same command, and a flow that does not turn quick tests on (its test lanes are off, so nothing needs a readable command)
    const noDefault = goodChecks(() => ({ test_lanes: "no" }));
    noDefault.rules.read = read;
    const passes = await applyControllerChange(prop({ watcherId: "w3", path: "every", value: "30m" }), deps({ checksFor: async () => noDefault }));
    expect(passes.status).toBe("needs-approval");
  });

  it("is refused when the validator refuses", async () => {
    const out = await applyControllerChange(prop({ path: "max_per_tick", value: 0 }), deps(), { by: ADMIN, shown: "0".repeat(64) });
    expect(out.status).toBe("refused");
    if (out.status !== "refused") throw new Error("unexpected");
    expect(out.problems?.length).toBeGreaterThan(0);
    expect(existsSync(settingBackupsPath())).toBe(false);
  });
});

describe("tier 3", () => {
  it("is refused without reading anything, also with an admin approval, and leaves no trace", async () => {
    const checksFor = vi.fn(async () => goodChecks());
    const before = fileText();
    for (const p of [prop({ path: "vars.agent_env", value: "TOKEN=fake-placeholder" }), prop({ path: "vars.develop_branch", value: "main" }), prop({ path: "vars.my_custom", value: "1" })]) {
      const out = await applyControllerChange(p, deps({ checksFor }), { by: ADMIN, shown: "0".repeat(64) });
      expect(out).toMatchObject({ status: "refused", tier: 3 });
      expect(JSON.stringify(out)).not.toContain("fake-placeholder");
    }
    expect(checksFor).not.toHaveBeenCalled();
    expect(fileText()).toBe(before);
    expect(existsSync(settingBackupsPath())).toBe(false);
    expect(audit).not.toHaveBeenCalled();
  });
});

describe("what an outcome holds", () => {
  it("has no secret of the reason, the value or the stored variables", async () => {
    const secret = "fake-secret-value-for-tests-0001";
    const redactor = makeRedactor([secret]);
    const proposals = [
      prop({ path: "vars.agent_env", value: `X=${secret}`, reason: `because ${secret}` }),
      prop({ reason: `because ${secret}` }),
      prop({ path: "every", value: "30m", reason: `because ${secret}` }),
      prop({ path: "vars.test_rules", value: `rule ${secret}` }),
    ];
    for (const p of proposals) {
      const out = await applyControllerChange(p, deps({ redactor }));
      const text = JSON.stringify(out);
      expect(text).not.toContain(secret);
      expect(text).not.toContain("fake-placeholder-value");
    }
    expect(JSON.stringify(audit.mock.calls)).not.toContain(secret);
  });
});

describe("refusals", () => {
  it("refuses a bad proposal, an unknown watcher and an unchanged value", async () => {
    const checksFor = vi.fn(async () => goodChecks());
    for (const p of [prop({ path: "vars.A B" }), prop({ reason: "" }), prop({ reason: "a\nb" }), prop({ watcherId: "" })]) {
      expect((await applyControllerChange(p, deps({ checksFor }))).status).toBe("refused");
    }
    expect(checksFor).not.toHaveBeenCalled();
    expect((await applyControllerChange(prop({ watcherId: "nope" }), deps())).status).toBe("refused");
    await applyControllerChange(prop(), deps());
    const again = await applyControllerChange(prop(), deps());
    expect(again).toMatchObject({ status: "refused" });
    expect(backups()).toHaveLength(1);
  });

  it("refuses when the checks are missing or incomplete", async () => {
    const before = fileText();
    const lacking = [
      async () => undefined,
      async () => ({}) as ControllerChecks,
      async () => ({ ...goodChecks(), flowError: undefined }) as unknown as ControllerChecks,
      // no flow-default resolver: a change would be judged without the flow's defaults
      async () => ({ ...goodChecks(), rules: { read: undefined } }) as ControllerChecks,
    ];
    for (const checksFor of lacking) {
      expect((await applyControllerChange(prop(), deps({ checksFor }))).status).toBe("refused");
    }
    const noFlow = await applyControllerChange(prop(), deps({ checksFor: async () => ({ ...goodChecks(), flowError: () => "the flow cannot be loaded" }) }));
    expect(noFlow.status).toBe("refused");
    expect(fileText()).toBe(before);
  });
});

describe("failures", () => {
  it("fails a proposal whose checks do not answer, and never saves it later", async () => {
    let release: (c: ControllerChecks) => void = () => undefined;
    const late = new Promise<ControllerChecks>((r) => {
      release = r;
    });
    const before = fileText();
    const out = await applyControllerChange(prop(), deps({ checksFor: () => late, checksTimeoutMs: 10 }));
    expect(out.status).toBe("failed");
    release(goodChecks());
    await late;
    expect(fileText()).toBe(before);
  });

  it("turns an error of one proposal into an outcome and keeps the others of a batch", async () => {
    let n = 0;
    const checksFor = async () => {
      if (++n === 1) throw new Error("the checks broke");
      return goodChecks();
    };
    const all = await applyControllerChanges([prop({ path: "max_per_tick", value: 2 }), prop(), prop({ path: "vars.agent_env", value: "A=1" })], deps({ checksFor }));
    expect(all.map((o) => o.status)).toEqual(["failed", "applied", "refused"]);
    expect(listRepoWatchers()[0]!.max_per_tick).not.toBe(2);
  });

  it("keeps the save and adds a warning when the audit or the follow-up throws", async () => {
    const out = await applyControllerChange(prop(), deps({ audit: () => { throw new Error("disk full"); }, onSaved: () => { throw new Error("boom"); } }));
    expect(out).toMatchObject({ status: "applied" });
    if (out.status !== "applied") throw new Error("unexpected");
    expect(out.warning).toContain("audit");
    expect(listRepoWatchers()[0]!.vars?.test_slots).toBe("3");
    expect((await applyControllerChange(prop(), deps())).status).toBe("refused");
  });
});

describe("the real audit log", () => {
  it("gets the controller line", async () => {
    const out = await applyControllerChange(prop(), { checksFor: async () => goodChecks(), redactor: emptyRedactor, settings: () => LOOSE });
    expect(out.status).toBe("applied");
    const text = readFileSync(auditPath(), "utf8");
    expect(text).toContain("watcher w1 (controller): vars.test_slots");
    expect(text).toContain('"by":"monitor"');
  });
});

describe("a batch", () => {
  it("gives one outcome per proposal in order", async () => {
    const outs = await applyControllerChanges([prop(), prop({ path: "every", value: "45m" }), prop({ path: "vars.agent_env", value: "A=1" })], deps());
    expect(outs.map((o) => o.status)).toEqual(["applied", "needs-approval", "refused"]);
  });
});

describe("the switch and the limits (#1317)", () => {
  const DEFAULTS: ControllerSettings = { enabled: true, per_day: 3, same_setting_hours: 24, max_factor: 2 };
  const NOW = new Date("2026-06-10T12:00:00.000Z");
  const limited = (o: Partial<ControllerSettings> = {}, now: () => Date = () => NOW) => deps({ settings: () => ({ ...DEFAULTS, ...o }), now });
  const ledger = () => (JSON.parse(readFileSync(controllerChangesPath(), "utf8")) as { changes: { kind: string; repoId: string }[] }).changes;
  const every = prop({ path: "every", value: "30m" });

  it("with the Foundry switch off, changes nothing and does not even ask for the checks", async () => {
    const before = fileText();
    const checksFor = vi.fn(async () => goodChecks());
    const out = await applyControllerChange(prop(), { ...limited({ enabled: false }), checksFor });
    expect(out).toMatchObject({ status: "refused", why: expect.stringContaining("whole Foundry") });
    expect(checksFor).not.toHaveBeenCalled();
    expect(fileText()).toBe(before);
    expect(existsSync(settingBackupsPath())).toBe(false);
    expect(existsSync(controllerChangesPath())).toBe(false);
  });

  it("with the repository off, refuses tier 1, never previews tier 2 and refuses an approval; other repositories are not affected", async () => {
    const other = randomUUID();
    addRepoWatcher(other, { id: "w9" });
    setRepoController(repo, false);
    const before = fileText();
    expect(await applyControllerChange(prop(), limited())).toMatchObject({ status: "refused", why: "the controller is off for this repository" });
    expect(await applyControllerChange(every, limited())).toMatchObject({ status: "refused" });
    expect(await applyControllerChange(every, limited(), { by: ADMIN, shown: "a".repeat(64) })).toMatchObject({ status: "refused" });
    expect(fileText()).toBe(before);
    expect(await applyControllerChange(prop({ repoId: other, watcherId: "w9" }), limited())).toMatchObject({ status: "applied" });
  });

  it("looks again after the checks: a switch turned off meanwhile stops a save and a preview", async () => {
    let on = true;
    const turnOff = async () => {
      on = false;
      return goodChecks();
    };
    const mine = { ...limited(), settings: () => ({ ...DEFAULTS, enabled: on }), checksFor: turnOff };
    const before = fileText();
    expect(await applyControllerChange(prop(), mine)).toMatchObject({ status: "refused", why: expect.stringContaining("whole Foundry") });
    on = true;
    expect(await applyControllerChange(every, mine)).toMatchObject({ status: "refused" });
    expect(fileText()).toBe(before);
    expect(existsSync(controllerChangesPath())).toBe(false);
  });

  it("refuses the 4th change in a day, not for another repository, and passes after 24 hours", async () => {
    const other = randomUUID();
    addRepoWatcher(other, { id: "w9" });
    addRepoWatcher(repo, { id: "w4" });
    for (const [path, value] of [["vars.test_slots", "3"], ["vars.large_test_slots", "1"], ["max_per_tick", 2]] as const) {
      expect(await applyControllerChange(prop({ path, value }), limited())).toMatchObject({ status: "applied" });
    }
    const fourth = await applyControllerChange(prop({ watcherId: "w4", value: "1" }), limited());
    expect(fourth).toMatchObject({ status: "refused", why: expect.stringContaining("at most 3") });
    expect(listRepoWatchers().find((w) => w.id === "w4")!.vars ?? {}).not.toHaveProperty("test_slots");
    expect(await applyControllerChange(prop({ repoId: other, watcherId: "w9", value: "1" }), limited())).toMatchObject({ status: "applied" });
    const later = () => new Date(NOW.getTime() + 24 * 3_600_000 + 1);
    expect(await applyControllerChange(prop({ watcherId: "w4", value: "1" }), limited({}, later))).toMatchObject({ status: "applied" });
  });

  it("changes the same setting again only after the hours; another setting passes", async () => {
    const s = { per_day: 50 };
    expect(await applyControllerChange(prop({ value: "2" }), limited(s))).toMatchObject({ status: "applied" });
    expect(await applyControllerChange(prop({ value: "3" }), limited(s))).toMatchObject({ status: "refused", why: expect.stringContaining("less than 24 hours ago") });
    expect(await applyControllerChange(prop({ path: "vars.large_test_slots", value: "1" }), limited(s))).toMatchObject({ status: "applied" });
    const later = () => new Date(NOW.getTime() + 25 * 3_600_000);
    expect(await applyControllerChange(prop({ value: "3" }), limited(s, later))).toMatchObject({ status: "applied" });
    expect(ledger().every((e) => e.kind === "change")).toBe(true);
  });

  it("limits the size of a step from the stored value, from the flow's default, and skips it without a value", async () => {
    addRepoWatcher(repo, { id: "w2", vars: { test_slots: "2" } });
    const s = { per_day: 50 };
    expect(await applyControllerChange(prop({ watcherId: "w2", value: "5" }), limited(s))).toMatchObject({ status: "refused", why: expect.stringContaining("factor 2") });
    expect(await applyControllerChange(prop({ watcherId: "w2", value: "4" }), limited(s))).toMatchObject({ status: "applied" });
    // no stored value: the flow's default is the start
    const viaFlow = { ...limited(s), checksFor: async () => goodChecks(() => ({ test_slots: "2" })) };
    expect(await applyControllerChange(prop({ value: "5" }), viaFlow)).toMatchObject({ status: "refused", why: expect.stringContaining("from 2 to between 1 and 4") });
    expect(await applyControllerChange(prop({ value: "4" }), viaFlow)).toMatchObject({ status: "applied" });
    // no value and no default
    addRepoWatcher(repo, { id: "w3" });
    expect(await applyControllerChange(prop({ watcherId: "w3", value: "3" }), limited(s))).toMatchObject({ status: "applied" });
  });

  it("does not count or block an approved tier-2 change", async () => {
    const full = [1, 2, 3].map((i) => ({ id: `e${i}`, at: NOW.toISOString(), repoId: repo, watcherId: "w1", path: "every", kind: "change" }));
    writeFileSync(controllerChangesPath(), JSON.stringify({ version: 1, changes: full }));
    const s = limited({ per_day: 1 });
    expect(await applyControllerChange(prop(), s)).toMatchObject({ status: "refused" });
    const shown = (await applyControllerChange(every, s)) as { preview: { shown: string } };
    expect(await applyControllerChange(every, s, { by: ADMIN, shown: shown.preview.shown })).toMatchObject({ status: "applied", tier: 2 });
    expect(ledger()).toHaveLength(3);
  });

  it("gives the quota back when the save is refused after the reservation, and a retry passes", async () => {
    let calls = 0;
    // the preview is fine; the save (a later call of the same check) finds a problem
    const flaky: ControllerChecks = { ...goodChecks(), flowError: () => (++calls > 1 ? "the flow cannot be read" : undefined) };
    const out = await applyControllerChange(prop(), { ...limited(), checksFor: async () => flaky });
    expect(out.status).not.toBe("applied");
    expect(calls).toBeGreaterThan(1);
    expect(existsSync(controllerChangesPath()) ? ledger() : []).toEqual([]);
    expect(await applyControllerChange(prop(), limited())).toMatchObject({ status: "applied" });
    expect(ledger()).toHaveLength(1);
  });

  it("fails closed on a broken limits or switch file: nothing is saved", async () => {
    writeFileSync(controllerChangesPath(), "not json");
    const before = fileText();
    expect(await applyControllerChange(prop(), limited())).toMatchObject({ status: "refused", why: expect.stringContaining("nothing is changed") });
    expect(fileText()).toBe(before);
    rmSync(controllerChangesPath());
    writeFileSync(controllerOffPath(), "not json");
    expect(await applyControllerChange(prop(), limited())).toMatchObject({ status: "refused", why: expect.stringContaining("could not be read") });
    expect(fileText()).toBe(before);
  });
});

describe("who made a change", () => {
  it("names the controller the Foundry", () => {
    expect(backupByName("monitor", new Map())).toBe("the Foundry");
    expect(backupByName("u1", new Map([["u1", "Ann"]]))).toBe("Ann");
    expect(backupByName("gone", new Map())).toBe(DELETED_OWNER);
  });
});
