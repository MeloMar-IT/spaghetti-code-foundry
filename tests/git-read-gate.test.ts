import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readGateRefusals, stepCommands, type StepCommands } from "../src/agents/command-allow.js";
import { findOnPath } from "../src/agents/command-allow.js";
import { readOnlyGhRules, readOnlyGitRules } from "../src/agents/read-only-set.js";
import { parseFlow } from "../src/flow/load.js";

// The git wrapper of `allow_commands: [read_only]` on a small local repository with a local bare origin.

let tmp: string;
let ws: string;
let outside: string;
let bare: string;
let gitOnly: string;
let c: StepCommands;

const realGit = findOnPath("git", process.env.PATH)!;
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" };
const setup = (...args: string[]) => execFileSync(realGit, args, { cwd: ws, env, encoding: "utf8" });
const options = (more: Partial<Parameters<typeof stepCommands>[1]> = {}) => ({ runDir: join(tmp, "run"), workdir: ws, path: gitOnly, declaredProfile: false, attempt: 1, ...more });
const step = { id: "a", allow_commands: ["read_only" as const] };
const git = (args: string[], cwd = ws) => spawnSync(join(c.binDir!, "git"), args, { cwd, env, encoding: "utf8" });

beforeAll(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "factory-git-gate-")));
  ws = join(tmp, "ws");
  outside = join(tmp, "outside");
  bare = join(tmp, "origin.git");
  gitOnly = join(tmp, "path");
  for (const d of [ws, outside, gitOnly, join(ws, "sub")]) mkdirSync(d, { recursive: true });
  symlinkSync(realGit, join(gitOnly, "git"));
  writeFileSync(join(outside, "secret"), "secret");
  setup("init", "-q", "-b", "main");
  writeFileSync(join(ws, "file.txt"), "one\n");
  writeFileSync(join(ws, "sub", "file"), "one\n");
  setup("add", ".");
  setup("commit", "-q", "-m", "first commit");
  writeFileSync(join(ws, "file.txt"), "two\n");
  setup("commit", "-q", "-am", "second commit");
  execFileSync(realGit, ["init", "-q", "--bare", bare], { env });
  setup("remote", "add", "origin", bare);
  setup("push", "-q", "origin", "main");
  writeFileSync(join(ws, "target.txt"), "keep me\n");
  symlinkSync(outside, join(ws, "outdir"));
  c = stepCommands(step, options());
});
afterAll(() => {
  c?.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => writeFileSync(c.refusalLog!, ""));

describe("stepCommands with read_only", () => {
  it("makes only the git rules and wrapper without gh", () => {
    expect(c.rules).toEqual(readOnlyGitRules());
    expect(c.rules).toHaveLength(16);
    expect(existsSync(join(c.binDir!, "gh"))).toBe(false);
    expect(c.log).toBe("    · read-only checks: git, gh not installed");
    expect(statSync(join(c.binDir!, "git")).mode & 0o777).toBe(0o555);
    expect(statSync(c.binDir!).mode & 0o222).toBe(0);
  });

  it("adds the gh rules and wrapper when gh is installed, and cleans up", () => {
    const bin = join(tmp, "with-gh");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), "#!/bin/sh\n");
    chmodSync(join(bin, "gh"), 0o755);
    const g = stepCommands(step, options({ path: `${bin}${delimiter}${gitOnly}` }));
    expect(g.rules).toEqual([...readOnlyGitRules(), ...readOnlyGhRules()]);
    expect(readOnlyGhRules()).toHaveLength(9);
    expect(readFileSync(join(g.binDir!, "gh"), "utf8")).toContain("gh-read-gate.mjs");
    g.cleanup();
    expect(existsSync(g.binDir!)).toBe(false);
    expect(existsSync(g.logDir!)).toBe(false);
  });

  it("gives nothing with a declared tool profile", () => {
    const d = stepCommands(step, options({ declaredProfile: true }));
    expect(d.rules).toEqual([]);
    expect(d.binDir).toBeUndefined();
  });

  it("passes the schema, alone and with the other sets", () => {
    for (const sets of ["[read_only]", "[images, project_scripts, read_only]"]) {
      expect(() => parseFlow(`name: t\nsteps:\n  - {id: a, type: claude, prompt: x, allow_commands: ${sets}}\n`)).not.toThrow();
    }
  });
});

