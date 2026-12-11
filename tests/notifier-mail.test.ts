import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MailRecipient } from "../src/auth/mail-notify.js";
import { ConfigSchema } from "../src/config.js";
import { hideValueSource, resetRedactCache } from "../src/credentials/redact.js";
import type { Notice } from "../src/notify.js";
import { setSmtpTransportForTests, type NoticeMailResult } from "../src/mail/settings.js";
import { fakeSmtp } from "./helpers/fake-smtp.js";
import { TurnNotifier } from "../src/server/notifier.js";
import type { ApiContext } from "../src/server/server.js";
import { briefsOf } from "./helpers/briefs.js";
import { flowRepo } from "./helpers/flow-repo.js";

// The e-mail channel of the notifier (#1375) against a stub context: a fake sender, no SMTP, no server.

const NOW = new Date("2026-10-01T12:00:00Z");
const at = (h: number, m = 0) => new Date(Date.UTC(2026, 9, 1, h, m));
const ago = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString();
const U1 = "11111111-1111-4111-8111-111111111111";
const U2 = "22222222-2222-4222-8222-222222222222";
const URL_BASE = "https://foundry.example.invalid";
const SECRET = "fake-secret-value-0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJ";

type Run = import("../src/engine/state.js").RunSummary;
const run = (runId: string, over: Record<string, unknown> = {}) => ({
  runId, flow: "github-issue", flowDef: { steps: [] }, task: `task ${runId}`, vars: {}, repo: flowRepo(),
  status: "waiting", waiting: { stepId: "gate", message: "ok?", since: ago(1) }, runDir: "/tmp/none", startedAt: ago(1), history: [],
  state: { next: null, steps: {}, visits: {} }, totalCostUsd: 0, source: "ui", owner: U1, ...over,
}) as never as Run;
const finished = (runId: string, status: string, finishedAt: string, over: Record<string, unknown> = {}) =>
  run(runId, { status, waiting: undefined, finishedAt, ...over });

let home: string;
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "notifier-mail-"));
  process.env.FACTORY_HOME = home;
});
afterEach(() => {
  process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
  resetRedactCache();
  vi.useRealTimers();
});

interface Rig {
  runs: Run[];
  recipients: MailRecipient[];
  sent: { to: string; subject: string; text: string }[];
  result: NoticeMailResult;
  config: ReturnType<typeof ConfigSchema.parse>;
  desktop: string[];
  logs: string[];
  mailGate?: Promise<void>;
  notifier: TurnNotifier;
}

/** A rig; `notify` is merged into the notify settings (throttle 1 minute, so a check a minute later may notify again). */
function rig(over: { notify?: Record<string, unknown>; server?: Record<string, unknown>; mail?: Record<string, unknown>; real?: boolean } = {}): Rig {
  const r = {
    runs: [] as Run[], recipients: [{ id: U1, email: "ann@example.invalid", needs: true, done: false }] as MailRecipient[], sent: [] as Rig["sent"],
    result: "sent" as NoticeMailResult, desktop: [] as string[], logs: [] as string[],
    config: ConfigSchema.parse({
      notify: { macos: false, throttle_minutes: 1, ...over.notify },
      mail: { host: "smtp.example.invalid", from: "foundry@example.invalid", ...over.mail },
      server: { public_url: URL_BASE, ...over.server },
    }),
  } as Rig;
  const ctx = {
    config: () => r.config,
    scheduler: {
      list: () => r.runs, get: (id: string) => r.runs.find((x) => x.runId === id), slimRuns: () => r.runs, slimOf: (id: string) => r.runs.find((x) => x.runId === id),
      statusOf: (id: string) => r.runs.find((x) => x.runId === id)?.status, runIndexReady: () => true, whenIndexReady: async () => {},
      ownerOf: (id: string) => r.runs.find((x) => x.runId === id)?.owner, briefs: () => briefsOf(r.runs), queue: () => ({ pending: [], active: [] }),
    },
    watchers: { tracked: () => [], statuses: () => [] },
  } as unknown as ApiContext;
  r.notifier = new TurnNotifier(ctx, {
    baseUrl: "http://localhost:1", timeZone: "UTC", log: (m) => r.logs.push(m),
    send: async (n: Notice) => void r.desktop.push(n.title),
    recipients: () => r.recipients,
    // `real`: no fake sender, so the notifier uses sendNoticeMail with the test transport
    ...(over.real ? {} : {
      mail: async (to: string, m: { subject: string; text: string }) => {
        await r.mailGate;
        r.sent.push({ to, ...m });
        return r.result;
      },
    }),
  });
  return r;
}

