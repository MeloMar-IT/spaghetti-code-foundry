import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, resolve as resolvePath, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import { factoryHome } from "../flow/load.js";
import { disposeIdentity, identityProblems, supplyIdentity, type IdentityProvider } from "../auth/identity.js";
import { disposeDirectory, supplyDirectory, type Directory } from "../auth/directory.js";
import { disposeAccessDecider, readAccessDecider, supplyAccessDecider, type AccessDecider } from "../auth/access-decider.js";
import { disposeCodePlatforms, readCodePlatform, supplyCodePlatform, type CodePlatform } from "../code-platforms/contract.js";
import { disposeWorkSources, readWorkSource, supplyWorkSource, type WorkSource } from "../work-sources/contract.js";
import { disposeNoticeChannels, readNoticeChannel, supplyNoticeChannel, type NoticeChannel } from "../notice-channels/contract.js";
import { disposePluginConnectors, readPluginConnector, supplyPluginConnector, type PluginConnector } from "../connectors/plugin-contract.js";
import { disposeAlertSources, readAlertSource, supplyAlertSource, type AlertSource } from "../alert-sources/contract.js";
import { disposeFaultSources, readFaultSource, supplyFaultSource, type FaultSource } from "../fault-sources/contract.js";
import { auditSinkProblems, disposeAuditSinks, readAuditSink, supplyAuditSink, type AuditSink } from "../audit-sinks/contract.js";
import { disposeUsage, subscribeUsage } from "../usage/hub.js";
import type { UsageHandler } from "../usage/schema.js";
import { disposeWorkspaces, supplyWorkspaces, suppliedWorkspaces, type WorkspaceStore } from "../workspaces/list.js";
import { checkSecretName, pluginSecret } from "./secrets.js";
import { apiVersionProblem, pluginKindProblem } from "./api-version.js";
import { disposePluginHosts, pluginHostLookup, readPluginNeeds, supplyPluginHosts, type PluginNeeds } from "./needs.js";
import { disposeOutsideGates, readOutsideGate, supplyOutsideGate, type OutsideGate } from "./outside-gates.js";
import { CHECK_POINTS, MAX_CHECKS, disposeChecks, registerPluginCheck, type CheckPoint, type PluginCheck } from "./checks.js";
import { checkUiSpec, pluginUiName, registrationsOf, settingsValues, type PluginUiEntry, type PluginUiHandle } from "./ui.js";

/** The version of the plugin API: what `register(api)` gets as `api.version`. */
export const PLUGIN_API_VERSION = "0.18";
export const REGISTER_TIMEOUT_MS = 30_000;
export { MAX_PLUGINS } from "./rules.js";
export const MAX_USAGE_HANDLERS = 10;
let ownerSeq = 0;

