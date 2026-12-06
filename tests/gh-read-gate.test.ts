import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript tool
import { checkGhArgs, redactGhArgs } from "../tools/gh-read-gate.mjs";

const GATE = resolve("tools/gh-read-gate.mjs");
const gate: { check: (args: string[]) => string | undefined; redact: (args: string[]) => string[] } = { check: checkGhArgs, redact: redactGhArgs };
const SECRET = "fake-test-value";

describe("checkGhArgs", () => {
  it("accepts the read commands", () => {
    const good = [
      ["run", "list"],
      ["run", "list", "--limit", "5", "--json", "status"],
      ["run", "list", "--workflow=ci.yml", "-R", "o/r"],
      ["run", "view", "123", "--log-failed"],
      ["pr", "view", "7", "--json", "title", "-q", ".title"],
      ["issue", "view", "3", "--comments"],
      ["api", "repos/{owner}/{repo}/pulls"],
      ["api", "-X", "GET", "x"],
      ["api", "--method=get", "x"],
      ["api", "-H", "Accept: application/vnd.github+json", "x"],
      ["api", "--header=X-GitHub-Api-Version: 2022-11-28", "x"],
      ["api", "repos/o/r/issues?labels=a%20b"],
    ];
    for (const a of good) expect(gate.check(a), a.join(" ")).toBeUndefined();
  });

  it("refuses everything else", () => {
    const bad = [
      "api -X POST x", "api --method=post x", "api --method=PUT x", "api -XGET x", "api -f a=b x", "api -F a=b x", "api --field a=b x",
      "api --raw-field a=b x", "api --input f x", "api graphql", "api /graphql", "api graphql#x", "api %67raphql", "api graph%71l",
      "api graphql?x=1", "api repos/o/r/GraphQL", "api https://api.github.com/x", "api //host/x", "api --hostname h x", "api x y", "api",
      "run list -aL5", "run list -w x", "run list extra", "pr view --web", "pr view -w", "pr view --comments=1", "pr view 1 2", "pr create",
      "issue close 1", "run rerun 1", "run list --nope", "run list --limit", "run list --", "run list -R host/o/r",
      "run list --repo=host/o/r", "--version", "auth status", "-R o/r pr view",
    ];
    for (const a of bad) expect(gate.check(a.split(" ")), a).toBeTruthy();
    expect(gate.check([])).toBeTruthy();
    expect(gate.check(["api", "-H", "Authorization: token x", "x"])).toBeTruthy();
    expect(gate.check(["pr", "view", "--jq", "a\nb"])).toMatch(/control/);
    expect(gate.check(["pr", "view", "--jq", "a".repeat(501)])).toMatch(/too long/);
  });

  it("never repeats a value in a reason", () => {
    for (const a of [["api", "-H", `Authorization: ${SECRET}`, "x"], ["api", `-f=${SECRET}`], ["api", `--field=k=${SECRET}`, "x"], ["api", "-X", SECRET, "x"]]) {
      expect(gate.check(a)).not.toContain(SECRET);
    }
  });
});

describe("redactGhArgs", () => {
  it("hides header and field values in every form", () => {
    const forms = [
      ["-H", `Authorization: ${SECRET}`],
      [`-HAuthorization: ${SECRET}`],
      [`-H=Authorization:${SECRET}`],
      [`--header=Authorization: ${SECRET}`],
      ["--header", SECRET],
      ["-f", `k=${SECRET}`],
      [`-fk=${SECRET}`],
      ["-F", SECRET],
      [`--field=k=${SECRET}`],
      ["--raw-field", `k=${SECRET}`],
      ["-iH", `Authorization: ${SECRET}`],
      [`-ifk=${SECRET}`],
      [`https://user:${SECRET}@example.test/x`],
    ];
    for (const f of forms) expect(gate.redact(["api", ...f, "x"]).join(" "), f.join(" ")).not.toContain(SECRET);
    expect(gate.redact(["api", "-H", `Authorization: ${SECRET}`, "-f", `k=${SECRET}`, "x"])).toEqual(["api", "-H", "Authorization: ***", "-f", "k=***", "x"]);
  });
});

describe("the gate as a program", () => {
  let tmp: string;
  let real: string;
  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "factory-gh-"));
    real = join(tmp, "gh");
    writeFileSync(real, `#!/bin/sh\nprintf '%s\\n' "$@" > '${join(tmp, "called")}'\nexit 3\n`);
    chmodSync(real, 0o755);
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  const run = (log: string, ...args: string[]) => spawnSync(process.execPath, [GATE, join(tmp, log), real, ...args], { encoding: "utf8" });

  it("refuses with 126, logs the redacted line and does not run gh", () => {
    const r = run("refused.log", "api", "-H", `Authorization: ${SECRET}`, "x");
    expect(r.status).toBe(126);
    expect(r.stderr).toContain("gh-gate:");
    expect(r.stderr).not.toContain(SECRET);
    expect(readFileSync(join(tmp, "refused.log"), "utf8")).toBe("gh api -H Authorization: *** x\n");
    expect(existsSync(join(tmp, "called"))).toBe(false);
  });

  it("passes an accepted call on unchanged and keeps its exit code", () => {
    const r = run("ok.log", "pr", "view", "7", "-q", ".a b");
    expect(r.status).toBe(3);
    expect(readFileSync(join(tmp, "called"), "utf8")).toBe("pr\nview\n7\n-q\n.a b\n");
    expect(existsSync(join(tmp, "ok.log"))).toBe(false);
  });
});
