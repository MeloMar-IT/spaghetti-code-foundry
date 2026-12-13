// The own run image of a repository (#1464): the checks, the verdict on the base label, and the run-images.json store. Unit tests.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addRepo, getRepo, reposPath } from "../src/auth/repos.js";
import { localRepoName } from "../src/auth/local-repo.js";
import { RepoError } from "../src/auth/repo-url.js";
import { ContainerRefusal } from "../src/containers/args.js";
import {
  BASE_VERSION_LABEL, baseLine, baseVerdict, checkRunImageInput, imageAllowed, imageLabelsArgs, pinNeedsAllow, readRunImages, recordRepoImageBase,
  repoRunImageFor, repoRunImageOf, runImageView, runImagesPath, setRepoRunImage,
} from "../src/containers/repo-run-image.js";
import { idsOfRecord } from "../src/containers/run-docker.js";

const REF = `example.invalid/me/java-run:1@sha256:${"a".repeat(64)}`;
const REF2 = `example.invalid/me/java-run@sha256:${"b".repeat(64)}`;
const label = (v: string): Record<string, string> => ({ [BASE_VERSION_LABEL]: v });
const own = (id: string) => ({ id, all: [id] });

let home: string;
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), "run-images-")));
  process.env.FACTORY_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

describe("checkRunImageInput", () => {
  it("accepts a digest reference, with or without a tag, and trims it", () => {
    expect(checkRunImageInput({ image: REF })).toBe(REF);
    expect(checkRunImageInput({ image: `  ${REF2} ` })).toBe(REF2);
  });

  it("gives null for null and for an empty text", () => {
    expect(checkRunImageInput({ image: null })).toBeNull();
    expect(checkRunImageInput({ image: "  " })).toBeNull();
  });

  it.each([
    ["a tag only", { image: "example.invalid/me/java-run:1" }],
    ["upper case", { image: REF.toUpperCase() }],
    ["a short digest", { image: `example.invalid/x@sha256:${"a".repeat(63)}` }],
    ["a number", { image: 5 }],
    ["no field", {}],
    ["an unknown field", { image: REF, more: 1 }],
    ["an array", [REF]],
    ["a text", REF],
    ["null", null],
  ])("refuses %s with a message that says how to name it", (_what, body) => {
    expect(() => checkRunImageInput(body)).toThrow(RepoError);
    expect(() => checkRunImageInput(body)).toThrow(/digest/);
  });
});

describe("the allow list and the pin", () => {
  it("allows an exact entry only", () => {
    expect(imageAllowed([REF], REF)).toBe(true);
    expect(imageAllowed([REF], `example.invalid/me/java-run:1@sha256:${"c".repeat(64)}`)).toBe(false);
    expect(imageAllowed([], REF)).toBe(false);
  });

  it("checks a pin only when it was chosen as a repository's image (its stored flag), whatever the global image is now", () => {
    expect(pinNeedsAllow({ ref: REF, repo: true })).toBe(true);
    expect(pinNeedsAllow({ ref: REF })).toBe(false);
    expect(pinNeedsAllow({ ref: "example.invalid/scf:1" })).toBe(false);
    expect(pinNeedsAllow(undefined)).toBe(false);
  });
});

describe("baseVerdict and baseLine", () => {
  it.each([[null], [{}], [{ other: "1.0.0" }], [label("latest")], [label("1.2")], [label("1.2.3-dev")], [label("1.2.3; rm")], ["text"]])("is not-on-base for %j", (labels) => {
    expect(baseVerdict(labels, "1.3.0")).toEqual({ kind: "not-on-base" });
  });

  it("compares X.Y.Z as numbers", () => {
    expect(baseVerdict(label("1.2.0"), "1.3.0")).toEqual({ kind: "older", base: "1.2.0" });
    expect(baseVerdict(label("1.3.0"), "1.3.0")).toEqual({ kind: "same", base: "1.3.0" });
    expect(baseVerdict(label("1.4.0"), "1.3.0")).toEqual({ kind: "newer", base: "1.4.0" });
    expect(baseVerdict(label("1.9.0"), "1.10.0")).toEqual({ kind: "older", base: "1.9.0" });
  });

  it("ignores a suffix of the server version, and is unknown when the server version is not known", () => {
    expect(baseVerdict(label("1.3.0"), "1.3.0-dev")).toEqual({ kind: "same", base: "1.3.0" });
    expect(baseVerdict(label("1.3.0"), undefined)).toEqual({ kind: "unknown", base: "1.3.0" });
  });

  it("says something for an older and a newer base only", () => {
    expect(baseLine(REF, "1.2.0", "1.3.0")).toMatch(/^! .*1\.2\.0.*1\.3\.0/);
    expect(baseLine(REF, "1.4.0", "1.3.0")).toMatch(/^! .*newer.*1\.3\.0/);
    expect(baseLine(REF, "1.3.0", "1.3.0")).toBeUndefined();
    expect(baseLine(REF, "1.3.0", undefined)).toBeUndefined();
  });
});

