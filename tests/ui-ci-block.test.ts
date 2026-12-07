import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakeElement, installFakeDom } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
let restore: () => void;
let ui: any;
beforeAll(async () => {
  restore = installFakeDom();
  ui = await import("../ui/ci-block.js" as string);
});
afterAll(() => restore());

const since = "2026-01-01T10:00:00.000Z";
const story = { issue: 7, url: "https://github.com/acme/app/issues/7" };
const view = (branches: any[]) => ({ watched: true, checkedAt: since, branches });
const entry = (github: string, v: any, id = github.replace("/", "-")) => ({ repo: { id, github }, view: v });

describe("ciModel", () => {
  it("lists a repository only when a workflow is red, per branch, sorted by name", () => {
    const m = ui.ciModel([
      entry("acme/zed", view([{ branch: "develop", red: [{ workflow: "CI", since, story }] }])),
      entry("acme/green", view([{ branch: "develop", red: [] }, { branch: "main", red: [] }])),
      entry("acme/app", view([{ branch: "develop", red: [] }, { branch: "main", red: [{ workflow: "Release", since }] }])),
    ]);
    expect(m.repos.map((r: any) => r.name)).toEqual(["acme/app", "acme/zed"]);
    expect(m.repos[0].reds).toEqual([{ branch: "main", workflow: "Release", since }]);
    expect(m.repos[1].reds[0].story).toEqual(story);
    expect(m.unread).toBe(0);
  });

  it("counts a repository whose state could not be read, and never marks it red", () => {
    const m = ui.ciModel([entry("acme/a", null), entry("acme/b", { watched: false, branches: [] })]);
    expect(m).toEqual({ repos: [], unread: 1 });
  });

  it("links only github.com stories and survives odd input", () => {
    const m = ui.ciModel([entry("acme/a", view([{ branch: "main", red: [{ workflow: "CI", since, story: { issue: 1, url: "http://evil.example/x" } }] }]))]);
    expect(m.repos[0].reds[0].story).toBeUndefined();
    expect(ui.ciModel(undefined)).toEqual({ repos: [], unread: 0 });
    expect(ui.ciModel([{ repo: {}, view: { branches: "x" } }])).toEqual({ repos: [], unread: 0 });
  });
});

describe("ciView", () => {
  it("draws nothing when nothing is red", () => {
    expect(ui.ciView({ repos: [], unread: 2 })).toBeNull();
  });

  it("draws a red mark, the workflow, the branch and a link to the bug story per repository", () => {
    const m = ui.ciModel([entry("acme/app", view([{ branch: "main", red: [{ workflow: "Release", since, story }] }]), "r1")]);
    const el = ui.ciView(m) as FakeElement;
    expect(el.textContent).toContain("GitHub CI");
    expect(el.textContent).toContain("Red");
    expect(el.textContent).toContain("Release on main fails since");
    const hrefs = el.all("a").map((a) => a.attrs.href);
    expect(hrefs).toEqual(["#/repos/r1", story.url]);
    expect(el.all("button")).toEqual([]);
  });
});
