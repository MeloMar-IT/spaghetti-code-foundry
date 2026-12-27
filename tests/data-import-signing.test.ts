// Settling a change of the signing settings that came in a bundle (#1818): the decision, on bytes in memory.
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { matchItem } from "../src/data/catalogue.js";
import { markCopiedSigning, settleCopiedSigning, type CopiedFile } from "../src/data/import-sonar-hold.js";

const ID = "44444444-4444-4444-8444-444444444444";
const RID = "55555555-5555-4555-8555-555555555555";
const KID = "66666666-6666-4666-8666-666666666666";
const NOW = 5_000_000;
const str = (b: Buffer | string) => {
  const buf = typeof b === "string" ? Buffer.from(b) : b;
  const len = Buffer.alloc(4);
  len.writeUInt32BE(buf.length);
  return Buffer.concat([len, buf]);
};
// a public key built at run time
const edKey = () => `ssh-ed25519 ${Buffer.concat([str("ssh-ed25519"), str(Buffer.from(generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x ?? "", "base64url"))]).toString("base64")}`;
const sha = (c: string) => c.repeat(64);
const on = { [RID]: { signing_key: KID, require_signed: true } };
const record = { version: 1, before: on, after: {}, reposBefore: sha("1"), reposAfter: sha("2"), reposFileBefore: "old", reposFileAfter: "new" };
const file = (path: string, text: string): [string, CopiedFile] => [path, { path, bytes: Buffer.from(text), mode: 0o600, mtime: 100 }];
const signing = (repos: object) => file("repo-signing.json", JSON.stringify({ version: 1, repos }));
const pending = (p: unknown = record) => file("repo-signing.pending.json", JSON.stringify(p));
const settle = (files: [string, CopiedFile][], reposSha = sha("3")) => settleCopiedSigning(new Map(files), undefined, reposSha, { id: ID, now: NOW });
const content = (f?: CopiedFile) => JSON.parse(f!.bytes.toString("utf8"));

describe("settleCopiedSigning", () => {
  it("passes the signing file through without a record", () => {
    const [, s] = signing(on);
    expect(settle([["repo-signing.json", s]])).toEqual({ outcome: "none", files: [s] });
    expect(settle([])).toEqual({ outcome: "none", files: [] });
  });

  it("undoes a stopped disable when repos.json is the file the export saw before the save", () => {
    const r = settle([signing({}), pending({ ...record, copyOf: "before" })], sha("1"));
    expect(r.outcome).toBe("undone");
    expect(r.files.map((f) => f.path)).toEqual(["repo-signing.json"]);
    expect(content(r.files[0]).repos).toEqual(on);
  });

  it("finishes a change whose records were written", () => {
    const r = settle([signing(on), pending({ ...record, before: {}, after: on, copyOf: "after" })], sha("2"));
    expect(r.outcome).toBe("completed");
    expect(content(r.files[0]).repos).toEqual(on);
  });

  it("returns the hold file the record covers", () => {
    const covering = { ...record, copyOf: "before", holdBefore: ["h"], holdAfter: [] };
    const r = settle([signing({}), pending(covering)], sha("1"));
    expect(r.outcome).toBe("undone");
    expect(content(r.hold as CopiedFile)).toEqual({ version: 1, on: ["h"] });
    const none = settle([signing(on), pending({ ...covering, before: {}, after: on, holdBefore: null, holdAfter: [], copyOf: "after" })], sha("2"));
    expect(none.hold).toBe("none");
  });

  it.each([
    ["without the export's mark", undefined],
    ["marked for the other text", "after"],
  ])("does not trust a matching text %s: it keeps the stricter state and the record aside", (_name, copyOf) => {
    const r = settle([signing({}), pending({ ...record, copyOf })], sha("1"));
    expect(r.outcome).toBe("left");
    expect(r.files.map((f) => f.path)).toEqual(["repo-signing.json", `repo-signing.unresolved.${ID}.json`]);
    expect(content(r.files[0]).repos).toEqual(on);
    expect(r.check).toContain(`repo-signing.unresolved.${ID}.json`);
  });

  it("keeps only the signers every state allows, and says the allowed signers did not agree", () => {
    const [a, b, c] = [edKey(), edKey(), edKey()] as [string, string, string];
    const state = (signers: string[]) => ({ [RID]: { signing_key: KID, require_signed: true, signers } });
    const rec = { ...record, before: state([a, b]), after: state([a, c]), copyOf: undefined };
    const r = settle([signing(state([a, c])), pending(rec)], sha("3"));
    expect(r.outcome).toBe("left");
    expect(content(r.files[0]).repos[RID].signers).toEqual([a]);
    expect(r.check).toContain("allowed signers did not agree");
    // a signing file that holds nothing has no signer in common
    const empty = settle([signing({}), pending(rec)], sha("3"));
    expect(content(empty.files[0]).repos[RID].signers).toBeUndefined();
    expect(empty.check).toContain("allowed signers did not agree");
    // no difference in the signers: no such words
    expect(settle([signing({}), pending({ ...record, copyOf: undefined })], sha("3")).check).not.toContain("did not agree");
  });

  it("keeps a broken record aside and the signing file as it was", () => {
    const [, s] = signing(on);
    const r = settle([["repo-signing.json", s], file("repo-signing.pending.json", "{")]);
    expect(r.outcome).toBe("broken");
    expect(r.files[0]).toBe(s);
    expect(r.files[1]?.path).toBe(`repo-signing.unresolved.${ID}.json`);
  });
});

describe("markCopiedSigning", () => {
  const bytes = Buffer.from(JSON.stringify(record));
  it("marks the file the record names, and nothing else", () => {
    expect(JSON.parse(markCopiedSigning(bytes, { sha: sha("2"), stamp: "new" })!.toString("utf8")).copyOf).toBe("after");
    expect(JSON.parse(markCopiedSigning(bytes, { sha: sha("1"), stamp: "old" })!.toString("utf8")).copyOf).toBe("before");
    expect(markCopiedSigning(bytes, { sha: sha("1"), stamp: "other" })).toBeUndefined();
    expect(markCopiedSigning(Buffer.from("{"), { sha: sha("1"), stamp: "old" })).toBeUndefined();
  });
});

describe("the catalogue", () => {
  it("lists the signing file, its record and the kept-aside records", () => {
    expect(matchItem("repo-signing.json", "file")?.kind).toBe("essential");
    expect(matchItem("repo-signing.pending.json", "file")?.kind).toBe("essential");
    expect(matchItem(`repo-signing.unresolved.${ID}.json`, "file")?.path).toBe("repo-signing.unresolved.*.json");
  });
});
