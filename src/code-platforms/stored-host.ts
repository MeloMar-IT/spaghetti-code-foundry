import { CONFIG_PATH, parseConfigText, readConfigText, type Config } from "../config.js";
import { platformHostOf } from "./project.js";

let cached: { text: string; config: Config } | undefined;

/**
 * The config as config.yaml holds it now: the server reads the same file, and the code-platform settings come only from it.
 * It is parsed again only when the text changed, since a permission check asks once per record. Throws when the file cannot
 * be read or parsed, so a caller that checks a permission denies (fail closed).
 */
function storedConfig(): Config {
  const path = CONFIG_PATH();
  const text = readConfigText(path);
  if (cached?.text === text) return cached.config;
  const config = parseConfigText(text, path);
  cached = { text, config };
  return config;
}

/**
 * The listed host of the plugin platform a repository name is mapped to in config.yaml (#2008); undefined for GitHub, an
 * unmapped name or no name. Used where no config is passed: a run's permission and visibility checks (#2008, F2, F3).
 */
export function hostOfRepoName(name: string | undefined): string | undefined {
  if (name === undefined || name === "") return undefined;
  return platformHostOf(storedConfig(), name)?.host;
}
