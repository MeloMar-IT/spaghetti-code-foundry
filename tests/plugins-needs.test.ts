// What a plugin declares it needs (#1771): the reader of `export const needs` and the registry of declared hosts. Unit tests.
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_NEED_HOSTS, disposePluginHosts, pluginHostLookup, readPluginNeeds, resetPluginHosts, supplyPluginHosts, type PluginNeeds,
} from "../src/plugins/needs.js";

const MARKER = "marker-option-value-1";
const ok = (raw: unknown, options: Record<string, unknown> = {}): PluginNeeds | undefined => {
  const r = readPluginNeeds(raw, options);
  if ("problem" in r) throw new Error(`unexpected problem: ${r.problem}`);
  return r.needs;
};
const problem = (raw: unknown, options: Record<string, unknown> = {}): string => {
  const r = readPluginNeeds(raw, options);
  if (!("problem" in r)) throw new Error("expected a problem");
  return r.problem;
};

describe("readPluginNeeds", () => {
  it("says nothing was declared for undefined", () => {
    expect(ok(undefined)).toBeUndefined();
  });

  it("resolves fixed and { option } entries, a host with a port and an https address", () => {
    const needs = ok(
      { settings: ["site", "tok", "other"], secrets: ["fixed-token", { option: "tok" }], hosts: ["API.Example.invalid:8443", { option: "site" }] },
      { site: "https://jira.example.invalid", tok: "named-token" },
    );
    expect(needs).toEqual({ settings: ["site", "tok", "other"], secrets: ["fixed-token", "named-token"], hosts: ["api.example.invalid:8443", "jira.example.invalid"] });
    expect(ok({ hosts: [{ option: "site" }] }, { site: "https://x.example.invalid:8443" })!.hosts).toEqual(["x.example.invalid:8443"]);
    expect(ok({ hosts: [{ option: "site" }] }, { site: "https://x.example.invalid:443" })!.hosts).toEqual(["x.example.invalid"]);
  });

  it("leaves `settings` undefined when it is not declared, and defaults the other lists to empty", () => {
    expect(ok({})).toEqual({ secrets: [], hosts: [] });
  });

  it("gives no entry for an { option } whose option is missing", () => {
    expect(ok({ secrets: [{ option: "tok" }], hosts: [{ option: "site" }] })).toEqual({ secrets: [], hosts: [] });
  });

  it("removes repeats", () => {
    expect(ok({ settings: ["a", "a"], secrets: ["t", "t"], hosts: ["x.example.invalid", "X.example.invalid"] })).toEqual({ settings: ["a"], secrets: ["t"], hosts: ["x.example.invalid"] });
  });

  it("refuses a shape that is not valid", () => {
    const bad: unknown[] = [
      "x", [], { surprise: [] }, { settings: "a" }, { secrets: {} }, { hosts: "x.example.invalid" },
      { settings: ["bad key"] }, { settings: [5] },
      { secrets: [{ option: "a", extra: 1 }] }, { secrets: [{}] }, { secrets: [5] }, { secrets: [{ option: "a b" }] },
      { settings: ["a"], secrets: [{ option: "b" }] }, // an option that settings does not list
      { secrets: ["repo:x"] }, { secrets: [""] },
      { hosts: ["*.example.invalid"] }, { hosts: ["localhost"] }, { hosts: ["10.0.0.1"] }, { hosts: ["127.0.0.1:80"] },
      { hosts: ["::1"] }, { hosts: ["[::1]:443"] }, { hosts: ["bad host"] }, { hosts: ["x.example.invalid:99999"] }, { hosts: [7] },
    ];
    for (const raw of bad) expect(problem(raw), JSON.stringify(raw)).toBeTruthy();
  });

  it("refuses an { option } host that is not an https address, a private address or a bad option", () => {
    for (const v of ["http://x.example.invalid", "x.example.invalid", 5, "https://localhost", "https://10.0.0.1", "https://[::1]"]) {
      expect(problem({ hosts: [{ option: "site" }] }, { site: v }), String(v)).toBeTruthy();
    }
    expect(problem({ secrets: [{ option: "tok" }] }, { tok: 5 })).toBe("needs.secrets: tok must be the name of a stored token");
    expect(problem({ secrets: [{ option: "tok" }] }, { tok: "repo:x" })).toBe("needs.secrets: tok must be the name of a stored token");
  });

  it("skips an { option } host that is a plain-http address of this computer, and refuses the others (#1941)", () => {
    for (const v of ["http://localhost:8080", "http://127.0.0.1/x", "http://[::1]:3000"]) {
      expect(ok({ hosts: [{ option: "url" }] }, { url: v }), v).toEqual({ secrets: [], hosts: [] });
    }
    for (const v of ["https://localhost", "http://x.example.invalid", "http://10.0.0.1"]) {
      expect(problem({ hosts: [{ option: "url" }] }, { url: v }), v).toBeTruthy();
    }
    for (const h of ["localhost", "127.0.0.1:80"]) expect(problem({ hosts: [h] }), h).toBeTruthy();
    expect(ok({ hosts: ["a.example.invalid", { option: "url" }] }, { url: "http://localhost" })!.hosts).toEqual(["a.example.invalid"]);
  });

  it("enforces the limits", () => {
    const hosts = Array.from({ length: MAX_NEED_HOSTS + 1 }, (_, i) => `h${i}.example.invalid`);
    expect(problem({ hosts })).toContain("at most");
    expect(problem({ secrets: Array.from({ length: 11 }, (_, i) => `t${i}`) })).toContain("at most");
    expect(problem({ settings: Array.from({ length: 51 }, (_, i) => `s${i}`) })).toContain("at most");
    expect(ok({ hosts: hosts.slice(0, MAX_NEED_HOSTS) })!.hosts).toHaveLength(MAX_NEED_HOSTS);
  });

  it("never puts an option value into a problem", () => {
    const cases: [unknown, Record<string, unknown>][] = [
      [{ hosts: [{ option: "site" }] }, { site: `http://${MARKER}.example.invalid` }],
      [{ hosts: [{ option: "site" }] }, { site: `https://10.0.0.1/${MARKER}` }],
      [{ secrets: [{ option: "tok" }] }, { tok: `repo:${MARKER}` }],
      [{ secrets: [{ option: "tok" }] }, { tok: ` ${MARKER}` }],
    ];
    for (const [raw, options] of cases) expect(problem(raw, options)).not.toContain(MARKER);
  });
});

