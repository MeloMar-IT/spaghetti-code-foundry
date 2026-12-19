import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// One real process: only it shows that the start of the command line writes nothing for `scf watch --preview` (#1309).
describe("scf watch --preview", () => {
  it("prints the settings and ends, without moving the old data folder, writing or watching", () => {
    const home = mkdtempSync(join(tmpdir(), "scf-preview-"));
    try {
      const oldDir = join(home, ".claude-factory");
      mkdirSync(join(oldDir, "flows"), { recursive: true });
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(FACTORY_|SCF_)/.test(k)));
      const r = spawnSync(process.execPath, [resolve("dist/cli.js"), "watch", "--var", "github_repo=acme/app", "--every", "5m", "--preview"], {
        encoding: "utf8", timeout: 15_000, cwd: home, env: { ...env, HOME: home },
      });
      expect([r.status, r.stderr]).toEqual([0, ""]);
      expect(r.stdout).toContain("nothing is saved and nothing starts");
      expect(r.stdout).toContain("every: 5m");
      expect(r.stdout).toContain("(the flow's default)");
      expect(r.stdout).not.toContain("watching ");
      expect(existsSync(join(home, ".spaghetti-code-foundry"))).toBe(false);
      expect(readdirSync(home)).toEqual([".claude-factory"]);
      expect(readdirSync(oldDir, { recursive: true })).toEqual(["flows"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("applies the rules between settings: a test command the Foundry cannot read is a problem", () => {
    const home = mkdtempSync(join(tmpdir(), "scf-preview-rules-"));
    try {
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(FACTORY_|SCF_)/.test(k)));
      const r = spawnSync(process.execPath, [resolve("dist/cli.js"), "watch", "--var", "github_repo=acme/app", "--var", "test_cmd=npx vitest run --unknown-1309", "--preview"], {
        encoding: "utf8", timeout: 15_000, cwd: home, env: { ...env, HOME: home },
      });
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("the Foundry cannot read this");
      expect(r.stdout).not.toContain("No problems.");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('checks the variables of "default" against the flow the run uses', () => {
    const home = mkdtempSync(join(tmpdir(), "scf-preview-default-"));
    try {
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(FACTORY_|SCF_)/.test(k)));
      const r = spawnSync(process.execPath, [resolve("dist/cli.js"), "watch", "default", "--var", "github_repo=acme/app", "--var", "risk_threshold=abc", "--preview"], {
        encoding: "utf8", timeout: 15_000, cwd: home, env: { ...env, HOME: home },
      });
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("vars.risk_threshold");
      expect(r.stdout).not.toContain("the flow cannot be loaded");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("a flow that does not exist is a problem and exits 1", () => {
    const home = mkdtempSync(join(tmpdir(), "scf-preview-flow-"));
    try {
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(FACTORY_|SCF_)/.test(k)));
      const r = spawnSync(process.execPath, [resolve("dist/cli.js"), "watch", "no-such-flow-1309", "--var", "github_repo=acme/app", "--preview"], {
        encoding: "utf8", timeout: 15_000, cwd: home, env: { ...env, HOME: home },
      });
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("Problems:");
      expect(r.stdout).toContain("flow: the flow cannot be loaded");
      expect(r.stdout).not.toContain("No problems.");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
