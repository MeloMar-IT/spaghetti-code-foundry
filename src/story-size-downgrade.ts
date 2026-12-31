import { isDeepStrictEqual } from "node:util";
import { CONFIG_NOT_DURABLE, ConfigIssuesError, ConfigSchema, parseConfigText, storedConfigTree } from "./config.js";
import { removeYamlKey } from "./config-edit.js";

export const SIZE_DOWNGRADE_USAGE = "usage: scf size downgrade";

const BY_HAND = "the size settings cannot be taken out of config.yaml without touching other settings; edit the file by hand";
const UNREADABLE = "config.yaml cannot be read as settings; fix the file by hand";
const COMMENT_HEAD = '# scf size downgrade: the size settings, taken out for an older version. To put them back, remove the "# " of the next line.';
const COMMENT_KEY = "# size: ";

export interface SizeDowngrade {
  text: string;
  /** The `size` mapping that was taken out; undefined when the file had none. */
  removed?: Record<string, unknown>;
}

const round = (v: unknown): unknown => JSON.parse(JSON.stringify(v ?? null));
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Settings of this text. A YAML error can quote the file (it may hold secrets), so it is replaced by a fixed text. */
function settingsOf(text: string, path?: string): Record<string, unknown> {
  try {
    const cfg = path === undefined ? parseConfigText(text) : parseConfigText(text, path);
    return round(cfg) as Record<string, unknown>;
  } catch (e) {
    if (e instanceof ConfigIssuesError) throw e;
    throw new Error(UNREADABLE, { cause: e });
  }
}

/** The text without `size`, with its values kept as a comment at the end. Checked before it is returned; nothing is written here. */
export function sizeDowngradeText(text: string, path?: string): SizeDowngrade {
  const before = settingsOf(text, path);
  const tree = storedConfigTree(text);
  if (!Object.hasOwn(tree, "size")) return { text };
  const size = tree.size ?? {};
  if (!isRecord(size)) throw new Error(BY_HAND);
  let out: string;
  try {
    out = removeYamlKey(text, ["size"]);
  } catch (e) {
    throw new Error(UNREADABLE, { cause: e });
  }
  // The size values are integers, so every '#' that goes missing was a comment: removeYamlKey drops the comment on a removed line.
  // Such a file is refused rather than losing a comment the admin wrote.
  const hashes = (t: string) => t.split("#").length - 1;
  if (hashes(out) !== hashes(text)) throw new Error(BY_HAND);
  if (out !== "" && !out.endsWith("\n")) out += "\n";
  const line = `${COMMENT_KEY}${JSON.stringify(size)}`;
  out += `${COMMENT_HEAD}\n${line}\n`;

  const defaults = round(ConfigSchema.parse({})) as Record<string, unknown>;
  const without = (s: Record<string, unknown>) => ({ ...s, size: undefined });
  let again: Record<string, unknown>;
  let restored: Record<string, unknown>;
  try {
    if (Object.hasOwn(storedConfigTree(out), "size")) throw new Error(BY_HAND);
    again = settingsOf(out, path);
    // What the note promises: remove the "# " and the file means what it meant before.
    restored = settingsOf(out.replace(`\n${line}\n`, `\nsize: ${JSON.stringify(size)}\n`), path);
  } catch {
    throw new Error(BY_HAND);
  }
  if (
    !isDeepStrictEqual(round(without(before)), round(without(again))) ||
    !isDeepStrictEqual(again.size, defaults.size) ||
    !isDeepStrictEqual(restored, before)
  ) {
    throw new Error(BY_HAND);
  }
  return { text: out, removed: size };
}

export interface SizeDowngradeDeps {
  read(): string;
  /** Replaces config.yaml; false when the new file could not be confirmed on disk. */
  write(text: string): boolean;
}

/**
 * `scf size downgrade`. Safe only while no other writer runs: the server must be stopped first, because a settings save that lands
 * between the second read below and the write is overwritten, and nothing here can see it. The re-read is a best-effort check only.
 */
export function sizeDowngradeCommand(positionals: string[], deps: SizeDowngradeDeps, out: (line: string) => void): number {
  if (positionals.length > 0) throw new Error(SIZE_DOWNGRADE_USAGE);
  const text = deps.read();
  const r = sizeDowngradeText(text);
  if (r.removed === undefined) {
    out("config.yaml has no size settings: an older version can read it as it is; nothing was changed");
    return 0;
  }
  if (deps.read() !== text) throw new Error("config.yaml changed while the command ran; run it again; nothing was changed");
  const durable = deps.write(r.text);
  out(`took the size settings out of config.yaml: ${JSON.stringify(r.removed)}`);
  out('they are kept as a comment at the end of config.yaml; after you are back on this version, remove its "# " or set them again on the Settings page');
  out("this was safe only with the server stopped: a settings save made while it ran is overwritten, so start the server again only after this command ended");
  if (!durable) {
    out(`config.yaml: ${CONFIG_NOT_DURABLE}. Check config.yaml before you start the older version.`);
    return 1;
  }
  return 0;
}
