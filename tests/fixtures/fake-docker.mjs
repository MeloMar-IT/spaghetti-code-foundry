// A fake `docker` for the container service tests (#1450). Run as `node fake-docker.mjs <docker arguments>`.
// FAKE_DOCKER_LOG: a file; every call appends its argument list as one JSON line.
// FAKE_DOCKER_STATE: a JSON file { next: number, boxes: { [name]: { id, status, labels, networks, exitCode?, oomKilled? } }, networks: { [name]: { internal, driver, labels, options } } }.
// FAKE_DOCKER_FAIL=<command>: that command fails like a stopped daemon (not "No such object").
// FAKE_DOCKER_FAIL_AFTER=<command>: `run` makes the container and then fails (an unknown outcome).
// FAKE_DOCKER_DELAY_MS: `run` waits that long first.
// `exec … step <id>` (#1466): fails when the container is missing or not running. FAKE_DOCKER_HOLD=<file>: the step runs until that file
// exists (a test releases it), a `cancel` of the step is made (exit 143), or the container is gone (exit 137); without it the step
// ends at once. It ends with FAKE_DOCKER_EXEC_CODE (default 0). `exec … cancel <id>` marks the step as cancelled.
// Networks (#1468): `network create/inspect/connect/rm/ls`, `create` and `start` for the proxy; a proxy prints `listening 3128` in its logs.
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

const argv = process.argv.slice(2);
const env = process.env;
if (env.FAKE_DOCKER_LOG) appendFileSync(env.FAKE_DOCKER_LOG, `${JSON.stringify(argv)}\n`);

const stateFile = env.FAKE_DOCKER_STATE;
const load = () => {
  const s = stateFile && existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { next: 1, boxes: {} };
  s.networks ??= {};
  return s;
};
// atomic: a step that waits reads the file while other calls write it
const save = (s) => {
  if (!stateFile) return;
  writeFileSync(`${stateFile}.${process.pid}.tmp`, JSON.stringify(s));
  renameSync(`${stateFile}.${process.pid}.tmp`, stateFile);
};
const fail = (text, code = 1) => {
  process.stderr.write(`${text}\n`);
  process.exit(code);
};
const labelsOf = (args) => {
  const labels = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== "--label") continue;
    const [k, ...v] = args[i + 1].split("=");
    labels[k] = v.join("=");
  }
  return labels;
};
const after = (flag) => argv[argv.indexOf(flag) + 1] ?? "";

const cmd = argv[0];
if (env.FAKE_DOCKER_FAIL === cmd) fail("Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?");

const state = load();
const last = argv[argv.length - 1];

