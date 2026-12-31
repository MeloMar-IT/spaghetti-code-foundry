import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RestoreError, ruleFix } from "../tools/rule-fix.mjs";

// The real chain (#2064): a helper process runs ruleFix with a real formatter command. The formatter damages the story file and keeps
// running. The helper is killed while the formatter's process group lives on; a restart must refuse until that group is gone, then put
// the file back. Only this file starts processes; the other rule-fix tests use fakes.
// test-budget: about 3 s on a quiet machine; it starts one helper node process and one formatter process group, both stopped in finally.
const gitEnv = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", env: { ...process.env, ...gitEnv } });
const STORY = "const  a  =  1;\n";
const TOOL = new URL("../tools/rule-fix.mjs", import.meta.url).href;
// the formatter: it empties the story file and then keeps running (it is the process a killed helper leaves behind)
const FORMATTER = `node -e "require('fs').writeFileSync('src/a.js','');setInterval(()=>{},100000)"`;
const FINDING = { id: "T1", sources: ["static"], severity: "high", text: "static checks failed: exit 1", blocking: true };
const ENV = { FACTORY_VAR_STATIC_CHECK_CMD: 'node -e "process.exit(1)"', FACTORY_VAR_TEST_CMD: "off" };

let scratch = "";
beforeAll(() => {
  scratch = mkdtempSync(join(realpathSync(tmpdir()), "rule-fix-restart-"));
  // the helper script: it runs ruleFix with the formatter command given on its argument list
  writeFileSync(
    join(scratch, "helper.mjs"),
    [
      "const [toolUrl, runDir, repo, fmt] = process.argv.slice(2);",
      "const { ruleFix } = await import(toolUrl);",
      `await ruleFix(${JSON.stringify(ENV)}, runDir, repo, { detect: (kind) => (kind === "format" ? fmt : "") });`,
    ].join("\n"),
  );
});
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** Whether a process group still exists (EPERM means it exists, owned by someone else). */
const groupAlive = (pid: number) => {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: string })?.code === "EPERM";
  }
};

/** Waits until a condition holds: polls the state at a short interval, and fails after a long deadline. */
async function waitFor(cond: () => boolean, ms = 15000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("the expected state did not appear");
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("a helper killed while its formatter runs on", () => {
  it("the restart refuses while the formatter's group is alive, then puts the story file back once it is gone", async () => {
    const root = mkdtempSync(join(scratch, "case-"));
    const repo = join(root, "repo");
    const runDir = join(root, "run");
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(runDir);
    writeFileSync(join(repo, "src", "a.js"), "const a = 1;\n");
    git(repo, "init", "-q", "-b", "develop");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "one");
    writeFileSync(join(repo, "src", "a.js"), STORY);
    writeFileSync(join(runDir, "findings.json"), JSON.stringify({ version: 1, collect: { cause: "tests", findings: [FINDING] } }, null, 2) + "\n");

    let helper: ChildProcess | undefined;
    let formatterPid = 0;
    try {
      helper = spawn(process.execPath, [join(scratch, "helper.mjs"), TOOL, runDir, repo, FORMATTER], { detached: true, stdio: "ignore" });
      const pidFile = join(runDir, "rule-fix-pending", "formatter.pid");
      const story = () => readFileSync(join(repo, "src", "a.js"), "utf8");
      // the formatter has started (its pid is recorded) and has emptied the story file
      await waitFor(() => existsSync(pidFile) && /^\d+$/.test(readFileSync(pidFile, "utf8").trim()) && story() === "");
      formatterPid = Number(readFileSync(pidFile, "utf8").trim());
      const exited = new Promise<void>((resolve) => helper?.once("exit", () => resolve()));
      helper.kill("SIGKILL"); // only the helper dies; the formatter's own process group is not signalled
      await exited;
      expect(groupAlive(formatterPid)).toBe(true);

      // the restart must not restore while the formatter could still write
      const restart = () => ruleFix(ENV, runDir, repo, { detect: () => "" });
      const error: unknown = await restart().then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(RestoreError);
      expect((error as Error).message).toContain("may still be running");
      expect(story()).toBe("");
      expect(existsSync(join(runDir, "rule-fix-pending", "manifest.json"))).toBe(true);

      // the formatter's group is stopped: now the restart puts the file back and removes the record
      process.kill(-formatterPid, "SIGKILL");
      await waitFor(() => !groupAlive(formatterPid));
      const r = await restart();
      expect(r.text).toContain("an interrupted formatter run was found");
      expect(story()).toBe(STORY);
      expect(git(repo, "status", "--porcelain")).toBe(" M src/a.js\n"); // only the story's own change is left
      expect(existsSync(join(runDir, "rule-fix-pending"))).toBe(false);
    } finally {
      if (formatterPid > 0 && groupAlive(formatterPid)) process.kill(-formatterPid, "SIGKILL");
      if (helper && helper.exitCode === null && helper.signalCode === null) helper.kill("SIGKILL");
      rmSync(root, { recursive: true, force: true });
    }
  });
});