/** One check and the e-mail pass it started: the pass is awaited here, the check itself is not. */
const pass = async (r: Rig, now: Date) => {
  await r.notifier.check(now);
  await r.notifier.mailIdle();
};

const mailedKeys = (): string[] => Object.keys((JSON.parse(readFileSync(join(home, "notifications.json"), "utf8")) as { mailed?: Record<string, unknown> }).mailed ?? {});

describe("e-mail when a run needs you", () => {
  it("mails the owner once, with the title, a fixed phrase and the link", async () => {
    const r = rig();
    r.runs.push(run("r1", { task: "Fix the login" }), run("r2", { owner: U2 }));
    await pass(r, NOW);
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]!.to).toBe("ann@example.invalid");
    expect(r.sent[0]!.subject).toContain("Fix the login");
    expect(r.sent[0]!.text).toContain(`${URL_BASE}/#/runs/r1`);
    expect(r.sent[0]!.text).not.toContain("/#/runs/r2");
    await pass(r, at(12, 1));
    expect(r.sent).toHaveLength(1);
  });

  it("sends nothing when the switch is off, and nothing about a run of another account", async () => {
    const r = rig();
    r.runs.push(run("r2", { owner: U2 }));
    await pass(r, NOW);
    r.recipients = [{ id: U1, email: "ann@example.invalid", needs: false, done: false }];
    r.runs.push(run("r1"));
    await pass(r, at(12, 1));
    expect(r.sent).toHaveLength(0);
  });

  it("sends nothing for an evaluation or refinement run, nor for one known only from an eval report", async () => {
    const r = rig();
    r.runs.push(run("e1", { source: "eval x" }), run("e2", { source: "refinement s1" }));
    await pass(r, NOW);
    expect(r.sent).toHaveLength(0);
    const dir = join(home, "evals");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "a.json"), JSON.stringify({ results: [{ runId: "e3" }] }));
    r.runs.push(run("e3", { source: undefined }));
    await pass(r, at(12, 1));
    expect(r.sent).toHaveLength(0);
  });

  it("does not mail without a public address or without a mail server", async () => {
    const r = rig({ server: { public_url: undefined } });
    r.runs.push(run("r1"));
    await pass(r, NOW);
    const q = rig({ mail: { host: undefined } });
    q.runs.push(run("r1"));
    await pass(q, NOW);
    expect(r.sent.length + q.sent.length).toBe(0);
  });

  it("keeps a path prefix of the public address in the link", async () => {
    const r = rig({ server: { public_url: `${URL_BASE}/scf/` } });
    r.runs.push(run("r1"));
    await pass(r, NOW);
    expect(r.sent[0]!.text).toContain(`${URL_BASE}/scf/#/runs/r1`);
  });

  it("tries again after a definite failure and not after an uncertain handover", async () => {
    const r = rig();
    r.runs.push(run("r1"));
    r.result = "failed";
    await pass(r, NOW);
    r.result = "sent";
    await pass(r, at(12, 1));
    expect(r.sent).toHaveLength(2);
    rmSync(join(home, "notifications.json"), { force: true });
    const u = rig();
    u.runs.push(run("r1"));
    u.result = "uncertain";
    await pass(u, NOW);
    await pass(u, at(12, 1));
    expect(u.sent).toHaveLength(1);
    expect(r.logs.join("\n")).not.toContain("ann@");
  });

  it("holds the mail in quiet hours and sends it after them", async () => {
    const r = rig({ notify: { quiet_hours: { from: "11:00", to: "13:00" } } });
    r.runs.push(run("r1"));
    await pass(r, NOW);
    expect(r.sent).toHaveLength(0);
    await pass(r, at(13, 30));
    expect(r.sent).toHaveLength(1);
  });

  it("redacts the whole title before it is cut, so a secret that straddles the 200-character cut does not leak", async () => {
    resetRedactCache(); // also forgets the value sources, so it comes before the registration
    hideValueSource("notifier-mail-test", () => [SECRET]);
    const r = rig();
    // the secret starts at character 140 and runs past 200: the briefs keep only 200 characters of the task
    r.runs.push(run("r1", { task: `${"x".repeat(139)} ${SECRET}` }));
    await pass(r, NOW);
    expect(r.sent).toHaveLength(1);
    const out = r.sent[0]!.subject + r.sent[0]!.text;
    expect(out).not.toContain(SECRET.slice(0, 8));
    expect(out).not.toContain(SECRET.slice(0, 20));
  });

  it("does not call the sender when e-mail is not set up", async () => {
    const r = rig({ mail: { from: undefined } });
    r.runs.push(run("r1"));
    await pass(r, NOW);
    expect(r.sent).toHaveLength(0);
  });
});

