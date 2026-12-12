// The follower of a container step through a restart and a lost exit code (#1467): unit tests with a scripted container service.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { STEP_LOST_ERROR, type ContainerRequest, type ContainerResponse } from "../src/containers/requests.js";
import { RELAY_FAILED, followContainerStep, type ContainerClient, type StepContainer } from "../src/containers/run-steps.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "follow-restart-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const ID = "a".repeat(32);
const running: ContainerResponse = { ok: true, state: "running" };
const container = (client: ContainerClient, pollMs: StepContainer["pollMs"]): StepContainer =>
  ({ runId: "r1", runDir: dir, requestsDir: dir, resultsDir: dir, roots: [], relayScript: "", client, pollMs }) as StepContainer;
const endMarker = (): unknown => JSON.parse(readFileSync(join(dir, `${ID}.end`), "utf8"));

describe("a step whose exit code was lost (the keeper is gone)", () => {
  it("ends at once with the reason lost, not after the silence limit", async () => {
    const asked: string[] = [];
    const client: ContainerClient = {
      request: async (req: ContainerRequest) => {
        asked.push(req.op);
        return req.op === "step" ? { ok: false, error: STEP_LOST_ERROR } : running;
      },
    };
    const f = followContainerStep(container(client, { step: 5, status: 5, lost: 600_000, final: 600_000 }), ID, { attached: true });
    expect(await f.done).toEqual({ code: RELAY_FAILED });
    expect(endMarker()).toEqual({ why: "lost" });
    expect(asked).not.toContain("exec"); // an attached follower sends no exec
  });

  it("is lost after the silence limit when the container answers but the step never does", async () => {
    const client: ContainerClient = { request: async (req) => (req.op === "step" ? { ok: false, error: "no such step" } : running) };
    const f = followContainerStep(container(client, { step: 5, status: 5, lost: 80, final: 10 }), ID, { attached: true });
    expect(await f.done).toEqual({ code: RELAY_FAILED });
    expect(endMarker()).toEqual({ why: "lost" });
  });
});

describe("a restart while the step is being followed", () => {
  it("writes no end marker when the follower detaches while the first exec is still outstanding", async () => {
    let execSeen!: () => void;
    const seen = new Promise<void>((r) => (execSeen = r));
    const client: ContainerClient = {
      request: (req, o) => {
        if (req.op !== "exec") return Promise.resolve(running);
        execSeen();
        // the service launched the step; the answer comes only when the request is dropped
        return new Promise((_, reject) => o?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
      },
    };
    const f = followContainerStep(container(client, { step: 5, status: 5, lost: 600_000 }), ID);
    await seen;
    f.detach();
    expect(await f.done).toEqual({ code: null });
    expect(existsSync(join(dir, `${ID}.end`))).toBe(false);
  });

  it("writes no end marker when it detaches while following, and sends no cancel", async () => {
    const asked: string[] = [];
    let polled!: () => void;
    const first = new Promise<void>((r) => (polled = r));
    const client: ContainerClient = {
      request: async (req) => {
        asked.push(req.op);
        if (req.op === "step") {
          polled();
          return { ok: true, step: { state: "running" } };
        }
        return running;
      },
    };
    const f = followContainerStep(container(client, { step: 5, status: 5, lost: 600_000 }), ID, { attached: true });
    await first;
    f.detach();
    f.stop();
    expect(await f.done).toEqual({ code: null });
    expect(existsSync(join(dir, `${ID}.end`))).toBe(false);
    expect(asked).not.toContain("cancel");
  });
});
