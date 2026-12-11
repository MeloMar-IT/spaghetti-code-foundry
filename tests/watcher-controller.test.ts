import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auditPath } from "../src/auth/audit.js";
import { emptyRedactor, makeRedactor } from "../src/credentials/redact.js";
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
const audit = vi.fn<(by: string, repoId: string, lines: string[]) => void>();
const onSaved = vi.fn<() => void>();
const deps = (o: Partial<ControllerDeps> = {}): ControllerDeps => ({
  checksFor: async () => goodChecks(), audit, onSaved, isAdmin: (id) => id === ADMIN, redactor: emptyRedactor, ...o,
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
    const out = await applyControllerChange(prop(), { checksFor: async () => goodChecks(), redactor: emptyRedactor });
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

describe("who made a change", () => {
  it("names the controller the Foundry", () => {
    expect(backupByName("monitor", new Map())).toBe("the Foundry");
    expect(backupByName("u1", new Map([["u1", "Ann"]]))).toBe("Ann");
    expect(backupByName("gone", new Map())).toBe(DELETED_OWNER);
  });
});
