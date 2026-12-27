import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// Large lane (`npm run test:large`): the dependency check with the real osv-scanner and controlled package files.
// It needs the scanner on PATH and the network (api.osv.dev and the scanner's licence lookup), so it never runs in `npm test`.
// It is skipped only when the scanner is not installed (ENOENT). Any other probe failure fails the test with the probe output.
// Validated with a current osv-scanner v2 release; the arguments are OSV_ALL_ARGS and OSV_LICENCE_ARGS of src/deps/osv.ts.
// Needs `npm run build` first: the tool loads dist/deps/*.js.

const TOOL = resolve("tools/deps-new.mjs");
const probe = spawnSync("osv-scanner", ["--version"], { encoding: "utf8", timeout: 30_000 });
const notInstalled = (probe.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
const SCAN_WAIT_MS = 420_000; // the tool's own scanner limit is 300 s; this leaves time to finish and report

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

const lock = (extra: Record<string, unknown>, root: Record<string, unknown> = {}) =>
  JSON.stringify({ name: "x", lockfileVersion: 3, packages: { "": { name: "x", ...root }, ...extra } });
const entry = (name: string, version: string) => ({
  version,
  resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
});

function project() {
  const root = mkdtempSync(join(tmpdir(), "deps-real-osv-"));
  made.push(root);
  const work = join(root, "work");
  const runDir = join(root, "run");
  const home = join(root, "home");
  for (const d of [work, runDir, home]) mkdirSync(d);
  const put = (path: string, text: string): void => writeFileSync(join(work, path), text);
  const git = (...a: string[]): void => {
    const r = spawnSync("git", a, { cwd: work, encoding: "utf8", timeout: 60_000 });
    if (r.error && "code" in r.error && r.error.code === "ETIMEDOUT") throw new Error(`git ${a[0]} did not finish within 60 s in the test repository`);
    if (r.error || r.status !== 0) throw new Error(`git ${a[0]} failed in the test repository`);
  };
  put("package.json", '{"name":"x"}\n');
  put("package-lock.json", lock({}));
  git("init", "-q", "-b", "develop");
  git("config", "user.name", "t");
  git("config", "user.email", "t@t");
  git("add", ".");
  git("commit", "-qm", "start");
  git("update-ref", "refs/remotes/origin/develop", "HEAD");
  const tool = (extra: Record<string, string> = {}) => {
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) if (k !== "NODE_OPTIONS" && !/^(?:FACTORY_|SCF_|FAKE_OSV)/.test(k)) env[k] = v;
    const r = spawnSync(process.execPath, [TOOL, "check", runDir], {
      cwd: realpathSync(work), env: { ...env, FACTORY_HOME: home, ...extra }, encoding: "utf8", timeout: SCAN_WAIT_MS,
    });
    return { code: r.status, out: String(r.stdout), err: String(r.stderr) };
  };
  return { put, tool };
}

describe.skipIf(notInstalled)("tools/deps-new.mjs with the real osv-scanner", () => {
  it("the scanner installation works", () => {
    expect(probe.status, `osv-scanner --version: ${String(probe.stderr)} ${probe.error?.message ?? ""}`).toBe(0);
  });

  it("a vulnerable package in a lock file is found by the real scanner, with its source", () => {
    const p = project();
    p.put("package-lock.json", lock({ "node_modules/lodash": entry("lodash", "4.17.20") }));
    const t = p.tool();
    const all = t.out + t.err;
    expect(t.code, all).toBe(3);
    expect(t.out).toMatch(/npm:lodash 4\.17\.20 \(package-lock\.json\): known vulnerability GHSA-/);
    expect(all).not.toContain("did not finish");
    expect(all).not.toContain("not a JSON report");
  }, SCAN_WAIT_MS + 30_000);

  it("a range in package.json and its locked version get licence data from the real scanner", () => {
    const p = project();
    p.put("package.json", '{"name":"x","dependencies":{"is-number":"^7.0.0"}}\n');
    p.put("package-lock.json", lock({ "node_modules/is-number": entry("is-number", "7.0.0") }, { dependencies: { "is-number": "^7.0.0" } }));
    const t = p.tool({ FACTORY_VAR_DEPS_LICENCES_REFUSED: "MIT" });
    const all = t.out + t.err;
    expect(t.code, all).toBe(3);
    expect(t.out).toMatch(/licence MIT is refused/i);
    expect(all).not.toContain("Not checked");
    expect(all).not.toContain("no licence data");
    expect(all).not.toContain("did not finish");
  }, SCAN_WAIT_MS + 30_000);
});
