import { aiAccountSignIn } from "../agents/ai-account-env.js";
import { agentEnv } from "../agents/run.js";
import { claudeProviderEnv, type RoleSpecs } from "../agents/targets.js";
import type { RunAiAccounts } from "../auth/ai-accounts.js";
import type { Config } from "../config.js";
import { GITHUB_HOSTS, PACKAGE_HOSTS, hostsOf, modelHosts } from "../engine/egress.js";
import { loadFlow } from "../flow/load.js";
import type { Flow } from "../flow/schema.js";
import { inheritedEnv } from "../steps/process.js";
import type { Connector } from "../connectors/schema.js";
import { declaredToolProfile } from "../tool-profile/session.js";
import type { ToolProfile } from "../tool-profile/schema.js";
import { checkedConnectorIds } from "../workspaces/list.js";
import { workspaceConnectors } from "../workspaces/index.js";
import { pluginHostLookup, type PluginHostLookup } from "../plugins/needs.js";
import { withConnectorHosts, flowConnectors, type ConnectorListing } from "./connector-hosts.js";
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
  /** The watcher's connector list as saved in run.json (untrusted: checked here). */
  watcherConnectors?: unknown;
  /** The declared tool profile saved with the run (`null`: it could not be read). */
  toolProfile?: unknown;
  /** The declared hosts of a loaded plugin by its label (default: the registry the plugin loader fills). */
  pluginHosts?: (plugin: string) => PluginHostLookup;
}

export function runEgressHosts(d: HostsDeps): { hosts: string[]; lines: string[]; connectors: ConnectorListing } {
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
  // the hosts of the connectors the run's steps are granted (#1743), after everything else so they never push out another host
  const wanted = d.config.connectors.length > 0 ? connectorsOf(d) : [];
  const c = withConnectorHosts(hosts, wanted);
  if (wanted.length > 0) {
    lines.push(`network: connector hosts: ${c.added.length ? c.added.join(", ") : "none"}`);
    for (const g of c.gaps) lines.push(`network: connector ${g.id} cannot be reached from the run container: ${g.why}`);
  }
  // the declared hosts of the plugins the flow names, after everything else (#1771)
  const all = [...c.hosts];
  const names = [...new Set(d.flow.plugins ?? [])];
  if (names.length > 0) {
    const lookup = d.pluginHosts ?? pluginHostLookup;
    const added: string[] = [];
    for (const name of names) {
      const r = lookup(name);
      if (r.kind === "missing") lines.push(`network: plugin ${name} is not loaded, so its hosts are not added`);
      else if (r.kind === "shared") lines.push(`network: plugin ${name} is shared by two loaded plugins, so its hosts are not added`);
      else {
        let full = false;
        for (const h of r.hosts) {
          if (all.includes(h)) continue;
          if (all.length >= MAX_EGRESS_HOSTS) {
            full = true;
            continue;
          }
          all.push(h);
          added.push(h);
        }
        if (full) lines.push(`network: plugin ${name}: the run's list of hosts is full; some of its hosts were left out`);
      }
    }
    lines.push(`network: plugin hosts: ${added.length ? added.join(", ") : "none"}`);
  }
  const models = [...new Set(modelList.map((h) => h.toLowerCase()))];
  lines.push(`network: ${all.length} hosts through the run's proxy: ${models.length ? models.join(", ") : "no model host"}`);
  return { hosts: all, lines, connectors: { listed: c.listed, gaps: c.gaps } };
}

/** The connectors the flow's steps are granted. A declared profile that cannot be read grants nothing. Never throws. */
function connectorsOf(d: HostsDeps): Connector[] {
  try {
    let profile: ToolProfile | null | undefined;
    if (d.toolProfile === undefined) profile = undefined;
    else {
      try {
        profile = declaredToolProfile(d.toolProfile);
      } catch {
        profile = null;
      }
    }
    return flowConnectors(d.flow, {
      approved: d.config.connectors,
      allowed: workspaceConnectors(d.workspace, d.config),
      watcherAllowed: checkedConnectorIds(d.watcherConnectors) ?? [],
      profile,
      repo: d.repo,
      load: d.load ?? loadFlow,
    });
  } catch {
    return [];
  }
}
