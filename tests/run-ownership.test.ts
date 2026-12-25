import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { userCommand, type UserIo } from "../src/auth/cli.js";
import { limitsPath } from "../src/auth/limits.js";
import { createUser } from "../src/auth/users.js";
import { parseFlow } from "../src/flow/load.js";
import { RULES, ruleKey } from "../src/server/permissions.js";
import { resolveSkills } from "../src/skills/resolve.js";
import { buildRunSkillLock, planHashOf, runSkillLockSummary, writeRunSkillLock } from "../src/skills/run-lock.js";
import type { ServerOptions, startServer } from "../src/server/server.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { startTestServer } from "./helpers/port.js";
import { TEST_PASSWORD, signInAs, type TestSession } from "./helpers/session.js";

/* A server for each describe on its own data folder: FACTORY_HOME is set while it runs. */
interface Srv {
  base: string;
  tmp: string;
  home: string;
  runsDir: string;
  repo: string;
  ctx: Awaited<ReturnType<typeof startServer>>["ctx"];
  close: () => void;
}

const savedHome = process.env.FACTORY_HOME;
let kc: FakeKeychain;
const open: Srv[] = [];

beforeAll(() => void (kc = fakeKeychain()));
afterAll(() => {
  for (const s of open) s.close();
  kc.remove();
  if (savedHome === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = savedHome;
});

const WALK = `name: walk
workspace: empty
publish:
  enabled: true
steps:
  - {id: say, type: shell, run: "echo hi"}
  - {id: gate, type: approval, message: "Go?"}
`;
const SLOW = `name: slow
workspace: empty
one_per_repo: true
publish:
  enabled: true
steps:
  - {id: a, type: shell, run: "sleep 2"}
`;

/** Home and repo are made first, so the caller can put files in them before the server starts. */
function prepare() {
  const tmp = mkdtempSync(join(tmpdir(), "run-own-"));
  const home = join(tmp, "home");
  const repo = join(tmp, "repo");
  mkdirSync(repo);
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: repo, stdio: "ignore" });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "init");
  process.env.FACTORY_HOME = home;
  return { tmp, home, repo, runsDir: join(tmp, "runs") };
}

async function boot(p: ReturnType<typeof prepare>, extra: Partial<Omit<ServerOptions, "port">> = {}): Promise<Srv> {
  const started = await startTestServer({ repo: p.repo, runsDir: p.runsDir, claudeBin: resolve("tests/fixtures/fake-claude.mjs"), watchers: false, log: () => {}, ...extra });
  const s: Srv = {
    ...p,
    base: started.base,
    ctx: started.ctx,
    close: () => {
      started.close();
      rmSync(p.tmp, { recursive: true, force: true });
    },
  };
  open.push(s);
  return s;
}

const call = async (s: Srv, who: TestSession, method: string, path: string, body?: unknown) => {
  const r = await fetch(s.base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...who.headers(method) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, text, json: () => JSON.parse(text) };
};

/** A stream call: the status, the type and what arrives in the first moments (the stream is then closed). */
async function stream(s: Srv, who: TestSession, path: string, ms = 300) {
  const ctl = new AbortController();
  const r = await fetch(s.base + path, { headers: who.headers(), signal: ctl.signal });
  let text = "";
  if (r.status !== 200) text = await r.text();
  else {
    const reader = r.body!.getReader();
    const end = Date.now() + ms;
    const timer = setTimeout(() => ctl.abort(), ms);
    try {
      while (Date.now() < end) {
        const { value, done } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
      }
    } catch {
      // aborted
    }
    clearTimeout(timer);
  }
  ctl.abort();
  return { status: r.status, type: r.headers.get("content-type") ?? "", text };
}

