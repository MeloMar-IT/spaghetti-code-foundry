// The contract run of release-daily (#1065): when it runs, which tools, the sign-in each paid tool needs and the one
// line for the release pull request. Pure logic; tools/contracts-nightly (release-check, release-file) calls this.
import type { Contracts } from "./config.js";

/** The contract run of a release starts only after green checks, with the setting on and a `release` tool declared. */
export function releaseGate(o: { settingOn: boolean; checksFailed: boolean; contracts: Contracts }): "on" | string {
  if (!o.settingOn) return "contracts: not run at release (contracts.release is off in the Foundry settings)";
  if (!Object.values(o.contracts.tools).includes("release")) return "contracts: this repository declares no release tools; nothing is run at release";
  if (o.checksFailed) return "contracts: not run, because the checks failed and this is no release";
  return "on";
}

/** The tools of the CLI names below are checked to be installed before their suite runs. */
export const KNOWN_BINARIES: readonly string[] = ["claude", "codex", "gh", "git", "npm", "security"];

/** The paid tools: the variables of the Foundry that sign them in, and the names the tool itself reads. */
export const PAID_LOGINS: Record<string, readonly { from: string; to: readonly string[] }[]> = {
  claude: [
    { from: "FOUNDRY_CONTRACT_ANTHROPIC_API_KEY", to: ["ANTHROPIC_API_KEY"] },
    { from: "FOUNDRY_CONTRACT_CLAUDE_OAUTH_TOKEN", to: ["CLAUDE_CODE_OAUTH_TOKEN"] },
  ],
  codex: [{ from: "FOUNDRY_CONTRACT_OPENAI_API_KEY", to: ["OPENAI_API_KEY", "CODEX_API_KEY"] }],
};

/**
 * The environment one suite gets on top of the sandbox one (`FOUNDRY_CONTRACT_PAID=1` and, for a paid tool, only its own
 * sign-in), or the reason the tool is skipped.
 */
export function releaseToolEnv(tool: string, env: Record<string, string | undefined>, installed: (name: string) => boolean): { env: Record<string, string> } | { skip: string } {
  if (KNOWN_BINARIES.includes(tool) && !installed(tool)) return { skip: `${tool} is not installed` };
  const out: Record<string, string> = { FOUNDRY_CONTRACT_PAID: "1" };
  if (!Object.hasOwn(PAID_LOGINS, tool)) return { env: out };
  const logins = PAID_LOGINS[tool]!;
  const found = logins.find((l) => env[l.from]);
  if (!found) return { skip: `no login (set ${logins.map((l) => l.from).join(" or ")})` };
  for (const name of found.to) out[name] = env[found.from]!;
  return { env: out };
}

/** The one line of the release pull request comment (or the local report) about the fakes that differ. */
export function releaseLine(tools: readonly string[], issues: ReadonlyMap<string, number>): string {
  const each = tools.map((t) => (issues.has(t) ? `${t} (story #${issues.get(t)})` : `${t} (no story could be filed)`));
  return `Contract check: the fake no longer matches the real tool for ${each.join(", ")}. This does not hold the release.`;
}
