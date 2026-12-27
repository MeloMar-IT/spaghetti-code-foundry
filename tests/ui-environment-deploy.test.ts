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
  readOnly?: boolean;
  a: unknown;
  ask: (o: { title: string; text: string; confirm: string }) => Promise<boolean>;
  pollMs: number;
}
interface Module {
  deployControls: (repoId: string, env: string, o: Opts) => FakeElement;
  deployText: (d: unknown) => string;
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

describe("deployText", () => {
  it("is plain for each state", () => {
    expect(mod.deployText({ state: "failed", commit: COMMIT, ref: "develop" })).toBe("Deploy: failed · abcdef1 (develop)");
    expect(mod.deployText({})).toBe("Deploy: unknown");
  });
});
