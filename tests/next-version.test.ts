import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { bumpLevel, checkPullRequest, compareVersions, decideRaise, formatVersion, nextVersion, parseVersion, raiseGate, readPackageVersion, releaseChangelog, runCli, setLockVersions, setPackageVersion } from "../tools/next-version.mjs";

// The version rule of a release (#1845): unit tests, no process and no git repository.
const v = (s: string) => parseVersion(s)!;
const pkg = (version: string, extra = "") => `{\n  "name": "x",\n  "version": "${version}",${extra}\n  "type": "module"\n}\n`;
const lock = (version: string) => `{\n  "name": "x",\n  "version": "${version}",\n  "lockfileVersion": 3,\n  "packages": {\n    "": {\n      "name": "x",\n      "version": "${version}",\n      "dependencies": { "a": "^1.0.0" }\n    },\n    "node_modules/a": {\n      "version": "${version}",\n      "resolved": "https://example.invalid/a.tgz"\n    }\n  }\n}\n`;
const CHANGELOG = "# Changelog\n\nIntro.\n\n## Unreleased\n\n- Added (#1): a thing\n- Fixed (#2): a bug\n\n## 0.4.0 — 2026-01-01\n\n- Added (#0): old\n";

describe("parseVersion and compareVersions", () => {
  it("accepts MAJOR.MINOR.PATCH and nothing else", () => {
    expect(parseVersion("0.4.0")).toEqual({ major: 0, minor: 4, patch: 0 });
    for (const bad of ["1.2", "v1.2.3", "01.2.3", "1.2.3-beta", "1.2.3+b", "", " 1.2.3", "1.2.3\n", "99999999999999999999.0.0", "1".repeat(200) + ".0.0"]) expect(parseVersion(bad)).toBeUndefined();
  });

  it("compares number by number", () => {
    expect(compareVersions(v("0.9.9"), v("0.10.0"))).toBe(-1);
    expect(compareVersions(v("1.0.0"), v("0.99.99"))).toBe(1);
    expect(compareVersions(v("1.2.3"), v("1.2.3"))).toBe(0);
    expect(compareVersions(v("1.2.4"), v("1.2.3"))).toBe(1);
  });
});