export interface PluginEntry {
  module: string;
  options: Record<string, unknown>;
}
/** What register(api) gets. Later parts of #779 add one method per extension point. */
export interface PluginApi {
  readonly version: string;
  /** The options of config.yaml; with `needs.settings` declared, only those keys (the others are listed as problems). */
  readonly options: Readonly<Record<string, unknown>>;
  /** Adds pages, menu items and a settings section to the web interface. Once, and only while register(api) runs. */
  readonly ui: (spec: unknown) => PluginUiHandle;
  /**
   * Gets every usage event (a frozen copy), later and never inside the run. At most 10 handlers per plugin, and only while
   * register(api) runs. A handler that throws or takes longer than 5 s is reported in the problem list.
   */
  readonly onUsage: (handler: UsageHandler) => void;
  /**
   * Supplies the workspaces (#816): `store.list()` returns the whole list at once (not a promise); it replaces `workspaces` in
   * config.yaml. One plugin only, once, and only while register(api) runs.
   */
  readonly workspaces: (store: WorkspaceStore) => void;
  /**
   * Adds a check before a run (`run.before`) or before each step (`step.before`) (#786). The check answers allow, warn or stop
   * with a reason. At most 10 per plugin, and only while register(api) runs. Detect it with `typeof api.check === "function"`.
   */
  readonly check: (point: CheckPoint, fn: PluginCheck) => void;
  /**
   * Supplies the identity provider (#833): `provider.resolve(request, signal)` says who is signing in (sign-in, role and workspace
   * come from your own account system). One provider for the whole install, once, and only while register(api) runs; a second
   * call, a call after register ended, or a provider without resolve() stops the start. Detect it with `typeof api.identityProvider === "function"`.
   * This is the access-system contract; test a provider with `identityProviderContract()`.
   * An optional `redirect(step, request, signal)` (#1706) lets a provider that signs in at another site (OIDC) answer a redirect:
   * `step` is "start" (GET /api/identity/start), "callback" (GET /api/identity/callback) or "logout" (DELETE /api/session). It returns
   * `{ location, cookies? }`; the cookies are named `scf_idp_<name>`, and the core sets them HttpOnly, SameSite=Lax. A throw gives a fixed 503.
   * An optional `finish(request, form, signal)` (#2055) takes the sign-in answer that the provider's site posts as a form to
   * POST /api/identity/finish (no session; the provider must verify the answer itself). It returns `{ location, cookies? }` with a
   * location that is a path on this server, and runs under the same limits as `redirect`.
   */
  readonly identityProvider: (provider: IdentityProvider) => void;
  /**
   * Supplies the directory (#1708): `signIn({ username, password }, signal)` checks a password and gives the groups of the person,
   * `lookup(id, signal)` reads them again. Once per install, and only while register(api) runs. The directory is tried after a
   * failed local password check; groups decide the access only through `identity.group_roles` rows (no rows, no access). It is not
   * used while an identity provider is active. Detect it with `typeof api.directory === "function"`.
   */
  readonly directory: (directory: Directory) => void;
  /**
   * Supplies the access decider (#1710): `decider.decide(question, signal)` says whether an account may use a permission at a
   * place (a connector to your RBAC or policy system). It is asked for each API call after the Foundry's own checks, and answers
   * `{ decision: "allow" | "deny" }`. A deny, an error, a timeout (5 s) or an answer that is not valid refuses the call. One decider
   * for the whole install, once, and only while register(api) runs; a second call, a call after register ended, or a decider
   * without decide() stops the start. Detect it with `typeof api.accessDecider === "function"`.
   */
  readonly accessDecider: (decider: AccessDecider) => void;
  /**
   * Supplies a work source (#1767): a named source of work items with seven functions (listOpen, read, postComment, editComment,
   * addStatus, removeStatus, isClosed). Once per plugin, and only while register(api) runs; an invalid source stops the start. A
   * second plugin with the same name is reported in the problem list. No watcher uses a plugin source yet. Detect it with
   * `typeof api.workSource === "function"`. Plugin API 0.18 adds the optional create/edit/close/reopen of a source (#2201).
   */
  readonly workSource: (source: WorkSource) => void;
  /**
   * Supplies a code platform (#1873): a named platform with six functions (openChange, updateChange, mergeChange, checks, reviews,
   * comment). Once per plugin, and only while register(api) runs; an invalid platform stops the start, and so does the name
   * `github` (the built-in platform). A second plugin with the same name is reported in the problem list. The repository broker opens
   * pull requests through it for a repository whose `code_platform.repositories` entry names it (#1875). Detect it with `typeof api.codePlatform === "function"`.
   * A platform may also give the optional `releases` group of eleven functions (#2203), all or none.
   */
  readonly codePlatform: (platform: CodePlatform) => void;
  /**
   * Reads one stored `token` credential by name (saved on the Credentials page): the one of the oldest active admin that has it.
   * Only a name declared in `needs.secrets` works; any other name throws and is listed once as a plugin problem. Undefined when there is none. Read it again for each use, so a deleted token is not used. Keep the value and anything made
   * from it (a header) out of logs and errors. Works during and after register(api), not after the plugins are disposed.
   * Detect it with `typeof api.secret === "function"`.
   */
  readonly secret: (name: string) => string | undefined;
  /**
   * Supplies a notice channel (#1773): `channel.send(notice, signal)` gets the same notices as Slack (a frozen copy with a title,
   * a message and an optional http(s) link) and answers true or false. Once per plugin, and only while register(api) runs; an
   * invalid channel stops the start. A name another plugin holds is reported in the problem list. Detect it with
   * `typeof api.noticeChannel === "function"`.
   */
  readonly noticeChannel: (channel: NoticeChannel) => void;
  /**
   * Supplies an outside gate (#1772): a named system (a scanner, a change board) that answers check results or an approval for an
   * `approval` step with `outside:`. `gate.ask(request, signal)` answers pending, passed or refused. Once per plugin, and only while
   * register(api) runs; an invalid gate stops the start. A second plugin with the same name is reported in the problem list. A
   * gate fails closed: the run stops when it cannot be asked. `ask()` is called at once and then every `every_sec`, so it must be
   * safe to repeat; stop when the signal aborts (deadline or run cancel). Detect it with `typeof api.outsideGate === "function"`.
   */
  readonly outsideGate: (gate: OutsideGate) => void;
  /**
   * Supplies an alert source (#1774): `source.poll(signal)` answers the alerts that fire now (at most 20, each with a key, a title
   * and a text). The Foundry polls it every minute and sends each new key once through the channels of its own alerts. Once per
   * plugin, and only while register(api) runs; an invalid source stops the start. A second plugin with the same name is reported
   * in the problem list. Detect it with `typeof api.alertSource === "function"`.
   */
  readonly alertSource: (source: AlertSource) => void;
  /**
   * Supplies a fault source (#1801): `source.webhook(request, signal)` gets one signed webhook of a repository (a frozen request with
   * the headers, a copy of the raw body, the stored signing secret and the repository's settings), checks the vendor's own signature
   * itself, and answers `refused`, `ignored`, `invalid`, `settings` or one `fault` report. The Foundry stores each report as a
   * product fault. Once per plugin, and only while register(api) runs; an invalid source stops the start. A second plugin with the
   * same name is reported in the problem list. Detect it with `typeof api.faultSource === "function"`.
   * Plugin API 0.17 adds the optional `source.poll(request, signal)` (#2038): a repository whose `fault_source` sets `poll_minutes` is
   * asked for new faults on that interval, with the stored `credential` token, and answers `refused`, `settings` or `reports`.
   */
  readonly faultSource: (source: FaultSource) => void;
  /**
   * Supplies a read-only connector (#1941): `server.name` must equal the `id` of a connector in config.yaml whose transport is
   * `{ type: plugin, plugin: <label> }`, and every tool has `access: "read"`. Once per plugin, and only while register(api) runs;
   * a second call, a late call, an invalid connector or a tool that is not read-only stops the start. A second plugin with the same
   * name is reported in the problem list. Steps cannot reach it yet. Detect it with `typeof api.connector === "function"`.
   */
  readonly connector: (server: PluginConnector) => void;
  /**
   * Supplies an audit sink (#1713): `sink.send(lines, signal)` gets each line of audit.jsonl after it is written, by the server or
   * a command, as the exact JSON text, in file order, in batches, and answers true (delivered) or false; it may answer "refused" (a wrong token or address) only when its third argument lists it. A slow sink never delays an
   * audit write: lines wait in audit.jsonl and are retried, also after a restart, so a line can come twice; lines that the clean-up
   * removes first are counted and reported. Only the running server sends. Once per plugin, and only while register(api) runs; an
   * invalid sink stops the start. Detect it with `typeof api.auditSink === "function"`.
   */
  readonly auditSink: (sink: AuditSink) => void;
}
export interface Registration {
  point: string;
  name: string;
}
export interface LoadedPlugin {
  label: string;
  module: string;
  version: string;
  /** The kind the plugin declared (`export const kind`); missing when it declared none. */
  kind?: string;
  /** The plugin API version the plugin declared (`export const apiVersion`); missing when it declared none. */
  needsApi?: string;
  /** What the plugin declared (`export const needs`); missing when it declared none. Names and hosts only. */
  needs?: PluginNeeds;
  registered: Registration[];
}
export interface PluginProblem {
  plugin: string;
  reason: string;
}
export interface PluginRegistry {
  readonly entries: readonly PluginEntry[];
  readonly plugins: readonly LoadedPlugin[];
  readonly problems: PluginProblem[];
  /** What plugins registered with `api.ui()`. */
  readonly ui: readonly PluginUiEntry[];
  /** Removes what the plugins subscribed to (usage handlers). The server calls it when it closes or fails to start. */
  dispose?: () => void;
}

