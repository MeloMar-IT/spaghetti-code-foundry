// A run container by hand, for the git helper tests (#1469): the real step runner in this process, and a stand-in for the container service.
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ContainerClient, StepContainer } from "../src/containers/run-steps.js";
import { cancelStep, runStep, startStepRunner, writeCredentials } from "../tools/containers/step-runner.mjs";

/** The folder of the real `git` of this machine. */
export const REAL_GIT_DIR = dirname(execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim());

export interface GitBox {
  container: StepContainer;
  workspace: string;
  /** The steps the container's runner was asked to run (so git ran in the container). */
  execs: string[];
  stop(): Promise<void>;
}

/** A run container on temporary folders; `/work` is the workspace. The programs of a step find the real git. */
export function startGitBox(base: string, over: Partial<StepContainer> = {}, credentials: { id: string; value: string }[] = []): GitBox {
  const workspace = join(base, "workspace");
  const requestsDir = join(base, "container", "requests");
  const resultsDir = join(base, "container", "results");
  for (const d of [workspace, requestsDir, resultsDir]) mkdirSync(d, { recursive: true });
  const runner = startStepRunner({ requestsDir, resultsDir, heartbeatMs: 50 });
  // the credentials of the run, as the container holds them: the runner hides their values in every output
  const secretsDir = join(base, "secrets");
  mkdirSync(secretsDir);
  if (credentials.length > 0) writeCredentials(JSON.stringify(credentials), secretsDir);
  const opts = {
    secretsDir,
    requestsDir,
    resultsDir,
    pollMs: 10,
    killGraceMs: 200,
    hostPath: (p: string) => (p === "/work" || p.startsWith("/work/") ? workspace + p.slice(5) : p),
    // here the container's `/tmp` is the machine's own `/tmp`
    hostEnv: (env: Record<string, string>) => ({ ...env, PATH: `${REAL_GIT_DIR}:${env.PATH ?? ""}` }),
  };
  const finished = new Map<string, number>();
  const controllers = new Set<AbortController>();
  const running = new Set<Promise<unknown>>();
  const execs: string[] = [];
  const client: ContainerClient = {
    request: async (req) => {
      switch (req.op) {
        case "exec": {
          execs.push(req.stepId);
          const controller = new AbortController();
          controllers.add(controller);
          const step = (runStep({ ...opts, id: req.stepId, signal: controller.signal }) as Promise<number>).then((code) => finished.set(req.stepId, code));
          running.add(step);
          return { ok: true };
        }
        case "step": {
          const code = finished.get(req.stepId);
          return { ok: true, step: code === undefined ? { state: "running" } : { state: "finished", code } };
        }
        case "status":
          return { ok: true, state: "running" };
        case "cancel":
          await cancelStep(resultsDir, req.stepId, 500);
          return { ok: true };
        default:
          return { ok: false, error: "not used here" };
      }
    },
  };
  return {
    container: { runId: "r1", runDir: base, requestsDir, resultsDir, roots: [{ host: workspace, target: "/work" }], relayScript: resolve("tools/containers/step-runner.mjs"), client, pollMs: { step: 10, status: 20, lost: 3000, final: 200 }, commands: "keep", ...over },
    workspace,
    execs,
    async stop() {
      for (const c of controllers) c.abort();
      await Promise.allSettled([...running]);
      await runner.stop();
    },
  };
}
