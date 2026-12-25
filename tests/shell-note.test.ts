import { describe, expect, it } from "vitest";
import { refusedBefore, shellNote } from "../src/agents/shell-note.js";
import { loadFlow } from "../src/flow/load.js";

const bash = (pattern: string) => `Bash(${pattern})`;

describe("shellNote", () => {
  it("is undefined without a limited Bash rule", () => {
    for (const rules of [undefined, [], ["Read", "Edit"], ["Read", "Bash"], ["Bash(*)"], ["Bash(npm *)", "Bash"], ["Bash()"]]) {
      expect(shellNote(rules)).toBeUndefined();
    }
  });

  it("lists the patterns and says how to stay inside them", () => {
    const note = shellNote(["Read", "Edit", "Write", "Bash(npm *)", "Bash(git status*)", "Bash(tail *)"]);
    expect(note).toContain("`npm *`, `git status*`, `tail *`.");
    expect(note).toContain("every command must match a rule");
    expect(note).toContain("with the Edit and Write tools");
    expect(note).toContain("File tools cannot move or delete a file");
    expect(note).toContain("`git push` and Keychain");
    expect(note).not.toContain("Bash(");
    expect(note).not.toContain("not listed");
  });

  it("names only the file tools the session has", () => {
    const edit = shellNote(["Edit", "Bash(npm *)"]);
    expect(edit).toContain("Change files with the Edit tool");
    expect(edit).not.toContain("Write tool");
    const write = shellNote(["Write", "Bash(npm *)"]);
    expect(write).toContain("with the Write tool");
    expect(write).not.toContain("Edit");
    expect(shellNote(["Read", "Bash(npm *)"])).not.toMatch(/Edit|Write|File tools/);
  });

  it("lists the rules of the shipped flow", () => {
    const { flow } = loadFlow("issue-gitflow", process.cwd());
    const step = flow.steps.find((s) => s.id === "resolve_conflicts");
    const own = step?.type === "claude" ? shellNote(step.allowed_tools) : undefined;
    expect(own).toContain("`git add*`");
    expect(own).toContain("`npm run flows`");
    expect(own).not.toContain("`tail *`");
    const defaults = shellNote(flow.defaults.allowed_tools);
    expect(defaults).toContain("`tail *`");
    expect(defaults).toContain("`npx *`");
    expect(defaults).not.toContain("not listed");
  });

  it("shows the enforced pattern: `:*` as ` *`, spaces kept, duplicates once", () => {
    const note = shellNote([bash("npm run lint:*"), bash('git log --grep="a  b"'), bash("ls *"), bash("ls *")]);
    expect(note).toContain('`npm run lint *`, `git log --grep="a  b"`, `ls *`.');
  });

  it("leaves a pattern that is too long out, whole, and counts it", () => {
    const fits = "a".repeat(200);
    const note = shellNote([bash(fits), bash("b".repeat(201)), bash(`${"b".repeat(200)}c`)]);
    expect(note).toContain(`\`${fits}\``);
    expect(note).not.toContain("b".repeat(100));
    expect(note).toContain("2 more rules are not listed here, so this list is incomplete.");
  });

  it("leaves a pattern with a backtick or control character out", () => {
    const note = shellNote([bash("ls"), bash("echo \u0060x"), bash("echo\u000ay")]);
    expect(note).toContain("`ls`.");
    expect(note).not.toContain("echo");
    expect(note).toContain("2 more rules are not listed");
    expect(shellNote([bash("echo\u000ay")])).toBeUndefined();
  });

  it("names the commands refused earlier, before the git push sentence", () => {
    const note = shellNote(["Edit", "Bash(npm *)"], ["rm -rf old"]);
    expect(note).toContain("`rm -rf old`");
    expect(note).toContain("refused again");
    expect(note?.indexOf("Earlier in this run")).toBeLessThan(note?.indexOf("`git push` and Keychain") ?? 0);
    expect(shellNote(["Read"], ["rm -rf old"])).toBeUndefined();
    expect(shellNote(["Bash"], ["x"])).toBeUndefined();
  });

  it("gives the same text without a list, with an empty list", () => {
    const expected = [
      "Your shell may run only commands that match your permission rules (`*` stands for any text): `npm *`, `git status*`. Expect any other command to be refused. In a pipe or a chain (`|`, `&&`, `;`) every command must match a rule: do not put `cd … &&` in front, and do not pipe into a program that no rule allows. `git push` and Keychain (`security`) commands are always refused.",
      "Your shell may run only commands that match your permission rules (`*` stands for any text): `npm *`. Expect any other command to be refused. In a pipe or a chain (`|`, `&&`, `;`) every command must match a rule: do not put `cd … &&` in front, and do not pipe into a program that no rule allows. Change files with the Edit tool, not with `sed -i` or a script. File tools cannot move or delete a file: do that only with a command your rules allow. If none does, do not try others: say in your answer what is left to move or delete, and follow the task's instructions on refused commands. `git push` and Keychain (`security`) commands are always refused.",
    ];
    const sets = [["Bash(npm *)", "Bash(git status*)"], ["Edit", "Bash(npm *)"]];
    sets.forEach((r, i) => {
      expect(shellNote(r)).toBe(expected[i]);
      expect(shellNote(r, [])).toBe(expected[i]);
    });
  });

  it("lists at most 120 patterns", () => {
    const note = shellNote(Array.from({ length: 130 }, (_, i) => bash(`tool${i} *`)));
    expect(note).toContain("`tool119 *`");
    expect(note).not.toContain("`tool120 *`");
    expect(note).toContain("10 more rules are not listed");
  });
});

