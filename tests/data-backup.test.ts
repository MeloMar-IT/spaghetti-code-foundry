// Scheduled backups and the restore drill (#1045). Temporary folders only; no server, no git, no real data folder.
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createReadStream } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { newestBackup, runBackup, runDrill, type BackupOptions, type BackupSettings } from "../src/data/backup.js";
import { backupDue, backupTick, drillDue } from "../src/data/backup-schedule.js";
import { RUNNING_REASON, snapshotData } from "../src/data/backup-snapshot.js";
import { backupStateFile, backupStatus, drillState, readBackupState, type BackupState } from "../src/data/backup-state.js";
import { decryptStream } from "../src/data/crypt.js";
import { importBundle } from "../src/data/import.js";
import { MANIFEST_NAME, type Manifest } from "../src/data/manifest.js";
import { heldRunCopyFile } from "../src/engine/held-run.js";
import { DEFAULT_SELECTION, writeSelection } from "../src/data/selection.js";
import { readTar } from "../src/data/tar.js";
import { checkIncidents } from "../src/monitor/incident-check.js";
import { drillIncidents, mergeIncidents, readIncidents } from "../src/monitor/incidents.js";
import { startBackups } from "../src/server/backup-service.js";
import type { ApiContext } from "../src/server/server.js";

const NOW = Date.parse("2026-06-01T12:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FOUNDRY = { version: "1.2.3", commit: null };
const PASS = "correct horse battery staple";
const iso = (ms: number) => new Date(ms).toISOString();

let root: string;
let home: string;
let folder: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "data-backup-")));
  home = join(root, "home");
  folder = join(root, "backups");
  mkdirSync(folder);
  put("config.yaml", "concurrency: 2\n# token: hunter2-secret\n");
  put("repos.json", JSON.stringify({ version: 2, repos: [] }));
  put("flows/a.yaml", "name: a\n");
  put("queue.json", JSON.stringify([{ job: { kind: "run" } }]));
  put("audit.jsonl", `${JSON.stringify({ time: iso(NOW - DAY) })}\n`);
  put("runs/live/run.json", JSON.stringify({ runId: "live", status: "running", pid: process.pid, startedAt: iso(NOW - HOUR) }));
  put("runs/done/run.json", JSON.stringify({ runId: "done", status: "succeeded", startedAt: iso(NOW - DAY) }));
  put("runs/old/run.json", JSON.stringify({ runId: "old", status: "succeeded", startedAt: iso(NOW - 200 * DAY) }));
  put("runs/old/log.txt", "old log");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function put(rel: string, text: string, base = home, mode?: number) {
  mkdirSync(dirname(join(base, rel)), { recursive: true });
  writeFileSync(join(base, rel), text);
  if (mode !== undefined) chmodSync(join(base, rel), mode);
}
const settings = (over: Partial<BackupSettings> = {}): BackupSettings => ({ folder, every_hours: 24, keep: 14, ...over });
const options = (over: Partial<BackupOptions> = {}): BackupOptions & { version: string } => ({ home, settings: settings(), now: NOW, foundry: FOUNDRY, version: FOUNDRY.version, ...over });
const bundles = () => readdirSync(folder).filter((n) => n.startsWith("scf-backup-")).sort();
const state = () => readBackupState(backupStateFile(home));
const siblings = () => readdirSync(root).filter((n) => n.includes("backup-snapshot"));

