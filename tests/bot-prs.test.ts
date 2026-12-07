import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { botPrAsks, botPrsResolved, botPrsSettingOf, botPrsView, dependencyBotPrs, watchBotPrs, type BotPrsCheck, type BotPrsState } from "../src/bot-prs.js";
import { readCi, writeCi } from "../src/ci-watch.js";
import { repairsSince, resetRepairMemory } from "../src/monitor/repair-log.js";

const pr = (number: number, over: { login?: string; type?: string; from?: string | null; title?: string } = {}) => ({
  number, title: over.title ?? `Bump ${number}`, user: { login: over.login ?? "dependabot[bot]", type: over.type ?? "Bot" },
  head: { ref: "x", repo: over.from === null ? null : { full_name: over.from ?? "acme/app" } },
});

let tmp: string;
let clock: number;
let open: object[];
let closed: number[];
let reads: number;
let lines: string[];
let logs: string[];
const file = () => join(tmp, "ci-watch.json");
const repairs = () => join(tmp, "repairs.jsonl");
const state = () => readCi(file(), "acme/app")!.botPrs!;
const written = () => repairsSince(0, { file: repairs() });

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "bot-prs-"));
  resetRepairMemory();
  clock = Date.UTC(2026, 0, 2);
  open = [pr(1), pr(2, { login: "renovate[bot]" }), pr(3, { login: "ann", type: "User" })];
  closed = [];
  reads = 0;
  lines = [];
  logs = [];
  writeCi(file(), "acme/app", { repo: "acme/app", main: "main", checkedAt: "2026-01-01T00:00:00Z", workflows: {} });
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const gh = (over: Partial<NonNullable<BotPrsCheck["gh"]>> = {}): NonNullable<BotPrsCheck["gh"]> => ({
  openPulls: async () => { reads++; return open.filter((p) => !closed.includes((p as { number: number }).number)); },
  pull: async (_r, n) => ({ state: closed.includes(n) ? "closed" : "open", merged: false }),
  close: async (_r, n) => { closed.push(n); },
  ...over,
});
const options = (over: Partial<BotPrsCheck> = {}): BotPrsCheck => ({
  repo: "acme/app", file: file(), setting: "close", gh: gh(), alive: () => {}, log: (m) => logs.push(m), now: () => new Date(clock), repairFile: repairs(), ...over,
});
const check = async (over: Partial<BotPrsCheck> = {}) => {
  await watchBotPrs(options(over));
  lines = written().map((e) => e.what);
  clock += 16 * 60_000;
};

describe("which pull requests count", () => {
  it("keeps only listed bots with a branch in the repository itself", () => {
    const list = dependencyBotPrs([
      pr(1), pr(2, { login: "Renovate[bot]", from: "Acme/App" }), pr(3, { login: "ann", type: "User" }), pr(4, { type: "User" }),
      pr(5, { login: "claude-factory[bot]" }), pr(6, { login: "github-actions[bot]" }), pr(7, { from: "fork/app" }), pr(8, { from: null }), pr(0), { number: 9 }, null,
    ], "acme/app");
    expect(list.map((p) => p.number)).toEqual([1, 2]);
    expect(dependencyBotPrs([pr(1, { title: "x <!-- claude-factory run=1 -->" })], "acme/app")[0]!.title).not.toContain("<!--");
    expect(() => dependencyBotPrs({}, "acme/app")).toThrow();
  });

  it("counts a watcher without a stored repository as ask", () => {
    expect(botPrsSettingOf({})).toBe("ask");
  });
});