describe("e-mail when a run finishes", () => {
  const withDone = (over: Partial<MailRecipient> = {}): Rig => {
    const r = rig();
    r.recipients = [{ id: U1, email: "ann@example.invalid", needs: false, done: true, doneSince: ago(0.5), ...over }];
    return r;
  };

  it("mails a run that finished after the switch-on time, once, and a failed run as failed", async () => {
    const r = withDone();
    r.runs.push(finished("old", "succeeded", ago(2)), finished("ok", "succeeded", ago(0.1)), finished("bad", "failed", ago(0.2)), finished("gone", "stopped", ago(0.1)));
    await pass(r, NOW);
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]!.text).toContain("/#/runs/ok");
    expect(r.sent[0]!.text).toContain("/#/runs/bad");
    expect(r.sent[0]!.text).toContain("succeeded");
    expect(r.sent[0]!.text).toContain("failed");
    expect(r.sent[0]!.text).not.toContain("/#/runs/old");
    expect(r.sent[0]!.text).not.toContain("/#/runs/gone");
    await pass(r, at(12, 1));
    expect(r.sent).toHaveLength(1);
  });

  it("sends no mail for an evaluation run, and retries an old completion whose send failed", async () => {
    const r = withDone();
    r.runs.push(finished("ev", "succeeded", ago(0.1), { source: "eval x" }), finished("ok", "succeeded", ago(0.1)));
    r.result = "failed";
    await pass(r, NOW);
    r.result = "sent";
    const later = new Date(NOW.getTime() + 20 * 86_400_000);
    await pass(r, later);
    expect(r.sent).toHaveLength(2);
    expect(r.sent[1]!.text).toContain("/#/runs/ok");
    expect(r.sent[1]!.text).not.toContain("/#/runs/ev");
  });

  it("with both switches on, a failed run is mailed once, under its finish", async () => {
    const r = withDone({ needs: true });
    r.runs.push(finished("bad", "failed", ago(0.2)));
    await pass(r, NOW);
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]!.text.split("/#/runs/bad").length - 1).toBe(1);
  });

  it("with only the needs switch on, a failed run sends nothing", async () => {
    const r = rig();
    r.runs.push(finished("bad", "failed", ago(0.2)));
    await pass(r, NOW);
    expect(r.sent).toHaveLength(0);
  });
});

