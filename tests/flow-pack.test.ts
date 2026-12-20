// The real chain: npm packs a small package that uses scripts/flow-output.mjs, while a real generator process writes it.
// Each side stops at a gate file, so the two overlap without any fixed wait.
// test-budget: over 20 s, as every case starts real npm processes (seconds each); the details are in flow-output.test.ts.
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MARKER, PACK_LOCK } from "../scripts/flow-output.mjs";

const flowText = (name: string, gen: string) => `name: ${name}\nsteps:\n  - {id: a, type: shell, run: 'true'}\n# ${gen}\n`;

const WAIT = `import { existsSync, writeFileSync } from "node:fs";
/** The names of the gates this run holds, from HOLD (a comma-separated list). */
export const held = (name) => (process.env.HOLD ?? "").split(",").includes(name);
export function gate(name) {
  writeFileSync("at-" + name, "");
  const cell = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; !existsSync("go-" + name); i++) {
    if (i > 3000) throw new Error("gate " + name + " was not opened");
    Atomics.wait(cell, 0, 0, 10);
  }
}
`;
/** Runs as npm's prepare, which is between prepack and the archive. */
const HOLD = `import { gate, held } from "./wait.mjs";
if (held("pack")) gate("pack");
`;
const generatorOf = (module: string) => `import { resolve } from "node:path";
import { commitOutputs, realIo } from "./scripts/${module}";
import { gate, held } from "./wait.mjs";
const text = (name) => "name: " + name + "\\nsteps:\\n  - {id: a, type: shell, run: 'true'}\\n# new\\n";
const outputs = ["a", "b"].map((name) => ({ name, path: resolve("flows", name + ".yaml"), label: name + ".yaml", text: text(name) }));
const seen = new Set();
const once = (name) => { if (held(name) && !seen.has(name)) { seen.add(name); gate(name); } };
commitOutputs(outputs, {
  ...realIo,
  writeFile: (p, t) => {
    realIo.writeFile(p, t);
    if (p.includes(".generation-lock-")) once("lock"); // the lock is in the folder now
    else if (p.includes(".tmp-")) once("write");
  },
  rename: (from, to) => { once("rename"); realIo.rename(from, to); },
});
`;

/** npm itself, not a wrapper that may be first on the PATH. */
const NPM = process.env.npm_execpath ?? join(dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");

let pkg: string;
let children: ChildProcess[];

/** Runs a script of the probe package; `holds` names the gates it stops at (see WAIT). */
function run(args: string[], holds: string[] = []) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("npm_") && k !== "INIT_CWD"));
  Object.assign(env, { HOME: join(pkg, "..", "home"), npm_config_cache: join(pkg, "..", "cache"), npm_config_update_notifier: "false", HOLD: holds.join(",") });
  const child = spawn(process.execPath, args, { cwd: pkg, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  let ended = false;
  const done = new Promise<{ code: number | null; out: string }>((ok) => child.on("close", (code) => { ended = true; ok({ code, out }); }));
  /** Resolves when the process stands at the gate; fails when it ends before. */
  const at = async (name: string) => {
    while (!existsSync(join(pkg, `at-${name}`))) {
      if (ended) throw new Error(`ended before "${name}": ${out}`);
      await new Promise((ok) => setTimeout(ok, 10));
    }
  };
  return { child, done, at };
}
const pack = (holds: string[] = []) => run([NPM, "pack"], holds);
const generate = (holds: string[] = []) => run(["generate.mjs"], holds);
/** A generator of the version before #1613, loaded before the code was updated. */
const generateOld = () => run(["generate-old.mjs"]);
const generationLocks = () => readdirSync(join(pkg, "flows")).filter((n) => n.startsWith(".generation-lock-"));
const tarList = () => tar("-tzf", "pack-probe-1.0.0.tgz");
const open = (name: string) => writeFileSync(join(pkg, `go-${name}`), "");
const lock = () => join(pkg, PACK_LOCK);
const tar = (...args: string[]) => execFileSync("tar", args, { cwd: pkg, encoding: "utf8" });
const flowsInArchive = () => ["a", "b"].map((n) => tar("-xzOf", "pack-probe-1.0.0.tgz", `package/flows/${n}.yaml`));

beforeEach(() => {
  children = [];
  pkg = join(mkdtempSync(join(tmpdir(), "flow-pack-")), "pkg");
  for (const d of ["flows", "scripts", "node_modules"]) mkdirSync(join(pkg, d), { recursive: true });
  const scripts = { prepack: "node scripts/flow-output.mjs prepack $PPID", prepare: "node hold.mjs", postpack: "node scripts/flow-output.mjs postpack $PPID" };
  // The same exclusion as the repository's package.json: a generation lock is never archived.
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "pack-probe", version: "1.0.0", files: ["flows", "!flows/.generation-lock-*"], scripts }));
  copyFileSync("scripts/flow-output.mjs", join(pkg, "scripts", "flow-output.mjs"));
  symlinkSync(resolve("node_modules/yaml"), join(pkg, "node_modules", "yaml"), "junction");
  writeFileSync(join(pkg, "wait.mjs"), WAIT);
  writeFileSync(join(pkg, "hold.mjs"), HOLD);
  copyFileSync("tests/fixtures/flow-output-before-1613.mjs", join(pkg, "scripts", "old-flow-output.mjs"));
  writeFileSync(join(pkg, "generate.mjs"), generatorOf("flow-output.mjs"));
  writeFileSync(join(pkg, "generate-old.mjs"), generatorOf("old-flow-output.mjs"));
  // For a hook that has no `ps`, or one that always fails.
  for (const d of ["no-ps", "bad-ps"]) mkdirSync(join(pkg, d));
  writeFileSync(join(pkg, "bad-ps", "ps"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  for (const n of ["a", "b"]) writeFileSync(join(pkg, "flows", `${n}.yaml`), flowText(n, "old"));
});
afterEach(() => {
  for (const child of children) {
    try {
      process.kill(-child.pid!, "SIGKILL"); // the whole group: npm and its scripts
    } catch {
      // ended already
    }
  }
  rmSync(dirname(pkg), { recursive: true, force: true });
});

