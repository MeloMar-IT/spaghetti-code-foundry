import { createHmac } from "node:crypto";

/**
 * A fake PagerDuty (#1802): builds v3 webhook bodies in the shape of PagerDuty's incident events and signs them like PagerDuty does
 * (`X-PagerDuty-Signature` = `v1=<hex HMAC-SHA256 of the raw body>`, several values joined by commas), and posts them to the Foundry.
 * No network call leaves the machine. Every address and value here is a placeholder.
 */

export const FAKE_PD_SERVICE = "PF9KMXH";
export const FAKE_PD_INCIDENT = "Q1ABCDEF2345";

export interface PagerDutyOverrides {
  data?: Record<string, unknown>;
  event?: Record<string, unknown>;
}

/** The body of an incident event. `over.data` and `over.event` are merged over the defaults (a key set to undefined is left out). */
export function pagerDutyEvent(type = "incident.triggered", over?: PagerDutyOverrides): Record<string, unknown> {
  const o = over ?? {};
  const data: Record<string, unknown> = {
    id: FAKE_PD_INCIDENT,
    type: "incident",
    self: `https://example.invalid/api/v1/incidents/${FAKE_PD_INCIDENT}`,
    html_url: `https://example.invalid/incidents/${FAKE_PD_INCIDENT}`,
    number: 42,
    status: type === "incident.resolved" ? "resolved" : "triggered",
    title: "The checkout page answers 500",
    service: { id: FAKE_PD_SERVICE, type: "service_reference", summary: "Web Shop API", html_url: `https://example.invalid/services/${FAKE_PD_SERVICE}` },
    urgency: "high",
    priority: { id: "PRIO001", type: "priority_reference", summary: "P1" },
    ...o.data,
  };
  const event: Record<string, unknown> = {
    id: "01BZ0000000000000000000001",
    event_type: type,
    resource_type: "incident",
    occurred_at: "2026-12-01T10:00:00.000Z",
    agent: { id: "PUSER01", type: "user_reference", summary: "An Agent" },
    data,
    ...o.event,
  };
  for (const target of [data, event]) for (const k of Object.keys(target)) if (target[k] === undefined) delete target[k];
  return { event };
}

/** The headers PagerDuty sends. `secrets`: one signature per secret (a rotation sends two). */
export function pagerDutyHeaders(secrets: string[], body: string | Buffer): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-pagerduty-signature": secrets.map((s) => `v1=${createHmac("sha256", s).update(body).digest("hex")}`).join(","),
    "x-webhook-id": "00000000-0000-4000-8000-0000000000bb",
    "x-webhook-subscription": "PSUBSCR",
    "user-agent": "PagerDuty-Webhook/V3.0",
  };
}

/** A PagerDuty that posts to a Foundry at `base`, signing with `secret`. `send` answers the status and the text of the Foundry's answer. */
export function fakePagerDuty(o: { base: string; secret: string }) {
  return {
    async send(repo: string, payload: unknown, opts?: { headers?: Record<string, string>; raw?: string; secrets?: string[] }): Promise<{ status: number; text: string }> {
      const body = opts?.raw ?? JSON.stringify(payload);
      const headers = { ...pagerDutyHeaders(opts?.secrets ?? [o.secret], body), ...opts?.headers };
      for (const k of Object.keys(headers)) if (headers[k] === "") delete headers[k];
      const r = await fetch(`${o.base}/api/product-signals/${repo}`, { method: "POST", headers, body });
      return { status: r.status, text: await r.text() };
    },
  };
}
