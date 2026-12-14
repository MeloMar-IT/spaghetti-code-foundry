import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { render } from "../website/lib/markdown.mjs";
import { describeSettings, ITEM_SETTINGS } from "../src/settings/describe.js";
import { SETTING_EXCEPTIONS } from "../src/settings/exceptions.js";
import { escapeCell, formatDefault, formatValues, replaceChapter, SETTINGS_HEADING, settingsReference } from "../src/settings/reference.js";

const chapter = settingsReference();
const countRows = (key: string): number => chapter.split("\n").filter((l) => l.startsWith(`| \`${key}\` |`)).length;

describe("settingsReference", () => {
  it("is up to date in the user guide once the chapter is there", () => {
    const file = join(__dirname, "..", "docs", "USER_GUIDE.md");
    const guide = readFileSync(file, "utf8");
    if (!guide.split("\n").includes(SETTINGS_HEADING)) return; // the chapter is added with the documentation
    expect(replaceChapter(guide, chapter), "Chapter 17 of docs/USER_GUIDE.md is out of date: run `npm run docs:settings`").toBe(guide);
  });

  it("lists every described key once", () => {
    for (const d of describeSettings()) expect(countRows(d.key), d.key).toBe(1);
  });

  it("lists every record list, exception and start-up setting once", () => {
    for (const k of [...Object.keys(ITEM_SETTINGS), ...Object.keys(SETTING_EXCEPTIONS), "FACTORY_HOME", "port"]) expect(countRows(k), k).toBe(1);
  });

  it("has the known rows", () => {
    const perDay = chapter.split("\n").find((l) => l.startsWith("| `controller.per_day` |"));
    expect(perDay).toContain("`3`");
    expect(perDay).toContain("Settings");
    expect(perDay).toContain(describeSettings().find((d) => d.key === "controller.per_day")!.effectText);
    expect(chapter.split("\n").find((l) => l.startsWith("| `monitor.enabled` |"))).toContain("Problems");
  });

  it("has the headings and no code fence or other chapter", () => {
    expect(chapter.startsWith(`${SETTINGS_HEADING}\n`)).toBe(true);
    expect(chapter).toContain("### Settings: controller");
    expect(chapter).toContain("### Settings: general");
    expect(chapter.split("\n").filter((l) => l.startsWith("## "))).toEqual([SETTINGS_HEADING]);
    expect(chapter).not.toContain("```");
  });

  it("renders on the website with one table cell per column", () => {
    const html = render(chapter);
    const rows = html.match(/<tr>[\s\S]*?<\/tr>/g) ?? [];
    expect(rows.length).toBeGreaterThan(50);
    const sixColumns = rows.filter((r) => (r.match(/<t[dh][ >]/g) ?? []).length === 6);
    expect(sixColumns.length).toBeGreaterThan(40);
    expect(html).not.toContain("\\");
  });
});

describe("formatDefault", () => {
  it("formats each kind", () => {
    expect(formatDefault(undefined)).toBe("not set");
    expect(formatDefault("")).toBe("empty");
    expect(formatDefault([])).toBe("none");
    expect(formatDefault(true)).toBe("`true`");
    expect(formatDefault(5)).toBe("`5`");
    expect(formatDefault(["a", "b"])).toBe("`a`, `b`");
    expect(formatDefault({ a: 1 })).toBe('`{"a":1}`');
    expect(formatDefault("a`b")).toBe("a'b");
  });
});

describe("formatValues", () => {
  it("describes the limits", () => {
    expect(formatValues({ key: "k", kind: "number", integer: true, min: 1, max: 100 })).toBe("whole number from 1 to 100");
    expect(formatValues({ key: "k", kind: "number", min: 2 })).toBe("number, at least 2");
    expect(formatValues({ key: "k", kind: "number", exclusiveMin: 0 })).toBe("number, more than 0");
    expect(formatValues({ key: "k", kind: "number", max: 9 })).toBe("number, at most 9");
    expect(formatValues({ key: "k", kind: "number", exclusiveMin: 0, max: 100 })).toBe("number, more than 0, at most 100");
    expect(formatValues({ key: "k", kind: "yes-no" })).toBe("`true` or `false`");
    expect(formatValues({ key: "k", kind: "text" })).toBe("text");
    expect(formatValues({ key: "k", kind: "choice", choices: ["a", "b", "c"] })).toBe("`a`, `b` or `c`");
    expect(formatValues({ key: "k", kind: "list", fields: [{ key: "x", kind: "text" }, { key: "y", kind: "text" }], maxItems: 5 })).toBe("list of `x`, `y`, at most 5");
  });
});

describe("escapeCell", () => {
  it("escapes special characters and line breaks", () => {
    const out = escapeCell("a|b <c> *d* x_y\nz `q` \\");
    expect(out).toBe("a\\|b \\<c\\> \\*d\\* x\\_y z 'q' /");
    expect(out.replace(/\\\|/g, "").includes("|")).toBe(false);
  });
});

describe("replaceChapter", () => {
  const ch = `${SETTINGS_HEADING}\n\nnew text\n`;
  it("appends when the heading is missing", () => {
    expect(replaceChapter("## 1. A\n\ntext\n", ch)).toBe(`## 1. A\n\ntext\n\n${ch}`);
  });
  it("replaces only the chapter when another follows", () => {
    const out = replaceChapter(`## 1. A\n\n${SETTINGS_HEADING}\n\nold\n\n## 18. Next\n\nkept\n`, ch);
    expect(out).toBe(`## 1. A\n\n${ch}\n## 18. Next\n\nkept\n`);
  });
  it("replaces up to the end when the chapter is last", () => {
    expect(replaceChapter(`## 1. A\n\n${SETTINGS_HEADING}\n\nold\n`, ch)).toBe(`## 1. A\n\n${ch}`);
  });
  it("is idempotent and ends with one line break", () => {
    const once = replaceChapter("## 1. A\n\ntext", ch);
    expect(replaceChapter(once, ch)).toBe(once);
    expect(once.endsWith("text\n") && !once.endsWith("\n\n")).toBe(true);
  });
});
