import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { parseFlow } from "../src/flow/load.js";
import {
  CHECK_FLOW, CHECK_STEPS, cleanupTargets, githubProblems, isServiceProcess, leftoverArgs, leftoverProblems, main, parseStates, runProblems,
  serviceLogProblems,
} from "../scripts/container-check.mjs";

// Unit tests only: no Docker, no service, no network.
const read = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const ok = { code: 0, stdout: "", stderr: "" };
const ID = "a".repeat(64);

describe("CHECK_FLOW", () => {
  const flow = parseFlow(CHECK_FLOW, "container-check");
  const runOf = (id: string): string => {
    const s = flow.steps.find((x) => x.id === id);
    return s && s.type === "shell" ? s.run : "";
  };

  it("is an empty-workspace flow with the four steps in order", () => {
    expect(flow.workspace).toBe("empty");
    expect(flow.steps.map((s) => s.id)).toEqual([...CHECK_STEPS]);
  });

  it("has exactly one repo_access step, github_step", () => {
    const access = flow.steps.filter((s) => s.type === "shell" && s.repo_access === true).map((s) => s.id);
    expect(access).toEqual(["github_step"]);
  });

  it("writes the file once and reads it in the later steps", () => {
    expect(runOf("keep_file")).toContain('> "{{run.dir}}/scf-check.txt"');
    for (const id of ["tool", "github_step", "after_github"]) expect(runOf(id)).toContain('cat "{{run.dir}}/scf-check.txt"');
  });

  it("calls the commit guard tool and stops on the first error", () => {
    expect(runOf("tool")).toContain('node "$FACTORY_TOOLS/commit-guard.mjs"');
    for (const id of CHECK_STEPS) expect(runOf(id).startsWith("set -eu")).toBe(true);
  });

  it("never prints the sign-in", () => {
    for (const id of CHECK_STEPS) expect(runOf(id)).not.toMatch(/(echo|printf)[^\n]*(SCF_GIT_PASSWORD|GH_TOKEN)/);
  });
});

describe("leftoverArgs", () => {
  it("filters by the install and the run", () => {
    const a = leftoverArgs("abc", "20261230-120000-ab12");
    for (const list of [a.containers, a.networks]) {
      expect(list).toContain("label=scf.install=abc");
      expect(list).toContain("label=scf.run=20261230-120000-ab12");
    }
    expect(a.containers.slice(0, 2)).toEqual(["ps", "-a"]);
    expect(a.networks.slice(0, 2)).toEqual(["network", "ls"]);
  });

  it("refuses an id that is not safe", () => {
    expect(() => leftoverArgs("a b", "r1")).toThrow();
    expect(() => leftoverArgs("--x;", "r1")).toThrow();
    expect(() => leftoverArgs("abc", "a/b")).toThrow();
    expect(() => leftoverArgs("abc", "r".repeat(129))).toThrow();
  });
});

describe("leftoverProblems", () => {
  it("is empty only when both listings worked and are empty", () => {
    expect(leftoverProblems({ ...ok, stdout: "\n" }, ok)).toEqual([]);
  });
  it("names a container and a network that are left", () => {
    expect(leftoverProblems({ ...ok, stdout: "abc scf-run-1\n" }, ok)).toEqual(["a container of the run is left: abc scf-run-1"]);
    expect(leftoverProblems(ok, { ...ok, stdout: "def net-1\n" })).toEqual(["a network of the run is left: def net-1"]);
  });
  it("is a problem when a listing failed, timed out or could not start, even with empty output", () => {
    for (const code of [1, 125, -1]) {
      expect(leftoverProblems({ code, stdout: "", stderr: "boom" }, ok)).toHaveLength(1);
      expect(leftoverProblems(ok, { code, stdout: "", stderr: "boom" })).toHaveLength(1);
    }
  });
});

