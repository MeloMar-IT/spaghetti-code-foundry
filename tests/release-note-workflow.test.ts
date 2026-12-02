import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const text = readFileSync(".github/workflows/release-note.yml", "utf8");
const flow = parse(text);
const job = flow.jobs.note;
const steps: { run?: string; uses?: string; with?: Record<string, unknown> }[] = job.steps;
const scripts = steps.map((s) => s.run ?? "").join("\n");

describe("the release note workflow", () => {
  it("is started by hand with a commit and a good or bad verdict", () => {
    expect(Object.keys(flow.on)).toEqual(["workflow_dispatch"]);
    expect(Object.keys(flow.on.workflow_dispatch.inputs)).toEqual(["commit", "verdict"]);
    expect(flow.on.workflow_dispatch.inputs.verdict).toMatchObject({ type: "choice", options: ["good", "bad"] });
  });

  it("attests the note, with only the permissions it needs", () => {
    expect(flow.permissions).toEqual({});
    expect(job.permissions).toEqual({ contents: "write", "id-token": "write", attestations: "write" });
    const attest = steps.findIndex((s) => s.uses?.startsWith("actions/attest-build-provenance@"));
    expect(attest).toBeGreaterThan(0);
    expect(attest).toBeLessThan(steps.findIndex((s) => s.run?.includes("gh release upload")));
  });

  it("puts no input into a script, and checks that the commit is on main", () => {
    expect(scripts).not.toContain("${{");
    expect(job.env).toMatchObject({ COMMIT: "${{ inputs.commit }}", VERDICT: "${{ inputs.verdict }}" });
    expect(steps[0]!.with).toEqual({ ref: "main", "fetch-depth": 0 });
    expect(steps[1]!.run).toContain('[[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]]');
    expect(steps[1]!.run).toContain('git merge-base --is-ancestor "$COMMIT" HEAD');
  });

  it("has no concurrency group: GitHub would cancel a waiting note", () => {
    expect(flow.concurrency).toBeUndefined();
    expect(job.concurrency).toBeUndefined();
  });

  it("prunes good notes only", () => {
    const select = /test\("([^"]+)"\)/.exec(scripts)![1]!;
    const re = new RegExp(select);
    expect(re.test(`note-${"a".repeat(40)}-good.json`)).toBe(true);
    expect(re.test(`note-${"a".repeat(40)}-bad.json`)).toBe(false);
    expect(scripts.match(/-X DELETE/g)).toHaveLength(1);
    expect(scripts).toContain(".[200:]");
  });
});
