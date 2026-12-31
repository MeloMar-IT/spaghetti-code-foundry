import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { addRepo } from "../src/auth/repos.js";
import { addRepoWatcher } from "../src/repos/watchers.js";
import { DELIVERIES_FILE, signDelivery } from "../src/webhooks/webhooks.js";
import { claudeBin, fakeGithub, type FakeIssue } from "./helpers/fake-github.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { startTestServer } from "./helpers/port.js";
import { STATUS_LABELS } from "../src/queue/status-labels.js";
import { signInAs, type TestSession } from "./helpers/session.js";

// A signed call over HTTP down to a real running watcher (#1751): server, manager, watcher and queue are real, only `gh` is a fake.
// The queue is drained, so a story that passes the gates is queued and no agent runs.

let saved: string | undefined;
let home: string;
let gh: ReturnType<typeof fakeGithub>;
let kc: FakeKeychain;
let base: string;
let close: () => void;
let ctx: Awaited<ReturnType<typeof startTestServer>>["ctx"];
let admin: TestSession;
let hook: { id: string; secret: string };
const logs: string[] = [];

const label = [{ name: "claude-factory" }];
const rest = (number: number, over: Partial<FakeIssue> = {}): FakeIssue => ({
  number, state: "open", state_reason: null, title: `issue ${number}`, body: "", labels: label,
  html_url: `https://github.com/acme/web/issues/${number}`, created_at: "2026-01-01T00:00:00Z", closed_at: null, ...over,
});

const begin = async () => {
  ({ close, ctx, base } = await startTestServer({ repo: gh.tmp, runsDir: join(gh.tmp, "runs"), claudeBin, log: (m) => void logs.push(m) }));
  ctx.scheduler.drain();
};
const idle = () => vi.waitFor(() => {
  if (ctx.watchers.checksBusy() || !ctx.watchers.tracked()[0]?.status.lastOk) throw new Error("a check still runs");
}, { timeout: 15_000, interval: 20 });
const queued = () => ctx.scheduler.queue().pending.map((p) => p.issue);
/** The tickets the file keeps because no check has finished them. */
const unfinished = () => (JSON.parse(readFileSync(join(home, DELIVERIES_FILE), "utf8")) as { work: { ticket: string }[] }).work.map((w) => w.ticket);
/** Every issue is gone: the next check finds no ticket ready, so none waits any more. */
const finishAll = async () => {
  gh.setBugIssues([]);
  ctx.watchers.kickNow("web-w");
  await vi.waitFor(() => expect(unfinished()).toEqual([]), { timeout: 15_000, interval: 20 });
  await idle();
};
const lists = () => gh.ghLog().split("\n").filter((l) => l.includes("issue list") && l.includes("--label")).length;

