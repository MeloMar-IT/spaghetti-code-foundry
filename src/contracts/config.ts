// The `contracts:` section of <repo>/.claude-factory/config.yaml (#1062). Pure: no file or process access.
// The text of the file is untrusted: it is validated here, and a reason never holds raw file text.
import { parse as parseYaml } from "yaml";
import { z } from "zod";

export const CONTRACTS_FILE = ".claude-factory/config.yaml";
export const CONFIG_MAX_BYTES = 64 * 1024;
export const DEFAULT_SWITCH = "FOUNDRY_CONTRACT";
/** The tools the nightly contract run checks (setting `contracts.nightly_tools`, #1064). */
export const DEFAULT_NIGHTLY_TOOLS: readonly string[] = ["git", "npm", "security", "gh"];
/** The tools the release run checks (setting `contracts.release_tools`, #1065): the paid ones and the nightly ones. */
export const DEFAULT_RELEASE_TOOLS: readonly string[] = ["claude", "codex", ...DEFAULT_NIGHTLY_TOOLS];
export const TOOL_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;

const RESERVED = new Set(["PATH", "HOME", "SHELL", "USER", "TMPDIR", "CI", "NODE_OPTIONS", "NODE_PATH", "PYTHONPATH", "PYTHONHOME", "JAVA_HOME", "JAVA_TOOL_OPTIONS", "MAVEN_OPTS", "GRADLE_OPTS"]);
const RESERVED_PREFIX = ["LD_", "DYLD_", "FACTORY_", "SCF_", "GIT_", "GH_", "NPM_"];
const stars = (s: string) => s.split("*").length - 1;

const PathSchema = z
  .string()
  .min(1)
  .max(200)
  .refine((p) => stars(p) <= 5, "stars")
  .refine((p) => !p.startsWith("/") && !p.includes("\\") && !p.includes("\0") && !p.split("/").includes(".."), "path");

export const ContractsSectionSchema = z
  .object({
    enabled: z.boolean().default(true),
    paths: z.array(PathSchema).min(1).max(20),
    switch_env: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{0,63}$/)
      .refine((n) => !RESERVED.has(n) && !RESERVED_PREFIX.some((p) => n.startsWith(p)), "reserved")
      .default(DEFAULT_SWITCH),
    tools: z
      .record(z.string().regex(TOOL_NAME), z.enum(["nightly", "release"]))
      .refine((t) => Object.keys(t).length <= 50, "many")
      .default({}),
  })
  .strict();

export type Contracts = z.infer<typeof ContractsSectionSchema>;
export type ContractsSection = { kind: "none" } | { kind: "bad"; reason: string } | { kind: "ok"; contracts: Contracts };

/** A field name for a reason: only [A-Za-z0-9_.-], at most 40 characters. */
export const safeName = (s: unknown): string => String(s).slice(0, 40).replace(/[^A-Za-z0-9_.-]/g, "?");
const oneLine = (s: string): string => s.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200);

function reasonOf(error: z.ZodError): string {
  const i = error.issues[0]!;
  const key = i.path[0];
  const name = key === undefined ? "the section" : safeName(key);
  if (i.code === "unrecognized_keys") return "it has a key that is not known";
  if (key === undefined) return "it is not a mapping";
  if (key === "paths") return i.code === "invalid_type" ? "paths is missing or is not a list" : "a path in paths is not allowed (absolute, with .., too long, or more than 5 *), or the list is empty or too long";
  if (key === "tools") return "a tool name or its cadence (nightly or release) in tools is not valid";
  if (key === "switch_env") return "switch_env is not a plain upper-case name, or it is a reserved one";
  return `${name} is not valid`;
}

/** Never throws. `none`: no text or no `contracts` key. */
export function parseContractsSection(text: string | undefined): ContractsSection {
  if (text === undefined || text.trim() === "") return { kind: "none" };
  let doc: unknown;
  try {
    doc = parseYaml(text, { maxAliasCount: 10 });
  } catch {
    return { kind: "bad", reason: "the file is not valid YAML" };
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc) || !("contracts" in doc)) return { kind: "none" };
  const r = ContractsSectionSchema.safeParse((doc as Record<string, unknown>).contracts);
  return r.success ? { kind: "ok", contracts: r.data } : { kind: "bad", reason: oneLine(reasonOf(r.error)) };
}

/** `on`, or the one line to print: global setting off, no section, bad section, repository off. */
export function contractsState(globalOn: boolean, section: ContractsSection): "on" | string {
  if (!globalOn) return "contracts: turned off in the Foundry settings (contracts.enabled); the tests run as today";
  if (section.kind === "none") return "contracts: no contracts section in .claude-factory/config.yaml; the tests run as today";
  if (section.kind === "bad") return `contracts: the contracts section is ignored: ${section.reason}; the tests run as today`;
  if (!section.contracts.enabled) return "contracts: turned off by contracts.enabled: false in this repository; the tests run as today";
  return "on";
}

/** The env of runs: FACTORY_CONTRACTS=on|off and, when given, the nightly tools and the release setting and tools. */
export const contractsEnv = (enabled: boolean, nightlyTools?: readonly string[], release?: { release: boolean; release_tools: readonly string[] }): Record<string, string> => ({
  FACTORY_CONTRACTS: enabled ? "on" : "off",
  ...(nightlyTools ? { FACTORY_CONTRACTS_NIGHTLY_TOOLS: nightlyTools.join(",") } : {}),
  ...(release ? { FACTORY_CONTRACTS_RELEASE: release.release ? "on" : "off", FACTORY_CONTRACTS_RELEASE_TOOLS: release.release_tools.join(",") } : {}),
});
