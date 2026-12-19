import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { KEY_MISSING, KEY_UNREADABLE } from "../src/auth/repos.js";
import {
  APP_BROKEN_RUN, APP_FAILED_RUN, APP_NOT_INSTALLED_RUN, APP_NOT_SET_UP_RUN, APP_RATE_LIMIT_RUN, APP_REFUSED_RUN, APP_TOKEN_EXPIRED, APP_UNREACHABLE_RUN,
  DEPLOY_KEY_NO_GH, KEY_NOT_READY, KEY_REFUSED_RUN, NO_COMMIT_IDENTITY, SIGN_IN_NOT_REMOVED,
} from "../src/engine/guards.js";
import { RUN_CONTAINER_HINT } from "../src/containers/run-steps.js";
import { RESTART_INTERRUPTED } from "../src/engine/running.js";
import { errorLine, explainError, isCantReachGitHub, isRestartStop, isTemporaryGitHubError, isTimedOut, matchesRule, outputErrorLines, type ErrorAbout } from "../src/errors.js";

type Row = [string, string, ErrorAbout, string, boolean?];
const WHY_GENERAL = "the error is not one the Foundry can explain";

const CONNECTION = ["The watcher can't reach GitHub", "watcher", "GitHub did not answer or did not let it in"] as const;

describe("a run the Foundry stopped for an update or a restart", () => {
  it("is explained as such, also when a step wraps the reason", () => {
    for (const text of [RESTART_INTERRUPTED, `step "build" failed: ${RESTART_INTERRUPTED}`]) {
      expect(explainError(text)).toMatchObject({ what: "The Foundry stopped the run for an update or a restart", why: "it goes on after the restart", todo: "Nothing — it goes on by itself after the restart" });
      expect(explainError(text, "run", true).todo).toBe("Nothing — it goes on by itself after the restart");
    }
  });

  it("does not explain another cancel or a watcher error that way", () => {
    expect(explainError("cancelled by user").why).toBe(WHY_GENERAL);
    expect(explainError(RESTART_INTERRUPTED, "watcher").why).toBe(WHY_GENERAL);
    expect(isRestartStop("cancelled by user")).toBe(false);
    expect(isRestartStop(undefined)).toBe(false);
  });
});

describe("a start-of-text pattern among others", () => {
  it("counts only at the start", () => {
    expect(explainError("cannot access the repository", "watcher").what).toBe(CONNECTION[0]);
    expect(explainError("the user cannot access the repository", "watcher").why).toBe(WHY_GENERAL);
    expect(explainError("signed out — the Claude Code login has expired").why).toBe("the Foundry has no AI sign-in");
    expect(explainError("was signed out — the Claude Code login has expired").why).toBe(WHY_GENERAL);
    expect(explainError("x: OAuth token has expired").why).toBe("the Foundry has no AI sign-in");
  });
});

describe("outputErrorLines", () => {
  const noise = Array.from({ length: 6 }, (_, i) => `step ${i} ok`).join("\n");

  it("picks error-class names and npm ERR! lines, also when plain lines follow", () => {
    expect(outputErrorLines(`start\nAssertionError: expected 2 to be 3\n${noise}\n`)).toEqual(["AssertionError: expected 2 to be 3"]);
    expect(outputErrorLines(`npm ERR! Missing script: build\n${noise}\n`)).toEqual(["npm ERR! Missing script: build"]);
    expect(outputErrorLines("x\ncannot find module\nfatal: not found\nmore\n")).toEqual(["cannot find module", "fatal: not found"]);
  });

  it("keeps output order, at most max lines (the last ones), and no repeats", () => {
    const out = "error one\nerror two\nerror two\nerror three\nerror four\nerror five\n";
    expect(outputErrorLines(out)).toEqual(["error two", "error three", "error four", "error five"]);
    expect(outputErrorLines(out, 2)).toEqual(["error four", "error five"]);
  });

  it("drops repeats before the cap, so a repeated line does not hide a distinct cause", () => {
    const out = "cannot find module\nnpm ERR! failed\nnpm ERR! failed\nnpm ERR! failed\nnpm ERR! failed\n";
    expect(outputErrorLines(out)).toEqual(["cannot find module", "npm ERR! failed"]);
  });

  it("falls back to the last 2 non-empty lines, and gives nothing for no output", () => {
    expect(outputErrorLines("a\n\nb\n\nc\n")).toEqual(["b", "c"]);
    expect(outputErrorLines("")).toEqual([]);
    expect(outputErrorLines(undefined)).toEqual([]);
  });

  it("masks run ids and paths and cuts long lines", () => {
    expect(outputErrorLines("error in /a/b/c at run 20261001-120000-abcd")).toEqual(["error in <path> at run <run>"]);
    expect(outputErrorLines(`error ${"x".repeat(10_000)}`)[0]).toHaveLength(160);
  });

  it("reads only the last 200 lines", () => {
    const big = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join("\n");
    expect(outputErrorLines(big)).toEqual(outputErrorLines(big.split("\n").slice(-200).join("\n")));
    expect(outputErrorLines(`error first\n${big}`)).not.toContain("error first");
  });
});

