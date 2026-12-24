/** The oldest plugin API version this release still supports. Before 1.0 a minor release may remove names: raise it then. */
export const PLUGIN_API_OLDEST = "0.1";

const VERSION = /^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$/;

/** The major and minor part of a version written like "0.5"; undefined when it is not written like that. */
export function parseApiVersion(v: string): { major: number; minor: number } | undefined {
  const m = VERSION.exec(v);
  if (!m) return undefined;
  return { major: Number.parseInt(m[1]!, 10), minor: Number.parseInt(m[2]!, 10) };
}

/**
 * Why a plugin that declares `declared` as the plugin API version it needs cannot run on plugin API `have`; undefined when
 * nothing is declared or it is compatible: same major part, a minor part not above ours and not below `oldest`.
 * The message goes after `plugin "<module>" `. It never repeats the declared value, only what was parsed from it.
 */
export function apiVersionProblem(declared: unknown, have: string, oldest: string = PLUGIN_API_OLDEST): string | undefined {
  if (declared === undefined) return undefined;
  const mine = parseApiVersion(have);
  const first = parseApiVersion(oldest);
  const need = typeof declared === "string" ? parseApiVersion(declared) : undefined;
  if (!need) return `declares an apiVersion that is not a version like "${have}"`;
  if (!mine || !first) return undefined;
  const needText = `${need.major}.${need.minor}`;
  if (need.major > mine.major || (need.major === mine.major && need.minor > mine.minor)) {
    return `needs plugin API ${needText}, but this Foundry has plugin API ${have}: update the Foundry, or use a version of the plugin made for plugin API ${have}`;
  }
  if (need.major < first.major || (need.major === first.major && need.minor < first.minor) || need.major < mine.major) {
    return `needs plugin API ${needText}, but this Foundry has plugin API ${have} and supports ${oldest} to ${have} only: use a newer version of the plugin`;
  }
  return undefined;
}

export const PLUGIN_KIND = /^[a-z][a-z0-9-]{0,39}$/;

/** Why a declared plugin kind is not valid; undefined when it is missing or valid. */
export function pluginKindProblem(kind: unknown): string | undefined {
  if (kind === undefined) return undefined;
  if (typeof kind === "string" && PLUGIN_KIND.test(kind)) return undefined;
  return "declares a kind that is not 1 to 40 lower-case letters, digits or dashes";
}
