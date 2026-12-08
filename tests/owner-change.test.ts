import { describe, expect, it } from "vitest";
import { branchRefusal, checkChangeCommand, guardedPath, proposedChange } from "../src/queue/owner-change.js";

// The one-off repository change an owner_action question names (#952): pure checks.

const question = (extra = "**Branch:** develop\n**Run:** `git rm --cached ui/gen.js`\n", kind = "owner_action") =>
  `**What you need to do:** Run it.\n\n**Q1. Remove the generated file from git**\n**Kind:** ${kind}\n${extra}**Recommendation:** none\n\n<!-- claude-factory run=r1 -->`;
const words = (line: string) => checkChangeCommand(line.split(" "));

describe("the commands", () => {
  it("allows git rm, mv and update-index --chmod, with -- before the paths", () => {
    expect(words("git rm --cached ui/gen.js")).toEqual({ ok: true, argv: ["rm", "--cached", "--", "ui/gen.js"] });
    expect(words("git rm -r -- dist")).toEqual({ ok: true, argv: ["rm", "-r", "--", "dist"] });
    expect(words("git mv a.txt docs/a.txt")).toEqual({ ok: true, argv: ["mv", "--", "a.txt", "docs/a.txt"] });
    expect(words("git update-index --chmod=+x run.sh")).toEqual({ ok: true, argv: ["update-index", "--chmod=+x", "--", "run.sh"] });
  });

  it("refuses a force push and any push", () => {
    for (const line of ["git push --force origin develop", "git push -f", "git push origin +develop", "git push --force-with-lease"]) expect(words(line)).toEqual({ ok: false, why: "a force push is never done" });
    expect(words("git push origin develop")).toMatchObject({ ok: false });
  });

  it("refuses everything else", () => {
    for (const line of [
      "rm -rf dist", "npm run build x", "git reset --hard HEAD~1", "git rm -f a", "git rm -r .", "git rm ../x", "git rm /etc/passwd", "git rm *.js", "git rm :(glob)x",
      "git rm a;ls", "git rm $(id)", "git -c core.pager=x rm a", "git mv a b c", "git update-index --assume-unchanged a", "git rm --pathspec-from-file=x a",
      "git rm .github/workflows/ci.yml", "git mv a.yml .GitHub/workflows/a.yml", "git rm CODEOWNERS", "git rm .claude/settings.json",
    ]) expect(words(line), line).toMatchObject({ ok: false });
    expect(guardedPath("docs/.github-notes")).toBe(false);
  });
});

describe("the question", () => {
  it("is read with its branch and commands", () => {
    expect(proposedChange(question())).toEqual({ n: 1, branch: "develop", lines: ["git rm --cached ui/gen.js"], argv: [["rm", "--cached", "--", "ui/gen.js"]] });
  });

  it("offers nothing for another kind or without commands", () => {
    expect(proposedChange(question(undefined, "product"))).toBeUndefined();
    expect(proposedChange(question("**Branch:** develop\n"))).toBeUndefined();
    expect(proposedChange(question("**Run** it yourself when you have time.\n"))).toBeUndefined();
  });

  it("is shown but refused without a branch, with another question, or with a command that is not allowed", () => {
    expect(proposedChange(question("**Run:** git rm a\n"))).toMatchObject({ refused: "the question does not name one branch" });
    expect(proposedChange(`${question()}\n**Q2. More**\n**Kind:** product\n`)).toMatchObject({ refused: expect.stringContaining("more than one question") });
    const forced = proposedChange(question("**Branch:** develop\n**Run:** git rm a\n**Run:** git push --force\n"));
    expect(forced).toMatchObject({ lines: ["git rm a", "git push --force"], refused: "a force push is never done" });
    expect(forced?.argv).toBeUndefined();
  });
});

describe("the branch", () => {
  const rules = { develop: "develop", featurePrefix: "feature/", main: ["production"], protected: ["develop", "main", "feature/frozen*"] };

  it("takes the develop branch and feature branches", () => {
    expect(branchRefusal("develop", rules)).toBeUndefined();
    expect(branchRefusal("feature/952-x", rules)).toBeUndefined();
  });

  it("never takes a production, protected or other branch", () => {
    for (const b of ["main", "Main", "master", "production", "release/1", "feature/", "feature/frozen-1", "hotfix/x", "refs/heads/develop", "-x", "a..b"]) {
      expect(branchRefusal(b, rules), b).toBeDefined();
    }
    expect(branchRefusal("main", { ...rules, develop: "main" })).toContain("never written to");
  });
});
