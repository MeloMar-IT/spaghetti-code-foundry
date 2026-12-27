import { createHash, createPrivateKey, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { containerReleaseTransport } from "../src/containers/release-copy.js";
import { publicKeyLine } from "../src/delivery/sshsig.js";
import { clearPublishingMarker, releaseProvenanceAfterStep, type ProvenanceInput } from "../src/engine/release-provenance.js";
import { loadFlow } from "../src/flow/load.js";
import { verifyProvenance } from "../src/release/provenance.js";
import { stageFiles } from "../src/release/upload.js";
import { startGitBox, type GitBox } from "./containers-git-box.js";

// test-budget: one real step runner for the whole file; every case reuses it
const PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");
const KEY: KeyObject = createPrivateKey({ key: Buffer.concat([PKCS8, Buffer.alloc(32, 9)]), format: "der", type: "pkcs8" });
const SHA = "b".repeat(40);
const sha256 = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex");

let base: string;
let box: GitBox;
let flowDef: ReturnType<typeof loadFlow>["flow"];
let keyPath: string;
const out = (): string => join(base, "release", "out");

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "scf-rel-chain-"));
  const dataDir = join(base, "data");
  mkdirSync(join(dataDir, "delivery-keys"), { recursive: true });
  keyPath = join(dataDir, "delivery-keys", "k");
  writeFileSync(keyPath, KEY.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  mkdirSync(out(), { recursive: true });
  writeFileSync(join(base, "release", "plan.json"), JSON.stringify({ sha: SHA, tag: "v2", version: "2", recipeSource: "file" }));
  box = startGitBox(base, {
    roots: [
      { host: join(base, "workspace"), target: "/work" },
      // the box maps only /work back to a folder, so the release folder is mapped to itself
      { host: join(base, "release"), target: join(base, "release") },
    ],
  });
  flowDef = loadFlow("release-build", base).flow;
});
afterAll(async () => {
  await box.stop();
  rmSync(base, { recursive: true, force: true });
});

const input = (stepId: string): ProvenanceInput => ({
  flow: "release-build", flowDef, stepId, ok: true, runDir: base, runId: "run-9", startedAt: "2026-10-18T20:30:00.000Z",
  vars: { github_repo: "acme/app", ref: "main" }, container: containerReleaseTransport(box.container, { node: process.execPath }),
  delivery: { signing_key_path: keyPath }, dataDir: join(base, "data"), builderVersion: () => "1.2.3",
});
const put = (rel: string, text: string): void => {
  mkdirSync(join(out(), rel, ".."), { recursive: true });
  writeFileSync(join(out(), rel), text);
};

