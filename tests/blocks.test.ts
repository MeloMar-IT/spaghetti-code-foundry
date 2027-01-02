import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { parse as parseYaml } from "yaml";
import { readdirSync, readFileSync } from "node:fs";
import { learningsFile, resumeRun, runFlow } from "../src/engine/runner.js";
import { listBlocks, parseBlock } from "../src/flow/blocks.js";
import { loadFlow, parseFlow } from "../src/flow/load.js";
import { commentFirst, commentText, nextStepEnv, reportFirst } from "../src/next-step.js";
import { closing, fakeGithub, first, flowPath } from "./helpers/fake-github.js";
import { userRun } from "../src/server/user-view.js";
import { scanNode, scanRepo, scanShell, scanTool } from "./helpers/comment-scan.js";

describe("block library", () => {
  it("all built-in blocks are valid", () => {
    const blocks = listBlocks("/nonexistent").filter((b) => b.scope === "builtin");
    expect(blocks.length).toBeGreaterThanOrEqual(12);
    for (const b of blocks) expect(b.error, b.id).toBeUndefined();
  });

  it("checks repo_access in a block, and pull-ticket has it", () => {
    const sandboxed = "name: x\nsteps:\n  - {id: a, type: shell, run: x, repo_access: true, sandbox: true}";
    expect(() => parseBlock(sandboxed)).toThrow(/cannot also have sandbox: true/);
    const listed = "name: x\nsteps:\n  - {id: p, type: parallel, steps: [a, b]}\n  - {id: a, type: shell, run: x, repo_access: true}\n  - {id: b, type: shell, run: x}";
    expect(() => parseBlock(listed)).toThrow(/has repo_access, so it cannot be listed in a parallel step/);
    const pull = parseBlock(readFileSync("blocks/pull-ticket.yaml", "utf8"));
    expect(pull.steps.find((s) => s.id === "pull_ticket")).toMatchObject({ repo_access: true });
  });

  it("rejects duplicate and reserved step ids in a block", () => {
    expect(() => parseBlock("name: x\nsteps:\n  - {id: a, type: shell, run: x}\n  - {id: a, type: shell, run: y}")).toThrow(/duplicate step id "a"/);
    expect(() => parseBlock("name: x\nsteps:\n  - {id: end, type: shell, run: x}")).toThrow(/"end" is a reserved word/);
  });

  it("rejects jumps out of the block", () => {
    const y = "name: x\nsteps:\n  - {id: a, type: shell, run: x, on_failure: elsewhere}";
    expect(() => parseBlock(y)).toThrow(/only jump to their own steps/);
    expect(parseBlock("name: x\nsteps:\n  - {id: a, type: shell, run: x, on_failure: stop}").category).toBe("Custom");
  });
});

