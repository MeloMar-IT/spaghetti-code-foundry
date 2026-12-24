import { describe, expect, it, vi } from "vitest";
import { CampaignInputError, CampaignSchema, checkRepoName, checkSearch, checkText, checkTitle, dryRunTargets, parseCampaignBody, parseStartBody, repoNameOf, STATE_RE, selectByNames, selectBySearch, summaryOf, type RepoLike } from "../src/campaigns/model.js";

const gh = (id: string, name: string): RepoLike => ({ id, url: `https://github.com/${name}`, method: "github-token" });
const local = (id: string, folder: string): RepoLike => ({ id, url: `/work/${folder}`, method: "local" });

/** The error a call throws, or undefined. The assertions are written in each test. */
const thrown = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return undefined;
};

/** The message of the error a call throws ("" when it throws none). */
const messageOf = (fn: () => unknown): string => (thrown(fn) as Error | undefined)?.message ?? "";

describe("checkTitle", () => {
  it("accepts 1 and 200 characters and trims", () => {
    expect(checkTitle("a")).toBe("a");
    expect(checkTitle("x".repeat(200))).toHaveLength(200);
    expect(checkTitle("  Bump Node  ")).toBe("Bump Node");
  });
  it("refuses empty, long, non-text and control characters", () => {
    for (const v of ["", "   ", "x".repeat(201), 5, undefined, "a\u0007b", "a\nb"]) {
      expect(thrown(() => checkTitle(v))).toBeInstanceOf(CampaignInputError);
    }
  });
  it("refuses a line break or tab at either end, before trimming", () => {
    for (const v of ["\nTitle\t", "\tTitle", "Title\n", " \nTitle"]) {
      expect(thrown(() => checkTitle(v))).toBeInstanceOf(CampaignInputError);
    }
  });
  it("counts code points, not UTF-16 units", () => {
    expect(checkTitle("😀".repeat(200))).toHaveLength(400);
    expect(thrown(() => checkTitle("😀".repeat(201)))).toBeInstanceOf(CampaignInputError);
  });
});

describe("checkText", () => {
  it("accepts 20,000 characters", () => {
    expect(checkText("x".repeat(20_000))).toHaveLength(20_000);
  });
  it("refuses 20,001 characters", () => {
    expect(thrown(() => checkText("x".repeat(20_001)))).toBeInstanceOf(CampaignInputError);
  });
  it("refuses every control character, line breaks and tabs too", () => {
    for (const v of ["\u0000", "\u009b", "a\nb", "a\tb", "a\r\nb", "\nX", "X\t", ""]) {
      expect(thrown(() => checkText(v))).toBeInstanceOf(CampaignInputError);
    }
  });
});

describe("checkSearch", () => {
  it("trims a query", () => {
    expect(checkSearch(" App ")).toBe("App");
  });
  it("refuses a blank query", () => {
    expect(thrown(() => checkSearch("  "))).toBeInstanceOf(CampaignInputError);
  });
  it("refuses a 101-character query", () => {
    expect(thrown(() => checkSearch("x".repeat(101)))).toBeInstanceOf(CampaignInputError);
  });
  it("refuses a tab or line break at the end of a query", () => {
    expect(thrown(() => checkSearch("app\t"))).toBeInstanceOf(CampaignInputError);
  });
});

describe("checkRepoName", () => {
  it("accepts GitHub and local names", () => {
    expect(checkRepoName("acme/app")).toBe("acme/app");
    expect(checkRepoName("local:app-1a2b3c4d")).toBe("local:app-1a2b3c4d");
  });
  it("refuses anything else with the name message", () => {
    for (const v of ["acme", "../x", "a/b/c", "acme/app\u0000", `a/${"b".repeat(200)}`, 7, null]) {
      expect(messageOf(() => checkRepoName(v))).toMatch(/not a repository name/);
    }
  });
});