describe("a release build in a run container", () => {
  it("signs what the container holds, and the upload stages exactly the subjects", async () => {
    put("app.tgz", "one");
    put("cli/b.tgz", "two");
    put("sbom.cdx.json", '{"bomFormat":"CycloneDX"}');
    put("SHA256SUMS", `${"0".repeat(64)}  app.tgz\n${"0".repeat(64)}  provenance.intoto.json\n`);
    expect((await releaseProvenanceAfterStep(input("resolve"))).line).toMatch(/commit bbbbbbb recorded/);
    const r = await releaseProvenanceAfterStep(input("build"));
    expect(r).toEqual({ line: "  provenance: provenance.intoto.json for 5 files, signed\n  security report: security-report.json, incomplete: 1 piece of evidence missing" });
    const text = readFileSync(join(out(), "provenance.intoto.json"), "utf8");
    expect(verifyProvenance(text, readFileSync(join(out(), "provenance.intoto.json.sig"), "utf8"), publicKeyLine(KEY))).toEqual({ ok: true });
    const subjects = (JSON.parse(text) as { subject: { name: string; digest: { sha256: string } }[] }).subject;
    expect(subjects.map((s) => s.name)).toEqual(expect.arrayContaining(["app.tgz", "cli-b.tgz", "sbom.cdx.json", "SHA256SUMS", "security-report.json"]));
    // the report in the container is the one the statement covers
    expect(subjects.find((s) => s.name === "security-report.json")?.digest.sha256).toBe(sha256(readFileSync(join(out(), "security-report.json"))));
    const staged = stageFiles(out(), join(base, "stage"));
    for (const f of staged) {
      if (f.name.startsWith("provenance.intoto.json")) continue;
      expect(subjects.find((s) => s.name === f.name)?.digest.sha256, f.name).toBe(sha256(readFileSync(f.path)));
    }
    // the staging copy is gone and the record of the source stays
    expect(readdirSync(join(base, "provenance")).sort((a, b) => (a < b ? -1 : 1))).toEqual(["publishing", "security-report.json", "source.json", "stories.json"]);
  });

  it("a restart before the step was recorded publishes once: the marker lets the next run remove the old files", async () => {
    expect(existsSync(join(out(), "provenance.intoto.json"))).toBe(true);
    const r = await releaseProvenanceAfterStep(input("build"));
    expect(r.failure).toBeUndefined();
    expect(r.line).toMatch(/for 5 files, signed/);
    expect(readdirSync(out()).filter((n) => n.startsWith("provenance.intoto.json")).sort((a, b) => (a < b ? -1 : 1))).toEqual(["provenance.intoto.json", "provenance.intoto.json.sig"]);
  });

  it("a cleanup that cannot finish in the container keeps the marker, and the next build finishes the job", async () => {
    // a folder in the way: the container cannot remove the name, so the publication is not recovered yet
    rmSync(join(out(), "provenance.intoto.json"), { force: true });
    rmSync(join(out(), "provenance.intoto.json.sig"), { force: true });
    mkdirSync(join(out(), "provenance.intoto.json"));
    mkdirSync(join(base, "provenance"), { recursive: true });
    writeFileSync(join(base, "provenance", "publishing"), "");
    const blocked = await releaseProvenanceAfterStep(input("build"));
    expect(blocked.failure).toMatch(/nothing was published/);
    expect(existsSync(join(base, "provenance", "publishing"))).toBe(true);
    rmSync(join(out(), "provenance.intoto.json"), { recursive: true });
    const done = await releaseProvenanceAfterStep(input("build"));
    expect(done).toEqual({ line: "  provenance: provenance.intoto.json for 5 files, signed\n  security report: security-report.json, incomplete: 1 piece of evidence missing" });
    expect(existsSync(join(base, "provenance", "publishing"))).toBe(true);
    clearPublishingMarker(base);
  });

  it("after the step is recorded the marker is gone, and a name from the build itself is rejected again", async () => {
    clearPublishingMarker(base);
    const r = await releaseProvenanceAfterStep(input("build"));
    expect(r.failure).toMatch(/nothing was published/);
    // the run page does not keep the report of the earlier attempt
    expect(readdirSync(join(base, "provenance")).sort((a, b) => (a < b ? -1 : 1))).toEqual(["source.json", "stories.json"]);
  });

  it("a report of 3 MiB goes through the container transfer; more than the stdin limit is refused and leaves nothing", async () => {
    const transport = containerReleaseTransport(box.container, { node: process.execPath });
    const big = JSON.stringify({ filler: "x".repeat(3 * 1024 * 1024) });
    const back = await transport.put({ "security-report.json": big });
    expect(back).toEqual({ "security-report.json": sha256(big) });
    expect(readFileSync(join(out(), "security-report.json"), "utf8")).toBe(big);
    expect(await transport.remove(["security-report.json"])).toBe(true);
    expect(existsSync(join(out(), "security-report.json"))).toBe(false);
    // 5 MiB is 10 MiB as hex: over the 9 MiB the tool reads
    await expect(transport.put({ "security-report.json": "y".repeat(5 * 1024 * 1024) })).rejects.toThrow();
    expect(existsSync(join(out(), "security-report.json"))).toBe(false);
  });
});
