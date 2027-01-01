import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { NextKind } from "../src/next-step.js";
import { OWNER_BLOCKED } from "../src/repos/watchers.js";
import { KINDS, LABEL_WORDS, statusHelp, statusName, watcherState, type WordFacts } from "../src/words.js";

const BANNED = ["hold", "precheck", "area lock", "jump_only"];
const EXPLAIN = "how risky it is to create the smaller issues without you looking, 0–100";

describe("glossary", () => {
  it("has 48 distinct kinds", () => {
    expect(new Set(KINDS).size).toBe(48);
  });

  const rows: [NextKind, WordFacts, string][] = [
    ["questions", {}, "waiting for you — questions"],
    ["planner_questions", {}, "waiting for you — questions"],
    ["approve_plan", {}, "waiting for you — risky plan"],
    ["approve_split", {}, "waiting for you — split"],
    ["approval", {}, "waiting for you — approval"],
    ["stopped", {}, "waiting for you — stopped"],
    ["release", {}, "waiting for you — release pull request"],
    ["release", { releaseAt: "17:00" }, "in develop (ships with the 17:00 release)"],
    ["dependency", { blockers: [88] }, "waiting for #88"],
    ["one_at_a_time", {}, "waiting for another run"],
    ["area_lock", {}, "waiting for another run in the same code"],
    ["area_lock", { develop: true }, "waiting for develop"],
    ["usage_limit", {}, "paused — usage limit"],
    ["usage_limit", { signIn: true }, "paused — no AI sign-in"],
    ["usage_limit", { signIn: true, user: true }, "waiting for the sign-in"],
    ["sign_in", {}, "waiting for you — AI sign-in"],
    ["daily_budget", {}, "paused — daily budget"],
    ["user_limit", { user: true, perDay: true }, "waiting — your limit for today is reached"],
    ["user_limit", { user: true }, "waiting — your limit of runs at the same time is reached"],
    ["user_limit", { perDay: true }, "waiting — the owner's limit of runs per day"],
    ["user_limit", {}, "waiting — the owner's limit of runs at the same time"],
    ["user_limit", { user: true, budget: true }, "waiting — your limit for today is reached"],
    ["user_limit", { budget: true }, "waiting — the owner's daily budget"],
    ["checking", {}, "checking for questions"],
    ["starting", {}, "starting soon"],
    ["bug_first", {}, "waiting — a bug story goes first"],
    ["budget_first", {}, "waiting — reliability work goes first"],
    ["queued", {}, "queued"],
    ["queued", { testSlot: true }, "waiting for a test slot"],
    ["running", {}, "working"],
    ["interrupted", {}, "interrupted"],
    ["cancelled", {}, "cancelled"],
    ["cancelled", { ended: true }, "cancelled — nothing to do"],
    ["parked", {}, "parked — not tracked by a watcher"],
    ["epic", {}, "epic — its stories are built one by one"],
    ["failed", {}, "failed"],
    ["watcher_error", {}, "watcher error"],
    ["monitor_stopped", {}, "bug stories stopped"],
    ["monitor_silent", {}, "monitor not running"],
    ["monitor_needs_you", {}, "waiting for you — two fixes did not work"],
    ["monitor_needs_you", { ask: true }, "waiting for you — approve a change"],
    ["monitor_needs_you", { person: true }, "waiting for you — only a person can fix it"],
    ["monitor_needs_you", { hotfix: true }, "waiting for you — approve a hotfix"],
    ["monitor_needs_you", { faultPerson: true }, "waiting for you — only a person can fix it"],
    ["home_changed", {}, "waiting for you — tests changed this computer"],
    ["sonar_unscanned", {}, "waiting for you — SonarQube did not scan"],
    ["import_paused", {}, "waiting for you — confirm the import"],
    ["install_retired", {}, "retired — the work moved to another computer"],
    ["other_install", {}, "waiting for you — another Foundry is at work"],
    ["campaign", {}, "waiting for you — a campaign"],
    ["restart", {}, "restarting soon"],
    ["chore_late", {}, "schedule run late"],
    ["superseded", {}, "replaced by a newer run"],
    ["issue_closed", {}, "issue closed"],
    ["done", {}, "done"],
  ];
  it.each(rows)("status of %s %j", (kind, facts, name) => {
    expect(statusName(kind, facts)).toBe(name);
  });

  it("names several or no blockers", () => {
    expect(statusName("dependency", { blockers: [87, 88] })).toBe("waiting for #87, #88");
    expect(statusName("dependency", { blockers: [] })).toBe("waiting for another story");
    expect(statusName("dependency")).toBe("waiting for another story");
    expect(statusName("dependency", { blockers: ["acme/lib#3", 5] })).toBe("waiting for acme/lib#3, #5");
    expect(statusName("dependency", { blockers: ["acme/lib#3"], dropped: ["acme/lib#3"] })).toBe("waiting for you — acme/lib#3 closed as not planned");
    expect(statusName("dependency", { blockers: ["acme/lib#3"], unread: ["acme/lib#3"] })).toBe("waiting for you — acme/lib#3 could not be read");
    expect(statusHelp("dependency", { unread: ["acme/lib#3"] })).toMatch(/^It needs acme\/lib#3, .*no sign-in of its own\. Give the repository a sign-in under My repositories, .*Depends on/);
    expect(statusHelp("dependency", { dropped: ["acme/lib#3"] })).toMatch(/^It needs acme\/lib#3, .*not planned.*\. Reopen it, close it as completed, or change the dependency/);
  });

  it("says that a run the Foundry stopped for an update or a restart was stopped for it", () => {
    expect(statusName("cancelled", { restart: true })).toBe("stopped for an update or a restart");
    expect(statusHelp("cancelled", { restart: true })).toMatch(/^The Foundry stopped the run to install an update or to restart\. A watched issue goes on by itself after the restart/);
  });

  it("has two sentences of help for every kind", () => {
    for (const facts of [{ restart: true }, {}, { blockers: [87, 88] }, { blockers: [] }, { releaseAt: "17:00" }, { factory: true }, { user: true }, { perDay: true }, { user: true, perDay: true }, { budget: true }, { user: true, budget: true }, { develop: true }] as WordFacts[]) {
      for (const k of KINDS) expect(statusHelp(k, facts), k).toMatch(/^[^.!?]+[.!?] [^.!?]+[.!?]$/);
    }
  });

  it("has its own help for a product fault only a person can fix, without the monitor's buttons", () => {
    const help = statusHelp("monitor_needs_you", { faultPerson: true });
    expect(help).toContain("Open the fault");
    expect(help).not.toContain("Watchers page");
    expect(help).not.toContain("Make a bug story");
  });

  it("has its own help for a failure of the Foundry", () => {
    expect(statusHelp("failed")).toMatch(/^A step failed/);
    expect(statusHelp("failed", { factory: true })).toMatch(/^The Foundry itself failed, not the code/);
    expect(statusName("failed", { factory: true })).toBe("failed");
  });

  it("uses no banned word", () => {
    for (const k of KINDS) {
      for (const t of [statusName(k, { blockers: [88] }), statusHelp(k, { blockers: [88] }), statusName(k, { releaseAt: "17:00" }), statusHelp(k, { releaseAt: "17:00" }), statusHelp(k, { factory: true })]) {
        for (const w of BANNED) expect(t.toLowerCase(), `${k}: ${t}`).not.toContain(w);
        if (/split risk/i.test(t)) expect(t).toContain(EXPLAIN);
      }
    }
  });
});

describe("user guide", () => {
  const guide = readFileSync(new URL("../docs/USER_GUIDE.md", import.meta.url), "utf8");
  it("has the glossary with every status name and help", () => {
    expect(guide).toContain("Words the Foundry uses");
    expect(guide).toContain(EXPLAIN);
    for (const k of KINDS) {
      const all: WordFacts[] = k === "release" ? [{}, { releaseAt: "17:00" }] : k === "failed" ? [{}, { factory: true }] : k === "user_limit" ? [{}, { perDay: true }, { user: true }, { user: true, perDay: true }, { budget: true }, { workspace: true }, { workspace: true, budget: true }, { workspace: true, user: true }, { workspace: true, budget: true, user: true }] : k === "cancelled" ? [{}, { ended: true }] : k === "usage_limit" ? [{}, { signIn: true }, { signIn: true, user: true }] : [{ blockers: [88] }];
      for (const f of all) {
        expect(guide, statusName(k, f)).toContain(`| ${statusName(k, f)} |`);
        expect(guide, statusHelp(k, f)).toContain(statusHelp(k, f));
      }
    }
  });
});

describe("label words", () => {
  it("are short, say Foundry and use no banned word", () => {
    expect(Object.keys(LABEL_WORDS)).toHaveLength(9);
    for (const t of Object.values(LABEL_WORDS)) {
      expect(t.length, t).toBeLessThanOrEqual(100);
      expect(t).toContain("Foundry");
      for (const w of BANNED) expect(t.toLowerCase()).not.toContain(w);
      if (/split risk/i.test(t)) expect(t).toContain(EXPLAIN);
    }
  });
});

describe("watcher state words", () => {
  it("are two sentences without banned words", () => {
    for (const name of ["active", "disabled", "paused"] as const) {
      const s = watcherState(name);
      if (name === "paused") {
        expect(s.status).toBe(OWNER_BLOCKED);
        expect(s.help).toMatch(/^[^.!?]+[.!?] [^.!?]+[.!?]$/);
        for (const w of BANNED) expect(s.help.toLowerCase()).not.toContain(w);
        continue;
      }
      expect(s.status).toBe(name);
      expect(s.help).toMatch(/^[^.!?]+[.!?] [^.!?]+[.!?]$/);
      for (const w of BANNED) expect(s.help.toLowerCase()).not.toContain(w);
    }
    expect(watcherState("error")).toEqual({ name: "error", status: statusName("watcher_error"), help: statusHelp("watcher_error") });
  });

  it("are in the guide, which mentions the ? in section 3", () => {
    const guide = readFileSync(new URL("../docs/USER_GUIDE.md", import.meta.url), "utf8");
    for (const name of ["active", "disabled"] as const) expect(guide).toContain(watcherState(name).help);
    const section = guide.slice(guide.indexOf("## 3."), guide.indexOf("## 4."));
    expect(section).toContain("**?**");
  });
});

const shown = (src: string) => src
  .replace(/\/\*[\s\S]*?\*\//g, "") // block comments
  .replace(/(^|\s)\/\/.*$/gm, "$1") // line comments (not the // of a URL or a regex)
  .replace(/<!--[\s\S]*?-->/g, "") // HTML comments
  .replace(/class(?:=|: )(?:"[^"]*"|`[^`]*`)/g, "") // class names
  .replace(/\bplaceholder\b/g, "") // the attribute name
  .replace(/thresholds?/gi, "") // the monitor's thresholds: the word merely contains "hold"
  .replace(/"data-export-hold"/g, "") // the name of an audit action (#1098), as the server writes it
  .replace(/\.(?:holds|holdUps)\b|\.jump_only\b|setKey\(step, "jump_only"|\bhold: (?:isHeld|dialogOpen)\b/g, ""); // ... and the `hold` option name of the poller in ui/live.js // property names and the flow key passed to setKey

describe("words in the app", () => {
  const dir = new URL("../ui/", import.meta.url);
  const files = [...readdirSync(dir).filter((f) => f.endsWith(".js") || f === "index.html"), "user/app.js", "user/start.js", "user/start-draft.js", "user/start-entry.js", "user/index.html"];

  it("scan helper keeps real text and drops names", () => {
    expect(shown('h("li", { class: "holds" }, w.status?.holds, step.jump_only, "On hold")').toLowerCase()).toContain("hold");
    const none = shown('{ class: "hold-link", placeholder: "x" } // hold').toLowerCase();
    for (const w of BANNED) expect(none).not.toContain(w);
    expect(shown('h("span", {}, "jump_only")').toLowerCase()).toContain("jump_only");
  });

  it.each(files)("%s has no internal words", (f) => {
    const src = shown(readFileSync(new URL(f, dir), "utf8")).toLowerCase();
    for (const w of BANNED) expect(src, `${f}: ${w}`).not.toContain(w);
  });

  it("ui/ has no glossary text of its own", () => {
    const all = files.filter((f) => f.endsWith(".js")).map((f) => readFileSync(new URL(f, dir), "utf8")).join("\n");
    const texts = [...KINDS.map((k) => statusHelp(k)), ...KINDS.map((k) => statusName(k)).filter((n) => n.includes(" ")), watcherState("active").help, watcherState("disabled").help];
    for (const t of texts) expect(all, t).not.toContain(t);
  });
});

describe("words for a user", () => {
  const MONEY = /\$|budget|Settings|in the flow|Codex|claude/i;
  const facts: [NextKind, WordFacts, string][] = [
    ["daily_budget", { user: true }, "paused — the administrator's limit was reached"],
    ["user_limit", { user: true, budget: true }, "waiting — your limit for today is reached"],
    ["user_limit", { user: true, workspace: true, budget: true }, "waiting — your workspace's limit for this month is reached"],
    ["user_limit", { user: true, workspace: true }, "waiting — your workspace's limit of runs at the same time is reached"],
    ["failed", { user: true, limit: true }, "stopped — the administrator's limit was reached"],
    ["failed", { user: true }, "failed"],
    ["failed", { user: true, factory: true }, "failed"],
  ];
  it.each(facts)("%s %j", (kind, f, name) => {
    expect(statusName(kind, f)).toBe(name);
    expect(statusHelp(kind, f)).toMatch(/^[^.!?]+[.!?] [^.!?]+[.!?]$/);
    expect(statusName(kind, f) + statusHelp(kind, f)).not.toMatch(MONEY);
    for (const w of BANNED) expect(statusHelp(kind, f).toLowerCase()).not.toContain(w);
  });

  it("keeps the words of an admin", () => {
    expect(statusName("daily_budget")).toBe("paused — daily budget");
    expect(statusName("failed", { limit: true })).toBe("failed");
  });
});
