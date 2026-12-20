import { describe, expect, it } from "vitest";
import { shellNote } from "../src/agents/shell-note.js";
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

  it("lists at most 120 patterns", () => {
    const note = shellNote(Array.from({ length: 130 }, (_, i) => bash(`tool${i} *`)));
    expect(note).toContain("`tool119 *`");
    expect(note).not.toContain("`tool120 *`");
    expect(note).toContain("10 more rules are not listed");
  });
});
