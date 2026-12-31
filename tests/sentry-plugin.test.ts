import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { disposeFaultSources, faultSourceFor, type FaultWebhookRequest } from "../src/fault-sources/contract.js";
import { loadPlugins, type PluginApi } from "../src/plugins/load.js";
import { createSentrySource, nextLink, organizationOf, register, sentryAnswer, sentryApiBase, sentryPoll, sentryQueryTime, sentrySignatureOk } from "../plugins/sentry/sentry-plugin.mjs";
import { FAKE_SENTRY_ORG, FAKE_SENTRY_PROJECT, fakeSentryApi, installationPayload, sentryHeaders, sentryIssue, sentryIssuePayload } from "./fixtures/fake-sentry.js";

// The Sentry plugin (#1801): signature, mapping order and the fields of the report. Unit tests; one case loads the real file.

const SECRET = "placeholder-sentry-client-secret-0001";
const SETTINGS = { organization: FAKE_SENTRY_ORG, project: FAKE_SENTRY_PROJECT };
const bodyOf = (v: unknown): string => JSON.stringify(v);
const sig = (body: string, key = SECRET) => createHmac("sha256", key).update(body).digest("hex");
const answer = (v: unknown, o: { resource?: string; settings?: Record<string, string> } = {}) =>
  sentryAnswer({ "sentry-hook-resource": o.resource ?? "issue" }, Buffer.from(typeof v === "string" ? v : bodyOf(v)), o.settings ?? SETTINGS);
const issue = (over: Record<string, unknown>) => sentryIssuePayload({ issue: over });
const reportOf = (v: unknown) => {
  const a = answer(v);
  if (a.kind !== "fault") throw new Error(`expected a fault, got ${a.kind}`);
  return a.fault;
};

describe("sentrySignatureOk", () => {
  const body = Buffer.from(bodyOf(sentryIssuePayload()));
  const good = sig(body.toString());
  it("accepts the lower-case hex HMAC-SHA256 of the raw body", () => {
    expect(sentrySignatureOk(SECRET, body, good)).toBe(true);
  });
  it("refuses a wrong key, a body changed by one byte and every bad header", () => {
    expect(sentrySignatureOk("another-secret", body, good)).toBe(false);
    const changed = Buffer.from(body);
    changed[changed.length - 2] = (changed[changed.length - 2] ?? 0) ^ 1;
    expect(sentrySignatureOk(SECRET, changed, good)).toBe(false);
    for (const h of [undefined, "", 7, good.toUpperCase(), good.slice(0, 63), good + "0", "zz".repeat(32), `sha256=${good}`]) {
      expect(sentrySignatureOk(SECRET, body, h)).toBe(false);
    }
    expect(sentrySignatureOk("", body, good)).toBe(false);
  });
});

describe("the fault source", () => {
  const source = createSentrySource();
  const request = (body: string, headers: Record<string, string>, settings = SETTINGS): FaultWebhookRequest => ({ repo: "acme/shop", headers, body: Buffer.from(body), secret: SECRET, settings });
  it("answers refused for a wrong or missing signature, before it reads any field, also for an installation payload", async () => {
    const body = bodyOf(installationPayload());
    const h = sentryHeaders("another-secret", body, "installation");
    expect(await source.webhook(request(body, h))).toEqual({ kind: "refused" });
    expect(await source.webhook(request(body, { "sentry-hook-resource": "installation" }))).toEqual({ kind: "refused" });
    expect(await source.webhook(request("not json at all", { "sentry-hook-signature": "x" }))).toEqual({ kind: "refused" });
  });
  it("answers ignored for a signed real-shaped installation payload", async () => {
    const body = bodyOf(installationPayload());
    expect(await source.webhook(request(body, sentryHeaders(SECRET, body, "installation")))).toEqual({ kind: "ignored" });
  });
  it("maps a signed created issue to a fault", async () => {
    const body = bodyOf(sentryIssuePayload());
    const a = await source.webhook(request(body, sentryHeaders(SECRET, body)));
    expect(a).toMatchObject({ kind: "fault", fault: { key: "4501234567" } });
  });
});