/** A plugin that cannot be loaded. The message always names the plugin's `module`. */
export class PluginLoadError extends Error {
  constructor(readonly module: string, reason: string) {
    super(`plugin "${module}" ${reason}`);
    this.name = "PluginLoadError";
  }
}

import { pluginModuleProblem } from "./rules.js";
export { pluginModuleProblem };

/** The short name shown for a plugin: the package name, or the file name of an absolute path. */
export function pluginLabel(spec: string): string {
  return isAbsolute(spec) ? basename(spec) : spec;
}

/** Whether `file` is `folder` or inside it. Both are real paths already. */
export function insideFolder(file: string, folder: string): boolean {
  return file === folder || file.startsWith(folder.endsWith(sep) ? folder : folder + sep);
}

export function emptyRegistry(): PluginRegistry {
  return { entries: [], plugins: [], problems: [], ui: [] };
}

export interface LoadDeps {
  /** Folders a plugin must not live in: the runs folders and the repositories the Foundry works on. */
  blockedDirs: string[];
  resolve?: (spec: string) => string;
  importModule?: (url: string) => Promise<Record<string, unknown>>;
  timeoutMs?: number;
  log?: (m: string) => void;
  /** The `plugin_settings` of config.yaml as it is now (for `handle.settings()`). */
  pluginSettings?: () => Record<string, unknown> | undefined;
  /** The lookup behind `api.secret` (a test can replace it). */
  secret?: (name: string) => string | undefined;
  /** Ends the process when a plugin blocks the event loop in import or register(api) (see stall-guard.ts). */
  guard?: { arm(text: string, ms: number): void; disarm(): void };
}

const firstLine = (e: unknown, max = 300) => String((e as Error)?.message ?? e).split("\n")[0]!.slice(0, max);

/** A declaration of a plugin module: the named export first, then the default export's. */
function declared(mod: Record<string, unknown>, def: Record<string, unknown> | undefined, key: string): unknown {
  return mod[key] !== undefined ? mod[key] : def?.[key];
}

/** Folders a plugin may not read: the runs folders and the workspace folders, of the runs folder and of the data folder (#824). */
export function pluginBlockedDirs(runsDir: string, home: string, repo: string): string[] {
  return [runsDir, join(home, "runs"), join(dirname(runsDir), "workspaces"), join(home, "workspaces"), repo];
}

/** The file a plugin module name stands for, found the way the Foundry itself finds modules. Throws when there is none. */
export function resolvePluginModule(spec: string): string {
  if (isAbsolute(spec)) return spec;
  try {
    return fileURLToPath(import.meta.resolve(spec));
  } catch {
    return createRequire(import.meta.url).resolve(spec);
  }
}

const real = (p: string): string => {
  try {
    return realpathSync.native(p);
  } catch {
    return resolvePath(p);
  }
};

/**
 * Runs `work` and fails with a PluginLoadError when it does not settle in time. The timer is referenced on purpose: a
 * pending promise alone does not keep Node alive, and the start would end silently. It is cleared on every path.
 */
