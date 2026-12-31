// test-budget: the cases themselves take about a second; on this machine most of the 20 s goes to vitest transforming the modules this file imports (measured: 92% transform, under 1% in the cases), so the file cannot be faster than that cold start.
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { disposeFaultSources, faultSourceFor, type FaultWebhookRequest } from "../src/fault-sources/contract.js";
import { loadPlugins, type PluginApi } from "../src/plugins/load.js";
import { createPagerDutySource, incidentReport, pagerDutyAnswer, pagerDutySignatureOk, register } from "../plugins/pagerduty/pagerduty-plugin.mjs";
import { FAKE_PD_INCIDENT, FAKE_PD_SERVICE, pagerDutyEvent, pagerDutyHeaders } from "./fixtures/fake-pagerduty.js";

// The PagerDuty plugin (#1802): signature, mapping order and the fields of the report. Unit tests; one case loads the real file.

const SECRET = "placeholder-pagerduty-signing-secret-0001";
const SETTINGS = { service_id: FAKE_PD_SERVICE };
const ALL = ["refused", "ignored", "invalid", "settings", "fault", "resolved"];
const PART3 = ["refused", "ignored", "invalid", "settings", "fault"];
const bodyOf = (v: unknown): string => JSON.stringify(v);
const hex = (body: string, key = SECRET) => createHmac("sha256", key).update(body).digest("hex");
const answer = (v: unknown, o: { settings?: Record<string, string>; answers?: string[] } = {}) =>
  pagerDutyAnswer(Buffer.from(typeof v === "string" ? v : bodyOf(v)), o.settings ?? SETTINGS, o.answers ?? ALL);
const data = (over: Record<string, unknown>) => pagerDutyEvent("incident.triggered", { data: over });
const reportOf = (v: unknown) => {
  const a = answer(v);
  if (a.kind !== "fault") throw new Error(`expected a fault, got ${a.kind}`);
  return a.fault;
};

describe("pagerDutySignatureOk", () => {
  const body = Buffer.from(bodyOf(pagerDutyEvent()));
  const good = `v1=${hex(body.toString())}`;
  it("accepts one v1 value and a list with a right value (rotation)", () => {
    expect(pagerDutySignatureOk(SECRET, body, good)).toBe(true);
    expect(pagerDutySignatureOk(SECRET, body, `v1=${hex(body.toString(), "old")}, ${good}`)).toBe(true);
    expect(pagerDutySignatureOk(SECRET, body, `${good},v1=${hex(body.toString(), "old")}`)).toBe(true);
  });
  it("refuses a wrong key, a body changed by one byte and every bad header", () => {
    expect(pagerDutySignatureOk("another-secret", body, good)).toBe(false);
    const changed = Buffer.from(body);
    changed[changed.length - 2] = (changed[changed.length - 2] ?? 0) ^ 1;
    expect(pagerDutySignatureOk(SECRET, changed, good)).toBe(false);
    const h = hex(body.toString());
    for (const header of [undefined, "", 7, `v1=${h.toUpperCase()}`, h, `v0=${h}`, `v1=${h.slice(0, 63)}`, `v1=${h}0`, `sha256=${h}`]) {
      expect(pagerDutySignatureOk(SECRET, body, header)).toBe(false);
    }
    expect(pagerDutySignatureOk("", body, good)).toBe(false);
  });
  it("refuses a header over 1024 characters and one with 11 parts, and a long garbage header", () => {
    const h = `v1=${hex(body.toString())}`;
    const eleven = [...Array.from({ length: 10 }, () => "v1=00"), h].join(",");
    expect(pagerDutySignatureOk(SECRET, body, eleven)).toBe(false);
    const ten = [...Array.from({ length: 9 }, () => "v1=00"), h].join(",");
    expect(pagerDutySignatureOk(SECRET, body, ten)).toBe(true);
    expect(pagerDutySignatureOk(SECRET, body, `${h},${"x".repeat(1100)}`)).toBe(false);
    expect(pagerDutySignatureOk(SECRET, body, "a,".repeat(500))).toBe(false);
  });
});

