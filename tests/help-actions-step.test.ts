import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { updateUser } from "../src/auth/users.js";
import { loadRun, saveRun, type RunSummary } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import { HttpError } from "../src/server/http.js";
import { ActionRefused, confirmAction, prepareAction } from "../src/server/help-actions.js";
import { makeEnv, makeUsers, plantConversation, plantRun, type Env, type Users } from "./helpers/help-actions.js";

// checkResume can be made to refuse for one test
const hooks = vi.hoisted(() => ({ check: undefined as undefined | (() => never) }));
vi.mock("../src/server/api-runs.js", async (orig) => {
  const m = await orig<typeof import("../src/server/api-runs.js")>();
  return { ...m, checkResume: async (...a: Parameters<typeof m.checkResume>) => (hooks.check ? hooks.check() : m.checkResume(...a)) };
});

let saved: string | undefined;
let home: string;
let users: Users;
let env: Env;

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "help-step-home-"));
  process.env.FACTORY_HOME = home;
  users = await makeUsers();
});
afterAll(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});
beforeEach(() => {
  env = makeEnv(users, {}, { concurrency: 0 });
});
afterEach(async () => {
  hooks.check = undefined;
  vi.restoreAllMocks();
  env.close();
  await updateUser(users.admin2.id, { role: "admin" });
});

const flowOf = (ids: string[]) =>
  parseFlow(`name: steps
workspace: empty
steps:
${ids.map((id) => `  - {id: ${id}, type: shell, run: "true"}`).join("\n")}
`);
const past = (ids: string[]) => ids.map((id) => ({ id, ok: true, visit: 1 })) as unknown as RunSummary["history"];

let n = 0;
interface Setup {
  runId: string;
  conversation: string;
  message: string;
}
const propose = (owner: string, runId: string, action = "resume-from-step"): Setup => ({ runId, ...plantConversation(owner, runId, action as "resume-run") });
/** A failed run with a history and a reply that proposes the action for it. */
function setup(o: { owner?: string; status?: RunSummary["status"]; steps?: string[]; history?: string[]; action?: string } = {}): Setup {
  const runId = `s-${++n}`;
  const owner = o.owner ?? users.admin.id;
  plantRun(env, runId, { status: o.status ?? "failed", owner, flowDef: flowOf(o.steps ?? ["a", "b", "c"]), next: "b", extra: { history: past(o.history ?? ["a", "b", "a"]) } });
  return propose(owner, runId, o.action);
}
const bodyOf = (s: Setup, step?: string) => ({ message: s.message, index: 0, ...(step === undefined ? {} : { step }) });
const prep = (s: Setup, step?: string, who = users.admin) => prepareAction(env.ctx, who, s.conversation, bodyOf(s, step), env.deps());
const confirm = (s: Setup, token: string, step?: string, who = users.admin) => confirmAction(env.ctx, who, s.conversation, async () => ({ token, ...bodyOf(s, step) }), env.deps());
const refusal = async (fn: () => unknown): Promise<[string, number]> => {
  try {
    await fn();
  } catch (e) {
    if (e instanceof ActionRefused) return [e.code, e.status];
    throw e;
  }
  throw new Error("was not refused");
};
const lastAudit = () => env.audit.at(-1)!.e.detail;
const change = (runId: string, over: Partial<RunSummary>) => saveRun({ ...loadRun(env.runsDir, runId)!, ...over });

describe("the preview of a resume from a step", () => {
  it("first lists the steps without a token, then gives one for the picked step", () => {
    const s = setup({ history: ["a", "b", "a", "gone"] });
    const first = prep(s);
    expect(first.token).toBeUndefined();
    expect(first.preview.steps).toEqual(["a", "b"]);
    expect(env.grants.size).toBe(0);
    const second = prep(s, "b");
    expect(second.token).toBeDefined();
    expect(second.preview.step).toBe("b");
    expect(second.preview.changes).toContain('step "b"');
  });

  it("has no cap on the steps", async () => {
    const ids = Array.from({ length: 60 }, (_, i) => `s${i + 1}`);
    const s = setup({ steps: ids, history: ids });
    expect(prep(s).preview.steps).toEqual(ids);
    const { outcome } = await confirm(s, prep(s, "s55").token!, "s55");
    expect(outcome.result).toBe("queued");
    expect(env.scheduler.queuedJob(s.runId)?.job).toMatchObject({ from: "s55" });
  });

  it("refuses a step that is not offered, a bad one, and a step for another action", async () => {
    const s = setup();
    expect(await refusal(() => prep(s, "c"))).toEqual(["bad-step", 400]);
    expect(await refusal(() => prep(s, "zz"))).toEqual(["bad-step", 400]);
    expect(await refusal(() => prep(s, "a b"))).toEqual(["bad-request", 400]);
    expect(await refusal(() => prep(s, "x".repeat(65)))).toEqual(["bad-request", 400]);
    const plain = setup({ action: "resume-run" });
    expect(await refusal(() => prep(plain, "a"))).toEqual(["bad-request", 400]);
    expect(env.grants.size).toBe(0);
  });

  it("does not fit a run that waits, is queued or has done no step", async () => {
    const queued = setup();
    env.scheduler.submit({ kind: "resume", runId: queued.runId }, { source: "x", queuedBy: users.admin.id });
    for (const s of [setup({ status: "waiting" }), setup({ history: [] }), queued]) expect(await refusal(() => prep(s))).toEqual(["not-applies", 409]);
  });

  it("is only for an admin, and for their own runs", async () => {
    const other = setup({ owner: users.admin2.id });
    // the reply is the admin's, the run is not
    const mine = propose(users.admin.id, other.runId);
    expect(await refusal(() => prep(mine))).toEqual(["not-owner", 404]);
    const anns = setup({ owner: users.ann.id });
    expect(await refusal(() => prep(anns, undefined, users.ann))).toEqual(["not-allowed", 403]);
  });
});

