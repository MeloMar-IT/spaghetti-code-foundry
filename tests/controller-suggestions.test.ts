import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyRedactor } from "../src/credentials/redact.js";
import {
  SUGGESTIONS_MAX, approveControllerSuggestion, controllerSuggestionsPath, dismissControllerSuggestion, listControllerSuggestions,
  offerControllerSuggestion, previewControllerSuggestion, suggestionKey,
} from "../src/repos/controller-suggestions.js";
import { listSettingBackups, settingBackupsPath } from "../src/repos/setting-backups.js";
import type { ControllerSettings } from "../src/config.js";
import { setRepoController } from "../src/repos/controller-limits.js";
import type { ControllerChecks, ControllerDeps, ControllerProposal } from "../src/repos/watcher-controller.js";
import { addRepoWatcher, listRepoWatchers, removeRepoWatcher, repoWatchersPath, storedEntryOf, updateRepoWatcher } from "../src/repos/watchers.js";

const repo = randomUUID();
const ADMIN = "admin-1";
let home: string;
let saved: string | undefined;

const goodChecks = (): ControllerChecks => ({
  describe: () => ({}), rules: { read: undefined, flowVars: () => ({}) }, flowError: () => undefined, local: false, references: () => undefined,
});
const LOOSE: ControllerSettings = { enabled: true, per_day: 1000, same_setting_hours: 1, max_factor: 1000 };
const audit = vi.fn<(by: string, repoId: string, lines: string[]) => void>();
const deps = (o: Partial<ControllerDeps> = {}): ControllerDeps => ({
  checksFor: async () => goodChecks(), audit, onSaved: () => undefined, isAdmin: (id) => id === ADMIN, redactor: emptyRedactor, settings: () => LOOSE, ...o,
});
const every = (o: Partial<ControllerProposal> = {}): ControllerProposal => ({
  repoId: repo, watcherId: "w1", path: "every", value: "30m", reason: "runs are late", effect: "checks every 30 minutes instead", ...o,
});
const fileText = () => readFileSync(repoWatchersPath(), "utf8");
const suggestionsFile = () => JSON.parse(readFileSync(controllerSuggestionsPath(), "utf8")) as { pending: { id: string; path: string; key: string }[]; dismissed: { key: string }[] };
const offerOne = async (p: ControllerProposal = every()) => {
  const out = await offerControllerSuggestion(p, deps());
  if (out.status !== "pending") throw new Error(`not offered: ${JSON.stringify(out)}`);
  return out.suggestion;
};
const shownOf = async (id: string) => {
  const out = await previewControllerSuggestion(id, deps());
  if (out.status !== "preview") throw new Error(`no preview: ${JSON.stringify(out)}`);
  return out.preview.shown;
};

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "controller-suggestions-"));
  process.env.FACTORY_HOME = home;
  audit.mockReset();
  addRepoWatcher(repo, { id: "w1", vars: { keep: "1" } });
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

describe("offering", () => {
  it("keeps a tier-2 proposal with an effect as pending and saves nothing", async () => {
    const before = fileText();
    const s = await offerOne();
    expect(fileText()).toBe(before);
    expect(existsSync(settingBackupsPath())).toBe(false);
    const list = listControllerSuggestions();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: s.id, path: "every", reason: "runs are late", effect: "checks every 30 minutes instead", value: '"30m"' });
    expect(list[0]!.lines.length).toBeGreaterThan(0);
    expect(list[0]!.why).not.toBe("");
  });

  it("refuses a tier-1 or tier-3 proposal, and one without an effect", async () => {
    const before = fileText();
    for (const p of [every({ path: "vars.test_slots", value: "3" }), every({ path: "vars.test_cmd", value: "make" }), every({ effect: undefined })]) {
      expect((await offerControllerSuggestion(p, deps())).status, JSON.stringify(p)).toBe("refused");
    }
    expect((await offerControllerSuggestion(every({ effect: "two\nlines" }), deps())).status).toBe("refused");
    expect(existsSync(controllerSuggestionsPath())).toBe(false);
    expect(fileText()).toBe(before);
  });

  it("refuses a value that looks like a secret and never writes it", async () => {
    const out = await offerControllerSuggestion(every({ path: "status_labels", value: { password: "fake-placeholder-value" } }), deps());
    expect(out.status).toBe("refused");
    expect(existsSync(controllerSuggestionsPath())).toBe(false);
  });

  it("answers duplicate for the same proposal and replaces an older value of the same setting", async () => {
    const first = await offerOne();
    expect((await offerControllerSuggestion(every(), deps())).status).toBe("duplicate");
    expect(suggestionsFile().pending).toHaveLength(1);
    const second = await offerOne(every({ value: "45m" }));
    expect(second.id).not.toBe(first.id);
    expect(listControllerSuggestions().map((s) => s.value)).toEqual(['"45m"']);
  });

  it("keeps at most SUGGESTIONS_MAX pending, dropping the oldest", async () => {
    const file = controllerSuggestionsPath();
    const pending = Array.from({ length: SUGGESTIONS_MAX }, (_, i) => ({
      id: randomUUID(), at: "2026-01-01T00:00:00.000Z", repoId: repo, watcherId: `x${i}`, path: "every", value: "1h", shownValue: "1h", reason: "r", effect: "e", lines: [], key: `k${i}`,
    }));
    writeFileSync(file, JSON.stringify({ version: 1, pending, dismissed: [] }));
    await offerOne();
    const after = suggestionsFile().pending;
    expect(after).toHaveLength(SUGGESTIONS_MAX);
    expect(after.some((s) => s.key === "k0")).toBe(false);
    expect(after.at(-1)!.path).toBe("every");
  });
});

