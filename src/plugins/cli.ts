import { closeSync, existsSync, fsyncSync, openSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import type { UserIo } from "../auth/cli.js";
import { auditPath, prepareAuditLocked, scanAuditLocked, type PreparedAudit } from "../auth/audit.js";
import { dataHome, jsonFileText, readJsonFile, withAuthLock } from "../auth/store.js";
import { YAMLParseError } from "yaml";
import { CONFIG_NOT_DURABLE, CONFIG_PATH, ConfigIssuesError, loadConfig, parseConfigText, readConfigText, syncFolder, writeConfigFile, type Config } from "../config.js";
import { appendYamlListItem } from "../config-edit.js";
import { factoryHome } from "../flow/load.js";
import { pluginsText } from "../remote/areas/system.js";
import { storedConfigProblem } from "../server/config-view.js";
import { MAX_PLUGINS, emptyRegistry, insideFolder, pluginBlockedDirs, pluginLabel, pluginModuleProblem, pluginsView, resolvePluginModule } from "./load.js";
import { checkDeadlineMs, runCheckChild } from "./check-run.js";

export interface PluginsCliOptions {
  /** For tests: the script that runs the check, and how long the CLI waits for it (ms). */
  checkScript?: string;
  checkDeadlineMs?: number;
  yes?: boolean;
  json?: boolean;
  /** The runs folder and the repository a plugin must not live in (as `scf serve` takes them). */
  runsDir: string;
  repo: string;
  /** For tests: the config file, how a module is found, the data folder, and the two writes of install. */
  configPath?: string;
  resolve?: (spec: string) => string;
  home?: string;
  prepareAudit?: (by: string, event: { action: "settings-change"; result: "ok"; target: string; detail: string }, time?: string) => PreparedAudit;
  writeConfig?: (path: string, text: string) => boolean;
}

export const PLUGIN_TRUST_WARNING =
  "Warning: a plugin runs inside the Foundry server with the same rights as the Foundry: it can read your data, settings and credentials, and act as you. Install only plugins you trust.";

export const PLUGINS_USAGE = `usage: scf plugins install <module> [--yes]   Add a plugin (a package name or an absolute path) to config.yaml
       scf plugins check [--json]             Load the plugins without starting the server and report problems
       scf plugins                            List the plugins a running server loaded`;

const UNREADABLE = "config.yaml cannot be read; check the file and its folder";

/** A plain reason for a config file that cannot be used: never the parser's own words, they quote the file. */
function configProblem(e: unknown): string {
  return e instanceof ConfigIssuesError || e instanceof YAMLParseError ? storedConfigProblem(e) : UNREADABLE;
}

/** The reason pluginInstallText gave (already plain), or the plain one for a file that cannot be read. */
function installProblem(e: unknown): string {
  return e instanceof Error && !("code" in e) ? e.message : UNREADABLE;
}

const round = (v: unknown): unknown => JSON.parse(JSON.stringify(v ?? null));

/**
 * The text of config.yaml with the plugin `module` added to its `plugins` list, no options. Comments and other entries stay.
 * Throws an Error with a plain reason when the text is not valid, the module is listed, the list is full or the edit would
 * change anything else.
 */
export function pluginInstallText(text: string, module: string, path: string = CONFIG_PATH()): string {
  let before: Config;
  try {
    before = parseConfigText(text, path);
  } catch (e) {
    throw new Error(storedConfigProblem(e), { cause: e });
  }
  if (before.plugins.some((p) => p.module === module)) throw new Error(`${pluginLabel(module)} is already in config.yaml`);
  if (before.plugins.length >= MAX_PLUGINS) throw new Error(`config.yaml has ${MAX_PLUGINS} plugins already: that is the most`);
  const next = appendYamlListItem(text, ["plugins"], { module });
  const want = { ...before, plugins: [...before.plugins, { module, options: {} }] };
  let after: Config;
  try {
    after = parseConfigText(next, path);
  } catch (e) {
    throw new Error("the plugin cannot be added to config.yaml without changing other settings; edit the file by hand", { cause: e });
  }
  if (!isDeepStrictEqual(round(after), round(want))) {
    throw new Error("the plugin cannot be added to config.yaml without changing other settings; edit the file by hand");
  }
  return next;
}

const real = (p: string): string => {
  try {
    return realpathSync.native(p);
  } catch {
    return resolvePath(p);
  }
};

function say(io: UserIo): { out: (l: string) => void; err: (l: string) => void } {
  return { out: (l) => io.out(l), err: (l) => (io.err ? io.err(l) : io.out(l)) };
}

const PendingSchema = z.object({ module: z.string() }).strict().nullable();
const pendingPath = (): string => join(dataHome(), "plugin-install-pending.json");

/** Flushes a file that exists to disk (a second handle flushes the whole file). Throws when that fails. */
function flushFile(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Writes the note so that it is on disk, with its folder entry, before the caller goes on. Only inside withAuthLock. */
function writeNoteDurably(path: string, data: unknown): void {
  const tmp = `${path}.tmp`;
  rmSync(tmp, { force: true });
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeFileSync(fd, jsonFileText(data));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  syncFolder(dirname(path));
}

// The time of the audit line an install prepared is its identity: it is chosen under the lock so that no line of the log has
// it, and kept in a file of its own next to the note. The note keeps its old shape, so an older CLI still reads it (it only
// does not know the identity, and records the line again, as before).
const IdSchema = z.object({ module: z.string(), time: z.string() }).strict().nullable();
const idPath = (): string => join(dataHome(), "plugin-install-pending-id.json");

/** A time (ISO, in ms) that no line of the audit log has. Only inside withAuthLock. */
function freshTimeLocked(): string {
  for (let ms = Date.now(); ; ms++) {
    const time = new Date(ms).toISOString();
    let used = false;
    scanAuditLocked(
      (r) => {
        if (r.time === time) used = true;
      },
      undefined,
      `"time":"${time}"`,
    );
    if (!used) return time;
  }
}

/** Whether the audit log has the line of the install with this time. Only inside withAuthLock. */
function installRecordedLocked(time: string): boolean {
  let found = false;
  scanAuditLocked(
    (r) => {
      if (r.time === time && r.by === "cli" && r.action === "settings-change" && r.target === "config.yaml") found = true;
    },
    undefined,
    `"time":"${time}"`,
  );
  return found;
}

/**
 * Removes the note, flushes its folder, and only then removes its identity. When the flush fails the identity stays: an
 * identity without a note is ignored, while a note that comes back without its identity would get a new time and its
 * audit line would be written twice. Returns false when the removal of the note is not confirmed on disk.
 */
function dropNote(): boolean {
  rmSync(pendingPath(), { force: true });
  try {
    syncFolder(dirname(pendingPath()));
  } catch {
    return false; // the removal of the note is not confirmed: keep the identity
  }
  rmSync(idPath(), { force: true });
  return true;
}

/**
 * Makes good an install that stopped after config.yaml changed and before its audit line was written: when the module of
 * the note is listed, the line is written now, once; a note of an install that never changed the file is dropped. Only
 * inside withAuthLock. Throws when the audit line cannot be written, and the note stays. Returns what to tell the owner.
 */
function recoverInstallLocked(o: PluginsCliOptions, path: string): string | undefined {
  const note = readJsonFile(pendingPath(), PendingSchema, null);
  if (!note) {
    // a kept identity means an earlier removal of the note may not be on disk yet: confirm it before the identity can be
    // replaced. Throws when that fails, so the next install stops.
    if (existsSync(idPath())) syncFolder(dirname(pendingPath()));
    return undefined;
  }
  let listed: boolean;
  try {
    listed = parseConfigText(readConfigText(path), path).plugins.some((p) => p.module === note.module);
  } catch {
    return undefined; // the file cannot be read now: the note stays for a later try
  }
  let appended = false;
  if (listed) {
    const id = readJsonFile(idPath(), IdSchema, null);
    let time = id && id.module === note.module ? id.time : undefined;
    if (!time) {
      // a note of an older CLI has no identity: it gets one now, on disk, before anything is appended
      time = freshTimeLocked();
      writeNoteDurably(idPath(), { module: note.module, time });
    }
    // appended only when the line is missing; either way it is flushed before the note goes (a line that is there may
    // never have reached the disk, and the note is the only proof it is still owed)
    if (!installRecordedLocked(time)) {
      appended = true;
      const audit = (o.prepareAudit ?? prepareAuditLocked)("cli", { action: "settings-change", result: "ok", target: "config.yaml", detail: `plugins: added ${pluginLabel(note.module)}` }, time);
      try {
        audit.write();
      } finally {
        audit.close();
      }
    }
    flushFile(auditPath());
  }
  // an unconfirmed removal stops here, before the caller can replace the kept identity; the note comes back at worst, and
  // then its line is found in the log and not written again
  if (!dropNote()) throw new Error("the removal of the install note is not confirmed on disk");
  return appended ? `recorded the earlier install of ${pluginLabel(note.module)} in the audit log` : undefined;
}

async function install(args: string[], o: PluginsCliOptions, io: UserIo): Promise<number> {
  const { out, err } = say(io);
  const path = o.configPath ?? CONFIG_PATH();
  const module = args[0];
  if (args.length !== 1 || module === undefined) {
    err(PLUGINS_USAGE);
    return 1;
  }
  const bad = pluginModuleProblem(module);
  if (bad) {
    err(`error: plugin "${module}" ${bad}`);
    return 1;
  }
  try {
    const recorded = withAuthLock(() => recoverInstallLocked(o, path));
    if (recorded) out(recorded);
  } catch {
    err("error: an earlier install could not be recorded in the audit log yet; check the audit log and the disk, then try again");
    return 1;
  }
  try {
    pluginInstallText(readConfigText(path), module, path);
  } catch (e) {
    err(`error: ${installProblem(e)}`);
    return 1;
  }
  const home = o.home ?? process.env.FACTORY_HOME ?? factoryHome();
  let file: string;
  try {
    file = (o.resolve ?? resolvePluginModule)(module);
    // an absolute path is returned as it is: it must be a file now, or the next start would refuse it
    if (!statSync(file).isFile()) throw new Error("not a file");
  } catch {
    err(`error: plugin "${module}" cannot be found: install the package where the Foundry runs first`);
    return 1;
  }
  const inside = pluginBlockedDirs(o.runsDir, home, o.repo).map(real).some((b) => insideFolder(real(file), b));
  if (inside) {
    err(`error: plugin "${module}" is inside a folder where runs write: install it outside`);
    return 1;
  }
  out(PLUGIN_TRUST_WARNING);
  if (!o.yes) {
    if (!io.isTTY) {
      err(`error: nothing was changed: ${pluginLabel(module)} was not added. Add --yes to do it without a question.`);
      return 1;
    }
    let answer: string;
    try {
      answer = (await io.ask("Type yes to add it: ")).trim().toLowerCase();
    } catch {
      err("nothing was changed");
      return 1;
    }
    if (answer !== "yes" && answer !== "y") {
      err("nothing was changed");
      return 1;
    }
  }
  return withAuthLock(() => {
    // an earlier install that stopped is made good inside this same lock hold, before the next note is written: no other
    // install can leave a note between the two steps, and none is overwritten here
    try {
      const recorded = recoverInstallLocked(o, path);
      if (recorded) out(recorded);
    } catch {
      err("error: an earlier install could not be recorded in the audit log yet; check the audit log and the disk, then try again");
      return 1;
    }
    let next: string;
    try {
      next = pluginInstallText(readConfigText(path), module, path);
    } catch (e) {
      err(`error: ${installProblem(e)}`);
      return 1;
    }
    let audit: PreparedAudit;
    let time: string;
    try {
      time = freshTimeLocked();
      audit = (o.prepareAudit ?? prepareAuditLocked)("cli", { action: "settings-change", result: "ok", target: "config.yaml", detail: `plugins: added ${pluginLabel(module)}` }, time);
    } catch {
      err("error: the audit log cannot be written, so nothing was changed");
      return 1;
    }
    try {
      // the intent is on disk before config.yaml changes: a stop between the two writes is made good by the next install
      try {
        writeNoteDurably(idPath(), { module, time }); // first: a note without it is an old-format note
        writeNoteDurably(pendingPath(), { module });
      } catch {
        dropNote();
        err("error: the install note cannot be written, so nothing was changed");
        return 1;
      }
      let durable: boolean;
      try {
        durable = (o.writeConfig ?? writeConfigFile)(path, next);
      } catch {
        dropNote();
        err("error: config.yaml could not be written; the file is unchanged");
        return 1;
      }
      try {
        audit.write();
        flushFile(auditPath()); // on disk before the note goes: the note is the only proof the line is still owed
      } catch {
        err(`plugin added, audit write failed: ${pluginLabel(module)} is in config.yaml but the audit log has no line for it; run the same install command again to record it`);
        if (!durable) err(`warning: ${CONFIG_NOT_DURABLE}`);
        return 1;
      }
      dropNote();
      out(`added ${pluginLabel(module)} to config.yaml; restart the server to load it (check it first: scf plugins check)`);
      if (!durable) err(`warning: ${CONFIG_NOT_DURABLE}`);
      return 0;
    } finally {
      audit.close();
    }
  });
}

async function check(o: PluginsCliOptions, io: UserIo): Promise<number> {
  const { out, err } = say(io);
  const path = o.configPath ?? CONFIG_PATH();
  let config: Config;
  try {
    config = loadConfig(path);
  } catch (e) {
    err(`error: ${configProblem(e)}`);
    return 1;
  }
  if (!config.plugins.length) {
    out(o.json ? JSON.stringify(pluginsView(emptyRegistry(), []), null, 2) : "no plugins in config.yaml");
    return 0;
  }
  const home = o.home ?? process.env.FACTORY_HOME ?? factoryHome();
  // The plugins load in a child process: one that blocks its loop or ends the process cannot hang or end this command, and
  // what plugins print goes to stderr, so stdout holds only the table or the JSON.
  const deadlineMs = o.checkDeadlineMs ?? checkDeadlineMs(config.plugins.length);
  const result = await runCheckChild(
    { entries: config.plugins, blockedDirs: pluginBlockedDirs(o.runsDir, home, o.repo), pluginSettings: config.plugin_settings },
    { ...(o.checkScript ? { script: o.checkScript } : {}), deadlineMs, output: err },
  );
  switch (result.kind) {
    case "view":
      out(o.json ? JSON.stringify(result.view, null, 2) : pluginsText(result.view));
      return result.view.problems.length ? 1 : 0;
    case "error":
      err(`error: ${result.reason}`);
      return 1;
    case "late":
      err(`error: the plugins did not finish loading within ${result.ms < 10_000 ? (result.ms / 1000).toFixed(1) : Math.round(result.ms / 1000)} s; a plugin may be stuck, so the check was stopped`);
      return 1;
    case "stopped":
      err(`error: the plugin check stopped before it finished (${result.signal ? `signal ${result.signal}` : `exit code ${result.code ?? "unknown"}`})`);
      return 1;
    case "missing":
      err("error: the plugin check needs the built Foundry (npm run build)");
      return 1;
  }
}

/** `scf plugins install <module> [--yes]` and `scf plugins check`: they work on the files of this computer. Returns the exit code. */
export async function pluginsCommand(args: string[], o: PluginsCliOptions, io: UserIo): Promise<number> {
  const [action, ...rest] = args;
  if (action === "install") return install(rest, o, io);
  if (action === "check" && rest.length === 0) return check(o, io);
  say(io).err(PLUGINS_USAGE);
  return 1;
}