describe("the bot pull request check", () => {
  it("closes the bot pull requests, at most 10 per check, with one repair line each", async () => {
    open = [...Array.from({ length: 12 }, (_, i) => pr(i + 1)), pr(99, { type: "User" })];
    await check();
    expect(closed).toHaveLength(10);
    expect(state()).toMatchObject({ open: 2 });
    await check();
    expect(closed).toHaveLength(12);
    expect(closed).not.toContain(99);
    expect(written()).toHaveLength(12);
    expect(written()[0]).toMatchObject({ repair: "close-bot-pr", class: "auto", where: "acme/app" });
    expect(state().open).toBe(0);
    expect(state().pending).toBeUndefined();
    expect(state().closed).toHaveLength(10);
    expect(state().closed[0]!.number).toBe(12);
  });

  it("goes on after one close that fails, and does not throw", async () => {
    await check({ gh: gh({ close: async (_r, n) => { if (n === 1) throw new Error("forbidden"); closed.push(n); } }) });
    expect(closed).toEqual([2]);
    expect(lines).toHaveLength(1);
    expect(state().error).toContain("#1");
    expect(logs.join()).toContain("forbidden");
    await check();
    expect(closed).toEqual([2, 1]);
    expect(lines).toHaveLength(2);
    expect(state().error).toBeUndefined();
  });

  it.each(["ask", "keep"] as const)("closes nothing with %s", async (setting) => {
    open = [pr(1, { title: "<!-- x -->" }), ...Array.from({ length: 6 }, (_, i) => pr(i + 2))];
    await check({ setting });
    expect(closed).toEqual([]);
    expect(lines).toEqual([]);
    expect(state()).toMatchObject({ setting, open: 7 });
    expect(state().titles).toHaveLength(5);
    expect(state().titles[0]).not.toContain("<!--");
    expect(botPrAsks(file())).toHaveLength(setting === "ask" ? 1 : 0);
  });

  it("writes the line later when the check stops right after a close", async () => {
    let gone = false;
    await expect(watchBotPrs(options({
      gh: gh({ close: async (_r, n) => { closed.push(n); gone = true; } }),
      alive: () => { if (gone) throw new Error("given up"); },
    }))).rejects.toThrow("given up");
    expect(state().pending).toMatchObject([{ number: 1 }]);
    expect(written()).toEqual([]);
    clock += 16 * 60_000;
    await check({ setting: "keep" });
    expect(lines).toEqual(["bot pull request #1 closed (check that its branch was deleted): Bump 1"]);
    expect(state().pending).toBeUndefined();
    await check({ setting: "keep" });
    expect(lines).toHaveLength(1);
  });

  it("settles a close that errored: closed gives one line, merged none, still open is tried again", async () => {
    open = [pr(1), pr(2), pr(3)];
    await check({ gh: gh({ close: async (_r, n) => { if (n !== 3) closed.push(n); throw new Error("lost"); } }) });
    expect(state().pending).toHaveLength(3);
    await check({ gh: gh({ pull: async (_r, n) => ({ state: "closed", merged: n === 2 }) }) });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("#1 closed (check that its branch was deleted)");
    expect(lines[1]).toBe("bot pull request #3 closed: Bump 3");
    expect(state().pending).toBeUndefined();
  });

  it("says in the repair line to check the branch when the close fails after the pull request closed", async () => {
    open = [pr(1)];
    await check({ gh: gh({ close: async (_r, n) => { closed.push(n); throw new Error("branch could not be deleted"); } }) });
    expect(state().error).toContain("could not be closed");
    expect(state().pending).toMatchObject([{ number: 1 }]);
    await check({ setting: "keep" });
    expect(lines).toEqual(["bot pull request #1 closed (check that its branch was deleted): Bump 1"]);
    expect(state().pending).toBeUndefined();
    expect(logs.join("\n")).toContain("branch could not be deleted");
  });

  it("keeps the entry while the repair log cannot be written", async () => {
    open = [pr(1)];
    mkdirSync(repairs());
    await watchBotPrs(options());
    expect(state().pending).toMatchObject([{ number: 1, closed: true }]);
    rmSync(repairs(), { recursive: true });
    clock += 16 * 60_000;
    await check();
    expect(lines).toHaveLength(1);
    expect(state().pending).toBeUndefined();
  });

  it("drops a pending entry whose line is there already", async () => {
    open = [pr(1)];
    await check();
    const s = state();
    writeCi(file(), "acme/app", { ...readCi(file(), "acme/app")!, botPrs: { ...s, pending: [{ number: 1, title: "Bump 1", at: s.checkedAt, closed: true }] } });
    await check();
    expect(lines).toHaveLength(1);
    expect(state().pending).toBeUndefined();
  });

  it("does not wait for ever for a close", async () => {
    open = [pr(1)];
    await check({ limitMs: 20, gh: gh({ close: () => new Promise<void>(() => {}) }) });
    expect(state().error).toContain("timed out");
    expect(state().pending).toHaveLength(1);
  });

  it("writes nothing more once the check is given up", async () => {
    let dead = false;
    let before = "";
    await expect(watchBotPrs(options({
      alive: () => { if (dead) throw new Error("given up"); },
      gh: gh({ openPulls: async () => { dead = true; before = readFileSync(file(), "utf8"); throw new Error("boom"); } }),
    }))).rejects.toThrow("given up");
    expect(readFileSync(file(), "utf8")).toBe(before);
  });

  it("closes each pull request once when two checks start together", async () => {
    await Promise.all([watchBotPrs(options()), watchBotPrs(options())]);
    expect(closed).toEqual([1, 2]);
    expect(reads).toBe(1);
  });

  it("reads again within 15 minutes only when the setting changed", async () => {
    await watchBotPrs(options({ setting: "ask" }));
    clock += 60_000;
    await watchBotPrs(options({ setting: "ask" }));
    expect(reads).toBe(1);
    await watchBotPrs(options({ setting: "keep" }));
    expect(reads).toBe(2);
  });

  it("keeps what it knew after a failed read, and resolves nothing", async () => {
    await check({ setting: "ask" });
    await check({ setting: "ask", gh: gh({ openPulls: async () => { throw new Error("rate limit"); } }) });
    expect(state()).toMatchObject({ open: 2 });
    expect(state().error).toContain("rate limit");
    expect(botPrAsks(file())).toHaveLength(1);
    expect(botPrsResolved(file())).toEqual([]);
    open = [];
    await check({ setting: "ask" });
    expect(botPrsResolved(file())).toEqual(["bot-prs|acme/app"]);
    expect(botPrAsks(file())).toEqual([]);
  });

  it("resolves when the setting is no longer ask", async () => {
    await check({ setting: "keep" });
    expect(botPrsResolved(file())).toEqual(["bot-prs|acme/app"]);
  });

  it("does nothing without a CI entry", async () => {
    await check({ repo: "acme/other" });
    expect(reads).toBe(0);
  });

  it("logs a broken state file and leaves it as it is", async () => {
    writeFileSync(file(), "{oops");
    await watchBotPrs(options());
    expect(readFileSync(file(), "utf8")).toBe("{oops");
    expect(logs[0]).toContain("Bot pull requests");
    expect(botPrAsks(file())).toEqual([]);
    expect(botPrsResolved(file())).toEqual([]);
  });

  it("shows only the view fields", () => {
    expect(botPrsView(undefined, "ask")).toEqual({ setting: "ask", open: 0, closed: [] });
    const s: BotPrsState = { setting: "close", checkedAt: "2026-01-01T00:00:00Z", open: 1, titles: ["t"], closed: [], pending: [{ number: 1, title: "t", at: "2026-01-01T00:00:00Z" }] };
    expect(botPrsView(s, "keep")).toEqual({ setting: "keep", open: 1, closed: [] });
  });
});