describe("dismissing", () => {
  it("removes the suggestion, keeps its key and refuses the same proposal again, but not another value", async () => {
    const s = await offerOne();
    expect(dismissControllerSuggestion(s.id, ADMIN)?.id).toBe(s.id);
    expect(listControllerSuggestions()).toEqual([]);
    expect(suggestionsFile().dismissed.map((d) => d.key)).toEqual([suggestionKey(repo, "w1", "every", "30m")]);
    expect((await offerControllerSuggestion(every(), deps())).status).toBe("dismissed-before");
    expect((await offerControllerSuggestion(every({ value: "45m" }), deps())).status).toBe("pending");
  });

  it("never evicts a dismissal key", async () => {
    const dismissed = Array.from({ length: 1001 }, (_, i) => ({ key: `old${i}`, at: "2026-01-01T00:00:00.000Z", by: ADMIN }));
    dismissed[0] = { key: suggestionKey(repo, "w1", "every", "30m"), at: "2026-01-01T00:00:00.000Z", by: ADMIN };
    writeFileSync(controllerSuggestionsPath(), JSON.stringify({ version: 1, pending: [], dismissed }));
    expect((await offerControllerSuggestion(every(), deps())).status).toBe("dismissed-before");
    const s = await offerOne(every({ value: "2h" }));
    dismissControllerSuggestion(s.id, ADMIN);
    expect(suggestionsFile().dismissed).toHaveLength(1002);
  });

  it("answers undefined for an unknown id", () => {
    expect(dismissControllerSuggestion(randomUUID(), ADMIN)).toBeUndefined();
  });
});