describe("imageLabelsArgs", () => {
  it("takes a digest reference or an image id", () => {
    expect(imageLabelsArgs(REF).at(-1)).toBe(REF);
    expect(imageLabelsArgs(`sha256:${"d".repeat(64)}`).slice(0, 2)).toEqual(["image", "inspect"]);
  });

  it.each([["a tag"], ["--privileged"], [`${REF} --all`], [""]])("refuses %j", (ref) => {
    expect(() => imageLabelsArgs(ref)).toThrow(ContainerRefusal);
  });
});

describe("the file", () => {
  it("is empty when missing, and clearing does not create it", () => {
    expect(readRunImages()).toEqual({});
    expect(setRepoRunImage(own("r1"), null)).toEqual({ image: null, changed: false });
    expect(existsSync(runImagesPath())).toBe(false);
  });

  it("stores a sorted list and reports whether anything changed", () => {
    expect(setRepoRunImage(own("b"), REF)).toEqual({ image: REF, changed: true });
    expect(setRepoRunImage(own("a"), REF2)).toEqual({ image: REF2, changed: true });
    expect(setRepoRunImage(own("a"), REF2)).toEqual({ image: REF2, changed: false });
    expect(Object.keys(JSON.parse(readFileSync(runImagesPath(), "utf8")).repos)).toEqual(["a", "b"]);
    expect(setRepoRunImage(own("a"), null)).toEqual({ image: null, changed: true });
    expect(Object.keys(readRunImages())).toEqual(["b"]);
  });

  it("records the base once, keeps it while the image is the same, and drops it when the image changes", () => {
    setRepoRunImage(own("r1"), REF);
    const at = new Date("2026-12-01T10:00:00.000Z");
    expect(recordRepoImageBase("r1", REF, "1.2.0", at)).toBe(true);
    expect(recordRepoImageBase("r1", REF, "1.2.0", at)).toBe(false);
    expect(readRunImages().r1?.base).toEqual({ version: "1.2.0", at: at.toISOString() });
    expect(setRepoRunImage(own("r1"), REF)).toMatchObject({ changed: false });
    expect(readRunImages().r1?.base?.version).toBe("1.2.0");
    setRepoRunImage(own("r1"), REF2);
    expect(readRunImages().r1).toEqual({ image: REF2 });
    // a base found for an image that is no longer named is ignored
    expect(recordRepoImageBase("r1", REF, "1.2.0")).toBe(false);
    expect(recordRepoImageBase("nobody", REF, "1.2.0")).toBe(false);
  });

  it("leaves the old data when the file is replaced by a broken one", () => {
    setRepoRunImage(own("r1"), REF);
    writeFileSync(runImagesPath(), "{ not json");
    expect(() => readRunImages()).toThrow();
    expect(() => setRepoRunImage(own("r2"), REF)).toThrow();
    expect(readFileSync(runImagesPath(), "utf8")).toBe("{ not json");
  });
});

