// Compares the measured size and idle memory of the server image with the committed budget (#1372).
// Input comes only from environment variables: IMAGE_SIZE, IDLE_MEMORY, IMAGE_BUDGET_FILE (optional).
// Exit code: 0 within budget (or no budget yet), 1 over budget or a broken budget file, 2 a value that cannot be read.
import { appendFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const BUDGET_FILE = ".github/image-budget.json";
export const KEYS = ["image_bytes", "idle_memory_bytes"];
const UNITS = { B: 1, KIB: 1024, MIB: 1024 ** 2, GIB: 1024 ** 3, TIB: 1024 ** 4, KB: 1000, MB: 1000 ** 2, GB: 1000 ** 3, TB: 1000 ** 4 };

/** "85.3MiB", "2GB" or "123456" to a whole number of bytes. Throws when it is not a positive safe integer. */
export function parseBytes(text) {
  const s = String(text ?? "").trim();
  const m = /^(\d+(?:\.\d+)?)\s?([KMGT]i?B|kB|B)?$/.exec(s);
  if (!m) throw new Error(`Cannot read a size from "${s}"`);
  const unit = UNITS[(m[2] ?? "B").toUpperCase()];
  const bytes = Math.round(Number.parseFloat(m[1]) * unit);
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new Error(`Cannot read a size from "${s}"`);
  return bytes;
}

/** Docker's "85.3MiB / 15.6GiB" to the bytes in use. */
export function parseMemUsage(text) {
  return parseBytes(String(text ?? "").split("/")[0].trim());
}

/** The text of the budget file (or undefined when there is none) to an object with at most the two keys. */
export function readBudget(text) {
  if (text === undefined) return {};
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Error(`The budget file is not valid JSON: ${e instanceof Error ? e.message : e}`, { cause: e });
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) throw new Error("The budget file must hold a JSON object");
  for (const [k, v] of Object.entries(data)) {
    if (!KEYS.includes(k)) throw new Error(`Unknown key "${k}" in the budget file (allowed: ${KEYS.join(", ")})`);
    if (!Number.isSafeInteger(v) || v <= 0) throw new Error(`"${k}" in the budget file must be a positive integer`);
  }
  return data;
}

const mib = (n) => `${(n / 1024 ** 2).toFixed(1)} MiB`;

/** Checks each value against its budget. More than `tolerancePercent` over fails; exactly at the limit passes. */
export function compare(measured, budget, tolerancePercent = 10) {
  const lines = [];
  const missing = [];
  let ok = true;
  for (const key of KEYS) {
    const value = measured[key];
    const base = budget[key];
    if (base === undefined) {
      lines.push(`${key}: ${value} bytes (${mib(value)}), no budget yet`);
      missing.push(key);
      continue;
    }
    const limit = Math.floor((base * (100 + tolerancePercent)) / 100);
    const change = (((value - base) / base) * 100).toFixed(1);
    const detail = `${value} bytes (${mib(value)}), budget ${base}, limit ${limit}, ${change}%`;
    if (value * 100 > base * (100 + tolerancePercent)) {
      ok = false;
      lines.push(`${key}: over budget: ${detail}`);
    } else {
      lines.push(`${key}: ok: ${detail}`);
    }
  }
  return { ok, lines, missing };
}

/** Runs the check. `o` holds env, readFile (undefined when the file is missing), out, err and optionally appendSummary. */
export function main(o) {
  const { env } = o;
  let measured;
  try {
    measured = { image_bytes: parseBytes(env.IMAGE_SIZE), idle_memory_bytes: parseMemUsage(env.IDLE_MEMORY) };
  } catch (e) {
    o.err(`${e instanceof Error ? e.message : e} (IMAGE_SIZE="${env.IMAGE_SIZE ?? ""}", IDLE_MEMORY="${env.IDLE_MEMORY ?? ""}")\n`);
    return 2;
  }
  const path = env.IMAGE_BUDGET_FILE || BUDGET_FILE;
  let budget;
  try {
    budget = readBudget(o.readFile(path));
  } catch (e) {
    o.err(`${e instanceof Error ? e.message : e}\nPlease fix ${path}\n`);
    return 1;
  }
  const { ok, lines, missing } = compare(measured, budget);
  const report = [...lines];
  if (missing.length) report.push(`No budget yet for ${missing.join(", ")}.`);
  if (!ok || missing.length) {
    report.push(`To set or raise the budget on purpose, put these values in ${path}:`, JSON.stringify(measured, null, 2));
  }
  const text = `${report.join("\n")}\n`;
  o.out(text);
  if (env.GITHUB_STEP_SUMMARY && o.appendSummary) o.appendSummary(`\`\`\`\n${text}\`\`\`\n`);
  return ok ? 0 : 1;
}

const isMain = process.argv[1] && process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  const root = new URL("../", import.meta.url);
  process.exitCode = main({
    env: process.env,
    readFile: (p) => {
      try {
        return readFileSync(process.env.IMAGE_BUDGET_FILE ? p : new URL(p, root), "utf8");
      } catch (e) {
        if (e && e.code === "ENOENT") return undefined;
        throw e;
      }
    },
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
    appendSummary: (s) => appendFileSync(process.env.GITHUB_STEP_SUMMARY, s),
  });
}