describe("sentryAnswer: the order of the checks", () => {
  it("is invalid for a body that is not JSON or not an object, before the resource is looked at", () => {
    expect(answer("{nope", { resource: "installation" })).toEqual({ kind: "invalid" });
    expect(answer("[1]")).toEqual({ kind: "invalid" });
  });
  it("ignores another resource and every action but created", () => {
    expect(answer(sentryIssuePayload(), { resource: "installation" })).toEqual({ kind: "ignored" });
    expect(answer(sentryIssuePayload(), { resource: "comment" })).toEqual({ kind: "ignored" });
    for (const action of ["resolved", "unresolved", "assigned", "ignored"]) expect(answer(sentryIssuePayload({ action }))).toEqual({ kind: "ignored" });
  });
  it("answers settings only after a supported resource and action", () => {
    expect(answer(sentryIssuePayload(), { settings: {} })).toEqual({ kind: "settings" });
    expect(answer(sentryIssuePayload(), { settings: { organization: "Bad Org", project: FAKE_SENTRY_PROJECT } })).toEqual({ kind: "settings" });
    expect(answer(sentryIssuePayload({ action: "resolved" }), { settings: {} })).toEqual({ kind: "ignored" });
    expect(answer(sentryIssuePayload(), { resource: "installation", settings: {} })).toEqual({ kind: "ignored" });
  });
  it("is invalid without an issue or with an id that is not digits", () => {
    expect(answer({ action: "created", data: {} })).toEqual({ kind: "invalid" });
    for (const id of ["abc", "", "12 3", "1".repeat(31), { x: 1 }, undefined]) expect(answer(issue({ id }))).toEqual({ kind: "invalid" });
    expect(reportOf(issue({ id: 42 })).key).toBe("42");
  });
  it("ignores an issue of another project or without one", () => {
    expect(answer(issue({ project: { slug: "other-project" } }))).toEqual({ kind: "ignored" });
    expect(answer(issue({ project: undefined }))).toEqual({ kind: "ignored" });
  });
});

