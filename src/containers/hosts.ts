import { aiAccountSignIn } from "../agents/ai-account-env.js";
import { agentEnv } from "../agents/run.js";
import { claudeProviderEnv, type RoleSpecs } from "../agents/targets.js";
import type { RunAiAccounts } from "../auth/ai-accounts.js";
import type { Config } from "../config.js";
import { GITHUB_HOSTS, PACKAGE_HOSTS, hostsOf, modelHosts } from "../engine/egress.js";
import { loadFlow } from "../flow/load.js";
import type { Flow } from "../flow/schema.js";
import { inheritedEnv } from "../steps/process.js";
import { flowAgentTargets } from "./credentials.js";
import { MAX_EGRESS_HOSTS, isEgressHost } from "./requests.js";

/**
 * The hosts a run container's proxy lets through (#1468): GitHub, the package registries, the workspace's own list and the model
 * hosts of every agent the flow can use. The server chooses them here and sends them in the `start` request. The model host of a
 * target is worked out from the same environment the agent step gets (the flow's `agent_env`, the provider's settings and the AI
 * account, which clears every endpoint override). The lines are for the run log; they hold host names, never a secret.
 */

export interface HostsDeps {
  config: Config;
  flow: Flow;
  repo: string;
  roles?: RoleSpecs;
  workspace?: string;
  /** The run's variables (`agent_env` is read from them). */
  vars?: Record<string, unknown>;
  aiAccounts?: RunAiAccounts;
  /** The server's environment (default: the one a step inherits). */
  env?: NodeJS.ProcessEnv;
  load?: typeof loadFlow;
  readAccount?: Parameters<typeof aiAccountSignIn>[2];
}

export function runEgressHosts(d: HostsDeps): { hosts: string[]; lines: string[] } {
  const lines: string[] = [];
  const raw: string[] = [...GITHUB_HOSTS, ...PACKAGE_HOSTS];
  const own = d.workspace ? hostsOf(d.workspace) : []; // added last: when the list is cut, the model hosts stay
  const modelList: string[] = [];

  let targets: ReturnType<typeof flowAgentTargets> = [];
  try {
    targets = flowAgentTargets(d.flow, d.config, d.repo, d.load ?? loadFlow, d.roles);
  } catch {
    lines.push("network: the flow's agents could not be worked out, so no model host is allowed");
  }
  const spec = typeof d.vars?.agent_env === "string" ? d.vars.agent_env : undefined;
  const done = new Set<string>();
  for (const t of targets) {
    const key = `${t.agent}:${t.providerName}`;
    if (done.has(key)) continue;
    done.add(key);
    if (t.agent === "copilot") continue; // refused in a run container: it needs no host there
    try {
      let env: Record<string, string | undefined> = { ...(d.env ?? inheritedEnv()), ...agentEnv(spec) };
      if (t.agent === "claude") env = { ...env, ...claudeProviderEnv(t) };
      const account = aiAccountSignIn(d.aiAccounts, t, d.readAccount);
      if (account && "env" in account) env = { ...env, ...account.env }; // the account clears every endpoint override
      const mh = modelHosts(t, env);
      if ("refused" in mh) lines.push(`network: the model endpoint of ${t.agent} (${t.providerName}) is not allowed in a run container`);
      else {
        if (mh.localPorts.length > 0) lines.push(`network: a local model (${t.providerName}) on this computer cannot be reached from a run container`);
        modelList.push(...mh.hosts);
        raw.push(...mh.hosts);
      }
    } catch {
      lines.push(`network: the model host of ${t.agent} (${t.providerName}) could not be worked out`);
    }
  }

  raw.push(...own);
  const hosts: string[] = [];
  const seen = new Set<string>();
  let cut = false;
  for (const entry of raw) {
    const h = entry.toLowerCase();
    if (!isEgressHost(h)) {
      lines.push("network: a host entry that is not valid was left out");
      continue;
    }
    if (seen.has(h)) continue;
    if (hosts.length >= MAX_EGRESS_HOSTS) {
      cut = true;
      continue;
    }
    seen.add(h);
    hosts.push(h);
  }
  if (cut) lines.push(`network: more than ${MAX_EGRESS_HOSTS} hosts; the rest were left out`);
  const models = [...new Set(modelList.map((h) => h.toLowerCase()))];
  lines.push(`network: ${hosts.length} hosts through the run's proxy: ${models.length ? models.join(", ") : "no model host"}`);
  return { hosts, lines };
}
