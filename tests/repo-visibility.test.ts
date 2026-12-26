import { describe, expect, it } from "vitest";
import { repoVisibility } from "../src/github.js";

// repoVisibility: only a confirmed `private: true` is private; every doubt is "unknown". No GitHub, no process: `run` is a stand-in for gh.

type Run = NonNullable<Parameters<typeof repoVisibility>[1]>["run"];
const answers = (text: string): { run: Run; calls: string[][]; timeouts: (number | undefined)[] } => {
  const calls: string[][] = [];
  const timeouts: (number | undefined)[] = [];
  return { calls, timeouts, run: async (args, _env, timeoutMs) => { calls.push(args); timeouts.push(timeoutMs); return text; } };
};

describe("repoVisibility", () => {
  it("reads a private and a public repository, with a time limit on the call", async () => {
    const priv = answers('{"private":true}');
    expect(await repoVisibility("acme/shop", { run: priv.run })).toBe("private");
    expect(priv.calls).toEqual([["api", "repos/acme/shop"]]);
    expect(priv.timeouts[0]).toBeGreaterThan(0);
    expect(await repoVisibility("acme/shop", { run: answers('{"private":false}').run })).toBe("public");
  });

  it("is unknown for a failed call, a time-out and every answer that is not a boolean `private`", async () => {
    expect(await repoVisibility("acme/shop", { run: async () => { throw new Error("HTTP 404"); } })).toBe("unknown");
    for (const text of ["", "not json", "[]", "null", "{}", '{"private":"true"}', '{"private":1}', '{"visibility":"private"}']) {
      expect(await repoVisibility("acme/shop", { run: answers(text).run }), text).toBe("unknown");
    }
  });

  it("makes no call for a name that is not a repository", async () => {
    const spy = answers('{"private":true}');
    for (const name of ["", "acme", "acme/shop/extra", "acme/shop --flag", "../x", "owner/repo", "a b/c"]) {
      expect(await repoVisibility(name, { run: spy.run }), name).toBe("unknown");
    }
    expect(spy.calls).toEqual([]);
  });
});
