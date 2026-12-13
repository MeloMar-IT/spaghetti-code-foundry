// Writes chapter 17 ("Which setting does what") of docs/USER_GUIDE.md from the settings schema (src/settings/describe.ts).
// The guide is plain Markdown and cannot import TypeScript. Run `npm run docs:settings` after a setting, its text or its
// default changes; tests/settings-reference.test.ts fails when the chapter is out of date.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { replaceChapter, settingsReference } from "../src/settings/reference.js";

const file = join(dirname(fileURLToPath(import.meta.url)), "..", "docs", "USER_GUIDE.md");
const old = readFileSync(file, "utf8");
const next = replaceChapter(old, settingsReference());
if (next !== old) writeFileSync(file, next);
