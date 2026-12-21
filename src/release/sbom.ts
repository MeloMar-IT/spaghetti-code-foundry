import { accessSync, constants, copyFileSync, existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { commandPath } from "./host.js";

/** The name of the SBOM in the release files. */
export const SBOM_FILE = "sbom.cdx.json";
/** The SBOM tool looked up on PATH. */
export const SBOM_TOOL = "syft";
export type SbomMode = "auto" | "required" | "off";

/** The fixed command: the tool and the output file come through the environment, never through the text of the command. */
export const SBOM_COMMAND = '"$FACTORY_SBOM_TOOL" dir:. -o "cyclonedx-json=$FACTORY_SBOM_FILE" -q';

const MAX_SBOM_BYTES = 256 * 1024 * 1024;

/** The SBOM tool: `FACTORY_SBOM_BIN` (an absolute path of an executable file, no fallback) or `syft` on PATH. */
export function sbomTool(env: NodeJS.ProcessEnv, platform: string = process.platform): string | undefined {
  const bin = env.FACTORY_SBOM_BIN;
  if (bin) {
    if (!isAbsolute(bin)) return undefined;
    try {
      if (!statSync(bin).isFile()) return undefined;
      accessSync(bin, platform === "win32" ? constants.F_OK : constants.X_OK);
      return bin;
    } catch {
      return undefined;
    }
  }
  return commandPath(SBOM_TOOL, env.PATH ?? "", platform);
}

/** Why the file is not a usable CycloneDX JSON SBOM, or undefined when it is. */
export function checkSbom(file: string): string | undefined {
  try {
    const st = lstatSync(file);
    if (!st.isFile()) return "the SBOM is not a regular file";
    if (st.size === 0) return "the SBOM is empty";
    if (st.size > MAX_SBOM_BYTES) return "the SBOM is larger than 256 MB";
    const doc = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (typeof doc !== "object" || doc === null) return "the SBOM is not a JSON object";
    const d = doc as { bomFormat?: unknown; specVersion?: unknown };
    if (d.bomFormat !== "CycloneDX") return "the SBOM is not CycloneDX";
    if (typeof d.specVersion !== "string") return "the SBOM has no specVersion";
    return undefined;
  } catch {
    return "the SBOM is missing or is not JSON";
  }
}

export interface SbomInput {
  mode: SbomMode;
  outDir: string;
  /** Where the tool writes (outside the output folder). */
  tmpFile: string;
  env: NodeJS.ProcessEnv;
  /** Runs the command in a fresh tree of the commit with this extra environment. */
  run: (cmd: string, extraEnv: Record<string, string>) => Promise<{ ok: boolean; why: string; logFile: string }>;
  log: (line: string) => void;
}

export type SbomResult = { kind: "off" } | { kind: "skipped" } | { kind: "written" } | { kind: "failed"; why: string; logFile?: string };

/** Make `sbom.cdx.json` in the output folder. `auto` reports a problem and goes on; `required` fails. */
export async function addSbom(i: SbomInput): Promise<SbomResult> {
  if (i.mode === "off") return { kind: "off" };
  const target = join(i.outDir, SBOM_FILE);
  if (existsSync(target)) return { kind: "failed", why: `the release files already have ${SBOM_FILE}; the Foundry adds it itself` };
  const problem = (why: string, logFile?: string): SbomResult => {
    if (i.mode === "required") return { kind: "failed", why: `${why} (sbom: required)`, ...(logFile ? { logFile } : {}) };
    i.log(`sbom: skipped, ${why} — the release has no SBOM`);
    return { kind: "skipped" };
  };
  const tool = sbomTool(i.env);
  if (!tool) {
    if (i.mode === "required") return { kind: "failed", why: "syft is not installed on this machine (sbom: required)" };
    i.log("sbom: skipped, syft is not installed on this machine — the release has no SBOM (install syft in a system folder, or set sbom: off in the recipe)");
    return { kind: "skipped" };
  }
  const r = await i.run(SBOM_COMMAND, { FACTORY_SBOM_TOOL: tool, FACTORY_SBOM_FILE: i.tmpFile, SYFT_CHECK_FOR_APP_UPDATE: "false" });
  if (!r.ok) {
    if (r.why === "cancelled") return { kind: "failed", why: r.why, logFile: r.logFile };
    return problem(`syft failed (${r.why})`, r.logFile);
  }
  const bad = checkSbom(i.tmpFile);
  if (bad) return problem(bad, r.logFile);
  copyFileSync(i.tmpFile, target);
  const spec = (JSON.parse(readFileSync(target, "utf8")) as { specVersion: string }).specVersion;
  i.log(`sbom: ${SBOM_FILE} (CycloneDX ${spec})`);
  return { kind: "written" };
}
