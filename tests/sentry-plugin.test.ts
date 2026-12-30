import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { disposeFaultSources, faultSourceFor, type FaultWebhookRequest } from "../src/fault-sources/contract.js";
import { loadPlugins, type PluginApi } from "../src/plugins/load.js";
import { createSentrySource, organizationOf, register, sentryAnswer, sentrySignatureOk } from "../plugins/sentry/sentry-plugin.mjs";
import { FAKE_SENTRY_ORG, FAKE_SENTRY_PROJECT, installationPayload, sentryHeaders, sentryIssuePayload } from "./fixtures/fake-sentry.js";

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
    } finally {
      reg.dispose?.();
    }
  });
});