describe("selectByNames", () => {
  const known = new Map([["acme/app", gh("id-1", "Acme/App")]]);
  const find = (n: string) => known.get(n.toLowerCase());
  it("returns canonical names and ids and drops duplicates", () => {
    expect(selectByNames(["acme/app", "ACME/App"], find)).toEqual([{ name: "acme/app", repoId: "id-1" }]);
  });
  it("answers an unknown name the same way when the lookup finds nothing", () => {
    expect(messageOf(() => selectByNames(["x/y"], () => undefined))).toBe("no such repository: x/y");
  });
  it("answers an unknown name the same way when the lookup refuses it", () => {
    expect(messageOf(() => selectByNames(["x/y"], find))).toBe("no such repository: x/y");
  });
  it("treats a record without a supported name as unknown", () => {
    const far: RepoLike = { id: "f", url: "https://git.example.com/acme/app.git", method: "https-token" };
    expect(messageOf(() => selectByNames(["acme/app"], () => far))).toBe("no such repository: acme/app");
  });
  it("refuses an empty list, a non-list and 201 names before any lookup", () => {
    const spy = vi.fn(find);
    expect(thrown(() => selectByNames([], spy))).toBeInstanceOf(CampaignInputError);
    expect(thrown(() => selectByNames("acme/app", spy))).toBeInstanceOf(CampaignInputError);
    expect(thrown(() => selectByNames(Array.from({ length: 201 }, (_, i) => `a/b${i}`), spy))).toBeInstanceOf(CampaignInputError);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("selectBySearch", () => {
  const mine = [gh("1", "acme/app"), gh("2", "acme/site"), local("3", "my-app"), { id: "4", url: "https://git.example.com/acme/app.git", method: "https-token" }];
  it("matches part of a name in any case and skips other hosts", () => {
    const got = selectBySearch("APP", mine);
    expect(got.map((r) => r.repoId)).toEqual(["1", "3"]);
    expect(got[1]!.name.startsWith("local:my-app-")).toBe(true);
  });
  it("uses only the given list", () => {
    expect(selectBySearch("site", mine).map((r) => r.repoId)).toEqual(["2"]);
  });
  it("refuses a query with no match", () => {
    expect(messageOf(() => selectBySearch("zzz", mine))).toMatch(/no repository of yours matches/);
  });
  it("refuses a blank query", () => {
    expect(thrown(() => selectBySearch("  ", mine))).toBeInstanceOf(CampaignInputError);
  });
  it("refuses a 101-character query", () => {
    expect(thrown(() => selectBySearch("x".repeat(101), mine))).toBeInstanceOf(CampaignInputError);
  });
  it("refuses more than 200 matches", () => {
    const many = Array.from({ length: 201 }, (_, i) => gh(String(i), `acme/app${i}`));
    expect(messageOf(() => selectBySearch("app", many))).toMatch(/at most 200/);
  });
});

describe("repoNameOf", () => {
  it("is undefined for another host", () => {
    expect(repoNameOf({ id: "1", url: "https://git.example.com/a/b.git", method: "https-token" })).toBeUndefined();
  });
});

describe("parseCampaignBody", () => {
  const ok = { title: "T", text: "X", repos: ["a/b"] };
  it("parses a valid create", () => {
    expect(parseCampaignBody(ok, "create")).toEqual({ title: "T", text: "X", pick: { repos: ["a/b"] } });
  });
  it("takes a workspace on create", () => {
    expect(parseCampaignBody({ ...ok, workspace: "team-a" }, "create").workspace).toBe("team-a");
  });
  it("refuses a create without a title", () => {
    expect(messageOf(() => parseCampaignBody({ text: "X", repos: [] }, "create"))).toMatch(/title/);
  });
  it("refuses a create without text", () => {
    expect(messageOf(() => parseCampaignBody({ title: "T", repos: [] }, "create"))).toMatch(/text/);
  });
  it("refuses a create without repositories", () => {
    expect(messageOf(() => parseCampaignBody({ title: "T", text: "X" }, "create"))).toMatch(/repositories/);
  });
  it("refuses repos and search together", () => {
    expect(messageOf(() => parseCampaignBody({ ...ok, search: "a" }, "create"))).toMatch(/not both/);
  });
  it("refuses an unknown field", () => {
    expect(messageOf(() => parseCampaignBody({ ...ok, state: "started" }, "create"))).toMatch(/unknown field/);
  });
  it("refuses a bad workspace id", () => {
    expect(thrown(() => parseCampaignBody({ ...ok, workspace: "Bad Id" }, "create"))).toBeInstanceOf(CampaignInputError);
  });
  it("refuses an edit with nothing to change", () => {
    expect(thrown(() => parseCampaignBody({}, "edit"))).toBeInstanceOf(CampaignInputError);
  });
  it("refuses a workspace on edit", () => {
    expect(messageOf(() => parseCampaignBody({ workspace: "team-a" }, "edit"))).toMatch(/unknown field/);
  });
  it("parses a title-only edit", () => {
    expect(parseCampaignBody({ title: "N" }, "edit")).toEqual({ title: "N" });
  });
});

describe("parseStartBody", () => {
  it("takes no body, or a dryRun from 1 to 5", () => {
    expect(parseStartBody({})).toEqual({});
    expect(parseStartBody({ dryRun: 1 })).toEqual({ dryRun: 1 });
    expect(parseStartBody({ dryRun: 5 })).toEqual({ dryRun: 5 });
  });
  it("refuses 0, 6, a fraction, a string, null and an unknown field", () => {
    for (const body of [{ dryRun: 0 }, { dryRun: 6 }, { dryRun: 1.5 }, { dryRun: "2" }, { dryRun: null }, { count: 2 }]) {
      expect(thrown(() => parseStartBody(body))).toBeInstanceOf(CampaignInputError);
    }
    expect(messageOf(() => parseStartBody({ count: 2 }))).toMatch(/unknown field: count/);
  });
});

describe("the stored campaign", () => {
  const base = {
    version: 1, id: "33333333-3333-4333-8333-333333333333", title: "T", text: "X", owner: "o", workspace: "default",
    created: "2026-01-01T00:00:00.000Z", state: "draft", repos: [{ name: "a/b", repoId: "r1" }],
  };
  it("reads a file saved before a start, without the new fields", () => {
    expect(CampaignSchema.safeParse(base).success).toBe(true);
  });
  it("reads a started campaign and its filed repositories", () => {
    const started = { ...base, state: "dry_run", dryRun: 2, started: "2026-01-02T00:00:00.000Z", repos: [{ name: "a/b", repoId: "r1", filing: "filed", issue: 7, url: "https://github.com/a/b/issues/7" }] };
    expect(CampaignSchema.safeParse(started).success).toBe(true);
    expect(STATE_RE.test("dry_run")).toBe(true);
  });
  it("refuses a bad dryRun, filing or state", () => {
    expect(CampaignSchema.safeParse({ ...base, dryRun: 6 }).success).toBe(false);
    expect(CampaignSchema.safeParse({ ...base, repos: [{ name: "a/b", repoId: "r1", filing: "maybe" }] }).success).toBe(false);
    expect(CampaignSchema.safeParse({ ...base, state: "Dry Run" }).success).toBe(false);
  });
  it("takes the first dryRun repositories as the targets", () => {
    const c = CampaignSchema.parse({ ...base, dryRun: 2, repos: ["a", "b", "c"].map((n) => ({ name: `x/${n}`, repoId: n })) });
    expect(dryRunTargets(c).map((r) => r.repoId)).toEqual(["a", "b"]);
    expect(dryRunTargets({ ...c, dryRun: undefined })).toEqual([]);
  });
});

describe("the note of a repository (#1765)", () => {
  const base = { version: 1, id: "11111111-1111-4111-8111-111111111111", title: "t", text: "x", owner: "o", workspace: "default", created: "2026-01-01T00:00:00.000Z", state: "running" };
  const withNote = (note: unknown) => ({ ...base, repos: [{ name: "a/b", repoId: "r1", note }] });
  const at = "2026-01-02T00:00:00.000Z";
  it("accepts a note, and a file without one", () => {
    expect(CampaignSchema.safeParse(withNote({ text: "learned", at })).success).toBe(true);
    expect(CampaignSchema.safeParse({ ...base, repos: [{ name: "a/b", repoId: "r1" }] }).success).toBe(true);
  });
  it("refuses an unknown key in a note and a text of 3,001 units", () => {
    expect(CampaignSchema.safeParse(withNote({ text: "learned", at, extra: 1 })).success).toBe(false);
    expect(CampaignSchema.safeParse(withNote({ text: "x".repeat(3001), at })).success).toBe(false);
    expect(CampaignSchema.safeParse(withNote({ text: "x".repeat(3000), at })).success).toBe(true);
  });
  it("leaves the notes out of the summary", () => {
    const c = CampaignSchema.parse(withNote({ text: "learned", at }));
    expect(summaryOf(c).repos[0]).toEqual({ name: "a/b", repoId: "r1" });
  });
});
