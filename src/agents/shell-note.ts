// The system-prompt note of a Claude session whose shell is limited by Bash permission rules (#1649): the
// commands it may run, so it does not try the ones that are refused.

export const SHELL_NOTE_MAX_RULES = 120;
export const SHELL_NOTE_MAX_PATTERN = 200;

const BASH_RULE = /^Bash\(([\s\S]*)\)$/;
/** A backtick or control character: such a pattern cannot be shown exactly. */
const NOT_LISTABLE = /[`\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** The sentence about the file tools among `rules`; undefined when there is neither Edit nor Write. */
function fileToolSentence(rules: readonly string[]): string | undefined {
  const edit = rules.includes("Edit");
  const write = rules.includes("Write");
  if (edit && write) return "Create and change files with the Edit and Write tools, not with `sed -i` or a script.";
  if (edit) return "Change files with the Edit tool, not with `sed -i` or a script.";
  if (write) return "Create and rewrite files with the Write tool, not with `sed -i` or a script.";
  return undefined;
}

/** The note for a session whose shell is limited to its Bash rules. Undefined when there is no limited Bash rule. */
export function shellNote(rules: readonly string[] | undefined): string | undefined {
  if (!rules || rules.includes("Bash") || rules.includes("Bash(*)")) return undefined;
  const patterns = new Set<string>();
  for (const rule of rules) {
    const pattern = BASH_RULE.exec(rule)?.[1];
    // `:*` means ` *` (see ruleAllows); nothing else is rewritten, so the listed pattern is the enforced one
    if (pattern) patterns.add(pattern.endsWith(":*") ? `${pattern.slice(0, -2)} *` : pattern);
  }
  const listed = [...patterns].filter((p) => p.length <= SHELL_NOTE_MAX_PATTERN && !NOT_LISTABLE.test(p)).slice(0, SHELL_NOTE_MAX_RULES);
  if (!listed.length) return undefined;
  const left = patterns.size - listed.length;
  const fileTools = fileToolSentence(rules);
  return [
    `Your shell may run only commands that match your permission rules (\`*\` stands for any text): ${listed.map((p) => `\`${p}\``).join(", ")}.`,
    ...(left ? [`${left} more rules are not listed here, so this list is incomplete.`] : []),
    "Expect any other command to be refused.",
    "In a pipe or a chain (`|`, `&&`, `;`) every command must match a rule: do not put `cd … &&` in front, and do not pipe into a program that no rule allows.",
    ...(fileTools
      ? [fileTools, "File tools cannot move or delete a file: do that only with a command your rules allow. If none does, do not try others: say in your answer what is left to move or delete, and follow the task's instructions on refused commands."]
      : []),
    "`git push` and Keychain (`security`) commands are always refused.",
  ].join(" ");
}
