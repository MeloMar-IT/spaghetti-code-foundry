// Urgent product faults over a real server (#1805): the severity of an alert, POST /api/product-faults/:id/hotfix and what the fault page gets.
// One server for all cases; the decisions themselves are unit tests in product-fault-hotfix.test.ts.
// test-budget: about 25 s alone, mostly the one-time transform of the server code it starts; the cases themselves take a few seconds.
import { createHmac, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRole, setGrants } from "../src/auth/roles.js";
import { addCredential } from "../src/credentials/store.js";
import { OWN_CHANGE } from "../src/server/four-eyes.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { startTestServer } from "./helpers/port.js";
import { signInAs, type TestSession } from "./helpers/session.js";
import { madeByTest } from "./setup-data-catalogue.js";

let tmp: string;
let home: string;
let saved: string | undefined;
let kc: FakeKeychain;
let base: string;
let close: () => void;
let admin: TestSession;
let ann: TestSession;
let clock = Date.parse("2026-03-01T10:00:00.000Z");
const TOKEN = "placeholder-alert-token-not-real-0001";
const faultsFile = () => join(home, "product-faults.json");
const storiesFile = () => join(home, "product-faults.stories.json");
const hotfixFile = () => join(home, "product-faults.hotfix.json");
const sign = (body: string) => "sha256=" + createHmac("sha256", TOKEN).update(body).digest("hex");
const tick = () => void (clock += 120_000);
const alertBody = (over: Record<string, unknown> = {}) => JSON.stringify({ title: "TypeError: x", stack: "TypeError: x\n  at f (app.js:1:2)", ...over });

