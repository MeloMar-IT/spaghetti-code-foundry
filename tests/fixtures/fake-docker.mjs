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
// Images (#1461): `image inspect <ref>` (prints the id, or "No such image"), `pull <ref>` and `build … --tag <ref>` keep { id, labels, buildArgs }
// in state.images[ref]; `tag <from> <to>` copies a tag and `image rm <ref>` removes one. FAKE_DOCKER_FAIL=pull|build|tag fails that command;
// FAKE_DOCKER_FAIL=inspect-after-build fails `image inspect` once a build ran.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

// the id Docker gives a reference that is not an id yet: a name's hash (the same rule as tests/containers-helpers.ts)
const imageIdOf = (ref) => `sha256:${createHash("sha256").update(ref).digest("hex")}`;

const argv = process.argv.slice(2);
const env = process.env;
if (env.FAKE_DOCKER_LOG) appendFileSync(env.FAKE_DOCKER_LOG, `${JSON.stringify(argv)}\n`);

const stateFile = env.FAKE_DOCKER_STATE;
const load = () => {
  const s = stateFile && existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { next: 1, boxes: {} };
  s.networks ??= {};
  s.images ??= {};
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
// ids and names (#1512): a container's full id is a 64-character hex id (a short seeded id is hashed); a network's id is the hash of its name.
// Every command that takes a container or a network accepts the id or the name.
const fullId = (id) => (/^[a-f0-9]{64}$/.test(id) ? id : createHash("sha256").update(`box:${id}`).digest("hex"));
const netIdOf = (name) => createHash("sha256").update(`net:${name}`).digest("hex");
const boxName = (st, ref) => (st.boxes[ref] ? ref : Object.keys(st.boxes).find((n) => fullId(st.boxes[n].id) === ref));
const netName = (st, ref) => (st.networks[ref] ? ref : Object.keys(st.networks).find((n) => netIdOf(n) === ref));
const filtersOf = (args) =>
  args.flatMap((a, i) => {
    if (args[i - 1] !== "--filter" || !a.startsWith("label=")) return [];
    const kv = a.slice("label=".length);
    const eq = kv.indexOf("=");
    return [[kv.slice(0, eq), kv.slice(eq + 1)]];
  });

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
  // the image the container was made from (#1462): `inspect --format {{.Image}}` answers its id
  state.boxes[name] = { id, status: cmd === "run" ? "running" : "created", labels: labelsOf(argv), networks: net ? [net] : [], image: argv[argv.indexOf("--entrypoint") + 2] };
  save(state);
  if (cmd === "run" && env.FAKE_DOCKER_FAIL_AFTER === "run") fail("context deadline exceeded");
  process.stdout.write(`${fullId(id)}\n`);
} else if (cmd === "start") {
  const target = boxName(state, last);
  if (!target) fail(`Error: No such container: ${last}`);
  state.boxes[target].status = "running";
  save(state);
  process.stdout.write(`${last}\n`);
} else if (cmd === "rm") {
  const target = boxName(state, last);
  if (!target) fail(`Error: No such container: ${last}`);
  delete state.boxes[target];
  save(state);
} else if (cmd === "inspect") {
  const box = state.boxes[boxName(state, last) ?? ""];
  if (!box) fail(`error: no such object: ${last}`); // as Docker 29 writes it
  const format = after("--format");
  if (format === "{{.Image}}") process.stdout.write(`${box.image?.startsWith("sha256:") ? box.image : imageIdOf(box.image ?? "")}\n`);
  else if (format.includes(".Id")) process.stdout.write(`${fullId(box.id)} ${box.status} ${box.labels["scf.deadline"] ?? ""} ${box.exitCode ?? 0} ${box.oomKilled === true}\n`);
  else process.stdout.write(`${box.status}\n`);
} else if (cmd === "exec") {
  const name = argv[argv.indexOf("--user") + 2];
  const at = argv.findIndex((a) => a === "step" || a === "cancel" || a === "credentials");
  const mode = argv[at];
  const stepId = argv[at + 1];
  const box = state.boxes[boxName(state, name) ?? ""];
  if (!box || box.status !== "running") fail(`Error response from daemon: No such container: ${name}`);
  if (mode === "cancel") {
    writeFileSync(`${stateFile}.cancel.${stepId}`, "");
  } else if (mode === "step") {
    const hold = env.FAKE_DOCKER_HOLD;
    if (hold) writeFileSync(`${stateFile}.held.${stepId}`, ""); // a test waits for this: the step is running and holds
    // a bounded wait, so a test that forgets its release does not hang
    for (let i = 0; hold && i < 1000 && !existsSync(hold); i++) {
      if (existsSync(`${stateFile}.cancel.${stepId}`)) process.exit(143);
      const reloaded = load();
      const now = reloaded.boxes[boxName(reloaded, name) ?? ""];
      if (!now || now.status !== "running") process.exit(137);
      await new Promise((r) => setTimeout(r, 20));
    }
    process.exit(Number.parseInt(env.FAKE_DOCKER_EXEC_CODE ?? "0", 10));
  }
} else if (cmd === "logs") {
  const logged = state.boxes[boxName(state, last) ?? ""];
  if (!logged) fail(`Error: No such container: ${last}`);
  if (logged.labels["scf.role"] === "egress") process.stdout.write("listening 3128\n");
  else {
    const n = Number.parseInt(after("--tail"), 10);
    for (let i = 1; i <= n; i++) process.stdout.write(`line ${i}\n`);
  }
} else if (cmd === "ps") {
  // `ps -a --no-trunc --filter label=k=v … --format "<id> <names> <run label> <role label>"`: every filter must match
  const wanted = filtersOf(argv);
  for (const [name, box] of Object.entries(state.boxes)) {
    if (wanted.every(([k, v]) => box.labels[k] === v)) process.stdout.write(`${fullId(box.id)} ${name} ${box.labels["scf.run"] ?? ""} ${box.labels["scf.role"] ?? ""}\n`);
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
    const n = state.networks[netName(state, last) ?? ""];
    if (!n) fail(`Error: No such network: ${last}`);
    process.stdout.write(`${n.internal} ${n.driver} ${n.labels["scf.install"] ?? ""} ${n.labels["scf.run"] ?? ""} ${n.options["com.docker.network.bridge.inhibit_ipv4"] ?? ""} ${n.options["com.docker.network.bridge.enable_icc"] ?? ""}\n`);
  } else if (sub === "connect") {
    const box = state.boxes[boxName(state, last) ?? ""];
    if (!state.networks[argv[2]]) fail(`Error response from daemon: network ${argv[2]} not found`);
    if (!box) fail(`Error: No such container: ${last}`);
    box.networks = [...(box.networks ?? []), argv[2]];
    save(state);
  } else if (sub === "rm") {
    const target = netName(state, last);
    if (!target) fail(`Error: No such network: ${last}`);
    if (Object.values(state.boxes).some((b) => (b.networks ?? []).includes(target))) fail(`Error response from daemon: network ${last} has active endpoints`);
    delete state.networks[target];
    save(state);
  } else if (sub === "ls") {
    const wanted = filtersOf(argv);
    for (const [name, n] of Object.entries(state.networks)) {
      if (wanted.every(([k, v]) => n.labels[k] === v)) process.stdout.write(`${netIdOf(name)} ${name} ${n.labels["scf.run"] ?? ""}\n`);
    }
  } else fail(`unknown command network ${sub}`);
} else if (cmd === "image" && argv[1] === "inspect") {
  // an image check fails once a build ran when FAKE_DOCKER_FAIL=inspect-after-build
  if (env.FAKE_DOCKER_FAIL === "inspect-after-build" && (state.builds ?? 0) > 0) fail("Error response from daemon: the daemon went away");
  // a reference, or the id of an image (#1462): a run pins the id
  const img = state.images[last] ?? Object.values(state.images).find((i) => i.id === last);
  if (!img) fail(`Error response from daemon: No such image: ${last}`);
  // `--format {{index .Config.Labels "<key>"}}` (#1463): the value of that label, empty when the image has none
  const format = after("--format");
  const asked = /Config\.Labels "([^"]+)"/.exec(format);
  if (asked) process.stdout.write(`${img.labels?.[asked[1]] ?? ""}\n`);
  else process.stdout.write(`${img.id}\n`);
} else if (cmd === "image" && argv[1] === "ls") {
  // `image ls` (#1463): `<repository>:<tag> <id>` of the run images and their claim tags
  for (const [ref, i] of Object.entries(state.images)) if (/^scf-run(-claim)?:/.test(ref)) process.stdout.write(`${ref} ${i.id}\n`);
} else if (cmd === "image" && argv[1] === "rm") {
  if (!state.images[last]) fail(`Error response from daemon: No such image: ${last}`);
  delete state.images[last];
  save(state);
} else if (cmd === "tag") {
  // `tag <from> <to>`: the tag moves to the same image (the promotion of a candidate)
  const from = argv[1];
  if (!state.images[from]) fail(`Error response from daemon: No such image: ${from}`);
  state.images[argv[2]] = { ...state.images[from] };
  save(state);
} else if (cmd === "pull") {
  state.images[last] = state.images[last] ?? { id: "sha256:base" };
  save(state);
  process.stdout.write(`${last}\n`);
} else if (cmd === "build") {
  // tags only when the build works (FAKE_DOCKER_FAIL=build makes it fail before that)
  const tag = after("--tag");
  state.builds = (state.builds ?? 0) + 1;
  const buildArgs = argv.flatMap((a, i) => (argv[i - 1] === "--build-arg" ? [a] : []));
  state.images[tag] = { id: `sha256:built${state.builds}`, labels: labelsOf(argv), buildArgs };
  save(state);
  process.stdout.write(`${state.images[tag].id}\n`);
} else {
  fail(`unknown command ${cmd}`);
}
