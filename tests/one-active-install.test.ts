// One active install (#1044): the rules, without a server.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeBundle } from "../src/data/bundle.js";
import { importBundle } from "../src/data/import.js";
import {
  activateInstall, ensureInstall, isOtherInstallPaused, isRetired, noteOtherInstall, otherInstall, parseHandover, readInstall,
  resumeFromOther, retireInstall, retiredCommand, retiredState, retiredText, takeOver, RETIRED_FILE,
} from "../src/data/install.js";
import { DEFAULT_SELECTION } from "../src/data/selection.js";
import { isStatusComment } from "../src/github.js";
import { nextStep } from "../src/next-step.js";
import { findOtherInstall, installMarker, otherInstallDetector, LOOK_EVERY_MS, type RepoComment } from "../src/queue/other-install.js";
import { statusBody } from "../src/queue/status-comment.js";
import { Watcher } from "../src/queue/watcher.js";
import { ConfigSchema, WatcherSchema } from "../src/config.js";

const NOW = Date.parse("2026-06-10T12:00:00.000Z");
const at = (hoursAgo: number) => new Date(NOW - hoursAgo * 3_600_000).toISOString();
const OTHER = "b".repeat(32);

let root: string;
let home: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "one-install-"));
  home = join(root, "home");
  mkdirSync(home);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const body = (id: string) => statusBody(nextStep("queued", { repo: "acme/app", issue: 7 }), "https://github.com/acme/app/issues/7", undefined, undefined, id);
const comment = (over: Partial<RepoComment> = {}): RepoComment => ({
  body: body(OTHER), updated_at: at(1), issue_url: "https://api.github.com/repos/acme/app/issues/7", user: { login: "owner" }, author_association: "OWNER", ...over,
});

describe("the install id", () => {
  it("is made once and kept", () => {
    const first = ensureInstall(home)!;
    expect(first.id).toMatch(/^[0-9a-f]{32}$/);
    expect(ensureInstall(home)!.id).toBe(first.id);
  });

  it("is in the status comment, which stays a status comment", () => {
    expect(body(OTHER)).toContain(installMarker(OTHER));
    expect(isStatusComment({ body: body(OTHER) })).toBe(true);
  });

  it("goes with the bundle: the new install gets its own id, and confirming it writes the hand-over file", async () => {
    const old = ensureInstall(home)!;
    mkdirSync(join(home, "flows"));
    writeFileSync(join(home, "flows", "a.yaml"), "name: a\n");
    const out = join(root, "bundle.tar");
    const { manifest } = await writeBundle({ home, out, selection: DEFAULT_SELECTION, stateIncluded: false, now: NOW, host: "oldmac" });
    expect(manifest.source.install).toBe(old.id);
    expect(manifest.files.map((f) => f.path)).not.toContain("install.json");

    const target = join(root, "new");
    await importBundle({ bundle: out, home: target, userHome: root, version: manifest.foundry.version! });
    const made = readInstall(target)!;
    expect(made.id).not.toBe(old.id);
    expect(made.from).toEqual({ id: old.id, name: "oldmac" });

    const handover = takeOver(target, new Date(NOW), "newmac")!;
    expect(handover).toMatchObject({ from: old.id, to: made.id, name: "newmac" });
    expect(parseHandover(JSON.parse(readFileSync(join(target, "handover.json"), "utf8")))).toEqual(handover);
    // what the old install wrote before the take-over says nothing, what it writes later does
    const own = readInstall(target)!;
    expect(findOtherInstall("acme/app", [comment({ body: body(old.id) })], own, { now: NOW })).toBeUndefined();
    expect(findOtherInstall("acme/app", [comment({ body: body(old.id), updated_at: at(-1) })], own, { now: NOW + 7_200_000 })?.id).toBe(old.id);
  });
});