describe("runProblems", () => {
  const history = CHECK_STEPS.map((id) => ({ id, ok: true }));
  it("passes a succeeded run with all four steps ok", () => {
    expect(runProblems({ status: "succeeded", history })).toEqual([]);
  });
  it("reports a failed run with its reason", () => {
    expect(runProblems({ status: "failed", reason: "step tool failed", history }).join("\n")).toContain("step tool failed");
  });
  it("reports a missing or failed step", () => {
    expect(runProblems({ status: "succeeded", history: history.filter((h) => h.id !== "after_github") }).join()).toContain("after_github");
    expect(runProblems({ status: "succeeded", history: history.map((h) => (h.id === "github_step" ? { ...h, ok: false } : h)) }).join()).toContain("github_step");
  });
});

describe("githubProblems", () => {
  const look = (containers: { role: string; state: string }[]) => ({ at: "sample", ok: true, containers });
  const during = [look([{ role: "run", state: "paused" }, { role: "github", state: "running" }])];
  const after = [look([{ role: "run", state: "running" }])];
  const done = { at: "github_done" };

  it("passes when the run container was paused with its GitHub container, and both are gone after the step", () => {
    expect(githubProblems([look([{ role: "run", state: "running" }]), ...during, done, ...after])).toEqual([]);
  });

  it("fails when the run container was never seen paused while its GitHub container ran", () => {
    const timeline = [look([{ role: "run", state: "running" }, { role: "github", state: "running" }]), done, ...after];
    expect(githubProblems(timeline).join()).toContain("never saw the run container paused");
  });

  it("fails when the GitHub container is still there after the step", () => {
    const timeline = [...during, done, look([{ role: "github", state: "running" }])];
    expect(githubProblems(timeline).join()).toContain("still there after the step");
  });

  it("fails when the run container is still paused after the step", () => {
    const timeline = [...during, done, look([{ role: "run", state: "paused" }])];
    expect(githubProblems(timeline).join()).toContain("still paused");
  });

  it("fails when the log never showed the step's result, or nothing looked after it", () => {
    expect(githubProblems(during).join()).toContain("did not show the result");
    expect(githubProblems([...during, done]).join()).toContain("no look at the containers after");
  });

  it("fails when a look could not be taken", () => {
    const timeline = [...during, { at: "sample", ok: false, containers: [] }, done, ...after];
    expect(githubProblems(timeline).join()).toContain("could not look");
  });
});

describe("parseStates", () => {
  it("reads state and role of each container line", () => {
    expect(parseStates("paused run\nrunning github\n\n")).toEqual([
      { state: "paused", role: "run" },
      { state: "running", role: "github" },
    ]);
  });
});

describe("serviceLogProblems", () => {
  const both = "started the container of run r1\nstarted the GitHub container of run r1\n";
  it("passes when both lines are there", () => {
    expect(serviceLogProblems(both, "r1")).toEqual([]);
  });
  it("needs the GitHub container's line", () => {
    expect(serviceLogProblems("started the container of run r1\n", "r1").join()).toContain("GitHub container");
  });
  it("does not count the line of another run", () => {
    expect(serviceLogProblems(both, "r2")).toHaveLength(2);
  });
  it("fails on a removal that did not work", () => {
    expect(serviceLogProblems(`${both}could not remove the GitHub container of run r1\n`, "r1")).toHaveLength(1);
  });
});

describe("cleanupTargets", () => {
  it("keeps full ids only", () => {
    const t = cleanupTargets(`${ID}\n--rm\nabc123\n${"B".repeat(64)}\n${"b".repeat(64)} name\n`, `${ID}\n-f\n`);
    expect(t.containers).toEqual([ID, "b".repeat(64)]);
    expect(t.networks).toEqual([ID]);
  });
});