describe("the registry of declared hosts", () => {
  afterEach(() => resetPluginHosts());

  it("supplies, looks up and disposes per owner", () => {
    expect(pluginHostLookup("a.mjs")).toEqual({ kind: "missing" });
    supplyPluginHosts("o1", "a.mjs", ["a.example.invalid"]);
    supplyPluginHosts("o1", "empty.mjs", []);
    expect(pluginHostLookup("a.mjs")).toEqual({ kind: "ok", hosts: ["a.example.invalid"] });
    expect(pluginHostLookup("empty.mjs")).toEqual({ kind: "ok", hosts: [] });
    disposePluginHosts("o2");
    expect(pluginHostLookup("a.mjs").kind).toBe("ok");
    disposePluginHosts("o1");
    expect(pluginHostLookup("a.mjs")).toEqual({ kind: "missing" });
  });

  it("marks a label two owners hold as shared, and clears it when one is disposed", () => {
    supplyPluginHosts("o1", "a.mjs", ["one.example.invalid"]);
    supplyPluginHosts("o2", "a.mjs", ["two.example.invalid"]);
    expect(pluginHostLookup("a.mjs")).toEqual({ kind: "shared" });
    disposePluginHosts("o2");
    expect(pluginHostLookup("a.mjs")).toEqual({ kind: "ok", hosts: ["one.example.invalid"] });
  });

  it("does not let a caller change what is recorded", () => {
    const list = ["a.example.invalid"];
    supplyPluginHosts("o1", "a.mjs", list);
    list.push("late.example.invalid");
    expect(pluginHostLookup("a.mjs")).toEqual({ kind: "ok", hosts: ["a.example.invalid"] });
  });
});