describe("readPackageVersion", () => {
  it("names the problem in plain words and cleans what it shows", () => {
    expect(readPackageVersion(pkg("1.2.3"))).toEqual({ version: "1.2.3" });
    expect(readPackageVersion(undefined).problem).toContain("no package.json");
    expect(readPackageVersion("").problem).toContain("no package.json");
    expect(readPackageVersion("{").problem).toContain("not valid JSON");
    expect(readPackageVersion("{}").problem).toContain("no version");
    expect(readPackageVersion('{"version": 3}').problem).toContain("no version");
    const odd = readPackageVersion(JSON.stringify({ version: `v1.2.3\n@user \`x\` ${"z".repeat(100)}` })).problem ?? "";
    expect(odd).toContain("not MAJOR.MINOR.PATCH");
    expect(odd).not.toMatch(/[\n@`]/);
    expect(odd.length).toBeLessThan(120);
  });
});

describe("bumpLevel", () => {
  it("is minor for an Added line under Unreleased only", () => {
    expect(bumpLevel(CHANGELOG)).toBe("minor");
    expect(bumpLevel("## Unreleased\n\nAdded: x\n")).toBe("minor");
    expect(bumpLevel("## Unreleased\n\n* **Added** x\n")).toBe("minor");
    expect(bumpLevel("## Unreleased\n\n- Fixed (#2): a bug\n\n## 0.4.0 — 2026-01-01\n\n- Added old\n")).toBe("patch");
    expect(bumpLevel("# Changelog\n\n- Added x\n")).toBe("patch");
    expect(bumpLevel("## Unreleased\n\n- Addendum: not the word Added\n")).toBe("patch");
    expect(bumpLevel(undefined as unknown as string)).toBe("patch");
  });

  it("stays fast on a long changelog", () => {
    const big = "## Unreleased\n\n" + "- Fixed (#1): ".padEnd(100, "x") + "\n".repeat(1) + "- Fixed (#2): y\n".repeat(200_000);
    const t = performance.now();
    expect(bumpLevel(big)).toBe("patch");
    expect(performance.now() - t).toBeLessThan(2000);
  });
});

describe("nextVersion", () => {
  it("raises minor or patch", () => {
    expect(formatVersion(nextVersion(v("0.4.0"), "patch"))).toBe("0.4.1");
    expect(formatVersion(nextVersion(v("0.4.3"), "minor"))).toBe("0.5.0");
    expect(formatVersion(nextVersion(v("0.9.4"), "minor"))).toBe("0.10.0");
  });
});

describe("the file edits", () => {
  it("setPackageVersion changes only the top-level version", () => {
    const text = pkg("0.4.0", '\n  "config": {\n    "version": "0.4.0"\n  },');
    const out = setPackageVersion(text, "0.4.0", "0.5.0")!;
    expect(out).toBe(text.replace('  "version": "0.4.0",', '  "version": "0.5.0",'));
    expect(JSON.parse(out).config.version).toBe("0.4.0");
    expect(setPackageVersion('{"name": "x"}', "0.4.0", "0.5.0")).toBeUndefined();
    expect(setPackageVersion("{", "0.4.0", "0.5.0")).toBeUndefined();
    expect(setPackageVersion(pkg("0.3.0"), "0.4.0", "0.5.0")).toBeUndefined();
  });

  it("setLockVersions changes the two top fields and not a dependency with the same version", () => {
    const text = lock("0.4.0");
    const out = setLockVersions(text, "0.5.0")!;
    const data = JSON.parse(out);
    expect([data.version, data.packages[""].version, data.packages["node_modules/a"].version]).toEqual(["0.5.0", "0.5.0", "0.4.0"]);
    expect(out.split("\n").filter((l, i) => l !== text.split("\n")[i])).toHaveLength(2);
    expect(setLockVersions("{", "0.5.0")).toBeUndefined();
    expect(setLockVersions('{"lockfileVersion": 3}', "0.5.0")).toBe('{"lockfileVersion": 3}');
  });

  it("releaseChangelog puts an empty Unreleased above the new heading and keeps the rest", () => {
    const out = releaseChangelog(CHANGELOG, "0.5.0", "2026-12-22")!;
    expect(out).toBe(CHANGELOG.replace("## Unreleased\n", "## Unreleased\n\n## 0.5.0 — 2026-12-22\n"));
    expect(releaseChangelog(CHANGELOG.replace(/\n/g, "\r\n"), "0.5.0", "2026-12-22")).toBe(out.replace(/\n/g, "\r\n"));
    expect(releaseChangelog("# Changelog\n", "0.5.0", "2026-12-22")).toBeUndefined();
  });
});

describe("decideRaise", () => {
  it("raises minor or patch when develop has the version of main", () => {
    expect(decideRaise(pkg("0.4.0"), pkg("0.4.0"), CHANGELOG)).toEqual({ action: "raise", from: "0.4.0", to: "0.5.0", level: "minor" });
    expect(decideRaise(pkg("0.4.0"), pkg("0.4.0"), "## Unreleased\n\n- Fixed x\n")).toEqual({ action: "raise", from: "0.4.0", to: "0.4.1", level: "patch" });
    expect(decideRaise(pkg("0.4.0"), pkg("0.4.0"), undefined)).toMatchObject({ action: "raise", level: "patch" });
  });

  it("does nothing when develop is higher, and refuses a lower, missing or damaged version", () => {
    expect(decideRaise(pkg("0.4.0"), pkg("0.5.0"), CHANGELOG)).toEqual({ action: "unchanged", develop: "0.5.0", main: "0.4.0" });
    expect(decideRaise(pkg("0.9.9"), pkg("0.10.0"), CHANGELOG).action).toBe("unchanged");
    expect(decideRaise(pkg("0.5.0"), pkg("0.4.0"), CHANGELOG)).toMatchObject({ action: "not raised", reason: expect.stringContaining("lower") });
    expect(decideRaise(undefined, pkg("0.4.0"), CHANGELOG)).toMatchObject({ action: "not raised", reason: expect.stringMatching(/^main /) });
    expect(decideRaise(pkg("0.4.0"), pkg("next"), CHANGELOG)).toMatchObject({ action: "not raised", reason: expect.stringMatching(/^develop .*next/) });
    expect(decideRaise(pkg("0.4.0"), "{", CHANGELOG)).toMatchObject({ action: "not raised" });
  });
});

describe("checkPullRequest", () => {
  it("passes a higher version and names both versions when it fails", () => {
    expect(checkPullRequest(pkg("0.4.0"), pkg("0.5.0")).ok).toBe(true);
    expect(checkPullRequest(pkg("0.9.9"), pkg("0.10.0")).ok).toBe(true);
    const equal = checkPullRequest(pkg("0.4.0"), pkg("0.4.0"));
    expect(equal.ok).toBe(false);
    expect(equal.message).toBe("The version in package.json must be higher than on main: main has 0.4.0, this pull request has 0.4.0.");
    expect(checkPullRequest(pkg("0.5.0"), pkg("0.4.0")).ok).toBe(false);
    expect(checkPullRequest(pkg("0.4.0"), pkg("x")).message).toContain("not MAJOR.MINOR.PATCH");
    expect(checkPullRequest("", pkg("0.4.0")).ok).toBe(false);
    expect(checkPullRequest(pkg("1.0.0"), pkg("1.0.0"), "release").message).toContain("release has 1.0.0");
  });
});

describe("raiseGate", () => {
  const own = { FACTORY_SELF_REPO: "MeloMar-IT/x", FACTORY_VAR_GITHUB_REPO: "melomar-it/x.git" };
  it("goes on the own repository with auto, and on yes", () => {
    expect(raiseGate({ ...own, FACTORY_VAR_RAISE_VERSION: "auto" })).toEqual({ go: true });
    expect(raiseGate(own)).toEqual({ go: true });
    expect(raiseGate({ FACTORY_VAR_RAISE_VERSION: "yes", FACTORY_VAR_GITHUB_REPO: "other/repo" })).toEqual({ go: true });
  });

  it("skips for no, a foreign, empty or local repository, an unknown value and a push-less level", () => {
    expect(raiseGate({ ...own, FACTORY_VAR_RAISE_VERSION: "no" }).go).toBe(false);
    expect(raiseGate({ FACTORY_SELF_REPO: "a/b", FACTORY_VAR_GITHUB_REPO: "c/d" }).go).toBe(false);
    expect(raiseGate({ FACTORY_SELF_REPO: "", FACTORY_VAR_GITHUB_REPO: "c/d" }).go).toBe(false);
    expect(raiseGate({ FACTORY_SELF_REPO: "local:/x", FACTORY_VAR_GITHUB_REPO: "local:/x" }).go).toBe(false);
    expect(raiseGate({ ...own, FACTORY_NO_PUSH: "1" }).go).toBe(false);
    expect(raiseGate({ FACTORY_VAR_RAISE_VERSION: "yes", FACTORY_NO_PUSH: "1" }).go).toBe(false);
    expect(raiseGate({ ...own, FACTORY_VAR_RAISE_VERSION: "maybe" })).toEqual({ go: false, reason: "raise_version must be auto, yes or no" });
  });
});

describe("runCli", () => {
  const BASE = (): Record<string, string> => ({ "/main/package.json": pkg("0.4.0"), "/w/package.json": pkg("0.4.0"), "/w/package-lock.json": lock("0.4.0"), "/w/docs/CHANGELOG.md": CHANGELOG });
  const BUMP = ["bump", "/main/package.json", "--dir", "/w", "--date", "2026-12-22", "--state", "/s"];
  const RAISED = "VERSION: raised 0.4.0 → 0.5.0 (minor)";
  const UNCHANGED = "VERSION: unchanged — develop has 0.5.0, main has 0.4.0";
  const FILES = ["/w/package.json", "/w/package-lock.json", "/w/docs/CHANGELOG.md"];

  /**
   * A fake disk. `budget` writes and removes succeed; after that every one fails, as if the process had been stopped there.
   * `failOnce` makes exactly one write to that path fail (a full disk), the later ones succeed.
   */
  const disk = (store: Record<string, string>, opts: { budget?: number; failOnce?: string; env?: Record<string, string> } = {}) => {
    const out: string[] = [];
    let used = 0;
    let failed = false;
    const spend = (p: string) => {
      if (used >= (opts.budget ?? Infinity)) throw new Error("stopped");
      if (!failed && p === opts.failOnce) {
        failed = true;
        throw new Error("disk full");
      }
      used++;
    };
    const io = {
      env: opts.env ?? {},
      out: (l: string) => out.push(l),
      readFile: (p: string) => store[p],
      writeFile: (p: string, text: string) => {
        spend(p);
        store[p] = text;
      },
      remove: (p: string) => {
        spend(p);
        delete store[p];
      },
    };
    return { io, out: () => out.join("\n") };
  };
  const run = (args: string[], store: Record<string, string>, opts?: Parameters<typeof disk>[1]) => {
    const d = disk(store, opts);
    const code = runCli(args, d.io);
    return { code, out: d.out() };
  };
  const changed = (store: Record<string, string>, before: Record<string, string>) => Object.keys({ ...store, ...before }).filter((k) => store[k] !== before[k]).sort((a, b) => (a < b ? -1 : 1));

  it("check: exit 0, 1 and 2", () => {
    const s = { "/a": pkg("0.4.0"), "/b": pkg("0.5.0"), "/c": pkg("0.4.0") };
    expect(run(["check", "/a", "/b"], s)).toEqual({ code: 0, out: "VERSION OK: main has 0.4.0, this pull request has 0.5.0" });
    const bad = run(["check", "/a", "/c"], s);
    expect(bad.code).toBe(1);
    expect(bad.out).toContain("main has 0.4.0, this pull request has 0.4.0");
    expect(run(["check", "/a"], s).code).toBe(2);
    expect(run(["nothing"], s).code).toBe(2);
    expect(run(["check", "/a", "/b", "--bogus"], s).code).toBe(2);
  });

  it("gate prints go or the reason", () => {
    expect(run(["gate"], {}, { env: { FACTORY_VAR_RAISE_VERSION: "yes" } }).out).toBe("VERSION GATE: go");
    expect(run(["gate"], {}, { env: { FACTORY_VAR_RAISE_VERSION: "no" } }).out).toMatch(/^VERSION: skip — /);
  });

  it("bump --dry-run writes nothing and needs no journal", () => {
    const s = BASE();
    const before = { ...s };
    expect(run([...BUMP.slice(0, 6), "--dry-run"], s)).toEqual({ code: 0, out: RAISED });
    expect(changed(s, before)).toEqual([]);
  });

  it("a real raise without a journal folder is a usage error and writes nothing", () => {
    const s = BASE();
    expect(run(["bump", "/main/package.json", "--dir", "/w", "--date", "2026-12-22"], s).code).toBe(2);
    expect(run(["bump", "/main/package.json", "--dir", "/w", "--date", "tomorrow", "--state", "/s"], s).code).toBe(2);
  });

  it("bump changes exactly the three files and leaves no journal; a second run does nothing", () => {
    const s = BASE();
    const before = { ...s };
    expect(run(BUMP, s)).toEqual({ code: 0, out: RAISED });
    expect(changed(s, before)).toEqual([...FILES].sort((a, b) => (a < b ? -1 : 1)));
    expect(s["/w/package.json"]).toBe(before["/w/package.json"]!.replace("0.4.0", "0.5.0"));
    expect(s["/w/docs/CHANGELOG.md"]).toContain("## Unreleased\n\n## 0.5.0 — 2026-12-22\n");
    expect(Object.keys(s).some((k) => k.startsWith("/s/"))).toBe(false);
    expect(run(BUMP, s)).toEqual({ code: 0, out: UNCHANGED });
  });

  it("a stop after any write, followed by a run, ends with the same three files as a run without a stop", () => {
    const reference = BASE();
    expect(run(BUMP, reference).out).toBe(RAISED);
    // 3 originals, the list, 3 replacements, the list's removal and 3 original removals: a stop at each point, and one after all
    for (let budget = 0; budget <= 12; budget++) {
      const s = BASE();
      run(BUMP, s, { budget });
      const again = run(BUMP, s);
      expect([budget, again.code]).toEqual([budget, 0]);
      expect([budget, again.out === RAISED || again.out === UNCHANGED]).toEqual([budget, true]);
      expect([budget, s]).toEqual([budget, reference]);
    }
  });

  it("a stop between the changelog and package.json does not lead to 0.4.1 on the next run", () => {
    // the state a stop after the changelog and the lock leaves: the next run must still raise to 0.5.0 (minor), from the originals
    const s = BASE();
    run(BUMP, s, { budget: 5 });
    expect(s["/w/docs/CHANGELOG.md"]).not.toContain("## 0.4.1");
    const again = run(BUMP, s);
    expect(again.out).toBe(RAISED);
    expect(s["/w/package.json"]).toContain('"version": "0.5.0"');
    expect(s["/w/docs/CHANGELOG.md"]).toContain("## 0.5.0 — 2026-12-22");
    expect(s["/w/docs/CHANGELOG.md"]).not.toContain("## 0.4.1");
  });

  it("a write that fails once is put back from the journal, nothing stays changed, and the next run raises", () => {
    for (const failing of FILES) {
      const s = BASE();
      const before = { ...s };
      const r = run(BUMP, s, { failOnce: failing });
      expect(r.code).toBe(1);
      expect(r.out).toContain("VERSION: failed");
      expect(r.out).toContain("put back");
      expect(s).toEqual(before);
      expect(run(BUMP, s).out).toBe(RAISED);
    }
  });

  it("a damaged version or a damaged develop writes nothing", () => {
    const s = { ...BASE(), "/w/package.json": pkg("next") };
    const before = { ...s };
    expect(run(BUMP, s)).toEqual({ code: 0, out: "VERSION: not raised — develop has version \"next\" that is not MAJOR.MINOR.PATCH" });
    expect(changed(s, before)).toEqual([]);
  });

  it("a changelog that is missing or has no Unreleased heading stops the raise before anything is written", () => {
    const missing = BASE();
    delete missing["/w/docs/CHANGELOG.md"];
    expect(run(BUMP, missing).out).toBe("VERSION: not raised — docs/CHANGELOG.md is missing");
    const noHeading = { ...BASE(), "/w/docs/CHANGELOG.md": "# Changelog\n\n## 0.4.0 — 2026-01-01\n" };
    const before = { ...noHeading };
    expect(run(BUMP, noHeading).out).toBe("VERSION: not raised — docs/CHANGELOG.md has no ## Unreleased");
    expect(changed(noHeading, before)).toEqual([]);
  });

  it("a missing package-lock.json is left out; a package-lock.json that cannot be read stops the raise", () => {
    const noLock = BASE();
    delete noLock["/w/package-lock.json"];
    expect(run(BUMP, noLock)).toEqual({ code: 0, out: RAISED });
    expect(Object.keys(noLock).some((k) => k.includes("package-lock"))).toBe(false);
    const unreadable = BASE();
    const d = disk(unreadable);
    const io = { ...d.io, readFile: (p: string) => (p === "/w/package-lock.json" ? (() => { throw new Error("EACCES: permission denied"); })() : unreadable[p]) };
    expect(runCli(BUMP, io)).toBe(0);
    expect(d.out()).toBe("VERSION: not raised — a file could not be read (EACCES: permission denied)");
    expect(unreadable).toEqual(BASE());
  });

  it("a raise that cannot read main writes nothing", () => {
    const s = BASE();
    delete s["/main/package.json"];
    const before = { ...s };
    expect(run(BUMP, s).out).toBe("VERSION: not raised — main has no package.json");
    expect(changed(s, before)).toEqual([]);
  });
});

describe(".github/workflows/pr-policy.yml", () => {
  const wf = parse(readFileSync(resolve(".github/workflows/pr-policy.yml"), "utf8")) as { jobs: Record<string, { name: string; steps: Array<Record<string, unknown>> }> };
  const job = wf.jobs["owner-pr-policy"]!;
  const idx = (re: RegExp) => job.steps.findIndex((s) => re.test(String(s.run ?? s.uses ?? "")));

  it("keeps the job name and runs the version check after the validation, for main only", () => {
    expect(job.name).toBe("owner-pr-policy");
    const validate = idx(/Only the owner/);
    const check = idx(/node tools\/next-version\.mjs check/);
    expect(validate).toBeGreaterThanOrEqual(0);
    expect(check).toBeGreaterThan(validate);
    const step = job.steps[check]!;
    expect(String(step.if)).toContain("base.ref == 'main'");
    expect(step["continue-on-error"]).toBeUndefined();
    expect(String(step.run)).not.toContain("${{");
  });

  it("checks out with the whole history and without keeping the token", () => {
    const co = job.steps[idx(/actions\/checkout/)]!;
    expect(co.with).toEqual({ "fetch-depth": 0, "persist-credentials": false });
    expect(String(co.if)).toContain("base.ref == 'main'");
  });
});