async function withDeadline<T>(spec: string, what: string, ms: number, work: () => T | PromiseLike<T>, guard?: LoadDeps["guard"]): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = ms < 1000 ? `${ms} ms` : `${Math.round(ms / 1000)} s`;
  try {
    // a plugin that blocks this event loop cannot be timed out here: the guard (another thread) ends the process instead
    guard?.arm(`plugin "${spec}" ${what} did not finish within ${limit} and blocks the Foundry; the process is stopped`, ms);
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new PluginLoadError(spec, `${what} did not finish within ${limit}`)), ms);
    });
    return await Promise.race([Promise.resolve().then(work), deadline]);
  } finally {
    clearTimeout(timer);
    guard?.disarm();
  }
}

/** The version of a plugin: its exported `version` (or the default export's), else the nearest package.json above the file, else "unknown". */
function versionOf(mod: Record<string, unknown>, def: Record<string, unknown> | undefined, file: string): string {
  const own = [mod.version, def?.version].find((v) => typeof v === "string" && v);
  if (typeof own === "string") return own.slice(0, 100);
  let dir = dirname(file);
  for (;;) {
    const pj = join(dir, "package.json");
    if (existsSync(pj)) {
      try {
        const v = (JSON.parse(readFileSync(pj, "utf8")) as { version?: unknown }).version;
        if (typeof v === "string" && v) return v.slice(0, 100);
      } catch {
        /* an unreadable package.json: keep looking */
      }
    }
    const up = dirname(dir);
    if (up === dir) return "unknown";
    dir = up;
  }
}

/** Loads the plugins once, in order. The first one that fails throws a PluginLoadError and the rest are not loaded. */
export async function loadPlugins(entries: readonly PluginEntry[], deps: LoadDeps): Promise<PluginRegistry> {
  if (!entries.length) return emptyRegistry();
  const owner = `plugins-${++ownerSeq}`;
  const life = { disposed: false };
  try {
    return await loadAll(entries, deps, owner, [], life);
  } catch (e) {
    // what the plugins before the failing one subscribed to must not outlive the failed start
    disposeUsage(owner);
    disposeWorkspaces(owner);
    disposeChecks(owner);
    disposeIdentity(owner);
    disposeDirectory(owner);
    disposeAccessDecider(owner);
    disposeWorkSources(owner);
    disposeCodePlatforms(owner);
    disposeNoticeChannels(owner);
    disposeAlertSources(owner);
    disposeFaultSources(owner);
    disposePluginConnectors(owner);
    disposeAuditSinks(owner);
    disposePluginHosts(owner);
    disposeOutsideGates(owner);
    life.disposed = true;
    throw e;
  }
}