describe("the git wrapper", () => {
  it("refuses writes, external diffs, no-index and paths outside, and changes nothing", () => {
    const bad: [string[], string?][] = [
      [["log", "--output=target.txt"]],
      [["log", "--outp", "target.txt"]],
      [["show", "--output=target.txt"]],
      [["diff", "--output", "target.txt"]],
      [["--no-pager", "log", "--output=target.txt"]],
      [["-C", ".", "diff", "--output=target.txt"]],
      [["log", "--grep", "--end-of-options", "--output=target.txt"]],
      [["log", "-p", "--ext-diff"]],
      [["diff", "--ext-d"]],
      [["diff", "--no-index", "file.txt", "target.txt"]],
      [["diff", "--no-inde", "file.txt", "target.txt"]],
      [["diff", "/etc/hosts"]],
      [["diff", "--", "../x"]],
      [["diff", "HEAD", "--", "sub/../../x"]],
      [["-C", "/", "diff", "bin/sh", "bin/sh"]],
      [["-C", "sub", "-C", "../..", "diff"]],
      [["diff"], outside],
      [["diff", "outdir/secret", "file.txt"]],
      [["--work-tree=/", "diff"]],
      [["--git-dir", ".git", "diff"]],
      [["-c", "core.worktree=/", "diff"]],
    ];
    for (const [args, cwd] of bad) {
      writeFileSync(c.refusalLog!, "");
      const r = git(args, cwd);
      expect(r.status, args.join(" ")).toBe(126);
      expect(r.stderr, args.join(" ")).toContain("git-gate:");
      expect(readFileSync(c.refusalLog!, "utf8").split("\n").filter(Boolean), args.join(" ")).toHaveLength(1);
    }
    expect(readFileSync(join(ws, "target.txt"), "utf8")).toBe("keep me\n");
    expect(readGateRefusals(c.refusalLog)).toEqual([{ tool: "Bash", command: "git -c core.worktree=*** diff", source: "gate" }]);
  });

  it("keeps -c values and URL passwords out of the log and stderr", () => {
    const SECRET = "fake-test-value";
    const r = git(["-c", `http.extraheader=${SECRET}`, `--config-env=a.b=${SECRET}`, "-c", `url.https://u:${SECRET}@h/.insteadOf=x`, "log", "--output=x", `https://u:${SECRET}@example.test/r`]);
    expect(r.status).toBe(126);
    const log = readFileSync(c.refusalLog!, "utf8");
    expect(log + r.stderr).not.toContain(SECRET);
    expect(log).toContain("git -c http.extraheader=*** --config-env=a.b=*** -c url.https://***@h/.insteadOf=*** log --output=x https://***@example.test/r");
  });

  it("passes ordinary read calls", () => {
    const good = [
      ["log", "--oneline"],
      ["log", "main..HEAD"],
      ["diff", "HEAD~1..HEAD"],
      ["diff", "HEAD~1...HEAD"],
      ["show", "HEAD", "--stat"],
      ["diff", "--", "file.txt"],
      ["diff", "--", "sub/file"],
      ["-C", "sub", "diff"],
      ["-C", "", "diff"],
      ["status"],
      ["rev-parse", "HEAD"],
      ["log", "--output-indicator-new=+", "-p", "-1"],
    ];
    for (const args of good) expect(git(args).status, `${args.join(" ")}: ${git(args).stderr}`).toBe(0);
    expect(git(["log", "-1", "--format=%s"]).stdout).toBe("second commit\n");
    const remote = git(["ls-remote", "origin"]);
    expect(remote.status).toBe(0);
    expect(remote.stdout).toContain("refs/heads/main");
    expect(readFileSync(c.refusalLog!, "utf8")).toBe("");
  });

  it("does not run an external diff from the config", () => {
    const script = join(tmp, "ext.sh");
    writeFileSync(script, `#!/bin/sh\ntouch '${join(tmp, "ran")}'\n`);
    chmodSync(script, 0o755);
    expect(git(["-c", `diff.external=${script}`, "diff", "HEAD~1", "HEAD"]).status).toBe(0);
    expect(existsSync(join(tmp, "ran"))).toBe(false);
  });

  it("lets add and commit work, also with -C", () => {
    writeFileSync(join(ws, "new.txt"), "new");
    writeFileSync(join(ws, "sub", "new.txt"), "new");
    expect(git(["add", "new.txt"]).status).toBe(0);
    expect(git(["commit", "-q", "-m", "a message\nwith  spaces"]).status).toBe(0);
    expect(git(["-C", "sub", "add", "new.txt"]).status).toBe(0);
    expect(git(["-C", "sub", "commit", "-q", "-m", "from sub"]).status).toBe(0);
    expect(setup("log", "-2", "--format=%B")).toBe("from sub\n\na message\nwith  spaces\n\n");
    expect(readFileSync(c.refusalLog!, "utf8")).toBe("");
  });
});
