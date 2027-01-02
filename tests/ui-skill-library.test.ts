import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { describeSettings } from "../src/settings/describe.js";
import { audit } from "./helpers/a11y.js";
import { FakeElement, installFakeDom } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
let restore: () => void;
let settings: any;
let runSkills: any;
beforeAll(async () => {
  restore = installFakeDom();
  settings = await import("../ui/settings-skills.js" as string);
  runSkills = await import("../ui/run-skills.js" as string);
});
afterAll(() => restore());

const usingLibrary = { id: "nodejs", choice: "library", uses: "library", builtin: { version: "1.0.0" }, library: { id: "skill-library-nodejs-abc", version: "0.2.0" } };
const fallback = { id: "typescript", choice: "library", uses: "built-in", builtin: { version: "1.1.0" }, library: { id: "skill-library-typescript-abc", version: "0.1.0" }, code: "revoked", text: "it is revoked" };
const notChosen = { id: "java", choice: "built-in", uses: "built-in", builtin: { version: "2.0.0" } };
const items = (el: FakeElement) => el.all("li");

describe("libraryVersionsGroup", () => {
  it("says which one runs use, with the version, and why for a fallback", () => {
    const el = settings.libraryVersionsGroup({ rows: [usingLibrary, fallback, notChosen] }, undefined, { onChoose: () => {} });
    expect(el.textContent).toContain(settings.LIBRARY_TITLE);
    const li = items(el);
    expect(li).toHaveLength(3);
    expect(li[0]!.textContent).toContain("Runs use the library version skill-library-nodejs-abc@0.2.0.");
    expect(li[1]!.textContent).toContain("Runs use the built-in version typescript@1.1.0.");
    expect(li[1]!.textContent).toContain("The library version cannot be used: it is revoked.");
    expect(li[2]!.textContent).toContain("You use the built-in version.");
    expect(audit(el)).toEqual([]);
  });

  it("has a labelled button that switches the choice", () => {
    const onChoose = vi.fn();
    const el = settings.libraryVersionsGroup({ rows: [usingLibrary, notChosen] }, undefined, { onChoose });
    const buttons = el.all("button");
    expect(buttons.map((b: FakeElement) => b.attrs["aria-label"])).toEqual(["Use the built-in version of nodejs", "Use the library version of java"]);
    buttons[0]!.click();
    buttons[1]!.click();
    expect(onChoose.mock.calls).toEqual([["nodejs", "built-in"], ["java", "library"]]);
  });

  it("has no buttons when read-only, and shows problems, errors and an empty list", () => {
    expect(settings.libraryVersionsGroup({ rows: [usingLibrary] }, undefined, { onChoose: () => {}, disabled: true }).all("button")).toEqual([]);
    const withProblem = settings.libraryVersionsGroup({ rows: [], problem: "skill-library-choices.json is not valid JSON" });
    expect(withProblem.textContent).toContain("skill-library-choices.json is not valid JSON");
    expect(withProblem.textContent).toContain("No built-in skill has an approved copy");
    const failed = settings.libraryVersionsGroup(undefined, Object.assign(new Error("boom"), { status: 500 }));
    expect(failed.all("p").some((p: FakeElement) => p.attrs.role === "alert")).toBe(true);
    for (const bad of [undefined, null, {}, { rows: "x" }]) expect(settings.libraryVersionsGroup(bad).textContent).toContain("The server gave no list of library versions.");
    expect(items(settings.libraryVersionsGroup({ rows: [null, { id: 1 }, { ...notChosen, uses: "?" }] }))).toEqual([]);
  });

  it("fills its place in the card", () => {
    const s = settings.skillsSection(describeSettings(), ConfigSchema.parse({}).skills);
    expect(s.el.textContent).toContain("Loading the library versions of built-in skills");
    s.showLibrary({ rows: [usingLibrary] }, undefined, { onChoose: () => {} });
    expect(s.el.textContent).not.toContain("Loading the library versions of built-in skills");
    expect(s.el.textContent).toContain(settings.LIBRARY_TITLE);
    expect(s.el.all("button").length).toBeGreaterThan(0);
  });
});

describe("libraryLines and the resolved row of the run page", () => {
  const list = [
    { builtin: "nodejs", use: "library", id: "skill-library-nodejs-abc", version: "0.2.0", digest: `sha256:${"a".repeat(64)}` },
    { builtin: "typescript", use: "built-in", id: "typescript", version: "1.1.0", code: "revoked", text: "it is revoked" },
  ];
  it("writes one line for each chosen id, with the reason of a fallback", () => {
    const lines = runSkills.libraryLines(list, false);
    expect(lines[0]).toBe("`nodejs`: this run uses the library version `skill-library-nodejs-abc@0.2.0`");
    expect(lines[1]).toBe("`typescript`: this run uses the built-in skill `typescript@1.1.0`: it is revoked");
    expect(runSkills.libraryLines(undefined)).toEqual([]);
    expect(runSkills.libraryLines([{ builtin: 1 }, null])).toEqual([]);
  });
  it("shows the digest to administrators only", () => {
    expect(runSkills.libraryLines(list, true)[0]).toContain(`sha256:${"a".repeat(12)}`);
    expect(runSkills.libraryLines(list, false)[0]).not.toContain("sha256");
  });
  it("adds the list and the built-in id to the Skills card", () => {
    const view = { lock: "ok", requested: [], library: list, resolved: [{ id: "skill-library-nodejs-abc", version: "0.2.0", requiredBy: [], integrity: "verified", replaces: "nodejs" }] };
    const card = runSkills.skillsCard(view) as FakeElement;
    expect(card.textContent).toContain("Library versions");
    expect(card.textContent).toContain("(library version of nodejs)");
    expect(runSkills.skillsCard({ ...view, library: undefined }).textContent).not.toContain("Library versions");
  });
});
