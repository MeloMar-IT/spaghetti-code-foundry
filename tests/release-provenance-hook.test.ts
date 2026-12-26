import { createHash, createPrivateKey, type KeyObject } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearPublishingMarker, releaseProvenanceAfterStep, releaseSourceRestart, RUN_PROVENANCE_SOURCE, type ProvenanceInput } from "../src/engine/release-provenance.js";
import type { ReleaseTransport } from "../src/containers/release-copy.js";
import { publicKeyLine } from "../src/delivery/sshsig.js";
import { loadFlow } from "../src/flow/load.js";
import { verifyProvenance } from "../src/release/provenance.js";
import { stageFiles } from "../src/release/upload.js";

const PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");
const KEY: KeyObject = createPrivateKey({ key: Buffer.concat([PKCS8, Buffer.alloc(32, 7)]), format: "der", type: "pkcs8" });
const SHA = "c".repeat(40);
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

let tmp: string;
let runDir: string;
let dataDir: string;
let keyPath: string;
let flowDef: ReturnType<typeof loadFlow>["flow"];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "scf-prov-hook-"));
  runDir = join(tmp, "run");
  dataDir = join(tmp, "data");
  mkdirSync(join(runDir, "release", "out"), { recursive: true });
  mkdirSync(join(dataDir, "delivery-keys"), { recursive: true });
  keyPath = join(dataDir, "delivery-keys", "k");
  writeFileSync(keyPath, KEY.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  writeFileSync(join(runDir, "release", "plan.json"), JSON.stringify({ sha: SHA, tag: "v1", version: "1", recipeSource: "file" }));
  flowDef = loadFlow("release-build", tmp).flow;
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const out = (): string => join(runDir, "release", "out");
const input = (over: Partial<ProvenanceInput> = {}): ProvenanceInput => ({
  flow: "release-build", flowDef, stepId: "build", ok: true, runDir, runId: "run-1", startedAt: "2026-10-18T20:30:00.000Z",
  vars: { github_repo: "acme/app", ref: "main" }, delivery: { signing_key_path: keyPath }, dataDir, builderVersion: () => "1.2.3", ...over,
});
const resolve = (over: Partial<ProvenanceInput> = {}) => releaseProvenanceAfterStep(input({ stepId: "resolve", ...over }));
const build = (over: Partial<ProvenanceInput> = {}) => releaseProvenanceAfterStep(input(over));
const files = (): string[] => readdirSync(out()).sort((a, b) => (a < b ? -1 : 1));
const put = (rel: string, text: string): void => {
  mkdirSync(join(out(), rel, ".."), { recursive: true });
  writeFileSync(join(out(), rel), text);
};

describe("releaseSourceRestart (#1832)", () => {
  const restart = (over: Partial<Parameters<typeof releaseSourceRestart>[0]> = {}) => releaseSourceRestart({ flow: "release-build", flowDef, runDir, from: "build", ...over });

  it("sends an old run (no source record) back to resolve, also with a folder that holds no source", async () => {
    expect(restart()).toBe("resolve");
    mkdirSync(join(runDir, "provenance"), { recursive: true });
    writeFileSync(join(runDir, "provenance", "stories.json"), "{}");
    expect(restart()).toBe("resolve");
  });

  it("does nothing once resolve has recorded the source", async () => {
    await resolve();
    expect(restart()).toBeUndefined();
  });

  it("does nothing for other start steps, another flow, a changed flow and no flow", () => {
    for (const from of ["upload", "resolve", "clone"]) expect(restart({ from })).toBeUndefined();
    expect(restart({ flow: "other" })).toBeUndefined();
    expect(restart({ shipped: () => false })).toBeUndefined();
    expect(restart({ flowDef: undefined })).toBeUndefined();
  });

  it("treats a plain file in place of the folder as missing", () => {
    writeFileSync(join(runDir, "provenance"), "x");
    expect(restart()).toBe("resolve");
  });
});

describe("resolve", () => {
  it("records the source in the server-only folder", async () => {
    const r = await resolve();
    expect(r).toEqual({ line: `  provenance: commit ${SHA.slice(0, 7)} recorded` });
    const rec = JSON.parse(readFileSync(join(runDir, "provenance", RUN_PROVENANCE_SOURCE), "utf8")) as Record<string, unknown>;
    expect(rec).toMatchObject({ repository: "acme/app", ref: "main", sha: SHA, tag: "v1", version: "1", recipeSource: "file" });
    expect(readdirSync(join(runDir, "provenance")).sort((a, b) => (a < b ? -1 : 1))).toEqual([RUN_PROVENANCE_SOURCE, "stories.json"]);
  });

  it("records the stories of the plan in stories.json, and `known: false` for a plan without them", async () => {
    const story = { issue: 5, commit: "a".repeat(40), title: "Five", runId: "20260101-101010-abcd" };
    writeFileSync(join(runDir, "release", "plan.json"), JSON.stringify({ sha: SHA, tag: "v1", version: "1", recipeSource: "file", stories: [story], previousTag: "v0", storiesCut: false }));
    await resolve();
    expect(JSON.parse(readFileSync(join(runDir, "provenance", "stories.json"), "utf8"))).toEqual({ known: true, previousTag: "v0", cut: false, stories: [story] });
    writeFileSync(join(runDir, "release", "plan.json"), JSON.stringify({ sha: SHA, tag: "v1", version: "1", recipeSource: "file", stories: [{ issue: 0 }] }));
    await resolve();
    expect(JSON.parse(readFileSync(join(runDir, "provenance", "stories.json"), "utf8"))).toEqual({ known: false });
  });

  it("replaces a folder or a link a step planted, without touching the target of the link", async () => {
    mkdirSync(join(runDir, "provenance"));
    writeFileSync(join(runDir, "provenance", "planted"), "x");
    expect((await resolve()).failure).toBeUndefined();
    expect(readdirSync(join(runDir, "provenance")).sort((a, b) => (a < b ? -1 : 1))).toEqual([RUN_PROVENANCE_SOURCE, "stories.json"]);
    const target = join(tmp, "target");
    mkdirSync(target);
    rmSync(join(runDir, "provenance"), { recursive: true });
    symlinkSync(target, join(runDir, "provenance"));
    expect((await resolve()).failure).toBeUndefined();
    expect(lstatSync(join(runDir, "provenance")).isDirectory()).toBe(true);
    expect(readdirSync(target)).toEqual([]);
  });

  it("does nothing for a skip plan, a failed step, another flow and a changed flow", async () => {
    writeFileSync(join(runDir, "release", "plan.json"), JSON.stringify({ sha: SHA, skip: "handled" }));
    expect(await resolve()).toEqual({});
    writeFileSync(join(runDir, "release", "plan.json"), JSON.stringify({ sha: SHA }));
    expect(await resolve({ ok: false })).toEqual({});
    expect(await resolve({ flow: "other" })).toEqual({});
    expect(await resolve({ shipped: () => false })).toEqual({});
    expect(existsSync(join(runDir, "provenance"))).toBe(false);
  });
});

describe("build", () => {
  beforeEach(async () => {
    put("a.tgz", "one");
    put("cli/b.tgz", "two");
    await resolve();
  });

  it("writes the statement and its signature, and the signature verifies", async () => {
    const r = await build();
    expect(r).toEqual({ line: "  provenance: provenance.intoto.json for 3 files, signed\n  security report: security-report.json, incomplete: 2 pieces of evidence missing" });
    expect(files()).toEqual(["a.tgz", "cli", "provenance.intoto.json", "provenance.intoto.json.sig", "security-report.json"]);
    // the server keeps its own copy for the run page, and it is the file that is uploaded
    expect(readFileSync(join(runDir, "provenance", "security-report.json"), "utf8")).toBe(readFileSync(join(out(), "security-report.json"), "utf8"));
    const text = readFileSync(join(out(), "provenance.intoto.json"), "utf8");
    expect(verifyProvenance(text, readFileSync(join(out(), "provenance.intoto.json.sig"), "utf8"), publicKeyLine(KEY))).toEqual({ ok: true });
    const st = JSON.parse(text) as { subject: unknown; predicate: { buildDefinition: { resolvedDependencies: unknown }; runDetails: { metadata: { invocationId: string }; builder: { version: unknown } } } };
    expect(st.subject).toEqual([
      { name: "a.tgz", digest: { sha256: sha256("one") } },
      { name: "cli-b.tgz", digest: { sha256: sha256("two") } },
      { name: "security-report.json", digest: { sha256: sha256(readFileSync(join(out(), "security-report.json"), "utf8")) } },
    ]);
    expect(st.predicate.buildDefinition.resolvedDependencies).toEqual([{ name: "acme/app", digest: { gitCommit: SHA } }]);
    expect(st.predicate.runDetails.metadata.invocationId).toBe("run-1");
    expect(st.predicate.runDetails.builder.version).toEqual({ "spaghetti-code-foundry": "1.2.3" });
  });

  it("without a key the statement is not signed, and the line says so and names the setting", async () => {
    const r = await build({ delivery: {} });
    expect(r.failure).toBeUndefined();
    expect(r.line).toMatch(/not signed: no delivery signing key is set \(delivery\.signing_key_path\)/);
    expect(files()).toContain("provenance.intoto.json");
    expect(files()).not.toContain("provenance.intoto.json.sig");
  });

  it("fails before anything is published when the key is set but not usable, and the message has no path", async () => {
    const elsewhere = join(tmp, "elsewhere-key");
    writeFileSync(elsewhere, KEY.export({ type: "pkcs8", format: "pem" }));
    const r = await build({ delivery: { signing_key_path: elsewhere } });
    expect(r.failure).toMatch(/delivery signing key is set but cannot be used \(delivery\.signing_key_path\)/);
    expect(r.failure).not.toContain(tmp);
    expect(files()).toEqual(["a.tgz", "cli"]);
  });

  it("a skip of false or an empty text is no skip: the provenance is made, as the build and upload tools decide", async () => {
    for (const skip of [false, ""]) {
      // a fresh output folder, as runRelease makes it: the previous statement is not in it
      rmSync(join(out(), "provenance.intoto.json"), { force: true });
      rmSync(join(out(), "provenance.intoto.json.sig"), { force: true });
      rmSync(join(out(), "security-report.json"), { force: true });
      writeFileSync(join(runDir, "release", "plan.json"), JSON.stringify({ sha: SHA, skip }));
      expect((await build()).line).toMatch(/provenance\.intoto\.json for 3 files, signed/);
    }
    expect(files()).toContain("provenance.intoto.json.sig");
  });

  it("does nothing for a skip plan, a failed step, another flow and a changed flow", async () => {
    writeFileSync(join(runDir, "release", "plan.json"), JSON.stringify({ sha: SHA, skip: "handled" }));
    expect(await build()).toEqual({});
    expect(await build({ ok: false })).toEqual({});
    expect(await build({ flow: "other" })).toEqual({});
    expect(await build({ shipped: () => false })).toEqual({});
    expect(files()).toEqual(["a.tgz", "cli"]);
  });

  it("fails for a changed plan sha, a missing source record, and an unreadable plan", async () => {
    writeFileSync(join(runDir, "release", "plan.json"), JSON.stringify({ sha: "d".repeat(40) }));
    expect((await build()).failure).toMatch(/changed after it was resolved/);
    writeFileSync(join(runDir, "release", "plan.json"), "not json");
    expect((await build()).failure).toMatch(/plan of the release/);
    writeFileSync(join(runDir, "release", "plan.json"), JSON.stringify({ sha: SHA }));
    rmSync(join(runDir, "provenance"), { recursive: true });
    expect((await build()).failure).toMatch(/source record/);
    expect(files()).toEqual(["a.tgz", "cli"]);
  });

  it("fails for a reserved name in the output and for a link, and changes nothing outside the output", async () => {
    put("provenance.intoto.json", "planted");
    expect((await build()).failure).toMatch(/nothing was published/);
    expect(readFileSync(join(out(), "provenance.intoto.json"), "utf8")).not.toBe("");
    rmSync(join(out(), "provenance.intoto.json"));
    const outside = join(tmp, "outside.txt");
    writeFileSync(outside, "keep");
    symlinkSync(outside, join(out(), "provenance.intoto.json.sig"));
    expect((await build()).failure).toBeDefined();
    expect(readFileSync(outside, "utf8")).toBe("keep");
  });

  it("a security report already in the output fails the step with a fixed message, and publishes nothing", async () => {
    put("security-report.json", "planted");
    const r = await build();
    expect(r.failure).toBe("security report: the build output already has a security-report.json; nothing was published");
    expect(readFileSync(join(out(), "security-report.json"), "utf8")).toBe("planted");
    expect(files()).toEqual(["a.tgz", "cli", "security-report.json"]);
    expect(existsSync(join(runDir, "provenance", "security-report.json"))).toBe(false);
  });

  it("says in the log when the copy for the run page cannot be saved, and still publishes", async () => {
    // a folder where the copy goes: the rename fails
    mkdirSync(join(runDir, "provenance", "security-report.json"));
    const r = await build();
    expect(r.failure).toBeUndefined();
    expect(r.line).toMatch(/the copy for the run page could not be saved/);
    expect(files()).toContain("security-report.json");
  });

  it("removes the report again when the provenance cannot be published", async () => {
    const r = await build({ rename: () => { throw new Error("disk full"); } });
    expect(r.failure).toMatch(/nothing was published/);
    expect(files()).toEqual(["a.tgz", "cli"]);
  });

  it("fails and removes nothing outside when release/out is a link", async () => {
    const real = join(tmp, "real-out");
    mkdirSync(real);
    writeFileSync(join(real, "provenance.intoto.json"), "outside file");
    writeFileSync(join(real, "a.tgz"), "x");
    rmSync(out(), { recursive: true });
    symlinkSync(real, out());
    expect((await build()).failure).toBeDefined();
    expect(readFileSync(join(real, "provenance.intoto.json"), "utf8")).toBe("outside file");
  });

  it.each([true, false])("the SHA256SUMS digest is the one of the file the upload stages, also when it lists the provenance files (signed: %s)", async (signed) => {
    const lines = [`${sha256("one")}  a.tgz`, `${sha256("two")}  cli/b.tgz`, `${"0".repeat(64)}  provenance.intoto.json`, `${"0".repeat(64)}  provenance.intoto.json.sig`];
    put("SHA256SUMS", `${lines.join("\n")}\n`);
    const r = await build(signed ? {} : { delivery: {} });
    expect(r.failure).toBeUndefined();
    const stage = join(tmp, "stage");
    const staged = stageFiles(out(), stage);
    const subjects = (JSON.parse(readFileSync(join(out(), "provenance.intoto.json"), "utf8")) as { subject: { name: string; digest: { sha256: string } }[] }).subject;
    // the real chain: every subject equals the hash of the file the real stageFiles made from the real output folder
    for (const f of staged) {
      const s = subjects.find((x) => x.name === f.name);
      if (f.name.startsWith("provenance.intoto.json")) expect(s, f.name).toBeUndefined();
      else expect(s?.digest.sha256, f.name).toBe(sha256(readFileSync(f.path, "utf8")));
    }
    // unsigned: the sig line is a foreign name, so the checksum file is uploaded as it is, and the digest is of those bytes
    expect(subjects.find((x) => x.name === "SHA256SUMS")).toBeDefined();
  });

  it("signs and publishes nothing when the run is lost or cancelled", async () => {
    expect((await build({ lost: () => true })).failure).toBeDefined();
    const c = new AbortController();
    c.abort();
    expect((await build({ signal: c.signal })).failure).toBeDefined();
    expect(files()).toEqual(["a.tgz", "cli"]);
  });

  it("removes both files when publishing fails, and a second call succeeds", async () => {
    let n = 0;
    const r = await build({
      rename: (from, to) => {
        if (++n === 2) throw new Error("disk full");
        renameSync(from, to);
      },
    });
    expect(r.failure).toMatch(/nothing was published/);
    expect(files()).toEqual(["a.tgz", "cli"]);
    expect((await build()).failure).toBeUndefined();
    expect(files()).toContain("provenance.intoto.json.sig");
  });
});

describe("in a run container", () => {
  interface Fake extends ReleaseTransport {
    calls: string[];
    cleanupSignals: (AbortSignal | undefined)[];
    plan: string | undefined;
    out: Map<string, string>;
    putDigest?: string;
    putFails: boolean;
    onCopy?: () => void;
    copyFails: boolean;
  }
  const PLAN = JSON.stringify({ sha: SHA, tag: "v1", version: "1", recipeSource: "file" });
  let fake: Fake;
  beforeEach(() => {
    fake = {
      calls: [],
      cleanupSignals: [],
      plan: PLAN,
      out: new Map([
        ["a.tgz", "one"],
        ["sbom.cdx.json", "{}"],
      ]),
      putFails: false,
      copyFails: false,
      readPlan: async () => fake.plan,
      copyOut: async (into) => {
        fake.calls.push("copyOut");
        fake.onCopy?.();
        if (fake.copyFails) throw new Error(`secret path ${into}`);
        for (const [rel, text] of fake.out) {
          mkdirSync(join(into, rel, ".."), { recursive: true });
          writeFileSync(join(into, rel), text);
        }
      },
      put: async (f) => {
        fake.calls.push("put");
        if (fake.putFails) throw new Error("disk full");
        const back: Record<string, string> = {};
        for (const [name, text] of Object.entries(f)) {
          fake.out.set(name, text);
          back[name] = fake.putDigest ?? sha256(text);
        }
        return back;
      },
      remove: async (_names, signal) => {
        fake.calls.push("remove");
        fake.cleanupSignals.push(signal);
        fake.out.delete("provenance.intoto.json");
        fake.out.delete("provenance.intoto.json.sig");
        fake.out.delete("security-report.json");
        return true;
      },
    };
  });
  const cResolve = (over: Partial<ProvenanceInput> = {}) => resolve({ container: fake, ...over });
  const cBuild = (over: Partial<ProvenanceInput> = {}) => build({ container: fake, ...over });
  const marker = (): string => join(runDir, "provenance", "publishing");

  it("resolve records the source from the plan the container gave", async () => {
    fake.plan = JSON.stringify({ sha: "e".repeat(40), tag: "v9" });
    expect(await cResolve()).toEqual({ line: `  provenance: commit ${"e".repeat(7)} recorded` });
    expect(JSON.parse(readFileSync(join(runDir, "provenance", RUN_PROVENANCE_SOURCE), "utf8"))).toMatchObject({ sha: "e".repeat(40), tag: "v9" });
  });

  it("resolve does nothing when the container has no plan or the plan skips", async () => {
    fake.plan = undefined;
    expect(await cResolve()).toEqual({});
    fake.plan = JSON.stringify({ sha: SHA, skip: "handled" });
    expect(await cResolve()).toEqual({});
    expect(existsSync(join(runDir, "provenance"))).toBe(false);
  });

  it("build hashes the copy, writes both files into the container, and keeps only source.json and the marker", async () => {
    await cResolve();
    const r = await cBuild();
    expect(r).toEqual({ line: "  provenance: provenance.intoto.json for 3 files, signed\n  security report: security-report.json, incomplete: 1 piece of evidence missing" });
    expect(r.line).not.toMatch(/skipped/);
    expect(fake.calls).toEqual(["copyOut", "put"]);
    const text = fake.out.get("provenance.intoto.json") ?? "";
    expect(verifyProvenance(text, fake.out.get("provenance.intoto.json.sig") ?? "", publicKeyLine(KEY))).toEqual({ ok: true });
    const subject = (JSON.parse(text) as { subject: { name: string; digest: { sha256: string } }[] }).subject;
    expect(subject).toEqual([
      { name: "a.tgz", digest: { sha256: sha256("one") } },
      { name: "sbom.cdx.json", digest: { sha256: sha256("{}") } },
      { name: "security-report.json", digest: { sha256: sha256(fake.out.get("security-report.json") ?? "") } },
    ]);
    expect(readdirSync(join(runDir, "provenance")).sort((a, b) => (a < b ? -1 : 1))).toEqual(["publishing", "security-report.json", RUN_PROVENANCE_SOURCE, "stories.json"]);
    // the host folder is not touched
    expect(readdirSync(out())).toEqual([]);
  });

  it("without a key only the statement is written, and the line says so", async () => {
    await cResolve();
    const r = await cBuild({ delivery: {} });
    expect(r.line).toMatch(/not signed/);
    expect([...fake.out.keys()]).toContain("provenance.intoto.json");
    expect([...fake.out.keys()]).not.toContain("provenance.intoto.json.sig");
  });

  it("a skip plan copies and writes nothing", async () => {
    await cResolve();
    fake.plan = JSON.stringify({ sha: SHA, skip: "handled" });
    expect(await cBuild()).toEqual({});
    expect(fake.calls).toEqual([]);
  });

  it("a failed copy fails the build with a plain message, and writes nothing", async () => {
    await cResolve();
    fake.copyFails = true;
    const r = await cBuild();
    expect(r.failure).toBe("provenance: the release files could not be copied out of the run container; nothing was published");
    expect(r.failure).not.toContain(tmp);
    expect(fake.calls).toEqual(["copyOut"]);
    expect(existsSync(join(runDir, "provenance", "release-out"))).toBe(false);
  });

  it("a name of the provenance in the copy fails the build when no marker says it is ours", async () => {
    await cResolve();
    fake.out.set("provenance.intoto.json", "planted");
    expect((await cBuild()).failure).toMatch(/nothing was published/);
    expect(fake.calls).not.toContain("put");
  });

  it("a security report in the copy fails the build with a fixed message, and nothing is put", async () => {
    await cResolve();
    fake.out.set("security-report.json", "planted");
    expect((await cBuild()).failure).toBe("security report: the build output already has a security-report.json; nothing was published");
    expect(fake.calls).toEqual(["copyOut"]);
  });

  it("the report is put into the container with the statement, and the server keeps a copy", async () => {
    await cResolve();
    expect((await cBuild()).failure).toBeUndefined();
    const report = JSON.parse(fake.out.get("security-report.json") ?? "{}") as { kind: string; release: { commit: string }; storiesKnown: boolean; complete: boolean };
    expect(report).toMatchObject({ kind: "scf-security-report", release: { commit: SHA }, storiesKnown: false, complete: false });
    expect(readFileSync(join(runDir, "provenance", "security-report.json"), "utf8")).toBe(fake.out.get("security-report.json"));
  });

  it("a plan whose commit changed after resolve fails", async () => {
    await cResolve();
    fake.plan = JSON.stringify({ sha: "d".repeat(40) });
    expect((await cBuild()).failure).toMatch(/changed after it was resolved/);
    expect(fake.calls).toEqual([]);
  });

  it.each([
    ["a wrong digest", (f: Fake) => (f.putDigest = "0".repeat(64))],
    ["a failed write", (f: Fake) => (f.putFails = true)],
  ])("%s removes both names with a signal of its own and fails", async (_name, set) => {
    await cResolve();
    set(fake);
    const run = new AbortController();
    const r = await cBuild({ signal: run.signal });
    expect(r.failure).toMatch(/nothing was published/);
    expect(fake.calls).toEqual(["copyOut", "put", "remove"]);
    expect(fake.cleanupSignals[0]).toBeDefined();
    expect(fake.cleanupSignals[0]).not.toBe(run.signal);
    expect(fake.out.has("provenance.intoto.json")).toBe(false);
    expect(existsSync(marker())).toBe(false);
  });

  it("ownership lost while the copy was hashed publishes nothing", async () => {
    await cResolve();
    let lost = false;
    fake.onCopy = () => (lost = true);
    expect((await cBuild({ lost: () => lost })).failure).toMatch(/cancelled or timed out/);
    expect(fake.calls).toEqual(["copyOut"]);
    const c = new AbortController();
    fake.onCopy = () => c.abort();
    fake.calls.length = 0;
    expect((await cBuild({ signal: c.signal })).failure).toBeDefined();
    expect(fake.calls).not.toContain("put");
  });

  it("a marker of an interrupted publication removes the old names first, and the build then works", async () => {
    await cResolve();
    expect((await cBuild()).line).toMatch(/signed/);
    expect(existsSync(marker())).toBe(true);
    // a restart before the step was recorded: the next hook run finds the files and the marker
    expect((await cBuild()).line).toMatch(/for 3 files, signed/);
    expect(fake.calls.filter((c) => c === "remove")).toHaveLength(1);
    expect(fake.calls.indexOf("remove")).toBeLessThan(fake.calls.lastIndexOf("copyOut"));
  });

  it("clearing the marker ends the recovery: the old names are then foreign", async () => {
    await cResolve();
    await cBuild();
    clearPublishingMarker(runDir);
    expect(existsSync(marker())).toBe(false);
    expect((await cBuild()).failure).toMatch(/nothing was published/);
  });

  it("a cleanup that cannot finish keeps the marker for the next run", async () => {
    await cResolve();
    fake.putFails = true;
    fake.remove = async () => false;
    expect((await cBuild()).failure).toMatch(/nothing was published/);
    expect(existsSync(marker())).toBe(true);
  });
});