const now = () => String(Math.trunc(Date.now() / 1000));
function deliver(delivery: string, ticket?: number, ts = now()) {
  const raw = ticket === undefined ? "{}" : JSON.stringify({ ticket });
  return fetch(`${base}/api/webhooks/${hook.id}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-foundry-delivery": delivery, "x-foundry-timestamp": ts, "x-foundry-signature": signDelivery(hook.secret, ts, delivery, Buffer.from(raw)) },
    body: raw,
  });
}

beforeAll(async () => {
  gh = fakeGithub();
  kc = fakeKeychain();
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "webhooks-watcher-"));
  process.env.FACTORY_HOME = home;
  process.env.FAKE_GH_ISSUES = "[]";
  await begin();
  admin = await signInAs(base);
  addRepoWatcher(addRepo(admin.user.id, { url: "acme/web" }).id, { id: "web-w", max_per_tick: 5, every: "1h", exclude_labels: ["x-skip"] });
  ctx.watchers.sync();
  await idle();
  const r = await fetch(`${base}/api/admin/webhooks`, { method: "POST", headers: { ...admin.headers("POST"), "content-type": "application/json" }, body: '{"watcher":"web-w"}' });
  const made = (await r.json()) as { webhook: { id: string }; secret: string };
  hook = { id: made.webhook.id, secret: made.secret };
});
afterAll(async () => {
  const last = ctx.watchers;
  close();
  await vi.waitFor(() => { if (last.checksBusy()) throw new Error("a check still runs"); }, { timeout: 15_000, interval: 20 });
  gh.restore();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  kc.remove();
});

it("queues the ticket's story although the label list is cut before it", async () => {
  // the list answers only #4; #50 is read on its own
  process.env.FAKE_GH_LIST_LIMIT = "1";
  process.env.FAKE_GH_ISSUES = JSON.stringify([4, 50].map((number) => ({ number, title: `issue ${number}`, labels: label, body: "" })));
  gh.setBugIssues([rest(50)]);
  expect((await deliver("w-1", 50)).status).toBe(202);
  await vi.waitFor(() => expect(queued()).toContain("50"), { timeout: 15_000, interval: 20 });
  await idle();
  expect(unfinished()).toEqual(["50"]); // no list shows #50: the ticket is how the next checks find it
  await finishAll();
});

it("queues a ticket whose issue state comes back in capitals, and refuses a closed one (#2085)", async () => {
  const id = `${Math.trunc(performance.now())}`;
  gh.setBugIssues([rest(140, { state: "OPEN" }), rest(141, { state: "closed" })]);
  expect((await deliver(`w-caps-${id}`, 140)).status).toBe(202);
  await vi.waitFor(() => expect(queued()).toContain("140"), { timeout: 15_000, interval: 20 });
  expect((await deliver(`w-caps-closed-${id}`, 141)).status).toBe(202);
  await vi.waitFor(() => expect(logs.some((l) => l.includes("webhook ticket #141 is not ready"))).toBe(true), { timeout: 15_000, interval: 20 });
  await idle();
  expect(queued()).not.toContain("141");
  await finishAll();
});

it("starts nothing for a ticket without the label, for a pull request and for an unknown number", async () => {
  gh.setBugIssues([rest(50), rest(60, { labels: [] }), rest(61, { pull_request: {} })]);
  for (const n of [60, 61, 62]) {
    expect((await deliver(`w-no-${n}`, n)).status).toBe(202);
    await vi.waitFor(() => expect(logs.some((l) => l.includes(`webhook ticket #${n} is not ready`))).toBe(true), { timeout: 15_000, interval: 20 });
  }
  await idle();
  expect(queued().filter((n) => ["60", "61", "62"].includes(n ?? ""))).toEqual([]);
});

it("queues one more check for calls that arrive during a check, and keeps their ticket", async () => {
  gh.setBugIssues([rest(50), rest(70)]);
  const before = lists();
  const release = gh.hold("issue list");
  try {
    expect((await deliver("w-2")).status).toBe(202);
    await vi.waitFor(() => expect(ctx.watchers.checksBusy()).toBe(true), { timeout: 15_000, interval: 20 });
    expect((await deliver("w-3", 70)).status).toBe(202);
    expect((await deliver("w-4", 70)).status).toBe(202);
  } finally {
    release();
  }
  await vi.waitFor(() => expect(queued()).toContain("70"), { timeout: 15_000, interval: 20 });
  await idle();
  expect(lists() - before).toBe(2);
  await finishAll();
});

it("keeps the ticket when the check cannot read the issues, and takes it in the next one", async () => {
  gh.setBugIssues([rest(50), rest(70), rest(80)]);
  process.env.FAKE_GH_FAIL = "issue list";
  expect((await deliver("w-5", 80)).status).toBe(202);
  await vi.waitFor(() => expect(ctx.watchers.tracked()[0]?.status.lastError).toBeDefined(), { timeout: 15_000, interval: 20 });
  delete process.env.FAKE_GH_FAIL;
  await vi.waitFor(() => expect(ctx.watchers.checksBusy()).toBe(false), { timeout: 15_000, interval: 20 });
  expect((await deliver("w-6")).status).toBe(202);
  await vi.waitFor(() => expect(queued()).toContain("80"), { timeout: 15_000, interval: 20 });
  await idle();
  await finishAll();
});

