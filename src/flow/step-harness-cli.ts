/** `scf test-step <flow> <step-id>`: run one shell step alone and check it. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { redactText } from "../credentials/redact.js";
import { effectiveVars } from "../engine/runner.js";
import { loadFlow } from "./load.js";
import { checkStepResult, harnessStep, runShellStepAlone } from "./step-harness.js";

export const TEST_STEP_USAGE = `usage: scf test-step <flow> <step-id> [options]
Run one shell step of a flow alone and check it. Ends with 0 when every check passes, 1 when one fails.
  -r, --repo <dir>          Where to look the flow up (default: current directory)
      --workspace <dir>     Where the step runs (default: a new empty folder). The step can change what is in it
      --run-dir <dir>       The run folder, {{run.dir}} (default: a new empty folder)
  -v, --var key=value       Override a flow variable (repeatable)
      --out step=file       Output of an earlier step, read from a file (repeatable, in run order)
  -t, --task <text>         Task description (or --task-file <path>)
      --fake-bin <dir>      A folder of fake tools, put first on PATH
      --expect-exit <n>     Expected exit code (default 0)
      --expect-file <path>  A file that must be in the workspace (repeatable)
      --expect-run-file <path>  A file that must be in the run folder (repeatable)
      --timeout <seconds>   Time limit of the step (default: the step's or flow's timeout_sec, else 600)
      --keep                Keep the temporary folders`;

const usageError = (message: string) => new Error(`${message}\n\n${TEST_STEP_USAGE}`);

function pair(option: string, text: string): [string, string] {
  const eq = text.indexOf("=");
  if (eq < 1) throw usageError(`${option} expects name=value, got "${text}"`);
  return [text.slice(0, eq), text.slice(eq + 1)];
}

function parse(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      strict: true,
      allowPositionals: true,
      options: {
        repo: { type: "string", short: "r" },
        workspace: { type: "string" },
        "run-dir": { type: "string" },
        var: { type: "string", short: "v", multiple: true },
        out: { type: "string", multiple: true },
        task: { type: "string", short: "t" },
        "task-file": { type: "string" },
        "fake-bin": { type: "string" },
        "expect-exit": { type: "string" },
        "expect-file": { type: "string", multiple: true },
        "expect-run-file": { type: "string", multiple: true },
        timeout: { type: "string" },
        keep: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (e) {
    throw usageError((e as Error).message);
  }
}

export async function testStepCommand(argv: string[], io: { out(s: string): void; err(s: string): void }, o: { cwd?: string } = {}): Promise<number> {
  const { values, positionals } = parse(argv);
  if (values.help) return io.out(TEST_STEP_USAGE), 0;
  const [flowName, stepId, ...more] = positionals;
  if (!flowName || !stepId || more.length) throw new Error(TEST_STEP_USAGE);
  const expectExit = values["expect-exit"] ?? "0";
  if (!/^\d{1,3}$/.test(expectExit)) throw usageError(`--expect-exit expects a number, got "${expectExit}"`);
  if (values.task !== undefined && values["task-file"] !== undefined) throw usageError("give --task or --task-file, not both");
  if (values.timeout !== undefined && !/^(?=.*[1-9])\d{1,6}(\.\d{1,3})?$/.test(values.timeout)) throw usageError(`--timeout expects seconds above 0, got "${values.timeout}"`);
  const timeoutMs = values.timeout !== undefined ? Math.round(Number(values.timeout) * 1000) : undefined;
  const given = Object.fromEntries((values.var ?? []).map((v) => pair("--var", v)));
  const outFiles = (values.out ?? []).map((v) => pair("--out", v));

  const cwd = o.cwd ?? process.cwd();
  const at = (path: string) => resolve(cwd, path);
  const repo = at(values.repo ?? ".");
  const { flow } = loadFlow(flowName, repo);
  harnessStep(flow, stepId); // refused before any folder is made
  const vars = effectiveVars(flow, repo, given, io.err);

  let made: string | undefined;
  const stop = new AbortController();
  const onSignal = () => stop.abort();
  // Ctrl+C stops the step and still removes the temporary folders
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    // two levels deep: a step that writes to "{{run.dir}}/../.." stays inside the temporary folder
    const temporary = (name: string) => {
      made ??= mkdtempSync(join(tmpdir(), "scf-test-step-"));
      const dir = join(made, name);
      mkdirSync(dir, { recursive: true });
      return dir;
    };
    const workspace = values.workspace !== undefined ? at(values.workspace) : temporary("workspace");
    const runDir = values["run-dir"] !== undefined ? at(values["run-dir"]) : temporary("runs/run");
    const r = await runShellStepAlone({
      flow,
      stepId,
      workspace,
      runDir,
      vars,
      outputs: outFiles.map(([id, file]): [string, string] => [id, readFileSync(at(file), "utf8")]),
      task: values["task-file"] !== undefined ? readFileSync(at(values["task-file"]), "utf8") : values.task,
      ...(values["fake-bin"] !== undefined ? { fakeTools: at(values["fake-bin"]) } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      signal: stop.signal,
    });
    const checks = checkStepResult(r, { exitCode: Number(expectExit), workspaceFiles: values["expect-file"], runFiles: values["expect-run-file"] });
    io.out(`step ${stepId} of ${flow.name} (shell)`);
    io.out("--- output ---");
    io.out(redactText(r.output.replace(/\n$/, "")));
    io.out("--- checks ---");
    for (const c of checks) io.out(c.line);
    if (values.keep || values.workspace !== undefined) io.out(`workspace: ${workspace}`);
    if (values.keep || values["run-dir"] !== undefined) io.out(`run folder: ${runDir}`);
    return checks.every((c) => c.ok) ? 0 : 1;
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    if (made && !values.keep) rmSync(made, { recursive: true, force: true });
  }
}
