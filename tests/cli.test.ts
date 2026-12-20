// test-budget: this file runs the built CLI in about 54 separate processes (one per case); it takes about 50 s on a quiet machine, so it is over the 20 s budget. Splitting it is a separate change.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fakeGithub } from "./helpers/fake-github.js";
import { WatcherSchema } from "../src/config.js";
import { flowDir } from "../src/flow/load.js";
import { BOT_MARKER } from "../src/github.js";
import { prepareImport, type TreeEntry } from "../src/skills/import-plan.js";
import { publishImport } from "../src/skills/import-stage.js";
import { readSources } from "../src/skills/sources.js";
import { STATUS_LABELS } from "../src/queue/watcher.js";
import { LABEL_WORDS } from "../src/words.js";

const NOTICE = 'note: "factory" is now "scf" (Spaghetti Code Foundry); "factory" keeps working as an alias.';
const readJson = (p: string) => JSON.parse(readFileSync(p, "utf8"));

function run(file: string, args: string[], env: Record<string, string> = {}) {
  if (!existsSync(file)) throw new Error(`${file} is missing — run \`npm run build\` first`);
  return spawnSync(process.execPath, [file, ...args], { encoding: "utf8", env: { ...process.env, ...env } });
}

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
}

describe("scf command", () => {
  it("maps both commands in package.json and the lock file", () => {
    const pkg = readJson("package.json");
    expect(pkg.name).toBe("@melomar-it/scf-core");
    expect(pkg.bin).toEqual({ scf: "dist/cli.js", factory: "dist/factory.js" });
    expect(pkg.scripts.build).toContain("chmod +x dist/cli.js dist/factory.js");
    const lock = readJson("package-lock.json");
    expect(lock.name).toBe(pkg.name);
    expect(lock.packages[""].name).toBe(pkg.name);
    expect(lock.packages[""].bin).toEqual(pkg.bin);
  });

  it("service install refuses a --repo folder that does not exist", () => {
    const home = mkdtempSync(join(tmpdir(), "scf-svc-"));
    try {
      const r = run(resolve("dist/cli.js"), ["service", "install", "--repo", join(home, "nope")], { SCF_HOME: home, FACTORY_HOME: home, HOME: home });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("does not exist");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("shows the warnings of a flow in flows and validate", () => {
    const home = mkdtempSync(join(tmpdir(), "scf-warn-"));
    try {
      mkdirSync(join(home, "flows"));
      const idle = join(home, "flows", "idle.yaml");
      writeFileSync(idle, "name: idle\nsteps:\n  - {id: a, type: shell, run: x}\n  - {id: orphan, type: shell, run: x, jump_only: true}\n");
      writeFileSync(join(home, "flows", "broken.yaml"), "name: broken\nsteps:\n  - {id: a, type: shell, run: x, on_success: nope}\n");
      const env = { SCF_HOME: home, FACTORY_HOME: home };
      const list = run(resolve("dist/cli.js"), ["flows"], env);
      expect(list.status).toBe(0);
      expect(list.stdout).toMatch(/idle\.yaml\n +⚠ step "orphan" is jump_only/);
      expect(list.stdout).toMatch(/broken +INVALID/);
      const one = run(resolve("dist/cli.js"), ["validate", idle], env);
      expect(one.status).toBe(0);
      expect(one.stdout).toMatch(/✔ .*idle\.yaml\n.*\n  ⚠ step "orphan"/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("factory prints the notice once; scf prints none", () => {
    const f = run(resolve("dist/factory.js"), ["--help"]);
    expect(f.status).toBe(0);
    expect(f.stderr.split(NOTICE).length - 1).toBe(1);
    expect(f.stdout.startsWith("Spaghetti Code Foundry (scf) — run custom flows")).toBe(true);
    expect(f.stdout).toContain("scf run");
    expect(f.stdout).toContain('"factory" still works');
    const s = run(resolve("dist/cli.js"), ["--help"]);
    expect(s.stdout.startsWith("Spaghetti Code Foundry (scf) — run custom flows")).toBe(true);
    expect(s.stderr).not.toContain("note:");
    expect(s.stdout).not.toMatch(/^\s*factory /m);
  });

  it("SCF_HOME wins over FACTORY_HOME", () => {
    const a = mkdtempSync(join(tmpdir(), "scf-a-"));
    const b = mkdtempSync(join(tmpdir(), "scf-b-"));
    mkdirSync(join(a, "flows"));
    writeFileSync(join(a, "flows", "mine.yaml"), "name: mine\nworkspace: inplace\nsteps:\n  - {id: a, type: shell, run: 'true'}\n");
    const r = run(resolve("dist/cli.js"), ["flows"], { SCF_HOME: a, FACTORY_HOME: b });
    expect(r.stdout).toContain("mine");
    expect(r.stdout).toContain(a);
  });

  it("usage errors show a valid command", () => {
    const cli = resolve("dist/cli.js");
    expect(run(cli, ["run"]).stderr).toContain('usage: scf run <flow> --task "..."');
    expect(run(cli, ["new"]).stderr).toContain("usage: scf new <name> (letters");
    expect(run(cli, ["eval"]).stderr).toContain("usage: scf eval <suite.yaml> [--flows");
    expect(run(cli, ["validate"]).stderr).toContain("usage: scf validate <flow>");
  });

  it("scf watch --source monitor says the monitor only runs inside the server", () => {
    const cli = resolve("dist/cli.js");
    for (const extra of [[], ["--var", "github_repo=acme/app"]]) {
      const r = run(cli, ["watch", "--source", "monitor", ...extra]);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("only runs inside the server");
    }
  });

  it("scf watch refuses a wrong interval with the setting named, before any GitHub call", () => {
    const cli = resolve("dist/cli.js");
    const home = mkdtempSync(join(tmpdir(), "cli-watch-"));
    try {
      // one process only: the other option checks are unit tests (tests/watcher-settings.test.ts)
      const r = spawnSync(process.execPath, [cli, "watch", "--var", "github_repo=acme/app", "--once", "--every", "5x"], { encoding: "utf8", timeout: 15_000, env: { ...process.env, FACTORY_HOME: home } });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('every: invalid interval "5x"');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("scf watch default refuses a bad variable of the flow the run uses, before any GitHub call", () => {
    const home = mkdtempSync(join(tmpdir(), "cli-watch-vars-"));
    const gh = fakeGithub(); // if the check is lost, --once reaches only the fake
    try {
      const r = spawnSync(process.execPath, [resolve("dist/cli.js"), "watch", "default", "--var", "github_repo=acme/app", "--var", "risk_threshold=abc", "--once"], {
        encoding: "utf8", timeout: 15_000, cwd: home, env: { ...process.env, FACTORY_HOME: home, SCF_HOME: home, HOME: home },
      });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("invalid watcher settings");
      expect(r.stderr).toContain("vars.risk_threshold");
      expect(gh.ghLog()).toBe("");
    } finally {
      gh.restore();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("UI hints are exact commands", () => {
    expect(readFileSync("ui/dashboard.js", "utf8")).toContain('"scf eval evals/example.yaml"');
  });

  it("UI hints say scf", () => {
    const bad = /(?<![\w-])factory (run|resume|approve|reject|eval|clean|service|serve|ui|new|validate|flows|blocks|flow-guide|watch)\b/;
    for (const f of walk("ui").filter((p) => /\.(js|html)$/.test(p))) expect(readFileSync(f, "utf8"), f).not.toMatch(bad);
  });
});

describe("names that stay", () => {
  it("keeps the marker, labels and folders", () => {
    expect(BOT_MARKER).toBe("<!-- claude-factory");
    expect(Object.values(STATUS_LABELS).map((l) => l.name)).toEqual([
      "factory:working",
      "factory:done",
      "factory:needs-info",
      "factory:waiting-approval",
      "factory:failed",
      "factory:waiting",
    ]);
    expect(WatcherSchema.parse({ id: "w", github_repo: "o/r" }).label).toBe("claude-factory");
    expect(flowDir("repo", "/r")).toBe("/r/.claude-factory/flows");
    const descriptions = [...Object.values(STATUS_LABELS).map((l) => l.description), LABEL_WORDS.trigger, LABEL_WORDS.review, LABEL_WORDS.triggerReview];
    for (const d of descriptions) {
      expect(d).toContain("Foundry");
      expect(d.length).toBeLessThanOrEqual(100);
    }
  });

  it("docs use the new name", () => {
    const read = (f: string) => readFileSync(f, "utf8");
    const [readme, guide, authoring] = [read("README.md"), read("docs/USER_GUIDE.md"), read("docs/FLOW_AUTHORING.md")];
    expect(readme.startsWith("# Spaghetti Code Foundry\n")).toBe(true);
    expect(guide.startsWith("# Spaghetti Code Foundry user guide\n")).toBe(true);
    expect(authoring.startsWith("# Writing Spaghetti Code Foundry flows")).toBe(true);
    expect(readme).toContain("Formerly **claude-factory**");
    expect(guide).toContain("Formerly **claude-factory**");
    for (const d of [readme, guide, authoring]) expect(d).not.toMatch(/\b[Tt]he\s+factory\b/);
    expect(readme).toContain("git clone https://github.com/MeloMar-IT/spaghetti-code-foundry.git\ncd spaghetti-code-foundry\n");
    expect(guide).toContain("`~/.claude-factory/config.yaml`");
    expect(guide).toContain("`factory:working`");
  });

  it("the feature flow header uses the product name", () => {
    const text = readFileSync("tests/fixtures/flows/feature.yaml", "utf8"); // retired; kept as test material
    expect(text.split("\n")[0]).toContain("Spaghetti Code Foundry flow");
    expect(text).toContain("factory new my-flow");
  });

  it("built-in flows and tools keep FACTORY_ names", () => {
    // tools/area-lock also reads SCF_HOME and SCF_LOCK_DIR (it picks the data folder itself)
    for (const f of [...walk("flows"), ...walk("tools")]) {
      expect(readFileSync(f, "utf8").replace(/SCF_(HOME|LOCK_DIR)/g, ""), f).not.toContain("SCF_");
    }
  });
});

describe("repository links", () => {
  const REPO = "https://github.com/MeloMar-IT/spaghetti-code-foundry";
  const read = (f: string) => readFileSync(f, "utf8");

  it("package.json points to the new repository", () => {
    const pkg = readJson("package.json");
    expect(pkg.repository).toEqual({ type: "git", url: "git+" + REPO + ".git" });
    expect(pkg.homepage).toBe(REPO + "#readme");
    expect(pkg.bugs).toEqual({ url: REPO + "/issues" });
  });

  it("no link to the old repository is left", () => {
    const files = ["README.md", "CLAUDE.md", "package.json", ...walk("docs").filter((p) => p.endsWith(".md"))];
    for (const f of files) expect(read(f), f).not.toMatch(/github\.com[/:]MeloMar-IT\/claude-factory/i);
    expect(read("README.md")).toContain(`](${REPO})`);
  });

  it("README and guide tell existing clones to update the remote", () => {
    const [readme, guide] = [read("README.md"), read("docs/USER_GUIDE.md")];
    expect(readme).toContain(`git remote set-url origin ${REPO}.git`);
    expect(readme).toContain("git remote set-url origin git@github.com:MeloMar-IT/spaghetti-code-foundry.git");
    expect(guide).toContain(`git remote set-url origin ${REPO}.git`);
    for (const text of [readme, guide]) {
      expect(text).not.toMatch(/repository keep the old name/);
      const formerly = text.split("\n").find((l) => l.startsWith("Formerly **claude-factory**"));
      expect(formerly).toContain("`~/.spaghetti-code-foundry`");
    }
  });
});

describe("data folder", () => {
  const cli = resolve("dist/cli.js");
  const lockTool = resolve("tools/area-lock");
  const FLOW = "name: mine\nworkspace: inplace\nsteps:\n  - {id: a, type: shell, run: 'true'}\n";
  /** Runs a command with HOME set to `home` and no home or lock variables from the test setup. */
  const cleanEnv = () => {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(FACTORY_|SCF_)/.test(k)) env[k] = v;
    return env;
  };
  const clean = (file: string, args: string[], home: string, extra: Record<string, string> = {}) =>
    spawnSync(file, args, { encoding: "utf8", env: { ...cleanEnv(), HOME: home, ...extra } });
  const scf = (args: string[], home: string, extra: Record<string, string> = {}) => clean(process.execPath, [cli, ...args], home, extra);
  const withHome = () => {
    const home = mkdtempSync(join(tmpdir(), "scf-home-"));
    return { home, oldDir: join(home, ".claude-factory"), newDir: join(home, ".spaghetti-code-foundry") };
  };
  const seedOld = (oldDir: string) => {
    mkdirSync(join(oldDir, "flows"), { recursive: true });
    writeFileSync(join(oldDir, "flows", "mine.yaml"), FLOW);
  };

  it("scf skills import checks its syntax before any process starts", () => {
    const { home } = withHome();
    const none = scf(["skills", "import"], home);
    expect(none.status).not.toBe(0);
    expect(none.stderr).toContain("scf skills import <source-id> [<file>]");
    const opt = scf(["skills", "import", "x", "--repo", "."], home);
    expect(opt.status).not.toBe(0);
    expect(opt.stderr).toContain("unexpected option --repo");
    expect(scf(["--help"], home).stdout).toContain("scf skills import <source-id> [<file>]");
  });

  it("scf skills update is in the help and checks its syntax before any process starts", () => {
    const { home } = withHome();
    expect(scf(["--help"], home).stdout).toContain("scf skills update <source-id> [--owner <@user>] [--reviewer <@user>] [--licence <id>]");
    const usage = "usage: scf skills update <source-id> [--owner <@user>] [--reviewer <@user>] [--licence <id>]";
    const none = scf(["skills", "update"], home);
    expect(none.status).not.toBe(0);
    expect(none.stderr).toContain(usage);
    const bad = scf(["skills", "update", "Bad_Id"], home);
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toContain(usage);
    const opt = scf(["skills", "update", "x", "--repo", "."], home);
    expect(opt.status).not.toBe(0);
    expect(opt.stderr).toContain("unexpected option --repo");
    const owner = scf(["skills", "update", "x", "--owner", "nobody"], home);
    expect(owner.status).not.toBe(0);
    expect(owner.stderr).toContain("--owner must be a GitHub user or team");
  });

  it("scf skills discover is in the help and checks its syntax first", () => {
    const { home } = withHome();
    expect(scf(["--help"], home).stdout).toContain("scf skills discover [<export-file> [<file>]]");
    const r = scf(["skills", "discover", "a", "b", "c"], home);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("usage: scf skills discover [<export-file> [<file>]]");
  });

  it("scf run writes who started the run", () => {
    const { home, oldDir } = withHome();
    seedOld(oldDir);
    const repo = join(home, "repo");
    mkdirSync(repo);
    const runs = join(home, "runs");
    const r = scf(["run", "mine", "--repo", repo, "--runs-dir", runs], home);
    expect(r.status).toBe(0);
    const [id] = readdirSync(runs);
    expect(readJson(join(runs, id!, "run.json")).source).toBe("cli");
  });

  it("scf flows moves ~/.claude-factory to ~/.spaghetti-code-foundry and keeps the backup", () => {
    const { home, oldDir, newDir } = withHome();
    seedOld(oldDir);
    const r = scf(["flows"], home);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("mine");
    expect(r.stdout).toContain(newDir);
    expect(existsSync(join(newDir, "flows", "mine.yaml"))).toBe(true);
    expect(existsSync(join(oldDir, "flows", "mine.yaml"))).toBe(true);
    expect(existsSync(join(oldDir, "MOVED-TO-SPAGHETTI-CODE-FOUNDRY.txt"))).toBe(true);
    expect(r.stderr).toContain("note: moved the data folder");
  });

  it("refuses to run when the note exists but the new folder is missing; help still works", () => {
    const { home, oldDir } = withHome();
    seedOld(oldDir);
    writeFileSync(join(oldDir, "MOVED-TO-SPAGHETTI-CODE-FOUNDRY.txt"), "moved");
    const r = scf(["flows"], home);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("SCF_HOME");
    expect(existsSync(join(home, ".spaghetti-code-foundry"))).toBe(false);
    expect(scf(["--help"], home).status).toBe(0);
  });

  it("scf skills selections check is in the help and does not choose or move the data folder", () => {
    const { home, oldDir, newDir } = withHome();
    seedOld(oldDir);
    const file = join(home, "skill-selections.yaml");
    const entry = `{source: s, skill: k, digest: "sha256:${"a".repeat(64)}", scope: portable, category: c, capabilities: [x], owner: "@octocat", reviewed: "2026-01-01"}`;
    writeFileSync(file, `schema: 1\nselections:\n  - ${entry}\n`);
    expect(scf(["--help"], home).stdout).toContain("scf skills selections check [<file>]");
    const r = scf(["skills", "selections", "check", file], home);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("OK 1 selections");
    expect(r.stderr).not.toContain("note:");
    expect(existsSync(newDir)).toBe(false);
    writeFileSync(join(oldDir, "MOVED-TO-SPAGHETTI-CODE-FOUNDRY.txt"), "moved");
    expect(scf(["skills", "selections", "check", file], home).status).toBe(0);
  });

  it("scf skills releases check is in the help and does not choose or move the data folder", () => {
    const { home, oldDir, newDir } = withHome();
    seedOld(oldDir);
    const file = join(home, "skill-releases.yaml");
    writeFileSync(file, "schema: 1\nrepository: github.com/acme/scf-skills\nreleases:\n  - catalogue: acme\n    version: 1.0.0\n    skills:\n      - source: s\n        id: k\n");
    expect(scf(["--help"], home).stdout).toContain("scf skills releases check [<file>]");
    expect(scf(["--help"], home).stdout).toContain("scf skills release publish <catalogue>@<version>");
    const r = scf(["skills", "releases", "check", file], home);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("OK 1 releases for");
    expect(r.stderr).not.toContain("note:");
    expect(existsSync(newDir)).toBe(false);
  });

  it("scf skills profiles evaluate is in the help, prints a PROBLEM without sources and does not choose or move the data folder", () => {
    const { home, oldDir, newDir } = withHome();
    seedOld(oldDir);
    expect(scf(["--help"], home).stdout).toContain("scf skills profiles evaluate <source-id>");
    const r = scf(["skills", "profiles", "evaluate", "lib"], home);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("PROBLEM");
    expect(r.stderr).not.toContain("note:");
    expect(existsSync(newDir)).toBe(false);
  });

  it("scf skills selections evaluate is in the help, prints a PROBLEM without sources and does not choose or move the data folder", () => {
    const { home, oldDir, newDir } = withHome();
    seedOld(oldDir);
    expect(scf(["--help"], home).stdout).toContain("scf skills selections evaluate <source-id> [<file>]");
    const r = scf(["skills", "selections", "evaluate", "lib"], home);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("PROBLEM");
    expect(r.stderr).not.toContain("note:");
    expect(existsSync(newDir)).toBe(false);
  });

  it("scf skills sources check does not choose or move the data folder", () => {
    const { home, oldDir, newDir } = withHome();
    seedOld(oldDir);
    const file = join(home, "skill-sources.yaml");
    writeFileSync(
      file,
      [
        "schema: 1",
        "sources:",
        "  - id: example-skills",
        "    repository: https://github.com/example/skills",
        "    status: enabled",
        "    ref: {track: main, approved: '0123456789abcdef0123456789abcdef01234567'}",
        "    paths: [skills]",
        "    adapter: agent-skills",
        "    trust: community",
        "    licence: {allow: [MIT]}",
        "    update: {cadence: weekly}",
        "    owner: '@octocat'",
        "    review: {by: '@octocat', on: '2026-01-01', commit: '0123456789abcdef0123456789abcdef01234567', licence: MIT}",
        "",
      ].join("\n"),
    );
    const r = scf(["skills", "sources", "check", file], home);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("OK 1 sources, 1 enabled");
    expect(r.stderr).not.toContain("note:");
    expect(existsSync(newDir)).toBe(false);
    expect(existsSync(join(oldDir, "MOVED-TO-SPAGHETTI-CODE-FOUNDRY.txt"))).toBe(false);
    writeFileSync(join(oldDir, "MOVED-TO-SPAGHETTI-CODE-FOUNDRY.txt"), "moved");
    expect(scf(["flows"], home).status).toBe(1);
    expect(scf(["skills", "sources", "check", file], home).status).toBe(0);
    const profFile = join(home, "skill-source-profiles.yaml");
    writeFileSync(profFile, "schema: 1\nsources: []\n");
    expect(scf(["skills", "profiles", "check", profFile], home).status).toBe(0);
  });

  it("scf skills connectors does not choose or move the data folder", () => {
    const { home, oldDir, newDir } = withHome();
    seedOld(oldDir);
    const r = scf(["skills", "connectors"], home);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("awesome-copilot");
    expect(r.stderr).not.toContain("note:");
    expect(existsSync(newDir)).toBe(false);
    writeFileSync(join(oldDir, "MOVED-TO-SPAGHETTI-CODE-FOUNDRY.txt"), "moved");
    expect(scf(["skills", "connectors"], home).status).toBe(0);
    expect(scf(["--help"], home).stdout).toContain("scf skills connectors");
  });

  it("scf skills scan reads the old data folder and does not move, copy or lock it", () => {
    const { home, oldDir, newDir } = withHome();
    seedOld(oldDir);
    const commit = "a".repeat(40);
    writeFileSync(
      join(home, "skill-sources.yaml"),
      [
        "schema: 1",
        "sources:",
        "  - id: example-skills",
        "    repository: https://github.com/example/skills",
        "    status: enabled",
        `    ref: {track: main, approved: '${commit}'}`,
        "    paths: [skills]",
        "    adapter: agent-skills",
        "    trust: community",
        "    licence: {allow: [MIT]}",
        "    update: {cadence: weekly}",
        "    owner: '@octocat'",
        `    review: {by: '@octocat', on: '2026-01-01', commit: '${commit}', licence: MIT}`,
        "",
      ].join("\n"),
    );
    const parsed = readSources(join(home, "skill-sources.yaml"));
    if (parsed.state !== "ok") throw new Error("bad sources");
    const body = "---\nname: demo\ndescription: A demo skill.\n---\n\nBody.\n";
    const entry: TreeEntry = { path: "skills/demo/SKILL.md", kind: "file", size: Buffer.byteLength(body), id: "id:1" };
    const staged = publishImport(prepareImport(parsed.manifest.sources[0]!, { list: () => [entry], read: () => [Buffer.from(body)] }), { home: oldDir });
    expect(staged.state).toBe("staged");
    const snap = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) => {
        const p = join(d, e.name);
        const st = statSync(p);
        return e.isDirectory() ? [`${p} ${st.mode} ${st.mtimeMs}`, ...snap(p)] : [`${p} ${st.mode} ${st.mtimeMs} ${readFileSync(p).toString("hex")}`];
      });
    const before = snap(home);
    const r = spawnSync(process.execPath, [cli, "skills", "scan", "example-skills"], { encoding: "utf8", cwd: home, env: { ...cleanEnv(), HOME: home } });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("OK ");
    expect(r.stdout).toContain("SCANNED 1 skill from github.com/example/skills@aaaaaaaaaaaa");
    expect(r.stderr).not.toContain("note:");
    expect(existsSync(newDir)).toBe(false);
    expect(snap(home)).toEqual(before);
    writeFileSync(join(oldDir, "MOVED-TO-SPAGHETTI-CODE-FOUNDRY.txt"), "moved");
    const after = snap(home);
    const again = spawnSync(process.execPath, [cli, "skills", "scan", "example-skills"], { encoding: "utf8", cwd: home, env: { ...cleanEnv(), HOME: home } });
    expect(again.status).toBe(1);
    expect(again.stdout).toContain("PROBLEM no staged import");
    expect(existsSync(newDir)).toBe(false);
    expect(snap(home)).toEqual(after);
  });

  it("scf skills scan is in the help and checks its syntax first", () => {
    const { home } = withHome();
    expect(scf(["--help"], home).stdout).toContain("scf skills scan <source-id>");
    const r = scf(["skills", "scan"], home);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("scf skills scan <source-id> [<exceptions-file>]");
  });

  it("scf skills review is in the help and checks its syntax first", () => {
    const { home } = withHome();
    expect(scf(["--help"], home).stdout).toContain("scf skills review <source-id> [--markdown]");
    const r = scf(["skills", "review"], home);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("scf skills review <source-id> [--markdown]");
  });

  it("scf skills review --markdown reads the old data folder and does not move, copy or lock it", () => {
    const { home, oldDir, newDir } = withHome();
    seedOld(oldDir);
    const commit = "a".repeat(40);
    writeFileSync(
      join(home, "skill-sources.yaml"),
      [
        "schema: 1", "sources:", "  - id: example-skills", "    repository: https://github.com/example/skills", "    status: enabled",
        `    ref: {track: main, approved: '${commit}'}`, "    paths: [skills]", "    adapter: agent-skills", "    trust: community",
        "    licence: {allow: [MIT]}", "    update: {cadence: weekly}", "    owner: '@octocat'",
        `    review: {by: '@octocat', on: '2026-01-01', commit: '${commit}', licence: MIT}`, "",
      ].join("\n"),
    );
    const parsed = readSources(join(home, "skill-sources.yaml"));
    if (parsed.state !== "ok") throw new Error("bad sources");
    const body = "---\nname: demo\ndescription: A demo skill.\n---\n\nBody.\n";
    const entry: TreeEntry = { path: "skills/demo/SKILL.md", kind: "file", size: Buffer.byteLength(body), id: "id:1" };
    expect(publishImport(prepareImport(parsed.manifest.sources[0]!, { list: () => [entry], read: () => [Buffer.from(body)] }), { home: oldDir }).state).toBe("staged");
    const snap = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) => {
        const p = join(d, e.name);
        const st = statSync(p);
        return e.isDirectory() ? [`${p} ${st.mode} ${st.mtimeMs}`, ...snap(p)] : [`${p} ${st.mode} ${st.mtimeMs} ${readFileSync(p).toString("hex")}`];
      });
    const before = snap(home);
    const r = spawnSync(process.execPath, [cli, "skills", "review", "example-skills", "--markdown"], { encoding: "utf8", cwd: home, env: { ...cleanEnv(), HOME: home } });
    expect(r.stdout).toContain("## Skill import review");
    expect(r.stdout).toContain("not promoted");
    expect(r.status).toBe(1); // no licence file: the licence is missing
    expect(r.stderr).not.toContain("note:");
    expect(existsSync(newDir)).toBe(false);
    expect(snap(home)).toEqual(before);
  });

  it("scf skills assess is in the help and checks its syntax first", () => {
    const { home } = withHome();
    expect(scf(["--help"], home).stdout).toContain("scf skills assess <source-id>");
    const r = scf(["skills", "assess"], home);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("scf skills assess <source-id>");
  });

  it("scf skills compare is in the help and checks its syntax first", () => {
    const { home } = withHome();
    expect(scf(["--help"], home).stdout).toContain("scf skills compare <source-id>");
    const r = scf(["skills", "compare"], home);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("scf skills compare <source-id>");
  });

  it("scf skills assess reads the old data folder and does not move, copy or lock it", () => {
    const { home, oldDir, newDir } = withHome();
    seedOld(oldDir);
    const commit = "a".repeat(40);
    writeFileSync(
      join(home, "skill-sources.yaml"),
      [
        "schema: 1",
        "sources:",
        "  - id: example-skills",
        "    repository: https://github.com/obra/superpowers",
        "    status: enabled",
        `    ref: {track: main, approved: '${commit}'}`,
        "    paths: [skills]",
        "    adapter: agent-skills",
        "    trust: community",
        "    licence: {allow: [MIT]}",
        "    update: {cadence: weekly}",
        "    owner: '@octocat'",
        `    review: {by: '@octocat', on: '2026-01-01', commit: '${commit}', licence: MIT}`,
        "",
      ].join("\n"),
    );
    const parsed = readSources(join(home, "skill-sources.yaml"));
    if (parsed.state !== "ok") throw new Error("bad sources");
    const body = "---\nname: demo\ndescription: A demo skill.\n---\n\nBody.\n";
    const entry: TreeEntry = { path: "skills/demo/SKILL.md", kind: "file", size: Buffer.byteLength(body), id: "id:1" };
    const staged = publishImport(prepareImport(parsed.manifest.sources[0]!, { list: () => [entry], read: () => [Buffer.from(body)] }), { home: oldDir });
    expect(staged.state).toBe("staged");
    const snap = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) => {
        const p = join(d, e.name);
        const st = statSync(p);
        return e.isDirectory() ? [`${p} ${st.mode} ${st.mtimeMs}`, ...snap(p)] : [`${p} ${st.mode} ${st.mtimeMs} ${readFileSync(p).toString("hex")}`];
      });
    const before = snap(home);
    const r = spawnSync(process.execPath, [cli, "skills", "assess", "example-skills"], { encoding: "utf8", cwd: home, env: { ...cleanEnv(), HOME: home } });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("not-selected");
    expect(r.stdout).toContain("ASSESSED 1 skill from github.com/obra/superpowers@aaaaaaaaaaaa");
    expect(r.stderr).not.toContain("note:");
    expect(existsSync(newDir)).toBe(false);
    expect(snap(home)).toEqual(before);
  });

  it("scf skills evaluate checks its input before any fetch and leaves the old data folder alone", () => {
    const { home, oldDir, newDir } = withHome();
    seedOld(oldDir);
    writeFileSync(
      join(home, "skill-sources.yaml"),
      [
        "schema: 1",
        "sources:",
        "  - id: example-skills",
        "    repository: https://github.com/example/skills",
        "    status: disabled",
        "    reason: domain not selected",
        "    ref: {track: main}",
        "    paths: [skills]",
        "    adapter: agent-skills",
        "    trust: community",
        "    licence: {allow: [MIT]}",
        "    update: {cadence: weekly}",
        "    owner: '@octocat'",
        "",
      ].join("\n"),
    );
    const snap = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) => {
        const p = join(d, e.name);
        return e.isDirectory() ? [p, ...snap(p)] : [`${p} ${readFileSync(p).toString("hex")}`];
      });
    const before = snap(home);
    expect(scf(["--help"], home).stdout).toContain("scf skills evaluate <source-id>");
    for (const args of [[], ["Bad_Id"], ["example-skills"]]) {
      const r = spawnSync(process.execPath, [cli, "skills", "evaluate", ...args], { encoding: "utf8", cwd: home, env: { ...cleanEnv(), HOME: home } });
      expect(r.status).not.toBe(0);
      expect(r.stdout + r.stderr).toMatch(args.length === 1 && args[0] === "example-skills" ? /PROBLEM/ : /scf skills evaluate <source-id>/);
      expect(r.stderr).not.toContain("note:");
      expect(existsSync(newDir)).toBe(false);
      expect(snap(home)).toEqual(before);
    }
  });

  it("scf skills promote check is in the help and checks its syntax first", () => {
    const { home } = withHome();
    expect(scf(["--help"], home).stdout).toContain("scf skills promote check <source-id>");
    const r = scf(["skills", "promote"], home);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("scf skills promote check <source-id> [<exceptions-file>]");
  });

  it("scf skills score and gate are in the help and check their syntax first", () => {
    const { home } = withHome();
    const help = scf(["--help"], home).stdout;
    for (const sub of ["score", "gate"]) {
      expect(help).toContain(`scf skills ${sub} <source-id> [<suite-file>]`);
      const r = scf(["skills", sub], home);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain(`scf skills ${sub} <source-id> [<suite-file>]`);
    }
  });

  it("scf skills score and gate leave an old data folder alone: no move, no copy, no lock", () => {
    const { home, oldDir, newDir } = withHome();
    seedOld(oldDir);
    writeFileSync(
      join(home, "skill-sources.yaml"),
      ["schema: 1", "sources:", "  - id: example-skills", "    repository: https://github.com/example/skills", "    status: disabled", "    reason: domain not selected", "    ref: {track: main}", "    paths: [skills]", "    adapter: agent-skills", "    trust: community", "    licence: {allow: [MIT]}", "    update: {cadence: weekly}", "    owner: '@octocat'", ""].join("\n"),
    );
    const snap = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) => {
        const p = join(d, e.name);
        return e.isDirectory() ? [p, ...snap(p)] : [`${p} ${readFileSync(p).toString("hex")}`];
      });
    const before = snap(home);
    for (const sub of ["score", "gate"]) {
      const r = spawnSync(process.execPath, [cli, "skills", sub, "example-skills"], { encoding: "utf8", cwd: home, env: { ...cleanEnv(), HOME: home } });
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("PROBLEM source example-skills has no approved commit");
      expect(r.stderr).not.toContain("note:");
      expect(existsSync(newDir)).toBe(false);
      expect(snap(home)).toEqual(before);
    }
  });

  it("--help shows the old folder while only that exists, and does not move it", () => {
    const { home, oldDir, newDir } = withHome();
    seedOld(oldDir);
    const r = scf(["--help"], home);
    expect(r.stdout).toContain(join(oldDir, "runs"));
    expect(existsSync(newDir)).toBe(false);
  });

  it("an empty SCF_HOME does not hide FACTORY_HOME", () => {
    const { home } = withHome();
    const a = mkdtempSync(join(tmpdir(), "scf-a-"));
    mkdirSync(join(a, "flows"));
    writeFileSync(join(a, "flows", "mine.yaml"), FLOW);
    const r = scf(["flows"], home, { SCF_HOME: "", FACTORY_HOME: a });
    expect(r.stdout).toContain(a);
    expect(readdirSync(home)).toEqual([]);
  });

  it("tools/area-lock picks the same default folder", () => {
    const only = withHome();
    seedOld(only.oldDir);
    expect(clean(lockTool, ["list"], only.home).status).toBe(0);
    expect(existsSync(join(only.oldDir, "locks", "local"))).toBe(true);
    expect(existsSync(only.newDir)).toBe(false);

    const both = withHome();
    seedOld(both.oldDir);
    mkdirSync(both.newDir);
    clean(lockTool, ["list"], both.home);
    expect(existsSync(join(both.newDir, "locks", "local"))).toBe(true);
    expect(existsSync(join(both.oldDir, "locks"))).toBe(false);

    const neither = withHome();
    clean(lockTool, ["list"], neither.home);
    expect(existsSync(join(neither.newDir, "locks", "local"))).toBe(true);

    const moved = withHome();
    seedOld(moved.oldDir);
    writeFileSync(join(moved.oldDir, "MOVED-TO-SPAGHETTI-CODE-FOUNDRY.txt"), "moved");
    const r = clean(lockTool, ["list"], moved.home);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("SCF_HOME");
    expect(existsSync(join(moved.oldDir, "locks"))).toBe(false);
    expect(existsSync(moved.newDir)).toBe(false);
  });
});

describe("scf resume, approve and reject of a closed issue", { timeout: 120_000 }, () => {
  const cli = resolve("dist/cli.js");
  const MESSAGE = "The issue is closed — nothing to retry. Reopen the issue if the work is still wanted.";
  const HINT = " Use --force to resume it anyway.";
  let gh: ReturnType<typeof fakeGithub>;
  let home: string;
  let runs: string;
  const scf = (args: string[]) => run(cli, [...args, "--runs-dir", runs], { SCF_HOME: home, FACTORY_HOME: home });
  const setIssue = (state: string) => (process.env.FAKE_GH_ISSUES = JSON.stringify([{ number: 7, state }]));
  const graphql = () => (gh.ghLog().match(/api graphql/g) ?? []).length;
  const made = (name: string, yaml: string) => {
    mkdirSync(join(home, "flows"), { recursive: true });
    writeFileSync(join(home, "flows", `${name}.yaml`), yaml);
    const r = scf(["run", name, "--repo", home, "--var", "github_repo=acme/app", "--var", "issue=7"]);
    return /run:\s+(\S+)/.exec(r.stdout)![1]!;
  };
  const failing = () => made("flaky", `name: flaky\nworkspace: inplace\nsteps:\n  - {id: a, type: shell, run: 'test -f ${join(home, "ok")}'}\n`);
  const waiting = () => made("gated", `name: gated\nworkspace: inplace\nsteps:\n  - {id: gate, type: approval, message: "ok?"}\n  - {id: after, type: shell, run: 'true'}\n`);

  beforeEach(() => {
    gh = fakeGithub();
    home = mkdtempSync(join(tmpdir(), "scf-gate-"));
    runs = join(home, "runs");
  });
  afterEach(() => {
    delete process.env.FAKE_GH_ISSUES;
    delete process.env.FAKE_GH_FAIL;
    gh.restore();
  });

  it("refuses resume with the sentence and the force hint; --force runs without asking GitHub", () => {
    const id = failing();
    setIssue("CLOSED");
    const r = scf(["resume", id]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(MESSAGE + HINT);
    const before = graphql();
    writeFileSync(join(home, "ok"), "");
    const f = scf(["resume", id, "--force"]);
    expect(f.status).toBe(0);
    expect(f.stdout).toContain("run:");
    expect(graphql()).toBe(before);
  });

  it("prints one line and continues when the check cannot be made", () => {
    const id = failing();
    writeFileSync(join(home, "ok"), "");
    process.env.FAKE_GH_FAIL = "api graphql";
    const r = scf(["resume", id]);
    expect(r.stdout.split("could not check on GitHub whether the issue is closed — continuing").length - 1).toBe(1);
    expect(r.status).toBe(0);
  });

  it("lets a reopened issue through", () => {
    const id = failing();
    setIssue("CLOSED");
    expect(scf(["resume", id]).status).toBe(1);
    setIssue("OPEN");
    writeFileSync(join(home, "ok"), "");
    expect(scf(["resume", id]).status).toBe(0);
  });

  it.each([["approve"], ["reject"]])("refuses %s on a closed issue, and --force runs it", (cmd) => {
    const id = waiting();
    setIssue("CLOSED");
    const r = scf([cmd, id]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(MESSAGE + HINT);
    expect(scf([cmd, id, "--force"]).stdout).toContain("run:");
  });

  describe("of a retired flow", () => {
    const RETIRED = (name: string) => `The flow "${name}" is retired — this run cannot be resumed. Start the work again with a current flow.`;
    /** The run as a watcher left it (no hand-start mark), with its flow file gone unless `keep`. */
    const retire = (id: string, name: string, keep = false) => {
      const file = join(runs, id, "run.json");
      const s = JSON.parse(readFileSync(file, "utf8"));
      delete s.source;
      writeFileSync(file, JSON.stringify(s));
      if (!keep) rmSync(join(home, "flows", `${name}.yaml`));
    };

    it("refuses resume with the sentence and the force hint; --force continues", () => {
      const id = failing();
      retire(id, "flaky");
      const r = scf(["resume", id]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(RETIRED("flaky") + HINT);
      writeFileSync(join(home, "ok"), "");
      expect(scf(["resume", id, "--force"]).status).toBe(0);
    });

    it.each([["approve"], ["reject"]])("refuses %s, and --force runs it", (cmd) => {
      const id = waiting();
      retire(id, "gated");
      const r = scf([cmd, id]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(RETIRED("gated") + HINT);
      expect(scf([cmd, id, "--force"]).stdout).toContain("run:");
    });

    it("lets the closed message win", () => {
      const id = failing();
      retire(id, "flaky");
      setIssue("CLOSED");
      expect(scf(["resume", id]).stderr).toContain(MESSAGE + HINT);
    });

    it("resumes while the flow file is still there, and a hand-started run whose file is gone", () => {
      const a = failing();
      retire(a, "flaky", true);
      writeFileSync(join(home, "ok"), "");
      expect(scf(["resume", a]).status).toBe(0);
      rmSync(join(home, "ok"));
      const b = failing();
      rmSync(join(home, "flows", "flaky.yaml"));
      writeFileSync(join(home, "ok"), "");
      expect(JSON.parse(readFileSync(join(runs, b, "run.json"), "utf8")).source).toBe("cli");
      expect(scf(["resume", b]).status).toBe(0);
    });
  });

  it("shows --dev on both server commands", () => {
    const lines = run(cli, ["--help"]).stdout.split("\n");
    for (const c of ["scf ui", "scf serve"]) expect(lines.find((l) => l.includes(`${c} [`))).toContain("[--dev]");
  });

  it("shows --force in the usage", () => {
    const out = run(cli, ["--help"]).stdout;
    for (const c of ["resume <run-id> [--from <step>] [--force]", 'approve <run-id> [--note "..."] [--force]', 'reject <run-id> [--note "..."] [--force]']) expect(out).toContain(c);
  });
});