it("keeps the ticket when a later step of the check fails, after the ticket was read", async () => {
  // 100 listed stories (all excluded) make the check ask for the bug stories on their own; that call fails
  const issues = process.env.FAKE_GH_ISSUES;
  delete process.env.FAKE_GH_LIST_LIMIT;
  process.env.FAKE_GH_ISSUES = JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ number: 1001 + i, title: `issue ${1001 + i}`, labels: [...label, { name: "x-skip" }], body: "" })));
  gh.setBugIssues([rest(90)]);
  process.env.FAKE_GH_FAIL_ON = "sort:created-asc";
  try {
    expect((await deliver("w-late-1", 90)).status).toBe(202);
    await vi.waitFor(() => expect(ctx.watchers.tracked()[0]?.status.lastError).toContain("boom"), { timeout: 15_000, interval: 20 });
    await vi.waitFor(() => expect(ctx.watchers.checksBusy()).toBe(false), { timeout: 15_000, interval: 20 });
    expect(gh.ghLog()).toContain("issues/90"); // the ticket itself was read
    expect(queued()).not.toContain("90");
    expect(unfinished()).toEqual(["90"]);
    delete process.env.FAKE_GH_FAIL_ON;
    expect((await deliver("w-late-2")).status).toBe(202);
    await vi.waitFor(() => expect(queued()).toContain("90"), { timeout: 15_000, interval: 20 });
    await idle();
    await finishAll();
  } finally {
    delete process.env.FAKE_GH_FAIL_ON;
    process.env.FAKE_GH_LIST_LIMIT = "1";
    process.env.FAKE_GH_ISSUES = issues;
  }
});

it("starts the check with the ticket after a stop between the saved reservation and the start of the check", async () => {
  gh.setBugIssues([rest(100)]);
  const ts = now();
  // The process dies here: the reservation is on the disk and the watcher was never told.
  const stop = vi.spyOn(ctx.watchers, "kickNow").mockImplementation(() => { throw new Error("stopped here"); });
  expect((await deliver("w-stop", 100, ts)).status).toBe(500);
  expect(stop).toHaveBeenCalledTimes(1);
  stop.mockRestore();
  expect(unfinished()).toEqual(["100"]);
  close();
  await begin();
  expect((await deliver("w-stop", 100, ts)).status).toBe(409); // a repeat starts nothing twice, and nothing is lost:
  await vi.waitFor(() => expect(queued()).toContain("100"), { timeout: 15_000, interval: 20 });
  await idle();
  await finishAll();
});

it("takes up saved tickets at the end of a later check when they could not be read at start (#2045)", async () => {
  gh.setBugIssues([rest(130)]);
  const stop = vi.spyOn(ctx.watchers, "kickNow").mockImplementation(() => { throw new Error("stopped here"); });
  expect((await deliver("w-unread", 130)).status).toBe(500);
  stop.mockRestore();
  expect(unfinished()).toEqual(["130"]);
  close();
  const path = join(home, DELIVERIES_FILE);
  const kept = readFileSync(path, "utf8");
  const mark = logs.length;
  writeFileSync(path, "{");
  try {
    await begin();
    await idle();
    expect(logs.slice(mark).some((l) => l.includes("could not be taken up") && l.endsWith("tries again"))).toBe(true);
    expect(queued()).not.toContain("130");
  } finally {
    writeFileSync(path, kept);
  }
  ctx.watchers.kickNow("web-w"); // no restart: the end of this check takes the ticket up
  await vi.waitFor(() => expect(queued()).toContain("130"), { timeout: 15_000, interval: 20 });
  await idle();
  await finishAll();
});

