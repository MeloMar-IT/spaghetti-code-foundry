// The chain of a status label write (#1591): the production Scheduler ends a run, the Watcher writes the label through `gh`.
// A hung write is stopped at its time limit and logged, and the next write of the issue goes through. The default side uses the
// fake `gh`; FOUNDRY_CONTRACT=real uses the installed `gh` against a stub of GitHub's API on 127.0.0.1 (no network).
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ConfigSchema, WatcherSchema } from "../../src/config.js";
import { parseFlow } from "../../src/flow/load.js";
import { inOrder } from "../../src/queue/release-trigger.js";
import { Scheduler } from "../../src/queue/scheduler.js";
import { Watcher } from "../../src/queue/watcher.js";
import { fakeGithub } from "../helpers/fake-github.js";
import { contractSide, realTool } from "./contract.js";
import { startGithubStub } from "./github-api-stub.js";
import { tearDown, within } from "./teardown.js";

const REPO = "acme/app";
const ISSUE = 6;
const LABELS = { working: "Factory_working", done: "Factory_done", needs_info: "Factory_needs_info", waiting: "Factory_waiting", failed: "Factory_ERROR" };
const DONE_LINE = "#6 → succeeded · $0.000 · label";
/** The finished line of a run whose label was written: nothing follows the label. */
const SET = /#6 → succeeded · \$0\.000 · label → Factory_done$/m;
const WAIT = { timeout: 30_000 };
/** The time limit of each cleanup stage. */
const TEARDOWN_MS = 10_000;

interface World {
  /** The time limit of a label write; the real `gh` starts more slowly than the fake. */
  labelMs: number;
  stall(): void;
  answer(): void;
  /** The labels added since `answer()`. */
  added(): readonly string[];
  /** Real side: was every hung request's connection closed (`gh` was stopped)? */
  terminated?(): boolean;
  /** Real side: requests the stub does not know, and tunnels it refused. */
  problems?(): readonly string[];
  /** Lets every hung call end. The environment stays, so what was released can finish. */
  release(): unknown;
  /** Restores the environment and removes the world's own files. Only after the released work ended. */
  close(): void;
}

function fakeWorld(): World {
  const gh = fakeGithub();
  process.env.FAKE_GH_ISSUES = JSON.stringify([{ number: ISSUE, title: "issue 6", state: "OPEN", labels: [], body: "" }]);
  let release = () => {};
  let mark = 0;
  return {
    labelMs: 1000,
    stall: () => void (release = gh.hold(`issue edit ${ISSUE}`)),
    answer: () => {
      release();
      delete process.env.FAKE_GH_HOLD;
      delete process.env.FAKE_GH_HOLD_ON;
      mark = gh.ghLog().length;
    },
    added: () => [...gh.ghLog().slice(mark).matchAll(/--add-label (\S+)/g)].map((m) => m[1]!),
    release: () => release(),
    close: () => gh.restore(),
  };
}

async function realWorld(bin: string, dir: string, labels: readonly string[]): Promise<World> {
  const stub = await startGithubStub({ labels, issue: ISSUE });
  const saved = { ...process.env };
  // Nothing of the person's own gh setup may reach the call.
  for (const k of ["NO_PROXY", "no_proxy", "ALL_PROXY", "all_proxy", "GITHUB_TOKEN", "GH_REPO", "GH_DEBUG", "GH_FORCE_TTY"]) delete process.env[k];
  Object.assign(process.env, {
    FACTORY_GH_BIN: bin,
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_STATE_HOME: join(dir, "state"),
    XDG_DATA_HOME: join(dir, "data"),
    XDG_CACHE_HOME: join(dir, "cache"),
    GH_CONFIG_DIR: join(dir, "gh-config"),
    GH_HOST: "github.localhost", // gh then talks plain http to api.github.localhost, through the proxy below
    GH_TOKEN: "fake-token",
    GH_ENTERPRISE_TOKEN: "fake-token",
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
    GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
    GH_TELEMETRY: "false",
    DO_NOT_TRACK: "1",
    NO_COLOR: "1",
    HTTP_PROXY: stub.url,
    http_proxy: stub.url,
    HTTPS_PROXY: stub.url,
    https_proxy: stub.url,
  });
  let mark = 0;
  return {
    labelMs: 3000,
    stall: () => stub.stall(),
    answer: () => {
      stub.answer();
      mark = stub.added().length;
    },
    added: () => stub.added().slice(mark),
    terminated: () => stub.held().length > 0 && stub.held().every((h) => h.closed),
    problems: () => [...stub.unknown(), ...stub.tunnels()],
    release: () => stub.close(), // drops the held requests, which ends a hung gh
    close: () => {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    },
  };
}

