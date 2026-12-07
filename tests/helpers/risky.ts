import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

// A small git repository on a feature branch that changed a risky path, for tools/risky-check.mjs.
const roots: string[] = [];
export const cleanup = () => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
};
export const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "risky-tool-"));
  roots.push(d);
  return d;
};

export interface ProjectOptions {
  /** A fake program on PATH: its name and its shell script. `$CALLED` is a file it may make. */
  runner?: [string, string];
  tests?: string[];
  files?: Record<string, string>;
  config?: string;
  /** Link this repository's node_modules, for a real runner. */
  realModules?: boolean;
}

export function project({ runner, tests = ["a.test.js"], files = {}, config, realModules }: ProjectOptions) {
  const tool = resolve("tools/risky-check.mjs");
  if (!existsSync(resolve("dist/engine/risky-paths.js"))) throw new Error("dist is missing — run `npm run build` first");
  const root = temp();
  const dir = join(root, "repo");
  const runDir = join(root, "run");
  const bin = join(root, "bin");
  const slots = join(root, "slots");
  const called = join(root, "called");
  mkdirSync(bin);
  if (runner) {
    // npx runs the named program of the fake folder
    writeFileSync(join(bin, "npx"), '#!/bin/sh\nexec "$@"\n');
    writeFileSync(join(bin, runner[0]), `#!/bin/sh\n${runner[1]}\n`);
    for (const name of ["npx", runner[0]]) chmodSync(join(bin, name), 0o755);
  }
  const all = {
    ".claude-factory/config.yaml": config ?? `risky_paths:\n  - {name: core, paths: [src/], chain_tests: [${tests.join(", ")}]}\n`,
    "a.test.js": "",
    ".gitignore": "node_modules\n",
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  if (realModules) symlinkSync(resolve("node_modules"), join(dir, "node_modules"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, stdio: "pipe" });
  git("init", "-b", "develop");
  git("add", "-A");
  git("commit", "-m", "base");
  git("checkout", "-b", "feature/x");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "changed.txt"), "x");

  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(FACTORY_|VITEST)/.test(k)));
  return {
    root,
    bin,
    dir,
    runDir,
    slots,
    called,
    report: () => JSON.parse(readFileSync(join(runDir, "risky-check.json"), "utf8")),
    /** Runs the tool; with `killWhen`, stops it with SIGTERM once that file exists. */
    run(cmd: string, o: { env?: Record<string, string>; runDir?: string; killWhen?: string } = {}) {
      const env = { ...base, PATH: `${bin}${delimiter}${process.env.PATH}`, FACTORY_VAR_TEST_SLOTS: "0", FACTORY_TEST_SLOT_POLL_MS: "50", CALLED: called, ...o.env };
      return new Promise<{ out: string; lines: string[]; status: number | null }>((done, fail) => {
        const child = spawn(process.execPath, [tool, o.runDir ?? runDir, slots, cmd], { cwd: dir, env });
        let out = "";
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (out += d));
        const watch = o.killWhen
          ? setInterval(() => {
              if (!existsSync(o.killWhen!)) return;
              clearInterval(watch);
              child.kill("SIGTERM");
            }, 20)
          : undefined;
        child.on("error", fail);
        child.on("close", (status) => {
          clearInterval(watch);
          done({ out, lines: out.trimEnd().split("\n"), status });
        });
      });
    },
  };
}
