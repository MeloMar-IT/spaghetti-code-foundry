// install.sh: the installer for a Mac, a Linux machine and the server in Docker. Only dry runs: nothing is installed in a test.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, chmodSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = new URL("../install.sh", import.meta.url).pathname;
const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

/** The system tools the script uses on its way: linked into the fake folder, so that a docker or node of the machine is never found. */
const BASICS = ["uname", "dirname", "readlink", "mkdir", "ln", "chmod", "cat", "grep", "head", "sed", "id", "sleep", "rm", "tr", "cut", "printf", "date", "sh"];
const which = (name: string): string | undefined => {
  for (const d of ["/usr/bin", "/bin", "/usr/local/bin"]) {
    const r = spawnSync("test", ["-x", `${d}/${name}`]);
    if (r.status === 0) return `${d}/${name}`;
  }
  return undefined;
};

/** Runs the installer with a clean environment. `bin` holds fake programs (name -> script text). */
function sh(args: string[], bin: Record<string, string> = {}): { code: number; out: string; err: string } {
  const root = mkdtempSync(join(tmpdir(), "scf-install-"));
  dirs.push(root);
  const fake = join(root, "bin");
  mkdirSync(fake);
  for (const name of BASICS) {
    const path = which(name);
    if (path && !(name in bin)) symlinkSync(path, join(fake, name));
  }
  for (const [name, text] of Object.entries(bin)) {
    writeFileSync(join(fake, name), `#!/bin/sh\n${text}\n`);
    chmodSync(join(fake, name), 0o755);
  }
  const r = spawnSync("/bin/sh", [SCRIPT, ...args], {
    encoding: "utf8",
    env: { PATH: fake, HOME: root },
  });
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}
const NODE = { node: 'case "$*" in *versions*) echo 22;; *) echo v22;; esac', npm: "exit 0", git: "exit 0" };
const DOCKER = { docker: "exit 0", openssl: "echo abc", git: "exit 0" };

describe("install.sh", () => {
  it("prints its usage and refuses what it does not know", () => {
    expect(sh(["--help"]).out).toContain("--mode mac|linux|docker");
    const bad = sh(["--frobnicate"]);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("unknown option");
  });

  it("checks its numbers and names before it does anything", () => {
    expect(sh(["--mode", "docker", "--port", "abc", "--dry-run"], DOCKER).err).toContain("--port must be a number");
    expect(sh(["--mode", "docker", "--port", "70000", "--dry-run"], DOCKER).err).toContain("between 1 and 65535");
    expect(sh(["--mode", "docker", "--ref", "x;rm -rf /", "--dry-run"], DOCKER).err).toContain("--ref has characters");
    expect(sh(["--mode", "solaris", "--dry-run"], DOCKER).err).toContain("--mode must be mac, linux or docker");
  });

  it("says what is missing instead of failing later", () => {
    expect(sh(["--mode", "docker", "--dry-run"], { git: "exit 0" }).err).toContain("docker is missing");
    expect(sh(["--mode", "docker", "--dry-run"], { git: "exit 0", docker: "exit 1" }).err).toContain("Docker Compose is missing");
    const os = process.platform === "darwin" ? "mac" : "linux";
    expect(sh(["--mode", os, "--dry-run"], { git: "exit 0" }).err).toMatch(/Node\.js 22 or newer/);
  });

  it("a dry run of the docker mode shows the steps in order and changes nothing", () => {
    const r = sh(["--mode", "docker", "--port", "4790", "--dry-run", "--dir", "/nonexistent/scf"], DOCKER);
    expect(r.code).toBe(0);
    const steps = ["git clone", "docker build -q -t ghcr.io/melomar-it/spaghetti-code-foundry:dev-", "openssl rand -hex 32", "SCF_PORT=4790", "docker compose -f compose.yaml up -d --build"];
    let at = -1;
    for (const s of steps) {
      const i = r.out.indexOf(s);
      expect(i, s).toBeGreaterThan(at);
      at = i;
    }
    expect(r.out).toContain("http://localhost:4790");
    expect(r.out).not.toContain("compose.containers.yaml");
  });

  it("--run-containers adds the host side and the overlay file", () => {
    const r = sh(["--mode", "docker", "--run-containers", "--dry-run", "--dir", "/nonexistent/scf", "--data", "/nonexistent/data", "--bin-dir", "/nonexistent/bin"], { ...DOCKER, ...NODE });
    expect(r.code).toBe(0);
    for (const s of ["containers.runs: on", "images build", "containers --tcp 127.0.0.1:4780", "SCF_DATA, SCF_UID, SCF_GID", "-f compose.yaml -f compose.containers.yaml up -d --build"]) expect(r.out, s).toContain(s);
  });

  it("a dry run of the host install links scf where it is told, and never uses sudo", () => {
    const os = process.platform === "darwin" ? "mac" : "linux";
    const r = sh(["--mode", os, "--dry-run", "--bin-dir", "/nonexistent/bin", "--dir", "/nonexistent/scf", "--service"], NODE);
    expect(r.code).toBe(0);
    expect(r.out).toContain("ln -sf /nonexistent/scf/dist/cli.js /nonexistent/bin/scf");
    expect(r.out).toContain("service install");
    expect(r.out).not.toMatch(/sudo/);
  });

  it("does not replace an scf command of another install without --force", () => {
    const os = process.platform === "darwin" ? "mac" : "linux";
    const root = mkdtempSync(join(tmpdir(), "scf-bin-"));
    dirs.push(root);
    spawnSync("ln", ["-s", "/somewhere/else/cli.js", join(root, "scf")]);
    const r = sh(["--mode", os, "--dry-run", "--bin-dir", root, "--dir", "/nonexistent/scf"], NODE);
    expect(r.code).toBe(1);
    expect(r.err).toContain("another install");
    expect(sh(["--mode", os, "--dry-run", "--bin-dir", root, "--dir", "/nonexistent/scf", "--force"], NODE).code).toBe(0);
  });
});
