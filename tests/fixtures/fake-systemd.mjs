#!/usr/bin/env node
// A fake of `systemctl --user` and `loginctl` for the Linux service tests. Called as `fake-systemd.mjs systemctl|loginctl <args>`
// (the tests put two small wrappers named systemctl and loginctl on PATH). State is in $FAKE_SYSTEMD_STATE (a folder).
// Unit files are read from $XDG_CONFIG_HOME/systemd/user. Switches: FAKE_SYSTEMD_NO_BUS=1 (every systemctl call fails
// as when there is no user manager), FAKE_SYSTEMD_FAIL=<verb> (that systemctl verb fails), FAKE_LINGER_FAIL=1.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [tool, ...argv] = process.argv.slice(2);
const dir = process.env.FAKE_SYSTEMD_STATE;
mkdirSync(dir, { recursive: true });
const file = join(dir, "state.json");
const state = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { enabled: [], active: [], linger: false };
const save = () => writeFileSync(file, JSON.stringify(state));
appendFileSync(join(dir, "calls.log"), `${tool} ${argv.join(" ")}\n`);
const fail = (text, code = 1) => {
  process.stderr.write(`${text}\n`);
  process.exit(code);
};
const unitDir = join(process.env.XDG_CONFIG_HOME ?? "", "systemd", "user");
const has = (u) => existsSync(join(unitDir, u));

if (tool === "loginctl") {
  const [verb] = argv;
  if (verb === "show-user") process.stdout.write(`Linger=${state.linger ? "yes" : "no"}\n`);
  else if (verb === "enable-linger" || verb === "disable-linger") {
    if (process.env.FAKE_LINGER_FAIL) fail("Access denied", 1);
    state.linger = verb === "enable-linger";
    save();
  } else fail(`unknown ${verb}`);
  process.exit(0);
}

if (process.env.FAKE_SYSTEMD_NO_BUS) fail("Failed to connect to bus: No medium found");
const args = argv.filter((a) => a !== "--user");
const verb = args[0];
if (process.env.FAKE_SYSTEMD_FAIL === verb) fail(`Failed to ${verb}: fake failure`);
const unit = args.slice(1).find((a) => !a.startsWith("-"));
const need = () => {
  if (!has(unit)) fail(`Unit ${unit} does not exist`, 5);
};
switch (verb) {
  case "show": {
    if (!unit) {
      process.stdout.write("Version=255\n");
      break;
    }
    const wanted = args.flatMap((a, i) => (args[i - 1] === "-p" ? [a] : []));
    const active = state.active.includes(unit);
    const timer = unit.endsWith(".timer");
    const all = {
      LoadState: has(unit) ? "loaded" : "not-found",
      ActiveState: active ? "active" : "inactive",
      SubState: active ? (timer ? "waiting" : "running") : "dead",
      MainPID: active && !timer && !unit.startsWith("scf-") ? "0" : active && unit === "scf-server.service" ? "4242" : "0",
      UnitFileState: state.enabled.includes(unit) ? "enabled" : "disabled",
      Result: "success",
    };
    process.stdout.write(wanted.map((k) => `${k}=${all[k] ?? ""}\n`).join(""));
    break;
  }
  case "daemon-reload":
  case "reset-failed":
    break;
  case "enable":
    need();
    if (!state.enabled.includes(unit)) state.enabled.push(unit);
    save();
    break;
  case "disable":
    state.enabled = state.enabled.filter((u) => u !== unit);
    if (args.includes("--now")) state.active = state.active.filter((u) => u !== unit);
    save();
    break;
  case "start":
  case "restart":
    need();
    if (!state.active.includes(unit)) state.active.push(unit);
    save();
    break;
  case "stop":
    state.active = state.active.filter((u) => u !== unit);
    save();
    break;
  default:
    fail(`Unknown command verb ${verb}.`);
}
