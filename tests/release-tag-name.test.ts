import { describe, expect, it } from "vitest";
import { checkRepoSettings, RepoSettingsSchema } from "../src/auth/repo-settings.js";
import { DEFAULT_RELEASE_TAG, dayIn, nextTagName, RELEASE_TAG_NAME, releaseTagMatcher, releaseTagPrefix, releaseTagProblem, tagCandidate } from "../src/release/tag-name.js";
import { TAG_NAME } from "../src/repos/local-branch.js";

const day = "2026-12-02";
const first = `release-${day}`;
const next = (existing: string[], pattern?: string) => nextTagName({ pattern, day, existing: Object.freeze(existing) });

describe("release tag names", () => {
  it("gives release-<day>, then -2 and -3 on the same day", () => {
    expect(next([])).toBe(first);
    expect(next([first])).toBe(`${first}-2`);
    expect(next([first, `${first}-2`])).toBe(`${first}-3`);
  });

  it("takes the first free name and ignores other days", () => {
    expect(next([first, `${first}-2`, `${first}-4`])).toBe(`${first}-3`);
    expect(next([`${first}-2`, "release-2026-12-01"])).toBe(first);
  });

  it("counts {n} from 1 and numbers a pattern without a placeholder", () => {
    expect(next([], "build-{date}.{n}")).toBe(`build-${day}.1`);
    expect(next([`build-${day}.1`], "build-{date}.{n}")).toBe(`build-${day}.2`);
    expect(next([], "stable")).toBe("stable");
    expect(next(["stable"], "stable")).toBe("stable-2");
  });

  it("has no ceiling on the number", () => {
    const taken = Array.from({ length: 10_500 }, (_, i) => tagCandidate("stable", day, i + 1));
    expect(next(taken, "stable")).toBe("stable-10501");
  });

  it("never starts the default name with v", () => {
    for (const n of [1, 2, 10_000]) expect(tagCandidate(DEFAULT_RELEASE_TAG, day, n).startsWith("v")).toBe(false);
  });

  it("refuses patterns that make a version name or no usable tag", () => {
    const bad = ["v{date}.{n}.0", "v1.2.{n}", "v{n}.0.0", "a/b-{date}", "x..{date}", "{date}.lock", "{date}.", "-{date}", "{foo}", "{n}{n}", "{date}{date}", "", "a".repeat(61), "a\nb", 5];
    for (const p of bad) expect(releaseTagProblem(p), String(p)).toBeTypeOf("string");
    for (const p of [DEFAULT_RELEASE_TAG, "rel_{date}_{n}", "v{date}", "{date}"]) expect(releaseTagProblem(p), p).toBeUndefined();
  });

  it("treats a tag below a candidate as taken: stable/old blocks stable", () => {
    expect(next(["stable/old"], "stable")).toBe("stable-2");
    expect(next(["stable/old/deep"], "stable")).toBe("stable-2");
    expect(next(["stable-2/x"], "stable")).toBe("stable");
    expect(next(["release-2026-12-02/x"], DEFAULT_RELEASE_TAG)).toBe(`${first}-2`);
  });

  it("refuses the name HEAD, which git does not allow for a tag", () => {
    expect(releaseTagProblem("HEAD")).toBeTypeOf("string");
    expect(() => next([], "HEAD")).toThrow("release_tag");
    expect(next([], "HEAD-{n}")).toBe("HEAD-1");
  });

  it("refuses a bad day or pattern", () => {
    expect(() => nextTagName({ day: "2026-1-2", existing: [] })).toThrow("YYYY-MM-DD");
    expect(() => next([], "v1.2.{n}")).toThrow("release_tag");
  });

  it("works out the day in the time zone", () => {
    const now = new Date("2026-12-02T23:30:00Z");
    expect(dayIn("UTC", now)).toBe("2026-12-02");
    expect(dayIn("Asia/Tokyo", now)).toBe("2026-12-03");
    expect(() => dayIn("Nowhere/Zone", now)).toThrow(RangeError);
  });

  it("matches the names a pattern makes, and no others", () => {
    const m = releaseTagMatcher(DEFAULT_RELEASE_TAG);
    for (const ok of [first, `${first}-2`]) expect(m.test(ok), ok).toBe(true);
    for (const no of [`${first}-x`, `x${first}`, `${first}-0`, "release-today"]) expect(m.test(no), no).toBe(false);
    const n = releaseTagMatcher("rel.{date}.{n}");
    expect(n.test(`rel.${day}.4`)).toBe(true);
    expect(n.test(`relx${day}.4`)).toBe(false);
    expect(n.test(`rel.${day}.4-2`)).toBe(false);
    expect(releaseTagPrefix(DEFAULT_RELEASE_TAG)).toBe("release-");
    expect(releaseTagPrefix("{date}-x")).toBe("");
    expect(releaseTagPrefix("stable")).toBe("stable");
  });

  it("allows only names the local release accepts", () => {
    expect(RELEASE_TAG_NAME.source).toBe(TAG_NAME.source);
  });
});

describe("release_tag setting", () => {
  it("is trimmed, and an empty value clears it", () => {
    expect(checkRepoSettings({ release_tag: " build-{date}.{n} " })).toEqual({ release_tag: "build-{date}.{n}" });
    for (const v of ["", "  ", null, undefined]) expect(checkRepoSettings({ release_tag: v })).toEqual({});
  });

  it("refuses a bad pattern with bad-settings", () => {
    for (const v of [5, "v{date}.{n}.0", "v1.2.{n}", "a/b-{date}", "x..{date}", "{date}.lock", "{foo}", "{n}{n}", "HEAD"]) {
      expect(() => checkRepoSettings({ release_tag: v }), String(v)).toThrow(expect.objectContaining({ code: "bad-settings", message: expect.stringMatching(/^release_tag /) }));
    }
  });

  it("is checked in the stored form too", () => {
    expect(RepoSettingsSchema.safeParse({ release_tag: "r-{date}" }).success).toBe(true);
    expect(RepoSettingsSchema.safeParse({ release_tag: "v1.2.{n}" }).success).toBe(false);
  });
});