describe("errorLine", () => {
  it("keeps the first output line of a failed command", () => {
    expect(errorLine("Command failed: gh x\nboom\nmore")).toBe("Command failed: gh x — boom");
    expect(errorLine("Command failed: gh x")).toBe("Command failed: gh x");
    expect(errorLine("one\ntwo")).toBe("one");
    expect(errorLine(undefined)).toBe("");
    expect(errorLine("x".repeat(400))).toHaveLength(300);
  });
});

const rows: Row[] = [
  ['step "run_tests" failed: exit code 1', "The step run_tests failed", "run", "its command ended with an error"],
  ['step "push" failed: set a token for this repository under My repositories', "The step push failed", "run", "the repository has no token for runs; set one under My repositories"],
  ['step "push" failed: the token of this repository is missing; set it again under My repositories', "The step push failed", "run", "the repository's token is missing or refused; set it again under My repositories"],
  ['step "push" failed: GitHub refused the token of this repository; reconnect the repository under My repositories', "The step push failed", "run", "the repository's token is missing or refused; set it again under My repositories"],
  [`step "m" failed: ${DEPLOY_KEY_NO_GH}`, "The step m failed", "run", "the repository signs in with a deploy key, which cannot use issues or pull requests"],
  [`step "m" failed: ${KEY_MISSING}`, "The step m failed", "run", "the repository's sign-in is missing or refused; reconnect it under My repositories"],
  [`step "m" failed: ${KEY_UNREADABLE}`, "The step m failed", "run", "the repository's sign-in is missing or refused; reconnect it under My repositories"],
  [`step "m" failed: ${KEY_REFUSED_RUN}`, "The step m failed", "run", "the repository's sign-in is missing or refused; reconnect it under My repositories"],
  [`step "m" failed: ${APP_REFUSED_RUN}`, "The step m failed", "run", "the repository's sign-in is missing or refused; reconnect it under My repositories"],
  [`step "m" failed: ${APP_NOT_SET_UP_RUN}`, "The step m failed", "run", "the GitHub App cannot sign in to this repository"],
  [`step "m" failed: ${APP_NOT_INSTALLED_RUN}`, "The step m failed", "run", "the GitHub App cannot sign in to this repository"],
  [`step "m" failed: ${APP_BROKEN_RUN}`, "The step m failed", "run", "the GitHub App cannot sign in to this repository"],
  [`step "m" failed: ${APP_UNREACHABLE_RUN}`, "The step m failed", "run", "the repository's sign-in was not available for the step"],
  [`step "m" failed: ${APP_RATE_LIMIT_RUN}`, "The step m failed", "run", "the repository's sign-in was not available for the step"],
  [`step "m" failed: ${APP_FAILED_RUN}`, "The step m failed", "run", "the repository's sign-in was not available for the step"],
  [`step "m" failed: ${APP_TOKEN_EXPIRED}`, "The step m failed", "run", "the repository's sign-in was not available for the step"],
  [`step "m" failed: ${KEY_NOT_READY}`, "The step m failed", "run", "the repository's sign-in was not available for the step"],
  [`step "m" failed: ${SIGN_IN_NOT_REMOVED}`, "The step m failed", "run", "a folder with the repository's sign-in was left in the run folder"],
  [`step "m" failed: ${NO_COMMIT_IDENTITY}`, "The step m failed", "run", "the account that owns the run is gone, so its commits have no name"],
  ['step "x" failed: exit code null', "The step x failed", "run", "its command ended with an error"],
  ['step "plan" failed: timed out', "The step plan took too long", "run", "it ran longer than its time limit"],
  ['step "plan" failed: timed out after 10m', "The step plan took too long", "run", "it ran longer than its time limit"],
  ['step "plan" failed: claude exited with code 1 and no result. boom\nline 2', "The step plan failed", "run", "the agent stopped without a result"],
  ['step "review" failed: codex exited with code 2. oops', "The step review failed", "run", "the agent stopped with an error"],
  ['step "plan" failed: claude result: error_max_turns', "The step plan failed", "run", "the agent used all its turns"],
  ['step "plan" failed: claude result: error_max_budget_usd', "The step plan failed", "run", "the agent used up the budget of the step", true],
  ['step "plan" failed: claude result: error_during_execution', "The step plan failed", "run", "the agent hit an error while it worked"],
  ['step "plan" failed: claude result: weird-sub.type! <b>', "The step plan failed", "run", "the agent ended with an error"],
  ['step "fix_tests" exceeded max_visits (3)', "The step fix_tests failed", "run", "it used all its attempts"],
  ['step "fix_tests" exceeded max_visits (1)', "The step fix_tests failed", "run", "it used all its attempts"],
  ["run budget of $2 reached", "The run reached its budget", "run", "it used the amount the flow allows for one run", true],
  ['step "approve" failed: rejected', "The step approve failed", "run", "a person rejected it"],
  ['step "review" failed: codex CLI not found — install it with: npm i -g @openai/codex', "The step review failed", "run", "Codex is not installed on this computer"],
  ['step "review" failed: codex exited with code 1. 401 Unauthorized — run `codex login`', "The step review failed", "run", "Codex is not logged in"],
  ["cannot access acme/app with gh: Command failed: gh repo view acme/app --json nameWithOwner", ...CONNECTION],
  ["Command failed: gh issue list — error connecting to api.github.com", ...CONNECTION],
  ['Command failed: gh issue list — Post "https://api.github.com/graphql": dial tcp: lookup api.github.com: no such host', ...CONNECTION],
  ["Command failed: gh issue list — HTTP 502: Bad Gateway (https://api.github.com/graphql)", ...CONNECTION],
  ["Command failed: gh api graphql --input - — gh: HTTP 499 (https://api.github.com/graphql)", ...CONNECTION],
  ["Command failed: gh issue list — read tcp: connection reset by peer ECONNRESET", ...CONNECTION],
  ["Command failed: gh issue list — read tcp 10.0.0.2:51234->140.82.112.6:443: read: connection reset by peer", ...CONNECTION],
  ["Command failed: gh issue list — dial tcp: EAI_AGAIN api.github.com", ...CONNECTION],
  ["Command failed: gh issue list — ETIMEDOUT", ...CONNECTION],
  ["Command failed: gh issue list — stream error: stream ID 3; INTERNAL_ERROR", ...CONNECTION],
  ["Command failed: gh issue list — unexpected EOF", ...CONNECTION],
  ["getaddrinfo ENOTFOUND api.github.com", ...CONNECTION],
  ["connect ECONNREFUSED 127.0.0.1:443", ...CONNECTION],
  ["tidying closed issues: Command failed: gh issue list — net/http: TLS handshake timeout", ...CONNECTION],
  ["Command failed: gh issue list — HTTP 404: Not Found", "The watcher cannot reach the repository", "watcher", "a call to GitHub failed"],
  ["Command failed: gh issue list --repo acme/app", "The watcher cannot reach the repository", "watcher", "a call to GitHub failed"],
  ["Command failed: gh issue list --repo acme/app — GraphQL: API rate limit already exceeded for user ID 1.", "GitHub's request limit is used up", "watcher", "the Foundry asked GitHub too much in the last hour"],
  ["Command failed: gh issue list --repo acme/app", "The run failed", "run", WHY_GENERAL],
  ["tidying closed issues: Command failed: gh issue list", "The watcher cannot reach the repository", "watcher", "a call to GitHub failed"],
  ["the check took longer than 600s and was given up", "The watcher did not finish its check", "watcher", "it took too long and was given up"],
  ['invalid interval "soon" (use e.g. 30s, 5m, 1h, 7d)', "The watcher cannot start", "watcher", "its check interval is not a valid time"],
  ["interval must be at least 10s", "The watcher cannot start", "watcher", "its check interval is outside what is allowed"],
  ["internal error: x is not a function", "The run failed", "run", "the Foundry hit an error of its own"],
  ["the run container service did not answer: Cannot reach the container service: connect ENOENT /x", "The run failed", "run", "the run container service is not running"],
  ['step "plan" failed: Cannot reach the container service: connect ECONNREFUSED 127.0.0.1:4780', "The step plan failed", "run", "the run container service is not running"],
  ["boom", "The run failed", "run", WHY_GENERAL],
  ["boom", "The watcher has an error", "watcher", WHY_GENERAL],
];