describe("the e-mail pass and the desktop path", () => {
  it("keeps notified when mailed is broken", async () => {
    const r = rig();
    writeFileSync(join(home, "notifications.json"), JSON.stringify({ notified: { k: { stamp: "s", at: ago(1) } }, mailed: { x: 5 } }));
    r.runs.push(run("r1"));
    await pass(r, NOW);
    const saved = JSON.parse(readFileSync(join(home, "notifications.json"), "utf8")) as { notified: Record<string, unknown> };
    expect(Object.keys(saved.notified)).toContain("k");
    expect(mailedKeys().some((k) => k.startsWith(`${U1}|`))).toBe(true);
  });

  it("sends the desktop notice as before while a mail never resolves, and a second desktop notice goes out while the mail is still pending", async () => {
    const r = rig({ notify: { slack_webhook: "https://example.invalid/hook" } });
    r.mailGate = new Promise(() => {});
    r.runs.push(run("r1"));
    await r.notifier.check(NOW);
    expect(r.desktop).toHaveLength(1);
    // the first e-mail pass is still open (its send never answers); the next check must not wait for it
    r.runs.push(run("r2", { owner: U2 }));
    await r.notifier.check(at(12, 1));
    expect(r.desktop).toHaveLength(2);
    expect(r.sent).toHaveLength(0);
  });

  it("counts a sender that rejects as not sent, marks nothing and tries again at the next check", async () => {
    const r = rig();
    let reject = true;
    r.runs.push(run("r1"));
    (r.notifier as unknown as { d: { mail: unknown } }).d.mail = async (to: string, m: { subject: string; text: string }) => {
      if (reject) throw new Error("boom");
      r.sent.push({ to, ...m });
      return "sent" as const;
    };
    await pass(r, NOW);
    expect(r.sent).toHaveLength(0);
    expect(r.logs.join("\n")).toContain("the sender failed");
    reject = false;
    await pass(r, at(12, 1));
    expect(r.sent).toHaveLength(1);
  });
});

describe("the whole chain: the real sender against a fake SMTP server", () => {
  afterEach(() => setSmtpTransportForTests(undefined));
  const real = (): Rig => rig({ real: true });
  const hasMailed = () => {
    try {
      return mailedKeys().some((k) => k.startsWith(`${U1}|`));
    } catch {
      return false; // no state file yet
    }
  };

  it("sends over SMTP, and a refusal is marked nothing and retried at the next check", async () => {
    const r = real();
    r.runs.push(run("r1", { task: "Fix the login" }));
    const refusing = fakeSmtp({ at: { RCPT: "550 no such user" } });
    setSmtpTransportForTests(refusing.options);
    await pass(r, NOW);
    expect(hasMailed()).toBe(false);
    expect(r.logs).toContain("mail: refused 550");
    const good = fakeSmtp();
    setSmtpTransportForTests(good.options);
    await pass(r, at(12, 1));
    expect(good.message()).toContain("To: ann@example.invalid");
    expect(hasMailed()).toBe(true);
    const again = fakeSmtp();
    setSmtpTransportForTests(again.options);
    await pass(r, at(12, 2));
    expect(again.targets).toEqual([]); // told once
  });

  it("an unconfirmed handover is marked and not sent again", async () => {
    const r = real();
    r.runs.push(run("r1"));
    setSmtpTransportForTests(fakeSmtp({ at: { END: "close" } }).options);
    await pass(r, NOW);
    expect(r.logs).toContain("mail: unconfirmed");
    expect(hasMailed()).toBe(true);
    const again = fakeSmtp();
    setSmtpTransportForTests(again.options);
    await pass(r, at(12, 1));
    expect(again.targets).toEqual([]);
  });

  it("a connection that fails before any handover is retried, and a restart keeps what was told", async () => {
    const r = real();
    r.runs.push(run("r1"));
    setSmtpTransportForTests(fakeSmtp({ at: { greeting: "error" } }).options);
    await pass(r, NOW);
    expect(hasMailed()).toBe(false);
    const good = fakeSmtp();
    setSmtpTransportForTests(good.options);
    await pass(r, at(12, 1));
    expect(hasMailed()).toBe(true);
    // a new notifier on the same data folder (a restart) reads the mailed state and sends nothing again
    const restarted = real();
    restarted.runs.push(run("r1"));
    const after = fakeSmtp();
    setSmtpTransportForTests(after.options);
    await pass(restarted, at(12, 2));
    expect(after.targets).toEqual([]);
  });
});
