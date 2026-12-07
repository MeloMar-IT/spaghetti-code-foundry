// The helper of the contract suites (#1063): which side runs, where the real tool is, and how an answer is compared with
// the recorded answer of the real tool. A suite runs the same cases against a fake (default) or the real tool
// (FOUNDRY_CONTRACT=real) and compares both with tests/contracts/recorded/<tool>.json. Only shapes and fixed texts are
// recorded, never a token, a login or a private path (this repository is public).
import { spawnSync } from "node:child_process";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

export type Side = "fake" | "real";

/** `real` only when the switch says so; anything else (also a wrong value) is the fake. */
export const contractSide = (env: NodeJS.ProcessEnv = process.env): Side => (env.FOUNDRY_CONTRACT === "real" ? "real" : "fake");

/** The tool name that stands for the real tool: the tools that need a gate and the reason of the gate. */
const PAID = new Set(["claude", "codex"]);

/** The path of the real tool, or the one line that says why the real side is skipped. Looks at PATH only. */
export function realTool(name: string, o: { env?: NodeJS.ProcessEnv; platform?: string } = {}): { path: string } | { skip: string } {
  const env = o.env ?? process.env;
  if (name === "security" && (o.platform ?? process.platform) !== "darwin") return { skip: "real security runs on macOS only: real side skipped" };
  if (PAID.has(name) && env.FOUNDRY_CONTRACT_PAID !== "1") return { skip: `real ${name} is a paid tool: set FOUNDRY_CONTRACT_PAID=1 to run it: real side skipped` };
  for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const p = join(dir, name);
    try {
      if (statSync(p).isFile()) {
        accessSync(p, constants.X_OK);
        return { path: p };
      }
    } catch {
      /* not here */
    }
  }
  return { skip: `real ${name} not found: real side skipped` };
}

/** What one call printed. */
export type Answer = { status: number | null; stdout: string; stderr: string };

/** The shape of a stream. `json` and `jsonl` (the last line) list keys that must be there; `lines` has one pattern per line. */
export type Shape =
  | { kind: "empty" }
  | { kind: "any" }
  | { kind: "json"; keys: string[] }
  | { kind: "jsonl"; keys: string[] }
  | { kind: "lines"; patterns: string[] }
  | { kind: "matches"; pattern: string };

export type Recorded = { exit: number; stdout: Shape; stderr: Shape };
export type RecordedFile = { tool: string; note: string; cases: Record<string, Recorded> };

export function loadRecorded(tool: string): RecordedFile {
  const file = fileURLToPath(new URL(`./recorded/${tool}.json`, import.meta.url));
  return JSON.parse(readFileSync(file, "utf8")) as RecordedFile;
}

function keysOf(text: string): string[] | undefined {
  try {
    const v: unknown = JSON.parse(text);
    return v !== null && typeof v === "object" && !Array.isArray(v) ? Object.keys(v) : undefined;
  } catch {
    return undefined;
  }
}

/** The differences between a stream and its recorded shape, as short lines without the stream's text. */
export function compareShape(label: string, shape: Shape, text: string): string[] {
  switch (shape.kind) {
    case "any":
      return [];
    case "empty":
      return text.trim() === "" ? [] : [`${label} should be empty`];
    case "matches":
      return new RegExp(shape.pattern, "m").test(text) ? [] : [`${label} does not match ${shape.pattern}`];
    case "lines": {
      const lines = text.split("\n").filter((l, i, all) => i < all.length - 1 || l !== "");
      if (lines.length !== shape.patterns.length) return [`${label} has ${lines.length} lines, expected ${shape.patterns.length}`];
      return shape.patterns.flatMap((p, i) => (new RegExp(p).test(lines[i]!) ? [] : [`${label} line ${i + 1} does not match ${p}`]));
    }
    default: {
      const source = shape.kind === "json" ? text : text.split("\n").filter((l) => l.trim().startsWith("{")).at(-1) ?? "";
      const keys = keysOf(source);
      if (!keys) return [`${label} has no ${shape.kind === "json" ? "JSON object" : "JSON line"}`];
      const missing = shape.keys.filter((k) => !keys.includes(k));
      return missing.length ? [`${label} lacks the key ${missing.join(", ")}`] : [];
    }
  }
}

/** The differences between an answer and the recorded answer; empty when they agree. */
export function compareAnswer(rec: Recorded, a: Answer): string[] {
  return [...(a.status === rec.exit ? [] : [`exit code is ${a.status}, expected ${rec.exit}`]), ...compareShape("stdout", rec.stdout, a.stdout), ...compareShape("stderr", rec.stderr, a.stderr)];
}

/** One call of a tool: no shell, a fixed environment, a time limit, no terminal. */
export function exec(bin: string, args: string[], o: { cwd: string; env: Record<string, string>; input?: string; timeoutMs?: number }): Answer {
  const r = spawnSync(bin, args, { cwd: o.cwd, env: o.env, input: o.input ?? "", encoding: "utf8", timeout: o.timeoutMs ?? 30_000, maxBuffer: 8 * 1024 * 1024 });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? (r.error ? String(r.error.message) : "") };
}