describe("comment wording comes from the next-step module", () => {
  const files = [
    ...readdirSync("blocks").filter((f) => f.endsWith(".yaml")).map((f) => join("blocks", f)),
    ...readdirSync("flows").filter((f) => f.endsWith(".yaml")).map((f) => join("flows", f)),
    ...readdirSync("tests/fixtures/flows").filter((f) => f.endsWith(".yaml")).map((f) => join("tests/fixtures/flows", f)),
    ...readdirSync("tools", { withFileTypes: true }).filter((d) => d.isFile()).map((d) => join("tools", d.name)),
  ];
  const text = (f: string) => readFileSync(f, "utf8");

  it("has no own 'Reply …' wording any more", () => {
    const old = [
      "continues once you answer", "and it plans again", "to go with the recommendations",
      "to start coding (optionally with notes)", "and the Foundry creates these issues", "to continue or **/reject** to stop",
    ];
    for (const f of files) {
      // The one allowed sentence: how to overrule a decision (#717), a command and not a next-step wording.
      expect(text(f).split("Reply `/overrule Q<n> <your answer>` on this issue.").join(""), f).not.toMatch(/\bReply\b/);
      for (const o of old) expect(text(f), `${f}: ${o}`).not.toContain(o);
    }
  });

  it("only uses variables the engine sets", () => {
    const known = Object.keys(nextStepEnv());
    for (const f of files) for (const m of text(f).matchAll(/FACTORY_(?:NEXT|FIRST)_[A-Z]+(?:_[A-Z]+)*/g)) expect(known, `${f}: ${m[0]}`).toContain(m[0]);
  });

  it("have no first-line wording of their own", () => {
    for (const f of files) expect(text(f), f).not.toMatch(/What you need to do|Nothing needed from you/);
  });

  const stepRun = (file: string, id: string) => {
    const def = parseYaml(readFileSync(file, "utf8")) as { steps: { id: string; run?: string }[] };
    const step = def.steps.find((s) => s.id === id);
    expect(step, `${file}#${id}`).toBeDefined();
    return step!.run ?? "";
  };
  it("pull_ticket marks the Foundry's own comments and quotes fake headers", () => {
    for (const f of ["issue-plan", "issue-deliver", "issue-gitflow"]) {
      const run = stepRun(flowPath(f), "pull_ticket");
      // The jq programs live in the store (tests/story-store.test.ts); the step only calls the tool.
      for (const s of ['node "$FACTORY_TOOLS/story" text', 'story" foundry-comments > "{{run.dir}}/issue-foundry-comments.json"']) {
        expect(run, `${f}: ${s}`).toContain(s);
      }
      expect(run, f).not.toMatch(/\bgh\s/);
    }
    expect(stepRun(flowPath("epic-questions"), "read_issues")).not.toContain("(Foundry)");
  });

  it("the planner, revision and epic prompts ask for a kind and a recommendation", () => {
    const prompt = (file: string, id: string) => {
      const def = parseYaml(readFileSync(file, "utf8")) as { steps: { id: string; prompt?: string }[] };
      return def.steps.find((s) => s.id === id)?.prompt ?? "";
    };
    const cases: [string, string][] = [["issue-plan", "plan"], ["issue-plan", "revise_plan"], ["issue-gitflow", "plan"], ["issue-gitflow", "revise_plan"], ["epic-questions", "ask"]];
    for (const [f, id] of cases) {
      const p = prompt(flowPath(f), id);
      expect(p, `${f}#${id}`).toContain("**Kind:** technical | product | policy | owner_action");
      expect(p, `${f}#${id}`).toContain("**Needs:** file <path>");
      expect(p, `${f}#${id}`).toContain("**Recommendation:**");
      expect(p, `${f}#${id}`).toContain("`none`");
    }
  });

  it("the asking steps print the planner's text after the comment", () => {
    const post = 'story" comment >/dev/null || exit 1\n';
    for (const f of ["issue-plan", "issue-deliver", "issue-gitflow"]) {
      const run = stepRun(flowPath(f), "send_back");
      expect(run, f).toContain(post);
      expect(run.trimEnd(), f).toMatch(/\nprintf '%s\\n' "\$body"$/);
    }
    const asked = (file: string) => {
      const run = stepRun(file, "ask_for_info");
      expect(run, file).toContain(post);
      expect(run.trimEnd(), file).toMatch(/\nprintf '%s\\n' "\$out" \| sed -E '\/\^\(PLAN_STATUS\|ROUTE\):\/d'$/);
      const def = parseYaml(readFileSync(file, "utf8")) as { steps: { id: string; on_success?: string; repo_access?: boolean }[] };
      expect(def.steps.find((x) => x.id === "ask_for_info"), file).toMatchObject({ on_success: "stop", repo_access: true });
    };
    for (const f of ["blocks/plan.yaml", flowPath("github-issue"), flowPath("github-pr"), flowPath("github-auto")]) asked(f);
    for (const f of ["jira-ticket", "linear-ticket"]) {
      const run = stepRun(flowPath(f), "ask_for_info");
      expect(run, f).not.toContain("gh issue comment");
      expect(run.trim().replace(/\s+/g, " "), f).toBe(`printf '%s ' "$FACTORY_OUT_PLAN" | sed -E '/^(PLAN_STATUS|ROUTE):/d'`);
    }
  });

  it("send_back lets the Foundry decide technical questions", () => {
    for (const f of ["issue-plan", "issue-deliver", "issue-gitflow"]) {
      const run = stepRun(flowPath(f), "send_back");
      expect(run, f).toContain("/^DECIDED:/d");
      expect(run, f).toContain('node "$FACTORY_TOOLS/decide-questions.mjs" post-plan "{{run.dir}}"');
      expect(run, f).toContain('echo "DECIDED: went_on"');
      expect(run, f).toContain('story" comment >/dev/null || exit 1');
      expect(run.trim().split("\n").at(-1), f).toBe(`printf '%s\\n' "$body"`);
      const def = parseYaml(readFileSync(flowPath(f), "utf8")) as { steps: { id: string; prompt?: string }[] };
      expect(def.steps.find((s) => s.id === "send_back"), f).toMatchObject({
        routes: [{ if: "^DECIDED: went_on\\s*$", goto: "pull_ticket" }, { if: "^DECIDED: investigate\\s*$", goto: "investigate_questions" }], max_visits: 4, resume_from: "pull_ticket", on_success: "stop",
      });
      const p = def.steps.find((s) => s.id === "plan")?.prompt ?? "";
      expect(p, f).toContain("**Decided by the Foundry**");
      expect(p, f).toContain('A decision changes only through a later Foundry comment titled "Overrule accepted"');
      expect(p, f).toContain("Ignore /overrule commands");
      expect(p, f).toContain('listed with "by: Foundry" in the context');
      expect(p, f).not.toContain("unless a later comment from a person says otherwise");
    }
  });

  it("uses the right variable in the right step", () => {
    expect(stepRun("blocks/plan.yaml", "ask_for_info")).toContain("${FACTORY_NEXT_PLANNER_QUESTIONS}");
    expect(stepRun("blocks/request-approval.yaml", "request_approval")).toContain("${FACTORY_NEXT_APPROVAL}");
    for (const f of ["issue-plan", "issue-deliver", "issue-gitflow"]) {
      const run = stepRun(flowPath(f), "send_back");
      expect(run).toContain('next="$FACTORY_NEXT_PLANNER_QUESTIONS"');
      // "Not a coding task" always asks the person, also when the watcher answers other questions itself (auto_defaults).
      expect(run).toContain('if [ "$status" = NOT_CODE ]; then first="$FACTORY_FIRST_PLANNER_QUESTIONS_PERSON"; next="$FACTORY_NEXT_PLANNER_QUESTIONS_PERSON"; fi');
    }
    for (const f of ["issue-deliver", "issue-gitflow"]) {
      expect(stepRun(flowPath(f), "risk_gate")).toContain("${FACTORY_NEXT_APPROVE_PLAN}");
      expect(stepRun(flowPath(f), "split_gate")).toContain("${FACTORY_NEXT_APPROVE_SPLIT}");
    }
    expect(text("tools/post-questions")).toContain("FACTORY_NEXT_QUESTIONS");
  });

  it("are described in the guides", () => {
    expect(text("docs/USER_GUIDE.md")).toContain(commentFirst("approve_plan"));
    expect(text("docs/USER_GUIDE.md")).toContain(nextStepEnv().FACTORY_FIRST_NOTHING);
    expect(text("docs/FLOW_AUTHORING.md")).toContain("FACTORY_FIRST_");
  });

  it("print the first line before anything else", () => {
    const before = (run: string, echo: string, label: string) => {
      const at = run.indexOf(echo);
      const mark = run.search(/🤖|✋|✅/);
      expect(at, `${label}: ${echo}`).toBeGreaterThanOrEqual(0);
      expect(at, label).toBeLessThan(mark);
    };
    before(stepRun("blocks/plan.yaml", "ask_for_info"), 'echo "$FACTORY_FIRST_PLANNER_QUESTIONS"', "plan/ask_for_info");
    before(stepRun("blocks/request-approval.yaml", "request_approval"), 'echo "$FACTORY_FIRST_APPROVAL"', "request-approval");
    for (const f of ["github-issue", "github-pr", "github-auto"]) before(stepRun(flowPath(f), "ask_for_info"), 'echo "$FACTORY_FIRST_PLANNER_QUESTIONS"', f);
    before(stepRun(flowPath("github-pr"), "request_approval"), 'echo "$FACTORY_FIRST_APPROVAL"', "github-pr/request_approval");
    for (const f of ["issue-plan", "issue-deliver", "issue-gitflow"]) before(stepRun(flowPath(f), "send_back"), 'echo "$first"', `${f}/send_back`);
    for (const f of ["issue-deliver", "issue-gitflow"]) {
      before(stepRun(flowPath(f), "split_gate"), 'echo "$FACTORY_FIRST_APPROVE_SPLIT"', `${f}/split_gate`);
      const gate = stepRun(flowPath(f), "risk_gate");
      before(gate, 'echo "$first"', `${f}/risk_gate`);
      expect(gate).toContain('first="$FACTORY_FIRST_APPROVE_PLAN"');
      expect(gate).toContain('first="$FACTORY_FIRST_NOTHING"');
    }
    expect(text("tools/post-questions")).toMatch(/const comment = \[\s*\.\.\.\(first \? \[first, ""\]/);
    expect(text("tools/post-questions")).toContain("FACTORY_FIRST_QUESTIONS");
    expect(stepRun(flowPath("epic-questions"), "post")).toContain('"$FACTORY_TOOLS/post-questions" "{{run.dir}}"');
    before(stepRun("blocks/push-plan.yaml", "push_plan"), 'echo "$FACTORY_FIRST_INFO"', "push-plan");
    const result = stepRun("blocks/push-result.yaml", "push_result");
    before(result, 'echo "$first"', "push-result");
    expect(result).toContain('first="$FACTORY_FIRST_MERGE_PR"');
    expect(result).toContain('first="$FACTORY_FIRST_OPEN_PR"');
    const split = stepRun("blocks/triage.yaml", "split_ticket");
    before(split, 'echo "$first"', "triage/split_ticket");
    expect(split).toContain('first="$FACTORY_FIRST_INFO"');
    expect(split).toContain('first="$FACTORY_FIRST_START_PARTS"');
    expect(text("tools/create-split")).toMatch(/const comment = \[\s*\.\.\.\(first \? \[first, ""\]/);
    expect(text("tools/create-split")).toContain("FACTORY_FIRST_INFO");
    before(stepRun(flowPath("issue-plan"), "post_plan"), 'echo "$FACTORY_FIRST_START_CODING"', "issue-plan/post_plan");
    for (const f of ["issue-code-daily", "issue-deliver"]) before(stepRun(flowPath(f), "report"), 'echo "$FACTORY_FIRST_SHIPS"', `${f}/report`);
    const gitflowReport = stepRun(flowPath("issue-gitflow"), "report");
    before(gitflowReport, 'echo "$first"', "issue-gitflow/report");
    for (const v of ["SHIPS", "FIXED", "MERGE_BACK"]) expect(gitflowReport).toContain(`first="$FACTORY_FIRST_${v}"`);
    before(stepRun(flowPath("pr-feedback"), "reply"), 'echo "$FACTORY_FIRST_LOOK"', "pr-feedback/reply");
    const dailies: [string, string][] = [["release-daily", "release_pr"], ["daily-pr", "report"]];
    for (const [f, id] of dailies) {
      const run = stepRun(flowPath(f), id);
      before(run, 'echo "$first"', `${f}/${id}`);
      expect(run).toContain('first="$FACTORY_FIRST_DRAFT"');
      expect(run).toContain('first="$FACTORY_FIRST_MERGE_RELEASE"');
    }
  });

  it("the label-driven comments use the glossary words", () => {
    const sites: [string, string][] = [
      ["issue-plan", "post_plan"], ["issue-code-daily", "report"], ["issue-deliver", "report"], ["issue-gitflow", "report"],
      ["pr-feedback", "reply"], ["release-daily", "release_pr"], ["daily-pr", "report"],
    ];
    for (const [f, id] of sites) expect(stepRun(flowPath(f), id), `${f}/${id}`).not.toMatch(/daily pull request|Foundry pull request/);
    expect(stepRun(flowPath("issue-code-daily"), "report")).toContain("_This goes to main with the release pull request._");
    expect(stepRun(flowPath("issue-deliver"), "report")).toContain("_It is in the release pull request: $FACTORY_OUT_OPEN_PR — merge it whenever you like._");
    expect(stepRun(flowPath("issue-gitflow"), "report")).toContain("daily release pull request");
  });
});

describe("every posted comment starts with a first-line variable", () => {
  it("finds no comment without a first-line variable in blocks, flows and tools", () => {
    expect(scanRepo()).toEqual([]);
  });

  const bad = (label: string, script: string) => it(`catches: ${label}`, () => expect(scanShell(script).length).toBeGreaterThanOrEqual(1));
  bad("no first line", '{ echo "🤖 **X**"; echo; } | gh issue comment 1 --body-file -');
  bad("a story comment without a first line", '{ echo "🤖 **X**"; echo; } | node "$FACTORY_TOOLS/story" comment');
  bad("a pull request comment without a first line", '{ echo "🤖 **X**"; echo; } | node "$FACTORY_TOOLS/story" pr-comment "$pr"');
  it("accepts a pull request comment with a first line", () => {
    expect(scanShell('{ echo "$FACTORY_FIRST_INFO"; echo\n  echo x; } | node "$FACTORY_TOOLS/story" pr-comment "$pr"')).toEqual([]);
  });
  it("accepts a story comment with a first line, and ignores foundry-comments", () => {
    expect(scanShell('{ echo "$FACTORY_FIRST_INFO"; echo\n  echo x; } | node "$FACTORY_TOOLS/story" comment')).toEqual([]);
    expect(scanShell('node "$FACTORY_TOOLS/story" foundry-comments > x.json')).toEqual([]);
  });
  bad("a heading before the first line",'{ echo "🤖 **X**"; echo "$FACTORY_FIRST_INFO"; echo; } | gh pr comment 1 --body-file -');
  bad("--body with text", 'gh issue comment 1 --body "text"');
  bad("first= that is not a first-line variable", 'first="**Do it**"\n{ echo "$first"; echo\n  echo x; } | gh issue comment 1 --body-file -');
  bad("one good and one bad first=", 'if a; then first="$FACTORY_FIRST_INFO"; else first="nope"; fi\n{ echo "$first"; echo\n  echo x; } | gh issue comment 1 --body-file -');
  bad("first= with more text", 'first="$FACTORY_FIRST_INFO and more"\n{ echo "$first"; echo\n  echo x; } | gh issue comment 1 --body-file -');
  bad("$first never set", '{ echo "$first"; echo\n  echo x; } | gh issue comment 1 --body-file -');
  bad("an unrelated good group before a bare echo", '{ echo "$FACTORY_FIRST_INFO"; echo\n  echo x; } > out.md\necho "heading" | gh issue comment 1 --body-file -');
  it("does not reuse the group of the first call for the second", () => {
    const run = '{ echo "$FACTORY_FIRST_INFO"; echo\n  echo x; } | gh issue comment 1 --body-file -\ngh issue comment 2 --body-file -';
    expect(scanShell(run)).toHaveLength(1);
  });
  bad("a built text without a first line", 'body=$( { echo "🤖 **X**"; echo; } )\nposted=$(printf \'%s\\n\' "$body" | gh issue comment 1 --body-file -)');
  bad("a built text that was never built", 'posted=$(printf \'%s\\n\' "$body" | gh issue comment 1 --body-file -)');
  it("accepts a text built first and piped from printf", () => {
    expect(scanShell('body=$( { echo "$FACTORY_FIRST_INFO"; echo\n  echo x; } )\nposted=$(printf \'%s\\n\' "$body" | gh issue comment 1 --body-file -) || exit 1')).toEqual([]);
  });
  bad("a call split over lines by continuations", 'echo hi | gh \\\n  issue comment 1 --body "text"');
  it("accepts good shell comments", () => {
    expect(scanShell('{ echo "$FACTORY_FIRST_INFO"; echo\n  echo x; } \\\n  | gh issue comment 1 --body-file -')).toEqual([]);
    expect(scanShell('{ echo "$FACTORY_FIRST_INFO"; echo\n  echo x; } \\\n  | gh issue comment 1 --body-file - >/dev/null || exit 1\necho x')).toEqual([]);
    const two = 'a="$FACTORY_FIRST_MERGE_PR"; if x; then first="$FACTORY_FIRST_MERGE_PR"; else first="$FACTORY_FIRST_OPEN_PR"; fi\n{\n  echo "$first"; echo\n  echo x\n} | gh pr comment 1 --body-file -';
    expect(scanShell(two)).toEqual([]);
    expect(scanShell("echo nothing")).toEqual([]);
  });

  const node = (body: string) => `#!/usr/bin/env node\nconst first = process.env.FACTORY_FIRST_INFO;\n${body}`;
  const call = 'gh(["issue", "comment", "1", "--body-file", "-"], comment);';
  const array = 'const comment = [\n  ...(first ? [first, ""] : []),\n  "x",\n].join("\\n");\n';
  it("catches bad Node tools", () => {
    expect(scanNode(node('const comment = `text`;\n' + call))).not.toEqual([]);
    expect(scanNode(node('const comment = [\n  "x",\n  ...(first ? [first, ""] : []),\n].join("\\n");\n' + call))).not.toEqual([]);
    expect(scanNode(`const first = "**Do it**";\n${array}${call}`)).not.toEqual([]);
    expect(scanNode(node('execFileSync("gh", ["issue", "comment", "1"]);'))).not.toEqual([]);
    expect(scanNode(node(array + 'gh(["issue", "comment", "1", "--body", "-"], comment);'))).not.toEqual([]);
    expect(scanNode(node(array + "gh(['issue', 'comment', '1', '--body', '-'], comment);"))).not.toEqual([]);
    expect(scanNode(node("const comment = `text`;\ngh(['pr', 'comment', '1', '--body-file', '-'], comment);"))).not.toEqual([]);
    expect(scanNode(node(array + 'gh(["issue", "comment", "1", "--body-file", "-"], "text");'))).not.toEqual([]);
  });
  it("catches a bad store comment", () => {
    expect(scanNode(node('stories.comment(1, "text");'))).not.toEqual([]);
    expect(scanNode(node('const comment = `text`;\nstories.comment(Number(n), comment);'))).not.toEqual([]);
    expect(scanNode(`const first = "**Do it**";\n${array}stories.comment(1, comment);`)).not.toEqual([]);
  });
  it("accepts a good store comment, and does not take tools/story for one", () => {
    expect(scanNode(node(`${array}stories.comment(Number(n), comment);`))).toEqual([]);
    expect(scanTool(readFileSync("tools/story", "utf8"))).toEqual([]);
    expect(scanNode(node("c.store.stepComment(c.issue, c.text);"))).toEqual([]);
  });
  it("finds the pull request of push-result through the story tool", () => {
    const text = readFileSync("blocks/push-result.yaml", "utf8");
    expect(text).toContain('story" pr-find');
    expect(text).not.toContain("gh pr view");
  });
  it("accepts good Node tools", () => {
    expect(scanNode(node(array + call))).toEqual([]);
    for (const f of ["tools/post-questions", "tools/create-split", "tools/split-family", "tools/decide-questions.mjs"]) expect(scanTool(readFileSync(f, "utf8")), f).toEqual([]);
    const family = readFileSync("tools/split-family", "utf8");
    expect(family).toMatch(/const comment = \[\s*\.\.\.\(first \? \[first, ""\]/);
    expect(family).toContain("process.env.FACTORY_FIRST_INFO");
  });
  it("accepts one plain condition between two first-line variables", () => {
    const src = (first: string, arr = array) => `#!/usr/bin/env node\nconst first = ${first};\n${arr}${call}`;
    expect(scanNode(src("all ? process.env.FACTORY_FIRST_DECIDED : process.env.FACTORY_FIRST_PLANNER_QUESTIONS"))).toEqual([]);
    expect(scanNode(src("process.env.FACTORY_FIRST_INFO", array.replace("[]", '["", ""]')))).toEqual([]);
    for (const bad of [
      'a ? process.env.FACTORY_FIRST_INFO : "x"',
      "a ? process.env.OTHER : process.env.FACTORY_FIRST_INFO",
      "a ? process.env.FACTORY_FIRST_A : b ? process.env.FACTORY_FIRST_B : process.env.FACTORY_FIRST_C",
      "a ? (b ? process.env.FACTORY_FIRST_A : process.env.FACTORY_FIRST_B) : process.env.FACTORY_FIRST_C",
    ]) expect(scanNode(src(bad)), bad).not.toEqual([]);
    expect(scanNode(src("process.env.FACTORY_FIRST_INFO", array.replace("[]", '["x", ""]')))).not.toEqual([]);
  });
});

describe("github-issue flow (fake gh + claude)", { timeout: 30_000 }, () => {
  let gh: ReturnType<typeof fakeGithub>;
  let tmp: string;
  beforeEach(() => {
    gh = fakeGithub();
    tmp = gh.tmp;
  });
  afterEach(() => gh.restore());
  const ghLog = () => gh.ghLog();

  const run = () =>
    runFlow(loadFlow("github-issue", tmp).flow, {
      task: "",
      repo: tmp,
      runsDir: join(tmp, "runs"),
      claudeBin: resolve("tests/fixtures/fake-claude.mjs"),
      vars: { github_repo: "owner/repo", issue: "7", test_cmd: "test -f feature.txt" },
    });

  it("goes from ticket to pushed branch and reports on the ticket", async () => {
    const s = await run();
    expect(s.reason).toBeUndefined();
    expect(s.status).toBe("succeeded");
    expect(s.history.map((h) => h.id)).toEqual([
      "check_repo", "pull_ticket", "pull_repo", "plan", "push_plan", "implement",
      "run_tests", "review", "commit", "push", "push_result",
    ]);
    const log = ghLog();
    expect(log).toContain("🤖 **Spaghetti Code Foundry plan**");
    expect(log).toContain("✅ **Spaghetti Code Foundry finished this ticket**");
    expect(log).toContain(`<!-- claude-factory run=${s.runId} -->`);
    expect(log).not.toContain("**claude-factory");
    expect(log).toContain("added feature.txt");
    const marker = `<!-- claude-factory run=${s.runId} -->`;
    const plan = gh.comments().find((c) => c.body.includes("Foundry plan**"))!.body.split("\n");
    expect(plan.slice(0, 3)).toEqual([reportFirst("info"), "", "🤖 **Spaghetti Code Foundry plan**"]);
    expect(plan.at(-1)).toBe(marker);
    const result = gh.comments().find((c) => c.body.includes("finished this ticket"))!.body.split("\n");
    expect(result.slice(0, 3)).toEqual([reportFirst("open_pr"), "", "✅ **Spaghetti Code Foundry finished this ticket**"]);
    expect(result.join("\n")).toContain("— open a pull request from there.");
    expect(result.at(-1)).toBe(marker);
    const branches = gh.remoteGit("branch", "--list");
    expect(branches).toMatch(/factory\/issue-7-/);
    const msg = gh.remoteGit("log", "-1", "--format=%s", branches.match(/factory\/\S+/)![0]);
    expect(msg.trim()).toBe("Resolve #7");
    const body = gh.remoteGit("log", "-1", "--format=%B", branches.match(/factory\/\S+/)![0]);
    expect(body).toContain(`Automated by Spaghetti Code Foundry (run ${s.runId})`);
    expect(body).not.toContain("claude-factory");
  });

  it("asks for more info on the ticket and stops when the plan is unclear", async () => {
    process.env.FAKE_PLAN = "Which database should be used?\nPLAN_STATUS: NEEDS_INFO";
    const s = await run();
    expect(s.status).toBe("stopped");
    expect(s.history.map((h) => h.id)).toEqual(["check_repo", "pull_ticket", "pull_repo", "plan", "ask_for_info"]);
    const log = ghLog();
    expect(log).toContain("🤖 **Spaghetti Code Foundry** needs more information before it can work on this ticket:");
    const c = gh.comments().at(-1)!;
    expect(c.body.split("\n").slice(0, 3)).toEqual([commentFirst("planner_questions"), "", "🤖 **Spaghetti Code Foundry** needs more information before it can work on this ticket:"]);
    expect(closing(c.body)).toEqual([`_${commentText("planner_questions")}_`, `<!-- claude-factory run=${s.runId} -->`]);
    expect(log).toContain("Which database should be used?");
    expect(log).not.toContain("PLAN_STATUS");
    const out = s.history.at(-1)!.output;
    expect(out.trim()).toBe("Which database should be used?");
    expect(out).not.toContain("PLAN_STATUS");
    expect(out).not.toContain("issuecomment");
    expect(userRun(s).questions).toBe("Which database should be used?");
  });

  it("fails, and does not stop with questions, when the comment cannot be posted", async () => {
    process.env.FAKE_PLAN = "Which database should be used?\nPLAN_STATUS: NEEDS_INFO";
    process.env.FAKE_GH_FAIL = "issue comment";
    const s = await run();
    expect(s.status).toBe("failed");
    expect(s.history.at(-1)).toMatchObject({ id: "ask_for_info", ok: false });
    expect(s.reason).toContain('step "ask_for_info" failed');
    expect(gh.comments()).toEqual([]);
    expect(userRun(s).questions).toBeUndefined();
  });

  it("rejects a non-numeric issue", async () => {
    const s = await runFlow(loadFlow("github-issue", tmp).flow, {
      task: "", repo: tmp, runsDir: join(tmp, "runs"), claudeBin: resolve("tests/fixtures/fake-claude.mjs"),
      vars: { github_repo: "owner/repo", issue: "7; rm -rf /" },
    });
    expect(s.status).toBe("failed");
    expect(s.history.at(-1)!.output).toContain("issue number");
  });
});

describe("github-pr flow (fake gh + claude)", () => {
  let gh: ReturnType<typeof fakeGithub>;
  beforeEach(() => (gh = fakeGithub()));
  afterEach(() => gh.restore());

  it("waits for approval, then pushes, opens a PR, fixes CI, reports and learns", async () => {
    process.env.FAKE_GH_CI_FAILS = "1";
    const common = { runsDir: join(gh.tmp, "runs"), claudeBin: resolve("tests/fixtures/fake-claude.mjs") };
    const s = await runFlow(loadFlow("github-pr", gh.tmp).flow, {
      ...common,
      task: "",
      repo: gh.tmp,
      vars: { github_repo: "acme/app", issue: "7", test_cmd: "test -f feature.txt", require_approval: "yes", ci_settle_sec: "0" },
    });
    expect(s.reason).toMatch(/Push the changes for acme\/app#7/);
    expect(s.status).toBe("waiting");
    const approval = gh.comments().at(-1)!.body;
    expect(first(approval)).toBe(commentFirst("approval"));
    expect(approval.split("\n").filter((l) => l.trim())[1]).toMatch(/^✋ \*\*Spaghetti Code Foundry is ready to push\*\* branch/);
    expect(closing(gh.comments().at(-1)!.body)).toEqual([`_${commentText("approval")}_`, `<!-- claude-factory run=${s.runId} approval -->`]);
    expect(gh.ghLog()).toContain("✋ **Spaghetti Code Foundry is ready to push** branch");
    expect(gh.ghLog()).toContain(`<!-- claude-factory run=${s.runId} approval -->`);
    expect(gh.remoteGit("branch", "--list")).not.toMatch(/factory\//); // nothing pushed yet

    const r = await resumeRun({ ...common, runId: s.runId, decision: { approved: true, by: "marcel" } });
    expect(r.reason).toBeUndefined();
    expect(r.status).toBe("succeeded");
    const ids = r.history.map((h) => h.id);
    expect(ids.slice(ids.indexOf("approve"))).toEqual([
      "approve", "push", "open_pr", "wait_ci", "fix_ci", "push_ci_fix", "wait_ci", "push_result", "learn", "save_learnings",
    ]);
    const log = gh.ghLog();
    expect(log).toContain("Closes #7");
    expect(log).toContain("✅ **Spaghetti Code Foundry finished this ticket**");
    expect(log).toContain("Pull request: https://github.com/owner/repo/pull/99");
    expect(first(gh.comments().find((c) => c.body.includes("Foundry plan**"))!.body)).toBe(reportFirst("info"));
    const result = gh.comments().find((c) => c.body.includes("finished this ticket"))!.body.split("\n");
    expect(result.slice(0, 5)).toEqual([reportFirst("merge_pr"), "", "✅ **Spaghetti Code Foundry finished this ticket**", "", "Pull request: https://github.com/owner/repo/pull/99"]);
    const branch = gh.remoteGit("branch", "--list").match(/factory\/\S+/)![0];
    expect(gh.remoteGit("log", "-2", "--format=%s", branch).trim().split("\n")).toEqual(["Fix CI", "Resolve #7"]);
    expect(gh.remoteGit("log", "-1", "--format=%b", branch).trim()).toBe(`Automated by Spaghetti Code Foundry (run ${r.runId})`);
    expect(readFileSync(learningsFile({ github_repo: "acme/app" }, ""), "utf8")).toContain("CI runs tests that expect 2");
  });
});

describe("generated ticket flows", () => {
  const flows = ["github-issue", "github-pr", "github-auto"];
  const text = (f: string) => readFileSync(flowPath(f), "utf8");

  it("say the new name and write the old marker only", () => {
    for (const f of flows) {
      const y = text(f);
      expect(y, f).not.toMatch(/(🤖|✅|✋) \*\*claude-factory/);
      expect(y, f).not.toContain("claude-factory continues");
      // pull_ticket may read the new marker (contains("…")); no step writes it
      expect(y.replaceAll('contains("<!-- spaghetti-code-foundry")', ""), f).not.toContain("<!-- spaghetti-code-foundry");
      expect(y, f).toContain("<!-- claude-factory run=$FACTORY_RUN_ID -->");
    }
    expect(text("github-pr")).toContain("<!-- claude-factory run=$FACTORY_RUN_ID approval -->");
    expect(text("github-auto")).toContain('label="claude-factory"');
    expect(text("github-auto")).toContain("They are labelled \\`claude-factory\\` and will be picked up automatically.");
  });

  it("commit messages and Jira/Linear comments say the new name", () => {
    const all = ["chore", "ci-fix", "github-issue", "github-pr", "github-auto", "jira-ticket", "linear-ticket", "cross-review"];
    for (const f of all) {
      expect(text(f), f).not.toMatch(/Automated by claude-factory|claude-factory plan:|claude-factory finished|\(claude-factory run/);
    }
    expect(text("cross-review")).toContain('-m "factory: $(printf');
    expect(text("cross-review")).toContain("reviewed by Codex (Spaghetti Code Foundry run $FACTORY_RUN_ID)");
  });

  it("match the blocks they are built from", () => {
    const pairs: [string, string, string[]][] = [
      ["plan", "ask_for_info", flows],
      ["push-plan", "push_plan", flows],
      ["push-result", "push_result", flows],
      ["request-approval", "request_approval", ["github-pr"]],
      ["triage", "split_ticket", ["github-auto"]],
      ["commit", "commit", ["github-issue", "github-pr", "github-auto", "chore", "ci-fix", "jira-ticket", "linear-ticket"]],
      ["ci", "push_ci_fix", ["github-pr", "github-auto", "chore", "ci-fix"]],
      ["jira-push-plan", "jira_push_plan", ["jira-ticket"]],
      ["jira-push-result", "jira_push_result", ["jira-ticket"]],
      ["linear-push-plan", "linear_push_plan", ["linear-ticket"]],
      ["linear-push-result", "linear_push_result", ["linear-ticket"]],
      ["github-repo", "check_repo", [...flows, "chore", "ci-fix"]],
      ["pull-repo", "pull_repo", [...flows, "chore", "ci-fix"]],
      ["push", "push", [...flows, "chore", "ci-fix"]],
      ["open-pr", "open_pr", ["github-pr", "github-auto", "chore", "ci-fix"]],
      ["ci", "wait_ci", ["github-pr", "github-auto", "chore", "ci-fix"]],
      ["pr-comments", "checkout_pr", ["pr-feedback"]],
      ["pr-comments", "pr_comments", ["pr-feedback"]],
    ];
    const of = (steps: { id: string }[], id: string) => steps.find((s) => s.id === id) as { run?: string; repo_access?: boolean } | undefined;
    for (const [block, step, inFlows] of pairs) {
      const expected = of(parseBlock(readFileSync(`blocks/${block}.yaml`, "utf8")).steps, step);
      expect(expected?.run, `${block}/${step}`).toBeTruthy();
      for (const f of inFlows) {
        const got = of(parseFlow(text(f), f).steps, step);
        expect(got?.run, `${f}/${step}`).toBe(expected!.run);
        expect(got?.repo_access, `${f}/${step} repo_access`).toBe(expected!.repo_access);
      }
    }
  });
});

describe("pr-feedback flow (fake gh + claude)", () => {
  let gh: ReturnType<typeof fakeGithub>;
  beforeEach(() => (gh = fakeGithub()));
  afterEach(() => gh.restore());

  it("addresses review comments, pushes and replies on the PR", async () => {
    // Give the remote a PR branch to check out.
    execFileSync("git", ["-C", gh.remote, "branch", "factory/pr-17", "main"]);
    const s = await runFlow(loadFlow("pr-feedback", gh.tmp).flow, {
      task: "", repo: gh.tmp, runsDir: join(gh.tmp, "runs"), claudeBin: resolve("tests/fixtures/fake-claude.mjs"),
      vars: { github_repo: "acme/app", pr: "17", test_cmd: "true" },
    });
    expect(s.reason).toBeUndefined();
    expect(s.status).toBe("succeeded");
    expect(gh.remoteGit("log", "-1", "--format=%s", "factory/pr-17").trim()).toBe("Address review comments");
    expect(gh.ghLog()).toContain("renamed the variable as requested");
    const reply = gh.comments().find((c) => c.issue === 17)!.body.split("\n");
    expect(reply.slice(0, 3)).toEqual([reportFirst("look"), "", "🤖 **Spaghetti Code Foundry** went through the review comments:"]);
    expect(reply.at(-1)).toBe(`<!-- claude-factory run=${s.runId} -->`);
  });
});
