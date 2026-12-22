// The environments of a repository (#1812): the checks and the environments.json store. Unit tests.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditPath } from "../src/auth/audit.js";
import { RepoError } from "../src/auth/repo-url.js";
import {
  checkEnvironments, checkEnvironmentsInput, EnvironmentsAuditPending, environmentsDetail, environmentsOf, environmentsPath, environmentsPendingPath,
  readEnvironmentsFile, setRepoEnvironments,
} from "../src/environments/config.js";

const env = (name: string, more: Record<string, unknown> = {}) => ({ name, github_environment: name, ...more });
const messageOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(RepoError);
    return (e as Error).message;
  }
  return "no error";
};

let home: string;
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), "environments-")));
  process.env.FACTORY_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

describe("checkEnvironments", () => {
  const full = [
    env("staging", { workflow: "deploy.yml", watch_minutes: 30, smoke: { paths: ["/", "/health"], workflow: "smoke.yaml" } }),
    env("prod", { production: true, github_environment: "Production (EU)" }),
  ];

  it("accepts a full list, and the same list as YAML or JSON text", () => {
    expect(checkEnvironments(full)).toEqual(full);
    expect(checkEnvironments(JSON.stringify(full))).toEqual(full);
    expect(checkEnvironments("- name: a\n  github_environment: b\n  watch_minutes: 5")).toEqual([{ name: "a", github_environment: "b", watch_minutes: 5 }]);
  });

  it.each([[null], [undefined], [[]], [""], ["   "], ["~"], ["[]"]])("clears the list for %j", (v) => {
    expect(checkEnvironments(v)).toBeNull();
  });

  const many = Array.from({ length: 11 }, (_, i) => env(`e${i}`));
  it.each<[string, unknown, RegExp]>([
    ["11 entries", many, /^environments: at most 10 environments/],
    ["a bad name", [env("Staging!")], /^environments\.0\.name:/],
    ["a long name", [env("a".repeat(41))], /^environments\.0\.name:/],
    ["a repeated name", [env("staging"), env("Staging")], /^environments\.1\.name:/],
    ["two production", [env("a", { production: true }), env("b", { production: true })], /^environments\.1\.production:/],
    ["a workflow in a folder", [env("a", { workflow: "../x.yml" })], /^environments\.0\.workflow:/],
    ["a workflow that is no yaml", [env("a", { workflow: "deploy.sh" })], /^environments\.0\.workflow:/],
    ["an unknown key", [env("a", { foo: 1 })], /^environments\.0: /],
    ["0 minutes", [env("a", { watch_minutes: 0 })], /^environments\.0\.watch_minutes:/],
    ["1441 minutes", [env("a", { watch_minutes: 1441 })], /^environments\.0\.watch_minutes:/],
    ["1.5 minutes", [env("a", { watch_minutes: 1.5 })], /^environments\.0\.watch_minutes:/],
    ["no github_environment", [{ name: "a" }], /^environments\.0\.github_environment:/],
    ["a space at the start", [env("a", { github_environment: " prod" })], /^environments\.0\.github_environment:/],
    ["no smoke paths", [env("a", { smoke: { paths: [] } })], /^environments\.0\.smoke\.paths:/],
    ["21 smoke paths", [env("a", { smoke: { paths: Array.from({ length: 21 }, (_, i) => `/p${i}`) } })], /^environments\.0\.smoke\.paths:/],
    ["a smoke path without /", [env("a", { smoke: { paths: ["health"] } })], /^environments\.0\.smoke\.paths\.0:/],
    ["a smoke workflow in a folder", [env("a", { smoke: { paths: ["/"], workflow: "a/b.yml" } })], /^environments\.0\.smoke\.workflow:/],
    ["an unknown key in smoke", [env("a", { smoke: { paths: ["/"], x: 1 } })], /^environments\.0\.smoke: /],
    ["YAML that does not parse", "- name: [a", /^environments: not valid YAML or JSON: /],
    ["a number", 5, /^environments: /],
    ["an object", { name: "a" }, /^environments: /],
    ["a YAML map as text", "name: a", /^environments: /],
    ["too much text", "a".repeat(50_001), /^environments: /],
  ])("refuses %s with the field path", (_what, value, re) => {
    expect(messageOf(() => checkEnvironments(value))).toMatch(re);
  });

  it("joins several problems with a semicolon", () => {
    expect(messageOf(() => checkEnvironments([env("A!"), env("b", { watch_minutes: 0 })]))).toMatch(/^environments\.0\.name: .*; environments\.1\.watch_minutes: /);
  });
});

describe("checkEnvironmentsInput", () => {
  it("takes { environments } only", () => {
    expect(checkEnvironmentsInput({ environments: [env("a")] })).toEqual([env("a")]);
    expect(checkEnvironmentsInput({ environments: null })).toBeNull();
  });
  it.each([[{}], [{ environments: [], x: 1 }], [[]], ["text"], [null]])("refuses %j", (body) => {
    expect(messageOf(() => checkEnvironmentsInput(body))).toMatch(/^environments: /);
  });
});