describe("the fault source", () => {
  const source = createPagerDutySource();
  const request = (body: string, headers: Record<string, string>, over: Partial<FaultWebhookRequest> = {}): FaultWebhookRequest => ({
    repo: "acme/shop", headers, body: Buffer.from(body), secret: SECRET, settings: SETTINGS, answers: ALL as FaultWebhookRequest["answers"], ...over,
  });
  it("answers refused for a wrong or missing signature before it parses, also for a body that is not JSON", async () => {
    const body = bodyOf(pagerDutyEvent());
    expect(await source.webhook(request(body, pagerDutyHeaders(["another-secret"], body)))).toEqual({ kind: "refused" });
    expect(await source.webhook(request(body, {}))).toEqual({ kind: "refused" });
    expect(await source.webhook(request("not json at all", { "x-pagerduty-signature": "x" }))).toEqual({ kind: "refused" });
  });
  it("answers ignored for a signed ping", async () => {
    const body = bodyOf(pagerDutyEvent("pagey.ping", { event: { resource_type: "pagey", data: undefined } }));
    expect(await source.webhook(request(body, pagerDutyHeaders([SECRET], body)))).toEqual({ kind: "ignored" });
  });
  it("maps a signed triggered event to a fault with the incident id as key", async () => {
    const body = bodyOf(pagerDutyEvent());
    const a = await source.webhook(request(body, pagerDutyHeaders([SECRET], body)));
    expect(a).toMatchObject({ kind: "fault", fault: { key: FAKE_PD_INCIDENT } });
  });
});

describe("pagerDutyAnswer: the order of the checks", () => {
  it("is invalid for a body that is not JSON or not an object, before the type is looked at", () => {
    expect(answer("{nope")).toEqual({ kind: "invalid" });
    expect(answer("[1]")).toEqual({ kind: "invalid" });
  });
  it("ignores another resource type and every event type but triggered and resolved", () => {
    expect(answer(pagerDutyEvent("incident.triggered", { event: { resource_type: "service" } }))).toEqual({ kind: "ignored" });
    for (const t of ["incident.acknowledged", "incident.reopened", "incident.escalated", "pagey.ping"]) expect(answer(pagerDutyEvent(t))).toEqual({ kind: "ignored" });
    expect(answer({ event: "x" })).toEqual({ kind: "ignored" });
  });
  it("answers settings only after a supported type", () => {
    expect(answer(pagerDutyEvent(), { settings: {} })).toEqual({ kind: "settings" });
    expect(answer(pagerDutyEvent(), { settings: { service_id: "lower" } })).toEqual({ kind: "settings" });
    expect(answer(pagerDutyEvent("incident.acknowledged"), { settings: {} })).toEqual({ kind: "ignored" });
  });
  it("is invalid without data or with an id that is not a PagerDuty id", () => {
    expect(answer(pagerDutyEvent("incident.triggered", { event: { data: undefined } }))).toEqual({ kind: "invalid" });
    for (const id of ["abc", "", "A".repeat(31), { x: 1 }, 5, "A"]) expect(answer(data({ id }))).toEqual({ kind: "invalid" });
  });
  it("ignores an incident of another service or without one", () => {
    expect(answer(data({ service: { id: "POTHER1" } }))).toEqual({ kind: "ignored" });
    expect(answer(data({ service: undefined }))).toEqual({ kind: "ignored" });
  });
});