const runJson = (s: Srv, id: string) => JSON.parse(readFileSync(join(s.runsDir, id, "run.json"), "utf8"));
const until = async (fn: () => boolean, ms = 4000) => {
  const end = Date.now() + ms;
  while (!fn() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  return fn();
};
const saveFlow = async (s: Srv, admin: TestSession, name: string, yaml: string) => expect((await call(s, admin, "PUT", `/api/flows/${name}`, { yaml, scope: "repo" })).status).toBe(200);
const writeRun = (s: Srv, id: string, extra: Record<string, unknown> = {}) => {
  mkdirSync(join(s.runsDir, id), { recursive: true });
  writeFileSync(join(s.runsDir, id, "run.json"), JSON.stringify({
    runId: id, flow: "old", task: "", vars: {}, repo: s.repo, status: "succeeded", runDir: join(s.runsDir, id),
    startedAt: "2026-01-01T00:00:00.000Z", totalCostUsd: 0, history: [], state: { next: null, steps: {}, visits: {} }, ...extra,
  }));
};
const ownerRows = (ls: { runId: string; ownerName?: string }[]) => Object.fromEntries(ls.map((r) => [r.runId, r.ownerName]));

describe("runs of other accounts", () => {
  let s: Srv;
  let admin: TestSession;
  let ann: TestSession;
  let bob: TestSession;
  const startRun = async (who: TestSession, flow = "walk") => {
    const r = await call(s, who, "POST", "/api/runs", { flow, task: flow });
    expect(r.status).toBe(201);
    return r.json().runId as string;
  };
  const waitingRun = async (who: TestSession) => {
    const id = await startRun(who);
    expect((await s.ctx.scheduler.wait(id))?.status).toBe("waiting");
    return id;
  };

  beforeAll(async () => {
    s = await boot(prepare());
    admin = await signInAs(s.base);
    ann = await signInAs(s.base, { name: "Ann", email: "ann@example.com", role: "user" });
    bob = await signInAs(s.base, { name: "Bob", email: "bob@example.com", role: "user" });
    await saveFlow(s, admin, "walk", WALK);
    await saveFlow(s, admin, "slow", SLOW);
  });
  afterEach(() => {
    for (const q of [...s.ctx.scheduler.queue().pending, ...s.ctx.scheduler.queue().active]) s.ctx.scheduler.cancel(q.runId);
  });

  const own = RULES.filter((r) => r.user === "own");
  const pathFor = (rule: (typeof own)[number], id: string) => `/api/${rule.path.replace(":id", id).replace(":n", "0")}`;
  const ask = async (who: TestSession, rule: (typeof own)[number], id: string, body: unknown = {}) => {
    if (rule.path.endsWith("/events")) return stream(s, who, pathFor(rule, id), 100);
    const r = await call(s, who, rule.method, pathFor(rule, id), rule.method === "POST" ? body : undefined);
    return { status: r.status, type: "application/json", text: r.text };
  };

  /** A finding the security gate blocks on, and the body that accepts it. */
  const blockedGate = (id: string) => {
    const fingerprint = "a".repeat(64);
    const head = "b".repeat(40);
    mkdirSync(join(s.runsDir, id, "merge-gate"), { recursive: true });
    const finding = { fingerprint, tool: "t", rule: "r1", file: "a.ts", line: 3, level: "error", message: "bad" };
    writeFileSync(join(s.runsDir, id, "merge-gate", "blocking.json"), JSON.stringify({ version: 1, base: "d".repeat(40), head, level: "error", findings: [finding], more: 0 }));
    return { fingerprint, commit: head, reason: "a false positive" };
  };

  it("answers 404 to another account on every run route, like for an unknown run, and changes nothing", async () => {
    const annRun = await waitingRun(ann);
    const noOwner = "noowner-run";
    writeRun(s, noOwner, { status: "waiting" });
    const { owner: _o, ...bare } = runJson(s, noOwner);
    writeFileSync(join(s.runsDir, noOwner, "run.json"), JSON.stringify(bare));
    const broken = "broken-run";
    mkdirSync(join(s.runsDir, broken));
    writeFileSync(join(s.runsDir, broken, "run.json"), "{ not json");
    const before = readFileSync(join(s.runsDir, annRun, "run.json"), "utf8");
    expect(own.length).toBeGreaterThanOrEqual(7);
    for (const rule of own) {
      const key = ruleKey(rule);
      const unknown = await ask(bob, rule, "unknown-run");
      expect(unknown.status, key).toBe(404);
      const answers = await Promise.all([annRun, noOwner, broken].map((id) => ask(bob, rule, id)));
      for (const a of answers) {
        expect(a.status, key).toBe(404);
        expect(a.text, key).toBe(unknown.text);
        expect(a.type, key).toContain("application/json");
      }
    }
    expect(readFileSync(join(s.runsDir, annRun, "run.json"), "utf8")).toBe(before);
    expect(runJson(s, annRun).status).toBe("waiting");
  });

  it("lets the owner and the admin through", async () => {
    // The answer route has its own tests (tests/run-answer.test.ts): it needs a run that stopped with questions.
    // The checks routes need a body (a check of the plan; the text of a new check): tests/permissions.test.ts ("own runs") covers the owner.
    for (const rule of own.filter((r) => !r.path.endsWith("/answer") && !r.path.endsWith("/checks") && !r.path.endsWith("/checks/add"))) {
      const mine = await waitingRun(ann);
      const r = await ask(ann, rule, mine, rule.path.endsWith("/security-gate/accept") ? blockedGate(mine) : {});
      // A waiting run cannot be archived (409); tests/run-archive.test.ts covers finished runs.
      if (/\/((un)?archive|not-now)$/.test(rule.path)) expect(r.status, ruleKey(rule)).toBe(409);
      else expect(r.status, ruleKey(rule)).toBeLessThan(300);
      await s.ctx.scheduler.idle();
    }
    const id = await waitingRun(ann);
    expect((await call(s, admin, "GET", `/api/runs/${id}`)).status).toBe(200);
  });

  it("does not let another account retry a run", async () => {
    const id = await waitingRun(ann);
    const before = readFileSync(join(s.runsDir, id, "run.json"), "utf8");
    const r = await call(s, bob, "POST", `/api/runs/${id}/resume`, { from: "say" });
    expect(r.status).toBe(404);
    expect(s.ctx.scheduler.isQueued(id) || s.ctx.scheduler.isActive(id)).toBe(false);
    expect(readFileSync(join(s.runsDir, id, "run.json"), "utf8")).toBe(before);
  });

  it("lists only the account's own runs", async () => {
    const id = await waitingRun(ann);
    const ids = async (who: TestSession) => (await call(s, who, "GET", "/api/runs")).json().map((r: { runId: string }) => r.runId);
    expect(await ids(ann)).toContain(id);
    expect(await ids(bob)).not.toContain(id);
  });

  it("shows a user their own queue and how many runs are ahead, and nothing of the others", async () => {
    const a1 = await startRun(ann, "slow");
    const b1 = await startRun(bob, "slow");
    const a2 = await startRun(ann, "slow");
    expect(s.ctx.scheduler.isActive(a1)).toBe(true);

    const annQ = await call(s, ann, "GET", "/api/queue");
    expect(annQ.text).not.toContain(b1);
    const aq = annQ.json();
    expect(aq.pending.map((p: { runId: string }) => p.runId)).toEqual([a2]);
    expect(aq.pending[0].ahead).toBe(1);
    expect(aq.active.map((a: { runId: string }) => a.runId)).toEqual([a1]);

    const bobQ = await call(s, bob, "GET", "/api/queue");
    expect(bobQ.text).not.toContain(a1);
    expect(bobQ.text).not.toContain(a2);
    const bq = bobQ.json();
    expect(bq.pending.map((p: { runId: string }) => p.runId)).toEqual([b1]);
    expect(bq.pending[0].ahead).toBe(0);
    expect(bq.pending[0].next.afterRun).toBeUndefined();
    expect(bq.pending[0].next.where.url).toBe("#/runs");
    expect(bq.active).toEqual([]);

    const adminQ = (await call(s, admin, "GET", "/api/queue")).json();
    expect(adminQ.pending.map((p: { runId: string }) => p.runId)).toEqual([b1, a2]);
    expect(adminQ.pending[0].next.where.url).toBe(`#/runs/${a1}`);

    const cy = await signInAs(s.base, { name: "Cy", email: "cy@example.com", role: "user" });
    expect((await call(s, cy, "GET", "/api/queue")).json()).toEqual({ pending: [], active: [] });

    // Bob's run starts once Ann's first one is gone: its page and its stream do not name Ann's runs.
    s.ctx.scheduler.cancel(a1);
    expect(await until(() => s.ctx.scheduler.isActive(b1))).toBe(true);
    const detail = await call(s, bob, "GET", `/api/runs/${b1}`);
    expect(detail.status).toBe(200);
    expect(detail.text).not.toContain(a1);
    expect(detail.text).not.toContain(a2);
    const ev = await stream(s, bob, `/api/runs/${b1}/events`);
    expect(ev.status).toBe(200);
    expect(ev.text).not.toContain(a1);
    expect(ev.text).not.toContain(a2);
  });

  it("does not show a user the id of another account's run in a code-area wait", async () => {
    const bobRun = await waitingRun(bob);
    const id = "20260101-000000-area";
    writeRun(s, id, {
      owner: ann.user.id, status: "waiting", waiting: { stepId: "g", message: "m", since: "2026-01-01T00:00:00.000Z" },
      history: [{ id: "claim_areas", type: "shell", visit: 1, ok: true, output: `waiting for run ${bobRun} (src)`, startedAt: "2026-01-01T00:00:00.000Z", durationMs: 1, logFile: join(s.runsDir, id, "logs", "0.log") }],
    });
    for (const path of ["/api/runs", `/api/runs/${id}`]) {
      const own = await call(s, ann, "GET", path);
      expect(own.status).toBe(200);
      expect(own.text, path).not.toContain(bobRun);
    }
    const ev = await stream(s, ann, `/api/runs/${id}/events`);
    expect(ev.text).not.toContain(bobRun);
    expect((await call(s, admin, "GET", `/api/runs/${id}`)).text).toContain(bobRun);
  });

  describe("skills of a run", () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const GATE = { id: "risk_gate", type: "shell", run: "$FACTORY_TOOLS/skill-request" };
    const req = {
      version: 1,
      skills: [{ id: "a", reason: "Needed", evidence: ["catalogue:a"] }, { id: "b", reason: "Also", evidence: ["path:src/b.ts"] }],
    };
    const skillRun = (id: string, withLock: boolean) => {
      const dir = join(s.runsDir, id);
      mkdirSync(dir, { recursive: true });
      const output = `READY\nSKILL_REQUEST: ${JSON.stringify(req)}`;
      const entry = {
        id: "a", version: "1.0.0", digest, key: "a@1.0.0", source: "admin", label: "x", dir: "/secret/dir", trust: "approved", pin: "pinned", active: true,
        pkg: { id: "a", version: "1.0.0", description: "d", instructions: "BODY", roles: [], dependencies: [], conflicts: [] },
      };
      const resolution = resolveSkills({ skills: [entry], byKey: new Map([[entry.key, entry]]), problems: [] } as never, ["a"]);
      const lock = buildRunSkillLock({ runId: id, resolution, request: req as never, sourceOf: () => "admin", planHash: planHashOf(output), commit: "f".repeat(40) });
      const { lockDigest } = withLock ? writeRunSkillLock(dir, lock) : { lockDigest: "" };
      writeRun(s, id, {
        owner: ann.user.id,
        flowDef: { name: "f", steps: [GATE] },
        history: [{ id: "risk_gate", type: "shell", visit: 1, ok: true, output, startedAt: "2026-01-01T00:00:00.000Z", durationMs: 1, logFile: join(dir, "0.log") }],
        skillLock: runSkillLockSummary(lock, lockDigest || digest),
        skillPlan: {
          version: 1, role: "coder", action: "stop", warnings: [], reason: "skills not resolved", gate: "risk_gate", at: "2026-01-01T00:00:00.000Z", checks: 1,
          selected: [{ id: "a", version: "1.0.0", digest }],
          unresolved: [{ id: "b", code: "unknown", kind: "unknown", risk: "low", action: "stop", because: "policy", mandatory: false, message: "No skill b is installed." }],
        },
      });
    };

    it("gives the owner the skill view without digest, source or commit, and an admin with them", async () => {
      const id = "20260101-000000-skill";
      skillRun(id, true);
      const own = await call(s, ann, "GET", `/api/runs/${id}`);
      expect(own.status).toBe(200);
      const v = own.json().skillView;
      expect(v.lock).toBe("ok");
      expect(v.resolved.map((x: { id: string }) => x.id)).toEqual(["a"]);
      expect(v.requested.map((x: { id: string; state: string }) => `${x.id}:${x.state}`)).toEqual(["a:selected", "b:missing"]);
      expect(own.text).not.toMatch(/"(digest|source|commit)"/);
      expect(own.text).not.toContain(s.runsDir);
      expect(own.text).not.toContain("BODY");
      const adm = (await call(s, admin, "GET", `/api/runs/${id}`)).json().skillView;
      expect(adm.resolved[0]).toMatchObject({ digest, source: "admin" });
      expect(adm.commit).toBe("f".repeat(40));
      expect(adm.checkedAt).toEqual(expect.any(String));
    });

    it("gives another account the same answer as for an unknown run", async () => {
      const id = "20260101-000000-skill-b";
      skillRun(id, true);
      const other = await call(s, bob, "GET", `/api/runs/${id}`);
      const unknown = await call(s, bob, "GET", "/api/runs/unknown-run");
      expect(other.status).toBe(404);
      expect(other.text).toBe(unknown.text);
    });

    it("leaves the skill view out of the list, and puts it in the first update of the stream", async () => {
      const id = "20260101-000000-skill-c";
      skillRun(id, true);
      const list = (await call(s, ann, "GET", "/api/runs")).json() as { runId: string }[];
      expect(list.map((r) => r.runId)).toContain(id);
      expect(list.every((r) => !("skillView" in r))).toBe(true);
      const ev = await stream(s, ann, `/api/runs/${id}/events`);
      expect(ev.text).toContain("event: update");
      expect(ev.text).toContain('"skillView"');
      expect(ev.text).not.toMatch(/"(digest|source|commit)"/);
      expect(ev.text).not.toContain(s.runsDir);
    });

    it("has no skill view for a run without skill fields", async () => {
      const id = "20260101-000000-skill-d";
      writeRun(s, id, { owner: ann.user.id });
      const r = await call(s, ann, "GET", `/api/runs/${id}`);
      expect(r.status).toBe(200);
      expect("skillView" in r.json()).toBe(false);
    });

    it("names a lock that is missing, invalid or unreadable, for both roles", async () => {
      const id = "20260101-000000-skill-e";
      skillRun(id, false);
      const file = join(s.runsDir, id, "skill-lock.json");
      const seen = async () => [await call(s, ann, "GET", `/api/runs/${id}`), await call(s, admin, "GET", `/api/runs/${id}`)].map((r) => {
        expect(r.status).toBe(200);
        return r.json().skillView.lock;
      });
      expect(await seen()).toEqual(["missing", "missing"]);
      writeFileSync(file, "not json");
      expect(await seen()).toEqual(["changed", "changed"]);
      rmSync(file);
      mkdirSync(file);
      expect(await seen()).toEqual(["changed", "changed"]);
    });
  });

  it("does not give a user another account's run through a run.json that claims its id", async () => {
    const bobRun = await waitingRun(bob);
    const forged = "20260101-000000-forg";
    writeRun(s, forged, { ...runJson(s, bobRun), runId: bobRun });
    // the forged file says it belongs to Ann, but its runId is Bob's
    const file = join(s.runsDir, forged, "run.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), owner: ann.user.id }));
    for (const who of [ann, bob]) {
      const ids = (await call(s, who, "GET", "/api/runs")).json().map((r: { runId: string }) => r.runId);
      expect(ids.filter((i: string) => i === bobRun)).toHaveLength(who === bob ? 1 : 0);
    }
  });

  it("gives an admin every run with its owner, and a filter", async () => {
    const annRun = await waitingRun(ann);
    const bobRun = await waitingRun(bob);
    const adminRun = await waitingRun(admin);
    writeRun(s, "20200101-000000-ghost", { owner: "11111111-1111-4111-8111-111111111111" });
    const list = (await call(s, admin, "GET", "/api/runs")).json();
    const rows = ownerRows(list);
    expect(rows[annRun]).toBe("Ann");
    expect(rows[bobRun]).toBe("Bob");
    expect(rows[adminRun]).toBe("Test Admin");
    expect(rows["20200101-000000-ghost"]).toBe("deleted account");

    const only = (await call(s, admin, "GET", `/api/runs?owner=${ann.user.id}`)).json();
    expect(only.length).toBeGreaterThan(0);
    expect(only.every((r: { owner: string }) => r.owner === ann.user.id)).toBe(true);
    expect(only.map((r: { runId: string }) => r.runId)).toContain(annRun);
    expect((await call(s, admin, "GET", "/api/runs?owner=00000000-0000-4000-8000-000000000000")).json()).toEqual([]);
    expect((await call(s, admin, "GET", "/api/runs?owner=a/b")).status).toBe(400);
    expect((await call(s, admin, "GET", `/api/runs?owner=${"x".repeat(65)}`)).status).toBe(400);

    const mine = (await call(s, ann, "GET", `/api/runs?owner=${bob.user.id}`)).json();
    expect(mine.map((r: { runId: string }) => r.runId)).toContain(annRun);
    expect(mine.map((r: { runId: string }) => r.runId)).not.toContain(bobRun);
    expect(mine.every((r: { ownerName?: string }) => !("ownerName" in r))).toBe(true);
    await s.ctx.scheduler.idle();
  });

  const GHOST = "11111111-1111-4111-8111-111111111111";
  const recent = () => new Date().toISOString();

  it("names the owner of each queued job for an admin, and for nobody else", async () => {
    await startRun(ann, "slow");
    const b1 = await startRun(bob, "slow");
    const a2 = await startRun(ann, "slow");
    const pending = (await call(s, admin, "GET", "/api/queue")).json().pending as { runId: string; ownerName?: string }[];
    expect(Object.fromEntries(pending.map((p) => [p.runId, p.ownerName]))).toEqual({ [b1]: "Bob", [a2]: "Ann" });

    const annQ = await call(s, ann, "GET", "/api/queue");
    expect(annQ.json().pending.every((p: object) => !("ownerName" in p))).toBe(true);
    expect(annQ.text).not.toContain("Bob");
    expect(annQ.text).not.toContain("ownerName");
    expect(annQ.text).not.toContain("costUsd");
  });

  it("names the owner on Your turn and on the board for an admin", async () => {
    const id = await waitingRun(ann);
    const turn = (await call(s, admin, "GET", "/api/your-turn")).json();
    const item = turn.groups.flatMap((g: { items: { next: { runId?: string } }[] }) => g.items).find((i: { next: { runId?: string } }) => i.next.runId === id);
    expect(item).toMatchObject({ owner: ann.user.id, ownerName: "Ann" });

    const story = (runId: string, issue: string, owner: string) =>
      writeRun(s, runId, { vars: { github_repo: "acme/app", issue }, status: "failed", startedAt: recent(), finishedAt: recent(), source: "ui", owner });
    story("20300101-000000-board-ann", "7", ann.user.id);
    story("20300101-000000-board-ghost", "8", GHOST);
    const board = (await call(s, admin, "GET", "/api/board")).json();
    const cards = board.repos.flatMap((r: { columns: { cards: { issue: number; ownerName?: string }[] }[] }) => r.columns.flatMap((c) => c.cards));
    expect(cards.find((c: { issue: number }) => c.issue === 7)).toMatchObject({ owner: ann.user.id, ownerName: "Ann" });
    expect(cards.find((c: { issue: number }) => c.issue === 8)).toMatchObject({ owner: GHOST, ownerName: "deleted account" });
    await s.ctx.scheduler.idle();
  });

  it("gives an admin the cost per user, adding up to the total", async () => {
    writeRun(s, "20300101-000000-stat-ann", { owner: ann.user.id, startedAt: recent(), totalCostUsd: 0.25 });
    writeRun(s, "20300101-000000-stat-ghost", { owner: GHOST, startedAt: recent(), totalCostUsd: 0.5 });
    writeRun(s, "20300101-000000-stat-none", { source: "refinement x", startedAt: recent(), totalCostUsd: 0.125 });
    const st = (await call(s, admin, "GET", "/api/stats")).json();
    const names = st.byUser.map((u: { name: string }) => u.name);
    expect(names).toEqual(expect.arrayContaining(["Ann", "deleted account", "no owner"]));
    expect(st.byUser.find((u: { name: string }) => u.name === "no owner").owner).toBe("");
    const costs = st.byUser.map((u: { costUsd: number }) => u.costUsd);
    expect(costs).toEqual([...costs].sort((a: number, b: number) => b - a));
    expect(Math.round(costs.reduce((a: number, b: number) => a + b, 0) * 1e4) / 1e4).toBe(st.totals.costUsd);
  });

  describe("usage against the limits", () => {
    const reset = async () => {
      await call(s, admin, "PUT", "/api/users/limits", { maxConcurrent: null, maxRunsPerDay: null, dailyBudgetUsd: null });
      for (const u of [ann, bob]) await call(s, admin, "PUT", `/api/users/${u.user.id}/limits`, { maxConcurrent: null, maxRunsPerDay: null, dailyBudgetUsd: null });
    };
    afterEach(reset);
    const usage = async () => (await call(s, admin, "GET", "/api/stats")).json();

    it("shows today's runs, cost, limits and the mark per account, and today per repository", async () => {
      expect((await call(s, admin, "PUT", "/api/users/limits", { maxRunsPerDay: 5 })).status).toBe(200);
      expect((await call(s, admin, "PUT", `/api/users/${ann.user.id}/limits`, { maxRunsPerDay: 1, dailyBudgetUsd: 0.1 })).status).toBe(200);
      writeRun(s, "20300101-000000-use-ann", { owner: ann.user.id, startedAt: recent(), totalCostUsd: 0.25, vars: { github_repo: "acme/use" } });
      writeRun(s, "20300101-000000-use-ghost", { owner: GHOST, startedAt: recent(), totalCostUsd: 0.5 });
      const st = await usage();
      const find = (id: string) => st.byUser.find((u: { owner: string }) => u.owner === id);
      expect(find(ann.user.id)).toMatchObject({ limits: { maxRunsPerDay: 1, dailyBudgetUsd: 0.1 }, atLimit: ["maxRunsPerDay", "dailyBudgetUsd"], active: 0 });
      expect(find(ann.user.id).today.runs).toBeGreaterThanOrEqual(1);
      expect(find(bob.user.id).limits.maxRunsPerDay).toBe(5);
      expect(find(GHOST)).toMatchObject({ limits: {}, atLimit: [] });
      expect(st.byRepo.every((r: { today?: object }) => typeof r.today === "object")).toBe(true);
      expect(st.byRepo.find((r: { repo: string }) => r.repo === "acme/use").today.runs).toBe(1);
    });

    it("counts runs started today for the day of the given clock only", () => {
      const noon = new Date(2021, 5, 15, 12);
      writeRun(s, "20210615-000000-day-ann", { owner: ann.user.id, startedAt: new Date(2021, 5, 15, 0, 0).toISOString() });
      expect(s.ctx.scheduler.startedTodayByOwner(noon).get(ann.user.id)).toBe(1);
      expect(s.ctx.scheduler.startedTodayByOwner(new Date(2021, 5, 14, 23, 59)).get(ann.user.id) ?? 0).toBe(0);
      expect(s.ctx.scheduler.startedTodayByOwner(new Date(2021, 5, 16, 0, 0)).get(ann.user.id) ?? 0).toBe(0);
    });

    it("gives empty limits, not an error, when limits.json is broken", async () => {
      const file = limitsPath();
      writeFileSync(file, "{ not json");
      try {
        const r = await call(s, admin, "GET", "/api/stats");
        expect(r.status).toBe(200);
        expect(r.json().byUser.every((u: { limits: object; atLimit: string[] }) => Object.keys(u.limits).length === 0 && u.atLimit.length === 0)).toBe(true);
      } finally {
        rmSync(file, { force: true });
      }
    });

    it("counts runs that are active now for their owner and marks the concurrent limit", async () => {
      const id = (await call(s, ann, "POST", "/api/runs", { flow: "slow", task: "slow" })).json().runId as string;
      expect(await until(() => s.ctx.scheduler.queue().active.some((a: { runId: string }) => a.runId === id))).toBe(true);
      await call(s, admin, "PUT", `/api/users/${ann.user.id}/limits`, { maxConcurrent: 1 });
      const line = (await usage()).byUser.find((u: { owner: string }) => u.owner === ann.user.id);
      expect(line.active).toBe(1);
      expect(line.atLimit).toContain("maxConcurrent");
    });
  });

  it("shows a user no owner, no cost and no board, turn or stats", async () => {
    for (const path of ["/api/board", "/api/your-turn", "/api/stats"]) expect((await call(s, ann, "GET", path)).status, path).toBe(403);
    const rows = (await call(s, ann, "GET", "/api/runs")).json();
    expect(rows.every((r: object) => !("ownerName" in r) && !("totalCostUsd" in r))).toBe(true);
  });
});

describe("the owner options", () => {
  it("count over every run, not only the newest 200", async () => {
    const s = await boot(prepare());
    const admin = await signInAs(s.base);
    const ann = await signInAs(s.base, { name: "Ann", email: "ann@example.com", role: "user" });
    const bob = await signInAs(s.base, { name: "Bob", email: "bob@example.com", role: "user" });
    const bobRun = "20200101-000000-bbbb";
    writeRun(s, bobRun, { owner: bob.user.id });
    writeRun(s, "20200101-000001-gone", { owner: "11111111-1111-4111-8111-111111111111" });
    for (let i = 0; i < 200; i++) writeRun(s, `20200102-${String(i).padStart(6, "0")}-aaaa`, { owner: ann.user.id });

    const list = (await call(s, admin, "GET", "/api/runs")).json();
    expect(list).toHaveLength(200);
    expect(list.map((r: { runId: string }) => r.runId)).not.toContain(bobRun);
    const owners = (await call(s, admin, "GET", "/api/run-owners")).json();
    expect(owners).toEqual([
      { id: ann.user.id, name: "Ann", runs: 200 },
      { id: bob.user.id, name: "Bob", runs: 1 },
      { id: "11111111-1111-4111-8111-111111111111", name: "deleted account", runs: 1 },
    ].sort((a, b) => a.name.localeCompare(b.name)));
    const bobs = (await call(s, admin, "GET", `/api/runs?owner=${bob.user.id}`)).json();
    expect(bobs.map((r: { runId: string }) => r.runId)).toEqual([bobRun]);
    expect((await call(s, ann, "GET", "/api/run-owners")).status).toBe(403);
  });
});

describe("the owner of a watcher in the config", () => {
  it("is refused for a new or changed watcher: watchers other than the monitor live on the Watchers page", async () => {
    const p = prepare();
    mkdirSync(p.home, { recursive: true });
    writeFileSync(join(p.home, "config.yaml"), "watchers:\n  - id: old\n    github_repo: a/b\n    owner: gone@example.com\n");
    const s = await boot(p);
    const admin = await signInAs(s.base);
    const file = join(p.home, "config.yaml");
    const text = readFileSync(file, "utf8");
    const watcher = (id: string, owner: string) => ({ id, github_repo: "a/b", owner });

    const bad = await call(s, admin, "PUT", "/api/config", { watchers: [watcher("new", "ann@example.com")] });
    expect(bad.status).toBe(400);
    expect(bad.text).toContain("Watchers page");
    expect(readFileSync(file, "utf8")).toBe(text);
    const changed = await call(s, admin, "PUT", "/api/config", { watchers: [watcher("old", "other@example.com")] });
    expect(changed.status).toBe(400);
    expect(changed.text).toContain("Watchers page");
  });

  it("keeps a watcher whose unknown owner was saved before, when another setting changes", async () => {
    const p = prepare();
    mkdirSync(p.home, { recursive: true });
    writeFileSync(join(p.home, "config.yaml"), "watchers:\n  - id: old\n    github_repo: a/b\n    owner: gone@example.com\n");
    const s = await boot(p);
    const admin = await signInAs(s.base);
    const r = await call(s, admin, "PUT", "/api/config", { concurrency: 3, watchers: [{ id: "old", github_repo: "a/b", owner: "gone@example.com" }] });
    expect(r.status).toBe(200);
  });
});

describe("runs of older versions", () => {
  it("go to the first admin at start, with the file time kept", async () => {
    const p = prepare();
    mkdirSync(p.home, { recursive: true });
    const admin = await createUser({ name: "Test Admin", email: "admin@example.com", password: TEST_PASSWORD, role: "admin" });
    const s0 = { runsDir: p.runsDir, repo: p.repo } as Srv;
    writeRun(s0, "20260101-000000-aaaa");
    writeRun(s0, "20260101-000001-bbbb", { status: "running", pid: 2 ** 22 + 12345 });
    const past = new Date("2026-01-05T10:00:00.000Z");
    const file = (id: string) => join(p.runsDir, id, "run.json");
    utimesSync(file("20260101-000001-bbbb"), past, past);
    const s = await boot(p);
    expect(runJson(s, "20260101-000000-aaaa").owner).toBe(admin.id);
    expect(runJson(s, "20260101-000001-bbbb").owner).toBe(admin.id);
    expect(statSync(file("20260101-000001-bbbb")).mtime.toISOString()).toBe(past.toISOString());
    const who = await signInAs(s.base);
    const list = (await call(s, who, "GET", "/api/runs")).json();
    expect(list.map((r: { ownerName: string }) => r.ownerName)).toEqual(["Test Admin", "Test Admin"]);
    expect(list.find((r: { runId: string }) => r.runId === "20260101-000001-bbbb").finishedAt).toBe(past.toISOString());
  });

  it("go to the admin made on the setup page", async () => {
    const p = prepare();
    const s = await boot(p);
    writeRun(s, "20260101-000000-aaaa");
    expect(runJson(s, "20260101-000000-aaaa").owner).toBeUndefined();
    const r = await fetch(s.base + "/api/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Ann", email: "ann@example.com", password: TEST_PASSWORD }) });
    expect(r.status).toBe(201);
    const { user } = (await r.json()) as { user: { id: string } };
    expect(runJson(s, "20260101-000000-aaaa").owner).toBe(user.id);
  });

  it("go to an admin made with the command line while the server runs", async () => {
    const p = prepare();
    const s = await boot(p, { adoptEveryMs: 50 });
    writeRun(s, "20260101-000000-aaaa");
    const answers = ["Ann", "ann@example.com"];
    const hidden = [TEST_PASSWORD, TEST_PASSWORD];
    const io: UserIo = { isTTY: true, ask: async () => answers.shift()!, askHidden: async () => hidden.shift()!, readStdinLine: async () => undefined, out: () => {} };
    expect(await userCommand({ positionals: ["create"], values: { admin: true } }, io)).toBe(0);
    expect(await until(() => !!runJson(s, "20260101-000000-aaaa").owner, 2000)).toBe(true);
  });

  it("are given to the admin after a run that was live has ended", async () => {
    const p = prepare();
    mkdirSync(p.home, { recursive: true });
    const flow = parseFlow("name: sleepy\nworkspace: empty\nsteps:\n  - {id: a, type: shell, run: 'sleep 4'}\n");
    writeFileSync(join(p.home, "queue.json"), JSON.stringify([{ runId: "20260101-000000-live", job: { kind: "run", flow, task: "", repo: p.repo, vars: {} }, enqueuedAt: new Date().toISOString() }]));
    const s = await boot(p, { adoptEveryMs: 50 });
    expect(await until(() => existsSync(join(p.runsDir, "20260101-000000-live", "run.json")))).toBe(true);
    const r = await fetch(s.base + "/api/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Ann", email: "ann@example.com", password: TEST_PASSWORD }) });
    expect(r.status).toBe(201);
    const { user } = (await r.json()) as { user: { id: string } };
    expect(s.ctx.scheduler.isActive("20260101-000000-live")).toBe(true);
    expect(runJson(s, "20260101-000000-live").owner).toBeUndefined();
    await s.ctx.scheduler.idle();
    expect(await until(() => runJson(s, "20260101-000000-live").owner === user.id, 3000)).toBe(true);
    const done = runJson(s, "20260101-000000-live");
    expect(done.status).toBe("succeeded");
    expect(done.history.map((h: { id: string }) => h.id)).toEqual(["a"]);
  });
});