describe("a run container service that does not answer (#1598)", () => {
  it.each(["the run container service did not answer: x", 'step "a" failed: Cannot reach the container service: x'])("has a fixed rule for %s", (reason) => {
    expect(matchesRule(reason)).toBe(true);
    expect(explainError(reason).todo).toBe("Start it: run `scf containers install`, or `scf containers`");
    expect(explainError(reason, "run", true).todo).toBe("Ask the administrator");
  });
});

describe("a lost connection to the run container service (#1610)", () => {
  const SERVICE_DOWN = "the run container service is not running";
  const LOST = ["The container service did not answer in time.", "The container service closed the connection."];
  const reasons = LOST.flatMap((text): [string, string][] => [
    [`the run container could not be started: ${text}; ${RUN_CONTAINER_HINT}`, "The run failed"],
    [`the run container service did not answer: ${text}; ${RUN_CONTAINER_HINT}`, "The run failed"],
    [`step "plan" failed: ${text}`, "The step plan failed"],
  ]);

  it.each(reasons)("is explained as the service not running: %s", (reason, what) => {
    expect(matchesRule(reason)).toBe(true);
    expect(explainError(reason)).toMatchObject({ what, why: SERVICE_DOWN, todo: "Start it: run `scf containers install`, or `scf containers`" });
    expect(explainError(reason, "run", true).todo).toBe("Ask the administrator");
  });

  it("does not read another failed start, or a watcher error, that way", () => {
    expect(explainError(`the run container could not be started: docker failed: no image; ${RUN_CONTAINER_HINT}`).why).not.toBe(SERVICE_DOWN);
    expect(explainError("The container service closed the connection.", "watcher").why).not.toBe(SERVICE_DOWN);
  });
});

