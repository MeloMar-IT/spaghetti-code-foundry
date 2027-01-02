import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { grantedBranch } from "../src/repos/local-branch.js";
import { finalReleaseState, flowDigest, grantPush, hotfixState, isPreviousShippedFlow, isShippedFlow, PREVIOUS_SHIPPED_DIGESTS, protectedBranchEnv, pushAllowEnv, selfBuild, selfContains, skillPublishState } from "../src/engine/guards.js";
import { runFlow, SKILL_WRITE_REFUSED, skillLibraryRun, skillWriteRefused } from "../src/engine/runner.js";
import { parseFlow } from "../src/flow/load.js";
import type { Flow } from "../src/flow/schema.js";

// The one exception to the protection of main: push_main of the unchanged built-in issue-gitflow.
const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
const shipped = (): Flow => parseFlow(readFileSync("flows/issue-gitflow.yaml", "utf8"), "flows/issue-gitflow.yaml");
const on = { hotfix_to_main: true };
let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "factory-hotfix-"));
});
afterEach(() => {
  delete process.env.FACTORY_PUSH_ALLOW;
  rmSync(tmp, { recursive: true, force: true });
});

const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const quiet = (cwd: string, ...a: string[]) => spawnSync("git", a, { cwd, encoding: "utf8" });

