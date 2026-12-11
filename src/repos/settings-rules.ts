import type { WatcherProblem } from "./watcher-settings.js";

/**
 * Rules between settings: what one setting of a watcher alone cannot show. Each rule gets the variables a run would start
 * with. To add a rule, write it and put it in RULES.
 */

/** What tools/test-command.mjs (`commandReading`) says about a test command. */
export type TestCommandReading = { reading: "readable" | "unknown" | "unreadable"; runner?: string; shellSigns?: boolean };
export type ReadTestCommand = (cmd: string) => TestCommandReading;
/** The variables of a run of the watcher before its own; undefined when its flow is not found. */
export type FlowVarsOf = (w: { flow: string; source: string }) => Record<string, string> | undefined;

export interface SettingsRules {
  /** Undefined: the reader did not load, and a save that needs it is refused. */
  read: ReadTestCommand | undefined;
  flowVars?: FlowVarsOf;
}

type Rule = (vars: Record<string, string>, read: ReadTestCommand | undefined) => WatcherProblem | undefined;

/** The runners whose quick tests need a readable command; the others run their full suite on purpose. */
const QUICK_RUNNERS = new Set(["vitest", "jest", "pytest", "package script"]);

/** The settings that are on and only work when the test command can be read, each with the way to switch it off. */
function dependents(vars: Record<string, string>, runner: string | undefined): { setting: string; off: string; name: string; value: string }[] {
  const out: { setting: string; off: string; name: string; value: string }[] = [];
  if (vars.quick_test_cmd?.trim() === "auto") out.push({ setting: "quick_test_cmd auto", off: "set quick_test_cmd to a command or off", name: "quick_test_cmd", value: "off" });
  // as tools/test-lanes.mjs reads them: lanes are on unless test_lanes or test_sizes is no, and a missing one counts as yes
  // (the flow's default is yes too). pytest has no lanes.
  const lanes = (vars.test_lanes ?? "yes").trim().toLowerCase() !== "no" && (vars.test_sizes ?? "yes").trim().toLowerCase() !== "no";
  if (lanes && runner !== "pytest") out.push({ setting: "test_lanes yes", off: "set test_lanes to no", name: "test_lanes", value: "no" });
  return out;
}

const testCommandReadable: Rule = (vars, read) => {
  const cmd = vars.test_cmd?.trim();
  if (!cmd || cmd === "auto") return undefined;
  const r = read?.(cmd);
  if (r && (r.reading !== "unreadable" || !QUICK_RUNNERS.has(r.runner ?? ""))) return undefined;
  const needed = dependents(vars, r?.runner);
  if (!needed.length) return undefined;
  const off = needed.map((d) => d.off).join(" and ");
  if (!r) {
    return { path: "vars.test_cmd", message: `the Foundry could not check this command because its test command reader did not load (see the server log); restart the server and save again, or ${off}` };
  }
  const why = r.shellSigns ? "it has shell signs such as | ; > $ or quotes after the last &&" : "it has a flag or word the Foundry does not know";
  const on = needed.map((d) => d.setting).join(" and ");
  return { path: "vars.test_cmd", message: `the Foundry cannot read this ${r.runner} command (${why}), so with ${on} the full suite runs every time; write the command with the flags the Foundry knows, or ${off}` };
};

const RULES: readonly Rule[] = [testCommandReadable];

const importReader = (): Promise<{ commandReading?: unknown }> => import(new URL("../../tools/test-command.mjs", import.meta.url).href);

let loaded: ReadTestCommand | undefined;

/** The rules with the reader of tools/test-command.mjs. Only a reader that loaded is kept: a failure is tried again. */
export async function loadSettingsRules(flowVars?: FlowVarsOf, log?: (msg: string) => void, load: typeof importReader = importReader): Promise<SettingsRules> {
  // another `load` (a test) neither reads nor fills the kept reader
  const keep = load === importReader;
  let read = keep ? loaded : undefined;
  if (!read) {
    try {
      const { commandReading } = await load();
      if (typeof commandReading !== "function") throw new Error("commandReading is missing");
      read = commandReading as ReadTestCommand;
      if (keep) loaded = read;
    } catch (e) {
      log?.(`settings rules: the test command reader did not load (${e instanceof Error ? e.name : "error"})`);
    }
  }
  return { read, flowVars };
}

const stringVars = (vars: unknown): Record<string, string> =>
  typeof vars === "object" && vars !== null && !Array.isArray(vars)
    ? Object.fromEntries(Object.entries(vars).filter((e): e is [string, string] => typeof e[1] === "string"))
    : {};

/** The problems of the rules between settings for the (raw) options of a watcher. */
export function settingsRuleProblems(input: Record<string, unknown>, rules: SettingsRules): WatcherProblem[] {
  const flow = typeof input.flow === "string" ? input.flow : "default";
  const source = typeof input.source === "string" ? input.source : "issues";
  const vars = { ...rules.flowVars?.({ flow, source }), ...stringVars(input.vars) };
  return RULES.flatMap((rule) => rule(vars, rules.read) ?? []);
}

/**
 * The watcher's own vars with the settings that need a readable test command switched off. Undefined when the rule finds
 * nothing to fix, or when the test command reader did not load (then the command cannot be judged).
 */
export function unreadableTestCommandFix(input: Record<string, unknown>, rules: SettingsRules): Record<string, string> | undefined {
  if (!rules.read) return undefined;
  const flow = typeof input.flow === "string" ? input.flow : "default";
  const source = typeof input.source === "string" ? input.source : "issues";
  const own = stringVars(input.vars);
  const vars = { ...rules.flowVars?.({ flow, source }), ...own };
  const cmd = vars.test_cmd?.trim();
  if (!cmd || cmd === "auto") return undefined;
  const r = rules.read(cmd);
  if (r.reading !== "unreadable" || !QUICK_RUNNERS.has(r.runner ?? "")) return undefined;
  const needed = dependents(vars, r.runner);
  if (!needed.length) return undefined;
  return { ...own, ...Object.fromEntries(needed.map((d) => [d.name, d.value])) };
}
