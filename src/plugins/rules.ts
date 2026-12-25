import { isBuiltin } from "node:module";
import { isAbsolute, normalize } from "node:path";

/**
 * The static rules for a plugin's `module` (what config.yaml may name). A leaf module: it imports only Node built-ins, so the
 * config schema can use it without an import cycle through plugins/load.ts (which loads the rest of the plugin machinery).
 */
export const MAX_PLUGINS = 20;

const URL_START = /^[a-z][a-z0-9+.-]*:/i;
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;

/** A plugin label as a flow may name it (what `scf plugins` shows): 1 to 214 characters, no control character. */
// eslint-disable-next-line no-control-regex
export const FLOW_PLUGIN_NAME = /^[^\u0000-\u001f\u007f]{1,214}$/;

/** Why `spec` cannot name a plugin (static checks only); undefined when it can. */
export function pluginModuleProblem(spec: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(spec)) return "has a control character";
  if (URL_START.test(spec) && !/^[a-z]:[\\/]/i.test(spec)) return "must not be a URL: use a package name or an absolute path";
  if (isAbsolute(spec)) return normalize(spec) === spec ? undefined : "must be an absolute path without . or .. parts";
  if (PACKAGE_NAME.test(spec) && spec.length <= 214) return isBuiltin(spec) ? "names a built-in Node module, not a plugin" : undefined;
  return "must be a package name or an absolute path, not a relative path";
}
