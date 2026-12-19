import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Tool-level tests of tools/create-split with the fake gh: stop and run again, fresh dependants, size limit, close order, timeouts.
let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "create-split-"));
  mkdirSync(join(home, "bin"));
  symlinkSync(resolve("tests/fixtures/fake-gh.sh"), join(home, "bin", "gh"));
  chmodSync(resolve("tests/fixtures/fake-gh.sh"), 0o755);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const PLAN = [
  "### ISSUE 1: Part A", "DEPENDS_ON: none", "Do A.",
  "### ISSUE 2: Part B", "DEPENDS_ON: 1", "Do B.",
].join("\n");
type Issue = { number: number; title?: string; body?: string; state?: string; labels?: { name: string }[]; author?: { login: string } };
const PARENT: Issue = { number: 5, title: "Add a feature", body: "", labels: [{ name: "Factory_go" }] };
const parentJson = (comments: { body: string }[] = []) => JSON.stringify({ title: "Add a feature", body: "", labels: [{ name: "Factory_go" }], comments });

const run = (issues: Issue[], extra: Record<string, string> = {}, input = PLAN, bin?: string) => {
  const env: Record<string, string> = {
    PATH: `${join(home, "bin")}:${process.env.PATH}`, FAKE_GH_LOG: join(home, "gh.log"),
    FAKE_GH_ISSUES: JSON.stringify(issues.map((i) => ({ title: `Issue ${i.number}`, body: "", ...i }))),
    FAKE_GH_PARENT: parentJson(),
    FACTORY_VAR_GITHUB_REPO: "acme/app", FACTORY_VAR_ISSUE: "5", FACTORY_VAR_TRIGGER_LABEL: "Factory_go", FACTORY_RUN_ID: "r-1",
    FACTORY_SPLIT_CONFIRMED: "1", ...extra,
  };
  if (bin) env.FACTORY_GH_BIN = bin;
  const r = spawnSync(process.execPath, [resolve("tools/create-split")], { input, encoding: "utf8", env });
  return { status: r.status, out: r.stdout, err: r.stderr };
};
const ghLog = () => {
  try {
    return readFileSync(join(home, "gh.log"), "utf8");
  } catch {
    return "";
  }
};
const creates = () => [...ghLog().matchAll(/^--- created issue: .*$/gm)].length;
const marker = (n: number, plan: string) => `<!-- claude-factory split-part of=5 part=${n} plan=${plan} -->`;
const planOf = () => /split-partial parts=[\d,]+ plan=([0-9a-f]{64})/.exec(ghLog())?.[1] ?? /plan=([0-9a-f]{64})/.exec(ghLog())?.[1] ?? "";
const idx = (text: string) => ghLog().indexOf(text);