describe("approving", () => {
  it("saves the change with the shown of the preview, by the admin, and removes the suggestion", async () => {
    const s = await offerOne();
    const shown = await shownOf(s.id);
    const out = await approveControllerSuggestion(s.id, { by: ADMIN, shown }, deps());
    expect(out.status).toBe("applied");
    expect(listRepoWatchers()[0]!.every).toBe("30m");
    const backups = listSettingBackups({}, storedEntryOf());
    expect(backups).toHaveLength(1);
    expect(backups[0]).toMatchObject({ by: ADMIN, actor: "controller" });
    expect(audit.mock.calls[0]![0]).toBe(ADMIN);
    expect(listControllerSuggestions()).toEqual([]);
    expect(suggestionsFile().pending).toEqual([]);
  });

  it("is refused for a wrong shown or a non-admin; the watcher is unchanged and the suggestion stays", async () => {
    const s = await offerOne();
    const shown = await shownOf(s.id);
    const before = fileText();
    expect((await approveControllerSuggestion(s.id, { by: ADMIN, shown: "b".repeat(64) }, deps())).status).toBe("refused");
    expect((await approveControllerSuggestion(s.id, { by: "someone", shown }, deps())).status).toBe("refused");
    expect(fileText()).toBe(before);
    expect(listControllerSuggestions()).toHaveLength(1);
  });

  it("is refused when the watcher changed after the preview", async () => {
    const s = await offerOne();
    const shown = await shownOf(s.id);
    updateRepoWatcher(repo, "w1", { comment_on_failure: false });
    const before = fileText();
    expect((await approveControllerSuggestion(s.id, { by: ADMIN, shown }, deps())).status).toBe("refused");
    expect(fileText()).toBe(before);
    expect(listControllerSuggestions()).toHaveLength(1);
  });

  it("answers not-found for an unknown or removed id", async () => {
    const s = await offerOne();
    expect(await previewControllerSuggestion(randomUUID(), deps())).toEqual({ status: "not-found" });
    expect(await approveControllerSuggestion(randomUUID(), { by: ADMIN, shown: "a".repeat(64) }, deps())).toEqual({ status: "not-found" });
    dismissControllerSuggestion(s.id, ADMIN);
    expect(await approveControllerSuggestion(s.id, { by: ADMIN, shown: "a".repeat(64) }, deps())).toEqual({ status: "not-found" });
  });

  it("refuses a stored entry that is rewritten as a tier-1 change, in preview and approve", async () => {
    const s = await offerOne();
    const file = suggestionsFile();
    const entry = { ...JSON.parse(readFileSync(controllerSuggestionsPath(), "utf8")).pending[0], path: "vars.test_slots", value: "3" };
    writeFileSync(controllerSuggestionsPath(), JSON.stringify({ ...file, pending: [entry] }));
    const before = fileText();
    expect((await previewControllerSuggestion(s.id, deps())).status).toBe("refused");
    expect((await approveControllerSuggestion(s.id, { by: ADMIN, shown: "a".repeat(64) }, deps())).status).toBe("refused");
    expect(fileText()).toBe(before);
    expect(listRepoWatchers()[0]!.vars).toEqual({ keep: "1" });
  });

  it("hides a suggestion the watcher already holds, and removes it with a warning on approve", async () => {
    const s = await offerOne();
    // a crash after the save, before the removal: the watcher holds the value, the suggestion is still stored
    updateRepoWatcher(repo, "w1", { every: "30m" });
    expect(suggestionsFile().pending).toHaveLength(1);
    const out = await approveControllerSuggestion(s.id, { by: ADMIN, shown: "a".repeat(64) }, deps());
    expect(out).toMatchObject({ status: "applied", warning: expect.stringContaining("already applied") });
    expect(suggestionsFile().pending).toEqual([]);
  });

  it("does not list a suggestion that the watcher already holds, and a removed watcher's one", async () => {
    await offerOne();
    updateRepoWatcher(repo, "w1", { every: "30m" });
    expect(listControllerSuggestions()).toEqual([]);
    expect(suggestionsFile().pending).toEqual([]);
    updateRepoWatcher(repo, "w1", { every: "1h" });
    await offerOne();
    removeRepoWatcher(repo, "w1", { by: ADMIN });
    expect(listControllerSuggestions()).toEqual([]);
  });
});

describe("the controller switch (#1317)", () => {
  it("offers nothing and approves nothing while the repository is off; the pending suggestion stays", async () => {
    const s = await offerOne();
    const shown = await shownOf(s.id);
    const before = fileText();
    setRepoController(repo, false);
    expect(await offerControllerSuggestion(every({ value: "45m" }), deps())).toMatchObject({ status: "refused", why: "the controller is off for this repository" });
    expect(await previewControllerSuggestion(s.id, deps())).toMatchObject({ status: "refused" });
    expect(await approveControllerSuggestion(s.id, { by: ADMIN, shown }, deps())).toMatchObject({ status: "refused", why: "the controller is off for this repository" });
    expect(fileText()).toBe(before);
    expect(suggestionsFile().pending).toHaveLength(1);
    setRepoController(repo, true);
    expect((await approveControllerSuggestion(s.id, { by: ADMIN, shown }, deps())).status).toBe("applied");
  });

  it("offers nothing when the switch goes off while the preview waits", async () => {
    let on = true;
    const turnOff = async () => {
      on = false;
      return goodChecks();
    };
    const out = await offerControllerSuggestion(every(), deps({ settings: () => ({ ...LOOSE, enabled: on }), checksFor: turnOff }));
    expect(out).toMatchObject({ status: "refused" });
    expect(existsSync(controllerSuggestionsPath())).toBe(false);
  });
});
