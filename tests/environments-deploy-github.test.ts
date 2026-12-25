// The GitHub side of a deploy (#1790): the mapping of run answers, and the environment of the one gh child. Unit tests.
import { describe, expect, it } from "vitest";
import { deployEnv, dispatchAnswer, runState } from "../src/environments/deploy-github.js";

const REPO = "acme/app";
const TOKEN = "fake-" + "Zk9".repeat(8);
const url = (id: number) => `https://github.com/${REPO}/actions/runs/${id}`;

describe("runState", () => {
  it.each<[string, string | null, string | undefined]>([
    ["queued", null, "queued"],
    ["waiting", null, "queued"],
    ["pending", null, "queued"],
    ["requested", null, "queued"],
    ["in_progress", null, "running"],
    ["completed", "success", "succeeded"],
    ["completed", "failure", "failed"],
    ["completed", "cancelled", "failed"],
    ["completed", null, "failed"],
    ["something-new", null, undefined],
  ])("%s / %s is %s", (status, conclusion, state) => {
    expect(runState({ id: 5, status, conclusion }, { repo: REPO, runId: 5 })?.state).toBe(state);
  });

  it("keeps a link on github.com for this repository, and builds one for any other", () => {
    const o = { repo: REPO, runId: 5 };
    expect(runState({ id: 5, status: "queued", html_url: url(5) }, o)?.url).toBe(url(5));
    for (const bad of ["https://example.invalid/x", `https://github.com/other/app/actions/runs/5`, "javascript:alert(1)", 5, `${url(5)}/../x`, url(5) + "9".repeat(600)]) {
      expect(runState({ id: 5, status: "queued", html_url: bad }, o)?.url, String(bad).slice(0, 40)).toBe(url(5));
    }
  });

  it("does not accept another run or a non-object", () => {
    const o = { repo: REPO, runId: 5 };
    expect(runState({ id: 6, status: "queued" }, o)).toBeUndefined();
    expect(runState(null, o)).toBeUndefined();
    expect(runState([], o)).toBeUndefined();
    expect(runState("queued", o)).toBeUndefined();
  });
});

describe("dispatchAnswer", () => {
  it("reads the run id and a link", () => {
    expect(dispatchAnswer({ workflow_run_id: 9, run_url: "https://api.github.com/x", html_url: url(9) }, REPO)).toEqual({ runId: 9, url: url(9) });
    expect(dispatchAnswer({ workflow_run_id: 9 }, REPO)).toEqual({ runId: 9, url: url(9) });
  });

  it.each([[{}], [{ workflow_run_id: "9" }], [{ workflow_run_id: 0 }], [{ workflow_run_id: 1.5 }], [null], [[]]])("has no run id in %j", (json) => {
    expect(dispatchAnswer(json, REPO)).toBeUndefined();
  });
});

describe("deployEnv", () => {
  it("gives the token as GH_TOKEN, removes the other sign-ins, and leaves process.env alone", () => {
    const before = process.env.GH_TOKEN;
    const env = deployEnv(TOKEN);
    expect(env.GH_TOKEN).toBe(TOKEN);
    expect(env.GITHUB_TOKEN).toBe(TOKEN);
    for (const name of ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GH_HOST"]) {
      expect(Object.hasOwn(env, name), name).toBe(true);
      expect(env[name], name).toBeUndefined();
    }
    expect(process.env.GH_TOKEN).toBe(before);
  });
});
