import { createHash, createPrivateKey, type KeyObject } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { publicKeyLine, signSsh } from "../src/delivery/sshsig.js";
import { parseReleaseSource, PROVENANCE_NAMESPACE, provenanceStatement, provenanceText, releaseSubjects, signProvenance, verifyProvenance, type ReleaseSource } from "../src/release/provenance.js";
import { PROVENANCE_FILE, PROVENANCE_SIG_FILE, provenanceNote, renderAssetSums, withProvenanceNote } from "../src/release/upload.js";

const PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");
const keyOf = (n: number): KeyObject => createPrivateKey({ key: Buffer.concat([PKCS8, Buffer.alloc(32, n)]), format: "der", type: "pkcs8" });
const K1 = keyOf(1);
const K2 = keyOf(2);
const sha = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex");
const COMMIT = "a".repeat(40);
const SOURCE: ReleaseSource = { repository: "acme/app", ref: "main", sha: COMMIT, tag: "v1", version: "1", recipeSource: "file", recordedAt: "2026-10-18T20:30:00.000Z" };

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "scf-prov-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const put = (rel: string, text: string): void => {
  mkdirSync(join(tmp, rel, ".."), { recursive: true });
  writeFileSync(join(tmp, rel), text);
};

describe("provenanceStatement", () => {
  it("is exactly the in-toto statement with the SLSA predicate", () => {
    const subjects = [{ name: "a.tgz", digest: { sha256: "b".repeat(64) } }];
    expect(provenanceStatement({ subjects, source: SOURCE, runId: "r1", flow: "release-build", startedAt: "2026-10-18T20:30:00.000Z", finishedAt: "2026-10-18T20:31:00.000Z", builderVersion: "9.9.9" })).toEqual({
      _type: "https://in-toto.io/Statement/v1",
      subject: subjects,
      predicateType: "https://slsa.dev/provenance/v1",
      predicate: {
        buildDefinition: {
          buildType: "https://spaghetti-code-foundry.com/release-build/v1",
          externalParameters: { repository: "acme/app", ref: "main", tag: "v1", version: "1", recipeSource: "file" },
          internalParameters: { flow: "release-build" },
          resolvedDependencies: [{ name: "acme/app", digest: { gitCommit: COMMIT } }],
        },
        runDetails: {
          builder: { id: "https://spaghetti-code-foundry.com/builder/release-build", version: { "spaghetti-code-foundry": "9.9.9" } },
          metadata: { invocationId: "r1", startedOn: "2026-10-18T20:30:00.000Z", finishedOn: "2026-10-18T20:31:00.000Z" },
        },
      },
    });
  });
});

