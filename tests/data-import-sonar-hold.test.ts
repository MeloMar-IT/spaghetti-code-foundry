// Settling a change of the release hold that came in a bundle (#1663): the decision, on bytes in memory.
import { describe, expect, it } from "vitest";
import { matchItem } from "../src/data/catalogue.js";
import { markCopiedHold, settleCopiedHold, type CopiedFile } from "../src/data/import-sonar-hold.js";

const ID = "44444444-4444-4444-8444-444444444444";
const NOW = 5_000_000;
const sha = (c: string) => c.repeat(64);
const KEPT = `sonar-hold.unresolved.${ID}.json`;

const record = { version: 1, before: ["a"], union: ["a", "b"], after: ["b"], reposBefore: sha("1"), reposAfter: sha("2"), reposFileBefore: "old", reposFileAfter: "new" };
const file = (path: string, text: string): [string, CopiedFile] => [path, { path, bytes: Buffer.from(text), mode: 0o600, mtime: 100 }];
const hold = (on: string[]) => file("sonar-hold.json", JSON.stringify({ version: 1, on }));
const pending = (p: unknown = record) => file("sonar-hold.pending.json", JSON.stringify(p));
const settle = (files: [string, CopiedFile][], reposSha: string | undefined = sha("3")) => settleCopiedHold(new Map(files), reposSha, { id: ID, now: NOW });
const written = (files: CopiedFile[]) => files.map((f) => ({ path: f.path, text: f.bytes.toString("utf8"), mtime: f.mtime }));
const ids = (on: string[]) => ({ path: "sonar-hold.json", text: `${JSON.stringify({ version: 1, on }, null, 2)}\n`, mtime: 5000 });

describe("settleCopiedHold", () => {
  it("passes the hold file through without a record", () => {
    const [, h] = hold(["a"]);
    expect(settle([["sonar-hold.json", h]])).toEqual({ outcome: "none", files: [h] });
    expect(settle([])).toEqual({ outcome: "none", files: [] });
  });

  it.each([
    ["finishes a half written change", ["a", "b"], sha("2"), "after", "completed", ["b"]],
    ["undoes a half written change", ["a", "b"], sha("1"), "before", "undone", ["a"]],
    ["finishes a change whose last write happened", ["b"], sha("3"), undefined, "completed", ["b"]],
  ])("%s", (_name, current, text, copyOf, outcome, after) => {
    const r = settle([hold(current), pending({ ...record, copyOf })], text);
    expect({ outcome: r.outcome, files: written(r.files), check: r.check }).toEqual({ outcome, files: [ids(after)], check: undefined });
  });

  it.each([
    ["a record that does not match", "left", pending(), hold(["a", "b"])],
    ["a broken record", "broken", file("sonar-hold.pending.json", "{"), hold(["a", "b"])],
    ["a record of an unknown shape", "broken", pending({ version: 0 }), hold(["a", "b"])],
    ["an unreadable hold file", "left", pending(), file("sonar-hold.json", "{")],
  ])("keeps %s under its own name, with the hold as it was", (_name, outcome, p, h) => {
    const r = settle([h, p]);
    expect(r.outcome).toBe(outcome);
    expect(r.files).toEqual([h[1], { ...p[1], path: KEPT }]);
    expect(r.check).toContain(KEPT);
  });

  it.each([
    ["without the export's mark", undefined, sha("2")],
    ["marked for the other text", "before", sha("2")],
  ])("does not trust a matching text %s", (_name, copyOf, text) => {
    expect(settle([hold(["a", "b"]), pending({ ...record, copyOf })], text).outcome).toBe("left");
  });

  it("writes no hold file when there was none and nothing is held", () => {
    expect(settle([pending({ ...record, before: [], union: [], after: [], copyOf: "after" })], sha("2"))).toEqual({ outcome: "completed", files: [] });
  });

  it("takes a bundle without repos.json as the empty text", () => {
    const empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const r = settleCopiedHold(new Map([hold(["a", "b"]), pending({ ...record, reposBefore: empty, copyOf: "before" })]), undefined, { id: ID, now: NOW });
    expect(r.outcome).toBe("undone");
  });

  it.each([
    ["the file the save wrote", sha("2"), "new", "after"],
    ["the file from before the save", sha("1"), "old", "before"],
    ["another file with the new text", sha("2"), "other", undefined],
    ["another text in the named file", sha("3"), "new", undefined],
  ])("marks a record for %s only when it is that file", (_name, text, stamp, copyOf) => {
    const marked = markCopiedHold(Buffer.from(JSON.stringify(record)), { sha: text, stamp });
    expect(marked && (JSON.parse(marked.toString("utf8")) as { copyOf: string }).copyOf).toBe(copyOf);
  });

  it("names a kept record the catalogue knows", () => {
    expect(matchItem(KEPT, "file")?.id).toBe("sonar-hold.unresolved.*.json");
    expect(matchItem("sonar-hold.unresolved.json", "file")?.id).toBe("sonar-hold.unresolved.json");
  });
});