async function read(file: string, passphrase?: string) {
  const stream = createReadStream(file);
  const out = new Map<string, string>();
  for await (const m of readTar(passphrase ? decryptStream(stream, passphrase) : stream, { keep: () => true })) out.set(m.path.replace(/^data\//, ""), m.content!.toString());
  return { files: out, manifest: JSON.parse(out.get(MANIFEST_NAME)!) as Manifest };
}

/** Every file of the data folder with its content and time, but not the backup record and the install id. */
function everything(dir: string, rel = ""): string[] {
  return readdirSync(join(dir, rel)).sort().flatMap((n) => {
    const path = rel ? `${rel}/${n}` : n;
    if (path === "backup-state.json" || path === "install.json") return [];
    const st = lstatSync(join(dir, path));
    return st.isDirectory() ? everything(dir, path) : [`${path} ${st.mtimeMs} ${readFileSync(join(dir, path), "utf8")}`];
  });
}

describe("settings", () => {
  it("is daily and keeps 14 by default, and needs a full path", () => {
    expect(ConfigSchema.parse({}).backup).toEqual({ every_hours: 24, keep: 14 });
    expect(ConfigSchema.safeParse({ backup: { folder: "backups" } }).success).toBe(false);
    expect(ConfigSchema.safeParse({ backup: { passphrase_file: "pass" } }).success).toBe(false);
  });
});

describe("a scheduled backup", () => {
  it("takes the saved choice, leaves secrets out, and marks runs that go on without draining", async () => {
    writeSelection(join(home, "data-selection.json"), { ...DEFAULT_SELECTION, history: { ...DEFAULT_SELECTION.history, audit: "none" } });
    const before = everything(home);
    const after = await runBackup(options());
    expect(after.backup).toEqual({ at: iso(NOW), ok: true, folder });
    expect(bundles()).toEqual([expect.stringMatching(/^scf-backup-[0-9a-f]{8}-20260601T120000Z\.tar$/)]);
    const { files, manifest } = await read(join(folder, bundles()[0]!));
    expect([...files.keys()]).not.toContain("config.yaml");
    expect([...files.keys()]).not.toContain("audit.jsonl");
    expect([...files.keys()]).not.toContain("runs/old/log.txt");
    expect([...files.values()].join("")).not.toContain("hunter2");
    expect(manifest.leftOut).toContainEqual({ id: "config.yaml", path: "config.yaml", reason: "secret-not-encrypted" });
    expect(manifest.source.dataFolder).toBe(home);
    // the queue was not drained, and state goes along
    expect(files.has("queue.json")).toBe(true);
    expect(manifest.snapshot).toMatchObject({ running: ["live"], changed: [] });
    expect(JSON.parse(files.get("runs/live/run.json")!)).toMatchObject({ status: "failed", reason: RUNNING_REASON });
    expect(everything(home)).toEqual(before);
    expect(siblings()).toEqual([]);

    const plan = await importBundle({ bundle: join(folder, bundles()[0]!), home: join(root, "restored"), dryRun: true, version: "1.2.3" });
    expect(plan.todo.join("\n")).toContain("marked as interrupted: live");
  });

  it("holds the secrets only encrypted, with the passphrase of the owner's file", async () => {
    const pass = join(root, "pass");
    put("pass", `${PASS}\n`, root, 0o600);
    const after = await runBackup(options({ settings: settings({ passphrase_file: pass }) }));
    expect(after.backup?.ok).toBe(true);
    const file = join(folder, bundles()[0]!);
    expect(file.endsWith(".tar.enc")).toBe(true);
    expect(readFileSync(file).includes("hunter2")).toBe(false);
    expect((await read(file, PASS)).files.get("config.yaml")).toContain("hunter2");
    expect(readFileSync(backupStateFile(home), "utf8")).not.toContain(PASS);
    expect((await runDrill(options({ settings: settings({ passphrase_file: pass }) }))).drill?.ok).toBe(true);
  });

  it("fails, and writes nothing, when the passphrase file or the folder cannot be used", async () => {
    put("pass", `${PASS}\n`, root, 0o644);
    const open = await runBackup(options({ settings: settings({ passphrase_file: join(root, "pass") }) }));
    expect(open.backup).toMatchObject({ ok: false, why: expect.stringContaining("chmod 600") });
    expect(open.backup!.why).not.toContain(PASS);
    expect(bundles()).toEqual([]);

    const away = join(root, "not-mounted");
    expect((await runBackup(options({ settings: settings({ folder: away }) }))).backup?.why).toBe("the backup folder is not there");
    expect(existsSync(away)).toBe(false);
    mkdirSync(join(home, "flows/inner"));
    expect((await runBackup(options({ settings: settings({ folder: join(home, "flows/inner") }) }))).backup?.why).toContain("inside the data folder");

    put("data-selection.json", "{}");
    expect((await runBackup(options())).backup?.why).toContain("saved choice");
    expect(siblings()).toEqual([]);
  });

  it("keeps the set number and deletes only backups it made", async () => {
    // a foreign file, and one with a backup's name that this install never made
    put("notes.txt", "mine", folder);
    put("scf-backup-00000000-20200101T000000Z.tar", "someone else's", folder);
    const keep = settings({ keep: 2 });
    for (let i = 0; i < 4; i++) await runBackup(options({ settings: keep, now: NOW + i * DAY }));
    const mine = state().files.map((f) => f.name);
    expect(mine.map((n) => n.slice(-20, -4))).toEqual(["20260603T120000Z", "20260604T120000Z"]);
    expect(readdirSync(folder).sort()).toEqual(["notes.txt", "scf-backup-00000000-20200101T000000Z.tar", ...mine].sort());

    // a recorded file that was replaced is not ours any more
    writeFileSync(join(folder, mine[0]!), "replaced");
    for (let i = 4; i < 6; i++) await runBackup(options({ settings: keep, now: NOW + i * DAY }));
    expect(readFileSync(join(folder, mine[0]!), "utf8")).toBe("replaced");
    expect(existsSync(join(folder, mine[1]!))).toBe(false);
  });
});

describe("the copy", () => {
  const copy = (over: Partial<Parameters<typeof snapshotData>[0]> = {}) =>
    snapshotData({ home, to: join(root, "copy"), selection: DEFAULT_SELECTION, secrets: false, now: NOW, ...over });
  const copied = (rel: string) => readFileSync(join(root, "copy", rel), "utf8");

  it("marks a pending release-hold record only while repos.json is the file it names (#1663)", async () => {
    put("repos.json", "the text of the save");
    const st = statSync(join(home, "repos.json"));
    const sha = createHash("sha256").update("the text of the save").digest("hex");
    const record = { version: 1, before: [], union: ["a"], after: ["a"], reposBefore: "0".repeat(64), reposAfter: sha, reposFileBefore: "old", reposFileAfter: `${st.ino}:${st.size}:${st.mtimeMs}` };
    put("sonar-hold.pending.json", JSON.stringify(record));
    await copy();
    expect(JSON.parse(copied("sonar-hold.pending.json")).copyOf).toBe("after");
    put("sonar-hold.pending.json", JSON.stringify({ ...record, reposFileAfter: "another file" }));
    await copy({ to: join(root, "copy2") });
    expect(JSON.parse(readFileSync(join(root, "copy2", "sonar-hold.pending.json"), "utf8"))).not.toHaveProperty("copyOf");
  });

  it("copies again what changed, and drops what went away", async () => {
    const r = await copy({
      afterCopy: (round) => {
        if (round !== 0) return;
        put("repos.json", "changed after the first copy");
        rmSync(join(home, "flows/a.yaml"));
        put("flows/b.yaml", "new");
      },
    });
    expect(copied("repos.json")).toBe("changed after the first copy");
    expect(copied("flows/b.yaml")).toBe("new");
    expect(existsSync(join(root, "copy/flows/a.yaml"))).toBe(false);
    expect(r.changed).toEqual([]);
    expect(copied("config.yaml")).toBe("");
  });

  it("names what never stops changing, and ends such a log at a whole line", async () => {
    const r = await copy({ afterCopy: () => appendFileSync(join(home, "audit.jsonl"), `${JSON.stringify({ time: iso(NOW) })}\n{"half`) });
    expect(r.changed).toEqual(["audit.jsonl"]);
    expect(copied("audit.jsonl").endsWith("}\n")).toBe(true);
  });
});

describe("a run record that a write cut off", () => {
  const whole = JSON.stringify({ runId: "done", status: "failed", startedAt: iso(NOW - DAY) });
  const cutOff = () => {
    const runDir = join(home, "runs/done");
    const next = JSON.stringify({ version: 1, runDir, old: "", next: whole });
    mkdirSync(join(home, "sandbox-guard"), { recursive: true });
    writeFileSync(heldRunCopyFile(runDir, home), next);
    put("runs/done/run.json", whole.slice(0, 12));
  };

  it("is restored before the backup copies it", async () => {
    cutOff();
    const after = await runBackup(options());
    expect(after.backup?.ok).toBe(true);
    expect((await read(join(folder, bundles()[0]!))).files.get("runs/done/run.json")).toBe(whole);
  });

  it("fails the backup and names the run when it cannot be restored", async () => {
    cutOff();
    rmSync(join(home, "runs/done/run.json"));
    mkdirSync(join(home, "runs/done/run.json"));
    const after = await runBackup(options());
    expect(after.backup?.why).toContain("cannot be restored: done");
    expect(bundles()).toEqual([]);
  });

  it("fails the backup and names a recovery copy that cannot be read (#1666)", async () => {
    cutOff();
    writeFileSync(heldRunCopyFile(join(home, "runs/done"), home), "{");
    const after = await runBackup(options());
    expect(after.backup?.why).toContain("sandbox-guard/");
    expect(bundles()).toEqual([]);
  });
});

describe("the restore drill", () => {
  it("passes on a good backup and never touches the data folder", async () => {
    await runBackup(options());
    const before = everything(home);
    // a temporary folder of its own, to see that nothing is left in it
    const temp = join(root, "tmp");
    mkdirSync(temp);
    const was = process.env.TMPDIR;
    process.env.TMPDIR = temp;
    const after = await runDrill(options()).finally(() => (was === undefined ? delete process.env.TMPDIR : (process.env.TMPDIR = was)));
    expect(after.drill).toEqual({ at: iso(NOW), ok: true, name: bundles()[0] });
    expect(everything(home)).toEqual(before);
    expect(readdirSync(temp)).toEqual([]);
  });

  it("fails on a damaged or missing backup, and remembers since when", async () => {
    await runBackup(options());
    const file = join(folder, bundles()[0]!);
    const bytes = readFileSync(file);
    const at = bytes.indexOf("name: a");
    bytes.write("name: b", at);
    writeFileSync(file, bytes);
    const first = await runDrill(options());
    expect(first.drill).toMatchObject({ ok: false, failedSince: iso(NOW), why: expect.stringContaining("manifest") });
    rmSync(file);
    const second = await runDrill(options({ now: NOW + 7 * DAY }));
    expect(second.drill).toMatchObject({ ok: false, failedSince: iso(NOW), why: "the newest backup is not in the backup folder" });
    expect(drillState(backupStateFile(home))).toEqual({ since: iso(NOW), why: second.drill!.why });
  });

  it("is an incident while it fails, and ends when a drill passes", () => {
    const opened = mergeIncidents([], [drillIncidents({ since: iso(NOW), why: "damaged" })!], new Date(NOW));
    expect(opened.fresh).toMatchObject([{ kind: "restore-drill", start: iso(NOW), summary: expect.stringContaining("damaged") }]);
    // an unreadable record ends nothing
    expect(drillIncidents(undefined)).toBeUndefined();
    const still = mergeIncidents(opened.incidents, [drillIncidents({ since: iso(NOW), why: "damaged" })!], new Date(NOW + DAY));
    expect(still.fresh).toEqual([]);
    const over = mergeIncidents(still.incidents, [drillIncidents({})!], new Date(NOW + 7 * DAY));
    expect(over.ended).toMatchObject([{ kind: "restore-drill", end: iso(NOW + 7 * DAY) }]);
    put("backup-state.json", "not json");
    expect(drillState(backupStateFile(home))).toBeUndefined();
  });
});

describe("the wiring", () => {
  it("the monitor's check records the incident of a failed drill", async () => {
    put("backup-state.json", JSON.stringify({ version: 1, files: [], drill: { at: iso(NOW), ok: false, name: "x", why: "damaged", failedSince: iso(NOW) } }));
    const file = join(root, "incidents.json");
    const sources = { file, repairsFile: join(root, "repairs.jsonl"), budgetFile: join(root, "budget.json"), backupFile: backupStateFile(home) };
    await checkIncidents({ now: new Date(NOW), briefs: [], load: () => undefined, findings: [], sources, log: () => {}, act: () => {} });
    expect(readIncidents(file).file.incidents.map((i) => i.kind)).toEqual(["restore-drill"]);
  });

  it("the server makes no backup while an import waits, and makes one after", async () => {
    const was = process.env.FACTORY_HOME;
    process.env.FACTORY_HOME = home;
    put("import-pause.json", "{}");
    const ctx = { config: () => ({ backup: settings() }), opts: { runsDir: join(home, "runs") } } as unknown as ApiContext;
    const lines: string[] = [];
    // only the interval is faked: the backup itself does real work
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const stop = startBackups(ctx, (l) => lines.push(l), 5);
    try {
      await vi.advanceTimersByTimeAsync(20);
      expect(existsSync(backupStateFile(home))).toBe(false);
      rmSync(join(home, "import-pause.json"));
      await vi.advanceTimersByTimeAsync(5);
      await vi.waitFor(() => expect(state().drill).toBeDefined(), { timeout: 10_000, interval: 5 });
      expect(lines[0]).toBe("the scheduled backup is made");
    } finally {
      stop();
      vi.useRealTimers();
      process.env.FACTORY_HOME = was;
    }
  });
});

describe("the schedule", () => {
  const made = (at: number, ok = true): BackupState => ({ version: 1, files: [{ folder, name: "scf-backup-a", bytes: 1, at: iso(at) }], backup: { at: iso(at), ok, folder } });

  it("backs up daily, and tries a failed backup again after an hour", () => {
    expect(backupDue({ version: 1, files: [] }, settings(), NOW)).toBe(true);
    expect(backupDue({ version: 1, files: [] }, settings({ folder: undefined }), NOW)).toBe(false);
    expect(backupDue(made(NOW - 23 * HOUR), settings(), NOW)).toBe(false);
    expect(backupDue(made(NOW - 24 * HOUR), settings(), NOW)).toBe(true);
    expect(backupDue(made(NOW - 2 * HOUR, false), settings(), NOW)).toBe(true);
    expect(backupDue(made(NOW - HOUR), settings({ folder: root }), NOW)).toBe(true);
  });

  it("drills once a week, and again with a newer backup after a failure", () => {
    const s = made(NOW);
    const drilled = (ago: number, ok: boolean, name = "scf-backup-a"): BackupState => ({ ...s, drill: { at: iso(NOW - ago), ok, name } });
    expect(drillDue({ version: 1, files: [] }, settings(), NOW)).toBe(false);
    expect(drillDue(s, settings(), NOW)).toBe(true);
    expect(drillDue(drilled(6 * DAY, true), settings(), NOW)).toBe(false);
    expect(drillDue(drilled(7 * DAY, true), settings(), NOW)).toBe(true);
    expect(drillDue(drilled(2 * DAY, false), settings(), NOW)).toBe(false);
    expect(drillDue(drilled(2 * DAY, false, "an older one"), settings(), NOW)).toBe(true);
  });

  it("runs what is due, reports it, and gives the Today page its times", async () => {
    expect(backupStatus(home, settings({ folder: undefined }))).toBeUndefined();
    expect(backupStatus(home, settings())).toEqual({});
    const lines: string[] = [];
    await backupTick({ ...options(), log: (l) => lines.push(l) });
    expect(lines).toEqual(["the scheduled backup is made", expect.stringMatching(/^the restore drill passed/)]);
    expect(backupStatus(home, settings())).toEqual({ backup: { at: iso(NOW), ok: true }, lastOk: iso(NOW), drill: { at: iso(NOW), ok: true } });
    expect(newestBackup(state(), folder)?.name).toBe(bundles()[0]);
    await backupTick({ ...options({ now: NOW + HOUR }), log: (l) => lines.push(l) });
    expect(lines).toHaveLength(2);
  });
});

describe("the Today page", () => {
  it("says when the last backup and drill were, and whether they passed", async () => {
    const { backupModel } = await import("../ui/backup-block.js" as string);
    expect(backupModel({})).toBeNull();
    const texts = (b: unknown) => (backupModel({ backup: b }) as { lines: { text: string }[] }).lines.map((l) => l.text);
    expect(texts({})).toEqual(["No backup yet.", "No restore drill yet."]);
    expect(texts({ backup: { at: iso(NOW), ok: false, why: "the backup folder is not there" }, lastOk: iso(NOW - DAY), drill: { at: iso(NOW), ok: true } })).toEqual([
      expect.stringMatching(/^Last backup: .*, failed: the backup folder is not there$/),
      expect.stringMatching(/^Last backup that worked: /),
      expect.stringMatching(/^Last restore drill: .*, passed$/),
    ]);
  });
});