async function loadAll(entries: readonly PluginEntry[], deps: LoadDeps, owner: string, problems: PluginProblem[], life: { disposed: boolean }): Promise<PluginRegistry> {
  const resolveSpec = deps.resolve ?? resolvePluginModule;
  const importModule = deps.importModule ?? ((u: string) => import(u) as Promise<Record<string, unknown>>);
  const timeoutMs = deps.timeoutMs ?? REGISTER_TIMEOUT_MS;
  const blocked = deps.blockedDirs.map(real);
  const plugins: LoadedPlugin[] = [];
  const uiEntries: PluginUiEntry[] = [];
  // A wrong identityProvider(), accessDecider() or connector() call is recorded here and stops the start, also when the plugin catches the error it got.
  let fatal: { spec: string; reason: string } | undefined;
  let finished = false;
  const failStart = (spec: string, reason: string): string => {
    fatal ??= { spec, reason };
    return reason;
  };
  for (const entry of entries) {
    const spec = entry.module;
    const bad = pluginModuleProblem(spec);
    if (bad) throw new PluginLoadError(spec, bad);
    let file: string;
    try {
      file = resolveSpec(spec);
    } catch (e) {
      throw new PluginLoadError(spec, `cannot be found (${firstLine(e)})`);
    }
    const path = real(file);
    const dir = blocked.find((b) => insideFolder(path, b));
    if (dir) throw new PluginLoadError(spec, "is inside a folder where runs write: install it outside");
    let mod: Record<string, unknown>;
    try {
      mod = await withDeadline(spec, "import", timeoutMs, () => importModule(pathToFileURL(path).href), deps.guard);
    } catch (e) {
      if (e instanceof PluginLoadError) throw e;
      throw new PluginLoadError(spec, `could not be imported: ${firstLine(e)}`);
    }
    const def = mod?.default as Record<string, unknown> | undefined;
    const register = typeof mod?.register === "function" ? mod.register : typeof def?.register === "function" ? def.register : undefined;
    if (!register) throw new PluginLoadError(spec, "does not export a function register(api)");
    const needsApi = declared(mod, def, "apiVersion");
    const kind = declared(mod, def, "kind");
    const wrong = apiVersionProblem(needsApi, PLUGIN_API_VERSION) ?? pluginKindProblem(kind);
    if (wrong) throw new PluginLoadError(spec, wrong);
    const label = pluginLabel(spec);
    const read = readPluginNeeds(declared(mod, def, "needs"), entry.options);
    if ("problem" in read) throw new PluginLoadError(spec, `has needs that are not valid: ${read.problem}`);
    const needs = read.needs;
    // with `needs.settings` the plugin gets only those options; each other key is one problem (the key only, never a value)
    const given: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(structuredClone(entry.options))) {
      if (!needs?.settings || needs.settings.includes(k)) given[k] = v;
      else {
        const shown = /^[A-Za-z_]{1,40}$/.test(k) ? `"${k}"` : "(invalid name)";
        problems.push({ plugin: label, reason: `option ${shown} is not declared in needs.settings; it is not given to the plugin` });
      }
    }
    const refused = new Set<string>(); // the refusals of api.secret already listed for this plugin
    let ui: PluginUiEntry | undefined;
    let open = true;
    const usage: Registration[] = [];
    let suppliesWorkspaces = false;
    let checkCount = 0;
    let suppliesIdentity = false;
    let suppliesDirectory = false;
    let suppliesAccessDecider = false;
    let suppliesWorkSource = false;
    let suppliesCodePlatform = false;
    let suppliesNoticeChannel = false;
    let suppliesGate = false;
    let suppliesAlertSource = false;
    let suppliesFaultSource = false;
    let suppliesConnector = false;
    let suppliesAuditSink = false;
    let usageCount = 0; // counted apart from `usage`: other registrations must not use up the handler allowance
    const api: PluginApi = Object.freeze({
      version: PLUGIN_API_VERSION,
      options: Object.freeze(given),
      ui: (given: unknown): PluginUiHandle => {
        if (!open) throw new Error("ui(spec) can only be called while register(api) runs");
        if (ui) throw new Error("ui(spec) can only be called once");
        const name = pluginUiName(label);
        if (uiEntries.some((x) => x.name === name)) throw new Error(`ui(spec): the web address name "${name}" is already used by another plugin`);
        const mine = checkUiSpec(given, { label, name, blocked });
        ui = mine;
        return Object.freeze({ name, settings: () => settingsValues(mine, deps.pluginSettings?.()?.[name]) });
      },
      onUsage: (handler: UsageHandler): void => {
        if (!open) throw new Error("onUsage(handler) can only be called while register(api) runs");
        if (typeof handler !== "function") throw new TypeError("onUsage(handler): the handler must be a function");
        if (usageCount >= MAX_USAGE_HANDLERS) throw new Error(`onUsage(handler): at most ${MAX_USAGE_HANDLERS} handlers per plugin`);
        usageCount++;
        subscribeUsage({
          owner,
          plugin: label,
          handler,
          report: (reason) => {
            problems.push({ plugin: label, reason });
            deps.log?.(`plugin ${label}: ${reason}`);
          },
        });
        usage.push({ point: "usage", name: "onUsage" });
      },
      check: (point: CheckPoint, fn: PluginCheck): void => {
        if (!open) throw new Error("check(point, fn) can only be called while register(api) runs");
        if (!(CHECK_POINTS as readonly string[]).includes(point)) throw new Error(`check(point, fn): the point must be one of ${CHECK_POINTS.join(", ")}`);
        if (typeof fn !== "function") throw new TypeError("check(point, fn): the check must be a function");
        if (checkCount >= MAX_CHECKS) throw new Error(`check(point, fn): at most ${MAX_CHECKS} checks per plugin`);
        checkCount++;
        registerPluginCheck({
          owner,
          plugin: label,
          point,
          fn,
          report: (reason) => {
            problems.push({ plugin: label, reason });
            deps.log?.(`plugin ${label}: ${reason}`);
          },
        });
        usage.push({ point: "check", name: point });
      },
      workspaces: (store: WorkspaceStore): void => {
        if (!open) throw new Error("workspaces(store) can only be called while register(api) runs");
        if (!store || typeof store !== "object" || typeof store.list !== "function") throw new TypeError("workspaces(store): the store needs a list() function");
        if (suppliesWorkspaces) throw new Error("workspaces(store) can only be called once");
        suppliesWorkspaces = true;
        const r = supplyWorkspaces({
          owner,
          plugin: label,
          store,
          report: (reason) => {
            problems.push({ plugin: label, reason });
            deps.log?.(`plugin ${label}: ${reason}`);
          },
        });
        if (r !== "ok") {
          problems.push({ plugin: label, reason: `workspaces(store): plugin "${r.taken}" supplies the workspaces already; this list is not used` });
          return;
        }
        usage.push({ point: "workspaces", name: "workspaces" });
      },
      identityProvider: (provider: IdentityProvider): void => {
        if (!open) {
          if (finished) {
            const reason = "identityProvider(provider) was called after register(api) ended; it is not used";
            problems.push({ plugin: label, reason });
            deps.log?.(`plugin ${label}: ${reason}`);
          } else {
            failStart(spec, "called identityProvider(provider) after register(api) ended");
          }
          return; // no throw: the error must not land in another plugin's register() or a timer
        }
        if (!provider || typeof provider !== "object" || typeof provider.resolve !== "function") {
          throw new TypeError(failStart(spec, "identityProvider(provider): the provider needs a resolve() function"));
        }
        if (provider.redirect !== undefined && typeof provider.redirect !== "function") {
          throw new TypeError(failStart(spec, "identityProvider(provider): redirect must be a function"));
        }
        if (provider.finish !== undefined && typeof provider.finish !== "function") {
          throw new TypeError(failStart(spec, "identityProvider(provider): finish must be a function"));
        }
        if (suppliesIdentity) throw new Error(failStart(spec, "identityProvider(provider) can only be called once"));
        const r = supplyIdentity({
          owner,
          plugin: label,
          provider,
          // the problem list reads identityProblems() live; a reason that cleared and came back is logged again
          report: (reason) => {
            deps.log?.(`plugin ${label}: ${reason}`);
          },
        });
        if (r !== "ok") throw new Error(failStart(spec, `identityProvider(provider): plugin "${r.taken}" is the identity provider already`));
        suppliesIdentity = true;
        usage.push({ point: "identity", name: "identityProvider" });
      },
      directory: (directory: Directory): void => {
        if (!open) throw new Error("directory(directory) can only be called while register(api) runs");
        if (!directory || typeof directory !== "object" || typeof directory.signIn !== "function" || typeof directory.lookup !== "function") {
          throw new TypeError("directory(directory): the directory needs signIn() and lookup() functions");
        }
        if (suppliesDirectory) throw new Error("directory(directory) can only be called once");
        const r = supplyDirectory({
          owner,
          plugin: label,
          directory: Object.freeze({ signIn: directory.signIn.bind(directory), lookup: directory.lookup.bind(directory) }),
          report: (reason) => {
            problems.push({ plugin: label, reason });
            deps.log?.(`plugin ${label}: ${reason}`);
          },
        });
        if (r !== "ok") {
          problems.push({ plugin: label, reason: `directory(directory): plugin "${r.taken}" is the directory already; this one is not used` });
          return;
        }
        suppliesDirectory = true;
        usage.push({ point: "directory", name: "directory" });
      },
      accessDecider: (decider: AccessDecider): void => {
        if (!open) {
          if (finished) {
            const reason = "accessDecider(decider) was called after register(api) ended; it is not used";
            problems.push({ plugin: label, reason });
            deps.log?.(`plugin ${label}: ${reason}`);
          } else {
            failStart(spec, "called accessDecider(decider) after register(api) ended");
          }
          return; // no throw: the error must not land in another plugin's register() or a timer
        }
        // the decider is read once; the copy is what is supplied, so a later getter change has no effect
        const read = readAccessDecider(decider);
        if ("problem" in read) throw new TypeError(failStart(spec, read.problem));
        if (suppliesAccessDecider) throw new Error(failStart(spec, "accessDecider(decider) can only be called once"));
        const r = supplyAccessDecider({
          owner,
          plugin: label,
          decider: read.decider,
          report: (reason) => {
            problems.push({ plugin: label, reason });
            deps.log?.(`plugin ${label}: ${reason}`);
          },
        });
        if (r !== "ok") throw new Error(failStart(spec, `accessDecider(decider): plugin "${r.taken}" is the access decider already`));
        suppliesAccessDecider = true;
        usage.push({ point: "access", name: "accessDecider" });
      },
      workSource: (source: WorkSource): void => {
        if (!open) throw new Error("workSource(source) can only be called while register(api) runs");
        if (suppliesWorkSource) throw new Error("workSource(source) can only be called once");
        // one copy: each part is read once, and the copy is what is checked, named and supplied
        const read = readWorkSource(source);
        if ("problem" in read) throw new TypeError(`workSource(source): ${read.problem}`);
        suppliesWorkSource = true;
        const copy = read.source;
        const name = copy.name;
        const r = supplyWorkSource({
          owner,
          plugin: label,
          source: copy,
          report: (reason) => {
            problems.push({ plugin: label, reason });
            deps.log?.(`plugin ${label}: ${reason}`);
          },
        });
        if (r !== "ok") {
          problems.push({ plugin: label, reason: `workSource(source): plugin "${r.taken}" supplies the work source "${name}" already; this one is not used` });
          return;
        }
        usage.push({ point: "work-source", name });
      },
      codePlatform: (platform: CodePlatform): void => {
        if (!open) throw new Error("codePlatform(platform) can only be called while register(api) runs");
        if (suppliesCodePlatform) throw new Error("codePlatform(platform) can only be called once");
        const read = readCodePlatform(platform);
        if ("problem" in read) throw new TypeError(`codePlatform(platform): ${read.problem}`);
        suppliesCodePlatform = true;
        const copy = read.platform;
        const name = copy.name;
        const r = supplyCodePlatform({
          owner,
          plugin: label,
          platform: copy,
          report: (reason) => {
            problems.push({ plugin: label, reason });
            deps.log?.(`plugin ${label}: ${reason}`);
          },
        });
        if (r !== "ok") {
          problems.push({ plugin: label, reason: `codePlatform(platform): plugin "${r.taken}" supplies the code platform "${name}" already; this one is not used` });
          return;
        }
        usage.push({ point: "code-platform", name });
      },
      secret: (name: string): string | undefined => {
        if (life.disposed) throw new Error("secret(name): the plugin is no longer loaded");
        // one problem per plugin and kind of refusal, in fixed words: neither the name nor a value is written down, even when
        // the plugin catches the error it gets
        const refuse = (reason: string): void => {
          if (refused.has(reason)) return;
          refused.add(reason);
          problems.push({ plugin: label, reason });
          deps.log?.(`plugin ${label}: ${reason}`);
        };
        let checked: string;
        try {
          checked = checkSecretName(name);
        } catch (e) {
          refuse("secret(name): asked for a name that is not a valid secret name");
          throw e;
        }
        if (!needs?.secrets.includes(checked)) {
          refuse("secret(name): asked for a secret it did not declare in needs.secrets");
          throw new Error("secret(name): this secret is not declared in needs.secrets");
        }
        return (deps.secret ?? pluginSecret)(checked);
      },
      noticeChannel: (channel: NoticeChannel): void => {
        if (!open) throw new Error("noticeChannel(channel) can only be called while register(api) runs");
        if (suppliesNoticeChannel) throw new Error("noticeChannel(channel) can only be called once");
        const read = readNoticeChannel(channel);
        if ("problem" in read) throw new TypeError(`noticeChannel(channel): ${read.problem}`);
        suppliesNoticeChannel = true;
        const name = read.channel.name;
        const r = supplyNoticeChannel({
          owner,
          plugin: label,
          channel: read.channel,
          report: (reason) => {
            problems.push({ plugin: label, reason });
            deps.log?.(`plugin ${label}: ${reason}`);
          },
        });
        if (r !== "ok") {
          problems.push({ plugin: label, reason: `noticeChannel(channel): plugin "${r.taken}" supplies the notice channel "${name}" already; this one is not used` });
          return;
        }
        usage.push({ point: "notice-channel", name });
      },
      outsideGate: (gate: OutsideGate): void => {
        if (!open) throw new Error("outsideGate(gate) can only be called while register(api) runs");
        if (suppliesGate) throw new Error("outsideGate(gate) can only be called once");
        const read = readOutsideGate(gate);
        if ("problem" in read) throw new TypeError(`outsideGate(gate): ${read.problem}`);
        suppliesGate = true;
        const name = read.gate.name;
        const report = (reason: string): void => {
          problems.push({ plugin: label, reason });
          deps.log?.(`plugin ${label}: ${reason}`);
        };
        const r = supplyOutsideGate({ owner, plugin: label, gate: read.gate, report });
        if (r !== "ok") {
          problems.push({ plugin: label, reason: `outsideGate(gate): plugin "${r.taken}" supplies the outside gate "${name}" already; this one is not used` });
          return;
        }
        usage.push({ point: "outside-gate", name });
      },
      alertSource: (source: AlertSource): void => {
        if (!open) throw new Error("alertSource(source) can only be called while register(api) runs");
        if (suppliesAlertSource) throw new Error("alertSource(source) can only be called once");
        // one copy: each part is read once, and the copy is what is checked, named and supplied
        const read = readAlertSource(source);
        if ("problem" in read) throw new TypeError(`alertSource(source): ${read.problem}`);
        suppliesAlertSource = true;
        const copy = read.source;
        const name = copy.name;
        const r = supplyAlertSource({
          owner,
          plugin: label,
          source: copy,
          report: (reason) => {
            problems.push({ plugin: label, reason });
            deps.log?.(`plugin ${label}: ${reason}`);
          },
        });
        if (r !== "ok") {
          problems.push({ plugin: label, reason: `alertSource(source): plugin "${r.taken}" supplies the alert source "${name}" already; this one is not used` });
          return;
        }
        usage.push({ point: "alert-source", name });
      },
      faultSource: (source: FaultSource): void => {
        if (!open) throw new Error("faultSource(source) can only be called while register(api) runs");
        if (suppliesFaultSource) throw new Error("faultSource(source) can only be called once");
        // one copy: each part is read once, and the copy is what is checked, named and supplied
        const read = readFaultSource(source);
        if ("problem" in read) throw new TypeError(`faultSource(source): ${read.problem}`);
        suppliesFaultSource = true;
        const copy = read.source;
        const name = copy.name;
        const r = supplyFaultSource({
          owner,
          plugin: label,
          source: copy,
          report: (reason) => {
            problems.push({ plugin: label, reason });
            deps.log?.(`plugin ${label}: ${reason}`);
          },
        });
        if (r !== "ok") {
          problems.push({ plugin: label, reason: `faultSource(source): plugin "${r.taken}" supplies the fault source "${name}" already; this one is not used` });
          return;
        }
        usage.push({ point: "fault-source", name });
      },
      connector: (server: PluginConnector): void => {
        if (!open) {
          if (finished) {
            const reason = "connector(server) was called after register(api) ended; it is not used";
            problems.push({ plugin: label, reason });
            deps.log?.(`plugin ${label}: ${reason}`);
          } else {
            failStart(spec, "called connector(server) after register(api) ended");
          }
          return; // no throw: the error must not land in another plugin's register() or a timer
        }
        // marked before anything of the plugin is read: a getter that calls connector() again is a second call
        if (suppliesConnector) throw new Error(failStart(spec, "connector(server) can only be called once"));
        suppliesConnector = true;
        // one copy: each part is read once, and the copy is what is checked, named and supplied
        const read = readPluginConnector(server);
        if ("problem" in read) throw new TypeError(failStart(spec, `connector(server): ${read.problem}`));
        const name = read.connector.name;
        const r = supplyPluginConnector({ owner, plugin: label, connector: read.connector });
        if (r !== "ok") {
          problems.push({ plugin: label, reason: `connector(server): plugin "${r.taken}" supplies the connector "${name}" already; this one is not used` });
          return;
        }
        usage.push({ point: "connector", name });
      },
      auditSink: (sink: AuditSink): void => {
        if (!open) throw new Error("auditSink(sink) can only be called while register(api) runs");
        if (suppliesAuditSink) throw new Error("auditSink(sink) can only be called once");
        const read = readAuditSink(sink);
        if ("problem" in read) throw new TypeError(`auditSink(sink): ${read.problem}`);
        suppliesAuditSink = true;
        const copy = read.sink;
        const name = copy.name;
        const r = supplyAuditSink({
          owner,
          plugin: label,
          sink: copy,
          log: (m) => deps.log?.(`plugin ${label}: ${m}`),
        });
        if (r !== "ok") {
          problems.push({ plugin: label, reason: `auditSink(sink): plugin "${r.taken}" supplies the audit sink "${name}" already; this one is not used` });
          return;
        }
        usage.push({ point: "audit-sink", name });
      },
    });
    let failed: PluginLoadError | undefined;
    try {
      await withDeadline(spec, "register(api)", timeoutMs, () => (register as (a: PluginApi) => unknown)(api), deps.guard);
    } catch (e) {
      failed = e instanceof PluginLoadError ? e : new PluginLoadError(spec, `register(api) failed: ${firstLine(e)}`);
    } finally {
      open = false;
    }
    if (fatal) throw new PluginLoadError(fatal.spec, fatal.reason);
    if (failed) throw failed;
    const loaded: LoadedPlugin = {
      label,
      module: spec,
      version: versionOf(mod, def, path),
      ...(typeof kind === "string" ? { kind } : {}),
      ...(typeof needsApi === "string" ? { needsApi } : {}),
      ...(needs ? { needs } : {}),
      registered: [...(ui ? registrationsOf(ui) : []), ...usage],
    };
    if (ui) uiEntries.push(ui);
    plugins.push(loaded);
    supplyPluginHosts(owner, label, needs?.hosts ?? []);
    if (suppliesWorkspaces) suppliedWorkspaces(); // a bad list shows in the problem list at start
    deps.log?.(`plugin ${loaded.label} ${loaded.version} loaded`);
  }
  if (fatal) throw new PluginLoadError(fatal.spec, fatal.reason);
  // a label is not a unique identity (two folders can hold one file name): flows cannot name a shared label
  for (const p of plugins) {
    if (pluginHostLookup(p.label).kind === "shared") {
      problems.push({ plugin: p.label, reason: `plugin file name "${p.label}" is shared with another plugin; flows cannot name either` });
    }
  }
  finished = true;
  return {
    entries: structuredClone(entries),
    plugins,
    problems,
    ui: uiEntries,
    dispose: () => {
      life.disposed = true;
      disposeUsage(owner);
      disposeWorkspaces(owner);
      disposeChecks(owner);
      disposeIdentity(owner);
      disposeDirectory(owner);
      disposeAccessDecider(owner);
      disposeWorkSources(owner);
      disposeCodePlatforms(owner);
      disposeNoticeChannels(owner);
      disposeAlertSources(owner);
      disposeFaultSources(owner);
      disposePluginConnectors(owner);
      disposeAuditSinks(owner);
      disposePluginHosts(owner);
      disposeOutsideGates(owner);
    },
  };
}