describe("releaseSubjects", () => {
  it("hashes the bytes of every file, names it by its asset name and sorts", async () => {
    put("cli/a.tgz", "one");
    put("b.txt", "two");
    put("SHA256SUMS", `${sha("one")}  cli/a.tgz\n${sha("two")}  b.txt\n`);
    const s = await releaseSubjects(tmp);
    expect(s.map((x) => x.name)).toEqual(["SHA256SUMS", "b.txt", "cli-a.tgz"]);
    expect(s[1]!.digest.sha256).toBe(sha("two"));
    expect(s[2]!.digest.sha256).toBe(sha("one"));
  });

  it("hashes the rewritten SHA256SUMS text, which is what is uploaded", async () => {
    const onDisk = `${sha("one")}  cli/a.tgz\n`;
    put("cli/a.tgz", "one");
    put("SHA256SUMS", onDisk);
    const rewritten = renderAssetSums(onDisk, new Set(["cli/a.tgz", "SHA256SUMS"]));
    expect(rewritten).toBe(`${sha("one")}  cli-a.tgz\n`);
    const s = await releaseSubjects(tmp);
    expect(s[0]!.digest.sha256).toBe(sha(rewritten!));
    expect(s[0]!.digest.sha256).not.toBe(sha(onDisk));
  });

  it("keeps the bytes of a SHA256SUMS with foreign lines", async () => {
    put("SHA256SUMS", "not a sums file\n");
    expect((await releaseSubjects(tmp))[0]!.digest.sha256).toBe(sha("not a sums file\n"));
  });

  it("refuses a link, a linked folder and the reserved names", async () => {
    put("a.txt", "x");
    symlinkSync(join(tmp, "a.txt"), join(tmp, "link"));
    await expect(releaseSubjects(tmp)).rejects.toThrow(/link/);
    rmSync(join(tmp, "link"));
    const outside = mkdtempSync(join(tmpdir(), "scf-prov-out-"));
    try {
      symlinkSync(outside, join(tmp, "dir"));
      await expect(releaseSubjects(tmp)).rejects.toThrow(/link/);
      rmSync(join(tmp, "dir"));
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
    for (const name of ["provenance.intoto.json", "provenance.intoto.json.sig"]) {
      put(name, "planted");
      await expect(releaseSubjects(tmp)).rejects.toThrow(/provenance file name/);
      rmSync(join(tmp, name));
    }
  });

  it("refuses a symlinked output folder", async () => {
    put("real/a.txt", "x");
    symlinkSync(join(tmp, "real"), join(tmp, "out"));
    await expect(releaseSubjects(join(tmp, "out"))).rejects.toThrow(/plain folder/);
  });

  it("refuses two files with one asset name", async () => {
    put("x/y", "1");
    put("x-y", "2");
    await expect(releaseSubjects(tmp)).rejects.toThrow(/same name/);
  });

  it("counts empty folders against the entry limit", async () => {
    for (const d of ["a", "b", "c", "d"]) mkdirSync(join(tmp, d), { recursive: true });
    put("e.txt", "x");
    await expect(releaseSubjects(tmp, { maxEntries: 3 })).rejects.toThrow(/too many entries/);
    await expect(releaseSubjects(tmp, { maxEntries: 50 })).resolves.toHaveLength(1);
  });

  it("counts the files the caller adds next against the file limit (#1832)", async () => {
    put("a.txt", "1");
    put("b.txt", "2");
    await expect(releaseSubjects(tmp, { maxFiles: 3, alsoKnown: ["provenance.intoto.json"] })).resolves.toHaveLength(2);
    await expect(releaseSubjects(tmp, { maxFiles: 3, alsoKnown: ["p.json", "p.json"] })).resolves.toHaveLength(2);
    await expect(releaseSubjects(tmp, { maxFiles: 3, alsoKnown: ["p.json", "p.json.sig"] })).rejects.toThrow(/more than 3 release files/);
    put("c.txt", "3");
    await expect(releaseSubjects(tmp, { maxFiles: 3 })).resolves.toHaveLength(3);
  });

  it("rejects 999 files plus the statement and its signature at the real limit (#1832)", async () => {
    for (let i = 0; i < 999; i++) put(`f${String(i).padStart(3, "0")}.txt`, "x");
    await expect(releaseSubjects(tmp, { alsoKnown: [PROVENANCE_FILE, PROVENANCE_SIG_FILE] })).rejects.toThrow(/more than 1000 release files/);
  });

  it("stops before it lists the folders when the signal is already aborted", async () => {
    put("a/x", "1");
    const c = new AbortController();
    c.abort();
    await expect(releaseSubjects(tmp, { signal: c.signal })).rejects.toThrow(/cancelled/);
  });

  it("rejects when the signal is aborted", async () => {
    put("a.txt", "x");
    const c = new AbortController();
    c.abort();
    await expect(releaseSubjects(tmp, { signal: c.signal })).rejects.toThrow();
  });
});

describe("signing", () => {
  const text = provenanceText({ a: 1 });
  const sig = signProvenance(text, K1);
  const line = publicKeyLine(K1);

  it("verifies with the key of the signer", () => {
    expect(verifyProvenance(text, sig, line)).toEqual({ ok: true });
  });

  it("fails for a changed byte, another key and the namespace of the delivery contract", () => {
    expect(verifyProvenance(`${text} `, sig, line)).toMatchObject({ ok: false, fault: "bad" });
    expect(verifyProvenance(text, sig, publicKeyLine(K2))).toMatchObject({ ok: false });
    expect(verifyProvenance(text, signSsh(text, K1, "scf-delivery-contract"), line)).toMatchObject({ ok: false, fault: "namespace" });
    expect(PROVENANCE_NAMESPACE).toBe("scf-release-provenance");
  });
});

describe("parseReleaseSource", () => {
  const s = (over: Record<string, unknown>) => JSON.stringify({ ...SOURCE, ...over });
  it("accepts a record, also of a local project and without a repository", () => {
    expect(parseReleaseSource(s({}))).toEqual(SOURCE);
    expect(parseReleaseSource(s({ repository: "local:app-1a2b3c4d" }))).toBeDefined();
    expect(parseReleaseSource(s({ repository: "" }))).toBeDefined();
  });

  it("refuses a short sha, a bad repository, an unknown field and text that is not JSON", () => {
    expect(parseReleaseSource(s({ sha: "abc123" }))).toBeUndefined();
    expect(parseReleaseSource(s({ repository: "not a repo" }))).toBeUndefined();
    expect(parseReleaseSource(s({ extra: 1 }))).toBeUndefined();
    expect(parseReleaseSource("{")).toBeUndefined();
  });
});

describe("renderAssetSums and provenanceNote", () => {
  it("gives undefined for a line that is not a known file", () => {
    expect(renderAssetSums(`${"a".repeat(64)}  nope\n`, new Set(["a"]))).toBeUndefined();
    expect(renderAssetSums("", new Set(["a"]))).toBeUndefined();
  });

  it("withProvenanceNote replaces the old provenance line, or removes it, and keeps the rest", () => {
    const old = "Built from abc.\n\nBuild provenance: provenance.intoto.json is not signed: x.\n\nmarker\n";
    const signed = "Build provenance: provenance.intoto.json, signed with the delivery key (namespace scf-release-provenance).";
    expect(withProvenanceNote(old, signed)).toBe(`Built from abc.\n\n${signed}\n\nmarker\n`);
    expect(withProvenanceNote(withProvenanceNote(old, signed), signed)).toBe(withProvenanceNote(old, signed));
    expect(withProvenanceNote(old, undefined)).toBe("Built from abc.\n\nmarker\n");
    expect(withProvenanceNote("Built from abc.\n\nmarker\n", undefined)).toBe("Built from abc.\n\nmarker\n");
  });

  it("says signed, not signed, or nothing", () => {
    expect(provenanceNote(tmp)).toBeUndefined();
    put("provenance.intoto.json", "{}");
    expect(provenanceNote(tmp)).toMatch(/is not signed.*delivery\.signing_key_path/);
    put("provenance.intoto.json.sig", "x");
    expect(provenanceNote(tmp)).toMatch(/signed with the delivery key/);
    expect(provenanceNote(join(tmp, "missing"))).toBeUndefined();
  });
});