describe("environmentsDetail", () => {
  it("names the environments, or none", () => {
    expect(environmentsDetail([])).toBe("environments: none");
    expect(environmentsDetail([{ name: "a", github_environment: "a" }, { name: "b", github_environment: "b" }])).toBe("environments: a, b");
  });
});

describe("the store", () => {
  const list = [{ name: "staging", github_environment: "staging" }];
  const BY = randomUUID();
  const save = (id: string, value: typeof list | null, all: string[] = [id]) => setRepoEnvironments({ id, all }, value, BY);
  const auditLines = (): string[] =>
    existsSync(auditPath())
      ? readFileSync(auditPath(), "utf8").split("\n").filter((l) => l.includes('"repo-change"') && l.includes("environments: "))
      : [];

  it("clearing with no file changes nothing and makes no file", () => {
    expect(save("r1", null)).toEqual({ environments: [], changed: false });
    expect(existsSync(environmentsPath())).toBe(false);
    expect(existsSync(environmentsPendingPath())).toBe(false);
    expect(readEnvironmentsFile()).toEqual({});
  });

  it("saves with one audit line, writes nothing for the same save, and clears", () => {
    expect(save("r1", list)).toEqual({ environments: list, changed: true });
    expect(JSON.parse(readFileSync(environmentsPath(), "utf8"))).toEqual({ version: 1, repos: { r1: { environments: list } } });
    expect(auditLines()).toHaveLength(1);
    expect(auditLines()[0]).toContain("environments: staging");
    expect(save("r1", list).changed).toBe(false);
    expect(auditLines()).toHaveLength(1);
    expect(save("r1", null)).toEqual({ environments: [], changed: true });
    expect(JSON.parse(readFileSync(environmentsPath(), "utf8"))).toEqual({ version: 1, repos: {} });
    expect(auditLines()).toHaveLength(2);
    expect(existsSync(environmentsPendingPath())).toBe(false);
  });

  it("a save through one record removes the entries of the other records of the repository", () => {
    save("r1", list);
    save("other", list);
    save("r2", list, ["r1", "r2"]);
    expect(Object.keys(readEnvironmentsFile())).toEqual(["other", "r2"]);
  });

  it("a leftover change whose file was never written leaves no audit line", () => {
    writeFileSync(
      environmentsPendingPath(),
      JSON.stringify({ version: 1, time: new Date().toISOString(), by: BY, id: "r1", detail: "environments: staging", after: JSON.stringify({ r1: { environments: list } }) }),
    );
    expect(save("r2", null)).toEqual({ environments: [], changed: false });
    expect(existsSync(environmentsPendingPath())).toBe(false);
    expect(auditLines()).toEqual([]);
  });

  it("a leftover change that was written but not audited gets its line at the next save", () => {
    writeFileSync(environmentsPath(), JSON.stringify({ version: 1, repos: { r1: { environments: list } } }));
    const after = JSON.stringify(readEnvironmentsFile());
    writeFileSync(environmentsPendingPath(), JSON.stringify({ version: 1, time: new Date().toISOString(), by: BY, id: "r1", detail: "environments: staging", after }));
    expect(save("r2", null).changed).toBe(false);
    expect(existsSync(environmentsPendingPath())).toBe(false);
    expect(auditLines()).toEqual([expect.stringContaining("environments: staging")]);
    save("r2", null);
    expect(auditLines()).toHaveLength(1); // not written twice
  });

  it("a change saved while its audit line fails is kept, and its line is written at the next save", () => {
    mkdirSync(auditPath()); // the audit log cannot be written
    try {
      expect(() => save("r1", list)).toThrow(EnvironmentsAuditPending);
      expect(readEnvironmentsFile()).toEqual({ r1: { environments: list } });
      expect(existsSync(environmentsPendingPath())).toBe(true);
    } finally {
      rmSync(auditPath(), { recursive: true, force: true });
    }
    expect(save("r1", list).changed).toBe(false);
    expect(existsSync(environmentsPendingPath())).toBe(false);
    expect(auditLines()).toEqual([expect.stringContaining("environments: staging")]);
  });

  it("refuses to change a broken file", () => {
    writeFileSync(environmentsPath(), "{ not json");
    expect(() => readEnvironmentsFile()).toThrow();
    expect(() => save("r1", list)).toThrow();
    expect(readFileSync(environmentsPath(), "utf8")).toBe("{ not json");
  });

  it("an entry this version cannot read gives an error for that repository only", () => {
    const stored = {
      r1: { environments: list },
      r2: { environments: [{ ...list[0], preview_environment: "x" }] },
      r3: [list[0]],
      r4: 5,
    };
    writeFileSync(environmentsPath(), JSON.stringify({ version: 1, repos: stored }));
    const file = readEnvironmentsFile();
    const rec = (id: string) => ({ id, url: `local:${id}` });
    expect(environmentsOf(rec("r1"), file)).toEqual({ id: "r1", environments: list });
    for (const id of ["r2", "r3", "r4"]) expect(environmentsOf(rec(id), file)).toEqual({ id, error: expect.stringContaining("environments.json") });
    expect(environmentsOf(rec("none"), file)).toBeUndefined();
    expect(environmentsOf(rec("r1"))).toEqual({ id: "r1", environments: list });
  });
});
