// The Deploy control of the Environments section (#1790). The module is plain JavaScript; the API and the dialog are injected. Unit tests.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type FakeElement, installFakeDom } from "./helpers/fake-dom.js";

interface Call {
  id: string;
  env: string;
  ref: string;
  dryRun: boolean;
}
interface Opts {
  deploy?: unknown;
  rollback?: unknown;
  onChange?: () => void;
  readOnly?: boolean;
  a: unknown;
  ask: (o: { title: string; text: string; confirm: string }) => Promise<boolean>;
  pollMs: number;
}
interface Module {
  deployControls: (repoId: string, env: string, o: Opts) => FakeElement;
  deployText: (d: unknown) => string;
  rollbackText: (r: unknown) => string;
}

const COMMIT = "abcdef1234567890abcdef1234567890abcdef12";
let restore: () => void;
let mod: Module;
let calls: Call[];
let asked: Array<{ title: string; text: string; confirm: string }>;
let answer: boolean;
let dry: () => Promise<unknown>;

const api = {
  deployEnvironment: async (id: string, env: string, ref: string, dryRun: boolean) => {
    calls.push({ id, env, ref, dryRun });
    if (dryRun) return dry();
    return { deploy: { environment: env, state: "queued", ref: "develop", commit: ref, url: `https://github.com/acme/app/actions/runs/9` } };
  },
  repoDeploys: async () => ({ deploys: [] }),
};
const build = (o: Partial<Opts> = {}) =>
  mod.deployControls("r1", "staging", { a: api, ask: async (q) => (asked.push(q), answer), pollMs: 0, ...o });
const button = (el: FakeElement) => el.all("button")[0]!;
const settled = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

beforeAll(async () => {
  restore = installFakeDom();
  mod = (await import("../ui/environment-deploy.js" as string)) as Module;
});
afterAll(() => restore());
beforeEach(() => {
  calls = [];
  asked = [];
  answer = true;
  dry = async () => ({ dryRun: true, environment: "staging", ref: "develop", commit: COMMIT, workflow: "deploy.yml", workflowRef: "develop" });
});

