import { describeSettings, EFFECT_TEXT, ITEM_SETTINGS, startupSettings, type SettingLeaf } from "./describe.js";
import { SETTING_EXCEPTIONS } from "./exceptions.js";

/** The heading line that starts the generated chapter of docs/USER_GUIDE.md. */
export const SETTINGS_HEADING = "## 17. Which setting does what";

/**
 * Text for a table cell. Line breaks become spaces. Backticks and backslashes are replaced (the website's table splitter
 * reads an escaped backtick as the start of a code span), the other special characters get a backslash.
 */
export function escapeCell(text: string): string {
  return text
    .replace(/(?<!\s)\s*\n\s*/g, " ")
    .replace(/`/g, "'")
    .replace(/\\/g, "/")
    .replace(/[|*_<>[\]]/g, (c) => `\\${c}`);
}

const code = (s: string): string => (s.includes("`") ? escapeCell(s) : `\`${s}\``);

/** A default value as a table cell. */
export function formatDefault(value: unknown): string {
  if (value === undefined) return "not set";
  if (typeof value === "boolean" || typeof value === "number") return code(String(value));
  if (typeof value === "string") return value === "" ? "empty" : code(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return "none";
    return value.map((v) => (typeof v === "string" ? code(v) : code(JSON.stringify(v)))).join(", ");
  }
  return code(JSON.stringify(value));
}

const orList = (items: string[]): string => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`);

/** The allowed values of a setting, in words. */
export function formatValues(leaf: SettingLeaf): string {
  switch (leaf.kind) {
    case "number": {
      let s = leaf.integer ? "whole number" : "number";
      if (leaf.min !== undefined && leaf.max !== undefined && leaf.exclusiveMin === undefined) return `${s} from ${leaf.min} to ${leaf.max}`;
      if (leaf.min !== undefined) s += `, at least ${leaf.min}`;
      if (leaf.exclusiveMin !== undefined) s += `, more than ${leaf.exclusiveMin}`;
      if (leaf.max !== undefined) s += `, at most ${leaf.max}`;
      return s;
    }
    case "yes-no":
      return "`true` or `false`";
    case "choice":
      return orList((leaf.choices ?? []).map((c) => code(c)));
    case "text":
      return "text";
    case "list": {
      let s = leaf.fields?.length ? `list of ${leaf.fields.map((f) => code(f.key)).join(", ")}` : "list";
      if (leaf.maxItems !== undefined) s += `, at most ${leaf.maxItems}`;
      return s;
    }
    default: {
      const never: never = leaf.kind;
      return never;
    }
  }
}

const page = (control: string): string => (control === "models.js" ? "Models" : control === "problems.js" ? "Problems" : "Settings");

const row = (cells: string[]): string => `| ${cells.join(" | ")} |`;
const table = (head: string[], rows: string[][]): string[] => [row(head), row(head.map(() => "---")), ...rows.map(row)];

/** The whole chapter, as Markdown, ending with a line break. */
export function settingsReference(): string {
  const out: string[] = [
    SETTINGS_HEADING,
    "",
    "This chapter is made from the settings schema (`ConfigSchema` in `src/config.ts` and the texts in `src/settings/describe.ts`). Do not edit it by hand: run `npm run docs:settings`. Most settings are keys of `config.yaml` in the data folder; the start-up settings are not. Change a setting as an admin on the page named under **Where**; **Takes effect** says when a change applies.",
    "",
  ];
  const groups = new Map<string, ReturnType<typeof describeSettings>>();
  for (const d of describeSettings()) {
    const g = d.key.includes(".") ? d.key.slice(0, d.key.indexOf(".")) : "general";
    groups.set(g, [...(groups.get(g) ?? []), d]);
  }
  for (const [g, list] of groups) {
    out.push(`### Settings: ${g}`, "");
    out.push(
      ...table(
        ["Setting", "What it does", "Default", "Values", "Takes effect", "Where"],
        list.map((d) => [`\`${d.key}\``, `**${escapeCell(d.label)}:** ${escapeCell(d.help)}`, formatDefault(d.default), formatValues(d), escapeCell(d.effectText), page(d.control)]),
      ),
      "",
    );
  }
  out.push("### Lists of records", "");
  out.push(
    ...table(
      ["Setting", "What it does", "Fields", "Takes effect"],
      Object.entries(ITEM_SETTINGS).map(([key, t]) => [`\`${key}\``, `**${escapeCell(t.label)}:** ${escapeCell(t.help)}`, Object.keys(t.fields).map((f) => `\`${f}\``).join(", "), escapeCell(EFFECT_TEXT[t.effect])]),
    ),
    "",
  );
  out.push("### Set at start-up", "");
  out.push(
    ...table(
      ["Setting", "What it is", "How to change"],
      startupSettings({ home: "", port: 0, repo: "", claudeBin: "", codexBin: "", ghBin: "" }).map((s) => [`\`${s.key}\``, escapeCell(s.label), escapeCell(s.change)]),
    ),
    "",
  );
  out.push("### Other settings", "");
  out.push(...table(["Setting", "Where it is managed"], Object.entries(SETTING_EXCEPTIONS).map(([k, why]) => [`\`${k}\``, escapeCell(why)])));
  return `${out.join("\n")}\n`;
}

/** Puts `chapter` into `guide`: replaces the old chapter, or appends it. The result ends with one line break. */
export function replaceChapter(guide: string, chapter: string): string {
  const lines = guide.split("\n");
  const start = lines.indexOf(SETTINGS_HEADING);
  const text = chapter.replace(/(?<!\n)\n+$/, "");
  if (start < 0) return `${guide.replace(/(?<!\n)\n+$/, "")}\n\n${text}\n`;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i]!.startsWith("## ")) {
      end = i;
      break;
    }
  }
  const rest = lines.slice(end).join("\n");
  const before = lines.slice(0, start).join("\n");
  return `${before}\n${text}\n${rest ? `\n${rest.replace(/(?<!\n)\n+$/, "")}\n` : ""}`;
}
