import { YAMLParseError } from "yaml";
import { ZodError } from "zod";
import { ConfigIssuesError, type Config, type ConnectorConfig, type CodePlatformHost, type EnterpriseHost, type PluginConfig, type ServiceConfig } from "../config.js";

type View = Omit<Config, "notify" | "plugins" | "services" | "connectors" | "github_enterprise" | "code_platform_hosts"> & { notify: Omit<Config["notify"], "slack_webhook"> & { slack_webhook_set: boolean } };

/** The settings as the API shows them: no Slack webhook, only whether one is set. */
export function configView(c: Config): View {
  const { slack_webhook, ...notify } = c.notify;
  const { plugins: _plugins, services: _services, connectors: _connectors, github_enterprise: _enterprise, code_platform_hosts: _platformHosts, ...rest } = c;
  return { ...rest, notify: { ...notify, slack_webhook_set: typeof slack_webhook === "string" && slack_webhook !== "" } };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The body of a save with the stored webhook put back: no key keeps it, null removes it. Drops the marker. Never changes `body`. */
export function withStoredWebhook(body: unknown, stored: string | undefined): unknown {
  if (!isObj(body)) return body;
  if (body.notify !== undefined && !isObj(body.notify)) return body;
  const { slack_webhook_set: _marker, ...notify } = (body.notify ?? {}) as Record<string, unknown>;
  if ("slack_webhook" in notify) {
    if (notify.slack_webhook === null) delete notify.slack_webhook;
  } else if (stored !== undefined) {
    notify.slack_webhook = stored;
  }
  if (body.notify === undefined && !Object.keys(notify).length) return body;
  return { ...body, notify };
}

/** The body of a save with the stored plugins put back, so a save from the interface never removes them. Never changes `body`. */
export function withStoredPlugins(body: unknown, stored: readonly PluginConfig[]): unknown {
  if (!isObj(body) || !stored.length) return body;
  return { ...body, plugins: stored };
}

/** The body of a save with the stored services put back (#867), so a save from the interface never removes them. Never changes `body`. */
export function withStoredServices(body: unknown, stored: readonly ServiceConfig[]): unknown {
  if (!isObj(body) || !stored.length) return body;
  return { ...body, services: stored };
}

/** The body of a save with the stored connectors put back (#1738), so a save from the interface never removes them. Never changes `body`. */
export function withStoredConnectors(body: unknown, stored: readonly ConnectorConfig[]): unknown {
  if (!isObj(body) || !stored.length) return body;
  return { ...body, connectors: stored };
}

/** The body of a save with the stored GitHub Enterprise Server hosts put back (#1729), so a save from the interface never removes them. Never changes `body`. */
export function withStoredEnterprise(body: unknown, stored: readonly EnterpriseHost[]): unknown {
  if (!isObj(body) || !stored.length) return body;
  return { ...body, github_enterprise: stored };
}

/** The body of a save with the stored plugin code platform hosts put back (#2006), so a save from the interface never removes them. Never changes `body`. */
export function withStoredPlatformHosts(body: unknown, stored: readonly CodePlatformHost[]): unknown {
  if (!isObj(body) || !stored.length) return body;
  return { ...body, code_platform_hosts: stored };
}

/** Why the stored file cannot be read, for an API answer. Never the YAML parser's own words: they quote the lines around the error. */
export function storedConfigProblem(e: unknown): string {
  if (e instanceof ConfigIssuesError) return e.message;
  const line = e instanceof YAMLParseError ? e.linePos?.[0]?.line : undefined;
  return `config.yaml is not valid YAML${line !== undefined ? ` (line ${line})` : ""}; fix the file by hand`;
}

/** One problem of a refused save: the dotted key path and the rule's message. */
export type ConfigIssue = { path: string; message: string };
export const MAX_CONFIG_ISSUES = 50;

/** The problems of a schema error, at most MAX_CONFIG_ISSUES; undefined when `e` is not a ZodError. */
export function configIssues(e: unknown): ConfigIssue[] | undefined {
  if (!(e instanceof ZodError)) return undefined;
  return e.issues.slice(0, MAX_CONFIG_ISSUES).map((i) => ({ path: i.path.map(String).join("."), message: i.message }));
}