describe("sentryAnswer: the report", () => {
  it("keeps the id as key, the title, culprit, https link, frame and a readable text", () => {
    const r = reportOf(sentryIssuePayload());
    expect(r).toEqual({
      key: "4501234567",
      title: "TypeError: cannot read properties of undefined",
      text: "TypeError: cannot read properties of undefined\nCulprit: app/cart.js in addItem\nLevel: error\nSentry issue WEB-SHOP-1A",
      frame: "at addItem (app/cart.js)",
      culprit: "app/cart.js in addItem",
      link: "https://example.invalid/organizations/acme-org/issues/4501234567/",
    });
  });
  it("drops a link that is not https, and keeps the fault", () => {
    expect(reportOf(issue({ permalink: "http://example.invalid/organizations/acme-org/issues/1/" }))).not.toHaveProperty("link");
    expect(reportOf(issue({ permalink: "https://acme-org.sentry.io/issues/1/" }))).toHaveProperty("link");
  });
  it("ignores an issue whose permalink does not show the configured organization", () => {
    expect(answer(issue({ permalink: "javascript:alert(1)" }))).toEqual({ kind: "ignored" });
    expect(answer(issue({ permalink: 5 }))).toEqual({ kind: "ignored" });
    expect(answer(issue({ permalink: undefined }))).toEqual({ kind: "ignored" });
  });
  it("ignores an issue of another organization with the same project slug", () => {
    expect(answer(issue({ permalink: "https://example.invalid/organizations/other-org/issues/1/" }))).toEqual({ kind: "ignored" });
    expect(answer(issue({ permalink: "https://other-org.sentry.io/issues/1/" }))).toEqual({ kind: "ignored" });
    expect(answer(issue({ permalink: "https://acme-org.sentry.io/issues/1/" }))).toMatchObject({ kind: "fault" });
  });
  it("reads the organization from a sentry.io subdomain or from a self-hosted organizations path", () => {
    expect(organizationOf("https://acme-org.sentry.io/issues/1/")).toBe("acme-org");
    expect(organizationOf("https://sentry.example.invalid/organizations/acme-org/issues/1/")).toBe("acme-org");
    expect(organizationOf("https://example.invalid/issues/1/")).toBeUndefined();
    expect(organizationOf("not a url")).toBeUndefined();
  });
  it("builds the frame from function and file, from the file alone, and not from a question mark or missing metadata", () => {
    expect(reportOf(issue({ metadata: { filename: "a.js", function: "f" } })).frame).toBe("at f (a.js)");
    expect(reportOf(issue({ metadata: { filename: "a.js" } })).frame).toBe("at a.js");
    expect(reportOf(issue({ metadata: { filename: "a.js", function: "?" } })).frame).toBe("at a.js");
    expect(reportOf(issue({ metadata: undefined })).frame).toBeUndefined();
    expect(reportOf(issue({ metadata: { function: "f" } })).frame).toBeUndefined();
  });
  it("falls back for the title: the metadata type, then the short id, then the id", () => {
    expect(reportOf(issue({ title: undefined })).title).toBe("TypeError");
    expect(reportOf(issue({ title: undefined, metadata: undefined })).title).toBe("Sentry issue WEB-SHOP-1A");
    expect(reportOf(issue({ title: undefined, metadata: undefined, shortId: undefined })).title).toBe("Sentry issue 4501234567");
    expect(reportOf(issue({ title: undefined, metadata: undefined, shortId: undefined })).text).toContain("Sentry issue 4501234567");
  });
  it("makes control characters spaces and never cuts: an over-long title is invalid", () => {
    expect(reportOf(issue({ title: "a\u0000b\nc" })).title).toBe("a b c");
    expect(answer(issue({ title: "t".repeat(2001) }))).toEqual({ kind: "invalid" });
    expect(reportOf(issue({ title: "t".repeat(2000) })).title).toHaveLength(2000);
    expect(answer(issue({ culprit: "c".repeat(1001) }))).toEqual({ kind: "invalid" });
    expect(answer(issue({ metadata: { filename: "f".repeat(1000), function: "g" } }))).toEqual({ kind: "invalid" });
    expect(answer(issue({ metadata: { type: "T", value: "v".repeat(8000) } }))).toEqual({ kind: "invalid" });
  });
  it("passes a secret-looking title through unchanged: redaction is the core's job", () => {
    const odd = "placeholder-token-shaped-value-0000";
    expect(reportOf(issue({ title: odd })).title).toBe(odd);
  });
});

describe("register", () => {
  it("throws without api.faultSource", () => {
    expect(() => register({ version: "0.15" })).toThrow("needs plugin API 0.16 or later");
  });
  it("supplies one source named sentry", () => {
    const seen: string[] = [];
    register({ faultSource: (s: { name: string }) => void seen.push(s.name) });
    expect(seen).toEqual(["sentry"]);
  });
});

describe("the real file through loadPlugins", () => {
  afterEach(() => disposeFaultSources("owner-sentry"));
  it("registers { fault-source, sentry } and answers a signed fake Sentry payload", async () => {
    const reg = await loadPlugins([{ module: "/abs/sentry-plugin.mjs", options: {} }], {
      blockedDirs: [],
      resolve: (s) => s,
      importModule: async () => ({ register: (api: PluginApi) => register(api), apiVersion: "0.16" }),
    });
    try {
      expect(reg.plugins[0]!.registered).toEqual([{ point: "fault-source", name: "sentry" }]);
      const body = bodyOf(sentryIssuePayload());
      const a = await faultSourceFor("sentry")!.webhook({ repo: "acme/shop", headers: sentryHeaders(SECRET, body), body: Buffer.from(body), secret: SECRET, settings: SETTINGS });
      expect(a).toMatchObject({ kind: "fault", fault: { key: "4501234567", frame: "at addItem (app/cart.js)" } });
      const bad = await faultSourceFor("sentry")!.webhook({ repo: "acme/shop", headers: sentryHeaders("wrong", body), body: Buffer.from(body), secret: SECRET, settings: SETTINGS });
      expect(bad).toEqual({ kind: "refused" });
      // the real file supplies poll() too, and the core's handle calls it
      expect(faultSourceFor("sentry")!.poll).toBeTypeOf("function");
    } finally {
      reg.dispose?.();
    }
  });
});