const alert = async (body: string): Promise<{ status: number; text: string; json: Record<string, unknown> }> => {
  tick();
  const r = await fetch(base + "/api/product-signals/acme/shop", { method: "POST", headers: { "content-type": "application/json", "x-signature": sign(body) }, body });
  const text = await r.text();
  return { status: r.status, text, json: r.status === 200 ? (JSON.parse(text) as Record<string, unknown>) : {} };
};
const call = async (who: TestSession, method: string, path: string, body?: unknown) => {
  const r = await fetch(base + path, { method, headers: { "content-type": "application/json", ...who.headers(method) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await r.text();
  return { status: r.status, text, json: (text.startsWith("{") ? JSON.parse(text) : {}) as Record<string, any> };
};
const hotfix = (who: TestSession, id: string, action: unknown, extra: Record<string, unknown> = {}) => call(who, "POST", `/api/product-faults/${id}/hotfix`, { action, ...extra });
/** One key of a stored file (`stories` or `hotfix`), or nothing when the file is missing. */
const readKey = (file: string, key: string): Record<string, any> => {
  try {
    return (JSON.parse(readFileSync(file, "utf8")) as Record<string, Record<string, any>>)[key] ?? {};
  } catch {
    return {};
  }
};
/** The story of each fault, both stored files together (the urgent state and approval live in the hotfix file). */
const stories = (): Record<string, any> => {
  const s = readKey(storiesFile(), "stories");
  const h = readKey(hotfixFile(), "hotfix");
  const out: Record<string, any> = {};
  for (const id of new Set([...Object.keys(s), ...Object.keys(h)])) out[id] = { ...s[id], ...h[id] };
  return out;
};
const audit = (): { action: string; target?: string; detail?: string; by: string }[] =>
  readFileSync(join(home, "audit.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { action: string; target?: string; detail?: string; by: string });
/** Puts the verdict `bug` on a fault, as the investigation does. */
const judge = (id: string, verdict = "bug") => {
  const j = JSON.parse(readFileSync(faultsFile(), "utf8")) as { faults: { id: string; investigation?: unknown }[] };
  const f = j.faults.find((x) => x.id === id)!;
  f.investigation = { at: "2026-03-01T00:00:00.000Z", verdict };
  writeFileSync(faultsFile(), JSON.stringify(j));
};
const plant = (fault: Record<string, unknown>) => {
  const j = (() => {
    try {
      return JSON.parse(readFileSync(faultsFile(), "utf8")) as { version: number; faults: unknown[] };
    } catch {
      return { version: 1, faults: [] as unknown[] };
    }
  })();
  j.faults.push({ count: 1, firstSeen: "2026-03-01T00:00:00.000Z", lastSeen: "2026-03-01T00:00:00.000Z", state: "open", text: "boom", title: "Planted", ...fault });
  writeFileSync(faultsFile(), JSON.stringify(j));
};
const urgentByAlert = (id: string) =>
  writeFileSync(hotfixFile(), JSON.stringify({ version: 1, hotfix: { ...readKey(hotfixFile(), "hotfix"), [id]: { at: "2026-03-01T00:00:00.000Z", urgent: { at: "2026-03-01T00:00:00.000Z", by: "alert" } } }, intake: {} }));
const hex = (c: string) => c.repeat(64);

beforeAll(async () => {
  saved = process.env.FACTORY_HOME;
  tmp = mkdtempSync(join(tmpdir(), "product-fault-hotfix-api-"));
  home = join(tmp, "home");
  mkdirSync(home, { recursive: true });
  process.env.FACTORY_HOME = home;
  const watcher = (repo: string, flow: string) => `  - id: ${repo.replace("/", "-")}\n    source: issues\n    github_repo: ${repo}\n    every: 1h\n    flow: ${flow}\n    label: Factory_go\n`;
  writeFileSync(join(home, "config.yaml"), [
    "hotfix_to_main: true", "approvals:", "  four_eyes: true", "watchers:", "  - id: mon\n    source: monitor\n    every: 5m",
    watcher("acme/shop", "issue-gitflow"), watcher("acme/app", "issue-gitflow"), watcher("acme/other", "issue-gitflow"), watcher("acme/plain", "github-issue"),
    "product_signals:", "  repositories:", "    acme/shop:", "      webhook:", "        secret: shop-alerts", "",
  ].join("\n"));
  kc = fakeKeychain();
  ({ close, base } = await startTestServer({ repo: tmp, runsDir: join(tmp, "runs"), claudeBin: resolve("tests/fixtures/fake-claude.mjs"), watchers: false, signInClock: () => clock }));
  admin = await signInAs(base);
  ann = await signInAs(base, { name: "Ann", email: "ann@example.com", role: "user" });
  addCredential({ userId: admin.user.id, type: "token", name: "shop-alerts", secret: TOKEN });
});
afterAll(() => {
  close();
  kc.remove();
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(tmp, { recursive: true, force: true });
});

describe("the severity of an alert", () => {
  it("marks the fault urgent for a critical alert, and an alert resent changes nothing", async () => {
    // a title of its own: the server is shared, and a retried case must not find its own fault
    const title = `Urgent ${randomUUID()}`;
    const first = await alert(alertBody({ title, severity: "critical" }));
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({ created: true, urgent: true });
    const id = String(first.json.id);
    const marked = stories()[id]?.urgent;
    expect(marked).toMatchObject({ by: "alert" });
    const again = await alert(alertBody({ title, severity: "critical" }));
    expect(again.json).toMatchObject({ id, created: false, urgent: true }); // the fault is still urgent: the answer says so
    expect(stories()[id]?.urgent).toEqual(marked); // and the stored mark is the same one, not written again
  });

  it("leaves a fault alone for another severity or none, and refuses an unknown value with a fixed text", async () => {
    const high = await alert(alertBody({ title: "Other fault", severity: "high" }));
    expect(high.status).toBe(200);
    expect(high.json.urgent).toBeUndefined();
    expect(stories()[String(high.json.id)]).toBeUndefined();
    const bad = await alert(alertBody({ title: "Third fault", severity: "urgent" }));
    expect(bad).toMatchObject({ status: 400 });
    expect(bad.text).toContain("severity must be critical, high, medium or low");
  });

  it("answers 503 when the mark cannot be saved, and a resent alert finds the same fault and saves it", async () => {
    // The intake is written first: a folder where the hotfix file belongs fails it, so the fault is not recorded at all.
    madeByTest("product-faults.hotfix.json");
    const keep = (() => {
      try {
        return readFileSync(hotfixFile(), "utf8");
      } catch {
        return undefined;
      }
    })();
    rmSync(hotfixFile(), { force: true });
    mkdirSync(hotfixFile());
    let failed;
    try {
      failed = await alert(alertBody({ title: "Resent", severity: "critical" }));
    } finally {
      rmSync(hotfixFile(), { recursive: true });
      if (keep !== undefined) writeFileSync(hotfixFile(), keep);
    }
    expect(failed.status).toBe(503);
    expect(failed.text).not.toContain(home);
    const resent = await alert(alertBody({ title: "Resent", severity: "critical" }));
    expect(resent.json).toMatchObject({ created: true, urgent: true }); // not recorded by the failed try, so it is made now
    expect(stories()[String(resent.json.id)]?.urgent).toMatchObject({ by: "alert" });
  });
});

describe("POST /api/product-faults/:id/hotfix", () => {
  const urgentId = async (title: string): Promise<string> => {
    const r = await alert(alertBody({ title, severity: "critical" }));
    judge(String(r.json.id));
    return String(r.json.id);
  };

  it("approves a fault an alert marked urgent: saved with the label, one audit line, and a second decision is a 409", async () => {
    const id = await urgentId("Approve me");
    const detail = await call(admin, "GET", `/api/product-faults/${id}`);
    expect(detail.json.fault).toMatchObject({ hotfix: "waiting", urgent: { by: "alert" } });
    expect(detail.json.fault.approveRefused).toBeUndefined();
    const ok = await hotfix(admin, id, "approve");
    expect(ok.status).toBe(200);
    expect(ok.json.fault).toMatchObject({ id, hotfix: "approved" });
    expect(stories()[id]?.hotfix).toMatchObject({ decision: "approve", label: "bug", by: admin.user.id });
    expect(audit().filter((l) => l.target === id)).toEqual([expect.objectContaining({ action: "hotfix-approve", detail: "acme/shop", by: admin.user.id })]);
    expect((await hotfix(admin, id, "approve")).status).toBe(409);
    expect((await hotfix(admin, id, "decline")).status).toBe(409);
    expect(audit().filter((l) => l.target === id)).toHaveLength(1);
  });

  it("shows one Approve hotfix item in Your turn for an admin while the fault waits, and none after the decision", async () => {
    const id = await urgentId("In Your turn");
    const ids = async (): Promise<string[]> => {
      const r = await call(admin, "GET", "/api/your-turn");
      expect(r.status, r.text).toBe(200);
      return (r.json.groups as { items: { key: string; dismissable: boolean; status?: string }[] }[]).flatMap((g) => g.items).filter((i) => i.key === `fault|hotfix|${id}`).map((i) => `${i.dismissable}`);
    };
    expect(await ids()).toEqual(["false"]);
    expect((await hotfix(admin, id, "decline")).status).toBe(200);
    expect(await ids()).toEqual([]);
  });

  it("shows a dismissable item in Your turn for an open fault judged for a person, and a dismiss hides it", async () => {
    const r = await alert(alertBody({ title: "Only a person" }));
    const id = String(r.json.id);
    judge(id, "person");
    const keys = async (): Promise<{ key: string; dismissable: boolean; link: boolean }[]> => {
      const t = await call(admin, "GET", "/api/your-turn");
      expect(t.status, t.text).toBe(200);
      return (t.json.groups as { items: { key: string; dismissable: boolean }[] }[]).flatMap((g) => g.items)
        .filter((i) => i.key === `fault|person|${id}`).map((i) => ({ key: i.key, dismissable: i.dismissable, link: JSON.stringify(i).includes(`#/product-faults/${id}`) }));
    };
    expect(await keys()).toEqual([{ key: `fault|person|${id}`, dismissable: true, link: true }]);
    const dismissed = await call(admin, "POST", "/api/your-turn/dismiss", { key: `fault|person|${id}` });
    expect(dismissed.status, dismissed.text).toBe(200);
    expect(await keys()).toEqual([]);
  });

  it("lets a person mark a fault urgent, then refuses that person the approval (four-eyes) and writes no line for the refusal", async () => {
    const r = await alert(alertBody({ title: "By hand" }));
    const id = String(r.json.id);
    judge(id);
    const marked = await hotfix(admin, id, "urgent");
    expect(marked.status).toBe(200);
    expect(marked.json.fault).toMatchObject({ urgent: { by: "person" }, hotfix: "waiting" });
    expect(JSON.stringify(marked.json)).not.toContain(admin.user.id);
    expect((await hotfix(admin, id, "urgent")).status).toBe(409);
    const detail = await call(admin, "GET", `/api/product-faults/${id}`);
    expect(detail.json.fault.approveRefused).toBe(OWN_CHANGE);
    const lines = audit().filter((l) => l.target === id).length;
    const refused = await hotfix(admin, id, "approve");
    expect(refused.status).toBe(403);
    expect(refused.json.error ?? refused.text).toContain(OWN_CHANGE);
    expect(audit().filter((l) => l.target === id)).toHaveLength(lines);
    expect(stories()[id]?.hotfix).toBeUndefined();
    const declined = await hotfix(admin, id, "decline");
    expect(declined.status).toBe(200);
    expect(stories()[id]?.hotfix).toMatchObject({ decision: "decline" });
    expect(audit().filter((l) => l.target === id).map((l) => l.action)).toEqual(["fault-urgent", "hotfix-decline"]);
  });

  it("answers 400 for a bad action or another field, and 404 for an unknown or malformed id", async () => {
    const id = await urgentId("Bad bodies");
    for (const body of [{ action: "yes" }, { action: 1 }, {}, { action: "approve", label: "bug" }]) {
      const r = await call(admin, "POST", `/api/product-faults/${id}/hotfix`, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    expect(stories()[id]?.hotfix).toBeUndefined();
    expect((await hotfix(admin, hex("0"), "urgent")).status).toBe(404);
    expect((await hotfix(admin, "not-an-id", "urgent")).status).toBe(404);
  });

  it("answers 409 for an approval when the hotfix path is not on for the repository, and shows why on the fault", async () => {
    // the repository of this fault follows an issues watcher on another flow
    const id = hex("3");
    plant({ id, repo: "acme/plain", title: "Plain", investigation: { at: "2026-03-01T00:00:00.000Z", verdict: "bug" } });
    urgentByAlert(id);
    const r = await hotfix(admin, id, "approve");
    expect(r.status).toBe(409);
    const detail = await call(admin, "GET", `/api/product-faults/${id}`);
    expect(detail.json.fault.hotfixOff).toContain("normal bug");
    expect((await hotfix(admin, id, "decline")).status).toBe(200);
  });

  it("gives a user 404 on a repository that is not theirs", async () => {
    const id = await urgentId("Not for Ann");
    const r = await hotfix(ann, id, "decline");
    expect(r.status).toBe(404);
    expect(stories()[id]?.hotfix).toBeUndefined();
  });

  it("lets an owner approve where their role allows it, and not where it does not", async () => {
    const made = async (name: string): Promise<string> => {
      const r = await call(ann, "POST", "/api/repos", { name });
      expect(r.status, r.text).toBe(201);
      return String(r.json.id ?? r.json.repo?.id);
    };
    const appId = await made("acme/app");
    await made("acme/other");
    // read-only everywhere, and the user role at acme/app only
    createRole("reader", ["see-work"]);
    setGrants(ann.user.id, [{ role: "reader", workspace: "default" }, { role: "user", repo: appId }]);
    const a = hex("4");
    const o = hex("5");
    plant({ id: a, repo: "acme/app", title: "App fault", investigation: { at: "2026-03-01T00:00:00.000Z", verdict: "bug" } });
    plant({ id: o, repo: "acme/other", title: "Other fault", investigation: { at: "2026-03-01T00:00:00.000Z", verdict: "bug" } });
    urgentByAlert(a);
    urgentByAlert(o);
    expect((await hotfix(ann, o, "approve")).status).toBe(403);
    const ok = await hotfix(ann, a, "approve");
    expect(ok.status, ok.text).toBe(200);
    expect(stories()[a]?.hotfix).toMatchObject({ decision: "approve", by: ann.user.id });
    expect(stories()[o]?.hotfix).toBeUndefined();
  });
});