describe("the confirmation of a resume from a step", () => {
  it("is bound to the step: another one, or none, burns the token", async () => {
    for (const wrong of ["b", undefined]) {
      const s = setup();
      const token = prep(s, "a").token!;
      expect(await refusal(() => confirm(s, token, wrong))).toEqual(["token", 409]);
      expect(await refusal(() => confirm(s, token, "a"))).toEqual(["token", 409]);
      expect(env.scheduler.isQueued(s.runId)).toBe(false);
    }
  });

  it("is refused for a run that is not the admin's any more, and for a demoted account", async () => {
    const s = setup();
    const token = prep(s, "a").token!;
    vi.spyOn(env.scheduler, "ownerOf").mockReturnValue(users.admin2.id);
    expect(await refusal(() => confirm(s, token, "a"))).toEqual(["not-owner", 404]);
    vi.restoreAllMocks();
    const t = setup({ owner: users.admin2.id });
    const theirs = prep(t, "a", users.admin2).token!;
    await updateUser(users.admin2.id, { role: "user" });
    expect(await refusal(() => confirm(t, theirs, "a", users.admin2))).toEqual(["not-allowed", 403]);
    expect(env.scheduler.queue().pending).toEqual([]);
  });

  it("is refused when the run changed", async () => {
    const s = setup();
    const token = prep(s, "a").token!;
    change(s.runId, { history: past(["a", "b", "a", "b"]) });
    expect(await refusal(() => confirm(s, token, "a"))).toEqual(["stale", 409]);
    expect(lastAudit()).toBe(`resume-from-step; run ${s.runId}; refused: stale`);
  });

  it("is refused when the step left the flow", async () => {
    const s = setup();
    const token = prep(s, "a").token!;
    change(s.runId, { flowDef: flowOf(["b", "c"]) });
    expect(await refusal(() => confirm(s, token, "a"))).toEqual(["bad-step", 400]);
    expect(env.scheduler.isQueued(s.runId)).toBe(false);
    expect(loadRun(env.runsDir, s.runId)!.resumes ?? 0).toBe(0);
  });

  it("passes on the refusals of the resume checks", async () => {
    for (const [status, code] of [[409, "gate"], [403, "not-allowed"]] as const) {
      const s = setup();
      const token = prep(s, "a").token!;
      hooks.check = () => {
        throw new HttpError(status, "no");
      };
      expect(await refusal(() => confirm(s, token, "a"))).toEqual([code, status]);
      hooks.check = undefined;
    }
  });
});

describe("the effect and the read-back", () => {
  it("goes on from the picked step", async () => {
    env.setConfig({}, { concurrency: 1 });
    const s = setup();
    const { outcome } = await confirm(s, prep(s, "a").token!, "a");
    expect(outcome.result).toBe("done");
    expect(outcome.words).toContain('step "a"');
    expect(loadRun(env.runsDir, s.runId)!.resumeLog?.at(-1)?.from).toBe("a");
    expect(loadRun(env.runsDir, s.runId)!.resumeLog?.at(-1)?.by).toBe("owner");
    expect(lastAudit()).toBe(`resume-from-step; run ${s.runId}; done`);
    await env.scheduler.wait(s.runId);
  });

  it("says that it waits in the queue", async () => {
    const s = setup({ status: "succeeded" });
    const { outcome } = await confirm(s, prep(s, "a").token!, "a");
    expect(outcome.result).toBe("queued");
    expect(outcome.words).toContain('step "a"');
    expect(env.scheduler.queuedJob(s.runId)?.job).toMatchObject({ kind: "resume", from: "a" });
    // a person's press carries no marker
    expect(env.scheduler.queuedJob(s.runId)?.job).not.toHaveProperty("healer");
  });

  it("marks a resume as the rule's when the caller says so", async () => {
    const s = setup({ status: "succeeded" });
    const token = prep(s, "a").token!;
    const { outcome } = await confirmAction(env.ctx, users.admin, s.conversation, async () => ({ token, ...bodyOf(s, "a") }), { ...env.deps(), healer: "rule" });
    expect(outcome.result).toBe("queued");
    expect(env.scheduler.queuedJob(s.runId)?.job).toMatchObject({ kind: "resume", from: "a", healer: "rule" });
  });

  it("says that it did not start", async () => {
    env.setConfig({}, { concurrency: 1 });
    const s = setup();
    const token = prep(s, "a").token!;
    // a workspace that is not the run's own folder cannot be made again (the clean-up only removes the run's own folder)
    const stored = loadRun(env.runsDir, s.runId)!;
    saveRun({ ...stored, workdir: join(env.runsDir, "gone-elsewhere") });
    const { outcome } = await confirm(s, token, "a");
    expect(outcome.result).toBe("start-failed");
    expect(outcome.words).toContain('step "a"');
  });
});
