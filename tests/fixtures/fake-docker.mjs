// A fake `docker` for the container service tests (#1450). Run as `node fake-docker.mjs <docker arguments>`.
// FAKE_DOCKER_LOG: a file; every call appends its argument list as one JSON line.
// FAKE_DOCKER_STATE: a JSON file { next: number, boxes: { [name]: { id, status, labels } } }.
// FAKE_DOCKER_FAIL=<command>: that command fails like a stopped daemon (not "No such object").
// FAKE_DOCKER_FAIL_AFTER=<command>: `run` makes the container and then fails (an unknown outcome).
// FAKE_DOCKER_DELAY_MS: `run` waits that long first.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const argv = process.argv.slice(2);
const env = process.env;
if (env.FAKE_DOCKER_LOG) appendFileSync(env.FAKE_DOCKER_LOG, `${JSON.stringify(argv)}\n`);

const stateFile = env.FAKE_DOCKER_STATE;
const load = () => (stateFile && existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { next: 1, boxes: {} });
const save = (s) => stateFile && writeFileSync(stateFile, JSON.stringify(s));
const fail = (text, code = 1) => {
  process.stderr.write(`${text}\n`);
  process.exit(code);
};

const cmd = argv[0];
if (env.FAKE_DOCKER_FAIL === cmd) fail("Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?");

const state = load();
const last = argv[argv.length - 1];

if (cmd === "run") {
  const labels = {};
  let name = "";
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === "--name") name = argv[i + 1];
    if (argv[i] === "--label") {
      const [k, ...v] = argv[i + 1].split("=");
      labels[k] = v.join("=");
    }
  }
  const delay = Number.parseInt(env.FAKE_DOCKER_DELAY_MS ?? "0", 10);
  if (delay > 0) await new Promise((r) => setTimeout(r, delay));
  if (state.boxes[name]) fail(`docker: Error response from daemon: Conflict. The container name "/${name}" is already in use.`, 125);
  const id = `id${String(state.next++).padStart(4, "0")}`;
  state.boxes[name] = { id, status: "running", labels };
  save(state);
  if (env.FAKE_DOCKER_FAIL_AFTER === "run") fail("context deadline exceeded");
  process.stdout.write(`${id}\n`);
} else if (cmd === "rm") {
  delete state.boxes[last];
  save(state);
} else if (cmd === "inspect") {
  const box = state.boxes[last];
  if (!box) fail(`Error: No such object: ${last}`);
  const format = argv[argv.indexOf("--format") + 1] ?? "";
  process.stdout.write(format.includes(".Id") ? `${box.id} ${box.status} ${box.labels["scf.deadline"] ?? ""}\n` : `${box.status}\n`);
} else if (cmd === "logs") {
  const n = Number.parseInt(argv[argv.indexOf("--tail") + 1], 10);
  if (!state.boxes[last]) fail(`Error: No such container: ${last}`);
  for (let i = 1; i <= n; i++) process.stdout.write(`line ${i}\n`);
} else if (cmd === "ps") {
  const filter = argv[argv.indexOf("--filter") + 1] ?? "";
  const want = filter.replace(/^label=/, "");
  for (const [name, box] of Object.entries(state.boxes)) {
    if (want === "" || `scf.install=${box.labels["scf.install"]}` === want) process.stdout.write(`${name}\n`);
  }
} else {
  fail(`unknown command ${cmd}`);
}
