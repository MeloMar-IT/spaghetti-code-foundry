#!/usr/bin/env node
// Helpers of the setup agent's proof steps (src/setup-agent/proof-steps.ts). Run in the fresh checkout.
//
//   setup-proof.mjs runner    Reads the test command (FACTORY_PROOF_CMD) the way tools/test-lanes.mjs does. A runner is needed
//                             only when quick_test_cmd is auto, or test lanes are on and the command is not pytest.
//                             Prints one line `PROOF: ok ...` or `PROOF: fail ...` (exit 1).
//   setup-proof.mjs install   Prints the command that installs the dependencies, by lockfile, as tools/detect-commands does.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { commandReading, testRunner } from "./test-command.mjs";

function readPackageJson() {
  try {
    return JSON.parse(readFileSync("package.json", "utf8"));
  } catch {
    return null;
  }
}

const off = (v) => (v ?? "yes").trim().toLowerCase() === "no";

export function runnerProof(env, packageJson) {
  const cmd = (env.FACTORY_PROOF_CMD ?? "").trim();
  const quickAuto = (env.FACTORY_VAR_QUICK_TEST_CMD ?? "").trim() === "auto";
  const lanes = !off(env.FACTORY_VAR_TEST_LANES) && !off(env.FACTORY_VAR_TEST_SIZES);
  const pytest = commandReading(cmd).runner === "pytest";
  if (!quickAuto && !(lanes && !pytest)) return { ok: true, text: "ok no runner is needed" };
  const runner = testRunner(cmd, { packageJson });
  if (runner) return { ok: true, text: `ok runner ${runner.name}` };
  if (!quickAuto && pytest) return { ok: true, text: "ok runner pytest" };
  const why = quickAuto ? "quick_test_cmd is auto" : "test lanes are on";
  return {
    ok: false,
    text: `fail runner: the test runner cannot be read from the test command, and ${why}. Set test_cmd to a command that names vitest, jest or pytest, or set ${quickAuto ? "quick_test_cmd to off" : "test_lanes to no"}.`,
  };
}

export function installCommand(exists = existsSync) {
  if (exists("pnpm-lock.yaml")) return "pnpm install --frozen-lockfile";
  if (exists("yarn.lock")) return "yarn install --frozen-lockfile";
  if (exists("bun.lockb") || exists("bun.lock")) return "bun install";
  if (exists("package-lock.json")) return "npm ci";
  return "npm install";
}

let isMain = false;
try {
  isMain = realpathSync(process.argv[1] ?? "") === realpathSync(fileURLToPath(import.meta.url));
} catch {
  isMain = false;
}
if (isMain) {
  const mode = process.argv[2];
  if (mode === "runner") {
    const r = runnerProof(process.env, readPackageJson());
    console.log(`PROOF: ${r.text}`);
    process.exitCode = r.ok ? 0 : 1;
  } else if (mode === "install") {
    console.log(installCommand());
  } else {
    console.error("usage: setup-proof.mjs runner|install");
    process.exitCode = 2;
  }
}
