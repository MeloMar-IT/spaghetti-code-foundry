import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { changedFiles, flowFilesToCheck, generateFlows, MAX_SHOWN, runFlowCheck } from "../src/flow/check-changed.js";

const ENV = { FACTORY_VAR_DEVELOP_BRANCH: "develop" };
const flow = (extra: string[] = []) =>
  ["name: x", "steps:", "  - {id: a, type: shell, run: 'true', on_success: end}", ...extra.map((id) => `  - {id: ${id}, type: shell, run: 'true', on_success: end}`), ""].join("\n");
const OWN = ".claude-factory/flows/x.yaml";

let tmp: string;
let work: string;
const git = (...a: string[]) =>
  execFileSync("git", a, { cwd: work, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
const put = (name: string, text: string) => {
  mkdirSync(dirname(join(work, name)), { recursive: true });
  writeFileSync(join(work, name), text);
};
const commit = () => {
  git("add", "-A");
  git("commit", "-qm", "c", "--allow-empty");
};
const base = () => {
  commit();
  git("update-ref", "refs/remotes/origin/develop", "HEAD");
};
const foundry = () => {
  put("src/flow/check.ts", "");
  put("scripts/build-flows.mjs", "");
};

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "flow-changed-"));
  work = join(tmp, "work");
  mkdirSync(work);
  git("init", "-q", "-b", "develop");
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe("changedFiles", () => {
  it("names committed, uncommitted and untracked changes", () => {
    put("a", "1");
    base();
    put("committed", "1");
    commit();
    put("a", "2");
    put("untracked", "1");
    expect(changedFiles(work, "develop")).toEqual(["a", "committed", "untracked"]);
  });

  it("refuses a missing ref, no branch and an option as a branch", () => {
    commit();
    expect(() => changedFiles(work, "develop")).toThrow("no origin/develop to compare with");
    expect(() => changedFiles(work, "")).toThrow("no develop branch set");
    expect(() => changedFiles(work, "-x")).toThrow("bad develop branch name");
  });
});

describe("flowFilesToCheck", () => {
  const changed = [OWN, ".claude-factory/flows/y.yml", ".claude-factory/flows/deep/z.yaml", ".claude-factory/flows/gone.yaml", "flows/f.yaml", "blocks/b.yaml", "other.yaml"];
  beforeEach(() => {
    for (const f of changed) if (!f.includes("gone")) put(f, flow());
  });

  it("takes the repository's flows only", () => {
    expect(flowFilesToCheck(changed, work)).toEqual({ files: [OWN, ".claude-factory/flows/y.yml"], skipped: [], blocksChanged: false });
  });

  it("takes flows/ and notes blocks/ in the Foundry's own repository", () => {
    foundry();
    expect(flowFilesToCheck(changed, work)).toEqual({ files: [OWN, ".claude-factory/flows/y.yml", "flows/f.yaml"], skipped: [], blocksChanged: true });
  });
});