describe("temporary GitHub errors", () => {
  it("HTTP 499 is explained as a connection problem the watcher tries again", () => {
    const e = explainError("Command failed: gh api graphql — gh: HTTP 499 (https://api.github.com/graphql)", "watcher");
    expect(e.what).toBe("The watcher can't reach GitHub");
    expect(e.todo).toMatch(/tries again by itself/);
  });

  it("the old connection causes keep their to-do", () => {
    expect(explainError("cannot access acme/app with gh: boom", "watcher").todo).toBe("Check the network and `gh auth status`");
    expect(explainError("Command failed: gh issue list — error connecting to api.github.com", "watcher").what).toBe("The watcher can't reach GitHub");
  });

  it("isTemporaryGitHubError", () => {
    for (const t of ["HTTP 499", "HTTP 502", "net/http: TLS handshake timeout", "ECONNRESET", "EAI_AGAIN", "unexpected EOF", "stream error"]) expect(isTemporaryGitHubError(t), t).toBe(true);
    for (const t of ["HTTP 401", "HTTP 403", "HTTP 404", "HTTP 422", "HTTP 403: API rate limit exceeded", "secondary rate limit … HTTP 502", "boom", "error connecting", "", undefined]) {
      expect(isTemporaryGitHubError(t), String(t)).toBe(false);
    }
  });

  it("isCantReachGitHub also covers the older causes", () => {
    expect(isCantReachGitHub("cannot access acme/app with gh: boom")).toBe(true);
    expect(isCantReachGitHub("Command failed: gh issue list — HTTP 404: Not Found")).toBe(false);
  });

  it("a long command keeps the diagnostic when the line is shortened", () => {
    const line = errorLine(`Command failed: gh api graphql ${"-f x=y ".repeat(100)}\ngh: HTTP 499 (https://api.github.com/graphql)`);
    expect(line.length).toBeLessThanOrEqual(300);
    expect(line).toMatch(/HTTP 499/);
    expect(explainError(line, "watcher").what).toBe("The watcher can't reach GitHub");
  });
});

