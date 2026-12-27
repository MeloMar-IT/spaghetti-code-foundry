import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { UserIo } from "../src/auth/cli.js";
import { pluginsCommand, type PluginsCliOptions } from "../src/plugins/cli.js";

// `scf plugins check` with real child processes (needs `npm run build`, as plugins-startup-process.test.ts does).
// A stuck plugin blocks with Atomics.wait: it stops the loop and uses no CPU.

const root = mkdtempSync(join(tmpdir(), "factory-plugins-check-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const MISBEHAVES = resolve("tests/fixtures/plugins/misbehaves.mjs");
let n = 0;

function setup(mode: string, extra = ""): { opts: PluginsCliOptions; dir: string } {
  const dir = join(root, `t${++n}`);
  mkdirSync(join(dir, "runs"), { recursive: true });
  mkdirSync(join(dir, "repo"), { recursive: true });
  const config = join(dir, "config.yaml");
  writeFileSync(config, `plugins:\n  - module: ${MISBEHAVES}\n    options: { mode: ${mode}${extra} }\n`);
  return { dir, opts: { runsDir: join(dir, "runs"), repo: join(dir, "repo"), configPath: config } };
}

function fakeIo() {
  const out: string[] = [];
  const err: string[] = [];
  const io: UserIo = {
    isTTY: false,
    ask: async () => "",
    askHidden: async () => "",
    readStdinLine: async () => undefined,
    out: (l) => void out.push(l),
    err: (l) => void err.push(l),
  };
  return { io, out, err };
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("scf plugins check in a child process", () => {
  it("keeps stdout for the JSON and sends what the plugin prints to stderr", async () => {
    const s = setup("log");
    const t = fakeIo();
    expect(await pluginsCommand(["check"], { ...s.opts, json: true }, t.io)).toBe(0);
    expect(JSON.parse(t.out.join("\n"))).toMatchObject({ plugins: [{ module: MISBEHAVES }] });
    expect(t.out.join("\n")).not.toContain("misbehaves:");
    const err = t.err.join("\n");
    expect(err).toContain("misbehaves: imported");
    expect(err).toContain("misbehaves: out line");
    expect(err).toContain("misbehaves: err line");
  });

  it("keeps a large print up to the cap, says the rest is left out, and still gives the JSON", async () => {
    const s = setup("big");
    const t = fakeIo();
    expect(await pluginsCommand(["check"], { ...s.opts, json: true }, t.io)).toBe(0);
    expect(JSON.parse(t.out.join("\n"))).toHaveProperty("plugins");
    expect(t.err.some((l) => l.length > 60_000)).toBe(true);
    expect(t.err.at(-1)).toBe("(more plugin output left out)");
  });

  it("stops a plugin that blocks the event loop and says so", async () => {
    const s = setup("block");
    const t = fakeIo();
    expect(await pluginsCommand(["check"], { ...s.opts, checkDeadlineMs: 1500 }, t.io)).toBe(1);
    expect(t.err.join("\n")).toMatch(/the plugins did not finish loading within 1\.5 s/);
    expect(t.out).toEqual([]);
  });

  it("reports a plugin that ends the process", async () => {
    const s = setup("exit");
    const t = fakeIo();
    expect(await pluginsCommand(["check"], s.opts, t.io)).toBe(1);
    expect(t.err.join("\n")).toMatch(/stopped before it finished \(exit code 3\)/);
  });

  it("says the Foundry must be built when the child script is missing", async () => {
    const s = setup("log");
    const t = fakeIo();
    expect(await pluginsCommand(["check"], { ...s.opts, checkScript: join(s.dir, "missing.js") }, t.io)).toBe(1);
    expect(t.err.join("\n")).toContain("needs the built Foundry");
  });

  // the helper processes of the fixture are ended after every test, also when it failed
  const helpers: string[] = [];
  afterEach(() => {
    for (const f of helpers.splice(0)) {
      try {
        process.kill(Number.parseInt(readFileSync(f, "utf8"), 10), "SIGKILL");
      } catch {
        /* never started, or gone already */
      }
    }
  });

  const gone = async (pidFile: string): Promise<boolean> => {
    const pid = Number.parseInt(readFileSync(pidFile, "utf8"), 10);
    // the kill is asynchronous: wait for the process to be gone
    for (let i = 0; i < 100 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50));
    return !alive(pid);
  };

  it("does not wait for a subprocess of a plugin that holds the output pipes, and ends it", async () => {
    const pidFile = join(root, `pid${++n}`);
    helpers.push(pidFile);
    const s = setup("hold", `, pidFile: ${pidFile}`);
    const started = Date.now();
    expect(await pluginsCommand(["check"], s.opts, fakeIo().io)).toBe(0);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(await gone(pidFile)).toBe(true);
  });

  it("ends a subprocess of a plugin that does not use the output pipes", async () => {
    const pidFile = join(root, `pid${++n}`);
    helpers.push(pidFile);
    const s = setup("quiet", `, pidFile: ${pidFile}`);
    expect(await pluginsCommand(["check"], s.opts, fakeIo().io)).toBe(0);
    expect(await gone(pidFile)).toBe(true);
  });

  it("ends a subprocess of a plugin that sends its output to a file", async () => {
    const pidFile = join(root, `pid${++n}`);
    helpers.push(pidFile);
    const s = setup("redirect", `, pidFile: ${pidFile}, logFile: ${join(root, `out${n}.log`)}`);
    expect(await pluginsCommand(["check"], s.opts, fakeIo().io)).toBe(0);
    expect(await gone(pidFile)).toBe(true);
  });

  it("leaves no subprocess behind over repeated checks", async () => {
    const first = join(root, `pid${++n}`);
    const second = join(root, `pid${++n}`);
    helpers.push(first, second);
    const a = setup("quiet", `, pidFile: ${first}`);
    expect(await pluginsCommand(["check"], a.opts, fakeIo().io)).toBe(0);
    const b = setup("quiet", `, pidFile: ${second}`);
    expect(await pluginsCommand(["check"], b.opts, fakeIo().io)).toBe(0);
    expect(await gone(first)).toBe(true);
    expect(await gone(second)).toBe(true);
  });
});
