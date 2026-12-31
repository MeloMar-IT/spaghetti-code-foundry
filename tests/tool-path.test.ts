import { spawnSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { testTempFolder } from "./helpers/test-temp.js";
import { findWorkingGit, gitFirstDir, toolPath, type ToolProbe } from "./helpers/tool-path.js";

type Behaviour = { executable?: boolean; version?: { error?: string; status?: number } };

/** A probe over fake files: no process starts and no file is read. `calls` lists what was run. */
function fakeProbe(files: Record<string, Behaviour>): ToolProbe & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    executable: (file) => files[file]?.executable ?? file in files,
    run(file, args) {
      calls.push(`${file} ${args[0] ?? ""}`);
      const v = files[file]?.version ?? {};
      return { error: v.error, status: v.error === undefined ? (v.status ?? 0) : null };
    },
  };
}

const works = { version: { status: 0 } };
const fails = { version: { status: 1 } };

describe("findWorkingGit (fake probe, no processes)", () => {
  it("skips a git that fails and returns the next one that works", () => {
    const probe = fakeProbe({ "/a/git": fails, "/b/git": works });
    expect(findWorkingGit("/a:/b", probe)).toBe("/b/git");
  });

  it("skips a git that cannot be started or times out, and takes the next one", () => {
    const probe = fakeProbe({ "/a/git": { version: { error: "spawn ENOEXEC" } }, "/b/git": { version: { error: "ETIMEDOUT" } }, "/c/git": works });
    expect(findWorkingGit("/a:/b:/c", probe)).toBe("/c/git");
  });

  it("skips a git that refuses the diff probe, although --version works", () => {
    const probe = fakeProbe({ "/a/git": works, "/b/git": works });
    const gate: ToolProbe = {
      executable: probe.executable,
      run(file, args) {
        probe.calls.push(`${file} ${args[0] ?? ""}`);
        return file === "/a/git" && args[0] === "diff" ? { error: undefined, status: 126 } : { error: undefined, status: 0 };
      },
    };
    expect(findWorkingGit("/a:/b", gate)).toBe("/b/git");
  });

  it("runs both probes on the git it returns", () => {
    const probe = fakeProbe({ "/a/git": works });
    expect(findWorkingGit("/a", probe)).toBe("/a/git");
    expect(probe.calls).toEqual(["/a/git --version", "/a/git diff"]);
  });

  it("skips empty and missing entries and a git that is not executable", () => {
    const probe = fakeProbe({ "/b/git": works, "/a/git": { executable: false, version: { status: 0 } } });
    expect(findWorkingGit(["", "/missing", "/a", "/b"].join(delimiter), probe)).toBe("/b/git");
  });

  it("throws a clear error that names each git tried and why", () => {
    const probe = fakeProbe({ "/a/git": fails });
    expect(() => findWorkingGit("/a", probe)).toThrow(/no working git on PATH: \/a\/git \(--version exit 1\)/);
    expect(() => findWorkingGit("", probe)).toThrow(/no working git on PATH: none found/);
  });

  it("returns an absolute path for a relative PATH entry", () => {
    const probe = fakeProbe({ [resolve("rel/dir", "git")]: works });
    const found = findWorkingGit("rel/dir", probe);
    expect(isAbsolute(found)).toBe(true);
    expect(found).toBe(resolve("rel/dir", "git"));
  });
});

describe("findWorkingGit and toolPath (real processes)", () => {
  it("finds a real working git on this machine", () => {
    const r = spawnSync(findWorkingGit(), ["--version"], { encoding: "utf8", timeout: 10_000 });
    expect(r.stdout).toMatch(/^git version /);
  });

  it("puts the front folders, the working git, node's folder and the rest in this order", () => {
    expect(toolPath("REST", "/front").split(delimiter)).toEqual(["/front", gitFirstDir(), dirname(process.execPath), "REST"]);
  });

  it("a shell on the toolPath uses the working git even when a broken git comes first", () => {
    const broken = testTempFolder("tp-");
    writeFileSync(join(broken, "git"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(broken, "git"), 0o755);
    const r = spawnSync("/bin/sh", ["-c", "git --version"], { env: { PATH: toolPath(broken) }, encoding: "utf8", timeout: 10_000 });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^git version /);
  });
});