describe("a retired install", () => {
  it("says where it moved and how long the data is kept (30 days by default)", () => {
    retireInstall(home, { movedTo: "newmac", at: new Date(NOW), now: new Date(NOW), keepDays: ConfigSchema.parse({}).retired.keep_days });
    const r = retiredState(home)!;
    expect(retiredText(r)).toBe("retired, moved to newmac on 2026-06-10");
    expect(r.keepUntil).toBe("2026-07-10T12:00:00.000Z");
  });

  it("stays retired when the file cannot be read", () => {
    writeFileSync(join(home, RETIRED_FILE), "{broken");
    expect(isRetired(home)).toBe(true);
    expect(retiredText(retiredState(home)!)).toBe("retired, moved to another computer");
  });

  it("starts nothing from the command line, and its helpers do nothing", () => {
    expect(retiredCommand(home, "run", "story")).toBeUndefined();
    retireInstall(home, { movedTo: "newmac", at: new Date(NOW), keepDays: 30 });
    for (const cmd of ["run", "resume", "approve", "reject", "watch"]) expect(retiredCommand(home, cmd, "x")).toHaveProperty("refuse");
    for (const cmd of ["analyst", "governor", "housekeeping", "flaky", "limits", "blockage", "digest", "watchdog"]) {
      expect(retiredCommand(home, cmd, "run")).toHaveProperty("skip");
      expect(retiredCommand(home, cmd, "status")).toBeUndefined();
    }
    expect(retiredCommand(home, "data", "export")).toBeUndefined();
  });

  it("can be made active again", () => {
    retireInstall(home, { movedTo: "newmac", at: new Date(NOW), keepDays: 30 });
    expect(activateInstall(home, new Date(NOW))).toBe(true);
    expect(isRetired(home)).toBe(false);
    expect(activateInstall(home)).toBe(false);
    // the other install's old comments do not pause it again at once
    expect(findOtherInstall("acme/app", [comment()], readInstall(home)!, { now: NOW })).toBeUndefined();
  });
});

describe("another install", () => {
  it("is a recent status comment with another id, from someone who can write", () => {
    const own = ensureInstall(home)!;
    const find = (c: Partial<RepoComment>, o: { login?: string; app?: boolean } = {}) => findOtherInstall("acme/app", [comment(c)], own, { now: NOW, ...o });
    expect(find({})).toMatchObject({ id: OTHER, repo: "acme/app", issue: 7 });
    expect(find({ body: body(own.id) })).toBeUndefined();
    expect(find({ updated_at: at(25) })).toBeUndefined();
    expect(find({ body: `${installMarker(OTHER)}\nquoted in a normal comment` })).toBeUndefined();
    expect(find({ author_association: "NONE", user: { login: "stranger" } })).toBeUndefined();
    expect(find({ author_association: "NONE", user: { login: "me" } }, { login: "me" })).toBeDefined();
    expect(find({ author_association: "NONE", user: { login: "x[bot]", type: "Bot" }, performed_via_github_app: {} }, { app: true })).toBeDefined();
  });

  it("pauses the watchers until the owner says it is stopped", async () => {
    let comments = [comment()];
    let now = NOW;
    let reads = 0;
    let told = 0;
    const detect = otherInstallDetector({
      home: () => home, log: () => {}, now: () => now, found: () => void told++,
      fetch: async () => (reads++, { comments, app: false }),
    });
    expect(await detect("acme/app")).toBe(true);
    expect(await detect("acme/app")).toBe(true);
    expect({ reads, told }).toEqual({ reads: 1, told: 1 });
    expect(otherInstall(home)).toMatchObject({ id: OTHER, repo: "acme/app" });

    expect(resumeFromOther(home, new Date(NOW))).toBe(true);
    now += LOOK_EVERY_MS;
    expect(await detect("acme/app")).toBe(false);
    comments = [comment({ updated_at: new Date(now + 1000).toISOString() })];
    now += LOOK_EVERY_MS;
    expect(await detect("acme/app")).toBe(true);
  });

  it("stops nothing when GitHub cannot be read", async () => {
    const detect = otherInstallDetector({ home: () => home, log: () => {}, found: () => {}, fetch: async () => { throw new Error("no network"); } });
    expect(await detect("acme/app")).toBe(false);
    expect(isOtherInstallPaused(home)).toBe(false);
  });

  it("makes a watcher's check do nothing", async () => {
    const cfg = WatcherSchema.parse({ id: "w", source: "issues", flow: "f", github_repo: "acme/app" });
    let asked = 0;
    // a check would need the scheduler and gh: with neither there, it can only succeed by doing nothing
    const watcher = new Watcher(cfg, { scheduler: {} as never, runsDir: join(root, "runs"), repo: root, log: () => {}, otherInstall: async () => (asked++, true) });
    await watcher.tick();
    expect(asked).toBe(1);
    expect(watcher.status.lastError).toBeUndefined();
  });

  it("is forgotten when the install is retired", () => {
    noteOtherInstall(home, { at: at(0), id: OTHER, repo: "acme/app", issue: 7 });
    retireInstall(home, { movedTo: "newmac", at: new Date(NOW), keepDays: 30 });
    expect(isOtherInstallPaused(home)).toBe(false);
  });
});