if (cmd === "run" || cmd === "create") {
  const name = after("--name");
  const net = after("--network");
  const delay = Number.parseInt(env.FAKE_DOCKER_DELAY_MS ?? "0", 10);
  if (cmd === "run" && delay > 0) await new Promise((r) => setTimeout(r, delay));
  if (state.boxes[name]) fail(`docker: Error response from daemon: Conflict. The container name "/${name}" is already in use.`, 125);
  if (net && !state.networks[net]) fail(`docker: Error response from daemon: network ${net} not found.`, 125);
  const id = `id${String(state.next++).padStart(4, "0")}`;
  state.boxes[name] = { id, status: cmd === "run" ? "running" : "created", labels: labelsOf(argv), networks: net ? [net] : [] };
  save(state);
  if (cmd === "run" && env.FAKE_DOCKER_FAIL_AFTER === "run") fail("context deadline exceeded");
  process.stdout.write(`${id}\n`);
} else if (cmd === "start") {
  if (!state.boxes[last]) fail(`Error: No such container: ${last}`);
  state.boxes[last].status = "running";
  save(state);
  process.stdout.write(`${last}\n`);
} else if (cmd === "rm") {
  delete state.boxes[last];
  save(state);
} else if (cmd === "inspect") {
  const box = state.boxes[last];
  if (!box) fail(`Error: No such object: ${last}`);
  const format = after("--format");
  if (format.includes(".Id")) process.stdout.write(`${box.id} ${box.status} ${box.labels["scf.deadline"] ?? ""} ${box.exitCode ?? 0} ${box.oomKilled === true}\n`);
  else if (format.includes("scf.install")) process.stdout.write(`${box.labels["scf.install"] ?? ""} ${box.labels["scf.run"] ?? ""} ${box.status}\n`);
  else process.stdout.write(`${box.status}\n`);
} else if (cmd === "exec") {
  const name = argv[argv.indexOf("--user") + 2];
  const at = argv.findIndex((a) => a === "step" || a === "cancel" || a === "credentials");
  const mode = argv[at];
  const stepId = argv[at + 1];
  const box = state.boxes[name];
  if (!box || box.status !== "running") fail(`Error response from daemon: No such container: ${name}`);
  if (mode === "cancel") {
    writeFileSync(`${stateFile}.cancel.${stepId}`, "");
  } else if (mode === "step") {
    const hold = env.FAKE_DOCKER_HOLD;
    if (hold) writeFileSync(`${stateFile}.held.${stepId}`, ""); // a test waits for this: the step is running and holds
    // a bounded wait, so a test that forgets its release does not hang
    for (let i = 0; hold && i < 1000 && !existsSync(hold); i++) {
      if (existsSync(`${stateFile}.cancel.${stepId}`)) process.exit(143);
      const now = load().boxes[name];
      if (!now || now.status !== "running") process.exit(137);
      await new Promise((r) => setTimeout(r, 20));
    }
    process.exit(Number.parseInt(env.FAKE_DOCKER_EXEC_CODE ?? "0", 10));
  }
} else if (cmd === "logs") {
  if (!state.boxes[last]) fail(`Error: No such container: ${last}`);
  if (last.endsWith(".egress")) process.stdout.write("listening 3128\n");
  else {
    const n = Number.parseInt(after("--tail"), 10);
    for (let i = 1; i <= n; i++) process.stdout.write(`line ${i}\n`);
  }
} else if (cmd === "ps") {
  const filter = after("--filter");
  const want = filter.replace(/^label=/, "");
  for (const [name, box] of Object.entries(state.boxes)) {
    if (want === "" || `scf.install=${box.labels["scf.install"]}` === want) process.stdout.write(`${name}\n`);
  }
} else if (cmd === "network") {
  const sub = argv[1];
  if (sub === "create") {
    if (state.networks[last]) fail(`Error response from daemon: network with name ${last} already exists`);
    const options = {};
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] !== "--opt") continue;
      const [k, ...v] = argv[i + 1].split("=");
      options[k] = v.join("=");
    }
    state.networks[last] = { internal: argv.includes("--internal"), driver: after("--driver") || "bridge", labels: labelsOf(argv), options };
    save(state);
    process.stdout.write(`${last}\n`);
  } else if (sub === "inspect") {
    const n = state.networks[last];
    if (!n) fail(`Error: No such network: ${last}`);
    process.stdout.write(`${n.internal} ${n.driver} ${n.labels["scf.install"] ?? ""} ${n.labels["scf.run"] ?? ""} ${n.options["com.docker.network.bridge.inhibit_ipv4"] ?? ""} ${n.options["com.docker.network.bridge.enable_icc"] ?? ""}\n`);
  } else if (sub === "connect") {
    const box = state.boxes[last];
    if (!state.networks[argv[2]]) fail(`Error response from daemon: network ${argv[2]} not found`);
    if (!box) fail(`Error: No such container: ${last}`);
    box.networks = [...(box.networks ?? []), argv[2]];
    save(state);
  } else if (sub === "rm") {
    if (!state.networks[last]) fail(`Error: No such network: ${last}`);
    if (Object.values(state.boxes).some((b) => (b.networks ?? []).includes(last))) fail(`Error response from daemon: network ${last} has active endpoints`);
    delete state.networks[last];
    save(state);
  } else if (sub === "ls") {
    const wanted = argv.flatMap((a, i) => (argv[i - 1] === "--filter" ? [a.replace(/^label=/, "")] : []));
    for (const [name, n] of Object.entries(state.networks)) {
      if (wanted.every((w) => n.labels[w.split("=")[0]] === w.slice(w.indexOf("=") + 1))) process.stdout.write(`${name}\n`);
    }
  } else fail(`unknown command network ${sub}`);
} else {
  fail(`unknown command ${cmd}`);
}