describe("the poll of an open deploy (#1895)", () => {
  it("says the stored deploys could not be read, keeps the last state, and clears the line after the next good answer", async () => {
    // a fake clock: each poll interval is advanced explicitly, and the real clock comes back in `finally`
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending: Array<{ ok: (v: unknown) => void; fail: (e: Error) => void }> = [];
      const polling = { ...api, repoDeploys: () => new Promise<unknown>((ok, fail) => pending.push({ ok, fail })) };
      const el = build({ a: polling, pollMs: 10_000, deploy: { environment: "staging", state: "queued", ref: "develop", commit: COMMIT } });
      const problem = el.all("div").find((d) => d.attrs.role === "alert")!;
      const line = el.all("div").find((d) => d.attrs.role === "status")!;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(pending).toHaveLength(1);
      pending[0]!.fail(new Error("503"));
      await vi.advanceTimersByTimeAsync(0);
      expect(problem.textContent).toBe("Could not read the stored deploys.");
      expect(line.textContent).toContain("Deploy: queued");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(pending).toHaveLength(2);
      pending[1]!.ok({ deploys: [{ environment: "staging", state: "succeeded", ref: "develop", commit: COMMIT }] });
      await vi.advanceTimersByTimeAsync(0);
      expect(problem.textContent).toBe("");
      expect(line.textContent).toContain("Deploy: succeeded");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the Deploy control", () => {
  it("has a labelled input and a Deploy button, and none of them when the view is read-only", () => {
    const el = build();
    const input = el.all("input")[0]!;
    const label = el.all("label")[0]!;
    expect(label.getAttribute("for")).toBe(input.getAttribute("id"));
    expect(label.textContent).toBe("Branch or commit");
    expect(input.value).toBe("develop");
    expect(button(el).textContent).toMatch(/^Deploy/);
    const ro = build({ readOnly: true });
    expect(ro.all("button")).toEqual([]);
    expect(ro.all("input")).toEqual([]);
  });

  it("does a dry run, asks with the environment and the short commit, then sends that exact commit", async () => {
    const el = build();
    button(el).click();
    await settled();
    expect(asked).toHaveLength(1);
    expect(asked[0]!.title).toBe("Deploy to staging?");
    expect(asked[0]!.text).toContain("Deploy commit abcdef1 (develop) to staging?");
    expect(asked[0]!.confirm).toBe("Yes, deploy");
    expect(calls).toEqual([
      { id: "r1", env: "staging", ref: "develop", dryRun: true },
      { id: "r1", env: "staging", ref: COMMIT, dryRun: false },
    ]);
    expect(el.textContent).toContain("Deploy: queued");
    const link = el.all("a")[0]!;
    expect(link.getAttribute("href")).toBe("https://github.com/acme/app/actions/runs/9");
  });

  it("sends nothing when the answer is Cancel", async () => {
    answer = false;
    const el = build();
    button(el).click();
    await settled();
    expect(calls.map((c) => c.dryRun)).toEqual([true]);
    expect(el.textContent).not.toContain("Deploy: queued");
  });

  it("shows the sentence of a refusal, and asks nothing", async () => {
    dry = async () => {
      throw Object.assign(new Error("staging has no workflow setting; an admin sets one in the environments list"), { status: 409 });
    };
    const el = build();
    button(el).click();
    await settled();
    expect(asked).toEqual([]);
    expect(el.textContent).toContain("no workflow setting");
    expect(button(el).disabled).toBe(false);
  });

  it("shows the state line with a link only to github.com", () => {
    const ok = build({ deploy: { state: "running", ref: "main", commit: COMMIT, url: "https://github.com/acme/app/actions/runs/3" } });
    expect(ok.textContent).toContain("Deploy: running · abcdef1 (main)");
    expect(ok.all("a")).toHaveLength(1);
    const bad = build({ deploy: { state: "succeeded", ref: "main", commit: COMMIT, url: "https://example.invalid/run" } });
    expect(bad.all("a")).toHaveLength(0);
    const odd = build({ deploy: { state: "unknown", ref: "main", commit: COMMIT, reason: "check the Actions page" } });
    expect(odd.textContent).toContain("Deploy: unknown: check the Actions page");
  });
});

describe("the rollback proposal (#1793)", () => {
  const DEPLOY_ID = "11111111-1111-4111-8111-111111111111";
  const proposal = { id: "p1", environment: "staging", deploymentId: DEPLOY_ID, from: COMMIT, to: "1234567890abcdef1234567890abcdef12345678", failing: "/health", at: "2030-01-01T00:00:00Z" };
  let sent: string[];
  let failWith: Error | undefined;
  const a = {
    ...api,
    rollbackEnvironment: async (id: string, env: string, deploymentId: string) => {
      sent.push(`rollback ${id} ${env} ${deploymentId}`);
      if (failWith) throw failWith;
      return { deploy: { environment: env, state: "queued", ref: "1234567", commit: proposal.to } };
    },
    dismissRollback: async (id: string, env: string, deploymentId: string) => {
      sent.push(`dismiss ${id} ${env} ${deploymentId}`);
      if (failWith) throw failWith;
      return { rollbacks: [] };
    },
  };
  const named = (el: FakeElement, text: string) => el.all("button").find((b) => b.textContent === text);
  beforeEach(() => {
    sent = [];
    failWith = undefined;
  });

  it("says the failing check and the two short commits", () => {
    expect(mod.rollbackText(proposal)).toBe("Rollback proposed: /health failed twice in a row after the deploy of abcdef1. Roll back to 1234567?");
    expect(mod.rollbackText({ from: COMMIT, to: COMMIT })).toContain("the app failed twice");
  });

  it("asks first: without a yes nothing is sent, with a yes the rollback goes out and the page is told", async () => {
    let changed = 0;
    const el = build({ a, rollback: proposal, onChange: () => { changed++; } });
    expect(el.textContent).toContain("Rollback proposed: /health failed twice");
    answer = false;
    named(el, "Roll back…")!.click();
    await settled();
    expect(asked).toHaveLength(1);
    expect(asked[0]!.text).toContain("1234567");
    expect(sent).toEqual([]);
    expect(changed).toBe(0);
    answer = true;
    named(el, "Roll back…")!.click();
    await settled();
    expect(sent).toEqual([`rollback r1 staging ${DEPLOY_ID}`]);
    expect(changed).toBe(1);
    expect(el.textContent).toContain("Deploy: queued");
  });

  it("dismisses without a question, and tells the page", async () => {
    let changed = 0;
    const el = build({ a, rollback: proposal, onChange: () => { changed++; } });
    named(el, "Dismiss")!.click();
    await settled();
    expect(asked).toEqual([]);
    expect(sent).toEqual([`dismiss r1 staging ${DEPLOY_ID}`]);
    expect(changed).toBe(1);
  });

  it("shows only the line when read-only", () => {
    const el = build({ a, rollback: proposal, readOnly: true });
    expect(el.textContent).toContain("Rollback proposed");
    expect(named(el, "Roll back…")).toBeUndefined();
    expect(named(el, "Dismiss")).toBeUndefined();
  });

  it("says plainly when the rollback or the dismissal is refused", async () => {
    failWith = new Error("a newer deploy exists");
    const el = build({ a, rollback: proposal });
    named(el, "Roll back…")!.click();
    await settled();
    expect(el.textContent).toContain("Could not roll back.");
    named(el, "Dismiss")!.click();
    await settled();
    expect(el.textContent).toContain("Could not dismiss the proposal.");
  });
});

describe("deployText", () => {
  it("is plain for each state", () => {
    expect(mod.deployText({ state: "failed", commit: COMMIT, ref: "develop" })).toBe("Deploy: failed · abcdef1 (develop)");
    expect(mod.deployText({})).toBe("Deploy: unknown");
  });
});
