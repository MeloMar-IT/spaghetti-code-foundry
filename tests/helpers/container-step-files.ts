// #2078: what the shell steps of a flow need in the GitHub container. The container has tools/, dist/, package.json and the packages
// yaml and zod (MOUNTS in src/containers/args.ts). This reads files only: it follows each `$FACTORY_TOOLS/<path>` of the steps,
// the imports and requires of those tools, and the `../dist/<x>.js` files they reach (read from src/<x>.ts).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { SUB_FLOW_DEPTH } from "../../src/containers/credentials.js";
import { parseFlow } from "../../src/flow/load.js";
import type { Flow } from "../../src/flow/schema.js";

export interface StepFilesReport {
  problems: string[];
  files: string[];
}

const TOOL_RE = /(?:FACTORY|SCF)_TOOLS\}?\/([\w./-]+)/g;
// an import starts a line, or follows a `;`, a space or a `}` (several imports on one line, indented imports). The clause is
// one of the forms the language has (default, named, namespace, `type`), so prose in a comment is not taken for one.
const STATIC_IMPORT = /(?:^|[;\s}])(import|export)\s+((?:type\s+)?(?:[\w$]+\s*,\s*)?(?:\{[^{}]*\}|\*(?:\s+as\s+[\w$]+)?|[\w$]+)?\s*)from\s*["']([^"']+)["']/gm;
// a statement start: the line start or after a `;` (a word `import` inside a string is not one)
const SIDE_EFFECT_IMPORT = /(?:^|;)[ \t]*import[ \t]*["']([^"']+)["']/gm;
const DYNAMIC_IMPORT = /\bimport\(\s*["']([^"']+)["']\s*\)/g;
const REQUIRE = /\brequire\(\s*["']([^"']+)["']\s*\)/g;
const TOOL_URL = /new URL\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\)/g;
const SRC_URL = /\bimport\(\s*new URL\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\)/g;
const PACKAGES = ["yaml", "zod"];
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const trimTail = (p: string): string => {
  let end = p.length;
  while (end > 0 && (p[end - 1] === "." || p[end - 1] === "/")) end--;
  return p.slice(0, end);
};

function matches(re: RegExp, text: string, group: number): string[] {
  return [...text.matchAll(re)].map((m) => m[group] ?? "");
}

/** The lines of a file without comment lines and a `#!` line. */
function codeLines(text: string): string[] {
  return text.split("\n").filter((l) => {
    const t = l.trimStart();
    return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*") || t.startsWith("#!"));
  });
}

/** Walks the shell steps of flows/<flowName>.yaml under root and its sub-flows; follows tools and what they import, in container paths. */
export function containerStepFiles(root: string, flowName: string): StepFilesReport {
  const problems: string[] = [];
  const visited = new Set<string>();
  const queue: Array<{ path: string; from: string }> = [];

  const problem = (text: string): void => {
    if (!problems.includes(text)) problems.push(text);
  };
  const add = (path: string, from: string): void => {
    if (!visited.has(path)) queue.push({ path, from });
  };

  /** Adds what a relative or package specifier of `from` needs. */
  const need = (spec: string, from: string): void => {
    if (spec.startsWith("node:")) return;
    if (spec.startsWith("file:") || spec.startsWith("/")) {
      problem(`${from}: needs ${spec}, which is not in the container`);
      return;
    }
    if (!spec.startsWith(".")) {
      const pkg = spec.split("/")[0];
      if (!PACKAGES.includes(pkg ?? "")) problem(`${from}: needs the package ${spec}`);
      return;
    }
    const p = posix.normalize(posix.join(posix.dirname(from), spec));
    if (p === "package.json") return;
    if (p.startsWith("tools/") || p.startsWith("dist/")) add(p, from);
    else problem(`${from}: needs ${p}, which is not in the container (tools/, dist/, package.json)`);
  };

  const scan = (text: string, from: string, js: boolean, isSrc: boolean): void => {
    for (const ref of matches(TOOL_RE, text, 1)) {
      const p = trimTail(ref);
      if (p) add(`tools/${p}`, from);
    }
    if (!js) return;
    const code = codeLines(text).join("\n"); // comment lines (JSDoc too) are not code
    for (const m of code.matchAll(STATIC_IMPORT)) {
      if (/^type\s/.test(m[2] ?? "")) continue; // a type-only import is gone when the file is built
      need(m[3] ?? "", from);
    }
    for (const spec of matches(SIDE_EFFECT_IMPORT, code, 1)) need(spec, from);
    for (const line of codeLines(text)) {
      for (const re of isSrc ? [DYNAMIC_IMPORT, REQUIRE, SRC_URL] : [DYNAMIC_IMPORT, REQUIRE, TOOL_URL]) {
        for (const spec of matches(re, line, 1)) need(spec, from);
      }
    }
  };

  const visit = (path: string, from: string): void => {
    if (path.startsWith("dist/")) {
      const src = `src/${path.slice(5).replace(/\.js$/, ".ts")}`;
      if (!path.endsWith(".js") || !existsSync(join(root, src))) {
        problem(`${from}: ${path} has no source file`);
        return;
      }
      scan(readFileSync(join(root, src), "utf8"), path, true, true);
      return;
    }
    const full = join(root, path);
    if (!existsSync(full)) {
      problem(`${from}: ${path} is not in tools/`);
      return;
    }
    if (statSync(full).isDirectory()) {
      for (const name of readdirSync(full)) add(`${path}/${name}`, from);
      return;
    }
    const text = readFileSync(full, "utf8");
    const js = /\.(?:mjs|cjs|js)$/.test(path) || /^#!.*\bnode\b/.test(text.split("\n")[0] ?? "");
    scan(text, path, js, false);
  };

  const flowSeen = new Set<string>();
  const walkFlow = (name: string, depth: number, from: string): void => {
    const file = join(root, "flows", `${name}.yaml`);
    if (flowSeen.has(name)) return;
    flowSeen.add(name);
    if (!existsSync(file)) {
      problem(`${from}: the flow ${name} is not in flows/`);
      return;
    }
    const flow: Flow = parseFlow(readFileSync(file, "utf8"), file);
    for (const step of flow.steps) {
      if (step.type === "shell") scan(step.run, `flows/${name}.yaml (${step.id})`, false, false);
      else if (step.type === "flow" && depth < SUB_FLOW_DEPTH) walkFlow(step.flow, depth + 1, `flows/${name}.yaml (${step.id})`);
    }
  };
  walkFlow(flowName, 0, "flow");

  while (queue.length > 0) {
    const next = queue.shift();
    if (!next || visited.has(next.path)) continue;
    visited.add(next.path);
    visit(next.path, next.from);
  }
  return { problems: problems.sort(compare), files: [...visited].sort(compare) };
}