describe("the report", () => {
  it("keeps the id as key, the title, an https link and a readable text", () => {
    expect(reportOf(pagerDutyEvent())).toEqual({
      key: FAKE_PD_INCIDENT,
      title: "The checkout page answers 500",
      text: `The checkout page answers 500\nService: Web Shop API\nUrgency: high\nPriority: P1\nPagerDuty incident #42 (${FAKE_PD_INCIDENT})`,
      link: `https://example.invalid/incidents/${FAKE_PD_INCIDENT}`,
    });
  });
  it("drops a link that is not https, and keeps the fault", () => {
    expect(reportOf(data({ html_url: "http://example.invalid/i/1" }))).not.toHaveProperty("link");
    expect(reportOf(data({ html_url: undefined }))).not.toHaveProperty("link");
  });
  it("falls back for the title: the number, then the id", () => {
    expect(reportOf(data({ title: undefined })).title).toBe("PagerDuty incident #42");
    expect(reportOf(data({ title: undefined, number: undefined })).title).toBe(`PagerDuty incident ${FAKE_PD_INCIDENT}`);
  });
  it("makes control characters spaces and never cuts: an over-long title is invalid", () => {
    expect(reportOf(data({ title: "a\u0000b\nc" })).title).toBe("a b c");
    expect(answer(data({ title: "t".repeat(2001) }))).toEqual({ kind: "invalid" });
    expect(reportOf(data({ title: "t".repeat(2000) })).title).toHaveLength(2000);
    expect(incidentReport({ id: "AB", title: "x", html_url: `https://example.invalid/${"p".repeat(2000)}` })).toBeUndefined();
  });
  it("passes a secret-looking title through unchanged: redaction is the core's job", () => {
    const odd = "placeholder-token-shaped-value-0000";
    expect(reportOf(data({ title: odd })).title).toBe(odd);
  });
});

describe("a resolved event", () => {
  const resolved = pagerDutyEvent("incident.resolved");
  it("answers resolved with the incident id when the core lists it", () => {
    expect(answer(resolved)).toEqual({ kind: "resolved", key: FAKE_PD_INCIDENT });
  });
  it("answers ignored when the list is missing or is the older one (an older core)", () => {
    expect(pagerDutyAnswer(Buffer.from(bodyOf(resolved)), SETTINGS, undefined)).toEqual({ kind: "ignored" });
    expect(answer(resolved, { answers: PART3 })).toEqual({ kind: "ignored" });
  });
  it("answers ignored for another service", () => {
    expect(answer(pagerDutyEvent("incident.resolved", { data: { service: { id: "POTHER1" } } }))).toEqual({ kind: "ignored" });
  });
});

describe("register", () => {
  it("throws without api.faultSource", () => {
    expect(() => register({ version: "0.15" })).toThrow("needs plugin API 0.16 or later");
  });
  it("supplies one source named pagerduty", () => {
    const seen: string[] = [];
    register({ faultSource: (s: { name: string }) => void seen.push(s.name) });
    expect(seen).toEqual(["pagerduty"]);
  });
});

describe("the real file through loadPlugins", () => {
  afterEach(() => disposeFaultSources("owner-pagerduty"));
  it("registers { fault-source, pagerduty }; the core hands it answers, so a resolve is answered", async () => {
    const reg = await loadPlugins([{ module: "/abs/pagerduty-plugin.mjs", options: {} }], {
      blockedDirs: [],
      resolve: (s) => s,
      importModule: async () => ({ register: (api: PluginApi) => register(api), apiVersion: "0.16" }),
    });
    try {
      expect(reg.plugins[0]!.registered).toEqual([{ point: "fault-source", name: "pagerduty" }]);
      const handle = faultSourceFor("pagerduty")!;
      const call = (event: unknown, secret = SECRET) => {
        const body = bodyOf(event);
        return handle.webhook({ repo: "acme/shop", headers: pagerDutyHeaders([secret], body), body: Buffer.from(body), secret: SECRET, settings: SETTINGS });
      };
      expect(await call(pagerDutyEvent())).toMatchObject({ kind: "fault", fault: { key: FAKE_PD_INCIDENT } });
      expect(await call(pagerDutyEvent("incident.resolved"))).toEqual({ kind: "resolved", key: FAKE_PD_INCIDENT });
      expect(await call(pagerDutyEvent(), "wrong")).toEqual({ kind: "refused" });
      expect(handle.poll).toBeUndefined();
    } finally {
      reg.dispose?.();
    }
  });
});