describe("runFlowCheck", () => {
  beforeEach(() => base());

  it("says when no flow changed, and when there is no warning", () => {
    expect(runFlowCheck(work, ENV)).toEqual({ lines: ["flow check: no flow files changed"], unavailable: false });
    put(OWN, flow());
    expect(runFlowCheck(work, ENV)).toEqual({ lines: ["flow check: 1 flow file checked — no warnings"], unavailable: false });
  });

  it("lists warnings and flows that do not parse", () => {
    put(OWN, flow(["lost"]));
    put(".claude-factory/flows/bad.yaml", "steps: [");
    const r = runFlowCheck(work, ENV);
    expect(r.unavailable).toBe(false);
    expect(r.lines[0]).toBe("flow check: 2 flow files checked — 1 warning, 1 not valid");
    expect(r.lines[1]).toMatch(/^ {2}\.claude-factory\/flows\/bad\.yaml: not a valid flow — invalid YAML/);
    expect(r.lines[2]).toBe(`  ${OWN}: nothing reaches step "lost", so it never runs`);
  });

  it("shows at most 15 rows", () => {
    put(OWN, flow(Array.from({ length: MAX_SHOWN + 3 }, (_, i) => `lost${i}`)));
    const { lines } = runFlowCheck(work, ENV);
    expect(lines).toHaveLength(MAX_SHOWN + 2);
    expect(lines.at(-1)).toBe("  … and 3 more — run scf validate <file> to see all");
  });

  it("never throws", () => {
    expect(runFlowCheck(work, {})).toEqual({ lines: ["flow check: could not run — no develop branch set; the full test suite runs"], unavailable: true });
  });

  const secret = () => {
    const outside = join(tmp, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "x.yaml"), flow(["secretstep"]));
    return outside;
  };
  const notChecked = (file: string, reason: string) => {
    const r = runFlowCheck(work, ENV);
    expect(r.unavailable).toBe(true);
    expect(r.lines).toContain(`  ${file}: not checked — ${reason}`);
    expect(r.lines[0]).toContain("not checked; the full test suite runs");
    expect(r.lines.join("\n")).not.toContain("secretstep");
  };

  it("does not read a file that is a link", () => {
    mkdirSync(join(work, dirname(OWN)), { recursive: true });
    symlinkSync(join(secret(), "x.yaml"), join(work, OWN));
    notChecked(OWN, "not a regular file");
  });

  it("does not read through a linked parent folder", () => {
    put(OWN, flow());
    base();
    rmSync(join(work, ".claude-factory", "flows"), { recursive: true });
    symlinkSync(secret(), join(work, ".claude-factory", "flows"));
    notChecked(OWN, "it is behind a link");
  });

  it("does not read a file over 1 MB", () => {
    put(OWN, `${flow(["secretstep"])}#${"x".repeat(1024 * 1024)}`);
    notChecked(OWN, "larger than 1 MB");
  });

  describe("blocks of the Foundry", () => {
    beforeEach(() => {
      foundry();
      // A tiny generator: every block becomes a flow. It uses yaml, as the real one does.
      put("scripts/build-flows.mjs", [
        'import { readdirSync, readFileSync, writeFileSync } from "node:fs";',
        'import { parse } from "yaml";',
        'const root = new URL("../", import.meta.url);',
        'for (const n of readdirSync(new URL("blocks/", root))) {',
        '  const text = readFileSync(new URL("blocks/" + n, root), "utf8"); parse(text);',
        '  writeFileSync(new URL("flows/" + n, root), text);',
        "}",
        "",
      ].join("\n"));
      put("blocks/demo.yaml", flow());
      put("flows/demo.yaml", flow());
      base();
    });

    it("checks the flows the changed block makes, and leaves the checkout as it was", () => {
      put("blocks/demo.yaml", flow(["lost"]));
      const r = runFlowCheck(work, ENV);
      expect(r).toEqual({ lines: ["flow check: 1 flow file checked — 1 warning", '  flows/demo.yaml: nothing reaches step "lost", so it never runs'], unavailable: false });
      expect(readFileSync(join(work, "flows/demo.yaml"), "utf8")).toBe(flow());
      expect(git("status", "--porcelain").trim()).toBe("M blocks/demo.yaml");
    });

    it("cannot run when the flows cannot be generated", () => {
      put("scripts/build-flows.mjs", 'throw new Error("boom");\n');
      put("blocks/demo.yaml", flow(["lost"]));
      const r = runFlowCheck(work, ENV);
      expect(r.unavailable).toBe(true);
      expect(r.lines).toEqual(["flow check: could not run — flows could not be generated from blocks/ (Error: boom); the full test suite runs"]);
    });

    it("keeps the warnings already found when the generation fails", () => {
      put("scripts/build-flows.mjs", 'throw new Error("boom");\n');
      put("blocks/demo.yaml", flow(["lost"]));
      put(OWN, flow(["lost"]));
      const r = runFlowCheck(work, ENV);
      expect(r.unavailable).toBe(true);
      expect(r.lines[0]).toBe("flow check: 1 flow file checked — 1 warning");
      expect(r.lines[1]).toBe(`  ${OWN}: nothing reaches step "lost", so it never runs`);
      expect(r.lines.at(-1)).toBe("flow check: could not run — flows could not be generated from blocks/ (Error: boom); the full test suite runs");
    });

    it("checks a changed committed flow and a new flow as well as the generated ones", () => {
      // The generator writes flows/demo.yaml from blocks/demo.yaml; flows/new.yaml is not generated and changed alone.
      put("blocks/demo.yaml", flow(["lost"]));
      put("flows/new.yaml", flow(["lost"]));
      put("flows/broken.yaml", "steps: [");
      const r = runFlowCheck(work, ENV);
      expect(r.unavailable).toBe(false);
      expect(r.lines[0]).toBe("flow check: 3 flow files checked — 2 warnings, 1 not valid");
      expect(r.lines).toContain(`  flows/new.yaml: nothing reaches step "lost", so it never runs`);
      expect(r.lines).toContain(`  flows/demo.yaml: nothing reaches step "lost", so it never runs`);
      expect(r.lines.some((l) => l.startsWith("  flows/broken.yaml: not a valid flow"))).toBe(true);
    });
  });

});

describe("generateFlows", () => {
  it("runs this checkout's own generator with everything it needs", () => {
    let generated: string[] = [];
    generateFlows(process.cwd(), (_, names) => {
      generated = names;
    });
    expect(generated).toContain("issue-gitflow.yaml");
  });
});