const side = contractSide();
const real = side === "real" ? realTool("gh") : undefined;

describe(`gh label chain, ${side} side`, () => {
  it("a hung label write is stopped at its time limit and logged, and the next write of the issue goes through", async () => {
    // The real side was asked for: without the real `gh` this fails and says why.
    expect(real && "skip" in real ? real.skip : undefined).toBeUndefined();
    const dir = mkdtempSync(join(tmpdir(), "label-chain-"));
    const runsDir = join(dir, "runs");
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const config = ConfigSchema.parse({ concurrency: 2 });
    const scheduler = new Scheduler({ runsDir, queueFile: join(dir, "queue.json"), config: () => config });
    const lines: string[] = [];
    const w = new Watcher(WatcherSchema.parse({ id: "go", github_repo: REPO, label: "Factory_go", flow: "issue-deliver", status_labels: LABELS, remove_on_done: ["Factory_go"] }), {
      scheduler, runsDir, repo, log: (m: string) => lines.push(m),
    });
    const watcher = w as unknown as { allStatus: string[]; labelWhenDone(n: number, id: string): void };
    const flow = parseFlow('name: quick\nworkspace: empty\nsteps:\n  - {id: a, type: shell, run: "true"}\n');
    const runs: string[] = [];
    const endRun = () => {
      const id = scheduler.submit({ kind: "run", flow, task: "t", repo, vars: {} }, { source: "test" });
      runs.push(id);
      watcher.labelWhenDone(ISSUE, id);
    };
    const actions = () => w.status.lastActions.join("\n");
    const labelOrder = () => inOrder(`labels:${REPO}#${ISSUE}`, async () => "next");
    let world: World | undefined;
    let cleanup: string[] = [];
    try {
      world = real && "path" in real ? await realWorld(real.path, dir, [...watcher.allStatus, "Factory_go"]) : fakeWorld();
      w.labelFixMs = world.labelMs;

      world.stall();
      endRun();
      await vi.waitFor(() => expect(actions()).toContain(`${DONE_LINE} → Factory_done not written`), WAIT);
      expect(lines.join("\n")).toContain("! #6 label → Factory_done: gh did not answer within");
      expect(actions()).not.toMatch(SET);
      const { terminated } = world;
      if (terminated) await vi.waitFor(() => expect(terminated()).toBe(true), WAIT);
      await expect(within(labelOrder(), WAIT.timeout, "the label order")).resolves.toBe("next");

      world.answer();
      endRun();
      await vi.waitFor(() => expect(actions()).toMatch(SET), WAIT);
      expect(world.added()).toContain("Factory_done");
      expect(world.problems?.() ?? []).toEqual([]);
    } finally {
      // A hung gh is released first, and the environment and the folders go only after the released work ended.
      cleanup = await tearDown([
        ["stop", () => {
          w.stop();
          for (const id of runs) if (scheduler.isActive(id)) scheduler.cancel(id);
          scheduler.close();
        }],
        ["release", () => world?.release()],
        ["drain", async () => {
          await vi.waitFor(() => expect(runs.filter((id) => scheduler.isActive(id))).toEqual([]), { timeout: TEARDOWN_MS });
          await labelOrder();
        }],
        ["restore", () => world?.close()],
        ["remove", () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })],
      ], TEARDOWN_MS);
      // Logged here: when the body failed, its error is the one reported and the check below is not reached.
      if (cleanup.length) console.error(`teardown failed: ${cleanup.join("; ")}`);
    }
    expect(cleanup).toEqual([]);
    // Room for every wait of the body (4 × 30 s) and every cleanup stage (5 × 10 s).
  }, 180_000);
});