describe("refusedBefore", () => {
  const rec = (...denied: string[]) => ({ denied });
  const npm = ["Bash(npm *)"];

  it("goes newest first, without repeats", () => {
    expect(refusedBefore([rec("Bash: a1"), rec("Bash: b1", "Bash: a1"), {}], npm)).toEqual(["b1", "a1"]);
  });

  it("returns at most 10", () => {
    const history = Array.from({ length: 12 }, (_, i) => rec(`Bash: tool${i}`));
    const list = refusedBefore(history, npm);
    expect(list).toHaveLength(10);
    expect(list[0]).toBe("tool11");
  });

  it("marks a possibly cut hint, and filters it like any other", () => {
    expect(refusedBefore([rec(`Bash: ${"x".repeat(80)}`)], npm)).toEqual([`${"x".repeat(80)} …`]);
    expect(refusedBefore([rec(`Bash: ${"x".repeat(79)}`)], npm)).toEqual(["x".repeat(79)]);
    expect(refusedBefore([rec(`Bash: npm test ${"x".repeat(70)}`)], npm)).toEqual([]);
  });

  it("removes backticks and control characters", () => {
    expect(refusedBefore([rec("Bash: echo \u0060id\u0060\u0007x")], npm)).toEqual(["echo idx"]);
    expect(refusedBefore([rec("Bash: \u0060\u0060")], npm)).toEqual([]);
  });

  it("leaves out what the note already covers", () => {
    expect(refusedBefore([rec("Bash: git push origin x")], npm)).toEqual([]);
    expect(refusedBefore([rec("Bash: security find-generic-password -s a")], npm)).toEqual([]);
    expect(refusedBefore([rec("Edit: a.ts")], npm)).toEqual([]);
    expect(refusedBefore([rec("Bash: npm test")], npm)).toEqual([]);
    expect(refusedBefore([rec("Bash: cat x | head")], ["Bash(cat *)", "Bash(head *)"])).toEqual([]);
  });

  it("keeps a command that only looks allowed", () => {
    expect(refusedBefore([rec("Bash: cd x && npm test")], npm)).toEqual(["cd x && npm test"]);
    expect(refusedBefore([rec("Bash: CI=1 npm test")], npm)).toEqual(["CI=1 npm test"]);
  });

  it("keeps an allowed command when no rules are given", () => {
    expect(refusedBefore([rec("Bash: npm test")], undefined)).toEqual(["npm test"]);
  });
});