// ---- polling (#2038): the real plugin code against a fake issues API (an injected fetch, no network) ----

const TOKEN = "placeholder-sentry-auth-token-0001";
const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const issueAt = (i: number, ms: number, over: Record<string, unknown> = {}) =>
  sentryIssue({ id: String(1000 + i), shortId: `WEB-${i}`, permalink: `https://example.invalid/organizations/${FAKE_SENTRY_ORG}/issues/${1000 + i}/`, firstSeen: iso(ms), ...over });
const pollRequest = (over: Record<string, unknown> = {}) => ({
  repo: "acme/shop", token: TOKEN, settings: SETTINGS, cursor: undefined as string | undefined, started: iso(T0), now: iso(T0 + 3_600_000), ...over,
});
const queryOf = (url: string) => new URL(url).searchParams.get("query") ?? "";
const faultsOf = (a: { kind: string; faults?: { key: string }[] }) => {
  if (a.kind !== "reports") throw new Error(`expected reports, got ${a.kind}`);
  return a.faults!;
};

describe("sentryPoll", () => {
  const poll = (api: { fetch: typeof fetch }, over: Record<string, unknown> = {}, signal: AbortSignal = new AbortController().signal) => sentryPoll(pollRequest(over), signal, api.fetch);

  it("makes the same report for an issue as the webhook does", async () => {
    const one = issueAt(1, T0 + 1000, { id: "4501234567", permalink: "https://example.invalid/organizations/acme-org/issues/4501234567/" });
    const viaWebhook = reportOf(sentryIssuePayload({ issue: one }));
    const api = fakeSentryApi({ token: TOKEN, issues: [one] });
    const a = await poll(api);
    expect(faultsOf(a)).toEqual([viaWebhook]);
  });
  it("skips issues of another project or organization and issues with a bad id", async () => {
    const api = fakeSentryApi({
      token: TOKEN,
      issues: [
        issueAt(1, T0 + 1000),
        issueAt(2, T0 + 2000, { project: { id: "9", slug: "other-project" } }),
        issueAt(3, T0 + 3000, { permalink: "https://example.invalid/organizations/other-org/issues/1003/" }),
        issueAt(4, T0 + 4000, { id: "not-a-number" }),
      ],
    });
    expect(faultsOf(await poll(api)).map((f) => f.key)).toEqual(["1001"]);
  });
  it("without a cursor asks from the starting time minus 10 minutes, with a cursor from the cursor minus 10 minutes", async () => {
    const api = fakeSentryApi({ token: TOKEN, issues: [issueAt(1, T0 + 60_000)] });
    const first = await poll(api);
    // the window: from the starting time minus 10 minutes, up to now (the time the window started, to the second)
    expect(queryOf(api.calls[0]!.url)).toBe("firstSeen:>=2026-12-01T09:50:00 firstSeen:<=2026-12-01T11:00:00");
    expect(api.calls[0]!.url).toContain("/api/0/projects/acme-org/web-shop/issues/");
    expect(new URL(api.calls[0]!.url).searchParams.get("sort")).toBe("new");
    if (first.kind !== "reports") throw new Error("expected reports");
    // the window was read to its start: the next one starts at its top, minus the overlap
    expect(JSON.parse(first.cursor)).toEqual({ since: iso(T0 + 3_600_000) });
    await poll(api, { cursor: first.cursor });
    expect(queryOf(api.calls[1]!.url)).toBe(`firstSeen:>=${sentryQueryTime(T0 + 3_600_000 - 600_000)} firstSeen:<=2026-12-01T11:00:00`);
  });
  it("never moves the cursor back, also when nothing is new or the saved cursor is newer than what is listed", async () => {
    const old = fakeSentryApi({ token: TOKEN, issues: [issueAt(1, T0 - 3_600_000)] });
    const a = await poll(old, { cursor: JSON.stringify({ since: iso(T0 + 120_000) }) });
    expect(a).toMatchObject({ kind: "reports", faults: [] });
    expect(JSON.parse((a as { cursor: string }).cursor).since).toBe(iso(T0 + 3_600_000));
    // a cursor that is not ours starts from the starting time
    const api = fakeSentryApi({ token: TOKEN, issues: [issueAt(1, T0 + 60_000)] });
    const b = await poll(api, { cursor: "garbage" });
    expect(faultsOf(b).map((f) => f.key)).toEqual(["1001"]);
  });
  it("reads a window of more than 500 issues in successive polls, none skipped, the window cleared at its start", async () => {
    const issues = Array.from({ length: 1200 }, (_, i) => issueAt(i, T0 + i * 1000));
    const api = fakeSentryApi({ token: TOKEN, issues });
    const seen = new Set<string>();
    let cursor: string | undefined;
    const answers: { truncated?: true; cursor: string }[] = [];
    for (let n = 0; n < 5; n++) {
      const a = (await poll(api, { cursor })) as { kind: string; faults: { key: string }[]; cursor: string; truncated?: true };
      for (const f of a.faults) seen.add(f.key);
      answers.push(a);
      cursor = a.cursor;
      if (!a.truncated) break;
    }
    expect(seen.size).toBe(1200);
    expect(answers.map((a) => a.truncated === true)).toEqual([true, true, false]);
    // each poll reads at most 5 pages: 5 + 5 + 2 pages for 1200 issues
    expect(api.calls).toHaveLength(12);
    // the pages go on from Sentry's own cursor, and the window keeps its top
    expect(JSON.parse(answers[0]!.cursor)).toEqual({ since: iso(T0), top: iso(T0 + 3_600_000), page: "500" });
    expect(JSON.parse(answers[1]!.cursor)).toMatchObject({ page: "1000" });
    // the last cursor has no window left: the window is read up to its top
    expect(JSON.parse(answers[2]!.cursor)).toEqual({ since: iso(T0 + 3_600_000) });
  });
  it("keeps the tied timestamps of a window that is read in two polls, with a restart between them (600 issues at one time)", async () => {
    const issues = Array.from({ length: 600 }, (_, i) => issueAt(i, T0 + 60_000));
    const api = fakeSentryApi({ token: TOKEN, issues });
    const first = (await poll(api)) as { cursor: string; faults: { key: string }[]; truncated?: true };
    expect(first.truncated).toBe(true);
    expect(first.faults).toHaveLength(500);
    // a restart: only the saved text is passed on, nothing in memory
    const saved = first.cursor;
    const second = (await poll(api, { cursor: saved })) as { kind: string; faults: { key: string }[]; truncated?: true };
    expect(second.truncated).toBeUndefined();
    const keys = new Set([...first.faults, ...second.faults].map((f) => f.key));
    expect(keys.size).toBe(600);
    expect(second.faults.some((f) => first.faults.some((g) => g.key === f.key))).toBe(false);
  });
  it("keeps an issue whose text is too long as a short report, so the cursor can move past it (no silent drop)", async () => {
    const api = fakeSentryApi({
      token: TOKEN,
      issues: [issueAt(1, T0 + 1000), issueAt(2, T0 + 2000, { metadata: { type: "E", value: "v".repeat(8000), filename: "a.js", function: "f" } })],
    });
    const a = await poll(api);
    const keys = faultsOf(a).map((f) => f.key);
    expect(keys).toEqual(["1001", "1002"]);
    const short = faultsOf(a).find((f) => f.key === "1002")!;
    expect(short.title).toContain("WEB-2");
    expect(short.text).toContain("too long to store");
    expect(short.link).toBe("https://example.invalid/organizations/acme-org/issues/1002/");
  });
  it("gives up on a page with more issues than one poll takes, and keeps the cursor (throws, no answer)", async () => {
    const api = fakeSentryApi({ token: TOKEN, pageSize: 600, issues: Array.from({ length: 600 }, (_, i) => issueAt(i, T0 + i * 1000)) });
    await expect(poll(api)).rejects.toThrow("more issues than one poll takes");
  });
  it("cancels the bodies it does not read: refused, server error, a page that is too large by its length and by its stream", async () => {
    const cancelled: string[] = [];
    const body = (label: string) =>
      new ReadableStream<Uint8Array>({
        pull(c) {
          c.enqueue(new Uint8Array(1_000_000));
        },
        cancel() {
          cancelled.push(label);
        },
      });
    const answer = (label: string, status: number, headers: Record<string, string> = {}) =>
      ({ status, ok: status >= 200 && status < 300, headers: new Headers(headers), body: body(label) }) as unknown as Response;
    const fetchOf = (label: string, status: number, headers?: Record<string, string>) => () => Promise.resolve(answer(label, status, headers));
    expect(await sentryPoll(pollRequest(), new AbortController().signal, fetchOf("auth", 401) as unknown as typeof fetch)).toEqual({ kind: "refused" });
    await expect(sentryPoll(pollRequest(), new AbortController().signal, fetchOf("server", 500) as unknown as typeof fetch)).rejects.toThrow("Sentry answered 500");
    await expect(sentryPoll(pollRequest(), new AbortController().signal, fetchOf("declared", 200, { "content-length": "9000000" }) as unknown as typeof fetch)).rejects.toThrow("too large");
    await expect(sentryPoll(pollRequest(), new AbortController().signal, fetchOf("stream", 200) as unknown as typeof fetch)).rejects.toThrow("too large");
    expect(cancelled).toEqual(["auth", "server", "declared", "stream"]);
  });
  it("reports oldest first", async () => {
    const api = fakeSentryApi({ token: TOKEN, issues: [issueAt(3, T0 + 3000), issueAt(1, T0 + 1000), issueAt(2, T0 + 2000)] });
    expect(faultsOf(await poll(api)).map((f) => f.key)).toEqual(["1001", "1002", "1003"]);
  });
  it("follows up to 5 pages, then answers truncated; 500 issues in 5 pages are not truncated", async () => {
    const six = fakeSentryApi({ token: TOKEN, issues: Array.from({ length: 600 }, (_, i) => issueAt(i, T0 + i * 1000)) });
    const a = await poll(six);
    expect(six.calls).toHaveLength(5);
    expect(a).toMatchObject({ kind: "reports", truncated: true });
    expect(faultsOf(a)).toHaveLength(500);
    const five = fakeSentryApi({ token: TOKEN, issues: Array.from({ length: 500 }, (_, i) => issueAt(i, T0 + i * 1000)) });
    const b = await poll(five);
    expect(five.calls).toHaveLength(5);
    expect(b).not.toHaveProperty("truncated");
  });
  it("does not call a next page on another host", async () => {
    const api = fakeSentryApi({
      token: TOKEN,
      issues: [issueAt(1, T0 + 1000)],
      tweak: (_n, h) => void (h.link = '<https://other.example.invalid/api/0/x/>; rel="next"; results="true"; cursor="1"'),
    });
    await expect(poll(api)).rejects.toThrow("another host");
    expect(api.calls).toHaveLength(1);
  });
  it("sends the token in the authorization header, never redirects, and passes the signal on", async () => {
    const api = fakeSentryApi({ token: TOKEN, issues: [] });
    const controller = new AbortController();
    await poll(api, {}, controller.signal);
    expect(api.calls[0]).toMatchObject({ authorization: `Bearer ${TOKEN}`, redirect: "error", signal: controller.signal });
    expect(api.calls[0]!.url).not.toContain(TOKEN);
  });
  it("answers refused for 401 and 403, settings for 404, and throws for another status without the token in the message", async () => {
    expect(await poll(fakeSentryApi({ token: "another-token", issues: [] }))).toEqual({ kind: "refused" });
    expect(await poll(fakeSentryApi({ token: TOKEN, issues: [], status: 403 }))).toEqual({ kind: "refused" });
    expect(await poll(fakeSentryApi({ token: TOKEN, issues: [], organization: "elsewhere" }))).toEqual({ kind: "settings" });
    const e = await poll(fakeSentryApi({ token: TOKEN, issues: [], status: 500 })).catch((x: unknown) => x as Error);
    expect((e as Error).message).toBe("Sentry answered 500");
    expect(JSON.stringify([(e as Error).message, (e as Error).stack])).not.toContain(TOKEN);
  });
  it("answers settings, with no call, for bad settings or a bad api_url; refused without a token", async () => {
    const api = fakeSentryApi({ token: TOKEN, issues: [] });
    for (const settings of [{}, { organization: "Bad Org", project: "web-shop" }, { ...SETTINGS, api_url: "http://sentry.example.invalid" }, { ...SETTINGS, api_url: "https://u:p@sentry.example.invalid" }, { ...SETTINGS, api_url: "https://sentry.example.invalid/sub" }, { ...SETTINGS, api_url: "nonsense" }]) {
      expect(await poll(api, { settings }), JSON.stringify(settings)).toEqual({ kind: "settings" });
    }
    expect(api.calls).toHaveLength(0);
    expect(await poll(api, { token: "" })).toEqual({ kind: "refused" });
    expect(api.calls).toHaveLength(0);
  });
  it("uses the https origin of api_url for a self-hosted Sentry", async () => {
    const api = fakeSentryApi({ token: TOKEN, issues: [] });
    await poll(api, { settings: { ...SETTINGS, api_url: "https://sentry.example.invalid/" } });
    expect(new URL(api.calls[0]!.url).origin).toBe("https://sentry.example.invalid");
    expect(sentryApiBase(undefined)).toBe("https://sentry.io");
    expect(sentryApiBase(5)).toBeUndefined();
  });
  it("stops reading a page that is too large", async () => {
    const big = (): Promise<Response> => Promise.resolve(new Response("x".repeat(5_000_000), { status: 200 }));
    await expect(sentryPoll(pollRequest(), new AbortController().signal, big as unknown as typeof fetch)).rejects.toThrow("too large");
  });
  it("rejects when the fetch is aborted, and the source's poll is the same function", async () => {
    const api = fakeSentryApi({ token: TOKEN, issues: [], hang: true });
    const controller = new AbortController();
    const pending = createSentrySource({ fetch: api.fetch }).poll(pollRequest(), controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow("aborted");
  });
});

describe("nextLink and sentryQueryTime", () => {
  it("takes the next page only when rel is next and results is true", () => {
    const next = '<https://sentry.example.invalid/a?cursor=1>; rel="next"; results="true"; cursor="1"';
    const prev = '<https://sentry.example.invalid/a?cursor=0>; rel="previous"; results="false"; cursor="0"';
    expect(nextLink(`${prev}, ${next}`)).toBe("https://sentry.example.invalid/a?cursor=1");
    expect(nextLink(next.replace('results="true"', 'results="false"'))).toBeUndefined();
    expect(nextLink(prev)).toBeUndefined();
    expect(nextLink('<https://x.example.invalid/>; results="true"')).toBeUndefined();
    expect(nextLink(undefined)).toBeUndefined();
    expect(nextLink(null)).toBeUndefined();
  });
  it("answers quickly for a very long header of garbage", () => {
    const started = performance.now();
    expect(nextLink("<".repeat(100_000))).toBeUndefined();
    expect(nextLink(`;${" ".repeat(7000)}rel="next"`)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(1000);
  });
  it("writes a UTC time to the second", () => {
    expect(sentryQueryTime(Date.parse("2026-12-01T09:50:07.999Z"))).toBe("2026-12-01T09:50:07");
  });
});