describe("an admin starts like a user", () => {
  let s: Srv;
  let admin: TestSession;
  let ann: TestSession;
  const PICK = `name: pick
workspace: empty
vars:
  github_repo: ""
  x: flow
publish:
  enabled: true
  vars:
    github_repo: {mode: input}
steps:
  - {id: a, type: shell, run: "true"}
`;
  const start = (who: TestSession, body: unknown) => call(s, who, "POST", "/api/runs", body);

  beforeAll(async () => {
    s = await boot(prepare());
    admin = await signInAs(s.base);
    ann = await signInAs(s.base, { name: "Ann", email: "ann@example.com", role: "user" });
    expect((await call(s, admin, "POST", "/api/repos", { name: "adm/app" })).status).toBe(201);
    expect((await call(s, ann, "POST", "/api/repos", { name: "acme/app" })).status).toBe(201);
    await saveFlow(s, admin, "pick", PICK);
  });

  it("starts on an own repository, owned by the admin", async () => {
    const r = await start(admin, { flow: "pick", task: "t", vars: { github_repo: "adm/app" }, likeUser: true });
    expect(r.status, r.text).toBe(201);
    const id = r.json().runId as string;
    await s.ctx.scheduler.wait(id);
    expect(runJson(s, id)).toMatchObject({ owner: admin.user.id, source: "ui", repo: s.repo, vars: { github_repo: "adm/app" } });
    const list = (await call(s, admin, "GET", "/api/runs")).json() as { runId: string; ownerName?: string }[];
    expect(ownerRows(list)[id]).toBe("Test Admin");
  });

  it("freezes the variables", async () => {
    const spy = vi.spyOn(s.ctx.scheduler, "submit");
    try {
      expect((await start(admin, { flow: "pick", vars: { github_repo: "adm/app" }, likeUser: true })).status).toBe(201);
      expect(spy.mock.calls.at(-1)![0]).toMatchObject({ kind: "run", frozenVars: true });
      expect((await start(admin, { flow: "pick", vars: { github_repo: "adm/app" } })).status).toBe(201);
      expect(spy.mock.calls.at(-1)![0]).not.toHaveProperty("frozenVars");
    } finally {
      spy.mockRestore();
    }
  });

  it.each([[[]], [["repository-not-allowed"]]])("refuses a foreign repository, but only when asked to start like a user (policy.enforce %j)", async (enforce) => {
    const file = join(s.home, "config.yaml");
    const before = existsSync(file) ? readFileSync(file, "utf8") : undefined;
    writeFileSync(file, `${before ?? ""}\npolicy:\n  enforce: ${JSON.stringify(enforce)}\n`);
    s.ctx.reloadConfig();
    try {
      expect((await start(admin, { flow: "pick", vars: { github_repo: "acme/app" }, likeUser: true })).status).toBe(403);
      expect((await start(admin, { flow: "pick", vars: { github_repo: "acme/app" } })).status).toBe(201);
    } finally {
      if (before === undefined) rmSync(file, { force: true });
      else writeFileSync(file, before);
      s.ctx.reloadConfig();
    }
  });

  it("refuses an unknown or architect flow, even a published copy", async () => {
    expect((await start(admin, { flow: "no-such-flow", likeUser: true })).status).toBe(404);
    await saveFlow(s, admin, "refine-brief", PICK.replace("name: pick", "name: refine-brief"));
    expect((await start(admin, { flow: "refine-brief", vars: { github_repo: "adm/app" }, likeUser: true })).status).toBe(404);
  });

  it("refuses a likeUser that is not true or false", async () => {
    for (const likeUser of ["yes", 1, null]) {
      const r = await start(admin, { flow: "pick", likeUser });
      expect([r.status, r.json().error]).toEqual([400, "likeUser must be true or false"]);
    }
    expect((await start(ann, { yaml: PICK, likeUser: "yes" })).status).toBe(400);
  });

  it("writes the run-start audit line", async () => {
    const r = await start(admin, { flow: "pick", vars: { github_repo: "adm/app" }, likeUser: true });
    const id = r.json().runId as string;
    const audit = (await call(s, admin, "GET", "/api/audit?action=run-start")).json() as { entries: { actor: unknown; target: unknown }[] };
    expect(audit.entries).toContainEqual(expect.objectContaining({
      actor: { type: "account", id: admin.user.id, name: "Test Admin" },
      target: { type: "text", text: id },
    }));
  });
});