describe("explainError", () => {
  it.each(rows)("%s (%s)", (raw, what, about, why, startOver) => {
    const e = explainError(raw, about);
    expect(e.what).toBe(what);
    expect(e.why).toBe(why);
    expect(e.startOver).toBe(startOver ?? false);
    expect(e.detail).toBe(raw.trim());
  });

  it("empty input gives the no-reason text, not the general one", () => {
    for (const raw of ["", "  ", undefined]) {
      expect(explainError(raw).why).toBe("no reason was saved");
      expect(explainError(raw).what).toBe("The run failed");
      expect(explainError(raw, "watcher")).toMatchObject({ what: "The watcher has an error", why: "no reason was saved" });
    }
    expect(explainError('step "x" failed')).toMatchObject({ what: "The step x failed", why: "no reason was saved" });
  });

  it("names the innermost step of a sub-flow", () => {
    expect(explainError('step "build" failed: sub-flow issue-build failed: step "build/run_tests" failed: exit code 2').what).toBe("The step build/run_tests failed");
    const e = explainError('step "build" failed: sub-flow issue-build failed: step "build/fix" exceeded max_visits (3)');
    expect(e).toMatchObject({ what: "The step build/fix failed", why: "it used all its attempts" });
  });

  it("recognizes a Codex login failure stored without the exit-code prefix", () => {
    for (const raw of ["Not logged in — run `codex login`", 'step "review" failed: 401 Unauthorized — run `codex login`']) {
      expect(explainError(raw).why).toBe("Codex is not logged in");
    }
    expect(explainError('step "a" failed: claude result: error_max_turns 401').why).toBe("the agent used all its turns");
    expect(explainError("cannot access acme/app with gh: HTTP 401 Unauthorized", "watcher").why).not.toContain("Codex");
    expect(explainError('step "a" failed: API Error: 401 Unauthorized').why).not.toContain("Codex");
  });

  it("a time-out that waited says whether the wait was left out or capped, for an admin and a user; one without a wait is unchanged", () => {
    const left = "timed out (waited 18 min for a test slot, which did not count)";
    const capped = "timed out (waited 95 min for a test slot, more than the 90 min that can be left out)";
    const e = explainError(`step "plan" failed: ${left}`);
    expect(e).toMatchObject({ what: "The step plan took too long", why: "it ran longer than its time limit; it waited 18 min for a test slot, which did not count", timedOut: true });
    expect(explainError(`step "plan" failed: ${capped}`).why).toBe("it ran longer than its time limit; it waited 95 min for a test slot, capped at 90 min");
    expect(explainError(`step "plan" failed: ${capped}`, "run", true).why).toBe("it ran longer than its time limit; it waited 95 min for a test slot, capped at 90 min");
    expect(e.detail).toContain(left);
    expect(explainError("timed out")).toMatchObject({ what: "The run took too long", why: "it ran longer than its time limit", timedOut: true });
    expect(explainError('step "plan" failed: exit code 1').timedOut).toBeUndefined();
  });

  it("matchesRule tells a reason with a fixed rule from one without", () => {
    for (const reason of ['step "a" failed: exit code 1', 'step "a" failed: timed out', 'step "a" exceeded max_visits (3)', "run budget of $2 reached"]) expect(matchesRule(reason), reason).toBe(true);
    for (const reason of ['step "a" failed: boom', 'step "p" failed: failed: a', 'step "a" failed', "boom", "", undefined]) expect(matchesRule(reason), String(reason)).toBe(false);
  });

  it("isTimedOut tells the plain and the waited time-out from other errors", () => {
    expect(isTimedOut("timed out")).toBe(true);
    expect(isTimedOut("timed out (waited 18 min for a test slot, which did not count)")).toBe(true);
    expect(isTimedOut("exit code 1")).toBe(false);
    expect(isTimedOut("the step timed out")).toBe(false);
    expect(isTimedOut(undefined)).toBe(false);
  });

  it("unwraps sub-flows whatever their name", () => {
    for (const name of ["Child flow", "a: b (c)", "x failed y"]) {
      const e = explainError(`step "build" failed: sub-flow ${name} failed: step "build/t" failed: exit code 2`);
      expect(e).toMatchObject({ what: "The step build/t failed", why: "its command ended with an error" });
    }
    expect(explainError('step "b" failed: sub-flow Child flow failed: step "b/t" failed: timed out').why).toBe("it ran longer than its time limit");
  });

  it("follows the text rules for every sample", () => {
    for (const [raw, , about] of rows) {
      const e = explainError(raw, about);
      for (const part of [e.what, e.why, e.todo]) {
        expect(part).not.toMatch(/[.!?]\s|\n|\$|"/);
        expect(part).not.toMatch(/[.!?:;,]$/);
        expect(part.toLowerCase()).not.toMatch(/precheck|hold|area lock|jump_only|split risk/);
        const bare = part.replace(/[\w./-]*(?:run_tests|fix_tests|build\/)[\w./-]*/g, "");
        expect(bare).not.toMatch(/\w_\w/);
        expect(bare).not.toContain("exit code");
      }
      expect(e.what.length + e.why.length).toBeLessThanOrEqual(110);
      expect(e.todo.length).toBeLessThanOrEqual(90);
      expect(e.todo).toMatch(/^[A-Z]/);
    }
  });

  it("the Troubleshooting section of the guide has every message and advice", () => {
    const guide = readFileSync("docs/USER_GUIDE.md", "utf8");
    const section = guide.slice(guide.indexOf("## 10. Troubleshooting"));
    const all = [...rows.map(([raw, , about]) => explainError(raw, about)), explainError(undefined), explainError("x", "watcher")];
    for (const e of all) {
      expect(section, e.todo).toContain(e.todo);
      expect(section, e.why).toContain(e.why);
    }
  });

  it("keeps untrusted text out of the three parts", () => {
    const raw = 'step "a" failed: @someone <b>x</b> [l](http://x)';
    const e = explainError(raw);
    for (const part of [e.what, e.why, e.todo]) expect(part).not.toMatch(/someone|<b>|\[l\]|http/);
    expect(e.detail).toBe(raw);
  });
});

describe("explainError for a user", () => {
  const user = (raw: string) => explainError(raw, "run", true);
  const MONEY = /\$|budget|Codex|claude|Settings/i;

  it.each([
    ['step "plan" failed: claude result: error_max_budget_usd', "The step plan failed", "the administrator's limit was reached"],
    ["run budget of $2 reached", "The run stopped", "the administrator's limit was reached"],
    ['step "review" failed: codex CLI not found — install it with: npm i -g @openai/codex', "The step review failed", "an AI tool of the Foundry is not set up"],
    ['step "review" failed: 401 Unauthorized — run `codex login`', "The step review failed", "the Foundry is signed out of an AI account"],
    ["boom", "The run failed", "the error is not one the Foundry can explain"],
  ])("%s", (raw, what, why) => {
    const e = user(raw);
    expect(e.what).toBe(what);
    expect(e.why).toBe(why);
    expect(e.todo).toBe("Ask the administrator");
    for (const part of [e.what, e.why, e.todo]) {
      expect(part).not.toMatch(MONEY);
      expect(part).not.toMatch(/[.!?]\s|\n|\$|"/);
    }
  });

  it("marks a limit, only for a user", () => {
    expect(user("run budget of $2 reached")).toMatchObject({ limit: true, startOver: true });
    expect(explainError("run budget of $2 reached").limit).toBeUndefined();
    expect(user("exit code 1").limit).toBeUndefined();
  });

  it("sends a user to the log, not to output they cannot read", () => {
    expect(explainError("exit code 1").todo).toBe("Look at the output of the step and fix the cause");
    expect(user("exit code 1").todo).toBe("Look at the log on the run page");
  });

  it("leaves the other rows as they are", () => {
    for (const raw of ['step "x" failed: rejected', "internal error: x"]) {
      expect(user(raw)).toEqual(explainError(raw));
    }
  });
});

describe("a Codex model OpenAI does not offer (#1516)", () => {
  const forms = [
    "step \"review\" failed: the Codex model gpt-6.3-astra is not available to this OpenAI account (it is the Foundry's default for a run container): set a model",
    "step \"review\" failed: the Codex model Codex's own default is not available to this OpenAI account: set a model",
  ];

  it("has one reason for both message forms, for the administrator and for a user", () => {
    for (const raw of forms) {
      expect(explainError(raw).why).toBe("the Codex model is not available to the OpenAI account");
      expect(explainError(raw).todo).toMatch(/on the step, in the role setting or in a routing rule/);
      expect(explainError(raw, "run", true)).toMatchObject({ why: "the Codex model is not available to the OpenAI account", todo: "Ask the administrator" });
    }
  });
});
