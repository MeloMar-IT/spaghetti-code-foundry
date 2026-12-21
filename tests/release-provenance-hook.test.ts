import { createHash, createPrivateKey, type KeyObject } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { releaseProvenanceAfterStep, RUN_PROVENANCE_SOURCE, type ProvenanceInput } from "../src/engine/release-provenance.js";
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
  vars: { github_repo: "acme/app", ref: "main" }, container: false, delivery: { signing_key_path: keyPath }, dataDir, builderVersion: () => "1.2.3", ...over,
});
const resolve = (over: Partial<ProvenanceInput> = {}) => releaseProvenanceAfterStep(input({ stepId: "resolve", ...over }));
const build = (over: Partial<ProvenanceInput> = {}) => releaseProvenanceAfterStep(input(over));
const files = (): string[] => readdirSync(out()).sort((a, b) => (a < b ? -1 : 1));
const put = (rel: string, text: string): void => {
  mkdirSync(join(out(), rel, ".."), { recursive: true });
  writeFileSync(join(out(), rel), text);
};

describe("resolve", () => {
  it("records the source in the server-only folder", async () => {
    const r = await resolve();
    expect(r).toEqual({ line: `  provenance: commit ${SHA.slice(0, 7)} recorded` });
    const rec = JSON.parse(readFileSync(join(runDir, "provenance", RUN_PROVENANCE_SOURCE), "utf8")) as Record<string, unknown>;
    expect(rec).toMatchObject({ repository: "acme/app", ref: "main", sha: SHA, tag: "v1", version: "1", recipeSource: "file" });
    expect(readdirSync(join(runDir, "provenance"))).toEqual([RUN_PROVENANCE_SOURCE]);
  });

  it("replaces a folder or a link a step planted, without touching the target of the link", async () => {
    mkdirSync(join(runDir, "provenance"));
    writeFileSync(join(runDir, "provenance", "planted"), "x");
    expect((await resolve()).failure).toBeUndefined();
    expect(readdirSync(join(runDir, "provenance"))).toEqual([RUN_PROVENANCE_SOURCE]);
    const target = join(tmp, "target");
    mkdirSync(target);
    rmSync(join(runDir, "provenance"), { recursive: true });
    symlinkSync(target, join(runDir, "provenance"));
    expect((await resolve()).failure).toBeUndefined();
    expect(lstatSync(join(runDir, "provenance")).isDirectory()).toBe(true);
    expect(readdirSync(target)).toEqual([]);
  });

  it("does nothing for a skip plan, a failed step, another flow, a changed flow, and in a run container", async () => {
    writeFileSync(join(runDir, "release", "plan.json"), JSON.stringify({ sha: SHA, skip: "handled" }));
    expect(await resolve()).toEqual({});
    writeFileSync(join(runDir, "release", "plan.json"), JSON.stringify({ sha: SHA }));
    expect(await resolve({ ok: false })).toEqual({});
    expect(await resolve({ flow: "other" })).toEqual({});
    expect(await resolve({ shipped: () => false })).toEqual({});
    expect(await resolve({ container: true })).toEqual({});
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
    expect(r).toEqual({ line: "  provenance: provenance.intoto.json for 2 files, signed" });
    expect(files()).toEqual(["a.tgz", "cli", "provenance.intoto.json", "provenance.intoto.json.sig"]);
    const text = readFileSync(join(out(), "provenance.intoto.json"), "utf8");
    expect(verifyProvenance(text, readFileSync(join(out(), "provenance.intoto.json.sig"), "utf8"), publicKeyLine(KEY))).toEqual({ ok: true });
    const st = JSON.parse(text) as { subject: unknown; predicate: { buildDefinition: { resolvedDependencies: unknown }; runDetails: { metadata: { invocationId: string }; builder: { version: unknown } } } };
    expect(st.subject).toEqual([
      { name: "a.tgz", digest: { sha256: sha256("one") } },
      { name: "cli-b.tgz", digest: { sha256: sha256("two") } },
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

  it("skips with one line in a run container and writes nothing", async () => {
    const r = await build({ container: true });
    expect(r.failure).toBeUndefined();
    expect(r.line).toMatch(/^ {2}provenance: skipped, .*run container/);
    expect(files()).toEqual(["a.tgz", "cli"]);
  });

  it("a skip of false or an empty text is no skip: the provenance is made, as the build and upload tools decide", async () => {
    for (const skip of [false, ""]) {
      // a fresh output folder, as runRelease makes it: the previous statement is not in it
      rmSync(join(out(), "provenance.intoto.json"), { force: true });
      rmSync(join(out(), "provenance.intoto.json.sig"), { force: true });
      writeFileSync(join(runDir, "release", "plan.json"), JSON.stringify({ sha: SHA, skip }));
      expect((await build()).line).toMatch(/provenance\.intoto\.json for 2 files, signed/);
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