describe("the pre-push hook", () => {
  let repo: string;
  beforeEach(() => {
    repo = join(tmp, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
    const remote = join(tmp, "remote.git");
    git(tmp, "init", "-q", "--bare", remote);
    git(repo, "remote", "add", "origin", remote);
  });
  // allow: "granted" = a token the engine wrote for main; anything else is set by the step itself.
  const pushWith = (spec: string, allow?: string) => {
    const grant = allow === "granted" ? grantPush("main") : undefined;
    try {
      return spawnSync("git", ["push", "-q", "origin", spec], {
        cwd: repo, encoding: "utf8",
        env: { ...process.env, ...protectedBranchEnv(["main", "release/*"]), ...(grant ? grant.env : allow ? { FACTORY_PUSH_ALLOW: allow } : {}) },
      });
    } finally {
      grant?.revoke();
    }
  };

  it("blocks main without the exception, and lets exactly that branch through with it", () => {
    expect(pushWith("HEAD:main").status).not.toBe(0);
    expect(pushWith("HEAD:main").stderr).toContain("protected branch 'main' is blocked");
    expect(pushWith("HEAD:main", "granted").status).toBe(0);
    expect(git(tmp + "/remote.git", "rev-parse", "main")).toBe(git(repo, "rev-parse", "HEAD"));
  });

  it("keeps other protected branches and deleting main blocked", () => {
    expect(pushWith("HEAD:release/1", "granted").status).not.toBe(0);
    expect(pushWith("HEAD:main", "granted").status).toBe(0);
    const del = pushWith(":main", "granted");
    expect(del.status).not.toBe(0);
    expect(del.stderr).toContain("blocked");
    expect(git(tmp + "/remote.git", "rev-parse", "main")).toBe(git(repo, "rev-parse", "HEAD"));
  });

  it("gives nothing to a step that sets FACTORY_PUSH_ALLOW itself, or uses a token after the step ended", () => {
    for (const forged of ["main", "main:", "main:deadbeef", "main:../../x", "*:00"]) {
      expect(pushWith("HEAD:main", forged).status, forged).not.toBe(0);
    }
    const grant = grantPush("main");
    grant.revoke();
    const late = spawnSync("git", ["push", "-q", "origin", "HEAD:main"], {
      cwd: repo, encoding: "utf8", env: { ...process.env, ...protectedBranchEnv(["main"]), ...grant.env },
    });
    expect(late.status).not.toBe(0);
    expect(quiet(tmp + "/remote.git", "rev-parse", "--verify", "main").status).not.toBe(0);
  });
});

describe("isShippedFlow", () => {
  it("is true for unchanged built-in flows", () => {
    expect(isShippedFlow(shipped())).toBe(true);
    expect(isShippedFlow(parseFlow(readFileSync("flows/daily-pr.yaml", "utf8"), "flows/daily-pr.yaml"))).toBe(true);
  });

  it("is false for a changed copy, an unknown or unsafe name, and nothing", () => {
    const changed = shipped();
    changed.steps = changed.steps.slice(1);
    expect(isShippedFlow(changed)).toBe(false);
    for (const f of [{ name: "nope" }, { name: "../x" }, { name: "My flow" }, undefined, {}]) expect(isShippedFlow(f as never)).toBe(false);
  });

  describe("an earlier shipped definition (a run saved before an upgrade)", () => {
    const skillFlow = (): Flow => parseFlow(readFileSync("flows/skill-write.yaml", "utf8"), "flows/skill-write.yaml");

    it("is accepted by its recorded digest, and a copy with one changed step is not", () => {
      const old = skillFlow();
      old.one_per_repo = true; // what the earlier definition had
      const table = { "skill-write": [flowDigest(old)] };
      expect(isPreviousShippedFlow(old, table)).toBe(true);
      // after a JSON round-trip, the way a saved run keeps its flow
      expect(isPreviousShippedFlow(JSON.parse(JSON.stringify(old)) as Flow, table)).toBe(true);
      const changed = skillFlow();
      changed.one_per_repo = true;
      changed.steps = changed.steps.map((s) => (s.id === "publish" && s.type === "shell" ? { ...s, run: `${s.run}\necho changed` } : s));
      expect(isPreviousShippedFlow(changed, table)).toBe(false);
      expect(isPreviousShippedFlow({ ...old, name: "other" }, table)).toBe(false);
      expect(isPreviousShippedFlow({ ...old, name: "__proto__" }, table)).toBe(false);
      expect(isPreviousShippedFlow(undefined, table)).toBe(false);
    });

    it("keeps a recorded digest well formed, apart from the flow as shipped now, and refuses a changed copy of it", () => {
      for (const list of Object.values(PREVIOUS_SHIPPED_DIGESTS)) for (const d of list) expect(d).toMatch(/^[0-9a-f]{64}$/);
      expect(PREVIOUS_SHIPPED_DIGESTS["skill-write"]).not.toContain(flowDigest(skillFlow()));
      expect(isShippedFlow(skillFlow())).toBe(true);
      const changed = skillFlow();
      changed.steps = changed.steps.slice(1);
      expect(isShippedFlow(changed)).toBe(false);
      expect(isPreviousShippedFlow(changed)).toBe(false);
    });
  });
});

describe("hotfixState", () => {
  const cfg = ConfigSchema.parse(on);
  it("is on for the shipped flow, after a JSON round-trip, and for an identical copy", () => {
    expect(hotfixState(shipped(), cfg)).toBe("on");
    expect(hotfixState(JSON.parse(JSON.stringify(shipped())) as Flow, cfg)).toBe("on");
    const dir = join(tmp, "flows");
    mkdirSync(dir);
    writeFileSync(join(dir, "issue-gitflow.yaml"), readFileSync("flows/issue-gitflow.yaml", "utf8"));
    expect(hotfixState(parseFlow(readFileSync(join(dir, "issue-gitflow.yaml"), "utf8")), cfg)).toBe("on");
  });

  it("ignores var_info: absent, or changed, still on", () => {
    const without = shipped();
    delete without.var_info;
    expect(hotfixState(without, cfg)).toBe("on");
    const changed = shipped();
    changed.var_info = { main_branch: { kind: "text", label: "Other" } };
    expect(hotfixState(changed, cfg)).toBe("on");
  });

  it("is off when the setting is off", () => {
    expect(hotfixState(shipped(), ConfigSchema.parse({}))).toBe("off");
  });

  it.each([
    ["a changed step", (f: Flow) => { (f.steps.find((s) => s.id === "push_main") as { run: string }).run += "\necho more"; }],
    ["another name", (f: Flow) => { f.name = "issue-gitflow-2"; }],
    ["one var default", (f: Flow) => { f.vars.main_branch = "master"; }],
    ["the defaults", (f: Flow) => { f.defaults.timeout_sec = 1; }],
    ["the limits", (f: Flow) => { f.limits.max_cost_usd = 1; }],
    ["the sandbox", (f: Flow) => { f.sandbox = { docker_image: "node:22" } as Flow["sandbox"]; }],
    ["publishing", (f: Flow) => { f.publish = { enabled: true, vars: {} } as Flow["publish"]; }],
  ])("is other for %s", (_name, change) => {
    const f = shipped();
    change(f);
    expect(hotfixState(f, cfg)).toBe("other");
  });
});

describe("pushAllowEnv", () => {
  const vars = { main_branch: "main" };
  it("is set only for push_main at the top level of the shipped flow with the setting on", () => {
    expect(pushAllowEnv({ id: "push_main" }, 0, vars, "on")).toEqual({ FACTORY_PUSH_ALLOW: "main" });
    expect(pushAllowEnv({ id: "push_main" }, 0, { main_branch: "trunk" }, "on")).toEqual({ FACTORY_PUSH_ALLOW: "trunk" });
    expect(pushAllowEnv({ id: "push_feature" }, 0, vars, "on")).toEqual({});
    expect(pushAllowEnv({ id: "push_main" }, 1, vars, "on")).toEqual({});
    expect(pushAllowEnv({ id: "push_main" }, 0, vars, "off")).toEqual({});
    expect(pushAllowEnv({ id: "push_main" }, 0, vars, "other")).toEqual({});
  });

  it.each(["main;x", "*", "", "a b", "$(x)", "-f"])("refuses the branch name %j", (name) => {
    expect(pushAllowEnv({ id: "push_main" }, 0, { main_branch: name }, "on")).toEqual({});
  });
});

describe("a flow cannot give itself the exception", () => {
  const flowYaml = (name: string, id: string) => `
name: ${name}
workspace: empty
vars: { remote: "", main_branch: main }
steps:
  - id: ${id}
    type: shell
    run: |
      git init -q -b main . && git config user.email t@t && git config user.name t
      git commit -q --allow-empty -m x
      git init -q --bare "{{vars.remote}}" && git remote add origin "{{vars.remote}}"
      echo "hotfix=$FACTORY_HOTFIX allow=[$FACTORY_PUSH_ALLOW]"
      git push origin HEAD:main
`;
  const go = (name: string, id: string) => {
    const remote = join(tmp, `remote-${name}-${id}.git`);
    return runFlow(parseFlow(flowYaml(name, id)), {
      task: "t", repo: tmp, runsDir: join(tmp, "runs"), claudeBin, vars: { remote },
      config: ConfigSchema.parse({ protected_branches: ["main"], ...on }),
    }).then((r) => ({ r, remote }));
  };

  it("an issue-gitflow with its own push_main step gets no exception", async () => {
    const { r, remote } = await go("issue-gitflow", "push_main");
    expect(r.status).toBe("failed");
    const output = r.history[0]!.output;
    expect(output).toContain("hotfix=other allow=[]");
    expect(output).toContain("protected branch 'main' is blocked");
    expect(quiet(remote, "rev-parse", "--verify", "main").status).not.toBe(0);
  });

  it("FACTORY_PUSH_ALLOW in the server's own environment unblocks nothing", async () => {
    process.env.FACTORY_PUSH_ALLOW = "main";
    for (const [name, id] of [["issue-gitflow", "push_main"], ["other-flow", "push_main"], ["issue-gitflow", "push_feature"]]) {
      const { r, remote } = await go(name!, id!);
      expect(r.status).toBe("failed");
      expect(r.history[0]!.output).toContain("allow=[]");
      expect(quiet(remote, "rev-parse", "--verify", "main").status).not.toBe(0);
    }
  });
});

describe("selfBuild", () => {
  const clone = (origin: string) => {
    const dir = mkdtempSync(join(tmp, "self-"));
    git(dir, "init", "-q", "-b", "main");
    git(dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "one");
    git(dir, "remote", "add", "origin", origin);
    return dir;
  };

  it("gives the commit and owner/name of a clone with a GitHub origin (https and ssh)", () => {
    for (const origin of ["https://github.com/Acme/App.git", "git@github.com:Acme/App.git", "https://github.com/Acme/App"]) {
      const dir = clone(origin);
      expect(selfBuild(dir)).toEqual({ sha: git(dir, "rev-parse", "HEAD"), repo: "acme/app" });
    }
  });

  it("is undefined without git or with another origin", () => {
    expect(selfBuild(mkdtempSync(join(tmp, "plain-")))).toBeUndefined();
    expect(selfBuild(clone("https://example.com/acme/app.git"))).toBeUndefined();
  });

  it("keeps the commit it saw first when HEAD moves", () => {
    const dir = clone("https://github.com/acme/app.git");
    const before = selfBuild(dir);
    git(dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "two");
    expect(selfBuild(dir)).toEqual(before);
    expect(before!.sha).not.toBe(git(dir, "rev-parse", "HEAD"));
  });
});

describe("selfContains", () => {
  const commit = (dir: string, msg: string) => {
    git(dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", msg);
    return git(dir, "rev-parse", "HEAD");
  };
  const clone = () => {
    const dir = mkdtempSync(join(tmp, "self-"));
    git(dir, "init", "-q", "-b", "main");
    const first = commit(dir, "one");
    git(dir, "remote", "add", "origin", "https://github.com/acme/app.git");
    return { dir, first };
  };

  it("is true for the running commit and an ancestor, false for a later one", () => {
    const { dir, first } = clone();
    const second = commit(dir, "two");
    expect(selfBuild(dir)!.sha).toBe(second);
    expect(selfContains(second, dir)).toBe(true);
    expect(selfContains(first, dir)).toBe(true);
    expect(selfContains(commit(dir, "three"), dir)).toBe(false); // made after the build was read
  });

  it("is false for anything that is not 40 lower-case hex digits, for an unknown commit and for a folder without git", () => {
    const { dir } = clone();
    selfBuild(dir);
    for (const bad of ["HEAD", "--help", "-h", "", "ABCDEF0123456789ABCDEF0123456789ABCDEF01", "0".repeat(40), "a".repeat(39)]) expect(selfContains(bad, dir)).toBe(false);
    const plain = mkdtempSync(join(tmp, "plain-"));
    expect(selfContains(git(dir, "rev-parse", "HEAD"), plain)).toBe(false);
  });

  it("does not remember a no: it is asked again", () => {
    const { dir, first } = clone();
    const side = (() => {
      git(dir, "checkout", "-q", "-b", "side");
      const s = commit(dir, "side");
      git(dir, "checkout", "-q", "main");
      return s;
    })();
    const tip = commit(dir, "tip");
    expect(selfBuild(dir)!.sha).toBe(tip);
    expect(selfContains(side, dir)).toBe(false);
    git(dir, "replace", "--graft", tip, git(dir, "rev-parse", `${tip}^`), side); // the history becomes whole
    expect(first).toBeTruthy();
    expect(selfContains(side, dir)).toBe(true);
  });
});

describe("the skill-write push exception", () => {
  const skillFlow = (): Flow => parseFlow(readFileSync("flows/skill-write.yaml", "utf8"), "flows/skill-write.yaml");
  const vars = { main_branch: "main" };

  it("skillPublishState is on only for the shipped skill-write flow in a skill library", () => {
    expect(skillPublishState(skillFlow(), true)).toBe("on");
    expect(skillPublishState(JSON.parse(JSON.stringify(skillFlow())) as Flow, true)).toBe("on");
    expect(skillPublishState(skillFlow(), false)).toBe("other");
    expect(skillPublishState(shipped(), true)).toBe("other");
    const changed = skillFlow();
    (changed.steps.find((s) => s.id === "publish") as { run: string }).run += "\necho more";
    expect(skillPublishState(changed, true)).toBe("other");
    const renamed = skillFlow();
    renamed.name = "skill-write-2";
    expect(skillPublishState(renamed, true)).toBe("other");
  });

  it("pushAllowEnv grants publish at the top level only, and keeps the hotfix rules", () => {
    expect(pushAllowEnv({ id: "publish" }, 0, vars, "off", "on")).toEqual({ FACTORY_PUSH_ALLOW: "main" });
    expect(pushAllowEnv({ id: "publish" }, 1, vars, "off", "on")).toEqual({});
    expect(pushAllowEnv({ id: "publish" }, 0, vars, "off", "other")).toEqual({});
    expect(pushAllowEnv({ id: "publish" }, 0, vars, "off")).toEqual({});
    expect(pushAllowEnv({ id: "publish" }, 0, vars, "on")).toEqual({});
    expect(pushAllowEnv({ id: "report" }, 0, vars, "off", "on")).toEqual({});
    expect(pushAllowEnv({ id: "publish" }, 0, { main_branch: "ma*" }, "off", "on")).toEqual({});
    expect(pushAllowEnv({ id: "push_main" }, 0, vars, "on", "other")).toEqual({ FACTORY_PUSH_ALLOW: "main" });
    expect(pushAllowEnv({ id: "push_main" }, 0, vars, "off", "on")).toEqual({});
  });

  it("refuses a user's run and lets a run without an owner go", () => {
    expect(skillWriteRefused("skill-write", "some-user-id")).toBe(SKILL_WRITE_REFUSED);
    expect(skillWriteRefused("skill-write", undefined)).toBeUndefined();
    expect(skillWriteRefused("issue-gitflow", "some-user-id")).toBeUndefined();
    expect(SKILL_WRITE_REFUSED).toMatch(/only an admin/);
  });

  it("skillLibraryRun fails closed", () => {
    const lib = [{ url: "https://github.com/o/skills", settings: { kind: "skill-library" as const } }];
    expect(skillLibraryRun("o/skills", undefined, () => lib)).toBe(true);
    expect(skillLibraryRun("o/skills", "some-user-id", () => lib)).toBe(false);
    expect(skillLibraryRun("o/skills", undefined, () => [...lib, { url: "https://github.com/o/skills.git", settings: { mainBranch: "main" } }])).toBe(false);
    expect(skillLibraryRun("o/other", undefined, () => lib)).toBe(false);
    expect(skillLibraryRun(undefined, undefined, () => lib)).toBe(false);
    expect(skillLibraryRun("o/skills", undefined, () => { throw new Error("broken"); })).toBe(false);
  });
});

describe("the final-release grant with every guard off", () => {
  it("the hook folder is in the environment when the run observes pushes, so the grant is recognised", () => {
    const prev = process.env.FACTORY_HOME;
    process.env.FACTORY_HOME = join(tmp, "home");
    try {
      // no protected branch, no secret scan, no policy that observes pushes: the hook folder must still be there for a final release
      expect(protectedBranchEnv([], false, false)).toEqual({});
      const observed = protectedBranchEnv([], false, true);
      const grant = grantPush("main");
      expect(grantedBranch({ ...observed, ...grant.env })).toBe("main");
      grant.revoke();
    } finally {
      if (prev === undefined) delete process.env.FACTORY_HOME;
      else process.env.FACTORY_HOME = prev;
    }
  });
});

describe("the final-release push exception (release-daily, local project)", () => {
  const daily = (): Flow => parseFlow(readFileSync("flows/release-daily.yaml", "utf8"), "flows/release-daily.yaml");
  const local = "local:demo-0123abcd";
  const vars = { main_branch: "main" };

  it("finalReleaseState is on only for the shipped release-daily and a local name", () => {
    expect(finalReleaseState(daily(), local)).toBe("on");
    expect(finalReleaseState(JSON.parse(JSON.stringify(daily())) as Flow, local)).toBe("on");
    expect(finalReleaseState(daily(), "owner/repo")).toBe("other");
    expect(finalReleaseState(daily(), undefined)).toBe("other");
    expect(finalReleaseState(shipped(), local)).toBe("other");
    const changed = daily();
    (changed.steps.find((s) => s.id === "final_merge") as { run: string }).run += "\necho more";
    expect(finalReleaseState(changed, local)).toBe("other");
    const renamed = daily();
    renamed.name = "release-daily-2";
    expect(finalReleaseState(renamed, local)).toBe("other");
  });

  it("pushAllowEnv grants final_merge at the top level only", () => {
    expect(pushAllowEnv({ id: "final_merge" }, 0, vars, "off", "other", "on")).toEqual({ FACTORY_PUSH_ALLOW: "main" });
    expect(pushAllowEnv({ id: "final_merge" }, 1, vars, "off", "other", "on")).toEqual({});
    expect(pushAllowEnv({ id: "final_merge" }, 0, vars, "off", "other", "other")).toEqual({});
    expect(pushAllowEnv({ id: "final_merge" }, 0, vars, "off")).toEqual({});
    expect(pushAllowEnv({ id: "final_close" }, 0, vars, "off", "other", "on")).toEqual({});
    expect(pushAllowEnv({ id: "final_merge" }, 0, { main_branch: "ma*" }, "off", "other", "on")).toEqual({});
  });

  it("the local path of release-daily never calls gh or a pull request command", () => {
    for (const id of ["final_ask", "make_final", "final_merge", "final_close", "final_files", "final_report", "final_rejected"]) {
      const s = daily().steps.find((x) => x.id === id) as { run?: string } | undefined;
      expect(s, id).toBeDefined();
      expect(s?.run ?? "").not.toMatch(/\bgh\b|pr-(open|list|edit|comment|ready|merge)/);
    }
  });
});