/** The plugins in config.yaml as it is on disk now; undefined when it cannot be read or is not valid. */
export function readFilePlugins(path = join(process.env.FACTORY_HOME ?? factoryHome(), "config.yaml")): PluginEntry[] | undefined {
  try {
    if (!existsSync(path)) return [];
    const doc = parse(readFileSync(path, "utf8")) as { plugins?: unknown } | null;
    const list = doc?.plugins;
    if (list === undefined || list === null) return [];
    if (!Array.isArray(list)) return undefined;
    const out: PluginEntry[] = [];
    for (const p of list) {
      if (typeof p !== "object" || p === null || typeof (p as PluginEntry).module !== "string") return undefined;
      const o = (p as { options?: unknown }).options;
      if (o !== undefined && (typeof o !== "object" || o === null || Array.isArray(o))) return undefined;
      out.push({ module: (p as PluginEntry).module.trim(), options: (o ?? {}) as Record<string, unknown> });
    }
    return out;
  } catch {
    return undefined;
  }
}

/** The plugin problems: those recorded at runtime, and a difference between the loaded list and the file. Never file content or options. */
export function pluginProblems(reg: PluginRegistry, inFile: readonly PluginEntry[] | undefined): PluginProblem[] {
  const out = [...reg.problems, ...identityProblems(), ...auditSinkProblems()];
  if (inFile === undefined) out.push({ plugin: "config.yaml", reason: "cannot be read; the plugin list could not be checked" });
  else if (!isDeepStrictEqual(reg.entries, inFile)) out.push({ plugin: "config.yaml", reason: "lists other plugins than the ones loaded at the start; restart the server to load them" });
  return out;
}

/** What GET /api/plugins answers. No options. */
export function pluginsView(reg: PluginRegistry, inFile: readonly PluginEntry[] | undefined): { apiVersion: string; plugins: LoadedPlugin[]; problems: PluginProblem[] } {
  const copy = (p: LoadedPlugin): LoadedPlugin => ({
    ...p,
    registered: [...p.registered],
    ...(p.needs ? { needs: { ...(p.needs.settings ? { settings: [...p.needs.settings] } : {}), secrets: [...p.needs.secrets], hosts: [...p.needs.hosts] } } : {}),
  });
  return { apiVersion: PLUGIN_API_VERSION, plugins: reg.plugins.map(copy), problems: pluginProblems(reg, inFile) };
}