describe("the repository of a run", () => {
  it("follows repo_id, and is undefined without a file, without a repository or for another one", () => {
    expect(repoRunImageFor({ repo_id: "r1" })).toBeUndefined();
    setRepoRunImage(own("r1"), REF);
    expect(repoRunImageFor({ repo_id: "r1" })).toEqual({ id: "r1", image: REF });
    expect(repoRunImageFor({ repo_id: "r2" })).toBeUndefined();
    expect(repoRunImageFor({})).toBeUndefined();
    expect(repoRunImageFor(undefined)).toBeUndefined();
  });

  it("is an error that names the file when it cannot be read", () => {
    setRepoRunImage(own("r1"), REF);
    writeFileSync(runImagesPath(), "{ not json");
    expect(repoRunImageFor({ repo_id: "r1" })).toEqual({ error: expect.stringContaining("run-images.json") });
  });

  it("uses any record of a GitHub repository, replaces the others at a save, and is an error when old records name different images", () => {
    const a = addRepo(randomUUID(), { url: "acme/app", method: "none" }, { ownerOk: () => true });
    const file = JSON.parse(readFileSync(reposPath(), "utf8")) as { repos: { id: string; owner: string; url: string }[] };
    const b = { ...file.repos[0]!, id: randomUUID(), owner: randomUUID() };
    writeFileSync(reposPath(), JSON.stringify({ ...file, repos: [...file.repos, b] }));
    const all = idsOfRecord(a);
    expect(all).toHaveLength(2);
    setRepoRunImage({ id: b.id, all }, REF);
    expect(repoRunImageFor({ github_repo: "acme/app" })).toEqual({ id: b.id, image: REF });
    expect(repoRunImageFor({ github_repo: "https://github.com/Acme/App.git" })).toMatchObject({ image: REF });
    expect(repoRunImageOf(a)).toMatchObject({ id: b.id, image: REF });
    // a save through the other record replaces the first one
    setRepoRunImage({ id: a.id, all }, REF2);
    expect(Object.keys(readRunImages())).toEqual([a.id]);
    // two records that name different images: a run of the repository fails closed
    writeFileSync(runImagesPath(), JSON.stringify({ version: 1, repos: { [a.id]: { image: REF }, [b.id]: { image: REF2 } } }));
    expect(repoRunImageFor({ github_repo: "acme/app" })).toEqual({ error: expect.stringContaining("different run images") });
  });

  it("uses the record of a local name", () => {
    const dir = join(home, "..", `run-images-local-${randomUUID()}`);
    mkdirSync(dir);
    try {
      execFileSync("git", ["init", "-q", "-b", "main", dir]);
      writeFileSync(join(dir, "a.txt"), "x");
      const rec = addRepo(randomUUID(), { url: dir, method: "local" }, { ownerOk: () => true });
      const name = localRepoName(getRepo(rec.id)!);
      expect(repoRunImageFor({ github_repo: name })).toBeUndefined();
      setRepoRunImage({ id: rec.id, all: idsOfRecord(rec) }, REF);
      expect(repoRunImageFor({ github_repo: name })).toEqual({ id: rec.id, image: REF });
      expect(repoRunImageFor({ github_repo: "local:nothing-00000000" })).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("runImageView", () => {
  const on = { allowed_images: [REF], runs: "on" as const };

  it("says no image for a repository without one", () => {
    expect(runImageView(undefined, on, "1.3.0")).toEqual({ image: null, allowed: false, base: null, foundry: "1.3.0", containers: "on" });
  });

  it("says whether the list allows the image", () => {
    expect(runImageView({ image: REF }, on, "1.3.0").allowed).toBe(true);
    expect(runImageView({ image: REF2 }, on, "1.3.0").allowed).toBe(false);
    expect(runImageView({ image: REF }, { ...on, runs: "off" }, undefined)).toMatchObject({ containers: "off", foundry: null });
  });

  it("works out the verdict when it is read, so it follows a Foundry update", () => {
    const entry = { image: REF, base: { version: "1.2.0", at: "2026-12-01T10:00:00.000Z" } };
    expect(runImageView(entry, on, "1.3.0").base).toEqual({ version: "1.2.0", at: entry.base.at, verdict: "older" });
    expect(runImageView(entry, on, "1.2.0").base?.verdict).toBe("same");
    expect(runImageView(entry, on, "1.1.0").base?.verdict).toBe("newer");
    expect(runImageView(entry, on, undefined).base?.verdict).toBe("unknown");
  });
});
