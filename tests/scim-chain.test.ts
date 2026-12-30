import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { auditPath } from "../src/auth/audit.js";
import { startProviderSession } from "../src/auth/provider-users.js";
import { setScimToken } from "../src/auth/scim-store.js";
import { readSessions } from "../src/auth/sessions.js";
import { createUser, getUser } from "../src/auth/users.js";
import { parseFlow } from "../src/flow/load.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { startTestServer } from "./helpers/port.js";
import { TEST_PASSWORD } from "./helpers/session.js";

// The real chain of a SCIM deactivation (#1709): HTTP, the server, its scheduler and runs that really work. One server for the file.
// test-budget: the test body takes about 1 s; the rest of the file's time is vitest transforming the server's import graph (about 50 s cold, 94% of the run), which a real-server test cannot avoid.
const PIA = randomUUID();
const BOB = randomUUID();
// it works until it is cancelled; the limit only ends it when the test fails
// one job per repository: a second job of the same flow waits in the queue behind the first
const LONG = "name: long\nworkspace: empty\none_per_repo: true\nsteps:\n  - {id: a, type: shell, run: \"sleep 30\"}\n";
const SHORT = "name: short\nworkspace: empty\nsteps:\n  - {id: a, type: shell, run: \"true\"}\n";

const savedHome = process.env.FACTORY_HOME;
let kc: FakeKeychain;
let tmp: string;
let repo: string;
let runsDir: string;
let token: string;
let server: Awaited<ReturnType<typeof startTestServer>>;

beforeAll(async () => {
  kc = fakeKeychain();
  tmp = mkdtempSync(join(tmpdir(), "scim-chain-"));
  process.env.FACTORY_HOME = join(tmp, "home");
  repo = join(tmp, "repo");
  mkdirSync(repo);
  runsDir = join(tmp, "runs");
  await createUser({ name: "Adm", email: "adm@example.com", password: TEST_PASSWORD, role: "admin" });
  token = setScimToken("cli");
  // no sweep in the time of the test: the route itself must stop the work
  server = await startTestServer({ repo, runsDir, claudeBin: resolve("tests/fixtures/fake-claude.mjs"), watchers: false, log: () => {}, accountSweepMs: 3_600_000 });
});
afterAll(async () => {
  // also after a failure: no run and no server is left working in the folder that is removed
  if (server) {
    for (const id of submitted) server.ctx.scheduler.cancel(id);
    await server.ctx.scheduler.idle();
    await server.close();
  }
  kc.remove();
  if (savedHome === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = savedHome;
  rmSync(tmp, { recursive: true, force: true });
});

async function scim(method: string, path: string, body: object): Promise<{ status: number; body: { active?: boolean } }> {
  const r = await fetch(`${server.base}/api/scim/v2/${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/scim+json" }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as { active?: boolean } };
}
const submitted: string[] = [];
function submit(yaml: string, owner: string): string {
  const id = server.ctx.scheduler.submit({ kind: "run", flow: parseFlow(yaml), task: "t", repo, vars: {} }, { source: "ui", owner, queuedBy: owner });
  submitted.push(id);
  return id;
}
const statusOf = (id: string) => (JSON.parse(readFileSync(join(runsDir, id, "run.json"), "utf8")) as { status: string }).status;

it("a deactivation over HTTP ends the sessions, stops the running work and lets no queued work start", async () => {
  for (const [id, name] of [[PIA, "pia"], [BOB, "bob"]] as const) {
    expect((await scim("POST", "Users", { externalId: id, userName: `${name}@example.invalid`, displayName: name })).status).toBe(201);
    startProviderSession({ id, name, role: "user", workspace: "default" });
  }
  const { scheduler } = server.ctx;
  const running = submit(LONG, PIA);
  await expect.poll(() => scheduler.isActive(running) && existsSync(join(runsDir, running, "run.json")), { timeout: 10_000 }).toBe(true);
  // work queued before the deactivation waits behind the running job
  const queuedBefore = submit(LONG, PIA);
  expect(scheduler.isQueued(queuedBefore)).toBe(true);

  const r = await scim("PATCH", `Users/${PIA}`, { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "Replace", path: "active", value: "False" }] });
  expect(r).toMatchObject({ status: 200, body: { active: false } });
  expect(getUser(PIA)?.status).toBe("blocked");
  expect(readSessions().map((s) => s.userId)).toEqual([BOB]);
  await scheduler.wait(running);
  expect(statusOf(running)).toBe("cancelled");
  expect(scheduler.isQueued(queuedBefore)).toBe(false);
  expect(existsSync(join(runsDir, queuedBefore))).toBe(false);

  // a job that reaches the queue after the block is held at its start, while the job behind it runs
  const late = submit(SHORT, PIA);
  const bobs = submit(SHORT, BOB);
  await scheduler.wait(bobs);
  expect(statusOf(bobs)).toBe("succeeded");
  expect(scheduler.isQueued(late)).toBe(true);
  expect(existsSync(join(runsDir, late))).toBe(false);

  // the directory asks again: the block stands, and the queued job is dropped
  expect((await scim("PUT", `Users/${PIA}`, { userName: "pia@example.invalid", active: false })).status).toBe(200);
  expect(scheduler.isQueued(late)).toBe(false);
  const blocks = readFileSync(auditPath(), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.action === "block");
  expect(blocks).toEqual([expect.objectContaining({ by: "scim", userId: PIA, stopWork: true })]);
});