// The owner of a pack lock cannot be told on Windows.
describe.skipIf(process.platform === "win32")("npm pack and a generator", { timeout: 60_000 }, () => {
  it("locks out a generator and a second pack until the archive is made", async () => {
    const first = pack(["pack"]);
    await first.at("pack");
    expect(JSON.parse(readFileSync(lock(), "utf8")).owner).toBe(first.child.pid);

    const generator = await generate().done;
    expect(generator.code).not.toBe(0);
    expect(generator.out).toContain("a package is being made");
    const second = await pack().done;
    expect(second.code).not.toBe(0);
    expect(second.out).toContain("another package is being made");

    open("pack");
    expect(await first.done).toMatchObject({ code: 0 });
    expect(existsSync(lock())).toBe(false);
    expect(flowsInArchive()).toEqual([flowText("a", "old"), flowText("b", "old")]);
    expect(tarList()).not.toMatch(/tmp-|generation/);
  });

  it("keeps a generator's lock out of an archive made while the generator is paused after it", async () => {
    // Pack holds in prepare; the generator is paused right after it made its lock file in flows/, and the archive
    // lists the folder while that file is there.
    const first = pack(["pack"]);
    await first.at("pack");
    const generator = generate(["lock"]);
    await generator.at("lock");
    open("pack");
    expect(await first.done).toMatchObject({ code: 0 });
    expect(tarList()).not.toMatch(/generation-lock/);
    open("lock");
    expect(await generator.done).toMatchObject({ code: 0 });
  });

  it("refuses to pack while a generator writes, before and during its renames", async () => {
    // Held after its lock file, before any staged file: the live generator is the reason.
    const generator = generate(["lock", "write", "rename"]);
    await generator.at("lock");
    const early = await pack().done;
    expect(early.code).not.toBe(0);
    expect(early.out).toContain("npm run flows is writing");
    expect(existsSync(lock())).toBe(false);

    open("lock");
    await generator.at("write");
    open("write");
    await generator.at("rename");
    const during = await pack().done;
    expect(during.code).not.toBe(0);
    expect(during.out).toContain(MARKER);
    expect(existsSync(lock())).toBe(false);

    open("rename");
    expect(await generator.done).toMatchObject({ code: 0 });
    expect(await pack().done).toMatchObject({ code: 0 });
    expect(flowsInArchive()).toEqual([flowText("a", "new"), flowText("b", "new")]);
  });

  it("lets a generator run after a pack was killed, and asks a person to remove its lock before the next pack", async () => {
    const first = pack(["pack"]);
    await first.at("pack");
    process.kill(-first.child.pid!, "SIGKILL");
    await first.done;
    expect(existsSync(lock())).toBe(true);

    expect(await generate().done).toMatchObject({ code: 0 });
    const next = await pack().done;
    expect(next.code).not.toBe(0);
    expect(next.out).toContain("if none runs, delete");
  });

  it("locks out a generator of the previous version until the archive is made", async () => {
    const first = pack(["pack"]);
    await first.at("pack");
    const old = await generateOld().done;
    expect(old.code).not.toBe(0);
    expect(old.out).toContain(`another run is writing the flows (process ${first.child.pid})`);

    open("pack");
    expect(await first.done).toMatchObject({ code: 0 });
    expect(existsSync(lock())).toBe(false);
    expect(generationLocks()).toEqual([]);
    expect(flowsInArchive()).toEqual([flowText("a", "old"), flowText("b", "old")]);
    expect(tarList()).not.toMatch(/generation/);
    expect(await generateOld().done).toMatchObject({ code: 0 });
  });

  it("passes and cleans up when npm keeps each hook's shell and ps fails in both hooks", async () => {
    const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
    // `exit $?` keeps the shell between npm and node.
    for (const hook of ["prepack", "postpack"]) manifest.scripts[hook] = `PATH="$PWD/bad-ps" "$npm_node_execpath" scripts/flow-output.mjs ${hook} $PPID; exit $?`;
    writeFileSync(join(pkg, "package.json"), JSON.stringify(manifest));
    const first = pack(["pack"]);
    await first.at("pack");
    expect(JSON.parse(readFileSync(lock(), "utf8")).owner).toBe(first.child.pid);
    expect((await generateOld().done).code).not.toBe(0);

    open("pack");
    expect(await first.done).toMatchObject({ code: 0 });
    expect(existsSync(lock())).toBe(false);
    expect(generationLocks()).toEqual([]);
  });

  it.each([
    ["prepack", "no-ps"],
    ["postpack", "bad-ps"],
  ])("stays locked and passes when %s alone has %s", async (hook, path) => {
    const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
    manifest.scripts[hook] = `PATH="$PWD/${path}" "$npm_node_execpath" scripts/flow-output.mjs ${hook}`;
    writeFileSync(join(pkg, "package.json"), JSON.stringify(manifest));
    const first = pack(["pack"]);
    await first.at("pack");
    expect((await generateOld().done).code).not.toBe(0);

    open("pack");
    expect(await first.done).toMatchObject({ code: 0 });
    expect(existsSync(lock())).toBe(false);
    expect(generationLocks()).toEqual([]);
  });
});
