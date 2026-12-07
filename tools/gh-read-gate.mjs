#!/usr/bin/env node
// The gh gate of agent steps with `allow_commands: [read_only]`. A small `sh` wrapper (written per attempt by
// src/agents/command-allow.ts) calls: gh-read-gate.mjs <refusal log> <real gh> [args…].
// Only a few read commands pass, each with a fixed list of options; `api` only reads (GET). Otherwise the gate appends one
// redacted line to the refusal log, prints the reason and exits 126. This is defence in depth: the sandbox stays the real limit.
import { spawn } from "node:child_process";
import { appendFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Option names: 0 = a flag, 1 = takes a value. */
const options = (values, flags) => Object.fromEntries([...values.split(" ").map((n) => [n, 1]), ...flags.split(" ").map((n) => [n, 0])]);

const OUTPUT = "--json --jq -q --template -t --repo -R";
const VIEW = { options: options(OUTPUT, "--comments -c"), min: 0, max: 1 };

export const GH_OPTIONS = {
  "run list": {
    options: options(`--branch -b --commit -c --created --event -e --limit -L --status -s --user -u --workflow ${OUTPUT}`, "--all -a"),
    min: 0,
    max: 0,
  },
  "run view": { options: options(`--attempt --job -j ${OUTPUT}`, "--exit-status --log --log-failed --verbose -v"), min: 0, max: 1 },
  "pr view": VIEW,
  "issue view": VIEW,
  api: { options: options("--method -X --header -H --jq -q --template -t --cache", "--paginate --slurp --include -i --silent --verbose"), min: 1, max: 1 },
};

const MAX_VALUE = 500;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const API_PATH = /^[A-Za-z0-9_.\-/{}:~,@+]+$/;
const HEADERS = new Set(["accept", "x-github-api-version"]);

/** The reason the endpoint of `gh api` is refused, or undefined. */
function endpointProblem(endpoint) {
  if (endpoint.includes("#")) return "the api endpoint must not hold #";
  if (endpoint.includes("://") || endpoint.startsWith("//")) return "the api endpoint must be a path, not a URL";
  const path = endpoint.split("?")[0];
  if (!API_PATH.test(path)) return "the api endpoint path has a character that is not allowed";
  if (path.split("/").some((p) => p.toLowerCase() === "graphql")) return "GraphQL is not allowed";
  return undefined;
}

/** The reason one option value is refused, or undefined. Never repeats the value. */
function valueProblem(command, name, value) {
  if (value.length > MAX_VALUE) return `the value of ${name} is too long`;
  if ((name === "--repo" || name === "-R") && !REPO.test(value)) return `${name} must be OWNER/REPO`;
  if (command !== "api") return undefined;
  if ((name === "--method" || name === "-X") && value.toUpperCase() !== "GET") return "only the GET method is allowed";
  if (name === "--header" || name === "-H") {
    const colon = value.indexOf(":");
    if (colon < 0 || !HEADERS.has(value.slice(0, colon).trim().toLowerCase())) return "only the Accept and X-GitHub-Api-Version headers are allowed";
  }
  return undefined;
}

/** Checks the arguments of one call of gh. Returns the reason it is refused, or undefined. */
export function checkGhArgs(args) {
  if (args.some((a) => typeof a !== "string" || CONTROL.test(a))) return "an argument has a control character";
  const command = args[0] === "api" ? "api" : `${args[0]} ${args[1]}`;
  if (!Object.hasOwn(GH_OPTIONS, command)) return "only run list, run view, pr view, issue view and api are allowed";
  const rule = GH_OPTIONS[command];
  const positionals = [];
  for (let i = command === "api" ? 1 : 2; i < args.length; i++) {
    const a = args[i];
    if (a === "--") return "-- is not allowed";
    if (a === "-" || !a.startsWith("-")) {
      positionals.push(a);
      continue;
    }
    if (/^-[^-]./.test(a)) return `${a.slice(0, 2)}: grouped or attached short options are not allowed`;
    const eq = a.indexOf("=");
    const name = eq > 0 ? a.slice(0, eq) : a;
    if (!Object.hasOwn(rule.options, name)) return `the option ${name.slice(0, 40)} is not allowed`;
    if (!rule.options[name]) {
      if (eq > 0) return `the option ${name} takes no value`;
      continue;
    }
    const value = eq > 0 ? a.slice(eq + 1) : args[++i];
    if (value === undefined || value === "--") return `the option ${name} needs a value`;
    const problem = valueProblem(command, name, value);
    if (problem) return problem;
  }
  if (positionals.length < rule.min) return "an argument is missing";
  if (positionals.length > rule.max) return "there are too many arguments";
  return command === "api" ? endpointProblem(positionals[0]) : undefined;
}

/** A header value without its content: only a plain header name is kept. */
function hideHeader(value) {
  const m = /^([A-Za-z0-9-]+):/.exec(value);
  return m ? `${m[1]}: ***` : "***";
}

/** A field value without its content: only the key is kept. */
function hideField(value) {
  const eq = value.indexOf("=");
  return eq > 0 ? `${value.slice(0, eq)}=***` : "***";
}

const SECRET_OPTIONS = { "-H": hideHeader, "--header": hideHeader, "-f": hideField, "-F": hideField, "--field": hideField, "--raw-field": hideField };

/** One word with the login of a URL hidden: everything from "//" to the last "@" becomes "//***@". */
function hideLogin(word) {
  const from = word.indexOf("//");
  const at = word.lastIndexOf("@");
  return from >= 0 && at >= from + 2 ? `${word.slice(0, from)}//***@${word.slice(at + 1)}` : word;
}

/** The arguments for the refusal log: no header values, field values or URL passwords. When unsure, the rest is `***`. */
export function redactGhArgs(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    const eq = a.indexOf("=");
    const long = eq > 0 ? a.slice(0, eq) : a;
    if (Object.hasOwn(SECRET_OPTIONS, a)) {
      out.push(a);
      if (i + 1 < args.length) out.push(SECRET_OPTIONS[a](String(args[++i])));
    } else if (a.startsWith("--") && eq > 0 && Object.hasOwn(SECRET_OPTIONS, long)) {
      out.push(`${long}=${SECRET_OPTIONS[long](a.slice(eq + 1))}`);
    } else if (/^-[HfF]./.test(a)) {
      const name = a.slice(0, 2);
      out.push(`${name}${SECRET_OPTIONS[name](a.slice(2).replace(/^=/, ""))}`);
    } else if (/^-[^-]*[HfF]/.test(a)) {
      // grouped: what follows may be the value, in this word or in a later one
      out.push(a.slice(0, a.search(/[HfF]/) + 1), "***");
      break;
    } else {
      out.push(a);
    }
  }
  return out.map((a) => a.replace(/\S+/g, hideLogin));
}

function main() {
  const [log, real, ...args] = process.argv.slice(2);
  const why = checkGhArgs(args);
  if (why) {
    // eslint-disable-next-line no-control-regex
    const line = `gh ${redactGhArgs(args).join(" ")}`.replace(/[\s\u0000-\u001f\u007f]+/g, " ").slice(0, 4000);
    try {
      appendFileSync(log, `${line}\n`);
    } catch {
      /* the refusal still stops this call */
    }
    process.stderr.write(`gh-gate: ${why}\n`);
    process.exit(126);
  }
  const child = spawn(real, args, { stdio: "inherit" });
  child.on("error", (e) => {
    process.stderr.write(`gh-gate: ${e.message}\n`);
    process.exit(127);
  });
  child.on("close", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 1);
  });
}

let started = false;
try {
  started = realpathSync(process.argv[1] ?? "") === realpathSync(fileURLToPath(import.meta.url));
} catch {
  /* imported */
}
if (started) main();
