/**
 * The refusal of the pr-review commands that reach a code platform, on a repository whose platform a plugin supplies (#1891).
 * The plugin contract cannot read or review a pull request, so `info`, `post` and `status` stop before anything else runs.
 */
const PLATFORM_NAME = /^[a-z][a-z0-9-]{0,39}$/;
const REMOTE_COMMANDS: ReadonlySet<string> = new Set(["info", "post", "status"]);

/** The text to fail with, or undefined when the command may run. `platform` is FACTORY_CODE_PLATFORM ("" when unset). */
export function pluginPlatformRefusal(platform: string, command: string | undefined): string | undefined {
  if (command === undefined || !REMOTE_COMMANDS.has(command) || platform === "") return undefined;
  if (!PLATFORM_NAME.test(platform)) return "FACTORY_CODE_PLATFORM is not the name of a code platform";
  return `pr-review is not available on code platform ${platform} yet`;
}