describe("tools/create-split", () => {
  it("ends the body of every part with its marker", () => {
    const r = run([PARENT]);
    expect(r.status, r.err).toBe(0);
    const log = ghLog();
    const plan = planOf();
    expect(plan).toMatch(/^[0-9a-f]{64}$/);
    expect(log).toContain(`### Depends on\nNone (can be built on its own).\n\n${marker(1, plan)}`);
    expect(log).toContain(`### Depends on\n#101\n\n${marker(2, plan)}`);
  });

  describe("run again after a stop", () => {
    // Run 1 makes part A and fails on part B; the part is then planted in the open list the way GitHub would show it.
    const firstRun = () => {
      const r = run([PARENT], { FAKE_GH_FAIL_ON: "Part B" });
      expect(r.status).toBe(1);
      expect(creates()).toBe(1);
      const plan = /plan=([0-9a-f]{64}) -->/.exec(ghLog())![1];
      rmSync(join(home, "gh.log"));
      rmSync(join(home, "gh.log.created"));
      return plan;
    };
    const planted = (plan: string, over: Partial<Issue> = {}): Issue => ({ number: 101, title: "Part A", body: `Part 1 of 2 of #5 (x).\n\nDo A.\n\n${marker(1, plan)}`, author: { login: "foundry-owner" }, ...over });

    it("makes only the missing part and wires it to the adopted one", () => {
      const plan = firstRun();
      writeFileSync(join(home, "gh.log.created"), "101");
      const r = run([PARENT, planted(plan)], { FACTORY_SPLIT_CONFIRMED: "" });
      expect(r.status, r.err + r.out).toBe(0);
      expect(r.out).toContain("#101 Part A (made by an earlier attempt)");
      expect(creates()).toBe(1);
      expect(ghLog()).toContain("### Depends on\n#101\n");
      expect(ghLog()).toContain("gh issue close 5");
    });

    it("does not adopt a part made by someone else", () => {
      const plan = firstRun();
      const r = run([PARENT, planted(plan, { author: { login: "someone" } })], { FACTORY_SPLIT_CONFIRMED: "" });
      expect(r.status).toBe(1);
      expect(r.out).toContain("not used");
      expect(creates()).toBe(0);
    });

    it("does not adopt when the marker is not the last line, or is of another plan", () => {
      const plan = firstRun();
      const notLast = planted(plan, { body: `${marker(1, plan)}\n\nmore text` });
      const other = planted(plan, { body: `x\n\n${marker(1, "0".repeat(64))}`, number: 102 });
      const r = run([PARENT, notLast, other], { FAKE_GH_FAIL_ON: "never" });
      expect(r.out).not.toContain("earlier attempt");
      expect(creates()).toBe(2);
    });

    it("makes nothing when the account cannot be read", () => {
      const plan = firstRun();
      const r = run([PARENT, planted(plan)], { FAKE_GH_NO_USER: "1" });
      expect(r.status).toBe(1);
      expect(r.err).toContain("#101");
      expect(creates()).toBe(0);
    });
  });

  it("writes a dependant from its fresh text and keeps the other person's lines", () => {
    const stale = { number: 7, title: "Later", body: "### Depends on\n#5" };
    const r = run([PARENT, stale], { FAKE_GH_VIEW_ISSUES: JSON.stringify([PARENT, { ...stale, body: "Person's line.\n\n### Depends on\n#5" }]) });
    expect(r.status, r.err + r.out).toBe(0);
    const edit = /--- issue body edit: issue edit 7 [^\n]*\n([\s\S]*?)(?=\n--- |$)/.exec(ghLog())?.[1] ?? "";
    expect(edit).toContain("Person's line.");
    expect(edit).toContain("#101, #102 (parts of #5)");
  });

  it("reads the open list again after the parts exist and moves the dependants it finds", () => {
    // The fake answers every list the same; the dependants are taken from the list read after the parts were made.
    const dep = { number: 8, title: "Late", body: "### Depends on\n#5" };
    const r = run([PARENT, dep]);
    expect(r.status, r.err + r.out).toBe(0);
    expect(r.out).toContain("#8 now depends on #101, #102");
  });

  it("keeps the original open when a dependant cannot be written", () => {
    const r = run([PARENT, { number: 7, body: "### Depends on\n#5" }], { FAKE_GH_FAIL: "issue edit" });
    expect(r.status).toBe(1);
    expect(ghLog()).not.toContain("gh issue close");
    expect(ghLog()).not.toContain("split this issue into");
  });

  it("keeps the original open when a dependant names it only by its title", () => {
    const r = run([PARENT, { number: 7, title: "Later", body: "### Depends on\nAdd a feature" }]);
    expect(r.status).toBe(1);
    expect(r.out).toContain("#7 still names #5 by its title");
    expect(ghLog()).not.toContain("gh issue close");
    expect(ghLog()).not.toContain("split this issue into");
    expect(ghLog()).toContain("split-partial");
  });

  it("makes and closes nothing with 1000 open issues, or 999 and a plan of two parts", () => {
    const many = (n: number): Issue[] => [PARENT, ...Array.from({ length: n - 1 }, (_, i) => ({ number: 1000 + i, body: "" }))];
    for (const n of [1000, 999]) {
      const r = run(many(n));
      expect(r.status, String(n)).toBe(1);
      expect(r.err).toContain("could not check every open issue");
    }
    expect(creates()).toBe(0);
    expect(ghLog()).not.toContain("gh issue close");
  });

  it("closes the original before it posts the finished comment, and finishes after a failed close", () => {
    const failed = run([PARENT], { FAKE_GH_FAIL: "issue close" });
    expect(failed.status).toBe(1);
    expect(ghLog()).not.toContain("split this issue into");
    const plan = /plan=([0-9a-f]{64}) run=/.exec(ghLog())![1];
    const partial = `<!-- claude-factory split-partial parts=101,102 plan=${plan} run=r-1 -->`;
    rmSync(join(home, "gh.log"));
    const again = run([PARENT], { FAKE_GH_PARENT: parentJson([{ body: partial }]) });
    expect(again.status, again.err + again.out).toBe(0);
    expect(again.out).toContain("resumed:");
    expect(again.out).not.toContain("already split");
    expect(creates()).toBe(0);
    expect(idx("gh issue close 5")).toBeGreaterThan(-1);
    expect(idx("gh issue close 5")).toBeLessThan(idx("split this issue into"));
  });

  it("stops when gh does not answer", () => {
    const slow = join(home, "slow-gh");
    writeFileSync(slow, "#!/bin/sh\nexec sleep 30\n");
    chmodSync(slow, 0o755);
    const r = run([PARENT], { FACTORY_GH_TIMEOUT_MS: "300" }, PLAN, slow);
    expect(r.status).not.toBe(0);
    expect(r.err).toContain("did not answer within");
  });

  it("makes nothing when the family check does not answer", () => {
    // Only the open list of split-family is slow: the first list of create-split answers (it asks with the author field).
    const fake = join(home, "gh-family");
    writeFileSync(fake, `#!/bin/sh\necho "$*" >> "${join(home, "gh.log")}"\ncase "$*" in\n  *"issue view 5"*"title,body,labels,comments"*) printf '%s' '${parentJson()}' ;;\n  *"issue list"*"author"*) echo '[]' ;;\n  *"issue list"*) exec sleep 30 ;;\n  *) echo '{}' ;;\nesac\n`);
    chmodSync(fake, 0o755);
    // the first start of a new script can take longer than the limit below (macOS checks it): pay that before the limit counts
    spawnSync(fake, ["warm-up"]);
    const r = run([PARENT], { FACTORY_GH_TIMEOUT_MS: "200", FACTORY_SPLIT_CONFIRMED: "" }, PLAN, fake);
    expect(r.status).toBe(1);
    expect(r.err).toContain("could not check");
    expect(ghLog()).not.toContain("issue create");
  });
});