describe("isServiceProcess", () => {
  it("accepts dist/cli.js followed by containers", () => {
    expect(isServiceProcess("/usr/bin/node\0/x/dist/cli.js\0containers\0")).toBe(true);
  });
  it("refuses other commands and an empty line", () => {
    expect(isServiceProcess("node\0/x/dist/cli.js\0serve\0")).toBe(false);
    expect(isServiceProcess("bash\0-c\0containers")).toBe(false);
    expect(isServiceProcess("")).toBe(false);
  });
  it("refuses a service of another data folder", () => {
    const cmd = "node\0/x/dist/cli.js\0containers\0";
    expect(isServiceProcess(cmd, "A=1\0SCF_HOME=/t/home\0", "/t/home")).toBe(true);
    expect(isServiceProcess(cmd, "A=1\0SCF_HOME=/other/home\0", "/t/home")).toBe(false);
    expect(isServiceProcess(cmd, "", "/t/home")).toBe(false);
  });
});

describe("main", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const run = async (argv: string[], platform = "linux"): Promise<{ code: number; err: string }> => {
    let err = "";
    const code = await main({ argv, platform, out: () => undefined, err: (s) => (err += s) });
    return { code, err };
  };

  it("refuses missing, extra and relative arguments", async () => {
    for (const argv of [[], ["run"], ["run", "relative/path"], ["other", "/tmp/x"], ["run", "/tmp/x", "y"], ["cleanup"]]) {
      const r = await run(argv);
      expect(r.code, argv.join(" ")).toBe(2);
      expect(r.err).toContain("usage");
    }
  });

  it("stops at once when it is not Linux", async () => {
    for (const mode of ["run", "cleanup"]) {
      const r = await run([mode, "/tmp/x"], "darwin");
      expect(r.code).toBe(2);
      expect(r.err).toContain("Linux only");
    }
  });

  it("refuses a folder that is missing or not empty", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scf-cc-"));
    dirs.push(dir);
    expect((await run(["run", join(dir, "missing")])).code).toBe(2);
    writeFileSync(join(dir, "f"), "x");
    const r = await run(["run", dir]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("empty");
  });

  it("cleanup of a folder with no record does nothing and succeeds", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scf-cc-"));
    dirs.push(dir);
    expect((await run(["cleanup", dir])).code).toBe(0);
  });
});

describe("the container-run job", () => {
  const wf = parse(read(".github/workflows/image-budget.yml")) as {
    jobs: Record<string, { permissions?: unknown; steps: { name?: string; uses?: string; with?: Record<string, unknown>; run?: string; "timeout-minutes"?: number }[] }>;
  };
  const job = wf.jobs["container-run"]!;
  const scripts = job.steps.map((s) => s.run ?? "").join("\n");

  it("has no permissions of its own and no persisted credentials", () => {
    expect(job.permissions).toBeUndefined();
    expect(job.steps.find((s) => s.uses?.startsWith("actions/checkout"))?.with?.["persist-credentials"]).toBe(false);
    expect(read(".github/workflows/image-budget.yml")).not.toContain("secrets.");
  });

  it("builds scf-run:base from versions.env and tags the package version", () => {
    expect(scripts).toContain("images/run/versions.env");
    expect(scripts).toContain("-t scf-run:base");
    expect(scripts).toContain('docker tag scf-run:base "scf-run:$version"');
  });

  it("puts a timeout in front of every docker call", () => {
    const calls = scripts.split("\n").map((l) => l.trim()).filter((l) => /(^|[ (])docker /.test(l));
    expect(calls.length).toBeGreaterThan(0);
    for (const l of calls) expect(l, l).toMatch(/^timeout -k \d+ \d+ docker /);
  });

  it("sets the cleanup trap before the check and cleans up by script", () => {
    const step = job.steps.find((s) => s.run?.includes("container-check.mjs run"));
    expect(step?.["timeout-minutes"]).toBeGreaterThan(0);
    const text = step?.run ?? "";
    expect(text.indexOf("trap cleanup EXIT")).toBeGreaterThan(-1);
    expect(text.indexOf("trap cleanup EXIT")).toBeLessThan(text.indexOf("container-check.mjs run"));
    expect(text).toContain("container-check.mjs cleanup");
  });
});

describe("the run of the check", () => {
  // the script is plain JavaScript, so nothing else notices a required run option that is left out
  it("gives runFlow a runs folder", () => {
    expect(read("scripts/container-check.mjs")).toContain('runsDir: join(home, "runs")');
  });
});