it("takes the ticket up again after a stop in the middle of its check", async () => {
  gh.setBugIssues([rest(110)]);
  const release = gh.hold("issue list");
  // A clean close lets a running check end; a kill does not. So the held call fails once it is let go: the old check does nothing more.
  process.env.FAKE_GH_FAIL = "issue list";
  try {
    expect((await deliver("w-mid", 110)).status).toBe(202);
    await vi.waitFor(() => expect(ctx.watchers.checksBusy()).toBe(true), { timeout: 15_000, interval: 20 });
    const old = ctx.watchers;
    close();
    release();
    await vi.waitFor(() => expect(old.checksBusy()).toBe(false), { timeout: 15_000, interval: 20 });
  } finally {
    release();
    delete process.env.FAKE_GH_FAIL;
  }
  expect(queued()).not.toContain("110");
  expect(unfinished()).toEqual(["110"]);
  await begin();
  await vi.waitFor(() => expect(queued()).toContain("110"), { timeout: 15_000, interval: 20 });
  await idle();
  await finishAll();
});

it("keeps an unlisted ticket whose comments cannot be read, also across a restart", async () => {
  gh.setBugIssues([rest(120, { labels: [...label, { name: STATUS_LABELS.needsInfo.name }] })]);
  process.env.FAKE_GH_FAIL_ON = "issue view 120";
  try {
    expect((await deliver("w-read", 120)).status).toBe(202);
    await vi.waitFor(() => expect(gh.ghLog()).toContain("issue view 120"), { timeout: 15_000, interval: 20 });
    await idle();
    expect(ctx.watchers.tracked()[0]?.status.lastError).toBeUndefined(); // the check itself ends well
    expect(unfinished()).toEqual(["120"]);
    close();
    await begin();
    await idle();
    expect(unfinished()).toEqual(["120"]);
  } finally {
    delete process.env.FAKE_GH_FAIL_ON;
  }
  expect(queued()).not.toContain("120");
  // a person takes the question label away: the next check (no new call) finds the issue through the ticket
  gh.setBugIssues([rest(120)]);
  ctx.watchers.kickNow("web-w");
  await vi.waitFor(() => expect(queued()).toContain("120"), { timeout: 15_000, interval: 20 });
  await idle();
  await finishAll();
});

it("keeps an unlisted ticket with done and a waiting label while its comments cannot be read", async () => {
  gh.setBugIssues([rest(121, { labels: [...label, { name: STATUS_LABELS.done.name }, { name: STATUS_LABELS.needsInfo.name }] })]);
  process.env.FAKE_GH_FAIL_ON = "issue view 121";
  try {
    expect((await deliver("w-mixed", 121)).status).toBe(202);
    await vi.waitFor(() => expect(gh.ghLog()).toContain("issue view 121"), { timeout: 15_000, interval: 20 });
    await idle();
    expect(unfinished()).toEqual(["121"]);
    close();
    await begin();
    await idle();
    expect(unfinished()).toEqual(["121"]);
  } finally {
    delete process.env.FAKE_GH_FAIL_ON;
  }
  gh.setBugIssues([]);
  ctx.watchers.kickNow("web-w");
  await vi.waitFor(() => expect(unfinished()).toEqual([]), { timeout: 15_000, interval: 20 });
  await idle();
});

it("is finished with a ticket at once when the complete list shows its issue", async () => {
  const limit = process.env.FAKE_GH_LIST_LIMIT;
  delete process.env.FAKE_GH_LIST_LIMIT;
  try {
    expect((await deliver("w-listed", 4)).status).toBe(202);
    await vi.waitFor(() => expect(unfinished()).toEqual([]), { timeout: 15_000, interval: 20 });
    await idle();
  } finally {
    process.env.FAKE_GH_LIST_LIMIT = limit;
  }
});

it("refuses a delivery again after a restart of the server", async () => {
  const ts = now();
  expect((await deliver("w-7", undefined, ts)).status).toBe(202);
  await idle();
  close();
  await begin();
  await idle();
  const before = lists();
  const again = await deliver("w-7", undefined, ts);
  expect(again.status).toBe(409);
  expect(await again.json()).toEqual({ error: "this delivery was received already" });
  expect(ctx.watchers.checksBusy()).toBe(false);
  expect(lists()).toBe(before);
});
