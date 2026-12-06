#!/usr/bin/env node
// Keeps what each test file did: the processes it started, its git calls and the ports it listened on.
//
//   test-activity.mjs <run-dir>
//       Merges <run-dir>/test-activity.jsonl (the lines the recorders of tools/test-activity/ appended during the tests)
//       into <run-dir>/test-activity.json: {version: 1, at, runner, files: [{file, processes, git, listen}], bad}, and
//       removes the lines. Counts add up over all processes (test workers) of the last test run: a step clears the
//       lines before it runs the tests again. tools/test-sizes.mjs reads the result.
//
// The command that ran the tests is read from FACTORY_TEST_ACTIVITY_CMD (never run). Only Node and pytest tests
// record; for a command of another runner with nothing recorded one "test-activity:" line says so.
// FACTORY_VAR_TEST_ACTIVITY=no removes both files and prints nothing. Exit 0 always (it never changes a step's
// result); exit 2 on bad usage.
import { lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fileName } from "./test-times.mjs";

const JSONL = "test-activity.jsonl";
const JSON_FILE = "test-activity.json";
const LINES_BYTES = 32 * 1024 * 1024;
const REPORT_BYTES = 16 * 1024 * 1024;
const MAX_FILES = 5000;
const NOT_RECORDED = "not recorded — only Node (vitest, jest) and pytest tests record what each file does; sizes come from the times only";

const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const count = (v) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : 0);

/** Which recorder a test command can use: "node", "pytest" or "other" (judged by its words only). */
export function runnerOf(cmd) {
  const text = String(cmd ?? "");
  if (/\b(pytest|py\.test|tox|nox)\b/.test(text)) return "pytest";
  if (/\b(vitest|jest|npm|pnpm|yarn|npx|bun|node|mocha)\b/.test(text)) return "node";
  return "other";
}

/** The files of the recorded lines, relative to `root`; paths outside it and in node_modules are dropped. */
export function summarize(text, root) {
  const byFile = new Map();
  let bad = 0;
  for (const line of String(text).split("\n")) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      bad++;
      continue;
    }
    if (!isObject(rec) || typeof rec.file !== "string" || !["spawn", "git", "listen"].includes(rec.kind)) {
      bad++;
      continue;
    }
    const file = fileName(rec.file, root);
    // fileName keeps a path outside the working folder absolute.
    if (isAbsolute(file) || file.split("/").includes("node_modules") || file.startsWith("../")) continue;
    let a = byFile.get(file);
    if (!a) {
      if (byFile.size >= MAX_FILES) continue;
      byFile.set(file, (a = { file, processes: 0, git: 0, listen: 0 }));
    }
    if (rec.kind === "listen") a.listen++;
    else {
      a.processes++;
      if (rec.kind === "git") a.git++;
    }
  }
  return { files: [...byFile.values()].sort((x, y) => (x.file < y.file ? -1 : x.file > y.file ? 1 : 0)), bad };
}

/** The recorded activity of a run: {files: Map}, {missing: true} or {error: code}. Never throws. */
export function readActivity(runDir) {
  try {
    const path = join(runDir, JSON_FILE);
    const s = lstatSync(path);
    if (!s.isFile() || s.size > REPORT_BYTES) return { error: "not a test-activity report" };
    const data = JSON.parse(readFileSync(path, "utf8"));
    if (!isObject(data) || data.version !== 1 || !Array.isArray(data.files)) return { error: "not a test-activity report" };
    const files = new Map();
    for (const f of data.files) {
      if (isObject(f) && typeof f.file === "string") files.set(f.file, { processes: count(f.processes), git: count(f.git), listen: count(f.listen) });
    }
    return { files };
  } catch (e) {
    if (e?.code === "ENOENT") return { missing: true };
    return { error: typeof e?.code === "string" ? e.code : e instanceof SyntaxError ? "not a test-activity report" : "error" };
  }
}

function plainText(path, max) {
  const s = lstatSync(path);
  if (!s.isFile() || s.size > max) throw new Error("not read");
  return readFileSync(path, "utf8");
}

/** Merges the lines into test-activity.json. Never throws; `note` is the one line to show. */
export function keepActivity(runDir, { root = ".", env = process.env } = {}) {
  const lines = join(runDir, JSONL);
  const out = join(runDir, JSON_FILE);
  try {
    const setting = String(env.FACTORY_VAR_TEST_ACTIVITY ?? "").trim().toLowerCase();
    if (setting === "no") {
      rmSync(lines, { force: true });
      rmSync(out, { force: true });
      return { written: false };
    }
    const runner = runnerOf(env.FACTORY_TEST_ACTIVITY_CMD);
    let text = "";
    let had = true;
    try {
      text = plainText(lines, LINES_BYTES);
    } catch (e) {
      if (e?.code !== "ENOENT") return { written: false, note: "no activity: the recorded lines could not be read" };
      had = false;
    }
    const { files, bad } = summarize(text, root);
    if (!had && runner === "other") return { written: false, note: NOT_RECORDED };
    const report = `${JSON.stringify({ version: 1, at: new Date().toISOString(), runner, files, bad }, null, 2)}\n`;
    writeFileSync(`${out}.tmp`, report);
    renameSync(`${out}.tmp`, out);
    rmSync(lines, { force: true });
    return { written: true, ...(!files.length && runner === "other" ? { note: NOT_RECORDED } : {}) };
  } catch {
    return { written: false, note: "no activity: it could not be kept" };
  }
}

function main() {
  const [runDir, ...rest] = process.argv.slice(2);
  if (!runDir || rest.length) {
    process.stderr.write("usage: test-activity.mjs <run-dir>\n");
    process.exitCode = 2;
    return;
  }
  const { note } = keepActivity(runDir);
  if (note) process.stdout.write(`test-activity: ${note}\n`);
}

let isMain = false;
try {
  isMain = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch {
  isMain = false;
}
if (isMain) main();
